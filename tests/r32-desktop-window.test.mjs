import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {build} from 'esbuild'
import {METHODS, PERMISSIONS, WINDOW_FEATURES, permissionsForCall, validateArgs, validateManifest} from '../packages/plugin-sdk/contract.mjs'

const permissions = JSON.parse(await readFile('packages/plugin-sdk/permissions.json', 'utf8'))

const {
  outputFiles: [registryBundle]
} = await build({
  entryPoints: ['src/services/pluginRegistry.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  packages: 'external'
})
const registryModule = {exports: {}}
new Function('module', 'require', registryBundle.text)(registryModule, createRequire(import.meta.url))
const {pluginCapability, pluginReleases, supportsPluginPermission} = registryModule.exports

const desktop = ['macos', 'windows', 'linux']
const allPlatforms = [...desktop, 'ios', 'android', 'car', 'harmony']

function authorManifest(id, platforms, permission) {
  return validateManifest({
    format: 'bmplugin/1',
    id,
    version: '1.0.0',
    hostApiVersion: 2,
    minAppVersion: '0.6.2',
    platforms,
    entry: 'code/main.js',
    permissions: [permission],
    contributes: {
      commands: [{id: 'open-desk-lyrics', title: '打开独立歌词窗'}]
    }
  })
}

function releaseOf(manifest) {
  return {
    version: manifest.version,
    minAppVersion: manifest.minAppVersion,
    platforms: manifest.platforms,
    permissions: manifest.permissions,
    format: manifest.format,
    hostApiVersion: manifest.hostApiVersion,
    changelog: ['sample']
  }
}

function entryFor(manifest) {
  return {
    id: manifest.id,
    name: manifest.id,
    author: manifest.id.split('.')[0],
    description: 'window sample',
    category: 'tool',
    keywords: [],
    screenshots: [],
    releases: [releaseOf(manifest)]
  }
}

test('window.floating is a desktop-only registered permission with stable methods', () => {
  const entry = permissions.find(item => item.name === 'window.floating')
  assert.ok(entry)
  assert.deepEqual(entry.platforms, {include: desktop})
  assert.equal(entry.risk, 'medium')
  assert.equal(entry.introducedIn, '0.6.2')
  assert.equal(PERMISSIONS.includes('window.floating'), true)
  for (const method of ['window.create', 'window.update', 'window.setAlwaysOnTop', 'window.setClickThrough', 'window.setPosition', 'window.setTransparent', 'window.close']) {
    assert.equal(METHODS[method].permission, 'window.floating')
    assert.deepEqual(permissionsForCall(method, []), ['window.floating'])
  }
  for (const feature of ['window.floating', 'window.floating.alwaysOnTop', 'window.floating.clickThrough', 'window.floating.position', 'window.floating.transparent']) {
    assert.equal(WINDOW_FEATURES.includes(feature), true)
  }
})

test('window arguments reject external URLs, unknown fields and invalid presentation data', () => {
  const frame = {
    id: 'track-1',
    title: 'Song',
    artist: 'Singer',
    lines: [{timeMs: 0, text: 'Hello', translation: '你好', words: [{text: 'Hello', startTimeMs: 0, endTimeMs: 500}]}],
    position: 1.25,
    rate: 1,
    playing: true,
    biasMs: 0,
    theme: 'light',
    fontSize: 28,
    activeColor: '#51dbea',
    inactiveColor: '#82909e',
    alignment: 'center',
    language: 'bilingual',
    subtitles: false
  }
  assert.doesNotThrow(() => validateArgs('window.create', [{area: 'floating-lyrics', position: {x: 10, y: 20, width: 720, height: 176}, alwaysOnTop: true, clickThrough: false, transparent: true}]))
  assert.doesNotThrow(() => validateArgs('window.update', ['handle', frame]))
  assert.doesNotThrow(() => validateArgs('window.setPosition', ['handle', {x: -10, y: 20, width: 720, height: 176}]))
  const invalid = {code: 'invalid_argument'}
  for (const call of [
    ['window.create', [{area: 'floating-lyrics', url: 'https://example.com/lyrics.html'}]],
    ['window.create', [{area: 'https://example.com'}]],
    ['window.create', [{area: 'floating-lyrics', position: {x: 0, y: 0, width: 10, height: 10}}]],
    ['window.update', ['handle', {...frame, url: 'https://example.com'}]],
    ['window.update', ['handle', {...frame, lines: [{timeMs: 0, text: 'Hi', src: 'https://example.com'}]}]],
    ['window.update', ['handle', {...frame, activeColor: 'red'}]],
    ['window.update', ['handle', {...frame, theme: 'system'}]],
    ['window.update', ['handle', {...frame, position: -1}]],
    ['window.update', ['handle', {...frame, lines: Array.from({length: 401}, (_, index) => ({timeMs: index, text: 'line'}))}]],
    ['window.setPosition', ['handle', {x: 100001, y: 0}]],
    ['window.setAlwaysOnTop', ['handle', 'yes']]
  ]) {
    assert.throws(() => validateArgs(...call), invalid, call[0])
  }
})

test('single-platform and cross-platform optional authors select compatible releases per target', () => {
  const windowsOnly = authorManifest('author-a.windows-lyrics', ['windows'], {name: 'window.floating'})
  const windowsOnlyEntry = entryFor(windowsOnly)
  const windowsSnapshot = {catalog: {authors: [], plugins: [windowsOnlyEntry], revoked: []}, status: 'online', installed: [], platform: 'windows', appVersion: '0.6.2', executableHost: true, executablePermissions: ['window.floating']}
  const macsSnapshot = {...windowsSnapshot, platform: 'macos'}
  assert.equal(pluginReleases(windowsSnapshot, windowsOnlyEntry).installable?.version, '1.0.0')
  assert.equal(pluginReleases(macsSnapshot, windowsOnlyEntry).incompatible, 'platform')
  assert.equal(pluginReleases({...windowsSnapshot, platform: 'android', executablePermissions: []}, windowsOnlyEntry).incompatible, 'platform')

  const crossPlatform = authorManifest('author-b.cross-lyrics', allPlatforms, {name: 'window.floating', required: false, platforms: desktop})
  const crossEntry = entryFor(crossPlatform)
  const desktopSnapshot = {...windowsSnapshot, platform: 'macos', catalog: {authors: [], plugins: [crossEntry], revoked: []}}
  const mobileSnapshot = {...desktopSnapshot, platform: 'android', executablePermissions: []}
  assert.equal(pluginReleases(desktopSnapshot, crossEntry).installable?.version, '1.0.0')
  assert.equal(pluginReleases(mobileSnapshot, crossEntry).installable?.version, '1.0.0')
  assert.equal(supportsPluginPermission(desktopSnapshot, 'window.floating', crossPlatform), true)
  assert.equal(supportsPluginPermission(mobileSnapshot, 'window.floating', crossPlatform), false)
  assert.deepEqual(pluginCapability(mobileSnapshot, {name: 'window.floating', required: false, platforms: desktop}, crossPlatform, false), {available: false, granted: false, reason: 'platform_excluded'})
  assert.deepEqual(pluginCapability(desktopSnapshot, {name: 'window.floating', required: false, platforms: desktop}, crossPlatform, false), {available: true, granted: false, reason: 'permission_required'})
  assert.deepEqual(pluginCapability(desktopSnapshot, {name: 'window.floating', required: false, platforms: desktop}, crossPlatform, true), {available: true, granted: true})
})

test('host and production window wiring keep authorization native and reuse floating lyrics', async () => {
  const windowSource = await readFile('src-tauri/src/interface/plugin_window.rs', 'utf8')
  const windowProduction = windowSource.split('#[cfg(test)]\nmod tests')[0]
  const floatingSource = await readFile('src-tauri/src/floating_lyrics.rs', 'utf8')
  const platformSource = await readFile('src-tauri/src/interface/plugin_platform.rs', 'utf8')
  const routerSource = await readFile('src-tauri/src/interface/plugin_capability_router.rs', 'utf8')
  const hostSource = await readFile('src/features/plugins/host.ts', 'utf8')
  const windowComponent = await readFile('src/features/lyrics/FloatingLyricsWindow.tsx', 'utf8')
  const mainSource = await readFile('src/main.tsx', 'utf8')
  assert.match(windowSource, /fn verify_owner/)
  assert.match(windowSource, /owner\.is_current\(app\)/)
  assert.match(windowSource, /executable_release_authorized/)
  assert.match(windowSource, /current_account\(app\)/)
  assert.match(windowSource, /WINDOW_TTL_MS/)
  assert.match(windowSource, /deny_unknown_fields/)
  assert.match(windowSource, /window\.floating/)
  assert.doesNotMatch(windowProduction, /WebviewUrl::External|https?:\/\//)
  assert.match(floatingSource, /create_plugin_lyrics_window/)
  assert.match(floatingSource, /WebviewUrl::App\("index\.html\?window=plugin-lyrics"/)
  assert.match(platformSource, /plugin_window::release_instance/)
  assert.match(platformSource, /HostCapabilityRouter/)
  assert.match(routerSource, /super::plugin_window::direct_adapter\(\)/)
  assert.match(hostSource, /WINDOW_FEATURES/)
  assert.match(hostSource, /windowFeaturesFor\(snapshot\.platform\)/)
  assert.match(windowComponent, /plugin-window-frame/)
  assert.match(windowComponent, /plugin_window_snapshot|pluginWindowSnapshot/)
  assert.match(windowComponent, /plugin_window_close|pluginWindowClose/)
  assert.match(mainSource, /PluginLyricsWindow/)
  assert.equal(await readFile('src-tauri/capabilities/plugin-lyrics-window.json', 'utf8').then(text => JSON.parse(text).windows[0]), 'plugin-lyrics-*')
})

test('independent window reuses host-validated R30 effects, local clock anchors and revocation cleanup', async () => {
  const windowSource = await readFile('src-tauri/src/interface/plugin_window.rs', 'utf8')
  const windowProduction = windowSource.split('#[cfg(test)]\nmod tests')[0]
  const platformSource = await readFile('src-tauri/src/interface/plugin_platform.rs', 'utf8')
  const pluginsSource = await readFile('src-tauri/src/interface/plugins.rs', 'utf8')
  const windowComponent = await readFile('src/features/lyrics/FloatingLyricsWindow.tsx', 'utf8')
  const stageComponent = await readFile('src/features/lyrics/PluginLyricsStage.tsx', 'utf8')
  const hostPublisher = await readFile('src/features/lyrics/pluginWindowHost.ts', 'utf8')
  const floatingRuntime = await readFile('src/features/lyrics/floatingLyricsRuntime.ts', 'utf8')
  const stageProtocol = await readFile('src/features/lyrics/pluginWindowStage.ts', 'utf8')
  const bindings = await readFile('src/services/bindings.gen.ts', 'utf8')
  assert.match(windowProduction, /MIN_UPDATE_INTERVAL_MS/)
  assert.match(windowProduction, /rate_limited/)
  assert.match(windowProduction, /plugin_window_host_stage/)
  assert.match(windowProduction, /plugin_window_host_clock/)
  assert.match(windowProduction, /plugin_window_activity/)
  assert.match(windowProduction, /fn resolve_stage_request/)
  assert.match(windowProduction, /fn stage_authorized/)
  assert.match(windowProduction, /fn release_plugin/)
  assert.match(windowProduction, /fn release_all/)
  assert.match(windowProduction, /fn clear_stage_for_plugin/)
  assert.match(windowProduction, /deny_unknown_fields/)
  assert.match(windowProduction, /main_window\(&window\)\?/)
  assert.match(platformSource, /release_plugin_effect/)
  assert.match(platformSource, /release_all/)
  assert.match(pluginsSource, /release_plugin_windows\(window\.app_handle\(\), &id\)/)
  assert.match(stageComponent, /createLyricStageController/)
  assert.match(stageComponent, /extensionResolver/)
  assert.match(windowComponent, /plugin-window-stage/)
  assert.match(windowComponent, /plugin-window-clock/)
  assert.match(windowComponent, /plugin-window-frame/)
  assert.match(hostPublisher, /plugin_window_host_stage/)
  assert.match(hostPublisher, /plugin_window_host_clock/)
  assert.match(floatingRuntime, /pluginWindowHost/)
  assert.match(stageProtocol, /buildHostStageRequest/)
  assert.match(stageProtocol, /buildHostClock/)
  assert.match(bindings, /pluginWindowHostStage/)
  assert.match(bindings, /pluginWindowHostClock/)
  assert.match(bindings, /pluginWindowActivity/)
  // The window implementation stays generic: no plugin id or effect name branches.
  for (const source of [windowProduction, stageComponent, hostPublisher, stageProtocol]) {
    assert.doesNotMatch(source, /luna\.type|river\.motion|studio\.split|author-a\.|author-b\./)
  }
})
