import {useSyncExternalStore} from 'react'
import {isPublicVisualParamKey, isPublicVisualScalar, isVisualRegionId, normalizeVisualLayoutTree, type VisualLayoutNode, type VisualLayoutOverride, type VisualLayoutValue} from './layout'
import {emptyVisualComposition, inspectCompositionLayouts, inspectCompositionParams, inspectCompositionParamsByScope, normalizeVisualComposition, visualCompositionLayoutKey, VISUAL_COMPOSITION_KIND, VISUAL_COMPOSITION_SCHEMA, type VisualComposition} from './compositionModel'
import {hasVisualLayoutAdjustmentLayers, inspectVisualLayoutAdjustments, normalizeVisualRegionAdjustment, parseVisualLayoutAdjustmentKey, visualAdjustmentScopeChain, visualLayoutAdjustmentKey, visualLayoutReferenceKey, type VisualAdjustmentContext, type VisualRegionAdjustment} from './layoutAdjustments'
import {isValidVisualDeviceKey, resolveVisualDeviceContext, visualDeviceKeys, visualDeviceLookupKeys} from './device'
import {inspectVisualIntents, normalizeVisualIntents, normalizeVisualTarget, parseVisualReference, VISUAL_LIMITS, withVisualPreference, type VisualChoice, type VisualIntents, type VisualSelectionSnapshot} from './rules'
import {commitVisualState, configureVisualStateStore, getVisualState, subscribeVisualState} from './storage'
import {withoutScopedVisualInstanceParams} from './instanceParams'
import {countVisualInstanceParamValues, inspectVisualInstanceParamScopes, inspectVisualLegacyParamOwners, parseVisualInstanceParamEntryKey, type VisualInstanceParamScopes, type VisualLegacyParamOwners} from './instanceParamsModel'
import {BUILTIN_PLAYER_OPTIONS, countVisualOptionParamValues, resolveVisualEffectiveAppearance, resolveVisualEffectiveParams as resolveUnifiedVisualParams, visualActivePresetOptions, visualOptionWritesToFlatParams, withoutScopedVisualOptionParams, type VisualOptionParamScopes} from './optionBindings'
import {inspectVisualOptionParams} from './optionParamsModel'
import {countVisualButtonBindingValues, inspectVisualButtonBindings, type VisualButtonBindingScopes} from './buttonBindingsModel'
import {withoutScopedVisualButtonBindings} from './buttonBindings'
import {VISUAL_LAYOUT_TOKEN_PARAM_KEYS} from './slotContract'

export {VISUAL_COMPOSITION_KIND, VISUAL_COMPOSITION_SCHEMA, normalizeVisualComposition}
export {VISUAL_COMPOSITION_STORAGE_KEY} from './compositionModel'
export type {VisualComposition}
export type {VisualAdjustmentContext, VisualAdjustmentLayer, VisualLayoutAdjustmentMap, VisualRegionAdjustment, VisualSkippedAdjustment} from './layoutAdjustments'
export {
  clearScopedDraftInstanceParam,
  clearVisualInstanceParam,
  collectVisualInstanceParamEntries,
  collectVisualParamInstances,
  getScopedDraftInstanceParam,
  getVisualInstanceParam,
  isVisualParamValueCompatible,
  lockVisualLegacyParamOwners,
  parseVisualDeclaredParams,
  resolveVisualInstanceParam,
  resolveVisualInstanceParams,
  visualInstanceParamIdentityFor,
  visualInstanceParamScopeKey,
  withScopedDraftInstanceParam,
  withVisualInstanceParam,
  type VisualDeclaredParam,
  type VisualInstanceCollectionOptions,
  type VisualInstanceParamAttribution,
  type VisualInstanceParamDraftLike,
  type VisualInstanceParamEntry,
  type VisualInstanceParamResolution,
  type VisualInstanceParamScopeOptions,
  type VisualInstanceParamSource,
  type VisualParamInstance
} from './instanceParams'
export {
  countVisualInstanceParamValues,
  normalizeVisualInstanceParamIdentity,
  normalizeVisualInstanceParamScopes,
  normalizeVisualLegacyParamOwners,
  normalizeVisualStableReference,
  parseVisualInstanceParamEntryKey,
  parseVisualInstanceParamIdentityKey,
  visualInstanceParamEntryKey,
  visualInstanceParamIdentityKey,
  VISUAL_LEGACY_PARAM_OWNER_MAX_ENTRIES,
  VISUAL_INSTANCE_PARAM_MAX_ENTRIES,
  VISUAL_INSTANCE_PARAM_MAX_INSTANCES_PER_SCOPE,
  VISUAL_INSTANCE_PARAM_MAX_KEY_LENGTH,
  VISUAL_INSTANCE_PARAM_MAX_PATH_LENGTH,
  VISUAL_INSTANCE_PARAM_MAX_PATH_SEGMENTS,
  VISUAL_INSTANCE_PARAM_MAX_SCOPES,
  VISUAL_INSTANCE_PARAM_MAX_VALUES_PER_INSTANCE,
  type VisualInstanceParamEntryIdentity,
  type VisualInstanceParamIdentity,
  type VisualInstanceParamScopes,
  type VisualLegacyParamOwners
} from './instanceParamsModel'
export {
  applyVisualOptionRegionsToLayout,
  unhideOptionRegionsInLayout,
  clearScopedDraftOptionParam,
  clearVisualOptionParam,
  countVisualOptionParamValues,
  getScopedDraftOptionParam,
  getVisualOptionParam,
  hasVisualOptionParam,
  isVisualOptionValueCompatible,
  normalizeVisualOptionParams,
  resolveVisualEffectiveAppearance,
  resolveVisualEffectiveParams,
  visualActiveCompositionRef,
  visualActivePresetOptions,
  visualEffectiveTargetParams,
  visualOptionWritesToFlatParams,
  visualRegionRulesForLayout,
  visualResolvedInstanceParams,
  visualStyleOverridesForLayout,
  visualOptionDefaultValue,
  withScopedDraftOptionParam,
  withVisualOptionParam,
  withoutScopedVisualOptionParams,
  BUILTIN_PLAYER_COMPOSITION_REF,
  BUILTIN_PLAYER_OPTIONS,
  isBuiltinCompositionSnapshot,
  VISUAL_OPTION_PARAM_WILDCARD_REF,
  VISUAL_OPTION_PARAM_MAX_COMPOSITIONS_PER_SCOPE,
  VISUAL_OPTION_PARAM_MAX_ENTRIES,
  VISUAL_OPTION_PARAM_MAX_OPTIONS_PER_SCOPE,
  VISUAL_OPTION_PARAM_MAX_SCOPES,
  type VisualEffectiveAppearance,
  type VisualEffectiveOption,
  type VisualOptionDraftLike,
  type VisualOptionParamScopes,
  type VisualOptionScopeOptions,
  type VisualResolvedInstance,
  type VisualResolvedRegionRule,
  type VisualResolvedStyleOverride
} from './optionBindings'

export type VisualCompositionState = {readonly intents: VisualIntents; readonly composition: VisualComposition}

export type VisualCompositionDraft = VisualCompositionState & {
  readonly scope: 'global' | 'device'
  readonly device: string
  readonly window?: string
  readonly platform?: string
}

export type VisualCompositionDiff =
  | {readonly kind: 'binding'; readonly target: string; readonly scope: string; readonly before: string; readonly after: string; readonly ownerScope?: string}
  | {readonly kind: 'params'; readonly key: string; readonly scope?: string; readonly before: string; readonly after: string; readonly ownerScope?: string}
  | {
      readonly kind: 'instance-params'
      readonly key: string
      readonly param: string
      readonly compositionRef: string
      readonly target: string
      readonly instancePath: string
      readonly contributionRef: string
      readonly scope: string
      readonly before: string
      readonly after: string
      readonly ownerScope: string
    }
  | {readonly kind: 'option-params'; readonly key: string; readonly compositionRef?: string; readonly scope: string; readonly before: string; readonly after: string; readonly ownerScope: string}
  | {
      readonly kind: 'button-bindings'
      readonly target: string
      readonly device: string
      readonly scope: string
      readonly compositionRef: string
      readonly surface: string
      readonly layoutRef: string
      readonly positionId: string
      readonly before: string
      readonly after: string
      readonly ownerScope: string
    }
  | {readonly kind: 'layout'; readonly target: string; readonly device: string; readonly before: string; readonly after: string; readonly ownerScope?: string}
  | {
      readonly kind: 'adjustment'
      readonly target: string
      readonly device: string
      readonly region: string
      readonly op: string
      readonly scope: string
      readonly before: string
      readonly after: string
      readonly ownerScope?: string
    }

export type VisualCompositionExport = {
  readonly kind: typeof VISUAL_COMPOSITION_KIND
  readonly schema: typeof VISUAL_COMPOSITION_SCHEMA
  readonly intents: VisualIntents
  readonly composition: VisualComposition
}

export type VisualCompositionImportResult = {readonly ok: true; readonly state: VisualCompositionState; readonly warnings: readonly string[]} | {readonly ok: false; readonly reason: string}

/** Explicit, catchable failure raised when an import cannot be merged without
 * dropping or truncating budgeted tables. R50/R51 should catch this error for
 * their own option tables instead of normalizing an over-budget merge to empty. */
export class VisualCompositionImportError extends Error {
  readonly code: string

  constructor(message: string, code = 'visual-import-failed') {
    super(message)
    this.name = 'VisualCompositionImportError'
    this.code = code
  }
}

export type VisualMissingDependency = {readonly target: string; readonly reason: string; readonly reference?: string}

type VisualCompositionScopeKind = 'region' | 'device' | 'global'

export type VisualCompositionScopeOptions = {
  readonly scope?: VisualCompositionScopeKind
  readonly device?: string
  readonly window?: string
  readonly platform?: string
}

export type VisualCompositionContext = VisualAdjustmentContext

export type VisualCompositionScopeSummary = {
  readonly scope: string
  readonly intents: boolean
  readonly params: boolean
  readonly instanceParams: boolean
  readonly optionParams: boolean
  readonly buttonBindings: boolean
  readonly layouts: boolean
  readonly adjustments: boolean
}

export type VisualCompositionHistory = {
  readonly past: readonly VisualCompositionState[]
  readonly present: VisualCompositionState
  readonly future: readonly VisualCompositionState[]
  readonly limit: number
}

export type VisualImportMergeOptions = VisualCompositionScopeOptions & {
  readonly sourceScope?: string
}

const MAX_IMPORT_BYTES = 512 * 1024
const MAX_HISTORY = 100
const DANGEROUS = new Set(['__proto__', 'constructor', 'prototype'])
const PRIVATE_IMPORT_KEYS = new Set(['permissions', 'permission', 'grants', 'grant', 'account', 'credentials', 'credential', 'tokens', 'token', 'authorization', 'cookie', 'password', 'secret', 'uid', 'session', 'private', 'privatestate'])

function emptyComposition(): VisualComposition {
  return emptyVisualComposition()
}

