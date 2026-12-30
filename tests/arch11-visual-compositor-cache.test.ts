// @vitest-environment jsdom
import {afterEach, describe, expect, test} from 'vitest'
import type {Container, Graphics, GraphicsContext, Renderer} from 'pixi.js'
import {compileVisualEffect, type CompiledDrawing, type CompiledPath} from '../src/features/visual/compiler'
import {DrawingStageSession} from '../src/features/visual/drawing'
import {createCanvasDrawingRenderer} from '../src/features/visual/drawingCanvas'
import {BoundedLruCache, DrawingBudgetLedger, staticDrawingGeometrySignature, type DrawingFrame, type DrawingLayerVisual} from '../src/features/visual/drawingModel'
import {createPixiDrawingPipeline} from '../src/features/visual/drawingPixi'
import {createVisualEffectExecutor} from '../src/features/visual/executor'
import {VisualWriterRegistry, type VisualAnimationLike, type VisualElementLike, type VisualKeyframe, type VisualSchedulerScope} from '../src/features/visual/motion'
import {VisualFrameScheduler, sampleCompiledEffect} from '../src/features/visual/sampler'

type TrackedAnimation = VisualAnimationLike & {
  currentTimeWrites: number
  playCalls: number
  pauseCalls: number
  cancelCalls: number
  readonly keyframes: readonly VisualKeyframe[]
  readonly options: Record<string, unknown>
  setVirtualTime(ms: number): void
}

function createFakeElement(options: {readonly animate?: VisualElementLike['animate']} = {}) {
  const styles = new Map<string, string>()
  const style = {
    getPropertyValue: (name: string) => styles.get(name) ?? '',
    getPropertyPriority: () => '',
    setProperty: (name: string, value: string) => {
      styles.set(name, String(value))
    },
    removeProperty: (name: string) => {
      const prev = styles.get(name) ?? ''
      styles.delete(name)
      return prev
    }
  }
  return {
    style,
    styles,
    ...(options.animate ? {animate: options.animate} : {})
  }
}

function createAnimationSpy(log: TrackedAnimation[]): NonNullable<VisualElementLike['animate']> {
  return (keyframes, options) => {
    let time = 0
    let rate = 1
    let playState = 'idle'
    const animation: TrackedAnimation = {
      keyframes,
      options,
      currentTimeWrites: 0,
      playCalls: 0,
      pauseCalls: 0,
      cancelCalls: 0,
      get currentTime() {
        return time
      },
      set currentTime(value: number | null | undefined) {
        if (typeof value === 'number') {
          time = value
          animation.currentTimeWrites++
        }
      },
      get playbackRate() {
        return rate
      },
      set playbackRate(value: number) {
        rate = value
      },
      get playState() {
        return playState
      },
      play() {
        animation.playCalls++
        playState = 'running'
      },
      pause() {
        animation.pauseCalls++
        playState = 'paused'
      },
      cancel() {
        animation.cancelCalls++
        playState = 'idle'
      },
      setVirtualTime(ms: number) {
        time = ms
      }
    }
    log.push(animation)
    return animation
  }
}

function createManualScope() {
  let now = 0
  let nextId = 1
  const frames = new Map<number, (time: number) => void>()
  const target = new EventTarget()
  const scope: VisualSchedulerScope & {
    addEventListener: EventTarget['addEventListener']
    removeEventListener: EventTarget['removeEventListener']
    dispatchEvent: EventTarget['dispatchEvent']
    pendingFrames(): number
    runFrame(time: number): void
  } = {
    now: () => now,
    requestAnimationFrame(callback) {
      const id = nextId++
      frames.set(id, callback)
      return id
    },
    cancelAnimationFrame(id) {
      frames.delete(id)
    },
    addEventListener: (type, listener) => target.addEventListener(type, listener),
    removeEventListener: (type, listener) => target.removeEventListener(type, listener),
    dispatchEvent: event => target.dispatchEvent(event),
    pendingFrames: () => frames.size,
    runFrame(time: number) {
      now = time
      const batch = [...frames.values()]
      frames.clear()
      for (const callback of batch) callback(time)
    }
  }
  return scope
}

function compileEffectDoc(overrides: Record<string, unknown> = {}) {
  return compileVisualEffect({
    schema: 1,
    match: {role: 'navigation.stack'},
    driver: 'host.clock',
    fallback: 'host',
    tracks: [
      {
        target: 'destination.content',
        property: 'scale',
        easing: 'ease-in-out',
        keys: [
          [0, 0.95],
          [0.5, 1.05],
          [1, 0.95]
        ]
      },
      {
        target: 'destination.scrim',
        property: 'opacity',
        easing: 'linear',
        keys: [
          [0, 0.2],
          [0.5, 0.8],
          [1, 0.2]
        ]
      }
    ],
    ...overrides
  })
}

function setDocumentVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', {configurable: true, value: state})
  document.dispatchEvent(new Event('visibilitychange'))
}

