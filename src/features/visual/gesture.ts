/* eslint-disable sonarjs/cognitive-complexity, sonarjs/no-nested-conditional -- Pointer arbitration normalizes rotation deadzones, drag thresholds and tapping in bounded steps. */
import {VisualRuntimeError, type VisualSchedulerScope} from './motion'
import {validateVisualAction, visualActionSpec, type CompiledGesture, type CompiledGestureBinding, type CompiledGestureMapping, type VisualActionParameter, type VisualManifestLike} from './compiler'
import {VisualFrameScheduler, getSharedVisualScheduler, type VisualSchedulerStats} from './sampler'

export type VisualActionValue = string | number | boolean

export type VisualActionRejectionReason = 'unknown_action' | 'unsupported_capability' | 'permission_denied' | 'invalid_value' | 'stale_session' | 'revoked' | 'sink_error' | 'no_sink'

export type VisualActionDispatchResult = {readonly accepted: true; readonly action: string; readonly value?: VisualActionValue} | {readonly accepted: false; readonly action: string; readonly reason: VisualActionRejectionReason; readonly message: string}

export type LocalActionSink = (action: string, value?: VisualActionValue) => void

export interface VisualLocalActionGatewayOptions {
  readonly manifest?: VisualManifestLike
  readonly platforms?: readonly string[]
  readonly dispatch: LocalActionSink
  readonly isTrusted?: () => boolean
  readonly session?: () => string | number | undefined
  readonly onRejected?: (result: Extract<VisualActionDispatchResult, {accepted: false}>) => void
}

export interface VisualLocalActionGateway {
  readonly revoked: boolean
  dispatch(action: string, value?: unknown): VisualActionDispatchResult
  bindSession?(): void
  revoke(): void
  stats(): {readonly dispatched: number; readonly rejected: number; readonly revoked: boolean}
}

function safeCall<T>(callback: () => T, fallback: T): T {
  try {
    return callback()
  } catch {
    return fallback
  }
}

export function createLocalActionGateway(options: VisualLocalActionGatewayOptions): VisualLocalActionGateway {
  if (typeof options.dispatch !== 'function') throw new VisualRuntimeError('invalid_gesture', 'Local action sink must be a function')
  let boundSession = options.session ? safeCall(options.session, undefined) : undefined
  let revoked = false
  let dispatched = 0
  let rejected = 0

  const reject = (action: string, reason: VisualActionRejectionReason, message: string): VisualActionDispatchResult => {
    rejected++
    const result = Object.freeze({accepted: false as const, action, reason, message})
    try {
      options.onRejected?.(result)
    } catch {
      // Rejection reporting is diagnostic only.
    }
    return result
  }

  return {
    get revoked() {
      return revoked
    },
    dispatch(action, value) {
      if (revoked) return reject(action, 'revoked', 'Visual action gateway has been revoked')
      if (options.isTrusted && !safeCall(options.isTrusted, false)) return reject(action, 'stale_session', 'Visual action source is no longer trusted')
      if (options.session && safeCall(options.session, undefined) !== boundSession) return reject(action, 'stale_session', 'Visual action session has changed')
      const validation = validateVisualAction(action, value, {manifest: options.manifest, platforms: options.platforms})
      if (!validation.ok) return reject(action, validation.reason, validation.message)
      try {
        options.dispatch(validation.action, validation.value)
      } catch (error) {
        return reject(action, 'sink_error', error instanceof Error ? error.message : 'Visual action sink failed')
      }
      dispatched++
      return Object.freeze({accepted: true, action: validation.action, ...(validation.value === undefined ? {} : {value: validation.value})})
    },
    bindSession() {
      boundSession = options.session ? safeCall(options.session, undefined) : undefined
    },
    revoke() {
      revoked = true
    },
    stats() {
      return Object.freeze({dispatched, rejected, revoked})
    }
  }
}

export type VisualGesturePointer = {
  readonly x?: number
  readonly y?: number
  readonly angle?: number
  readonly distance?: number
  readonly progress?: number
  readonly radial?: number
  readonly value?: number
  readonly time?: number
}

export type VisualGesturePhase = 'idle' | 'pending' | 'active' | 'ended' | 'cancelled' | 'destroyed'

export type VisualGestureDispatchRecord = {
  readonly event: string
  readonly action: string
  readonly value?: VisualActionValue
  readonly accepted: boolean
  readonly reason?: string
  readonly source: 'pointer' | 'keyboard'
}

