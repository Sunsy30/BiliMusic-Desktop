import {isPublicVisualParamKey, isPublicVisualScalar, isVisualRegionId, resolveVisualBuiltinLayout, resolveVisualLayout, type VisualLayoutNode, type VisualLayoutValue} from './layout'
import {isValidVisualDeviceKey, resolveVisualDeviceContext, visualDeviceLookupKeys} from './device'
import {resolveVisualLayoutRuntime, visualAdjustmentScopeChain, type VisualAdjustmentContext} from './layoutAdjustments'
import {normalizeVisualComposition, visualCompositionLayoutKey, type VisualComposition} from './compositionModel'
import {normalizeVisualInstanceParamIdentity, normalizeVisualStableReference, visualInstanceParamEntryKey, type VisualInstanceParamIdentity, type VisualInstanceParamScopes} from './instanceParamsModel'
import type {VisualEffectiveEntry, VisualSelectionSnapshot} from './rules'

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

export type VisualDeclaredParam = {
  readonly id: string
  readonly type: 'number' | 'color' | 'boolean' | 'enum' | 'string'
  readonly label?: string
  readonly default: string | number | boolean
  readonly min?: number
  readonly max?: number
  readonly step?: number
  readonly unit?: 'ratio' | 'px' | 'deg' | 'ms' | 'none'
  readonly values?: readonly string[]
  readonly maxLength?: number
}

export type VisualParamInstance = {
  readonly compositionRef: string
  readonly target: string
  readonly instancePath?: string
  readonly contributionRef: string
  readonly category: 'widgets' | 'effects'
  readonly title?: string
  /** False when no stable author node-id path exists or the resolved identity
   * collides with another instance. Only stable keys accept overrides. */
  readonly stable: boolean
  readonly ambiguous: boolean
  readonly key?: string
  readonly params: readonly VisualDeclaredParam[]
}

export type VisualInstanceParamEntry = {
  readonly instance: VisualParamInstance
  readonly identity: VisualInstanceParamIdentity
  readonly declaration: VisualDeclaredParam
}

export type VisualInstanceCollectionOptions = {
  readonly composition?: VisualComposition
  readonly context?: VisualAdjustmentContext
}

export type VisualInstanceParamSource = 'default' | 'preset' | 'legacy' | 'override'
export type VisualInstanceParamAttribution = 'unique' | 'ambiguous' | 'unmatched' | 'unavailable'

export type VisualInstanceParamResolution = {
  readonly identity: VisualInstanceParamIdentity
  readonly found: boolean
  readonly value?: VisualLayoutValue
  readonly source: VisualInstanceParamSource
  readonly scope?: string
  readonly legacyAttribution: VisualInstanceParamAttribution
}

export type VisualInstanceParamScopeOptions = {
  readonly scope?: 'region' | 'device' | 'global'
  readonly device?: string
  readonly window?: string
  readonly platform?: string
  /** Optional declaration used to reject out-of-range or mismatched values. */
  readonly declaration?: VisualDeclaredParam
}

export type VisualInstanceParamDraftLike = {
  readonly composition: VisualComposition
  readonly scope?: 'global' | 'device'
  readonly device?: string
  readonly window?: string
  readonly platform?: string
}

