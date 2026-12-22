import {isPublicVisualParamKey, isPublicVisualScalar, isVisualRegionId, type VisualLayoutValue} from './layout'
import {isValidVisualDeviceKey} from './device'
import {visualLayoutReferenceKey} from './layoutAdjustments'
import {normalizeVisualTarget, parseVisualReference} from './rules'

/** Bounded per-parameter instance override table. Each scope contains entries
 * addressed by stable composition reference, target, author node-id path and
 * contribution reference; each entry stores public scalar parameters by name. */
export type VisualInstanceParamScopes = Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, VisualLayoutValue>>>>>>

/** First-seen ownership of legacy flat `params`/`paramsByScope` records, keyed
 * by the actual scope holding the old value and then by parameter name. The
 * value is the stable entry key that owned the old value when that scope was
 * locked; absent entries are never attributed. */
export type VisualLegacyParamOwners = Readonly<Record<string, Readonly<Record<string, string>>>>

export type VisualInstanceParamEntryIdentity = {
  readonly compositionRef: string
  readonly target: string
  readonly instancePath: string
  readonly contributionRef: string
}

export type VisualInstanceParamIdentity = VisualInstanceParamEntryIdentity & {
  readonly param: string
}

export const VISUAL_INSTANCE_PARAM_MAX_SCOPES = 32
export const VISUAL_INSTANCE_PARAM_MAX_INSTANCES_PER_SCOPE = 64
export const VISUAL_INSTANCE_PARAM_MAX_ENTRIES = 128
export const VISUAL_INSTANCE_PARAM_MAX_VALUES_PER_INSTANCE = 64
export const VISUAL_INSTANCE_PARAM_MAX_KEY_LENGTH = 640
export const VISUAL_INSTANCE_PARAM_MAX_PATH_LENGTH = 384
export const VISUAL_INSTANCE_PARAM_MAX_PATH_SEGMENTS = 12
export const VISUAL_LEGACY_PARAM_OWNER_MAX_ENTRIES = 64

const DANGEROUS = new Set(['__proto__', 'constructor', 'prototype'])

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

/** Stable contribution/preset/layout reference without versions, digests or
 * array positions. Plugin references keep their public namespace; built-in
 * layout references collapse to their stable surface family. */
export function normalizeVisualStableReference(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 200 || value.includes('\0')) return undefined
  const parsed = parseVisualReference(value)
  if (parsed?.kind === 'plugin') return parsed.reference
  return visualLayoutReferenceKey(value)
}

/** Author node-id path. Every present segment must be a valid stable node id;
 * unnamed nodes are skipped while the target node keeps its own id. Array
 * indices and package digests never participate. */
export function normalizeVisualInstancePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > VISUAL_INSTANCE_PARAM_MAX_PATH_LENGTH || value.includes('\0')) return undefined
  const segments = value.split('/')
  if (segments.length < 1 || segments.length > VISUAL_INSTANCE_PARAM_MAX_PATH_SEGMENTS) return undefined
  for (const segment of segments) if (!isVisualRegionId(segment)) return undefined
  return segments.join('/')
}

function normalizeInstanceTarget(value: unknown): string | undefined {
  const target = normalizeVisualTarget(value)
  if (!target || (!target.startsWith('layout:') && !target.startsWith('region:'))) return undefined
  return target
}

function parseEntryFields(value: Record<string, unknown>): VisualInstanceParamEntryIdentity | undefined {
  if (hasDangerousKey(value)) return undefined
  const compositionRef = normalizeVisualStableReference(value.compositionRef)
  const target = normalizeInstanceTarget(value.target)
  const instancePath = normalizeVisualInstancePath(value.instancePath)
  const contributionRef = normalizeVisualStableReference(value.contributionRef)
  if (!compositionRef || !target || !instancePath || !contributionRef) return undefined
  const key = `${compositionRef}|${target}|${instancePath}|${contributionRef}`
  if (key.length > VISUAL_INSTANCE_PARAM_MAX_KEY_LENGTH) return undefined
  return Object.freeze({compositionRef, target, instancePath, contributionRef})
}

export function parseVisualInstanceParamEntryKey(value: unknown): (VisualInstanceParamEntryIdentity & {readonly key: string}) | undefined {
  if (typeof value !== 'string' || !value || value.length > VISUAL_INSTANCE_PARAM_MAX_KEY_LENGTH || value.includes('\0')) return undefined
  const parts = value.split('|')
  if (parts.length !== 4) return undefined
  const [compositionRef, target, instancePath, contributionRef] = parts
  const parsed = parseEntryFields({compositionRef, target, instancePath, contributionRef})
  if (!parsed) return undefined
  return Object.freeze({...parsed, key: `${parsed.compositionRef}|${parsed.target}|${parsed.instancePath}|${parsed.contributionRef}`})
}

export function normalizeVisualInstanceParamEntryIdentity(value: unknown): VisualInstanceParamEntryIdentity | undefined {
  if (!plain(value)) return undefined
  return parseEntryFields(value)
}

