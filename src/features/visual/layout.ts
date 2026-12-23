import {
  VISUAL,
  parseLayoutPresentation,
  VISUAL_BUILTIN_LAYOUTS as SHARED_BUILTIN_LAYOUTS,
  expandVisualLayoutDocument as expandSharedVisualLayoutDocument,
  getVisualBuiltinLayout as getSharedVisualBuiltinLayout,
  isVisualDerivedLayoutDocument as sharedIsVisualDerivedLayoutDocument,
  listVisualBuiltinLayouts as listSharedVisualBuiltinLayouts,
  parseVisualBuiltinLayoutReference as parseSharedBuiltinLayoutReference,
  resolveVisualBuiltinLayout as resolveSharedBuiltinLayout,
  visualBuiltinLayoutReference as sharedBuiltinLayoutReference
} from '../../../packages/plugin-sdk/contract.mjs'
import {hostControlCapability} from './controlRegistry'
import type {VisualEffectiveEntry, VisualUnavailableReason} from './rules'

export type VisualLayoutSpacing = 'none' | 'small' | 'medium' | 'large' | number
export type VisualLayoutAlign = 'start' | 'center' | 'end' | 'stretch'
export type VisualLayoutJustify = 'start' | 'center' | 'end' | 'between'
export type VisualLayoutAnchor = 'top-left' | 'top' | 'top-right' | 'left' | 'center' | 'right' | 'bottom-left' | 'bottom' | 'bottom-right'
export type VisualLayoutNodeType = 'row' | 'column' | 'stack' | 'grid' | 'absolute' | 'region' | 'component' | 'widget' | 'space' | 'canvas'
export type VisualLayoutValue = number | boolean | string
export type VisualLayoutScalarMap = Readonly<Record<string, VisualLayoutValue>>

export type VisualLayoutNode = {
  readonly type: VisualLayoutNodeType
  readonly id?: string
  readonly grow?: number
  readonly width?: number
  readonly height?: number
  readonly minWidth?: number
  readonly maxWidth?: number
  readonly minHeight?: number
  readonly maxHeight?: number
  readonly safeArea?: boolean
  readonly clip?: boolean
  readonly gap?: VisualLayoutSpacing
  readonly padding?: VisualLayoutSpacing
  readonly align?: VisualLayoutAlign
  readonly justify?: VisualLayoutJustify
  readonly wrap?: boolean
  readonly columns?: number
  readonly minColumnWidth?: number
  readonly anchor?: VisualLayoutAnchor
  readonly accept?: string | readonly string[]
  readonly optional?: boolean
  readonly hidden?: boolean
  readonly requiredAction?: string
  readonly ref?: string
  readonly params?: VisualLayoutScalarMap
  readonly children?: readonly VisualLayoutNode[]
}

export type VisualLayoutBreakpoint = {
  readonly minWidth: number
  readonly maxWidth?: number
  readonly root: VisualLayoutNode
}

export type VisualLayoutDocument = {
  readonly schema: 1
  readonly surface: string
  readonly root: VisualLayoutNode
  readonly presentation?: ReturnType<typeof parseLayoutPresentation>
  readonly breakpoints?: readonly VisualLayoutBreakpoint[]
  readonly platforms?: readonly string[]
  readonly capabilities?: readonly string[]
}

export type VisualLayoutRegion = {
  readonly id: string
  readonly accept: string | readonly string[]
  readonly optional: boolean
  readonly hidden: boolean
  readonly requiredAction?: string
  readonly node: VisualLayoutNode
}

export type VisualLayoutParseResult = {readonly ok: true; readonly layout: VisualLayoutDocument} | {readonly ok: false; readonly reason: string}

export type VisualLayoutOverride = {readonly layoutRef: string; readonly root: VisualLayoutNode}

export type VisualBuiltinLayoutReference = {
  readonly kind: 'builtin'
  readonly surface: string
  readonly version: number
  readonly reference: string
}

export type VisualLayoutDerivedAdjustment =
  | {readonly op: 'replace'; readonly region: string; readonly node: VisualLayoutNode}
  | {readonly op: 'hide'; readonly region: string}
  | {readonly op: 'remove'; readonly region: string}
  | {readonly op: 'move'; readonly region: string; readonly before?: string; readonly after?: string}

