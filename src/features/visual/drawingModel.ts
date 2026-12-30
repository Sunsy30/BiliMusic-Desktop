import type {CompiledDrawing, CompiledDrawingLayer, CompiledPath, VisualDrawingBackend} from './compiler'
import {timeAudioFeatures, type AudioFeatureSnapshot} from './audio'
import {tryParseVisualColor, type VisualRgba, type VisualSchedulerScope, type VisualTargetAdapter} from './motion'
import {createDrawingBudgetHostTransport, DRAWING_BUDGET_HOST_TIMEOUT_MS, DrawingBudgetHostCoordinator, type DrawingBudgetHostReply, type DrawingBudgetHostTransport} from './drawingBudgetHost'
import {MEMORY_LIMITS, memoryAvailable, reserveMemory, type MemoryLease} from '../../shared/memoryBudget'

export type DrawingBackendName = Exclude<VisualDrawingBackend, 'auto'>
export type DrawingQualityLevel = 0 | 1 | 2 | 3 | 4
export type DrawingTargetState = Map<string, Map<string, number | string>>

export type DrawingQualityProfile = {
  readonly level: DrawingQualityLevel
  readonly resolution: number
  readonly instances: number
  readonly background: boolean
}

export const DRAWING_QUALITY_PROFILES: readonly DrawingQualityProfile[] = Object.freeze([
  Object.freeze({level: 0 as const, resolution: 1, instances: 1, background: true}),
  Object.freeze({level: 1 as const, resolution: 0.75, instances: 1, background: true}),
  Object.freeze({level: 2 as const, resolution: 0.6, instances: 0.5, background: true}),
  Object.freeze({level: 3 as const, resolution: 0.5, instances: 0.5, background: false}),
  Object.freeze({level: 4 as const, resolution: 0, instances: 0, background: false})
])

export const DRAWING_MEMORY_BUDGET = Object.freeze({phone: 32 * 1024 * 1024, desktop: 64 * 1024 * 1024})

export function drawingMemoryBudget(device: string | undefined, platform = ''): number {
  if (device === 'phone' || device === 'car' || device === 'tablet') return DRAWING_MEMORY_BUDGET.phone
  if (platform === 'ios' || platform === 'android' || platform === 'harmony') return DRAWING_MEMORY_BUDGET.phone
  return DRAWING_MEMORY_BUDGET.desktop
}

export function qualityProfile(level: DrawingQualityLevel): DrawingQualityProfile {
  return DRAWING_QUALITY_PROFILES[Math.max(0, Math.min(4, Math.floor(level)))]
}

export function drawingLayerTarget(layer: CompiledDrawingLayer): string {
  return layer.target
}

export function drawingTargets(drawing: CompiledDrawing): string[] {
  const targets: string[] = []
  const seen = new Set<string>()
  for (const layer of drawing.layers) {
    if (seen.has(layer.target)) continue
    seen.add(layer.target)
    targets.push(layer.target)
  }
  return targets
}