function compareText(left: string, right: string) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function compareScopeKeys(left: string, right: string) {
  if (left === 'global' && right !== 'global') return -1
  if (right === 'global') return 1
  return compareText(left, right)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function plain(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

function hasOwn(value: object, key: string) {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function inspectImportValue(value: unknown, found: Set<string>, pending: unknown[]): boolean {
  if (Array.isArray(value)) {
    for (const child of value) if (isRecord(child) || Array.isArray(child)) pending.push(child)
    return false
  }
  if (!isRecord(value)) return false
  for (const key of Object.keys(value)) {
    if (DANGEROUS.has(key)) return true
    if (PRIVATE_IMPORT_KEYS.has(key.toLowerCase())) found.add(key)
    const child = value[key]
    if (isRecord(child) || Array.isArray(child)) pending.push(child)
  }
  return false
}

function scanImportKeys(root: unknown): {readonly dangerous: boolean; readonly privateKeys: readonly string[]} {
  const found = new Set<string>()
  const pending: unknown[] = [root]
  let visited = 0
  while (pending.length) {
    visited++
    if (visited > 4096 || inspectImportValue(pending.pop(), found, pending)) return {dangerous: true, privateKeys: []}
  }
  return {dangerous: false, privateKeys: [...found]}
}

function layoutKey(device: string, target: string) {
  return visualCompositionLayoutKey(device, target)
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const listeners = new Set<() => void>()
let observedComposition: VisualComposition | undefined
let observingStore = false

function observeCompositionStore() {
  if (!observingStore) {
    observingStore = true
    subscribeVisualState(() => {
      const next = getVisualState().composition
      if (next === observedComposition) return
      observedComposition = next
      notify()
    })
  }
  observedComposition = getVisualState().composition
}

function notify() {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // A single consumer must not block composition commits.
    }
  }
}

export function installVisualComposition(options: {readonly storage?: StorageLike} = {}) {
  const stopStore = configureVisualStateStore({storage: options.storage})
  observeCompositionStore()
  notify()
  return () => {
    stopStore()
    observedComposition = undefined
    notify()
  }
}

export function getVisualComposition(): VisualComposition {
  return getVisualState().composition
}

export function subscribeVisualComposition(listener: () => void) {
  observeCompositionStore()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useVisualComposition(): VisualComposition {
  return useSyncExternalStore(subscribeVisualComposition, getVisualComposition, getVisualComposition)
}

export function setVisualComposition(value: unknown): VisualComposition {
  const current = getVisualState()
  const result = commitVisualState({baseRevision: current.revision, composition: value as VisualComposition})
  if (!result.ok) return current.composition
  return result.state.composition
}

export function clearVisualComposition(): VisualComposition {
  return setVisualComposition(emptyComposition())
}

function isScopedDraft(draft: VisualCompositionState): draft is VisualCompositionDraft {
  const candidate = draft as Partial<VisualCompositionDraft>
  return (candidate.scope === 'global' || candidate.scope === 'device') && typeof candidate.device === 'string'
}

function canonicalDeviceScopeKey(deviceInput: string | undefined, windowInput?: string, platformInput?: string): string | undefined {
  const device = typeof deviceInput === 'string' ? deviceInput.trim() : ''
  const window = typeof windowInput === 'string' ? windowInput.trim() : ''
  const platform = typeof platformInput === 'string' ? platformInput.trim() : ''
  if (device === 'global' && !window) return 'global'
  if (!device && !window && !platform) return undefined
  const resolved = resolveVisualDeviceContext({
    ...(platform ? {platform} : {}),
    ...(device ? {device} : {}),
    ...(window ? {window} : {})
  })
  return resolved.scopeKey
}

/** Canonical device/window key used for scoped parameters and drafts. */
export function visualCompositionScopeKey(options: VisualCompositionScopeOptions = {}): string {
  const scope = options.scope ?? 'device'
  if (scope === 'global') return 'global'
  const key = canonicalDeviceScopeKey(options.device, options.window, options.platform)
  return key ?? 'desktop'
}

function scopeMatchKeys(scope: string, rawDevice?: string): string[] {
  const keys: string[] = [scope]
  const legacyFloating = rawDevice === 'floating' || scope === 'desktop@floating'
  if (legacyFloating) {
    if (!keys.includes('floating')) keys.push('floating')
    if (!keys.includes('desktop@floating')) keys.push('desktop@floating')
  }
  return keys
}

function clearScopeKeys(device: string, windowName?: string): string[] {
  const rawWindow = typeof windowName === 'string' ? windowName.trim() : ''
  if (rawWindow && rawWindow !== 'main') return scopeMatchKeys(canonicalDeviceScopeKey(device, rawWindow) ?? device, device)
  if (device === 'floating') return ['floating', 'desktop@floating']
  return [device]
}

function draftScopeMatchKeys(draft: VisualCompositionState, scope: string, rawDevice?: string): readonly string[] {
  if (scope === 'global') return ['global']
  const device = rawDevice ?? (isScopedDraft(draft) ? draft.device : undefined)
  return scopeMatchKeys(scope, device)
}

function layoutEntryDevice(key: string): string {
  const separator = key.indexOf('|')
  return separator > 0 ? key.slice(0, separator) : ''
}

function layoutEntryTarget(key: string): string {
  const separator = key.indexOf('|')
  return separator > 0 ? key.slice(separator + 1) : ''
}

function removeLayoutEntries(layouts: Readonly<Record<string, VisualLayoutOverride>>, isRemoved: (key: string) => boolean): Record<string, VisualLayoutOverride> {
  const result: Record<string, VisualLayoutOverride> = {}
  for (const [key, value] of Object.entries(layouts)) {
    if (!isRemoved(key)) result[key] = value
  }
  return result
}

function removeAdjustmentEntries(adjustments: Readonly<Record<string, readonly VisualRegionAdjustment[]>>, isRemoved: (parsed: {readonly scope: string; readonly target: string}) => boolean): Record<string, readonly VisualRegionAdjustment[]> {
  const result: Record<string, readonly VisualRegionAdjustment[]> = {}
  for (const [key, value] of Object.entries(adjustments)) {
    const parsed = parseVisualLayoutAdjustmentKey(key)
    if (parsed && isRemoved(parsed)) continue
    result[key] = value
  }
  return result
}

/** Clear only the layout override and region edits for one device/window scope
 * and target. Appearance parameters and other scopes stay intact. */
export function clearVisualLayoutOverride(targetInput: string, deviceInput: string, windowInput?: string): VisualComposition {
  const target = normalizeVisualTarget(targetInput)
  const current = getVisualState().composition
  if (!target || !target.startsWith('layout:') || !isValidVisualDeviceKey(deviceInput)) return current
  const rawDevice = deviceInput.trim()
  const keys = clearScopeKeys(rawDevice, windowInput)
  const layouts = removeLayoutEntries(current.layouts, key => keys.includes(layoutEntryDevice(key)) && layoutEntryTarget(key) === target)
  const adjustments = removeAdjustmentEntries(current.adjustments ?? {}, parsed => parsed.target === target && keys.includes(parsed.scope))
  const changed = Object.keys(layouts).length !== Object.keys(current.layouts).length || Object.keys(adjustments).length !== Object.keys(current.adjustments ?? {}).length
  if (!changed) return current
  return setVisualComposition({
    version: 1,
    params: current.params,
    layouts,
    ...(current.paramsByScope ? {paramsByScope: current.paramsByScope} : {}),
    ...(current.instanceParams ? {instanceParams: current.instanceParams} : {}),
    ...(current.legacyParamOwners ? {legacyParamOwners: current.legacyParamOwners} : {}),
    ...(current.optionParams ? {optionParams: current.optionParams} : {}),
    ...(current.buttonBindings ? {buttonBindings: current.buttonBindings} : {}),
    ...(Object.keys(adjustments).length ? {adjustments} : {})
  })
}

/** Legacy complete-tree override lookup without semantic-adjustment masking. */
export function getVisualLayoutFullOverride(composition: VisualComposition, target: string, device: string, window?: string): VisualLayoutOverride | undefined {
  const normalizedTarget = normalizeVisualTarget(target)
  if (!normalizedTarget) return undefined
  for (const key of visualDeviceLookupKeys(device, window)) {
    const direct = composition.layouts[layoutKey(key, normalizedTarget)]
    if (direct) return direct
  }
  return composition.layouts[layoutKey('global', normalizedTarget)]
}

export function getVisualLayoutOverride(composition: VisualComposition, target: string, device: string, window?: string): VisualLayoutOverride | undefined {
  const candidate = getVisualLayoutFullOverride(composition, target, device, window)
  if (!candidate) return undefined
  const normalizedTarget = normalizeVisualTarget(target)
  if (!normalizedTarget) return undefined
  if (
    hasVisualLayoutAdjustmentLayers(composition.adjustments, {
      target: normalizedTarget,
      layoutRef: candidate.layoutRef,
      ...(device ? {device} : {}),
      ...(window ? {window} : {})
    })
  )
    return undefined
  return candidate
}

function contextFromSnapshot(snapshot: VisualSelectionSnapshot | undefined, context?: VisualCompositionContext): VisualAdjustmentContext {
  const platform = context?.platform ?? snapshot?.platform
  const device = context?.device ?? snapshot?.device
  const windowName = context?.window ?? snapshot?.window
  return {
    ...(platform ? {platform} : {}),
    ...(device ? {device} : {}),
    ...(windowName ? {window: windowName} : {})
  }
}

export const VISUAL_LYRIC_SCALE_PARAM = 'lyric_scale'
export const VISUAL_LYRIC_SCALE_MIN = 1
export const VISUAL_LYRIC_SCALE_MAX = 1.3

/** Normalize the published lyric size ratio to 100%-130%. Percent input is
 * accepted as a convenience for scroll/slider callers and stored as a ratio. */
export function normalizeVisualLyricScale(value: unknown): number {
  let numeric: number
  if (typeof value === 'number') numeric = value
  else if (typeof value === 'string' && value.trim()) numeric = Number(value)
  else return VISUAL_LYRIC_SCALE_MIN
  if (!Number.isFinite(numeric)) return VISUAL_LYRIC_SCALE_MIN
  if (numeric > 3) numeric /= 100
  return Math.max(VISUAL_LYRIC_SCALE_MIN, Math.min(VISUAL_LYRIC_SCALE_MAX, numeric))
}

function hasExplicitBuiltinPreset(snapshot: VisualSelectionSnapshot | undefined, scope: string): boolean {
  return snapshot?.intents.devices?.[scope]?.preset?.kind === 'builtin'
}

function clearMergedParams(params: Record<string, VisualLayoutValue>, sources?: Record<string, string>) {
  for (const key of Object.keys(params)) delete params[key]
  if (sources) for (const key of Object.keys(sources)) delete sources[key]
}

/** Resolve appearance parameters for the current device/window. Preset values
 * form the base, legacy shared params remain readable, and new scoped params
 * override in global -> platform -> device -> window order. An explicit builtin
 * preset at a scope masks inherited values without deleting stored originals. */
export function resolveEffectiveVisualParams(snapshot: VisualSelectionSnapshot | undefined, composition: VisualComposition, context?: VisualCompositionContext): Record<string, VisualLayoutValue> {
  return resolveUnifiedVisualParams(snapshot, composition, context)
}

export function resolveVisualParamsWithSources(snapshot: VisualSelectionSnapshot | undefined, composition: VisualComposition, context?: VisualCompositionContext): {readonly params: Record<string, VisualLayoutValue>; readonly sources: Readonly<Record<string, string>>} {
  const params: Record<string, VisualLayoutValue> = {}
  const sources: Record<string, string> = {}
  const write = (source: unknown, label: string) => {
    if (!isRecord(source)) return
    for (const [key, value] of Object.entries(source)) {
      if (!isPublicVisualParamKey(key) || !isPublicVisualScalar(value)) continue
      params[key] = value
      sources[key] = label
    }
  }
  write(snapshot?.preset?.params, 'preset')
  write(composition.params, 'legacy')
  const scopeContext = contextFromSnapshot(snapshot, context)
  for (const scope of visualAdjustmentScopeChain(scopeContext)) {
    if (hasExplicitBuiltinPreset(snapshot, scope)) clearMergedParams(params, sources)
    write(composition.paramsByScope?.[scope], scope)
  }
  const appearance = resolveVisualEffectiveAppearance(snapshot, composition, context ? {context} : undefined)
  for (const [optionId, item] of Object.entries(appearance.options)) {
    if (!visualOptionWritesToFlatParams(snapshot, item)) continue
    if (!isPublicVisualScalar(item.value)) continue
    params[optionId] = item.value
    sources[optionId] = item.source === 'override' && item.scope ? item.scope : item.source
  }
  return {params, sources}
}

/** Effective lyric font scale for one device/window scope. */
export function resolveVisualLyricScale(snapshot: VisualSelectionSnapshot | undefined, composition: VisualComposition, context?: VisualCompositionContext): number {
  const params = resolveEffectiveVisualParams(snapshot, composition, context)
  return normalizeVisualLyricScale(params[VISUAL_LYRIC_SCALE_PARAM])
}

/** Exact parameter override map for one editing scope, without inheritance. */
export function getVisualScopeParams(composition: VisualComposition, options: VisualCompositionScopeOptions = {}): Readonly<Record<string, VisualLayoutValue>> {
  const scope = visualCompositionScopeKey(options)
  return composition.paramsByScope?.[scope] ?? {}
}

export function visualCompositionState(intents: VisualIntents, composition: VisualComposition): VisualCompositionState {
  return Object.freeze({intents: normalizeVisualIntents(intents), composition: normalizeVisualComposition(composition)})
}

export function visualCompositionDraft(intents: VisualIntents, composition: VisualComposition, scope: 'global' | 'device', device: string, context: {readonly window?: string; readonly platform?: string} = {}): VisualCompositionDraft {
  return Object.freeze({
    ...visualCompositionState(intents, composition),
    scope,
    device,
    ...(context.window ? {window: context.window} : {}),
    ...(context.platform ? {platform: context.platform} : {})
  })
}

type DraftOperationContext = {
  readonly scope: VisualCompositionScopeKind
  readonly device: string
  readonly window?: string
  readonly platform?: string
}

function draftContext(draft: VisualCompositionState, input?: VisualCompositionScopeOptions): DraftOperationContext {
  const candidate = draft as Partial<VisualCompositionDraft>
  const scope = input?.scope ?? (candidate.scope === 'global' || candidate.scope === 'device' ? candidate.scope : 'device')
  const device = input?.device ?? (typeof candidate.device === 'string' ? candidate.device : '')
  const window = input?.window ?? candidate.window
  const platform = input?.platform ?? candidate.platform
  return {
    scope,
    device,
    ...(window ? {window} : {}),
    ...(platform ? {platform} : {})
  }
}

function choiceForDraft<T extends VisualCompositionState>(input: {readonly target: string; readonly choice?: unknown; readonly scope?: VisualCompositionScopeKind}, draft: T, fallbackScope: (target: string) => VisualCompositionScopeKind): T {
  const target = normalizeVisualTarget(input.target)
  if (!target) return draft
  const context = draftContext(draft)
  const scope = input.scope ?? fallbackScope(target)
  let device = ''
  if (scope === 'device') {
    device = visualCompositionScopeKey({
      scope: 'device',
      device: context.device,
      ...(context.window ? {window: context.window} : {}),
      ...(context.platform ? {platform: context.platform} : {})
    })
  }
  const intents = withVisualPreference(draft.intents, scope, target, input.choice, device)
  return {...draft, intents}
}

export function withDraftChoice(draft: VisualCompositionState, input: {readonly target: string; readonly choice: unknown; readonly scope?: VisualCompositionScopeKind; readonly device?: string; readonly window?: string; readonly platform?: string}): VisualCompositionState {
  const scoped = isScopedDraft(draft) ? draft : undefined
  const fallback = scoped ? () => scoped.scope : (target: string) => (target === 'preset' || target.startsWith('layout:') ? 'global' : 'region')
  const nextDraft = input.device || input.window || input.platform ? {...draft, ...(input.device ? {device: input.device} : {}), ...(input.window ? {window: input.window} : {}), ...(input.platform ? {platform: input.platform} : {})} : draft
  return choiceForDraft(input, nextDraft, fallback)
}

/** Scoped choice edit; defaults to the draft's current scope/device. */
export function withScopedDraftChoice(draft: VisualCompositionState, input: {readonly target: string; readonly choice: unknown; readonly scope?: VisualCompositionScopeKind; readonly device?: string; readonly window?: string; readonly platform?: string}): VisualCompositionState {
  const scoped = isScopedDraft(draft) ? draft : undefined
  const nextDraft = input.device || input.window || input.platform ? {...draft, ...(input.device ? {device: input.device} : {}), ...(input.window ? {window: input.window} : {}), ...(input.platform ? {platform: input.platform} : {})} : draft
  return choiceForDraft(input, nextDraft, () => scoped?.scope ?? 'device')
}

export function withScopedDraftPreset<T extends VisualCompositionState>(draft: T, reference: string | {readonly kind: 'builtin'} | null | undefined, options?: VisualCompositionScopeOptions): T {
  const scoped = isScopedDraft(draft) ? draft : undefined
  const scope = options?.scope ?? scoped?.scope ?? 'device'
  const nextDraft = options ? {...draft, ...(options.device ? {device: options.device} : {}), ...(options.window ? {window: options.window} : {}), ...(options.platform ? {platform: options.platform} : {})} : draft
  return choiceForDraft({target: 'preset', choice: reference ?? null}, nextDraft, () => scope)
}

export function withDraftPreset(draft: VisualCompositionState, reference: string | {readonly kind: 'builtin'} | null | undefined, options?: VisualCompositionScopeOptions): VisualCompositionState {
  if (!options && !isScopedDraft(draft)) return {...draft, intents: withVisualPreference(draft.intents, 'global', 'preset', reference ?? null, '')}
  return withScopedDraftPreset(draft, reference, options)
}

function applyDraftLayout(draft: VisualCompositionState, input: {readonly target: string; readonly layoutRef: string; readonly root: VisualLayoutNode | undefined; readonly scope?: 'global' | 'device'; readonly device?: string; readonly window?: string; readonly platform?: string}): VisualCompositionState {
  const target = normalizeVisualTarget(input.target)
  const parsed = input.layoutRef ? parseVisualReference(input.layoutRef) : undefined
  if (!target || !target.startsWith('layout:') || parsed?.kind !== 'plugin' || parsed.category !== 'layouts') return draft
  const context = draftContext(draft, input)
  let device: string | undefined
  if (input.scope === 'global') device = 'global'
  else {
    device = canonicalDeviceScopeKey(context.device, context.window, context.platform)
    if (!device) return draft
  }
  if (!isValidVisualDeviceKey(device)) return draft
  const key = layoutKey(device, target)
  const layouts: Record<string, VisualLayoutOverride> = {...draft.composition.layouts}
  if (input.root) {
    const root = normalizeVisualLayoutTree(input.root, 'composition.layouts')
    if (!root) return draft
    layouts[key] = Object.freeze({layoutRef: parsed.reference, root})
  } else delete layouts[key]
  return {...draft, composition: normalizeVisualComposition({...draft.composition, layouts})}
}

export function withScopedDraftLayout(draft: VisualCompositionState, input: {readonly target: string; readonly layoutRef: string; readonly root: VisualLayoutNode | undefined; readonly scope?: 'global' | 'device'; readonly device?: string; readonly window?: string; readonly platform?: string}): VisualCompositionState {
  const scoped = isScopedDraft(draft) ? draft : undefined
  const scope = input.scope ?? (scoped?.scope === 'global' ? 'global' : 'device')
  return applyDraftLayout(draft, {...input, scope})
}

export function withDraftLayout(draft: VisualCompositionState, input: {readonly target: string; readonly layoutRef: string; readonly root: VisualLayoutNode | undefined; readonly scope: 'global' | 'device'; readonly device?: string; readonly window?: string; readonly platform?: string}): VisualCompositionState {
  return applyDraftLayout(draft, input)
}

function resolveDraftScopeKey(draft: VisualCompositionState, options?: VisualCompositionScopeOptions): string | undefined {
  const scoped = isScopedDraft(draft) ? draft : undefined
  const scope = options?.scope ?? scoped?.scope ?? 'device'
  if (scope === 'global') return 'global'
  if (scope !== 'device') return undefined
  return visualCompositionScopeKey({
    scope: 'device',
    device: options?.device ?? scoped?.device,
    window: options?.window ?? scoped?.window,
    platform: options?.platform ?? scoped?.platform
  })
}

export function withScopedDraftParam(draft: VisualCompositionState, key: string, value: VisualLayoutValue | null | undefined, options?: VisualCompositionScopeOptions): VisualCompositionState {
  if (!isPublicVisualParamKey(key)) return draft
  const scopeKey = resolveDraftScopeKey(draft, options)
  if (!scopeKey) return draft
  const current = draft.composition.paramsByScope ?? {}
  const params = {...(current[scopeKey] ?? {})}
  if (value === null || value === undefined) delete params[key]
  else if (isPublicVisualScalar(value)) params[key] = value
  else return draft
  const paramsByScope = {...current}
  if (Object.keys(params).length) paramsByScope[scopeKey] = Object.freeze(params)
  else delete paramsByScope[scopeKey]
  return {...draft, composition: normalizeVisualComposition({...draft.composition, paramsByScope})}
}

export function withDraftParam(draft: VisualCompositionState, key: string, value: VisualLayoutValue | null | undefined): VisualCompositionState {
  if (!isPublicVisualParamKey(key)) return draft
  if (isScopedDraft(draft)) return withScopedDraftParam(draft, key, value, {scope: draft.scope === 'global' ? 'global' : 'device'})
  const params: Record<string, VisualLayoutValue> = {...draft.composition.params}
  if (value === null || value === undefined) delete params[key]
  else if (isPublicVisualScalar(value)) params[key] = value
  else return draft
  return {...draft, composition: normalizeVisualComposition({...draft.composition, params})}
}

export type VisualRegionAdjustmentDraftInput = VisualCompositionScopeOptions & {
  readonly scope?: 'global' | 'device'
  readonly target: string
  readonly layoutRef: string
  readonly region: string
  readonly adjustment: VisualRegionAdjustment | null | undefined
}

/** Save one semantic region edit (null clears the current-scope entry so the
 * lower scope can be inherited again). Edits remain attached to the stable
 * layout reference family and region id. */
export function withScopedDraftRegionAdjustment(draft: VisualCompositionState, input: VisualRegionAdjustmentDraftInput): VisualCompositionState {
  const target = normalizeVisualTarget(input.target)
  if (!target || !target.startsWith('layout:') || !isVisualRegionId(input.region)) return draft
  const scope = resolveDraftScopeKey(draft, input)
  if (!scope) return draft
  const key = visualLayoutAdjustmentKey(scope, target, input.layoutRef)
  if (!key) return draft
  const normalized = input.adjustment === null || input.adjustment === undefined ? null : normalizeVisualRegionAdjustment(input.adjustment)
  if (input.adjustment !== null && input.adjustment !== undefined && !normalized) return draft
  const map: Record<string, readonly VisualRegionAdjustment[]> = {...(draft.composition.adjustments ?? {})}
  const list = [...(map[key] ?? [])].filter(item => item.region !== input.region)
  if (normalized) list.push(normalized)
  if (list.length > 128) list.splice(0, list.length - 128)
  if (list.length) map[key] = Object.freeze(list)
  else delete map[key]
  return {...draft, composition: normalizeVisualComposition({...draft.composition, adjustments: map})}
}

export function clearScopedDraftRegionAdjustment(draft: VisualCompositionState, input: VisualCompositionScopeOptions & {readonly scope?: 'global' | 'device'; readonly target: string; readonly layoutRef: string; readonly region: string}): VisualCompositionState {
  return withScopedDraftRegionAdjustment(draft, {...input, adjustment: null})
}

export function withScopedDraftRegionRestore(draft: VisualCompositionState, input: VisualCompositionScopeOptions & {readonly scope?: 'global' | 'device'; readonly target: string; readonly layoutRef: string; readonly region: string}): VisualCompositionState {
  return withScopedDraftRegionAdjustment(draft, {...input, adjustment: {op: 'restore', region: input.region}})
}

export function withScopedDraftRegionHide(draft: VisualCompositionState, input: VisualCompositionScopeOptions & {readonly scope?: 'global' | 'device'; readonly target: string; readonly layoutRef: string; readonly region: string}): VisualCompositionState {
  return withScopedDraftRegionAdjustment(draft, {...input, adjustment: {op: 'hide', region: input.region}})
}

/** Clear complete-tree overrides and semantic edits for one layout target in
 * the current scope, preserving other scopes and appearance parameters. */
export function clearScopedDraftLayoutState(draft: VisualCompositionState, input: VisualCompositionScopeOptions & {readonly scope?: 'global' | 'device'; readonly target: string}): VisualCompositionState {
  const target = normalizeVisualTarget(input.target)
  if (!target || !target.startsWith('layout:')) return draft
  const scope = resolveDraftScopeKey(draft, input)
  if (!scope) return draft
  const keys = draftScopeMatchKeys(draft, scope, input.device)
  const layouts = removeLayoutEntries(draft.composition.layouts, key => keys.includes(layoutEntryDevice(key)) && layoutEntryTarget(key) === target)
  const adjustments = removeAdjustmentEntries(draft.composition.adjustments ?? {}, parsed => parsed.target === target && keys.includes(parsed.scope))
  return {
    ...draft,
    composition: normalizeVisualComposition({
      ...draft.composition,
      layouts,
      ...(Object.keys(adjustments).length ? {adjustments} : {adjustments: undefined})
    })
  }
}

function restoreScopeIntents(intents: VisualIntents, scopeKey: string, keys: readonly string[]): VisualIntents {
  if (scopeKey === 'global') return normalizeVisualIntents({...intents, global: {}})
  const devices = {...intents.devices}
  for (const key of keys) delete devices[key]
  return normalizeVisualIntents({...intents, devices})
}

/** Pure local recovery: clear the current device (or global) scope while
 * preserving legacy global/region values and every other device scope. */
export function restoreVisualScopeDraft(draft: VisualCompositionState, options: VisualCompositionScopeOptions = {}): VisualCompositionState {
  const scoped = isScopedDraft(draft) ? draft : undefined
  const scope = options.scope ?? scoped?.scope ?? 'device'
  if (scope !== 'device' && scope !== 'global') return draft
  const scopeKey = scope === 'global' ? 'global' : canonicalDeviceScopeKey(options.device ?? scoped?.device, options.window ?? scoped?.window, options.platform ?? scoped?.platform)
  if (!scopeKey) return draft
  const keys = draftScopeMatchKeys(draft, scopeKey, options.device ?? scoped?.device)
  const intents = restoreScopeIntents(draft.intents, scopeKey, keys)
  const paramsByScope = {...(draft.composition.paramsByScope ?? {})}
  for (const key of keys) delete paramsByScope[key]
  const layouts = removeLayoutEntries(draft.composition.layouts, key => keys.includes(layoutEntryDevice(key)))
  const adjustments = removeAdjustmentEntries(draft.composition.adjustments ?? {}, parsed => keys.includes(parsed.scope))
  const params = scopeKey === 'global' ? {} : draft.composition.params
  const withoutInstanceParams = withoutScopedVisualInstanceParams(draft.composition, keys)
  const withoutOptionParams = withoutScopedVisualOptionParams(draft.composition, keys)
  const withoutButtonBindings = withoutScopedVisualButtonBindings(draft.composition, keys)
  const composition = normalizeVisualComposition({
    version: 1,
    params,
    layouts,
    ...(Object.keys(paramsByScope).length ? {paramsByScope} : {}),
    ...(withoutInstanceParams.instanceParams ? {instanceParams: withoutInstanceParams.instanceParams} : {}),
    ...(draft.composition.legacyParamOwners ? {legacyParamOwners: draft.composition.legacyParamOwners} : {}),
    ...(withoutOptionParams.optionParams ? {optionParams: withoutOptionParams.optionParams} : {}),
    ...(withoutButtonBindings.buttonBindings ? {buttonBindings: withoutButtonBindings.buttonBindings} : {}),
    ...(Object.keys(adjustments).length ? {adjustments} : {})
  })
  return {...draft, intents, composition}
}

export function withVisualCompositionHistoryState(draft: VisualCompositionState): VisualCompositionState {
  return {intents: normalizeVisualIntents(draft.intents), composition: normalizeVisualComposition(draft.composition)}
}

function sameCompositionState(left: VisualCompositionState, right: VisualCompositionState) {
  return JSON.stringify(left) === JSON.stringify(right)
}

export function createVisualCompositionHistory(initial: VisualCompositionState, limit = 50): VisualCompositionHistory {
  const bounded = Math.max(1, Math.min(MAX_HISTORY, Math.floor(limit) || 50))
  return Object.freeze({past: Object.freeze([]), present: withVisualCompositionHistoryState(initial), future: Object.freeze([]), limit: bounded})
}

export function commitVisualCompositionHistory(history: VisualCompositionHistory, next: VisualCompositionState): VisualCompositionHistory {
  const normalized = withVisualCompositionHistoryState(next)
  if (sameCompositionState(history.present, normalized)) return history
  const past = [...history.past, history.present].slice(-history.limit)
  return Object.freeze({past: Object.freeze(past), present: normalized, future: Object.freeze([]), limit: history.limit})
}

export function undoVisualCompositionHistory(history: VisualCompositionHistory): VisualCompositionHistory {
  if (!history.past.length) return history
  const previous = history.past[history.past.length - 1]
  const past = history.past.slice(0, -1)
  const future = [history.present, ...history.future].slice(0, history.limit)
  return Object.freeze({past: Object.freeze(past), present: previous, future: Object.freeze(future), limit: history.limit})
}

export function redoVisualCompositionHistory(history: VisualCompositionHistory): VisualCompositionHistory {
  if (!history.future.length) return history
  const next = history.future[0]
  const future = history.future.slice(1)
  const past = [...history.past, history.present].slice(-history.limit)
  return Object.freeze({past: Object.freeze(past), present: next, future: Object.freeze(future), limit: history.limit})
}

export function resetVisualCompositionHistory(history: VisualCompositionHistory, next: VisualCompositionState): VisualCompositionHistory {
  return Object.freeze({past: Object.freeze([]), present: withVisualCompositionHistoryState(next), future: Object.freeze([]), limit: history.limit})
}

function describeChoice(choice: VisualChoice | undefined): string {
  if (!choice) return '跟随上层'
  if (choice.kind === 'builtin') return choice.version ? `内置 v${choice.version}` : '内置'
  if (choice.kind === 'off') return '关闭'
  return choice.ref
}

function choiceLabel(value: unknown): string {
  if (value === null || value === undefined) return '跟随上层'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (isRecord(value)) return describeChoice(value as VisualChoice)
  return '跟随上层'
}

function choiceMapDiff(kind: 'regions' | 'devices' | 'global', before: VisualCompositionState['intents'], after: VisualCompositionState['intents'], scope: string): VisualCompositionDiff[] {
  const result: VisualCompositionDiff[] = []
  if (kind === 'devices') {
    const deviceKeys = [...new Set([...Object.keys(before.devices), ...Object.keys(after.devices)])].sort(compareText)
    for (const device of deviceKeys) {
      const beforeMap = before.devices[device] ?? {}
      const afterMap = after.devices[device] ?? {}
      const targets = [...new Set([...Object.keys(beforeMap), ...Object.keys(afterMap)])].sort(compareText)
      for (const target of targets) {
        if (JSON.stringify(beforeMap[target]) === JSON.stringify(afterMap[target])) continue
        result.push({kind: 'binding', target, scope: `${scope}:${device}`, before: describeChoice(beforeMap[target]), after: describeChoice(afterMap[target]), ownerScope: device})
      }
    }
    return result
  }
  const beforeMap = before[kind]
  const afterMap = after[kind]
  const targets = [...new Set([...Object.keys(beforeMap), ...Object.keys(afterMap)])].sort(compareText)
  for (const target of targets) {
    if (JSON.stringify(beforeMap[target]) === JSON.stringify(afterMap[target])) continue
    result.push({kind: 'binding', target, scope, before: describeChoice(beforeMap[target]), after: describeChoice(afterMap[target]), ownerScope: kind === 'regions' ? 'region' : 'global'})
  }
  return result
}

function describeParamValue(value: VisualLayoutValue | undefined): string {
  return Object.is(value, undefined) ? '默认' : String(value)
}

function paramMapDiff(before: Readonly<Record<string, VisualLayoutValue>> | undefined, after: Readonly<Record<string, VisualLayoutValue>> | undefined, scope: string | undefined, ownerScope: string): VisualCompositionDiff[] {
  const result: VisualCompositionDiff[] = []
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].sort(compareText)
  for (const key of keys) {
    const left = before?.[key]
    const right = after?.[key]
    if (JSON.stringify(left) === JSON.stringify(right)) continue
    result.push({
      kind: 'params',
      key,
      ...(scope ? {scope} : {}),
      before: describeParamValue(left),
      after: describeParamValue(right),
      ownerScope
    })
  }
  return result
}

function instanceParamMapDiff(before: VisualInstanceParamScopes | undefined, after: VisualInstanceParamScopes | undefined): VisualCompositionDiff[] {
  const result: VisualCompositionDiff[] = []
  const scopes = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].sort(compareText)
  for (const scope of scopes) {
    const beforeEntries = before?.[scope] ?? {}
    const afterEntries = after?.[scope] ?? {}
    const keys = [...new Set([...Object.keys(beforeEntries), ...Object.keys(afterEntries)])].sort(compareText)
    for (const key of keys) {
      const parsed = parseVisualInstanceParamEntryKey(key)
      if (!parsed) continue
      const left = beforeEntries[key]
      const right = afterEntries[key]
      const params = [...new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})])].sort(compareText)
      for (const param of params) {
        const beforeValue = left?.[param]
        const afterValue = right?.[param]
        if (JSON.stringify(beforeValue) === JSON.stringify(afterValue)) continue
        result.push({
          kind: 'instance-params',
          key,
          param,
          compositionRef: parsed.compositionRef,
          target: parsed.target,
          instancePath: parsed.instancePath,
          contributionRef: parsed.contributionRef,
          scope,
          before: describeParamValue(beforeValue),
          after: describeParamValue(afterValue),
          ownerScope: scope
        })
      }
    }
  }
  return result
}