export type VisualLayoutDerivedDocument = {
  readonly schema: 1
  readonly surface: string
  readonly base: VisualBuiltinLayoutReference | string
  readonly adjustments: readonly VisualLayoutDerivedAdjustment[]
  readonly platforms?: readonly string[]
  readonly capabilities?: readonly string[]
}

export type VisualBuiltinLayoutRecord = {
  readonly kind: 'builtin'
  readonly schema: 1
  readonly reference: string
  readonly surface: string
  readonly version: number
  readonly title: string
  readonly default: boolean
  readonly document: VisualLayoutDocument
  readonly regions: readonly {
    readonly id: string
    readonly accept: string | readonly string[]
    readonly optional: boolean
    readonly requiredAction?: string
  }[]
  readonly capabilities: readonly string[]
  readonly platforms: readonly string[]
}

export type VisualLayoutExpansionOptions = {
  readonly reference?: string
  readonly manifestPlatforms?: readonly string[]
  readonly manifest?: {
    readonly id: string
    readonly dependencies?: readonly {readonly id: string}[]
    readonly contributes?: {
      readonly layouts?: readonly {readonly id: string}[]
      readonly widgets?: readonly {readonly id: string}[]
      readonly effects?: readonly {readonly id: string}[]
      readonly presets?: readonly {readonly id: string}[]
    }
  }
}

export type VisualLayoutExpansionResult = {readonly ok: true; readonly document: VisualLayoutDocument; readonly base: VisualBuiltinLayoutReference; readonly derived: true} | {readonly ok: false; readonly reason: VisualUnavailableReason; readonly field?: string}

export type ResolvedVisualBuiltinLayout =
  | {
      readonly ok: true
      readonly entry: VisualEffectiveEntry
      readonly layout: VisualLayoutDocument
      readonly surface: string
      readonly version: number
      readonly reference: string
      readonly record: VisualBuiltinLayoutRecord
    }
  | {readonly ok: false; readonly reason: VisualUnavailableReason}

const NODE_TYPES: ReadonlySet<string> = new Set(VISUAL.layoutNodeTypes)
const ROLE_NAMES: ReadonlySet<string> = new Set(Object.keys(VISUAL.roles))
const HOST_CONTROLS: ReadonlySet<string> = new Set(VISUAL.hostControls)
const SURFACES: ReadonlySet<string> = new Set(VISUAL.surfaces)
const ALIGNS: ReadonlySet<string> = new Set(['start', 'center', 'end', 'stretch'])
const JUSTIFIES: ReadonlySet<string> = new Set(['start', 'center', 'end', 'between'])
const ANCHORS: ReadonlySet<string> = new Set(['top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right'])
const SPACING_NAMES: ReadonlySet<string> = new Set(['none', 'small', 'medium', 'large'])
const DANGEROUS = new Set(['__proto__', 'constructor', 'prototype'])
const PARAM_KEY = /^[a-z][a-z0-9_-]{0,63}$/
const REGION_SEGMENT = /^[a-z][a-z0-9_-]{0,63}$/
const SENSITIVE_TOKENS: readonly string[] = VISUAL.sensitiveTokens
const CONTAINERS: ReadonlySet<string> = new Set(['row', 'column', 'stack', 'grid', 'absolute'])
const LIMITS = VISUAL.limits

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function plain(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!plain(value)) throw new Error(field)
  for (const key of Object.keys(value)) if (DANGEROUS.has(key)) throw new Error(`${field}.${key}`)
  return value
}

function finite(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(field)
  return value
}

function integer(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(field)
  return value
}

function text(value: unknown, field: string, max = 160, min = 1): string {
  if (typeof value !== 'string' || value.length < min || value.length > max || value.includes('\0')) throw new Error(field)
  return value
}

function boolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new Error(field)
  return value
}

export function isVisualRegionId(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 128) return false
  const segments = value.split('.')
  return segments.length >= 1 && segments.length <= 3 && segments.every(segment => REGION_SEGMENT.test(segment))
}

export function isPublicVisualParamKey(value: unknown): value is string {
  if (typeof value !== 'string' || DANGEROUS.has(value) || !PARAM_KEY.test(value)) return false
  const lower = value.toLowerCase()
  return !SENSITIVE_TOKENS.some(token => lower.includes(token))
}

export function isPublicVisualScalar(value: unknown): value is VisualLayoutValue {
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'boolean') return true
  if (typeof value !== 'string') return false
  return value.length <= 160 && !/\p{Cc}/u.test(value) && !value.includes('://') && !value.includes('..') && !/[\\/:<>{}]/u.test(value)
}

