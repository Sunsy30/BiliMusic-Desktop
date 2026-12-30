import '../scripts/test-guard.mjs'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test, {after, afterEach} from 'node:test'
import {build} from 'esbuild'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const dom = installDom()
globalThis.CustomEvent = dom.window.CustomEvent
globalThis.IS_REACT_ACT_ENVIRONMENT = true
dom.window.matchMedia = media => ({media, matches: false, addEventListener() {}, removeEventListener() {}})
globalThis.isTauri = true
let invoke = async (_command, _args) => null
window.__TAURI_INTERNALS__ = {invoke: (...args) => invoke(...args), transformCallback: () => 1}

const require = createRequire(import.meta.url)
const {createElement} = require('react')
const {QueryClient, QueryClientProvider} = require('@tanstack/react-query')
const {act, cleanup, fireEvent, render, screen, waitFor} = require('@testing-library/react')

const platformMock = 'export const isOHOS=true,isMobile=true,isIOS=false,isAndroid=false,isLargeScreen=false,supportsSafeAreaTweak=true'
const bundleMock = `export const useOHOSBundleName=()=>globalThis.ohosBundleFixtureName;export const readOHOSBundleName=async()=>globalThis.ohosBundleFixtureName;export const ohosDownloadLocation=name=>'文件管理 → 下载 → '+name;export const DEFAULT_OHOS_BUNDLE_NAME='app.bilimusic.harmony'`
const storeStub = `export const load=async()=>({get:async()=>'',set:async()=>{},save:async()=>{}})`
const dialogStub = `export const open=async()=>null;export const save=async()=>null;export const ask=async()=>false;export const confirm=async()=>false;export const message=async()=>{}`

async function loadService({ohos = true, invokeImpl}) {
  globalThis.__bundleOHOS = ohos
  globalThis.__bundleInvoke = invokeImpl
  return bundleFixture("export * from './src/services/ohosBundleName'", [
    [/^@tauri-apps\/api\/core$/, 'export const invoke = (...args) => globalThis.__bundleInvoke(...args)'],
    [/\/platform$/, 'export const isOHOS = globalThis.__bundleOHOS !== false']
  ])
}

async function bundleFixture(contents, mocks = []) {
  const output = await build({
    stdin: {contents, resolveDir: process.cwd()},
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    loader: {'.css': 'empty'},
    define: {'import.meta.env': '{}'},
    external: ['react', 'react-dom', '@tanstack/react-query'],
    plugins: [
      {
        name: 'ohos-download-fixture',
        setup(builder) {
          builder.onResolve({filter: /.*/}, args => {
            const index = mocks.findIndex(([filter]) => filter.test(args.path))
            return index >= 0 ? {path: String(index), namespace: 'fixture'} : null
          })
          builder.onLoad({filter: /.*/, namespace: 'fixture'}, args => ({contents: mocks[Number(args.path)][1]}))
        }
      }
    ]
  })
  const module = {exports: {}}
  new Function('module', 'exports', 'require', output.outputFiles[0].text)(module, module.exports, require)
  return module.exports
}

const activeClients = new Set()

function createTestClient() {
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
  activeClients.add(client)
  return client
}

afterEach(async () => {
  cleanup()
  for (const client of activeClients) client.clear()
  activeClients.clear()
  window.dispatchEvent(new Event('bilimusic-account-changing'))
  localStorage.clear()
  document.body.innerHTML = ''
  await new Promise(resolve => setTimeout(resolve, 0))
})

after(async () => {
  await new Promise(resolve => setTimeout(resolve, 0))
  removeDom(dom)
})

test('OHOS download location default matches the build default', async () => {
  const script = await readFile('scripts/ohos.py', 'utf8')
  assert.match(script, /DEFAULT_BUNDLE_NAME = 'app\.bilimusic\.harmony'/)
  const service = await loadService({invokeImpl: async () => 'app.bilimusic.harmony'})
  assert.equal(service.DEFAULT_OHOS_BUNDLE_NAME, 'app.bilimusic.harmony')
  assert.equal(service.ohosDownloadLocation('app.bilimusic.harmony'), '文件管理 → 下载 → app.bilimusic.harmony')
})

test('OHOS bundle name reads the installed identifier once through the native control bridge', async () => {
  const calls = []
  const service = await loadService({
    invokeImpl: async (command, args) => {
      calls.push({command, args})
      return 'com.example.repackaged'
    }
  })
  assert.equal(service.validOHOSBundleName('com.example.repackaged'), 'com.example.repackaged')
  assert.equal(service.validOHOSBundleName('bad name'), undefined)
  assert.equal(service.validOHOSBundleName('a.b'), undefined)
  assert.equal(service.validOHOSBundleName('a'.repeat(129)), undefined)
  assert.equal(await service.readOHOSBundleName(), 'com.example.repackaged')
  assert.equal(await service.readOHOSBundleName(), 'com.example.repackaged')
  assert.deepEqual(calls, [{command: 'plugin:ohos-player|control', args: {action: 'bundleName'}}])
})

