import '../scripts/test-guard.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {build} from 'esbuild'
import {JSDOM} from 'jsdom'
import {createElement} from 'react'
import {act, render, waitFor} from '@testing-library/react'

const requireFromHere = createRequire(import.meta.url)
const {QueryClient, QueryClientProvider} = requireFromHere('@tanstack/react-query')

const readJson = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'))
const manifests = {
  luna: await readJson('../plugins/visual/luna.type/manifest.json'),
  river: await readJson('../plugins/visual/river.motion/manifest.json'),
  studio: await readJson('../plugins/visual/studio.split/manifest.json')
}
const docs = {
  'river.motion/effects/depth': await readJson('../plugins/visual/river.motion/effects/depth.json'),
  'river.motion/effects/rowboat-path': await readJson('../plugins/visual/river.motion/effects/rowboat-path.json'),
  'river.motion/effects/stardust': await readJson('../plugins/visual/river.motion/effects/stardust.json'),
  'luna.type/effects/word-highlight': await readJson('../plugins/visual/luna.type/effects/word-highlight.json'),
  'luna.type/effects/vertical-columns': await readJson('../plugins/visual/luna.type/effects/vertical-columns.json'),
  'luna.type/effects/bilingual-stagger': await readJson('../plugins/visual/luna.type/effects/bilingual-stagger.json'),
  'luna.type/effects/curve-lyrics': await readJson('../plugins/visual/luna.type/effects/curve-lyrics.json'),
  'studio.split/layouts/compact': await readJson('../plugins/visual/studio.split/layouts/compact.json'),
  'studio.split/widgets/dial': await readJson('../plugins/visual/studio.split/widgets/dial.json'),
  'studio.split/presets/clear-dream': await readJson('../plugins/visual/studio.split/presets/clear-dream.json'),
  'studio.split/presets/clear-dream-stage': await readJson('../plugins/visual/studio.split/presets/clear-dream-stage.json'),
  'studio.split/presets/clear-dream-vertical': await readJson('../plugins/visual/studio.split/presets/clear-dream-vertical.json'),
  'studio.split/presets/clear-dream-path': await readJson('../plugins/visual/studio.split/presets/clear-dream-path.json')
}
const extensions = [
  {manifest: structuredClone(manifests.river), grants: [], digest: 'river-d'},
  {manifest: structuredClone(manifests.luna), grants: [], digest: 'luna-d'},
  {manifest: structuredClone(manifests.studio), grants: [{name: 'player.control'}], digest: 'studio-d'}
]

const fixtureLines = [
  {timeMs: 0, text: '还没开口', translation: 'Before the first word'},
  {
    timeMs: 2000,
    text: '春风十里不如你',
    translation: 'Spring breeze cannot compare to you',
    words: [
      {text: '春', startTimeMs: 2000, endTimeMs: 2300},
      {text: '风', startTimeMs: 2300, endTimeMs: 2600},
      {text: '十', startTimeMs: 2600, endTimeMs: 2900},
      {text: '里', startTimeMs: 2900, endTimeMs: 3200},
      {text: '不', startTimeMs: 3200, endTimeMs: 3500},
      {text: '如', startTimeMs: 3500, endTimeMs: 3800},
      {text: '你', startTimeMs: 3800, endTimeMs: 4200}
    ]
  },
  {timeMs: 4400, text: '满船清梦压星河', translation: 'A boat of clear dreams presses the star river'},
  {timeMs: 6400, text: '满船清梦 Hello 世界', translation: 'Mixed columns'},
  {timeMs: 8400, text: '长'.repeat(50), translation: 'Long line fallback'}
]