export function normalizePublicScalarMap(value: unknown, field: string, limit = LIMITS.presetEntries): Record<string, VisualLayoutValue> {
  const raw = record(value, field)
  const entries = Object.entries(raw)
  if (entries.length > limit) throw new Error(field)
  const result: Record<string, VisualLayoutValue> = {}
  for (const [key, entry] of entries) {
    if (!isPublicVisualParamKey(key) || !isPublicVisualScalar(entry)) throw new Error(`${field}.${key}`)
    result[key] = entry
  }
  return result
}

function spacingName(value: string, field: string): string {
  if (!SPACING_NAMES.has(value)) throw new Error(field)
  return value
}

function spacing(value: unknown, field: string): VisualLayoutSpacing {
  return (typeof value === 'string' ? spacingName(value, field) : finite(value, field, 0, 256)) as VisualLayoutSpacing
}

function choice<T extends string>(value: unknown, field: string, values: ReadonlySet<string>): T {
  if (typeof value !== 'string' || !values.has(value)) throw new Error(field)
  return value as T
}

function pointSize(node: Record<string, unknown>, field: string): Record<string, number> {
  const result: Record<string, number> = {}
  const grow = node.grow
  if (grow !== undefined) result.grow = finite(grow, `${field}.grow`, 0, 12)
  for (const key of ['width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight'] as const) {
    if (node[key] !== undefined) result[key] = integer(node[key], `${field}.${key}`, 0, 10000)
  }
  if (typeof result.minWidth === 'number' && typeof result.maxWidth === 'number' && result.minWidth > result.maxWidth) throw new Error(`${field}.minWidth`)
  if (typeof result.minHeight === 'number' && typeof result.maxHeight === 'number' && result.minHeight > result.maxHeight) throw new Error(`${field}.minHeight`)
  if (node.safeArea !== undefined) result.safeArea = boolean(node.safeArea, `${field}.safeArea`) ? 1 : 0
  if (node.clip !== undefined) result.clip = boolean(node.clip, `${field}.clip`) ? 1 : 0
  return result
}

const ALLOWED_FIELDS = new Set(['type', 'id', 'grow', 'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'safeArea', 'clip', 'gap', 'padding', 'align', 'justify', 'wrap', 'columns', 'minColumnWidth', 'anchor', 'accept', 'optional', 'hidden', 'requiredAction', 'ref', 'params', 'children'])

type NormalizeState = {count: number; ids: Set<string>; regions: Set<string>}

function acceptSingle(value: string, field: string): string {
  if (!ROLE_NAMES.has(value)) throw new Error(field)
  return value
}

function acceptList(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) throw new Error(field)
  const seen = new Set<string>()
  const roles: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || !ROLE_NAMES.has(entry) || seen.has(entry)) throw new Error(field)
    seen.add(entry)
    roles.push(entry)
  }
  return roles
}

function acceptValue(value: unknown, field: string): string | readonly string[] {
  return typeof value === 'string' ? acceptSingle(value, field) : acceptList(value, field)
}

const NODE_LAYOUT_FIELDS = ['accept', 'optional', 'hidden', 'requiredAction'] as const
const NODE_CONTAINER_FIELDS = ['gap', 'padding', 'align', 'justify', 'wrap', 'columns', 'minColumnWidth'] as const

type NodeHeader = {readonly raw: Record<string, unknown>; readonly type: VisualLayoutNodeType; readonly node: Record<string, unknown>}

function nodeHeader(value: unknown, field: string, depth: number, state: NormalizeState): NodeHeader {
  if (depth > LIMITS.depth) throw new Error(`${field}.depth`)
  state.count++
  if (state.count > LIMITS.layoutNodes) throw new Error(`${field}.count`)
  const raw = record(value, field)
  for (const key of Object.keys(raw)) if (!ALLOWED_FIELDS.has(key)) throw new Error(`${field}.${key}`)
  const type = choice<VisualLayoutNodeType>(raw.type, `${field}.type`, NODE_TYPES)
  const node: Record<string, unknown> = {type}
  const sized = pointSize(raw, field)
  for (const [key, entry] of Object.entries(sized)) {
    if (key === 'safeArea') node.safeArea = Boolean(entry)
    else if (key === 'clip') node.clip = Boolean(entry)
    else node[key] = entry
  }
  return {raw, type, node}
}

