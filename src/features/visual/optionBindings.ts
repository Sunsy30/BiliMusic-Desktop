import {VISUAL, parseVisualPresetOptions, visualStyleNumberAllowed, type VisualOptionBinding, type VisualOptionDeclaration} from '../../../packages/plugin-sdk/contract.mjs'
import {compileVisualLayout, isPublicVisualParamKey, isPublicVisualScalar, isVisualRegionId, resolveVisualBuiltinLayout, type VisualLayoutDocument, type VisualLayoutNode, type VisualLayoutValue} from './layout'
import {normalizeVisualComposition, visualCompositionLayoutKey, type VisualComposition} from './compositionModel'
import {visualDeviceLookupKeys} from './device'
import {resolveVisualLayoutRuntime, visualAdjustmentScopeChain, type VisualAdjustmentContext} from './layoutAdjustments'
import {isSafeVisualStyleValue, visualStylePropertyKind, type VisualStyleOverride} from './layoutPartRules'
import {collectVisualParamInstances, isVisualParamValueCompatible, resolveVisualInstanceParams, visualInstanceParamIdentityFor, visualInstanceParamScopeKey, type VisualDeclaredParam, type VisualInstanceParamResolution, type VisualParamInstance} from './instanceParams'
import {VISUAL_OPTION_PARAM_WILDCARD_REF, type VisualOptionParamScopes} from './optionParamsModel'
import {normalizeVisualStableReference, visualInstanceParamIdentityKey} from './instanceParamsModel'
import {BUILTIN_PLAYER_COMPOSITION_REF, BUILTIN_PLAYER_OPTIONS, isBuiltinCompositionSnapshot} from './builtinOptions'
import type {VisualSelectionSnapshot} from './rules'

export {BUILTIN_PLAYER_COMPOSITION_REF, BUILTIN_PLAYER_OPTIONS, isBuiltinCompositionSnapshot}

export type {VisualOptionParamScopes}
export {countVisualOptionParamValues, normalizeVisualOptionParams, VISUAL_OPTION_PARAM_WILDCARD_REF, VISUAL_OPTION_PARAM_MAX_COMPOSITIONS_PER_SCOPE, VISUAL_OPTION_PARAM_MAX_ENTRIES, VISUAL_OPTION_PARAM_MAX_OPTIONS_PER_SCOPE, VISUAL_OPTION_PARAM_MAX_SCOPES} from './optionParamsModel'

export type VisualEffectiveOption = {
  readonly declaration: VisualOptionDeclaration
  readonly value: VisualLayoutValue
  readonly source: 'default' | 'override'
  readonly scope?: string
  readonly active: boolean
}

export type VisualResolvedInstance = {
  readonly key: string
  readonly target: string
  readonly instancePath: string
  readonly contributionRef: string
  readonly category: 'widgets' | 'effects'
  readonly declarations: readonly VisualDeclaredParam[]
  readonly params: Readonly<Record<string, VisualLayoutValue>>
  readonly optionIds: readonly string[]
}

export type VisualResolvedStyleOverride = VisualStyleOverride & {
  readonly layoutTarget: string
  readonly layoutRef: string
}

export type VisualResolvedRegionRule = {
  readonly layoutTarget: string
  readonly layoutRef: string
  readonly instancePath: string
  readonly region: string
  readonly visible: boolean
}

export type VisualEffectiveAppearance = {
  readonly options: Readonly<Record<string, VisualEffectiveOption>>
  readonly instances: readonly VisualResolvedInstance[]
  readonly entryParams: Readonly<Record<string, Readonly<Record<string, VisualLayoutValue>>>>
  readonly styles: Readonly<Record<string, readonly VisualResolvedStyleOverride[]>>
  readonly regions: Readonly<Record<string, readonly VisualResolvedRegionRule[]>>
  readonly params: Readonly<Record<string, VisualLayoutValue>>
}

export type VisualOptionScopeOptions = {
  readonly scope?: 'region' | 'device' | 'global'
  readonly device?: string
  readonly window?: string
  readonly platform?: string
  /** Stable preset/composition reference. Omit only for explicitly unscoped
   * callers; resolution keeps `*` separate from each preset's own overrides. */
  readonly compositionRef?: string
  readonly declaration?: VisualOptionDeclaration
}

export type VisualOptionDraftLike = {
  readonly composition: VisualComposition
  readonly scope?: 'global' | 'device'
  readonly device?: string
  readonly window?: string
  readonly platform?: string
}

const COLOR_PATTERN = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/

type VisualOptionStyleEnumRule = {readonly kind: string; readonly values?: readonly string[]}
const OPTION_SPEC = VISUAL.options as unknown as {
  readonly stepTolerance?: number
  readonly styleEnumRules?: Readonly<Record<string, VisualOptionStyleEnumRule>>
}
const STEP_TOLERANCE = OPTION_SPEC.stepTolerance ?? 1e-9

