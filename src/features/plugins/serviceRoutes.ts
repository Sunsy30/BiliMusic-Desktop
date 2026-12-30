import routes from '../../services/applicationServiceRoutes.json'
import {failure} from './context'

export type MusicRecordFields = {
  lists: string[]
  id?: string[]
  title: string[]
  artists: string[]
  album: string[]
  cover: string[]
  durationMs: string[]
  historical?: boolean
}

export type ParameterRule = {type: 'uint'; min: number; max: number} | {type: 'enum'; values: string[]} | {type: 'text'; max: number} | {type: 'neteaseSongIds'}

export type DeclarativeParameterRule = Exclude<ParameterRule, {type: 'neteaseSongIds'}>

export type RemoteRoute = {
  kind: 'public' | 'account'
  origin?: string
  path?: string
  signedQuery?: boolean
  parameters?: Record<string, string>
  pageParameters?: string[]
  paramParameters?: Record<string, ParameterRule>
  pathParameters?: Record<string, ParameterRule>
  accountParameters?: Record<string, 'providerUid'>
  fields?: string[]
}

export type DeclarativeServiceRoute = {
  id: string
  label: string
  provider: string
  kind: 'public'
  origin: string
  path: string
  parameters?: Record<string, string>
  pageParameters?: string[]
  paramParameters?: Record<string, DeclarativeParameterRule>
  pathParameters?: Record<string, DeclarativeParameterRule>
  fields: string[]
  musicRecords?: MusicRecordFields
}

export type BuiltinRoute = {
  label: string
  provider: string
  musicRecords?: MusicRecordFields
} & (
  | RemoteRoute
  | {
      kind: 'local'
      command: string
      selectionKey: string
      identity: {credential: string; accountArg: string}
      request: string[]
      response: ReadProjection
    }
)

type ReadProjection = Record<string, [string, number?] | {rows: string; fields: ReadProjection}>

const builtinApplicationRoutes = new Map<string, BuiltinRoute>(Object.entries(routes) as [string, BuiltinRoute][])
const RESERVED_HOST_PROVIDERS = new Set(['bilibili', 'netease'])
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const ALLOWED_DECLARATIVE_KEYS = new Set(['id', 'label', 'provider', 'kind', 'origin', 'path', 'parameters', 'pageParameters', 'paramParameters', 'pathParameters', 'fields', 'musicRecords'])
const ALLOWED_MUSIC_RECORD_KEYS = new Set(['lists', 'id', 'title', 'artists', 'album', 'cover', 'durationMs', 'historical'])
const MAX_DECLARATIVE_ROUTES = 40
const MAX_ROUTE_ID_LEN = 96
const MAX_ROUTE_PATH_LEN = 200
const MAX_ROUTE_FIELDS = 128
const MAX_STATIC_PARAMS = 24
const MAX_PAGE_PARAMS = 4
const MAX_TYPED_PARAMS = 16
const MAX_MUSIC_FIELD_SELECTORS = 8
const CONTROL_CHARS = /\p{Cc}/u

function own(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return (proto === Object.prototype || proto === null) && Object.keys(value).every(key => !FORBIDDEN_KEYS.has(key))
}

function isUniqueStrings(values: readonly string[]): boolean {
  return new Set(values).size === values.length
}

function validProviderId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value)
}

function validOperationId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value)
}

function validParamName(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z]\w{0,63}$/.test(value) && !FORBIDDEN_KEYS.has(value)
}

function validFieldPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value.length || value.length > 128) return false
  const segments = value.split('.')
  return segments.length >= 1 && segments.length <= 8 && segments.every(segment => /^[A-Za-z]\w{0,63}$/.test(segment) && !FORBIDDEN_KEYS.has(segment))
}

function validFieldList(value: unknown, max: number): value is string[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= max && value.every(validFieldPath) && isUniqueStrings(value)
}

function validHttpsOrigin(origin: unknown): origin is string {
  if (typeof origin !== 'string' || origin.length > 400 || !origin.startsWith('https://') || origin.includes('\\')) return false
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  const host = parsed.hostname.toLowerCase()
  return !(parsed.origin !== origin || parsed.username || parsed.password || parsed.hash || !host.includes('.') || host.endsWith('.') || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || /^[\d.]+$/.test(host) || host.includes(':'))
}