export function createDrawingTargetAdapter(target: string, states: DrawingTargetState): VisualTargetAdapter {
  return {
    write(property, value) {
      let record = states.get(target)
      if (!record) {
        record = new Map()
        states.set(target, record)
      }
      record.set(property, value)
    },
    restore() {
      states.delete(target)
    }
  }
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

type DrawingPropValue = number | string
type DrawingProps = Readonly<Record<string, DrawingPropValue>> | ReadonlyMap<string, DrawingPropValue>

function propValue(props: DrawingProps | undefined, key: string): DrawingPropValue | undefined {
  if (!props) return undefined
  const getter = (props as {get?: (name: string) => DrawingPropValue | undefined}).get
  let value: DrawingPropValue | undefined
  if (typeof getter === 'function') value = getter.call(props, key)
  else value = (props as Readonly<Record<string, DrawingPropValue>>)[key]
  return value
}

function propNumber(props: DrawingProps | undefined, key: string, fallback: number): number {
  const value = propValue(props, key)
  if (typeof value === 'number' && Number.isFinite(value)) return value
  return fallback
}

function propColor(props: DrawingProps | undefined, fallback: string): string {
  for (const key of ['color', 'fill', 'stroke', 'backgroundColor', 'borderColor']) {
    const value = propValue(props, key)
    if (typeof value === 'string' && value) return value
  }
  return fallback
}

export function drawingColorRgba(value: string, opacity = 1): VisualRgba {
  const parsed = tryParseVisualColor(value) ?? {r: 255, g: 255, b: 255, a: 1}
  return {r: parsed.r, g: parsed.g, b: parsed.b, a: clamp01(parsed.a * opacity)}
}

function seeded(seed: number, index: number, salt: number): number {
  let value = (seed + Math.imul(index + 1, 0x6d2b79f5) + Math.imul(salt + 1, 0x9e3779b9)) >>> 0
  value = Math.imul(value ^ (value >>> 15), value | 1)
  value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
  return ((value ^ (value >>> 14)) >>> 0) / 4294967296
}

export type DrawingParticleSample = {
  readonly x: number
  readonly y: number
  readonly z: number
  readonly size: number
  readonly opacity: number
}

export type DrawingLayerVisual = {
  readonly layer: CompiledDrawingLayer
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly color: string
  readonly stroke?: string
  readonly strokeWidth: number
  readonly opacity: number
  readonly z: number
  readonly scale: number
  readonly translateX: number
  readonly translateY: number
  readonly translateZ: number
  readonly rotate: number
  readonly rotateX: number
  readonly rotateY: number
  readonly brightness: number
  readonly saturation: number
  readonly count: number
  readonly gap: number
  readonly size: number
  readonly path?: CompiledPath
  readonly bars: readonly number[]
  readonly particles: readonly DrawingParticleSample[]
}

export type DrawingFrame = {
  readonly width: number
  readonly height: number
  readonly cssWidth: number
  readonly cssHeight: number
  readonly qualityLevel: DrawingQualityLevel
  readonly timeMs: number
  readonly positionMs: number
  readonly playing: boolean
  readonly progress: number
  readonly audio: AudioFeatureSnapshot | null
  readonly states: DrawingTargetState
  readonly paths: ReadonlyMap<string, CompiledPath>
}

function barsFor(frame: DrawingFrame, count: number, amplitude: number): number[] {
  const audio = frame.audio ?? timeAudioFeatures(frame.positionMs, frame.playing, 1)
  const bands = audio.bands
  const result: number[] = []
  for (let index = 0; index < count; index++) {
    const at = Math.min(bands.length - 1, Math.floor((index / count) * bands.length))
    const raw = bands[at] ?? 0
    result.push(Math.max(0.03, clamp01(raw * amplitude)))
  }
  return result
}

function particlesFor(layer: CompiledDrawingLayer, frame: DrawingFrame, count: number, energyScale: number): DrawingParticleSample[] {
  const seed = layer.seed ?? 0
  const seconds = Math.max(0, frame.positionMs) / 1000
  const size = layer.size ?? 2.4
  const result: DrawingParticleSample[] = []
  for (let index = 0; index < count; index++) {
    const r1 = seeded(seed, index, 0)
    const r2 = seeded(seed, index, 1)
    const r3 = seeded(seed, index, 2)
    const r4 = seeded(seed, index, 3)
    const speed = 0.05 + r1 * 0.11
    const phase = (((r2 + seconds * speed) % 1) + 1) % 1
    const life = Math.sin(phase * Math.PI)
    const driftX = Math.sin(seconds * (0.35 + r4 * 0.6) + r1 * Math.PI * 2) * 0.06
    const x = layer.x + (r3 + driftX) * layer.width
    const y = layer.y + (r4 * 0.5 + phase * 0.5) * layer.height
    const z = (r2 - 0.5) * 80
    const sizeValue = Math.max(0.2, size * (0.55 + r1 * 0.85) * energyScale * (0.7 + 0.3 * life))
    const opacity = clamp01(life * (0.35 + 0.65 * r2) * (0.75 + 0.25 * energyScale))
    result.push(Object.freeze({x, y, z, size: sizeValue, opacity}))
  }
  return result
}

export function sampleDrawingLayer(layer: CompiledDrawingLayer, frame: DrawingFrame): DrawingLayerVisual {
  const props = frame.states.get(layer.target)
  const profile = qualityProfile(frame.qualityLevel)
  const scale = propNumber(props, 'scale', 1)
  const translateX = propNumber(props, 'translateX', 0)
  const translateY = propNumber(props, 'translateY', 0)
  const translateZ = propNumber(props, 'translateZ', 0)
  const rotate = propNumber(props, 'rotate', 0)
  const rotateX = propNumber(props, 'rotateX', 0)
  const rotateY = propNumber(props, 'rotateY', 0)
  const brightness = propNumber(props, 'brightness', 1)
  const saturation = propNumber(props, 'saturation', 1)
  const opacity = clamp01(propNumber(props, 'opacity', layer.opacity))
  const color = propColor(props, layer.color)
  const stroke = layer.stroke === undefined ? undefined : propColor(props, layer.stroke)
  const strokeWidth = Math.max(0, propNumber(props, 'strokeWidth', layer.strokeWidth ?? 1))
  const baseCount = layer.count ?? 0
  const count = baseCount > 0 ? Math.max(1, Math.round(baseCount * profile.instances)) : 0
  const amplitude = Math.max(0, propNumber(props, 'value', 1))
  const audioEnergy = frame.audio ? frame.audio.energy : 0.35
  const bars = layer.kind === 'bars' ? barsFor(frame, count, amplitude) : []
  const particles = layer.kind === 'particles' ? particlesFor(layer, frame, count, 0.75 + audioEnergy * 0.75) : []
  const visual: DrawingLayerVisual = {
    layer,
    x: layer.x,
    y: layer.y,
    width: layer.width,
    height: layer.height,
    color,
    ...(stroke === undefined ? {} : {stroke}),
    strokeWidth,
    opacity,
    z: layer.z,
    scale,
    translateX,
    translateY,
    translateZ,
    rotate,
    rotateX,
    rotateY,
    brightness,
    saturation,
    count,
    gap: layer.gap ?? 0.2,
    size: layer.size ?? 2.4,
    ...(layer.path === undefined ? {} : {path: frame.paths.get(layer.path)}),
    bars,
    particles
  }
  return visual
}
export function displayDrawingLayers(drawing: CompiledDrawing, frame: DrawingFrame): DrawingLayerVisual[] {
  const profile = qualityProfile(frame.qualityLevel)
  const layers: DrawingLayerVisual[] = []
  for (const layer of drawing.layers) {
    if (!profile.background && layer.target === 'background') continue
    layers.push(sampleDrawingLayer(layer, frame))
  }
  return layers
}

function positiveOrOne(value: number): number {
  if (Number.isFinite(value) && value > 0) return value
  return 1
}

function backendMultiplier(backend: DrawingBackendName): number {
  if (backend === 'canvas2d') return 1
  if (backend === 'pixi') return 1.5
  return 2
}

export function estimateDrawingBytes(width: number, height: number, dpr: number, backend: DrawingBackendName, qualityLevel: DrawingQualityLevel, layerCount: number): number {
  const profile = qualityProfile(qualityLevel)
  if (profile.resolution <= 0) return 0
  const safeWidth = Math.max(1, Math.ceil(positiveOrOne(width)))
  const safeHeight = Math.max(1, Math.ceil(positiveOrOne(height)))
  const baseRatio = Math.max(1, Math.min(2, positiveOrOne(dpr)))
  const ratio = baseRatio * profile.resolution
  const pixelWidth = Math.max(1, Math.ceil(safeWidth * ratio))
  const pixelHeight = Math.max(1, Math.ceil(safeHeight * ratio))
  return Math.ceil(pixelWidth * pixelHeight * 4 * backendMultiplier(backend) + Math.max(0, layerCount) * 1024)
}

function bytesOf(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.ceil(value)
}

function effectiveBudget(budgetBytes: number): number {
  return Math.max(0, Math.floor(Number.isFinite(budgetBytes) ? budgetBytes : 0))
}

export type DrawingBudgetLedgerHostStats = {
  readonly limit: number
  readonly total: number
  readonly peak: number
  readonly granted: number
}

export type DrawingBudgetLedgerOptions = {
  readonly host?: DrawingBudgetHostTransport
  readonly hostTimeoutMs?: number
}

const hostCoordinators = new WeakMap<DrawingBudgetHostTransport, DrawingBudgetHostCoordinator>()

function hostCoordinatorFor(host: DrawingBudgetHostTransport, timeoutMs: number | undefined): DrawingBudgetHostCoordinator {
  let coordinator = hostCoordinators.get(host)
  if (!coordinator) {
    coordinator = new DrawingBudgetHostCoordinator(host, timeoutMs ?? DRAWING_BUDGET_HOST_TIMEOUT_MS)
    hostCoordinators.set(host, coordinator)
  } else if (timeoutMs !== undefined) {
    coordinator.useTimeout(timeoutMs)
  }
  return coordinator
}

export class DrawingBudgetLedger {
  private readonly requestedBudget: number
  private readonly hostCoordinator: DrawingBudgetHostCoordinator | undefined
  private readonly ownerVersions = new Map<string, number>()
  private readonly leases = new Map<string, MemoryLease>()
  private totalBytes = 0
  private hostPending = 0

  constructor(budgetBytes: number, options: DrawingBudgetLedgerOptions = {}) {
    this.requestedBudget = effectiveBudget(budgetBytes)
    if (options.host) {
      const coordinator = hostCoordinatorFor(options.host, options.hostTimeoutMs)
      this.hostCoordinator = coordinator
      coordinator.register({currentBytes: () => this.totalBytes, requestedBudget: () => this.requestedBudget})
    }
  }

  get budgetBytes(): number {
    const hostLimit = this.hostCoordinator?.hostLimit()
    return hostLimit === undefined ? this.requestedBudget : Math.min(this.requestedBudget, hostLimit)
  }

  get hosted(): boolean {
    return this.hostCoordinator !== undefined
  }

  total(): number {
    return this.totalBytes
  }

  ownerBytes(owner: string): number {
    const lease = this.leases.get(owner)
    if (!lease) return 0
    return lease.bytes
  }

  reserve(owner: string, bytes: number): boolean {
    const next = bytesOf(bytes)
    const lease = this.leases.get(owner)
    let previous = 0
    if (lease) previous = lease.bytes
    if (this.totalBytes - previous + next > this.budgetBytes) return false
    const delta = next - previous
    if (delta > 0 && memoryAvailable('draw', this.budgetBytes) < delta) return false
    if (next === 0) {
      this.dropLease(owner, lease, previous)
      return true
    }
    if (lease) lease.set(next)
    else this.leases.set(owner, reserveMemory('draw', next))
    this.totalBytes = this.totalBytes - previous + next
    return true
  }

  update(owner: string, bytes: number): boolean {
    return this.reserve(owner, bytes)
  }

  async reserveHosted(owner: string, bytes: number): Promise<boolean> {
    const coordinator = this.hostCoordinator
    if (!coordinator) return this.reserve(owner, bytes)
    const next = bytesOf(bytes)
    if (next === 0) {
      this.release(owner)
      return true
    }
    if (coordinator.faulted()) return false
    const capturedVersion = this.ownerVersions.get(owner) ?? 0
    this.hostPending++
    const task = coordinator.enqueue(() => this.runHostReservation(owner, next, capturedVersion, coordinator))
    const settled = task.catch(() => false)
    return settled.finally(() => {
      this.hostPending = Math.max(0, this.hostPending - 1)
    })
  }

  private async runHostReservation(owner: string, next: number, capturedVersion: number, coordinator: DrawingBudgetHostCoordinator): Promise<boolean> {
    if (coordinator.faulted()) return false
    const lease = this.leases.get(owner)
    const previous = lease?.bytes ?? 0
    if ((this.ownerVersions.get(owner) ?? 0) !== capturedVersion) return false
    const desired = this.totalBytes - previous + next
    if (desired > this.budgetBytes) return false
    if (next > previous && memoryAvailable('draw', coordinator.localMemoryLimit()) < next - previous) return false
    const aggregateDesired = coordinator.aggregateBytes() - this.totalBytes + desired
    const sequence = coordinator.nextSequence()
    const result = await coordinator.callHost(sequence, aggregateDesired)
    if (!result.ok) {
      coordinator.scheduleReconcile()
      return false
    }
    if (!this.hostReservationAccepted(result.reply, sequence, aggregateDesired)) {
      if (!this.hostReservationPlainDenial(result.reply, sequence, aggregateDesired)) coordinator.scheduleReconcile()
      return false
    }
    if ((this.ownerVersions.get(owner) ?? 0) !== capturedVersion) {
      coordinator.scheduleReconcile()
      return false
    }
    const current = this.leases.get(owner)
    const currentPrevious = current?.bytes ?? 0
    if (next > currentPrevious && memoryAvailable('draw', coordinator.localMemoryLimit()) < next - currentPrevious) {
      coordinator.scheduleReconcile()
      return false
    }
    if (current) current.set(next)
    else this.leases.set(owner, reserveMemory('draw', next))
    this.totalBytes = this.totalBytes - currentPrevious + next
    return true
  }

  private hostReservationAccepted(reply: DrawingBudgetHostReply, sequence: number, aggregateDesired: number): boolean {
    return !reply.revoked && !reply.stale && reply.sequence === sequence && reply.applied && reply.grantedBytes === aggregateDesired
  }

  private hostReservationPlainDenial(reply: DrawingBudgetHostReply, sequence: number, aggregateDesired: number): boolean {
    return !reply.revoked && !reply.stale && reply.sequence === sequence && !reply.applied && reply.grantedBytes <= aggregateDesired
  }

  async updateHosted(owner: string, bytes: number): Promise<boolean> {
    return this.reserveHosted(owner, bytes)
  }

  private dropLease(owner: string, lease: MemoryLease | undefined, previous: number): void {
    if (!lease) return
    lease.release()
    this.leases.delete(owner)
    this.totalBytes -= previous
  }

  release(owner: string): void {
    if (this.hostCoordinator) this.ownerVersions.set(owner, (this.ownerVersions.get(owner) ?? 0) + 1)
    const lease = this.leases.get(owner)
    if (lease) {
      const previous = lease.bytes
      this.dropLease(owner, lease, previous)
    }
    if (this.hostCoordinator && (lease !== undefined || this.hostPending > 0)) this.hostCoordinator.scheduleReconcile()
  }

  stats(): {
    readonly total: number
    readonly budget: number
    readonly owners: number
    readonly entries: readonly (readonly [string, number])[]
    readonly host?: DrawingBudgetLedgerHostStats
  } {
    const entries: (readonly [string, number])[] = []
    for (const [owner, lease] of this.leases) entries.push([owner, lease.bytes])
    const base = {total: this.totalBytes, budget: this.budgetBytes, owners: this.leases.size, entries: Object.freeze(entries)}
    const coordinator = this.hostCoordinator
    if (!coordinator) return Object.freeze(base)
    return Object.freeze({
      ...base,
      host: Object.freeze(coordinator.stats(this.requestedBudget))
    })
  }
}

const sharedLedgers = new Map<number, DrawingBudgetLedger>()

export function getSharedDrawingBudgetLedger(budgetBytes: number, options: DrawingBudgetLedgerOptions = {}): DrawingBudgetLedger {
  const key = effectiveBudget(budgetBytes)
  let ledger = sharedLedgers.get(key)
  if (!ledger) {
    const host = options.host ?? createDrawingBudgetHostTransport()
    ledger = new DrawingBudgetLedger(key, host ? {...options, host} : undefined)
    sharedLedgers.set(key, ledger)
  }
  return ledger
}
export type DrawingQualityStats = {
  readonly level: DrawingQualityLevel
  readonly windows: number
  readonly overWindows: number
  readonly consecutiveOver: number
  readonly lastPaintMs: number
  readonly peakPaintMs: number
  readonly bytes: number
  readonly windowMs: number
  readonly frameBudgetMs: number
  readonly memoryBudgetBytes: number
}

export class DrawingQualityGovernor {
  private readonly windowMs: number
  private readonly frameBudgetMs: number
  private readonly memoryBudgetBytes: number
  private readonly now: () => number
  private level: DrawingQualityLevel = 0
  private windowStart = Number.NaN
  private windowFrames = 0
  private windowPaintTotal = 0
  private windowPeakPaint = 0
  private windowBytes = 0
  private windows = 0
  private overWindows = 0
  private consecutiveOver = 0
  private lastPaintMs = 0
  private peakPaintMs = 0
  private lastBytes = 0

  constructor(options: {readonly windowMs?: number; readonly frameBudgetMs?: number; readonly memoryBudgetBytes?: number; readonly now?: () => number} = {}) {
    this.windowMs = Math.max(1, options.windowMs ?? 1000)
    this.frameBudgetMs = Math.max(0.001, options.frameBudgetMs ?? 16.7)
    this.memoryBudgetBytes = Math.max(0, options.memoryBudgetBytes ?? MEMORY_LIMITS.draw)
    this.now = options.now ?? (() => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()))
  }

  get qualityLevel(): DrawingQualityLevel {
    return this.level
  }

  get fallsBack(): boolean {
    return this.level >= 4
  }

  options(): {readonly windowMs: number; readonly frameBudgetMs: number; readonly memoryBudgetBytes: number; readonly now: () => number} {
    return {windowMs: this.windowMs, frameBudgetMs: this.frameBudgetMs, memoryBudgetBytes: this.memoryBudgetBytes, now: this.now}
  }

  record(paintMs: number, bytes: number, nowMs?: number): DrawingQualityLevel {
    const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : this.now()
    const safePaint = Number.isFinite(paintMs) ? Math.max(0, paintMs) : 0
    const safeBytes = Number.isFinite(bytes) ? Math.max(0, bytes) : 0
    if (!Number.isFinite(this.windowStart)) this.windowStart = now
    if (now - this.windowStart >= this.windowMs) {
      this.finishWindow()
      this.windowStart = now
    }
    this.windowFrames++
    this.windowPaintTotal += safePaint
    if (safePaint > this.windowPeakPaint) this.windowPeakPaint = safePaint
    if (safeBytes > this.windowBytes) this.windowBytes = safeBytes
    this.lastPaintMs = safePaint
    this.lastBytes = safeBytes
    if (safePaint > this.peakPaintMs) this.peakPaintMs = safePaint
    return this.level
  }

  private finishWindow(): void {
    if (this.windowFrames <= 0) return
    this.windows++
    const average = this.windowPaintTotal / this.windowFrames
    const over = average > this.frameBudgetMs || this.windowBytes > this.memoryBudgetBytes
    if (over) {
      this.overWindows++
      this.consecutiveOver++
      if (this.consecutiveOver >= 2) this.degrade()
    } else this.consecutiveOver = 0
    this.windowFrames = 0
    this.windowPaintTotal = 0
    this.windowPeakPaint = 0
    this.windowBytes = 0
  }

  degrade(): DrawingQualityLevel {
    if (this.level < 4) this.level = (this.level + 1) as DrawingQualityLevel
    this.consecutiveOver = 0
    this.windowFrames = 0
    this.windowPaintTotal = 0
    this.windowPeakPaint = 0
    this.windowBytes = 0
    this.windowStart = Number.NaN
    return this.level
  }

  stats(): DrawingQualityStats {
    return Object.freeze({
      level: this.level,
      windows: this.windows,
      overWindows: this.overWindows,
      consecutiveOver: this.consecutiveOver,
      lastPaintMs: this.lastPaintMs,
      peakPaintMs: this.peakPaintMs,
      bytes: this.lastBytes,
      windowMs: this.windowMs,
      frameBudgetMs: this.frameBudgetMs,
      memoryBudgetBytes: this.memoryBudgetBytes
    })
  }
}

