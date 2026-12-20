import {useSyncExternalStore} from 'react'
import {isPublicVisualParamKey, isPublicVisualScalar, normalizeVisualLayoutTree, type VisualLayoutNode, type VisualLayoutOverride, type VisualLayoutValue} from './layout'
import {normalizeVisualIntents, normalizeVisualTarget, parseVisualReference, withVisualPreference, type VisualChoice, type VisualIntents, type VisualSelectionSnapshot} from './rules'

export const VISUAL_COMPOSITION_STORAGE_KEY = 'bilimusic.visual.composition.v1'
export const VISUAL_COMPOSITION_SCHEMA = 1
export const VISUAL_COMPOSITION_KIND = 'bilimusic.composition'

export type VisualComposition = {
  readonly version: 1
  readonly params: Readonly<Record<string, VisualLayoutValue>>
  readonly layouts: Readonly<Record<string, VisualLayoutOverride>>
}

export type VisualCompositionState = {readonly intents: VisualIntents; readonly composition: VisualComposition}

export type VisualCompositionDraft = VisualCompositionState & {readonly scope: 'global' | 'device'; readonly device: string}

export type VisualCompositionDiff =
  | {readonly kind: 'binding'; readonly target: string; readonly scope: string; readonly before: string; readonly after: string}
  | {readonly kind: 'params'; readonly key: string; readonly before: string; readonly after: string}
  | {readonly kind: 'layout'; readonly target: string; readonly device: string; readonly before: string; readonly after: string}

export type VisualCompositionExport = {
  readonly kind: typeof VISUAL_COMPOSITION_KIND
  readonly schema: typeof VISUAL_COMPOSITION_SCHEMA
  readonly intents: VisualIntents
  readonly composition: VisualComposition
}

export type VisualCompositionImportResult = {readonly ok: true; readonly state: VisualCompositionState; readonly warnings: readonly string[]} | {readonly ok: false; readonly reason: string}

export type VisualMissingDependency = {readonly target: string; readonly reason: string; readonly reference?: string}

const DEVICE_KEY = /^[a-z][a-z0-9_-]{0,63}$/
const DANGEROUS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_LAYOUT_ENTRIES = 32
const MAX_IMPORT_BYTES = 512 * 1024

function emptyComposition(): VisualComposition {
  return Object.freeze({version: 1 as const, params: Object.freeze({}), layouts: Object.freeze({})})
}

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

const PRIVATE_IMPORT_KEYS = new Set(['permissions', 'permission', 'grants', 'grant', 'account', 'credentials', 'credential', 'tokens', 'token', 'authorization', 'cookie', 'password', 'secret', 'uid', 'session', 'private', 'privatestate'])

function inspectImportValue(value: unknown, found: Set<string>, pending: unknown[]): boolean {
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
  return `${device}|${target}`
}

function validDeviceKey(value: unknown): value is string {
  return typeof value === 'string' && (value === 'global' || DEVICE_KEY.test(value))
}

function normalizeCompositionParams(value: unknown): Record<string, VisualLayoutValue> {
  const params: Record<string, VisualLayoutValue> = {}
  if (!plain(value)) return params
  const entries = Object.entries(value)
  if (entries.length > 64) return params
  for (const [key, entry] of entries) {
    if (isPublicVisualParamKey(key) && isPublicVisualScalar(entry)) params[key] = entry
  }
  return params
}