const PARAM_TYPES = new Set(['number', 'color', 'boolean', 'enum', 'string'])
const PARAM_UNITS = new Set(['ratio', 'px', 'deg', 'ms', 'none'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function plain(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

function hasOwn(value: object, key: string) {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function compareText(left: string, right: string) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function numberDefault(raw: Record<string, unknown>, min?: number, max?: number): number {
  let value = 0
  if (typeof raw.default === 'number' && Number.isFinite(raw.default)) value = raw.default
  else if (min !== undefined && max !== undefined) value = Math.max(min, Math.min(max, 0))
  if (min !== undefined) value = Math.max(min, value)
  if (max !== undefined) value = Math.min(max, value)
  return value
}

/** Parse the existing public parameter declaration subset without adding any
 * R49 option metadata. Invalid, duplicate or non-public declarations are skipped. */
// eslint-disable-next-line sonarjs/cognitive-complexity -- Normalizes the existing bounded declaration fields in one pass.
export function parseVisualDeclaredParams(document: unknown): readonly VisualDeclaredParam[] {
  if (!plain(document) || !Array.isArray(document.params)) return []
  const seen = new Set<string>()
  const result: VisualDeclaredParam[] = []
  for (const item of document.params) {
    if (!plain(item) || typeof item.id !== 'string' || !isPublicVisualParamKey(item.id)) continue
    if (typeof item.type !== 'string' || !PARAM_TYPES.has(item.type)) continue
    if (seen.has(item.id)) continue
    seen.add(item.id)
    const type = item.type as VisualDeclaredParam['type']
    const min = type === 'number' && typeof item.min === 'number' && Number.isFinite(item.min) ? item.min : undefined
    const max = type === 'number' && typeof item.max === 'number' && Number.isFinite(item.max) ? item.max : undefined
    if (min !== undefined && max !== undefined && min > max) continue
    const step = type === 'number' && typeof item.step === 'number' && Number.isFinite(item.step) && item.step > 0 ? item.step : undefined
    const unit = type === 'number' && typeof item.unit === 'string' && PARAM_UNITS.has(item.unit) ? (item.unit as VisualDeclaredParam['unit']) : undefined
    const values = type === 'enum' && Array.isArray(item.values) ? item.values.filter((entry): entry is string => typeof entry === 'string') : undefined
    if (type === 'enum' && (!values || !values.length)) continue
    const maxLength = type === 'string' && typeof item.maxLength === 'number' && Number.isSafeInteger(item.maxLength) && item.maxLength > 0 && item.maxLength <= 4096 ? item.maxLength : undefined
    let defaultValue: string | number | boolean
    if (type === 'number') defaultValue = numberDefault(item, min, max)
    else if (type === 'color') defaultValue = typeof item.default === 'string' ? item.default : '#000000'
    else if (type === 'boolean') defaultValue = typeof item.default === 'boolean' ? item.default : false
    else if (type === 'enum') {
      const fallback = values![0] ?? ''
      defaultValue = typeof item.default === 'string' && values!.includes(item.default) ? item.default : fallback
    } else defaultValue = typeof item.default === 'string' ? item.default : ''
    result.push(
      Object.freeze({
        id: item.id,
        type,
        ...(typeof item.label === 'string' ? {label: item.label} : {}),
        ...(min !== undefined ? {min} : {}),
        ...(max !== undefined ? {max} : {}),
        ...(step !== undefined ? {step} : {}),
        ...(unit !== undefined ? {unit} : {}),
        ...(values ? {values: Object.freeze([...values])} : {}),
        ...(maxLength !== undefined ? {maxLength} : {}),
        default: defaultValue
      })
    )
  }
  return Object.freeze(result)
}

/** Check a stored/edited scalar against the declaration's type and bounds so
 * mismatched or out-of-range values never become effective. */
export function isVisualParamValueCompatible(declaration: VisualDeclaredParam, value: unknown): value is VisualLayoutValue {
  if (!isPublicVisualScalar(value)) return false
  if (declaration.type === 'number') {
    return typeof value === 'number' && Number.isFinite(value) && (declaration.min === undefined || value >= declaration.min) && (declaration.max === undefined || value <= declaration.max)
  }
  if (declaration.type === 'boolean') return typeof value === 'boolean'
  if (declaration.type === 'color') return typeof value === 'string'
  if (declaration.type === 'enum') return typeof value === 'string' && (declaration.values ?? []).includes(value)
  return typeof value === 'string' && (declaration.maxLength === undefined || value.length <= declaration.maxLength)
}

function compositionRefFor(snapshot: VisualSelectionSnapshot, layoutRef: string): string | undefined {
  return normalizeVisualStableReference(snapshot.preset?.reference) ?? normalizeVisualStableReference(layoutRef)
}

function collectionContext(snapshot: VisualSelectionSnapshot, context?: VisualAdjustmentContext): VisualAdjustmentContext {
  const platform = context?.platform ?? snapshot.platform
  const device = context?.device ?? snapshot.device
  const windowName = context?.window ?? snapshot.window
  return {
    ...(platform ? {platform} : {}),
    ...(device ? {device} : {}),
    ...(windowName ? {window: windowName} : {})
  }
}

function lookupLayoutOverride(composition: VisualComposition, snapshot: VisualSelectionSnapshot, target: string) {
  for (const key of visualDeviceLookupKeys(snapshot.device, snapshot.window)) {
    const found = composition.layouts[visualCompositionLayoutKey(key, target)]
    if (found) return found
  }
  return composition.layouts[visualCompositionLayoutKey('global', target)]
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- Resolves plugin/builtin layout families and applies composition overrides in one pass.
function effectiveLayoutForEntry(snapshot: VisualSelectionSnapshot, entry: VisualEffectiveEntry, target: string, options: VisualInstanceCollectionOptions) {
  if (!target.startsWith('layout:')) return undefined
  let layout
  let layoutRef: string
  if (entry.kind === 'plugin' && entry.category === 'layouts' && entry.document) {
    const resolved = resolveVisualLayout(snapshot, target)
    if (!resolved) return undefined
    layout = resolved.layout
    layoutRef = entry.reference ?? ''
  } else if (entry.kind === 'builtin') {
    const surface = entry.builtin?.surface ?? target.slice('layout:'.length)
    const version = entry.builtin?.surface === surface ? entry.builtin?.version : undefined
    const resolved = resolveVisualBuiltinLayout(surface, {...(version !== undefined ? {version} : {}), ...(snapshot.platform ? {platform: snapshot.platform} : {})})
    if (!resolved.ok) return undefined
    layout = resolved.layout
    layoutRef = resolved.reference
  } else return undefined
  const composition = options.composition ? normalizeVisualComposition(options.composition) : undefined
  if (composition) {
    const context = collectionContext(snapshot, options.context)
    const legacy = lookupLayoutOverride(composition, snapshot, target)
    const runtime = resolveVisualLayoutRuntime({
      layout,
      layoutRef,
      target,
      ...(composition.adjustments ? {adjustments: composition.adjustments} : {}),
      ...(legacy ? {legacyOverride: legacy} : {}),
      ...(context.platform ? {platform: context.platform} : {}),
      ...(context.device ? {device: context.device} : {}),
      ...(context.window ? {window: context.window} : {})
    })
    layout = runtime.layout
  }
  return {layout, layoutRef}
}

type LayoutOccurrences = {
  readonly regions: Map<string, string[]>
  readonly components: {readonly ref: string; readonly path: string}[]
}

function walkLayoutNode(node: VisualLayoutNode, parentSegments: readonly string[], occurrences: LayoutOccurrences) {
  const segments = typeof node.id === 'string' && isVisualRegionId(node.id) ? [...parentSegments, node.id] : [...parentSegments]
  const path = segments.join('/')
  if (node.type === 'region') {
    if (node.id) {
      const paths = occurrences.regions.get(node.id) ?? []
      if (!paths.includes(path)) paths.push(path)
      occurrences.regions.set(node.id, paths)
    }
    // The shared renderer draws region content without descending into region
    // children, so only real rendered instances are enumerated here.
    return
  }
  if ((node.type === 'component' || node.type === 'widget') && node.ref) {
    // Inline components need their own stable node id; ancestor-only paths
    // cannot distinguish later sibling instances of the same contribution.
    if (typeof node.id === 'string' && isVisualRegionId(node.id)) occurrences.components.push({ref: node.ref, path})
    return
  }
  for (const child of node.children ?? []) walkLayoutNode(child, segments, occurrences)
}

function collectLayoutOccurrences(layout: {readonly root: VisualLayoutNode; readonly breakpoints?: readonly {readonly root: VisualLayoutNode}[]}) {
  const occurrences: LayoutOccurrences = {regions: new Map(), components: []}
  walkLayoutNode(layout.root, [], occurrences)
  for (const breakpoint of layout.breakpoints ?? []) walkLayoutNode(breakpoint.root, [], occurrences)
  return occurrences
}

function componentEntry(snapshot: VisualSelectionSnapshot, reference: string): VisualEffectiveEntry | undefined {
  for (const entry of snapshot.entries) {
    if (entry.kind === 'plugin' && entry.category === 'widgets' && entry.document && entry.reference === reference) return entry
  }
  return undefined
}

type RawInstance = {
  readonly compositionRef: string
  readonly target: string
  readonly instancePath?: string
  readonly contributionRef: string
  readonly category: 'widgets' | 'effects'
  readonly title?: string
  readonly params: readonly VisualDeclaredParam[]
}

function addContributionInstance(list: RawInstance[], snapshot: VisualSelectionSnapshot, compositionRef: string, target: string, instancePath: string | undefined, entry: VisualEffectiveEntry, seenTargets?: Set<string>) {
  if (!entry.document || (entry.category !== 'widgets' && entry.category !== 'effects')) return
  const contributionRef = normalizeVisualStableReference(entry.reference)
  if (!contributionRef) return
  const params = parseVisualDeclaredParams(entry.document)
  if (!params.length) return
  if (entry.target && entry.target.startsWith('region:')) seenTargets?.add(entry.target)
  list.push({
    compositionRef,
    target,
    ...(instancePath ? {instancePath} : {}),
    contributionRef,
    category: entry.category,
    ...(entry.title ? {title: entry.title} : {}),
    params
  })
}

/** Enumerate parameter declarations per real contribution instance. Identities
 * use the active composition reference (preset or stable layout family), target,
 * author node-id path and contribution reference; parameters with the same bare
 * id from different plugins or instances stay separate. */
// eslint-disable-next-line sonarjs/cognitive-complexity -- Walks real layout surfaces and keeps orphan declarations diagnosable.
export function collectVisualParamInstances(snapshot: VisualSelectionSnapshot | undefined, options: VisualInstanceCollectionOptions = {}): readonly VisualParamInstance[] {
  if (!snapshot) return []
  const raw: RawInstance[] = []
  const seenTargets = new Set<string>()
  const layoutEntries = snapshot.entries
    .filter(entry => entry.target.startsWith('layout:') && ((entry.kind === 'plugin' && entry.category === 'layouts' && entry.document) || entry.kind === 'builtin'))
    .slice()
    .sort((left, right) => compareText(left.target, right.target))
  for (const layoutEntry of layoutEntries) {
    const resolved = effectiveLayoutForEntry(snapshot, layoutEntry, layoutEntry.target, options)
    if (!resolved) continue
    const compositionRef = compositionRefFor(snapshot, resolved.layoutRef)
    if (!compositionRef) continue
    const occurrences = collectLayoutOccurrences(resolved.layout)
    for (const region of [...occurrences.regions.keys()].sort(compareText)) {
      const entry = snapshot.byTarget[`region:${region}`]
      if (!entry) continue
      for (const path of occurrences.regions.get(region) ?? []) addContributionInstance(raw, snapshot, compositionRef, layoutEntry.target, path || undefined, entry, seenTargets)
    }
    for (const component of occurrences.components) {
      const entry = componentEntry(snapshot, component.ref)
      if (!entry) continue
      addContributionInstance(raw, snapshot, compositionRef, layoutEntry.target, component.path || undefined, entry, seenTargets)
    }
  }
  // Keep declarations visible (without a guessed key) when an entry is not
  // placed in any resolved layout, for legacy compatibility and diagnostics.
  for (const entry of snapshot.entries) {
    if (entry.kind !== 'plugin' || (entry.category !== 'widgets' && entry.category !== 'effects') || !entry.document) continue
    if (entry.target.startsWith('region:') && seenTargets.has(entry.target)) continue
    const compositionRef = normalizeVisualStableReference(snapshot.preset?.reference) ?? normalizeVisualStableReference(entry.reference)
    if (!compositionRef) continue
    addContributionInstance(raw, snapshot, compositionRef, entry.target, undefined, entry)
  }
  const keyed = raw.map(instance => {
    const entryKey = instance.instancePath ? visualInstanceParamEntryKey({compositionRef: instance.compositionRef, target: instance.target, instancePath: instance.instancePath, contributionRef: instance.contributionRef}) : undefined
    return {instance, entryKey}
  })
  const counts = new Map<string, number>()
  for (const item of keyed) if (item.entryKey) counts.set(item.entryKey, (counts.get(item.entryKey) ?? 0) + 1)
  const instances = keyed.map(({instance, entryKey}) => {
    const ambiguous = Boolean(entryKey && (counts.get(entryKey) ?? 0) > 1)
    const stable = Boolean(entryKey) && !ambiguous
    return Object.freeze({
      ...instance,
      stable,
      ambiguous,
      ...(entryKey ? {key: entryKey} : {})
    })
  })
  instances.sort((left, right) => {
    const leftKey = left.key ?? ''
    const rightKey = right.key ?? ''
    return compareText(leftKey, rightKey) || compareText(left.target, right.target) || compareText(left.instancePath ?? '', right.instancePath ?? '') || compareText(left.contributionRef, right.contributionRef)
  })
  return Object.freeze(instances)
}

export function collectVisualInstanceParamEntries(snapshot: VisualSelectionSnapshot | undefined, options: VisualInstanceCollectionOptions = {}): readonly VisualInstanceParamEntry[] {
  const entries: VisualInstanceParamEntry[] = []
  for (const instance of collectVisualParamInstances(snapshot, options)) {
    if (!instance.stable || !instance.key) continue
    for (const declaration of instance.params) {
      const identity = normalizeVisualInstanceParamIdentity({
        compositionRef: instance.compositionRef,
        target: instance.target,
        instancePath: instance.instancePath,
        contributionRef: instance.contributionRef,
        param: declaration.id
      })
      if (!identity) continue
      entries.push(Object.freeze({instance, identity, declaration}))
    }
  }
  return Object.freeze(entries)
}

function legacyLockScopes(composition: VisualComposition, context: VisualAdjustmentContext): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>()
  const add = (scope: string | undefined, params: readonly string[]) => {
    if (!scope || !isValidVisualDeviceKey(scope) || !params.length) return
    const existing = result.get(scope) ?? new Set<string>()
    for (const param of params) existing.add(param)
    if (existing.size) result.set(scope, existing)
  }
  add('global', [...Object.keys(composition.params), ...Object.keys(composition.paramsByScope?.global ?? {})])
  const platform = typeof context.platform === 'string' ? context.platform.trim() : ''
  if (platform && platform !== 'global' && isValidVisualDeviceKey(platform)) add(platform, Object.keys(composition.paramsByScope?.[platform] ?? {}))
  const deviceScope = canonicalDeviceScopeKey(context.device, context.window, context.platform)
  if (deviceScope && deviceScope !== 'global' && deviceScope !== platform) add(deviceScope, Object.keys(composition.paramsByScope?.[deviceScope] ?? {}))
  return result
}

function cloneLegacyOwners(owners: VisualComposition['legacyParamOwners']): Record<string, Record<string, string>> {
  const cloned: Record<string, Record<string, string>> = {}
  for (const [scope, scopedOwners] of Object.entries(owners ?? {})) cloned[scope] = {...scopedOwners}
  return cloned
}

function uniqueLegacyParamOwner(collection: readonly VisualParamInstance[], param: string): string | undefined {
  const declaring = collection.filter(instance => instance.params.some(declaration => declaration.id === param))
  if (declaring.length !== 1) return undefined
  const instance = declaring[0]
  if (!instance.stable || !instance.key) return undefined
  return instance.key
}

function lockScopedLegacyOwners(owners: Record<string, Record<string, string>>, scopes: ReadonlyMap<string, ReadonlySet<string>>, collection: readonly VisualParamInstance[]): boolean {
  let changed = false
  for (const [scope, params] of scopes) {
    for (const param of params) {
      if (hasOwn(owners[scope] ?? {}, param)) continue
      const owner = uniqueLegacyParamOwner(collection, param)
      if (!owner) continue
      owners[scope] = {...(owners[scope] ?? {}), [param]: owner}
      changed = true
    }
  }
  return changed
}

/** Freeze which stable instance owns each legacy flat parameter value before
 * the first composition/device/window switch. Locks are established per
 * actual old-value scope for the current context so other devices/windows do
 * not compete for ownership; existing locks are never rewritten. Ambiguous,
 * unstable or undeclared records get no lock and are ignored by the instance
 * resolver while the original legacy fields stay exportable. */
export function lockVisualLegacyParamOwners(snapshot: VisualSelectionSnapshot | undefined, compositionInput: VisualComposition, options: {readonly context?: VisualAdjustmentContext} = {}): VisualComposition {
  if (!snapshot) return compositionInput
  const composition = normalizeVisualComposition(compositionInput)
  const context = collectionContext(snapshot, options.context)
  const scopes = legacyLockScopes(composition, context)
  if (!scopes.size) return compositionInput
  const collection = collectVisualParamInstances(snapshot, {composition, ...(options.context ? {context: options.context} : {})})
  const owners = cloneLegacyOwners(composition.legacyParamOwners)
  if (!lockScopedLegacyOwners(owners, scopes, collection)) return compositionInput
  return normalizeVisualComposition({...composition, legacyParamOwners: owners})
}

function canonicalDeviceScopeKey(deviceInput: string | undefined, windowInput?: string, platformInput?: string): string | undefined {
  const device = typeof deviceInput === 'string' ? deviceInput.trim() : ''
  const windowName = typeof windowInput === 'string' ? windowInput.trim() : ''
  const platform = typeof platformInput === 'string' ? platformInput.trim() : ''
  if (device === 'global' && !windowName) return 'global'
  if (!device && !windowName && !platform) return undefined
  const resolved = resolveVisualDeviceContext({
    ...(platform ? {platform} : {}),
    ...(device ? {device} : {}),
    ...(windowName ? {window: windowName} : {})
  })
  return resolved.scopeKey
}

/** Canonical device/window key used by the instance override table; mirrors
 * `visualCompositionScopeKey` so both parameter tables share the same chain. */
export function visualInstanceParamScopeKey(options: VisualInstanceParamScopeOptions = {}): string {
  const scope = options.scope ?? 'device'
  if (scope === 'global') return 'global'
  return canonicalDeviceScopeKey(options.device, options.window, options.platform) ?? 'desktop'
}

function draftScopeKey(draft: VisualInstanceParamDraftLike, options?: VisualInstanceParamScopeOptions): string | undefined {
  const scoped = draft.scope === 'global' || draft.scope === 'device' ? draft : undefined
  const scope = options?.scope ?? scoped?.scope ?? 'device'
  if (scope === 'global') return 'global'
  if (scope !== 'device') return undefined
  return visualInstanceParamScopeKey({
    scope: 'device',
    ...((options?.device ?? scoped?.device) ? {device: options?.device ?? scoped?.device} : {}),
    ...((options?.window ?? scoped?.window) ? {window: options?.window ?? scoped?.window} : {}),
    ...((options?.platform ?? scoped?.platform) ? {platform: options?.platform ?? scoped?.platform} : {})
  })
}

function contextForResolution(snapshot: VisualSelectionSnapshot | undefined, context?: VisualAdjustmentContext) {
  const platform = context?.platform ?? snapshot?.platform
  const device = context?.device ?? snapshot?.device
  const windowName = context?.window ?? snapshot?.window
  return {
    ...(platform ? {platform} : {}),
    ...(device ? {device} : {}),
    ...(windowName ? {window: windowName} : {})
  }
}

type InternalResolutionInput = {
  readonly snapshot?: VisualSelectionSnapshot
  readonly composition: VisualComposition
  readonly identity: VisualInstanceParamIdentity
  readonly entryKey: string
  readonly collection: readonly VisualParamInstance[]
  readonly context?: VisualAdjustmentContext
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- Applies the documented inheritance order in one pure resolver.
function resolveInstanceParamInternal(input: InternalResolutionInput): VisualInstanceParamResolution | undefined {
  const {snapshot, composition, identity, entryKey, collection, context} = input
  const sameKey = collection.filter(item => item.key === entryKey)
  if (sameKey.some(item => item.ambiguous)) return undefined
  const instance = sameKey.find(item => item.stable)
  const declaration = instance?.params.find(param => param.id === identity.param)
  const declaring = collection.filter(item => item.params.some(param => param.id === identity.param))
  const resolutionContext = contextForResolution(snapshot, context)
  const scopeChain = visualAdjustmentScopeChain(resolutionContext)
  const legacyOwnerAt = (scope: string) => composition.legacyParamOwners?.[scope]?.[identity.param]
  let legacyAttribution: VisualInstanceParamAttribution
  if (!snapshot) legacyAttribution = 'unavailable'
  else if (scopeChain.some(scope => legacyOwnerAt(scope) === entryKey)) legacyAttribution = 'unique'
  else if (!declaring.length) legacyAttribution = 'unmatched'
  else if (declaring.length > 1) legacyAttribution = 'ambiguous'
  else legacyAttribution = 'unmatched'
  const accepts = (candidate: unknown): candidate is VisualLayoutValue => (declaration ? isVisualParamValueCompatible(declaration, candidate) : isPublicVisualScalar(candidate))
  let value: VisualLayoutValue | undefined
  let source: VisualInstanceParamSource = 'default'
  let scope: string | undefined
  let found = false
  if (declaration) {
    value = declaration.default
    found = true
  }
  const snapshotPresetRef = snapshot?.preset ? normalizeVisualStableReference(snapshot.preset.reference) : undefined
  if (snapshot?.preset && snapshotPresetRef === identity.compositionRef && isRecord(snapshot.preset.params) && hasOwn(snapshot.preset.params, identity.param)) {
    const candidate = snapshot.preset.params[identity.param]
    if (accepts(candidate)) {
      value = candidate
      source = 'preset'
      scope = undefined
      found = true
    }
  }
  if (legacyAttribution === 'unique') {
    if (legacyOwnerAt('global') === entryKey && hasOwn(composition.params, identity.param) && accepts(composition.params[identity.param])) {
      value = composition.params[identity.param]
      source = 'legacy'
      scope = undefined
      found = true
    }
    for (const scopeKey of scopeChain) {
      if (legacyOwnerAt(scopeKey) !== entryKey) continue
      const scoped = composition.paramsByScope?.[scopeKey]
      if (!scoped || !hasOwn(scoped, identity.param)) continue
      const candidate = scoped[identity.param]
      if (!accepts(candidate)) continue
      value = candidate
      source = 'legacy'
      scope = scopeKey
      found = true
    }
  }
  for (const scopeKey of scopeChain) {
    const entry = composition.instanceParams?.[scopeKey]?.[entryKey]
    if (!entry || !hasOwn(entry, identity.param)) continue
    const candidate = entry[identity.param]
    if (!accepts(candidate)) continue
    value = candidate
    source = 'override'
    scope = scopeKey
    found = true
  }
  return Object.freeze({
    identity,
    found,
    ...(found && value !== undefined ? {value} : {}),
    source,
    ...(scope ? {scope} : {}),
    legacyAttribution
  })
}

/** Resolve one instance parameter with priority:
 * declaration default < preset assignment < locked legacy owner match
 * < scoped local overrides (global -> platform -> device -> window). Legacy
 * originals are never rewritten; unlocked, ambiguous or mismatched values and
 * out-of-range values are ignored. */
export function resolveVisualInstanceParam(snapshot: VisualSelectionSnapshot | undefined, compositionInput: VisualComposition, identityInput: unknown, options: {readonly context?: VisualAdjustmentContext} = {}): VisualInstanceParamResolution | undefined {
  const identity = normalizeVisualInstanceParamIdentity(identityInput)
  if (!identity) return undefined
  const entryKey = visualInstanceParamEntryKey(identity)
  if (!entryKey) return undefined
  const composition = normalizeVisualComposition(compositionInput)
  const collection = collectVisualParamInstances(snapshot, {composition, ...(options.context ? {context: options.context} : {})})
  return resolveInstanceParamInternal({snapshot, composition, identity, entryKey, collection, ...(options.context ? {context: options.context} : {})})
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- Applies the documented inheritance order in one pure resolver.
export function resolveVisualInstanceParams(snapshot: VisualSelectionSnapshot | undefined, compositionInput: VisualComposition, options: VisualInstanceCollectionOptions = {}): readonly VisualInstanceParamResolution[] {
  if (!snapshot) return []
  const composition = normalizeVisualComposition(compositionInput)
  const collection = collectVisualParamInstances(snapshot, {composition, ...(options.context ? {context: options.context} : {})})
  const result: VisualInstanceParamResolution[] = []
  for (const instance of collection) {
    if (!instance.stable || !instance.key) continue
    for (const declaration of instance.params) {
      const identity = normalizeVisualInstanceParamIdentity({
        compositionRef: instance.compositionRef,
        target: instance.target,
        instancePath: instance.instancePath,
        contributionRef: instance.contributionRef,
        param: declaration.id
      })
      if (!identity) continue
      const resolved = resolveInstanceParamInternal({snapshot, composition, identity, entryKey: instance.key, collection, ...(options.context ? {context: options.context} : {})})
      if (resolved) result.push(resolved)
    }
  }
  return Object.freeze(result)
}

function cloneScopes(value: VisualInstanceParamScopes | undefined): Record<string, Record<string, Record<string, VisualLayoutValue>>> {
  const result: Record<string, Record<string, Record<string, VisualLayoutValue>>> = {}
  for (const [scope, entries] of Object.entries(value ?? {})) {
    const nextEntries: Record<string, Record<string, VisualLayoutValue>> = {}
    for (const [key, params] of Object.entries(entries)) nextEntries[key] = {...params}
    result[scope] = nextEntries
  }
  return result
}

function getInstanceParamInScope(compositionInput: VisualComposition, identityInput: unknown, scopeKey: string, declaration?: VisualDeclaredParam): VisualLayoutValue | undefined {
  if (!isValidVisualDeviceKey(scopeKey)) return undefined
  const identity = normalizeVisualInstanceParamIdentity(identityInput)
  if (!identity) return undefined
  const entryKey = visualInstanceParamEntryKey(identity)
  if (!entryKey) return undefined
  const composition = normalizeVisualComposition(compositionInput)
  const entry = composition.instanceParams?.[scopeKey]?.[entryKey]
  if (!entry || !hasOwn(entry, identity.param)) return undefined
  const value = entry[identity.param]
  if (!isPublicVisualScalar(value)) return undefined
  if (declaration && !isVisualParamValueCompatible(declaration, value)) return undefined
  return value
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- Mutates a cloned bounded table and verifies normalization.
function withInstanceParamInScope(compositionInput: VisualComposition, identityInput: unknown, value: VisualLayoutValue | null | undefined, scopeKey: string, declaration?: VisualDeclaredParam): VisualComposition {
  if (!isValidVisualDeviceKey(scopeKey)) return compositionInput
  const identity = normalizeVisualInstanceParamIdentity(identityInput)
  if (!identity) return compositionInput
  const entryKey = visualInstanceParamEntryKey(identity)
  if (!entryKey) return compositionInput
  const deleting = value === null || value === undefined
  if (!deleting && !isPublicVisualScalar(value)) return compositionInput
  if (!deleting && declaration && !isVisualParamValueCompatible(declaration, value)) return compositionInput
  const composition = normalizeVisualComposition(compositionInput)
  const currentEntry = composition.instanceParams?.[scopeKey]?.[entryKey]
  const currentHas = Boolean(currentEntry && hasOwn(currentEntry, identity.param))
  if (deleting && !currentHas) return compositionInput
  if (!deleting && currentHas && currentEntry?.[identity.param] === value) return compositionInput
  const scopes = cloneScopes(composition.instanceParams)
  if (deleting) {
    const entry = scopes[scopeKey]?.[entryKey]
    if (entry) {
      delete entry[identity.param]
      if (!Object.keys(entry).length) delete scopes[scopeKey][entryKey]
    }
    if (scopes[scopeKey] && !Object.keys(scopes[scopeKey]).length) delete scopes[scopeKey]
  } else {
    const scoped = scopes[scopeKey] ?? {}
    const entry = scoped[entryKey] ?? {}
    entry[identity.param] = value
    scoped[entryKey] = entry
    scopes[scopeKey] = scoped
  }
  const next = normalizeVisualComposition({...composition, instanceParams: scopes})
  if (deleting) {
    if (next.instanceParams?.[scopeKey]?.[entryKey] && hasOwn(next.instanceParams[scopeKey][entryKey], identity.param)) return compositionInput
  } else if (next.instanceParams?.[scopeKey]?.[entryKey]?.[identity.param] !== value) return compositionInput
  return next
}

export function getVisualInstanceParam(composition: VisualComposition, identityInput: unknown, options: VisualInstanceParamScopeOptions = {}): VisualLayoutValue | undefined {
  return getInstanceParamInScope(composition, identityInput, visualInstanceParamScopeKey(options), options.declaration)
}

/** Set or delete one instance parameter in the chosen scope. `null` deletes only
 * that current-scope value so lower scopes, presets and legacy originals remain. */
export function withVisualInstanceParam(composition: VisualComposition, identityInput: unknown, value: VisualLayoutValue | null | undefined, options: VisualInstanceParamScopeOptions = {}): VisualComposition {
  return withInstanceParamInScope(composition, identityInput, value, visualInstanceParamScopeKey(options), options.declaration)
}

export function clearVisualInstanceParam(composition: VisualComposition, identityInput: unknown, options: VisualInstanceParamScopeOptions = {}): VisualComposition {
  return withVisualInstanceParam(composition, identityInput, null, options)
}

export function getScopedDraftInstanceParam(draft: VisualInstanceParamDraftLike, identityInput: unknown, options?: VisualInstanceParamScopeOptions): VisualLayoutValue | undefined {
  const scopeKey = draftScopeKey(draft, options)
  if (!scopeKey) return undefined
  return getInstanceParamInScope(draft.composition, identityInput, scopeKey, options?.declaration)
}

/** Draft edit API for R49-R51: writes only into the resolved draft scope and
 * rejects invalid identities, missing paths, dangerous keys or over-budget data. */
export function withScopedDraftInstanceParam<T extends VisualInstanceParamDraftLike>(draft: T, identityInput: unknown, value: VisualLayoutValue | null | undefined, options?: VisualInstanceParamScopeOptions): T {
  const scopeKey = draftScopeKey(draft, options)
  if (!scopeKey) return draft
  const nextComposition = withInstanceParamInScope(draft.composition, identityInput, value, scopeKey, options?.declaration)
  if (nextComposition === draft.composition) return draft
  return {...draft, composition: nextComposition}
}

export function clearScopedDraftInstanceParam<T extends VisualInstanceParamDraftLike>(draft: T, identityInput: unknown, options?: VisualInstanceParamScopeOptions): T {
  return withScopedDraftInstanceParam(draft, identityInput, null, options)
}

/** Remove every instance override layer for the given draft scope. Used when
 * restoring the current device/window scope (inheritance is revealed). */
export function withoutScopedVisualInstanceParams(composition: VisualComposition, scopeKeys: readonly string[]): VisualComposition {
  const normalized = normalizeVisualComposition(composition)
  if (!normalized.instanceParams) return composition
  const scopes = cloneScopes(normalized.instanceParams)
  let changed = false
  for (const key of scopeKeys) {
    if (hasOwn(scopes, key)) {
      delete scopes[key]
      changed = true
    }
  }
  if (!changed) return composition
  return normalizeVisualComposition({...normalized, instanceParams: scopes})
}

export function visualInstanceParamIdentityFor(instance: VisualParamInstance, param: string): VisualInstanceParamIdentity | undefined {
  if (!instance.stable || !instance.key) return undefined
  return normalizeVisualInstanceParamIdentity({
    compositionRef: instance.compositionRef,
    target: instance.target,
    instancePath: instance.instancePath,
    contributionRef: instance.contributionRef,
    param
  })
}