export const DRAWING_STATIC_GEOMETRY_CACHE_MAX = 64

const pathSignatureCache = new WeakMap<CompiledPath, string>()

function sigNumber(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.round(value * 10000) / 10000
}

function pathPointsSignature(path: CompiledPath): string {
  const cached = pathSignatureCache.get(path)
  if (cached !== undefined) return cached
  const parts: string[] = []
  for (const point of path.points) parts.push(`${sigNumber(point[0])},${sigNumber(point[1])}`)
  const serialized = parts.join(';')
  pathSignatureCache.set(path, serialized)
  return serialized
}

function staticPathSignature(layer: DrawingLayerVisual, frame: DrawingFrame, pixelScale: number, includeStyle: boolean): string {
  const path = layer.path
  if (!path) return 'path|empty'
  const base = `path|${sigNumber(frame.width)}|${sigNumber(frame.height)}|${path.closed ? 1 : 0}|${pathPointsSignature(path)}`
  if (!includeStyle) return base
  const strokeColor = layer.stroke ?? layer.color
  const strokeWidth = sigNumber(Math.max(0.5, layer.strokeWidth * pixelScale))
  return `${base}|${strokeColor}|${strokeWidth}`
}

function staticStyleSuffix(layer: DrawingLayerVisual, pixelScale: number, includeStyle: boolean): string {
  if (!includeStyle) return ''
  const strokeWidth = layer.stroke ? sigNumber(Math.max(0.5, layer.strokeWidth * pixelScale)) : 0
  return `|${layer.color}|${layer.stroke ?? ''}|${strokeWidth}`
}