function optionParamMapDiff(before: VisualOptionParamScopes | undefined, after: VisualOptionParamScopes | undefined): VisualCompositionDiff[] {
  const result: VisualCompositionDiff[] = []
  const scopes = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].sort(compareText)
  for (const scope of scopes) {
    const beforeRefs = before?.[scope] ?? {}
    const afterRefs = after?.[scope] ?? {}
    for (const reference of [...new Set([...Object.keys(beforeRefs), ...Object.keys(afterRefs)])].sort(compareText)) {
      const beforeEntries = beforeRefs[reference] ?? {}
      const afterEntries = afterRefs[reference] ?? {}
      for (const key of [...new Set([...Object.keys(beforeEntries), ...Object.keys(afterEntries)])].sort(compareText)) {
        const left = beforeEntries[key]
        const right = afterEntries[key]
        if (JSON.stringify(left) === JSON.stringify(right)) continue
        result.push({kind: 'option-params', key, compositionRef: reference, scope, before: describeParamValue(left), after: describeParamValue(right), ownerScope: scope})
      }
    }
  }
  return result
}

function groupAdjustmentsByRegion(list: readonly VisualRegionAdjustment[]): Map<string, VisualRegionAdjustment[]> {
  const regions = new Map<string, VisualRegionAdjustment[]>()
  for (const item of list) {
    const current = regions.get(item.region) ?? []
    current.push(item)
    regions.set(item.region, current)
  }
  return regions
}

