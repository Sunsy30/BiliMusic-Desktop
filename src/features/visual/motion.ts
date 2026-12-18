/* eslint-disable sonarjs/cognitive-complexity, sonarjs/no-nested-conditional -- Property composition and closed-set easing dispatch use explicit finite tables. */
import {VISUAL} from '@bilimusic/plugin-sdk/contract'

export type VisualRuntimeErrorCode = 'invalid_document' | 'budget_exceeded' | 'unsupported_capability' | 'invalid_reference' | 'writer_conflict' | 'invalid_action' | 'permission_denied' | 'stale_session' | 'released' | 'invalid_state' | 'invalid_gesture' | 'render_failed' | 'internal'

export class VisualRuntimeError extends Error {
  readonly code: VisualRuntimeErrorCode
  readonly detail?: string

  constructor(code: VisualRuntimeErrorCode, message: string, detail?: string) {
    super(message)
    this.name = 'VisualRuntimeError'
    this.code = code
    this.detail = detail
  }
}

export type VisualPropertyName = keyof typeof VISUAL.properties
export type VisualEasingName = (typeof VISUAL.easings)[number]
export type VisualPropertySpec = {
  readonly kind: 'number' | 'color'
  readonly unit: string
  readonly min?: number
  readonly max?: number
}

const propertyCatalog = VISUAL.properties as unknown as Readonly<Record<string, VisualPropertySpec>>
const easingCatalog = new Set<string>(VISUAL.easings as readonly string[])

export function visualPropertySpec(property: string): VisualPropertySpec | undefined {
  return Object.hasOwn(propertyCatalog, property) ? propertyCatalog[property] : undefined
}

export function isVisualProperty(property: string): property is VisualPropertyName {
  return Object.hasOwn(propertyCatalog, property)
}

export function isVisualEasing(value: string): value is VisualEasingName {
  return easingCatalog.has(value)
}

export type VisualRgba = {readonly r: number; readonly g: number; readonly b: number; readonly a: number}

const visualColorPattern = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const visualRgbaPattern = /^rgba\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(0|1|0?\.\d+|1\.0+)\s*\)$/

export function parseVisualColor(value: string): VisualRgba {
  if (typeof value !== 'string') throw new VisualRuntimeError('invalid_document', 'Invalid visual color')
  let r: number
  let g: number
  let b: number
  let a: number
  if (visualColorPattern.test(value)) {
    let hex = value.slice(1)
    if (hex.length === 3 || hex.length === 4) hex = [...hex].map(char => char + char).join('')
    r = Number.parseInt(hex.slice(0, 2), 16)
    g = Number.parseInt(hex.slice(2, 4), 16)
    b = Number.parseInt(hex.slice(4, 6), 16)
    a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1
  } else {
    const match = visualRgbaPattern.exec(value)
    if (!match) throw new VisualRuntimeError('invalid_document', 'Invalid visual color')
    r = Number(match[1])
    g = Number(match[2])
    b = Number(match[3])
    a = Number(match[4])
    if (r > 255 || g > 255 || b > 255) throw new VisualRuntimeError('invalid_document', 'Invalid visual color')
  }
  return Object.freeze({r, g, b, a})
}

export function tryParseVisualColor(value: unknown): VisualRgba | null {
  if (typeof value !== 'string' || (!visualColorPattern.test(value) && !visualRgbaPattern.test(value))) return null
  try {
    return parseVisualColor(value)
  } catch {
    return null
  }
}

export function formatVisualColor(color: VisualRgba): string {
  const channel = (value: number) => Math.max(0, Math.min(255, Math.round(value)))
  const alpha = Math.max(0, Math.min(1, color.a))
  return `rgba(${channel(color.r)}, ${channel(color.g)}, ${channel(color.b)}, ${Number(alpha.toFixed(4))})`
}

export function mixVisualColor(from: VisualRgba, to: VisualRgba, progress: number): VisualRgba {
  const t = Number.isFinite(progress) ? progress : 0
  const mix = (left: number, right: number, min: number, max: number) => Math.max(min, Math.min(max, left + (right - left) * t))
  return Object.freeze({
    r: mix(from.r, to.r, 0, 255),
    g: mix(from.g, to.g, 0, 255),
    b: mix(from.b, to.b, 0, 255),
    a: mix(from.a, to.a, 0, 1)
  })
}

