import '../scripts/test-guard.mjs'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {JSDOM} from 'jsdom'

const require = createRequire(import.meta.url)
const dom = new JSDOM('<div class="app-shell"></div>', {url: 'http://localhost', pretendToBeVisual: true})
for (const name of ['window', 'document', 'HTMLElement', 'Element', 'getComputedStyle', 'Event', 'CustomEvent', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  Object.defineProperty(globalThis, name, {value: name === 'window' ? dom.window : dom.window[name], configurable: true})
}
Object.defineProperty(globalThis, 'navigator', {value: dom.window.navigator, configurable: true})
window.matchMedia = media => ({media, matches: media === '(prefers-reduced-motion: reduce)'})
globalThis.isTauri = true
let invoke
window.__TAURI_INTERNALS__ = {invoke: (...args) => invoke(...args)}
const {createElement} = require('react')
const {QueryClient, QueryClientProvider} = require('@tanstack/react-query')
const {act, cleanup, fireEvent, render, waitFor, within} = require('@testing-library/react')

const bundle = await build({
  stdin: {
    contents: "export * from './src/features/downloads/DownloadsView'; export * from './src/features/downloads/downloadBatch'; export * from './src/domain/downloadDirectories'; export * from './src/services/queryKeys'; export * from './src/features/collections/useCollectionProgress'",
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  loader: {'.css': 'empty'},
  define: {'import.meta.env': '{}'},
  external: ['react', 'react-dom', '@tanstack/react-query']
})
const module = {exports: {}}
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(module, module.exports, require)
const {DownloadsView, startDownloadBatch, accountQueryKey, downloadQueueSource, visibleDownloadQueue, useCollectionProgress} = module.exports

const group = {reference: 'BVtest', bvid: 'BVtest', title: '有声书《凡人修仙传》完整版合集', folderId: '', coverUrl: '', uploaderName: '主播'}
const track = (cid, title) => ({id: `bilibili:BVtest:${cid}`, title, liked: false, durationSeconds: 1500, source: {provider: 'bilibili', bvid: 'BVtest', cid, page: cid}})
const tracks = [track(1, '山村少年'), track(2, '青牛镇'), track(3, '七玄门'), track(4, '炼骨崖')]
const options = {directory: '/music', audioId: 30280, exportFormat: 'original', skipExisting: false}
const stored = track => ({...track, ...track.source, sourceDisplayTitle: track.title})
const record = (id, track, status) => ({id, trackId: track.id, track: stored(track), status, receivedBytes: 0, targetPath: '/music/book.m4a', options})
const client = () => new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})

test.afterEach(() => {
  cleanup()
  window.dispatchEvent(new window.Event('bilimusic-account-changing'))
})
test.after(() => dom.window.close())