function describeRegionAdjustments(list: readonly VisualRegionAdjustment[] | undefined): string {
  if (!list?.length) return '跟随默认'
  return list
    .map(item => {
      if (item.op === 'hide') return '隐藏'
      if (item.op === 'replace') return '替换'
      if (item.op === 'restore') return '还原'
      return item.before ? `移到 ${item.before} 前` : `移到 ${item.after} 后`
    })
    .join(' + ')
}

function adjustmentDiff(current: VisualCompositionState, draft: VisualCompositionState): VisualCompositionDiff[] {
  const result: VisualCompositionDiff[] = []
  const beforeMap = current.composition.adjustments ?? {}
  const afterMap = draft.composition.adjustments ?? {}
  const keys = [...new Set([...Object.keys(beforeMap), ...Object.keys(afterMap)])].sort(compareText)
  for (const key of keys) {
    const before = beforeMap[key] ?? []
    const after = afterMap[key] ?? []
    if (JSON.stringify(before) === JSON.stringify(after)) continue
    const parsed = parseVisualLayoutAdjustmentKey(key)
    if (!parsed) continue
    const beforeRegions = groupAdjustmentsByRegion(before)
    const afterRegions = groupAdjustmentsByRegion(after)
    const regionIds = [...new Set([...beforeRegions.keys(), ...afterRegions.keys()])].sort(compareText)
    for (const region of regionIds) {
      const left = beforeRegions.get(region)
      const right = afterRegions.get(region)
      if (JSON.stringify(left) === JSON.stringify(right)) continue
      result.push({
        kind: 'adjustment',
        target: parsed.target,
        device: parsed.scope,
        region,
        op: right?.length ? right.map(item => item.op).join('+') : 'restore',
        scope: parsed.scope,
        before: describeRegionAdjustments(left),
        after: describeRegionAdjustments(right),
        ownerScope: parsed.scope
      })
    }
  }
  return result
}

function sortedUnionKeys(before: object | undefined, after: object | undefined): string[] {
  return [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].sort(compareText)
}

function describeButtonBindingEntry(entry: {readonly action: string | null} | undefined): string {
  if (!entry) return '默认'
  return entry.action ?? '空白'
}

function diffButtonBindingPositions(
  scope: string,
  compositionRef: string,
  surface: string,
  layoutRef: string,
  beforePositions: Readonly<Record<string, {readonly action: string | null}>> | undefined,
  afterPositions: Readonly<Record<string, {readonly action: string | null}>> | undefined,
  result: VisualCompositionDiff[]
) {
  for (const positionId of sortedUnionKeys(beforePositions, afterPositions)) {
    const left = beforePositions?.[positionId]
    const right = afterPositions?.[positionId]
    if (JSON.stringify(left) === JSON.stringify(right)) continue
    result.push({
      kind: 'button-bindings',
      target: `layout:${surface}`,
      device: scope,
      scope,
      compositionRef,
      surface,
      layoutRef,
      positionId,
      before: describeButtonBindingEntry(left),
      after: describeButtonBindingEntry(right),
      ownerScope: scope
    })
  }
}

