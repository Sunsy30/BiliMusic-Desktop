import {getVisualBuiltinLayout, isVisualRegionId, normalizeVisualLayoutTree, parseVisualBuiltinLayoutReference, selectLayoutRoot, type VisualLayoutDocument, type VisualLayoutNode, type VisualLayoutOverride} from './layout'
import {isValidVisualDeviceKey, resolveVisualDeviceContext} from './device'
import {normalizeVisualTarget, parseVisualReference} from './rules'

const DANGEROUS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_ADJUSTMENT_ENTRIES = 64
const MAX_ADJUSTMENTS_PER_ENTRY = 128
const MAX_ADJUSTMENT_NODES = 512
const BUILTIN_FAMILY = /^builtin\/([a-z][a-z0-9-]{0,63})$/

/** A user edit stored by stable region id rather than as a copied complete tree. */
export type VisualRegionAdjustment =
  | {readonly op: 'replace'; readonly region: string; readonly node: VisualLayoutNode}
  | {readonly op: 'hide'; readonly region: string}
  | {readonly op: 'move'; readonly region: string; readonly before?: string; readonly after?: string}
  /** Explicitly return this region to the current base. A later scope can use
   * this to mask an inherited adjustment without deleting the inherited data. */
  | {readonly op: 'restore'; readonly region: string}

export type VisualLayoutAdjustmentMap = Readonly<Record<string, readonly VisualRegionAdjustment[]>>

export type VisualAdjustmentContext = {
  readonly platform?: string
  readonly device?: string
  readonly window?: string
}

export type VisualAdjustmentSkipReason = 'region_missing' | 'anchor_missing' | 'invalid_anchor' | 'host_protected' | 'invalid_node' | 'invalid_tree' | 'invalid_adjustment'

/** Recovery metadata is retained for skipped edits so that a later host or
 * layout update can apply the stored change when the region or anchor returns. */
export type VisualSkippedAdjustment = {
  readonly target: string
  readonly layoutRef: string
  readonly region: string
  readonly op: VisualRegionAdjustment['op']
  readonly reason: VisualAdjustmentSkipReason
  readonly adjustment: VisualRegionAdjustment
  readonly recoverable: true
  readonly scope?: string
  readonly slot?: number | 'root'
}

export type VisualAdjustmentApplication = {
  readonly root: VisualLayoutNode
  readonly applied: readonly VisualRegionAdjustment[]
  readonly skipped: readonly VisualSkippedAdjustment[]
  readonly restored: readonly string[]
}

export type VisualAdjustmentLayer = {
  readonly scope: string
  readonly key: string
  readonly adjustments: readonly VisualRegionAdjustment[]
}

export type EffectiveVisualAdjustments = {
  readonly key?: string
  readonly chain: readonly string[]
  readonly layers: readonly VisualAdjustmentLayer[]
  readonly effective: readonly VisualRegionAdjustment[]
  readonly restoredRegions: readonly string[]
  readonly sources: Readonly<Record<string, string>>
  readonly restoredSources: Readonly<Record<string, string>>
}

export type VisualLayoutRuntimeAdjustment = {
  readonly semantic: boolean
  readonly chain: readonly string[]
  readonly effective: readonly VisualRegionAdjustment[]
  readonly restoredRegions: readonly string[]
  readonly applied: readonly VisualRegionAdjustment[]
  readonly skipped: readonly VisualSkippedAdjustment[]
  readonly usedLegacyOverride: boolean
}

export type VisualLayoutRuntimeInput = {
  readonly layout: VisualLayoutDocument
  readonly layoutRef: string
  readonly target: string
  readonly adjustments?: VisualLayoutAdjustmentMap
  readonly legacyOverride?: VisualLayoutOverride
  readonly platform?: string
  readonly device?: string
  readonly window?: string
  readonly width?: number
}

export type VisualLayoutRuntimeResult = {
  readonly layout: VisualLayoutDocument
  readonly override?: VisualLayoutOverride
  readonly adjustment: VisualLayoutRuntimeAdjustment
}

type MutableLayoutNode = {
  type: VisualLayoutNode['type']
  id?: string
  hidden?: boolean
  requiredAction?: string
  children?: MutableLayoutNode[]
  [key: string]: unknown
}

