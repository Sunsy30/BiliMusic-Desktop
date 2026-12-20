import type {CompiledGesture, CompiledGestureBinding, CompiledGestureMapping, CompiledWidget, VisualManifestLike} from '../visual/compiler'
import {createLocalActionGateway, createVisualGestureRuntime, type VisualActionDispatchResult, type VisualGesturePointer, type VisualGestureRuntime, type VisualLocalActionGateway} from '../visual/gesture'
import {getSharedVisualScheduler, type VisualFrameScheduler} from '../visual/sampler'
import type {VisualSchedulerScope} from '../visual/motion'
import {registerLocalVisualGesture, systemBackOwnsVisualInput, visualGestureArbiterStats} from '../motion/visualGestureArbiter'

export type VolumeGestureKind = 'dial' | 'bar'

export type VolumeGeometry = {
  readonly left?: number
  readonly top?: number
  readonly width?: number
  readonly height?: number
  readonly center?: {readonly x: number; readonly y: number}
  readonly radius?: number
}

export type VisualVolumeModelOptions = {
  readonly widget: CompiledWidget
  readonly manifest?: VisualManifestLike
  readonly platforms?: readonly string[]
  readonly getVolume: () => number
  readonly onVolume: (value: number) => void
  readonly onAction?: (action: string, value?: string | number | boolean) => void
  readonly onCancel?: (reason: string) => void
  readonly trust?: () => boolean
  readonly session?: () => string | number | undefined
  readonly onRejected?: (result: Extract<VisualActionDispatchResult, {accepted: false}>) => void
  readonly scheduler?: VisualFrameScheduler
  readonly scope?: VisualSchedulerScope
  readonly now?: () => number
  readonly dialGeometry?: () => VolumeGeometry | undefined
  readonly barGeometry?: () => VolumeGeometry | undefined
}

export type VisualVolumeModelStats = {
  readonly destroyed: boolean
  readonly revoked: boolean
  readonly active: VolumeGestureKind | undefined
  readonly preview: number | undefined
  readonly gateway: {readonly dispatched: number; readonly rejected: number; readonly revoked: boolean}
  readonly arbiter: ReturnType<typeof visualGestureArbiterStats>
  readonly runtime?: ReturnType<VisualGestureRuntime['stats']>
}

export type VisualVolumeModel = {
  readonly kind: 'volume'
  readonly widget: CompiledWidget
  readonly dial?: CompiledGesture
  readonly bar?: CompiledGesture
  readonly gateway: VisualLocalActionGateway
  readonly active: VolumeGestureKind | undefined
  readonly preview: number | undefined
  begin(kind: VolumeGestureKind, pointer?: VisualGesturePointer): boolean
  move(kind: VolumeGestureKind, pointer: VisualGesturePointer): number | undefined
  end(kind: VolumeGestureKind, pointer?: VisualGesturePointer): number | undefined
  cancel(kind?: VolumeGestureKind, reason?: string): void
  step(kind: VolumeGestureKind, direction: -1 | 1, times?: number): VisualActionDispatchResult | undefined
  flush(): void
  destroy(revoke?: boolean): void
  stats(): VisualVolumeModelStats
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min
  if (value > max) return max
  return value
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return clamp(value, 0, 1)
}

function roundStep(value: number, step: number | undefined): number {
  if (step === undefined || !Number.isFinite(step) || step <= 0) return Number(value.toPrecision(12))
  const rounded = Math.round(value / step) * step
  const clean = Number(rounded.toPrecision(12))
  return Object.is(clean, -0) ? 0 : clean
}

export function numericBindingForGesture(gesture: CompiledGesture, events: readonly string[]): CompiledGestureBinding | undefined {
  for (const event of events) {
    const binding = gesture.bindings.find(candidate => candidate.event === event && candidate.parameter?.type === 'number')
    if (binding) return binding
  }
  return undefined
}

export function mapGestureInput(mapping: CompiledGestureMapping, raw: number): number | undefined {
  const span = mapping.inMax - mapping.inMin
  if (!Number.isFinite(raw) || span <= 0) return undefined
  let ratio = (raw - mapping.inMin) / span
  if (mapping.clamp) ratio = clamp01(ratio)
  let output = mapping.outMin + ratio * (mapping.outMax - mapping.outMin)
  output = roundStep(output, mapping.step)
  if (!Number.isFinite(output)) return undefined
  return Object.is(output, -0) ? 0 : output
}

