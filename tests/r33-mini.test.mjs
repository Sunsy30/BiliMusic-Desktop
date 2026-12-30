import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const dom = installDom()
const require = createRequire(import.meta.url)
const {cleanup, fireEvent, render, waitFor} = await import('@testing-library/react')
const React = require('react')

globalThis.__r33Mini = {
  state: {
    current: {id: 'bilibili:BVfixture:1', title: '很长的迷你播放器歌曲标题'.repeat(4), artist: '测试歌手', coverUrl: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"/>', liked: false, source: {provider: 'bilibili', bvid: 'BVfixture', cid: 1}},
    queue: [],
    occurrences: undefined,
    progressSeconds: 12,
    durationSeconds: 180,
    volume: 0.5,
    status: 'playing',
    queueSource: undefined
  },
  calls: [],
  panel: []
}
const mocks = {
  playerStore: `
    export const entryPlayer = {}
    const methods = {
      previous: async () => globalThis.__r33Mini.calls.push('previous'),
      next: async () => globalThis.__r33Mini.calls.push('next'),
      toggle: async () => globalThis.__r33Mini.calls.push('toggle'),
      seek: seconds => globalThis.__r33Mini.calls.push(['seek', seconds]),
      setVolume: volume => globalThis.__r33Mini.calls.push(['volume', volume]),
      playFromList: async () => globalThis.__r33Mini.calls.push('playFromList')
    }
  export const logicalPlaybackIdentity = () => "test-session"
    export const usePlayerStore = selector => {
      const state = globalThis.__r33Mini.state
      const view = new Proxy(state, {get(target, prop) { return prop in methods ? methods[prop] : target[prop] }})
      return selector(view)
    }
    usePlayerStore.getState = () => new Proxy(globalThis.__r33Mini.state, {get(target, prop) { return prop in methods ? methods[prop] : target[prop] }})
  `,
  desktopApi: 'Object.defineProperty(exports, "inDesktopShell", {get: () => globalThis.__r33Mini.inDesktopShell === true, enumerable: true}); exports.commandErrorMessage = cause => String(cause); exports.getStoredLyrics = async () => null;',
  immersiveWindow: 'export const setMiniPlayerPanel = async value => { globalThis.__r33Mini.panel.push(value) };',
  'useBiliSubtitles': 'export const useBiliSubtitles = () => ({active:false, lines:undefined}); export const useStoredPlaybackLyrics = () => ({saved:{data:{biasMs:0}}, lyrics:[]});',
  playingChapter: 'export const usePlayingChapter = () => undefined;',
  useMarquee: 'export const useMarquee = () => false;',
  useVolumeWheel: 'export const useVolumeWheel = () => undefined;',
  EntryList: 'export const EntryList = () => null;',
  Artwork: "import {createElement} from 'react'; export const Artwork = ({src}) => createElement('span', {'data-artwork': src ? '1' : '0'});",
  'api/window': "export const getCurrentWindow = () => ({hide: async () => { globalThis.__r33Mini.calls.push('window-hide') }, close: async () => { globalThis.__r33Mini.calls.push('window-close') }});"
}
const bundle = await build({
  stdin: {contents: "export {MiniPlayer} from './src/features/player/MiniPlayer'", resolveDir: process.cwd()},
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom'],
  logLevel: 'silent',
  plugins: [
    {
      name: 'r33-mini-mocks',
      setup(builder) {
        builder.onResolve({filter: /.*/}, args => {
          const name = args.path.includes('api/window') ? 'api/window' : args.path.split('/').at(-1)
          if (Object.hasOwn(mocks, name)) return {path: name, namespace: 'r33m'}
          return undefined
        })
        builder.onLoad({filter: /.*/, namespace: 'r33m'}, args => ({contents: mocks[args.path], loader: 'js'}))
      }
    }
  ]
})
const api = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, module, module.exports)
  return module.exports
})()

function Accessory({onAvailable}) {
  React.useEffect(() => {
    onAvailable(true)
    return () => onAvailable(false)
  }, [onAvailable])
  return React.createElement('div', {'data-testid': 'mini-turntable', role: 'slider', 'aria-label': '音量转盘', tabIndex: 0}, '转盘')
}

function UnavailableAccessory() {
  return null
}

function titleOccurrences(container, title) {
  return [...container.querySelectorAll('.mini-player *')].filter(element => !element.closest('[aria-hidden="true"]') && [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent === title)).length
}

test.after(() => {
  cleanup()
  removeDom(dom)
})
test.afterEach(() => cleanup())

