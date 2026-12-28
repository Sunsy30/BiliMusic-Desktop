import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {compileFunction} from 'node:vm'
import {build, type Plugin} from 'esbuild'
import {afterAll, afterEach, test} from 'vitest'

type TestWindow = Window & typeof globalThis
type StandardRequest = {kind: string; page?: string; value?: unknown; [key: string]: unknown}
type Change = {kind: string; node?: number; parent?: number; index?: number; value?: unknown; event?: string; action?: string}
type Packet = {full: boolean; last: boolean; batch: {page: string; sequence: number; revision: string; baseRevision: string; changes: Change[]}; pageGeneration?: number}
type StandardPage = {
  id: string
  generation: number
  suspend(): void
  status: {getState(): {loading: boolean; error: boolean}}
}
type PluginSession = {stop(): void; check(): void; readonly instance: string; readonly manifest: Record<string, unknown>}
type Compiled = {
  openStandard: (session: PluginSession, declaration: Record<string, unknown>, owner: Record<string, unknown>, registry: Record<string, unknown>, initial: unknown) => string
  discardStandard: (session: PluginSession) => void
  useStandardPages: {getState(): {pages: StandardPage[]}}
  PluginSession: new (instance: string, manifest: Record<string, unknown>, grants: readonly Record<string, unknown>[]) => PluginSession
  installOverlayBack: () => void
}

const require = createRequire(import.meta.url)
type JsdomConstructor = new (html: string, options?: {url?: string; pretendToBeVisual?: boolean}) => {window: TestWindow}
const {JSDOM} = require('jsdom') as {JSDOM: JsdomConstructor}
const {window} = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://tauri.localhost/',
  pretendToBeVisual: true
})
const windowRecord = window as unknown as Record<string, unknown>
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'PointerEvent', 'MutationObserver', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  const value = windowRecord[name]
  if (value === undefined) continue
  Object.defineProperty(globalThis, name, {value, configurable: true})
}
Object.defineProperty(globalThis, 'getComputedStyle', {value: window.getComputedStyle.bind(window), configurable: true})
const elementPrototype = window.HTMLElement.prototype as unknown as {
  getClientRects: () => unknown[]
  setPointerCapture?: (pointerId: number) => void
  releasePointerCapture?: (pointerId: number) => void
}
elementPrototype.getClientRects = () => [{}]
elementPrototype.setPointerCapture ??= () => {}
elementPrototype.releasePointerCapture ??= () => {}
window.matchMedia = ((query: string) => ({
  media: query,
  matches: false,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {}
})) as unknown as typeof window.matchMedia

const stubPlugin: Plugin = {
  name: 'standard-ui-dirty-listener-test-stubs',
  setup(builder) {
    builder.onResolve({filter: /^@tauri-apps\/api\/(?:core|event)$/}, args => ({path: args.path, namespace: 'stub'}))
    builder.onResolve({filter: /\.module\.css$/}, args => ({path: args.path, namespace: 'css-stub'}))
    builder.onLoad({filter: /.*/, namespace: 'stub'}, args => {
      if (args.path === '@tauri-apps/api/core') {
        return {
          contents: `export const isTauri = () => false
            export const invoke = (command, args) => globalThis.__standardDirtyHost.invoke(command, args)
            export class Channel { onmessage = null }
            export const addPluginListener = async () => ({unregister: async () => {}})`,
          loader: 'js'
        }
      }
      if (args.path === '@tauri-apps/api/event') {
        return {
          contents: `export const listen = (name, handler) => globalThis.__standardDirtyEventControl.listen(name, handler)`,
          loader: 'js'
        }
      }
      return {contents: 'export {}', loader: 'js'}
    })
    builder.onLoad({filter: /.*/, namespace: 'css-stub'}, () => ({contents: 'export default new Proxy({}, {get: (_, name) => String(name)})', loader: 'js'}))
  }
}

