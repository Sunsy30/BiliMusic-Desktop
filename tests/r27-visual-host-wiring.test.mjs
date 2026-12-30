import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {setImmediate as tick} from 'node:timers/promises'
import test from 'node:test'
import {build} from 'esbuild'

const fixture = JSON.parse(await readFile(new URL('./fixtures/ui-plugin/protocols.json', import.meta.url), 'utf8'))
const runtime = {
  epoch: 0,
  safeMode: false,
  activeExtensions: [],
  invoke: async () => null
}
let snapshot = {
  platform: 'macos',
  appVersion: '0.6.2',
  status: 'online',
  installed: [],
  catalog: null,
  executableHost: true
}
const storeListeners = new Set()
const store = {
  getState: () => ({snapshot}),
  subscribe: listener => {
    storeListeners.add(listener)
    return () => storeListeners.delete(listener)
  }
}
globalThis.__r27Host = {
  store,
  listeners: new Map(),
  invoke: (...args) => runtime.invoke(...args),
  get epoch() {
    return runtime.epoch
  },
  get safeMode() {
    return runtime.safeMode
  }
}

const stubs = {
  '@tauri-apps/api/core': {module: true, code: `export const isTauri = () => false; export const invoke = (...args) => globalThis.__r27Host.invoke(...args)`},
  '@tauri-apps/api/event': {
    code: `export const listen = async (name, callback) => { globalThis.__r27Host.listeners.set(name, callback); return () => globalThis.__r27Host.listeners.delete(name) }; export const emit = async () => undefined`
  },
  '@tauri-apps/plugin-dialog': {code: 'export const ask = async () => false; export default {}'},
  '../../services/accountScope': {code: 'export const accountEpoch = () => globalThis.__r27Host.epoch'},
  '../../services/desktopApi': {code: 'export const inDesktopShell = true'},
  '../../services/pluginPrivateStorage': {code: 'export const clearLegacyPluginStorage = () => {}; export const legacyPluginStorage = () => ({})'},
  '../../services/recommendations': {code: 'export const requestNeteaseLogin = null'},
  '../../services/platform': {code: 'export const isAndroid = false; export const isIOS = false; export const isMobile = false; export const isOHOS = false; export const isLargeScreen = false'},
  '../../services/pluginRegistry': {
    code: `export const usePluginStore = globalThis.__r27Host.store; export const isPluginActive = () => true; export const pluginCapability = () => ({available: true}); export const readPluginSnapshot = async () => globalThis.__r27Host.store.getState().snapshot; export const supportsPluginPermission = () => true`
  },
  '../../services/extensionIconTheme': {
    code: `const state = {getState: () => ({}), subscribe: () => () => {}}; export const ICON_THEME_CHANGED = 'icon-theme'; export const useExtensionIconTheme = state; export const createExtensionIconTheme = () => ({refresh() {}, stop() {}})`
  },
  '../../services/systemNotifications': {code: 'export const requestSystemNotificationPermission = async () => "denied"; export const systemNotificationPermission = async () => "denied"'},
  '../player/playerStore': {code: 'export const usePlayerStore = {getState: () => ({}), subscribe: () => () => {}}'},
  './entryHandlers': {code: 'export const entryHandlers = () => ({})'},
  './contentProviders': {code: 'export const createContentRegistry = () => ({clear() {}, reconcile() {}})'},
  './music': {code: 'export const musicHandlers = {}; export const playerSnapshot = () => ({}); export const trackInfo = () => ({})'},
  './library': {code: 'export const libraryHandlers = {}; export const downloadInfo = () => ({})'},
  './io': {code: 'export const audioCaptureAvailable = () => false; export const disconnectedAccountView = () => null; export const ioHandlers = {}'},
  './notifications': {code: 'export const notificationHandlers = {}'},
  './theme': {code: 'export const isPureTheme = () => false; export const themeDeclarations = () => []'},
  './selection': {code: 'export const holdSelection = () => ({release() {}})'},
  './appearanceRuntime': {code: 'export const installExtensionAppearance = () => ({stop() {}, refresh() {}, invalidateWallpaper() {}})'},
  './downloadEvents': {code: 'export const installDownloadEvents = () => ({stop() {}, refresh() {}})'},
  './embeddedView': {
    code: 'export const beginEmbeddedView = () => Object.assign(() => false, {cancel() {}}); export const dismissEmbeddedView = () => {}; export const forgetEmbeddedView = () => {}; export const useEmbeddedExtensionView = {getState: () => ({}), setState: () => {}, subscribe: () => () => {}}'
  },
  './workspace': {
    code: 'export const appearance = () => ({}); export const createApplicationHandlers = () => ({}); export const disposeHostedState = () => {}; export const scheduledTasksSupported = true; export const reconcileScheduledTasks = () => {}; export const suspendScheduledTasks = () => {}'
  }
}