function normalizeCompositionLayoutEntry(key: string, raw: unknown): {readonly key: string; readonly override: VisualLayoutOverride} | undefined {
  if (DANGEROUS.has(key) || key.length > 160 || !plain(raw)) return undefined
  const separator = key.indexOf('|')
  if (separator <= 0) return undefined
  const device = key.slice(0, separator)
  const target = normalizeVisualTarget(key.slice(separator + 1))
  if (!validDeviceKey(device) || !target || !target.startsWith('layout:')) return undefined
  const layoutRef = typeof raw.layoutRef === 'string' ? raw.layoutRef : ''
  const parsed = parseVisualReference(layoutRef)
  if (parsed?.kind !== 'plugin' || parsed.category !== 'layouts') return undefined
  const root = normalizeVisualLayoutTree(raw.root, 'composition.layouts')
  if (!root) return undefined
  return {key: layoutKey(device, target), override: Object.freeze({layoutRef: parsed.reference, root})}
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
  if (!plain(value) || value.version !== 1) return emptyComposition()
  return Object.freeze({
    version: 1 as const,
    params: Object.freeze(normalizeCompositionParams(value.params)),
    layouts: Object.freeze(normalizeCompositionLayouts(value.layouts))
  })
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function defaultStorage(): StorageLike | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined
  } catch {
    return undefined
  }
}

let storageOverride: StorageLike | undefined
let loaded = false
let currentComposition: VisualComposition = emptyComposition()
const listeners = new Set<() => void>()

function ensureLoaded() {
  if (loaded) return
  loaded = true
  const storage = storageOverride ?? defaultStorage()
  if (!storage) return
  try {
    const raw = storage.getItem(VISUAL_COMPOSITION_STORAGE_KEY)
    if (raw) currentComposition = normalizeVisualComposition(JSON.parse(raw))
  } catch {
    currentComposition = emptyComposition()
  }
}

