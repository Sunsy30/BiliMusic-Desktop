import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const dom = installDom()
const require = createRequire(import.meta.url)
const {cleanup, fireEvent, render, waitFor} = await import('@testing-library/react')
const React = require('react')

globalThis.__r40Player = {
  state: {
    current: {id: 'track:r40', title: '有标题的曲目', artist: '测试歌手', coverUrl: '', liked: false},
    status: 'playing',
    progressSeconds: 12,
    durationSeconds: 120,
    volume: 0.5,
    muted: false,
    queueOpen: false,
    shuffled: false,
    repeatMode: 'off',
    rate: 1,
    calls: []
  },
  listeners: new Set(),
  hooks: []
}
const playerCode = `
  export const logicalPlaybackIdentity = () => globalThis.__r40Player.session ?? 0
  export const usePlayerStore = selector => {
    globalThis.__r40Player.hooks.push(selector)
    return selector(globalThis.__r40Player.state)
  }
  usePlayerStore.getState = () => globalThis.__r40Player.state
  usePlayerStore.setState = patch => {
    globalThis.__r40Player.state = {...globalThis.__r40Player.state, ...(typeof patch === 'function' ? patch(globalThis.__r40Player.state) : patch)}
  }
  usePlayerStore.subscribe = listener => {
    globalThis.__r40Player.listeners.add(listener)
    return () => globalThis.__r40Player.listeners.delete(listener)
  }
`

