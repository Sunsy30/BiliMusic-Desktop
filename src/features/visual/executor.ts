/* eslint-disable sonarjs/cognitive-complexity, sonarjs/no-nested-conditional -- The bounded renderer keeps track ownership, WAAPI fallback and lifecycle state in one small state machine. */
import {
  VisualRuntimeError,
  getSharedVisualWriterRegistry,
  prefersReducedMotion,
  reducedMotionKeepsProperty,
  visualPropertyForWaapi,
  visualPropertyGroup,
  visualTargetElement,
  type VisualAnimationLike,
  type VisualElementLike,
  type VisualKeyframe,
  type VisualMediaQueryList,
  type VisualSchedulerScope,
  type VisualTargetAdapter,
  type VisualTargetBinding,
  type VisualWriterLease,
  type VisualWriterRegistry
} from './motion'
import {VisualFrameScheduler, getSharedVisualScheduler, sampleCompiledEffect, type VisualEffectSample, type VisualInputValues, type VisualSchedulerStats} from './sampler'
import type {CompiledEffect, CompiledTrack} from './compiler'

export type VisualRenderMode = 'auto' | 'waapi' | 'base' | 'none'

export interface VisualEffectExecutorOptions {
  readonly targets?: Readonly<Record<string, VisualTargetBinding>>
  readonly mode?: VisualRenderMode
  readonly reducedMotion?: boolean | (() => boolean)
  readonly scheduler?: VisualFrameScheduler
  readonly scope?: VisualSchedulerScope
  readonly writerRegistry?: VisualWriterRegistry
  readonly durationMs?: number
  readonly ownerId?: string
  readonly now?: () => number
  readonly onError?: (error: VisualRuntimeError, context: {track?: string; target?: string; group?: string}) => void
  readonly onStateChange?: (state: string, event: string) => void
  readonly onComplete?: () => void
}

export interface VisualPlayOptions {
  readonly durationMs?: number
  readonly from?: number
  readonly to?: number
  readonly loop?: boolean
  readonly rate?: number
}

export interface VisualSeekOptions {
  readonly itemIndex?: number
  readonly inputs?: VisualInputValues
}

export interface VisualExecutorStats {
  readonly frames: number
  readonly samples: number
  readonly applications: number
  readonly waapiAnimations: number
  readonly compositorLoopTracks: number
  readonly waapiFallbacks: number
  readonly activeLeases: number
  readonly errors: number
  readonly lastSampleMs: number
  readonly peakSampleMs: number
  readonly progress: number
  readonly playing: boolean
  readonly paused: boolean
  readonly released: boolean
  readonly reducedMotion: boolean
  readonly mode: VisualRenderMode
  readonly scheduler: VisualSchedulerStats
  readonly lastError?: {readonly code: string; readonly message: string}
}

export interface VisualEffectExecutor {
  readonly compiled: CompiledEffect
  readonly ownerId: string
  readonly released: boolean
  readonly state: string | undefined
  seek(progress: number, options?: VisualSeekOptions): VisualEffectSample
  pushProgress(progress: number, options?: VisualSeekOptions): void
  play(options?: VisualPlayOptions): void
  pause(): void
  resume(): void
  repaint(): void
  dispatch(event: string): string | undefined
  sampleAt(progress: number, options?: VisualSeekOptions & {readonly state?: string}): VisualEffectSample
  setReducedMotion(value: boolean): void
  bindTarget(target: string, binding: VisualTargetBinding | undefined): void
  release(options?: {readonly restore?: boolean}): void
  stats(): VisualExecutorStats
}

type LeaseHolder = {
  readonly target: string
  readonly group: string
  readonly binding: VisualTargetBinding
  readonly lease: VisualWriterLease
}

type WaapiBinding = {
  readonly track: CompiledTrack
  readonly element: VisualElementLike
  readonly lease: VisualWriterLease
  readonly animation: VisualAnimationLike
  readonly iterations: number
  compositorRunning: boolean
}

type PlayConfig = {
  readonly durationMs: number
  readonly from: number
  readonly to: number
  readonly loop: boolean
  readonly rate: number
}

type HostEventTargetLike = {
  addEventListener?: (type: string, listener: EventListener) => void
  removeEventListener?: (type: string, listener: EventListener) => void
}