function applyNodeId(raw: Record<string, unknown>, field: string, state: NormalizeState, node: Record<string, unknown>) {
  if (raw.id === undefined) return
  if (!isVisualRegionId(raw.id) || state.ids.has(raw.id)) throw new Error(`${field}.id`)
  state.ids.add(raw.id)
  node.id = raw.id
}

function applyRegionHidden(raw: Record<string, unknown>, field: string, node: Record<string, unknown>) {
  if (raw.hidden === undefined) return
  const hidden = boolean(raw.hidden, `${field}.hidden`)
  if (hidden && node.requiredAction !== undefined) throw new Error(`${field}.hidden`)
  if (hidden) node.hidden = true
}

function applyRegionFields(raw: Record<string, unknown>, type: VisualLayoutNodeType, field: string, node: Record<string, unknown>, state: NormalizeState) {
  if (type !== 'region') {
    for (const key of NODE_LAYOUT_FIELDS) if (raw[key] !== undefined) throw new Error(`${field}.${key}`)
    return
  }
  const id = raw.id
  if (typeof id !== 'string' || !isVisualRegionId(id)) throw new Error(`${field}.id`)
  if (state.regions.has(id)) throw new Error(`${field}.id`)
  state.regions.add(id)
  node.accept = acceptValue(raw.accept, `${field}.accept`)
  if (raw.optional !== undefined) node.optional = boolean(raw.optional, `${field}.optional`)
  if (raw.requiredAction !== undefined) node.requiredAction = choice(raw.requiredAction, `${field}.requiredAction`, HOST_CONTROLS)
  applyRegionHidden(raw, field, node)
}

function applyContainerFields(raw: Record<string, unknown>, field: string, node: Record<string, unknown>) {
  for (const key of ['gap', 'padding'] as const) if (raw[key] !== undefined) node[key] = spacing(raw[key], `${field}.${key}`)
  if (raw.align !== undefined) node.align = choice<VisualLayoutAlign>(raw.align, `${field}.align`, ALIGNS)
  if (raw.justify !== undefined) node.justify = choice<VisualLayoutJustify>(raw.justify, `${field}.justify`, JUSTIFIES)
  if (raw.wrap !== undefined) node.wrap = boolean(raw.wrap, `${field}.wrap`)
  if (raw.columns !== undefined) node.columns = integer(raw.columns, `${field}.columns`, 1, 12)
  if (raw.minColumnWidth !== undefined) node.minColumnWidth = integer(raw.minColumnWidth, `${field}.minColumnWidth`, 80, 600)
  if (raw.anchor !== undefined) throw new Error(`${field}.anchor`)
}

function applyAnchorField(raw: Record<string, unknown>, type: VisualLayoutNodeType, field: string, node: Record<string, unknown>) {
  if (type === 'absolute') {
    if (raw.anchor !== undefined) node.anchor = choice<VisualLayoutAnchor>(raw.anchor, `${field}.anchor`, ANCHORS)
    return
  }
  if (raw.anchor !== undefined) throw new Error(`${field}.anchor`)
}

function applySizingFields(raw: Record<string, unknown>, type: VisualLayoutNodeType, field: string, node: Record<string, unknown>) {
  if (CONTAINERS.has(type)) {
    applyContainerFields(raw, field, node)
    return
  }
  for (const key of NODE_CONTAINER_FIELDS) if (raw[key] !== undefined) throw new Error(`${field}.${key}`)
  applyAnchorField(raw, type, field, node)
}

function applyReferenceFields(raw: Record<string, unknown>, type: VisualLayoutNodeType, field: string, node: Record<string, unknown>) {
  if (type === 'component' || type === 'widget') {
    node.ref = text(raw.ref, `${field}.ref`, 200)
    if (raw.params !== undefined) node.params = normalizePublicScalarMap(raw.params, `${field}.params`, LIMITS.presetEntries)
    return
  }
  if (raw.ref !== undefined || raw.params !== undefined) throw new Error(`${field}.ref`)
}

function applyChildren(raw: Record<string, unknown>, type: VisualLayoutNodeType, field: string, depth: number, state: NormalizeState, node: Record<string, unknown>) {
  if (raw.children !== undefined) {
    if (!Array.isArray(raw.children) || raw.children.length > LIMITS.layoutNodes) throw new Error(`${field}.children`)
    if (!CONTAINERS.has(type) && type !== 'region' && type !== 'canvas' && type !== 'component' && type !== 'widget') throw new Error(`${field}.children`)
    node.children = raw.children.map((child, index) => normalizeNode(child, `${field}.children[${index}]`, depth + 1, state))
    return
  }
  if (CONTAINERS.has(type)) node.children = []
}