export function staticDrawingGeometrySignature(layer: DrawingLayerVisual, frame: DrawingFrame, pixelScale: number, options: {readonly includeStyle?: boolean} = {}): string | undefined {
  const kind = layer.layer.kind
  if (kind !== 'rect' && kind !== 'ellipse' && kind !== 'path') return undefined
  const includeStyle = options.includeStyle !== false
  if (kind === 'path') return staticPathSignature(layer, frame, pixelScale, includeStyle)
  const sx = frame.width / 100
  const sy = frame.height / 100
  const width = Math.max(0, layer.width * sx)
  const height = Math.max(0, layer.height * sy)
  const styleSuffix = staticStyleSuffix(layer, pixelScale, includeStyle)
  if (kind === 'rect') {
    const radius = Math.min(width / 2, height / 2, (layer.layer.radius ?? 0) * sx)
    return `rect|${sigNumber(width)}|${sigNumber(height)}|${sigNumber(radius)}${styleSuffix}`
  }
  return `ellipse|${sigNumber(width)}|${sigNumber(height)}${styleSuffix}`
}

export type BoundedLruCacheStats = {
  readonly size: number
  readonly maxEntries: number
  readonly hits: number
  readonly misses: number
  readonly evictions: number
  readonly disposals: number
}

export class BoundedLruCache<T> {
  private readonly maxEntries: number
  private readonly onDispose?: (value: T, key: string) => void
  private readonly entries = new Map<string, {value: T; refs: number}>()
  private hits = 0
  private misses = 0
  private evictions = 0
  private disposals = 0