function rawForGestureInput(gesture: CompiledGesture, runtime: ReturnType<VisualGestureRuntime['stats']>): number {
  const rawInput = gesture.bindings.find(binding => binding.mapping)?.mapping?.input
  switch (rawInput) {
    case 'angle':
      return runtime.angle
    case 'distance':
      return runtime.distance
    case 'delta':
      return runtime.delta
    case 'velocity':
      return runtime.velocity
    case 'value':
      return runtime.value
    case 'progress':
    default:
      return runtime.progress
  }
}

export function previewValueForGesture(gesture: CompiledGesture, runtime: ReturnType<VisualGestureRuntime['stats']>): number | undefined {
  const binding = numericBindingForGesture(gesture, ['update', 'end'])
  const mapping = binding?.mapping
  if (!mapping) return undefined
  return mapGestureInput(mapping, rawForGestureInput(gesture, runtime))
}

export function findRatioGestures(widget: CompiledWidget, action = 'player.setVolume'): {readonly dial?: CompiledGesture; readonly bar?: CompiledGesture} {
  let dial: CompiledGesture | undefined
  let bar: CompiledGesture | undefined
  for (const gesture of widget.gestures) {
    if (!gesture.bindings.some(binding => binding.action === action && binding.parameter?.type === 'number')) continue
    if (gesture.kind === 'rotation' || gesture.axis === 'angle') dial ??= gesture
    else if (!bar) bar = gesture
  }
  return {...(dial ? {dial} : {}), ...(bar ? {bar} : {})}
}

export function createVisualVolumeModel({getVolume, onVolume, ...options}: VisualVolumeModelOptions) {
  return createRatioGestureModel({...options, action: 'player.setVolume', read: getVolume, commit: onVolume})
}

type RatioModelOptions = Omit<VisualVolumeModelOptions, 'getVolume' | 'onVolume'> & {
  readonly action: string
  readonly read: () => number
  readonly commit: (value: number) => void
}

