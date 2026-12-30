import {VISUAL, expandVisualLayoutDocument, isVisualDerivedLayoutDocument} from './contract.mjs'
import type {VisualEasing, VisualProperty} from './sdk.mjs'

/** A cubic-bezier easing input. */
export type CubicBezierInput = {
  type: 'cubic-bezier'
  x1: number
  y1: number
  x2: number
  y2: number
  from?: number
  to?: number
}

/** A spring input sampled into host keyframes at build time. */
export type SpringInput = {
  type: 'spring'
  stiffness?: number
  damping?: number
  mass?: number
  initial?: number
  velocity?: number
  from?: number
  to?: number
  durationMs?: number
}

/** A pre-sampled curve input, or a named host easing. */
export type CurveInput =
  | VisualEasing
  | {type: 'easing'; name: VisualEasing; from?: number; to?: number}
  | CubicBezierInput
  | SpringInput
  | {type: 'points'; points?: readonly (readonly [number, number])[]; keys?: readonly (readonly [number, number])[]}
  | {type: 'keys'; keys?: readonly (readonly [number, number])[]; points?: readonly (readonly [number, number])[]}

/** Options shared by curve conversion helpers. */
export type CurveConversionOptions = {
  property?: VisualProperty
  target?: string
  from?: number
  to?: number
  maxKeyframes?: number
  tolerance?: number
}

/** A host-compatible linear track produced from an authoring curve. */
export type ConvertedTrack = {
  target: string
  property: string
  keys: [number, number][]
  easing: VisualEasing
  mode?: 'continuous' | 'discrete'
}

/** Conversion diagnostics shown by CLIs and authoring builds. */
export type CurveReport = {
  kind: string
  lossy: boolean
  maxError: number
  samples: number
  warnings: string[]
  source: CurveInput
}

export type CurveConversion = {track: ConvertedTrack; report: CurveReport}

const easingNameSet = new Set<string>(VISUAL.easings as readonly string[])
const builtinBeziers: Readonly<Record<string, readonly [number, number, number, number]>> = Object.freeze({
  ease: [0.25, 0.1, 0.25, 1],
  'ease-in': [0.42, 0, 1, 1],
  'ease-out': [0, 0, 0.58, 1],
  'ease-in-out': [0.42, 0, 0.58, 1],
  'cubic-out': [0.22, 1, 0.36, 1],
  'cubic-in-out': [0.65, 0, 0.35, 1]
})
const propertyCatalog = VISUAL.properties as unknown as Readonly<Record<string, {kind: string; min?: number; max?: number}>>

function finite(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new RangeError(`${name} must be a finite number`)
  return value
}

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0
  return value > 1 ? 1 : value
}

function round(value: number, digits = 6): number {
  if (!Number.isFinite(value)) return 0
  const factor = 10 ** digits
  const result = Math.round(value * factor) / factor
  return Object.is(result, -0) ? 0 : result
}

function cubicBezierCoordinate(t: number, p1: number, p2: number): number {
  const inverse = 1 - t
  return 3 * inverse * inverse * t * p1 + 3 * inverse * t * t * p2 + t * t * t
}

function cubicBezierProgress(x: number, p1: number, p2: number): number {
  if (x <= 0) return 0
  if (x >= 1) return 1
  let low = 0
  let high = 1
  for (let index = 0; index < 24; index++) {
    const middle = (low + high) / 2
    if (cubicBezierCoordinate(middle, p1, p2) < x) low = middle
    else high = middle
  }
  return (low + high) / 2
}

/** Evaluate a CSS-style cubic-bezier easing at normalized progress. */
export function cubicBezier(...input: [x1: number, y1: number, x2: number, y2: number, progress: number]): number {
  const [x1, y1, x2, y2, progress] = input
  const a = finite(x1, 'x1')
  const b = finite(y1, 'y1')
  const c = finite(x2, 'x2')
  const d = finite(y2, 'y2')
  if (a < 0 || a > 1 || c < 0 || c > 1) throw new RangeError('cubic-bezier x coordinates must be between 0 and 1')
  return cubicBezierCoordinate(cubicBezierProgress(clamp01(finite(progress, 'progress')), a, c), b, d)
}