function diffButtonBindingLayouts(scope: string, compositionRef: string, surface: string, beforeLayouts: VisualButtonBindingScopes[string][string][string] | undefined, afterLayouts: VisualButtonBindingScopes[string][string][string] | undefined, result: VisualCompositionDiff[]) {
  for (const layoutRef of sortedUnionKeys(beforeLayouts, afterLayouts)) {
    diffButtonBindingPositions(scope, compositionRef, surface, layoutRef, beforeLayouts?.[layoutRef], afterLayouts?.[layoutRef], result)
  }
}

function diffButtonBindingSurfaces(scope: string, compositionRef: string, beforeSurfaces: VisualButtonBindingScopes[string][string] | undefined, afterSurfaces: VisualButtonBindingScopes[string][string] | undefined, result: VisualCompositionDiff[]) {
  for (const surface of sortedUnionKeys(beforeSurfaces, afterSurfaces)) {
    diffButtonBindingLayouts(scope, compositionRef, surface, beforeSurfaces?.[surface], afterSurfaces?.[surface], result)
  }
}

function diffButtonBindingCompositions(scope: string, beforeComps: VisualButtonBindingScopes[string] | undefined, afterComps: VisualButtonBindingScopes[string] | undefined, result: VisualCompositionDiff[]) {
  for (const compositionRef of sortedUnionKeys(beforeComps, afterComps)) {
    diffButtonBindingSurfaces(scope, compositionRef, beforeComps?.[compositionRef], afterComps?.[compositionRef], result)
  }
}

function buttonBindingMapDiff(before: VisualButtonBindingScopes | undefined, after: VisualButtonBindingScopes | undefined): VisualCompositionDiff[] {
  const result: VisualCompositionDiff[] = []
  for (const scope of sortedUnionKeys(before, after)) {
    diffButtonBindingCompositions(scope, before?.[scope], after?.[scope], result)
  }
  return result
}

export function diffVisualComposition(current: VisualCompositionState, draft: VisualCompositionState): VisualCompositionDiff[] {
  const result: VisualCompositionDiff[] = []
  result.push(...choiceMapDiff('regions', current.intents, draft.intents, '当前区域'))
  result.push(...choiceMapDiff('global', current.intents, draft.intents, '所有设备'))
  result.push(...choiceMapDiff('devices', current.intents, draft.intents, '设备覆盖'))
  result.push(...paramMapDiff(current.composition.params, draft.composition.params, undefined, 'global'))
  const scopeKeys = [...new Set([...Object.keys(current.composition.paramsByScope ?? {}), ...Object.keys(draft.composition.paramsByScope ?? {})])].sort(compareText)
  for (const scope of scopeKeys) {
    result.push(...paramMapDiff(current.composition.paramsByScope?.[scope], draft.composition.paramsByScope?.[scope], scope, scope))
  }
  result.push(...instanceParamMapDiff(current.composition.instanceParams, draft.composition.instanceParams))
  result.push(...optionParamMapDiff(current.composition.optionParams, draft.composition.optionParams))
  result.push(...buttonBindingMapDiff(current.composition.buttonBindings, draft.composition.buttonBindings))
  const layoutKeys = [...new Set([...Object.keys(current.composition.layouts), ...Object.keys(draft.composition.layouts)])].sort(compareText)
  for (const key of layoutKeys) {
    const before = current.composition.layouts[key]
    const after = draft.composition.layouts[key]
    if (JSON.stringify(before) === JSON.stringify(after)) continue
    const separator = key.indexOf('|')
    const device = key.slice(0, separator)
    const target = key.slice(separator + 1)
    result.push({
      kind: 'layout',
      target,
      device,
      before: before ? `${before.layoutRef} / ${before.root.children?.length ?? 0} 项` : '默认布局',
      after: after ? `${after.layoutRef} / ${after.root.children?.length ?? 0} 项` : '默认布局',
      ownerScope: device
    })
  }
  result.push(...adjustmentDiff(current, draft))
  return result
}

export function diffVisualCompositionByScope(current: VisualCompositionState, draft: VisualCompositionState): readonly {readonly scope: string; readonly diffs: readonly VisualCompositionDiff[]}[] {
  const groups = new Map<string, VisualCompositionDiff[]>()
  for (const item of diffVisualComposition(current, draft)) {
    const scope = item.ownerScope ?? 'global'
    const list = groups.get(scope) ?? []
    list.push(item)
    groups.set(scope, list)
  }
  return Object.freeze([...groups.entries()].sort(([left], [right]) => compareText(left, right)).map(([scope, diffs]) => Object.freeze({scope, diffs: Object.freeze(diffs)})))
}

export function changedVisualCompositionScopes(current: VisualCompositionState, draft: VisualCompositionState): readonly string[] {
  return Object.freeze(diffVisualCompositionByScope(current, draft).map(group => group.scope))
}

export function listVisualCompositionScopes(state: VisualCompositionState): readonly VisualCompositionScopeSummary[] {
  const scopes = new Set<string>(['global'])
  for (const scope of Object.keys(state.intents.devices)) scopes.add(scope)
  for (const scope of Object.keys(state.composition.paramsByScope ?? {})) scopes.add(scope)
  for (const scope of Object.keys(state.composition.instanceParams ?? {})) scopes.add(scope)
  for (const scope of Object.keys(state.composition.optionParams ?? {})) scopes.add(scope)
  for (const scope of Object.keys(state.composition.buttonBindings ?? {})) scopes.add(scope)
  for (const key of Object.keys(state.composition.layouts)) {
    const device = layoutEntryDevice(key)
    if (device && isValidVisualDeviceKey(device)) scopes.add(device)
  }
  for (const key of Object.keys(state.composition.adjustments ?? {})) {
    const parsed = parseVisualLayoutAdjustmentKey(key)
    if (parsed) scopes.add(parsed.scope)
  }
  return Object.freeze(
    [...scopes].sort(compareScopeKeys).map(scope => {
      const deviceIntents = scope === 'global' ? state.intents.global : (state.intents.devices[scope] ?? {})
      const scopedParams = state.composition.paramsByScope?.[scope]
      const scopedInstanceParams = state.composition.instanceParams?.[scope]
      const scopedOptionParams = state.composition.optionParams?.[scope]
      const scopedButtonBindings = state.composition.buttonBindings?.[scope]
      return Object.freeze({
        scope,
        intents: Object.keys(deviceIntents).length > 0,
        params: scope === 'global' ? Object.keys(state.composition.params).length > 0 || Boolean(scopedParams && Object.keys(scopedParams).length > 0) : Boolean(scopedParams && Object.keys(scopedParams).length > 0),
        instanceParams: Boolean(scopedInstanceParams && Object.keys(scopedInstanceParams).length > 0),
        optionParams: Boolean(scopedOptionParams && Object.keys(scopedOptionParams).length > 0),
        buttonBindings: Boolean(scopedButtonBindings && Object.keys(scopedButtonBindings).length > 0),
        layouts: Object.keys(state.composition.layouts).some(key => layoutEntryDevice(key) === scope),
        adjustments: Object.keys(state.composition.adjustments ?? {}).some(key => parseVisualLayoutAdjustmentKey(key)?.scope === scope)
      })
    })
  )
}

export function exportVisualComposition(intents: VisualIntents, composition: VisualComposition): VisualCompositionExport {
  const normalizedIntents = normalizeVisualIntents(intents)
  const normalizedComposition = normalizeVisualComposition(composition)
  // Rebuild only public contribution references, scalar appearance parameters
  // and layout overrides/adjustments. Account identity, grants and local paths are never copied.
  return {
    kind: VISUAL_COMPOSITION_KIND,
    schema: VISUAL_COMPOSITION_SCHEMA,
    intents: {version: 1, regions: normalizedIntents.regions, devices: normalizedIntents.devices, global: normalizedIntents.global},
    composition: {
      version: 1,
      params: normalizedComposition.params,
      layouts: normalizedComposition.layouts,
      ...(normalizedComposition.paramsByScope ? {paramsByScope: normalizedComposition.paramsByScope} : {}),
      ...(normalizedComposition.instanceParams ? {instanceParams: normalizedComposition.instanceParams} : {}),
      ...(normalizedComposition.legacyParamOwners ? {legacyParamOwners: normalizedComposition.legacyParamOwners} : {}),
      ...(normalizedComposition.optionParams ? {optionParams: normalizedComposition.optionParams} : {}),
      ...(normalizedComposition.buttonBindings ? {buttonBindings: normalizedComposition.buttonBindings} : {}),
      ...(normalizedComposition.adjustments ? {adjustments: normalizedComposition.adjustments} : {})
    }
  }
}

function legacyOwnersForScope(composition: VisualComposition, scope: string, params: ReadonlySet<string>): VisualLegacyParamOwners | undefined {
  const scoped = composition.legacyParamOwners?.[scope]
  if (!scoped) return undefined
  const result: Record<string, string> = {}
  for (const [param, owner] of Object.entries(scoped)) if (params.has(param)) result[param] = owner
  return Object.keys(result).length ? {[scope]: result} : undefined
}

function layoutsForScope(composition: VisualComposition, scope: string): Record<string, VisualLayoutOverride> {
  const layouts: Record<string, VisualLayoutOverride> = {}
  for (const [key, value] of Object.entries(composition.layouts)) if (layoutEntryDevice(key) === scope) layouts[key] = value
  return layouts
}

function adjustmentsForScope(composition: VisualComposition, scope: string): Record<string, readonly VisualRegionAdjustment[]> {
  return removeAdjustmentEntries(composition.adjustments ?? {}, parsed => parsed.scope !== scope)
}

/** Export only the public values owned by the current editing scope. Other
 * devices, windows, global/legacy values and private fields are never copied. */
export function exportVisualCompositionScope(intents: VisualIntents, composition: VisualComposition, options: VisualCompositionScopeOptions = {}): VisualCompositionExport {
  const normalizedIntents = normalizeVisualIntents(intents)
  const normalizedComposition = normalizeVisualComposition(composition)
  if (options.scope === 'global') return exportGlobalCompositionScope(normalizedIntents, normalizedComposition)
  return exportDeviceCompositionScope(normalizedIntents, normalizedComposition, options)
}

function scopeExport(input: {
  readonly intents: VisualIntents
  readonly composition: VisualComposition
  readonly scope: string
  readonly params: VisualComposition['params']
  readonly scopedParams?: Readonly<Record<string, VisualLayoutValue>>
  readonly scopedInstanceParams?: VisualInstanceParamScopes[string]
  readonly scopedOptionParams?: VisualOptionParamScopes[string]
  readonly scopedButtonBindings?: VisualButtonBindingScopes[string]
  readonly legacyParams: ReadonlySet<string>
}): VisualCompositionExport {
  const adjustments = adjustmentsForScope(input.composition, input.scope)
  const legacyParamOwners = legacyOwnersForScope(input.composition, input.scope, input.legacyParams)
  return {
    kind: VISUAL_COMPOSITION_KIND,
    schema: VISUAL_COMPOSITION_SCHEMA,
    intents: input.intents,
    composition: {
      version: 1,
      params: input.params,
      layouts: layoutsForScope(input.composition, input.scope),
      ...(input.scopedParams ? {paramsByScope: {[input.scope]: input.scopedParams}} : {}),
      ...(input.scopedInstanceParams ? {instanceParams: {[input.scope]: input.scopedInstanceParams}} : {}),
      ...(input.scopedOptionParams ? {optionParams: {[input.scope]: input.scopedOptionParams}} : {}),
      ...(input.scopedButtonBindings ? {buttonBindings: {[input.scope]: input.scopedButtonBindings}} : {}),
      ...(legacyParamOwners ? {legacyParamOwners} : {}),
      ...(Object.keys(adjustments).length ? {adjustments} : {})
    }
  }
}

function exportGlobalCompositionScope(normalizedIntents: VisualIntents, normalizedComposition: VisualComposition): VisualCompositionExport {
  const scopedParams = normalizedComposition.paramsByScope?.global
  return scopeExport({
    intents: {version: 1, regions: {}, devices: {}, global: normalizedIntents.global},
    composition: normalizedComposition,
    scope: 'global',
    params: normalizedComposition.params,
    scopedParams,
    scopedInstanceParams: normalizedComposition.instanceParams?.global,
    scopedOptionParams: normalizedComposition.optionParams?.global,
    scopedButtonBindings: normalizedComposition.buttonBindings?.global,
    legacyParams: new Set([...Object.keys(normalizedComposition.params), ...Object.keys(scopedParams ?? {})])
  })
}