export interface VisualGestureRuntimeOptions {
  readonly gesture: CompiledGesture
  readonly manifest?: VisualManifestLike
  readonly platforms?: readonly string[]
  readonly dispatch?: LocalActionSink
  readonly gateway?: VisualLocalActionGateway
  readonly scheduler?: VisualFrameScheduler
  readonly scope?: VisualSchedulerScope
  readonly center?: {readonly x: number; readonly y: number}
  readonly radius?: number
  readonly range?: number
  readonly initialAngle?: number
  readonly initialValue?: number
  readonly isTrusted?: () => boolean
  readonly session?: () => string | number | undefined
  readonly now?: () => number
  readonly thresholdPx?: number
  readonly deadzone?: number
  readonly coalesceContinuous?: boolean
  readonly onEvent?: (record: VisualGestureDispatchRecord) => void
}

export interface VisualGestureRuntimeStats {
  readonly phase: VisualGesturePhase
  readonly active: boolean
  readonly angle: number
  readonly delta: number
  readonly distance: number
  readonly progress: number
  readonly value: number
  readonly velocity: number
  readonly inDeadzone: boolean
  readonly pending: number
  readonly dispatched: number
  readonly rejected: number
  readonly scheduler: VisualSchedulerStats
}

export interface VisualGestureRuntime {
  readonly gesture: CompiledGesture
  readonly phase: VisualGesturePhase
  readonly active: boolean
  readonly angle: number
  readonly delta: number
  readonly distance: number
  readonly progress: number
  readonly value: number
  readonly velocity: number
  begin(pointer?: VisualGesturePointer): void
  move(pointer: VisualGesturePointer): void
  end(pointer?: VisualGesturePointer): void
  cancel(reason?: string): void
  step(direction: -1 | 1, times?: number): VisualActionDispatchResult | undefined
  flush(): void
  destroy(revoke?: boolean): void
  stats(): VisualGestureRuntimeStats
}

type Snapshot = {
  readonly angle: number
  readonly delta: number
  readonly distance: number
  readonly progress: number
  readonly value: number
  readonly velocity: number
  readonly step: number
}

type PointerReading = {
  readonly x?: number
  readonly y?: number
  readonly angle?: number
  readonly radial?: number
  readonly distance?: number
  readonly progress?: number
  readonly value?: number
  readonly time: number
}

function clampNumber(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value
}