function makeLayer(spec: {id: string; kind: DrawingLayerVisual['layer']['kind']; layer?: Partial<DrawingLayerVisual['layer']>; visual?: Partial<DrawingLayerVisual>; path?: CompiledPath}): DrawingLayerVisual {
  const layer = {
    id: spec.id,
    kind: spec.kind,
    target: 'background',
    x: 10,
    y: 10,
    width: 40,
    height: 30,
    color: '#336699',
    opacity: 1,
    z: 0,
    ...spec.layer
  }
  return {
    layer,
    x: layer.x,
    y: layer.y,
    width: layer.width,
    height: layer.height,
    color: layer.color,
    ...(layer.stroke === undefined ? {} : {stroke: layer.stroke}),
    strokeWidth: layer.strokeWidth ?? 1,
    opacity: layer.opacity,
    z: layer.z,
    scale: 1,
    translateX: 0,
    translateY: 0,
    translateZ: 0,
    rotate: 0,
    rotateX: 0,
    rotateY: 0,
    brightness: 1,
    saturation: 1,
    count: layer.count ?? 0,
    gap: layer.gap ?? 0.2,
    size: layer.size ?? 2.4,
    ...(spec.path ? {path: spec.path} : {}),
    bars: [],
    particles: [],
    ...spec.visual
  }
}

function makeFrame(overrides: Partial<DrawingFrame> = {}): DrawingFrame {
  return {
    width: 320,
    height: 180,
    cssWidth: 160,
    cssHeight: 90,
    qualityLevel: 0,
    timeMs: 0,
    positionMs: 0,
    playing: true,
    progress: 0,
    audio: null,
    states: new Map(),
    paths: new Map(),
    ...overrides
  }
}

afterEach(() => {
  setDocumentVisibility('visible')
})

