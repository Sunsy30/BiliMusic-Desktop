import {resolveReadOnlyVisualRegionRole, type ReadOnlyVisualRegionRole} from '../visual/controlRegistry'
import type {VisualBuiltinLayoutReference, VisualLayoutBreakpoint, VisualLayoutDocument, VisualLayoutNode, VisualLayoutRegionTemplate, VisualLayoutValue} from '../visual/layout'
import {resolveVisualSurfaceLayout, type ResolvedVisualSurfaceLayout} from '../visual/layoutSurface'
import {resolveEffectiveVisualParams, type VisualComposition} from '../visual/composition'
import {normalizeVisualStyleOverride, type VisualStyleOverride} from '../visual/layoutPartRules'
import {visualStyleOverridesForLayout} from '../visual/optionBindings'
import {parseLayoutPresentation, type LayoutPresentation} from '../../../packages/plugin-sdk/contract.mjs'
import {emptyVisualComposition, normalizeVisualComposition} from '../visual/compositionModel'
import {resolveVisualDeviceContext, VISUAL_DEVICE_FLOATING_WINDOW, VISUAL_LEGACY_FLOATING_SCOPE_KEY} from '../visual/device'
import {emptyVisualIntents, emptyVisualSelection, normalizeVisualIntents, resolveVisualSelection, type VisualChoice, type VisualEffectiveEntry, type VisualIntents, type VisualSelectionSnapshot, type VisualSource} from '../visual/rules'

