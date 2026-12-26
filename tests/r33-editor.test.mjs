import assert from 'node:assert/strict'
import {readFile, readdir} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const dom = installDom()
const require = createRequire(import.meta.url)
const {cleanup, fireEvent, render, waitFor, within} = await import('@testing-library/react')
const React = require('react')

const previewTrack = {
  id: 'track:1',
  title: '清梦测试曲',
  artist: '测试歌手',
  coverUrl: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"/>',
  liked: false,
  durationSeconds: 120
}
const nextPreviewTrack = {
  id: 'track:2',
  title: '下一首测试曲',
  artist: '测试歌手',
  coverUrl: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"/>',
  liked: false,
  durationSeconds: 180
}
function resetPlayer() {
  globalThis.__r33Player.calls = []
  globalThis.__r33Player.favoriteEvents = 0
  globalThis.__r33Player.state = {
    current: {...previewTrack},
    queue: [{...previewTrack}, {...nextPreviewTrack}],
    status: 'playing',
    progressSeconds: 12,
    durationSeconds: 120,
    volume: 0.5,
    muted: false,
    queueOpen: false,
    shuffled: false,
    repeatMode: 'off',
    rate: 1,
    resumeThresholdSeconds: 30,
    toggle: async () => {
      globalThis.__r33Player.calls.push(['toggle'])
      globalThis.__r33Player.state.status = globalThis.__r33Player.state.status === 'playing' ? 'paused' : 'playing'
    },
    previous: async () => {
      globalThis.__r33Player.calls.push(['previous'])
    },
    next: async () => {
      globalThis.__r33Player.calls.push(['next'])
    },
    seek: seconds => {
      globalThis.__r33Player.calls.push(['seek', seconds])
      globalThis.__r33Player.state.progressSeconds = seconds
    },
    setVolume: value => {
      globalThis.__r33Player.calls.push(['setVolume', value])
      globalThis.__r33Player.state.volume = value
    },
    toggleQueue: () => {
      globalThis.__r33Player.calls.push(['toggleQueue'])
      globalThis.__r33Player.state.queueOpen = !globalThis.__r33Player.state.queueOpen
    },
    cyclePlaybackMode: () => {
      globalThis.__r33Player.calls.push(['cyclePlaybackMode'])
      const state = globalThis.__r33Player.state
      if (state.shuffled) Object.assign(state, {shuffled: false, repeatMode: 'off'})
      else if (state.repeatMode === 'off') state.repeatMode = 'all'
      else if (state.repeatMode === 'all') state.repeatMode = 'one'
      else Object.assign(state, {shuffled: true, repeatMode: 'all'})
    }
  }
}
globalThis.__r33Player = {
  state: {},
  hooks: [],
  calls: [],
  favoriteEvents: 0
}
resetPlayer()
window.addEventListener('bilimusic-favorite-toggle', () => {
  globalThis.__r33Player.favoriteEvents++
})
const playerCode = `
  export const logicalPlaybackIdentity = () => "test-session"
  export const playbackClock = () => globalThis.__r33Player.state.progressSeconds
  export const entryPlayer = {}
  export const usePlayerStore = selector => {
    globalThis.__r33Player.hooks.push(selector)
    return selector(globalThis.__r33Player.state)
  }
  usePlayerStore.getState = () => globalThis.__r33Player.state
  usePlayerStore.setState = patch => {
    globalThis.__r33Player.state = {...globalThis.__r33Player.state, ...(typeof patch === 'function' ? patch(globalThis.__r33Player.state) : patch)}
  }
`
const selectStub = `
  import {createElement} from 'react'
  export function Select({id, label, value, options, onChange, disabled}) {
    return createElement('select', {id, 'aria-label': label, value, disabled, onChange: event => onChange(event.target.value)}, options.map(option => createElement('option', {key: option.value, value: option.value, disabled: option.disabled}, option.label)))
  }
`
const dialogStub = `
  import {createElement} from 'react'
  export function SharedDialog({title, children, onClose}) {
    return createElement('div', {role: 'dialog', 'aria-label': title}, createElement('button', {type: 'button', 'aria-label': '关闭弹窗', onClick: onClose}, '关闭'), children)
  }
`
const bundle = await build({
  stdin: {
    contents: `
      export {CompositionEditor, CompositionEditorDialog} from './src/features/settings/PlayerCompositionSettings'
      export * as visual from './src/features/visual/index'
      export {VisualLayoutView} from './src/features/visual/VisualLayoutView'
      export {advanceAccountEpoch} from './src/services/accountScope'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom'],
  logLevel: 'silent',
  plugins: [
    {
      name: 'r33-editor-mocks',
      setup(builder) {
        builder.onResolve({filter: /\/playerStore$/}, () => ({path: 'player-store', namespace: 'r33e'}))
        builder.onResolve({filter: /\/SharedDialog$/}, () => ({path: 'shared-dialog', namespace: 'r33e'}))
        builder.onResolve({filter: /\/Select$/}, () => ({path: 'select', namespace: 'r33e'}))
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'tauri', namespace: 'r33e'}))
        builder.onResolve({filter: /^@tauri-apps\/api\/(?:event|window)$/}, args => ({path: args.path, namespace: 'r33e'}))
        builder.onResolve({filter: /\.css$/}, () => ({path: 'css-stub', namespace: 'r33e'}))
        builder.onLoad({filter: /.*/, namespace: 'r33e'}, args => {
          if (args.path === 'player-store') return {contents: playerCode, loader: 'js'}
          if (args.path === 'select') return {contents: selectStub, loader: 'js'}
          if (args.path === 'shared-dialog') return {contents: dialogStub, loader: 'js'}
          if (args.path === 'css-stub') return {contents: '', loader: 'js'}
          if (args.path === '@tauri-apps/api/event') return {contents: 'export const listen = async () => () => undefined; export const emitTo = async () => undefined', loader: 'js'}
          if (args.path === '@tauri-apps/api/window') return {contents: 'export const getCurrentWindow = () => ({startDragging: async () => undefined})', loader: 'js'}
          return {contents: 'export const invoke = async () => null; export const isTauri = () => false', loader: 'js'}
        })
      }
    }
  ]
})
const api = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, module, module.exports)
  return module.exports
})()

const readJson = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'))

const VISUAL_STATE_KEY = 'bilimusic.visual.state.v2'
const VISUAL_STATE_LOCK_KEY = 'bilimusic.visual.state.v2.lock'
const CLEAR_DREAM_TURNTABLE_KEY = 'clear.dream/presets/player|layout:player|player.accessory|clear.dream/widgets/turntable'
const CLEAR_DREAM_GLOW_IDENTITY = {
  compositionRef: 'clear.dream/presets/player',
  target: 'layout:player',
  instancePath: 'player.accessory',
  contributionRef: 'clear.dream/widgets/turntable',
  param: 'glow'
}

function clearDreamGlowContext() {
  const selection = api.visual.getVisualSelection()
  return {platform: selection.platform, device: selection.device, ...(selection.window ? {window: selection.window} : {})}
}

function assertClearDreamGlowInstance() {
  const selection = api.visual.getVisualSelection()
  const composition = api.visual.getVisualComposition()
  assert.equal(api.visual.visualInstanceParamEntryKey(CLEAR_DREAM_GLOW_IDENTITY), CLEAR_DREAM_TURNTABLE_KEY)
  const matches = api.visual.collectVisualParamInstances(selection, {composition}).filter(instance => instance.key === CLEAR_DREAM_TURNTABLE_KEY)
  assert.equal(matches.length, 1)
  assert.equal(matches[0].stable, true)
  assert.equal(matches[0].ambiguous, false)
  assert.equal(matches[0].compositionRef, 'clear.dream/presets/player')
  assert.equal(matches[0].target, 'layout:player')
  assert.equal(matches[0].instancePath, 'player.accessory')
  assert.equal(matches[0].contributionRef, 'clear.dream/widgets/turntable')
}

function assertClearDreamGlow(value) {
  assertClearDreamGlowInstance()
  const selection = api.visual.getVisualSelection()
  const composition = api.visual.getVisualComposition()
  const context = clearDreamGlowContext()
  const resolved = api.visual.resolveVisualInstanceParam(selection, composition, CLEAR_DREAM_GLOW_IDENTITY, {context})
  assert.equal(resolved?.found, true)
  assert.equal(resolved?.value, value)
  assert.equal(resolved?.source, 'override')
  assert.equal(resolved?.scope, 'desktop')
  const resolvedList = api.visual.resolveVisualInstanceParams(selection, composition, {context})
  const match = resolvedList.find(
    item =>
      item.identity.compositionRef === CLEAR_DREAM_GLOW_IDENTITY.compositionRef &&
      item.identity.target === CLEAR_DREAM_GLOW_IDENTITY.target &&
      item.identity.instancePath === CLEAR_DREAM_GLOW_IDENTITY.instancePath &&
      item.identity.contributionRef === CLEAR_DREAM_GLOW_IDENTITY.contributionRef &&
      item.identity.param === 'glow'
  )
  assert.equal(match?.value, value)
  assert.equal(match?.source, 'override')
}

function openCategory(view, id) {
  const button = view.container.querySelector(`[data-focus="composition-category-${id}"]`)
  assert.ok(button, `missing composition category ${id}`)
  if (button.getAttribute('aria-expanded') !== 'true') fireEvent.click(button)
  assert.equal(view.container.querySelector(`[data-focus="composition-category-${id}"]`)?.getAttribute('aria-expanded'), 'true')
  return button
}

function categoryPanel(view, id) {
  const panel = view.container.querySelector(`#composition-panel-${id}`)
  assert.ok(panel, `missing composition panel ${id}`)
  return panel
}

function assertBuiltinPlayerLayout() {
  const resolved = api.visual.resolveVisualSurfaceLayout(api.visual.getVisualSelection(), api.visual.getVisualComposition(), 'player')
  assert.equal(resolved?.entry.kind, 'builtin')
  assert.equal(resolved?.layoutRef, 'builtin/player@1')
}

async function openMoreMenu(view) {
  const trigger = view.getByRole('button', {name: '更多搭配操作'})
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger)
  return await view.findByRole('menu', {name: '更多搭配操作'})
}

async function runMoreMenuAction(view, name) {
  const menu = await openMoreMenu(view)
  fireEvent.click(within(menu).getByRole('menuitem', {name}))
}

function diffPanel(view) {
  const panel = view.container.querySelector('.composition-diff-panel')
  assert.ok(panel)
  return panel
}

async function setupHost(options = {}) {
  const {withPlugins = true, globalPreset = withPlugins} = options
  const extensions = []
  const documents = new Map()
  if (withPlugins) {
    for (const dir of await readdir(new URL('../plugins/visual', import.meta.url))) {
      let manifest
      try {
        manifest = await readJson(`../plugins/visual/${dir}/manifest.json`)
      } catch {
        continue
      }
      const grants = (manifest.permissions ?? []).map(permission => ({name: permission.name}))
      const digest = `${dir}-digest`
      extensions.push({manifest, grants, digest})
      for (const category of ['layouts', 'widgets', 'effects', 'presets']) {
        for (const item of manifest.contributes?.[category] ?? []) {
          documents.set(`${manifest.id}/${category}/${item.id}`, {digest, document: await readJson(`../plugins/visual/${dir}/${item.entry}`)})
        }
      }
    }
  }
  const values = new Map()
  const writes = []
  const control = {failWrites: false}
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => {
      if (control.failWrites) throw new Error('storage write failed')
      values.set(key, String(value))
      if (key !== VISUAL_STATE_LOCK_KEY) writes.push({key, value: String(value)})
    },
    removeItem: key => values.delete(key)
  }
  const stop = api.visual.installVisualHost({
    storage,
    loadDocument: async request => {
      const found = documents.get(`${request.pluginId}/${request.category}/${request.id}`)
      if (!found) throw Object.assign(new Error('not found'), {code: 'not_found'})
      return {digest: request.digest, document: structuredClone(found.document)}
    }
  })
  const stopComposition = api.visual.installVisualComposition({storage})
  await api.visual.refreshVisualExtensions(extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
  await api.visual.whenVisualSelectionSettled()
  if (globalPreset) {
    await api.visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'clear.dream/presets/player'})
    await api.visual.whenVisualSelectionSettled()
  }
  return {stop, stopComposition, storage, values, writes, control}
}

