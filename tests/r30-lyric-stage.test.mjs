import '../scripts/test-guard.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {build} from 'esbuild'
import {JSDOM} from 'jsdom'

const observedCalls = {invoke: [], documents: 0}
globalThis.__r30StageCalls = observedCalls

const bundle = await build({
  stdin: {
    contents: `
      export * from './src/features/lyrics/lyricStage'
      export * from './src/features/lyrics/lyricStageRuntime'
      export {resolveVisualSelection, normalizeVisualIntents, emptyVisualIntents} from './src/features/visual/rules'
      export {sampleCompiledTrack, sampleCompiledPath, getSharedVisualScheduler, VisualFrameScheduler} from './src/features/visual/sampler'
      export {formatVisualColor, parseVisualColor} from './src/features/visual/motion'
      export {
        installVisualHost,
        refreshVisualExtensions,
        getVisualSelection,
        setVisualPreference,
        resetVisualPreferences,
        whenVisualSelectionSettled
      } from './src/features/visual'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  external: ['react'],
  plugins: [
    {
      name: 'r30-tauri-core-probe',
      setup(builder) {
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'core', namespace: 'r30tauri'}))
        builder.onLoad({filter: /.*/, namespace: 'r30tauri'}, () => ({
          contents: `export const isTauri=()=>false;export const invoke=async command=>{globalThis.__r30StageCalls.invoke.push(command);return null};`,
          loader: 'js'
        }))
      }
    }
  ],
  logLevel: 'silent'
})
const api = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
})()

const readJson = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'))
const manifests = {
  luna: await readJson('../plugins/visual/luna.type/manifest.json'),
  river: await readJson('../plugins/visual/river.motion/manifest.json'),
  studio: await readJson('../plugins/visual/studio.split/manifest.json')
}
const documents = {
  wordHighlight: await readJson('../plugins/visual/luna.type/effects/word-highlight.json'),
  vertical: await readJson('../plugins/visual/luna.type/effects/vertical-columns.json'),
  bilingual: await readJson('../plugins/visual/luna.type/effects/bilingual-stagger.json'),
  curve: await readJson('../plugins/visual/luna.type/effects/curve-lyrics.json'),
  rowboat: await readJson('../plugins/visual/river.motion/effects/rowboat-path.json'),
  stardust: await readJson('../plugins/visual/river.motion/effects/stardust.json'),
  compact: await readJson('../plugins/visual/studio.split/layouts/compact.json'),
  dial: await readJson('../plugins/visual/studio.split/widgets/dial.json'),
  clearDream: await readJson('../plugins/visual/studio.split/presets/clear-dream.json'),
  stagePreset: await readJson('../plugins/visual/studio.split/presets/clear-dream-stage.json'),
  verticalPreset: await readJson('../plugins/visual/studio.split/presets/clear-dream-vertical.json'),
  pathPreset: await readJson('../plugins/visual/studio.split/presets/clear-dream-path.json')
}

function visualWorld() {
  const extensions = [
    {manifest: structuredClone(manifests.river), grants: [], digest: 'river-d'},
    {manifest: structuredClone(manifests.luna), grants: [], digest: 'luna-d'},
    {manifest: structuredClone(manifests.studio), grants: [{name: 'player.control'}], digest: 'studio-d'}
  ]
  const map = new Map(
    Object.entries({
      'river.motion/effects/rowboat-path': documents.rowboat,
      'river.motion/effects/stardust': documents.stardust,
      'luna.type/effects/word-highlight': documents.wordHighlight,
      'luna.type/effects/vertical-columns': documents.vertical,
      'luna.type/effects/bilingual-stagger': documents.bilingual,
      'luna.type/effects/curve-lyrics': documents.curve,
      'studio.split/layouts/compact': documents.compact,
      'studio.split/widgets/dial': documents.dial,
      'studio.split/presets/clear-dream': documents.clearDream,
      'studio.split/presets/clear-dream-stage': documents.stagePreset,
      'studio.split/presets/clear-dream-vertical': documents.verticalPreset,
      'studio.split/presets/clear-dream-path': documents.pathPreset
    }).map(([key, document]) => [key, {document}])
  )
  return {extensions, documents: map}
}

function selectionFor(preset, options = {}) {
  const world = visualWorld()
  const choice = options.choice ?? {kind: 'plugin', ref: preset}
  const intents = api.normalizeVisualIntents({version: 1, global: {preset: choice}})
  return api.resolveVisualSelection({
    intents,
    extensions: world.extensions,
    documents: world.documents,
    context: {platform: options.platform ?? 'macos', device: options.device ?? 'desktop', reducedMotion: options.reducedMotion ?? false}
  })
}

function makePlayback(overrides = {}) {
  const state = {
    status: 'paused',
    progressSeconds: 0,
    durationSeconds: 120,
    rate: 1,
    playing: false,
    ...overrides
  }
  return Object.assign(state, {
    trackId: 'track-1',
    playbackIdentity: 'session-1',
    title: '测试歌曲',
    artist: '测试歌手',
    clockSeconds: () => state.clock ?? state.progressSeconds
  })
}

function makeTimeline(lines, playback, extra = {}) {
  const biasMs = extra.biasMs ?? 0
  const timed = extra.timed ?? true
  const holdUntilNext = extra.holdUntilNext ?? true
  const timeMsAt = positionSeconds => {
    const position = positionSeconds ?? (playback.playing ? playback.clockSeconds() : playback.progressSeconds)
    return position * 1000 - biasMs
  }
  return {
    source: extra.source ?? 'lyrics',
    lines,
    biasMs,
    timed,
    holdUntilNext,
    title: extra.title ?? '测试歌曲',
    artist: extra.artist ?? '测试歌手',
    activeChapterIndex: extra.activeChapterIndex ?? -1,
    playback,
    timeMsAt,
    lineIndexAt: positionSeconds => {
      if (!timed) return -1
      const time = timeMsAt(positionSeconds)
      let index = -1
      for (let at = 0; at < lines.length; at++) {
        if (lines[at].timeMs <= time) index = at
        else break
      }
      if (index >= 0 && holdUntilNext) return index
      const line = lines[index]
      if (!line) return -1
      const end = line.endTimeMs ?? (line.words?.length ? line.words.at(-1).endTimeMs : undefined)
      return end === undefined || time < end ? index : -1
    }
  }
}

const wordsLines = [
  {
    timeMs: 1000,
    text: '你好',
    words: [
      {text: '你', startTimeMs: 1000, endTimeMs: 1500},
      {text: '好', startTimeMs: 1500, endTimeMs: 2000}
    ],
    translation: 'Hello',
    romanization: 'ni hao'
  },
  {
    timeMs: 2000,
    text: '世界',
    words: [
      {text: '世', startTimeMs: 2000, endTimeMs: 2500},
      {text: '界', startTimeMs: 2500, endTimeMs: 3000}
    ],
    translation: 'World'
  },
  {timeMs: 4000, text: '结束'}
]

test('grapheme clusters keep surrogate pairs, combining marks, flags and ZWJ emoji intact', () => {
  const samples = ['你好世界', 'A👨‍👩‍👧‍👦B', '🇨🇳🇺🇸', 'e\u0301\u0323', '👋🏽', '1️⃣', '中A文B']
  for (const sample of samples) {
    const clusters = api.graphemeClusters(sample)
    assert.equal(clusters.map(cluster => cluster.text).join(''), sample)
    assert.ok(clusters.every(cluster => cluster.text.length > 0 && cluster.index >= 0))
  }
  assert.equal(api.graphemeClusters('👨‍👩‍👧‍👦').length, 1)
  assert.equal(api.graphemeClusters('🇨🇳🇺🇸').length, 2)
  assert.equal(api.graphemeClusters('e\u0301\u0323').length, 1)
  assert.equal(api.graphemeClusters('😀😀').length, 2)
})

test('vertical, mixed and long-line typography plans fall back without splitting graphemes', () => {
  const vertical = api.planLyricTypography('春风十里不如你', {requested: 'vertical'})
  assert.equal(vertical.typography, 'vertical')
  assert.equal(vertical.vertical, true)
  assert.equal(vertical.mixed, false)
  assert.equal(vertical.longLine, false)
  assert.equal(vertical.fallback, 'none')
  assert.equal(vertical.columns.flat().join(''), '春风十里不如你')

  const mixed = api.planLyricTypography('满船清梦 Hello 世界', {requested: 'vertical', maxColumnGraphemes: 6, maxColumns: 3})
  assert.equal(mixed.typography, 'vertical')
  assert.equal(mixed.mixed, true)
  assert.equal(mixed.columns.flat().join(''), '满船清梦 Hello 世界')

  const latin = api.planLyricTypography('Only Latin words', {requested: 'vertical'})
  assert.equal(latin.typography, 'horizontal')
  assert.equal(latin.fallback, 'horizontal')
  assert.equal(latin.vertical, false)

  const long = api.planLyricTypography('长'.repeat(80), {requested: 'vertical', maxColumnGraphemes: 16, maxColumns: 3})
  assert.equal(long.longLine, true)
  assert.equal(long.typography, 'horizontal')
  assert.equal(long.fallback, 'horizontal')
  assert.equal(long.graphemes.length, 80)

  const path = api.planLyricTypography('弧形排字', {requested: 'path'})
  assert.equal(path.typography, 'path')
  assert.equal(path.columns.flat().join(''), '弧形排字')
  const edgePath = api.planLyricTypography('弧形排字路径测试', {requested: 'path'})
  assert.equal(edgePath.typography, 'path', 'eight clusters still fit along the arc without overlapping')
  const crowdedPath = api.planLyricTypography('弧形排字路径测试长', {requested: 'path'})
  assert.equal(crowdedPath.typography, 'horizontal', 'a path line that would overlap falls back to horizontal')
  assert.equal(crowdedPath.longLine, true)
  assert.equal(crowdedPath.fallback, 'horizontal')
  const longPath = api.planLyricTypography('路'.repeat(80), {requested: 'path', maxColumnGraphemes: 16, maxColumns: 3})
  assert.equal(longPath.typography, 'horizontal')
  assert.equal(longPath.fallback, 'horizontal')
})

test('stage sampling matches the built-in lyric line index at fixed clocks and applies bias once', () => {
  const lines = [
    {timeMs: 0, text: '零'},
    {timeMs: 1000, text: '一', words: [{text: '一', startTimeMs: 1000, endTimeMs: 1500}], endTimeMs: 1800},
    {timeMs: 2000, text: '二'}
  ]
  const playback = makePlayback({progressSeconds: 0, durationSeconds: 10})
  const timeline = makeTimeline(lines, playback, {biasMs: 250})
  const model = api.createLyricStageModel(timeline)
  for (const seconds of [0, 0.6, 1.2, 1.24, 1.25, 1.7, 1.8, 2.2, 2.3, 5]) {
    playback.progressSeconds = seconds
    const frame = api.sampleLyricBlockProgress(model)
    let expected = -1
    const time = timeline.timeMsAt(seconds)
    for (let index = 0; index < lines.length; index++) if (lines[index].timeMs <= time) expected = index
    assert.equal(frame.activeIndex, expected, `line at ${seconds}s`)
    assert.equal(frame.timeMs, time)
  }
  // At 1.25s (after 250ms bias) line 1 has just started and its single word is at 0.
  playback.progressSeconds = 1.25
  const frame = api.sampleLyricBlockProgress(model)
  assert.equal(frame.activeIndex, 1)
  assert.equal(frame.lineProgress, 0)
  assert.equal(frame.wordProgress, 0)
  // Bias is subtracted only once: naive double subtraction would still select line 0.
  assert.equal(timeline.timeMsAt(1.25), 1000)
})

test('word timing, line fallback, translation stagger, pause/seek/rate/buffering and replay are time-derived', () => {
  const playback = makePlayback({progressSeconds: 1.25, durationSeconds: 100})
  const timeline = makeTimeline(wordsLines, playback, {biasMs: 0})
  const model = api.createLyricStageModel(timeline, 'translation')
  let frame = api.sampleLyricBlockProgress(model)
  assert.equal(frame.activeIndex, 0)
  assert.equal(frame.wordTiming, 'word')
  assert.equal(frame.lineProgress, 0.25)
  assert.equal(frame.wordIndex, 0)
  assert.equal(frame.wordProgress, 0.5)
  assert.equal(frame.words[0].progress, 0.5)
  assert.equal(frame.words[1].progress, 0)
  assert.ok(frame.translationProgress > 0 && frame.translationProgress < frame.lineProgress)
  assert.equal(model.lines[0].supplementText, 'Hello')

  playback.progressSeconds = 1.75
  frame = api.sampleLyricBlockProgress(model)
  assert.equal(frame.wordIndex, 1)
  assert.equal(frame.wordProgress, 0.5)
  assert.equal(frame.words[0].progress, 1)
  assert.ok(frame.translationProgress > 0 && frame.translationProgress < frame.lineProgress)

  const atFirst = api.sampleLyricBlockProgress(model, 1250)
  playback.progressSeconds = 1.25
  assert.deepEqual(api.sampleLyricBlockProgress(model), atFirst)

  // Backward seek reproduces the same frame at the same media time.
  const forward = [1250, 1700, 1900, 2200].map(time => api.sampleLyricBlockProgress(model, time))
  const backward = [2200, 1900, 1700, 1250].map(time => api.sampleLyricBlockProgress(model, time)).reverse()
  assert.deepEqual(backward, forward)

  // Paused, playing, buffering, rate changes and same-song replay all derive highlight from media time.
  playback.progressSeconds = 1.75
  const pausedFrame = api.sampleLyricBlockProgress(model)
  playback.status = 'playing'
  playback.playing = true
  playback.rate = 1.5
  playback.clockSeconds = () => 1.75
  const playingFrame = api.sampleLyricBlockProgress(model)
  assert.equal(playingFrame.lineProgress, pausedFrame.lineProgress)
  assert.equal(playingFrame.wordProgress, pausedFrame.wordProgress)
  assert.equal(playingFrame.translationProgress, pausedFrame.translationProgress)
  playback.status = 'buffering'
  playback.playing = false
  playback.clockSeconds = () => 9
  const bufferingFrame = api.sampleLyricBlockProgress(model)
  assert.equal(bufferingFrame.buffering, true)
  assert.equal(bufferingFrame.activeIndex, pausedFrame.activeIndex)
  assert.equal(bufferingFrame.wordProgress, pausedFrame.wordProgress)
  playback.status = 'playing'
  playback.playing = true
  playback.playbackIdentity = 'session-replay'
  playback.clockSeconds = () => 1.75
  const replayFrame = api.sampleLyricBlockProgress(model)
  assert.equal(replayFrame.activeIndex, pausedFrame.activeIndex)
  assert.equal(replayFrame.wordProgress, pausedFrame.wordProgress)

  // No word timing falls back to the line level.
  const noWords = makeTimeline([{timeMs: 1000, text: '没有逐字', endTimeMs: 2000}], makePlayback({progressSeconds: 1.5, durationSeconds: 10}))
  const fallbackModel = api.createLyricStageModel(noWords)
  const fallback = api.sampleLyricBlockProgress(fallbackModel)
  assert.equal(fallback.wordTiming, 'line')
  assert.equal(fallback.words.length, 0)
  assert.equal(fallback.wordProgress, 0.5)
  assert.equal(fallback.lineProgress, 0.5)

  // Invalid word timings also fall back instead of inventing per-character timings.
  const invalidWords = makeTimeline(
    [
      {
        timeMs: 1000,
        text: '错位',
        words: [
          {text: '错', startTimeMs: 1200, endTimeMs: 1100},
          {text: '位', startTimeMs: 1100, endTimeMs: 1200}
        ]
      }
    ],
    makePlayback({progressSeconds: 1.2, durationSeconds: 10})
  )
  const invalidModel = api.createLyricStageModel(invalidWords)
  assert.equal(api.sampleLyricBlockProgress(invalidModel).wordTiming, 'line')

  // Zero-duration lines and words resolve deterministically without dividing by zero.
  const zero = makeTimeline([{timeMs: 1000, endTimeMs: 1000, text: '零', words: [{text: '零', startTimeMs: 1000, endTimeMs: 1000}]}], makePlayback({progressSeconds: 0.9, durationSeconds: 10}))
  const zeroModel = api.createLyricStageModel(zero)
  assert.equal(api.sampleLyricBlockProgress(zeroModel, 900).lineProgress, 0)
  const zeroAt = api.sampleLyricBlockProgress(zeroModel, 1000)
  assert.equal(zeroAt.lineProgress, 1)
  assert.equal(zeroAt.wordProgress, 1)
})

test('subtitle, chapter and translation inputs share the same stage model and driver mapping', () => {
  const subtitles = [{timeMs: 500, text: '字幕一句', translation: 'Sub'}]
  const playback = makePlayback({progressSeconds: 1, durationSeconds: 4})
  const timeline = makeTimeline(subtitles, playback, {source: 'subtitles', title: '章节一', artist: '歌手', activeChapterIndex: 2, biasMs: 0})
  const model = api.createLyricStageModel(timeline, 'translation')
  const frame = api.sampleLyricBlockProgress(model)
  assert.equal(model.timeline.source, 'subtitles')
  assert.equal(model.timeline.activeChapterIndex, 2)
  assert.equal(frame.activeIndex, 0)
  assert.equal(frame.songProgress, 0.25)
  assert.equal(frame.inputs['lyrics.line'], frame.lineProgress)
  assert.equal(frame.inputs['lyrics.clock'], 1000)
  assert.equal(api.stageDriverProgress('player.progress', frame), 0.25)
  assert.equal(api.stageDriverProgress('lyrics.word', frame), frame.lineProgress)
  assert.equal(api.stageDriverProgress('lyrics.translation', frame), frame.translationProgress)
  assert.equal(api.stageDriverProgress('lyrics.clock', frame), frame.lineProgress)
})

test('path typography distributes grapheme clusters along a bounded geometric sampler', () => {
  const clusters = api.graphemeClusters('弧形排字')
  const glyphs = api.layoutClustersOnPath(clusters, offset => ({x: offset * 100, y: offset * 20, angle: offset * 90}))
  assert.equal(glyphs.map(glyph => glyph.text).join(''), '弧形排字')
  assert.equal(glyphs.length, 4)
  assert.equal(glyphs[0].offset < glyphs[1].offset, true)
  assert.equal(glyphs[3].x > glyphs[0].x, true)
  assert.equal(glyphs[0].y <= glyphs[3].y, true)
  const single = api.layoutClustersOnPath(api.graphemeClusters('单'), offset => ({x: offset * 100, y: 0, angle: 0}))
  assert.equal(single.length, 1)
  assert.ok(Math.abs(single[0].offset - 0.5) < 0.01)
})

test('real R26 stage samples resolve through R27 selection into the expected layout and primary effect', () => {
  const stageSnapshot = selectionFor('studio.split/presets/clear-dream-stage')
  const stage = api.resolveLyricStage(stageSnapshot)
  assert.equal(stage.errors.length, 0)
  assert.equal(stage.layout, 'horizontal')
  assert.equal(stage.primary.reference, 'luna.type/effects/bilingual-stagger')
  assert.deepEqual(stage.effects.map(effect => effect.reference).sort(), ['luna.type/effects/bilingual-stagger', 'river.motion/effects/rowboat-path', 'river.motion/effects/stardust'])
  assert.equal(
    stage.effects.some(effect => effect.reference === 'river.motion/effects/depth'),
    false
  )

  const verticalSnapshot = selectionFor('studio.split/presets/clear-dream-vertical')
  const vertical = api.resolveLyricStage(verticalSnapshot)
  assert.equal(vertical.layout, 'vertical')
  assert.equal(vertical.primary.reference, 'luna.type/effects/vertical-columns')
  assert.ok(vertical.effects.some(effect => effect.reference === 'river.motion/effects/stardust'))

  const pathSnapshot = selectionFor('studio.split/presets/clear-dream-path')
  const path = api.resolveLyricStage(pathSnapshot)
  assert.equal(path.layout, 'path')
  assert.equal(path.pathAvailable, true)
  assert.equal(path.primary.reference, 'luna.type/effects/curve-lyrics')

  const reducedSnapshot = selectionFor('studio.split/presets/clear-dream-stage', {reducedMotion: true})
  const reduced = api.resolveLyricStage(reducedSnapshot)
  assert.equal(reduced.reducedMotion, true)
  assert.equal(reduced.effects.length, 0)
  assert.equal(reduced.primary, undefined)
  assert.equal(reduced.layout, 'horizontal')

  const empty = api.resolveLyricStage(selectionFor('studio.split/presets/clear-dream'))
  assert.equal(empty.layout, 'horizontal')
  assert.equal(empty.effects.length, 1)

  // Explicit off and reduced motion resolve to no runtime effects, before any controller is created.
  const offSnapshot = selectionFor('studio.split/presets/clear-dream', {choice: {kind: 'off'}})
  const off = api.resolveLyricStage(offSnapshot)
  assert.equal(off.effects.length, 0)
  assert.equal(off.primary, undefined)
  assert.equal(off.reducedMotion, false)
  assert.equal(reduced.effects.length, 0)
  assert.equal(reduced.primary, undefined)
})

function manualScope() {
  let now = 0
  let next = 1
  const frames = new Map()
  return {
    now: () => now,
    requestAnimationFrame(callback) {
      const id = next++
      frames.set(id, callback)
      return id
    },
    cancelAnimationFrame(id) {
      frames.delete(id)
    },
    setTime(value) {
      now = value
    },
    flush() {
      const entries = [...frames.values()]
      frames.clear()
      for (const callback of entries) callback(now)
    },
    pendingFrames: () => frames.size
  }
}

function setupDom(lines, options = {}) {
  const dom = new JSDOM('<!doctype html><html><body><main></main></body></html>', {url: 'http://localhost', pretendToBeVisual: true})
  const document = dom.window.document
  const root = document.createElement('div')
  root.className = 'lyrics-scroll'
  const content = document.createElement('div')
  content.className = 'lyric-scroll-content'
  root.appendChild(content)
  const decoration = document.createElement('div')
  decoration.className = 'lyric-stage-decoration'
  document.body.appendChild(root)
  document.body.appendChild(decoration)
  const activeIndex = options.activeIndex ?? 0
  lines.forEach((line, index) => {
    const p = document.createElement('p')
    p.className = index === activeIndex ? 'active' : ''
    p.setAttribute('data-lyric-clickable', '')
    const body = document.createElement('span')
    body.className = 'lyric-line-body'
    const original = document.createElement('span')
    original.className = 'lyric-original'
    original.setAttribute('data-stage-line', String(index))
    if (index === activeIndex) original.setAttribute('data-stage-active', '')
    original.setAttribute('data-stage-typography', options.typography ?? 'horizontal')
    if (options.path && index === activeIndex) {
      const text = line.text
      for (const codePoint of [...text]) {
        const cluster = document.createElement('span')
        cluster.className = 'lyric-cluster stage-cluster'
        cluster.setAttribute('data-stage-cluster', '')
        cluster.setAttribute('data-stage-word', '0')
        cluster.textContent = codePoint
        original.appendChild(cluster)
      }
    } else if (line.words?.length) {
      line.words.forEach((word, wordIndex) => {
        const wordElement = document.createElement('span')
        wordElement.className = 'lyric-word stage-word'
        wordElement.setAttribute('data-stage-word', String(wordIndex))
        for (const char of [...word.text]) {
          const cluster = document.createElement('span')
          cluster.className = 'lyric-cluster'
          cluster.setAttribute('data-stage-cluster', '')
          cluster.textContent = char
          wordElement.appendChild(cluster)
        }
        original.appendChild(wordElement)
      })
    } else if (options.fallbackLine) {
      const wordElement = document.createElement('span')
      wordElement.className = 'lyric-word stage-word'
      wordElement.setAttribute('data-stage-word', '0')
      for (const char of [...line.text]) {
        const cluster = document.createElement('span')
        cluster.className = 'lyric-cluster'
        cluster.setAttribute('data-stage-cluster', '')
        cluster.textContent = char
        wordElement.appendChild(cluster)
      }
      original.appendChild(wordElement)
    }
    body.appendChild(original)
    if (line.translation && options.translation !== false) {
      const translation = document.createElement('span')
      translation.className = 'lyric-secondary'
      translation.setAttribute('data-stage-translation', String(index))
      translation.textContent = line.translation
      body.appendChild(translation)
    }
    p.appendChild(body)
    content.appendChild(p)
  })
  return {dom, document, root, decoration}
}

function memoryStorage() {
  const values = new Map()
  return {getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key)}
}

async function settleVisual() {
  for (let index = 0; index < 6; index++) await new Promise(resolve => setImmediate(resolve))
  await api.whenVisualSelectionSettled()
  await new Promise(resolve => setImmediate(resolve))
}

let stopHost

async function stageFixture(preset, lines = wordsLines, playback = makePlayback({progressSeconds: 1.25, durationSeconds: 100}), extra = {}) {
  const world = extra.world ?? visualWorld()
  observedCalls.documents = 0
  stopHost?.()
  stopHost = api.installVisualHost({
    storage: memoryStorage(),
    loadDocument: async request => {
      observedCalls.documents++
      return world.documents.get(`${request.pluginId}/${request.category}/${request.id}`) ?? {document: undefined}
    }
  })
  await api.refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop', reducedMotion: Boolean(extra.reducedMotion)})
  await settleVisual()
  await api.setVisualPreference({scope: 'global', target: 'preset', choice: preset})
  await settleVisual()
  const snapshot = api.getVisualSelection()
  const selection = api.resolveLyricStage(snapshot)
  const timeline = makeTimeline(lines, playback, extra.timeline ?? {})
  const model = api.createLyricStageModelFor(selection, timeline, extra.supplementMode ?? 'translation')
  const loadedDocuments = observedCalls.documents
  observedCalls.documents = 0
  return {snapshot, selection, timeline, model, playback, loadedDocuments}
}

test('paused stage rebinds late and recycled lines without advancing the clock', async () => {
  const scope = manualScope()
  const scheduler = api.getSharedVisualScheduler(scope)
  const {selection, model} = await stageFixture('studio.split/presets/clear-dream-stage')
  const {root, decoration} = setupDom(wordsLines, {activeIndex: 0})
  const controller = api.createLyricStageController({root, selection, model, scheduler, decorationRoot: decoration, scope})
  const line = root.querySelector('[data-stage-line="0"]')
  const parent = line.parentNode
  const template = line.cloneNode(true)
  const progress = node => node.querySelector('[data-stage-word="0"]').style.getPropertyValue('--word-progress')
  line.remove()
  controller.start()
  try {
    parent.appendChild(line)
    controller.paint()
    assert.equal(progress(line), '50.00%')
    line.remove()
    controller.paint()
    assert.equal(progress(line), '')
    parent.appendChild(template)
    controller.paint()
    assert.equal(progress(template), '50.00%')
    assert.equal(scheduler.getStats().scheduledFrame, false)
  } finally {
    controller.destroy()
  }
  assert.equal(progress(template), '')
})

test('stage controller paints words, translation, path markers, particles and meter through one shared scheduler', async () => {
  const scope = manualScope()
  const scheduler = api.getSharedVisualScheduler(scope)
  assert.equal(api.getSharedVisualScheduler(scope), scheduler)
  const {selection, timeline, model, playback, loadedDocuments} = await stageFixture('studio.split/presets/clear-dream-stage')
  assert.ok(loadedDocuments > 0, 'the document loader probe observes real plugin document loading')
  const {root, decoration} = setupDom(wordsLines, {activeIndex: 0})
  const before = JSON.stringify(timeline.lines)
  const biasBefore = timeline.biasMs
  const controller = api.createLyricStageController({root, selection, model, scheduler, decorationRoot: decoration, scope})
  controller.start()
  try {
    assert.equal(controller.stats().frames, 1)
    assert.equal(observedCalls.documents, 0, 'starting and painting the stage must not load plugin documents')
    assert.deepEqual(observedCalls.invoke, [], 'starting and painting the stage must not perform native IPC')
    assert.equal(scheduler.getStats().autoFrameSubscribers, 0, 'paused playback does not create a loop')
    assert.equal(scheduler.getStats().scheduledFrame, false)

    const line0 = root.querySelector('[data-stage-line="0"]')
    const word0 = line0.querySelector('[data-stage-word="0"]')
    const word1 = line0.querySelector('[data-stage-word="1"]')
    const translation = root.querySelector('[data-stage-translation="0"]')
    assert.match(word0.getAttribute('style') ?? '', /color:/)
    assert.notEqual(word0.getAttribute('style'), word1.getAttribute('style'))
    assert.equal(word0.style.getPropertyValue('--word-progress'), '50.00%')
    assert.equal(word1.style.getPropertyValue('--word-progress'), '0.00%')
    assert.ok(Number(translation.style.getPropertyValue('opacity')) > 0)
    assert.ok(Number(translation.style.getPropertyValue('opacity')) <= 1)

    // Decoration targets are data-driven, not keyed by plugin id.
    const targets = [...decoration.querySelectorAll('[data-stage-target]')].map(element => element.getAttribute('data-stage-target')).sort()
    assert.deepEqual(targets, ['background', 'background', 'path.river', 'progress', 'self.star-1', 'self.star-2', 'self.star-3', 'self.star-4'])
    const pathIds = [...decoration.querySelectorAll('[data-stage-path]')].map(element => element.getAttribute('data-stage-path')).sort()
    assert.deepEqual(pathIds, ['river', 'river', 'shore'])
    const marker = decoration.querySelector('.lyric-stage-path-marker[data-stage-path="river"]')
    assert.ok(marker)
    const markerAt125 = `${marker.style.getPropertyValue('left')}|${marker.style.getPropertyValue('top')}`

    const star = decoration.querySelector('[data-stage-target="self.star-1"]')
    assert.ok(star.getAttribute('style'))
    const meter = decoration.querySelector('[data-stage-target="progress"]')
    assert.ok(Number(meter.style.getPropertyValue('--stage-progress')) > 0)
    const background = decoration.querySelector('[data-stage-target="background"]')
    assert.ok(Number(background.style.getPropertyValue('opacity')) > 0)

    // Fixed clock and backward seek restore the same visual state.
    playback.progressSeconds = 50
    controller.paint()
    const markerAt50 = `${marker.style.getPropertyValue('left')}|${marker.style.getPropertyValue('top')}`
    assert.notEqual(markerAt50, markerAt125)
    const meterAt50 = Number(meter.style.getPropertyValue('--stage-progress'))
    playback.progressSeconds = 1.25
    controller.paint()
    assert.equal(`${marker.style.getPropertyValue('left')}|${marker.style.getPropertyValue('top')}`, markerAt125)
    assert.ok(Number(meter.style.getPropertyValue('--stage-progress')) < meterAt50)
    assert.equal(marker.style.getPropertyValue('left'), markerStyleAt125(marker))

    // The lyric source, bias and lines are never rewritten by the stage runtime.
    assert.equal(JSON.stringify(timeline.lines), before)
    assert.equal(timeline.biasMs, biasBefore)
  } finally {
    controller.destroy()
  }
  assert.equal(decoration.children.length, 0)
  assert.equal(root.querySelector('[data-stage-word="0"]').getAttribute('style') ?? '', '')
  assert.equal(root.querySelector('[data-stage-translation]').getAttribute('style') ?? '', '')
  assert.equal(scheduler.getStats().subscribers, 0)
  assert.equal(scheduler.getStats().scheduledFrame, false)
  assert.equal(controller.stats().activeLeases, 0)
  assert.equal(observedCalls.documents, 0)
  assert.deepEqual(observedCalls.invoke, [])
})

function markerStyleAt125(marker) {
  return marker.style.getPropertyValue('left')
}

test('playing controls use the shared scheduler loop and release it after destroy', async () => {
  const scope = manualScope()
  const scheduler = api.getSharedVisualScheduler(scope)
  const playback = makePlayback({status: 'playing', playing: true, progressSeconds: 1.25, durationSeconds: 100, clock: 1.25})
  const {selection, timeline, model, loadedDocuments} = await stageFixture('studio.split/presets/clear-dream-stage', wordsLines, playback)
  assert.ok(loadedDocuments > 0)
  const {root, decoration} = setupDom(wordsLines, {activeIndex: 0})
  const controller = api.createLyricStageController({root, selection, model, scheduler, decorationRoot: decoration, scope})
  controller.start()
  try {
    assert.equal(scheduler.getStats().autoFrameSubscribers, 1)
    assert.equal(scheduler.getStats().scheduledFrame, true)
    const frames = controller.stats().frames
    playback.clock = 1.75
    scheduler.flush()
    assert.equal(controller.stats().frames, frames + 1)
    assert.equal(observedCalls.documents, 0, 'playing frames must not reload plugin documents')
    assert.deepEqual(observedCalls.invoke, [], 'playing frames must not perform native IPC')
    const word0 = root.querySelector('[data-stage-word="0"]')
    const word1 = root.querySelector('[data-stage-word="1"]')
    assert.equal(word0.style.getPropertyValue('--word-progress'), '100.00%')
    assert.equal(word1.style.getPropertyValue('--word-progress'), '50.00%')
    // A second controller on the same window shares the same scheduler and frame source.
    const other = api.createLyricStageController({root, selection, model, scheduler, decorationRoot: decoration, scope})
    other.start()
    assert.equal(api.getSharedVisualScheduler(scope), scheduler)
    assert.equal(scheduler.getStats().scheduledFrame, true)
    scheduler.flush()
    other.destroy()
    assert.equal(scheduler.getStats().autoFrameSubscribers, 1)
    assert.equal(observedCalls.documents, 0)
    assert.deepEqual(observedCalls.invoke, [])
  } finally {
    controller.destroy()
  }
  assert.equal(scheduler.getStats().autoFrameSubscribers, 0)
  assert.equal(scheduler.getStats().scheduledFrame, false)
  assert.equal(scope.pendingFrames(), 0)
  assert.equal(JSON.stringify(timeline.lines).includes('你好'), true)
})

test('vertical layout, line-level fallback and path typography consume the same clock and restore the DOM', async () => {
  const scope = manualScope()
  const scheduler = api.getSharedVisualScheduler(scope)
  const playback = makePlayback({progressSeconds: 1.5, durationSeconds: 100})
  const vertical = await stageFixture('studio.split/presets/clear-dream-vertical', wordsLines, playback)
  const verticalDom = setupDom(wordsLines, {activeIndex: 0, typography: 'vertical'})
  const verticalController = api.createLyricStageController({root: verticalDom.root, selection: vertical.selection, model: vertical.model, scheduler, decorationRoot: verticalDom.decoration, scope})
  verticalController.start()
  const line = verticalDom.root.querySelector('[data-stage-line="0"]')
  assert.equal(vertical.model.lines[0].typography, 'vertical')
  assert.match(line.getAttribute('style') ?? '', /color:/)
  const translation = verticalDom.root.querySelector('[data-stage-translation="0"]')
  assert.ok(Number(translation.style.getPropertyValue('opacity')) >= 0)
  verticalController.destroy()
  assert.equal(line.getAttribute('style') ?? '', '')

  // Line-level fallback: no timed words -> one word wrapper receives line progress and no per-word split.
  const fallbackLines = [{timeMs: 1000, text: '没有逐字时间', endTimeMs: 2000, translation: 'No timings'}]
  const fallback = await stageFixture('studio.split/presets/clear-dream-stage', fallbackLines, makePlayback({progressSeconds: 1.5, durationSeconds: 100}), {supplementMode: 'translation'})
  const fallbackDom = setupDom(fallbackLines, {activeIndex: 0, fallbackLine: true})
  const fallbackController = api.createLyricStageController({root: fallbackDom.root, selection: fallback.selection, model: fallback.model, scheduler, decorationRoot: fallbackDom.decoration, scope})
  fallbackController.start()
  const fallbackWord = fallbackDom.root.querySelector('[data-stage-word="0"]')
  assert.equal(fallback.model.lines[0].words, null)
  assert.equal(fallbackWord.style.getPropertyValue('--word-progress'), '50.00%')
  assert.match(fallbackWord.getAttribute('style') ?? '', /color:/)
  assert.equal(fallbackDom.root.querySelectorAll('[data-stage-word]').length, 1)
  fallbackController.destroy()
  assert.equal(fallbackWord.getAttribute('style') ?? '', '')

  // Path typography positions active-line grapheme clusters along the compiled path and restores them.
  const path = await stageFixture('studio.split/presets/clear-dream-path', wordsLines, playback)
  const pathDom = setupDom(wordsLines, {activeIndex: 0, typography: 'path', path: true})
  assert.equal(path.selection.layout, 'path')
  assert.equal(path.model.lines[0].typography, 'path')
  const pathController = api.createLyricStageController({root: pathDom.root, selection: path.selection, model: path.model, scheduler, decorationRoot: pathDom.decoration, scope})
  pathController.start()
  const clusters = [...pathDom.root.querySelectorAll('[data-stage-line="0"] [data-stage-cluster]')]
  assert.deepEqual(clusters.map(cluster => cluster.textContent).join(''), '你好')
  assert.ok(clusters.every(cluster => cluster.style.getPropertyValue('left') && cluster.style.getPropertyValue('top')))
  assert.notEqual(clusters[0].style.getPropertyValue('left'), clusters[1].style.getPropertyValue('left'))
  pathController.destroy()
  assert.equal(clusters[0].getAttribute('style') ?? '', '')
  assert.equal(clusters[1].getAttribute('style') ?? '', '')
})

test('reduced motion and engines without WAAPI keep highlights readable, skip decoration and never call native or plugin code', async () => {
  const scope = manualScope()
  const scheduler = api.getSharedVisualScheduler(scope)
  const playback = makePlayback({progressSeconds: 1.5, durationSeconds: 100})
  const reduced = await stageFixture('studio.split/presets/clear-dream-stage', wordsLines, playback, {reducedMotion: true})
  const dom = setupDom(wordsLines, {activeIndex: 0})
  const controller = api.createLyricStageController({root: dom.root, selection: reduced.selection, model: reduced.model, scheduler, decorationRoot: dom.decoration, reducedMotion: true, scope})
  controller.start()
  try {
    assert.equal(reduced.selection.effects.length, 0)
    assert.equal(controller.isAvailable, false)
    assert.equal(dom.decoration.children.length, 0)
    assert.equal(controller.stats().waapiAnimations, 0)
    assert.equal(controller.stats().frames, 1)
    assert.equal(observedCalls.documents, 0, 'reduced motion must not load plugin documents')
    assert.deepEqual(observedCalls.invoke, [], 'reduced motion must not perform native IPC')
    assert.equal(scheduler.getStats().autoFrameSubscribers, 0)
  } finally {
    controller.destroy()
  }
  assert.equal(reduced.timeline.biasMs, 0)
  // Engines without Web Animations still paint through the base transform/color path.
  const base = await stageFixture('studio.split/presets/clear-dream-stage', wordsLines, playback)
  const baseDom = setupDom(wordsLines, {activeIndex: 0})
  const baseController = api.createLyricStageController({root: baseDom.root, selection: base.selection, model: base.model, scheduler, decorationRoot: baseDom.decoration, scope})
  baseController.start()
  try {
    assert.equal(baseController.isAvailable, true)
    const word0 = baseDom.root.querySelector('[data-stage-word="0"]')
    assert.match(word0.getAttribute('style') ?? '', /color:/)
    assert.equal(baseDom.document.querySelectorAll('p').length, wordsLines.length)
    assert.equal(observedCalls.documents, 0, 'base fallback must not load plugin documents')
    assert.deepEqual(observedCalls.invoke, [], 'base fallback must not perform native IPC')
  } finally {
    baseController.destroy()
  }
})

test('custom lyric layouts keep decorations outside the scrolling text and release them on teardown', async () => {
  const scope = manualScope()
  const scheduler = api.getSharedVisualScheduler(scope)
  const {selection, model} = await stageFixture('studio.split/presets/clear-dream-stage')
  const {root, document} = setupDom(wordsLines, {activeIndex: 0})
  const region = document.createElement('div')
  region.dataset.region = 'player.lyrics'
  root.classList.add('lyrics-scroll')
  document.body.appendChild(region)
  region.appendChild(root)
  const controller = api.createLyricStageController({root, selection, model, scheduler, scope})
  controller.start()
  try {
    assert.ok(region.querySelector(':scope > .lyric-stage-decoration'))
    assert.ok(root.querySelector('.lyric-stage-decoration') === null)
  } finally {
    controller.destroy()
  }
  assert.ok(region.querySelector('.lyric-stage-decoration') === null)
})

test('line-only stagger uses the authored span across graphemes and restores the original spans', async () => {
  const world = visualWorld()
  const verse = {
    ...documents.bilingual,
    tracks: [
      {
        target: 'text.word',
        property: 'opacity',
        keys: [
          [0, 0],
          [0.05, 1],
          [1, 1]
        ],
        stagger: -0.6
      }
    ]
  }
  world.documents.set('luna.type/effects/bilingual-stagger', {document: verse})
  const lines = [{timeMs: 1000, endTimeMs: 2000, text: '月光在指尖停泊，湖面的星光晃动'}]
  const playback = makePlayback({progressSeconds: 1.2, durationSeconds: 100})
  const stage = await stageFixture('studio.split/presets/clear-dream-stage', lines, playback, {world})
  const scope = manualScope()
  const dom = setupDom(lines, {activeIndex: 0, fallbackLine: true})
  const controller = api.createLyricStageController({root: dom.root, selection: stage.selection, model: stage.model, scheduler: api.getSharedVisualScheduler(scope), decorationRoot: dom.decoration, scope})
  const clusters = dom.root.querySelectorAll('[data-stage-cluster]')
  const last = clusters[clusters.length - 1]
  try {
    controller.start()
    assert.equal(clusters[0].style.opacity, '1')
    assert.ok(Number(last.style.opacity) < 0.2)
    playback.progressSeconds = 1.55
    controller.paint()
    assert.equal(last.style.opacity, '0')
    playback.progressSeconds = 1.7
    controller.paint()
    assert.equal(last.style.opacity, '1')
  } finally {
    controller.destroy()
  }
  assert.equal(last.getAttribute('style') ?? '', '')
})