function persist() {
  const storage = storageOverride ?? defaultStorage()
  if (!storage) return
  try {
    if (Object.keys(currentComposition.params).length === 0 && Object.keys(currentComposition.layouts).length === 0) storage.removeItem(VISUAL_COMPOSITION_STORAGE_KEY)
    else storage.setItem(VISUAL_COMPOSITION_STORAGE_KEY, JSON.stringify(currentComposition))
  } catch {
    // In-memory preferences remain valid when storage is unavailable.
  }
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

export function installVisualComposition(options: {readonly storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>} = {}) {
  loaded = false
  storageOverride = options.storage
  currentComposition = emptyComposition()
  ensureLoaded()
  notify()
  return () => {
    loaded = false
    storageOverride = undefined
    currentComposition = emptyComposition()
    notify()
  }
}

export function getVisualComposition(): VisualComposition {
  ensureLoaded()
  return currentComposition
}

export function subscribeVisualComposition(listener: () => void) {
  ensureLoaded()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useVisualComposition(): VisualComposition {
  return useSyncExternalStore(subscribeVisualComposition, getVisualComposition, getVisualComposition)
}

export function setVisualComposition(value: unknown): VisualComposition {
  ensureLoaded()
  const next = normalizeVisualComposition(value)
  if (JSON.stringify(next) === JSON.stringify(currentComposition)) return currentComposition
  currentComposition = next
  persist()
  notify()
  return currentComposition
}

export function clearVisualComposition(): VisualComposition {
  return setVisualComposition(emptyComposition())
}

/** Clear only the layout override for one device and target. Appearance
 * parameters and overrides for other devices or targets stay intact. */
export function clearVisualLayoutOverride(targetInput: string, deviceInput: string): VisualComposition {
  ensureLoaded()
  const target = normalizeVisualTarget(targetInput)
  if (!target || !target.startsWith('layout:') || !validDeviceKey(deviceInput)) return currentComposition
  const key = layoutKey(deviceInput, target)
  if (!Object.hasOwn(currentComposition.layouts, key)) return currentComposition
  const layouts = {...currentComposition.layouts}
  delete layouts[key]
  return setVisualComposition({
    version: 1,
    params: currentComposition.params,
    layouts
  })
}

export function getVisualLayoutOverride(composition: VisualComposition, target: string, device: string): VisualLayoutOverride | undefined {
  const normalizedTarget = normalizeVisualTarget(target)
  if (!normalizedTarget) return undefined
  if (validDeviceKey(device)) {
    const direct = composition.layouts[layoutKey(device, normalizedTarget)]
    if (direct) return direct
  }
  return composition.layouts[layoutKey('global', normalizedTarget)]
}

export function resolveEffectiveVisualParams(snapshot: VisualSelectionSnapshot | undefined, composition: VisualComposition): Record<string, VisualLayoutValue> {
  const preset = snapshot?.preset?.params
  const result: Record<string, VisualLayoutValue> = {}
  if (preset) {
    for (const [key, value] of Object.entries(preset)) {
      if (isPublicVisualParamKey(key) && isPublicVisualScalar(value)) result[key] = value
    }
  }
  for (const [key, value] of Object.entries(composition.params)) {
    if (isPublicVisualParamKey(key) && isPublicVisualScalar(value)) result[key] = value
  }
  return result
}

export function visualCompositionState(intents: VisualIntents, composition: VisualComposition): VisualCompositionState {
  return Object.freeze({intents: normalizeVisualIntents(intents), composition: normalizeVisualComposition(composition)})
}

export function visualCompositionDraft(intents: VisualIntents, composition: VisualComposition, scope: 'global' | 'device', device: string): VisualCompositionDraft {
  return Object.freeze({...visualCompositionState(intents, composition), scope, device})
}

export function withDraftChoice(draft: VisualCompositionState, input: {readonly target: string; readonly choice: unknown; readonly scope?: 'region' | 'device' | 'global'; readonly device?: string}): VisualCompositionState {
  const target = normalizeVisualTarget(input.target)
  if (!target) return draft
  const scope = input.scope ?? (target === 'preset' || target.startsWith('layout:') ? 'global' : 'region')
  const intents = withVisualPreference(draft.intents, scope, target, input.choice, input.device ?? '')
  return {...draft, intents}
}

export function withDraftPreset(draft: VisualCompositionState, reference: string | null): VisualCompositionState {
  return {...draft, intents: withVisualPreference(draft.intents, 'global', 'preset', reference, '')}
}

export function withDraftLayout(draft: VisualCompositionState, input: {readonly target: string; readonly layoutRef: string; readonly root: VisualLayoutNode | undefined; readonly scope: 'global' | 'device'; readonly device?: string}): VisualCompositionState {
  const target = normalizeVisualTarget(input.target)
  const parsed = input.layoutRef ? parseVisualReference(input.layoutRef) : undefined
  if (!target || !target.startsWith('layout:') || parsed?.kind !== 'plugin' || parsed.category !== 'layouts') return draft
  const device = input.scope === 'device' ? (input.device ?? '') : 'global'
  if (!validDeviceKey(device)) return draft
  const key = layoutKey(device, target)
  const layouts: Record<string, VisualLayoutOverride> = {...draft.composition.layouts}
  if (input.root) {
    const root = normalizeVisualLayoutTree(input.root, 'composition.layouts')
    if (!root) return draft
    layouts[key] = Object.freeze({layoutRef: parsed.reference, root})
  } else delete layouts[key]
  return {...draft, composition: normalizeVisualComposition({version: 1, params: draft.composition.params, layouts})}
}

export function withDraftParam(draft: VisualCompositionState, key: string, value: VisualLayoutValue | null | undefined): VisualCompositionState {
  if (!isPublicVisualParamKey(key)) return draft
  const params: Record<string, VisualLayoutValue> = {...draft.composition.params}
  if (value === null || value === undefined) delete params[key]
  else if (isPublicVisualScalar(value)) params[key] = value
  else return draft
  return {...draft, composition: normalizeVisualComposition({version: 1, params, layouts: draft.composition.layouts})}
}

function describeChoice(choice: VisualChoice | undefined): string {
  if (!choice) return '跟随上层'
  if (choice.kind === 'builtin') return '内置'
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
        result.push({kind: 'binding', target, scope: `${scope}:${device}`, before: describeChoice(beforeMap[target]), after: describeChoice(afterMap[target])})
      }
    }
    return result
  }
  const beforeMap = before[kind]
  const afterMap = after[kind]
  const targets = [...new Set([...Object.keys(beforeMap), ...Object.keys(afterMap)])].sort(compareText)
  for (const target of targets) {
    if (JSON.stringify(beforeMap[target]) === JSON.stringify(afterMap[target])) continue
    result.push({kind: 'binding', target, scope, before: describeChoice(beforeMap[target]), after: describeChoice(afterMap[target])})
  }
  return result
}