const bundle = await build({
  stdin: {
    contents: `
      export {VisualLayoutView} from './src/features/visual/VisualLayoutView'
      export {FloatingLyricsLayoutPreview} from './src/features/lyrics/FloatingLyricsLayoutView'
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
      name: 'r40-hide-mocks',
      setup(builder) {
        builder.onResolve({filter: /\/playerStore$/}, () => ({path: 'player-store', namespace: 'r40'}))
        builder.onLoad({filter: /.*/, namespace: 'r40'}, () => ({contents: playerCode, loader: 'js'}))
      }
    }
  ]
})
const api = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, module, module.exports)
  return module.exports
})()

const PLATFORMS = ['macos', 'windows', 'linux', 'ios', 'android', 'harmony']

function resetPlayer() {
  Object.assign(globalThis.__r40Player.state, {
    status: 'playing',
    progressSeconds: 12,
    durationSeconds: 120,
    volume: 0.5,
    queueOpen: false,
    shuffled: false,
    repeatMode: 'off',
    rate: 1,
    calls: [],
    previous: () => globalThis.__r40Player.state.calls.push('previous'),
    next: () => globalThis.__r40Player.state.calls.push('next'),
    toggle: () => globalThis.__r40Player.state.calls.push('toggle'),
    toggleQueue: () => globalThis.__r40Player.state.calls.push('toggleQueue'),
    seek: seconds => globalThis.__r40Player.state.calls.push(['seek', seconds]),
    setVolume: value => globalThis.__r40Player.state.calls.push(['volume', value]),
    cyclePlaybackMode: () => globalThis.__r40Player.state.calls.push('cycle')
  })
}

function derivedDocument(surface, adjustments) {
  return {schema: 1, surface, base: `builtin/${surface}@1`, adjustments, platforms: PLATFORMS, capabilities: ['visual.layout']}
}

function expandedDocument(surface, adjustments) {
  const expanded = api.expandVisualLayoutDocument(derivedDocument(surface, adjustments))
  assert.equal(expanded.ok, true)
  return expanded.document
}

function layoutSnapshot(document, extraEntries = []) {
  const layoutEntry = {target: 'layout:player', kind: 'plugin', source: 'global', reference: 'test.pkg/layouts/derived', plugin: 'test.pkg', category: 'layouts', id: 'derived', title: '隐藏测试', digest: 'digest-r40', document}
  const entries = [layoutEntry, ...extraEntries]
  return {
    revision: 1,
    platform: 'macos',
    device: 'desktop',
    reducedMotion: false,
    intents: {version: 1, regions: {}, devices: {}, global: {}},
    entries,
    byTarget: Object.fromEntries(entries.map(entry => [entry.target, entry])),
    conflicts: []
  }
}

test.afterEach(() => cleanup())
test.after(() => {
  cleanup()
  removeDom(dom)
})

test('hide removes a titled region from live and preview rendering and restores it when undone', () => {
  resetPlayer()
  const hidden = expandedDocument('player', [{op: 'hide', region: 'player.title'}])
  const binding = {target: 'region:player.title', kind: 'host', source: 'global', reference: 'host/controls/title', hostControl: 'title'}
  const hiddenSnapshot = layoutSnapshot(hidden, [binding])
  const hiddenView = render(
    React.createElement(api.VisualLayoutView, {
      snapshot: hiddenSnapshot,
      layout: hidden,
      layoutRef: 'test.pkg/layouts/derived',
      surface: 'player',
      preview: true,
      previewWidth: 390,
      lyrics: React.createElement('div', {'data-testid': 'lyrics'}, '歌词')
    })
  )
  assert.equal(hiddenView.container.querySelectorAll('[data-region="player.title"]').length, 0)
  assert.equal(hiddenView.container.textContent.includes('有标题的曲目'), false)
  assert.ok(hiddenView.container.querySelector('[data-focus="visual:play"]') !== null)
  assert.ok(hiddenSnapshot.byTarget['region:player.title'] === binding)
  assert.equal(hiddenSnapshot.byTarget['region:player.title'].reference, 'host/controls/title')
  const titleNode = api.collectLayoutRegions(hidden.root).find(region => region.id === 'player.title')
  assert.equal(titleNode?.hidden, true)
  assert.equal(titleNode?.node.accept, 'title')
  hiddenView.unmount()

  const restored = expandedDocument('player', [])
  const restoredView = render(
    React.createElement(api.VisualLayoutView, {
      snapshot: layoutSnapshot(restored, [binding]),
      layout: restored,
      layoutRef: 'test.pkg/layouts/derived',
      surface: 'player',
      preview: true,
      previewWidth: 390,
      lyrics: React.createElement('div', null, '歌词')
    })
  )
  assert.equal(restoredView.container.querySelectorAll('[data-region="player.title"]').length, 1)
  assert.equal(restoredView.container.querySelector('[data-region="player.title"]').textContent.includes('有标题的曲目'), true)
  restoredView.unmount()
})

test('hide keeps the original optional declaration and binding while suppressing bound content', () => {
  resetPlayer()
  const binding = {target: 'region:player.accessory', kind: 'host', source: 'global', reference: 'host/controls/title', hostControl: 'title'}
  const hidden = expandedDocument('player', [{op: 'hide', region: 'player.accessory'}])
  const hiddenAccessory = api.collectLayoutRegions(hidden.root).find(region => region.id === 'player.accessory')
  assert.equal(hiddenAccessory?.hidden, true)
  assert.equal(hiddenAccessory?.optional, true)
  assert.equal(hiddenAccessory?.node.optional, true)
  const hiddenSnapshot = layoutSnapshot(hidden, [binding])
  const hiddenView = render(
    React.createElement(api.VisualLayoutView, {
      snapshot: hiddenSnapshot,
      layout: hidden,
      layoutRef: 'test.pkg/layouts/derived',
      surface: 'player',
      previewWidth: 390,
      lyrics: React.createElement('div', null, '歌词')
    })
  )
  assert.equal(hiddenView.container.querySelectorAll('[data-region="player.accessory"]').length, 0)
  assert.ok(hiddenSnapshot.byTarget['region:player.accessory'] === binding)
  hiddenView.unmount()

  const restored = expandedDocument('player', [])
  const restoredView = render(
    React.createElement(api.VisualLayoutView, {
      snapshot: layoutSnapshot(restored, [binding]),
      layout: restored,
      layoutRef: 'test.pkg/layouts/derived',
      surface: 'player',
      previewWidth: 390,
      lyrics: React.createElement('div', null, '歌词')
    })
  )
  const accessory = restoredView.container.querySelector('[data-region="player.accessory"]')
  assert.ok(accessory !== null)
  assert.equal(accessory.textContent.includes('有标题的曲目'), true)
  restoredView.unmount()
})

test('hiding a transport region keeps required playback actions reachable through the safety rail', async () => {
  resetPlayer()
  const hidden = expandedDocument('player', [{op: 'hide', region: 'player.transport'}])
  const snapshot = layoutSnapshot(hidden)
  const view = render(
    React.createElement(api.VisualLayoutView, {
      snapshot,
      layout: hidden,
      layoutRef: 'test.pkg/layouts/derived',
      surface: 'player',
      preview: true,
      previewWidth: 390,
      lyrics: React.createElement('div', null, '歌词')
    })
  )
  assert.equal(view.container.querySelectorAll('[data-region="player.transport"]').length, 0)
  assert.ok(view.container.querySelector('.visual-layout-safety-controls') !== null)
  const play = view.getByRole('button', {name: '暂停'})
  assert.equal(play.disabled, false)
  fireEvent.click(play)
  await waitFor(() => assert.ok(view.queryByRole('button', {name: '播放'}) !== null))
  assert.ok(view.container.querySelector('[data-region="player.progress"]') !== null)
  assert.ok(view.container.querySelector('[data-region="player.primary"]') === null)
  view.unmount()
})

test('floating lyrics preview skips a hidden title region and shows it again without the adjustment', () => {
  const hidden = expandedDocument('floating-lyrics', [{op: 'hide', region: 'lyrics.title'}])
  const hiddenModel = {target: 'layout:floating-lyrics', source: 'global', reference: 'test.pkg/layouts/floating', plugin: 'test.pkg', id: 'floating', digest: 'digest-r40', root: hidden.root, widgets: []}
  const hiddenView = render(React.createElement(api.FloatingLyricsLayoutPreview, {layout: hiddenModel, width: 720}))
  assert.equal(hiddenView.container.querySelectorAll('.floating-layout-title').length, 0)
  assert.equal(hiddenView.container.querySelectorAll('[data-region="lyrics.title"]').length, 0)
  hiddenView.unmount()

  const restored = expandedDocument('floating-lyrics', [])
  const restoredModel = {...hiddenModel, root: restored.root}
  const restoredView = render(React.createElement(api.FloatingLyricsLayoutPreview, {layout: restoredModel, width: 720}))
  assert.equal(restoredView.container.querySelectorAll('.floating-layout-title').length, 1)
  assert.equal(restoredView.container.querySelector('.floating-layout-title').textContent.includes('清梦测试曲'), true)
  restoredView.unmount()
})