function exportDeviceCompositionScope(normalizedIntents: VisualIntents, normalizedComposition: VisualComposition, options: VisualCompositionScopeOptions): VisualCompositionExport {
  const scopeKey = visualCompositionScopeKey({scope: 'device', ...(options.device ? {device: options.device} : {}), ...(options.window ? {window: options.window} : {}), ...(options.platform ? {platform: options.platform} : {})})
  const deviceIntents = normalizedIntents.devices[scopeKey]
  const scopedParams = normalizedComposition.paramsByScope?.[scopeKey]
  return scopeExport({
    intents: {version: 1, regions: {}, devices: deviceIntents && Object.keys(deviceIntents).length ? {[scopeKey]: deviceIntents} : {}, global: {}},
    composition: normalizedComposition,
    scope: scopeKey,
    params: {},
    scopedParams,
    scopedInstanceParams: normalizedComposition.instanceParams?.[scopeKey],
    scopedOptionParams: normalizedComposition.optionParams?.[scopeKey],
    scopedButtonBindings: normalizedComposition.buttonBindings?.[scopeKey],
    legacyParams: new Set(Object.keys(scopedParams ?? {}))
  })
}

type ParsedImportValue = {readonly ok: true; readonly value: Record<string, unknown>} | {readonly ok: false; readonly reason: string}
type ParsedImportDocument = {readonly ok: true; readonly rawIntents: unknown; readonly rawComposition: unknown} | {readonly ok: false; readonly reason: string}

function parseImportValue(input: unknown): ParsedImportValue {
  if (typeof input !== 'string') {
    if (!plain(input)) return {ok: false, reason: '导入内容格式不正确'}
    return {ok: true, value: input}
  }
  if (input.length > MAX_IMPORT_BYTES) return {ok: false, reason: '导入文件过大'}
  try {
    const parsed: unknown = JSON.parse(input)
    if (!plain(parsed)) return {ok: false, reason: '导入内容格式不正确'}
    return {ok: true, value: parsed}
  } catch {
    return {ok: false, reason: '导入文件不是有效的 JSON'}
  }
}

function parseImportDocument(value: Record<string, unknown>, options: {readonly allowRawIntents?: boolean}): ParsedImportDocument {
  if (value.kind === VISUAL_COMPOSITION_KIND) {
    if (value.schema !== VISUAL_COMPOSITION_SCHEMA) return {ok: false, reason: '不支持的搭配导出版本'}
    return {ok: true, rawIntents: value.intents, rawComposition: value.composition}
  }
  if (options.allowRawIntents !== false && value.version === 1) return {ok: true, rawIntents: value, rawComposition: undefined}
  return {ok: false, reason: '无法识别的搭配文件'}
}

function objectKeyCount(value: unknown): number {
  return plain(value) ? Object.keys(value).length : 0
}

function scopedParamCount(value: unknown): number {
  if (!plain(value)) return 0
  let count = 0
  for (const entry of Object.values(value)) count += objectKeyCount(entry)
  return count
}

function adjustmentOpCount(value: unknown): number {
  if (!plain(value)) return 0
  let count = 0
  for (const entry of Object.values(value)) if (Array.isArray(entry)) count += entry.length
  return count
}

function appendImportWarnings(warnings: string[], rawComposition: unknown, composition: VisualComposition) {
  if (rawComposition === undefined || !plain(rawComposition)) return
  if (objectKeyCount(rawComposition.params) > Object.keys(composition.params).length) warnings.push('已忽略不允许分享的外观参数')
  if (scopedParamCount(rawComposition.paramsByScope) > scopedParamCount(composition.paramsByScope)) warnings.push('已忽略不允许分享的设备外观参数')
  if (countVisualInstanceParamValues(rawComposition.instanceParams) > countVisualInstanceParamValues(composition.instanceParams)) warnings.push('已忽略无效的实例参数覆盖')
  if (countVisualOptionParamValues(rawComposition.optionParams) > countVisualOptionParamValues(composition.optionParams)) warnings.push('已忽略无效的选项覆盖')
  if (countVisualButtonBindingValues(rawComposition.buttonBindings) > countVisualButtonBindingValues(composition.buttonBindings)) warnings.push('已忽略无效的按钮配置覆盖')
  if (adjustmentOpCount(rawComposition.adjustments) > adjustmentOpCount(composition.adjustments)) warnings.push('已忽略无效的布局区域调整')
  if (objectKeyCount(rawComposition.layouts) > Object.keys(composition.layouts).length) warnings.push('已忽略无效的布局覆盖')
}

function buttonBindingsErrorReason(reason: string): string {
  if (reason === 'unsafe') return '按钮配置包含无效字段，无法导入'
  if (reason === 'invalid_action') return '按钮配置包含未知功能，无法导入'
  if (reason === 'invalid_entry') return '按钮配置条目格式无效，无法导入'
  return '按钮配置超出预算，无法导入'
}

function scopedImportErrorReason(reason: string, unsafeMessage: string, budgetMessage: string): string {
  return reason === 'unsafe' ? unsafeMessage : budgetMessage
}

function inspectRawImportComposition(rawComposition: Record<string, unknown>): {readonly ok: true; readonly composition: VisualComposition} | {readonly ok: false; readonly reason: string} {
  if (!inspectCompositionParams(rawComposition.params).ok) return {ok: false, reason: '外观参数超出预算，无法导入'}
  if (!inspectCompositionParamsByScope(rawComposition.paramsByScope).ok) return {ok: false, reason: '设备外观参数超出预算，无法导入'}
  if (!inspectCompositionLayouts(rawComposition.layouts).ok) return {ok: false, reason: '布局覆盖超出预算，无法导入'}
  if (!inspectVisualLayoutAdjustments(rawComposition.adjustments).ok) return {ok: false, reason: '布局区域调整超出预算，无法导入'}
  const instanceParams = inspectVisualInstanceParamScopes(rawComposition.instanceParams)
  if (!instanceParams.ok) return {ok: false, reason: scopedImportErrorReason(instanceParams.reason, '实例参数覆盖包含无效字段，无法导入', '实例参数覆盖超出预算，无法导入')}
  const legacyParamOwners = inspectVisualLegacyParamOwners(rawComposition.legacyParamOwners)
  if (!legacyParamOwners.ok) return {ok: false, reason: scopedImportErrorReason(legacyParamOwners.reason, '旧参数归属锁包含无效字段，无法导入', '旧参数归属锁超出预算，无法导入')}
  const optionParams = inspectVisualOptionParams(rawComposition.optionParams)
  if (!optionParams.ok) return {ok: false, reason: scopedImportErrorReason(optionParams.reason, '选项覆盖包含无效字段，无法导入', '选项覆盖超出预算，无法导入')}
  const buttonBindings = inspectVisualButtonBindings(rawComposition.buttonBindings)
  if (!buttonBindings.ok) return {ok: false, reason: buttonBindingsErrorReason(buttonBindings.reason)}
  return {ok: true, composition: normalizeVisualComposition(rawComposition)}
}

export function parseVisualCompositionImport(input: unknown, options: {readonly allowRawIntents?: boolean} = {}): VisualCompositionImportResult {
  const parsedValue = parseImportValue(input)
  if (!parsedValue.ok) return parsedValue
  const scan = scanImportKeys(parsedValue.value)
  if (scan.dangerous) return {ok: false, reason: '导入内容包含无效字段'}
  const document = parseImportDocument(parsedValue.value, options)
  if (!document.ok) return document
  const intentsInspected = inspectVisualIntents(document.rawIntents)
  if (!intentsInspected.ok) return {ok: false, reason: intentsInspected.reason === 'budget' ? '搭配意图超出预算，无法导入' : '搭配意图版本不受支持'}
  const intents = intentsInspected.value
  let composition: VisualComposition
  if (document.rawComposition === undefined) composition = emptyComposition()
  else {
    if (!plain(document.rawComposition) || document.rawComposition.version !== 1) return {ok: false, reason: '搭配外观数据版本不受支持'}
    const inspected = inspectRawImportComposition(document.rawComposition)
    if (!inspected.ok) return inspected
    composition = inspected.composition
  }
  const warnings = scan.privateKeys.map(key => `已忽略权限或私有字段 ${key}`)
  appendImportWarnings(warnings, document.rawComposition, composition)
  return {ok: true, state: visualCompositionState(intents, composition), warnings}
}

/** Merge an imported composition only into the chosen scope. Matching source
 * scope records are rewritten to the current device/window key; legacy global
 * data and every other device scope remain byte-for-byte unchanged. */
type ImportMergeContext = {
  readonly scope: 'global' | 'device'
  readonly targetScope: string
  readonly targetKeys: readonly string[]
  readonly sourceKeys: readonly string[]
}

function mergeImportContext(options: VisualImportMergeOptions): ImportMergeContext | undefined {
  const scope = options.scope === 'global' ? 'global' : 'device'
  const targetScope = scope === 'global' ? 'global' : canonicalDeviceScopeKey(options.device, options.window, options.platform)
  if (!targetScope) return undefined
  const sourceInput = options.sourceScope?.trim() ?? targetScope
  const sourceScope = scope === 'global' ? 'global' : (canonicalDeviceScopeKey(sourceInput) ?? sourceInput)
  return {
    scope,
    targetScope,
    targetKeys: scope === 'global' ? ['global'] : scopeMatchKeys(targetScope, options.device),
    sourceKeys: scope === 'global' ? ['global'] : scopeMatchKeys(sourceScope, sourceInput)
  }
}

function lookupDeviceIntents(devices: VisualIntents['devices'], key: string): Readonly<Record<string, VisualChoice>> | undefined {
  return devices[key]
}

function sourceDeviceIntents(devices: VisualIntents['devices'], keys: readonly string[]): Readonly<Record<string, VisualChoice>> | undefined {
  for (const key of keys) {
    const entry = lookupDeviceIntents(devices, key)
    if (entry !== undefined) return entry
  }
  return undefined
}

function lookupScopedParams(paramsByScope: VisualComposition['paramsByScope'], key: string): Readonly<Record<string, VisualLayoutValue>> | undefined {
  return paramsByScope?.[key]
}

function sourceScopedParams(paramsByScope: VisualComposition['paramsByScope'], keys: readonly string[]): Readonly<Record<string, VisualLayoutValue>> | undefined {
  for (const key of keys) {
    const entry = lookupScopedParams(paramsByScope, key)
    if (entry !== undefined) return entry
  }
  return undefined
}

function mergeImportedIntents(current: VisualIntents, imported: VisualIntents, context: ImportMergeContext): VisualIntents {
  if (context.scope === 'global') return normalizeVisualIntents({...current, global: imported.global})
  const devices = {...current.devices}
  for (const key of context.targetKeys) delete devices[key]
  const sourceEntry = sourceDeviceIntents(imported.devices, context.sourceKeys)
  if (sourceEntry) devices[context.targetScope] = sourceEntry
  if (Object.keys(devices).length > VISUAL_LIMITS.maxIntentEntries) throw new VisualCompositionImportError('设备意图超出预算，已拒绝导入', 'intents-over-budget')
  return normalizeVisualIntents({...current, devices})
}

function mergeImportedParams(current: VisualComposition, imported: VisualComposition, context: ImportMergeContext): Record<string, Readonly<Record<string, VisualLayoutValue>>> {
  const paramsByScope: Record<string, Readonly<Record<string, VisualLayoutValue>>> = {...(current.paramsByScope ?? {})}
  for (const key of context.targetKeys) delete paramsByScope[key]
  const sourceParams = sourceScopedParams(imported.paramsByScope, context.sourceKeys)
  if (sourceParams) paramsByScope[context.targetScope] = sourceParams
  return paramsByScope
}

function mergeImportedInstanceParams(current: VisualComposition, imported: VisualComposition, context: ImportMergeContext): VisualInstanceParamScopes {
  const instanceParams: Record<string, Readonly<Record<string, Readonly<Record<string, VisualLayoutValue>>>>> = {...(current.instanceParams ?? {})}
  for (const key of context.targetKeys) delete instanceParams[key]
  let source: VisualInstanceParamScopes[string] | undefined
  for (const key of context.sourceKeys) {
    const found = imported.instanceParams?.[key]
    if (!found) continue
    source = found
    break
  }
  if (source) instanceParams[context.targetScope] = source
  const inspected = inspectVisualInstanceParamScopes(instanceParams)
  if (!inspected.ok) {
    if (inspected.reason === 'unsafe') throw new VisualCompositionImportError('实例参数覆盖无效，已拒绝导入', 'instance-params-invalid')
    throw new VisualCompositionImportError('实例参数覆盖超出预算，已拒绝导入', 'instance-params-over-budget')
  }
  return inspected.value
}