function validateUintRule(raw: Record<string, unknown>): DeclarativeParameterRule | null {
  if (Object.keys(raw).length !== 3 || !own(raw, 'min') || !own(raw, 'max')) return null
  const {min, max} = raw
  if (typeof min !== 'number' || typeof max !== 'number' || !Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 0 || min > max) return null
  return {type: 'uint', min, max}
}

function validateEnumRule(raw: Record<string, unknown>): DeclarativeParameterRule | null {
  if (Object.keys(raw).length !== 2 || !own(raw, 'values') || !Array.isArray(raw.values)) return null
  if (raw.values.length < 1 || raw.values.length > 32) return null
  const validItem = (item: unknown): item is string => typeof item === 'string' && item.length >= 1 && Array.from(item).length <= 64 && !CONTROL_CHARS.test(item)
  if (!raw.values.every(validItem) || !isUniqueStrings(raw.values)) return null
  return {type: 'enum', values: [...raw.values]}
}

function validateTextRule(raw: Record<string, unknown>): DeclarativeParameterRule | null {
  if (Object.keys(raw).length !== 2 || !own(raw, 'max')) return null
  const {max} = raw
  if (typeof max !== 'number' || !Number.isSafeInteger(max) || max < 1 || max > 256) return null
  return {type: 'text', max}
}

function validateParameterRule(raw: unknown): DeclarativeParameterRule | null {
  if (!isPlainRecord(raw) || typeof raw.type !== 'string') return null
  if (raw.type === 'uint') return validateUintRule(raw)
  if (raw.type === 'enum') return validateEnumRule(raw)
  if (raw.type === 'text') return validateTextRule(raw)
  return null
}

function validateMusicRecordFields(raw: unknown): MusicRecordFields | null {
  if (!isPlainRecord(raw)) return null
  if (!Object.keys(raw).every(key => ALLOWED_MUSIC_RECORD_KEYS.has(key))) return null
  if (
    !validFieldList(raw.lists, MAX_MUSIC_FIELD_SELECTORS) ||
    !validFieldList(raw.title, MAX_MUSIC_FIELD_SELECTORS) ||
    !validFieldList(raw.artists, MAX_MUSIC_FIELD_SELECTORS) ||
    !validFieldList(raw.album, MAX_MUSIC_FIELD_SELECTORS) ||
    !validFieldList(raw.cover, MAX_MUSIC_FIELD_SELECTORS) ||
    !validFieldList(raw.durationMs, MAX_MUSIC_FIELD_SELECTORS)
  ) {
    return null
  }
  if (raw.id !== undefined && !validFieldList(raw.id, MAX_MUSIC_FIELD_SELECTORS)) return null
  if (raw.historical !== undefined && typeof raw.historical !== 'boolean') return null
  return {
    lists: [...raw.lists],
    ...(raw.id ? {id: [...raw.id]} : {}),
    title: [...raw.title],
    artists: [...raw.artists],
    album: [...raw.album],
    cover: [...raw.cover],
    durationMs: [...raw.durationMs],
    ...(raw.historical !== undefined ? {historical: raw.historical} : {})
  }
}

function parseRuleMap(raw: unknown, forbidden: readonly Record<string, unknown>[]): Record<string, DeclarativeParameterRule> | null {
  if (raw === undefined) return {}
  if (!isPlainRecord(raw)) return null
  const entries = Object.entries(raw)
  if (entries.length > MAX_TYPED_PARAMS) return null
  const result: Record<string, DeclarativeParameterRule> = {}
  for (const [key, value] of entries) {
    if (!validParamName(key) || forbidden.some(map => own(map, key))) return null
    const rule = validateParameterRule(value)
    if (!rule) return null
    result[key] = rule
  }
  return result
}