export const FLOATING_LAYOUT_TARGET = 'layout:floating-lyrics'
export const FLOATING_LAYOUT_SURFACE = 'floating-lyrics'
export const FLOATING_LAYOUT_NODE_LIMIT = 256
export const FLOATING_LAYOUT_DEPTH_LIMIT = 12
export const FLOATING_LAYOUT_COMPACT_WIDTH = 480
const FLOATING_WIDGET_LIMIT = 8
const FLOATING_BREAKPOINT_LIMIT = 6
const LOCAL_ID = /^[a-z][a-z0-9_-]{0,63}$/
const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/
const SOURCES = new Set<VisualSource>(['region', 'device', 'global', 'preset', 'builtin'])
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const NODE_TYPES = new Set(['row', 'column', 'stack', 'grid', 'absolute', 'canvas', 'space', 'region'])
const CONTAINER_TYPES = new Set(['row', 'column', 'stack', 'grid', 'absolute', 'canvas'])
const ALIGNS = new Set(['start', 'center', 'end', 'stretch'])
const JUSTIFIES = new Set(['start', 'center', 'end', 'between'])
const ANCHORS = new Set(['top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right'])
const SPACING_NAMES = new Set(['none', 'small', 'medium', 'large'])
const SIZING_FIELDS = ['grow', 'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'safeArea', 'clip'] as const
const CONTAINER_FIELDS = ['gap', 'padding', 'align', 'justify', 'wrap', 'columns', 'minColumnWidth'] as const
const REGION_NODE_FIELDS = new Set(['type', ...SIZING_FIELDS, 'id', 'accept', 'optional', 'hidden'])
const CONTAINER_NODE_FIELDS = new Set(['type', ...SIZING_FIELDS, ...CONTAINER_FIELDS, 'children', 'anchor', 'id'])
const SPACE_NODE_FIELDS = new Set(['type', ...SIZING_FIELDS, 'id'])
const PAYLOAD_FIELDS = new Set(['target', 'source', 'reference', 'plugin', 'id', 'digest', 'root', 'breakpoints', 'widgets', 'presentation', 'styles'])
const WIDGET_FIELDS = new Set(['target', 'source', 'reference', 'plugin', 'id', 'digest', 'accessibleName', 'root'])
const BREAKPOINT_FIELDS = new Set(['minWidth', 'maxWidth', 'root'])
export type FloatingLayoutRegionRole = ReadOnlyVisualRegionRole

export type FloatingLayoutWidgetRequest = {
  readonly target: string
  readonly source: VisualSource
  readonly reference: string
  readonly plugin: string
  readonly id: string
  readonly digest: string
  readonly title?: string
}

export type FloatingLayoutRequest = {
  readonly target: typeof FLOATING_LAYOUT_TARGET
  readonly source: VisualSource
  readonly reference: string
  readonly plugin: string
  readonly id: string
  readonly digest: string
  readonly title?: string
  readonly override?: VisualLayoutNode
  readonly overrideBreakpoints?: readonly VisualLayoutBreakpoint[]
  readonly widgets: readonly FloatingLayoutWidgetRequest[]
  readonly presentation?: LayoutPresentation
  readonly styles?: readonly VisualStyleOverride[]
}

export type FloatingLayoutWidget = {
  readonly target: string
  readonly source: VisualSource
  readonly reference: string
  readonly plugin: string
  readonly id: string
  readonly digest: string
  readonly accessibleName: string
  readonly root: VisualLayoutNode
}

export type FloatingLyricsLayout = {
  readonly target: typeof FLOATING_LAYOUT_TARGET
  readonly source: VisualSource
  readonly reference: string
  readonly plugin?: string
  readonly id?: string
  readonly digest?: string
  readonly root: VisualLayoutNode
  readonly breakpoints?: readonly VisualLayoutBreakpoint[]
  readonly widgets: readonly FloatingLayoutWidget[]
  readonly presentation?: LayoutPresentation
  readonly styles?: readonly VisualStyleOverride[]
  readonly origin?: ResolvedVisualSurfaceLayout['origin']
  readonly base?: VisualBuiltinLayoutReference
}

type TreeState = {count: number; ids: Set<string>}
type ParsedDocument = {root: VisualLayoutNode; breakpoints?: readonly VisualLayoutBreakpoint[]}
type LayoutHeader = {source: VisualSource; reference: string; plugin: string; id: string; digest: string}
type FloatingStageOverride = {
  readonly root: VisualLayoutNode
  readonly breakpoints?: readonly VisualLayoutBreakpoint[]
}
type FloatingSelection = {
  readonly entry: VisualEffectiveEntry
  readonly reference: string
  readonly origin: ResolvedVisualSurfaceLayout['origin']
  readonly base?: VisualBuiltinLayoutReference
  readonly root: VisualLayoutNode
  readonly breakpoints?: readonly VisualLayoutBreakpoint[]
  readonly override?: VisualLayoutNode
  readonly stageOverride?: FloatingStageOverride
  readonly widgetTargets: readonly string[]
  readonly layout: VisualLayoutDocument
  readonly styles: readonly VisualStyleOverride[]
}

/** Floating lyrics always resolve inside the floating display position of the
 * current device, even when the host snapshot was produced for the main window. */
export function floatingWindowSnapshot(snapshot: VisualSelectionSnapshot | undefined): VisualSelectionSnapshot | undefined {
  if (!snapshot || snapshot.window === VISUAL_DEVICE_FLOATING_WINDOW) return snapshot
  return Object.freeze({...snapshot, window: VISUAL_DEVICE_FLOATING_WINDOW})
}

/** Normalize scoped composition data for the floating window and keep legacy
 * `floating|target` complete-tree overrides readable as `desktop@floating`. */
export function floatingWindowComposition(composition: VisualComposition | undefined): VisualComposition | undefined {
  if (!composition) return undefined
  const normalized = normalizeVisualComposition(composition)
  if (!Object.keys(normalized.layouts).some(key => key.startsWith(`${VISUAL_DEVICE_FLOATING_WINDOW}|`))) return normalized
  const layouts = {...normalized.layouts}
  for (const [key, override] of Object.entries(normalized.layouts)) {
    const separator = key.indexOf('|')
    if (separator <= 0 || key.slice(0, separator) !== VISUAL_DEVICE_FLOATING_WINDOW) continue
    const targetKey = `${VISUAL_LEGACY_FLOATING_SCOPE_KEY}${key.slice(separator)}`
    if (!Object.hasOwn(layouts, targetKey)) layouts[targetKey] = override
  }
  return Object.freeze({...normalized, layouts: Object.freeze(layouts)})
}

/** Normalize legacy `floating` device intents for the floating display position
 * while keeping an explicit `desktop@floating` choice more specific. */
export function floatingWindowIntents(intents: VisualIntents | undefined): VisualIntents {
  if (!intents) return emptyVisualIntents()
  const devices = intents.devices as Record<string, Readonly<Record<string, VisualChoice>>>
  const legacy = devices[VISUAL_DEVICE_FLOATING_WINDOW]
  if (!legacy) return intents
  const scoped = devices[VISUAL_LEGACY_FLOATING_SCOPE_KEY] ?? {}
  const merged: Record<string, Readonly<Record<string, VisualChoice>>> = {...devices, [VISUAL_LEGACY_FLOATING_SCOPE_KEY]: {...legacy, ...scoped}}
  delete merged[VISUAL_DEVICE_FLOATING_WINDOW]
  return normalizeVisualIntents({...intents, devices: merged})
}

export type FloatingWindowVisualContext = {
  readonly platform?: string
  readonly device?: string
}

export type FloatingWindowBuiltinLayout = {
  readonly layout?: FloatingLyricsLayout
  readonly params: Readonly<Record<string, VisualLayoutValue>>
}

/** Detect the desktop platform for the standalone floating window when it is
 * not supplied by a host stage. The floating window only exists on desktop. */
export function detectFloatingWindowPlatform(input?: {readonly userAgent?: string; readonly platform?: string}): string {
  const userAgent = (input?.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '')).toLowerCase()
  const platform = (input?.platform ?? '').toLowerCase()
  if (/windows|win32/.test(userAgent) || /^win/.test(platform)) return 'windows'
  if (/macintosh|mac os x|darwin/.test(userAgent) || /^mac/.test(platform)) return 'macos'
  return 'linux'
}

/** Resolve the trusted built-in floating layout inside a standalone window.
 * The window is read-only and never loads plugin documents: intents are
 * resolved with no extensions/documents, so only a trusted built-in base can be
 * selected and user semantic edits/parameters are applied to that base. */