test('both Downloads levels replace one toolbar and preserve the ordered row elements during selection', async () => {
  const records = [record('done', tracks[0], 'completed'), record('failed', tracks[1], 'failed')]
  invoke = async command => {
    if (command === 'account_session') return 'session'
    if (command === 'downloads_list') return records
    if (command === 'collections_list') return {folders: [], items: [group]}
    if (command === 'collection_snapshots') return [{...group, tracks}]
    return []
  }
  const queryClient = client()
  const view = render(createElement(QueryClientProvider, {client: queryClient}, createElement(DownloadsView)), {container: document.querySelector('.app-shell').appendChild(document.createElement('main'))})
  const toolbar = () => view.getByRole('group', {name: '下载工具栏'})
  const rows = () => view.getAllByRole('article')
  await view.findByText(tracks[0].title)
  assert.equal(view.getAllByRole('group', {name: '下载工具栏'}).length, 1)
  fireEvent.click(within(toolbar()).getByRole('button', {name: '搜索下载'}))
  assert.equal(view.getAllByRole('searchbox', {name: '搜索下载'}).length, 1)
  fireEvent.click(within(toolbar()).getByRole('button', {name: '关闭搜索'}))

  function assertRowsUnchanged(before) {
    const current = rows()
    assert.equal(current.length, before.length)
    assert.equal(
      current.every((row, index) => row === before[index]),
      true
    )
  }
  function verifySelection() {
    const before = rows()
    const sameToolbar = toolbar()
    fireEvent.click(within(sameToolbar).getByRole('button', {name: '多选'}))
    assert.equal(toolbar() === sameToolbar, true)
    assertRowsUnchanged(before)
    assert.equal(within(before[0]).queryAllByRole('button', {name: '删除下载'}).length, 0)
    assert.match(sameToolbar.textContent, /已选 0 项/)
    assert.equal(document.querySelectorAll('.floating-list-actions').length, 0)
    assert.equal(view.container.querySelectorAll('.download-list[data-selecting]').length, 0)
    const checkbox = view.getByRole('checkbox', {name: '选择 山村少年'})
    fireEvent.click(checkbox)
    assert.match(sameToolbar.textContent, /已选 1 项/)
    const bar = within(document.querySelector('.app-shell')).getByRole('group', {name: '下载批量操作'})
    assert.equal(within(bar).getByRole('button', {name: '删除所选'}).disabled, false)
    assert.equal(view.container.querySelectorAll('.download-list[data-selecting]').length, 1)
    fireEvent.click(checkbox)
    assert.equal(document.querySelectorAll('.floating-list-actions').length, 0)
    assert.match(sameToolbar.textContent, /已选 0 项/)
    fireEvent.click(within(sameToolbar).getByRole('button', {name: '完成'}))
    assertRowsUnchanged(before)
  }
  verifySelection()
  fireEvent.click(within(toolbar()).getByRole('button', {name: '按合集'}))
  await view.findByRole('button', {name: /完整版合集/})
  fireEvent.click(within(toolbar()).getByRole('button', {name: '多选'}))
  const directory = view.getByRole('checkbox', {name: /完整版合集/})
  fireEvent.click(directory)
  assert.equal(directory.getAttribute('aria-checked'), 'true')
  assert.match(toolbar().textContent, /已选 2 项/)
  fireEvent.click(within(toolbar()).getByRole('button', {name: '完成'}))
  fireEvent.click(await view.findByRole('button', {name: /完整版合集/}))
  assert.equal(within(toolbar()).queryAllByRole('group', {name: '下载视图'}).length, 0)
  assert.equal(within(toolbar()).getByRole('heading', {level: 3}).textContent, group.title)
  assert.equal(view.getAllByText('已下载 1 / 4 首').length, 1)
  assert.equal(view.getAllByRole('group', {name: '目录显示范围'}).length, 1)
  verifySelection()
  assert.deepEqual(downloadQueueSource({reference: 'BVtest', type: '多 P', title: group.title}), {kind: 'video', title: group.title, collectionRef: 'BVtest'})
  assert.equal(downloadQueueSource({reference: 'season:42:73', type: '合集', title: group.title}).collectionRef, 'season:42:73')
  assert.equal(downloadQueueSource(undefined), undefined)
  queryClient.clear()
})