function normalizeNode(value: unknown, field: string, depth: number, state: NormalizeState): VisualLayoutNode {
  const {raw, type, node} = nodeHeader(value, field, depth, state)
  applyNodeId(raw, field, state, node)
  applyRegionFields(raw, type, field, node, state)
  applySizingFields(raw, type, field, node)
  applyReferenceFields(raw, type, field, node)
  applyChildren(raw, type, field, depth, state, node)
  return node as VisualLayoutNode
}

function normalizeTree(value: unknown, field: string): VisualLayoutNode {
  return normalizeNode(value, field, 1, {count: 0, ids: new Set(), regions: new Set()})
}

export function normalizeVisualLayoutTree(value: unknown, field = 'layout'): VisualLayoutNode | undefined {
  try {
    return normalizeTree(value, field)
  } catch {
    return undefined
  }
}

const LAYOUT_DOCUMENT_KEYS = new Set(['schema', 'surface', 'root', 'presentation', 'breakpoints', 'platforms', 'capabilities', 'layout'])
const BREAKPOINT_KEYS = new Set(['minWidth', 'maxWidth', 'root'])

function layoutDocumentRaw(document: unknown) {
  const raw = record(document, 'layout')
  for (const key of Object.keys(raw)) if (!LAYOUT_DOCUMENT_KEYS.has(key)) throw new Error(`layout.${key}`)
  if (raw.schema !== VISUAL.schema) throw new Error('layout.schema')
  const surface = text(raw.surface, 'layout.surface', 64)
  if (!SURFACES.has(surface)) throw new Error('layout.surface')
  return {raw, surface}
}

function normalizeBreakpoint(item: unknown, index: number, state: NormalizeState, widths: Set<number>): VisualLayoutBreakpoint {
  const field = `layout.breakpoints[${index}]`
  const raw = record(item, field)
  for (const key of Object.keys(raw)) if (!BREAKPOINT_KEYS.has(key)) throw new Error(`${field}.${key}`)
  const minWidth = integer(raw.minWidth, `${field}.minWidth`, 0, 10000)
  if (widths.has(minWidth)) throw new Error(`${field}.minWidth`)
  widths.add(minWidth)
  const maxWidth = raw.maxWidth === undefined ? undefined : integer(raw.maxWidth, `${field}.maxWidth`, minWidth, 10000)
  const root = normalizeNode(raw.root, `${field}.root`, 1, state)
  return {minWidth, ...(maxWidth === undefined ? {} : {maxWidth}), root}
}

function normalizeBreakpoints(value: unknown, state: NormalizeState): readonly VisualLayoutBreakpoint[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > LIMITS.breakpoints) throw new Error('layout.breakpoints')
  const widths = new Set<number>()
  return value.map((item, index) => normalizeBreakpoint(item, index, state, widths))
}

function compileFullLayout(document: unknown): VisualLayoutParseResult {
  try {
    const {raw, surface} = layoutDocumentRaw(document)
    const state: NormalizeState = {count: 0, ids: new Set(), regions: new Set()}
    const root = normalizeNode(raw.root, 'layout.root', 1, state)
    const breakpoints = normalizeBreakpoints(raw.breakpoints, state)
    const platforms = raw.platforms === undefined ? undefined : (raw.platforms as string[])
    const capabilities = raw.capabilities === undefined ? undefined : (raw.capabilities as string[])
    return {ok: true, layout: {schema: 1, surface, root, ...(raw.presentation !== undefined ? {presentation: parseLayoutPresentation(raw.presentation)} : {}), ...(breakpoints.length ? {breakpoints} : {}), ...(platforms ? {platforms} : {}), ...(capabilities ? {capabilities} : {})}}
  } catch (error) {
    return {ok: false, reason: error instanceof Error ? error.message : 'layout'}
  }
}

export function isVisualDerivedLayoutDocument(value: unknown): value is VisualLayoutDerivedDocument {
  return sharedIsVisualDerivedLayoutDocument(value)
}

export function compileVisualLayout(document: unknown): VisualLayoutParseResult {
  if (isVisualDerivedLayoutDocument(document)) {
    const expanded = expandVisualLayoutDocument(document)
    return expanded.ok ? {ok: true, layout: expanded.document} : {ok: false, reason: expanded.field ?? expanded.reason}
  }
  return compileFullLayout(document)
}