export function buildFloatingWindowBuiltin(intents: VisualIntents | undefined, compositionInput: VisualComposition | undefined, context: FloatingWindowVisualContext = {}): FloatingWindowBuiltinLayout {
  const resolved = resolveVisualDeviceContext({
    ...(typeof context.platform === 'string' && context.platform ? {platform: context.platform} : {}),
    ...(typeof context.device === 'string' && context.device ? {device: context.device} : {}),
    window: VISUAL_DEVICE_FLOATING_WINDOW
  })
  const composition = floatingWindowComposition(compositionInput) ?? emptyVisualComposition()
  const snapshot = resolveVisualSelection({
    intents: floatingWindowIntents(intents),
    extensions: [],
    documents: new Map(),
    context: {platform: resolved.platform, device: resolved.device, window: resolved.window, reducedMotion: false}
  })
  const layout = buildFloatingLayoutModel(snapshot, composition)
  const params = resolveEffectiveVisualParams(snapshot, composition)
  return Object.freeze({...(layout ? {layout} : {}), params: Object.freeze(params)})
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function boundedString(value: unknown, max: number, min = 1): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max && !value.includes('\0')
}

function finite(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

function validRegionId(value: string): boolean {
  if (value.length === 0 || value.length > 128) return false
  const parts = value.split('.')
  return parts.length >= 1 && parts.length <= 3 && parts.every(part => LOCAL_ID.test(part))
}

function validSource(value: unknown): value is VisualSource {
  return typeof value === 'string' && SOURCES.has(value as VisualSource)
}

function acceptRoles(value: unknown): readonly string[] | undefined {
  if (typeof value === 'string') return [value]
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) return undefined
  const seen = new Set<string>()
  const roles: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || seen.has(entry)) return undefined
    seen.add(entry)
    roles.push(entry)
  }
  return roles
}

function regionRoleFromAccept(value: unknown): FloatingLayoutRegionRole | undefined {
  const roles = acceptRoles(value)
  if (!roles) return undefined
  return resolveReadOnlyVisualRegionRole(roles)
}

export function floatingLayoutRegionRole(node: VisualLayoutNode): FloatingLayoutRegionRole | undefined {
  return node.type === 'region' ? regionRoleFromAccept(node.accept) : undefined
}

function normalizeSpacing(value: unknown): string | number | undefined {
  let normalized: string | number | undefined
  if (typeof value === 'string') {
    if (SPACING_NAMES.has(value)) normalized = value
  } else if (finite(value, 0, 256)) {
    normalized = value
  }
  return normalized
}

function copyGrow(raw: Record<string, unknown>, output: Record<string, unknown>): boolean {
  const value = raw.grow
  if (value === undefined) return true
  if (!finite(value, 0, 12)) return false
  output.grow = value
  return true
}

function copyDimensions(raw: Record<string, unknown>, output: Record<string, unknown>): boolean {
  for (const key of ['width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight'] as const) {
    const value = raw[key]
    if (value === undefined) continue
    if (!integer(value, 0, 10000)) return false
    output[key] = value
  }
  return true
}

function copyBounds(output: Record<string, unknown>): boolean {
  for (const [minKey, maxKey] of [
    ['minWidth', 'maxWidth'],
    ['minHeight', 'maxHeight']
  ] as const) {
    const min = output[minKey]
    const max = output[maxKey]
    if (typeof min === 'number' && typeof max === 'number' && min > max) return false
  }
  return true
}

function copyFlags(raw: Record<string, unknown>, output: Record<string, unknown>): boolean {
  for (const key of ['safeArea', 'clip'] as const) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== 'boolean') return false
    output[key] = value
  }
  return true
}

function copySizing(raw: Record<string, unknown>, output: Record<string, unknown>): boolean {
  return copyGrow(raw, output) && copyDimensions(raw, output) && copyBounds(output) && copyFlags(raw, output)
}

function copyId(raw: Record<string, unknown>, state: TreeState, output: Record<string, unknown>): boolean {
  const id = raw.id
  if (id === undefined) return true
  if (typeof id !== 'string' || !validRegionId(id) || state.ids.has(id)) return false
  state.ids.add(id)
  output.id = id
  return true
}

function normalizeRegion(raw: Record<string, unknown>, output: Record<string, unknown>, allowWidgetRegion: boolean): VisualLayoutNode | undefined {
  if (Object.keys(raw).some(key => !REGION_NODE_FIELDS.has(key))) return undefined
  if (typeof raw.id !== 'string' || !validRegionId(raw.id)) return undefined
  const role = regionRoleFromAccept(raw.accept)
  if (!role || (role === 'widget' && !allowWidgetRegion)) return undefined
  output.accept = raw.accept
  const optional = raw.optional
  if (optional !== undefined) {
    if (typeof optional !== 'boolean') return undefined
    output.optional = optional
  }
  const hidden = raw.hidden
  if (hidden !== undefined) {
    if (typeof hidden !== 'boolean') return undefined
    if (hidden) output.hidden = true
  }
  return output as unknown as VisualLayoutNode
}

function copyAnchor(raw: Record<string, unknown>, type: string, output: Record<string, unknown>): boolean {
  const anchor = raw.anchor
  if (type !== 'absolute') return anchor === undefined
  if (anchor === undefined) return true
  if (typeof anchor !== 'string' || !ANCHORS.has(anchor)) return false
  output.anchor = anchor
  return true
}