export function visualInstanceParamEntryKey(value: unknown): string | undefined {
  const parsed = normalizeVisualInstanceParamEntryIdentity(value)
  if (!parsed) return undefined
  return `${parsed.compositionRef}|${parsed.target}|${parsed.instancePath}|${parsed.contributionRef}`
}

export function normalizeVisualInstanceParamIdentity(value: unknown): VisualInstanceParamIdentity | undefined {
  if (!plain(value)) return undefined
  const entry = parseEntryFields(value)
  if (!entry) return undefined
  const param = value.param
  if (!isPublicVisualParamKey(param)) return undefined
  return Object.freeze({...entry, param})
}

export function visualInstanceParamIdentityKey(value: unknown): string | undefined {
  const normalized = normalizeVisualInstanceParamIdentity(value)
  if (!normalized) return undefined
  const entryKey = visualInstanceParamEntryKey(normalized)
  if (!entryKey) return undefined
  return `${entryKey}|${normalized.param}`
}

export function parseVisualInstanceParamIdentityKey(value: unknown): VisualInstanceParamIdentity | undefined {
  if (typeof value !== 'string' || !value || value.length > VISUAL_INSTANCE_PARAM_MAX_KEY_LENGTH + 65 || value.includes('\0')) return undefined
  const parts = value.split('|')
  if (parts.length !== 5) return undefined
  const [compositionRef, target, instancePath, contributionRef, param] = parts
  return normalizeVisualInstanceParamIdentity({compositionRef, target, instancePath, contributionRef, param})
}

function normalizeScope(rawScope: string): string | undefined {
  if (!rawScope || rawScope.length > 64 || rawScope.includes('\0') || DANGEROUS.has(rawScope)) return undefined
  const scope = rawScope === 'floating' ? 'desktop@floating' : rawScope
  return isValidVisualDeviceKey(scope) ? scope : undefined
}

export type VisualInstanceParamScopesInspection = {readonly ok: true; readonly value: VisualInstanceParamScopes} | {readonly ok: false; readonly reason: 'unsafe' | 'scopes' | 'values-per-instance' | 'instances-per-scope' | 'entries'}

/** Inspect a complete override table. Invalid entries, dangerous keys and
 * incomplete paths are dropped; a table that exceeds any bound is reported as
 * a failure so import merge can reject it instead of silently truncating it. */
// eslint-disable-next-line sonarjs/cognitive-complexity -- One bounded validator keeps scope, entry and scalar limits consistent.
export function inspectVisualInstanceParamScopes(value: unknown): VisualInstanceParamScopesInspection {
  if (value === undefined) return {ok: true, value: Object.freeze({})}
  if (!plain(value) || hasDangerousKey(value)) return {ok: false, reason: 'unsafe'}
  if (Object.keys(value).length > VISUAL_INSTANCE_PARAM_MAX_SCOPES) return {ok: false, reason: 'scopes'}
  const perScope = new Map<string, Map<string, Readonly<Record<string, VisualLayoutValue>>>>()
  for (const [rawScope, rawInstances] of Object.entries(value)) {
    const scope = normalizeScope(rawScope)
    if (!scope) continue
    if (!plain(rawInstances) || hasDangerousKey(rawInstances)) continue
    let scopeEntries = perScope.get(scope)
    for (const [rawKey, rawParams] of Object.entries(rawInstances)) {
      if (DANGEROUS.has(rawKey)) continue
      const parsedKey = parseVisualInstanceParamEntryKey(rawKey)
      if (!parsedKey) continue
      if (!plain(rawParams) || hasDangerousKey(rawParams)) continue
      const rawValues = Object.entries(rawParams)
      if (rawValues.length > VISUAL_INSTANCE_PARAM_MAX_VALUES_PER_INSTANCE) return {ok: false, reason: 'values-per-instance'}
      const params: Record<string, VisualLayoutValue> = {}
      for (const [key, entry] of rawValues) {
        if (DANGEROUS.has(key)) continue
        if (isPublicVisualParamKey(key) && isPublicVisualScalar(entry)) params[key] = entry
      }
      if (!Object.keys(params).length) continue
      scopeEntries ??= new Map()
      perScope.set(scope, scopeEntries)
      const frozen = Object.freeze(Object.fromEntries(Object.entries(params).sort(([left], [right]) => compareText(left, right))))
      const current = scopeEntries.get(parsedKey.key)
      if (current) {
        const merged: Record<string, VisualLayoutValue> = {...current, ...frozen}
        if (Object.keys(merged).length > VISUAL_INSTANCE_PARAM_MAX_VALUES_PER_INSTANCE) return {ok: false, reason: 'values-per-instance'}
        scopeEntries.set(parsedKey.key, Object.freeze(merged))
      } else {
        scopeEntries.set(parsedKey.key, frozen)
      }
    }
  }
  let totalInstances = 0
  for (const entries of perScope.values()) {
    if (entries.size > VISUAL_INSTANCE_PARAM_MAX_INSTANCES_PER_SCOPE) return {ok: false, reason: 'instances-per-scope'}
    totalInstances += entries.size
  }
  if (totalInstances > VISUAL_INSTANCE_PARAM_MAX_ENTRIES) return {ok: false, reason: 'entries'}
  const result: Record<string, Readonly<Record<string, Readonly<Record<string, VisualLayoutValue>>>>> = {}
  for (const scope of [...perScope.keys()].sort(compareText)) {
    const entries = perScope.get(scope)!
    const sortedEntries = [...entries.keys()].sort(compareText).map(key => [key, entries.get(key)!] as const)
    result[scope] = Object.freeze(Object.fromEntries(sortedEntries))
  }
  return {ok: true, value: Object.freeze(result)}
}

