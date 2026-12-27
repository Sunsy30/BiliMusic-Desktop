import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test from 'node:test'
import {transform} from 'esbuild'
import {meetsWebViewMinimum} from '../packages/plugin-sdk/webview.mjs'

const require = createRequire(import.meta.url)

async function load(relative) {
  const source = await readFile(new URL(relative, import.meta.url), 'utf8')
  const {code} = await transform(source, {loader: 'ts', format: 'cjs'})
  const evaluate = new Function('module', 'require', code)
  return (stubs = {}) => {
    const module = {exports: {}}
    evaluate(module, id => stubs[id] ?? require(id))
    return module.exports
  }
}

const loadRegistry = await load('../src/services/pluginRegistry.ts')
const {applicationRoutes} = (await load('../src/features/plugins/serviceRoutes.ts'))({
  '../../services/applicationServiceRoutes.json': JSON.parse(await readFile(new URL('../src/services/applicationServiceRoutes.json', import.meta.url), 'utf8')),
  './context': {}
})
const {describePluginPermissionScope} = (await load('../src/features/plugins/pluginPermissionScope.ts'))({'./serviceRoutes': {applicationRoutes}})
const id = 'bilimusic.daily'
const play = {name: 'player.control', scope: {actions: ['play']}}
const queue = {name: 'player.queue.write', scope: {actions: ['add']}}
const artwork = {
  name: 'http.request',
  required: false,
  scope: {allow: [{origin: 'https://p1.music.126.net', pathPrefix: '/', methods: ['GET']}]}
}

function fixture(previousGrants, previousPermissions = [play, artwork], nextArtwork = artwork) {
  const calls = []
  const entry = {
    id,
    name: '每日推荐',
    releases: [
      {version: '2.0.0', format: 'bmplugin/1', permissions: [play, queue, nextArtwork, {name: 'audio.capture', platforms: ['windows']}]},
      {version: '1.0.0', format: 'bmplugin/1', permissions: previousPermissions}
    ]
  }
  const snapshot = {
    status: 'online',
    platform: 'macos',
    catalog: {plugins: [entry], revoked: [], authors: []},
    installed: previousGrants ? [{entry, package: {id, version: '1.0.0'}, executable: true, grants: previousGrants}] : []
  }
  const {usePluginStore: store} = loadRegistry({
    '@tauri-apps/api/core': {
      isTauri: () => true,
      invoke: async (command, args) => {
        calls.push({command, args})
        return command === 'plugin_market_stats' ? {} : snapshot
      }
    },
    '../shared/version': {},
    '../../packages/plugin-sdk/webview.mjs': {meetsWebViewMinimum},
    './platform': {},
    './permissionLabels.generated': {permissionLabels: {}},
    './pluginMarketDisplay': {},
    './themeStorage': {
      removeThemePreferences: async plugin => {
        calls.push({command: 'removePreferences', args: {id: plugin}})
      }
    },
    './pluginPrivateStorage': {legacyPluginStorage: () => undefined, clearLegacyPluginStorage: () => {}}
  })
  store.setState({snapshot})
  return {store, calls}
}

test('install sends required and default-selected optional grants only after the user confirms', async () => {
  const {store, calls} = fixture()
  const cancelled = store.getState().install(id, '2.0.0')
  const prompt = store.getState().permissionConsent
  assert.equal(prompt.action, 'install')
  assert.deepEqual(prompt.permissions, [play, queue, artwork])
  assert.deepEqual(calls, [])
  prompt.finish(false)
  assert.equal(await cancelled, false)
  assert.deepEqual(calls, [])

  const accepted = store.getState().install(id, '2.0.0')
  store.getState().permissionConsent.finish(true)
  assert.equal(await accepted, true)
  assert.deepEqual(calls[0], {
    command: 'plugin_executable_install',
    args: {
      id,
      version: '2.0.0',
      grants: [play, queue, {name: artwork.name, scope: artwork.scope}],
      legacyStorage: undefined
    }
  })
})

test('an optional grant can be unchecked without removing required grants', async () => {
  const {store, calls} = fixture()
  const accepted = store.getState().install(id, '2.0.0')
  store.getState().permissionConsent.finish(true, [artwork.name, play.name])
  assert.equal(await accepted, true)
  assert.deepEqual(calls[0].args.grants, [play, queue])
})