function copySpacingField(raw: Record<string, unknown>, key: 'gap' | 'padding', output: Record<string, unknown>): boolean {
  const value = raw[key]
  if (value === undefined) return true
  const spacing = normalizeSpacing(value)
  if (spacing === undefined) return false
  output[key] = spacing
  return true
}

function copyChoiceField(raw: Record<string, unknown>, key: 'align' | 'justify', values: ReadonlySet<string>, output: Record<string, unknown>): boolean {
  const value = raw[key]
  if (value === undefined) return true
  if (typeof value !== 'string' || !values.has(value)) return false
  output[key] = value
  return true
}

function copyBooleanField(raw: Record<string, unknown>, key: 'wrap', output: Record<string, unknown>): boolean {
  const value = raw[key]
  if (value === undefined) return true
  if (typeof value !== 'boolean') return false
  output[key] = value
  return true
}

function copyIntegerField(raw: Record<string, unknown>, key: 'columns' | 'minColumnWidth', min: number, max: number, output: Record<string, unknown>): boolean {
  const value = raw[key]
  if (value === undefined) return true
  if (!integer(value, min, max)) return false
  output[key] = value
  return true
}

function copyContainerFields(raw: Record<string, unknown>, type: string, output: Record<string, unknown>): boolean {
  if (type === 'canvas') return CONTAINER_FIELDS.every(key => raw[key] === undefined)
  return (
    copySpacingField(raw, 'gap', output) &&
    copySpacingField(raw, 'padding', output) &&
    copyChoiceField(raw, 'align', ALIGNS, output) &&
    copyChoiceField(raw, 'justify', JUSTIFIES, output) &&
    copyBooleanField(raw, 'wrap', output) &&
    copyIntegerField(raw, 'columns', 1, 12, output) &&
    copyIntegerField(raw, 'minColumnWidth', 80, 600, output)
  )
}

function normalizeChildren(value: unknown, allowWidgetRegion: boolean, state: TreeState, depth: number): VisualLayoutNode[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > FLOATING_LAYOUT_NODE_LIMIT) return undefined
  const children: VisualLayoutNode[] = []
  for (const child of value) {
    const normalized = normalizeNode(child, allowWidgetRegion, state, depth + 1)
    if (!normalized) return undefined
    children.push(normalized)
  }
  return children
}

function normalizeContainer(raw: Record<string, unknown>, type: string, output: Record<string, unknown>, allowWidgetRegion: boolean, state: TreeState, depth: number): VisualLayoutNode | undefined {
  if (!CONTAINER_TYPES.has(type)) return undefined
  if (Object.keys(raw).some(key => !CONTAINER_NODE_FIELDS.has(key))) return undefined
  if (!copyAnchor(raw, type, output) || !copyContainerFields(raw, type, output)) return undefined
  const children = normalizeChildren(raw.children, allowWidgetRegion, state, depth)
  if (!children) return undefined
  output.children = children
  return output as unknown as VisualLayoutNode
}

function normalizeNode(value: unknown, allowWidgetRegion: boolean, state: TreeState, depth: number): VisualLayoutNode | undefined {
  if (depth > FLOATING_LAYOUT_DEPTH_LIMIT || !isPlainRecord(value)) return undefined
  state.count += 1
  if (state.count > FLOATING_LAYOUT_NODE_LIMIT) return undefined
  const raw = value
  if (Object.keys(raw).some(key => DANGEROUS_KEYS.has(key))) return undefined
  const type = raw.type
  if (typeof type !== 'string' || !NODE_TYPES.has(type)) return undefined
  const output: Record<string, unknown> = {type}
  if (!copyId(raw, state, output) || !copySizing(raw, output)) return undefined
  if (type === 'region') return normalizeRegion(raw, output, allowWidgetRegion)
  if (type === 'space') return Object.keys(raw).every(key => SPACE_NODE_FIELDS.has(key)) ? (output as unknown as VisualLayoutNode) : undefined
  return normalizeContainer(raw, type, output, allowWidgetRegion, state, depth)
}

/** Validate and copy only the read-only floating-lyrics layout subset. */
export function normalizeFloatingLayoutNode(value: unknown, allowWidgetRegion = true): VisualLayoutNode | undefined {
  return normalizeNode(value, allowWidgetRegion, {count: 0, ids: new Set()}, 1)
}

function normalizeBreakpoint(item: unknown, allowWidgetRegion: boolean, state: TreeState, widths: Set<number>): VisualLayoutBreakpoint | undefined {
  if (!isPlainRecord(item)) return undefined
  if (Object.keys(item).some(key => !BREAKPOINT_FIELDS.has(key))) return undefined
  if (!integer(item.minWidth, 0, 10000)) return undefined
  const minWidth = item.minWidth
  if (widths.has(minWidth)) return undefined
  widths.add(minWidth)
  let maxWidth: number | undefined
  if (item.maxWidth !== undefined) {
    if (!integer(item.maxWidth, minWidth, 10000)) return undefined
    maxWidth = item.maxWidth
  }
  const root = normalizeNode(item.root, allowWidgetRegion, state, 1)
  if (!root) return undefined
  return {minWidth, ...(maxWidth === undefined ? {} : {maxWidth}), root}
}