const AUDIO_DRIVERS = new Set<string>(['audio.bands', 'audio.energy', 'audio.peak'])
const COMPOSITOR_LOOP_GROUPS = new Set<string>(['transform', 'opacity'])

function isAudioReactiveEffect(compiled: CompiledEffect): boolean {
  if (AUDIO_DRIVERS.has(compiled.driver)) return true
  for (const node of compiled.nodes) {
    if (node.op === 'input' && typeof node.name === 'string' && AUDIO_DRIVERS.has(node.name)) return true
  }
  return false
}

function isCompositorLoopProperty(property: string): boolean {
  return COMPOSITOR_LOOP_GROUPS.has(visualPropertyGroup(property))
}

let nextExecutorId = 1

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return value < 0 ? 0 : value > 1 ? 1 : value
}

function safeNow(provider: () => number): number {
  try {
    const value = provider()
    return Number.isFinite(value) ? value : 0
  } catch {
    return 0
  }
}

function isCustomAdapter(binding: VisualTargetBinding): binding is VisualTargetAdapter {
  return typeof (binding as VisualTargetAdapter).write === 'function' || typeof (binding as VisualTargetAdapter).restore === 'function'
}

function waapiElementOf(binding: VisualTargetBinding | undefined): VisualElementLike | undefined {
  if (!binding) return undefined
  if (isCustomAdapter(binding)) return undefined
  const element = visualTargetElement(binding)
  return element && typeof element.animate === 'function' ? element : undefined
}

function mediaQuery(scope: VisualSchedulerScope): VisualMediaQueryList | undefined {
  try {
    return typeof scope.matchMedia === 'function' ? scope.matchMedia('(prefers-reduced-motion: reduce)') : undefined
  } catch {
    return undefined
  }
}

function createWaapiKeyframes(track: CompiledTrack): VisualKeyframe[] | undefined {
  if (track.offset !== 0 || track.stagger !== 0 || track.repeat !== 0 || track.direction !== 'forward') return undefined
  const segmentEasing = track.mode === 'discrete' ? 'step-end' : track.cssEasing
  if (!segmentEasing) return undefined
  const frames: VisualKeyframe[] = []
  let keyName: string | undefined
  for (let index = 0; index < track.keys.length; index++) {
    const key = track.keys[index]
    const converted = visualPropertyForWaapi(track.property, key.value)
    if (!converted) return undefined
    if (keyName === undefined) keyName = converted.key
    else if (keyName !== converted.key) return undefined
    const frame: VisualKeyframe = {offset: key.time, [converted.key]: converted.value}
    if (index < track.keys.length - 1) frame.easing = segmentEasing
    // WAAPI fills missing endpoints with the underlying style. Match the
    // sampler by holding the nearest authored value instead, even for a single key.
    if (index === 0 && key.time > 0) frames.push({offset: 0, [converted.key]: converted.value})
    frames.push(frame)
    if (index === track.keys.length - 1 && key.time < 1) frames.push({offset: 1, [converted.key]: converted.value})
  }
  return frames
}