test('updates ask about newly required scopes and keep matching earlier grants', async () => {
  const previousArtwork = {name: artwork.name, scope: artwork.scope}
  const {store, calls} = fixture([play, previousArtwork])
  const update = store.getState().install(id, '2.0.0')
  const {action, permissions, finish} = store.getState().permissionConsent
  assert.equal(action, 'update')
  assert.deepEqual(permissions, [queue])
  finish(true)
  assert.equal(await update, true)
  assert.deepEqual(calls[0].args.grants, [play, queue, previousArtwork])
})

test('updates leave an existing ungranted optional permission off and offer a new permission checked', async () => {
  const existing = fixture([play, queue])
  assert.equal(await existing.store.getState().install(id, '2.0.0'), true)
  assert.equal(existing.store.getState().permissionConsent, undefined)
  assert.deepEqual(existing.calls[0].args.grants, [play, queue])

  const updated = fixture([play, queue], [play, queue])
  const operation = updated.store.getState().install(id, '2.0.0')
  assert.deepEqual(updated.store.getState().permissionConsent.permissions, [artwork])
  updated.store.getState().permissionConsent.finish(true)
  assert.equal(await operation, true)
  assert.deepEqual(updated.calls[0].args.grants, [play, queue, {name: artwork.name, scope: artwork.scope}])
})

test('updates inherit narrowed scopes and request confirmation for an expanded optional scope', async () => {
  const origin = artwork.scope.allow[0]
  const wider = {name: artwork.name, scope: {allow: [origin, {...origin, origin: 'https://p2.music.126.net'}]}}
  const expanded = {...wider, required: false}
  const existing = fixture([play, queue, wider], [play, queue, expanded])
  assert.equal(await existing.store.getState().install(id, '2.0.0'), true)
  assert.equal(existing.store.getState().permissionConsent, undefined)
  assert.deepEqual(existing.calls[0].args.grants[2], {name: artwork.name, scope: artwork.scope})

  const updated = fixture([play, queue, {name: artwork.name, scope: artwork.scope}], [play, queue, artwork], expanded)
  const operation = updated.store.getState().install(id, '2.0.0')
  assert.deepEqual(updated.store.getState().permissionConsent.permissions, [expanded])
  updated.store.getState().permissionConsent.finish(true, [artwork.name])
  assert.equal(await operation, true)
  assert.deepEqual(updated.calls[0].args.grants, [play, queue])
})

test('a cancelled or superseded optional permission cannot be granted', async () => {
  const {store, calls} = fixture([])
  const controller = new AbortController()
  const pending = store.getState().grantPermission(id, artwork, controller.signal)
  const prompt = store.getState().permissionConsent
  assert.equal(prompt.name, '每日推荐')
  assert.equal(prompt.action, 'grant')
  assert.deepEqual(prompt.permissions, [artwork])
  assert.equal(await store.getState().grantPermission(id, artwork), false)
  controller.abort()
  prompt.finish(true)
  assert.equal(await pending, false)
  assert.equal(store.getState().permissionConsent, undefined)
  assert.deepEqual(calls, [])

  const next = store.getState().grantPermission(id, artwork)
  store.getState().permissionConsent.finish(true)
  assert.equal(await next, true)
  assert.deepEqual(calls[0], {command: 'plugin_executable_grant', args: {id, grant: {name: artwork.name, scope: artwork.scope}}})
})

test('grantPermission reports a user-wait window only while its consent dialog is shown', async () => {
  const {store} = fixture([])
  const events = []
  const wait = {
    async open() {
      events.push(`open:${store.getState().permissionConsent?.action ?? 'none'}`)
    },
    async close() {
      events.push(`close:${store.getState().permissionConsent?.action ?? 'none'}`)
    }
  }
  const pending = store.getState().grantPermission(id, artwork, undefined, wait)
  assert.deepEqual(events, ['open:grant'])
  assert.equal(store.getState().permissionConsent.action, 'grant')
  store.getState().permissionConsent.finish(true)
  assert.equal(await pending, true)
  assert.deepEqual(events, ['open:grant', 'close:none'])
})

test('grantPermission skips the wait window when its consent dialog cannot be shown', async () => {
  const {store} = fixture([])
  let opened = 0
  const wait = {
    async open() {
      opened += 1
    },
    async close() {}
  }
  store.setState({busy: 'install'})
  assert.equal(await store.getState().grantPermission(id, artwork, undefined, wait), false)
  store.setState({busy: undefined})
  const existing = store.getState().grantPermission(id, artwork)
  assert.equal(store.getState().permissionConsent.action, 'grant')
  assert.equal(await store.getState().grantPermission(id, artwork, undefined, wait), false)
  assert.equal(opened, 0)
  store.getState().permissionConsent.finish(false)
  assert.equal(await existing, false)
  const controller = new AbortController()
  controller.abort()
  assert.equal(await store.getState().grantPermission(id, artwork, controller.signal, wait), false)
  assert.equal(opened, 0)
})