function solveSpring(...args: [input: SpringInput, t: number, initial: number, velocity: number]): number {
  const [input, t, initial, velocity] = args
  const stiffness = finite(input.stiffness ?? 170, 'stiffness')
  const damping = finite(input.damping ?? 26, 'damping')
  const mass = finite(input.mass ?? 1, 'mass')
  if (stiffness <= 0 || damping < 0 || mass <= 0) throw new RangeError('Spring parameters must be positive')
  const displacement = initial - 1
  const wn = Math.sqrt(stiffness / mass)
  const zeta = damping / (2 * Math.sqrt(stiffness * mass))
  if (zeta < 1 - 1e-9) {
    const wd = wn * Math.sqrt(1 - zeta * zeta)
    const b = (velocity + zeta * wn * displacement) / wd
    return 1 + Math.exp(-zeta * wn * t) * (displacement * Math.cos(wd * t) + b * Math.sin(wd * t))
  }
  if (zeta <= 1 + 1e-9) return 1 + Math.exp(-wn * t) * (displacement + (velocity + wn * displacement) * t)
  const root = wn * Math.sqrt(zeta * zeta - 1)
  const r1 = -zeta * wn + root
  const r2 = -zeta * wn - root
  const c2 = (velocity - r1 * displacement) / (r2 - r1)
  const c1 = displacement - c2
  return 1 + c1 * Math.exp(r1 * t) + c2 * Math.exp(r2 * t)
}

function sampleKeys(keys: readonly (readonly [number, number])[], progress: number): number {
  if (progress <= keys[0][0]) return keys[0][1]
  const last = keys[keys.length - 1]
  if (progress >= last[0]) return last[1]
  for (let index = 0; index < keys.length - 1; index++) {
    const from = keys[index]
    const to = keys[index + 1]
    if (progress <= to[0]) {
      const span = to[0] - from[0]
      if (span <= 0) return to[1]
      const unit = (progress - from[0]) / span
      return from[1] + (to[1] - from[1]) * unit
    }
  }
  return last[1]
}

/** Evaluate piecewise-linear keys at normalized progress. */
export function evaluateCurveKeys(keys: readonly (readonly [number, number])[], progress: number): number {
  if (!Array.isArray(keys) || keys.length === 0) throw new RangeError('Curve keys must not be empty')
  return sampleKeys(keys, clamp01(finite(progress, 'progress')))
}

function maxKeyframeError(original: readonly (readonly [number, number])[], sampled: readonly (readonly [number, number])[]): number {
  let max = 0
  for (let index = 0; index <= 512; index++) {
    const time = index / 512
    max = Math.max(max, Math.abs(sampleKeys(original, time) - sampleKeys(sampled, time)))
  }
  return round(max)
}

function fixedKeys(sampler: (progress: number) => number, count: number): [number, number][] {
  return Array.from({length: count}, (_, index) => {
    const time = count === 1 ? 0 : index / (count - 1)
    return [round(time), round(sampler(time))]
  })
}

function chooseKeyCount(sampler: (progress: number) => number, maxKeyframes: number, tolerance: number): {keys: [number, number][]; maxError: number} {
  if (maxKeyframes < 2) throw new RangeError('maxKeyframes must be at least 2')
  const dense: [number, number][] = Array.from({length: 257}, (_, index) => {
    const time = index / 256
    return [time, sampler(time)]
  })
  let result = {keys: fixedKeys(sampler, 2), maxError: 0}
  result.maxError = maxKeyframeError(dense, result.keys)
  if (result.maxError <= tolerance) return result
  let low = 2
  let high = maxKeyframes
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    const candidate = fixedKeys(sampler, middle)
    const error = maxKeyframeError(dense, candidate)
    if (error <= tolerance) {
      result = {keys: candidate, maxError: error}
      high = middle - 1
    } else low = middle + 1
  }
  if (result.maxError > tolerance) {
    const candidate = fixedKeys(sampler, maxKeyframes)
    result = {keys: candidate, maxError: maxKeyframeError(dense, candidate)}
  }
  return result
}