  constructor(maxEntries = DRAWING_STATIC_GEOMETRY_CACHE_MAX, onDispose?: (value: T, key: string) => void) {
    this.maxEntries = Math.max(1, Math.floor(Number.isFinite(maxEntries) ? maxEntries : DRAWING_STATIC_GEOMETRY_CACHE_MAX))
    this.onDispose = onDispose
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key)
    if (!entry) {
      this.misses++
      return undefined
    }
    this.hits++
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  set(key: string, value: T): void {
    const existing = this.entries.get(key)
    if (existing) {
      this.entries.delete(key)
      this.disposeValue(existing.value, key)
    }
    this.entries.set(key, {value, refs: 0})
    this.evictIfNeeded()
  }

  acquire(key: string, create: () => T): T {
    const existing = this.entries.get(key)
    if (existing) {
      this.hits++
      existing.refs++
      this.entries.delete(key)
      this.entries.set(key, existing)
      return existing.value
    }
    this.misses++
    const value = create()
    this.entries.set(key, {value, refs: 1})
    this.evictIfNeeded()
    return value
  }

  touch(key: string): void {
    const existing = this.entries.get(key)
    if (!existing) return
    this.hits++
    this.entries.delete(key)
    this.entries.set(key, existing)
  }

  release(key: string): void {
    const existing = this.entries.get(key)
    if (!existing) return
    if (existing.refs > 0) existing.refs--
    this.evictIfNeeded()
  }