const uiMocks = {
  platform: `export const isMobile=false,isIOS=false,isOHOS=false,isAndroid=false,isLargeScreen=false;`,
  ScrollingTrackTitle: `import {createElement} from 'react';export const ScrollingTrackTitle=({enabled,text})=>createElement('h1',{'data-marquee-enabled':enabled},text);`,
  useCompactLayout: `export const useCompactLayout=()=>false;export const useTabletWidth=()=>true;`,
  playerStore: `
    const view = () => ({...globalThis.__r30Entry.state})
    export const usePlayerStore = selector => selector(view())
    usePlayerStore.getState = () => view()
    usePlayerStore.subscribe = listener => {
      globalThis.__r30Entry.listeners.add(listener)
      return () => globalThis.__r30Entry.listeners.delete(listener)
    }
    export const logicalPlaybackIdentity = () => globalThis.__r30Entry.state.session
    export const playbackClock = () => globalThis.__r30Entry.state.progressSeconds
    export const playbackRates = [0.75, 1, 1.5, 2]
    export const reloadCurrentAudioSource = () => {}
  `,
  floatingLyrics: `export const useFloatingLyrics=selector=>selector({error:''});export const clearFloatingLyricsError=()=>{};`,
  useBiliSubtitles: `export const useBiliSubtitles=()=>globalThis.__r30Entry.subtitles;`,
  useAutoLyricAlignment: `export const useAutoLyricAlignment=()=>({busy:false,message:'',failed:false,openBiasEditor(){}});export const editingBias=()=>false;export const watchEditors=()=>()=>{};`,
  useSourceTitleMetadata: `export const useSourceTitleMetadata=()=>({parts: []});`,
  CommentsPanel: `import {createElement} from 'react';export const CommentsPanel=({aid})=>createElement('output',{'data-comment-aid':aid});`,
  useArtworkFit: `export const useArtworkFit=()=>({stage:{current:null},onRatio(){}});`,
  mobileAudio: `export const controlMobileAudio=async()=>undefined;`,
  offlinePlayback: `export const useOfflinePlayback=selector=>selector({offline:false});export const isPlaybackOffline=()=>false;`,
  usePlaybackChapters: `export const usePlaybackChapters=()=>({items:[],directoryOpen:false});`,
  useChapterSongs: `export const useChapterSongs=()=>({query:{data:undefined},save:async()=>undefined});`,
  danmaku: `export const useLargeDanmaku=()=>({visible:false});export const LargeDanmakuSettings=()=>null;`,
  videoDiagnostics: `export const getDiagnosticVideoSource=async()=>({videoUrl:'',codecs:'',diagnostic:{}});export const videoSourceIssue=cause=>({message:(cause&&cause.message)||String(cause)});`,
  SyncedVideo: `import {createElement} from 'react';export const SyncedVideo=()=>createElement('video');`,
  trackActionStore: `export const chooseTrackPlaylist=()=>{};`,
  desktopApi: `
    export const getStoredLyrics = async () => {
      globalThis.__r30Entry.counts.getStoredLyrics++
      return globalThis.__r30Entry.stored
    }
    export const saveStoredLyrics = async () => {
      globalThis.__r30Entry.counts.saveStoredLyrics++
      return null
    }
    export const setStoredLyricsBias = async (trackId, biasMs, expected) => {
      globalThis.__r30Entry.counts.setStoredLyricsBias++
      return {...expected, biasMs}
    }
    export const saveLyricsWithMetadata = async () => {
      globalThis.__r30Entry.counts.saveStoredLyrics++
      return null
    }
    export const enrichStoredLyricLines = async () => {
      globalThis.__r30Entry.counts.enrichStoredLyricLines++
      return null
    }
    export const getDanmaku = async () => null
    export const clearStoredLyrics = async () => null
    export const getVideoSource = async () => null
    export const getVideoParts = async () => ({parts: []})
    export const saveLibraryTrack = async track => track
    export const getVideoDescription = async () => null
    export const lyricMatchVersion = async () => null
    export const searchMetadataCatalog = async () => null
    export const searchLyrics = async () => ({candidates: []})
    export const commandErrorMessage = cause => (cause && cause.message) || String(cause)
    export const toTrackInput = track => track
    export const inDesktopShell = false
  `,
  'bindings.gen': `
    export const commands = {
      getChapterSongs: async () => ({session: 'session', revision: 'r1', chapterRevision: 'c1', songs: []}),
      saveChapterSongs: async () => ({session: 'session', revision: 'r1', chapterRevision: 'c1', songs: []}),
      extensionDispatch: async () => {
        globalThis.__r30Entry.counts.extensionDispatch++
        return null
      }
    }
  `,
  event: `export const listen=async()=>()=>{};export const emit=async()=>{};`,
  core: `export const isTauri=()=>false;export const invoke=async(command)=>{ if (command === 'extension_dispatch') globalThis.__r30Entry.counts.extensionDispatch++; return null };`
}
for (const [module, names] of Object.entries({
  SeekRange: ['SeekRange'],
  FloatingLyricsToggle: ['FloatingLyricsToggle'],
  SeasonBrowser: ['SeasonBrowser'],
  MobilePlaybackRate: ['MobilePlaybackRate', 'PlaybackRateEntry'],
  PlaybackSettings: ['PlaybackSettings'],
  SleepTimer: ['SleepTimerEntry'],
  MetadataDialog: ['MetadataDialog'],
  PlayingVideoReplacement: ['PlayingVideoReplacement'],
  TouchOptions: ['TouchOptions'],
  MobilePartsPage: ['MobilePartsPage'],
  TrackLyricsDialog: ['TrackLyricsDialog'],
  DanmakuCanvas: ['DanmakuCanvas'],
  LyricsBiasControl: ['LyricsBiasControl'],
  LyricSearch: ['LargeLyricSearch'],
  PlaybackError: ['CopyPlaybackDiagnostics'],
  ChapterDirectory: ['ChapterDirectory'],
  ChapterSongEditor: ['ChapterSongEditor'],
  ChapterTrigger: ['ChapterTrigger'],
  ChapterSeekRange: ['ChapterSeekRange']
}))
  uiMocks[module] = names.map(name => `export const ${name}=()=>null;`).join('')
