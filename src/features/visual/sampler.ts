/* eslint-disable sonarjs/cognitive-complexity, sonarjs/no-nested-conditional, sonarjs/function-return-type -- Node values may be numbers or colors and the sampler evaluates the closed metadata graph synchronously. */
import {easingValue, formatVisualColor, mixVisualColor, tryParseVisualColor, type VisualSchedulerScope} from './motion'
import type {CompiledEffect, CompiledMask, CompiledNode, CompiledPath, CompiledTrack, VisualDriverName} from './compiler'

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return value < 0 ? 0 : value > 1 ? 1 : value
}

function finiteOrZero(value: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function round(value: number, precision = 4): number {
  if (!Number.isFinite(value)) return 0
  const factor = 10 ** precision
  return Math.round(value * factor) / factor
}

export function sampleCompiledTrack(track: CompiledTrack, progress: number, itemIndex = 0): number | string {
  const keys = track.keys
  if (keys.length === 0) return track.kind === 'color' ? 'rgba(0, 0, 0, 0)' : 0
  const base = finiteOrZero(progress)
  const shifted = base + track.offset + track.stagger * itemIndex
  const cycles = 1 + track.repeat
  let local: number
  if (shifted <= 0) local = 0
  else if (shifted >= 1) local = 1
  else local = (shifted * cycles) % 1
  let phase: number
  if (shifted <= 0) phase = track.direction === 'reverse' ? 1 : 0
  else if (shifted >= 1) phase = track.direction === 'reverse' ? 0 : track.direction === 'alternate' ? (cycles % 2 === 1 ? 1 : 0) : 1
  else if (track.direction === 'reverse') phase = 1 - local
  else if (track.direction === 'alternate') {
    const cycleIndex = Math.floor(shifted * cycles)
    phase = cycleIndex % 2 === 0 ? local : 1 - local
  } else phase = local
  phase = clamp01(phase)
  if (phase <= keys[0].time) return keys[0].value
  const last = keys[keys.length - 1]
  if (phase >= last.time) return last.value
  let index = 0
  while (index < keys.length - 2 && phase >= keys[index + 1].time) index++
  const from = keys[index]
  const to = keys[index + 1]
  if (track.mode === 'discrete') return from.value
  const span = to.time - from.time
  const unit = span <= 0 ? 1 : (phase - from.time) / span
  const eased = easingValue(track.easing, unit)
  if (track.kind === 'color') {
    const left = typeof from.value === 'string' ? from.value : formatVisualColor({r: 0, g: 0, b: 0, a: 1})
    const right = typeof to.value === 'string' ? to.value : left
    const leftColor = tryParseVisualColor(left)
    const rightColor = tryParseVisualColor(right)
    if (leftColor && rightColor) return formatVisualColor(mixVisualColor(leftColor, rightColor, eased))
    return to.value
  }
  const left = finiteOrZero(typeof from.value === 'number' ? from.value : 0)
  const right = finiteOrZero(typeof to.value === 'number' ? to.value : 0)
  return left + (right - left) * eased
}

function seededRandom(seed: number): number {
  let value = (seed + 0x6d2b79f5) >>> 0
  value = Math.imul(value ^ (value >>> 15), value | 1)
  value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
  return ((value ^ (value >>> 14)) >>> 0) / 4294967296
}

export type VisualNodeValue = number | string

function numeric(value: VisualNodeValue | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function lerp(left: number, right: number, t: number): number {
  return left + (right - left) * t
}

function mixNodeValue(left: VisualNodeValue | undefined, right: VisualNodeValue | undefined, progress: VisualNodeValue | undefined): VisualNodeValue {
  const t = numeric(progress)
  const leftColor = tryParseVisualColor(left)
  const rightColor = tryParseVisualColor(right)
  if (leftColor && rightColor) return formatVisualColor(mixVisualColor(leftColor, rightColor, t))
  return lerp(numeric(left), numeric(right), t)
}

function evaluateNode(op: CompiledNode['op'], node: CompiledNode, operands: readonly VisualNodeValue[]): VisualNodeValue {
  const first = operands[0]
  const second = operands[1]
  const third = operands[2]
  switch (op) {
    case 'const':
      return node.value ?? 0
    case 'seededRandom':
      return seededRandom(node.seed ?? 0)
    case 'clamp':
      return Math.max(node.min ?? 0, Math.min(node.max ?? 0, numeric(first)))
    case 'range': {
      const min = node.min ?? 0
      const max = node.max ?? 1
      const ratio = max === min ? 0 : clamp01((numeric(first) - min) / (max - min))
      return lerp(node.outMin ?? 0, node.outMax ?? 1, ratio)
    }
    case 'sin':
      return Math.sin(numeric(first))
    case 'cos':
      return Math.cos(numeric(first))
    case 'abs':
      return Math.abs(numeric(first))
    case 'floor':
      return Math.floor(numeric(first))
    case 'round':
      return Math.round(numeric(first))
    case 'add':
      return numeric(first) + numeric(second)
    case 'sub':
      return numeric(first) - numeric(second)
    case 'mul':
      return numeric(first) * numeric(second)
    case 'div': {
      const divisor = numeric(second)
      return divisor === 0 ? 0 : numeric(first) / divisor
    }
    case 'min':
      return Math.min(numeric(first), numeric(second))
    case 'max':
      return Math.max(numeric(first), numeric(second))
    case 'lerp':
      return lerp(numeric(first), numeric(second), numeric(third))
    case 'mixColor':
      return mixNodeValue(first, second, third)
    default:
      return 0
  }
}

export type VisualInputValues = Readonly<Record<string, number | string | undefined>>

function defaultDriverInput(driver: VisualDriverName, unit: string, progress: number, durationMs: number | undefined): number {
  if (unit === 'ms') return progress * (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 1000)
  return progress
}

export function evaluateCompiledNodes(compiled: CompiledEffect, progress: number, options: {readonly inputs?: VisualInputValues; readonly durationMs?: number} = {}): Record<string, number | string> {
  const values: VisualNodeValue[] = Array.from({length: compiled.nodes.length}, () => 0)
  const output: Record<string, number | string> = {}
  for (let index = 0; index < compiled.nodes.length; index++) {
    const node = compiled.nodes[index]
    let value: VisualNodeValue
    if (node.op === 'const') value = node.value ?? 0
    else if (node.op === 'param') {
      const declared = node.name === undefined ? undefined : compiled.params.get(node.name)
      const resolved = declared?.resolved
      value = typeof resolved === 'number' || typeof resolved === 'string' ? resolved : resolved === true ? 1 : 0
    } else if (node.op === 'input') {
      const name = node.name ?? ''
      const supplied = options.inputs && Object.hasOwn(options.inputs, name) ? options.inputs[name] : undefined
      if (supplied !== undefined) value = supplied
      else if (name === compiled.driver) value = defaultDriverInput(compiled.driver, compiled.driverUnit, finiteOrZero(progress), options.durationMs)
      else value = 0
    } else {
      const operands = node.inputs.map(input => values[input] ?? 0)
      value = evaluateNode(node.op, node, operands)
      if (typeof value === 'number' && !Number.isFinite(value)) value = 0
    }
    values[index] = value
    output[node.id] = value
  }
  return output
}

export type VisualEffectSample = {
  readonly progress: number
  readonly driverValue: number | string
  readonly values: Readonly<Record<string, Readonly<Record<string, number | string>>>>
  readonly nodes: Readonly<Record<string, number | string>>
  readonly state?: string
}

export function sampleCompiledEffect(
  compiled: CompiledEffect,
  progress: number,
  options: {
    readonly inputs?: VisualInputValues
    readonly itemIndex?: number
    readonly state?: string
    readonly durationMs?: number
    readonly skipTrackIds?: ReadonlySet<string>
  } = {}
): VisualEffectSample {
  const safeProgress = finiteOrZero(progress)
  const itemIndex = options.itemIndex ?? 0
  const skipTrackIds = options.skipTrackIds
  const values: Record<string, Record<string, number | string>> = {}
  for (const track of compiled.tracks) {
    if (skipTrackIds?.has(track.id)) continue
    const target = values[track.target] ?? (values[track.target] = {})
    target[track.property] = sampleCompiledTrack(track, safeProgress, itemIndex)
  }
  const nodes = evaluateCompiledNodes(compiled, safeProgress, {inputs: options.inputs, durationMs: options.durationMs})
  const state = options.state ?? compiled.states?.initial
  const supplied = options.inputs && Object.hasOwn(options.inputs, compiled.driver) ? options.inputs[compiled.driver] : undefined
  const driverValue = supplied ?? defaultDriverInput(compiled.driver, compiled.driverUnit, safeProgress, options.durationMs)
  return Object.freeze({
    progress: safeProgress,
    driverValue,
    values,
    nodes,
    ...(state === undefined ? {} : {state})
  })
}

export type VisualPathSample = {
  readonly x: number
  readonly y: number
  readonly angle: number
  readonly distance: number
}

export function sampleCompiledPath(path: CompiledPath, offset = 0): VisualPathSample {
  const points = path.points
  if (points.length === 0) return {x: 0, y: 0, angle: 0, distance: 0}
  if (points.length === 1 || path.length <= 0) return {x: points[0][0], y: points[0][1], angle: 0, distance: 0}
  const target = clamp01(offset) * path.length
  let walked = 0
  const segmentCount = path.closed ? points.length : points.length - 1
  for (let index = 0; index < segmentCount; index++) {
    const from = points[index]
    const to = points[(index + 1) % points.length]
    const dx = to[0] - from[0]
    const dy = to[1] - from[1]
    const segment = Math.hypot(dx, dy)
    if (segment <= 0) continue
    if (walked + segment >= target || index === segmentCount - 1) {
      const unit = Math.max(0, Math.min(1, (target - walked) / segment))
      const angle = (Math.atan2(dy, dx) * 180) / Math.PI
      return {x: from[0] + dx * unit, y: from[1] + dy * unit, angle, distance: walked + segment * unit}
    }
    walked += segment
  }
  const last = points[points.length - 1]
  return {x: last[0], y: last[1], angle: 0, distance: path.length}
}

export function compiledPathCss(path: CompiledPath): string {
  const points = path.points
  if (points.length === 0) return ''
  const parts = [`M ${round(points[0][0])} ${round(points[0][1])}`]
  for (let index = 1; index < points.length; index++) parts.push(`L ${round(points[index][0])} ${round(points[index][1])}`)
  if (path.closed) parts.push('Z')
  return parts.join(' ')
}

function gradientStopsCss(stops: readonly {readonly at: number; readonly color: string}[]): string {
  return stops.map(stop => `${round(stop.at * 100, 2)}% ${formatVisualColor(tryParseVisualColor(stop.color) ?? {r: 0, g: 0, b: 0, a: 1})}`).join(', ')
}

export function maskCss(mask: CompiledMask, paths: ReadonlyMap<string, CompiledPath>): {readonly clipPath?: string; readonly maskImage?: string} {
  if (mask.kind === 'rect') {
    const left = mask.x * 100
    const top = mask.y * 100
    const right = (1 - mask.x - mask.width) * 100
    const bottom = (1 - mask.y - mask.height) * 100
    return {clipPath: `inset(${round(top, 3)}% ${round(right, 3)}% ${round(bottom, 3)}% ${round(left, 3)}%)`}
  }
  if (mask.kind === 'ellipse') {
    const cx = (mask.x + mask.width / 2) * 100
    const cy = (mask.y + mask.height / 2) * 100
    const rx = (mask.width / 2) * 100
    const ry = (mask.height / 2) * 100
    return {clipPath: `ellipse(${round(rx, 3)}% ${round(ry, 3)}% at ${round(cx, 3)}% ${round(cy, 3)}%)`}
  }
  if (mask.kind === 'path') {
    const path = paths.get(mask.path)
    if (!path) return {}
    const data = compiledPathCss(path)
    return {clipPath: `path('${data}')`}
  }
  if (mask.kind === 'linear-gradient') {
    const dx = mask.to[0] - mask.from[0]
    const dy = mask.to[1] - mask.from[1]
    const angle = (Math.atan2(dx, -dy) * 180) / Math.PI
    return {maskImage: `linear-gradient(${round(angle, 2)}deg, ${gradientStopsCss(mask.stops)})`}
  }
  if (mask.kind === 'radial-gradient') {
    const cx = mask.center[0] * 100
    const cy = mask.center[1] * 100
    return {maskImage: `radial-gradient(circle at ${round(cx, 3)}% ${round(cy, 3)}%, ${gradientStopsCss(mask.stops)})`}
  }
  return {}
}

export type VisualFrameCallback = (now: number) => void
export type VisualSchedulerStats = {
  readonly frames: number
  readonly subscribers: number
  readonly autoFrameSubscribers: number
  readonly pendingCoalesced: number
  readonly scheduledFrame: boolean
  readonly coalescedRuns: number
  readonly subscriberErrors: number
  readonly lastFrameMs: number
  readonly peakFrameMs: number
  readonly disposed: boolean
}

type SubscriberEntry = {callback: VisualFrameCallback; autoFrame: boolean}

function defaultScope(): VisualSchedulerScope {
  if (typeof window !== 'undefined') return window as unknown as VisualSchedulerScope
  return globalThis as unknown as VisualSchedulerScope
}

function clockOf(scope: VisualSchedulerScope): () => number {
  if (typeof scope.now === 'function') return scope.now
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') return () => performance.now()
  return () => Date.now()
}

export class VisualFrameScheduler {
  private readonly scope: VisualSchedulerScope
  private readonly nowFn: () => number
  private readonly subscribers = new Map<number, SubscriberEntry>()
  private readonly coalesced = new Map<string, () => void>()
  private nextId = 1
  private frameHandle: unknown
  private frameKind: 'raf' | 'timeout' | undefined
  private disposed = false
  private frameCount = 0
  private coalescedRuns = 0
  private subscriberErrors = 0
  private lastFrameMs = 0
  private peakFrameMs = 0
  private readonly onError?: (error: unknown) => void

  constructor(scope?: VisualSchedulerScope, onError?: (error: unknown) => void) {
    this.scope = scope ?? defaultScope()
    this.nowFn = clockOf(this.scope)
    this.onError = onError
  }

  now(): number {
    return this.nowFn()
  }

  get disposedState(): boolean {
    return this.disposed
  }

  subscribe(callback: VisualFrameCallback, options: {autoFrame?: boolean} = {}): () => void {
    if (this.disposed) return () => {}
    const id = this.nextId++
    this.subscribers.set(id, {callback, autoFrame: options.autoFrame === true})
    if (options.autoFrame) this.requestFrame()
    return () => {
      this.subscribers.delete(id)
      if (!this.hasAutoFrameSubscriber() && this.coalesced.size === 0) this.cancelFrame()
    }
  }

  coalesce(key: string, callback: () => void): () => void {
    if (this.disposed) return () => {}
    this.coalesced.set(key, callback)
    this.requestFrame()
    return () => this.cancelCoalesced(key)
  }

  cancelCoalesced(key: string): void {
    this.coalesced.delete(key)
    if (!this.hasAutoFrameSubscriber() && this.coalesced.size === 0) this.cancelFrame()
  }

  private hasAutoFrameSubscriber(): boolean {
    for (const entry of this.subscribers.values()) if (entry.autoFrame) return true
    return false
  }

  requestFrame(): void {
    if (this.disposed || this.frameHandle !== undefined) return
    const schedule = () => {
      if (this.disposed) return
      this.frameHandle = undefined
      this.frameKind = undefined
      this.flush(this.nowFn())
    }
    if (typeof this.scope.requestAnimationFrame === 'function' && typeof this.scope.cancelAnimationFrame === 'function') {
      try {
        const handle = this.scope.requestAnimationFrame(time => {
          this.frameHandle = undefined
          this.frameKind = undefined
          this.flush(typeof time === 'number' && Number.isFinite(time) ? time : this.nowFn())
        })
        this.frameHandle = handle
        this.frameKind = 'raf'
        return
      } catch {
        this.frameHandle = undefined
        this.frameKind = undefined
      }
    }
    try {
      const setTimer = this.scope.setTimeout ?? (globalThis as {setTimeout?: (cb: () => void, delay: number) => unknown}).setTimeout
      if (typeof setTimer === 'function') {
        this.frameHandle = setTimer(schedule, 16)
        this.frameKind = 'timeout'
      }
    } catch {
      this.frameHandle = undefined
      this.frameKind = undefined
    }
  }

  cancelFrame(): void {
    if (this.frameHandle === undefined) return
    const handle = this.frameHandle
    const kind = this.frameKind
    this.frameHandle = undefined
    this.frameKind = undefined
    try {
      if (kind === 'raf' && typeof this.scope.cancelAnimationFrame === 'function') this.scope.cancelAnimationFrame(handle as number)
      else {
        const clearTimer = this.scope.clearTimeout ?? (globalThis as {clearTimeout?: (value: unknown) => void}).clearTimeout
        if (typeof clearTimer === 'function') clearTimer(handle)
      }
    } catch {
      // A disposed window may reject cancellations; the frame token is already cleared.
    }
  }

  flush(now?: number): void {
    if (this.disposed) return
    this.cancelFrame()
    const frameNow = typeof now === 'number' && Number.isFinite(now) ? now : this.nowFn()
    const started = this.nowFn()
    if (this.coalesced.size) {
      const pending = [...this.coalesced.values()]
      this.coalesced.clear()
      for (const task of pending) {
        this.coalescedRuns++
        try {
          task()
        } catch (error) {
          this.reportError(error)
        }
      }
    }
    const snapshot = [...this.subscribers.entries()]
    for (const [id, entry] of snapshot) {
      if (!this.subscribers.has(id)) continue
      try {
        entry.callback(frameNow)
      } catch (error) {
        this.subscriberErrors++
        this.subscribers.delete(id)
        this.reportError(error)
      }
    }
    this.frameCount++
    const elapsed = Math.max(0, this.nowFn() - started)
    this.lastFrameMs = elapsed
    if (elapsed > this.peakFrameMs) this.peakFrameMs = elapsed
    if (this.hasAutoFrameSubscriber()) this.requestFrame()
  }

  private reportError(error: unknown): void {
    try {
      this.onError?.(error)
    } catch {
      // The scheduler must keep other subscribers alive even when the reporter fails.
    }
  }

  getStats(): VisualSchedulerStats {
    return Object.freeze({
      frames: this.frameCount,
      subscribers: this.subscribers.size,
      autoFrameSubscribers: [...this.subscribers.values()].filter(entry => entry.autoFrame).length,
      pendingCoalesced: this.coalesced.size,
      scheduledFrame: this.frameHandle !== undefined,
      coalescedRuns: this.coalescedRuns,
      subscriberErrors: this.subscriberErrors,
      lastFrameMs: this.lastFrameMs,
      peakFrameMs: this.peakFrameMs,
      disposed: this.disposed
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.cancelFrame()
    this.subscribers.clear()
    this.coalesced.clear()
  }
}

const sharedSchedulers = new WeakMap<object, VisualFrameScheduler>()

export function getSharedVisualScheduler(scope?: VisualSchedulerScope): VisualFrameScheduler {
  const key = (scope ?? defaultScope()) as object
  let scheduler = sharedSchedulers.get(key)
  if (!scheduler || scheduler.disposedState) {
    scheduler = new VisualFrameScheduler(scope)
    sharedSchedulers.set(key, scheduler)
  }
  return scheduler
}