test('mini player keeps queue and turntable mutually exclusive, closes with Esc and restores focus', async () => {
  globalThis.__r33Mini.calls = []
  globalThis.__r33Mini.panel = []
  const restored = []
  const view = render(React.createElement(api.MiniPlayer, {busy: false, onRestore: () => restored.push('restore'), onFavorite: () => undefined, favoritePending: false, onError: () => undefined, volumeAccessory: Accessory}))
  const root = view.container.querySelector('.mini-player')
  const volume = view.getByRole('button', {name: '音量'})
  const queue = view.getByRole('button', {name: '迷你播放队列'})
  await waitFor(() => assert.equal(root.hasAttribute('data-queue-open'), false))
  fireEvent.click(volume)
  await waitFor(() => assert.ok(view.getByTestId('mini-turntable')))
  assert.equal(root.hasAttribute('data-volume-expanded'), true)
  assert.equal(root.hasAttribute('data-queue-open'), false)
  assert.equal(volume.getAttribute('aria-expanded'), 'true')

  fireEvent.click(queue)
  await waitFor(() => assert.ok(view.container.querySelector('.mini-queue')))
  assert.equal(root.hasAttribute('data-queue-open'), true)
  assert.equal(root.hasAttribute('data-volume-expanded'), false)
  assert.ok(view.queryByTestId('mini-turntable') === null)
  assert.equal(volume.getAttribute('aria-expanded'), 'false')

  fireEvent.keyDown(root, {key: 'Escape'})
  await waitFor(() => assert.equal(root.hasAttribute('data-queue-open'), false))
  assert.ok(document.activeElement === queue)

  fireEvent.click(volume)
  await waitFor(() => assert.ok(view.getByTestId('mini-turntable')))
  fireEvent.keyDown(root, {key: 'Escape'})
  await waitFor(() => assert.equal(root.hasAttribute('data-volume-expanded'), false))
  assert.ok(document.activeElement === volume)
  assert.equal(restored.length, 0)
  assert.ok(globalThis.__r33Mini.panel.includes(true))
  assert.ok(globalThis.__r33Mini.panel.includes(false))
  view.unmount()
})