test.afterEach(async () => {
  cleanup()
  await new Promise(resolve => setTimeout(resolve, 20))
})
test.after(() => removeDom(dom))

test('composition editor previews regions, edits params, reorders with undo/apply and restores defaults', async t => {
  const host = await setupHost()
  t.after(() => {
    host.stop()
    host.stopComposition()
  })
  const view = render(React.createElement(api.CompositionEditor))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-region[data-region-id="player.lyrics"]')))
  assert.ok(view.getByRole('region', {name: '实时预览'}) || view.container.querySelector('.composition-stage'))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-preview-surface [data-region="player.lyrics"]')))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-preview-surface .visual-turntable')))
  assert.equal(view.getByRole('button', {name: '我的搭配'}).getAttribute('aria-pressed'), 'true')
  assert.equal(view.getByRole('button', {name: '默认'}).getAttribute('aria-pressed'), 'false')

  openCategory(view, 'advanced')
  const glow = view.getByLabelText('光晕强度')
  fireEvent.change(glow, {target: {value: '0.8'}})
  await waitFor(() => assert.match(view.container.textContent, /player\.accessory · glow/))
  const writesBeforeApply = host.writes.length
  fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
  await waitFor(() => assert.equal(api.visual.getVisualComposition().instanceParams?.desktop?.[CLEAR_DREAM_TURNTABLE_KEY]?.glow, 0.8))
  assert.equal(api.visual.getVisualComposition().paramsByScope?.desktop, undefined)
  assert.deepEqual(api.visual.getVisualComposition().params, {})
  assertClearDreamGlow(0.8)
  assert.equal(host.writes.length, writesBeforeApply + 1)
  assert.equal(host.writes.at(-1).key, VISUAL_STATE_KEY)
  const persisted = JSON.parse(host.values.get(VISUAL_STATE_KEY))
  assert.equal(persisted.version, 2)
  assert.equal(persisted.composition.instanceParams?.desktop?.[CLEAR_DREAM_TURNTABLE_KEY]?.glow, 0.8)
  assert.equal(persisted.composition.paramsByScope?.desktop, undefined)
  assert.deepEqual(persisted.composition.params, {})
  assert.equal(host.values.get('bilimusic.visual.composition.v1'), undefined)
  assert.equal(api.visual.getVisualSelection().byTarget.preset.reference, 'clear.dream/presets/player')

  openCategory(view, 'layout')
  fireEvent.click(view.getByRole('button', {name: '上移 player.title'}))
  await waitFor(() => assert.match(view.container.textContent, /1 项改动未应用/))
  openCategory(view, 'advanced')
  await waitFor(() => assert.match(diffPanel(view).textContent, /区域调整/))
  fireEvent.click(view.getByRole('button', {name: '撤销上一步搭配修改'}))
  await waitFor(() => assert.match(diffPanel(view).textContent, /与已应用的搭配一致/))
  await runMoreMenuAction(view, '重做下一步搭配修改')
  await waitFor(() => assert.match(diffPanel(view).textContent, /区域调整/))
  fireEvent.click(view.getByRole('button', {name: '放弃更改'}))
  await waitFor(() => assert.match(diffPanel(view).textContent, /与已应用的搭配一致/))
  assertClearDreamGlow(0.8)

  const writesBeforeReset = host.writes.length
  await runMoreMenuAction(view, '恢复默认内置搭配')
  await waitFor(() => assert.equal(view.getByRole('button', {name: '默认'}).getAttribute('aria-pressed'), 'true'))
  assert.equal(host.writes.length, writesBeforeReset)
  fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
  await waitFor(() => assert.deepEqual(api.visual.getVisualIntents().devices.desktop?.preset, {kind: 'builtin'}))
  await waitFor(() => assert.equal(api.visual.getVisualSelection().byTarget.preset.kind, 'builtin'))
  await waitFor(assertBuiltinPlayerLayout)
  assert.equal(api.visual.getVisualIntents().global.preset.ref, 'clear.dream/presets/player')
  assert.deepEqual(api.visual.getVisualComposition().params, {})
  assert.equal(api.visual.getVisualComposition().paramsByScope?.desktop, undefined)
  assert.equal(api.visual.getVisualComposition().instanceParams?.desktop, undefined)
  assert.equal(Object.keys(api.visual.getVisualComposition().layouts).length, 0)
  assert.equal(host.writes.length, writesBeforeReset + 1)
  const resetPersisted = JSON.parse(host.values.get(VISUAL_STATE_KEY))
  assert.deepEqual(resetPersisted.intents.devices.desktop.preset, {kind: 'builtin'})
  assert.equal(resetPersisted.intents.global.preset.ref, 'clear.dream/presets/player')
  assert.equal(resetPersisted.composition.paramsByScope?.desktop, undefined)
  assert.equal(resetPersisted.composition.instanceParams?.desktop, undefined)
  await new Promise(resolve => setTimeout(resolve, 20))
})