export function selectLayoutRoot(layout: VisualLayoutDocument, width: number): VisualLayoutNode {
  if (!Number.isFinite(width) || width <= 0) return layout.root
  let selected: VisualLayoutBreakpoint | undefined
  for (const point of layout.breakpoints ?? []) {
    if (point.minWidth > width) continue
    if (point.maxWidth !== undefined && width > point.maxWidth) continue
    if (!selected || point.minWidth > selected.minWidth) selected = point
  }
  return selected?.root ?? layout.root
}

export function collectLayoutRegions(root: VisualLayoutNode): VisualLayoutRegion[] {
  const regions: VisualLayoutRegion[] = []
  const visit = (node: VisualLayoutNode) => {
    if (node.type === 'region' && node.id) {
      regions.push({
        id: node.id,
        accept: node.accept ?? 'widget',
        optional: Boolean(node.optional),
        hidden: Boolean(node.hidden),
        ...(node.requiredAction ? {requiredAction: node.requiredAction} : {}),
        node
      })
    }
    for (const child of node.children ?? []) visit(child)
  }
  visit(root)
  return regions
}

export function cloneLayoutTree(root: VisualLayoutNode): VisualLayoutNode {
  return JSON.parse(JSON.stringify(root)) as VisualLayoutNode
}

function updateChildren(root: VisualLayoutNode, targetId: string, update: (children: VisualLayoutNode[], index: number) => VisualLayoutNode[] | undefined): {root: VisualLayoutNode; changed: boolean} {
  if (!root.children?.length) return {root, changed: false}
  const index = root.children.findIndex(child => child.id === targetId)
  if (index >= 0) {
    const next = update([...root.children], index)
    if (!next) return {root, changed: false}
    return {root: {...root, children: next}, changed: true}
  }
  for (let childIndex = 0; childIndex < root.children.length; childIndex++) {
    const child = root.children[childIndex]
    const result = updateChildren(child, targetId, update)
    if (result.changed) {
      const children = [...root.children]
      children[childIndex] = result.root
      return {root: {...root, children}, changed: true}
    }
  }
  return {root, changed: false}
}

export function moveLayoutRegion(root: VisualLayoutNode, id: string, direction: -1 | 1): VisualLayoutNode | undefined {
  const clone = cloneLayoutTree(root)
  const result = updateChildren(clone, id, (children, index) => {
    const target = index + direction
    if (target < 0 || target >= children.length) return undefined
    const next = [...children]
    const [item] = next.splice(index, 1)
    next.splice(target, 0, item)
    return next
  })
  return result.changed ? result.root : undefined
}

export function removeLayoutRegion(root: VisualLayoutNode, id: string): VisualLayoutNode | undefined {
  if (root.id === id) return undefined
  if (root.type === 'region' && root.id === id && root.requiredAction) return undefined
  const clone = cloneLayoutTree(root)
  const result = updateChildren(clone, id, (children, index) => {
    const target = children[index]
    if (target.type === 'region' && target.requiredAction) return undefined
    const next = [...children]
    next.splice(index, 1)
    return next
  })
  return result.changed ? result.root : undefined
}

function uniqueRegionId(root: VisualLayoutNode, base: string): string {
  const used = new Set(collectLayoutRegions(root).map(region => region.id))
  if (!used.has(base)) return base
  for (let index = 2; index < 100; index++) {
    const candidate = `${base}_${index}`
    if (!used.has(candidate)) return candidate
  }
  return `${base}_${used.size + 1}`
}

export function addLayoutRegion(root: VisualLayoutNode, template: VisualLayoutNode): VisualLayoutNode | undefined {
  if (template.type !== 'region' || !template.id) return undefined
  const clone = cloneLayoutTree(root)
  const id = uniqueRegionId(clone, template.id)
  const node: VisualLayoutNode = {...template, id}
  const append = (current: VisualLayoutNode): VisualLayoutNode | undefined => {
    if (CONTAINERS.has(current.type) || current.type === 'canvas') {
      return {...current, children: [...(current.children ?? []), node]}
    }
    const children = current.children ?? []
    for (let index = 0; index < children.length; index++) {
      const updated = append(children[index])
      if (!updated) continue
      const next = [...children]
      next[index] = updated
      return {...current, children: next}
    }
    return undefined
  }
  const updated = append(clone)
  if (updated) return updated
  const wrapped: VisualLayoutNode = {type: 'column', gap: 'small', children: [clone, node]}
  return wrapped
}