  evictUnused(): void {
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.refs > 0) continue
      this.entries.delete(key)
      this.evictions++
      this.disposeValue(entry.value, key)
    }
  }

  clear(): void {
    for (const [key, entry] of [...this.entries.entries()]) {
      this.entries.delete(key)
      this.disposeValue(entry.value, key)
    }
  }

  stats(): BoundedLruCacheStats {
    return Object.freeze({
      size: this.entries.size,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      disposals: this.disposals
    })
  }

  private evictIfNeeded(): void {
    if (this.entries.size <= this.maxEntries) return
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries) break
      if (entry.refs > 0) continue
      this.entries.delete(key)
      this.evictions++
      this.disposeValue(entry.value, key)
    }
  }

  private disposeValue(value: T, key: string): void {
    this.disposals++
    try {
      this.onDispose?.(value, key)
    } catch {
      // Geometry disposal must never interrupt rendering or teardown.
    }
  }
}

export type DrawingRendererResizeOptions = {
  readonly width: number
  readonly height: number
  readonly qualityLevel: DrawingQualityLevel
}

export interface DrawingRenderer {
  readonly backend: DrawingBackendName
  resize(options: DrawingRendererResizeOptions): void
  render(frame: DrawingFrame, layers: readonly DrawingLayerVisual[]): void
  trimCache?(): void
  dispose(): void
}