test('composition import reports missing dependencies and applies only usable public parts', async t => {
  const host = await setupHost()
  t.after(() => {
    host.stop()
    host.stopComposition()
  })
  const view = render(React.createElement(api.CompositionEditor))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-region[data-region-id="player.lyrics"]')))
  await runMoreMenuAction(view, '导入搭配 JSON')
  const dialog = await view.findByRole('dialog', {name: '导入搭配'})
  const payload = {
    kind: 'bilimusic.composition',
    schema: 1,
    permissions: [{name: 'player.control'}],
    intents: {
      version: 1,
      regions: {},
      devices: {desktop: {'region:player.extra': 'missing.pkg/widgets/turntable'}},
      global: {preset: 'other.pkg/presets/should-not-override'}
    },
    composition: {
      version: 1,
      params: {legacy: 'should-not-override'},
      layouts: {},
      paramsByScope: {desktop: {accent: '#334455', 'account-id': 'secret', token: 'secret'}}
    }
  }
  fireEvent.change(within(dialog).getByLabelText('导入搭配 JSON 内容'), {target: {value: JSON.stringify(payload)}})
  const writesBeforeParse = host.writes.length
  const rawBeforeParse = host.values.get(VISUAL_STATE_KEY)
  fireEvent.click(within(dialog).getByRole('button', {name: '解析并检查依赖'}))
  await waitFor(() => assert.match(dialog.textContent, /发现 1 个缺项/))
  assert.match(dialog.textContent, /已忽略权限或私有字段 permissions/)
  assert.match(dialog.textContent, /已忽略不允许分享的设备外观参数/)
  assert.match(dialog.textContent, /region:player.extra/)
  assert.match(dialog.textContent, /插件未启用或未安装/)
  assert.equal(host.writes.length, writesBeforeParse)
  assert.equal(host.values.get(VISUAL_STATE_KEY), rawBeforeParse)
  fireEvent.click(within(dialog).getByRole('button', {name: '应用可用部分'}))
  await waitFor(() => assert.equal(api.visual.getVisualComposition().paramsByScope?.desktop?.accent, '#334455'))
  assert.deepEqual(api.visual.getVisualComposition().params, {})
  assert.equal(api.visual.getVisualComposition().instanceParams, undefined)
  assert.equal(api.visual.resolveEffectiveVisualParams(api.visual.getVisualSelection(), api.visual.getVisualComposition()).accent, '#334455')
  assert.equal(Object.hasOwn(api.visual.getVisualComposition().paramsByScope?.desktop ?? {}, 'account-id'), false)
  assert.equal(Object.hasOwn(api.visual.getVisualComposition().paramsByScope?.desktop ?? {}, 'token'), false)
  assert.equal(api.visual.getVisualIntents().global.preset.ref, 'clear.dream/presets/player')
  assert.match(view.container.textContent, /已导入可用的搭配内容/)
  assert.equal(api.visual.getVisualSelection().byTarget['region:player.extra'].kind, 'builtin')
  assert.equal(api.visual.getVisualSelection().byTarget.preset.reference, 'clear.dream/presets/player')
  const persisted = JSON.parse(host.values.get(VISUAL_STATE_KEY))
  assert.equal(persisted.composition.paramsByScope.desktop.accent, '#334455')
  assert.equal(persisted.composition.instanceParams, undefined)
  assert.equal(persisted.intents.global.preset.ref, 'clear.dream/presets/player')
  await new Promise(resolve => setTimeout(resolve, 20))
})

