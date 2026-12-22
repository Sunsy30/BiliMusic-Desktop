import {isPublicVisualParamKey, isPublicVisualScalar, normalizeVisualLayoutTree, type VisualLayoutOverride, type VisualLayoutValue} from './layout'
import {isValidVisualDeviceKey} from './device'
import {normalizeVisualLayoutAdjustments, type VisualLayoutAdjustmentMap} from './layoutAdjustments'
import {normalizeVisualTarget, parseVisualReference} from './rules'
import {normalizeVisualInstanceParamScopes, normalizeVisualLegacyParamOwners, type VisualInstanceParamScopes, type VisualLegacyParamOwners} from './instanceParamsModel'
import {normalizeVisualOptionParams, type VisualOptionParamScopes} from './optionParamsModel'

export const VISUAL_COMPOSITION_STORAGE_KEY = 'bilimusic.visual.composition.v1'
export const VISUAL_COMPOSITION_SCHEMA = 1
export const VISUAL_COMPOSITION_KIND = 'bilimusic.composition'

export type VisualComposition = {
  readonly version: 1
  /** Legacy/global scalar parameters. New device/window overrides live in
   * `paramsByScope`; this field remains the readable inheritance source. */
  readonly params: Readonly<Record<string, VisualLayoutValue>>
  /** Legacy complete-tree layout overrides keyed by `device|target`. */
  readonly layouts: Readonly<Record<string, VisualLayoutOverride>>
  readonly paramsByScope?: Readonly<Record<string, Readonly<Record<string, VisualLayoutValue>>>>
  /** Optional bounded per-instance parameter overrides. Legacy `params` and
   * `paramsByScope` stay readable and exportable as originals. */
  readonly instanceParams?: VisualInstanceParamScopes
  /** Ownership locks for legacy flat parameter records, established before a
   * composition/device switch so old values are never re-attributed. */
  readonly legacyParamOwners?: VisualLegacyParamOwners
  /** Optional bounded per-option user overrides. Declarations and target
   * bindings live in the active preset; clearing an override restores the
   * independent instance/preset/default values underneath it. */
  readonly optionParams?: VisualOptionParamScopes
  readonly adjustments?: VisualLayoutAdjustmentMap
}

const MAX_LAYOUT_ENTRIES = 32
const DANGEROUS = new Set(['__proto__', 'constructor', 'prototype'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function plain(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

function hasOwn(value: object, key: string) {
  return Object.prototype.hasOwnProperty.call(value, key)
}

export function visualCompositionLayoutKey(device: string, target: string) {
  return `${device}|${target}`
}

export function emptyVisualComposition(): VisualComposition {
  return Object.freeze({version: 1 as const, params: Object.freeze({}), layouts: Object.freeze({})})
}

export function normalizeCompositionParams(value: unknown): Record<string, VisualLayoutValue> {
  const params: Record<string, VisualLayoutValue> = {}
  if (!plain(value)) return params
  const entries = Object.entries(value)
  if (entries.length > 64) return params
  for (const [key, entry] of entries) {
    if (isPublicVisualParamKey(key) && isPublicVisualScalar(entry)) params[key] = entry
  }
  return params
}

function normalizeCompositionParamsByScope(value: unknown): Record<string, Readonly<Record<string, VisualLayoutValue>>> {
  const result: Record<string, Readonly<Record<string, VisualLayoutValue>>> = {}
  if (!plain(value)) return result
  for (const [rawScope, rawParams] of Object.entries(value).slice(0, 64)) {
    if (DANGEROUS.has(rawScope)) continue
    const scope = rawScope === 'floating' ? 'desktop@floating' : rawScope
    if (!isValidVisualDeviceKey(scope)) continue
    const params = normalizeCompositionParams(rawParams)
    if (Object.keys(params).length) result[scope] = Object.freeze(params)
  }
  return result
}

function normalizeCompositionLayoutEntry(key: string, raw: unknown): {readonly key: string; readonly override: VisualLayoutOverride} | undefined {
  if (DANGEROUS.has(key) || key.length > 160 || !plain(raw)) return undefined
  const separator = key.indexOf('|')
  if (separator <= 0) return undefined
  const device = key.slice(0, separator)
  const target = normalizeVisualTarget(key.slice(separator + 1))
  if (!isValidVisualDeviceKey(device) || !target || !target.startsWith('layout:')) return undefined
  const layoutRef = typeof raw.layoutRef === 'string' ? raw.layoutRef : ''
  const parsed = parseVisualReference(layoutRef)
  if (parsed?.kind !== 'plugin' || parsed.category !== 'layouts') return undefined
  const root = normalizeVisualLayoutTree(raw.root, 'composition.layouts')
  if (!root) return undefined
  return {key: visualCompositionLayoutKey(device, target), override: Object.freeze({layoutRef: parsed.reference, root})}
}

function normalizeCompositionLayouts(value: unknown): Record<string, VisualLayoutOverride> {
  const layouts: Record<string, VisualLayoutOverride> = {}
  if (!plain(value)) return layouts
  for (const [key, raw] of Object.entries(value).slice(0, MAX_LAYOUT_ENTRIES)) {
    const entry = normalizeCompositionLayoutEntry(key, raw)
    if (entry) layouts[entry.key] = entry.override
  }
  return layouts
}

export function normalizeVisualComposition(value: unknown): VisualComposition {
  if (!plain(value) || value.version !== 1) return emptyVisualComposition()
  const params = normalizeCompositionParams(value.params)
  const paramsByScope = normalizeCompositionParamsByScope(value.paramsByScope)
  const instanceParams = normalizeVisualInstanceParamScopes(value.instanceParams)
  const optionParams = normalizeVisualOptionParams(value.optionParams)
  const rawLegacyParamOwners = normalizeVisualLegacyParamOwners(value.legacyParamOwners)
  const legacyParamOwners: Record<string, Readonly<Record<string, string>>> = {}
  for (const [scope, owners] of Object.entries(rawLegacyParamOwners)) {
    const scopedParams = paramsByScope[scope]
    const hasLegacyParam = (param: string) => hasOwn(scopedParams ?? {}, param) || (scope === 'global' && hasOwn(params, param))
    const filtered = Object.fromEntries(Object.entries(owners).filter(([param]) => hasLegacyParam(param)))
    if (Object.keys(filtered).length) legacyParamOwners[scope] = Object.freeze(filtered)
  }
  const adjustments = normalizeVisualLayoutAdjustments(value.adjustments)
  const composition: {
    version: 1
    params: Readonly<Record<string, VisualLayoutValue>>
    layouts: Readonly<Record<string, VisualLayoutOverride>>
    paramsByScope?: Readonly<Record<string, Readonly<Record<string, VisualLayoutValue>>>>
    instanceParams?: VisualInstanceParamScopes
    legacyParamOwners?: VisualLegacyParamOwners
    optionParams?: VisualOptionParamScopes
    adjustments?: VisualLayoutAdjustmentMap
  } = {
    version: 1 as const,
    params: Object.freeze(params),
    layouts: Object.freeze(normalizeCompositionLayouts(value.layouts))
  }
  if (Object.keys(paramsByScope).length) composition.paramsByScope = Object.freeze(paramsByScope)
  if (Object.keys(instanceParams).length) composition.instanceParams = instanceParams
  if (Object.keys(legacyParamOwners).length) composition.legacyParamOwners = Object.freeze(legacyParamOwners)
  if (Object.keys(optionParams).length) composition.optionParams = optionParams
  if (Object.keys(adjustments).length) composition.adjustments = Object.freeze(adjustments)
  return Object.freeze(composition)
}