test('OHOS bundle name falls back to the default and retries after native failure', async () => {
  let attempts = 0
  const service = await loadService({
    invokeImpl: async () => {
      attempts += 1
      if (attempts === 1) throw new Error('bridge unavailable')
      return 'com.example.retry'
    }
  })
  assert.equal(await service.readOHOSBundleName(), 'app.bilimusic.harmony')
  assert.equal(await service.readOHOSBundleName(), 'com.example.retry')
  assert.equal(attempts, 2)

  const invalid = await loadService({invokeImpl: async () => 'not a bundle name'})
  assert.equal(await invalid.readOHOSBundleName(), 'app.bilimusic.harmony')

  let desktopCalls = 0
  const desktop = await loadService({
    ohos: false,
    invokeImpl: async () => {
      desktopCalls += 1
      return 'com.example.desktop'
    }
  })
  assert.equal(await desktop.readOHOSBundleName(), 'app.bilimusic.harmony')
  assert.equal(desktopCalls, 0)
})

test('useOHOSBundleName starts with the default and updates to the installed name', async () => {
  const pending = Promise.withResolvers()
  let calls = 0
  const service = await loadService({
    invokeImpl: () => {
      calls += 1
      return pending.promise
    }
  })
  function Probe() {
    return createElement('span', {'data-testid': 'bundle-name'}, service.useOHOSBundleName())
  }
  render(createElement(Probe))
  assert.equal(screen.getByTestId('bundle-name').textContent, 'app.bilimusic.harmony')
  await act(async () => {
    pending.resolve('com.example.repackaged')
    await pending.promise
  })
  await waitFor(() => assert.equal(screen.getByTestId('bundle-name').textContent, 'com.example.repackaged'))
  assert.equal(calls, 1)
})

test('Harmony download dialogs show the installed bundle name in the download location hint', async () => {
  globalThis.ohosBundleFixtureName = 'com.example.repackaged'
  invoke = async (command, args) => {
    if (command === 'account_session') return 'session'
    if (command === 'playback_queue_read') return {session: 'session', stamp: null, document: null, checkpoint: null}
    if (command === 'bili_media_options') return {audio: [{id: 30280, label: '高品质 AAC'}], video: []}
    if (command === 'library_save_track') return args.track
    return null
  }
  const fixture = await bundleFixture("export * from './src/features/downloads/DownloadDialog'; export * from './src/features/downloads/downloadRequest'; export * from './src/features/downloads/downloadOptions'; export * from './src/features/downloads/downloadBatch'", [
    [/services\/platform$/, platformMock],
    [/ohosBundleName$/, bundleMock],
    [/^@tauri-apps\/plugin-store$/, storeStub],
    [/^@tauri-apps\/plugin-dialog$/, dialogStub]
  ])
  const track = {id: 'bilibili:BVtest:1', source: {provider: 'bilibili', bvid: 'BVtest', cid: 1, page: 1}, title: '歌曲 1', durationSeconds: 180, liked: false}
  fixture.chooseDownload([track])
  const client = createTestClient()
  const container = document.body.appendChild(document.createElement('div'))
  render(createElement(QueryClientProvider, {client}, createElement(fixture.DownloadDialogHost)), {container})
  await waitFor(() => assert.ok(screen.getByRole('dialog', {name: '下载歌曲'})))
  assert.equal(screen.getByText('同时保存到文件管理 → 下载 → com.example.repackaged').textContent, '同时保存到文件管理 → 下载 → com.example.repackaged')
  assert.ok(screen.queryByText(/app\.bilimusic\.harmony/) === null)
})

test('Harmony export notices show the installed bundle name', async () => {
  globalThis.ohosBundleFixtureName = 'com.example.repackaged'
  const group = {reference: 'BVtest', bvid: 'BVtest', title: '有声书合集', folderId: '', coverUrl: '', uploaderName: '主播'}
  const track = {id: 'bilibili:BVtest:1', title: '山村少年', liked: false, durationSeconds: 1500, source: {provider: 'bilibili', bvid: 'BVtest', cid: 1, page: 1}}
  const record = {
    id: 'done',
    trackId: track.id,
    track: {...track, ...track.source, sourceDisplayTitle: track.title},
    status: 'completed',
    receivedBytes: 0,
    targetPath: '/music/book.m4a',
    options: {directory: '/music', audioId: 30280, exportFormat: 'original', skipExisting: false}
  }
  invoke = async command => {
    if (command === 'account_session') return 'session'
    if (command === 'downloads_list') return [record]
    if (command === 'collections_list') return {folders: [], items: [group]}
    if (command === 'collection_snapshots') return [{...group, tracks: [track]}]
    if (command === 'mobile_export_download') return null
    return []
  }
  const fixture = await bundleFixture("export * from './src/features/downloads/DownloadsView'; export * from './src/features/downloads/downloadBatch'; export * from './src/domain/downloadDirectories'; export * from './src/services/queryKeys'; export * from './src/features/collections/useCollectionProgress'", [
    [/services\/platform$/, platformMock],
    [/ohosBundleName$/, bundleMock]
  ])
  const client = createTestClient()
  const container = document.body.appendChild(document.createElement('main'))
  render(createElement(QueryClientProvider, {client}, createElement(fixture.DownloadsView)), {container})
  await screen.findByText('山村少年')
  fireEvent.click(screen.getByRole('button', {name: '导出到下载目录'}))
  await waitFor(() => assert.equal(screen.getByRole('status').textContent, '已保存到文件管理 → 下载 → com.example.repackaged'))
  assert.ok(screen.queryByText(/app\.bilimusic\.harmony/) === null)
})