test('composition editor configures lyrics and mini-player layout surfaces with per-region overrides', async t => {
  const host = await setupHost()
  t.after(() => {
    host.stop()
    host.stopComposition()
  })
  const view = render(React.createElement(api.CompositionEditor))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-region[data-region-id="player.lyrics"]')))
  openCategory(view, 'layout')
  fireEvent.change(view.getByLabelText('选择布局表面'), {target: {value: 'layout:lyrics'}})
  const layoutSelect = view.getByLabelText('选择布局')
  await waitFor(() => assert.ok([...layoutSelect.querySelectorAll('option')].some(option => option.value === 'clear.dream/layouts/lyrics')))
  fireEvent.change(layoutSelect, {target: {value: 'clear.dream/layouts/lyrics'}})
  await waitFor(() => assert.ok(view.container.querySelector('.composition-preview-surface[data-visual-layout="lyrics"] .composition-region[data-region-id="player.lyrics"]') || view.container.querySelector('.composition-region[data-region-id="player.lyrics"]')))
  fireEvent.click(view.getByRole('button', {name: '上移 player.title'}))
  fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
  const lyricsAdjustmentKey = api.visual.visualLayoutAdjustmentKey('desktop', 'layout:lyrics', 'clear.dream/layouts/lyrics')
  await waitFor(() => assert.ok(api.visual.getVisualComposition().adjustments?.[lyricsAdjustmentKey]))
  assert.equal(api.visual.getVisualComposition().layouts['desktop|layout:lyrics'], undefined)
  assert.deepEqual(api.visual.getVisualComposition().adjustments[lyricsAdjustmentKey], [{op: 'move', region: 'player.title', before: 'player.back'}])
  assert.equal(api.visual.getVisualIntents().devices.desktop['layout:lyrics'].ref, 'clear.dream/layouts/lyrics')
  assert.equal(api.visual.getVisualSelection().byTarget['layout:lyrics'].reference, 'clear.dream/layouts/lyrics')
  fireEvent.change(view.getByLabelText('选择布局表面'), {target: {value: 'layout:mini-player-window'}})
  const miniLayoutSelect = view.getByLabelText('选择布局')
  await waitFor(() => assert.ok([...miniLayoutSelect.querySelectorAll('option')].some(option => option.value === 'builtin')))
  fireEvent.change(miniLayoutSelect, {target: {value: 'builtin'}})
  await waitFor(() => assert.ok(view.container.querySelector('.composition-preview-frame[data-preview-target="mini-player-window"]')))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-region[data-region-id="player.volume"]')))
  fireEvent.click(view.getByRole('button', {name: '移除 player.volume'}))
  fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
  const miniAdjustmentKey = api.visual.visualLayoutAdjustmentKey('desktop', 'layout:mini-player-window', 'builtin/mini-player-window@1')
  await waitFor(() => assert.ok(api.visual.getVisualComposition().adjustments?.[miniAdjustmentKey]))
  assert.deepEqual(api.visual.getVisualComposition().adjustments[miniAdjustmentKey], [{op: 'hide', region: 'player.volume'}])
  assert.equal(api.visual.getVisualComposition().layouts['desktop|layout:mini-player-window'], undefined)
  await new Promise(resolve => setTimeout(resolve, 20))
})

