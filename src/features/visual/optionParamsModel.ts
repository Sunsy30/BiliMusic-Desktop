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

type NormalizedReferences = {readonly references: Record<string, Readonly<Record<string, VisualLayoutValue>>>; readonly total: number}
type InspectedReferences = {readonly ok: true; readonly references: NormalizedReferences['references']; readonly total: number} | {readonly ok: false; readonly reason: 'unsafe' | 'compositions' | 'options' | 'entries'}

function inspectReferences(rawReferences: unknown, remaining: number): InspectedReferences {
  if (!plain(rawReferences) || hasDangerousKey(rawReferences)) return {ok: true, references: {}, total: 0}
  if (Object.keys(rawReferences).length > VISUAL_OPTION_PARAM_MAX_COMPOSITIONS_PER_SCOPE) return {ok: false, reason: 'compositions'}
  const references: Record<string, Readonly<Record<string, VisualLayoutValue>>> = {}
  let total = 0
  for (const [rawReference, rawOptions] of Object.entries(rawReferences)) {
    const reference = normalizeReference(rawReference)
    if (!reference || !plain(rawOptions) || hasDangerousKey(rawOptions)) continue
    if (Object.keys(rawOptions).length > VISUAL_OPTION_PARAM_MAX_OPTIONS_PER_SCOPE) return {ok: false, reason: 'options'}
    const normalized = normalizeOptionEntries(rawOptions)
    if (!normalized) continue
    total += Object.keys(normalized).length
    if (total > remaining) return {ok: false, reason: 'entries'}
    references[reference] = Object.freeze(Object.fromEntries(Object.entries(normalized).sort(([left], [right]) => compareText(left, right))))
  }
  return {ok: true, references, total}
}

export type VisualOptionParamScopesInspection =
  | {readonly ok: true; readonly value: VisualOptionParamScopes}
  | {readonly ok: false; readonly reason: 'unsafe' | 'scopes' | 'compositions' | 'options' | 'entries'}

/** Inspect the complete option override table. Malformed entries are skipped
 * like normalization, while any budget overflow or unsafe top-level shape is
 * reported so import merge can reject atomically instead of losing data. */
export function inspectVisualOptionParams(value: unknown): VisualOptionParamScopesInspection {
  if (value === undefined) return {ok: true, value: Object.freeze({})}
  if (!plain(value) || hasDangerousKey(value)) return {ok: false, reason: 'unsafe'}
  if (Object.keys(value).length > VISUAL_OPTION_PARAM_MAX_SCOPES) return {ok: false, reason: 'scopes'}
  const result: Record<string, Readonly<Record<string, Readonly<Record<string, VisualLayoutValue>>>>> = {}
  let remaining = VISUAL_OPTION_PARAM_MAX_ENTRIES
  for (const [rawScope, rawReferences] of Object.entries(value)) {
    const scope = normalizeScope(rawScope)
    if (!scope) continue
    const inspected = inspectReferences(rawReferences, remaining)
    if (!inspected.ok) return inspected
    if (!Object.keys(inspected.references).length) continue
    result[scope] = Object.freeze(Object.fromEntries(Object.entries(inspected.references).sort(([left], [right]) => compareText(left, right))))
    remaining -= inspected.total
  }
  return {ok: true, value: Object.freeze(Object.fromEntries(Object.entries(result).sort(([left], [right]) => compareText(left, right))))}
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
