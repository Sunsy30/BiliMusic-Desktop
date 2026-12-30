import {isPublicVisualParamKey, isPublicVisualScalar, normalizeVisualLayoutTree, type VisualLayoutOverride, type VisualLayoutValue} from './layout'
import {isValidVisualDeviceKey} from './device'
import {normalizeVisualLayoutAdjustments, type VisualLayoutAdjustmentMap} from './layoutAdjustments'
import {normalizeVisualTarget, parseVisualReference} from './rules'
import {normalizeVisualInstanceParamScopes, normalizeVisualLegacyParamOwners, type VisualInstanceParamScopes, type VisualLegacyParamOwners} from './instanceParamsModel'
import {normalizeVisualOptionParams, type VisualOptionParamScopes} from './optionParamsModel'
import {normalizeVisualButtonBindings, type VisualButtonBindingScopes} from './buttonBindingsModel'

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
  /** Optional bounded sparse button-binding overrides per scope, composition,
   * surface, layout and position. Zero overrides omit this field completely. */
  readonly buttonBindings?: VisualButtonBindingScopes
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

type Inspected<T> = {readonly ok: true; readonly value: T} | {readonly ok: false}

function parseCompositionParams(value: unknown, strict: boolean): Inspected<Record<string, VisualLayoutValue>> {
  if (!plain(value)) return {ok: true, value: {}}
  const entries = Object.entries(value)
  if (entries.length > 64) return strict ? {ok: false} : {ok: true, value: {}}
  const params: Record<string, VisualLayoutValue> = {}
  for (const [key, entry] of entries) {
    if (isPublicVisualParamKey(key) && isPublicVisualScalar(entry)) params[key] = entry
  }
  return {ok: true, value: params}
}

export function inspectCompositionParams(value: unknown): Inspected<Record<string, VisualLayoutValue>> {
  return parseCompositionParams(value, true)
}

export function normalizeCompositionParams(value: unknown): Record<string, VisualLayoutValue> {
  const inspected = parseCompositionParams(value, false)
  return inspected.ok ? inspected.value : {}
}

function mergeScopedParams(existing: Record<string, VisualLayoutValue>, incoming: Readonly<Record<string, VisualLayoutValue>>, strict: boolean): Record<string, VisualLayoutValue> | undefined {
  const combined: Record<string, VisualLayoutValue> = {...existing, ...incoming}
  if (Object.keys(combined).length <= 64) return combined
  return strict ? undefined : Object.fromEntries(Object.entries(combined).slice(0, 64))
}

function addScopedParamsEntry(mergedScopes: Record<string, Record<string, VisualLayoutValue>>, scope: string, incoming: Readonly<Record<string, VisualLayoutValue>>, strict: boolean): boolean {
  if (!hasOwn(mergedScopes, scope)) {
    if (Object.keys(mergedScopes).length >= 64) return !strict
    mergedScopes[scope] = {...incoming}
    return true
  }
  const merged = mergeScopedParams(mergedScopes[scope], incoming, strict)
  if (!merged) return false
  mergedScopes[scope] = merged
  return true
}

function parseCompositionParamsByScope(value: unknown, strict: boolean): Inspected<Record<string, Readonly<Record<string, VisualLayoutValue>>>> {
  if (!plain(value)) return {ok: true, value: {}}
  const mergedScopes: Record<string, Record<string, VisualLayoutValue>> = {}
  for (const [rawScope, rawParams] of Object.entries(value)) {
    if (DANGEROUS.has(rawScope)) continue
    const scope = rawScope === 'floating' ? 'desktop@floating' : rawScope
    if (!isValidVisualDeviceKey(scope)) continue
    const params = parseCompositionParams(rawParams, strict)
    if (!params.ok) return {ok: false}
    if (!Object.keys(params.value).length) continue
    if (!addScopedParamsEntry(mergedScopes, scope, params.value, strict)) return {ok: false}
  }
  const result: Record<string, Readonly<Record<string, VisualLayoutValue>>> = {}
  for (const [scope, params] of Object.entries(mergedScopes)) result[scope] = Object.freeze(params)
  return {ok: true, value: result}
}

export function inspectCompositionParamsByScope(value: unknown): Inspected<Record<string, Readonly<Record<string, VisualLayoutValue>>>> {
  return parseCompositionParamsByScope(value, true)
}

function normalizeCompositionParamsByScope(value: unknown): Record<string, Readonly<Record<string, VisualLayoutValue>>> {
  const inspected = parseCompositionParamsByScope(value, false)
  return inspected.ok ? inspected.value : {}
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

function parseCompositionLayouts(value: unknown, strict: boolean): Inspected<Record<string, VisualLayoutOverride>> {
  if (!plain(value)) return {ok: true, value: {}}
  const rawEntries = Object.entries(value)
  if (rawEntries.length > MAX_LAYOUT_ENTRIES && strict) return {ok: false}
  const layouts: Record<string, VisualLayoutOverride> = {}
  for (const [key, raw] of rawEntries.slice(0, MAX_LAYOUT_ENTRIES)) {
    const entry = normalizeCompositionLayoutEntry(key, raw)
    if (entry) layouts[entry.key] = entry.override
  }
  return {ok: true, value: layouts}
}

export function inspectCompositionLayouts(value: unknown): Inspected<Record<string, VisualLayoutOverride>> {
  return parseCompositionLayouts(value, true)
}

function normalizeCompositionLayouts(value: unknown): Record<string, VisualLayoutOverride> {
  const inspected = parseCompositionLayouts(value, false)
  return inspected.ok ? inspected.value : {}
}

export function normalizeVisualComposition(value: unknown): VisualComposition {
  if (!plain(value) || value.version !== 1) return emptyVisualComposition()
  const params = normalizeCompositionParams(value.params)
  const paramsByScope = normalizeCompositionParamsByScope(value.paramsByScope)
  const instanceParams = normalizeVisualInstanceParamScopes(value.instanceParams)
  const optionParams = normalizeVisualOptionParams(value.optionParams)
  const buttonBindings = normalizeVisualButtonBindings(value.buttonBindings)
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
    buttonBindings?: VisualButtonBindingScopes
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
  if (Object.keys(buttonBindings).length) composition.buttonBindings = buttonBindings
  if (Object.keys(adjustments).length) composition.adjustments = Object.freeze(adjustments)
  return Object.freeze(composition)
}