function styleEnumValueAllowed(property: string, value: string): boolean {
  const rules = OPTION_SPEC.styleEnumRules
  if (!rules || !hasOwn(rules, property)) return false
  const rule = rules[property]
  return rule.kind === 'values' && (rule.values ?? []).includes(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOwn(value: object, key: string) {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function compareText(left: string, right: string) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function contextFromSnapshot(snapshot: VisualSelectionSnapshot | undefined, context?: VisualAdjustmentContext): VisualAdjustmentContext {
  const platform = context?.platform ?? snapshot?.platform
  const device = context?.device ?? snapshot?.device
  const windowName = context?.window ?? snapshot?.window
  return {
    ...(platform ? {platform} : {}),
    ...(device ? {device} : {}),
    ...(windowName ? {window: windowName} : {})
  }
}

function numberOptionPlaceholder(declaration: VisualOptionDeclaration): number {
  const min = declaration.min
  const max = declaration.max
  let value = 0
  if (min !== undefined && max !== undefined) value = Math.max(min, Math.min(max, 0))
  if (min !== undefined) value = Math.max(min, value)
  if (max !== undefined) value = Math.min(max, value)
  const step = declaration.step
  if (step === undefined || !Number.isFinite(step) || step <= 0 || numberOptionCompatible(declaration, value)) return value === 0 ? 0 : value
  const origin = min ?? 0
  let index = Math.round((value - origin) / step)
  let snapped = origin + index * step
  let guard = 0
  while (max !== undefined && snapped > max && guard++ < 8) {
    index -= 1
    snapped = origin + index * step
  }
  guard = 0
  while (min !== undefined && snapped < min && guard++ < 8) {
    index += 1
    snapped = origin + index * step
  }
  const result = numberOptionCompatible(declaration, snapped) ? snapped : value
  return result === 0 ? 0 : result
}

/** Fallback value for a declaration without an explicit default, shared by
 * resolution and the editor controls. */
export function visualOptionDefaultValue(declaration: VisualOptionDeclaration): VisualLayoutValue {
  if (declaration.default !== undefined && isVisualOptionValueCompatible(declaration, declaration.default)) return declaration.default
  let value: VisualLayoutValue
  if (declaration.type === 'number') {
    value = numberOptionPlaceholder(declaration)
  } else if (declaration.type === 'boolean') {
    value = false
  } else if (declaration.type === 'color') {
    value = '#000000'
  } else if (declaration.type === 'enum') {
    value = declaration.values?.[0] ?? ''
  } else {
    value = ''
  }
  return value
}

function numberOptionCompatible(declaration: VisualOptionDeclaration, value: unknown): boolean {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false
  if (declaration.min !== undefined && value < declaration.min) return false
  if (declaration.max !== undefined && value > declaration.max) return false
  if (declaration.step !== undefined) {
    const origin = declaration.min ?? 0
    const quotient = (value - origin) / declaration.step
    if (Math.abs(quotient - Math.round(quotient)) > STEP_TOLERANCE) return false
  }
  return true
}

function optionConditionEquals(declaration: VisualOptionDeclaration, value: VisualLayoutValue, expected: VisualLayoutValue): boolean {
  if (declaration.type === 'number' && typeof value === 'number' && typeof expected === 'number') {
    if (declaration.step !== undefined && Number.isFinite(declaration.step) && declaration.step > 0) {
      return Math.abs(value - expected) <= STEP_TOLERANCE * declaration.step
    }
    return value === expected
  }
  return Object.is(value, expected)
}

function optionDefaultAssigned(declaration: VisualOptionDeclaration): boolean {
  return declaration.default !== undefined && isVisualOptionValueCompatible(declaration, declaration.default)
}

function optionIsAssigned(declaration: VisualOptionDeclaration, item: VisualEffectiveOption): boolean {
  return item.source === 'override' || optionDefaultAssigned(declaration)
}

/** Validate an option value against the declaration without trusting callers. */
export function isVisualOptionValueCompatible(declaration: VisualOptionDeclaration, value: unknown): value is VisualLayoutValue {
  if (!isPublicVisualScalar(value)) return false
  if (declaration.type === 'number') return numberOptionCompatible(declaration, value)
  if (declaration.type === 'boolean') return typeof value === 'boolean'
  if (declaration.type === 'color') return typeof value === 'string' && COLOR_PATTERN.test(value)
  if (declaration.type === 'enum') return typeof value === 'string' && (declaration.values ?? []).includes(value)
  return typeof value === 'string' && value.length <= (declaration.maxLength ?? 4096)
}

function parseSnapshotOptions(snapshot: VisualSelectionSnapshot | undefined): readonly VisualOptionDeclaration[] {
  if (!snapshot) return Object.freeze([])
  if (snapshot.preset?.options?.length) return snapshot.preset.options
  const presetEntry = snapshot.byTarget.preset
  if (presetEntry?.kind === 'plugin') {
    if (!presetEntry.document) return Object.freeze([])
    try {
      return parseVisualPresetOptions(presetEntry.document)
    } catch {
      return Object.freeze([])
    }
  }
  return isBuiltinCompositionSnapshot(snapshot) ? BUILTIN_PLAYER_OPTIONS : Object.freeze([])
}

function snapshotCompositionRef(snapshot: VisualSelectionSnapshot | undefined): string | undefined {
  if (snapshot?.preset?.reference) return normalizeVisualStableReference(snapshot.preset.reference)
  const presetEntry = snapshot?.byTarget.preset
  if (presetEntry?.kind === 'plugin') return normalizeVisualStableReference(presetEntry.reference)
  return snapshot ? BUILTIN_PLAYER_COMPOSITION_REF : undefined
}

/** Shared option declarations for the active composition (plugin preset or
 * built-in player). Plugin presets without `options` return an empty array. */
export function visualActivePresetOptions(snapshot: VisualSelectionSnapshot | undefined): readonly VisualOptionDeclaration[] {
  return parseSnapshotOptions(snapshot)
}

/** Stable composition reference used to isolate `optionParams` overrides for
 * the active plugin preset or the built-in player. */
export function visualActiveCompositionRef(snapshot: VisualSelectionSnapshot | undefined): string | undefined {
  return snapshotCompositionRef(snapshot)
}

/** Whether an active option should also populate the legacy flat parameter map.
 * Built-in defaults stay in `appearance.options`/region/style bindings so
 * untouched legacy snapshots do not gain unexpected flat keys. */
export function visualOptionWritesToFlatParams(snapshot: VisualSelectionSnapshot | undefined, item: VisualEffectiveOption): boolean {
  if (!item.active) return false
  if (isBuiltinCompositionSnapshot(snapshot) && item.source !== 'override') return false
  return optionIsAssigned(item.declaration, item)
}

function findScopedOptionValue(scoped: Readonly<Record<string, Readonly<Record<string, VisualLayoutValue>>>>, references: readonly string[], optionId: string, declaration: VisualOptionDeclaration): VisualLayoutValue | undefined {
  for (const reference of references) {
    const entry = scoped[reference]
    if (!entry || !hasOwn(entry, optionId)) continue
    const candidate = entry[optionId]
    if (isVisualOptionValueCompatible(declaration, candidate)) return candidate
  }
  return undefined
}

function resolveOptionTable(
  snapshot: VisualSelectionSnapshot | undefined,
  composition: VisualComposition,
  compositionRef: string | undefined,
  optionId: string,
  declaration: VisualOptionDeclaration,
  scopeChain: readonly string[]
): {readonly value: VisualLayoutValue; readonly source: 'default' | 'override'; readonly scope?: string} | undefined {
  let override: {readonly value: VisualLayoutValue; readonly scope: string} | undefined
  const references = compositionRef ? [compositionRef] : [VISUAL_OPTION_PARAM_WILDCARD_REF]
  for (const scope of scopeChain) {
    if (hasExplicitBuiltinPreset(snapshot, scope)) override = undefined
    const scoped = composition.optionParams?.[scope]
    if (!scoped) continue
    const candidate = findScopedOptionValue(scoped, references, optionId, declaration)
    if (candidate !== undefined) override = {value: candidate, scope}
  }
  if (override) return {value: override.value, source: 'override', scope: override.scope}
  if (declaration.default !== undefined && isVisualOptionValueCompatible(declaration, declaration.default)) return {value: declaration.default, source: 'default'}
  return undefined
}

function optionPlatformAllowed(declaration: VisualOptionDeclaration, platform: string): boolean {
  if (!platform) return true
  const platforms = declaration.platforms
  return !platforms || platforms.length === 0 || platforms.includes(platform as never)
}

type ResolvedOptionState = {
  readonly value: VisualLayoutValue
  readonly source: 'default' | 'override'
  readonly scope?: string
  readonly platformAllowed: boolean
  /** False when the declaration has no default and no user override: `value`
   * is only a control placeholder and never participates in conditions. */
  readonly assigned: boolean
}

function activeOptionIds(options: readonly VisualOptionDeclaration[], values: ReadonlyMap<string, ResolvedOptionState>, platform: string): Set<string> {
  const byId = new Map(options.map(option => [option.id, option]))
  const cache = new Map<string, boolean>()
  const visiting = new Set<string>()
  const evaluate = (id: string): boolean => {
    const cached = cache.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return false
    visiting.add(id)
    const option = byId.get(id)
    const resolved = values.get(id)
    let active = Boolean(option && resolved && resolved.platformAllowed && optionPlatformAllowed(option, platform))
    if (active && option?.when) {
      const target = byId.get(option.when.option)
      const targetResolved = values.get(option.when.option)
      if (!target || !targetResolved || !targetResolved.platformAllowed || !optionPlatformAllowed(target, platform)) active = false
      else if (!evaluate(option.when.option)) active = false
      else if (!targetResolved.assigned) active = false
      else active = optionConditionEquals(target, targetResolved.value, option.when.equals)
    }
    visiting.delete(id)
    cache.set(id, active)
    return active
  }
  const result = new Set<string>()
  for (const option of options) if (evaluate(option.id)) result.add(option.id)
  return result
}

function hasExplicitBuiltinPreset(snapshot: VisualSelectionSnapshot | undefined, scope: string): boolean {
  return snapshot?.intents.devices?.[scope]?.preset?.kind === 'builtin'
}

function mergePublicParams(target: Record<string, VisualLayoutValue>, source: unknown) {
  if (!isRecord(source)) return
  for (const [key, value] of Object.entries(source)) {
    if (isPublicVisualParamKey(key) && isPublicVisualScalar(value)) target[key] = value
  }
}

function clearMergedParams(params: Record<string, VisualLayoutValue>) {
  for (const key of Object.keys(params)) delete params[key]
}

function legacyFlatParams(snapshot: VisualSelectionSnapshot | undefined, composition: VisualComposition, context?: VisualAdjustmentContext): Record<string, VisualLayoutValue> {
  const result: Record<string, VisualLayoutValue> = {}
  mergePublicParams(result, snapshot?.preset?.params)
  mergePublicParams(result, composition.params)
  const scopeContext = contextFromSnapshot(snapshot, context)
  for (const scope of visualAdjustmentScopeChain(scopeContext)) {
    if (hasExplicitBuiltinPreset(snapshot, scope)) clearMergedParams(result)
    mergePublicParams(result, composition.paramsByScope?.[scope])
  }
  return result
}

function resolveOptionValues(snapshot: VisualSelectionSnapshot | undefined, composition: VisualComposition, context?: VisualAdjustmentContext) {
  const options = parseSnapshotOptions(snapshot)
  const platform = context?.platform ?? snapshot?.platform ?? ''
  const compositionRef = snapshotCompositionRef(snapshot)
  const scopeChain = visualAdjustmentScopeChain(contextFromSnapshot(snapshot, context))
  const resolved = new Map<string, ResolvedOptionState>()
  for (const option of options) {
    const found = resolveOptionTable(snapshot, composition, compositionRef, option.id, option, scopeChain)
    resolved.set(option.id, {
      value: found?.value ?? visualOptionDefaultValue(option),
      source: found?.source ?? 'default',
      ...(found?.scope ? {scope: found.scope} : {}),
      platformAllowed: optionPlatformAllowed(option, platform),
      assigned: found !== undefined
    })
  }
  const active = activeOptionIds(options, resolved, platform)
  const effective: Record<string, VisualEffectiveOption> = {}
  for (const option of options) {
    const item = resolved.get(option.id)!
    effective[option.id] = Object.freeze({
      declaration: option,
      value: item.value,
      source: item.source,
      ...(item.scope ? {scope: item.scope} : {}),
      active: active.has(option.id)
    })
  }
  return {options, effective, active}
}

/** Unified flat appearance parameters (legacy values plus active option
 * values). Non-active options, unknown options and invalid values never leak. */
export function resolveVisualEffectiveParams(snapshot: VisualSelectionSnapshot | undefined, compositionInput: VisualComposition, context?: VisualAdjustmentContext): Record<string, VisualLayoutValue> {
  const composition = normalizeVisualComposition(compositionInput)
  const result = legacyFlatParams(snapshot, composition, context)
  const {options, effective, active} = resolveOptionValues(snapshot, composition, context)
  for (const option of options) {
    if (!active.has(option.id)) continue
    const item = effective[option.id]
    if (!visualOptionWritesToFlatParams(snapshot, item)) continue
    if (isPublicVisualScalar(item.value)) result[option.id] = item.value
  }
  return result
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- Resolves one layout target through the shared candidate/runtime rules without importing UI modules.
function resolveLayoutTarget(snapshot: VisualSelectionSnapshot, composition: VisualComposition, target: string, context: VisualAdjustmentContext): {readonly layout: VisualLayoutDocument; readonly layoutRef: string} | undefined {
  const entry = snapshot.byTarget[target]
  let layout: VisualLayoutDocument
  let layoutRef: string
  if (!entry) {
    if (!target.startsWith('layout:') || !isBuiltinCompositionSnapshot(snapshot)) return undefined
    const surface = target.slice('layout:'.length)
    const resolved = resolveVisualBuiltinLayout(surface, context.platform ? {platform: context.platform} : {})
    if (!resolved.ok) return undefined
    layout = resolved.layout
    layoutRef = resolved.reference
  } else if (entry.kind === 'plugin' && entry.category === 'layouts' && entry.document) {
    const compiled = compileVisualLayout(entry.document)
    if (!compiled.ok) return undefined
    layout = compiled.layout
    layoutRef = entry.reference ?? ''
  } else if (entry.kind === 'builtin' && target.startsWith('layout:')) {
    const surface = entry.builtin?.surface ?? target.slice('layout:'.length)
    const version = entry.builtin?.surface === surface ? entry.builtin?.version : undefined
    const resolved = resolveVisualBuiltinLayout(surface, {...(version !== undefined ? {version} : {}), ...(context.platform ? {platform: context.platform} : {})})
    if (!resolved.ok) return undefined
    layout = resolved.layout
    layoutRef = resolved.reference
  } else return undefined
  const device = context.device ?? snapshot.device
  const windowName = context.window ?? snapshot.window
  let legacyOverride
  for (const key of visualDeviceLookupKeys(device, windowName)) {
    const found = composition.layouts[visualCompositionLayoutKey(key, target)]
    if (found) {
      legacyOverride = found
      break
    }
  }
  if (!legacyOverride) legacyOverride = composition.layouts[visualCompositionLayoutKey('global', target)]
  const runtime = resolveVisualLayoutRuntime({
    layout,
    layoutRef,
    target,
    ...(composition.adjustments ? {adjustments: composition.adjustments} : {}),
    ...(legacyOverride ? {legacyOverride} : {}),
    ...(context.platform ? {platform: context.platform} : {}),
    ...(context.device ? {device: context.device} : {}),
    ...(context.window ? {window: context.window} : {})
  })
  return {layout: runtime.layout, layoutRef}
}

type LayoutIndex = {
  readonly nodesByPath: ReadonlyMap<string, VisualLayoutNode>
  readonly regions: readonly {readonly id: string; readonly path: string; readonly node: VisualLayoutNode}[]
  readonly rootPath?: string
}

function indexLayout(layout: VisualLayoutDocument): LayoutIndex {
  const nodesByPath = new Map<string, VisualLayoutNode>()
  const regions: {id: string; path: string; node: VisualLayoutNode}[] = []
  const rootPath = typeof layout.root.id === 'string' && isVisualRegionId(layout.root.id) ? layout.root.id : undefined
  const walk = (node: VisualLayoutNode, parent: readonly string[]) => {
    const segments = typeof node.id === 'string' && isVisualRegionId(node.id) ? [...parent, node.id] : [...parent]
    const path = segments.join('/')
    if (typeof node.id === 'string' && isVisualRegionId(node.id) && !nodesByPath.has(path)) nodesByPath.set(path, node)
    if (node.type === 'region') {
      if (typeof node.id === 'string') regions.push({id: node.id, path, node})
      return
    }
    for (const child of node.children ?? []) walk(child, segments)
  }
  walk(layout.root, [])
  for (const breakpoint of layout.breakpoints ?? []) walk(breakpoint.root, [])
  return {nodesByPath, regions, ...(rootPath !== undefined ? {rootPath} : {})}
}

function numberStyleValue(property: string, option: VisualOptionDeclaration, value: VisualLayoutValue): string | undefined {
  if (typeof value !== 'number' || !visualStyleNumberAllowed(property, {...option, default: value})) return undefined
  const unit = option.unit === 'px' ? 'px' : ''
  const text = `${value}${unit}`
  return isSafeVisualStyleValue(text) ? text : undefined
}

function enumStyleValue(property: string, value: VisualLayoutValue): string | undefined {
  if (typeof value !== 'string' || !styleEnumValueAllowed(property, value)) return undefined
  return isSafeVisualStyleValue(value) ? value : undefined
}

function styleValueForOption(option: VisualOptionDeclaration, value: VisualLayoutValue, property: string): string | undefined {
  const kind = visualStylePropertyKind(property)
  if (!kind) return undefined
  if ((kind === 'color' || kind === 'number' || kind === 'enum') && option.type !== kind) return undefined
  if (!isVisualOptionValueCompatible(option, value)) return undefined
  if (kind === 'number') return numberStyleValue(property, option, value)
  if (kind === 'enum') return enumStyleValue(property, value)
  return typeof value === 'string' && isSafeVisualStyleValue(value) ? value : undefined
}

function normalizeStyleValueForRule(value: string): string | undefined {
  return isSafeVisualStyleValue(value) ? value : undefined
}

function sameParams(left: Readonly<Record<string, VisualLayoutValue>> | undefined, right: Readonly<Record<string, VisualLayoutValue>> | undefined): boolean {
  if (!left || !right) return left === right
  const leftKeys = Object.keys(left)
  if (leftKeys.length !== Object.keys(right).length) return false
  for (const key of leftKeys) if (!hasOwn(right, key) || !Object.is(left[key], right[key])) return false
  return true
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- One pure resolver builds instance params, local styles and optional regions from the same option values.
export function resolveVisualEffectiveAppearance(snapshot: VisualSelectionSnapshot | undefined, compositionInput: VisualComposition, options: {readonly context?: VisualAdjustmentContext} = {}): VisualEffectiveAppearance {
  const composition = normalizeVisualComposition(compositionInput)
  const context = contextFromSnapshot(snapshot, options.context)
  const {options: declarations, effective, active} = resolveOptionValues(snapshot, composition, context)
  const flat = legacyFlatParams(snapshot, composition, context)
  for (const option of declarations) {
    if (!active.has(option.id)) continue
    const item = effective[option.id]
    if (!visualOptionWritesToFlatParams(snapshot, item)) continue
    if (isPublicVisualScalar(item.value)) flat[option.id] = item.value
  }
  if (!snapshot) {
    return Object.freeze({
      options: Object.freeze(effective),
      instances: Object.freeze([]),
      entryParams: Object.freeze({}),
      styles: Object.freeze({}),
      regions: Object.freeze({}),
      params: Object.freeze(flat)
    })
  }
  const collection = collectVisualParamInstances(snapshot, {composition, ...(options.context ? {context: options.context} : {})})
  const resolutionOptions = {composition, ...(options.context ? {context: options.context} : {})}
  const baseResolutions = new Map<string, VisualInstanceParamResolution>()
  for (const item of resolveVisualInstanceParams(snapshot, composition, resolutionOptions)) {
    const key = visualInstanceParamIdentityKey(item.identity)
    if (key) baseResolutions.set(key, item)
  }
  type ParamState = {value: VisualLayoutValue; readonly baseSource: VisualInstanceParamResolution['source']}
  type InstanceState = {
    readonly instance: VisualParamInstance
    readonly key: string
    readonly params: Map<string, ParamState>
    readonly linked: Set<string>
  }
  const states = new Map<string, InstanceState>()
  const orderedStates: InstanceState[] = []
  for (const instance of collection) {
    if (!instance.stable || !instance.key || instance.ambiguous) continue
    const params = new Map<string, ParamState>()
    for (const declaration of instance.params) {
      const identity = visualInstanceParamIdentityFor(instance, declaration.id)
      const identityKey = identity ? visualInstanceParamIdentityKey(identity) : undefined
      const base = identityKey ? baseResolutions.get(identityKey) : undefined
      const baseValue = base?.found && base.value !== undefined ? base.value : declaration.default
      const baseSource = base?.source ?? 'default'
      params.set(declaration.id, {value: isPublicVisualScalar(baseValue) ? baseValue : declaration.default, baseSource})
    }
    const state: InstanceState = {instance, key: instance.key, params, linked: new Set()}
    states.set(instance.key, state)
    orderedStates.push(state)
  }
  const styles: Record<string, VisualResolvedStyleOverride[]> = {}
  const regions: Record<string, VisualResolvedRegionRule[]> = {}
  const styleWrites = new Set<string>()
  const regionWrites = new Set<string>()
  const paramWrites = new Set<string>()
  const layoutCache = new Map<string, {readonly layout: VisualLayoutDocument; readonly layoutRef: string; readonly index: LayoutIndex} | undefined>()
  const layoutFor = (target: string) => {
    if (layoutCache.has(target)) return layoutCache.get(target)
    const resolved = resolveLayoutTarget(snapshot, composition, target, context)
    const value = resolved ? {...resolved, index: indexLayout(resolved.layout)} : undefined
    layoutCache.set(target, value)
    return value
  }
  for (const option of declarations) {
    if (!active.has(option.id)) continue
    for (const binding of option.bindings) resolveOptionBinding(option, binding)
  }

  function matchInstance(binding: Extract<VisualOptionBinding, {readonly type: 'component' | 'effect'}>): VisualParamInstance | undefined {
    const category = binding.type === 'component' ? 'widgets' : 'effects'
    const contributionRef = normalizeVisualStableReference(binding.contributionRef)
    if (!contributionRef) return undefined
    const matches = collection.filter(instance => instance.target === binding.target && instance.instancePath === binding.instancePath && instance.contributionRef === contributionRef && instance.category === category)
    if (matches.length !== 1) return undefined
    const match = matches[0]
    return match.stable && !match.ambiguous && match.key ? match : undefined
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity -- Binding dispatch validates one public target type and its bounded value.
  function resolveOptionBinding(option: VisualOptionDeclaration, binding: VisualOptionBinding): void {
    const effectiveOption = effective[option.id]
    if (!effectiveOption || !effectiveOption.active) return
    const optionValue = effectiveOption.value
    if (!isVisualOptionValueCompatible(option, optionValue)) return
    // A declaration without a valid default only carries a control placeholder
    // until the user assigns a value; it must not rewrite components, styles or
    // optional regions or hide the original presentation.
    if (!optionIsAssigned(option, effectiveOption)) return
    if (binding.type === 'component' || binding.type === 'effect') {
      const instance = matchInstance(binding)
      if (!instance?.key) return
      const state = states.get(instance.key)
      if (!state) return
      const declaration = instance.params.find(param => param.id === binding.param)
      if (!declaration || !isVisualParamValueCompatible(declaration, optionValue)) return
      const current = state.params.get(binding.param)
      if (!current) return
      if (effectiveOption.source === 'default' && current.baseSource === 'override') return
      const writeKey = `${instance.key}|${binding.param}`
      if (paramWrites.has(writeKey)) return
      paramWrites.add(writeKey)
      state.params.set(binding.param, {value: optionValue, baseSource: current.baseSource})
      state.linked.add(option.id)
      return
    }
    const layout = layoutFor(binding.target)
    if (!layout) return
    const layoutRefMatch = normalizeVisualStableReference(binding.contributionRef) === normalizeVisualStableReference(layout.layoutRef)
    if (!layoutRefMatch) return
    if (binding.type === 'style') {
      if (!VISUAL.presentation.parts.includes(binding.part as never)) return
      if (!VISUAL.presentation.properties.includes(binding.property as never)) return
      if (binding.part === 'surface') {
        if (binding.property !== 'background' && binding.property !== 'color') return
        if (layout.index.rootPath === undefined || binding.instancePath !== layout.index.rootPath) return
      }
      if (!layout.index.nodesByPath.has(binding.instancePath)) return
      const pathSegments = binding.instancePath.split('/').filter(Boolean)
      const node = pathSegments[pathSegments.length - 1]
      if (!node) return
      const value = styleValueForOption(option, optionValue, binding.property)
      if (!value) return
      const normalized = normalizeStyleValueForRule(value)
      if (!normalized) return
      const writeKey = `${binding.target}\u0000${binding.instancePath}\u0000${binding.part}\u0000${binding.property}`
      if (styleWrites.has(writeKey)) return
      styleWrites.add(writeKey)
      const rule = Object.freeze({node, part: binding.part, property: binding.property, value: normalized, layoutTarget: binding.target, layoutRef: layout.layoutRef})
      const list = styles[binding.target] ?? []
      list.push(rule)
      styles[binding.target] = list
      return
    }
    if (binding.type === 'region') {
      if (typeof optionValue !== 'boolean') return
      const matches = layout.index.regions.filter(region => region.path === binding.instancePath && region.id === binding.region)
      if (matches.length !== 1) return
      const node = matches[0].node
      if (node.optional !== true || node.requiredAction !== undefined || node.hidden === true) return
      const writeKey = `${binding.target}\u0000${binding.instancePath}\u0000${binding.region}`
      if (regionWrites.has(writeKey)) return
      regionWrites.add(writeKey)
      const rule = Object.freeze({layoutTarget: binding.target, layoutRef: layout.layoutRef, instancePath: binding.instancePath, region: binding.region, visible: optionValue})
      const list = regions[binding.target] ?? []
      list.push(rule)
      regions[binding.target] = list
    }
  }

  const instances: VisualResolvedInstance[] = orderedStates.map(state => {
    const params: Record<string, VisualLayoutValue> = {}
    for (const [param, value] of state.params) params[param] = value.value
    const instance = state.instance
    return Object.freeze({
      key: state.key,
      target: instance.target,
      instancePath: instance.instancePath ?? '',
      contributionRef: instance.contributionRef,
      category: instance.category,
      declarations: instance.params,
      params: Object.freeze(Object.fromEntries(Object.entries(params).sort(([left], [right]) => compareText(left, right)))),
      optionIds: Object.freeze([...state.linked].sort(compareText))
    })
  })

  const entryParams: Record<string, Readonly<Record<string, VisualLayoutValue>>> = {}
  const entryConflicts = new Set<string>()
  for (const instance of instances) {
    const segments = instance.instancePath.split('/')
    const region = segments[segments.length - 1]
    if (!region || !isVisualRegionId(region)) continue
    const entry = snapshot.byTarget[`region:${region}`]
    if (!entry || entry.kind !== 'plugin' || !entry.reference) continue
    if (entry.category !== instance.category) continue
    if (normalizeVisualStableReference(entry.reference) !== instance.contributionRef) continue
    if (entryConflicts.has(entry.target)) continue
    const existing = entryParams[entry.target]
    if (existing && !sameParams(existing, instance.params)) {
      entryConflicts.add(entry.target)
      delete entryParams[entry.target]
      continue
    }
    if (!existing) entryParams[entry.target] = instance.params
  }

  const frozenStyles: Record<string, readonly VisualResolvedStyleOverride[]> = {}
  for (const [target, list] of Object.entries(styles)) frozenStyles[target] = Object.freeze(list)
  const frozenRegions: Record<string, readonly VisualResolvedRegionRule[]> = {}
  for (const [target, list] of Object.entries(regions)) frozenRegions[target] = Object.freeze(list)
  return Object.freeze({
    options: Object.freeze(effective),
    instances: Object.freeze(instances),
    entryParams: Object.freeze(entryParams),
    styles: Object.freeze(frozenStyles),
    regions: Object.freeze(frozenRegions),
    params: Object.freeze(flat)
  })
}

export function visualEffectiveTargetParams(appearance: VisualEffectiveAppearance | undefined, target: string): Readonly<Record<string, VisualLayoutValue>> | undefined {
  return appearance?.entryParams[target]
}

export function visualResolvedInstanceParams(appearance: VisualEffectiveAppearance | undefined, input: {readonly target: string; readonly instancePath: string; readonly contributionRef: string; readonly category?: 'widgets' | 'effects'}): Readonly<Record<string, VisualLayoutValue>> | undefined {
  if (!appearance) return undefined
  const contributionRef = normalizeVisualStableReference(input.contributionRef)
  if (!contributionRef) return undefined
  const matches = appearance.instances.filter(instance => instance.target === input.target && instance.instancePath === input.instancePath && instance.contributionRef === contributionRef && (input.category === undefined || instance.category === input.category))
  return matches.length === 1 ? matches[0].params : undefined
}

export function visualStyleOverridesForLayout(appearance: VisualEffectiveAppearance | undefined, target: string, layoutRef: string): readonly VisualStyleOverride[] {
  const list = appearance?.styles[target]
  if (!list?.length) return Object.freeze([])
  const normalizedRef = normalizeVisualStableReference(layoutRef)
  return Object.freeze(list.filter(rule => rule.layoutRef === layoutRef || normalizeVisualStableReference(rule.layoutRef) === normalizedRef).map(rule => Object.freeze({node: rule.node, part: rule.part, property: rule.property, value: rule.value})))
}

export function visualRegionRulesForLayout(appearance: VisualEffectiveAppearance | undefined, target: string, layoutRef: string): readonly VisualResolvedRegionRule[] {
  const list = appearance?.regions[target]
  if (!list?.length) return Object.freeze([])
  const normalizedRef = normalizeVisualStableReference(layoutRef)
  return Object.freeze(list.filter(rule => rule.layoutRef === layoutRef || normalizeVisualStableReference(rule.layoutRef) === normalizedRef))
}

function applyRegionRulesToTree(root: VisualLayoutNode, rules: readonly VisualResolvedRegionRule[], layoutRef: string, preserveRegions?: ReadonlySet<string>): {readonly root: VisualLayoutNode; readonly changed: boolean} {
  const normalizedRef = normalizeVisualStableReference(layoutRef)
  const activeRules = rules.filter(rule => rule.visible === false && (!preserveRegions || !preserveRegions.has(rule.region)) && (rule.layoutRef === layoutRef || normalizeVisualStableReference(rule.layoutRef) === normalizedRef))
  if (!activeRules.length) return {root, changed: false}
  let changed = false
  const visit = (node: VisualLayoutNode, parent: readonly string[]): VisualLayoutNode => {
    const segments = typeof node.id === 'string' && isVisualRegionId(node.id) ? [...parent, node.id] : [...parent]
    const path = segments.join('/')
    let next = node
    if (node.type === 'region' && typeof node.id === 'string' && node.optional === true && node.requiredAction === undefined && node.hidden !== true && activeRules.some(rule => rule.instancePath === path && rule.region === node.id)) {
      next = {...next, hidden: true}
      changed = true
    }
    if (!node.children?.length) return next
    let childrenChanged = false
    const children = node.children.map(child => {
      const updated = visit(child, segments)
      if (updated !== child) childrenChanged = true
      return updated
    })
    if (childrenChanged) next = {...next, children}
    return next
  }
  const nextRoot = visit(root, [])
  return {root: nextRoot, changed}
}

function unhideRegionRulesInTree(root: VisualLayoutNode, rules: readonly VisualResolvedRegionRule[], layoutRef: string, regions: ReadonlySet<string>, blocked: ReadonlySet<string>): {readonly root: VisualLayoutNode; readonly changed: boolean} {
  const normalizedRef = normalizeVisualStableReference(layoutRef)
  const activeRules = rules.filter(rule => rule.visible === false && regions.has(rule.region) && !blocked.has(rule.region) && (rule.layoutRef === layoutRef || normalizeVisualStableReference(rule.layoutRef) === normalizedRef))
  if (!activeRules.length) return {root, changed: false}
  let changed = false
  const visit = (node: VisualLayoutNode, parent: readonly string[]): VisualLayoutNode => {
    const segments = typeof node.id === 'string' && isVisualRegionId(node.id) ? [...parent, node.id] : [...parent]
    const path = segments.join('/')
    let next = node
    if (node.type === 'region' && typeof node.id === 'string' && node.optional === true && node.requiredAction === undefined && node.hidden === true && activeRules.some(rule => rule.instancePath === path && rule.region === node.id)) {
      const copy: Record<string, unknown> = {...next}
      delete copy.hidden
      next = copy as VisualLayoutNode
      changed = true
    }
    if (!node.children?.length) return next
    let childrenChanged = false
    const children = node.children.map(child => {
      const updated = visit(child, segments)
      if (updated !== child) childrenChanged = true
      return updated
    })
    if (childrenChanged) next = {...next, children}
    return next
  }
  const nextRoot = visit(root, [])
  return {root: nextRoot, changed}
}

function collectHiddenRegionIds(root: VisualLayoutNode | undefined, result = new Set<string>()): ReadonlySet<string> {
  if (!root) return result
  if (root.type === 'region' && typeof root.id === 'string' && root.hidden === true) result.add(root.id)
  for (const child of root.children ?? []) collectHiddenRegionIds(child, result)
  return result
}

/** Hide option-controlled optional regions after validating each target still
 * exists as a visible optional region without a required action. */
export function applyVisualOptionRegionsToLayout(layout: VisualLayoutDocument, target: string, layoutRef: string, appearance: VisualEffectiveAppearance | undefined, options?: {readonly preserveRegions?: readonly string[]}): VisualLayoutDocument {
  const rules = visualRegionRulesForLayout(appearance, target, layoutRef)
  if (!rules.length) return layout
  const preserveRegions = options?.preserveRegions?.length ? new Set(options.preserveRegions) : undefined
  const rootResult = applyRegionRulesToTree(layout.root, rules, layoutRef, preserveRegions)
  const breakpoints = layout.breakpoints?.map(point => {
    const result = applyRegionRulesToTree(point.root, rules, layoutRef, preserveRegions)
    return result.changed ? {...point, root: result.root} : point
  })
  if (!rootResult.changed && !breakpoints?.some((point, index) => point !== layout.breakpoints![index])) return layout
  return Object.freeze({
    ...layout,
    root: rootResult.root,
    ...(breakpoints ? {breakpoints: Object.freeze(breakpoints)} : {})
  })
}

/** Restore regions that were hidden solely by a resolved option rule (for
 * example keeping `player.cover` mounted while the video stage is active).
 * Explicit layout adjustments and legacy override trees always win. */
export function unhideOptionRegionsInLayout(layout: VisualLayoutDocument, target: string, layoutRef: string, appearance: VisualEffectiveAppearance | undefined, regions: readonly string[], options?: {readonly adjustedHiddenRegions?: ReadonlySet<string>; readonly overrideRoot?: VisualLayoutNode}): VisualLayoutDocument {
  if (!regions.length) return layout
  const rules = visualRegionRulesForLayout(appearance, target, layoutRef)
  if (!rules.length) return layout
  const regionSet = new Set(regions)
  const blocked = new Set<string>(options?.adjustedHiddenRegions)
  for (const id of collectHiddenRegionIds(options?.overrideRoot)) blocked.add(id)
  const rootResult = unhideRegionRulesInTree(layout.root, rules, layoutRef, regionSet, blocked)
  const breakpoints = layout.breakpoints?.map(point => {
    const result = unhideRegionRulesInTree(point.root, rules, layoutRef, regionSet, blocked)
    return result.changed ? {...point, root: result.root} : point
  })
  if (!rootResult.changed && !breakpoints?.some((point, index) => point !== layout.breakpoints![index])) return layout
  return Object.freeze({
    ...layout,
    root: rootResult.root,
    ...(breakpoints ? {breakpoints: Object.freeze(breakpoints)} : {})
  })
}

function optionReference(options: VisualOptionScopeOptions | undefined): string | undefined {
  if (!options || options.compositionRef === undefined) return VISUAL_OPTION_PARAM_WILDCARD_REF
  if (options.compositionRef === VISUAL_OPTION_PARAM_WILDCARD_REF) return VISUAL_OPTION_PARAM_WILDCARD_REF
  return normalizeVisualStableReference(options.compositionRef)
}

function optionScopeKey(options: VisualOptionScopeOptions = {}): string {
  return visualInstanceParamScopeKey({
    ...(options.scope !== undefined ? {scope: options.scope} : {}),
    ...(options.device !== undefined ? {device: options.device} : {}),
    ...(options.window !== undefined ? {window: options.window} : {}),
    ...(options.platform !== undefined ? {platform: options.platform} : {})
  })
}

function getOptionInScope(compositionInput: VisualComposition, optionId: string, scopeKey: string, reference: string, declaration?: VisualOptionDeclaration): VisualLayoutValue | undefined {
  if (!isPublicVisualParamKey(optionId)) return undefined
  const composition = normalizeVisualComposition(compositionInput)
  const scoped = composition.optionParams?.[scopeKey]?.[reference]
  if (!scoped || !hasOwn(scoped, optionId)) return undefined
  const value = scoped[optionId]
  if (!isPublicVisualScalar(value)) return undefined
  if (declaration && !isVisualOptionValueCompatible(declaration, value)) return undefined
  return value
}

function cloneOptionTable(composition: VisualComposition): Record<string, Record<string, Record<string, VisualLayoutValue>>> {
  const table: Record<string, Record<string, Record<string, VisualLayoutValue>>> = {}
  for (const [scope, references] of Object.entries(composition.optionParams ?? {})) {
    const copied: Record<string, Record<string, VisualLayoutValue>> = {}
    for (const [key, entries] of Object.entries(references)) copied[key] = {...entries}
    table[scope] = copied
  }
  return table
}

function writeOptionInTable(table: Record<string, Record<string, Record<string, VisualLayoutValue>>>, scopeKey: string, reference: string, optionId: string, value: VisualLayoutValue): void {
  const scoped = table[scopeKey] ?? {}
  const entries = scoped[reference] ?? {}
  entries[optionId] = value
  scoped[reference] = entries
  table[scopeKey] = scoped
}

function deleteOptionInTable(table: Record<string, Record<string, Record<string, VisualLayoutValue>>>, scopeKey: string, reference: string, optionId: string): void {
  const scoped = table[scopeKey]
  const entries = scoped?.[reference]
  if (!scoped || !entries) return
  delete entries[optionId]
  if (!Object.keys(entries).length) delete scoped[reference]
  if (!Object.keys(scoped).length) delete table[scopeKey]
}

function optionTableValue(composition: VisualComposition, scopeKey: string, reference: string, optionId: string): VisualLayoutValue | undefined {
  return composition.optionParams?.[scopeKey]?.[reference]?.[optionId]
}

function withOptionInScope(compositionInput: VisualComposition, optionId: string, value: VisualLayoutValue | null | undefined, scopeKey: string, reference: string, declaration?: VisualOptionDeclaration): VisualComposition {
  if (!isPublicVisualParamKey(optionId)) return compositionInput
  const deleting = value === null || value === undefined
  if (!deleting && (!isPublicVisualScalar(value) || (declaration && !isVisualOptionValueCompatible(declaration, value)))) return compositionInput
  const composition = normalizeVisualComposition(compositionInput)
  const current = optionTableValue(composition, scopeKey, reference, optionId)
  if (deleting ? current === undefined : current === value) return compositionInput
  const table = cloneOptionTable(composition)
  if (deleting) deleteOptionInTable(table, scopeKey, reference, optionId)
  else writeOptionInTable(table, scopeKey, reference, optionId, value)
  const next = normalizeVisualComposition({...composition, optionParams: table})
  const stored = optionTableValue(next, scopeKey, reference, optionId)
  if (deleting) return stored === undefined ? next : compositionInput
  return stored === value ? next : compositionInput
}

export function getVisualOptionParam(composition: VisualComposition, optionId: string, options: VisualOptionScopeOptions = {}): VisualLayoutValue | undefined {
  const reference = optionReference(options)
  if (!reference) return undefined
  return getOptionInScope(composition, optionId, optionScopeKey(options), reference, options.declaration)
}

export function withVisualOptionParam(composition: VisualComposition, optionId: string, value: VisualLayoutValue | null | undefined, options: VisualOptionScopeOptions = {}): VisualComposition {
  const scopeKey = optionScopeKey(options)
  const reference = optionReference(options)
  if (!reference) return composition
  return withOptionInScope(composition, optionId, value, scopeKey, reference, options.declaration)
}

export function clearVisualOptionParam(composition: VisualComposition, optionId: string, options: VisualOptionScopeOptions = {}): VisualComposition {
  return withVisualOptionParam(composition, optionId, null, options)
}

function draftOptionScopeKey(draft: VisualOptionDraftLike, options?: VisualOptionScopeOptions): string | undefined {
  const scope = options?.scope ?? draft.scope ?? 'device'
  if (scope === 'global') return 'global'
  if (scope !== 'device') return undefined
  return visualInstanceParamScopeKey({
    scope: 'device',
    ...((options?.device ?? draft.device) ? {device: options?.device ?? draft.device} : {}),
    ...((options?.window ?? draft.window) ? {window: options?.window ?? draft.window} : {}),
    ...((options?.platform ?? draft.platform) ? {platform: options?.platform ?? draft.platform} : {})
  })
}

export function getScopedDraftOptionParam(draft: VisualOptionDraftLike, optionId: string, options?: VisualOptionScopeOptions): VisualLayoutValue | undefined {
  const scopeKey = draftOptionScopeKey(draft, options)
  if (!scopeKey) return undefined
  const reference = optionReference(options)
  if (!reference) return undefined
  return getOptionInScope(draft.composition, optionId, scopeKey, reference, options?.declaration)
}

export function withScopedDraftOptionParam<T extends VisualOptionDraftLike>(draft: T, optionId: string, value: VisualLayoutValue | null | undefined, options?: VisualOptionScopeOptions): T {
  const scopeKey = draftOptionScopeKey(draft, options)
  if (!scopeKey) return draft
  const reference = optionReference(options)
  if (!reference) return draft
  const nextComposition = withOptionInScope(draft.composition, optionId, value, scopeKey, reference, options?.declaration)
  if (nextComposition === draft.composition) return draft
  return {...draft, composition: nextComposition}
}

export function clearScopedDraftOptionParam<T extends VisualOptionDraftLike>(draft: T, optionId: string, options?: VisualOptionScopeOptions): T {
  return withScopedDraftOptionParam(draft, optionId, null, options)
}

export function withoutScopedVisualOptionParams(composition: VisualComposition, scopeKeys: readonly string[]): VisualComposition {
  const normalized = normalizeVisualComposition(composition)
  if (!normalized.optionParams) return composition
  const table: Record<string, Readonly<Record<string, Readonly<Record<string, VisualLayoutValue>>>>> = {...normalized.optionParams}
  let changed = false
  for (const key of scopeKeys) {
    if (hasOwn(table, key)) {
      delete table[key]
      changed = true
    }
  }
  if (!changed) return composition
  return normalizeVisualComposition({...normalized, optionParams: table})
}

export function hasVisualOptionParam(composition: VisualComposition, optionId: string, options: VisualOptionScopeOptions = {}): boolean {
  if (!isPublicVisualParamKey(optionId)) return false
  const scopeKey = optionScopeKey(options)
  const reference = optionReference(options)
  if (!reference) return false
  return hasOwn(composition.optionParams?.[scopeKey]?.[reference] ?? {}, optionId)
}