function validateRoutePathTemplate(path: unknown, pathParameters: Record<string, DeclarativeParameterRule>): path is string {
  if (typeof path !== 'string' || !path.startsWith('/') || path.length < 2 || path.length > MAX_ROUTE_PATH_LEN || path.includes('://')) {
    return false
  }
  if (/[?#\\%\s]/.test(path) || CONTROL_CHARS.test(path)) return false
  const placeholders = new Set<string>()
  for (const segment of path.slice(1).split('/')) {
    if (segment.startsWith('{') && segment.endsWith('}')) {
      const name = segment.slice(1, -1)
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(name) || FORBIDDEN_KEYS.has(name) || placeholders.has(name) || !own(pathParameters, name)) {
        return false
      }
      placeholders.add(name)
    } else if (!segment || segment === '.' || segment === '..' || !/^[A-Za-z0-9._-]+$/.test(segment)) {
      return false
    }
  }
  return placeholders.size === Object.keys(pathParameters).length
}

function parseStaticParameters(raw: unknown, forbidden: readonly Record<string, unknown>[]): Record<string, string> | null {
  if (raw === undefined) return {}
  if (!isPlainRecord(raw)) return null
  const entries = Object.entries(raw)
  if (entries.length > MAX_STATIC_PARAMS) return null
  const result: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (!validParamName(key) || typeof value !== 'string' || Array.from(value).length > 128 || CONTROL_CHARS.test(value)) return null
    if (forbidden.some(map => own(map, key))) return null
    result[key] = value
  }
  return result
}

function parsePageParameters(raw: unknown, forbidden: readonly Record<string, unknown>[]): string[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > MAX_PAGE_PARAMS) return null
  const result: string[] = []
  for (const key of raw) {
    if (!validParamName(key) || forbidden.some(map => own(map, key))) return null
    result.push(key)
  }
  return isUniqueStrings(result) ? result : null
}

function validRouteHeader(raw: Record<string, unknown>): {id: string; label: string; provider: string; kind: 'public'; origin: string} | null {
  if (!Object.keys(raw).every(key => ALLOWED_DECLARATIVE_KEYS.has(key)) || !validProviderId(raw.provider)) return null
  if (RESERVED_HOST_PROVIDERS.has(raw.provider)) return null
  if (typeof raw.id !== 'string' || raw.id.length > MAX_ROUTE_ID_LEN || builtinApplicationRoutes.has(raw.id)) return null
  const dot = raw.id.indexOf('.')
  if (dot <= 0 || raw.id.slice(0, dot) !== raw.provider || !validOperationId(raw.id.slice(dot + 1))) return null
  if (typeof raw.label !== 'string' || !raw.label.trim() || Array.from(raw.label).length > 120 || CONTROL_CHARS.test(raw.label)) return null
  if (raw.kind !== 'public' || !validHttpsOrigin(raw.origin)) return null
  return {id: raw.id, label: raw.label, provider: raw.provider, kind: 'public', origin: raw.origin}
}

type RouteSections = Omit<DeclarativeServiceRoute, 'id' | 'label' | 'provider' | 'kind' | 'origin' | 'fields'>

function buildRouteSections(path: string, parameters: Record<string, string>, pageParameters: string[], paramParameters: Record<string, DeclarativeParameterRule>, pathParameters: Record<string, DeclarativeParameterRule>, musicRecords: MusicRecordFields | undefined): RouteSections {
  return {
    path,
    ...(Object.keys(parameters).length ? {parameters} : {}),
    ...(pageParameters.length ? {pageParameters} : {}),
    ...(Object.keys(paramParameters).length ? {paramParameters} : {}),
    ...(Object.keys(pathParameters).length ? {pathParameters} : {}),
    ...(musicRecords ? {musicRecords} : {})
  }
}

function parseRouteSections(raw: Record<string, unknown>): RouteSections | null {
  const pathParameters = parseRuleMap(raw.pathParameters, [])
  if (!pathParameters || !validateRoutePathTemplate(raw.path, pathParameters)) return null
  const paramParameters = parseRuleMap(raw.paramParameters, [pathParameters])
  if (!paramParameters) return null
  const parameters = parseStaticParameters(raw.parameters, [pathParameters])
  const pageParameters = parsePageParameters(raw.pageParameters, [paramParameters, pathParameters])
  if (!parameters || !pageParameters) return null
  const musicRecords = raw.musicRecords === undefined ? undefined : validateMusicRecordFields(raw.musicRecords)
  if (raw.musicRecords !== undefined && !musicRecords) return null
  return buildRouteSections(raw.path, parameters, pageParameters, paramParameters, pathParameters, musicRecords ?? undefined)
}