function normalizeBreakpoints(value: unknown, allowWidgetRegion: boolean, state: TreeState): readonly VisualLayoutBreakpoint[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > FLOATING_BREAKPOINT_LIMIT) return undefined
  const widths = new Set<number>()
  const result: VisualLayoutBreakpoint[] = []
  for (const item of value) {
    const point = normalizeBreakpoint(item, allowWidgetRegion, state, widths)
    if (!point) return undefined
    result.push(point)
  }
  return result
}

export function parseFloatingLayoutDocument(rootInput: unknown, breakpointsInput: unknown, allowWidgetRegion = true): ParsedDocument | undefined {
  const state: TreeState = {count: 0, ids: new Set()}
  const root = normalizeNode(rootInput, allowWidgetRegion, state, 1)
  if (!root) return undefined
  const breakpoints = normalizeBreakpoints(breakpointsInput, allowWidgetRegion, state)
  if (!breakpoints) return undefined
  return {root, ...(breakpoints.length ? {breakpoints} : {})}
}

function collectWidgetTargets(root: VisualLayoutNode, targets: Set<string>) {
  const visit = (node: VisualLayoutNode) => {
    if (node.hidden) return
    if (node.type === 'region' && node.id && floatingLayoutRegionRole(node) === 'widget') targets.add(`region:${node.id}`)
    for (const child of node.children ?? []) visit(child)
  }
  visit(root)
}

function collectDocumentWidgetTargets(parsed: ParsedDocument): Set<string> {
  const targets = new Set<string>()
  collectWidgetTargets(parsed.root, targets)
  for (const point of parsed.breakpoints ?? []) collectWidgetTargets(point.root, targets)
  return targets
}

function entryFor(snapshot: VisualSelectionSnapshot, target: string): VisualEffectiveEntry | undefined {
  return snapshot.byTarget[target] ?? snapshot.entries.find(entry => entry.target === target)
}

function widgetEntryFor(snapshot: VisualSelectionSnapshot, target: string): (VisualEffectiveEntry & {readonly document: Record<string, unknown>}) | undefined {
  const entry = entryFor(snapshot, target)
  if (!entry || entry.kind !== 'plugin' || entry.category !== 'widgets' || !entry.document) return undefined
  if (!entry.plugin || !entry.id || !entry.reference || !entry.digest || !SOURCES.has(entry.source)) return undefined
  if (!PLUGIN_ID.test(entry.plugin) || !LOCAL_ID.test(entry.id) || entry.reference !== `${entry.plugin}/widgets/${entry.id}`) return undefined
  return entry as VisualEffectiveEntry & {readonly document: Record<string, unknown>}
}

export function floatingWidgetSupportsSurface(document: Readonly<Record<string, unknown>>, surface: string): boolean {
  if (document.surface === surface) return true
  return Array.isArray(document.surfaces) && document.surfaces.some(item => item === surface)
}

function sanitizeWidget(snapshot: VisualSelectionSnapshot, target: string): FloatingLayoutWidget | undefined {
  const entry = widgetEntryFor(snapshot, target)
  if (!entry || !floatingWidgetSupportsSurface(entry.document, FLOATING_LAYOUT_SURFACE)) return undefined
  const accessibleName = entry.document.accessibleName
  if (!boundedString(accessibleName, 160)) return undefined
  const root = normalizeNode(entry.document.root, false, {count: 0, ids: new Set()}, 1)
  if (!root) return undefined
  return {
    target,
    source: entry.source,
    reference: entry.reference!,
    plugin: entry.plugin!,
    id: entry.id!,
    digest: entry.digest!,
    accessibleName,
    root
  }
}

function validPluginLayoutEntry(entry: VisualEffectiveEntry): boolean {
  if (entry.kind !== 'plugin' || entry.category !== 'layouts' || !entry.document) return false
  if (!entry.plugin || !entry.id || !entry.reference || !entry.digest || !SOURCES.has(entry.source)) return false
  return PLUGIN_ID.test(entry.plugin) && LOCAL_ID.test(entry.id) && entry.reference === `${entry.plugin}/layouts/${entry.id}`
}

function selectionSnapshot(snapshot: VisualSelectionSnapshot): VisualSelectionSnapshot {
  const byTarget: Record<string, VisualEffectiveEntry> = {...snapshot.byTarget}
  let missing = false
  for (const entry of snapshot.entries) {
    if (byTarget[entry.target]) continue
    byTarget[entry.target] = entry
    missing = true
  }
  return missing ? {...snapshot, byTarget} : snapshot
}

function defaultFloatingContextSnapshot(): VisualSelectionSnapshot {
  const context = resolveVisualDeviceContext({window: VISUAL_DEVICE_FLOATING_WINDOW})
  return emptyVisualSelection(emptyVisualIntents(), {platform: context.platform, device: context.device, window: context.window, reducedMotion: false})
}