export function createRatioGestureModel(options: RatioModelOptions): VisualVolumeModel {
  const scope = options.scope ?? (typeof window !== 'undefined' ? (window as unknown as VisualSchedulerScope) : (globalThis as unknown as VisualSchedulerScope))
  const scheduler = options.scheduler ?? getSharedVisualScheduler(scope)
  const now = options.now ?? (() => scheduler.now())
  const gestures = findRatioGestures(options.widget, options.action)
  let destroyed = false
  let active: VolumeGestureKind | undefined
  let activeRuntime: VisualGestureRuntime | undefined
  let preview: number | undefined
  let unregisterArbiter: (() => void) | undefined
  const gateway = createLocalActionGateway({
    manifest: options.manifest,
    platforms: options.platforms ?? options.manifest?.platforms,
    isTrusted: () => !destroyed && !systemBackOwnsVisualInput() && (options.trust?.() ?? true),
    session: options.session,
    onRejected: options.onRejected,
    dispatch: (action, value) => {
      if (action === options.action && typeof value === 'number') {
        options.commit(clamp01(value))
        return
      }
      options.onAction?.(action, value)
    }
  })

  const gestureFor = (kind: VolumeGestureKind): CompiledGesture | undefined => (kind === 'dial' ? gestures.dial : gestures.bar)

  const adaptPointer = (kind: VolumeGestureKind, pointer: VisualGesturePointer | undefined): VisualGesturePointer | undefined => {
    if (!pointer) return pointer
    if (kind !== 'bar' || pointer.progress !== undefined) return pointer
    const geometry = options.barGeometry?.()
    if (!geometry || !Number.isFinite(geometry.width) || (geometry.width ?? 0) <= 0 || pointer.x === undefined) return pointer
    const left = geometry.left ?? 0
    return {...pointer, progress: clamp01((pointer.x - left) / (geometry.width ?? 1))}
  }

  const runtimeFor = (kind: VolumeGestureKind, gesture: CompiledGesture): VisualGestureRuntime => {
    const ratio = clamp01(options.read())
    const dialGeometry = kind === 'dial' ? options.dialGeometry?.() : undefined
    const barGeometry = kind === 'bar' ? options.barGeometry?.() : undefined
    return createVisualGestureRuntime(gesture, {
      gesture,
      gateway,
      scheduler,
      scope,
      now,
      initialValue: ratio,
      initialAngle: ratio * 360 - 180,
      thresholdPx: gesture.thresholdPx,
      deadzone: gesture.deadzone,
      ...(kind === 'dial' && dialGeometry?.center ? {center: dialGeometry.center} : {}),
      ...(kind === 'dial' && dialGeometry?.radius !== undefined ? {radius: dialGeometry.radius} : {}),
      ...(kind === 'bar' && barGeometry?.width !== undefined ? {range: barGeometry.width} : {}),
      isTrusted: () => !destroyed && !systemBackOwnsVisualInput() && (options.trust?.() ?? true),
      session: options.session
    })
  }

  const detachActive = () => {
    activeRuntime = undefined
    active = undefined
    preview = undefined
    unregisterArbiter?.()
    unregisterArbiter = undefined
  }

  const cancel = (kind?: VolumeGestureKind, reason = 'cancel') => {
    if (!activeRuntime) return
    if (kind && kind !== active) return
    const runtime = activeRuntime
    activeRuntime = undefined
    active = undefined
    preview = undefined
    try {
      runtime.cancel(reason)
      options.onCancel?.(reason)
    } finally {
      runtime.destroy(false)
      unregisterArbiter?.()
      unregisterArbiter = undefined
    }
  }

  const model: VisualVolumeModel = {
    kind: 'volume',
    widget: options.widget,
    ...(gestures.dial ? {dial: gestures.dial} : {}),
    ...(gestures.bar ? {bar: gestures.bar} : {}),
    gateway,
    get active() {
      return active
    },
    get preview() {
      return preview
    },
    begin(kind, pointer) {
      if (destroyed || gateway.revoked || systemBackOwnsVisualInput() || !(options.trust?.() ?? true)) return false
      const gesture = gestureFor(kind)
      if (!gesture) return false
      if (activeRuntime) cancel(active, 'replaced')
      gateway.bindSession?.()
      const runtime = runtimeFor(kind, gesture)
      active = kind
      activeRuntime = runtime
      try {
        runtime.begin(adaptPointer(kind, pointer))
      } catch {
        detachActive()
        runtime.destroy(false)
        return false
      }
      unregisterArbiter = registerLocalVisualGesture(reason => {
        if (activeRuntime === runtime) cancel(kind, reason)
      })
      preview = previewValueForGesture(gesture, runtime.stats()) ?? clamp01(options.read())
      return true
    },
    move(kind, pointer) {
      if (destroyed || active !== kind || !activeRuntime) return undefined
      const gesture = gestureFor(kind)
      if (!gesture) return undefined
      activeRuntime.move(adaptPointer(kind, pointer) ?? {})
      preview = previewValueForGesture(gesture, activeRuntime.stats()) ?? preview
      return preview
    },
    end(kind, pointer) {
      if (destroyed || active !== kind || !activeRuntime) return undefined
      const gesture = gestureFor(kind)
      const runtime = activeRuntime
      if (!gesture) {
        detachActive()
        return undefined
      }
      const result = preview
      try {
        runtime.end(adaptPointer(kind, pointer))
      } finally {
        detachActive()
        runtime.destroy(false)
      }
      return result
    },
    cancel,
    step(kind, direction, times = 1) {
      if (destroyed || gateway.revoked || systemBackOwnsVisualInput() || !(options.trust?.() ?? true)) return undefined
      if (direction !== 1 && direction !== -1) return undefined
      const gesture = gestureFor(kind)
      if (!gesture) return undefined
      if (activeRuntime) cancel(active, 'keyboard')
      gateway.bindSession?.()
      const runtime = runtimeFor(kind, gesture)
      try {
        return runtime.step(direction, times)
      } finally {
        runtime.destroy(false)
      }
    },
    flush() {
      activeRuntime?.flush()
    },
    destroy(revoke = false) {
      if (destroyed) return
      cancel(undefined, 'destroy')
      destroyed = true
      if (revoke) gateway.revoke()
    },
    stats(): VisualVolumeModelStats {
      return Object.freeze({
        destroyed,
        revoked: gateway.revoked,
        active,
        preview,
        gateway: gateway.stats(),
        arbiter: visualGestureArbiterStats(),
        ...(activeRuntime ? {runtime: activeRuntime.stats()} : {})
      })
    }
  }
  return model
}