export function interpolateVisualColor(from: string, to: string, progress: number): string {
  return formatVisualColor(mixVisualColor(parseVisualColor(from), parseVisualColor(to), progress))
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return value < 0 ? 0 : value > 1 ? 1 : value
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
    const sample = cubicBezierCoordinate(middle, p1, p2)
    if (sample < x) low = middle
    else high = middle
  }
  return (low + high) / 2
}

function bezierEasing(x: number, x1: number, y1: number, x2: number, y2: number): number {
  return cubicBezierCoordinate(cubicBezierProgress(x, x1, x2), y1, y2)
}

function bounceOut(t: number): number {
  const n1 = 7.5625
  const d1 = 2.75
  if (t < 1 / d1) return n1 * t * t
  if (t < 2 / d1) {
    const shifted = t - 1.5 / d1
    return n1 * shifted * shifted + 0.75
  }
  if (t < 2.5 / d1) {
    const shifted = t - 2.25 / d1
    return n1 * shifted * shifted + 0.9375
  }
  const shifted = t - 2.625 / d1
  return n1 * shifted * shifted + 0.984375
}

export function easingValue(easing: string, progress: number): number {
  const t = clamp01(progress)
  switch (easing) {
    case 'linear':
      return t
    case 'ease':
      return bezierEasing(t, 0.25, 0.1, 0.25, 1)
    case 'ease-in':
      return bezierEasing(t, 0.42, 0, 1, 1)
    case 'ease-out':
      return bezierEasing(t, 0, 0, 0.58, 1)
    case 'ease-in-out':
      return bezierEasing(t, 0.42, 0, 0.58, 1)
    case 'step-start':
      return 1
    case 'step-end':
      return t < 1 ? 0 : 1
    case 'cubic-out':
      return bezierEasing(t, 0.22, 1, 0.36, 1)
    case 'cubic-in-out':
      return bezierEasing(t, 0.65, 0, 0.35, 1)
    case 'back-out': {
      const c1 = 1.70158
      const c3 = c1 + 1
      const shifted = t - 1
      return 1 + c3 * shifted * shifted * shifted + c1 * shifted * shifted
    }
    case 'bounce-out':
      return bounceOut(t)
    case 'elastic-out': {
      if (t === 0 || t === 1) return t
      return Math.pow(2, -10 * t) * Math.sin((t * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1
    }
    default:
      return t
  }
}

export function cssEasingForVisualEasing(easing: string): string | undefined {
  switch (easing) {
    case 'linear':
    case 'ease':
    case 'ease-in':
    case 'ease-out':
    case 'ease-in-out':
    case 'step-start':
    case 'step-end':
      return easing
    case 'cubic-out':
      return 'cubic-bezier(0.22, 1, 0.36, 1)'
    case 'cubic-in-out':
      return 'cubic-bezier(0.65, 0, 0.35, 1)'
    default:
      return undefined
  }
}

export type VisualCssGroup = 'transform' | 'opacity' | 'filter' | 'clip-path' | 'border-radius' | 'stroke-width' | 'offset-distance' | 'color' | 'fill' | 'stroke' | 'background-color' | 'border-color' | `semantic:${string}`

const transformedProperties = new Set(['scale', 'translateX', 'translateY', 'translateZ', 'rotate', 'rotateX', 'rotateY'])
const filteredProperties = new Set(['blurPx', 'brightness', 'saturation'])
const colorProperties = new Set(['color', 'fill', 'stroke', 'backgroundColor', 'borderColor'])

export function visualPropertyGroup(property: string): VisualCssGroup {
  if (transformedProperties.has(property)) return 'transform'
  if (filteredProperties.has(property)) return 'filter'
  if (colorProperties.has(property)) {
    if (property === 'backgroundColor') return 'background-color'
    if (property === 'borderColor') return 'border-color'
    return property as VisualCssGroup
  }
  switch (property) {
    case 'opacity':
      return 'opacity'
    case 'clipProgress':
      return 'clip-path'
    case 'radiusPx':
      return 'border-radius'
    case 'strokeWidth':
      return 'stroke-width'
    case 'offsetDistance':
      return 'offset-distance'
    case 'progress':
    case 'value':
      return `semantic:${property}`
    default:
      return `semantic:${property}`
  }
}

export function reducedMotionKeepsProperty(property: string): boolean {
  return property === 'opacity' || property === 'translateX' || property === 'translateY' || property === 'clipProgress' || property === 'progress' || colorProperties.has(property)
}

function transformValue(property: string, value: number): string {
  switch (property) {
    case 'scale':
      return `scale(${value})`
    case 'translateX':
      return `translate3d(${value}px, 0px, 0px)`
    case 'translateY':
      return `translate3d(0px, ${value}px, 0px)`
    case 'translateZ':
      return `translate3d(0px, 0px, ${value}px)`
    case 'rotate':
      return `rotate(${value}deg)`
    case 'rotateX':
      return `rotateX(${value}deg)`
    case 'rotateY':
      return `rotateY(${value}deg)`
    default:
      return ''
  }
}

function filterValue(property: string, value: number): string {
  switch (property) {
    case 'blurPx':
      return `blur(${value}px)`
    case 'brightness':
      return `brightness(${value})`
    case 'saturation':
      return `saturate(${value})`
    default:
      return ''
  }
}

function numericValue(value: number | string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return value
}

export function composeVisualCssGroup(group: VisualCssGroup, values: ReadonlyMap<string, number | string>): string | undefined {
  if (group.startsWith('semantic:')) return undefined
  if (group === 'transform') {
    const x = numericValue(values.get('translateX') ?? 0)
    const y = numericValue(values.get('translateY') ?? 0)
    const z = numericValue(values.get('translateZ') ?? 0)
    const parts: string[] = []
    if (values.has('translateX') || values.has('translateY') || values.has('translateZ')) parts.push(`translate3d(${x}px, ${y}px, ${z}px)`)
    if (values.has('scale')) parts.push(transformValue('scale', numericValue(values.get('scale') ?? 1)))
    if (values.has('rotate')) parts.push(transformValue('rotate', numericValue(values.get('rotate') ?? 0)))
    if (values.has('rotateX')) parts.push(transformValue('rotateX', numericValue(values.get('rotateX') ?? 0)))
    if (values.has('rotateY')) parts.push(transformValue('rotateY', numericValue(values.get('rotateY') ?? 0)))
    return parts.length ? parts.join(' ') : undefined
  }
  if (group === 'filter') {
    const parts: string[] = []
    for (const property of ['blurPx', 'brightness', 'saturation']) {
      if (values.has(property)) parts.push(filterValue(property, numericValue(values.get(property) ?? 0)))
    }
    return parts.length ? parts.join(' ') : undefined
  }
  if (group === 'opacity') return String(numericValue(values.get('opacity') ?? 1))
  if (group === 'clip-path') return `inset(0 ${(1 - clamp01(numericValue(values.get('clipProgress') ?? 0))) * 100}% 0 0)`
  if (group === 'border-radius') return `${numericValue(values.get('radiusPx') ?? 0)}px`
  if (group === 'stroke-width') return `${numericValue(values.get('strokeWidth') ?? 0)}px`
  if (group === 'offset-distance') return `${clamp01(numericValue(values.get('offsetDistance') ?? 0)) * 100}%`
  const colorKey = group === 'background-color' ? 'backgroundColor' : group === 'border-color' ? 'borderColor' : group === 'color' ? 'color' : group === 'fill' ? 'fill' : group === 'stroke' ? 'stroke' : undefined
  if (colorKey) {
    const raw = values.get(colorKey)
    if (typeof raw !== 'string') return undefined
    const parsed = tryParseVisualColor(raw)
    return parsed ? formatVisualColor(parsed) : undefined
  }
  return undefined
}

export type VisualWaapiProperty = {readonly key: string; readonly value: number | string}

export function visualPropertyForWaapi(property: string, value: number | string): VisualWaapiProperty | undefined {
  if (transformedProperties.has(property)) return {key: 'transform', value: transformValue(property, numericValue(value))}
  if (filteredProperties.has(property)) return {key: 'filter', value: filterValue(property, numericValue(value))}
  switch (property) {
    case 'opacity':
      return {key: 'opacity', value: numericValue(value)}
    case 'clipProgress':
      return {key: 'clipPath', value: `inset(0 ${(1 - clamp01(numericValue(value))) * 100}% 0 0)`}
    case 'radiusPx':
      return {key: 'borderRadius', value: `${numericValue(value)}px`}
    case 'strokeWidth':
      return {key: 'strokeWidth', value: `${numericValue(value)}px`}
    case 'offsetDistance':
      return {key: 'offsetDistance', value: `${clamp01(numericValue(value)) * 100}%`}
    case 'color':
      return {key: 'color', value: formatOrRawColor(value)}
    case 'fill':
      return {key: 'fill', value: formatOrRawColor(value)}
    case 'stroke':
      return {key: 'stroke', value: formatOrRawColor(value)}
    case 'backgroundColor':
      return {key: 'backgroundColor', value: formatOrRawColor(value)}
    case 'borderColor':
      return {key: 'borderColor', value: formatOrRawColor(value)}
    default:
      return undefined
  }
}

function formatOrRawColor(value: number | string): string {
  if (typeof value !== 'string') return 'rgba(0, 0, 0, 0)'
  const parsed = tryParseVisualColor(value)
  return parsed ? formatVisualColor(parsed) : value
}

export function prefersReducedMotion(scope?: VisualSchedulerScope): boolean {
  const source = scope ?? (typeof window !== 'undefined' ? window : undefined)
  try {
    return typeof source?.matchMedia === 'function' ? Boolean(source.matchMedia('(prefers-reduced-motion: reduce)').matches) : false
  } catch {
    return false
  }
}

export type VisualMediaQueryList = {
  readonly matches: boolean
  addEventListener?: (type: string, listener: (event: {matches: boolean}) => void) => void
  removeEventListener?: (type: string, listener: (event: {matches: boolean}) => void) => void
  addListener?: (listener: (event: {matches: boolean}) => void) => void
  removeListener?: (listener: (event: {matches: boolean}) => void) => void
}

export type VisualSchedulerScope = {
  requestAnimationFrame?: (callback: (time: number) => void) => number
  cancelAnimationFrame?: (handle: number) => void
  setTimeout?: (callback: () => void, delay: number) => unknown
  clearTimeout?: (handle: unknown) => void
  now?: () => number
  matchMedia?: (query: string) => VisualMediaQueryList
}

export interface VisualStyleLike {
  setProperty(name: string, value: string, priority?: string): void
  removeProperty(name: string): string
  getPropertyValue(name: string): string
  getPropertyPriority?(name: string): string
}

export interface VisualAnimationLike {
  play?: () => void
  pause?: () => void
  cancel?: () => void
  finish?: () => void
  currentTime?: number | null
  playbackRate?: number
  playState?: string
  onfinish?: ((event?: unknown) => void) | null
  oncancel?: ((event?: unknown) => void) | null
  finished?: Promise<unknown>
  effect?: {updateTiming?: (timing: Record<string, unknown>) => void}
}

export type VisualKeyframe = Record<string, number | string>

export interface VisualElementLike {
  style?: VisualStyleLike
  animate?: (keyframes: readonly VisualKeyframe[], options: Record<string, unknown>) => VisualAnimationLike
  isConnected?: boolean
}

export interface VisualTargetAdapter {
  element?: VisualElementLike
  write?: (property: string, value: number | string, detail: {group: string; cssValue?: string}) => void
  restore?: (group: string) => void
}

export type VisualTargetBinding = VisualElementLike | VisualTargetAdapter

export function visualTargetElement(binding: VisualTargetBinding | undefined): VisualElementLike | undefined {
  if (!binding) return undefined
  if ('element' in binding && binding.element) return binding.element
  if ('style' in binding || 'animate' in binding) return binding
  return undefined
}

function isTargetAdapter(binding: VisualTargetBinding): binding is VisualTargetAdapter {
  return typeof (binding as VisualTargetAdapter).write === 'function' || typeof (binding as VisualTargetAdapter).restore === 'function'
}

type WriterEntry = {
  ownerId: string
  target: VisualTargetBinding
  elementKey: object
  group: VisualCssGroup
  values: Map<string, number | string>
  original?: {value: string; priority: string}
  active: boolean
  lease: VisualWriterLease
}

export interface VisualWriterLease {
  readonly group: VisualCssGroup
  readonly active: boolean
  set(property: string, value: number | string): void
  remove(property: string): void
  release(options?: {restore?: boolean}): void
}

function targetEntity(binding: VisualTargetBinding): object {
  if ('element' in binding && binding.element) return binding.element
  return binding
}

function adapterOf(binding: VisualTargetBinding): VisualTargetAdapter | undefined {
  return isTargetAdapter(binding) ? binding : undefined
}

export class VisualWriterRegistry {
  private readonly entries = new WeakMap<object, Map<string, WriterEntry>>()
  private activeCount = 0

  get activeLeases(): number {
    return this.activeCount
  }

  acquire(target: VisualTargetBinding, ownerId: string, group: VisualCssGroup): VisualWriterLease | null {
    const entity = targetEntity(target)
    let groups = this.entries.get(entity)
    if (!groups) {
      groups = new Map()
      this.entries.set(entity, groups)
    }
    const current = groups.get(group)
    if (current) {
      if (current.active && current.ownerId === ownerId) return current.lease
      if (current.active) return null
    }
    const element = visualTargetElement(target)
    let original: {value: string; priority: string} | undefined
    if (element?.style && !group.startsWith('semantic:')) {
      const style = element.style
      original = {
        value: style.getPropertyValue(group),
        priority: typeof style.getPropertyPriority === 'function' ? style.getPropertyPriority(group) : ''
      }
    }
    const entry = {} as WriterEntry
    entry.ownerId = ownerId
    entry.target = target
    entry.elementKey = entity
    entry.group = group
    entry.values = new Map()
    entry.original = original
    entry.active = true
    const lease: VisualWriterLease = {
      get group() {
        return group
      },
      get active() {
        return entry.active
      },
      set: (property, value) => {
        if (!entry.active) return
        entry.values.set(property, value)
        this.publish(entry)
      },
      remove: property => {
        if (!entry.active) return
        if (!entry.values.delete(property)) return
        if (entry.values.size === 0) lease.release()
        else this.publish(entry)
      },
      release: options => {
        this.releaseEntry(entry, options?.restore !== false)
      }
    }
    entry.lease = lease
    groups.set(group, entry)
    this.activeCount++
    return lease
  }

  private publish(entry: WriterEntry): void {
    if (!entry.active) return
    const adapter = adapterOf(entry.target)
    const element = visualTargetElement(entry.target)
    if (entry.group.startsWith('semantic:')) {
      if (!adapter?.write) return
      for (const [property, value] of entry.values) adapter.write(property, value, {group: entry.group})
      return
    }
    const cssValue = composeVisualCssGroup(entry.group, entry.values)
    if (cssValue === undefined) return
    if (adapter?.write) {
      let latestProperty: string | undefined
      for (const property of entry.values.keys()) latestProperty = property
      if (latestProperty !== undefined) adapter.write(latestProperty, entry.values.get(latestProperty) as number | string, {group: entry.group, cssValue})
      return
    }
    if (element?.style) element.style.setProperty(entry.group, cssValue)
  }

  private releaseEntry(entry: WriterEntry, restore: boolean): void {
    if (!entry.active) return
    entry.active = false
    entry.values.clear()
    const groups = this.entries.get(entry.elementKey)
    if (groups?.get(entry.group) === entry) groups.delete(entry.group)
    if (this.activeCount > 0) this.activeCount--
    const adapter = adapterOf(entry.target)
    const element = visualTargetElement(entry.target)
    if (!restore) return
    try {
      if (adapter?.restore) {
        adapter.restore(entry.group)
        return
      }
      const style = element?.style
      if (!style || entry.group.startsWith('semantic:')) return
      if (entry.original && (entry.original.value || entry.original.priority)) style.setProperty(entry.group, entry.original.value, entry.original.priority)
      else style.removeProperty(entry.group)
    } catch {
      // Restoring a detached or already disposed target must not leak resources.
    }
  }
}

const sharedWriterRegistry = new VisualWriterRegistry()

export function getSharedVisualWriterRegistry(): VisualWriterRegistry {
  return sharedWriterRegistry
}

export function createVisualWriterRegistry(): VisualWriterRegistry {
  return new VisualWriterRegistry()
}