export type VisualLayoutRegionTemplate = {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly node: VisualLayoutNode
}

export const VISUAL_LAYOUT_REGION_TEMPLATES: readonly VisualLayoutRegionTemplate[] = Object.freeze([
  {id: 'player.cover', label: '封面', description: '显示当前歌曲封面', node: {type: 'region', id: 'player.cover', accept: 'artwork', optional: true}},
  {id: 'player.title', label: '曲目信息', description: '显示歌曲名与歌手', node: {type: 'region', id: 'player.title', accept: 'title', optional: true}},
  {id: 'player.progress', label: '进度条', description: '拖动播放进度', node: {type: 'region', id: 'player.progress', accept: 'progress', optional: true}},
  {id: 'player.transport', label: '播控组合', description: '上一首、播放与下一首', node: {type: 'region', id: 'player.transport', accept: 'control', optional: true}},
  {id: 'player.favorite', label: '收藏按钮', description: '喜欢当前歌曲', node: {type: 'region', id: 'player.favorite', accept: 'control', optional: true}},
  {id: 'player.lyrics_toggle', label: '歌词切换', description: '在歌词与封面间切换', node: {type: 'region', id: 'player.lyrics_toggle', accept: 'control', optional: true}},
  {id: 'player.queue', label: '队列按钮', description: '打开播放队列', node: {type: 'region', id: 'player.queue', accept: 'control', optional: true}},
  {id: 'player.back', label: '返回按钮', description: '收起播放页或返回', node: {type: 'region', id: 'player.back', accept: 'control', optional: true}},
  {id: 'player.volume', label: '音量滑杆', description: '横向调节音量', node: {type: 'region', id: 'player.volume', accept: 'control', optional: true}},
  {id: 'player.accessory', label: '小组件区域', description: '放置转盘或其它授权小组件', node: {type: 'region', id: 'player.accessory', accept: 'widget', optional: true}}
])

export function layoutRegionTarget(id: string) {
  return `region:${id}`
}

export type LayoutHostCapability = 'play' | 'back' | 'queue' | 'favorite' | 'next' | 'previous' | 'volume' | 'lyrics' | 'seek'

export function controlCapability(control: string): LayoutHostCapability | undefined {
  return hostControlCapability(control)
}

const TOKEN_COLOR = /^(?:#[\da-fA-F]{3,8}|var\(--[a-z][\w-]*\))$/

function tokenColor(params: Readonly<Record<string, unknown>>, key: string, fallback: string): string {
  const value = params[key]
  return typeof value === 'string' && TOKEN_COLOR.test(value) ? value : fallback
}

export function visualLayoutExplicitPalette(params: Readonly<Record<string, unknown>> = {}): string | undefined {
  const active: string[] = []
  if (tokenColor(params, 'face', '')) active.push('face')
  if (tokenColor(params, 'ink', '')) active.push('ink')
  return active.length ? active.join(' ') : undefined
}

function tokenNumber(params: Readonly<Record<string, unknown>>, key: string, fallback: number, min: number, max: number): number {
  const value = params[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, value))
}

function softColor(value: string, alpha: number): string {
  const match = /^#([\da-fA-F]{3}|[\da-fA-F]{6})$/.exec(value)
  if (!match) return value
  const hex =
    match[1].length === 3
      ? match[1]
          .split('')
          .map(char => char + char)
          .join('')
      : match[1]
  const red = Number.parseInt(hex.slice(0, 2), 16)
  const green = Number.parseInt(hex.slice(2, 4), 16)
  const blue = Number.parseInt(hex.slice(4, 6), 16)
  return `rgba(${red}, ${green}, ${blue}, ${Math.max(0, Math.min(1, alpha))})`
}