const bundle = await build({
  stdin: {
    contents: `
      export {installExtensionHost, useDesktopExtensions} from './src/features/plugins/host'
      export * as visual from './src/features/visual/index'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  external: ['zustand'],
  plugins: [
    {
      name: 'r27-host-wiring',
      setup(builder) {
        builder.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'r27'} : undefined))
        builder.onLoad({filter: /.*/, namespace: 'r27'}, ({path}) => ({loader: 'js', contents: stubs[path].code ?? stubs[path]}))
      }
    }
  ]
})
const module = {exports: {}}
const {createRequire} = await import('node:module')
new Function('require', 'module', 'exports', 'globalThis', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports, globalThis)
const host = module.exports
const visual = host.visual

function makeExtension() {
  const studio = fixture.visual.samples.studio
  const river = fixture.visual.samples.river
  const luna = fixture.visual.samples.luna
  const manifest = structuredClone(studio.manifest)
  const riverManifest = structuredClone(river.manifest)
  const lunaManifest = structuredClone(luna.manifest)
  return {
    extensions: [
      {manifest: riverManifest, grants: [], digest: 'river-digest'},
      {manifest: lunaManifest, grants: [], digest: 'luna-digest'},
      {manifest, grants: [{name: 'player.control'}], digest: 'studio-digest'}
    ],
    documents: new Map([
      ['river.motion|river-digest|effects|depth', river.files['effects/depth.json']],
      ['luna.type|luna-digest|effects|word-highlight', luna.files['effects/word-highlight.json']],
      ['studio.split|studio-digest|layouts|compact', studio.files['layouts/compact.json']],
      ['studio.split|studio-digest|widgets|dial', studio.files['widgets/dial.json']],
      ['studio.split|studio-digest|presets|clear-dream', studio.files['presets/clear-dream.json']]
    ])
  }
}

function storage() {
  const values = new Map()
  return {getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key)}
}

async function settle() {
  for (let index = 0; index < 12; index++) await tick()
  await visual.whenVisualSelectionSettled()
  for (let index = 0; index < 4; index++) await tick()
  await visual.whenVisualSelectionSettled()
}

test('plugin host extension_active refresh, revocation, account switch and safe mode drive the visual selection runtime', async t => {
  const fixtureData = makeExtension()
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage
  }
  const events = []
  runtime.epoch = 0
  runtime.safeMode = false
  runtime.activeExtensions = fixtureData.extensions
  runtime.invoke = async (command, args) => {
    events.push({command, args})
    if (command === 'extension_active') return runtime.safeMode ? [] : runtime.activeExtensions
    if (command === 'account_session') return 'session-A'
    if (command === 'extension_visual_document') {
      if (runtime.safeMode) throw Object.assign(new Error('disabled'), {code: 'not_found'})
      if (args.expectedAccountSession !== 'session-A') throw Object.assign(new Error('stale'), {code: 'stale_context'})
      const document = fixtureData.documents.get(`${args.pluginId}|${args.digest}|${args.category}|${args.id}`)
      if (!document) throw Object.assign(new Error('missing'), {code: 'not_found'})
      return {digest: args.digest, category: args.category, id: args.id, document: structuredClone(document)}
    }
    if (command === 'extension_stop_all') return null
    throw new Error('unexpected command ' + command)
  }
  globalThis.window = Object.assign(new EventTarget(), {matchMedia: () => ({matches: false, addEventListener() {}, removeEventListener() {}})})
  globalThis.document = new EventTarget()
  globalThis.localStorage = storage()
  const installed = {package: {id: 'studio.split', version: '1.0.0'}, enabled: true, grants: [{name: 'player.control'}]}
  snapshot = {...snapshot, installed: [installed]}
  const update = rows => {
    const previous = snapshot
    snapshot = {...snapshot, installed: rows}
    for (const listener of [...storeListeners]) listener({snapshot}, {snapshot: previous})
  }
  const stop = host.installExtensionHost()
  t.after(async () => {
    stop()
    await tick()
    await tick()
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete globalThis[key]
      else globalThis[key] = saved[key]
    }
    delete globalThis.__r27Host
  })
  await settle()
  assert.ok(events.some(event => event.command === 'extension_active'))

  await visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'studio.split/presets/clear-dream'})
  await settle()
  let selection = visual.getVisualSelection()
  assert.equal(selection.byTarget.preset.reference, 'studio.split/presets/clear-dream')
  assert.equal(selection.byTarget['layout:player'].reference, 'studio.split/layouts/compact')
  assert.equal(selection.byTarget['region:navigation.stack.back'].reference, 'river.motion/effects/depth')
  assert.ok(events.some(event => event.command === 'extension_visual_document' && event.args.expectedAccountSession === 'session-A'))

  // Account switch: old selection and subscriptions are invalidated immediately, intent survives and is restored after refresh.
  const changes = []
  const unsubscribe = visual.subscribeVisualSelection((snapshot, change) => changes.push({snapshot, change}))
  const invoke = runtime.invoke
  const pending = Promise.withResolvers()
  runtime.invoke = (command, args) => (command === 'extension_active' ? pending.promise : invoke(command, args))
  update([installed])
  await tick()
  runtime.epoch += 1
  globalThis.window.dispatchEvent(new Event('bilimusic-account-changing'))
  assert.equal(visual.getVisualSelection().entries.length, 0)
  assert.equal(changes.at(-1).change.kind, 'invalidate')
  assert.equal(visual.getVisualIntents().global.preset.ref, 'studio.split/presets/clear-dream')
  pending.resolve(fixtureData.extensions)
  await settle()
  assert.equal(visual.getVisualSelection().entries.length, 0, 'late response cannot restore old account widgets')
  runtime.invoke = invoke
  update([installed])
  await settle()
  assert.equal(visual.getVisualSelection().entries.length, 0, 'store refresh during transition cannot restore widgets')
  globalThis.window.dispatchEvent(new Event('bilimusic-account-changed'))
  await settle()
  selection = visual.getVisualSelection()
  assert.equal(selection.byTarget.preset.reference, 'studio.split/presets/clear-dream')
  assert.equal(selection.byTarget['region:navigation.stack.back'].reference, 'river.motion/effects/depth')

  // Safe mode: no plugin visual entry remains; leaving safe mode restores from the preserved intent.
  runtime.safeMode = true
  globalThis.window.dispatchEvent(new Event('bilimusic-plugin-safe-mode-changed'))
  await settle()
  selection = visual.getVisualSelection()
  assert.equal(selection.entries.filter(entry => entry.kind === 'plugin').length, 0)
  assert.equal(visual.getVisualIntents().global.preset.ref, 'studio.split/presets/clear-dream')
  runtime.safeMode = false
  globalThis.window.dispatchEvent(new Event('bilimusic-plugin-safe-mode-changed'))
  await settle()
  selection = visual.getVisualSelection()
  assert.equal(selection.byTarget.preset.reference, 'studio.split/presets/clear-dream')

  for (const rows of [[{...installed, grants: []}], [{...installed, enabled: false}], []]) {
    runtime.invoke = (command, args) => (command === 'extension_active' ? Promise.reject(new Error('IPC offline')) : invoke(command, args))
    update(rows)
    const dialActive = () => visual.getVisualSelection().entries.some(entry => entry.reference === 'studio.split/widgets/dial' && entry.kind === 'plugin')
    assert.equal(dialActive(), false, 'stop before waiting for IPC')
    await settle()
    assert.equal(dialActive(), false, 'failed refresh must not restore the stale widget')
    runtime.invoke = invoke
    update([installed])
    await settle()
    assert.equal(dialActive(), true, 'valid refresh restores the preserved preference')
  }

  // Permission revocation through extension_active drops only the affected visual contribution.
  runtime.activeExtensions = fixtureData.extensions.map(extension => (extension.manifest.id === 'studio.split' ? {...extension, grants: []} : extension))
  const previousSnapshot = snapshot
  snapshot = {...snapshot, installed: [{package: {id: 'studio.split'}, enabled: true}]}
  for (const listener of [...storeListeners]) listener({snapshot}, {snapshot: previousSnapshot})
  await settle()
  selection = visual.getVisualSelection()
  assert.equal(selection.byTarget['region:player.accessory'].kind, 'builtin')
  assert.equal(selection.byTarget['region:player.accessory'].reason, 'permission_denied')
  assert.equal(selection.byTarget['region:player.lyrics'].reference, 'luna.type/effects/word-highlight')
  unsubscribe()
})