function propertyBounds(property: VisualProperty | undefined): {min?: number; max?: number} {
  if (!property) return {}
  const spec = propertyCatalog[property]
  if (!spec) throw new RangeError(`Unknown visual property: ${property}`)
  if (spec.kind !== 'number') throw new RangeError(`Curve conversion requires a numeric property, got ${property}`)
  return {min: spec.min, max: spec.max}
}

function applyBounds(keys: [number, number][], bounds: {min?: number; max?: number}): {keys: [number, number][]; clamped: number} {
  let clamped = 0
  const clamp = (value: number): number => {
    let next = value
    if (bounds.min !== undefined && next < bounds.min) {
      next = bounds.min
      clamped++
    }
    if (bounds.max !== undefined && next > bounds.max) {
      next = bounds.max
      clamped++
    }
    return round(next)
  }
  return {keys: keys.map(([time, value]) => [time, clamp(value)] as [number, number]), clamped}
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function curveKind(input: CurveInput): string {
  if (typeof input === 'string') return 'easing'
  if (isRecord(input) && typeof input.type === 'string') return input.type
  return 'unknown'
}

function normalizeKeys(keys: readonly (readonly [number, number])[], maxKeyframes: number): {keys: [number, number][]; lossy: boolean; maxError: number} {
  if (!Array.isArray(keys) || keys.length < 1) throw new RangeError('Curve keys must contain at least one [time, value] pair')
  const parsed: [number, number][] = keys.map((pair, index) => {
    if (!Array.isArray(pair) || pair.length !== 2) throw new RangeError(`Curve key ${index} must be [time, value]`)
    const time = finite(pair[0], `keys[${index}].time`)
    const value = finite(pair[1], `keys[${index}].value`)
    if (time < 0 || time > 1) throw new RangeError(`Curve key time must be in [0, 1]: ${time}`)
    return [time, value]
  })
  for (let index = 1; index < parsed.length; index++) if (parsed[index][0] < parsed[index - 1][0]) throw new RangeError('Curve key times must not decrease')
  if (parsed.length <= maxKeyframes) return {keys: parsed, lossy: false, maxError: 0}
  const reduced: [number, number][] = Array.from({length: maxKeyframes}, (_, index) => {
    const time = maxKeyframes === 1 ? 0 : index / (maxKeyframes - 1)
    return [round(time), round(sampleKeys(parsed, time))]
  })
  return {keys: reduced, lossy: true, maxError: maxKeyframeError(parsed, reduced)}
}

type CurveDraft = {
  keys: [number, number][]
  easing: VisualEasing
  lossy: boolean
  maxError: number
  samples: number
  warnings: string[]
  from: number
  to: number
}

type BranchContext = {input: Record<string, unknown>; options: CurveConversionOptions; maxKeyframes: number; tolerance: number}

function easingBranch(input: CurveInput, options: CurveConversionOptions): CurveDraft {
  const item = isRecord(input) ? (input as Record<string, unknown>) : undefined
  const name = typeof input === 'string' ? input : item?.name
  if (typeof name !== 'string' || !easingNameSet.has(name)) throw new RangeError(`Unknown visual easing: ${String(name)}`)
  const from = item?.from === undefined ? (options.from ?? 0) : finite(item.from, 'from')
  const to = item?.to === undefined ? (options.to ?? 1) : finite(item.to, 'to')
  return {
    keys: [
      [0, from],
      [1, to]
    ],
    easing: name as VisualEasing,
    lossy: false,
    maxError: 0,
    samples: 2,
    warnings: [],
    from,
    to
  }
}

function cubicBranch(context: BranchContext): CurveDraft {
  const {input, options, maxKeyframes, tolerance} = context
  const x1 = finite(input.x1, 'x1')
  const y1 = finite(input.y1, 'y1')
  const x2 = finite(input.x2, 'x2')
  const y2 = finite(input.y2, 'y2')
  if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) throw new RangeError('cubic-bezier x coordinates must be between 0 and 1')
  const from = finite(input.from ?? options.from ?? 0, 'from')
  const to = finite(input.to ?? options.to ?? 1, 'to')
  const matched = Object.entries(builtinBeziers).find(([, value]) => value.every((coordinate, index) => Math.abs(coordinate - [x1, y1, x2, y2][index]) < 1e-6))
  if (matched)
    return {
      keys: [
        [0, from],
        [1, to]
      ],
      easing: matched[0] as VisualEasing,
      lossy: false,
      maxError: 0,
      samples: 2,
      warnings: [],
      from,
      to
    }
  const selected = chooseKeyCount(progress => from + (to - from) * cubicBezierCoordinate(cubicBezierProgress(progress, x1, x2), y1, y2), maxKeyframes, tolerance)
  const warnings = selected.maxError > tolerance ? [`cubic-bezier 在 ${maxKeyframes} 个关键帧内的误差 ${selected.maxError} 超过容差 ${tolerance}`] : []
  return {keys: selected.keys, easing: 'linear', lossy: true, maxError: selected.maxError, samples: selected.keys.length, warnings, from, to}
}

