import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const dom = installDom()
const require = createRequire(import.meta.url)
const {cleanup, fireEvent, render, waitFor} = await import('@testing-library/react')
const React = require('react')

const readJson = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'))

globalThis.__r33Player = {
  state: {
    current: {id: 'track:1', title: '很长的歌曲标题'.repeat(6), artist: '测试歌手', coverUrl: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="%2351dbea"/></svg>', liked: true},
    status: 'playing',
    progressSeconds: 32,
    durationSeconds: 180,
    volume: 0.5,
    muted: false,
    queueOpen: false,
    shuffled: false,
    repeatMode: 'off',
    rate: 1,
    calls: []
  },
  listeners: new Set(),
  hooks: [],
  volumeCalls: [],
  setVolume: value => {
    globalThis.__r33Player.volumeCalls.push(value)
    globalThis.__r33Player.state.volume = value
  }
}
const playerCode = `
  export const logicalPlaybackIdentity = () => globalThis.__r33Player.session ?? 0
  export const entryPlayer = {}
  export const usePlayerStore = selector => {
    globalThis.__r33Player.hooks.push(selector)
    return selector(globalThis.__r33Player.state)
  }
  usePlayerStore.getState = () => globalThis.__r33Player.state
  usePlayerStore.setState = patch => {
    globalThis.__r33Player.state = {...globalThis.__r33Player.state, ...(typeof patch === 'function' ? patch(globalThis.__r33Player.state) : patch)}
  }
  usePlayerStore.subscribe = listener => {
    globalThis.__r33Player.listeners.add(listener)
    return () => globalThis.__r33Player.listeners.delete(listener)
  }
`

const bundle = await build({
  stdin: {
    contents: `
      export {VisualLayoutView} from './src/features/visual/VisualLayoutView'
export {resolveVisualLayout} from './src/features/visual/layout'
      export {VolumeDialControl} from './src/features/player/VolumeDialControl'
      export {CompactVolumeControl} from './src/features/player/CompactVolumeControl'
      export {compileVisualWidget} from './src/features/visual/compiler'
      export {turntableAppearance} from './src/features/player/turntableAppearance'
      export * from './src/features/visual/layout'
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
      name: 'r33-ui-mocks',
      setup(builder) {
        builder.onResolve({filter: /\/playerStore$/}, () => ({path: 'player-store', namespace: 'r33'}))
        builder.onLoad({filter: /.*/, namespace: 'r33'}, () => ({contents: playerCode, loader: 'js'}))
      }
    }
  ]
})
const api = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, module, module.exports)
  return module.exports
})()

const clearManifest = await readJson('../plugins/visual/clear.dream/manifest.json')
const clearLayout = await readJson('../plugins/visual/clear.dream/layouts/player.json')
const clearWidget = await readJson('../plugins/visual/clear.dream/widgets/turntable.json')
const clearPreset = await readJson('../plugins/visual/clear.dream/presets/player.json')
const vinylManifest = await readJson('../plugins/visual/vinyl.retro/manifest.json')
const vinylWidget = await readJson('../plugins/visual/vinyl.retro/widgets/turntable.json')
const vinylPreset = await readJson('../plugins/visual/vinyl.retro/presets/player.json')

function resetPlayer() {
  Object.assign(globalThis.__r33Player.state, {
    setVolume: globalThis.__r33Player.setVolume,
    status: 'playing',
    progressSeconds: 32,
    durationSeconds: 180,
    volume: 0.5,
    queueOpen: false,
    shuffled: false,
    repeatMode: 'off',
    rate: 1,
    calls: [],
    previous: async () => globalThis.__r33Player.state.calls.push(['previous']),
    next: async () => globalThis.__r33Player.state.calls.push(['next']),
    toggle: async () => globalThis.__r33Player.state.calls.push(['toggle']),
    toggleQueue: () => globalThis.__r33Player.state.calls.push(['toggleQueue']),
    seek: seconds => globalThis.__r33Player.state.calls.push(['seek', seconds]),
    cyclePlaybackMode: () => globalThis.__r33Player.state.calls.push(['cycle'])
  })
}

test.afterEach(() => cleanup())
test.after(() => {
  cleanup()
  removeDom(dom)
})

test('turntable skins render generic parameters from external designs with accessible dial and slider controls', async () => {
  const widgets = [
    {name: 'clear.dream', manifest: clearManifest, document: clearWidget, params: clearPreset.params},
    {name: 'vinyl.retro', manifest: vinylManifest, document: vinylWidget, params: vinylPreset.params}
  ]
  for (const item of widgets) {
    const compiled = api.compileVisualWidget(item.document, {manifest: item.manifest, params: item.params})
    const appearance = api.turntableAppearance(compiled, item.params)
    function Harness() {
      const [volume, setVolume] = React.useState(0.5)
      return React.createElement(api.VolumeDialControl, {
        widget: compiled,
        manifest: item.manifest,
        platforms: item.manifest.platforms,
        volume,
        onVolume: value => {
          setVolume(value)
          globalThis.__r33Player.state.calls.push({name: item.name, value})
        },
        paramOverrides: item.params,
        artwork: globalThis.__r33Player.state.current.coverUrl
      })
    }
    const view = render(React.createElement(Harness))
    const root = view.container.querySelector('.visual-turntable')
    assert.ok(root, item.name)
    const style = root.getAttribute('style') ?? ''
    assert.ok(style.includes(`--tt-accent: ${appearance.accent}`) || style.includes('--tt-accent'), item.name + ' accent')
    assert.equal(root.querySelectorAll('.visual-turntable-ticks > i').length, appearance.ticks, item.name + ' ticks')
    assert.equal(root.querySelectorAll('.visual-turntable-sparkles > i').length, appearance.sparkle, item.name + ' sparkles')
    assert.equal(root.querySelectorAll('.visual-turntable-grooves').length, appearance.grooves > 0 ? 1 : 0, item.name + ' grooves')
    assert.equal(root.querySelectorAll('.visual-turntable-cover').length, appearance.showCover ? 1 : 0, item.name + ' cover')
    const dial = view.getByRole('slider', {name: item.document.accessibleName})
    const slider = view.getByRole('slider', {name: `${item.document.accessibleName}滑杆`})
    assert.equal(dial.getAttribute('aria-valuenow'), '50')
    assert.equal(slider.getAttribute('aria-orientation'), 'horizontal')
    fireEvent.keyDown(dial, {key: 'ArrowRight'})
    await waitFor(() =>
      assert.equal(
        globalThis.__r33Player.state.calls.some(call => call.name === item.name && Math.abs(call.value - 0.51) < 1e-9),
        true
      )
    )
    view.unmount()
    globalThis.__r33Player.state.calls = []
  }
})

function clearSnapshot() {
  const layoutEntry = {target: 'layout:player', kind: 'plugin', source: 'preset', reference: 'clear.dream/layouts/player', plugin: 'clear.dream', category: 'layouts', id: 'player', title: '清梦行舟', digest: 'clear-digest', document: clearLayout}
  const widgetEntry = {target: 'region:player.accessory', kind: 'plugin', source: 'preset', reference: 'clear.dream/widgets/turntable', plugin: 'clear.dream', category: 'widgets', id: 'turntable', title: '清梦转盘', digest: 'clear-digest', document: clearWidget}
  const effectEntry = {
    target: 'region:player.lyrics',
    kind: 'plugin',
    source: 'preset',
    reference: 'luna.type/effects/vertical-columns',
    plugin: 'luna.type',
    category: 'effects',
    id: 'vertical-columns',
    title: '竖排',
    digest: 'luna-digest',
    document: {schema: 1, match: {role: 'text.line'}, driver: 'lyrics.clock', tracks: [{target: 'text.line', property: 'opacity', keys: [[0, 1]]}]}
  }
  const entries = [layoutEntry, widgetEntry, effectEntry]
  return {
    revision: 1,
    platform: 'macos',
    device: 'phone',
    reducedMotion: false,
    intents: {version: 1, regions: {}, devices: {}, global: {}},
    entries,
    byTarget: Object.fromEntries(entries.map(entry => [entry.target, entry])),
    preset: {reference: 'clear.dream/presets/player', plugin: 'clear.dream', id: 'player', title: '满船清梦', digest: 'clear-digest', params: clearPreset.params, layout: 'clear.dream/layouts/player', bindings: clearPreset.bindings},
    conflicts: []
  }
}

test('layout renderer assembles regions, host controls and turntable, toggles lyrics/cover and omits host editing tools', async () => {
  resetPlayer()
  const snapshot = clearSnapshot()
  const manifestFor = entry => (entry.plugin === 'clear.dream' ? clearManifest : {id: 'luna.type', platforms: clearManifest.platforms})
  let customized = 0
  let reset = 0
  const view = render(
    React.createElement(api.VisualLayoutView, {
      snapshot,
      layout: api.compileVisualLayout(clearLayout).layout,
      layoutRef: 'clear.dream/layouts/player',
      surface: 'compact-player',
      params: clearPreset.params,
      lyrics: React.createElement('div', {'data-testid': 'lyrics-content'}, '歌词区域'),
      previewManifestFor: manifestFor,
      onCustomize: () => customized++,
      onReset: () => reset++,
      previewWidth: 390
    })
  )
  assert.ok(view.container.querySelector('[data-region="player.lyrics"]'))
  assert.ok(view.getByTestId('lyrics-content'))
  assert.ok(view.container.querySelector('[data-region="player.accessory"] .visual-turntable'))
  assert.ok(view.getByRole('button', {name: '上一首'}))
  assert.ok(view.getByRole('button', {name: '播放队列'}))
  assert.ok(view.getByRole('button', {name: '取消喜欢'}))
  assert.ok(view.getByRole('slider', {name: '播放进度'}))
  assert.ok(view.container.querySelector('.visual-layout-safety-controls') === null, 'complete layout does not show fallback controls')
  assert.ok(view.queryByRole('button', {name: '自定义播放搭配'}) === null)
  assert.ok(view.queryByRole('button', {name: '恢复默认搭配'}) === null)
  assert.equal(customized, 0)
  assert.equal(reset, 0)

  fireEvent.click(view.getByRole('button', {name: '切换歌词与封面'}))
  assert.ok(view.container.querySelector('.visual-cover-display'))
  fireEvent.click(view.getByRole('button', {name: '切换歌词与封面'}))
  assert.ok(view.getByTestId('lyrics-content'))
  view.unmount()
})

test('missing optional dependency collapses its region and explicit controls stay usable', () => {
  resetPlayer()
  const layout = {
    schema: 1,
    surface: 'player',
    platforms: clearManifest.platforms,
    capabilities: ['visual.layout'],
    root: {
      type: 'column',
      children: [
        {type: 'region', id: 'player.lyrics', accept: 'text.line', grow: 1},
        {type: 'region', id: 'player.accessory', accept: 'widget', optional: true},
        {type: 'component', ref: 'host/controls/volume'},
        {type: 'component', ref: 'host/controls/seek'},
        {type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'playPause'}
      ]
    }
  }
  const entries = [
    {target: 'layout:player', kind: 'plugin', source: 'preset', reference: 'clear.dream/layouts/player', plugin: 'clear.dream', category: 'layouts', id: 'player', title: '清梦行舟', digest: 'd', document: layout},
    {target: 'region:player.accessory', kind: 'builtin', source: 'builtin', reason: 'reference_missing'},
    {target: 'region:player.primary', kind: 'builtin', source: 'preset', hostControl: 'playPause'}
  ]
  const snapshot = {
    revision: 2,
    platform: 'macos',
    device: 'phone',
    reducedMotion: false,
    intents: {version: 1, regions: {}, devices: {}, global: {}},
    entries,
    byTarget: Object.fromEntries(entries.map(entry => [entry.target, entry])),
    conflicts: []
  }
  const view = render(
    React.createElement(api.VisualLayoutView, {
      snapshot,
      layout: api.compileVisualLayout(layout).layout,
      layoutRef: 'clear.dream/layouts/player',
      surface: 'compact-player',
      params: {},
      lyrics: React.createElement('div', null, '歌词'),
      previewManifestFor: () => clearManifest,
      previewWidth: 390
    })
  )
  assert.ok(view.container.querySelector('[data-region="player.accessory"]') === null)
  assert.ok(view.container.querySelector('.visual-layout-safety') === null)
  for (const label of ['返回完整播放页', '上一首', '下一首', '取消喜欢', '切换歌词与封面', '播放队列']) assert.ok(view.queryByRole('button', {name: label}) === null, label)
  assert.ok(view.getByRole('slider', {name: '播放进度'}))
  const volume = view.getByRole('slider', {name: '音量'})
  assert.equal(volume.disabled, false)
  globalThis.__r33Player.volumeCalls = []
  fireEvent.change(volume, {target: {value: '0.8'}})
  assert.deepEqual(globalThis.__r33Player.volumeCalls, [0.8])
  assert.deepEqual(globalThis.__r33Player.state.calls, [])
  assert.ok(view.getByRole('button', {name: '暂停'}))
  view.unmount()
})

test('layout override reorders regions without mutating the plugin document', () => {
  const snapshot = clearSnapshot()
  const originalOrder = api.collectLayoutRegions(clearLayout.root).map(region => region.id)
  const root = api.moveLayoutRegion(clearLayout.root, 'player.favorite', -1)
  assert.equal(
    api
      .collectLayoutRegions(clearLayout.root)
      .map(region => region.id)
      .join(),
    originalOrder.join()
  )
  const view = render(
    React.createElement(api.VisualLayoutView, {
      snapshot,
      layout: api.compileVisualLayout(clearLayout).layout,
      layoutRef: 'clear.dream/layouts/player',
      surface: 'compact-player',
      params: clearPreset.params,
      lyrics: React.createElement('div', null, '歌词'),
      override: {layoutRef: 'clear.dream/layouts/player', root},
      previewManifestFor: () => clearManifest,
      previewWidth: 390
    })
  )
  const ids = [...view.container.querySelectorAll('[data-region]')].map(element => element.getAttribute('data-region'))
  assert.ok(ids.indexOf('player.favorite') < ids.indexOf('player.title'))
  view.unmount()
})

test('layout renderer wires host controls to real playback callbacks and reports host actions', () => {
  resetPlayer()
  const snapshot = clearSnapshot()
  const calls = []
  const view = render(
    React.createElement(api.VisualLayoutView, {
      snapshot,
      layout: api.compileVisualLayout(clearLayout).layout,
      layoutRef: 'clear.dream/layouts/player',
      surface: 'compact-player',
      params: clearPreset.params,
      lyrics: React.createElement('div', null, '歌词'),
      previewManifestFor: () => clearManifest,
      previewWidth: 390,
      callbacks: {
        onBack: () => calls.push('back'),
        onExpand: () => calls.push('expand'),
        onQueue: () => calls.push('queue'),
        onFavorite: () => calls.push('favorite'),
        favoritePending: false
      }
    })
  )
  fireEvent.click(view.getByRole('button', {name: '取消喜欢'}))
  fireEvent.click(view.getByRole('button', {name: '播放队列'}))
  fireEvent.click(view.getByRole('button', {name: '返回完整播放页'}))
  fireEvent.click(view.getByRole('button', {name: '上一首'}))
  fireEvent.click(view.getByRole('button', {name: '下一首'}))
  fireEvent.click(view.getByRole('button', {name: '暂停'}))
  fireEvent.change(view.getByRole('slider', {name: '播放进度'}), {target: {value: '75'}})
  assert.deepEqual(calls, ['favorite', 'queue', 'back'])
  assert.ok(globalThis.__r33Player.state.calls.some(call => call[0] === 'previous'))
  assert.ok(globalThis.__r33Player.state.calls.some(call => call[0] === 'next'))
  assert.ok(globalThis.__r33Player.state.calls.some(call => call[0] === 'toggle'))
  assert.ok(globalThis.__r33Player.state.calls.some(call => call[0] === 'seek' && Math.abs(call[1] - 75) < 1e-6))
  fireEvent.click(view.getByRole('button', {name: '切换歌词与封面'}))
  assert.ok(view.container.querySelector('.visual-cover-display'))
  view.unmount()
})

test('built-in compact volume popover adjusts volume and closes with Esc returning focus', async () => {
  resetPlayer()
  globalThis.__r33Player.volumeCalls = []
  const view = render(React.createElement(api.CompactVolumeControl))
  const trigger = view.getByRole('button', {name: /音量 50%/})
  fireEvent.click(trigger)
  const slider = view.getByRole('slider', {name: '音量'})
  fireEvent.change(slider, {target: {value: '0.72'}})
  assert.ok(Math.abs(globalThis.__r33Player.volumeCalls.at(-1) - 0.72) < 1e-9)
  fireEvent.keyDown(window, {key: 'Escape'})
  await waitFor(() => assert.ok(view.queryByRole('slider', {name: '音量'}) === null))
  assert.ok(document.activeElement === trigger)
  view.unmount()
})

function gestureLayout({action, controls = ['mode'], status = 'playing', widget = true, event = 'end', dial = false, authorized = true} = {}) {
  resetPlayer()
  globalThis.__r33Player.state.status = status
  const snapshot = structuredClone(clearSnapshot())
  const doc = snapshot.byTarget['region:player.accessory'].document
  const gesture = doc.gestures[dial ? 0 : 1]
  doc.gestures = [gesture]
  gesture.bindings[0].action = action
  gesture.bindings[0].event = event
  const root = {type: 'column', children: [{type: 'region', id: 'player.lyrics', accept: 'text.line', grow: 1}, ...(widget ? [{type: 'region', id: 'player.accessory', accept: 'widget'}] : []), ...controls.map(control => ({type: 'component', ref: 'host/controls/' + control}))]}
  const layout = {schema: 1, surface: 'player', platforms: clearManifest.platforms, capabilities: ['visual.layout'], root}
  snapshot.byTarget['layout:player'].document = layout
  return React.createElement(api.VisualLayoutView, {
    snapshot,
    layout: api.compileVisualLayout(layout).layout,
    layoutRef: 'clear.dream/layouts/player',
    surface: 'compact-player',
    previewWidth: 390,
    previewManifestFor: authorized ? () => clearManifest : undefined
  })
}

test('plugin mode does not imply play/pause and a declared toggle is not duplicated', () => {
  for (const status of ['playing', 'paused']) {
    for (const controls of [['mode'], ['mode', 'playPause']]) {
      const view = render(gestureLayout({status, controls, widget: false}))
      const toggle = view.queryByRole('button', {name: status === 'playing' ? '暂停' : '播放'})
      assert.equal(Boolean(toggle), controls.includes('playPause'))
      if (toggle) fireEvent.click(toggle)
      assert.deepEqual(globalThis.__r33Player.state.calls, toggle ? [['toggle']] : [])
      view.unmount()
    }
  }
})

test('same drag maps to volume or seek, keeps keyboard access without injecting extra controls', () => {
  const view = render(gestureLayout({action: 'player.setVolume'}))
  const mounted = () => view.container.querySelector('[data-region="player.accessory"] [role="slider"]')
  assert.ok(mounted())
  fireEvent.keyDown(mounted(), {key: 'ArrowRight'})
  assert.equal(globalThis.__r33Player.state.volume, 0.51)
  assert.ok(view.queryByRole('slider', {name: '播放进度'}) === null)
  view.rerender(gestureLayout({action: 'player.seek'}))
  assert.equal(mounted().getAttribute('aria-valuenow'), '18')
  fireEvent.keyDown(mounted(), {key: 'ArrowRight'})
  assert.deepEqual(globalThis.__r33Player.state.calls, [['seek', 34.2]])
  assert.equal(view.getAllByRole('slider').length, 1)
  view.rerender(gestureLayout({action: 'player.seek', widget: false}))
  assert.ok(view.queryByRole('slider', {name: '播放进度'}) === null)
  assert.ok(view.queryByRole('slider', {name: '音量'}) === null)
})

function dragEvent(element, type, x) {
  element.getBoundingClientRect = () => ({left: 0, top: 0, width: 100, height: 32})
  const event = new window.MouseEvent(type, {bubbles: true, cancelable: true, clientX: x, clientY: 12, button: 0})
  Object.defineProperties(event, {isPrimary: {value: true}, pointerId: {value: 7}})
  fireEvent(element, event)
}

test('seek previews updates, cancels without a write, and commits exactly once on release', () => {
  const view = render(gestureLayout({action: 'player.seek', event: 'update'}))
  const bar = view.getByRole('slider', {name: '播放进度'})
  for (const finish of ['pointercancel', 'lostpointercapture', 'pointerup']) {
    dragEvent(bar, 'pointerdown', 18)
    dragEvent(bar, 'pointermove', 75)
    assert.equal(bar.getAttribute('aria-valuenow'), '75')
    assert.deepEqual(globalThis.__r33Player.state.calls, [])
    dragEvent(bar, finish, 75)
    if (finish !== 'pointerup') assert.deepEqual(globalThis.__r33Player.state.calls, [])
  }
  assert.deepEqual(globalThis.__r33Player.state.calls, [['seek', 135]])
})

test('gesture shape and action are independent, invalid bindings do not inject controls', () => {
  const view = render(gestureLayout({action: 'player.seek', dial: true}))
  const dial = view.getByRole('slider', {name: '播放进度'})
  assert.ok(dial.matches('.visual-volume-dial'))
  fireEvent.keyDown(dial, {key: 'End'})
  assert.deepEqual(globalThis.__r33Player.state.calls, [['seek', 180]])
  view.rerender(gestureLayout({action: 'invalid.action'}))
  assert.ok(view.container.querySelector('.visual-layout-safety') === null)
  assert.equal(view.queryAllByRole('slider').length, 0)
})

test('a replay of the same track invalidates the old drag and a lost grant restores host controls', () => {
  const props = {action: 'player.seek'}
  const view = render(gestureLayout(props))
  const bar = view.getByRole('slider', {name: '播放进度'})
  dragEvent(bar, 'pointerdown', 20)
  dragEvent(bar, 'pointermove', 65)
  globalThis.__r33Player.session = 1
  dragEvent(bar, 'pointerup', 65)
  assert.deepEqual(globalThis.__r33Player.state.calls, [])
  view.rerender(gestureLayout(props))
  const fresh = view.getByRole('slider', {name: '播放进度'})
  dragEvent(fresh, 'pointerdown', 20)
  dragEvent(fresh, 'pointermove', 80)
  view.rerender(gestureLayout({...props, authorized: false}))
  dragEvent(fresh, 'pointerup', 80)
  assert.deepEqual(globalThis.__r33Player.state.calls, [])
  assert.equal(view.container.querySelectorAll('.visual-turntable').length, 0)
  assert.equal(view.container.querySelectorAll('.visual-volume-control').length, 0)
  assert.ok(view.container.querySelector('.visual-layout-surface.visual-layout-surface-compact-player'))
  assert.equal(view.container.querySelector('.visual-layout-surface')?.getAttribute('data-visual-layout'), 'compact-player')
  const progress = view.getAllByRole('slider', {name: '播放进度'})
  assert.equal(view.queryAllByRole('slider', {name: '音量'}).length, 0)
  assert.equal(progress.length, 1)
  assert.equal(view.container.querySelectorAll('[data-visual-control="seek"]').length, 1)
  assert.equal(view.container.querySelectorAll('[data-visual-control="volume"]').length, 0)
  assert.equal(progress[0].disabled, false)

  progress[0].getBoundingClientRect = () => ({left: 0, top: 0, width: 100, height: 32})
  progress[0].setPointerCapture = () => undefined
  dragEvent(progress[0], 'pointerdown', 20)
  dragEvent(progress[0], 'pointermove', 65)
  assert.deepEqual(globalThis.__r33Player.state.calls, [])
  dragEvent(progress[0], 'pointercancel', 65)
  assert.deepEqual(globalThis.__r33Player.state.calls, [])
  dragEvent(progress[0], 'pointerdown', 20)
  dragEvent(progress[0], 'pointermove', 65)
  dragEvent(progress[0], 'pointerup', 65)
  assert.equal(globalThis.__r33Player.state.calls.length, 1)
  assert.equal(globalThis.__r33Player.state.calls[0][0], 'seek')
  view.unmount()
})