const {
  outputFiles: [output]
} = await build({
  stdin: {
    contents: `
      export {openStandard, discardStandard, useStandardPages} from './src/features/plugins/standardPages'
      export {PluginSession} from './src/features/plugins/context'
      export {installOverlayBack} from './src/shared/overlayStack'
    `,
    resolveDir: process.cwd(),
    loader: 'ts'
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  plugins: [stubPlugin],
  define: {'import.meta.env': '{}'},
  external: ['react', 'react-dom', 'react/jsx-runtime']
})
const compiled: {exports: Compiled} = {exports: {} as Compiled}
compileFunction(output.text, ['module', 'exports', 'require'])(compiled, compiled.exports, require)
const {openStandard, discardStandard, useStandardPages, PluginSession, installOverlayBack} = compiled.exports
installOverlayBack()

type EventHandler = (event: {payload: unknown}) => void
type EventControl = {listen(name: string, handler: EventHandler): Promise<() => void>}
declare global {
  var __standardDirtyEventControl: EventControl | undefined
  var __standardDirtyHost: {invoke(command: string, args?: unknown): Promise<unknown>} | undefined
}

const LISTEN_NAME = 'bilimusic-standard-page-dirty'
const PLUGIN = 'test.standard.dirty'
const VIEW = 'dirty-view'
const INSTANCE = 'instance-1'

async function waitUntil(check: () => boolean, message: string, timeout = 1500) {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${message}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function initialPacket(page: string): Packet {
  return {
    full: true,
    last: true,
    batch: {
      page,
      sequence: 1,
      revision: 'r1',
      baseRevision: '0',
      changes: [
        {kind: 'create', node: 1, value: {component: 'Stack', props: {direction: 'column'}}},
        {kind: 'insert', node: 1, parent: 0, index: 0},
        {kind: 'create', node: 2, value: {component: 'Text', props: {value: 'idle'}}},
        {kind: 'insert', node: 2, parent: 1, index: 0}
      ]
    }
  }
}

function makeHost() {
  const requests: StandardRequest[] = []
  let generation = 1
  const host = {
    requests,
    async invoke(command: string, args?: unknown) {
      assert.equal(command, 'extension_standard_view')
      const {page, message} = args as {page: string; message: StandardRequest}
      requests.push({...message})
      if (message.kind === 'open') return {...initialPacket(page), pageGeneration: generation}
      if (message.kind === 'resume') {
        generation += 1
        return {remountRequired: false, pageGeneration: generation}
      }
      if (message.kind === 'render') return {pageGeneration: generation}
      return {pageGeneration: generation}
    }
  }
  return host
}

function manifest(declaration: Record<string, unknown>) {
  return {
    id: PLUGIN,
    version: '1.0.0',
    hostApiVersion: 2,
    entry: null,
    platforms: [],
    permissions: [{name: 'views.open', scope: {renderers: ['standard']}}],
    contributes: {views: [declaration]}
  }
}

function dirtyPayload(page: string, generation: number) {
  return {instance: INSTANCE, plugin: PLUGIN, viewId: VIEW, page, generation}
}

afterEach(() => {
  delete globalThis.__standardDirtyHost
  delete globalThis.__standardDirtyEventControl
  document.body.innerHTML = ''
})
afterAll(() => window.close())

test('waits for the dirty listener before opening and ignores old-generation notifications after resume', async () => {
  const declaration = {
    id: VIEW,
    title: 'Dirty View',
    renderer: 'standard',
    registration: 'view',
    uiEntry: 'code/ui.js',
    components: ['Stack', 'Text']
  }
  const pluginManifest = manifest(declaration)
  const owner = {manifest: pluginManifest, iconDocuments: {}}
  const session = new PluginSession(INSTANCE, pluginManifest, pluginManifest.permissions)
  const host = makeHost()
  globalThis.__standardDirtyHost = host

  let listenName = ''
  let handler: EventHandler | undefined
  let releaseListen: (() => void) | undefined
  const listenCalled = new Promise<void>(resolve => {
    globalThis.__standardDirtyEventControl = {
      listen(name, callback) {
        listenName = name
        handler = callback
        resolve()
        return new Promise(resolve => {
          releaseListen = () => resolve(() => {})
        })
      }
    }
  })

  let pageId = ''
  openStandard(session, declaration, owner, {}, 'init')
  // No page request may be sent before the listener registration resolves.
  await listenCalled
  assert.equal(listenName, LISTEN_NAME)
  assert.equal(host.requests.length, 0)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(host.requests.length, 0)
  releaseListen!()
  await waitUntil(() => host.requests.some(request => request.kind === 'open'), 'open request')
  pageId = useStandardPages.getState().pages[0].id
  const page = useStandardPages.getState().pages[0]
  await waitUntil(() => !page.status.getState().loading, 'page load')
  assert.equal(page.generation, 1)
  assert.ok(handler)
  const dirty = handler

  dirty({payload: dirtyPayload(pageId, 1)})
  await waitUntil(() => host.requests.filter(request => request.kind === 'render').length === 1, 'render after dirty event')
  assert.equal(page.generation, 1)

  page.suspend()
  await waitUntil(() => host.requests.some(request => request.kind === 'suspend'), 'suspend request')
  const rendersBeforeResume = host.requests.filter(request => request.kind === 'render').length
  openStandard(session, declaration, owner, {}, undefined)
  await waitUntil(() => host.requests.some(request => request.kind === 'resume'), 'resume request')
  await waitUntil(() => page.generation === 2 && !page.status.getState().loading, 'resumed generation')
  // A late notification for the suspended generation cannot refresh the page.
  dirty({payload: dirtyPayload(pageId, 1)})
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(host.requests.filter(request => request.kind === 'render').length, rendersBeforeResume)
  assert.equal(page.generation, 2)
  // The new generation still refreshes normally.
  dirty({payload: dirtyPayload(pageId, 2)})
  await waitUntil(() => host.requests.filter(request => request.kind === 'render').length === rendersBeforeResume + 1, 'render for new generation')
  assert.equal(page.generation, 2)

  discardStandard(session)
  session.stop()
})