type LocatedRegion = {
  readonly node: MutableLayoutNode
  readonly parent?: MutableLayoutNode
  readonly index?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function plain(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

function asMutable(root: VisualLayoutNode): MutableLayoutNode {
  return JSON.parse(JSON.stringify(root)) as MutableLayoutNode
}

function asVisualNode(root: MutableLayoutNode): VisualLayoutNode {
  return root
}

function countNodes(node: VisualLayoutNode): number {
  let count = 1
  for (const child of node.children ?? []) count += countNodes(child)
  return count
}

/** Stable identity of a layout reference: built-in versions share one family,
 * while external plugin references keep their exact layout package id. */
export function visualLayoutReferenceKey(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 200 || value.includes('\0')) return undefined
  const builtin = parseVisualBuiltinLayoutReference(value)
  if (builtin) return getVisualBuiltinLayout(builtin.surface) ? `builtin/${builtin.surface}` : undefined
  const bare = BUILTIN_FAMILY.exec(value)
  if (bare) return getVisualBuiltinLayout(bare[1]) ? value : undefined
  const parsed = parseVisualReference(value)
  if (parsed?.kind === 'plugin' && parsed.category === 'layouts') return parsed.reference
  return undefined
}

export function parseVisualLayoutAdjustmentKey(key: string): {readonly scope: string; readonly target: string; readonly layoutRef: string} | undefined {
  if (typeof key !== 'string' || key.length > 320) return undefined
  const first = key.indexOf('|')
  const second = first < 0 ? -1 : key.indexOf('|', first + 1)
  if (first <= 0 || second <= first || key.indexOf('|', second + 1) >= 0) return undefined
  const rawScope = key.slice(0, first)
  const scope = rawScope === 'floating' ? 'desktop@floating' : rawScope
  const target = normalizeVisualTarget(key.slice(first + 1, second))
  const layoutRef = visualLayoutReferenceKey(key.slice(second + 1))
  if (!isValidVisualDeviceKey(scope) || !target || !target.startsWith('layout:') || !layoutRef) return undefined
  return {scope, target, layoutRef}
}

export function visualLayoutAdjustmentKey(scopeInput: string, targetInput: string, layoutRefInput: string): string | undefined {
  if (typeof scopeInput !== 'string') return undefined
  const rawScope = scopeInput.trim()
  const scope = rawScope === 'floating' ? 'desktop@floating' : rawScope
  const target = normalizeVisualTarget(targetInput)
  const layoutRef = visualLayoutReferenceKey(layoutRefInput)
  if (!isValidVisualDeviceKey(scope) || !target || !target.startsWith('layout:') || !layoutRef) return undefined
  return `${scope}|${target}|${layoutRef}`
}

const ALLOWED_ADJUSTMENT_KEYS: Readonly<Record<VisualRegionAdjustment['op'], ReadonlySet<string>>> = {
  replace: new Set(['op', 'region', 'node']),
  hide: new Set(['op', 'region']),
  move: new Set(['op', 'region', 'before', 'after']),
  restore: new Set(['op', 'region'])
}

export function normalizeVisualRegionAdjustment(value: unknown): VisualRegionAdjustment | undefined {
  if (!plain(value)) return undefined
  const op = value.op
  if (op !== 'replace' && op !== 'hide' && op !== 'move' && op !== 'restore') return undefined
  const allowed = ALLOWED_ADJUSTMENT_KEYS[op]
  for (const key of Object.keys(value)) if (DANGEROUS.has(key) || !allowed.has(key)) return undefined
  const region = value.region
  if (!isVisualRegionId(region)) return undefined
  if (op === 'hide' || op === 'restore') return Object.freeze({op, region})
  if (op === 'move') return normalizeMoveAdjustment(value, region)
  return normalizeReplaceAdjustment(value, region)
}

function normalizeMoveAdjustment(value: Record<string, unknown>, region: string): VisualRegionAdjustment | undefined {
  const before = value.before
  const after = value.after
  if ((before === undefined) === (after === undefined)) return undefined
  const anchor = before !== undefined ? before : after
  if (!isVisualRegionId(anchor) || anchor === region) return undefined
  return Object.freeze(before !== undefined ? {op: 'move', region, before: anchor} : {op: 'move', region, after: anchor})
}

function normalizeReplaceAdjustment(value: Record<string, unknown>, region: string): VisualRegionAdjustment | undefined {
  const node = normalizeVisualLayoutTree(value.node, 'adjustment.node')
  if (!node) return undefined
  return Object.freeze({op: 'replace', region, node})
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

function isAdjustmentList(value: unknown): value is readonly VisualRegionAdjustment[] {
  return Array.isArray(value)
}

function normalizeRawAdjustmentList(rawList: readonly unknown[], strict: boolean): VisualRegionAdjustment[] | undefined {
  if (strict && rawList.length > MAX_ADJUSTMENTS_PER_ENTRY) return undefined
  const list: VisualRegionAdjustment[] = []
  for (const raw of rawList.slice(0, MAX_ADJUSTMENTS_PER_ENTRY)) {
    const adjustment = normalizeVisualRegionAdjustment(raw)
    if (adjustment) list.push(adjustment)
  }
  return list
}

function mergeAdjustmentLists(existing: readonly VisualRegionAdjustment[], incoming: readonly VisualRegionAdjustment[], strict: boolean): VisualRegionAdjustment[] | undefined {
  const incomingRegions = new Set(incoming.map(item => item.region))
  const combined = [...existing.filter(item => !incomingRegions.has(item.region)), ...incoming]
  if (combined.length <= MAX_ADJUSTMENTS_PER_ENTRY) return combined
  return strict ? undefined : combined.slice(0, MAX_ADJUSTMENTS_PER_ENTRY)
}

function applyNodeBudget(list: readonly VisualRegionAdjustment[], budget: {remaining: number}, strict: boolean): readonly VisualRegionAdjustment[] | undefined {
  const accepted: VisualRegionAdjustment[] = []
  for (const adjustment of list) {
    if (adjustment.op === 'replace') {
      const nodes = countNodes(adjustment.node)
      if (nodes > budget.remaining) {
        if (strict) return undefined
        continue
      }
      budget.remaining -= nodes
    }
    accepted.push(adjustment)
  }
  return Object.freeze(accepted)
}

type InspectedAdjustments = {readonly ok: true; readonly value: Record<string, readonly VisualRegionAdjustment[]>} | {readonly ok: false}

function addAdjustmentMapEntry(merged: Map<string, VisualRegionAdjustment[]>, key: string, list: VisualRegionAdjustment[], strict: boolean): boolean {
  const existing = merged.get(key)
  if (!existing) {
    if (merged.size >= MAX_ADJUSTMENT_ENTRIES) return !strict
    merged.set(key, list)
    return true
  }
  const combined = mergeAdjustmentLists(existing, list, strict)
  if (!combined) return false
  merged.set(key, combined)
  return true
}

function finalizeMergedAdjustments(merged: ReadonlyMap<string, readonly VisualRegionAdjustment[]>, strict: boolean): InspectedAdjustments {
  const result: Record<string, readonly VisualRegionAdjustment[]> = {}
  const budget = {remaining: MAX_ADJUSTMENT_NODES}
  for (const [key, list] of merged) {
    const accepted = applyNodeBudget(list, budget, strict)
    if (!accepted) return {ok: false}
    if (accepted.length) result[key] = accepted
  }
  return {ok: true, value: result}
}

function parseVisualLayoutAdjustments(value: unknown, strict: boolean): InspectedAdjustments {
  if (!plain(value)) return {ok: true, value: {}}
  const merged = new Map<string, VisualRegionAdjustment[]>()
  for (const [rawKey, rawList] of Object.entries(value)) {
    if (DANGEROUS.has(rawKey) || !isUnknownArray(rawList)) continue
    const parsed = parseVisualLayoutAdjustmentKey(rawKey)
    if (!parsed) continue
    const list = normalizeRawAdjustmentList(rawList, strict)
    if (!list) return {ok: false}
    if (!list.length) continue
    const key = `${parsed.scope}|${parsed.target}|${parsed.layoutRef}`
    if (!addAdjustmentMapEntry(merged, key, list, strict)) return {ok: false}
  }
  return finalizeMergedAdjustments(merged, strict)
}

export function inspectVisualLayoutAdjustments(value: unknown): InspectedAdjustments {
  return parseVisualLayoutAdjustments(value, true)
}

export function normalizeVisualLayoutAdjustments(value: unknown): Record<string, readonly VisualRegionAdjustment[]> {
  const inspected = parseVisualLayoutAdjustments(value, false)
  return inspected.ok ? inspected.value : {}
}

/** Least-specific to most-specific scope chain for appearance inheritance. */
export function visualAdjustmentScopeChain(context: VisualAdjustmentContext = {}): readonly string[] {
  const chain: string[] = ['global']
  const platform = typeof context.platform === 'string' ? context.platform.trim() : ''
  const device = typeof context.device === 'string' ? context.device.trim() : ''
  const window = typeof context.window === 'string' ? context.window.trim() : ''
  if (platform && isValidVisualDeviceKey(platform)) chain.push(platform)
  if (!device && !window) return Object.freeze(chain)
  const resolved = resolveVisualDeviceContext({
    ...(platform ? {platform} : {}),
    ...(device ? {device} : {}),
    ...(window ? {window} : {})
  })
  if (resolved.device && isValidVisualDeviceKey(resolved.device) && !chain.includes(resolved.device)) chain.push(resolved.device)
  if (resolved.scopeKey !== resolved.device && isValidVisualDeviceKey(resolved.scopeKey) && !chain.includes(resolved.scopeKey)) chain.push(resolved.scopeKey)
  return Object.freeze(chain)
}

export function collectEffectiveVisualAdjustments(adjustments: VisualLayoutAdjustmentMap | undefined, options: VisualAdjustmentContext & {readonly target: string; readonly layoutRef: string}): EffectiveVisualAdjustments {
  const chain = visualAdjustmentScopeChain(options)
  const target = normalizeVisualTarget(options.target)
  const layoutRef = visualLayoutReferenceKey(options.layoutRef)
  if (!adjustments || !target || !target.startsWith('layout:') || !layoutRef) {
    return Object.freeze({chain, layers: Object.freeze([]), effective: Object.freeze([]), restoredRegions: Object.freeze([]), sources: Object.freeze({}), restoredSources: Object.freeze({})})
  }
  const layers: VisualAdjustmentLayer[] = []
  const effective = new Map<string, VisualRegionAdjustment>()
  const sources: Record<string, string> = {}
  const restored = new Set<string>()
  const restoredSources: Record<string, string> = {}
  for (const scope of chain) {
    const key = `${scope}|${target}|${layoutRef}`
    const list = adjustments[key]
    if (!isAdjustmentList(list) || !list.length) continue
    layers.push(Object.freeze({scope, key, adjustments: Object.freeze([...list])}))
    for (const adjustment of list) {
      if (adjustment.op === 'restore') {
        effective.delete(adjustment.region)
        delete sources[adjustment.region]
        restored.add(adjustment.region)
        restoredSources[adjustment.region] = scope
        continue
      }
      effective.delete(adjustment.region)
      effective.set(adjustment.region, adjustment)
      sources[adjustment.region] = scope
      restored.delete(adjustment.region)
      delete restoredSources[adjustment.region]
    }
  }
  return Object.freeze({
    key: `${target}|${layoutRef}`,
    chain,
    layers: Object.freeze(layers),
    effective: Object.freeze([...effective.values()]),
    restoredRegions: Object.freeze([...restored]),
    sources: Object.freeze({...sources}),
    restoredSources: Object.freeze({...restoredSources})
  })
}

export function hasVisualLayoutAdjustmentLayers(adjustments: VisualLayoutAdjustmentMap | undefined, options: VisualAdjustmentContext & {readonly target: string; readonly layoutRef: string}): boolean {
  return collectEffectiveVisualAdjustments(adjustments, options).layers.length > 0
}

function locateRegion(root: MutableLayoutNode, id: string): LocatedRegion | undefined {
  if (root.type === 'region' && root.id === id) return {node: root}
  if (!root.children) return undefined
  for (let index = 0; index < root.children.length; index++) {
    const child = root.children[index]
    if (child.type === 'region' && child.id === id) return {node: child, parent: root, index}
    const nested = locateRegion(child, id)
    if (nested) return nested
  }
  return undefined
}

function locateVisualRegion(root: VisualLayoutNode, id: string): VisualLayoutNode | undefined {
  if (root.type === 'region' && root.id === id) return root
  for (const child of root.children ?? []) {
    const found = locateVisualRegion(child, id)
    if (found) return found
  }
  return undefined
}

function containsRegion(node: MutableLayoutNode, id: string): boolean {
  if (node.type === 'region' && node.id === id) return true
  for (const child of node.children ?? []) if (containsRegion(child, id)) return true
  return false
}

function collectRequiredActions(root: VisualLayoutNode): Map<string, string> {
  const result = new Map<string, string>()
  const visit = (node: VisualLayoutNode) => {
    if (node.type === 'region' && node.id && node.requiredAction) result.set(node.id, node.requiredAction)
    for (const child of node.children ?? []) visit(child)
  }
  visit(root)
  return result
}

function validateRequiredActions(root: MutableLayoutNode, initialRequired: ReadonlyMap<string, string>, baseRequired: ReadonlyMap<string, string>): boolean {
  const ids = new Set([...initialRequired.keys(), ...baseRequired.keys()])
  for (const id of ids) {
    const located = locateRegion(root, id)
    const action = baseRequired.get(id) ?? initialRequired.get(id)
    const hadInitial = initialRequired.has(id)
    if (!located) {
      if (hadInitial) return false
      continue
    }
    if (!action) continue
    if (located.node.type !== 'region' || located.node.requiredAction !== action || located.node.hidden === true) return false
  }
  return true
}

function restoreRegion(root: MutableLayoutNode, region: string, restoreFrom: MutableLayoutNode): boolean {
  const base = locateRegion(restoreFrom, region)
  if (!base) return false
  const located = locateRegion(root, region)
  if (!located) return false
  const replacement = JSON.parse(JSON.stringify(base.node)) as MutableLayoutNode
  if (!located.parent || located.index === undefined) return false
  located.parent.children![located.index] = replacement
  return true
}

function hideRegion(root: MutableLayoutNode, region: string): boolean {
  const located = locateRegion(root, region)
  if (!located) return false
  located.node.hidden = true
  return true
}

function replaceRegion(root: MutableLayoutNode, region: string, node: VisualLayoutNode): boolean {
  const located = locateRegion(root, region)
  if (!located || !located.parent || located.index === undefined) return false
  located.parent.children![located.index] = JSON.parse(JSON.stringify(node)) as MutableLayoutNode
  return true
}

function moveRegion(root: MutableLayoutNode, adjustment: Extract<VisualRegionAdjustment, {readonly op: 'move'}>): VisualAdjustmentSkipReason | 'moved' {
  const located = locateRegion(root, adjustment.region)
  if (!located) return 'region_missing'
  if (!located.parent || located.index === undefined) return 'invalid_anchor'
  const anchorId = adjustment.before ?? adjustment.after
  if (!anchorId) return 'invalid_anchor'
  if (anchorId === adjustment.region) return 'invalid_anchor'
  const beforeLocate = locateRegion(root, anchorId)
  if (!beforeLocate) return 'anchor_missing'
  if (containsRegion(located.node, anchorId)) return 'invalid_anchor'
  if (beforeLocate.parent && located.parent && beforeLocate.parent === located.parent && beforeLocate.index === located.index) return 'invalid_anchor'
  const [moved] = located.parent.children!.splice(located.index, 1)
  const anchor = locateRegion(root, anchorId)
  if (!anchor || !anchor.parent || anchor.index === undefined) return 'anchor_missing'
  anchor.parent.children!.splice(anchor.index + (adjustment.after ? 1 : 0), 0, moved)
  return 'moved'
}

export type ApplyVisualRegionAdjustmentsOptions = {
  readonly restoreFrom?: VisualLayoutNode
  readonly restoreRegions?: readonly string[]
  readonly target?: string
  readonly layoutRef?: string
  readonly sources?: Readonly<Record<string, string>>
  readonly restoredSources?: Readonly<Record<string, string>>
  readonly slot?: number | 'root'
}

type AdjustmentApplicationState = {
  root: MutableLayoutNode
  readonly rootInput: VisualLayoutNode
  readonly restoreFrom: VisualLayoutNode
  readonly target: string
  readonly layoutRef: string
  readonly slot?: number | 'root'
  readonly initialRequired: ReadonlyMap<string, string>
  readonly baseRequired: ReadonlyMap<string, string>
  readonly sources?: Readonly<Record<string, string>>
  readonly restoredSources?: Readonly<Record<string, string>>
  readonly applied: VisualRegionAdjustment[]
  readonly skipped: VisualSkippedAdjustment[]
  readonly restored: string[]
}

function skipAdjustment(state: AdjustmentApplicationState, adjustment: VisualRegionAdjustment, reason: VisualAdjustmentSkipReason): void {
  const scope = state.sources?.[adjustment.region] ?? state.restoredSources?.[adjustment.region]
  state.skipped.push(
    Object.freeze({
      target: state.target,
      layoutRef: state.layoutRef,
      region: adjustment.region,
      op: adjustment.op,
      reason,
      adjustment,
      recoverable: true,
      ...(scope ? {scope} : {}),
      ...(state.slot !== undefined ? {slot: state.slot} : {})
    })
  )
}

function acceptCandidate(state: AdjustmentApplicationState, candidate: MutableLayoutNode): VisualLayoutNode | undefined {
  const normalized = normalizeVisualLayoutTree(asVisualNode(candidate), 'layout')
  if (!normalized) return undefined
  if (!validateRequiredActions(candidate, state.initialRequired, state.baseRequired)) return undefined
  return normalized
}

function adoptAcceptedCandidate(state: AdjustmentApplicationState, accepted: VisualLayoutNode): void {
  state.root = asMutable(accepted)
}

function protectedRegionAction(state: AdjustmentApplicationState, region: string): string | undefined {
  const initialNode = locateVisualRegion(state.rootInput, region)
  return initialNode?.requiredAction ?? state.baseRequired.get(region)
}

function applyExplicitRestoreRegions(state: AdjustmentApplicationState, restoreRegions: readonly string[] | undefined): void {
  for (const region of restoreRegions ?? []) {
    const adjustment: VisualRegionAdjustment = {op: 'restore', region}
    if (!locateVisualRegion(state.restoreFrom, region)) {
      // Restoring an inherited edit on the unmodified base is already a no-op.
      if (state.rootInput === state.restoreFrom) {
        state.restored.push(region)
        continue
      }
      skipAdjustment(state, adjustment, 'region_missing')
      continue
    }
    const candidate = asMutable(asVisualNode(state.root))
    if (!restoreRegion(candidate, region, asMutable(state.restoreFrom))) {
      skipAdjustment(state, adjustment, 'region_missing')
      continue
    }
    const accepted = acceptCandidate(state, candidate)
    if (!accepted) {
      skipAdjustment(state, adjustment, 'invalid_tree')
      continue
    }
    adoptAcceptedCandidate(state, accepted)
    state.restored.push(region)
  }
}

function applyRestoreAdjustment(state: AdjustmentApplicationState, adjustment: Extract<VisualRegionAdjustment, {readonly op: 'restore'}>): void {
  if (!locateVisualRegion(state.restoreFrom, adjustment.region)) {
    skipAdjustment(state, adjustment, 'region_missing')
    return
  }
  const candidate = asMutable(asVisualNode(state.root))
  if (!restoreRegion(candidate, adjustment.region, asMutable(state.restoreFrom))) {
    skipAdjustment(state, adjustment, 'region_missing')
    return
  }
  const accepted = acceptCandidate(state, candidate)
  if (!accepted) {
    skipAdjustment(state, adjustment, 'invalid_tree')
    return
  }
  adoptAcceptedCandidate(state, accepted)
  state.restored.push(adjustment.region)
}

function applyHideAdjustment(state: AdjustmentApplicationState, adjustment: Extract<VisualRegionAdjustment, {readonly op: 'hide'}>, candidate: MutableLayoutNode, located: LocatedRegion): void {
  if (located.node.requiredAction || protectedRegionAction(state, adjustment.region)) {
    skipAdjustment(state, adjustment, 'host_protected')
    return
  }
  hideRegion(candidate, adjustment.region)
  const accepted = acceptCandidate(state, candidate)
  if (!accepted) {
    skipAdjustment(state, adjustment, 'invalid_tree')
    return
  }
  adoptAcceptedCandidate(state, accepted)
  state.applied.push(adjustment)
}

function applyReplaceAdjustment(state: AdjustmentApplicationState, adjustment: Extract<VisualRegionAdjustment, {readonly op: 'replace'}>, candidate: MutableLayoutNode, located: LocatedRegion): void {
  const replacement = adjustment.node
  const protectedAction = protectedRegionAction(state, adjustment.region)
  if (located.node.requiredAction || protectedAction) {
    const action = located.node.requiredAction ?? protectedAction
    if (replacement.type !== 'region' || replacement.id !== adjustment.region || replacement.requiredAction !== action || replacement.hidden === true) {
      skipAdjustment(state, adjustment, 'host_protected')
      return
    }
  }
  if (!replaceRegion(candidate, adjustment.region, replacement)) {
    skipAdjustment(state, adjustment, 'region_missing')
    return
  }
  const accepted = acceptCandidate(state, candidate)
  if (!accepted) {
    skipAdjustment(state, adjustment, 'host_protected')
    return
  }
  adoptAcceptedCandidate(state, accepted)
  state.applied.push(adjustment)
}

function applyMoveAdjustment(state: AdjustmentApplicationState, adjustment: Extract<VisualRegionAdjustment, {readonly op: 'move'}>, candidate: MutableLayoutNode): void {
  const moved = moveRegion(candidate, adjustment)
  if (moved !== 'moved') {
    skipAdjustment(state, adjustment, moved)
    return
  }
  const accepted = acceptCandidate(state, candidate)
  if (!accepted) {
    skipAdjustment(state, adjustment, 'invalid_anchor')
    return
  }
  adoptAcceptedCandidate(state, accepted)
  state.applied.push(adjustment)
}

function applyRegionAdjustment(state: AdjustmentApplicationState, adjustment: VisualRegionAdjustment): void {
  if (adjustment.op === 'restore') {
    applyRestoreAdjustment(state, adjustment)
    return
  }
  const candidate = asMutable(asVisualNode(state.root))
  const located = locateRegion(candidate, adjustment.region)
  if (!located) {
    skipAdjustment(state, adjustment, 'region_missing')
    return
  }
  if (adjustment.op === 'hide') {
    applyHideAdjustment(state, adjustment, candidate, located)
    return
  }
  if (adjustment.op === 'replace') {
    applyReplaceAdjustment(state, adjustment, candidate, located)
    return
  }
  applyMoveAdjustment(state, adjustment, candidate)
}

/** Apply semantic region edits to one selected layout root. Each failing edit
 * is skipped independently; earlier successful edits stay applied and the
 * stored adjustment is never deleted here. */
export function applyVisualRegionAdjustments(rootInput: VisualLayoutNode, adjustments: readonly VisualRegionAdjustment[], options: ApplyVisualRegionAdjustmentsOptions = {}): VisualAdjustmentApplication {
  const restoreFrom = options.restoreFrom ?? rootInput
  const state: AdjustmentApplicationState = {
    root: asMutable(rootInput),
    rootInput,
    restoreFrom,
    target: options.target ?? '',
    layoutRef: options.layoutRef ?? '',
    ...(options.slot !== undefined ? {slot: options.slot} : {}),
    initialRequired: collectRequiredActions(rootInput),
    baseRequired: collectRequiredActions(restoreFrom),
    ...(options.sources ? {sources: options.sources} : {}),
    ...(options.restoredSources ? {restoredSources: options.restoredSources} : {}),
    applied: [],
    skipped: [],
    restored: []
  }
  applyExplicitRestoreRegions(state, options.restoreRegions)
  for (const adjustment of adjustments) applyRegionAdjustment(state, adjustment)
  const final = normalizeVisualLayoutTree(asVisualNode(state.root), 'layout') ?? rootInput
  return Object.freeze({root: final, applied: Object.freeze(state.applied), skipped: Object.freeze(state.skipped), restored: Object.freeze(state.restored)})
}

function dedupeAdjustments(input: readonly VisualRegionAdjustment[]): readonly VisualRegionAdjustment[] {
  const seen = new Set<string>()
  const result: VisualRegionAdjustment[] = []
  for (const adjustment of input) {
    const key = JSON.stringify(adjustment)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(adjustment)
  }
  return Object.freeze(result)
}

function dedupeSkipped(input: readonly VisualSkippedAdjustment[]): readonly VisualSkippedAdjustment[] {
  const seen = new Set<string>()
  const result: VisualSkippedAdjustment[] = []
  for (const item of input) {
    const key = `${item.region}|${item.op}|${item.reason}|${item.scope ?? ''}|${item.slot ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(item)
  }
  return Object.freeze(result)
}

function collectRuntimeAdjustments(input: VisualLayoutRuntimeInput): {readonly collected: EffectiveVisualAdjustments; readonly semantic: boolean; readonly legacy: VisualLayoutOverride | undefined} {
  const collected = collectEffectiveVisualAdjustments(input.adjustments, {
    target: input.target,
    layoutRef: input.layoutRef,
    ...(input.platform ? {platform: input.platform} : {}),
    ...(input.device ? {device: input.device} : {}),
    ...(input.window ? {window: input.window} : {})
  })
  const legacy = input.legacyOverride && input.legacyOverride.layoutRef === input.layoutRef ? input.legacyOverride : undefined
  return {collected, semantic: collected.layers.length > 0, legacy}
}

function buildRuntimeAdjustment(collected: EffectiveVisualAdjustments, semantic: boolean, usedLegacyOverride: boolean, applied: readonly VisualRegionAdjustment[] = Object.freeze([]), skipped: readonly VisualSkippedAdjustment[] = Object.freeze([])): VisualLayoutRuntimeAdjustment {
  return Object.freeze({
    semantic,
    chain: collected.chain,
    effective: collected.effective,
    restoredRegions: collected.restoredRegions,
    applied,
    skipped,
    usedLegacyOverride
  })
}

function runtimeApplyOptions(input: VisualLayoutRuntimeInput, collected: EffectiveVisualAdjustments, restoreFrom: VisualLayoutNode, slot: number | 'root'): ApplyVisualRegionAdjustmentsOptions {
  return {
    restoreFrom,
    restoreRegions: collected.restoredRegions,
    target: input.target,
    layoutRef: input.layoutRef,
    sources: collected.sources,
    restoredSources: collected.restoredSources,
    slot
  }
}

function runtimeLayoutDocument(source: VisualLayoutDocument, root: VisualLayoutNode, breakpoints?: VisualLayoutDocument['breakpoints']): VisualLayoutDocument {
  return {
    schema: 1,
    surface: source.surface,
    root,
    ...(breakpoints?.length ? {breakpoints} : {}),
    ...(source.platforms ? {platforms: source.platforms} : {}),
    ...(source.capabilities ? {capabilities: source.capabilities} : {})
  }
}

/** Resolve a layout document against user semantic edits. Complete legacy tree
 * overrides stay complete trees; when semantic edits coexist with one, the
 * edits are applied on top while an explicit restore returns the edited region
 * to the current base document. */
export function resolveVisualLayoutRuntime(input: VisualLayoutRuntimeInput): VisualLayoutRuntimeResult {
  const {collected, semantic, legacy} = collectRuntimeAdjustments(input)
  if (!semantic) {
    return Object.freeze({
      layout: input.layout,
      ...(legacy ? {override: legacy} : {}),
      adjustment: buildRuntimeAdjustment(collected, false, Boolean(legacy))
    })
  }
  const selectedBase = input.width && input.width > 0 ? selectLayoutRoot(input.layout, input.width) : input.layout.root
  const applyOptions = (restoreFrom: VisualLayoutNode, slot: number | 'root') => runtimeApplyOptions(input, collected, restoreFrom, slot)
  if (legacy) {
    const application = applyVisualRegionAdjustments(legacy.root, collected.effective, applyOptions(selectedBase, 'root'))
    return Object.freeze({
      layout: runtimeLayoutDocument(input.layout, application.root),
      adjustment: buildRuntimeAdjustment(collected, true, true, application.applied, application.skipped)
    })
  }
  const rootApplication = applyVisualRegionAdjustments(input.layout.root, collected.effective, applyOptions(input.layout.root, 'root'))
  const applied: VisualRegionAdjustment[] = [...rootApplication.applied]
  const skipped: VisualSkippedAdjustment[] = [...rootApplication.skipped]
  const breakpoints = input.layout.breakpoints?.map((point, index) => {
    const application = applyVisualRegionAdjustments(point.root, collected.effective, applyOptions(point.root, index))
    applied.push(...application.applied)
    skipped.push(...application.skipped)
    return {...point, root: application.root}
  })
  const layout = runtimeLayoutDocument(input.layout, rootApplication.root, breakpoints)
  return Object.freeze({
    layout,
    adjustment: buildRuntimeAdjustment(collected, true, false, dedupeAdjustments(applied), dedupeSkipped(skipped))
  })
}

/** Resolve the current width: choose the breakpoint root first, then apply the
 * stored per-region edits to that selected root. */
export function resolveVisualLayoutAtWidth(input: VisualLayoutRuntimeInput & {readonly width: number}): {readonly root: VisualLayoutNode; readonly adjustment: VisualLayoutRuntimeAdjustment} {
  const {collected, semantic, legacy} = collectRuntimeAdjustments(input)
  const selectedBase = selectLayoutRoot(input.layout, input.width)
  if (!semantic) {
    return Object.freeze({
      root: legacy ? legacy.root : selectedBase,
      adjustment: buildRuntimeAdjustment(collected, false, Boolean(legacy))
    })
  }
  const application = applyVisualRegionAdjustments(legacy ? legacy.root : selectedBase, collected.effective, runtimeApplyOptions(input, collected, selectedBase, 'root'))
  return Object.freeze({
    root: application.root,
    adjustment: buildRuntimeAdjustment(collected, true, Boolean(legacy), application.applied, application.skipped)
  })
}

export const VISUAL_ADJUSTMENT_LIMITS = Object.freeze({
  entries: MAX_ADJUSTMENT_ENTRIES,
  perEntry: MAX_ADJUSTMENTS_PER_ENTRY,
  nodes: MAX_ADJUSTMENT_NODES
})