describe('ARCH-11 / D-10: compositor-thread WAAPI iterations: Infinity looping', () => {
  test('pure compositor loop runs with iterations: Infinity, skips rAF loop and currentTime writes, and preserves pause/resume/rate/seek/release', () => {
    const compiled = compileEffectDoc()
    const animations: TrackedAnimation[] = []
    const animate = createAnimationSpy(animations)
    const content = createFakeElement({animate})
    const scrim = createFakeElement({animate})
    const scope = createManualScope()
    const scheduler = new VisualFrameScheduler(scope)
    const registry = new VisualWriterRegistry()
    const executor = createVisualEffectExecutor(compiled, {
      mode: 'auto',
      reducedMotion: false,
      scheduler,
      scope,
      writerRegistry: registry,
      durationMs: 2000,
      targets: {'destination.content': content, 'destination.scrim': scrim}
    })

    executor.play({durationMs: 2000, from: 0, to: 1, loop: true, rate: 1.5})

    expect(animations).toHaveLength(2)
    for (const anim of animations) {
      expect(anim.options.iterations).toBe(Number.POSITIVE_INFINITY)
      expect(anim.options.duration).toBe(2000)
      expect(anim.playCalls).toBe(1)
      expect(anim.playbackRate).toBe(1.5)
      expect(anim.currentTimeWrites).toBe(1)
    }
    expect(executor.stats().playing).toBe(true)
    expect(executor.stats().compositorLoopTracks).toBe(2)
    expect(scheduler.getStats().autoFrameSubscribers).toBe(0)
    expect(scope.pendingFrames()).toBe(0)
    expect(executor.stats().samples).toBe(0)

    // Flushing the scheduler must not trigger sampling or currentTime writes.
    scheduler.flush(16)
    scheduler.flush(32)
    scheduler.flush(64)
    expect(executor.stats().samples).toBe(0)
    for (const anim of animations) expect(anim.currentTimeWrites).toBe(1)

    // Simulate 2.75 cycles elapsed on the compositor thread (5500ms / 2000ms => 0.75).
    animations[0].setVirtualTime(5500)
    animations[1].setVirtualTime(5500)
    executor.pause()
    expect(executor.stats().playing).toBe(false)
    expect(executor.stats().paused).toBe(true)
    expect(executor.stats().compositorLoopTracks).toBe(0)
    expect(executor.stats().progress).toBeCloseTo(0.75, 4)
    for (const anim of animations) expect(anim.playState).toBe('paused')

    // Resume reuses the Infinity bindings at the wrapped progress without starting rAF.
    executor.resume()
    expect(animations).toHaveLength(2)
    expect(executor.stats().playing).toBe(true)
    expect(executor.stats().paused).toBe(false)
    expect(executor.stats().compositorLoopTracks).toBe(2)
    expect(scheduler.getStats().autoFrameSubscribers).toBe(0)
    for (const anim of animations) {
      expect(anim.options.iterations).toBe(Number.POSITIVE_INFINITY)
      expect(anim.currentTime).toBeCloseTo(1500, 2)
      expect(anim.playbackRate).toBe(1.5)
      expect(anim.playState).toBe('running')
    }

    // Explicit seek(1) switches bindings back to iterations: 1 so offset 1 does not wrap to 0.
    executor.seek(1)
    expect(executor.stats().playing).toBe(false)
    expect(executor.stats().compositorLoopTracks).toBe(0)
    expect(animations.slice(-2).every(anim => anim.options.iterations === 1)).toBe(true)
    expect(animations.slice(0, 2).every(anim => anim.cancelCalls === 1)).toBe(true)

    executor.release()
    expect(animations.slice(-2).every(anim => anim.cancelCalls === 1)).toBe(true)
    expect(registry.activeLeases).toBe(0)
    expect(scheduler.getStats().subscribers).toBe(0)
  })

  test('mixed compositor + non-compositor tracks keep compositor tracks untouched while rAF samples non-compositor tracks', () => {
    const compiled = compileEffectDoc({
      tracks: [
        {
          target: 'destination.content',
          property: 'scale',
          easing: 'linear',
          keys: [
            [0, 1],
            [1, 1.2]
          ]
        },
        {
          target: 'source.decoration',
          property: 'radiusPx',
          easing: 'bounce-out',
          keys: [
            [0, 4],
            [1, 20]
          ]
        }
      ]
    })
    const animations: TrackedAnimation[] = []
    const animate = createAnimationSpy(animations)
    const content = createFakeElement({animate})
    const decoration = createFakeElement({animate})
    const scope = createManualScope()
    const scheduler = new VisualFrameScheduler(scope)
    const executor = createVisualEffectExecutor(compiled, {
      mode: 'auto',
      reducedMotion: false,
      scheduler,
      scope,
      writerRegistry: new VisualWriterRegistry(),
      durationMs: 1000,
      targets: {'destination.content': content, 'source.decoration': decoration}
    })

    executor.play({durationMs: 1000, from: 0, to: 1, loop: true})
    expect(animations).toHaveLength(1)
    expect(animations[0].options.iterations).toBe(Number.POSITIVE_INFINITY)
    expect(animations[0].playCalls).toBe(1)
    expect(animations[0].currentTimeWrites).toBe(1)
    expect(executor.stats().compositorLoopTracks).toBe(1)
    expect(scheduler.getStats().autoFrameSubscribers).toBe(1)

    const initialPauseCalls = animations[0].pauseCalls
    scheduler.flush(100)
    scheduler.flush(350)
    scheduler.flush(600)

    // Compositor track was never paused or scrubbed by rAF ticks, while base track updated.
    expect(animations[0].currentTimeWrites).toBe(1)
    expect(animations[0].pauseCalls).toBe(initialPauseCalls)
    expect(animations[0].playState).toBe('running')
    expect(decoration.style.getPropertyValue('border-radius')).toMatch(/px$/)
    expect(decoration.style.getPropertyValue('border-radius')).not.toBe('4px')

    executor.release()
    expect(animations[0].cancelCalls).toBe(1)
    expect(scheduler.getStats().autoFrameSubscribers).toBe(0)
  })

  test('audio-reactive effects and partial-range loops stay on rAF instead of compositor Infinity', () => {
    const audioDriverEffect = compileEffectDoc({
      driver: 'audio.energy',
      capabilities: ['audio.energy']
    })
    const audioNodeEffect = compileEffectDoc({
      driver: 'host.clock',
      capabilities: ['audio.bands'],
      nodes: [{id: 'bands', op: 'input', name: 'audio.bands'}]
    })
    const scope = createManualScope()
    const scheduler = new VisualFrameScheduler(scope)

    for (const compiled of [audioDriverEffect, audioNodeEffect]) {
      const animations: TrackedAnimation[] = []
      const animate = createAnimationSpy(animations)
      const executor = createVisualEffectExecutor(compiled, {
        mode: 'auto',
        reducedMotion: false,
        scheduler,
        scope,
        writerRegistry: new VisualWriterRegistry(),
        durationMs: 1000,
        targets: {'destination.content': createFakeElement({animate}), 'destination.scrim': createFakeElement({animate})}
      })
      executor.play({durationMs: 1000, from: 0, to: 1, loop: true})
      expect(executor.stats().compositorLoopTracks).toBe(0)
      expect(scheduler.getStats().autoFrameSubscribers).toBe(1)
      expect(animations.every(anim => anim.options.iterations === 1)).toBe(true)
      executor.release()
    }

    // Partial range [0.25, 0.75] must not use iterations: Infinity.
    const partialAnimations: TrackedAnimation[] = []
    const partialExecutor = createVisualEffectExecutor(compileEffectDoc(), {
      mode: 'auto',
      reducedMotion: false,
      scheduler,
      scope,
      writerRegistry: new VisualWriterRegistry(),
      durationMs: 1000,
      targets: {'destination.content': createFakeElement({animate: createAnimationSpy(partialAnimations)})}
    })
    partialExecutor.play({durationMs: 1000, from: 0.25, to: 0.75, loop: true})
    expect(partialExecutor.stats().compositorLoopTracks).toBe(0)
    expect(scheduler.getStats().autoFrameSubscribers).toBe(1)
    expect(partialAnimations[0].options.iterations).toBe(1)
    partialExecutor.release()
  })

  test('falls back cleanly when Element.prototype.animate is absent or throws (Chromium 66 / Safari 13 compat)', () => {
    const compiled = compileEffectDoc()
    const scope = createManualScope()
    const scheduler = new VisualFrameScheduler(scope)
    const noAnimateEl = createFakeElement()
    const throwingEl = createFakeElement({
      animate: () => {
        throw new Error('WAAPI unsupported')
      }
    })
    const executor = createVisualEffectExecutor(compiled, {
      mode: 'auto',
      reducedMotion: false,
      scheduler,
      scope,
      writerRegistry: new VisualWriterRegistry(),
      durationMs: 400,
      targets: {'destination.content': noAnimateEl, 'destination.scrim': throwingEl}
    })

    executor.play({durationMs: 400, from: 0, to: 1, loop: true})
    expect(executor.stats().compositorLoopTracks).toBe(0)
    expect(executor.stats().waapiFallbacks).toBeGreaterThanOrEqual(1)
    expect(scheduler.getStats().autoFrameSubscribers).toBe(1)
    scheduler.flush(100)
    scheduler.flush(200)
    expect(noAnimateEl.style.getPropertyValue('transform')).toMatch(/^scale\(/)
    expect(throwingEl.style.getPropertyValue('opacity')).not.toBe('')
    executor.release()
    expect(noAnimateEl.style.getPropertyValue('transform')).toBe('')
    expect(throwingEl.style.getPropertyValue('opacity')).toBe('')
  })

  test('document hide and tray grace immediately pause compositor animations and resume on recall without waking manually paused executors', () => {
    const compiled = compileEffectDoc()
    const animations: TrackedAnimation[] = []
    const animate = createAnimationSpy(animations)
    const scope = createManualScope()
    const scheduler = new VisualFrameScheduler(scope)
    const executor = createVisualEffectExecutor(compiled, {
      mode: 'auto',
      reducedMotion: false,
      scheduler,
      scope,
      writerRegistry: new VisualWriterRegistry(),
      durationMs: 1000,
      targets: {'destination.content': createFakeElement({animate})}
    })

    executor.play({durationMs: 1000, from: 0, to: 1, loop: true})
    expect(executor.stats().playing).toBe(true)
    expect(animations[0].playState).toBe('running')

    // Entering tray grace freezes compositor playback immediately.
    scope.dispatchEvent(new CustomEvent('bm-main-tray', {detail: 30}))
    expect(executor.stats().playing).toBe(false)
    expect(executor.stats().paused).toBe(true)
    expect(animations[0].playState).toBe('paused')

    // Recalling from tray resumes compositor playback seamlessly.
    scope.dispatchEvent(new Event('bm-main-recall'))
    expect(executor.stats().playing).toBe(true)
    expect(executor.stats().compositorLoopTracks).toBe(1)
    expect(animations[0].playState).toBe('running')
    expect(scheduler.getStats().autoFrameSubscribers).toBe(0)

    // Document visibility hide/show also freezes and resumes.
    setDocumentVisibility('hidden')
    expect(executor.stats().playing).toBe(false)
    expect(executor.stats().paused).toBe(true)
    setDocumentVisibility('visible')
    expect(executor.stats().playing).toBe(true)

    // Manual pause stays paused across hide/show cycle.
    executor.pause()
    expect(executor.stats().paused).toBe(true)
    scope.dispatchEvent(new CustomEvent('bm-main-tray', {detail: 30}))
    scope.dispatchEvent(new Event('bm-main-recall'))
    expect(executor.stats().playing).toBe(false)
    expect(executor.stats().paused).toBe(true)

    // Manual pause invoked while hidden-paused cancels auto-resume on recall/visibility restore.
    executor.resume()
    expect(executor.stats().playing).toBe(true)
    scope.dispatchEvent(new CustomEvent('bm-main-tray', {detail: 30}))
    expect(executor.stats().playing).toBe(false)
    expect(executor.stats().paused).toBe(true)
    executor.pause()
    scope.dispatchEvent(new Event('bm-main-recall'))
    expect(executor.stats().playing).toBe(false)
    expect(executor.stats().paused).toBe(true)

    executor.release()
    expect(animations[0].cancelCalls).toBe(1)
  })

  test('stats().progress reflects live compositor loop time and mid-play bindTarget() reconciles playback cleanly', () => {
    const compiled = compileEffectDoc()
    const animations: TrackedAnimation[] = []
    const animate = createAnimationSpy(animations)
    const contentA = createFakeElement({animate})
    const contentB = createFakeElement({animate})
    const contentLegacy = createFakeElement()
    const scope = createManualScope()
    const scheduler = new VisualFrameScheduler(scope)
    const executor = createVisualEffectExecutor(compiled, {
      mode: 'auto',
      reducedMotion: false,
      scheduler,
      scope,
      writerRegistry: new VisualWriterRegistry(),
      durationMs: 2000,
      targets: {'destination.content': contentA}
    })

    executor.play({durationMs: 2000, from: 0, to: 1, loop: true, rate: 1})
    expect(executor.stats().progress).toBe(0)
    expect(executor.stats().compositorLoopTracks).toBe(1)
    expect(scheduler.getStats().autoFrameSubscribers).toBe(0)

    // Live compositor progress advances across multiple loop iterations without rAF ticks.
    animations[0].setVirtualTime(600)
    expect(executor.stats().progress).toBeCloseTo(0.3, 4)
    animations[0].setVirtualTime(4800)
    expect(executor.stats().progress).toBeCloseTo(0.4, 4)

    // Rebinding mid-play to another WAAPI element preserves live progress and stays on compositor thread.
    executor.bindTarget('destination.content', contentB)
    expect(animations[0].cancelCalls).toBe(1)
    expect(animations).toHaveLength(2)
    expect(animations[1].options.iterations).toBe(Number.POSITIVE_INFINITY)
    expect(animations[1].currentTime).toBeCloseTo(800, 2)
    expect(animations[1].playState).toBe('running')
    expect(executor.stats().playing).toBe(true)
    expect(executor.stats().compositorLoopTracks).toBe(1)
    expect(scheduler.getStats().autoFrameSubscribers).toBe(0)

    // Rebinding mid-play to a non-WAAPI element falls back seamlessly to scheduler ticks from live progress.
    animations[1].setVirtualTime(1200)
    executor.bindTarget('destination.content', contentLegacy)
    expect(animations[1].cancelCalls).toBe(1)
    expect(executor.stats().playing).toBe(true)
    expect(executor.stats().compositorLoopTracks).toBe(0)
    expect(scheduler.getStats().autoFrameSubscribers).toBe(1)
    expect(executor.stats().progress).toBeCloseTo(0.6, 4)
    expect(contentLegacy.style.getPropertyValue('transform')).toMatch(/^scale\(/)

    // Unbinding all targets stops spinning an empty rAF loop, and rebinding later reactivates cleanly.
    executor.bindTarget('destination.content', undefined)
    expect(scheduler.getStats().autoFrameSubscribers).toBe(0)
    expect(executor.stats().compositorLoopTracks).toBe(0)
    executor.bindTarget('destination.content', contentB)
    expect(executor.stats().playing).toBe(true)
    expect(executor.stats().compositorLoopTracks).toBe(1)
    expect(scheduler.getStats().autoFrameSubscribers).toBe(0)

    executor.release()
    expect(scheduler.getStats().autoFrameSubscribers).toBe(0)
  })

  test('play() invoked while hidden parks without launching rAF or WAAPI play, then activates on visibility restore, and sampleCompiledEffect skips compositor track IDs', () => {
    const compiled = compileEffectDoc()
    const skipped = sampleCompiledEffect(compiled, 0.5, {skipTrackIds: new Set([compiled.tracks[0].id])})
    expect(skipped.values['destination.content']).toBeUndefined()
    expect(skipped.values['destination.scrim']?.opacity).toBeCloseTo(0.8, 4)

    setDocumentVisibility('hidden')
    const animations: TrackedAnimation[] = []
    const scope = createManualScope()
    const scheduler = new VisualFrameScheduler(scope)
    const executor = createVisualEffectExecutor(compiled, {
      mode: 'auto',
      reducedMotion: false,
      scheduler,
      scope,
      writerRegistry: new VisualWriterRegistry(),
      durationMs: 1200,
      targets: {'destination.content': createFakeElement({animate: createAnimationSpy(animations)})}
    })

    executor.play({durationMs: 1200, from: 0, to: 1, loop: true})
    expect(executor.stats().playing).toBe(false)
    expect(executor.stats().paused).toBe(true)
    expect(scheduler.getStats().autoFrameSubscribers).toBe(0)
    expect(animations).toHaveLength(0)

    setDocumentVisibility('visible')
    expect(executor.stats().playing).toBe(true)
    expect(executor.stats().compositorLoopTracks).toBe(1)
    expect(scheduler.getStats().autoFrameSubscribers).toBe(0)
    expect(animations).toHaveLength(1)
    expect(animations[0].options.iterations).toBe(Number.POSITIVE_INFINITY)
    expect(animations[0].playState).toBe('running')

    executor.release()
    expect(animations[0].cancelCalls).toBe(1)
  })
})

describe('ARCH-11 / D-10: PixiJS & Canvas static geometry caching and lifecycle freeze', () => {
  test('BoundedLruCache respects strict cap, preserves pinned entries until released, and invokes disposal', () => {
    const disposed: string[] = []
    const cache = new BoundedLruCache<string>(2, (value, key) => disposed.push(`${key}:${value}`))

    const a = cache.acquire('a', () => 'A')
    const b = cache.acquire('b', () => 'B')
    expect([a, b]).toEqual(['A', 'B'])
    expect(cache.stats().size).toBe(2)

    // Releasing 'a' allows 'c' to evict 'a' while keeping pinned 'b'.
    cache.release('a')
    const c = cache.acquire('c', () => 'C')
    expect(c).toBe('C')
    expect(disposed).toEqual(['a:A'])
    expect(cache.stats().size).toBe(2)
    expect(cache.stats().evictions).toBe(1)

    // All entries pinned ('b' and 'c') are never destroyed mid-use, then evicted once released.
    const d = cache.acquire('d', () => 'D')
    expect(d).toBe('D')
    expect(disposed).toEqual(['a:A'])
    cache.release('b')
    expect(disposed).toEqual(['a:A', 'b:B'])
    expect(cache.stats().size).toBe(2)

    cache.clear()
    expect(cache.stats().size).toBe(0)
    expect(cache.stats().disposals).toBe(4)
  })

  test('PixiJS pipeline caches static geometry by style signature, shares identical contexts, enforces LRU cap, and disposes cleanly', () => {
    type FakeContext = {
      id: number
      ops: string[]
      destroyed: boolean
      moveTo(x: number, y: number): FakeContext
      lineTo(x: number, y: number): FakeContext
      closePath(): FakeContext
      rect(x: number, y: number, w: number, h: number): FakeContext
      roundRect(x: number, y: number, w: number, h: number, r: number): FakeContext
      ellipse(x: number, y: number, rx: number, ry: number): FakeContext
      circle(x: number, y: number, r: number): FakeContext
      fill(opts: unknown): FakeContext
      stroke(opts: unknown): FakeContext
      destroy(): void
    }
    type FakeGraphics = {
      context: FakeContext
      visible: boolean
      alpha: number
      zIndex: number
      rotation: number
      position: {x: number; y: number; set(x: number, y: number): void}
      scale: {x: number; y: number; set(x: number, y: number): void}
      clearCalls: number
      destroyed: boolean
      clear(): FakeGraphics
      rect(x: number, y: number, w: number, h: number): FakeGraphics
      circle(x: number, y: number, r: number): FakeGraphics
      fill(opts: unknown): FakeGraphics
      destroy(opts?: {context?: boolean}): void
    }

    const createdContexts: FakeContext[] = []
    const createdGraphics: FakeGraphics[] = []
    const children: FakeGraphics[] = []

    const createContext = (): FakeContext => {
      const ctx: FakeContext = {
        id: createdContexts.length + 1,
        ops: [],
        destroyed: false,
        moveTo() {
          ctx.ops.push('moveTo')
          return ctx
        },
        lineTo() {
          ctx.ops.push('lineTo')
          return ctx
        },
        closePath() {
          ctx.ops.push('closePath')
          return ctx
        },
        rect() {
          ctx.ops.push('rect')
          return ctx
        },
        roundRect() {
          ctx.ops.push('roundRect')
          return ctx
        },
        ellipse() {
          ctx.ops.push('ellipse')
          return ctx
        },
        circle() {
          ctx.ops.push('circle')
          return ctx
        },
        fill() {
          ctx.ops.push('fill')
          return ctx
        },
        stroke() {
          ctx.ops.push('stroke')
          return ctx
        },
        destroy() {
          ctx.destroyed = true
        }
      }
      createdContexts.push(ctx)
      return ctx
    }

    const createGraphics = (context?: FakeContext): FakeGraphics => {
      const owned = !context
      const ctx = context ?? createContext()
      const g: FakeGraphics = {
        context: ctx,
        visible: true,
        alpha: 1,
        zIndex: 0,
        rotation: 0,
        position: {
          x: 0,
          y: 0,
          set(x: number, y: number) {
            this.x = x
            this.y = y
          }
        },
        scale: {
          x: 1,
          y: 1,
          set(x: number, y: number) {
            this.x = x
            this.y = y
          }
        },
        clearCalls: 0,
        destroyed: false,
        clear() {
          g.clearCalls++
          return g
        },
        rect() {
          return g
        },
        circle() {
          return g
        },
        fill() {
          return g
        },
        destroy(opts?: {context?: boolean}) {
          g.destroyed = true
          if (opts?.context ?? owned) g.context.destroy()
        }
      }
      createdGraphics.push(g)
      return g
    }

    const root = {
      addChild(child: FakeGraphics) {
        children.push(child)
        return child
      },
      removeChild(child: FakeGraphics) {
        const idx = children.indexOf(child)
        if (idx >= 0) children.splice(idx, 1)
        return child
      },
      removeChildren() {
        children.length = 0
        return []
      }
    } as unknown as Container

    let renderCalls = 0
    const renderer = {
      render() {
        renderCalls++
      }
    } as unknown as Renderer

    const pipeline = createPixiDrawingPipeline(root, renderer, {
      maxCacheEntries: 2,
      createContext: () => createContext() as unknown as GraphicsContext,
      createGraphics: ctx => createGraphics(ctx as unknown as FakeContext) as unknown as Graphics
    })

    const frame = makeFrame()
    const path: CompiledPath = {
      id: 'wave',
      kind: 'polyline',
      points: [
        [10, 20],
        [50, 80],
        [90, 20]
      ],
      closed: false,
      length: 100,
      bounds: {minX: 10, minY: 20, maxX: 90, maxY: 80}
    }

    // Frame 1: builds 1 cached GraphicsContext for rect and 1 for path.
    pipeline.render(frame, [makeLayer({id: 'card-a', kind: 'rect', layer: {color: '#ff0000', radius: 4}}), makeLayer({id: 'line-a', kind: 'path', layer: {color: '#00ffff'}, visual: {path, strokeWidth: 3}})])
    expect(renderCalls).toBe(1)
    expect(createdContexts).toHaveLength(2)
    expect(pipeline.cacheStats()).toMatchObject({size: 2, hits: 0, misses: 2})

    // Frames 2..6: animating transform/opacity/z reuses cached GraphicsContext with zero rebuilds.
    for (let step = 1; step <= 5; step++) {
      pipeline.render(frame, [
        makeLayer({
          id: 'card-a',
          kind: 'rect',
          layer: {color: '#ff0000', radius: 4},
          visual: {translateX: step * 10, rotate: step * 15, scale: 1 + step * 0.1, opacity: 0.8}
        }),
        makeLayer({
          id: 'line-a',
          kind: 'path',
          layer: {color: '#00ffff'},
          visual: {path, strokeWidth: 3, translateY: step * 5}
        })
      ])
    }
    expect(createdContexts).toHaveLength(2)
    expect(pipeline.cacheStats().hits).toBe(10)
    expect(pipeline.cacheStats().misses).toBe(2)

    // Another layer with identical style+geometry shares the exact same GraphicsContext.
    pipeline.render(frame, [makeLayer({id: 'card-a', kind: 'rect', layer: {color: '#ff0000', radius: 4}}), makeLayer({id: 'card-b', kind: 'rect', layer: {color: '#ff0000', radius: 4}, visual: {translateX: 40}})])
    expect(createdContexts).toHaveLength(2)
    expect(createdGraphics[0].context).toBe(createdGraphics[2].context)
    // Removed layer 'line-a' was destroyed and released its cache ref.
    expect(createdGraphics[1].destroyed).toBe(true)

    // Changing color rebuilds and evicts the unused 'line-a' context because maxCacheEntries === 2.
    pipeline.render(frame, [makeLayer({id: 'card-a', kind: 'rect', layer: {color: '#00ff00', radius: 4}}), makeLayer({id: 'bars', kind: 'bars', layer: {color: '#0000ff', count: 4}, visual: {bars: [0.5, 0.8, 0.3, 0.9]}})])
    expect(pipeline.cacheStats().size).toBe(2)
    expect(pipeline.cacheStats().evictions).toBe(1)
    expect(createdContexts[1].destroyed).toBe(true)

    // Dynamic bars layer clears and redraws on subsequent frame without polluting static cache.
    const barsGraphic = createdGraphics.find(g => g.clearCalls > 0)
    expect(barsGraphic).toBeDefined()
    const beforeClear = barsGraphic!.clearCalls
    pipeline.render(frame, [makeLayer({id: 'card-a', kind: 'rect', layer: {color: '#00ff00', radius: 4}}), makeLayer({id: 'bars', kind: 'bars', layer: {color: '#0000ff', count: 4}, visual: {bars: [0.2, 0.4, 0.6, 0.8]}})])
    expect(barsGraphic!.clearCalls).toBe(beforeClear + 1)

    // trimCache evicts unused static contexts while preserving active ones.
    pipeline.trimCache()
    expect(pipeline.cacheStats().size).toBe(1)

    // Full disposal destroys every remaining Graphics and cached GraphicsContext.
    pipeline.dispose()
    expect(pipeline.cacheStats().size).toBe(0)
    expect(pipeline.activeLayers()).toBe(0)
    expect(children).toHaveLength(0)
    expect(createdContexts.every(ctx => ctx.destroyed)).toBe(true)
    expect(createdGraphics.every(g => g.destroyed)).toBe(true)
  })

  test('Canvas 2D renderer caches Path2D geometry & colors, respects cap, clears on resize/dispose, and falls back without Path2D', () => {
    const savedPath2D = globalThis.Path2D
    const constructedPaths: unknown[] = []
    class FakePath2D {
      ops: string[] = []
      constructor() {
        constructedPaths.push(this)
      }
      moveTo() {
        this.ops.push('moveTo')
      }
      lineTo() {
        this.ops.push('lineTo')
      }
      closePath() {
        this.ops.push('closePath')
      }
      rect() {
        this.ops.push('rect')
      }
      roundRect() {
        this.ops.push('roundRect')
      }
      ellipse() {
        this.ops.push('ellipse')
      }
    }

    const fillCalls: unknown[] = []
    const strokeCalls: unknown[] = []
    let beginPathCalls = 0
    const ctx = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
      clearRect() {},
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      beginPath() {
        beginPathCalls++
      },
      moveTo() {},
      lineTo() {},
      closePath() {},
      rect() {},
      roundRect() {},
      ellipse() {},
      arc() {},
      fillRect() {},
      fill(path?: unknown) {
        fillCalls.push(path)
      },
      stroke(path?: unknown) {
        strokeCalls.push(path)
      }
    }
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ctx
    } as unknown as HTMLCanvasElement

    globalThis.Path2D = FakePath2D as unknown as typeof Path2D
    try {
      const renderer = createCanvasDrawingRenderer({canvas, width: 320, height: 180, qualityLevel: 0, onContextLost: () => {}}, {maxCacheEntries: 2})
      const frame = makeFrame()
      const rectLayer = makeLayer({id: 'r1', kind: 'rect', layer: {color: '#ff0000', stroke: '#ffffff', strokeWidth: 2}})

      renderer.render(frame, [rectLayer])
      renderer.render(frame, [{...rectLayer, translateX: 25, rotate: 30, opacity: 0.6}])
      renderer.render(frame, [{...rectLayer, translateY: -10, scale: 1.2}])

      // Built Path2D once and reused on subsequent frames.
      expect(constructedPaths).toHaveLength(1)
      expect(beginPathCalls).toBe(0)
      expect(fillCalls).toHaveLength(3)
      expect(fillCalls[0]).toBe(constructedPaths[0])
      expect(fillCalls[1]).toBe(constructedPaths[0])
      expect(strokeCalls[0]).toBe(constructedPaths[0])
      expect(renderer.cacheStats().paths.hits).toBe(2)
      expect(renderer.cacheStats().paths.misses).toBe(1)

      // Bounded cap evicts oldest geometry entries.
      renderer.render(frame, [makeLayer({id: 'e1', kind: 'ellipse', layer: {width: 20, height: 20}}), makeLayer({id: 'r2', kind: 'rect', layer: {width: 60, height: 50}})])
      expect(renderer.cacheStats().paths.size).toBe(2)
      expect(renderer.cacheStats().paths.evictions).toBe(1)

      // Resize clears stale resolution-dependent paths.
      renderer.resize({width: 160, height: 90, qualityLevel: 1})
      expect(renderer.cacheStats().paths.size).toBe(0)

      renderer.dispose()
      expect(renderer.cacheStats().paths.size).toBe(0)
      expect(renderer.cacheStats().colors.size).toBe(0)
    } finally {
      if (savedPath2D === undefined) delete (globalThis as {Path2D?: unknown}).Path2D
      else globalThis.Path2D = savedPath2D
    }

    // Without Path2D (legacy browser / Node fallback), falls back to direct ctx drawing.
    delete (globalThis as {Path2D?: unknown}).Path2D
    try {
      beginPathCalls = 0
      const fallbackRenderer = createCanvasDrawingRenderer({canvas, width: 160, height: 90, qualityLevel: 0, onContextLost: () => {}})
      fallbackRenderer.render(makeFrame({width: 160, height: 90}), [makeLayer({id: 'r-legacy', kind: 'rect'})])
      expect(beginPathCalls).toBe(1)
      fallbackRenderer.dispose()
    } finally {
      if (savedPath2D !== undefined) globalThis.Path2D = savedPath2D
    }
  })

  test('DrawingStageSession immediately suspends on tray grace, trims cache on memorypressure, and resumes on recall', async () => {
    const root = document.createElement('div')
    document.body.appendChild(root)
    let trimCalls = 0
    let disposeCalls = 0
    let createCalls = 0
    const drawing: CompiledDrawing = {
      backend: 'canvas2d',
      layers: [
        {
          id: 'bg',
          kind: 'rect',
          target: 'background',
          x: 0,
          y: 0,
          width: 100,
          height: 100,
          color: '#224466',
          opacity: 1,
          z: 0
        }
      ],
      hasBars: false,
      hasParticles: false,
      hasBackground: true,
      instances: 0
    }
    const session = new DrawingStageSession({
      root,
      drawing,
      paths: new Map(),
      width: 160,
      height: 90,
      dpr: 1,
      ledger: new DrawingBudgetLedger(8 * 1024 * 1024),
      loadRenderer: async backend => {
        createCalls++
        return {
          backend,
          resize() {},
          render() {},
          trimCache() {
            trimCalls++
          },
          dispose() {
            disposeCalls++
          }
        }
      },
      onFallback: () => {}
    })

    try {
      await session.start()
      expect(session.isActive).toBe(true)
      expect(createCalls).toBe(1)

      window.dispatchEvent(new Event('memorypressure'))
      expect(trimCalls).toBe(1)

      // Entering tray grace immediately freezes & disposes renderer.
      window.dispatchEvent(new CustomEvent('bm-main-tray', {detail: 30}))
      expect(session.isActive).toBe(false)
      expect(session.stats().suspended).toBe(true)
      expect(disposeCalls).toBe(1)

      // Recall resumes renderer automatically.
      window.dispatchEvent(new Event('bm-main-recall'))
      await Promise.resolve()
      await Promise.resolve()
      expect(session.stats().suspended).toBe(false)
      expect(createCalls).toBe(2)

      // Manual suspend() while already auto-suspended cancels auto-resume on subsequent recall.
      window.dispatchEvent(new CustomEvent('bm-main-tray', {detail: 30}))
      expect(session.stats().suspended).toBe(true)
      session.suspend()
      window.dispatchEvent(new Event('bm-main-recall'))
      await Promise.resolve()
      await Promise.resolve()
      expect(session.stats().suspended).toBe(true)
      expect(createCalls).toBe(2)

      // Static signature helper ignores dynamic layers and distinguishes static style changes.
      const frame = makeFrame()
      const rectSigA = staticDrawingGeometrySignature(makeLayer({id: 'a', kind: 'rect', layer: {color: '#112233'}}), frame, 2)
      const rectSigB = staticDrawingGeometrySignature(makeLayer({id: 'b', kind: 'rect', layer: {color: '#445566'}}), frame, 2)
      const barsSig = staticDrawingGeometrySignature(makeLayer({id: 'c', kind: 'bars'}), frame, 2)
      expect(rectSigA).toBeTruthy()
      expect(rectSigB).toBeTruthy()
      expect(rectSigA).not.toBe(rectSigB)
      expect(barsSig).toBeUndefined()
    } finally {
      session.destroy()
      root.remove()
    }
  })

  test('PixiJS pipeline releases acquired cache ref-count if createGraphics or addChild throws', () => {
    let destroyedContexts = 0
    const root = {
      addChild() {
        throw new Error('addChild failed')
      },
      removeChild() {},
      removeChildren() {}
    } as unknown as Container
    const renderer = {render() {}} as unknown as Renderer
    const pipeline = createPixiDrawingPipeline(root, renderer, {
      createContext: () => {
        const ctx = {
          destroyed: false,
          rect() {
            return ctx
          },
          fill() {
            return ctx
          },
          destroy() {
            ctx.destroyed = true
            destroyedContexts++
          }
        }
        return ctx as unknown as GraphicsContext
      },
      createGraphics: () =>
        ({
          destroy() {}
        }) as unknown as Graphics
    })

    expect(() => pipeline.render(makeFrame(), [makeLayer({id: 'boom', kind: 'rect'})])).toThrow('addChild failed')
    // Because the ref-count was released in catch, trimCache() can evict and destroy the context.
    pipeline.trimCache()
    expect(pipeline.cacheStats().size).toBe(0)
    expect(destroyedContexts).toBe(1)
  })
})