/** Normalize a complete override table. Invalid entries, dangerous keys and
 * incomplete paths are dropped; a table that exceeds any bound is rejected as
 * a whole so partially understood data is never silently accepted. */
export function normalizeVisualInstanceParamScopes(value: unknown): VisualInstanceParamScopes {
  const inspected = inspectVisualInstanceParamScopes(value)
  return inspected.ok ? inspected.value : {}
}

function withinLegacyOwnerEntryBudget(rawScopes: readonly (readonly [string, unknown])[]): boolean {
  let rawTotal = 0
  for (const [, rawEntries] of rawScopes) {
    if (!plain(rawEntries)) continue
    rawTotal += Object.keys(rawEntries).length
    if (rawTotal > VISUAL_LEGACY_PARAM_OWNER_MAX_ENTRIES) return false
  }
  return true
}

function parseLegacyOwnerEntries(rawEntries: Record<string, unknown>, existing?: Record<string, string>): Record<string, string> | undefined {
  let entries = existing
  for (const [param, owner] of Object.entries(rawEntries)) {
    if (!isPublicVisualParamKey(param) || typeof owner !== 'string') continue
    const parsed = parseVisualInstanceParamEntryKey(owner)
    if (!parsed) continue
    if (!entries) entries = {}
    entries[param] = parsed.key
  }
  return entries
}

function addLegacyScopeOwners(perScope: Map<string, Record<string, string>>, rawScope: string, rawEntries: unknown): void {
  if (DANGEROUS.has(rawScope) || !plain(rawEntries) || hasDangerousKey(rawEntries)) return
  const scope = normalizeScope(rawScope)
  if (!scope) return
  const entries = parseLegacyOwnerEntries(rawEntries, perScope.get(scope))
  if (entries) perScope.set(scope, entries)
}

function freezeLegacyOwnerScopes(perScope: ReadonlyMap<string, Record<string, string>>): VisualLegacyParamOwners {
  const result: Record<string, Readonly<Record<string, string>>> = {}
  for (const scope of [...perScope.keys()].sort(compareText)) {
    const entries = perScope.get(scope)!
    result[scope] = Object.freeze(Object.fromEntries(Object.entries(entries).sort(([left], [right]) => compareText(left, right))))
  }
  return Object.freeze(result)
}

export type VisualLegacyParamOwnersInspection = {readonly ok: true; readonly value: VisualLegacyParamOwners} | {readonly ok: false; readonly reason: 'unsafe' | 'scopes' | 'entries'}

/** Inspect the lock table that freezes which instance owned an old flat
 * parameter record before the first composition switch. Existing locks are
 * validated byte-for-byte; malformed or over-budget tables are reported as a
 * failure so import merge can reject them instead of silently dropping locks. */
export function inspectVisualLegacyParamOwners(value: unknown): VisualLegacyParamOwnersInspection {
  if (value === undefined) return {ok: true, value: Object.freeze({})}
  if (!plain(value) || hasDangerousKey(value)) return {ok: false, reason: 'unsafe'}
  const rawScopes = Object.entries(value)
  if (rawScopes.length > VISUAL_INSTANCE_PARAM_MAX_SCOPES) return {ok: false, reason: 'scopes'}
  if (!withinLegacyOwnerEntryBudget(rawScopes)) return {ok: false, reason: 'entries'}
  const perScope = new Map<string, Record<string, string>>()
  for (const [rawScope, rawEntries] of rawScopes) addLegacyScopeOwners(perScope, rawScope, rawEntries)
  return {ok: true, value: freezeLegacyOwnerScopes(perScope)}
}

/** Normalize the lock table that freezes which instance owned an old flat
 * parameter record before the first composition switch. Existing locks are
 * validated byte-for-byte; malformed or over-budget tables are rejected as a
 * whole so ownership is never guessed from partial input. */
export function normalizeVisualLegacyParamOwners(value: unknown): VisualLegacyParamOwners {
  const inspected = inspectVisualLegacyParamOwners(value)
  return inspected.ok ? inspected.value : {}
}

/** Count raw scalar values across all scopes for import diagnostics. It is
 * deliberately tolerant so malformed documents can be compared non-destructively. */
export function countVisualInstanceParamValues(value: unknown): number {
  if (!plain(value)) return 0
  let count = 0
  for (const instances of Object.values(value)) {
    if (!plain(instances)) continue
    for (const params of Object.values(instances)) {
      if (!plain(params)) continue
      count += Object.keys(params).length
    }
  }
  return count
}