function selectionFromResolution(resolution: ResolvedVisualSurfaceLayout): FloatingSelection | undefined {
  if (resolution.surface !== FLOATING_LAYOUT_SURFACE || resolution.layout.surface !== FLOATING_LAYOUT_SURFACE) return undefined
  const parsed = parseFloatingLayoutDocument(resolution.layout.root, resolution.layout.breakpoints, true)
  if (!parsed) return undefined
  const override = resolution.override ? normalizeFloatingLayoutNode(resolution.override.root, true) : undefined
  const semantic = Boolean(resolution.adjustmentReport?.semantic)
  const entry = resolution.entry
  let stageOverride: FloatingStageOverride | undefined
  if (semantic && entry.kind === 'plugin') {
    stageOverride = {root: parsed.root}
    if (parsed.breakpoints?.length) stageOverride = {root: parsed.root, breakpoints: parsed.breakpoints}
  }
  const widgetTargets = override ? new Set<string>() : collectDocumentWidgetTargets(parsed)
  if (override) collectWidgetTargets(override, widgetTargets)
  const base = resolution.base ?? entry.base
  const root = override ?? parsed.root
  const breakpoints = override ? undefined : parsed.breakpoints
  return {
    entry,
    reference: resolution.layoutRef,
    origin: resolution.origin,
    ...(base ? {base} : {}),
    root,
    ...(override ? {override} : {}),
    ...(stageOverride ? {stageOverride} : {}),
    ...(breakpoints ? {breakpoints} : {}),
    widgetTargets: [...widgetTargets],
    layout: resolution.layout,
    styles: visualStyleOverridesForLayout(resolution.appearance, FLOATING_LAYOUT_TARGET, resolution.layoutRef)
  }
}

function builtinFloatingSelection(snapshot?: VisualSelectionSnapshot, composition?: VisualComposition): FloatingSelection | undefined {
  const contextual = floatingWindowSnapshot(snapshot)
  const contextSnapshot = contextual ? {...contextual, intents: {...contextual.intents, regions: {}, devices: {}, global: {}}, entries: [], byTarget: {}, preset: undefined, conflicts: []} : undefined
  const resolution = resolveVisualSurfaceLayout(contextSnapshot, floatingWindowComposition(composition), FLOATING_LAYOUT_SURFACE)
  return resolution ? selectionFromResolution(resolution) : undefined
}

function resolveFloatingSelection(snapshot: VisualSelectionSnapshot | undefined, composition?: VisualComposition): FloatingSelection | undefined {
  const contextSnapshot = floatingWindowSnapshot(snapshot)
  const effectiveComposition = floatingWindowComposition(composition)
  const resolution = resolveVisualSurfaceLayout(selectionSnapshot(contextSnapshot ?? defaultFloatingContextSnapshot()), effectiveComposition, FLOATING_LAYOUT_SURFACE)
  if (!resolution) return undefined
  if (resolution.entry.kind === 'plugin') {
    if (!validPluginLayoutEntry(resolution.entry)) return builtinFloatingSelection(contextSnapshot, effectiveComposition)
    return selectionFromResolution(resolution) ?? builtinFloatingSelection(contextSnapshot, effectiveComposition)
  }
  if (resolution.entry.kind !== 'builtin') return builtinFloatingSelection(contextSnapshot, effectiveComposition)
  return selectionFromResolution(resolution)
}

export function buildFloatingLayoutRequest(snapshot: VisualSelectionSnapshot | undefined, composition?: VisualComposition): FloatingLayoutRequest | undefined {
  if (!snapshot) return undefined
  const selection = resolveFloatingSelection(snapshot, composition)
  if (!selection || selection.entry.kind !== 'plugin') return undefined
  const widgets: FloatingLayoutWidgetRequest[] = []
  for (const target of selection.widgetTargets) {
    if (widgets.length >= FLOATING_WIDGET_LIMIT) break
    const entry = widgetEntryFor(snapshot, target)
    if (!entry || !sanitizeWidget(snapshot, target)) continue
    widgets.push({
      target,
      source: entry.source,
      reference: entry.reference!,
      plugin: entry.plugin!,
      id: entry.id!,
      digest: entry.digest!,
      ...(boundedString(entry.title, 200) ? {title: entry.title} : {})
    })
  }
  const entry = selection.entry
  const legacyOverride = selection.override
  const semanticOverride = legacyOverride ? undefined : selection.stageOverride
  const override = legacyOverride ?? semanticOverride?.root
  const overrideBreakpoints = semanticOverride?.breakpoints
  return {
    target: FLOATING_LAYOUT_TARGET,
    source: entry.source,
    reference: entry.reference!,
    plugin: entry.plugin!,
    id: entry.id!,
    digest: entry.digest!,
    ...(boundedString(entry.title, 200) ? {title: entry.title} : {}),
    ...(override ? {override} : {}),
    ...(overrideBreakpoints?.length ? {overrideBreakpoints} : {}),
    widgets,
    ...(selection.layout.presentation ? {presentation: selection.layout.presentation} : {}),
    ...(selection.styles.length ? {styles: selection.styles} : {})
  }
}