function cloneLegacyOwners(owners: VisualComposition['legacyParamOwners']): Record<string, Record<string, string>> {
  const cloned: Record<string, Record<string, string>> = {}
  for (const [scope, entries] of Object.entries(owners ?? {})) cloned[scope] = {...entries}
  return cloned
}

function mergeGlobalLegacyOwners(owners: Record<string, Record<string, string>>, importedGlobal: Readonly<Record<string, string>> | undefined): Record<string, Record<string, string>> {
  if (importedGlobal) owners.global = {...(owners.global ?? {}), ...importedGlobal}
  return owners
}

function mergeImportedOptionParams(current: VisualComposition, imported: VisualComposition, context: ImportMergeContext): VisualOptionParamScopes {
  const optionParams: Record<string, Readonly<Record<string, Readonly<Record<string, VisualLayoutValue>>>>> = {...(current.optionParams ?? {})}
  for (const key of context.targetKeys) delete optionParams[key]
  let source: VisualOptionParamScopes[string] | undefined
  for (const key of context.sourceKeys) {
    const found = imported.optionParams?.[key]
    if (!found) continue
    source = found
    break
  }
  if (source) optionParams[context.targetScope] = source
  const inspected = inspectVisualOptionParams(optionParams)
  if (!inspected.ok) {
    if (inspected.reason === 'unsafe') throw new VisualCompositionImportError('选项覆盖无效，已拒绝导入', 'option-params-invalid')
    throw new VisualCompositionImportError('选项覆盖超出预算，已拒绝导入', 'option-params-over-budget')
  }
  return inspected.value
}

function sourceLegacyOwners(owners: VisualComposition['legacyParamOwners'], keys: readonly string[]): Readonly<Record<string, string>> | undefined {
  for (const key of keys) {
    const found = owners?.[key]
    if (found) return found
  }
  return undefined
}

function mergeLegacyOwnersForTarget(owners: Record<string, Record<string, string>>, targetScope: string, source: Readonly<Record<string, string>> | undefined): Record<string, Record<string, string>> {
  if (!source) return owners
  const targetOwners = {...(owners[targetScope] ?? {})}
  for (const [param, owner] of Object.entries(source)) if (!hasOwn(targetOwners, param)) targetOwners[param] = owner
  if (Object.keys(targetOwners).length) owners[targetScope] = targetOwners
  return owners
}

function mergeImportedLegacyParamOwners(current: VisualComposition, imported: VisualComposition, context: ImportMergeContext): Record<string, Record<string, string>> {
  const owners = cloneLegacyOwners(current.legacyParamOwners)
  if (context.scope === 'global') return mergeGlobalLegacyOwners(owners, imported.legacyParamOwners?.global)
  for (const key of context.targetKeys) if (key !== context.targetScope) delete owners[key]
  const source = sourceLegacyOwners(imported.legacyParamOwners, context.sourceKeys)
  return mergeLegacyOwnersForTarget(owners, context.targetScope, source)
}

function filterLegacyOwnersForComposition(owners: Record<string, Record<string, string>>, paramsByScope: Readonly<Record<string, Readonly<Record<string, VisualLayoutValue>>>>, params: Readonly<Record<string, VisualLayoutValue>>): Record<string, Record<string, string>> {
  const result: Record<string, Record<string, string>> = {}
  for (const [scope, entries] of Object.entries(owners)) {
    const scopedParams = paramsByScope[scope]
    const filtered: Record<string, string> = {}
    for (const [param, owner] of Object.entries(entries)) {
      if (hasOwn(scopedParams ?? {}, param) || (scope === 'global' && hasOwn(params, param))) filtered[param] = owner
    }
    if (Object.keys(filtered).length) result[scope] = filtered
  }
  return result
}

function inspectMergedLegacyParamOwners(owners: Record<string, Record<string, string>>): VisualLegacyParamOwners {
  const inspected = inspectVisualLegacyParamOwners(owners)
  if (!inspected.ok) {
    if (inspected.reason === 'unsafe') throw new VisualCompositionImportError('旧参数归属锁无效，已拒绝导入', 'legacy-param-owners-invalid')
    throw new VisualCompositionImportError('旧参数归属锁超出预算，已拒绝导入', 'legacy-param-owners-over-budget')
  }
  return inspected.value
}

function mergeImportedLayouts(current: VisualComposition['layouts'], imported: VisualComposition['layouts'], context: ImportMergeContext): Record<string, VisualLayoutOverride> {
  const layouts = removeLayoutEntries(current, key => context.targetKeys.includes(layoutEntryDevice(key)))
  for (const [key, value] of Object.entries(imported)) {
    if (!context.sourceKeys.includes(layoutEntryDevice(key))) continue
    layouts[layoutKey(context.targetScope, layoutEntryTarget(key))] = value
  }
  return layouts
}

function mergeImportedAdjustments(current: VisualComposition['adjustments'], imported: VisualComposition['adjustments'], context: ImportMergeContext): Record<string, readonly VisualRegionAdjustment[]> {
  const adjustments = removeAdjustmentEntries(current ?? {}, parsed => context.targetKeys.includes(parsed.scope))
  for (const [key, value] of Object.entries(imported ?? {})) {
    const parsed = parseVisualLayoutAdjustmentKey(key)
    if (!parsed || !context.sourceKeys.includes(parsed.scope)) continue
    const targetKey = visualLayoutAdjustmentKey(context.targetScope, parsed.target, parsed.layoutRef)
    if (targetKey) adjustments[targetKey] = value
  }
  return adjustments
}

function buttonBindingsImportError(reason: string): VisualCompositionImportError {
  if (reason === 'unsafe' || reason === 'invalid_entry') return new VisualCompositionImportError('按钮配置无效，已拒绝导入', 'button-bindings-invalid')
  if (reason === 'invalid_action') return new VisualCompositionImportError('按钮配置包含未知功能，已拒绝导入', 'button-bindings-invalid-action')
  return new VisualCompositionImportError('按钮配置超出预算，已拒绝导入', 'button-bindings-over-budget')
}

function assertValidButtonBindings(table: unknown): VisualButtonBindingScopes {
  const inspected = inspectVisualButtonBindings(table)
  if (!inspected.ok) throw buttonBindingsImportError(inspected.reason)
  return inspected.value
}

function mergeImportedButtonBindings(current: VisualComposition, imported: VisualComposition, context: ImportMergeContext): VisualButtonBindingScopes {
  const validatedImported = assertValidButtonBindings(imported.buttonBindings)
  const buttonBindings: Record<string, VisualButtonBindingScopes[string]> = {...(current.buttonBindings ?? {})}
  for (const key of context.targetKeys) delete buttonBindings[key]
  let source: VisualButtonBindingScopes[string] | undefined
  for (const key of context.sourceKeys) {
    const found = validatedImported[key]
    if (!found) continue
    source = found
    break
  }
  if (source) buttonBindings[context.targetScope] = source
  return assertValidButtonBindings(buttonBindings)
}

type MergedCompositionParts = {
  readonly params: VisualComposition['params']
  readonly layouts: VisualComposition['layouts']
  readonly paramsByScope: NonNullable<VisualComposition['paramsByScope']>
  readonly instanceParams: VisualInstanceParamScopes
  readonly optionParams: VisualOptionParamScopes
  readonly buttonBindings: VisualButtonBindingScopes
  readonly legacyParamOwners: VisualLegacyParamOwners
  readonly adjustments: NonNullable<VisualComposition['adjustments']>
}

function optionalRecordField<T extends Record<string, unknown>>(key: string, value: T): Record<string, T> {
  return Object.keys(value).length ? {[key]: value} : {}
}

function buildMergedComposition(parts: MergedCompositionParts): VisualComposition {
  return normalizeVisualComposition({
    version: 1,
    params: parts.params,
    layouts: parts.layouts,
    ...optionalRecordField('paramsByScope', parts.paramsByScope),
    ...optionalRecordField('instanceParams', parts.instanceParams),
    ...optionalRecordField('optionParams', parts.optionParams),
    ...optionalRecordField('buttonBindings', parts.buttonBindings),
    ...optionalRecordField('legacyParamOwners', parts.legacyParamOwners),
    ...optionalRecordField('adjustments', parts.adjustments)
  })
}

export function mergeVisualCompositionImport(current: VisualCompositionState, imported: VisualCompositionState, options: VisualImportMergeOptions = {}): VisualCompositionState {
  const context = mergeImportContext(options)
  if (!context) return current
  const intents = mergeImportedIntents(current.intents, imported.intents, context)
  const paramsByScopeInspected = inspectCompositionParamsByScope(mergeImportedParams(current.composition, imported.composition, context))
  if (!paramsByScopeInspected.ok) throw new VisualCompositionImportError('设备外观参数超出预算，已拒绝导入', 'params-by-scope-over-budget')
  const paramsInspected = inspectCompositionParams(context.scope === 'global' ? imported.composition.params : current.composition.params)
  if (!paramsInspected.ok) throw new VisualCompositionImportError('外观参数超出预算，已拒绝导入', 'params-over-budget')
  const params = paramsInspected.value
  const paramsByScope = paramsByScopeInspected.value
  const instanceParams = mergeImportedInstanceParams(current.composition, imported.composition, context)
  const optionParams = mergeImportedOptionParams(current.composition, imported.composition, context)
  const buttonBindings = mergeImportedButtonBindings(current.composition, imported.composition, context)
  const legacyOwners = filterLegacyOwnersForComposition(mergeImportedLegacyParamOwners(current.composition, imported.composition, context), paramsByScope, params)
  const legacyParamOwners = inspectMergedLegacyParamOwners(legacyOwners)
  const layoutsInspected = inspectCompositionLayouts(mergeImportedLayouts(current.composition.layouts, imported.composition.layouts, context))
  if (!layoutsInspected.ok) throw new VisualCompositionImportError('布局覆盖超出预算，已拒绝导入', 'layouts-over-budget')
  const adjustmentsInspected = inspectVisualLayoutAdjustments(mergeImportedAdjustments(current.composition.adjustments, imported.composition.adjustments, context))
  if (!adjustmentsInspected.ok) throw new VisualCompositionImportError('布局区域调整超出预算，已拒绝导入', 'adjustments-over-budget')
  const composition = buildMergedComposition({
    params,
    layouts: layoutsInspected.value,
    paramsByScope,
    instanceParams,
    optionParams,
    buttonBindings,
    legacyParamOwners,
    adjustments: adjustmentsInspected.value
  })
  return visualCompositionState(intents, composition)
}

const MISSING_REASONS: ReadonlySet<string> = new Set([
  'inactive',
  'platform_excluded',
  'capability_unavailable',
  'permission_denied',
  'invalid_document',
  'not_found',
  'reference_denied',
  'reference_missing',
  'reference_inactive',
  'reference_cycle',
  'reference_depth',
  'surface_mismatch',
  'host_protected',
  'reduced_motion',
  'duplicate_transition',
  'unavailable',
  'fallback',
  'load_failed'
])

export function missingVisualDependencies(snapshot: VisualSelectionSnapshot): VisualMissingDependency[] {
  const result: VisualMissingDependency[] = []
  for (const entry of snapshot.entries) {
    if (!entry.reason || !MISSING_REASONS.has(entry.reason)) continue
    if (entry.reason === 'host_protected' || entry.reason === 'reduced_motion' || entry.reason === 'duplicate_transition') continue
    if (entry.kind !== 'builtin' && entry.kind !== 'off') continue
    const choice = choiceForTarget(snapshot.intents, entry.target, {platform: snapshot.platform, device: snapshot.device, ...(snapshot.window ? {window: snapshot.window} : {})})
    result.push({target: entry.target, reason: entry.reason, ...(choice?.kind === 'plugin' ? {reference: choice.ref} : {})})
  }
  return result
}

function choiceForTarget(intents: VisualIntents, target: string, context: {readonly platform?: string; readonly device?: string; readonly window?: string}): VisualChoice | undefined {
  for (const key of visualDeviceKeys(context)) {
    const deviceChoice = intents.devices[key]?.[target]
    if (deviceChoice) return deviceChoice
  }
  const region = intents.regions[target]
  if (region) return region
  return intents.global[target]
}

export function choiceText(value: unknown): string {
  return choiceLabel(value)
}

type BuiltinDraftContext = {readonly device: string; readonly window: string; readonly platform: string}

const LYRIC_SCALE_TARGET_SURFACES: ReadonlySet<string> = new Set(['player', 'compact-player', 'lyrics', 'large-screen', 'floating-lyrics'])
const LAYOUT_TOKEN_RESET_KEYS: ReadonlySet<string> = new Set([...VISUAL_LAYOUT_TOKEN_PARAM_KEYS, VISUAL_LYRIC_SCALE_PARAM])