function springBranch(context: BranchContext): CurveDraft {
  const {input, maxKeyframes, tolerance} = context
  const spring = input as SpringInput
  const from = finite(spring.from ?? 0, 'from')
  const to = finite(spring.to ?? 1, 'to')
  const initial = finite(spring.initial ?? 0, 'initial')
  const velocity = finite(spring.velocity ?? 1, 'velocity')
  const durationMs = finite(spring.durationMs ?? 1000, 'durationMs')
  if (durationMs <= 0) throw new RangeError('durationMs must be positive')
  const sampler = (progress: number) => from + (to - from) * solveSpring(spring, (progress * durationMs) / 1000, initial, velocity / durationMs)
  const selected = chooseKeyCount(sampler, maxKeyframes, tolerance)
  const warnings = ['弹簧已按固定采样展开为线性关键帧']
  if (selected.maxError > tolerance) warnings.push(`弹簧在 ${maxKeyframes} 个关键帧内的误差 ${selected.maxError} 超过容差 ${tolerance}`)
  return {keys: selected.keys, easing: 'linear', lossy: true, maxError: selected.maxError, samples: selected.keys.length, warnings, from, to}
}

function pointsBranch(input: Record<string, unknown>, options: CurveConversionOptions, maxKeyframes: number): CurveDraft {
  const raw = input.keys ?? input.points
  const normalized = normalizeKeys(raw as readonly (readonly [number, number])[], maxKeyframes)
  const warnings = normalized.lossy ? [`曲线超过 ${maxKeyframes} 个关键帧，已降采样（误差 ${normalized.maxError}）`] : []
  return {keys: normalized.keys, easing: 'linear', lossy: normalized.lossy, maxError: normalized.maxError, samples: normalized.keys.length, warnings, from: options.from ?? 0, to: options.to ?? 1}
}

function curveDraft(...args: [input: CurveInput, options: CurveConversionOptions, maxKeyframes: number, tolerance: number]): CurveDraft {
  const [input, options, maxKeyframes, tolerance] = args
  if (typeof input === 'string' || (isRecord(input) && input.type === 'easing')) return easingBranch(input, options)
  if (!isRecord(input)) throw new RangeError(`Unsupported curve input: ${JSON.stringify(input)}`)
  const context = {input, options, maxKeyframes, tolerance}
  if (input.type === 'cubic-bezier') return cubicBranch(context)
  if (input.type === 'spring') return springBranch(context)
  if (input.type === 'points' || input.type === 'keys') return pointsBranch(input, options, maxKeyframes)
  throw new RangeError(`Unsupported curve input: ${JSON.stringify(input)}`)
}