export function buildFloatingLayoutModel(snapshot: VisualSelectionSnapshot | undefined, composition?: VisualComposition): FloatingLyricsLayout | undefined {
  const selection = resolveFloatingSelection(snapshot, composition)
  if (!selection) return undefined
  const widgets: FloatingLayoutWidget[] = []
  for (const target of selection.widgetTargets) {
    if (widgets.length >= FLOATING_WIDGET_LIMIT) break
    const widget = snapshot ? sanitizeWidget(snapshot, target) : undefined
    if (widget) widgets.push(widget)
  }
  const entry = selection.entry
  return {
    target: FLOATING_LAYOUT_TARGET,
    source: entry.source,
    reference: selection.reference,
    ...(entry.kind === 'plugin' && entry.plugin && entry.id && entry.digest ? {plugin: entry.plugin, id: entry.id, digest: entry.digest} : {}),
    root: selection.root,
    ...(selection.breakpoints ? {breakpoints: selection.breakpoints} : {}),
    widgets,
    ...(selection.layout.presentation ? {presentation: selection.layout.presentation} : {}),
    ...(selection.styles.length ? {styles: selection.styles} : {}),
    origin: selection.origin,
    ...(selection.base ? {base: selection.base} : {})
  }
}

function parseLayoutHeader(value: Record<string, unknown>): LayoutHeader | undefined {
  if (Object.keys(value).some(key => !PAYLOAD_FIELDS.has(key) || DANGEROUS_KEYS.has(key))) return undefined
  if (value.target !== FLOATING_LAYOUT_TARGET || !validSource(value.source)) return undefined
  if (!boundedString(value.reference, 256) || !boundedString(value.plugin, 128) || !boundedString(value.id, 64) || !boundedString(value.digest, 128)) return undefined
  if (!PLUGIN_ID.test(value.plugin) || !LOCAL_ID.test(value.id) || value.reference !== `${value.plugin}/layouts/${value.id}`) return undefined
  return {source: value.source, reference: value.reference, plugin: value.plugin, id: value.id, digest: value.digest}
}

function parseWidget(value: unknown, regionTargets: ReadonlySet<string>, seenTargets: Set<string>): FloatingLayoutWidget | undefined {
  if (!isPlainRecord(value)) return undefined
  if (Object.keys(value).some(key => !WIDGET_FIELDS.has(key) || DANGEROUS_KEYS.has(key))) return undefined
  const target = value.target
  if (typeof target !== 'string' || !target.startsWith('region:') || !validRegionId(target.slice(7)) || !regionTargets.has(target) || seenTargets.has(target)) return undefined
  if (!validSource(value.source)) return undefined
  if (!boundedString(value.reference, 256) || !boundedString(value.plugin, 128) || !boundedString(value.id, 64) || !boundedString(value.digest, 128)) return undefined
  if (!PLUGIN_ID.test(value.plugin) || !LOCAL_ID.test(value.id) || value.reference !== `${value.plugin}/widgets/${value.id}`) return undefined
  if (!boundedString(value.accessibleName, 160)) return undefined
  const root = normalizeNode(value.root, false, {count: 0, ids: new Set()}, 1)
  if (!root) return undefined
  seenTargets.add(target)
  return {
    target,
    source: value.source,
    reference: value.reference,
    plugin: value.plugin,
    id: value.id,
    digest: value.digest,
    accessibleName: value.accessibleName,
    root
  }
}

function parseLayoutPayload(value: unknown): FloatingLyricsLayout | undefined {
  if (!isPlainRecord(value)) return undefined
  const header = parseLayoutHeader(value)
  if (!header) return undefined
  const parsed = parseFloatingLayoutDocument(value.root, value.breakpoints, true)
  if (!parsed || !Array.isArray(value.widgets) || value.widgets.length > FLOATING_WIDGET_LIMIT) return undefined
  const extras = parseLayoutExtras(value)
  if (!extras.ok) return undefined
  const regionTargets = collectDocumentWidgetTargets(parsed)
  const widgets: FloatingLayoutWidget[] = []
  const seenTargets = new Set<string>()
  for (const rawWidget of value.widgets) {
    const widget = parseWidget(rawWidget, regionTargets, seenTargets)
    if (!widget) return undefined
    widgets.push(widget)
  }
  return {
    target: FLOATING_LAYOUT_TARGET,
    ...header,
    root: parsed.root,
    ...(parsed.breakpoints ? {breakpoints: parsed.breakpoints} : {}),
    widgets,
    ...(extras.presentation ? {presentation: extras.presentation} : {}),
    ...(extras.styles?.length ? {styles: extras.styles} : {})
  }
}

function parseLayoutExtras(value: Record<string, unknown>): {readonly ok: boolean; readonly presentation?: LayoutPresentation; readonly styles?: readonly VisualStyleOverride[]} {
  let presentation: LayoutPresentation | undefined
  if (value.presentation !== undefined) {
    try {
      presentation = parseLayoutPresentation(value.presentation)
    } catch {
      return {ok: false}
    }
  }
  let styles: readonly VisualStyleOverride[] | undefined
  if (value.styles !== undefined) {
    if (!Array.isArray(value.styles) || value.styles.length > 128) return {ok: false}
    const normalized: VisualStyleOverride[] = []
    for (const item of value.styles) {
      const rule = normalizeVisualStyleOverride(item)
      if (!rule) return {ok: false}
      normalized.push(rule)
    }
    styles = Object.freeze(normalized)
  }
  return {ok: true, ...(presentation ? {presentation} : {}), ...(styles?.length ? {styles} : {})}
}