/**
 * Validates a single declarative plugin service route against the closed host
 * schema (unauthenticated `kind: "public"` only, non-reserved provider, no
 * collision with built-in host routes, public HTTPS origin, host-checked path
 * templates, closed parameter rules, and leaf-only field projection).
 * Returns `null` on any violation.
 */
export function validateDeclarativeServiceRoute(raw: unknown): DeclarativeServiceRoute | null {
  if (!isPlainRecord(raw)) return null
  const header = validRouteHeader(raw)
  if (!header || !validFieldList(raw.fields, MAX_ROUTE_FIELDS)) return null
  const sections = parseRouteSections(raw)
  if (!sections) return null
  return {...header, ...sections, fields: [...raw.fields]}
}

function toBuiltinRoute(route: DeclarativeServiceRoute): BuiltinRoute {
  return {
    label: route.label,
    provider: route.provider,
    kind: 'public',
    origin: route.origin,
    path: route.path,
    ...(route.parameters ? {parameters: route.parameters} : {}),
    ...(route.pageParameters ? {pageParameters: route.pageParameters} : {}),
    ...(route.paramParameters ? {paramParameters: route.paramParameters} : {}),
    ...(route.pathParameters ? {pathParameters: route.pathParameters} : {}),
    fields: route.fields,
    ...(route.musicRecords ? {musicRecords: route.musicRecords} : {})
  }
}

/**
 * Extracts and validates `contributes.serviceRoutes` from a plugin manifest.
 * If any declared route in the manifest is invalid or duplicated, the entire
 * `serviceRoutes` block is rejected (returns an empty Map) to match package
 * installation atomicity.
 */
export function extractPluginServiceRoutes(manifest: unknown): Map<string, BuiltinRoute> {
  if (!isPlainRecord(manifest) || !isPlainRecord(manifest.contributes)) return new Map()
  const raw = manifest.contributes.serviceRoutes
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_DECLARATIVE_ROUTES) return new Map()
  const extracted = new Map<string, BuiltinRoute>()
  for (const item of raw) {
    const validated = validateDeclarativeServiceRoute(item)
    if (!validated || extracted.has(validated.id)) return new Map()
    extracted.set(validated.id, toBuiltinRoute(validated))
  }
  return extracted
}

/**
 * Host service-route registry.
 *
 * Security invariants:
 * 1. Built-in host routes (`applicationServiceRoutes.json`) are immutable and
 *    ALWAYS take precedence; plugins can never override built-in routes or
 *    mutate the global `Map` view.
 * 2. Plugin-declared `contributes.serviceRoutes` are strictly caller-scoped:
 *    `resolve(routeId, callerPluginId)` returns ONLY built-in host routes or
 *    validated public routes declared by `callerPluginId` itself, preventing
 *    cross-plugin route hijacking and permission-label spoofing.
 */
class ApplicationRouteRegistry extends Map<string, BuiltinRoute> {
  private readonly pluginRoutes = new Map<string, Map<string, BuiltinRoute>>()

  constructor() {
    super(builtinApplicationRoutes)
  }

  syncPlugins(extensions: readonly {manifest: {id: string; contributes?: Record<string, unknown>}}[]): void {
    this.pluginRoutes.clear()
    for (const extension of extensions) {
      const extracted = extractPluginServiceRoutes(extension.manifest)
      if (extracted.size > 0) this.pluginRoutes.set(extension.manifest.id, extracted)
    }
  }

  resolve(routeId: string, callerPluginId?: string): BuiltinRoute | undefined {
    const builtin = builtinApplicationRoutes.get(routeId)
    if (builtin) return builtin
    if (!callerPluginId) return undefined
    return this.pluginRoutes.get(callerPluginId)?.get(routeId)
  }
}

export const applicationRoutes = new ApplicationRouteRegistry()