export type DrawingRendererOptions = {
  readonly canvas: HTMLCanvasElement
  readonly width: number
  readonly height: number
  readonly qualityLevel: DrawingQualityLevel
  readonly onContextLost: () => void
}

export type DrawingRendererFactory = (backend: DrawingBackendName, options: DrawingRendererOptions) => Promise<DrawingRenderer>

export type DrawingStageStats = {
  readonly requestedBackend: VisualDrawingBackend
  readonly activeBackend?: DrawingBackendName
  readonly fallbackReason?: string
  readonly quality: DrawingQualityStats
  readonly frames: number
  readonly renderMs: number
  readonly peakRenderMs: number
  readonly bytes: number
  readonly loadedBackends: readonly string[]
  readonly fallbacks: number
  readonly suspended: boolean
  readonly disposed: boolean
  readonly ledger: ReturnType<DrawingBudgetLedger['stats']>
}

export type DrawingStageSessionOptions = {
  readonly root: HTMLElement
  readonly drawing: CompiledDrawing
  readonly paths: ReadonlyMap<string, CompiledPath>
  readonly device?: string
  readonly platform?: string
  readonly scope?: VisualSchedulerScope
  readonly ownerId?: string
  readonly memoryBudgetBytes?: number
  readonly frameBudgetMs?: number
  readonly qualityWindowMs?: number
  readonly width?: number
  readonly height?: number
  readonly dpr?: number
  readonly ledger?: DrawingBudgetLedger
  readonly now?: () => number
  readonly probeGpu?: () => boolean
  readonly loadRenderer?: (backend: DrawingBackendName, options: DrawingRendererOptions) => Promise<DrawingRenderer>
  readonly onFallback: (reason: string) => void
  readonly onBackend?: (backend: DrawingBackendName, fallbackReason?: string) => void
}