uiMocks.PlaybackError += `export const PlaybackErrorText=({issue})=>issue.message;`

const bundle = await build({
  stdin: {
    contents: `
      export {LyricsView} from './src/features/lyrics/LyricsView'
      export * as visual from './src/features/visual'
      export {refreshVisualExtensions as refreshVisual} from './src/features/visual/host'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  loader: {'.css': 'empty'},
  external: ['react', 'react-dom', 'react/jsx-runtime', '@tanstack/react-query'],
  plugins: [
    {
      name: 'r30-entry-mocks',
      setup(builder) {
        builder.onResolve({filter: /.*/}, args => {
          const name = args.path.split('/').at(-1)
          if (Object.hasOwn(uiMocks, name)) return {path: name, namespace: 'r30entry'}
          return undefined
        })
        builder.onLoad({filter: /.*/, namespace: 'r30entry'}, args => ({contents: uiMocks[args.path], loader: 'js', resolveDir: process.cwd()}))
      }
    }
  ]
})
const bootstrapDom = new JSDOM('<!doctype html><html><body></body></html>', {url: 'http://localhost', pretendToBeVisual: true})
const bootstrapGlobals = ['window', 'document', 'localStorage', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'HTMLElement', 'ResizeObserver']
const bootstrapPrevious = bootstrapGlobals.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
for (const name of bootstrapGlobals) Object.defineProperty(globalThis, name, {configurable: true, writable: true, value: name === 'window' ? bootstrapDom.window : bootstrapDom.window[name]})
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
  unobserve() {}
}
domMatchMedia(bootstrapDom)
const ui = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(requireFromHere, module, module.exports)
  return module.exports
})()
const visual = ui.visual

function domMatchMedia(dom) {
  dom.window.matchMedia = media => ({media, matches: false, addEventListener() {}, removeEventListener() {}})
}

function storage() {
  const values = new Map()
  return {getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key)}
}

async function settle() {
  for (let index = 0; index < 8; index++) await new Promise(resolve => setImmediate(resolve))
  await visual.whenVisualSelectionSettled()
  await new Promise(resolve => setImmediate(resolve))
}

test('LyricsView entry wires real visual selection, lyric stage actions, source/chapter/subtitle isolation and reduced motion fallback', async t => {
  const dom = new JSDOM('<!doctype html><html><body><main></main><div id="lyrics-dock-actions"></div></body></html>', {url: 'http://localhost', pretendToBeVisual: true})
  const globals = ['window', 'document', 'localStorage', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'HTMLElement', 'HTMLVideoElement', 'ResizeObserver', 'Audio', 'AudioContext', 'webkitAudioContext']
  for (const name of globals) {
    if (name === 'Audio' || name === 'AudioContext' || name === 'webkitAudioContext') {
      Object.defineProperty(globalThis, name, {configurable: true, writable: true, value: class CountingAudio {}})
    } else {
      const value = name === 'window' ? dom.window : dom.window[name]
      Object.defineProperty(globalThis, name, {configurable: true, writable: true, value})
    }
  }
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
    unobserve() {}
  }
  dom.window.matchMedia = media => ({media, matches: false, addEventListener() {}, removeEventListener() {}})
  dom.window.HTMLElement.prototype.scrollTo = function ({top}) {
    this.scrollTop = top
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const track = {
    id: 'r30-entry-track',
    source: {provider: 'bilibili', bvid: 'BVr30', cid: 30, page: 1, aid: 30, uploaderName: 'R30'},
    title: '满船清梦',
    artist: 'R30',
    durationSeconds: 120,
    coverUrl: ''
  }
  const state = {
    current: track,
    status: 'paused',
    sleep: {deadline: 0, afterTrack: false},
    progressSeconds: 3.05,
    durationSeconds: 120,
    rate: 1,
    session: 'session-1',
    seekCalls: [],
    toggleCalls: 0,
    seek(seconds) {
      this.seekCalls.push(seconds)
      this.progressSeconds = seconds
    },
    toggle() {
      this.toggleCalls++
    }
  }
  const counts = {getStoredLyrics: 0, saveStoredLyrics: 0, setStoredLyricsBias: 0, enrichStoredLyricLines: 0, extensionDispatch: 0}
  const stored = {
    trackId: track.id,
    provider: 'local',
    providerLyricId: '1',
    rawText: fixtureLines.map(line => `[00:0${Math.floor(line.timeMs / 1000)}.00]${line.text}`).join('\n'),
    parsedJson: JSON.stringify(fixtureLines),
    biasMs: 250,
    biasSource: 'manual',
    selectedManually: true
  }
  const subtitles = {
    choices: [],
    active: false,
    preferred: false,
    busy: false,
    message: '',
    lines: undefined,
    choice: undefined,
    toggle() {
      this.active = !this.active
    },
    select() {},
    clearOverride() {}
  }
  globalThis.__r30Entry = {state, counts, stored, subtitles, listeners: new Set()}
  const stopHost = visual.installVisualHost({
    storage: storage(),
    loadDocument: async request => ({document: docs[`${request.pluginId}/${request.category}/${request.id}`]})
  })
  await ui.refreshVisual(extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
  await settle()
  t.after(async () => {
    stopHost()
    await settle()
    for (const [name, descriptor] of bootstrapPrevious) {
      if (descriptor === undefined) delete globalThis[name]
      else Object.defineProperty(globalThis, name, descriptor)
    }
    delete globalThis.__r30Entry
    dom.window.close()
    bootstrapDom.window.close()
  })

  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
  const noop = () => {}
  const chapters = {items: [], directoryOpen: false, duration: 120, origin: 'official', activeIndex: 0, songLibrary: {query: {}}, isCurrent: () => true, seek: noop, toggle: noop, close: noop}
  const tree = () =>
    createElement(
      QueryClientProvider,
      {client},
      createElement(ui.LyricsView, {
        open: true,
        chapters,
        fullscreenRequested: false,
        setVideoFullscreen: noop,
        onClose: noop,
        onMiniPlayer: noop,
        onOpenSleepTimer: noop,
        onFavorite: noop,
        favoritePending: false,
        onOpenCollection: noop
      })
    )
  dom.window.localStorage.setItem('lyrics-supplement', 'translation')
  const view = render(tree(), {container: dom.window.document.querySelector('main')})
  try {
    await waitFor(() => assert.match(dom.window.document.querySelector('.lyrics-scroll')?.textContent ?? '', /春风十里不如你/))
    await act(async () => {
      await visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'studio.split/presets/clear-dream-stage'})
      await settle()
    })
    await waitFor(() => assert.equal(dom.window.document.querySelector('.lyrics-view')?.getAttribute('data-lyric-stage'), 'active'))
    const document = dom.window.document
    assert.equal(document.querySelector('.lyrics-view')?.getAttribute('data-lyric-layout'), 'horizontal')
    const active = document.querySelector('.lyric-original[data-stage-active]')
    assert.ok(active)
    assert.equal(active.getAttribute('data-stage-line'), '1')
    const words = [...active.querySelectorAll('[data-stage-word]')]
    assert.equal(words.length, 7)
    assert.equal(words.map(word => [...word.querySelectorAll('.lyric-cluster')].map(cluster => cluster.textContent).join('')).join(''), '春风十里不如你')
    assert.match(words[0].getAttribute('style') ?? '', /color:/)
    const wordProgress = () => [...document.querySelectorAll('.lyric-original[data-stage-active] [data-stage-word]')].map(word => word.style.getPropertyValue('--word-progress'))
    assert.equal(wordProgress()[2], '66.67%')
    // A paused seek/back-seek repaints from the updated media time without starting a scheduler loop.
    state.progressSeconds = 3.6
    await act(async () => {
      view.rerender(tree())
      await settle()
    })
    assert.equal(wordProgress()[4], '50.00%')
    state.progressSeconds = 3.05
    await act(async () => {
      view.rerender(tree())
      await settle()
    })
    assert.equal(wordProgress()[2], '66.67%')
    const translation = document.querySelector('.lyric-secondary[data-stage-translation="1"]')
    assert.ok(translation)
    assert.ok(Number(translation.style.getPropertyValue('opacity')) > 0)
    const decoration = document.querySelector('.lyric-stage-decoration')
    assert.ok(decoration)
    assert.ok(decoration.querySelector('[data-stage-target="background"]'))
    assert.ok(decoration.querySelector('[data-stage-target="progress"]'))
    assert.ok(decoration.querySelector('[data-stage-target="self.star-1"]'))
    assert.ok(decoration.querySelector('.lyric-stage-path-marker[data-stage-path="river"]'))
    assert.ok((document.querySelector('.lyrics-open') ?? null) === null)
    assert.ok(document.querySelector('.lyrics-close'))
    assert.ok(document.querySelector('.video-mode-toggle'))
    assert.ok(document.querySelector('.lyrics-supplement-toggle'))

    // Clicking a lyric line keeps host seek behavior; stage switching never reloads or writes lyrics.
    const before = {...counts}
    const clickable = document.querySelectorAll('.lyrics-scroll p[data-lyric-clickable]')[2]
    act(() => clickable.click())
    assert.equal(state.seekCalls.length, 1)
    await act(async () => {
      await visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'studio.split/presets/clear-dream-vertical'})
      await settle()
    })
    await waitFor(() => assert.equal(document.querySelector('.lyrics-view')?.getAttribute('data-lyric-layout'), 'vertical'))
    await act(async () => {
      await visual.setVisualPreference({scope: 'global', target: 'preset', choice: 'studio.split/presets/clear-dream-path'})
      await settle()
    })
    await waitFor(() => assert.equal(document.querySelector('.lyrics-view')?.getAttribute('data-lyric-layout'), 'path'))
    const pathClusters = [...document.querySelectorAll('.lyric-original[data-stage-active] [data-stage-cluster]')]
    assert.ok(pathClusters.length >= 1)
    assert.ok(pathClusters.every(cluster => cluster.style.getPropertyValue('left') && cluster.style.getPropertyValue('top')))
    assert.equal(state.seekCalls.length, 1)
    assert.equal(stored.biasMs, 250)
    assert.equal(counts.saveStoredLyrics, before.saveStoredLyrics)
    assert.equal(counts.setStoredLyricsBias, before.setStoredLyricsBias)
    assert.equal(counts.extensionDispatch, before.extensionDispatch)
    assert.equal(counts.getStoredLyrics, before.getStoredLyrics)

    // Reduced motion drops effects to builtin lyrics without losing readability or controls.
    await act(async () => {
      await visual.refreshVisualExtensions(extensions, {platform: 'macos', device: 'desktop', reducedMotion: true})
      await settle()
    })
    await waitFor(() => assert.equal(document.querySelector('.lyrics-view')?.getAttribute('data-lyric-stage'), null))
    assert.equal(document.querySelectorAll('.lyric-stage-decoration [data-stage-target]').length, 0)
    assert.match(document.querySelector('.lyrics-scroll')?.textContent ?? '', /春风十里不如你/)
    assert.ok(document.querySelector('.lyrics-close'))
    assert.ok(document.querySelector('.lyrics-supplement-toggle'))
    await act(async () => {
      await visual.refreshVisualExtensions(extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await settle()
    })
    await waitFor(() => assert.equal(document.querySelector('.lyrics-view')?.getAttribute('data-lyric-stage'), 'active'))
  } finally {
    view.unmount()
    client.clear()
  }
})