test('a failed wait report closes the permission consent dialog', async () => {
  const {store, calls} = fixture([])
  let closed = 0
  const wait = {
    async open() {
      throw Object.assign(new Error('插件请求超时'), {code: 'timeout'})
    },
    async close() {
      closed += 1
    }
  }
  assert.equal(await store.getState().grantPermission(id, artwork, undefined, wait), false)
  assert.equal(store.getState().permissionConsent, undefined)
  assert.equal(closed, 1)
  assert.deepEqual(calls, [])
})

test('scope descriptions explain known operations and keep exact third-party ranges visible', () => {
  assert.deepEqual(describePluginPermissionScope({providers: ['netease'], actions: ['play', 'library.custom']}), [
    {label: '服务', value: '网易云音乐'},
    {label: '操作', value: '播放指定歌曲、library.custom'}
  ])
  assert.deepEqual(describePluginPermissionScope({routes: ['netease.daily-songs', 'vendor.external']}), [{label: '服务功能', value: '网易云音乐每日推荐、vendor.external'}])
  assert.deepEqual(describePluginPermissionScope(artwork.scope), [{label: 'GET', value: 'https://p1.music.126.net/'}])
  assert.deepEqual(describePluginPermissionScope({types: ['video'], maxDurationMs: 750}), [
    {label: '类型', value: 'video'},
    {label: '最长时长', value: '0.75 秒'}
  ])
})

test('each built-in account operation has a distinct user-facing permission label', () => {
  const routes = [...applicationRoutes].filter(([, route]) => route.provider === 'netease' && route.kind === 'account')
  const names = routes.map(([, route]) => route.label)
  assert.equal(new Set(names).size, routes.length)
  for (const [id, operation] of routes) {
    assert.match(operation.label, /^网易云音乐./u)
    assert.deepEqual(describePluginPermissionScope({routes: [id]}), [{label: '服务功能', value: operation.label}])
  }
  assert.deepEqual(describePluginPermissionScope({routes: ['netease.cloud-songs', 'netease.user-playlists', 'netease.song-detail']}), [{label: '服务功能', value: '网易云音乐云盘曲目、网易云音乐个人歌单列表、网易云音乐歌曲详情'}])
})

test('diagnostic NetEase routes expose only their approved labels and fixed inputs', () => {
  const entitlement = applicationRoutes.get('netease.account-entitlement')
  const daily = applicationRoutes.get('netease.daily-songs-diagnostic')
  assert.equal(entitlement?.provider, 'netease')
  assert.equal(entitlement?.kind, 'account')
  assert.equal(entitlement?.parameters, undefined)
  assert.equal(entitlement?.paramParameters, undefined)
  assert.equal(entitlement?.pathParameters, undefined)
  assert.equal(daily?.provider, 'netease')
  assert.equal(daily?.kind, 'account')
  assert.deepEqual(daily?.parameters, {limit: '30', offset: '0', total: 'true', n: '1000'})
  assert.equal(daily?.paramParameters, undefined)
  assert.equal(daily?.pathParameters, undefined)
  assert.deepEqual(describePluginPermissionScope({routes: ['netease.account-entitlement']}), [{label: '服务功能', value: '网易云音乐账号会员权益'}])
  assert.deepEqual(describePluginPermissionScope({routes: ['netease.daily-songs-diagnostic']}), [{label: '服务功能', value: '网易云音乐每日推荐诊断'}])
  assert.deepEqual(describePluginPermissionScope({routes: ['netease.account-entitlement', 'netease.daily-songs-diagnostic']}), [{label: '服务功能', value: '网易云音乐账号会员权益、网易云音乐每日推荐诊断'}])
})

test('uninstall only erases wallpaper data on explicit opt-out of retaining private data', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
  Object.defineProperty(globalThis, 'indexedDB', {value: {}, configurable: true})
  try {
    for (const retain of [true, false]) {
      const {store, calls} = fixture([play])
      assert.equal(await store.getState().uninstall(id, retain), true)
      assert.deepEqual(
        calls.filter(item => item.command === 'removePreferences'),
        retain ? [] : [{command: 'removePreferences', args: {id}}]
      )
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, 'indexedDB', previous)
    else delete globalThis.indexedDB
  }
})