// Host recovery controls may follow an opaque palette only when it stays readable.
function toolbarPalette({face, ink}: {face: string; ink: string}) {
  const fallback = {'--layout-toolbar-face': 'var(--panel)', '--layout-toolbar-ink': 'var(--ink)'}
  if (![face, ink].every(color => /^#[0-9a-f]{6}$/i.test(color))) return fallback
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map(offset => {
      const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const a = luminance(face)
  const b = luminance(ink)
  if ((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) < 6) return fallback
  return {'--layout-toolbar-face': face, '--layout-toolbar-ink': ink}
}

export function visualLayoutTokens(params: Readonly<Record<string, unknown>> = {}, presentation?: VisualLayoutDocument['presentation']): Record<string, string | number> {
  const accent = tokenColor(params, 'accent', 'var(--cyan)')
  const accentAlt = tokenColor(params, 'accent_alt', 'var(--cyan)')
  const face = tokenColor(params, 'face', 'var(--panel)')
  const faceAlt = tokenColor(params, 'face_alt', 'var(--panel-raised)')
  const rim = tokenColor(params, 'rim', 'var(--line)')
  const ink = tokenColor(params, 'ink', 'var(--ink)')
  const surfaceColor = presentation?.rules.find(rule => rule.part === 'surface' && !rule.node && !rule.minWidth && !rule.maxHeight)?.set.color
  const surfaceAlpha = tokenNumber(params, 'surface_alpha', 0.72, 0, 1)
  return {
    ...toolbarPalette(surfaceColor === 'var(--layout-face)' ? {face: ink, ink: face} : {face, ink}),
    '--layout-accent-soft': softColor(accent, 0.48),
    '--layout-face-soft': softColor(face, surfaceAlpha),
    '--layout-rim-soft': softColor(rim, 0.78),
    '--layout-ink-soft': softColor(ink, 0.68),
    '--layout-accent': accent,
    '--layout-accent-alt': accentAlt,
    '--layout-face': face,
    '--layout-face-alt': faceAlt,
    '--layout-rim': rim,
    '--layout-ink': ink,
    '--layout-glow': tokenNumber(params, 'glow', 0, 0, 1),
    '--layout-blur': `${tokenNumber(params, 'blur', 0, 0, 32)}px`
  }
}

function compileFailureReason(reason: string): VisualUnavailableReason {
  if (reason.includes('.depth')) return 'reference_depth'
  if (reason.includes('.count')) return 'unavailable'
  return 'invalid_document'
}

export const VISUAL_BUILTIN_LAYOUTS: readonly VisualBuiltinLayoutRecord[] = SHARED_BUILTIN_LAYOUTS as unknown as readonly VisualBuiltinLayoutRecord[]

export function listVisualBuiltinLayouts(surface?: string): readonly VisualBuiltinLayoutRecord[] {
  return listSharedVisualBuiltinLayouts(surface) as unknown as readonly VisualBuiltinLayoutRecord[]
}

export function getVisualBuiltinLayout(surface: string, version?: number): VisualBuiltinLayoutRecord | undefined {
  return getSharedVisualBuiltinLayout(surface, version) as unknown as VisualBuiltinLayoutRecord | undefined
}

export function visualBuiltinLayoutReference(surface: string, version: number): string {
  return sharedBuiltinLayoutReference(surface, version)
}

export function parseVisualBuiltinLayoutReference(value: unknown): VisualBuiltinLayoutReference | undefined {
  return parseSharedBuiltinLayoutReference(value)
}

export function resolveVisualBuiltinLayout(surface: string, options: {readonly version?: number; readonly platform?: string} = {}): ResolvedVisualBuiltinLayout {
  return resolveSharedBuiltinLayout(surface, options) as unknown as ResolvedVisualBuiltinLayout
}

export function expandVisualLayoutDocument(document: unknown, options: VisualLayoutExpansionOptions = {}): VisualLayoutExpansionResult {
  const expanded = expandSharedVisualLayoutDocument(document, options)
  if (!expanded.ok) return {ok: false, reason: expanded.reason as VisualUnavailableReason, ...(expanded.field ? {field: expanded.field} : {})}
  const compiled = compileFullLayout(expanded.document)
  if (!compiled.ok) return {ok: false, reason: compileFailureReason(compiled.reason), field: compiled.reason}
  return {ok: true, document: compiled.layout, base: expanded.base, derived: true}
}

export type ResolvedVisualLayout = {readonly entry: VisualEffectiveEntry; readonly layout: VisualLayoutDocument}

export function resolveVisualLayout(snapshot: import('./rules').VisualSelectionSnapshot | undefined, target: string): ResolvedVisualLayout | undefined {
  if (!snapshot) return undefined
  const entry = snapshot.byTarget[target]
  if (!entry || entry.kind !== 'plugin' || entry.category !== 'layouts' || !entry.document) return undefined
  const parsed = compileVisualLayout(entry.document)
  if (!parsed.ok) return undefined
  return {entry, layout: parsed.layout}
}