export function syncPluginServiceRoutes(extensions: readonly {manifest: {id: string; contributes?: Record<string, unknown>}}[]): void {
  applicationRoutes.syncPlugins(extensions)
}

export function clearPluginServiceRoutes(): void {
  applicationRoutes.syncPlugins([])
}

export function resolveServiceRoute(routeId: string, callerPluginId?: string): BuiltinRoute | undefined {
  return applicationRoutes.resolve(routeId, callerPluginId)
}

function isSongIdEntry(row: unknown) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== 1) return false
  const id = dataAt(row, 'id')
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0
}

function acceptsParameter(rule: ParameterRule, value: unknown): boolean {
  switch (rule.type) {
    case 'uint': {
      const number = typeof value === 'string' && /^\d{1,16}$/u.test(value) ? Number(value) : value
      return typeof number === 'number' && Number.isSafeInteger(number) && number >= rule.min && number <= rule.max
    }
    case 'enum':
      return (typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value))) && rule.values.includes(String(value))
    case 'text':
      return typeof value === 'string' && !!value.trim() && Array.from(value).length <= rule.max && !/\p{Cc}/u.test(value)
    case 'neteaseSongIds':
      return Array.isArray(value) && value.length > 0 && value.length <= 200 && value.every(isSongIdEntry)
  }
}

// This mirrors the native route decoder. Only the native provider supplies account-bound values.
export function validateRemoteRead(route: RemoteRoute, params: Record<string, unknown>, query: Record<string, unknown>) {
  const form = route.paramParameters ?? {}
  const path = route.pathParameters ?? {}
  if (Object.keys(params).some(key => !own(form, key) && !own(path, key)) || Object.keys(query).some(key => key !== 'page' || !route.pageParameters?.length)) {
    failure('permission_denied', '此服务未授权该参数')
  }
  if (query.page !== undefined && (typeof query.page !== 'number' || !Number.isInteger(query.page) || query.page < 0 || query.page > 0xffffffff)) {
    failure('invalid_argument', '服务分页参数无效')
  }
  for (const [key, rule] of Object.entries(form)) {
    if (!own(params, key) && own(route.parameters ?? {}, key)) continue
    if (!acceptsParameter(rule, params[key])) failure('invalid_argument', '服务请求参数无效')
  }
  for (const [key, rule] of Object.entries(path)) {
    const value = params[key]
    if (!acceptsParameter(rule, value) || value === '.' || value === '..' || /[/\\%?#]/u.test(String(value))) {
      failure('invalid_argument', '服务路径参数无效')
    }
  }
}

export function dataAt(value: unknown, path: string): unknown {
  for (const segment of path.split('.')) {
    if (!value || typeof value !== 'object' || !own(value, segment)) return undefined
    value = (value as Record<string, unknown>)[segment]
  }
  return value
}

export function projectReadOnlyData(raw: unknown, mapping: ReadProjection): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(mapping).flatMap(([key, selector]) => {
      if (!Array.isArray(selector)) {
        const rows = dataAt(raw, selector.rows)
        return Array.isArray(rows) ? [[key, rows.slice(0, 500).map(row => projectReadOnlyData(row, selector.fields))]] : []
      }
      const [path, factor] = selector
      const value = dataAt(raw, path)
      if (factor !== undefined) return typeof value === 'number' && Number.isFinite(value) ? [[key, Math.round(value * factor)]] : []
      if (Array.isArray(value)) return [[key, value.filter(item => typeof item === 'string').slice(0, 24)]]
      return ['string', 'number', 'boolean'].includes(typeof value) ? [[key, value]] : []
    })
  )
}

export function localReadArguments(route: Extract<BuiltinRoute, {kind: 'local'}>, query: Record<string, unknown>, account: string) {
  if (Object.keys(query).some(key => !route.request.includes(key) && key !== 'selectionOnly')) failure('invalid_argument', '资料查询参数无效')
  const args: Record<string, string> = {[route.identity.accountArg]: account}
  for (const key of route.request) {
    const value = query[key]
    if (typeof value !== 'string' || value.length > 80) failure('invalid_argument', '资料查询参数无效')
    args[key] = value
  }
  return args
}