/** Convert an authoring curve into a bounded, host-compatible track. */
export function convertCurve(input: CurveInput, options: CurveConversionOptions = {}): CurveConversion {
  const bounds = propertyBounds(options.property)
  const property = options.property ?? 'opacity'
  if (!Object.prototype.hasOwnProperty.call(VISUAL.properties, property) && options.property) throw new RangeError(`Unknown visual property: ${property}`)
  const maxKeyframes = Math.min(VISUAL.limits.keyframes, Math.max(2, Math.floor(options.maxKeyframes ?? 64)))
  const tolerance = finite(options.tolerance ?? 0.005, 'tolerance')
  if (tolerance < 0) throw new RangeError('tolerance must not be negative')
  const draft = curveDraft(input, options, maxKeyframes, tolerance)
  const bounded = applyBounds(draft.keys, bounds)
  const warnings = [...draft.warnings]
  if (bounded.clamped > 0) warnings.push(`有 ${bounded.clamped} 个值被裁剪到属性 ${property} 的允许范围`)
  return {
    track: {target: options.target ?? 'self.content', property, keys: bounded.keys, easing: draft.easing, mode: 'continuous'},
    report: {kind: curveKind(input), lossy: draft.lossy, maxError: draft.maxError, samples: draft.samples, warnings, source: input}
  }
}

/** One budget measurement for an authoring limit. */
export type BudgetMeasurement = {
  used: number
  limit: number
  ratio: number
  remaining: number
}

/** A human-readable budget hint with a stable machine code. */
export type BudgetHint = {
  severity: 'warning' | 'error'
  code: string
  path: string
  label: string
  used: number
  limit: number
  ratio: number
  message: string
}

export type VisualBudgetReport = {
  category: 'effects' | 'widgets' | 'layouts' | 'presets'
  metrics: Record<string, BudgetMeasurement>
  hints: BudgetHint[]
}

const BUDGET_HINT_RATIO = 0.8

function measurement(used: number, limit: number): BudgetMeasurement {
  let ratio = 0
  if (limit <= 0) ratio = used > 0 ? Infinity : 0
  else ratio = used / limit
  return {used, limit, ratio, remaining: Math.max(0, limit - used)}
}