test('composition editor selects, previews and overrides the readonly floating lyrics surface', async t => {
  const host = await setupHost()
  t.after(() => {
    host.stop()
    host.stopComposition()
  })
  const view = render(React.createElement(api.CompositionEditor))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-region[data-region-id="player.lyrics"]')))
  openCategory(view, 'layout')
  fireEvent.change(view.getByLabelText('选择布局表面'), {target: {value: 'layout:floating-lyrics'}})
  const layoutSelect = view.getByLabelText('选择布局')
  await waitFor(() => assert.ok([...layoutSelect.querySelectorAll('option')].some(option => option.value === 'clear.dream/layouts/floating')))
  fireEvent.change(layoutSelect, {target: {value: 'clear.dream/layouts/floating'}})
  await waitFor(() => assert.ok(view.container.querySelector('.composition-preview-frame[data-preview-target="floating-lyrics"] .floating-layout-surface[data-visual-layout="floating-lyrics"]')))
  await waitFor(() => assert.equal(view.container.querySelector('.composition-preview-surface .floating-layout-title strong')?.textContent, '清梦测试曲'))
  assert.ok(view.container.querySelector('.composition-preview-surface [data-region-role="lyrics"] .floating-lyric-line.current'))
  assert.equal(view.container.querySelector('.composition-preview-surface [data-region-role="translation"]')?.textContent, '测试翻译 · 让歌词陪着你')
  await waitFor(() => assert.ok(view.container.querySelector('.composition-preview-surface .floating-layout-widget[role="group"][aria-label="歌词徽标"]')))
  const previewWidget = view.container.querySelector('.composition-preview-surface .floating-layout-widget[role="group"][aria-label="歌词徽标"]')
  assert.ok(previewWidget)
  assert.ok(view.container.querySelector('.composition-preview-surface button, .composition-preview-surface input, .composition-preview-surface [role="slider"]') === null)

  const layoutPanel = categoryPanel(view, 'layout')
  const accessoryRow = layoutPanel.querySelector('.composition-region[data-region-id="lyrics.accessory"] .composition-region-main')
  assert.ok(accessoryRow)
  fireEvent.click(accessoryRow)
  const binding = within(layoutPanel).getByLabelText('lyrics.accessory 的绑定')
  const bindingValues = [...binding.querySelectorAll('option')].map(option => option.value)
  assert.ok(bindingValues.includes('clear.dream/widgets/lyrics-badge'))
  assert.equal(
    bindingValues.some(value => value.startsWith('host/controls/')),
    false,
    'floating layout editor never offers playback host controls'
  )
  assert.equal(
    bindingValues.some(value => value === 'clear.dream/widgets/turntable'),
    false,
    'widget options respect the floating surface declaration'
  )

  fireEvent.click(view.getByRole('button', {name: '下移 lyrics.title'}))
  fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
  const floatingAdjustmentKey = api.visual.visualLayoutAdjustmentKey('desktop', 'layout:floating-lyrics', 'clear.dream/layouts/floating')
  await waitFor(() => assert.ok(api.visual.getVisualComposition().adjustments?.[floatingAdjustmentKey]))
  assert.equal(api.visual.getVisualComposition().layouts['desktop|layout:floating-lyrics'], undefined)
  assert.deepEqual(api.visual.getVisualComposition().adjustments[floatingAdjustmentKey], [{op: 'move', region: 'lyrics.title', after: 'lyrics.accessory'}])
  assert.equal(api.visual.getVisualIntents().devices.desktop['layout:floating-lyrics'].ref, 'clear.dream/layouts/floating')
  assert.equal(api.visual.getVisualSelection().byTarget['layout:floating-lyrics'].reference, 'clear.dream/layouts/floating')
  assert.equal(api.visual.getVisualSelection().byTarget['region:lyrics.accessory'].reference, 'clear.dream/widgets/lyrics-badge')
  await new Promise(resolve => setTimeout(resolve, 20))
})

test('built-in default editor works without plugins using semantic edits, undo/redo, single v2 apply and scoped reset', async t => {
  const host = await setupHost({withPlugins: false})
  t.after(() => {
    host.stop()
    host.stopComposition()
  })
  const view = render(React.createElement(api.CompositionEditor))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-region[data-region-id="player.accessory"]')))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-preview-surface [data-region="player.lyrics"]')))
  openCategory(view, 'layout')
  assert.equal(view.getByRole('button', {name: '我的搭配'}).getAttribute('aria-pressed'), 'true')
  assert.equal(view.getByRole('button', {name: '默认'}).getAttribute('aria-pressed'), 'false')
  assert.ok(view.container.querySelector('.composition-region[data-region-id="player.mode"]'))
  const writesBefore = host.writes.length

  fireEvent.click(view.getByRole('button', {name: '移除 player.accessory'}))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-region[data-region-id="player.accessory"]') === null))
  assert.ok(view.container.querySelector('.composition-hidden-region[data-hidden-region-id="player.accessory"]'))
  await waitFor(() => assert.match(view.container.textContent, /项改动未应用/))
  fireEvent.click(view.getByRole('button', {name: '撤销上一步搭配修改'}))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-region[data-region-id="player.accessory"]')))
  assert.equal(view.container.querySelector('.composition-hidden-region[data-hidden-region-id="player.accessory"]') === null, true)
  await runMoreMenuAction(view, '重做下一步搭配修改')
  await waitFor(() => assert.ok(view.container.querySelector('.composition-region[data-region-id="player.accessory"]') === null))
  fireEvent.click(view.getByRole('button', {name: '下移 player.mode'}))
  openCategory(view, 'advanced')
  await waitFor(() => assert.match(diffPanel(view).textContent, /player\.mode/))
  assert.equal(host.writes.length, writesBefore)

  fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
  const adjustmentKey = api.visual.visualLayoutAdjustmentKey('desktop', 'layout:player', 'builtin/player@1')
  await waitFor(() => assert.ok(api.visual.getVisualComposition().adjustments?.[adjustmentKey]))
  const adjustments = api.visual.getVisualComposition().adjustments[adjustmentKey]
  assert.ok(adjustments.some(item => item.op === 'hide' && item.region === 'player.accessory'))
  assert.ok(adjustments.some(item => item.op === 'move' && item.region === 'player.mode' && item.after === 'player.transport'))
  assert.equal(Object.keys(api.visual.getVisualComposition().layouts).length, 0)
  assert.deepEqual(api.visual.getVisualComposition().params, {})
  assert.equal(api.visual.getVisualComposition().paramsByScope?.desktop, undefined)
  assert.equal(api.visual.getVisualComposition().instanceParams?.desktop, undefined)
  assert.equal(api.visual.getVisualIntents().devices.desktop?.['layout:player'], undefined)
  assert.equal(host.writes.length, writesBefore + 1)
  assert.equal(host.writes.at(-1).key, VISUAL_STATE_KEY)
  const persisted = JSON.parse(host.values.get(VISUAL_STATE_KEY))
  assert.equal(persisted.revision, 1)
  assert.deepEqual(
    persisted.composition.adjustments[adjustmentKey].map(item => item.op),
    ['hide', 'move']
  )

  const writesBeforeReset = host.writes.length
  openCategory(view, 'advanced')
  fireEvent.click(view.getByRole('button', {name: '恢复默认内置搭配'}))
  await waitFor(() => assert.equal(view.getByRole('button', {name: '默认'}).getAttribute('aria-pressed'), 'true'))
  assert.equal(host.writes.length, writesBeforeReset)
  fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
  await waitFor(() => assert.deepEqual(api.visual.getVisualIntents().devices.desktop?.preset, {kind: 'builtin'}))
  await waitFor(() => assert.equal(api.visual.getVisualComposition().adjustments, undefined))
  await waitFor(assertBuiltinPlayerLayout)
  assert.equal(api.visual.getVisualIntents().devices.desktop?.['layout:player'], undefined)
  assert.equal(host.writes.length, writesBeforeReset + 1)
  const resetPersisted = JSON.parse(host.values.get(VISUAL_STATE_KEY))
  assert.equal(resetPersisted.revision, 2)
  assert.deepEqual(resetPersisted.intents.devices.desktop.preset, {kind: 'builtin'})
  assert.equal(resetPersisted.composition.adjustments, undefined)
  await new Promise(resolve => setTimeout(resolve, 20))
})

