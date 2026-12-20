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
        builder.onLoad({filter: /.*/, namespace: 'r33e'}, args => {
          if (args.path === 'player-store') return {contents: playerCode, loader: 'js'}
          if (args.path === 'select') return {contents: selectStub, loader: 'js'}
          if (args.path === 'shared-dialog') return {contents: dialogStub, loader: 'js'}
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

async function setupHost() {
  const extensions = []
  const documents = new Map()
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
  const values = new Map()
  const storage = {getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key)}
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
  await api.visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'clear.dream/presets/player'})
  await api.visual.whenVisualSelectionSettled()
  return {stop, stopComposition, storage, values}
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
  assert.ok(view.container.querySelector('.composition-preview-surface [data-region="player.lyrics"]'))
  assert.ok(view.container.querySelector('.composition-preview-surface .visual-turntable'))
  assert.ok(view.getByLabelText('选择搭配预设').value === 'clear.dream/presets/player')

  const glow = view.getByLabelText('光晕强度')
  fireEvent.change(glow, {target: {value: '0.8'}})
  await waitFor(() => assert.match(view.container.textContent, /glow/))
  fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
  await waitFor(() => assert.equal(api.visual.getVisualComposition().params.glow, 0.8))
  assert.match(host.values.get('bilimusic.visual.composition.v1'), /"glow":0.8/)
  assert.equal(api.visual.getVisualSelection().byTarget.preset.reference, 'clear.dream/presets/player')

  fireEvent.click(view.getByRole('button', {name: '上移 player.title'}))
  await waitFor(() => assert.match(view.container.textContent, /布局树/))
  fireEvent.click(view.getByRole('button', {name: '撤销上一步搭配修改'}))
  await waitFor(() => assert.equal(view.container.textContent.includes('布局树'), false))
  fireEvent.click(view.getByRole('button', {name: '重做下一步搭配修改'}))
  await waitFor(() => assert.match(view.container.textContent, /布局树/))
  fireEvent.click(view.getByRole('button', {name: '放弃更改'}))

  fireEvent.click(view.getByRole('button', {name: '恢复默认内置搭配'}))
  await waitFor(() => assert.deepEqual(api.visual.getVisualIntents().devices.desktop['layout:player'], {kind: 'builtin'}))
  assert.equal(api.visual.getVisualSelection().byTarget['layout:player'].kind, 'builtin')
  assert.equal(api.visual.getVisualIntents().global.preset.ref, 'clear.dream/presets/player')
  assert.deepEqual(api.visual.getVisualComposition().params, {})
  assert.equal(Object.keys(api.visual.getVisualComposition().layouts).length, 0)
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
  fireEvent.click(view.getByRole('button', {name: '导入搭配 JSON'}))
  const dialog = await view.findByRole('dialog', {name: '导入搭配'})
  const payload = {
    kind: 'bilimusic.composition',
    schema: 1,
    permissions: [{name: 'player.control'}],
    intents: {
      version: 1,
      regions: {'region:player.extra': 'missing.pkg/widgets/turntable'},
      devices: {},
      global: {preset: 'clear.dream/presets/player'}
    },
    composition: {version: 1, params: {accent: '#334455', 'account-id': 'secret'}, layouts: {}}
  }
  fireEvent.change(within(dialog).getByLabelText('导入搭配 JSON 内容'), {target: {value: JSON.stringify(payload)}})
  fireEvent.click(within(dialog).getByRole('button', {name: '解析并检查依赖'}))
  await waitFor(() => assert.match(dialog.textContent, /发现 1 个缺项/))
  assert.match(dialog.textContent, /已忽略权限或私有字段 permissions/)
  assert.match(dialog.textContent, /region:player.extra/)
  assert.match(dialog.textContent, /插件未启用或未安装/)
  fireEvent.click(within(dialog).getByRole('button', {name: '应用可用部分'}))
  await waitFor(() => assert.equal(api.visual.getVisualComposition().params.accent, '#334455'))
  assert.equal(Object.hasOwn(api.visual.getVisualComposition().params, 'account-id'), false)
  assert.match(view.container.textContent, /已导入可用的搭配内容/)
  assert.equal(api.visual.getVisualSelection().byTarget['region:player.extra'].kind, 'builtin')
  assert.equal(api.visual.getVisualSelection().byTarget.preset.reference, 'clear.dream/presets/player')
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
  fireEvent.change(view.getByLabelText('选择布局表面'), {target: {value: 'layout:lyrics'}})
  const layoutSelect = view.getByLabelText('选择布局')
  await waitFor(() => assert.ok([...layoutSelect.querySelectorAll('option')].some(option => option.value === 'clear.dream/layouts/lyrics')))
  fireEvent.change(layoutSelect, {target: {value: 'clear.dream/layouts/lyrics'}})
  await waitFor(() => assert.ok(view.container.querySelector('.composition-preview-surface[data-visual-layout="lyrics"] .composition-region[data-region-id="player.lyrics"]') || view.container.querySelector('.composition-region[data-region-id="player.lyrics"]')))
  fireEvent.click(view.getByRole('button', {name: '上移 player.title'}))
  fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
  await waitFor(() => assert.ok(api.visual.getVisualComposition().layouts['desktop|layout:lyrics']))
  assert.equal(api.visual.getVisualSelection().byTarget['layout:lyrics'].reference, 'clear.dream/layouts/lyrics')
  fireEvent.change(view.getByLabelText('选择布局表面'), {target: {value: 'layout:mini-player'}})
  const miniLayoutSelect = view.getByLabelText('选择布局')
  await waitFor(() => assert.ok([...miniLayoutSelect.querySelectorAll('option')].some(option => option.value === 'clear.dream/layouts/mini-player')))
  fireEvent.change(miniLayoutSelect, {target: {value: 'clear.dream/layouts/mini-player'}})
  await waitFor(() => assert.ok(view.container.querySelector('.composition-region[data-region-id="player.accessory"]')))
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
  fireEvent.change(view.getByLabelText('选择布局表面'), {target: {value: 'layout:floating-lyrics'}})
  const layoutSelect = view.getByLabelText('选择布局')
  await waitFor(() => assert.ok([...layoutSelect.querySelectorAll('option')].some(option => option.value === 'clear.dream/layouts/floating')))
  fireEvent.change(layoutSelect, {target: {value: 'clear.dream/layouts/floating'}})
  await waitFor(() => assert.ok(view.container.querySelector('.composition-preview-frame[data-preview-target="floating-lyrics"] .floating-layout-surface[data-visual-layout="floating-lyrics"]')))
  assert.equal(view.container.querySelector('.composition-preview-surface .floating-layout-title strong')?.textContent, '清梦测试曲')
  assert.ok(view.container.querySelector('.composition-preview-surface [data-region-role="lyrics"] .floating-lyric-line.current'))
  assert.equal(view.container.querySelector('.composition-preview-surface [data-region-role="translation"]')?.textContent, '测试翻译 · 让歌词陪着你')
  const previewWidget = view.container.querySelector('.composition-preview-surface .floating-layout-widget[role="group"][aria-label="歌词徽标"]')
  assert.ok(previewWidget)
  assert.ok(view.container.querySelector('.composition-preview-surface button, .composition-preview-surface input, .composition-preview-surface [role="slider"]') === null)

  fireEvent.click(view.container.querySelector('.composition-region[data-region-id="lyrics.accessory"] .composition-region-main'))
  const binding = view.getByLabelText('lyrics.accessory 的绑定')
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
  await waitFor(() => assert.ok(api.visual.getVisualComposition().layouts['desktop|layout:floating-lyrics']))
  assert.equal(api.visual.getVisualSelection().byTarget['layout:floating-lyrics'].reference, 'clear.dream/layouts/floating')
  assert.equal(api.visual.getVisualSelection().byTarget['region:lyrics.accessory'].reference, 'clear.dream/widgets/lyrics-badge')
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
  dial.getBoundingClientRect = () => ({left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200})
  fireEvent(dial, mousePointer('pointerdown', 200, 100))
  fireEvent(dial, mousePointer('pointermove', 100, 200))
  fireEvent(dial, mousePointer('pointerup', 100, 200))
  await waitFor(() => assert.ok(Number(preview().querySelector('[data-focus="volume-dial"]')?.getAttribute('aria-valuenow')) > 51))

  const favorite = preview().querySelector('[data-focus="visual:favorite"]')
  assert.equal(favorite.getAttribute('aria-pressed'), 'false')
  fireEvent.click(favorite)
  await waitFor(() => assert.equal(preview().querySelector('[data-focus="visual:favorite"]')?.getAttribute('aria-pressed'), 'true'))
  assert.equal(globalThis.__r33Player.hooks.length, hooksBefore)
  assert.equal(globalThis.__r33Player.calls.length, realCallsBefore)
  assert.equal(globalThis.__r33Player.favoriteEvents, 0)
  assert.deepEqual(realPlayerSnapshot(), before)

  fireEvent.click(view.getByRole('button', {name: '放弃更改'}))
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
