import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'

const events = []
let askResult = true
let askGate
const invoke = async (command, args) => {
  events.push(command === 'extension_user_wait' ? `${command}:${args.waiting}` : command)
  return null
}
const ask = async () => {
  events.push('ask:open')
  if (askGate) await askGate
  events.push('ask:close')
  return askResult
}
const store = {
  getState: () => store,
  snapshot: {platform: 'macos'},
  grantPermission: async (_id, _permission, _signal, wait) => {
    events.push('grant:start')
    const consent = async () => {
      events.push('consent:open')
      events.push('consent:close')
      return true
    }
    const granted = wait ? await wait(consent) : await consent()
    events.push('grant:native')
    return granted
  }
}
const stubs = {
  '@tauri-apps/api/core': 'export const isTauri = () => false; export const invoke = (...args) => globalThis.userWaitTest.invoke(...args)',
  '@tauri-apps/plugin-dialog': 'export const ask = (...args) => globalThis.userWaitTest.ask(...args)',
  'zustand': 'export const create = init => { let state = init(); return {getState: () => state, setState: patch => { state = {...state, ...patch} }} }',
  '../../../packages/plugin-sdk/contract.mjs':
    'export const EVENTS = {}; export const FILE_CHUNK_BYTES = 65536; export const HOST_API_VERSION = 2; export const HOST_CONTRACTS = {}; export const PROTOCOL_VERSIONS = {}; export const permissionsForCall = () => []; export const validateRequest = () => true; export const STANDARD_COMPONENTS = {}; export const STANDARD_UI_FEATURES = []',
  '../../services/desktopApi': 'export const inDesktopShell = false',
  '../../services/hostCapabilities': 'export const networkServeCapability = undefined',
  '../../services/platform': 'export const isAndroid = false; export const isIOS = false; export const isMobile = false; export const isOHOS = false',
  '../../services/pluginRegistry': 'export const usePluginStore = globalThis.userWaitTest.store; export const isPluginActive = () => true; export const pluginCapability = () => ({available: true}); export const readPluginSnapshot = () => ({installed: []}); export const supportsPluginPermission = () => true',
  '../../services/extensionIconTheme': 'export const createExtensionIconTheme = () => ({refresh() {}}); export const ICON_THEME_CHANGED = "icon-theme"; export const useExtensionIconTheme = {getState: () => ({}), subscribe: () => () => {}}',
  '../../services/accountScope': 'export const accountEpoch = () => 0',
  '../../services/systemNotifications': 'export const requestSystemNotificationPermission = async () => "granted"; export const systemNotificationPermission = async () => "granted"',
  '../../services/pluginPrivateStorage': 'export const legacyPluginStorage = () => undefined',
  '../../services/recommendations': 'export const listRecommendationSources = async () => []',
  '../../shared/artworkThumbnail': 'export const artworkThumbnail = () => null',
  '../../shared/randomUuid': 'export const requireRandomUuid = () => "00000000-0000-4000-8000-000000000000"',
  '../player/playerStore': 'export const usePlayerStore = {getState: () => ({})}',
  './entryHandlers': 'export const entryHandlers = () => ({})',
  './contentProviders': 'export const createContentRegistry = () => ({})',
  './hostDispatch': 'export const createExtensionInvoker = () => async () => []',
  './music': 'export const musicHandlers = {}; export const playerSnapshot = () => ({}); export const trackInfo = () => ({})',
  './library': 'export const downloadInfo = () => ({}); export const libraryHandlers = {}; export const playlistInfo = () => ({})',
  './io': 'export const audioCaptureAvailable = () => true; export const disconnectedAccountView = () => ({}); export const ioHandlers = {}',
  './workspace': 'export const appearance = {}; export const createApplicationHandlers = () => ({}); export const disposeHostedState = () => {}; export const reconcileScheduledTasks = () => {}; export const suspendScheduledTasks = () => {}',
  './providerGenerations': 'export const declaredProviderRecords = () => []; export const invalidateDeclaredPlugin = () => {}; export const invalidateProviderScope = () => {}; export const providerScope = () => ({})',
  './notifications': 'export const notificationHandlers = {}',
  './appearanceRuntime': 'export const installExtensionAppearance = () => ({stop() {}, refresh() {}})',
  './theme': 'export const isPureTheme = () => false; export const themeDeclarations = () => ({})',
  './selection': 'export const holdSelection = () => {}',
  './downloadEvents': 'export const installDownloadEvents = () => ({stop() {}, refresh() {}})',
  './embeddedView': 'export const dismissEmbeddedView = () => {}; export const forgetEmbeddedView = () => {}'
}

const bundle = await build({
  stdin: {
    contents: "export {platformHandlers} from './src/features/plugins/host'; export {confirm, whileWaitingForUser} from './src/features/plugins/context'",
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  plugins: [
    {
      name: 'user-wait-fixture',
      setup(builder) {
        builder.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'user-wait'} : null))
        builder.onLoad({filter: /.*/, namespace: 'user-wait'}, ({path}) => ({loader: 'js', contents: stubs[path]}))
      }
    }
  ]
})
globalThis.userWaitTest = {invoke, ask, store}
const module = {exports: {}}
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
const {platformHandlers, confirm, whileWaitingForUser} = module.exports

function permissionSession(grants = []) {
  const permission = {name: 'http.request'}
  return {
    grants,
    manifest: {id: 'author.wait', permissions: [permission]},
    check() {}
  }
}

function permissionCall(userInitiated = true) {
  return {request: 'request-1', args: ['http.request'], context: {userInitiated}, signal: new AbortController().signal}
}

test.beforeEach(() => {
  events.length = 0
  askResult = true
  askGate = undefined
})

test('confirm reports the dialog window only while the native confirmation is visible', async () => {
  let release
  askGate = new Promise(resolve => {
    release = resolve
  })
  const pending = confirm(permissionSession(), permissionCall(), '读取网络')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, ['extension_focus_main', 'extension_user_wait:true', 'ask:open'])
  release()
  await pending
  assert.deepEqual(events, ['extension_focus_main', 'extension_user_wait:true', 'ask:open', 'ask:close', 'extension_user_wait:false'])
})

test('programmatic calls never report a user-wait window', async () => {
  const value = await whileWaitingForUser(permissionCall(false), async () => {
    events.push('action')
    return 7
  })
  assert.equal(value, 7)
  assert.deepEqual(events, ['action'])
})

test('permission consent pauses only for the dialog and native grant runs after it resumes', async () => {
  const result = await platformHandlers['host.requestPermission'](permissionSession(), permissionCall())
  assert.equal(result, 'granted')
  assert.deepEqual(events, ['extension_focus_main', 'grant:start', 'extension_user_wait:true', 'consent:open', 'consent:close', 'extension_user_wait:false', 'grant:native'])
})

test('an already granted permission shows no dialog and starts no wait window', async () => {
  const result = await platformHandlers['host.requestPermission'](permissionSession([{name: 'http.request'}]), permissionCall())
  assert.equal(result, 'granted')
  assert.deepEqual(events, [])
})