test('mini player renders a configured expanded layout while keeping queue mutual exclusion and focus recovery', async () => {
  globalThis.__r33Mini.calls = []
  const miniLayout = {
    schema: 1,
    surface: 'mini-player',
    root: {
      type: 'column',
      children: [
        {type: 'region', id: 'player.title', accept: 'title'},
        {type: 'region', id: 'player.transport', accept: 'control'},
        {type: 'region', id: 'player.back', accept: 'control'}
      ]
    }
  }
  const snapshot = {
    revision: 1,
    platform: 'macos',
    device: 'desktop',
    reducedMotion: false,
    intents: {version: 1, regions: {}, devices: {}, global: {}},
    entries: [],
    byTarget: {},
    conflicts: []
  }
  const layoutSurface = {
    snapshot,
    target: 'layout:mini-player',
    surface: 'mini-player',
    layoutRef: 'fixture/layouts/mini',
    resolved: {entry: {reference: 'fixture/layouts/mini'}, layout: miniLayout},
    params: {}
  }
  const view = render(React.createElement(api.MiniPlayer, {busy: false, onRestore: () => undefined, onFavorite: () => undefined, favoritePending: false, onError: () => undefined, layoutSurface}))
  const root = view.container.querySelector('.mini-player')
  const volume = view.getByRole('button', {name: '音量'})
  const queueButtons = () => view.getAllByRole('button', {name: '迷你播放队列'})
  const queueControlCount = () => view.container.querySelectorAll('.mini-player [data-visual-control="queue"]').length
  const title = globalThis.__r33Mini.state.current.title
  assert.equal(titleOccurrences(view.container, title), 1, 'collapsed mini player shows the title once')
  assert.equal(queueButtons().length, 1, 'the real mini-player-window owns the only queue button')
  assert.ok(queueButtons()[0].closest('.mini-player-controls'))
  assert.equal(queueControlCount(), 1)
  assert.ok(view.queryByRole('button', {name: '播放队列'}) === null)
  fireEvent.click(volume)
  await waitFor(() => assert.ok(view.container.querySelector('.mini-volume-accessory [data-visual-layout="mini-player"]')))
  assert.equal(root.hasAttribute('data-volume-expanded'), true)
  assert.ok(view.container.querySelector('.mini-volume-panel') === null, 'expanded layout does not render the legacy volume panel')
  assert.ok(view.container.querySelector('.mini-player-info .mini-track-title') === null, 'expanded layout hides the compact title')
  assert.equal(view.container.querySelector('.visual-host-title strong')?.textContent, title)
  assert.equal(titleOccurrences(view.container, title), 1, 'expanded layout shows the title once')
  assert.equal(queueButtons().length, 1, 'expanded attachment keeps the real window queue button')
  assert.equal(queueControlCount(), 1, 'expanded attachment does not add a duplicate safety queue control')
  const layoutPrevious = view.container.querySelector('.mini-volume-accessory [data-visual-control="previous"]')
  assert.ok(layoutPrevious)
  fireEvent.click(layoutPrevious)
  assert.deepEqual(globalThis.__r33Mini.calls, ['previous'])
  const layoutPlay = view.container.querySelector('.mini-volume-accessory [data-visual-control="playPause"]')
  assert.ok(layoutPlay)
  fireEvent.click(layoutPlay)
  assert.deepEqual(globalThis.__r33Mini.calls, ['previous', 'toggle'])
  fireEvent.click(view.getByRole('button', {name: '返回完整播放页'}))
  await waitFor(() => assert.equal(root.hasAttribute('data-volume-expanded'), false))
  assert.ok(document.activeElement === volume)
  assert.equal(view.container.querySelector('.mini-player-info .mini-track-title .mini-marquee-track > span')?.textContent, title)
  assert.equal(titleOccurrences(view.container, title), 1, 'closing the expanded layout restores the compact title once')
  fireEvent.click(volume)
  await waitFor(() => assert.ok(view.container.querySelector('.mini-volume-accessory [data-visual-layout="mini-player"]')))
  assert.equal(queueButtons().length, 1)
  const queue = queueButtons()[0]
  fireEvent.click(queue)
  await waitFor(() => assert.ok(view.container.querySelector('.mini-queue')))
  assert.equal(root.hasAttribute('data-queue-open'), true)
  assert.equal(root.hasAttribute('data-volume-expanded'), false)
  assert.ok(view.container.querySelector('.mini-volume-accessory') === null)
  assert.equal(queue.getAttribute('aria-expanded'), 'true')
  fireEvent.keyDown(root, {key: 'Escape'})
  await waitFor(() => assert.equal(root.hasAttribute('data-queue-open'), false))
  assert.ok(document.activeElement === queueButtons()[0])
  assert.deepEqual(globalThis.__r33Mini.calls, ['previous', 'toggle'])
  fireEvent.click(volume)
  await waitFor(() => assert.ok(view.container.querySelector('.mini-volume-accessory [data-visual-layout="mini-player"]')))
  assert.equal(queueButtons().length, 1)
  assert.equal(queueControlCount(), 1)
  fireEvent.keyDown(root, {key: 'Escape'})
  await waitFor(() => assert.equal(root.hasAttribute('data-volume-expanded'), false))
  assert.ok(document.activeElement === volume)
  assert.deepEqual(globalThis.__r33Mini.calls, ['previous', 'toggle'])
  view.unmount()
})

test('mini player keeps the built-in volume popover when its accessory is unavailable', async () => {
  globalThis.__r33Mini.calls = []
  const view = render(React.createElement(api.MiniPlayer, {busy: false, onRestore: () => undefined, onFavorite: () => undefined, favoritePending: false, onError: () => undefined, volumeAccessory: UnavailableAccessory}))
  const root = view.container.querySelector('.mini-player')
  const title = globalThis.__r33Mini.state.current.title
  fireEvent.click(view.getByRole('button', {name: '音量'}))
  await waitFor(() => assert.ok(view.container.querySelector('.mini-volume-panel')))
  assert.ok(view.getByRole('slider', {name: '迷你播放器音量'}))
  assert.equal(root.hasAttribute('data-volume-expanded'), false)
  assert.equal(titleOccurrences(view.container, title), 1)
  view.unmount()
})

test('mini player close button routes through unified window close lifecycle instead of raw hide', async () => {
  globalThis.__r33Mini.calls = []
  globalThis.__r33Mini.inDesktopShell = true
  try {
    const view = render(React.createElement(api.MiniPlayer, {busy: false, onRestore: () => globalThis.__r33Mini.calls.push('restore'), onFavorite: () => undefined, favoritePending: false, onError: () => undefined}))
    fireEvent.click(view.getByRole('button', {name: '关闭窗口'}))
    assert.deepEqual(globalThis.__r33Mini.calls, ['window-close'])
    view.unmount()
  } finally {
    globalThis.__r33Mini.inDesktopShell = false
  }
})