export function createVisualEffectExecutor(compiled: CompiledEffect, options: VisualEffectExecutorOptions = {}): VisualEffectExecutor {
  const ownerId = options.ownerId ?? `visual-effect-${nextExecutorId++}`
  const mode: VisualRenderMode = options.mode ?? 'auto'
  const scope = options.scope ?? (typeof window !== 'undefined' ? (window as unknown as VisualSchedulerScope) : (globalThis as unknown as VisualSchedulerScope))
  const scheduler = options.scheduler ?? getSharedVisualScheduler(scope)
  const writerRegistry = options.writerRegistry ?? getSharedVisualWriterRegistry()
  const nowProvider = options.now ?? (() => scheduler.now())
  const targets = new Map<string, VisualTargetBinding>(Object.entries(options.targets ?? {}))
  const coalesceKey = `${ownerId}:progress`
  const leases = new Map<string, LeaseHolder>()
  const waapiBindings = new Map<string, WaapiBinding>()
  const compositorTrackIds = new Set<string>()
  const failedTrackReasons = new Map<string, string>()
  const failedGroups = new Set<string>()
  const groupTrackCounts = new Map<string, number>()
  const audioReactive = isAudioReactiveEffect(compiled)
  const hostDocument = typeof document !== 'undefined' ? document : undefined
  const scopeAsTarget = scope as unknown as HostEventTargetLike
  const hostWindow: HostEventTargetLike | undefined = typeof scopeAsTarget.addEventListener === 'function' && typeof scopeAsTarget.removeEventListener === 'function' ? scopeAsTarget : typeof window !== 'undefined' && typeof window.addEventListener === 'function' ? window : undefined
  let durationMs = typeof options.durationMs === 'number' && Number.isFinite(options.durationMs) && options.durationMs > 0 ? options.durationMs : 300
  let reducedMotion = false
  try {
    if (typeof options.reducedMotion === 'boolean') reducedMotion = options.reducedMotion
    else if (typeof options.reducedMotion === 'function') reducedMotion = Boolean(options.reducedMotion())
    else reducedMotion = prefersReducedMotion(scope)
  } catch {
    reducedMotion = false
  }
  let state = compiled.states?.initial
  let progress = 0
  let lastSample: VisualEffectSample | undefined
  let lastSeekOptions: VisualSeekOptions | undefined
  let pendingProgress: {progress: number; options?: VisualSeekOptions} | undefined
  let released = false
  let playing = false
  let paused = false
  let trayHidden = false
  let hiddenPaused = false
  let playRate = 1
  let playTo = 1
  let playFrom = 0
  let playLoop = false
  let playToken = 0
  let lastPlayNow: number | undefined
  let schedulerUnsubscribe: (() => void) | undefined
  let mediaUnsubscribe: (() => void) | undefined
  let lifecycleUnsubscribe: (() => void) | undefined
  let pendingPlayConfig: PlayConfig | undefined
  let frames = 0
  let samples = 0
  let applications = 0
  let waapiFallbacks = 0
  let errorCount = 0
  let lastSampleMs = 0
  let peakSampleMs = 0
  let lastError: VisualRuntimeError | undefined

  const recomputeGroupTrackCounts = () => {
    groupTrackCounts.clear()
    for (const track of compiled.tracks) {
      if (!targets.has(track.target)) continue
      const key = `${track.target}\u0000${visualPropertyGroup(track.property)}`
      groupTrackCounts.set(key, (groupTrackCounts.get(key) ?? 0) + 1)
    }
  }
  recomputeGroupTrackCounts()

  const isHostHidden = () => trayHidden || (hostDocument !== undefined && hostDocument.visibilityState === 'hidden')

  const report = (error: VisualRuntimeError, context: {track?: string; target?: string; group?: string} = {}) => {
    errorCount++
    lastError = error
    try {
      options.onError?.(error, context)
    } catch {
      // Error reporting must not break frame isolation.
    }
  }

  const failTrack = (track: CompiledTrack, code: VisualRuntimeError['code'], message: string) => {
    if (failedTrackReasons.has(track.id)) return
    failedTrackReasons.set(track.id, code)
    report(new VisualRuntimeError(code, message, track.id), {track: track.id, target: track.target})
  }

  const ensureLease = (targetName: string, group: string, trackId?: string): LeaseHolder | undefined => {
    const key = `${targetName}\u0000${group}`
    const existing = leases.get(key)
    if (existing && existing.lease.active) return existing
    if (existing) leases.delete(key)
    const binding = targets.get(targetName)
    if (!binding) return undefined
    const lease = writerRegistry.acquire(binding, ownerId, group as Parameters<VisualWriterRegistry['acquire']>[2])
    if (!lease) {
      if (!failedGroups.has(key)) {
        failedGroups.add(key)
        report(new VisualRuntimeError('writer_conflict', `Visual property group already has a writer: ${group}`, targetName), {track: trackId, target: targetName, group})
      }
      return undefined
    }
    const holder: LeaseHolder = {target: targetName, group, binding, lease}
    leases.set(key, holder)
    return holder
  }

  const cancelWaapiBinding = (binding: WaapiBinding) => {
    try {
      binding.animation.cancel?.()
    } catch {
      // Ignore a target that already disposed its animation.
    }
  }

  const stopCompositorLoop = () => {
    for (const binding of waapiBindings.values()) binding.compositorRunning = false
    compositorTrackIds.clear()
  }

  const clearWaapiBindings = () => {
    for (const binding of waapiBindings.values()) cancelWaapiBinding(binding)
    waapiBindings.clear()
    compositorTrackIds.clear()
  }

  const releaseAllLeases = (restore = true) => {
    for (const holder of leases.values()) {
      try {
        holder.lease.release({restore})
      } catch {
        // A detached target cannot be restored, but its registry slot is still released.
      }
    }
    leases.clear()
  }

  const fallbackWaapiToBase = (trackId: string) => {
    const binding = waapiBindings.get(trackId)
    if (!binding) return
    cancelWaapiBinding(binding)
    waapiBindings.delete(trackId)
    compositorTrackIds.delete(trackId)
    waapiFallbacks++
  }

  const ensureWaapiBindings = (preferCompositorLoop = false, preserveIterations = false) => {
    if (released || reducedMotion || mode === 'base' || mode === 'none') return
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) return
    for (const track of compiled.tracks) {
      if (failedTrackReasons.has(track.id)) continue
      const binding = targets.get(track.target)
      if (!binding) continue
      const group = visualPropertyGroup(track.property)
      const groupKey = `${track.target}\u0000${group}`
      if ((groupTrackCounts.get(groupKey) ?? 0) !== 1) continue
      const element = waapiElementOf(binding)
      if (!element || typeof element.animate !== 'function') continue
      const keyframes = createWaapiKeyframes(track)
      if (!keyframes) continue
      const desiredIterations = preferCompositorLoop && !audioReactive && isCompositorLoopProperty(track.property) ? Number.POSITIVE_INFINITY : 1
      const existing = waapiBindings.get(track.id)
      if (existing) {
        if (existing.compositorRunning || preserveIterations || existing.iterations === desiredIterations) continue
        cancelWaapiBinding(existing)
        waapiBindings.delete(track.id)
        compositorTrackIds.delete(track.id)
      }
      const holder = ensureLease(track.target, group, track.id)
      if (!holder) {
        failTrack(track, 'writer_conflict', `Visual writer conflict on ${track.target}.${track.property}`)
        continue
      }
      let animation: VisualAnimationLike
      try {
        animation = element.animate(keyframes, {duration: durationMs, fill: 'both', iterations: desiredIterations, easing: 'linear'})
        animation.pause?.()
      } catch {
        waapiFallbacks++
        continue
      }
      waapiBindings.set(track.id, {track, element, lease: holder.lease, animation, iterations: desiredIterations, compositorRunning: false})
    }
  }

  const applyBaseTrack = (track: CompiledTrack, sample: VisualEffectSample) => {
    if (released || mode === 'none' || failedTrackReasons.has(track.id)) return
    if (reducedMotion && !reducedMotionKeepsProperty(track.property)) return
    if (!targets.has(track.target)) return
    const targetValues = sample.values[track.target]
    if (!targetValues || !Object.hasOwn(targetValues, track.property)) return
    const value = targetValues[track.property]
    const group = visualPropertyGroup(track.property)
    const holder = ensureLease(track.target, group, track.id)
    if (!holder) {
      if (failedGroups.has(`${track.target}\u0000${group}`)) failTrack(track, 'writer_conflict', `Visual writer conflict on ${track.target}.${track.property}`)
      return
    }
    try {
      holder.lease.set(track.property, value)
      applications++
    } catch (error) {
      try {
        holder.lease.remove(track.property)
      } catch {
        // The failing write may also reject cleanup; release still restores later.
      }
      failTrack(track, 'render_failed', error instanceof Error ? error.message : 'Visual property write failed')
    }
  }

  const renderAt = (value: number, seekOptions?: VisualSeekOptions, renderOptions?: {readonly preserveIterations?: boolean}): VisualEffectSample => {
    const started = safeNow(nowProvider)
    const safeProgress = clamp01(value)
    const skipTrackIds = compositorTrackIds.size > 0 ? compositorTrackIds : undefined
    let sample: VisualEffectSample
    try {
      sample = sampleCompiledEffect(compiled, safeProgress, {
        state,
        inputs: seekOptions?.inputs,
        itemIndex: seekOptions?.itemIndex,
        durationMs,
        ...(skipTrackIds ? {skipTrackIds} : {})
      })
    } catch (error) {
      report(new VisualRuntimeError('internal', error instanceof Error ? error.message : 'Visual sampling failed'))
      sample = lastSample ?? sampleCompiledEffect(compiled, safeProgress, {state, ...(skipTrackIds ? {skipTrackIds} : {})})
    }
    lastSample = sample
    frames++
    samples++
    if (!released && mode !== 'none') {
      if (mode !== 'base') ensureWaapiBindings(false, renderOptions?.preserveIterations === true)
      for (const track of compiled.tracks) {
        if (compositorTrackIds.has(track.id)) continue
        if (failedTrackReasons.has(track.id)) continue
        if (!targets.has(track.target)) continue
        if (reducedMotion && !reducedMotionKeepsProperty(track.property)) continue
        const waapi = waapiBindings.get(track.id)
        if (waapi) {
          try {
            waapi.animation.pause?.()
            waapi.animation.currentTime = safeProgress * durationMs
            applications++
          } catch {
            fallbackWaapiToBase(track.id)
            applyBaseTrack(track, sample)
          }
        } else {
          applyBaseTrack(track, sample)
        }
      }
    }
    const elapsed = Math.max(0, safeNow(nowProvider) - started)
    lastSampleMs = elapsed
    if (elapsed > peakSampleMs) peakSampleMs = elapsed
    return sample
  }

  const cancelPendingInput = () => {
    pendingProgress = undefined
    scheduler.cancelCoalesced(coalesceKey)
  }

  const stopSchedulerLoop = () => {
    if (schedulerUnsubscribe) {
      const unsubscribe = schedulerUnsubscribe
      schedulerUnsubscribe = undefined
      unsubscribe()
    }
    lastPlayNow = undefined
  }

  const pauseWaapiAnimations = () => {
    for (const binding of waapiBindings.values()) {
      try {
        binding.animation.pause?.()
      } catch {
        // Keep the executor alive when one target animation was disposed externally.
      }
    }
  }

  const readCurrentProgress = (): number => {
    if (!playing || schedulerUnsubscribe !== undefined || durationMs <= 0 || waapiBindings.size === 0) return progress
    let activeBinding: WaapiBinding | undefined
    for (const binding of waapiBindings.values()) {
      if (binding.compositorRunning) {
        activeBinding = binding
        break
      }
    }
    const source = activeBinding ?? waapiBindings.values().next().value
    if (!source) return progress
    try {
      const currentTime = source.animation.currentTime
      if (typeof currentTime !== 'number' || !Number.isFinite(currentTime)) return progress
      if (source.iterations === Number.POSITIVE_INFINITY) {
        const wrapped = ((currentTime % durationMs) + durationMs) % durationMs
        return clamp01(wrapped / durationMs)
      }
      return clamp01(currentTime / durationMs)
    } catch {
      return progress
    }
  }

  const completePlayback = () => {
    playing = false
    paused = false
    stopSchedulerLoop()
    playToken++
    try {
      options.onComplete?.()
    } catch (error) {
      report(new VisualRuntimeError('internal', error instanceof Error ? error.message : 'Visual completion callback failed'))
    }
  }

  const finishWaapiPlayback = (token: number) => {
    if (released || !playing || token !== playToken) return
    progress = playTo
    renderAt(progress)
    completePlayback()
  }

  const startWaapiPlayback = (from: number): boolean => {
    if (waapiBindings.size === 0) return false
    for (const binding of waapiBindings.values()) {
      if (typeof binding.animation.play !== 'function') return false
    }
    const token = ++playToken
    progress = from
    renderAt(progress)
    for (const binding of waapiBindings.values()) {
      try {
        binding.animation.playbackRate = playRate
        binding.animation.play?.()
      } catch {
        fallbackWaapiToBase(binding.track.id)
      }
    }
    if (waapiBindings.size === 0) return false
    const first = waapiBindings.values().next().value
    if (first) {
      let handled = false
      const finish = () => {
        if (handled) return
        handled = true
        finishWaapiPlayback(token)
      }
      let finished: Promise<unknown> | undefined
      try {
        finished = first.animation.finished
      } catch {
        return false
      }
      if (finished && typeof finished.then === 'function') void finished.then(finish, () => {})
      else {
        try {
          first.animation.onfinish = finish
        } catch {
          return false
        }
      }
    }
    return true
  }

  const startSchedulerPlayback = (from: number) => {
    const token = ++playToken
    progress = from
    lastPlayNow = undefined
    renderAt(progress)
    schedulerUnsubscribe = scheduler.subscribe(
      frameNow => {
        if (released || !playing || token !== playToken) return
        const previousNow = lastPlayNow
        lastPlayNow = frameNow
        const deltaMs = previousNow === undefined ? 0 : Math.max(0, frameNow - previousNow)
        if (deltaMs <= 0) return
        const advance = (deltaMs * playRate) / durationMs
        let next = progress + advance
        const span = playTo - playFrom
        if (playLoop && span > 0) {
          if (next >= playTo) next = playFrom + ((next - playFrom) % span)
          progress = next
          renderAt(progress)
          return
        }
        if (next >= playTo) {
          progress = playTo
          renderAt(playTo)
          completePlayback()
          return
        }
        progress = Math.max(0, next)
        renderAt(progress)
      },
      {autoFrame: true}
    )
  }

  const startPlayback = (startProgress: number, config: PlayConfig) => {
    durationMs = config.durationMs
    playFrom = config.from
    playTo = config.to
    playLoop = config.loop
    playRate = config.rate
    paused = false
    playing = true
    hiddenPaused = false
    pendingPlayConfig = config
    stopSchedulerLoop()
    stopCompositorLoop()
    if (reducedMotion) {
      playing = false
      progress = playTo
      clearWaapiBindings()
      releaseAllLeases()
      renderAt(progress)
      completePlayback()
      return
    }
    if (isHostHidden()) {
      playing = false
      paused = true
      hiddenPaused = true
      progress = clamp01(startProgress)
      pauseWaapiAnimations()
      return
    }
    const tracksWithTargets = compiled.tracks.filter(track => targets.has(track.target) && !failedTrackReasons.has(track.id))
    if (tracksWithTargets.length === 0 && playLoop) {
      progress = clamp01(startProgress)
      playToken++
      return
    }
    const canLoopOnCompositor = playLoop && playFrom === 0 && playTo === 1 && !audioReactive && mode !== 'base' && mode !== 'none'
    ensureWaapiBindings(canLoopOnCompositor)
    if (canLoopOnCompositor && tracksWithTargets.length > 0) {
      progress = clamp01(startProgress)
      const initialTimeMs = progress * durationMs
      for (const track of tracksWithTargets) {
        const binding = waapiBindings.get(track.id)
        if (!binding || binding.iterations !== Number.POSITIVE_INFINITY) continue
        if (typeof binding.animation.play !== 'function') {
          fallbackWaapiToBase(track.id)
          continue
        }
        try {
          binding.animation.currentTime = initialTimeMs
          binding.animation.playbackRate = playRate
          binding.animation.play()
          binding.compositorRunning = true
          compositorTrackIds.add(track.id)
        } catch {
          fallbackWaapiToBase(track.id)
        }
      }
      const hasMainThreadTracks = tracksWithTargets.some(track => !compositorTrackIds.has(track.id))
      if (!hasMainThreadTracks && compositorTrackIds.size > 0) {
        playToken++
        return
      }
      for (const binding of waapiBindings.values()) {
        if (binding.compositorRunning) continue
        try {
          binding.animation.pause?.()
        } catch {
          // Fall through to progress-driven rendering.
        }
      }
      startSchedulerPlayback(progress)
      return
    }
    const canRunWaapiOnly = !playLoop && playTo === 1 && waapiBindings.size > 0 && tracksWithTargets.length > 0 && tracksWithTargets.every(track => waapiBindings.has(track.id))
    if (canRunWaapiOnly) {
      if (startWaapiPlayback(startProgress)) return
    }
    for (const binding of waapiBindings.values()) {
      try {
        binding.animation.pause?.()
      } catch {
        // Fall through to progress-driven rendering.
      }
    }
    startSchedulerPlayback(startProgress)
  }

  const executor: VisualEffectExecutor = {
    compiled,
    ownerId,
    get released() {
      return released
    },
    get state() {
      return state
    },
    seek(progressValue, seekOptions) {
      if (released) return lastSample ?? sampleCompiledEffect(compiled, clamp01(progressValue), {state})
      if (pendingProgress) cancelPendingInput()
      hiddenPaused = false
      if (playing) {
        playing = false
        stopSchedulerLoop()
        stopCompositorLoop()
        playToken++
      }
      progress = clamp01(progressValue)
      lastSeekOptions = seekOptions
      return renderAt(progress, seekOptions)
    },
    pushProgress(progressValue, seekOptions) {
      if (released) return
      pendingProgress = {progress: progressValue, options: seekOptions}
      scheduler.coalesce(coalesceKey, () => {
        if (released) return
        const pending = pendingProgress
        pendingProgress = undefined
        if (!pending) return
        executor.seek(pending.progress, pending.options)
      })
    },
    play(playOptions = {}) {
      if (released) return
      const nextDuration = playOptions.durationMs === undefined ? durationMs : playOptions.durationMs
      if (typeof nextDuration !== 'number' || !Number.isFinite(nextDuration) || nextDuration <= 0) {
        report(new VisualRuntimeError('invalid_document', 'Playback duration must be a positive finite number'))
        return
      }
      const from = clamp01(playOptions.from ?? (progress >= 1 ? 0 : progress))
      const to = clamp01(playOptions.to ?? 1)
      const rate = playOptions.rate ?? 1
      if (!Number.isFinite(rate) || rate <= 0) {
        report(new VisualRuntimeError('invalid_document', 'Playback rate must be a positive finite number'))
        return
      }
      if (to < from) {
        report(new VisualRuntimeError('invalid_document', 'Playback range is reversed'))
        return
      }
      const loop = playOptions.loop === true
      if (nextDuration !== durationMs || waapiBindings.size > 0) {
        clearWaapiBindings()
        durationMs = nextDuration
      }
      lastSeekOptions = undefined
      startPlayback(from, {durationMs: nextDuration, from, to, loop, rate})
    },
    pause() {
      if (released) return
      hiddenPaused = false
      if (!playing) return
      progress = readCurrentProgress()
      playing = false
      paused = true
      stopSchedulerLoop()
      stopCompositorLoop()
      pauseWaapiAnimations()
      playToken++
      renderAt(progress, undefined, {preserveIterations: true})
    },
    resume() {
      if (released || !paused || !pendingPlayConfig) return
      const config = pendingPlayConfig
      paused = false
      hiddenPaused = false
      startPlayback(progress, config)
    },
    repaint() {
      if (released) return
      renderAt(progress, lastSeekOptions)
    },
    dispatch(event) {
      if (released || !compiled.states) return undefined
      const machine = compiled.states
      for (const transition of machine.transitions) {
        if (transition.from !== state || transition.on !== event) continue
        state = transition.to
        try {
          options.onStateChange?.(state, event)
        } catch (error) {
          report(new VisualRuntimeError('internal', error instanceof Error ? error.message : 'State callback failed'))
        }
        break
      }
      return state
    },
    sampleAt(progressValue, seekOptions) {
      return sampleCompiledEffect(compiled, clamp01(progressValue), {
        state: seekOptions?.state ?? state,
        inputs: seekOptions?.inputs,
        itemIndex: seekOptions?.itemIndex,
        durationMs
      })
    },
    setReducedMotion(value) {
      if (released) return
      const next = Boolean(value)
      if (next === reducedMotion) return
      const wasPlaying = playing
      reducedMotion = next
      if (!next) return
      playing = false
      hiddenPaused = false
      stopSchedulerLoop()
      clearWaapiBindings()
      releaseAllLeases()
      if (wasPlaying) {
        progress = playTo
        renderAt(progress)
        completePlayback()
      } else {
        renderAt(progress)
      }
    },
    bindTarget(target, binding) {
      if (released) return
      const wasPlaying = playing
      const currentProgress = wasPlaying ? readCurrentProgress() : progress
      for (const [key, holder] of [...leases.entries()]) {
        if (holder.target !== target) continue
        try {
          holder.lease.release({restore: true})
        } catch {
          // Detached targets still release their registry ownership.
        }
        leases.delete(key)
      }
      for (const [trackId, bindingEntry] of [...waapiBindings.entries()]) {
        if (bindingEntry.track.target !== target) continue
        cancelWaapiBinding(bindingEntry)
        waapiBindings.delete(trackId)
        compositorTrackIds.delete(trackId)
      }
      for (const key of [...failedGroups]) if (key.startsWith(`${target}\u0000`)) failedGroups.delete(key)
      for (const track of compiled.tracks) {
        if (track.target === target) failedTrackReasons.delete(track.id)
      }
      if (binding) targets.set(target, binding)
      else targets.delete(target)
      recomputeGroupTrackCounts()
      if (wasPlaying && pendingPlayConfig) {
        progress = currentProgress
        startPlayback(currentProgress, pendingPlayConfig)
      }
    },
    release(releaseOptions) {
      if (released) return
      cancelPendingInput()
      lastSeekOptions = undefined
      playing = false
      paused = false
      hiddenPaused = false
      trayHidden = false
      stopSchedulerLoop()
      playToken++
      clearWaapiBindings()
      releaseAllLeases(releaseOptions?.restore !== false)
      failedTrackReasons.clear()
      failedGroups.clear()
      targets.clear()
      mediaUnsubscribe?.()
      mediaUnsubscribe = undefined
      lifecycleUnsubscribe?.()
      lifecycleUnsubscribe = undefined
      released = true
    },
    stats(): VisualExecutorStats {
      return Object.freeze({
        frames,
        samples,
        applications,
        waapiAnimations: waapiBindings.size,
        compositorLoopTracks: compositorTrackIds.size,
        waapiFallbacks,
        activeLeases: leases.size,
        errors: errorCount,
        lastSampleMs,
        peakSampleMs,
        progress: readCurrentProgress(),
        playing,
        paused,
        released,
        reducedMotion,
        mode,
        scheduler: scheduler.getStats(),
        ...(lastError ? {lastError: Object.freeze({code: lastError.code, message: lastError.message})} : {})
      })
    }
  }

  const pauseForHostHide = () => {
    if (released || !playing) return
    executor.pause()
    hiddenPaused = true
  }

  const resumeFromHostHide = () => {
    if (released || !hiddenPaused || isHostHidden()) return
    hiddenPaused = false
    if (paused) executor.resume()
  }

  const cleanups: (() => void)[] = []
  if (hostDocument && typeof hostDocument.addEventListener === 'function') {
    const onVisibility = () => {
      if (hostDocument.visibilityState === 'hidden') pauseForHostHide()
      else {
        trayHidden = false
        resumeFromHostHide()
      }
    }
    try {
      hostDocument.addEventListener('visibilitychange', onVisibility)
      cleanups.push(() => hostDocument.removeEventListener?.('visibilitychange', onVisibility))
    } catch {
      // Non-DOM test scopes may omit document visibility listeners.
    }
  }
  if (hostWindow && typeof hostWindow.addEventListener === 'function') {
    const onTrayHide: EventListener = () => {
      trayHidden = true
      pauseForHostHide()
    }
    const onTrayWake: EventListener = () => {
      trayHidden = false
      resumeFromHostHide()
    }
    try {
      hostWindow.addEventListener('bm-main-tray', onTrayHide)
      hostWindow.addEventListener('pagehide', onTrayHide)
      hostWindow.addEventListener('bm-main-recall', onTrayWake)
      hostWindow.addEventListener('pageshow', onTrayWake)
      cleanups.push(() => {
        hostWindow.removeEventListener?.('bm-main-tray', onTrayHide)
        hostWindow.removeEventListener?.('pagehide', onTrayHide)
        hostWindow.removeEventListener?.('bm-main-recall', onTrayWake)
        hostWindow.removeEventListener?.('pageshow', onTrayWake)
      })
    } catch {
      // Ignore synthetic scopes that reject window event registration.
    }
  }
  if (cleanups.length > 0) {
    lifecycleUnsubscribe = () => {
      for (const cleanup of cleanups) {
        try {
          cleanup()
        } catch {
          // Cleanup errors must not leak on executor teardown.
        }
      }
    }
  }

  if (options.reducedMotion === undefined) {
    const media = mediaQuery(scope)
    if (media) {
      const listener = (event: {matches: boolean}) => executor.setReducedMotion(Boolean(event.matches))
      try {
        if (typeof media.addEventListener === 'function') {
          media.addEventListener('change', listener)
          mediaUnsubscribe = () => media.removeEventListener?.('change', listener)
        } else if (typeof media.addListener === 'function') {
          media.addListener(listener)
          mediaUnsubscribe = () => media.removeListener?.(listener)
        }
      } catch {
        mediaUnsubscribe = undefined
      }
    }
  }

  return executor
}