export function diffVisualComposition(current: VisualCompositionState, draft: VisualCompositionState): VisualCompositionDiff[] {
  const result: VisualCompositionDiff[] = []
  result.push(...choiceMapDiff('regions', current.intents, draft.intents, '当前区域'))
  result.push(...choiceMapDiff('global', current.intents, draft.intents, '所有设备'))
  result.push(...choiceMapDiff('devices', current.intents, draft.intents, '设备覆盖'))
  const paramKeys = [...new Set([...Object.keys(current.composition.params), ...Object.keys(draft.composition.params)])].sort(compareText)
  for (const key of paramKeys) {
    const before = current.composition.params[key]
    const after = draft.composition.params[key]
    if (JSON.stringify(before) === JSON.stringify(after)) continue
    result.push({kind: 'params', key, before: Object.is(before, undefined) ? '默认' : String(before), after: Object.is(after, undefined) ? '默认' : String(after)})
  }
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
      after: after ? `${after.layoutRef} / ${after.root.children?.length ?? 0} 项` : '默认布局'
    })
  }
  return result
}

export function exportVisualComposition(intents: VisualIntents, composition: VisualComposition): VisualCompositionExport {
  const normalizedIntents = normalizeVisualIntents(intents)
  const normalizedComposition = normalizeVisualComposition(composition)
  // Rebuild only public contribution references, scalar appearance parameters
  // and layout tree overrides. Account identity, grants and local paths are never copied.
  return {
    kind: VISUAL_COMPOSITION_KIND,
    schema: VISUAL_COMPOSITION_SCHEMA,
    intents: {version: 1, regions: normalizedIntents.regions, devices: normalizedIntents.devices, global: normalizedIntents.global},
    composition: {version: 1, params: normalizedComposition.params, layouts: normalizedComposition.layouts}
  }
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

function appendImportWarnings(warnings: string[], rawComposition: unknown, composition: VisualComposition) {
  if (rawComposition === undefined || !plain(rawComposition)) return
  if (objectKeyCount(rawComposition.params) > Object.keys(composition.params).length) warnings.push('已忽略不允许分享的外观参数')
  if (objectKeyCount(rawComposition.layouts) > Object.keys(composition.layouts).length) warnings.push('已忽略无效的布局覆盖')
}

export function parseVisualCompositionImport(input: unknown, options: {readonly allowRawIntents?: boolean} = {}): VisualCompositionImportResult {
  const parsedValue = parseImportValue(input)
  if (!parsedValue.ok) return parsedValue
  const scan = scanImportKeys(parsedValue.value)
  if (scan.dangerous) return {ok: false, reason: '导入内容包含无效字段'}
  const document = parseImportDocument(parsedValue.value, options)
  if (!document.ok) return document
  if (!plain(document.rawIntents) || document.rawIntents.version !== 1) return {ok: false, reason: '搭配意图版本不受支持'}
  const intents = normalizeVisualIntents(document.rawIntents)
  const composition = document.rawComposition === undefined ? emptyComposition() : normalizeVisualComposition(document.rawComposition)
  const warnings = scan.privateKeys.map(key => `已忽略权限或私有字段 ${key}`)
  appendImportWarnings(warnings, document.rawComposition, composition)
  return {ok: true, state: visualCompositionState(intents, composition), warnings}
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
    const choice = choiceForTarget(snapshot.intents, entry.target, snapshot.device)
    result.push({target: entry.target, reason: entry.reason, ...(choice?.kind === 'plugin' ? {reference: choice.ref} : {})})
  }
  return result
}

function choiceForTarget(intents: VisualIntents, target: string, device: string): VisualChoice | undefined {
  const region = intents.regions[target]
  if (region) return region
  const deviceKey = intents.devices[device]?.[target]
  if (deviceKey) return deviceKey
  return intents.global[target]
}

export function choiceText(value: unknown): string {
  return choiceLabel(value)
}