function addMetric(...args: [metrics: Record<string, BudgetMeasurement>, name: string, used: number, limit: number]): void {
  const [metrics, name, used, limit] = args
  metrics[name] = measurement(used, limit)
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

function countKeys(value: unknown): number {
  const item = asRecord(value)
  return item ? Object.keys(item).length : 0
}

function sumLength(list: readonly unknown[], field: string): number {
  let total = 0
  for (const item of list) total += asArray(asRecord(item)?.[field]).length
  return total
}

function maxLength(list: readonly unknown[], field: string): number {
  let max = 0
  for (const item of list) max = Math.max(max, asArray(asRecord(item)?.[field]).length)
  return max
}

function nodeDepth(nodes: unknown): number {
  const inputs = new Map<string, string[]>()
  for (const value of asArray(nodes)) {
    const node = asRecord(value)
    if (!node || typeof node.id !== 'string') continue
    inputs.set(
      node.id,
      asArray(node.inputs).filter((item): item is string => typeof item === 'string')
    )
  }
  const depths = new Map<string, number>()
  const visiting = new Set<string>()
  const visit = (id: string): number => {
    const cached = depths.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return 0
    visiting.add(id)
    let deepest = 1
    for (const input of inputs.get(id) ?? []) deepest = Math.max(deepest, visit(input) + 1)
    visiting.delete(id)
    depths.set(id, deepest)
    return deepest
  }
  let max = 0
  for (const id of inputs.keys()) max = Math.max(max, visit(id))
  return max
}

function treeSize(root: unknown): {nodes: number; depth: number} {
  const node = asRecord(root)
  if (!node) return {nodes: 0, depth: 0}
  let nodes = 1
  let depth = 1
  for (const child of asArray(node.children)) {
    const size = treeSize(child)
    nodes += size.nodes
    depth = Math.max(depth, size.depth + 1)
  }
  return {nodes, depth}
}

function inferCategory(document: Record<string, unknown>): 'effects' | 'widgets' | 'layouts' | 'presets' {
  if (typeof document.accessibleName === 'string' || (document.root !== undefined && document.surface === undefined)) return 'widgets'
  if (Array.isArray(document.tracks) || document.match !== undefined) return 'effects'
  if (typeof document.surface === 'string') return 'layouts'
  return 'presets'
}

function pushHint(...args: [hints: BudgetHint[], code: string, path: string, label: string, value: BudgetMeasurement]): void {
  const [hints, code, path, label, value] = args
  if (value.ratio < BUDGET_HINT_RATIO && value.used <= value.limit) return
  const over = value.used > value.limit
  const severity = over ? 'error' : 'warning'
  const prefix = over ? '超出' : '接近'
  hints.push({
    severity,
    code,
    path,
    label,
    ...value,
    message: `${prefix}预算：${label} ${value.used}/${value.limit}（${Math.round(value.ratio * 100)}%）`
  })
}

function addEffectMetrics(document: Record<string, unknown>, metrics: Record<string, BudgetMeasurement>): void {
  const tracks = asArray(document.tracks)
  const paths = asArray(document.paths)
  const masks = asArray(document.masks)
  const states = asRecord(document.states)
  const gestures = asArray(document.gestures)
  const limits = VISUAL.limits
  addMetric(metrics, 'tracks', tracks.length, limits.tracks)
  addMetric(metrics, 'keyframes', sumLength(tracks, 'keys'), limits.keyframes)
  addMetric(metrics, 'nodes', asArray(document.nodes).length, limits.nodes)
  addMetric(metrics, 'depth', nodeDepth(document.nodes), limits.depth)
  addMetric(metrics, 'paths', paths.length, limits.paths)
  addMetric(metrics, 'pathPoints', maxLength(paths, 'points'), limits.pathPoints)
  addMetric(metrics, 'masks', masks.length, limits.masks)
  addMetric(metrics, 'gradientStops', maxLength(masks, 'stops'), limits.gradientStops)
  addMetric(metrics, 'states', asArray(states?.states).length, limits.states)
  addMetric(metrics, 'transitions', asArray(states?.transitions).length, limits.transitions)
  addMetric(metrics, 'gestures', gestures.length, limits.gestures)
  addMetric(metrics, 'bindings', sumLength(gestures, 'bindings'), limits.bindings)
}

function addWidgetMetrics(document: Record<string, unknown>, metrics: Record<string, BudgetMeasurement>): void {
  const size = treeSize(document.root)
  const gestures = asArray(document.gestures)
  addMetric(metrics, 'layoutNodes', size.nodes, VISUAL.limits.layoutNodes)
  addMetric(metrics, 'depth', size.depth, VISUAL.limits.depth)
  addMetric(metrics, 'gestures', gestures.length, VISUAL.limits.gestures)
  addMetric(metrics, 'bindings', sumLength(gestures, 'bindings'), VISUAL.limits.bindings)
}

function addLayoutMetrics(document: Record<string, unknown>, metrics: Record<string, BudgetMeasurement>): void {
  const breakpoints = asArray(document.breakpoints)
  const roots = [document.root, ...breakpoints.map(point => asRecord(point)?.root)]
  let nodes = 0
  let depth = 0
  for (const root of roots) {
    const size = treeSize(root)
    nodes += size.nodes
    depth = Math.max(depth, size.depth)
  }
  addMetric(metrics, 'layoutNodes', nodes, VISUAL.limits.layoutNodes)
  addMetric(metrics, 'depth', depth, VISUAL.limits.depth)
  addMetric(metrics, 'breakpoints', breakpoints.length, VISUAL.limits.breakpoints)
}

function addPresetMetrics(document: Record<string, unknown>, metrics: Record<string, BudgetMeasurement>): void {
  const variants = asArray(document.variants)
  let entries = Math.max(countKeys(document.bindings), countKeys(document.params))
  for (const variant of variants) {
    const item = asRecord(variant)
    if (!item) continue
    entries = Math.max(entries, countKeys(item.bindings), countKeys(item.params))
  }
  addMetric(metrics, 'presetEntries', entries, VISUAL.limits.presetEntries)
  addMetric(metrics, 'variants', variants.length, VISUAL.limits.variants)
}

/** Estimate visual document budgets without duplicating the host validator. */
export function analyzeVisualBudget(document: unknown, category?: 'effects' | 'widgets' | 'layouts' | 'presets'): VisualBudgetReport {
  if (!isRecord(document)) throw new TypeError('Visual document must be an object')
  const key = category ?? inferCategory(document)
  const metrics: Record<string, BudgetMeasurement> = {}
  addMetric(metrics, 'documentBytes', new TextEncoder().encode(JSON.stringify(document)).length, VISUAL.limits.documentBytes)
  addMetric(metrics, 'params', asArray(document.params).length, VISUAL.limits.params)
  if (key === 'effects') addEffectMetrics(document, metrics)
  else if (key === 'widgets') addWidgetMetrics(document, metrics)
  else if (key === 'layouts') {
    if (isVisualDerivedLayoutDocument(document)) {
      const expanded = expandVisualLayoutDocument(document)
      if (expanded.ok) addLayoutMetrics(expanded.document, metrics)
      else addMetric(metrics, 'layoutNodes', 0, VISUAL.limits.layoutNodes)
    } else addLayoutMetrics(document, metrics)
  } else addPresetMetrics(document, metrics)
  const hints: BudgetHint[] = []
  for (const [name, value] of Object.entries(metrics)) pushHint(hints, `visual.${name}`, `document.${name}`, `视觉文档 ${name}`, value)
  return {category: key, metrics, hints}
}

/** Reasons shown when a preview scenario falls back from optional host capabilities. */
export type PreviewFallbackReason = 'fixed-clock' | 'no-cover' | 'no-audio-bands' | 'no-gpu' | 'reduced-motion' | 'long-text'

/** Scenario toggles supported by author previews. */
export type PreviewScenario = {
  fixedClock?: boolean
  cover?: boolean
  bands?: boolean
  gpu?: boolean
  reducedMotion?: boolean
  longText?: boolean
}

/** Effect inspection used to decide preview fallbacks before sampling. */
export type PreviewInspection = {
  drivers?: readonly string[]
  inputs?: readonly string[]
  capabilities?: readonly string[]
  hasDrawing?: boolean
}

export type PreviewScenarioState = {
  inputs: Record<string, number | string | undefined>
  fallbackReasons: PreviewFallbackReason[]
  mode: 'auto' | 'base'
  hideCover: boolean
  fixedClock: boolean
  reducedMotion: boolean
  longText: boolean
}

function usesPrefix(inspection: PreviewInspection, prefix: string): boolean {
  return [...(inspection.drivers ?? []), ...(inspection.inputs ?? [])].some(name => name.startsWith(prefix))
}

/** Resolve preview degradation choices without synthesizing unavailable data. */
export function previewScenario(scenario: PreviewScenario, inspection: PreviewInspection = {}): PreviewScenarioState {
  const fixedClock = scenario.fixedClock !== false
  const cover = scenario.cover !== false
  const bands = scenario.bands === true
  const gpu = scenario.gpu !== false
  const reducedMotion = scenario.reducedMotion === true
  const longText = scenario.longText === true
  const inputs: Record<string, number | string | undefined> = {}
  const reasons: PreviewFallbackReason[] = []
  if (fixedClock) reasons.push('fixed-clock')
  if (!cover) {
    reasons.push('no-cover')
    if (usesPrefix(inspection, 'artwork.')) inputs['artwork.snapshot'] = 0
  }
  if (!bands && usesPrefix(inspection, 'audio.')) reasons.push('no-audio-bands')
  if (!gpu) reasons.push('no-gpu')
  if (reducedMotion) reasons.push('reduced-motion')
  if (longText) reasons.push('long-text')
  const mode: 'auto' | 'base' = fixedClock || !gpu ? 'base' : 'auto'
  return {inputs, fallbackReasons: reasons, mode, hideCover: !cover, fixedClock, reducedMotion, longText}
}
