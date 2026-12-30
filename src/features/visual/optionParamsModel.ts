import {isPublicVisualParamKey, isPublicVisualScalar, type VisualLayoutValue} from './layout'
import {isValidVisualDeviceKey} from './device'
import {normalizeVisualStableReference} from './instanceParamsModel'

/** Bounded per-option user override table. Each scope stores values by stable
 * preset/composition reference and public option id; declarations and bindings
 * stay in the preset document, and switching presets never shares overrides
 * between same-named options. `*` is reserved for explicit unscoped callers. */
export type VisualOptionParamScopes = Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, VisualLayoutValue>>>>>>

export const VISUAL_OPTION_PARAM_MAX_SCOPES = 32
export const VISUAL_OPTION_PARAM_MAX_COMPOSITIONS_PER_SCOPE = 32
export const VISUAL_OPTION_PARAM_MAX_OPTIONS_PER_SCOPE = 64
export const VISUAL_OPTION_PARAM_MAX_ENTRIES = 128

const DANGEROUS = new Set(['__proto__', 'constructor', 'prototype'])
export const VISUAL_OPTION_PARAM_WILDCARD_REF = '*'

function compareText(left: string, right: string) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function plain(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

function hasDangerousKey(value: Record<string, unknown>): boolean {
  return Object.keys(value).some(key => DANGEROUS.has(key))
}

function normalizeScope(rawScope: string): string | undefined {
  if (!rawScope || rawScope.length > 64 || rawScope.includes('\0') || DANGEROUS.has(rawScope)) return undefined
  const scope = rawScope === 'floating' ? 'desktop@floating' : rawScope
  return isValidVisualDeviceKey(scope) ? scope : undefined
}

function normalizeReference(value: unknown): string | undefined {
  if (value === VISUAL_OPTION_PARAM_WILDCARD_REF) return VISUAL_OPTION_PARAM_WILDCARD_REF
  return normalizeVisualStableReference(value)
}

function normalizeOptionEntries(rawOptions: Record<string, unknown>): Record<string, VisualLayoutValue> | undefined {
  const normalized: Record<string, VisualLayoutValue> = {}
  for (const [option, candidate] of Object.entries(rawOptions)) {
    if (isPublicVisualParamKey(option) && isPublicVisualScalar(candidate)) normalized[option] = candidate
  }
  return Object.keys(normalized).length ? normalized : undefined
}

type ScopeReferenceMap = Map<string, Record<string, VisualLayoutValue>>

function mergeScopeReferences(target: ScopeReferenceMap, rawReferences: unknown): 'ok' | 'options' {
  if (!plain(rawReferences) || hasDangerousKey(rawReferences)) return 'ok'
  for (const [rawReference, rawOptions] of Object.entries(rawReferences)) {
    const reference = normalizeReference(rawReference)
    if (!reference || !plain(rawOptions) || hasDangerousKey(rawOptions)) continue
    if (Object.keys(rawOptions).length > VISUAL_OPTION_PARAM_MAX_OPTIONS_PER_SCOPE) return 'options'
    const normalized = normalizeOptionEntries(rawOptions)
    if (!normalized) continue
    const existing = target.get(reference)
    if (!existing) {
      target.set(reference, normalized)
      continue
    }
    const merged: Record<string, VisualLayoutValue> = {...existing, ...normalized}
    if (Object.keys(merged).length > VISUAL_OPTION_PARAM_MAX_OPTIONS_PER_SCOPE) return 'options'
    target.set(reference, merged)
  }
  return 'ok'
}

function freezeOptionScopes(perScope: ReadonlyMap<string, ScopeReferenceMap>): VisualOptionParamScopes {
  const result: Record<string, Readonly<Record<string, Readonly<Record<string, VisualLayoutValue>>>>> = {}
  for (const scope of [...perScope.keys()].sort(compareText)) {
    const refs = perScope.get(scope)!
    const frozenRefs: Record<string, Readonly<Record<string, VisualLayoutValue>>> = {}
    for (const reference of [...refs.keys()].sort(compareText)) {
      const options = refs.get(reference)!
      frozenRefs[reference] = Object.freeze(Object.fromEntries(Object.entries(options).sort(([left], [right]) => compareText(left, right))))
    }
    result[scope] = Object.freeze(frozenRefs)
  }
  return Object.freeze(result)
}

function checkOptionScopeBudgets(perScope: ReadonlyMap<string, ScopeReferenceMap>): 'ok' | 'scopes' | 'compositions' | 'entries' {
  if (perScope.size > VISUAL_OPTION_PARAM_MAX_SCOPES) return 'scopes'
  let totalEntries = 0
  for (const refs of perScope.values()) {
    if (refs.size > VISUAL_OPTION_PARAM_MAX_COMPOSITIONS_PER_SCOPE) return 'compositions'
    for (const options of refs.values()) totalEntries += Object.keys(options).length
  }
  return totalEntries > VISUAL_OPTION_PARAM_MAX_ENTRIES ? 'entries' : 'ok'
}

export type VisualOptionParamScopesInspection = {readonly ok: true; readonly value: VisualOptionParamScopes} | {readonly ok: false; readonly reason: 'unsafe' | 'scopes' | 'compositions' | 'options' | 'entries'}

/** Inspect the complete option override table. Malformed entries are skipped
 * like normalization, while any budget overflow or unsafe top-level shape is
 * reported so import merge can reject atomically instead of losing data. */
export function inspectVisualOptionParams(value: unknown): VisualOptionParamScopesInspection {
  if (value === undefined) return {ok: true, value: Object.freeze({})}
  if (!plain(value) || hasDangerousKey(value)) return {ok: false, reason: 'unsafe'}
  const perScope = new Map<string, ScopeReferenceMap>()
  for (const [rawScope, rawReferences] of Object.entries(value)) {
    const scope = normalizeScope(rawScope)
    if (!scope) continue
    const bucket = perScope.get(scope) ?? new Map<string, Record<string, VisualLayoutValue>>()
    const status = mergeScopeReferences(bucket, rawReferences)
    if (status !== 'ok') return {ok: false, reason: status}
    if (bucket.size) perScope.set(scope, bucket)
  }
  const budgetStatus = checkOptionScopeBudgets(perScope)
  if (budgetStatus !== 'ok') return {ok: false, reason: budgetStatus}
  return {ok: true, value: freezeOptionScopes(perScope)}
}

/** Normalize the option override table. Dangerous keys, unknown references,
 * non-public option ids, invalid scalars and over-budget tables are rejected. */
export function normalizeVisualOptionParams(value: unknown): VisualOptionParamScopes {
  const inspected = inspectVisualOptionParams(value)
  return inspected.ok ? inspected.value : {}
}

/** Count raw scalar option values for non-destructive import diagnostics. */
export function countVisualOptionParamValues(value: unknown): number {
  if (!plain(value)) return 0
  let count = 0
  for (const scoped of Object.values(value)) {
    if (!plain(scoped)) continue
    for (const references of Object.values(scoped)) {
      if (!plain(references)) continue
      count += Object.keys(references).length
    }
  }
  return count
}