test('composition editor distinguishes explicit builtin preset from re-inheriting without touching global or other devices', async t => {
  const host = await setupHost()
  t.after(() => {
    host.stop()
    host.stopComposition()
  })
  await api.visual.setVisualPreference({scope: 'device', device: 'tablet', target: 'layout:player', choice: 'builtin'})
  await api.visual.whenVisualSelectionSettled()
  const view = render(React.createElement(api.CompositionEditor))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-region[data-region-id="player.lyrics"]')))
  assert.equal(view.getByRole('button', {name: '我的搭配'}).getAttribute('aria-pressed'), 'true')

  fireEvent.click(view.getByRole('button', {name: '默认'}))
  await waitFor(() => assert.equal(view.getByRole('button', {name: '默认'}).getAttribute('aria-pressed'), 'true'))
  fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
  await waitFor(() => assert.deepEqual(api.visual.getVisualIntents().devices.desktop?.preset, {kind: 'builtin'}))
  await waitFor(() => assert.equal(api.visual.getVisualSelection().byTarget.preset.kind, 'builtin'))
  assert.equal(api.visual.getVisualIntents().global.preset.ref, 'clear.dream/presets/player')
  assert.deepEqual(api.visual.getVisualIntents().devices.tablet?.['layout:player'], {kind: 'builtin'})
  assert.equal(JSON.parse(host.values.get(VISUAL_STATE_KEY)).intents.devices.desktop.preset.kind, 'builtin')

  await waitFor(() => assert.equal(view.getByRole('button', {name: '默认'}).getAttribute('aria-pressed'), 'true'))
  fireEvent.click(view.getByRole('button', {name: '我的搭配'}))
  await waitFor(() => assert.equal(view.getByRole('button', {name: '我的搭配'}).getAttribute('aria-pressed'), 'true'))
  fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
  await waitFor(() => assert.equal(api.visual.getVisualIntents().devices.desktop?.preset, undefined))
  await waitFor(() => assert.equal(api.visual.getVisualSelection().byTarget.preset.reference, 'clear.dream/presets/player'))
  assert.equal(api.visual.getVisualIntents().global.preset.ref, 'clear.dream/presets/player')
  assert.deepEqual(api.visual.getVisualIntents().devices.tablet?.['layout:player'], {kind: 'builtin'})
  const persisted = JSON.parse(host.values.get(VISUAL_STATE_KEY))
  assert.equal(persisted.intents.devices.desktop?.preset, undefined)
  assert.equal(persisted.intents.global.preset.ref, 'clear.dream/presets/player')
  await new Promise(resolve => setTimeout(resolve, 20))
})

test('composition import cancel never writes, and import failure keeps the previous valid state', async t => {
  const host = await setupHost()
  t.after(() => {
    host.stop()
    host.stopComposition()
  })
  const view = render(React.createElement(api.CompositionEditor))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-region[data-region-id="player.lyrics"]')))
  const rawBefore = host.values.get(VISUAL_STATE_KEY)
  const writesBefore = host.writes.length
  await runMoreMenuAction(view, '导入搭配 JSON')
  const dialog = await view.findByRole('dialog', {name: '导入搭配'})
  const payload = {
    kind: 'bilimusic.composition',
    schema: 1,
    intents: {version: 1, regions: {}, devices: {desktop: {preset: 'clear.dream/presets/player'}}, global: {}},
    composition: {version: 1, params: {}, layouts: {}, paramsByScope: {desktop: {accent: '#556677'}}}
  }
  fireEvent.change(within(dialog).getByLabelText('导入搭配 JSON 内容'), {target: {value: JSON.stringify(payload)}})
  fireEvent.click(within(dialog).getByRole('button', {name: '解析并检查依赖'}))
  await waitFor(() => assert.match(dialog.textContent, /所有引用都可用/))
  assert.equal(host.writes.length, writesBefore)
  fireEvent.click(within(dialog).getByRole('button', {name: '取消'}))
  await waitFor(() => assert.ok(view.queryByRole('dialog', {name: '导入搭配'}) === null))
  assert.equal(host.values.get(VISUAL_STATE_KEY), rawBefore)
  assert.equal(host.writes.length, writesBefore)
  assert.equal(api.visual.getVisualComposition().paramsByScope?.desktop?.accent, undefined)
  assert.equal(api.visual.getVisualComposition().instanceParams?.desktop?.[CLEAR_DREAM_TURNTABLE_KEY]?.accent, undefined)

  host.control.failWrites = true
  openCategory(view, 'advanced')
  const glow = view.getByLabelText('光晕强度')
  fireEvent.change(glow, {target: {value: '0.7'}})
  fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
  await waitFor(() => assert.match(view.container.textContent, /应用失败：写入本机搭配失败/))
  assert.equal(host.values.get(VISUAL_STATE_KEY), rawBefore)
  assert.equal(api.visual.getVisualComposition().instanceParams?.desktop?.[CLEAR_DREAM_TURNTABLE_KEY]?.glow, undefined)
  assert.equal(api.visual.getVisualComposition().paramsByScope?.desktop?.glow, undefined)
  host.control.failWrites = false
  fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
  await waitFor(() => assert.equal(api.visual.getVisualComposition().instanceParams?.desktop?.[CLEAR_DREAM_TURNTABLE_KEY]?.glow, 0.7))
  assert.equal(api.visual.getVisualComposition().paramsByScope?.desktop, undefined)
  assert.deepEqual(api.visual.getVisualComposition().params, {})
  assertClearDreamGlow(0.7)
  const recovered = JSON.parse(host.values.get(VISUAL_STATE_KEY))
  assert.equal(recovered.composition.instanceParams?.desktop?.[CLEAR_DREAM_TURNTABLE_KEY]?.glow, 0.7)
  assert.equal(recovered.composition.paramsByScope?.desktop, undefined)
  await new Promise(resolve => setTimeout(resolve, 20))
})