export function validateFloatingLayoutPayload(value: unknown): FloatingLyricsLayout | undefined {
  try {
    return parseLayoutPayload(value)
  } catch {
    return undefined
  }
}

export function floatingLayoutHasRole(layout: FloatingLyricsLayout, role: FloatingLayoutRegionRole, width?: number): boolean {
  const root = selectFloatingLayoutRoot(layout, width ?? 0)
  const visit = (node: VisualLayoutNode): boolean => {
    if (node.hidden) return false
    return (node.type === 'region' && floatingLayoutRegionRole(node) === role) || (node.children ?? []).some(child => visit(child))
  }
  return visit(root)
}

export function isFloatingLayoutCompact(width: number): boolean {
  return Number.isFinite(width) && width > 0 && width <= FLOATING_LAYOUT_COMPACT_WIDTH
}

function rootHasRole(root: VisualLayoutNode, role: FloatingLayoutRegionRole): boolean {
  if (root.hidden) return false
  if (root.type === 'region' && floatingLayoutRegionRole(root) === role) return true
  return (root.children ?? []).some(child => rootHasRole(child, role))
}

function rootDeclaresRole(root: VisualLayoutNode, role: FloatingLayoutRegionRole): boolean {
  if (root.type === 'region' && floatingLayoutRegionRole(root) === role) return true
  return (root.children ?? []).some(child => rootDeclaresRole(child, role))
}

export function floatingLayoutDeclaresRole(layout: Pick<FloatingLyricsLayout, 'root' | 'breakpoints' | 'widgets'>, role: FloatingLayoutRegionRole, width?: number): boolean {
  const root = selectFloatingLayoutRoot(layout, width ?? 0)
  if (rootDeclaresRole(root, role)) return true
  const targets = new Set<string>()
  collectWidgetTargets(root, targets)
  return layout.widgets.some(widget => targets.has(widget.target) && rootDeclaresRole(widget.root, role))
}

export function floatingLayoutRendersRole(layout: Pick<FloatingLyricsLayout, 'root' | 'breakpoints' | 'widgets'>, role: FloatingLayoutRegionRole, width?: number): boolean {
  const root = selectFloatingLayoutRoot(layout, width ?? 0)
  if (rootHasRole(root, role)) return true
  const targets = new Set<string>()
  collectWidgetTargets(root, targets)
  return layout.widgets.some(widget => targets.has(widget.target) && rootHasRole(widget.root, role))
}

/** The built-in floating template keeps the legacy two-line window appearance
 * (drag title, two lyric rows and no separate title/decoration/translation
 * regions). Imported author layouts are not compacted or rewritten here. */
export function isFloatingBuiltinLayout(layout: Pick<FloatingLyricsLayout, 'source' | 'plugin' | 'reference'> | undefined): boolean {
  return Boolean(layout && !layout.plugin && (layout.source === 'builtin' || layout.reference?.startsWith('builtin/')))
}

export function selectFloatingLayoutRoot(layout: Pick<FloatingLyricsLayout, 'root' | 'breakpoints'>, width: number): VisualLayoutNode {
  if (!Number.isFinite(width) || width <= 0) return layout.root
  let selected: VisualLayoutBreakpoint | undefined
  for (const point of layout.breakpoints ?? []) {
    if (point.minWidth > width) continue
    if (point.maxWidth !== undefined && width > point.maxWidth) continue
    if (!selected || point.minWidth > selected.minWidth) selected = point
  }
  return selected?.root ?? layout.root
}

export const FLOATING_LAYOUT_REGION_TEMPLATES: readonly VisualLayoutRegionTemplate[] = Object.freeze([
  {id: 'lyrics.title', label: '歌词标题', description: '只读显示歌曲名与歌手', node: {type: 'region', id: 'lyrics.title', accept: 'title', optional: true}},
  {id: 'lyrics.content', label: '歌词内容', description: '只读显示当前歌词与逐字效果', node: {type: 'region', id: 'lyrics.content', accept: ['text.line', 'text.word'], optional: false}},
  {id: 'lyrics.translation', label: '翻译歌词', description: '只读显示当前行翻译', node: {type: 'region', id: 'lyrics.translation', accept: 'text.translation', optional: true}},
  {id: 'lyrics.background', label: '装饰区域', description: '显示背景、场景或音频可视化装饰', node: {type: 'region', id: 'lyrics.background', accept: ['background', 'scene', 'visualizer'], optional: true}},
  {id: 'lyrics.accessory', label: '只读小组件', description: '放置支持独立歌词窗的只读小组件', node: {type: 'region', id: 'lyrics.accessory', accept: 'widget', optional: true}}
])

export const FLOATING_LAYOUT_ROLES = Object.freeze(['title', 'lyrics', 'translation', 'decoration', 'widget'])