function visualScopeChainKeys(context: BuiltinDraftContext): readonly string[] {
  const scopeKey = visualCompositionScopeKey({scope: 'device', device: context.device, window: context.window, platform: context.platform})
  const chain = visualAdjustmentScopeChain({platform: context.platform, device: context.device, window: context.window})
  const keys = new Set<string>(chain)
  for (const key of scopeMatchKeys(scopeKey, context.device)) keys.add(key)
  return [...keys]
}

function maskInheritedAdjustmentsDraft(draft: VisualCompositionState, original: VisualCompositionState, context: BuiltinDraftContext, targetFilter?: string): VisualCompositionState {
  const scopeKey = visualCompositionScopeKey({scope: 'device', device: context.device, window: context.window, platform: context.platform})
  const chain = visualAdjustmentScopeChain({platform: context.platform, device: context.device, window: context.window})
  const index = chain.indexOf(scopeKey)
  if (index <= 0) return draft
  const lower = new Set(chain.slice(0, index))
  const seen = new Set<string>()
  let result = draft
  for (const [key, list] of Object.entries(original.composition.adjustments ?? {})) {
    const parsed = parseVisualLayoutAdjustmentKey(key)
    if (!parsed || !lower.has(parsed.scope)) continue
    if (targetFilter && parsed.target !== targetFilter) continue
    for (const adjustment of list) {
      if (adjustment.op === 'restore') continue
      const restoreKey = `${parsed.target}|${parsed.layoutRef}|${adjustment.region}`
      if (seen.has(restoreKey)) continue
      seen.add(restoreKey)
      result = withScopedDraftRegionRestore(result, {
        scope: 'device',
        device: context.device,
        window: context.window,
        platform: context.platform,
        target: parsed.target,
        layoutRef: parsed.layoutRef,
        region: adjustment.region
      })
    }
  }
  return result
}

function optionIdsForLayoutTarget(target: string, snapshot?: VisualSelectionSnapshot): ReadonlySet<string> {
  const ids = new Set<string>()
  const surface = target.startsWith('layout:') ? target.slice('layout:'.length) : ''
  if (LYRIC_SCALE_TARGET_SURFACES.has(surface)) ids.add(VISUAL_LYRIC_SCALE_PARAM)
  const declarations = [...BUILTIN_PLAYER_OPTIONS, ...visualActivePresetOptions(snapshot)]
  for (const option of declarations) {
    if (option.bindings.some(binding => binding.target === target)) ids.add(option.id)
  }
  return ids
}

function pruneCompOptionEntries(byComp: VisualOptionParamScopes[string], optionIds: ReadonlySet<string>): Record<string, Record<string, VisualLayoutValue>> {
  const nextByComp: Record<string, Record<string, VisualLayoutValue>> = {}
  for (const [compRef, entries] of Object.entries(byComp)) {
    const nextEntries: Record<string, VisualLayoutValue> = {}
    for (const [key, value] of Object.entries(entries)) {
      if (!optionIds.has(key)) nextEntries[key] = value
    }
    if (Object.keys(nextEntries).length) nextByComp[compRef] = nextEntries
  }
  return nextByComp
}

function pruneOptionParamsForScopes(optionParams: VisualOptionParamScopes | undefined, scopeKeys: readonly string[], optionIds?: ReadonlySet<string>): VisualOptionParamScopes | undefined {
  if (!optionParams) return undefined
  const scopeSet = new Set(scopeKeys)
  const next: Record<string, Record<string, Record<string, VisualLayoutValue>>> = {}
  for (const [scope, byComp] of Object.entries(optionParams)) {
    if (!scopeSet.has(scope)) {
      next[scope] = Object.fromEntries(Object.entries(byComp).map(([ref, entries]) => [ref, {...entries}]))
      continue
    }
    if (!optionIds) continue
    const nextByComp = pruneCompOptionEntries(byComp, optionIds)
    if (Object.keys(nextByComp).length) next[scope] = nextByComp
  }
  return Object.keys(next).length ? next : undefined
}

function pruneInstanceParamsForScopes(instanceParams: VisualInstanceParamScopes | undefined, scopeKeys: readonly string[], target?: string): VisualInstanceParamScopes | undefined {
  if (!instanceParams) return undefined
  const scopeSet = new Set(scopeKeys)
  const next: Record<string, Record<string, Record<string, VisualLayoutValue>>> = {}
  for (const [scope, byEntry] of Object.entries(instanceParams)) {
    if (!scopeSet.has(scope)) {
      next[scope] = Object.fromEntries(Object.entries(byEntry).map(([entryKey, params]) => [entryKey, {...params}]))
      continue
    }
    if (!target) continue
    const nextByEntry: Record<string, Record<string, VisualLayoutValue>> = {}
    for (const [entryKey, params] of Object.entries(byEntry)) {
      const parsed = parseVisualInstanceParamEntryKey(entryKey)
      if (parsed?.target === target) continue
      nextByEntry[entryKey] = {...params}
    }
    if (Object.keys(nextByEntry).length) next[scope] = nextByEntry
  }
  return Object.keys(next).length ? next : undefined
}

function pruneCompButtonBindings(byComp: VisualButtonBindingScopes[string], surface: string): Record<string, VisualButtonBindingScopes[string][string]> {
  const nextByComp: Record<string, VisualButtonBindingScopes[string][string]> = {}
  for (const [compRef, bySurface] of Object.entries(byComp)) {
    const nextBySurface: Record<string, VisualButtonBindingScopes[string][string][string]> = {}
    for (const [surfaceKey, byLayout] of Object.entries(bySurface)) {
      if (surfaceKey !== surface) nextBySurface[surfaceKey] = byLayout
    }
    if (Object.keys(nextBySurface).length) nextByComp[compRef] = nextBySurface
  }
  return nextByComp
}

function pruneButtonBindingsForScopes(buttonBindings: VisualButtonBindingScopes | undefined, scopeKeys: readonly string[], surface?: string): VisualButtonBindingScopes | undefined {
  if (!buttonBindings) return undefined
  const scopeSet = new Set(scopeKeys)
  const next: Record<string, VisualButtonBindingScopes[string]> = {}
  for (const [scope, byComp] of Object.entries(buttonBindings)) {
    if (!scopeSet.has(scope)) {
      next[scope] = byComp
      continue
    }
    if (!surface) continue
    const nextByComp = pruneCompButtonBindings(byComp, surface)
    if (Object.keys(nextByComp).length) next[scope] = nextByComp
  }
  return Object.keys(next).length ? next : undefined
}

function pruneScopedLayoutTokenParams(paramsByScope: VisualComposition['paramsByScope'], scopeKeys: readonly string[]): Record<string, Readonly<Record<string, VisualLayoutValue>>> | undefined {
  if (!paramsByScope) return undefined
  const scopeSet = new Set(scopeKeys)
  const next: Record<string, Readonly<Record<string, VisualLayoutValue>>> = {}
  for (const [scope, entries] of Object.entries(paramsByScope)) {
    if (!scopeSet.has(scope)) {
      next[scope] = entries
      continue
    }
    const filtered: Record<string, VisualLayoutValue> = {}
    for (const [key, value] of Object.entries(entries)) {
      if (!LAYOUT_TOKEN_RESET_KEYS.has(key)) filtered[key] = value
    }
    if (Object.keys(filtered).length) next[scope] = Object.freeze(filtered)
  }
  return Object.keys(next).length ? next : undefined
}

/** Cross-scope atomic draft builder for restoring one layout target (`layout:<surface>`)
 * to built-in defaults. Masks inherited scope-chain adjustments (global -> platform ->
 * device -> window) and clears surface-associated optionParams (including hide rules),
 * instanceParams, buttonBindings, scope-chain layout-token params and legacy builtin
 * overrides while preserving unrelated surfaces, legacy global flat params, global
 * intents and other devices. */
export function createBuiltinTargetRestoreDraft(current: VisualCompositionState, context: BuiltinDraftContext, targetInput: string, snapshot?: VisualSelectionSnapshot): VisualCompositionState {
  const target = normalizeVisualTarget(targetInput)
  if (!target || !target.startsWith('layout:')) return current
  const surface = target.slice('layout:'.length)
  const builtinFamily = `builtin/${surface}`
  const scopeKey = visualCompositionScopeKey({scope: 'device', device: context.device, window: context.window, platform: context.platform})
  const activeKeys = scopeMatchKeys(scopeKey, context.device)
  const chainKeys = visualScopeChainKeys(context)
  const intents = withVisualPreference(current.intents, 'device', target, {kind: 'builtin'}, scopeKey)
  const layouts = removeLayoutEntries(current.composition.layouts, key => {
    if (layoutEntryTarget(key) !== target) return false
    const entryScope = layoutEntryDevice(key)
    if (activeKeys.includes(entryScope)) return true
    if (!chainKeys.includes(entryScope)) return false
    const entry = current.composition.layouts[key]
    return visualLayoutReferenceKey(entry?.layoutRef) === builtinFamily
  })
  const adjustments = removeAdjustmentEntries(current.composition.adjustments ?? {}, parsed => parsed.target === target && activeKeys.includes(parsed.scope))
  const optionIds = optionIdsForLayoutTarget(target, snapshot)
  const optionParams = pruneOptionParamsForScopes(current.composition.optionParams, chainKeys, optionIds)
  const instanceParams = pruneInstanceParamsForScopes(current.composition.instanceParams, chainKeys, target)
  const buttonBindings = pruneButtonBindingsForScopes(current.composition.buttonBindings, chainKeys, surface)
  const paramsByScope = pruneScopedLayoutTokenParams(current.composition.paramsByScope, chainKeys)
  const composition = normalizeVisualComposition({
    version: 1,
    params: current.composition.params,
    layouts,
    ...(paramsByScope ? {paramsByScope} : {}),
    ...(instanceParams ? {instanceParams} : {}),
    ...(current.composition.legacyParamOwners ? {legacyParamOwners: current.composition.legacyParamOwners} : {}),
    ...(optionParams ? {optionParams} : {}),
    ...(buttonBindings ? {buttonBindings} : {}),
    ...(Object.keys(adjustments).length ? {adjustments} : {})
  })
  const baseDraft = visualCompositionDraft(intents, composition, 'device', context.device, {window: context.window, platform: context.platform})
  return maskInheritedAdjustmentsDraft(baseDraft, current, context, target)
}

export function createBuiltinDefaultDraft(current: VisualCompositionState, context: BuiltinDraftContext, options: {readonly clearInheritedRules?: boolean} = {}): VisualCompositionState {
  const baseDraft = visualCompositionDraft(current.intents, current.composition, 'device', context.device, {window: context.window, platform: context.platform})
  const cleared = restoreVisualScopeDraft(baseDraft, {scope: 'device', device: context.device, window: context.window, platform: context.platform})
  const preset = withScopedDraftPreset(
    cleared,
    {kind: 'builtin'},
    {
      scope: 'device',
      device: context.device,
      window: context.window,
      platform: context.platform
    }
  )
  const masked = maskInheritedAdjustmentsDraft(preset, current, context)
  if (!options.clearInheritedRules) return masked
  const chainKeys = visualScopeChainKeys(context)
  const layouts = removeLayoutEntries(masked.composition.layouts, key => {
    const entryScope = layoutEntryDevice(key)
    if (!chainKeys.includes(entryScope)) return false
    const entry = masked.composition.layouts[key]
    return Boolean(visualLayoutReferenceKey(entry?.layoutRef)?.startsWith('builtin/'))
  })
  const paramsByScope = pruneScopedLayoutTokenParams(masked.composition.paramsByScope, chainKeys)
  const optionParams = pruneOptionParamsForScopes(masked.composition.optionParams, chainKeys)
  const instanceParams = pruneInstanceParamsForScopes(masked.composition.instanceParams, chainKeys)
  const buttonBindings = pruneButtonBindingsForScopes(masked.composition.buttonBindings, chainKeys)
  const composition = normalizeVisualComposition({
    version: 1,
    params: masked.composition.params,
    layouts,
    ...(paramsByScope ? {paramsByScope} : {}),
    ...(instanceParams ? {instanceParams} : {}),
    ...(masked.composition.legacyParamOwners ? {legacyParamOwners: masked.composition.legacyParamOwners} : {}),
    ...(optionParams ? {optionParams} : {}),
    ...(buttonBindings ? {buttonBindings} : {}),
    ...(masked.composition.adjustments ? {adjustments: masked.composition.adjustments} : {})
  })
  return {...masked, composition}
}