test('editor apply keeps the opening revision so multi-window and account changes fail without overwriting', async t => {
  const host = await setupHost()
  t.after(() => {
    host.stop()
    host.stopComposition()
  })
  const view = render(React.createElement(api.CompositionEditor))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-region[data-region-id="player.lyrics"]')))
  const rawBefore = host.values.get(VISUAL_STATE_KEY)
  const currentDocument = JSON.parse(rawBefore)
  const otherWindowRaw = JSON.stringify({...currentDocument, revision: currentDocument.revision + 1})
  openCategory(view, 'advanced')
  host.values.set(VISUAL_STATE_KEY, otherWindowRaw)
  const writesBefore = host.writes.length
  fireEvent.change(view.getByLabelText('光晕强度'), {target: {value: '0.9'}})
  fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
  await waitFor(() => assert.match(view.container.textContent, /应用失败：搭配已在本机其他窗口更新/))
  assert.equal(host.values.get(VISUAL_STATE_KEY), otherWindowRaw)
  assert.equal(host.writes.length, writesBefore)
  assert.equal(api.visual.getVisualComposition().instanceParams?.desktop?.[CLEAR_DREAM_TURNTABLE_KEY]?.glow, undefined)
  assert.equal(api.visual.getVisualComposition().paramsByScope?.desktop?.glow, undefined)
  view.unmount()
  host.stop()
  host.stopComposition()
  await new Promise(resolve => setTimeout(resolve, 20))

  const accountHost = await setupHost()
  t.after(() => {
    accountHost.stop()
    accountHost.stopComposition()
  })
  const accountView = render(React.createElement(api.CompositionEditor))
  await waitFor(() => assert.ok(accountView.container.querySelector('.composition-region[data-region-id="player.lyrics"]')))
  const accountRawBefore = accountHost.values.get(VISUAL_STATE_KEY)
  const accountWritesBefore = accountHost.writes.length
  openCategory(accountView, 'advanced')
  api.advanceAccountEpoch()
  fireEvent.change(accountView.getByLabelText('光晕强度'), {target: {value: '0.9'}})
  fireEvent.click(accountView.getByRole('button', {name: '应用搭配更改'}))
  await waitFor(() => assert.match(accountView.container.textContent, /应用失败：搭配状态已变化/))
  assert.equal(accountHost.values.get(VISUAL_STATE_KEY), accountRawBefore)
  assert.equal(accountHost.writes.length, accountWritesBefore)
  assert.equal(api.visual.getVisualComposition().instanceParams?.desktop?.[CLEAR_DREAM_TURNTABLE_KEY]?.glow, undefined)
  assert.equal(api.visual.getVisualComposition().paramsByScope?.desktop?.glow, undefined)
  await new Promise(resolve => setTimeout(resolve, 20))
})

function realPlayerSnapshot() {
  return JSON.parse(JSON.stringify(globalThis.__r33Player.state, (key, value) => (typeof value === 'function' ? undefined : value)))
}

function mousePointer(name, clientX, clientY) {
  const event = new window.MouseEvent(name, {bubbles: true, cancelable: true, button: 0, clientX, clientY})
  Object.defineProperties(event, {
    isPrimary: {value: true},
    pointerId: {value: 1},
    pointerType: {value: 'mouse'}
  })
  return event
}