function clamp01(value: number): number {
  return clampNumber(value, 0, 1)
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export function normalizeAngleDelta(fromDeg: number, toDeg: number): number {
  if (!Number.isFinite(fromDeg) || !Number.isFinite(toDeg)) return 0
  const delta = ((((toDeg - fromDeg + 540) % 360) + 360) % 360) - 180
  return Object.is(delta, -0) ? 0 : delta
}

function roundStep(value: number, step: number): number {
  if (!Number.isFinite(step) || step <= 0) return Number(value.toPrecision(12))
  const rounded = Math.round(value / step) * step
  const clean = Number(rounded.toPrecision(12))
  return Object.is(clean, -0) ? 0 : clean
}

function readPointer(pointer: VisualGesturePointer | undefined, now: () => number, center: {readonly x: number; readonly y: number}): PointerReading {
  const value = pointer ?? {}
  const x = finite(value.x) ? value.x : undefined
  const y = finite(value.y) ? value.y : undefined
  let angle = finite(value.angle) ? value.angle : undefined
  if (angle === undefined && x !== undefined && y !== undefined) angle = (Math.atan2(y - center.y, x - center.x) * 180) / Math.PI
  return {
    ...(x === undefined ? {} : {x}),
    ...(y === undefined ? {} : {y}),
    ...(angle === undefined ? {} : {angle}),
    ...(finite(value.radial) ? {radial: value.radial} : {}),
    ...(finite(value.distance) ? {distance: value.distance} : {}),
    ...(finite(value.progress) ? {progress: value.progress} : {}),
    ...(finite(value.value) ? {value: value.value} : {}),
    time: finite(value.time) ? value.time : safeCall(now, 0)
  }
}

function mapBindingValue(binding: CompiledGestureBinding, snapshot: Snapshot): {readonly skip: true} | {readonly skip: false; readonly value?: VisualActionValue} {
  const mapping: CompiledGestureMapping | undefined = binding.mapping
  if (!mapping) {
    if (binding.value === undefined) return {skip: false, value: undefined}
    return {skip: false, value: binding.value}
  }
  let raw: number
  switch (mapping.input) {
    case 'angle':
      raw = snapshot.angle
      break
    case 'distance':
      raw = snapshot.distance
      break
    case 'progress':
      raw = snapshot.progress
      break
    case 'delta':
      raw = snapshot.delta
      break
    case 'velocity':
      raw = snapshot.velocity
      break
    case 'value':
      raw = snapshot.value
      break
    case 'step':
      raw = snapshot.step
      break
    default:
      raw = 0
  }
  if ((mapping.input === 'delta' || mapping.input === 'velocity') && mapping.deadzone > 0) {
    const threshold = mapping.deadzone * Math.max(Math.abs(mapping.inMin), Math.abs(mapping.inMax))
    if (Math.abs(raw) <= threshold) return {skip: true}
  }
  const span = mapping.inMax - mapping.inMin
  if (span <= 0) return {skip: true}
  let ratio = (raw - mapping.inMin) / span
  if (mapping.clamp) ratio = clamp01(ratio)
  let output = mapping.outMin + ratio * (mapping.outMax - mapping.outMin)
  if (mapping.step !== undefined) output = roundStep(output, mapping.step)
  if (!Number.isFinite(output)) return {skip: true}
  output = Object.is(output, -0) ? 0 : output
  return {skip: false, value: output}
}

let nextRuntimeId = 1

export function createVisualGestureRuntime(gesture: CompiledGesture, options: VisualGestureRuntimeOptions): VisualGestureRuntime {
  const runtimeId = nextRuntimeId++
  const scope = options.scope ?? (typeof window !== 'undefined' ? (window as unknown as VisualSchedulerScope) : (globalThis as unknown as VisualSchedulerScope))
  const scheduler = options.scheduler ?? getSharedVisualScheduler(scope)
  const now = options.now ?? (() => scheduler.now())
  const center = options.center ?? {x: 0, y: 0}
  const radiusOption = options.radius
  const radius = finite(radiusOption) && radiusOption > 0 ? radiusOption : undefined
  const rangeOption = options.range
  const range = finite(rangeOption) && rangeOption > 0 ? rangeOption : 1
  const initialAngle = finite(options.initialAngle) ? options.initialAngle : 0
  const initialValue = finite(options.initialValue) ? options.initialValue : 0
  const deadzoneRatio = options.deadzone === undefined ? gesture.deadzone : clampNumber(options.deadzone, 0, 0.5)
  const thresholdPx = options.thresholdPx === undefined ? gesture.thresholdPx : Math.max(0, options.thresholdPx)
  const coalesceContinuous = options.coalesceContinuous !== false
  const ownedGateway = !options.gateway
  const gateway =
    options.gateway ??
    createLocalActionGateway({
      manifest: options.manifest,
      platforms: options.platforms ?? options.manifest?.platforms,
      dispatch: options.dispatch as LocalActionSink,
      isTrusted: options.isTrusted,
      session: options.session
    })

  const bindingsByEvent = new Map<string, {binding: CompiledGestureBinding; index: number}[]>()
  gesture.bindings.forEach((binding, index) => {
    const list = bindingsByEvent.get(binding.event) ?? []
    list.push({binding, index})
    bindingsByEvent.set(binding.event, list)
  })

  let phase: VisualGesturePhase = 'idle'
  let active = false
  let destroyed = false
  let suppressed = false
  let inDeadzone = false
  let angle = initialAngle
  let delta = 0
  let distance = 0
  let progress = 0
  let value = initialValue
  let velocity = 0
  let step = 0
  let travel = 0
  let maxMovement = 0
  let lastTime = 0
  let lastAngle = initialAngle
  let lastX = 0
  let lastY = 0
  let lastRawDistance = 0
  let originX = 0
  let originY = 0
  let originAngle = initialAngle
  let originRawDistance = 0
  let originProgress = 0
  let hasPosition = false
  let lastKeyboardValue: number | undefined = options.initialValue
  let dispatched = 0
  let rejected = 0
  const pending = new Map<number, {binding: CompiledGestureBinding; value?: VisualActionValue}>()
  const scheduledKeys = new Set<string>()
  const schedulerKey = (index: number) => `${runtimeId}:${gesture.id}:${index}`

  const trusted = (): boolean => {
    if (destroyed) return false
    if (options.isTrusted && !safeCall(options.isTrusted, false)) return false
    return true
  }

  const snapshot = (): Snapshot => ({angle, delta, distance, progress, value, velocity, step})

  const record = (entry: VisualGestureDispatchRecord) => {
    if (entry.accepted) dispatched++
    else rejected++
    try {
      options.onEvent?.(entry)
    } catch {
      // Guest event listeners must not escape into pointer handling.
    }
  }

  const dispatchNow = (binding: CompiledGestureBinding, actionValue: VisualActionValue | undefined, event: string, source: 'pointer' | 'keyboard') => {
    if (!trusted() || gateway.revoked) return
    const result = gateway.dispatch(binding.action, actionValue)
    record({
      event,
      action: binding.action,
      ...(result.accepted && result.value !== undefined ? {value: result.value} : actionValue !== undefined ? {value: actionValue} : {}),
      accepted: result.accepted,
      ...(result.accepted ? {} : {reason: result.reason}),
      source
    })
  }

  const clearPending = () => {
    for (const key of scheduledKeys) scheduler.cancelCoalesced(key)
    scheduledKeys.clear()
    pending.clear()
  }

  const flushPendingOne = (index: number) => {
    const key = schedulerKey(index)
    scheduledKeys.delete(key)
    scheduler.cancelCoalesced(key)
    const entry = pending.get(index)
    if (!entry) return
    pending.delete(index)
    if (!trusted() || phase === 'cancelled' || phase === 'destroyed') return
    dispatchNow(entry.binding, entry.value, 'update', 'pointer')
  }

  const flushAllPending = () => {
    for (const index of [...pending.keys()]) flushPendingOne(index)
    clearPending()
  }

  const emitEvent = (event: string, source: 'pointer' | 'keyboard' = 'pointer') => {
    if (!trusted()) return
    const list = bindingsByEvent.get(event)
    if (!list || list.length === 0) return
    const current = snapshot()
    for (const {binding, index} of list) {
      const mapped = mapBindingValue(binding, current)
      if (mapped.skip) continue
      if (event === 'update' && coalesceContinuous && binding.mapping) {
        pending.set(index, {binding, value: mapped.value})
        const key = schedulerKey(index)
        scheduledKeys.add(key)
        scheduler.coalesce(key, () => {
          if (destroyed || phase === 'cancelled') {
            pending.delete(index)
            scheduledKeys.delete(key)
            return
          }
          flushPendingOne(index)
        })
      } else {
        dispatchNow(binding, mapped.value, event, source)
      }
    }
  }

  const resetForGesture = () => {
    active = false
    suppressed = false
    inDeadzone = false
    angle = initialAngle
    delta = 0
    distance = 0
    progress = 0
    value = initialValue
    velocity = 0
    step = 0
    travel = 0
    maxMovement = 0
    lastTime = 0
    lastAngle = initialAngle
    lastX = 0
    lastY = 0
    lastRawDistance = 0
    hasPosition = false
  }

  const updateFromPointer = (reading: PointerReading, final: boolean) => {
    const dt = lastTime > 0 ? Math.max(0, reading.time - lastTime) : 0
    lastTime = reading.time
    if (gesture.kind === 'tap' || gesture.kind === 'press') {
      if (reading.x !== undefined && reading.y !== undefined) {
        if (hasPosition) maxMovement = Math.max(maxMovement, Math.hypot(reading.x - lastX, reading.y - lastY))
        else if (!final) {
          originX = reading.x
          originY = reading.y
          lastX = reading.x
          lastY = reading.y
          hasPosition = true
        }
        if (hasPosition) maxMovement = Math.max(maxMovement, Math.hypot(reading.x - originX, reading.y - originY))
      } else if (reading.distance !== undefined) {
        maxMovement = Math.max(maxMovement, Math.abs(reading.distance))
      } else if (reading.angle !== undefined) {
        maxMovement = Math.max(maxMovement, Math.abs(normalizeAngleDelta(originAngle, reading.angle)))
      } else if (reading.progress !== undefined) {
        maxMovement = Math.max(maxMovement, Math.abs(reading.progress) * 100)
      }
      if (maxMovement > thresholdPx) suppressed = true
      if (!final && hasPosition) {
        lastX = reading.x ?? lastX
        lastY = reading.y ?? lastY
      }
      return
    }
    if (gesture.kind === 'rotation' || gesture.axis === 'angle') {
      if (reading.angle === undefined) return
      let radial = reading.radial
      if (radial === undefined && reading.x !== undefined && reading.y !== undefined && radius) {
        radial = Math.hypot(reading.x - center.x, reading.y - center.y) / radius
      }
      if (deadzoneRatio > 0 && radial !== undefined && radial < deadzoneRatio) {
        inDeadzone = true
        if (reading.x !== undefined && reading.y !== undefined) {
          lastX = reading.x
          lastY = reading.y
        }
        return
      }
      if (inDeadzone) {
        inDeadzone = false
        lastAngle = reading.angle
        delta = 0
        if (reading.x !== undefined && reading.y !== undefined) {
          lastX = reading.x
          lastY = reading.y
        }
        return
      }
      const angleDelta = normalizeAngleDelta(lastAngle, reading.angle)
      lastAngle = reading.angle
      delta = angleDelta
      angle += angleDelta
      velocity = dt > 0 ? angleDelta / dt : 0
      distance = angle * (Math.PI / 180) * (radius ?? 1)
      progress = reading.progress === undefined ? angle / 360 : reading.progress
      value = reading.value === undefined ? angle : reading.value
      if (reading.x !== undefined && reading.y !== undefined) {
        travel += Math.hypot(reading.x - lastX, reading.y - lastY)
        lastX = reading.x
        lastY = reading.y
        maxMovement = Math.max(maxMovement, travel)
      } else {
        maxMovement = Math.max(maxMovement, Math.abs(angle - initialAngle))
      }
      if (thresholdPx > 0 && maxMovement < thresholdPx) return
      active = true
      phase = 'active'
      if (gesture.continuous) emitEvent('update')
      return
    }
    let nextDistance = 0
    if (reading.distance !== undefined) nextDistance = reading.distance - originRawDistance
    else if (gesture.axis === 'y' ? reading.y !== undefined : reading.x !== undefined) {
      nextDistance = gesture.axis === 'y' ? (reading.y as number) - originY : (reading.x as number) - originX
      if (reading.x !== undefined && reading.y !== undefined) {
        travel += Math.hypot(reading.x - lastX, reading.y - lastY)
        lastX = reading.x
        lastY = reading.y
      } else {
        lastX = reading.x ?? lastX
        lastY = reading.y ?? lastY
      }
    }
    const nextProgress = reading.progress === undefined ? originProgress + nextDistance / range : reading.progress
    const nextValue = reading.value === undefined ? nextProgress : reading.value
    delta = nextDistance - lastRawDistance
    lastRawDistance = nextDistance
    distance = nextDistance
    progress = nextProgress
    value = nextValue
    velocity = dt > 0 ? delta / dt : 0
    maxMovement = Math.max(maxMovement, Math.abs(distance))
    if (thresholdPx > 0 && maxMovement < thresholdPx) return
    active = true
    phase = 'active'
    if (gesture.continuous) emitEvent('update')
  }

  const cancelInternal = (silent: boolean) => {
    if (destroyed || phase === 'destroyed') return
    clearPending()
    const wasActive = phase === 'pending' || phase === 'active'
    phase = 'cancelled'
    active = false
    suppressed = true
    delta = 0
    velocity = 0
    if (wasActive && !silent && trusted()) emitEvent('cancel')
  }

  const runtime: VisualGestureRuntime = {
    get gesture() {
      return gesture
    },
    get phase() {
      return phase
    },
    get active() {
      return active
    },
    get angle() {
      return angle
    },
    get delta() {
      return delta
    },
    get distance() {
      return distance
    },
    get progress() {
      return progress
    },
    get value() {
      return value
    },
    get velocity() {
      return velocity
    },
    begin(pointer) {
      if (destroyed) return
      clearPending()
      resetForGesture()
      if (!trusted()) {
        phase = 'cancelled'
        suppressed = true
        return
      }
      phase = 'pending'
      const reading = readPointer(pointer, now, center)
      const readingAngle = reading.angle ?? initialAngle
      originX = reading.x ?? 0
      originY = reading.y ?? 0
      originAngle = readingAngle
      originRawDistance = reading.distance ?? 0
      originProgress = reading.progress ?? 0
      lastX = originX
      lastY = originY
      hasPosition = reading.x !== undefined && reading.y !== undefined
      lastAngle = readingAngle
      lastRawDistance = originRawDistance
      lastTime = reading.time
      angle = initialAngle
      value = reading.value ?? initialValue
      progress = reading.progress ?? 0
      distance = 0
      delta = 0
      emitEvent('start')
    },
    move(pointer) {
      if (destroyed || phase === 'ended' || phase === 'cancelled' || phase === 'idle') return
      if (!trusted()) {
        cancelInternal(true)
        return
      }
      const reading = readPointer(pointer, now, center)
      updateFromPointer(reading, false)
    },
    end(pointer) {
      if (destroyed || phase === 'ended' || phase === 'cancelled' || phase === 'idle') return
      if (!trusted()) {
        cancelInternal(true)
        return
      }
      if (pointer && !suppressed) updateFromPointer(readPointer(pointer, now, center), true)
      if (!trusted()) {
        cancelInternal(true)
        return
      }
      if (suppressed && !active) {
        clearPending()
        phase = 'ended'
        active = false
        return
      }
      if (active) {
        flushAllPending()
        emitEvent('end')
        phase = 'ended'
        active = false
        delta = 0
        velocity = 0
        return
      }
      const tapEvent = gesture.kind === 'press' ? 'press' : 'tap'
      if (bindingsByEvent.has(tapEvent)) emitEvent(tapEvent)
      else if (bindingsByEvent.has('press')) emitEvent('press')
      else if (bindingsByEvent.has('tap')) emitEvent('tap')
      phase = 'ended'
      active = false
      delta = 0
      velocity = 0
    },
    cancel() {
      cancelInternal(false)
    },
    step(direction, times = 1) {
      if (destroyed || !trusted() || (direction !== 1 && direction !== -1)) return undefined
      const list = gesture.bindings
      let chosen: CompiledGestureBinding | undefined
      for (const event of ['update', 'end']) {
        chosen = list.find(binding => binding.event === event && binding.parameter?.type === 'number')
        if (chosen) break
      }
      if (!chosen) chosen = list.find(binding => binding.parameter?.type === 'number')
      if (!chosen) return undefined
      const meta = visualActionSpec(chosen.action)?.param ?? chosen.parameter
      if (!meta || meta.type !== 'number') return undefined
      const parameter: Extract<VisualActionParameter, {type: 'number'}> = meta
      const stepSize = chosen.mapping?.step ?? parameter.step ?? (parameter.min !== undefined && parameter.max !== undefined ? (parameter.max - parameter.min) / 100 : 0.01)
      const safeStep = Number.isFinite(stepSize) && stepSize > 0 ? stepSize : 0.01
      const count = Math.max(1, Math.floor(Math.abs(times)) || 1)
      let low = parameter.min ?? -1e9
      let high = parameter.max ?? 1e9
      if (chosen.mapping?.clamp) {
        low = Math.max(low, Math.min(chosen.mapping.outMin, chosen.mapping.outMax))
        high = Math.min(high, Math.max(chosen.mapping.outMin, chosen.mapping.outMax))
      }
      if (lastKeyboardValue === undefined) {
        const start = chosen.mapping ? Math.min(chosen.mapping.outMin, chosen.mapping.outMax) : low
        lastKeyboardValue = clampNumber(start, low, high)
      }
      const previous = lastKeyboardValue
      let next = previous + direction * safeStep * count
      next = clampNumber(roundStep(next, safeStep), low, high)
      if (!Number.isFinite(next)) return undefined
      lastKeyboardValue = next
      const previousDelta = delta
      value = next
      progress = next
      delta = next - previous
      step = direction * safeStep * count
      velocity = 0
      angle = initialAngle
      distance = next
      const beforeDispatched = dispatched
      const beforeRejected = rejected
      dispatchNow(chosen, next, chosen.event, 'keyboard')
      delta = previousDelta
      if (dispatched === beforeDispatched && rejected === beforeRejected) return undefined
      return dispatched > beforeDispatched ? Object.freeze({accepted: true, action: chosen.action, value: next}) : Object.freeze({accepted: false, action: chosen.action, reason: 'invalid_value', message: 'Keyboard visual action was rejected'})
    },
    flush() {
      flushAllPending()
    },
    destroy(revoke = false) {
      if (destroyed) return
      clearPending()
      phase = 'destroyed'
      active = false
      suppressed = true
      destroyed = true
      if (ownedGateway || revoke) gateway.revoke()
    },
    stats(): VisualGestureRuntimeStats {
      return Object.freeze({
        phase,
        active,
        angle,
        delta,
        distance,
        progress,
        value,
        velocity,
        inDeadzone,
        pending: pending.size,
        dispatched,
        rejected,
        scheduler: scheduler.getStats()
      })
    }
  }

  // Ensure the dispatch callback is present before constructing an owned gateway.
  if (!options.gateway && typeof options.dispatch !== 'function') {
    throw new VisualRuntimeError('invalid_gesture', 'Gesture runtime requires a local dispatch sink or gateway')
  }

  return runtime
}
