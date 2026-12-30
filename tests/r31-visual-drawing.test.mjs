import '../scripts/test-guard.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {build} from 'esbuild'
import {JSDOM} from 'jsdom'

const observed = {invoke: []}
globalThis.__r31Calls = observed
const bundle = await build({
  stdin: {
    contents: `
      export * from './src/features/visual/audio'
      export * from './src/features/visual/drawing'
      export {compileVisualEffect} from './src/features/visual/compiler'
      export {validateVisualDocument} from './packages/plugin-sdk/contract.mjs'
      export * from './src/features/visual/index'
      export {getSharedVisualScheduler, sampleCompiledTrack} from './src/features/visual/sampler'
      export * from './src/features/lyrics/lyricStage'
      export * from './src/features/lyrics/lyricStageRuntime'
      export * from './src/shared/memoryBudget'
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
      name: 'r31-test-probe',
      setup(builder) {
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'core', namespace: 'r31tauri'}))
        builder.onLoad({filter: /.*/, namespace: 'r31tauri'}, () => ({
          contents: `export const isTauri=()=>false;export const invoke=async command=>{globalThis.__r31Calls.invoke.push(command);return null};`,
          loader: 'js'
        }))
        builder.onResolve({filter: /^\.\/drawing(Canvas|Pixi|Three)$/}, args => ({path: args.path, namespace: 'r31renderer'}))
        builder.onLoad({filter: /.*/, namespace: 'r31renderer'}, () => ({
          contents: `export const createCanvasDrawingRenderer=async()=>{throw new Error('canvas stub')};export const createPixiDrawingRenderer=async()=>{throw new Error('pixi stub')};export const createThreeDrawingRenderer=async()=>{throw new Error('three stub')};`,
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

const fixture = JSON.parse(await readFile(new URL('./fixtures/ui-plugin/protocols.json', import.meta.url), 'utf8'))
const waveManifest = structuredClone(fixture.visual.samples.wave.manifest)
const waveDocument = structuredClone(fixture.visual.samples.wave.files['effects/spectrum-backdrop.json'])

function memoryStorage() {
  const values = new Map()
  return {getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key)}
}

async function settle() {
  for (let index = 0; index < 8; index++) await new Promise(resolve => setImmediate(resolve))
  await api.whenVisualSelectionSettled()
  await new Promise(resolve => setImmediate(resolve))
}

function makeTimeline(playback) {
  const lines = [
    {
      timeMs: 1000,
      text: '满船清梦',
      words: [
        {text: '满', startTimeMs: 1000, endTimeMs: 1500},
        {text: '船', startTimeMs: 1500, endTimeMs: 2000}
      ]
    },
    {timeMs: 2000, text: '星河'}
  ]
  return {
    source: 'lyrics',
    lines,
    biasMs: 0,
    timed: true,
    holdUntilNext: true,
    title: '满船清梦',
    artist: '测试',
    activeChapterIndex: -1,
    playback,
    timeMsAt: positionSeconds => (positionSeconds ?? (playback.playing ? playback.clockSeconds() : playback.progressSeconds)) * 1000,
    lineIndexAt: positionSeconds => {
      const time = (positionSeconds ?? (playback.playing ? playback.clockSeconds() : playback.progressSeconds)) * 1000
      let index = -1
      for (let at = 0; at < lines.length; at++) if (lines[at].timeMs <= time) index = at
      return index
    }
  }
}

function makePlayback(overrides = {}) {
  const state = {status: 'paused', progressSeconds: 1.25, durationSeconds: 100, rate: 1, playing: false, ...overrides}
  return Object.assign(state, {
    trackId: 'r31-track',
    playbackIdentity: 'r31-session',
    title: '满船清梦',
    artist: '测试',
    clockSeconds: () => state.clock ?? state.progressSeconds
  })
}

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
    pendingFrames: () => frames.size
  }
}

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><main><div class="lyrics-scroll"></div></main></body></html>', {url: 'http://localhost', pretendToBeVisual: true})
  const document = dom.window.document
  const root = document.querySelector('.lyrics-scroll')
  root.className = 'lyrics-scroll'
  const content = document.createElement('div')
  content.className = 'lyric-scroll-content'
  const p = document.createElement('p')
  p.className = 'active'
  p.setAttribute('data-lyric-clickable', '')
  const body = document.createElement('span')
  body.className = 'lyric-line-body'
  const original = document.createElement('span')
  original.className = 'lyric-original'
  original.setAttribute('data-stage-line', '0')
  original.setAttribute('data-stage-active', '')
  original.setAttribute('data-stage-typography', 'horizontal')
  for (const [index, text] of ['满', '船'].entries()) {
    const word = document.createElement('span')
    word.className = 'lyric-word stage-word'
    word.setAttribute('data-stage-word', String(index))
    word.textContent = text
    original.appendChild(word)
  }
  body.appendChild(original)
  p.appendChild(body)
  content.appendChild(p)
  root.appendChild(content)
  const decoration = document.createElement('div')
  decoration.className = 'lyric-stage-decoration'
  document.body.appendChild(root)
  document.body.appendChild(decoration)
  return {dom, document, root, decoration}
}

async function selectionFor(doc, manifest = waveManifest, target = 'region:lyrics.background') {
  const extension = {manifest, grants: [], digest: 'r31-digest'}
  const stop = api.installVisualHost({
    storage: memoryStorage(),
    loadDocument: async () => ({digest: 'r31-digest', document: structuredClone(doc)})
  })
  await api.refreshVisualExtensions([extension], {platform: 'macos', device: 'desktop', reducedMotion: false})
  await settle()
  await api.setVisualPreference({scope: 'region', target, choice: `${manifest.id}/effects/spectrum-backdrop`})
  await settle()
  const snapshot = api.getVisualSelection()
  return {snapshot, stop}
}

function fakeRendererFactory(overrides = {}) {
  const calls = []
  const renderers = []
  const captured = []
  const factory = async (backend, options) => {
    calls.push(backend)
    captured.push({backend, options})
    if (overrides.failBackends?.includes(backend)) throw new Error(`failed ${backend}`)
    let disposed = false
    let frames = 0
    let lastFrame
    let lastLayers
    const renderer = {
      backend,
      resize() {},
      render(frame, layers) {
        if (disposed) throw new Error('render after dispose')
        frames++
        lastFrame = frame
        lastLayers = layers
        overrides.onRender?.({backend, frame, layers, options})
      },
      dispose() {
        disposed = true
      }
    }
    renderers.push({backend, renderer, options, stats: () => ({frames, lastFrame, lastLayers, disposed})})
    return renderer
  }
  return {factory, calls, renderers, captured}
}

test('audio time fallback is deterministic, seek-aware and shared without opening an audio context', () => {
  assert.equal(typeof globalThis.AudioContext, 'undefined')
  const first = api.timeAudioFeatures(1250, true, 1)
  const second = api.timeAudioFeatures(1250, true, 1)
  const later = api.timeAudioFeatures(3250, true, 1)
  const paused = api.timeAudioFeatures(1250, false, 1)
  assert.equal(first.source, 'time')
  assert.equal(first.bands.length, api.AUDIO_BAND_COUNT)
  assert.deepEqual([...first.bands], [...second.bands])
  assert.equal(first.energy, second.energy)
  assert.notDeepEqual([...first.bands], [...later.bands])
  assert.ok(first.energy >= 0 && first.energy <= 1)
  assert.ok(first.peak >= 0 && first.peak <= 1)
  assert.ok(paused.energy < first.energy)
  const inputs = api.audioInputValues(first)
  const average = [...first.bands].reduce((sum, value) => sum + value, 0) / first.bands.length
  assert.ok(Math.abs(inputs['audio.bands'] - average) < 1e-6)
  assert.equal(inputs['audio.energy'], first.energy)
  assert.equal(inputs['audio.peak'], first.peak)
  assert.deepEqual(api.audioInputValues(null), {'audio.bands': 0, 'audio.energy': 0, 'audio.peak': 0})
})

test('audio hub loads analysis on demand, shares one frame snapshot, falls back on silence and releases taps', () => {
  let now = 0
  let opens = 0
  let closes = 0
  let value = 0.8
  const hub = new api.AudioFeatureHub({
    now: () => now,
    provider: {
      id: 'test-provider',
      open() {
        opens++
        return {
          sample() {
            return {bands: new Float32Array(16).fill(value), energy: value, peak: value}
          },
          close() {
            closes++
          }
        }
      }
    }
  })
  const a = hub.createConsumer()
  const b = hub.createConsumer()
  const request = {visible: true, playing: true, positionMs: 1200, rate: 1, needsBands: true, needsEnergy: true, needsPeak: true, allowAnalysis: true}
  const first = a.sample(request, 10)
  const second = b.sample({...request, needsBands: false, needsEnergy: true, needsPeak: false}, 10)
  assert.equal(first.source, 'analysis')
  assert.deepEqual([...second.bands], [...first.bands])
  assert.equal(second, first, 'consumers with different needs in the same frame share one immutable snapshot')
  assert.equal(opens, 1)
  assert.equal(hub.stats().analysisActive, true)
  assert.equal(hub.stats().consumers, 2)
  value = 0.3
  const next = a.sample(request, 26)
  assert.equal(next.source, 'analysis')
  assert.ok(Math.abs(next.energy - 0.3) < 1e-6)
  assert.ok(Math.abs(next.bands[0] - 0.3) < 1e-6)
  a.dispose()
  assert.equal(hub.stats().analysisActive, true, 'the remaining consumer keeps the tap alive')
  b.dispose()
  assert.equal(hub.stats().analysisActive, false)
  assert.equal(closes, 1)
  assert.equal(hub.stats().consumers, 0)

  let silentOpens = 0
  let silentCloses = 0
  let clock = 0
  const silent = new api.AudioFeatureHub({
    now: () => clock,
    provider: {
      id: 'silent',
      open() {
        silentOpens++
        return {
          sample: () => ({bands: new Float32Array(16), energy: 0, peak: 0}),
          close() {
            silentCloses++
          }
        }
      }
    }
  })
  const consumer = silent.createConsumer()
  const silentRequest = {visible: true, playing: true, positionMs: 0, needsBands: true, allowAnalysis: true}
  assert.equal(consumer.sample(silentRequest, 0).source, 'analysis')
  clock = 1600
  const fallback = consumer.sample(silentRequest, 1600)
  assert.equal(fallback.source, 'time')
  assert.equal(silentOpens, 1)
  assert.equal(silentCloses, 1)
  assert.equal(silent.stats().analysisActive, false)
  consumer.dispose()
  silent.reset()
})

test('browser capture tap analyses without connecting any node to the audio destination', () => {
  const previous = globalThis.AudioContext
  let closed = 0
  let stopped = 0
  const connected = []
  const destination = {isDestination: true}
  class FakeContext {
    destination = destination
    state = 'running'
    resume() {
      return Promise.resolve()
    }
    createMediaStreamSource() {
      return {
        connect(node) {
          connected.push({kind: 'source', node})
        },
        disconnect() {}
      }
    }
    createAnalyser() {
      const analyser = {
        fftSize: 64,
        frequencyBinCount: 32,
        smoothingTimeConstant: 0,
        getByteFrequencyData(data) {
          data.fill(180)
        },
        getByteTimeDomainData(data) {
          for (let index = 0; index < data.length; index++) data[index] = index % 2 === 0 ? 190 : 66
        },
        connect(node) {
          connected.push({kind: 'analyser', node})
        },
        disconnect() {}
      }
      return analyser
    }
    close() {
      closed++
      return Promise.resolve()
    }
  }
  globalThis.AudioContext = FakeContext
  try {
    const track = {stop: () => stopped++}
    const element = {captureStream: () => ({getAudioTracks: () => [track], getTracks: () => [track]})}
    const tap = api.createCaptureAudioTap(element, 16)
    assert.ok(tap)
    const sample = tap.sample(0)
    assert.ok(sample)
    assert.equal(sample.bands.length, 16)
    assert.ok(sample.energy > 0)
    assert.ok(sample.peak > 0)
    assert.equal(connected.length, 1)
    assert.equal(connected[0].kind, 'source')
    assert.notEqual(connected[0].node, destination)
    tap.close()
    assert.equal(stopped, 1)
    assert.equal(closed, 1)
    assert.equal(tap.sample(0), null)
  } finally {
    if (previous === undefined) delete globalThis.AudioContext
    else globalThis.AudioContext = previous
  }
})

test('drawing contract validates layers and derives render/audio capabilities', () => {
  const manifest = structuredClone(waveManifest)
  assert.doesNotThrow(() => api.validateVisualDocument(manifest, 'effects', structuredClone(waveDocument)))
  const compiled = api.compileVisualEffect(waveDocument, {manifest})
  assert.equal(compiled.drawing.backend, 'pixi')
  assert.equal(compiled.drawing.hasBars, true)
  assert.equal(compiled.drawing.hasParticles, true)
  assert.equal(compiled.drawing.hasBackground, true)
  assert.equal(compiled.drawing.instances, 16 + 24)
  const layers = compiled.drawing.layers
  assert.deepEqual(
    layers.map(layer => layer.kind),
    ['rect', 'bars', 'path', 'particles']
  )
  assert.equal(layers[2].target, 'path.wave')
  assert.equal(layers[3].target, 'self.dust')
  for (const mutate of [
    doc => (doc.capabilities = ['audio.bands', 'visual.keyframes', 'visual.paths', 'render.canvas2d']),
    doc => (doc.drawing.backend = 'webgpu'),
    doc => (doc.drawing.layers = [{...doc.drawing.layers[3], count: 257}]),
    doc => (doc.drawing.layers = [{...doc.drawing.layers[2], path: 'missing'}]),
    doc =>
      (doc.drawing.layers = [
        {...doc.drawing.layers[0], id: 'same'},
        {...doc.drawing.layers[1], id: 'same'}
      ]),
    doc => (doc.capabilities = ['visual.keyframes', 'visual.paths', 'render.webgl2'])
  ]) {
    const candidate = structuredClone(waveDocument)
    mutate(candidate)
    assert.throws(() => api.validateVisualDocument(manifest, 'effects', candidate))
  }
})

test('quality governor degrades in the required order for two consecutive over-budget windows and never upgrades', () => {
  const governor = new api.DrawingQualityGovernor({windowMs: 1000, frameBudgetMs: 16, memoryBudgetBytes: 1024 * 1024, now: () => 0})
  const recordOverWindow = start => {
    for (let time = start; time < start + 999; time += 50) governor.record(20, 1024, time)
    governor.record(20, 1024, start + 1000)
  }
  assert.equal(governor.qualityLevel, 0)
  recordOverWindow(0)
  assert.equal(governor.qualityLevel, 0, 'one over-budget window does not degrade yet')
  recordOverWindow(1000)
  assert.equal(governor.qualityLevel, 1, 'second consecutive over-budget window lowers resolution')
  recordOverWindow(2000)
  assert.equal(governor.qualityLevel, 1)
  recordOverWindow(3000)
  assert.equal(governor.qualityLevel, 2, 'resolution drop is followed by fewer instances')
  recordOverWindow(4000)
  recordOverWindow(5000)
  assert.equal(governor.qualityLevel, 3, 'instance drop is followed by stopping the background')
  recordOverWindow(6000)
  recordOverWindow(7000)
  assert.equal(governor.qualityLevel, 4)
  assert.equal(governor.fallsBack, true)
  assert.equal(api.qualityProfile(1).resolution, 0.75)
  assert.equal(api.qualityProfile(2).instances, 0.5)
  assert.equal(api.qualityProfile(3).background, false)
  const good = new api.DrawingQualityGovernor({windowMs: 1000, frameBudgetMs: 16, memoryBudgetBytes: 1024 * 1024, now: () => 0})
  for (let time = 0; time < 999; time += 50) good.record(8, 1024, time)
  good.record(8, 1024, 1000)
  assert.equal(good.qualityLevel, 0)
})

test('drawing resources sum across visible sessions against 32 MiB phone and 64 MiB desktop budgets', () => {
  assert.equal(api.DRAWING_MEMORY_BUDGET.phone, 32 * 1024 * 1024)
  assert.equal(api.DRAWING_MEMORY_BUDGET.desktop, 64 * 1024 * 1024)
  assert.equal(api.drawingMemoryBudget('phone', 'macos'), 32 * 1024 * 1024)
  assert.equal(api.drawingMemoryBudget('car', 'android'), 32 * 1024 * 1024)
  assert.equal(api.drawingMemoryBudget('desktop', 'macos'), 64 * 1024 * 1024)
  const high = api.estimateDrawingBytes(1920, 1080, 2, 'pixi', 0, 4)
  const low = api.estimateDrawingBytes(1920, 1080, 2, 'pixi', 1, 4)
  assert.ok(high > low)
  assert.ok(low > 0)
  const ledger = new api.DrawingBudgetLedger(1024)
  assert.equal(ledger.reserve('a', 600), true)
  assert.equal(ledger.reserve('b', 600), false)
  assert.equal(ledger.total(), 600)
  assert.equal(ledger.update('a', 1200), false)
  assert.equal(ledger.total(), 600)
  assert.equal(ledger.reserve('b', 424), true)
  assert.equal(ledger.total(), 1024)
  ledger.release('a')
  assert.equal(ledger.total(), 424)
  ledger.release('b')
  assert.equal(ledger.stats().owners, 0)
})

test('basic lyric stage does not load advanced renderers or audio analysis', async t => {
  const simple = structuredClone(waveDocument)
  delete simple.drawing
  delete simple.paths
  simple.driver = 'lyrics.word'
  simple.match = {role: 'text.word', intent: 'highlight', region: 'lyrics.background'}
  simple.capabilities = ['lyrics.word', 'visual.keyframes']
  simple.tracks = [
    {
      target: 'text.word',
      property: 'color',
      keys: [
        [0, '#82909e'],
        [1, '#51dbea']
      ],
      easing: 'ease-out'
    },
    {
      target: 'text.word',
      property: 'scale',
      keys: [
        [0, 1],
        [1, 1.06]
      ],
      easing: 'ease-out'
    }
  ]
  const {snapshot, stop} = await selectionFor(simple, waveManifest, 'region:player.lyrics')
  t.after(stop)
  const selection = api.resolveLyricStage(snapshot)
  assert.equal(selection.effects.length, 1)
  const {document, root, decoration} = setupDom()
  const scope = manualScope()
  const scheduler = api.getSharedVisualScheduler(scope)
  let loads = 0
  let providerOpens = 0
  const audioHub = new api.AudioFeatureHub({
    provider: {
      id: 'probe',
      open() {
        providerOpens++
        return null
      }
    }
  })
  const {factory} = fakeRendererFactory()
  const controller = api.createLyricStageController({
    root,
    selection,
    model: api.createLyricStageModel(makeTimeline(makePlayback()), 'off'),
    scheduler,
    scope,
    decorationRoot: decoration,
    audioHub,
    drawing: {
      width: 640,
      height: 360,
      dpr: 1,
      ledger: new api.DrawingBudgetLedger(1024 * 1024),
      loadRenderer: async (backend, options) => {
        loads++
        return factory(backend, options)
      }
    }
  })
  controller.start()
  try {
    await settle()
    assert.equal(loads, 0)
    assert.equal(providerOpens, 0)
    assert.ok(decoration.querySelector('.lyric-stage-drawing') === null)
    assert.ok(decoration.querySelector('[data-stage-target="text.word"]') === null)
    assert.equal(controller.stats().drawing.length, 0)
    assert.equal(controller.stats().audio.consumers, 0)
    assert.ok([...document.querySelectorAll('[data-stage-word]')].every(node => Boolean(node.getAttribute('style'))))
  } finally {
    controller.destroy()
    audioHub.reset()
  }
  assert.equal(controller.stats().audio.consumers, 0)
  assert.equal(scheduler.getStats().subscribers, 0)
  assert.equal(scope.pendingFrames(), 0)
})

test('drawing stage renders shared audio features, exposes time fallback and cleans resources after 50 cycles', async t => {
  const {snapshot, stop} = await selectionFor(waveDocument)
  t.after(stop)
  const selection = api.resolveLyricStage(snapshot)
  assert.equal(selection.effects.length, 1)
  const {root, decoration} = setupDom()
  const scope = manualScope()
  const scheduler = api.getSharedVisualScheduler(scope)
  const ledger = new api.DrawingBudgetLedger(64 * 1024 * 1024)
  let opens = 0
  let closes = 0
  let energy = 0.7
  const audioHub = new api.AudioFeatureHub({
    provider: {
      id: 'stage-probe',
      open() {
        opens++
        return {
          sample() {
            return {bands: new Float32Array(16).fill(energy), energy, peak: energy}
          },
          close() {
            closes++
          }
        }
      }
    }
  })
  const fake = fakeRendererFactory()
  const playback = makePlayback({status: 'playing', playing: true, progressSeconds: 1.25, clock: 1.25})
  const controller = api.createLyricStageController({
    root,
    selection,
    model: api.createLyricStageModel(makeTimeline(playback), 'off'),
    scheduler,
    scope,
    decorationRoot: decoration,
    audioHub,
    drawing: {width: 640, height: 360, dpr: 1, ledger, loadRenderer: fake.factory, probeGpu: () => true}
  })
  controller.start()
  try {
    await settle()
    assert.equal(fake.calls[0], 'pixi')
    assert.equal(controller.stats().drawing[0].activeBackend, 'pixi')
    assert.equal(controller.stats().drawing[0].loadedBackends.includes('pixi'), true)
    assert.ok(fake.renderers.length >= 1)
    const renderer = fake.renderers[0]
    assert.ok(renderer.stats().frames >= 1)
    const frame = renderer.stats().lastFrame
    assert.equal(frame.audio.source, 'analysis')
    assert.equal(frame.audio.energy, 0.7)
    const layers = renderer.stats().lastLayers
    assert.deepEqual(
      layers.map(layer => layer.layer.kind),
      ['rect', 'bars', 'path', 'particles']
    )
    const bars = layers.find(layer => layer.layer.kind === 'bars')
    assert.equal(bars.bars.length, 16)
    assert.ok(bars.bars.every(value => Math.abs(value - 0.7) < 1e-3 || value <= 1))
    assert.ok(layers.find(layer => layer.layer.kind === 'particles').particles.length === 24)
    assert.ok(ledger.total() > 0)
    assert.equal(controller.stats().drawing[0].bytes, ledger.total())
    assert.equal(opens, 1)
    assert.equal(audioHub.stats().analysisActive, true)
    energy = 0.2
    controller.paint()
    assert.equal(renderer.stats().lastFrame.audio.energy, 0.2)
    assert.ok(Math.abs(renderer.stats().lastLayers.find(layer => layer.layer.kind === 'bars').bars[0] - 0.2 * 0.84) < 1e-3)

    // Context loss moves down the adapter chain and repaints instead of leaving a blank stage.
    const lost = fake.captured[0].options
    lost.onContextLost()
    await settle()
    assert.ok(fake.calls.includes('canvas2d'))
    const active = controller.stats().drawing[0]
    assert.equal(active.activeBackend, 'canvas2d')
    assert.ok(active.fallbacks >= 1)
    assert.equal(active.quality.level <= 3, true)
    assert.ok(active.frames >= 1)
  } finally {
    controller.destroy()
  }
  assert.equal(ledger.total(), 0)
  assert.equal(ledger.stats().owners, 0)
  assert.equal(audioHub.stats().consumers, 0)
  assert.equal(audioHub.stats().analysisActive, false)
  assert.equal(opens, closes)
  assert.equal(decoration.children.length, 0)
  assert.equal(scheduler.getStats().subscribers, 0)

  const cycles = 50
  const cycleHub = new api.AudioFeatureHub({
    provider: {
      id: 'cycle-probe',
      open() {
        opens++
        return {
          sample() {
            return {bands: new Float32Array(16).fill(0.4), energy: 0.4, peak: 0.4}
          },
          close() {
            closes++
          }
        }
      }
    }
  })
  for (let index = 0; index < cycles; index++) {
    const {root: cycleRoot, decoration: cycleDecoration} = setupDom()
    const fakeCycle = fakeRendererFactory()
    const cycleLedger = new api.DrawingBudgetLedger(64 * 1024 * 1024)
    const playbackCycle = makePlayback({status: 'paused', progressSeconds: 1.25})
    const cycleController = api.createLyricStageController({
      root: cycleRoot,
      selection,
      model: api.createLyricStageModel(makeTimeline(playbackCycle), 'off'),
      scheduler,
      scope,
      decorationRoot: cycleDecoration,
      audioHub: cycleHub,
      drawing: {width: 640, height: 360, dpr: 1, ledger: cycleLedger, loadRenderer: fakeCycle.factory, probeGpu: () => true}
    })
    cycleController.start()
    await settle()
    if (index === 0) assert.equal(cycleController.stats().drawing[0].activeBackend, 'pixi')
    cycleController.paint()
    cycleController.destroy()
    assert.equal(cycleLedger.total(), 0)
    assert.equal(cycleLedger.stats().owners, 0)
    assert.equal(cycleDecoration.children.length, 0)
    assert.equal(cycleController.stats().drawing[0].disposed, true)
    assert.equal(cycleHub.stats().consumers, 0)
    assert.equal(cycleHub.stats().analysisActive, false)
  }
  assert.equal(cycleHub.stats().consumers, 0)
  assert.equal(cycleHub.stats().tapsOpened, cycleHub.stats().tapsClosed)
  assert.equal(scheduler.getStats().subscribers, 0)
  assert.equal(scope.pendingFrames(), 0)
  cycleHub.reset()
})

test('no GPU skips WebGL adapters and all-adapter failure returns to the DOM lyric stage', async t => {
  const {snapshot, stop} = await selectionFor(waveDocument)
  t.after(stop)
  const selection = api.resolveLyricStage(snapshot)
  const scope = manualScope()
  const scheduler = api.getSharedVisualScheduler(scope)
  const {root, decoration} = setupDom()
  const fake = fakeRendererFactory()
  const ledger = new api.DrawingBudgetLedger(64 * 1024 * 1024)
  const controller = api.createLyricStageController({
    root,
    selection,
    model: api.createLyricStageModel(makeTimeline(makePlayback()), 'off'),
    scheduler,
    scope,
    decorationRoot: decoration,
    drawing: {width: 640, height: 360, dpr: 1, ledger, loadRenderer: fake.factory, probeGpu: () => false}
  })
  controller.start()
  try {
    await settle()
    assert.equal(fake.calls.includes('pixi'), false)
    assert.deepEqual(fake.calls, ['canvas2d'])
    assert.equal(controller.stats().drawing[0].activeBackend, 'canvas2d')
  } finally {
    controller.destroy()
  }
  assert.equal(decoration.children.length, 0)

  const {root: failRoot, decoration: failDecoration} = setupDom()
  const failing = fakeRendererFactory({failBackends: ['pixi', 'canvas2d']})
  const failLedger = new api.DrawingBudgetLedger(64 * 1024 * 1024)
  const failed = api.createLyricStageController({
    root: failRoot,
    selection,
    model: api.createLyricStageModel(makeTimeline(makePlayback()), 'off'),
    scheduler,
    scope,
    decorationRoot: failDecoration,
    drawing: {width: 640, height: 360, dpr: 1, ledger: failLedger, loadRenderer: failing.factory, probeGpu: () => true}
  })
  failed.start()
  try {
    await settle()
    assert.deepEqual(failing.calls, ['pixi', 'canvas2d'])
    assert.ok(failDecoration.querySelector('[data-stage-target="background"]'))
    assert.ok(failDecoration.querySelector('.lyric-stage-path-marker[data-stage-path="wave"]'))
    assert.ok(failed.stats().errors.some(error => error.startsWith('drawing:')))
    assert.equal(failLedger.total(), 0)
    failed.paint()
    assert.equal(failed.stats().drawing[0].activeBackend, undefined)
    assert.equal(failed.isAvailable, true)
  } finally {
    failed.destroy()
  }
  assert.equal(failDecoration.children.length, 0)
})

test('temporary memory budget lowers resolution before creating a renderer', async t => {
  const {snapshot, stop} = await selectionFor(waveDocument)
  t.after(stop)
  const selection = api.resolveLyricStage(snapshot)
  const scope = manualScope()
  const scheduler = api.getSharedVisualScheduler(scope)
  const {root, decoration} = setupDom()
  const budget = api.estimateDrawingBytes(640, 360, 1, 'pixi', 0, 4)
  const ledger = new api.DrawingBudgetLedger(Math.floor(budget * 0.7))
  const fake = fakeRendererFactory()
  const controller = api.createLyricStageController({
    root,
    selection,
    model: api.createLyricStageModel(makeTimeline(makePlayback()), 'off'),
    scheduler,
    scope,
    decorationRoot: decoration,
    drawing: {width: 640, height: 360, dpr: 1, ledger, loadRenderer: fake.factory, probeGpu: () => true}
  })
  controller.start()
  try {
    await settle()
    assert.equal(controller.stats().drawing[0].activeBackend, 'pixi')
    assert.ok(controller.stats().drawing[0].quality.level >= 1, 'a reserved buffer over budget lowers resolution first')
    assert.ok(ledger.total() <= ledger.budgetBytes)
    assert.equal(controller.stats().drawing[0].quality.level < 4, true)
  } finally {
    controller.destroy()
  }
  assert.equal(ledger.total(), 0)
  assert.equal(decoration.children.length, 0)
})

test('audio hub invalidates on track switch, closes when hidden and never samples a disposed consumer', () => {
  const hub = new api.AudioFeatureHub({
    now: () => 40,
    provider: {
      id: 'switch-probe',
      open() {
        opens++
        return {
          sample() {
            samples++
            return {bands: new Float32Array(16).fill(level), energy: level, peak: level}
          },
          close() {
            closes++
          }
        }
      }
    }
  })
  let opens = 0
  let closes = 0
  let samples = 0
  let level = 0.6
  const element = {src: 'https://example.test/track-a.mp3', currentSrc: ''}
  hub.setPlaybackElement(element)
  const consumer = hub.createConsumer()
  const request = {visible: true, playing: true, positionMs: 1200, rate: 1, needsBands: true, needsEnergy: true, needsPeak: true, allowAnalysis: true}
  const first = consumer.sample(request, 100, 'frame:1')
  assert.equal(first.source, 'analysis')
  assert.equal(opens, 1)
  assert.equal(samples, 1)
  const shared = hub.sample({...request, needsBands: false, needsEnergy: true}, 100, 'frame:1')
  assert.equal(shared, first)
  assert.equal(samples, 1, 'a frame is sampled once even with different consumers and needs')

  element.src = 'https://example.test/track-b.mp3'
  level = 0.2
  const switched = consumer.sample(request, 100, 'frame:1')
  assert.notEqual(switched, first, 'track switch invalidates the cached analysis snapshot')
  assert.equal(switched.source, 'analysis')
  assert.ok(Math.abs(switched.energy - 0.2) < 1e-6)
  assert.equal(closes, 1)
  assert.equal(opens, 2)
  assert.equal(samples, 2)

  const hidden = consumer.sample({...request, visible: false, allowAnalysis: false}, 101)
  assert.equal(hidden.source, 'time')
  assert.equal(hub.stats().analysisActive, false)
  assert.equal(closes, 2)
  consumer.dispose()
  const callsAfterDispose = samples
  assert.equal(consumer.sample(request, 102, 'frame:4').source, 'time')
  assert.equal(samples, callsAfterDispose)
  assert.equal(hub.stats().analysisActive, false)
  assert.equal(hub.stats().consumers, 0)
  hub.reset()
})

test('drawing stage uses the shared draw memory lease and releases it on failure, suspension and late async init', async () => {
  const compiled = api.compileVisualEffect(waveDocument, {manifest: waveManifest})
  const baseline = api.memorySnapshot().draw
  assert.notEqual(api.getSharedDrawingBudgetLedger(api.DRAWING_MEMORY_BUDGET.desktop), api.getSharedDrawingBudgetLedger(api.MEMORY_LIMITS.draw))
  assert.equal(api.getSharedDrawingBudgetLedger(api.DRAWING_MEMORY_BUDGET.desktop).budgetBytes, api.DRAWING_MEMORY_BUDGET.desktop)
  assert.equal(api.getSharedDrawingBudgetLedger(api.MEMORY_LIMITS.draw).budgetBytes, api.MEMORY_LIMITS.draw)

  const {decoration} = setupDom()
  const fake = fakeRendererFactory()
  const stage = new api.DrawingStageSession({
    root: decoration,
    drawing: compiled.drawing,
    paths: compiled.paths,
    device: 'desktop',
    platform: 'macos',
    width: 640,
    height: 360,
    dpr: 1,
    probeGpu: () => true,
    loadRenderer: fake.factory,
    onFallback: () => {
      throw new Error('unexpected fallback')
    }
  })
  await stage.start()
  assert.equal(stage.stats().activeBackend, 'pixi')
  assert.ok(api.memorySnapshot().draw.used > baseline.used)
  assert.equal(api.memorySnapshot().draw.entries, baseline.entries + 1)
  stage.suspend()
  assert.equal(api.memorySnapshot().draw.used, baseline.used)
  assert.equal(api.memorySnapshot().draw.entries, baseline.entries)
  stage.resume()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(stage.stats().activeBackend, 'pixi')
  assert.ok(api.memorySnapshot().draw.used > baseline.used)
  stage.destroy()
  assert.equal(api.memorySnapshot().draw.used, baseline.used)
  assert.equal(api.memorySnapshot().draw.entries, baseline.entries)

  // Releasing a pending renderer after destroy must not leak its lease or touch a newer attempt.
  const deferred = []
  const lateFactory = (_backend, options) =>
    new Promise(resolve => {
      deferred.push({options, resolve})
    })
  const late = new api.DrawingStageSession({
    root: decoration,
    drawing: compiled.drawing,
    paths: compiled.paths,
    width: 640,
    height: 360,
    dpr: 1,
    probeGpu: () => true,
    loadRenderer: lateFactory,
    onFallback: () => {}
  })
  const pending = late.start()
  assert.ok(api.memorySnapshot().draw.used > baseline.used)
  late.suspend()
  assert.equal(api.memorySnapshot().draw.used, baseline.used)
  late.resume()
  assert.ok(api.memorySnapshot().draw.used > baseline.used)
  const oldRenderer = {
    backend: 'pixi',
    resize() {},
    render() {},
    dispose() {
      this.disposed = true
    },
    disposed: false
  }
  deferred[0].resolve(oldRenderer)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(oldRenderer.disposed, true)
  assert.ok(api.memorySnapshot().draw.used > baseline.used, 'stale async cleanup must keep the newer attempt lease')
  assert.ok(decoration.querySelector('canvas'), 'stale async cleanup must keep the newer canvas')
  late.destroy()
  await pending.catch(() => {})
  assert.equal(api.memorySnapshot().draw.used, baseline.used)
  assert.equal(api.memorySnapshot().draw.entries, baseline.entries)
  assert.equal(decoration.children.length, 0)

  // Failing adapters and exhausted shared capacity fall back without leaving leases behind.
  const failing = fakeRendererFactory({failBackends: ['pixi', 'canvas2d']})
  const failedStage = new api.DrawingStageSession({
    root: decoration,
    drawing: compiled.drawing,
    paths: compiled.paths,
    width: 640,
    height: 360,
    dpr: 1,
    probeGpu: () => true,
    loadRenderer: failing.factory,
    onFallback: () => {}
  })
  await failedStage.start()
  assert.equal(failedStage.stats().activeBackend, undefined)
  assert.equal(api.memorySnapshot().draw.used, baseline.used)
  assert.equal(api.memorySnapshot().draw.entries, baseline.entries)
  failedStage.destroy()

  const hold = api.reserveMemory('draw', api.MEMORY_LIMITS.draw - 1024)
  try {
    const blocked = new api.DrawingStageSession({
      root: decoration,
      drawing: compiled.drawing,
      paths: compiled.paths,
      ledger: new api.DrawingBudgetLedger(api.MEMORY_LIMITS.draw),
      width: 640,
      height: 360,
      dpr: 1,
      probeGpu: () => true,
      loadRenderer: fakeRendererFactory().factory,
      onFallback: () => {}
    })
    await blocked.start()
    assert.equal(blocked.stats().activeBackend, undefined)
    assert.equal(api.memorySnapshot().draw.used, api.MEMORY_LIMITS.draw - 1024)
    assert.ok(api.memorySnapshot().draw.used <= api.MEMORY_LIMITS.draw)
    assert.equal(api.memorySnapshot().draw.entries, baseline.entries + 1)
    blocked.destroy()
    assert.equal(api.memorySnapshot().draw.used, api.MEMORY_LIMITS.draw - 1024)
  } finally {
    hold.release()
  }
  assert.equal(api.memorySnapshot().draw.used, baseline.used)
  assert.equal(api.memorySnapshot().draw.entries, baseline.entries)
  assert.equal(decoration.children.length, 0)
})

test('audio hub keeps async pending taps alive, recovers after quiet intros and isolates frame keys', () => {
  let pendingReady = false
  let pendingOpens = 0
  let pendingCloses = 0
  const asyncHub = new api.AudioFeatureHub({
    provider: {
      id: 'async-meter',
      open() {
        pendingOpens++
        return {
          sample() {
            if (!pendingReady) return undefined
            return {bands: new Float32Array(16).fill(0.5), energy: 0.6, peak: 0.9}
          },
          close() {
            pendingCloses++
          }
        }
      }
    }
  })
  const asyncConsumer = asyncHub.createConsumer()
  const req = {visible: true, playing: true, positionMs: 1000, rate: 1, needsBands: true, needsEnergy: true, needsPeak: true, allowAnalysis: true}
  assert.equal(asyncConsumer.sample(req, 0).source, 'time')
  assert.equal(asyncHub.stats().analysisActive, true)
  assert.equal(pendingOpens, 1)
  assert.equal(pendingCloses, 0)
  pendingReady = true
  const arrived = asyncConsumer.sample(req, 16)
  assert.equal(arrived.source, 'analysis')
  assert.ok(Math.abs(arrived.energy - 0.6) < 1e-6)
  asyncConsumer.dispose()

  let level = 0
  let quietOpens = 0
  let quietCloses = 0
  const quietHub = new api.AudioFeatureHub({
    provider: {
      id: 'quiet-intro',
      open() {
        quietOpens++
        return {
          sample: () => ({bands: new Float32Array(16).fill(level), energy: level, peak: level}),
          close() {
            quietCloses++
          }
        }
      }
    }
  })
  const quietConsumer = quietHub.createConsumer()
  assert.equal(quietConsumer.sample(req, 0).source, 'analysis')
  assert.equal(quietConsumer.sample(req, 1600).source, 'time')
  assert.equal(quietOpens, 1)
  assert.equal(quietCloses, 1)
  assert.equal(quietHub.stats().analysisActive, false)
  // Still inside cooldown -> does not thrash open()
  assert.equal(quietConsumer.sample(req, 2000).source, 'time')
  assert.equal(quietOpens, 1)
  // Quiet intro finishes and cooldown expires -> retries and recovers live analysis.
  level = 0.45
  const recovered = quietConsumer.sample(req, 1600 + api.AUDIO_ANALYSIS_RETRY_MS)
  assert.equal(recovered.source, 'analysis')
  assert.ok(Math.abs(recovered.energy - 0.45) < 1e-6)
  assert.equal(quietOpens, 2)
  quietConsumer.dispose()

  let sampleCalls = 0
  const cacheHub = new api.AudioFeatureHub({
    provider: {
      id: 'cache-test',
      open() {
        return {
          sample() {
            sampleCalls++
            const v = sampleCalls * 0.1
            return {bands: new Float32Array(16).fill(v), energy: v, peak: v}
          },
          close() {}
        }
      }
    }
  })
  const c1 = cacheHub.createConsumer()
  const c2 = cacheHub.createConsumer()
  // Same externalKey with slight nowMs drift must reuse the exact same cached snapshot.
  const k1 = c1.sample(req, 100.1, 'frame-1')
  const k2 = c2.sample(req, 100.7, 'frame-1')
  assert.equal(k2, k1)
  assert.equal(sampleCalls, 1)
  // Different externalKey at the exact same nowMs must NOT reuse the previous snapshot.
  const k3 = c2.sample(req, 100.7, 'frame-2')
  assert.notEqual(k3, k1)
  assert.equal(sampleCalls, 2)
  // Numeric externalKey must not collide with an unkeyed call sharing the same numeric nowMs.
  const t1 = c1.sample(req, 200)
  const n1 = c2.sample(req, 250, 200)
  assert.notEqual(n1, t1)
  assert.equal(sampleCalls, 4)
  c1.dispose()
  c2.dispose()
})