test('composition editor previews playback, seek, volume and favorite without touching the real player', async t => {
  resetPlayer()
  const host = await setupHost()
  t.after(() => {
    host.stop()
    host.stopComposition()
  })
  const hooksBefore = globalThis.__r33Player.hooks.length
  const view = render(React.createElement(api.CompositionEditor))
  await waitFor(() => assert.ok(view.container.querySelector('.composition-preview-surface [data-region="player.title"]')))
  const preview = () => view.container.querySelector('.composition-preview-surface')
  await waitFor(() => assert.ok(preview().querySelector('[data-focus="volume-dial"]')))
  const title = () => preview().querySelector('.visual-host-title strong')?.textContent
  assert.equal(title(), '清梦测试曲')
  assert.equal(globalThis.__r33Player.hooks.length, hooksBefore, 'preview does not subscribe to the real player store')
  const before = realPlayerSnapshot()
  const realCallsBefore = globalThis.__r33Player.calls.length

  fireEvent.click(preview().querySelector('[data-focus="visual:play"]'))
  await waitFor(() => assert.equal(preview().querySelector('[data-focus="visual:play"]')?.getAttribute('aria-label'), '播放'))
  fireEvent.click(preview().querySelector('[data-focus="visual:next"]'))
  await waitFor(() => assert.equal(title(), '下一首测试曲'))
  fireEvent.click(preview().querySelector('[data-focus="visual:previous"]'))
  await waitFor(() => assert.equal(title(), '清梦测试曲'))

  const progress = preview().querySelector('input[aria-label="播放进度"]')
  progress.getBoundingClientRect = () => ({left: 0, top: 0, width: 100, height: 20, right: 100, bottom: 20})
  progress.setPointerCapture = () => undefined
  fireEvent(progress, mousePointer('pointerdown', 10, 10))
  fireEvent(progress, mousePointer('pointermove', 60, 10))
  fireEvent(progress, mousePointer('pointerup', 60, 10))
  await waitFor(() => assert.equal(Number(progress.value), 72))

  const dial = preview().querySelector('[data-focus="volume-dial"]')
  assert.ok(dial)
  fireEvent.keyDown(dial, {key: 'ArrowRight'})
  await waitFor(() => assert.equal(preview().querySelector('[data-focus="volume-dial"]')?.getAttribute('aria-valuenow'), '51'))
  const draggedDial = preview().querySelector('[data-focus="volume-dial"]')
  draggedDial.getBoundingClientRect = () => ({left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200})
  fireEvent(draggedDial, mousePointer('pointerdown', 200, 100))
  fireEvent(draggedDial, mousePointer('pointermove', 100, 200))
  fireEvent(draggedDial, mousePointer('pointerup', 100, 200))
  await waitFor(() => assert.ok(Number(preview().querySelector('[data-focus="volume-dial"]')?.getAttribute('aria-valuenow')) > 51))

  const favorite = preview().querySelector('[data-focus="visual:favorite"]')
  assert.equal(favorite.getAttribute('aria-pressed'), 'false')
  fireEvent.click(favorite)
  await waitFor(() => assert.equal(preview().querySelector('[data-focus="visual:favorite"]')?.getAttribute('aria-pressed'), 'true'))
  assert.equal(globalThis.__r33Player.hooks.length, hooksBefore)
  assert.equal(globalThis.__r33Player.calls.length, realCallsBefore)
  assert.equal(globalThis.__r33Player.favoriteEvents, 0)
  assert.deepEqual(realPlayerSnapshot(), before)

  assert.equal(view.getByRole('button', {name: '放弃更改'}).disabled, true)
  assert.deepEqual(realPlayerSnapshot(), before)
  assert.equal(globalThis.__r33Player.calls.length, realCallsBefore)
  await new Promise(resolve => setTimeout(resolve, 20))
})

test('preview layout boundary isolates safety rail and nested component controls', async () => {
  resetPlayer()
  const layout = api.visual.compileVisualLayout({
    schema: 1,
    surface: 'player',
    capabilities: ['visual.layout'],
    root: {
      type: 'column',
      children: [
        {type: 'component', ref: 'host/controls/playPause'},
        {type: 'region', id: 'player.accessory', accept: 'widget', optional: true}
      ]
    }
  }).layout
  const nestedWidget = {
    schema: 1,
    capabilities: ['visual.widgets', 'visual.layout'],
    platforms: ['macos'],
    accessibleName: '嵌套控件',
    surfaces: ['compact-player'],
    root: {type: 'column', children: [{type: 'component', ref: 'host/controls/next'}]}
  }
  const widgetEntry = {target: 'region:player.accessory', kind: 'plugin', source: 'preset', reference: 'nested/widgets/controls', plugin: 'nested', category: 'widgets', id: 'controls', title: '嵌套控件', digest: 'nested-digest', document: nestedWidget}
  const snapshot = {
    revision: 1,
    platform: 'macos',
    device: 'phone',
    reducedMotion: false,
    intents: {version: 1, regions: {}, devices: {}, global: {}},
    entries: [widgetEntry],
    byTarget: {[widgetEntry.target]: widgetEntry},
    conflicts: []
  }
  const hooksBefore = globalThis.__r33Player.hooks.length
  const view = render(
    React.createElement(api.VisualLayoutView, {
      snapshot,
      layout,
      layoutRef: 'nested/layouts/player',
      previewManifestFor: () => ({id: 'nested', platforms: ['macos']}),
      surface: 'compact-player',
      params: {},
      preview: true,
      previewWidth: 390
    })
  )
  const before = realPlayerSnapshot()
  const realCallsBefore = globalThis.__r33Player.calls.length
  const root = view.container.querySelector('.visual-layout-surface')
  assert.equal(globalThis.__r33Player.hooks.length, hooksBefore)
  fireEvent.click(root.querySelector('.visual-layout-component [data-focus="visual:play"]'))
  fireEvent.click(root.querySelector('.visual-widget-standard [data-focus="visual:next"]'))
  fireEvent.click(root.querySelector('.visual-layout-safety-controls [data-focus="visual:previous"]'))
  assert.ok(root.querySelector('.visual-layout-safety-controls [data-focus="visual:next"]') === null, 'nested next control is already reachable')
  fireEvent.click(root.querySelector('.visual-layout-safety-controls [data-focus="visual:favorite"]'))
  const safetySeek = root.querySelector('.visual-layout-safety-controls input[aria-label="播放进度"]')
  const safetyVolume = root.querySelector('.visual-layout-safety-controls input[aria-label="音量"]')
  assert.ok(safetySeek)
  assert.ok(safetyVolume)
  fireEvent.change(safetySeek, {target: {value: '75'}})
  fireEvent.change(safetyVolume, {target: {value: '0.8'}})
  assert.equal(safetySeek.value, '75')
  assert.equal(safetyVolume.value, '0.8')
  await waitFor(() => assert.equal(view.container.querySelector('.visual-widget-standard [data-focus="visual:next"]')?.closest('.visual-widget-standard') !== null, true))
  assert.equal(globalThis.__r33Player.hooks.length, hooksBefore)
  assert.equal(globalThis.__r33Player.calls.length, realCallsBefore)
  assert.equal(globalThis.__r33Player.favoriteEvents, 0)
  assert.deepEqual(realPlayerSnapshot(), before)
  view.unmount()
})