test('queue persists tasks in Rust, lets single-item pause advance queued items (U-11), and reuses options on retry (L-06)', async () => {
  const records = []
  const requests = []
  const retried = []
  const startNext = () => {
    if (records.some(item => item.status === 'downloading')) return
    const next = records.find(item => item.status === 'queued')
    if (next) next.status = 'downloading'
  }
  const snapshot = (enqueuedIds = []) => {
    const active = records.find(item => item.status === 'downloading')
    const queuedCount = records.filter(item => item.status === 'queued').length
    const pausedCount = records.filter(item => item.status === 'paused').length
    return {
      busy: Boolean(active || queuedCount > 0),
      activeId: active?.id ?? null,
      queuedCount,
      pausedCount,
      batch: {
        total: records.length,
        completed: records.filter(item => item.status === 'completed').length,
        skipped: 0,
        failures: []
      },
      enqueuedIds
    }
  }
  invoke = async (command, args) => {
    if (command === 'account_session') return 'session'
    if (command === 'downloads_list') return records.map(item => ({...item}))
    if (command === 'download_queue_status') return snapshot()
    if (command === 'download_batch_enqueue') {
      const enqueuedIds = []
      for (const item of args.request.items) {
        const track = tracks.find(t => t.id === item.track.id)
        const id = item.downloadId || `dl-${requests.length + 1}`
        requests.push({downloadId: id, trackId: item.track.id, options: item.options})
        records.push({...record(id, track, 'queued'), options: item.options})
        enqueuedIds.push(id)
      }
      startNext()
      return snapshot(enqueuedIds)
    }
    if (command === 'download_pause') {
      const target = records.find(item => item.id === args.downloadId)
      if (!target) return false
      target.status = 'paused'
      // U-11: pausing a single item MUST immediately allow the next queued item to start!
      startNext()
      return true
    }
    if (command === 'download_resume') {
      const target = records.find(item => item.id === args.downloadId)
      if (!target || target.status !== 'paused') return false
      target.status = 'queued'
      startNext()
      return true
    }
    if (command === 'download_cancel') {
      const idx = records.findIndex(item => item.id === args.downloadId)
      if (idx < 0) return false
      records.splice(idx, 1)
      startNext()
      return true
    }
    if (command === 'download_retry') {
      const target = records.find(item => item.id === args.downloadId && item.status === 'failed')
      if (!target?.options) return false
      retried.push({id: target.id, options: target.options})
      records.push({
        ...record(
          'retry-new',
          tracks.find(t => t.id === target.trackId),
          'queued'
        ),
        options: target.options
      })
      startNext()
      return true
    }
    return []
  }
  const queryClient = client()
  const view = render(createElement(QueryClientProvider, {client: queryClient}, createElement(DownloadsView)), {container: document.querySelector('.app-shell').appendChild(document.createElement('main'))})
  await act(async () => {
    assert.equal(await startDownloadBatch(tracks.slice(0, 3), queryClient, options), true)
  })
  assert.equal(requests.length, 3)
  const row = title => within(view.getByText(title).closest('article'))
  await waitFor(() => {
    assert.equal(view.getAllByText('等待下载').length, 2)
    assert.equal(row(tracks[0].title).getByRole('button', {name: '暂停下载'}).disabled, false)
  })
  // Remove queued track 1
  fireEvent.click(row(tracks[1].title).getByRole('button', {name: '移除下载任务'}))
  await waitFor(() => assert.equal(view.queryAllByText(tracks[1].title).length, 0))
  // Pause active track 0 -> U-11: track 2 MUST immediately advance to downloading while track 0 stays paused!
  fireEvent.click(row(tracks[0].title).getByRole('button', {name: '暂停下载'}))
  await waitFor(() => {
    assert.equal(row(tracks[0].title).getByRole('button', {name: '继续下载'}).disabled, false)
    assert.equal(row(tracks[2].title).queryAllByRole('button', {name: '取消下载'}).length, 1)
  })
  // Resume paused track 0 even while track 2 is downloading (moves to queued!)
  fireEvent.click(row(tracks[0].title).getByRole('button', {name: '继续下载'}))
  await waitFor(() => assert.equal(row(tracks[0].title).queryAllByText('等待下载').length, 1))
  // Cancel track 2 -> track 0 advances to downloading
  fireEvent.click(row(tracks[2].title).getByRole('button', {name: '取消下载'}))
  await waitFor(() => assert.equal(view.queryAllByText(tracks[2].title).length, 0))
  await waitFor(() => assert.equal(row(tracks[0].title).queryAllByRole('button', {name: '取消下载'}).length, 1))
  // L-06: Failed record with saved download_options retries via download_retry reusing options
  records.push({...record('failed-1', tracks[3], 'failed'), options})
  await act(() => queryClient.invalidateQueries({queryKey: accountQueryKey('downloads')}))
  await waitFor(() => assert.equal(row(tracks[3].title).getByRole('button', {name: '重试'}).disabled, false))
  fireEvent.click(row(tracks[3].title).getByRole('button', {name: '重试'}))
  await waitFor(() => assert.equal(retried.length, 1))
  assert.deepEqual(retried[0], {id: 'failed-1', options})
  queryClient.clear()
})

test('queue merges a persisted active transfer and keeps other destinations visible', () => {
  const active = {id: 'active', track: tracks[0], options}
  const queued = {id: 'queued', track: tracks[1], options}
  const persisted = [record('active', tracks[0], 'downloading'), record('local-copy', tracks[0], 'completed')]
  assert.deepEqual(
    visibleDownloadQueue(persisted, [queued], active).map(({id, status}) => [id, status]),
    [
      ['active', 'downloading'],
      ['queued', 'queued'],
      ['local-copy', 'completed']
    ]
  )
})

test('collection progress refreshes the open detail after an offline playback event', async () => {
  const queryClient = client()
  let position = 0
  let listener
  window.__TAURI_INTERNALS__.transformCallback = callback => {
    listener = callback
    return 1
  }
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {unregisterListener() {}}
  invoke = async (command, args) => {
    if (command === 'plugin:event|listen') {
      assert.equal(args.event, 'collection-progress-changed')
      return 1
    }
    if (command === 'collection_progress') {
      assert.equal(args.reference, 'season:42:73')
      return {bvid: 'BVtest', cid: 4, positionMs: position}
    }
    return undefined
  }
  function Detail() {
    const progress = useCollectionProgress('season:42:73')
    return createElement('output', null, progress.data?.positionMs)
  }
  const view = render(createElement(QueryClientProvider, {client: queryClient}, createElement(Detail)))
  await view.findByText('0')
  position = 42000
  await act(async () => listener({payload: 'season:21:5'}))
  assert.equal(view.getAllByText('0').length, 1)
  await act(async () => listener({payload: 'season:42:73'}))
  await view.findByText('42000')
  queryClient.clear()
})
