import {singleControlAction} from './controlRegistry'
import {VISUAL, parseVisualPresetOptions, validateVisualDocument, type VisualOptionDeclaration} from '../../../packages/plugin-sdk/contract.mjs'
import {assessCapabilityAccess, selectCapabilityProvider, sortCapabilityProviders, type CapabilityProviderDescriptor} from '../../domain/capabilitySelection'
import {expandVisualLayoutDocument, getVisualBuiltinLayout, isVisualDerivedLayoutDocument, type VisualBuiltinLayoutReference} from './layout'
import {resolveVisualDeviceContext, VISUAL_DEVICE_MAIN_WINDOW, visualDeviceKeys} from './device'

export type VisualCategory = 'layouts' | 'widgets' | 'effects' | 'presets'

export type VisualContribution = {readonly id: string; readonly title: string; readonly entry: string}
export type VisualGrant = {readonly name: string; readonly scope?: unknown}
export type VisualPermissionRequest = {readonly name: string; readonly required?: boolean; readonly platforms?: readonly string[]}
export type VisualDependency = {readonly id: string; readonly range?: string; readonly optional?: boolean; readonly platforms?: readonly string[]}
export type VisualManifest = {
  readonly id: string
  readonly version: string
  readonly hostApiVersion?: number
  readonly platforms?: readonly string[]
  readonly permissions?: readonly VisualPermissionRequest[]
  readonly dependencies?: readonly VisualDependency[]
  readonly contributes?: Partial<Record<VisualCategory, readonly VisualContribution[]>>
}
export type VisualExtension = {readonly manifest: VisualManifest; readonly grants?: readonly VisualGrant[]; readonly digest?: string}
export type VisualDocumentInput = {readonly digest?: string; readonly document: unknown}

export type VisualChoice = {readonly kind: 'plugin'; readonly ref: string} | {readonly kind: 'host'; readonly ref: string} | {readonly kind: 'builtin'; readonly version?: number} | {readonly kind: 'off'}
export type VisualIntents = {
  readonly version: 1
  readonly regions: Readonly<Record<string, VisualChoice>>
  readonly devices: Readonly<Record<string, Readonly<Record<string, VisualChoice>>>>
  readonly global: Readonly<Record<string, VisualChoice>>
  /** Device-scoped records inherited from legacy v1 data. They stay in the
   * legacy layer (region > device > global > preset) and are never
   * overwritten when the current device edits or clears its local override. */
  readonly inheritedDevices?: Readonly<Record<string, Readonly<Record<string, VisualChoice>>>>
}

export type VisualReference = {readonly kind: 'plugin'; readonly reference: string; readonly namespace: string; readonly category: VisualCategory; readonly id: string} | {readonly kind: 'host'; readonly reference: string; readonly id: string}

export type VisualUnavailableReason =
  | 'inactive'
  | 'platform_excluded'
  | 'capability_unavailable'
  | 'permission_denied'
  | 'invalid_document'
  | 'not_found'
  | 'reference_denied'
  | 'reference_missing'
  | 'reference_inactive'
  | 'reference_cycle'
  | 'reference_depth'
  | 'surface_mismatch'
  | 'host_protected'
  | 'reduced_motion'
  | 'duplicate_transition'
  | 'unavailable'
  | 'fallback'
  | 'load_failed'

export type VisualSource = 'region' | 'device' | 'global' | 'preset' | 'builtin'
export type VisualEntryKind = 'plugin' | 'host' | 'builtin' | 'off'

export type VisualEffectiveEntry = {
  readonly target: string
  readonly kind: VisualEntryKind
  readonly source: VisualSource
  readonly reason?: string
  readonly reference?: string
  readonly plugin?: string
  readonly category?: VisualCategory
  readonly id?: string
  readonly title?: string
  readonly digest?: string
  readonly document?: Readonly<Record<string, unknown>>
  readonly base?: VisualBuiltinLayoutReference
  readonly builtin?: VisualBuiltinLayoutReference
  readonly hostControl?: string
  readonly route?: string
}

export type ActiveVisualPreset = {
  readonly reference: string
  readonly plugin: string
  readonly id: string
  readonly title: string
  readonly digest: string
  readonly params: Readonly<Record<string, number | boolean | string>>
  readonly options?: readonly VisualOptionDeclaration[]
  readonly layout?: string
  readonly bindings: Readonly<Record<string, string>>
}

export type VisualTransitionConflict = {
  readonly route: string
  readonly kept: string
  readonly dropped: string
  readonly target: string
}

export type VisualSelectionSnapshot = {
  readonly revision: number
  readonly platform: string
  readonly device: string
  readonly window?: string
  readonly reducedMotion: boolean
  readonly intents: VisualIntents
  readonly entries: readonly VisualEffectiveEntry[]
  readonly byTarget: Readonly<Record<string, VisualEffectiveEntry>>
  /** Transitive plugin widget entries referenced inline by resolved layouts or widgets, keyed by reference. */
  readonly components?: Readonly<Record<string, VisualEffectiveEntry>>
  readonly preset?: ActiveVisualPreset
  readonly conflicts: readonly VisualTransitionConflict[]
  /** Optional per-instance resolved values carried by the isolated plugin
   * window stage. Host snapshots resolve live appearance from composition. */
  readonly resolvedParams?: Readonly<Record<string, Readonly<Record<string, number | boolean | string>>>>
}

export type VisualResolutionContext = {
  readonly platform: string
  readonly device?: string
  readonly window?: string
  readonly reducedMotion?: boolean
  readonly protectedTargets?: readonly string[]
}

export type VisualContributionRecord = {
  readonly reference: string
  readonly plugin: string
  readonly category: VisualCategory
  readonly id: string
  readonly title: string
  readonly digest: string
  readonly extension: VisualExtension
  readonly document: Readonly<Record<string, unknown>>
  readonly base?: VisualBuiltinLayoutReference
  readonly platforms: readonly string[]
  readonly requiredCapabilities: readonly string[]
  readonly requiredPermissions: readonly string[]
}

export type VisualAssessment = {readonly ok: true; readonly record: VisualContributionRecord} | {readonly ok: false; readonly reason: VisualUnavailableReason}

export type VisualCatalog = {
  readonly context: Required<Pick<VisualResolutionContext, 'platform' | 'device' | 'reducedMotion'>> & {readonly window: string; readonly protectedTargets: readonly string[]}
  readonly extensions: ReadonlyMap<string, VisualExtension>
  readonly records: ReadonlyMap<string, VisualContributionRecord>
  readonly providers: readonly VisualProviderRecord[]
  assess(reference: string): VisualAssessment
}

type VisualProviderRecord = CapabilityProviderDescriptor & {readonly title?: string; readonly record: VisualContributionRecord}

const MAX_INTENT_ENTRIES = 256
const MAX_DOCUMENT_REFS = 512
const MAX_EXPANSION_NODES = VISUAL.limits.layoutNodes
const MAX_EXPANSION_DEPTH = VISUAL.limits.depth
const EXPANSION_NODE_CAP = MAX_EXPANSION_NODES + 1
const EXPANSION_DEPTH_CAP = MAX_EXPANSION_DEPTH + 1
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const CATEGORIES: readonly VisualCategory[] = ['layouts', 'widgets', 'effects', 'presets']
const SURFACES: ReadonlySet<string> = new Set(VISUAL.surfaces)
const HOST_CONTROLS: ReadonlySet<string> = new Set(VISUAL.hostControls)
const NAVIGATION_ROLES: ReadonlySet<string> = new Set(['navigation.stack', 'navigation.tabs', 'overlay'])
const UNAVAILABLE_CAPABILITIES: ReadonlySet<string> = new Set(VISUAL.unsupportedCapabilities)
const VISUAL_CAPABILITIES: ReadonlyMap<string, readonly string[]> = new Map(Object.entries(VISUAL.capabilities))
type VisualActionMetadata = {readonly permission: string | null; readonly capability?: string | null}
const VISUAL_ACTIONS: Readonly<Record<string, VisualActionMetadata>> = VISUAL.actions
const ACTION_SCOPE_CANDIDATES: Readonly<Record<string, readonly string[]>> = {
  'player.toggle': ['play', 'playPause', 'toggle'],
  'player.playPause': ['play', 'playPause'],
  'player.play': ['play'],
  'player.pause': ['pause'],
  'player.next': ['skip', 'next'],
  'player.previous': ['skip', 'previous'],
  'player.seek': ['seek'],
  'player.setVolume': ['setVolume'],
  'player.setSpeed': ['setSpeed'],
  'player.setMode': ['setMode'],
  'player.favorite': ['track.favorite', 'favorite'],
  'player.toggleFavorite': ['track.favorite', 'favorite']
}

export const VISUAL_TARGET_PRESET = 'preset'
export const VISUAL_INTERACTION_CAPABILITIES = Object.freeze(['visual.gestures'] as const)

export function visualLayoutTarget(surface: string) {
  return `layout:${surface}`
}

export function visualRegionTarget(region: string) {
  return `region:${region}`
}

export function visualReference(plugin: string, category: VisualCategory, id: string) {
  return `${plugin}/${category}/${id}`
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function compareText(left: string, right: string) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function isLocalId(value: string) {
  if (value.length < 1 || value.length > 64) return false
  if (value.charCodeAt(0) < 97 || value.charCodeAt(0) > 122) return false
  for (let index = 1; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 95 || code === 45) continue
    return false
  }
  return true
}

function isPluginSegment(value: string) {
  if (value.length < 1 || value.length > 48) return false
  const first = value.charCodeAt(0)
  if (first < 97 || first > 122) return false
  if (value.length === 1) return true
  for (let index = 1; index < value.length; index++) {
    const code = value.charCodeAt(index)
    const edge = index === value.length - 1
    const lower = code >= 97 && code <= 122
    const digit = code >= 48 && code <= 57
    if (lower || digit || (!edge && code === 45)) continue
    return false
  }
  return true
}

function isPluginId(value: string) {
  const parts = value.split('.')
  return parts.length === 2 && isPluginSegment(parts[0]) && isPluginSegment(parts[1])
}

function isRegionId(value: string) {
  if (!value || value.length > 128) return false
  const parts = value.split('.')
  if (parts.length < 1 || parts.length > 3) return false
  for (const part of parts) {
    if (part.length < 1 || part.length > 64) return false
    const first = part.charCodeAt(0)
    if (first < 97 || first > 122) return false
    for (let index = 1; index < part.length; index++) {
      const code = part.charCodeAt(index)
      if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 95 || code === 45) continue
      return false
    }
  }
  return true
}

export function normalizeVisualTarget(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 128) return undefined
  if (value === VISUAL_TARGET_PRESET) return value
  if (value.startsWith('layout:')) return SURFACES.has(value.slice(7)) ? value : undefined
  if (value.startsWith('region:')) return isRegionId(value.slice(7)) ? value : undefined
  return isRegionId(value) ? visualRegionTarget(value) : undefined
}

export function parseVisualReference(value: unknown): VisualReference | undefined {
  if (typeof value !== 'string' || value.length > 200) return undefined
  const parts = value.split('/')
  if (parts.length !== 3) return undefined
  const [namespace, category, id] = parts
  if (namespace === 'host') {
    if (category !== 'controls' || !HOST_CONTROLS.has(id)) return undefined
    return {kind: 'host', reference: value, id}
  }
  if (!isPluginId(namespace) || !isLocalId(id) || !CATEGORIES.includes(category as VisualCategory)) return undefined
  return {kind: 'plugin', reference: value, namespace, category: category as VisualCategory, id}
}

function normalizeBuiltinChoice(version: unknown): VisualChoice | undefined {
  if (version === undefined) return {kind: 'builtin'}
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1 || version > VISUAL.layoutDerivation.maxVersion) return undefined
  return {kind: 'builtin', version}
}

export function normalizeVisualChoice(value: unknown): VisualChoice | undefined {
  if (typeof value === 'string') {
    if (value === 'off') return {kind: 'off'}
    if (value === 'builtin') return {kind: 'builtin'}
    const parsed = parseVisualReference(value)
    if (!parsed) return undefined
    return parsed.kind === 'host' ? {kind: 'host', ref: parsed.reference} : {kind: 'plugin', ref: parsed.reference}
  }
  if (!isPlainRecord(value) || typeof value.kind !== 'string') return undefined
  if (value.kind === 'off') return {kind: 'off'}
  if (value.kind === 'builtin') return normalizeBuiltinChoice(value.version)
  if (value.kind === 'plugin' || value.kind === 'host') {
    const parsed = parseVisualReference(value.ref)
    if (!parsed || parsed.kind !== value.kind) return undefined
    return {kind: parsed.kind, ref: parsed.reference}
  }
  return undefined
}

// User button assignments belong only to composition.buttonBindings.
// Plugin defaults and structural region choices are resolved separately.
function isRegionButton(target: string, choice: VisualChoice) {
  return target.startsWith('region:') && choice.kind === 'host' && Boolean(singleControlAction(choice.ref))
}

function freezeChoiceMap(value: unknown): Record<string, VisualChoice> {
  if (!isPlainRecord(value)) return Object.freeze({})
  const entries: [string, VisualChoice][] = []
  for (const [rawTarget, rawChoice] of Object.entries(value)) {
    if (entries.length >= MAX_INTENT_ENTRIES || DANGEROUS_KEYS.has(rawTarget)) break
    const target = normalizeVisualTarget(rawTarget)
    const choice = normalizeVisualChoice(rawChoice)
    if (target && choice && !isRegionButton(target, choice)) entries.push([target, Object.freeze(choice)])
  }
  entries.sort(([left], [right]) => compareText(left, right))
  return Object.freeze(Object.fromEntries(entries))
}

export function normalizeVisualIntents(value: unknown): VisualIntents {
  const raw = isPlainRecord(value) ? value : {}
  if (raw.version !== 1) return freezeIntents(Object.freeze({}), Object.freeze({}), Object.freeze({}))
  const regions = freezeChoiceMap(raw.regions)
  const global = freezeChoiceMap(raw.global)
  const devices = isPlainRecord(raw.devices) ? normalizeIntentDevices(raw.devices) : Object.freeze({})
  const inheritedDevices = isPlainRecord(raw.inheritedDevices) ? normalizeIntentDevices(raw.inheritedDevices) : Object.freeze({})
  return freezeIntents(regions, global, devices, inheritedDevices)
}

export type VisualIntentsInspection = {readonly ok: true; readonly value: VisualIntents} | {readonly ok: false; readonly reason: 'unsafe' | 'budget'}

type IntentTableIssue = 'unsafe' | 'budget'

function inspectChoiceMap(value: unknown): IntentTableIssue | undefined {
  if (!isPlainRecord(value)) return undefined
  let valid = 0
  let unsafe = false
  for (const [rawTarget, rawChoice] of Object.entries(value)) {
    if (DANGEROUS_KEYS.has(rawTarget)) {
      unsafe = true
      continue
    }
    if (normalizeVisualTarget(rawTarget) && normalizeVisualChoice(rawChoice)) valid += 1
    if (valid > MAX_INTENT_ENTRIES) return 'budget'
  }
  return unsafe ? 'unsafe' : undefined
}

function inspectIntentDevices(value: unknown): IntentTableIssue | undefined {
  if (!isPlainRecord(value)) return undefined
  let count = 0
  let unsafe = false
  for (const [key, rawChoices] of Object.entries(value)) {
    if (DANGEROUS_KEYS.has(key)) {
      unsafe = true
      continue
    }
    if (key.length > 64) continue
    count += 1
    if (count > MAX_INTENT_ENTRIES) return 'budget'
    const nested = inspectChoiceMap(rawChoices)
    if (nested === 'budget') return 'budget'
    if (nested === 'unsafe') unsafe = true
  }
  return unsafe ? 'unsafe' : undefined
}

/** Inspect normalized intents without silently truncating an over-budget
 * table, mirroring the composition table inspections used by import. */
export function inspectVisualIntents(value: unknown): VisualIntentsInspection {
  if (!isPlainRecord(value) || value.version !== 1) return {ok: false, reason: 'unsafe'}
  const tables = [value.regions, value.global, value.devices, value.inheritedDevices]
  for (let index = 0; index < tables.length; index += 1) {
    const issue = index < 2 ? inspectChoiceMap(tables[index]) : inspectIntentDevices(tables[index])
    if (issue) return {ok: false, reason: issue}
  }
  return {ok: true, value: normalizeVisualIntents(value)}
}

function normalizeIntentDevices(value: Record<string, unknown>) {
  const devices: Record<string, Readonly<Record<string, VisualChoice>>> = {}
  const keys = Object.keys(value)
    .filter(key => !DANGEROUS_KEYS.has(key) && key.length <= 64)
    .sort(compareText)
    .slice(0, MAX_INTENT_ENTRIES)
  for (const key of keys) devices[key] = freezeChoiceMap(value[key])
  return Object.freeze(devices)
}

function freezeIntents(regions: Readonly<Record<string, VisualChoice>>, global: Readonly<Record<string, VisualChoice>>, devices: Readonly<Record<string, Readonly<Record<string, VisualChoice>>>>, inheritedDevices?: Readonly<Record<string, Readonly<Record<string, VisualChoice>>>>): VisualIntents {
  return Object.freeze({
    version: 1 as const,
    regions,
    devices,
    global,
    ...(inheritedDevices && Object.keys(inheritedDevices).length ? {inheritedDevices} : {})
  })
}

export function emptyVisualIntents(): VisualIntents {
  return freezeIntents(Object.freeze({}), Object.freeze({}), Object.freeze({}))
}

function cloneIntents(intents: VisualIntents): VisualIntents {
  return normalizeVisualIntents(JSON.parse(JSON.stringify(intents)))
}

export function withVisualPreference(intents: VisualIntents, scope: 'region' | 'device' | 'global', targetInput: string, choiceInput: unknown, device = ''): VisualIntents {
  const target = normalizeVisualTarget(targetInput)
  const choice = choiceInput === null || choiceInput === undefined ? undefined : normalizeVisualChoice(choiceInput)
  if (!target) return intents
  const next = cloneIntents(intents)
  const apply = (map: Record<string, VisualChoice>): Record<string, VisualChoice> => {
    const copy = {...map}
    if (choice && !isRegionButton(target, choice)) copy[target] = choice
    else delete copy[target]
    return copy
  }
  if (scope === 'region') return freezeIntents(Object.freeze(apply(next.regions)), next.global, next.devices, next.inheritedDevices)
  if (scope === 'global') return freezeIntents(next.regions, Object.freeze(apply(next.global)), next.devices, next.inheritedDevices)
  const key = device.trim()
  if (!key || key.length > 64 || DANGEROUS_KEYS.has(key)) return intents
  const devices = {...next.devices}
  const existing = devices[key] ?? {}
  const updated = apply(existing)
  if (Object.keys(updated).length) devices[key] = Object.freeze(updated)
  else delete devices[key]
  return freezeIntents(next.regions, next.global, Object.freeze(devices), next.inheritedDevices)
}

function freezeValue<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) freezeValue(item)
    return Object.freeze(value)
  }
  if (isPlainRecord(value)) {
    for (const entry of Object.values(value)) freezeValue(entry)
    return Object.freeze(value)
  }
  return value
}

function capabilityPlatforms(name: string) {
  return VISUAL_CAPABILITIES.get(name)
}

function addGestureCapabilities(document: Record<string, unknown>, required: Set<string>) {
  const gestures = Array.isArray(document.gestures) ? document.gestures : []
  if (!gestures.length) return
  required.add('visual.gestures')
  for (const gesture of gestures) {
    if (!isPlainRecord(gesture)) continue
    required.add(gestureInputCapability(gesture.kind))
  }
  for (const {meta} of visualActionBindings(document)) if (meta.capability) required.add(meta.capability)
}

function gestureInputCapability(kind: unknown) {
  if (kind === 'tap' || kind === 'press') return 'input.pointer'
  if (kind === 'wheel') return 'input.wheel'
  if (kind === 'key') return 'input.keyboard'
  return 'input.gesture'
}

function addNodeCapabilities(document: Record<string, unknown>, required: Set<string>) {
  if (!Array.isArray(document.nodes)) return
  for (const node of document.nodes) {
    if (!isPlainRecord(node) || node.op !== 'input' || typeof node.name !== 'string') continue
    const input = VISUAL.inputs.find(item => item.id === node.name)
    if (input) required.add(input.capability)
  }
}

function addEffectFeatureCapabilities(document: Record<string, unknown>, required: Set<string>) {
  const features: [string, string][] = [
    ['paths', 'visual.paths'],
    ['masks', 'visual.masks'],
    ['tracks', 'visual.keyframes']
  ]
  for (const [field, capability] of features) {
    const value = document[field]
    if (Array.isArray(value) && value.length) required.add(capability)
  }
  if (isPlainRecord(document.states)) required.add('visual.states')
}

function addDrawingCapabilities(document: Record<string, unknown>, required: Set<string>) {
  const drawing = document.drawing
  if (!isPlainRecord(drawing)) return
  const backend = drawing.backend
  if (backend === 'canvas2d' || backend === 'auto') required.add('render.canvas2d')
  else if (backend === 'pixi' || backend === 'three') required.add('render.webgl2')
  if (!Array.isArray(drawing.layers)) return
  for (const layer of drawing.layers) {
    if (isPlainRecord(layer) && layer.kind === 'bars') required.add('audio.bands')
  }
}

function addEffectCapabilities(document: Record<string, unknown>, required: Set<string>) {
  required.add('visual.keyframes')
  if (typeof document.driver === 'string') {
    const driver = VISUAL.inputs.find(input => input.id === document.driver)
    if (driver) required.add(driver.capability)
  }
  addNodeCapabilities(document, required)
  addEffectFeatureCapabilities(document, required)
  addDrawingCapabilities(document, required)
  addGestureCapabilities(document, required)
}

export function collectRequiredVisualCapabilities(category: VisualCategory, document: Record<string, unknown>): string[] {
  const required = new Set<string>()
  if (category === 'effects') {
    addEffectCapabilities(document, required)
  } else if (category === 'widgets') {
    required.add('visual.widgets')
    required.add('visual.layout')
    addGestureCapabilities(document, required)
  } else if (category === 'layouts') {
    required.add('visual.layout')
  } else required.add('visual.presets')
  return [...required].sort(compareText)
}

function visualActionBindings(document: Record<string, unknown>) {
  const result: {readonly action: string; readonly meta: VisualActionMetadata}[] = []
  const presentation = document.presentation
  const nav = isPlainRecord(presentation) ? presentation.navigation : undefined
  if (isPlainRecord(nav) && isPlainRecord(nav.pages) && isPlainRecord(nav.pages.queue)) result.push({action: 'player.play', meta: VISUAL_ACTIONS['player.play']})
  const gestures = Array.isArray(document.gestures) ? document.gestures : []
  for (const gesture of gestures) {
    if (!isPlainRecord(gesture) || !Array.isArray(gesture.bindings)) continue
    for (const binding of gesture.bindings) {
      if (!isPlainRecord(binding) || typeof binding.action !== 'string') continue
      const meta = VISUAL_ACTIONS[binding.action]
      if (meta) result.push({action: binding.action, meta})
    }
  }
  return result
}

export function requiredVisualActionPermissions(document: Record<string, unknown>): string[] {
  const permissions = new Set<string>()
  for (const {meta} of visualActionBindings(document)) if (meta.permission) permissions.add(meta.permission)
  return [...permissions].sort(compareText)
}

function actionScopeAllowed(scope: unknown, action: string) {
  if (!isPlainRecord(scope) || !Object.hasOwn(scope, 'actions')) return true
  const actions = scope.actions
  if (!Array.isArray(actions)) return false
  const short = action.slice(action.lastIndexOf('.') + 1)
  const candidates = [action, ...(ACTION_SCOPE_CANDIDATES[action] ?? [short])]
  return actions.some(entry => typeof entry === 'string' && candidates.includes(entry))
}

function stringList(value: unknown) {
  const result: string[] = []
  if (Array.isArray(value)) for (const item of value as unknown[]) if (typeof item === 'string') result.push(item)
  return result
}

function documentPlatforms(manifest: VisualManifest, document: Record<string, unknown>) {
  if (Array.isArray(document.platforms)) return stringList(document.platforms)
  return stringList(manifest.platforms)
}

function visitLayoutAdjustmentNodes(adjustments: unknown, visit: (node: unknown) => void) {
  if (!Array.isArray(adjustments)) return
  for (const adjustment of adjustments) if (isPlainRecord(adjustment) && adjustment.op === 'replace') visit(adjustment.node)
}

export function collectDocumentReferences(category: VisualCategory, document: Readonly<Record<string, unknown>>): string[] {
  const references = new Set<string>()
  const visit = (node: unknown) => {
    if (!isPlainRecord(node)) return
    if ((node.type === 'component' || node.type === 'widget') && typeof node.ref === 'string') references.add(node.ref)
    if (Array.isArray(node.children)) for (const child of node.children) visit(child)
  }
  if (category === 'layouts') {
    visit(document.root)
    if (Array.isArray(document.breakpoints)) for (const point of document.breakpoints) if (isPlainRecord(point)) visit(point.root)
    visitLayoutAdjustmentNodes(document.adjustments, visit)
  } else if (category === 'widgets') {
    visit(document.root)
  }
  return [...references].sort(compareText)
}

export function mergePresetDocument(document: Record<string, unknown>, platform: string) {
  const bindings: Record<string, string> = {}
  const writeBindings = (value: unknown) => {
    if (!isPlainRecord(value)) return
    for (const [region, reference] of Object.entries(value)) if (typeof reference === 'string') bindings[region] = reference
  }
  writeBindings(document.bindings)
  const params: Record<string, number | boolean | string> = {}
  const writeParams = (value: unknown) => {
    if (!isPlainRecord(value)) return
    for (const [key, entry] of Object.entries(value)) {
      if (typeof entry === 'number' || typeof entry === 'boolean' || typeof entry === 'string') params[key] = entry
    }
  }
  writeParams(document.params)
  let layout = typeof document.layout === 'string' ? document.layout : undefined
  let variantIndex: number | undefined
  if (Array.isArray(document.variants)) {
    const index = document.variants.findIndex(variant => isPlainRecord(variant) && Array.isArray(variant.platforms) && variant.platforms.includes(platform))
    if (index >= 0) {
      variantIndex = index
      const variant = document.variants[index] as Record<string, unknown>
      if (typeof variant.layout === 'string') layout = variant.layout
      writeBindings(variant.bindings)
      writeParams(variant.params)
    }
  }
  const sortedBindings = Object.fromEntries(Object.entries(bindings).sort(([left], [right]) => compareText(left, right)))
  const sortedParams = Object.fromEntries(Object.entries(params).sort(([left], [right]) => compareText(left, right)))
  return {layout, bindings: sortedBindings, params: sortedParams, variantIndex}
}

export function collectPresetPlatformReferences(document: Record<string, unknown>, platform: string): string[] {
  const merged = mergePresetDocument(document, platform)
  const references: string[] = []
  if (merged.layout) references.push(merged.layout)
  for (const reference of Object.values(merged.bindings)) references.push(reference)
  return [...new Set(references)].filter(reference => parseVisualReference(reference)?.kind === 'plugin')
}

type NormalizedContext = VisualCatalog['context']

type ExpandedSize = {readonly nodes: number; readonly depth: number}
type AssessmentEntry = {readonly status: 'visiting'} | {readonly status: 'done'; readonly result: VisualAssessment; readonly metrics?: ExpandedSize}

type CatalogState = {
  readonly context: NormalizedContext
  readonly extensions: ReadonlyMap<string, VisualExtension>
  readonly documents: ReadonlyMap<string, VisualDocumentInput>
  readonly packageDocuments: ReadonlyMap<string, unknown>
  readonly assessments: Map<string, AssessmentEntry>
  readonly records: Map<string, VisualContributionRecord>
  readonly providers: VisualProviderRecord[]
}

type LoadedContribution = {
  readonly extension: VisualExtension
  readonly manifest: VisualManifest
  readonly declaration: VisualContribution
  readonly documentInput: VisualDocumentInput
  readonly document: Record<string, unknown>
  readonly base?: VisualBuiltinLayoutReference
}

type PluginReference = Extract<VisualReference, {kind: 'plugin'}>

function normalizeContext(context: VisualResolutionContext): NormalizedContext {
  const platform = typeof context.platform === 'string' && context.platform ? context.platform : 'linux'
  const deviceContext = resolveVisualDeviceContext({
    platform,
    ...(typeof context.device === 'string' && context.device ? {device: context.device} : {}),
    ...(typeof context.window === 'string' && context.window ? {window: context.window} : {})
  })
  const protectedTargets = new Set<string>()
  for (const target of context.protectedTargets ?? []) {
    if (typeof target !== 'string') continue
    if (target === '*') protectedTargets.add('*')
    else {
      const normalized = normalizeVisualTarget(target)
      if (normalized) protectedTargets.add(normalized)
    }
  }
  return {platform, device: deviceContext.device, window: deviceContext.window, reducedMotion: Boolean(context.reducedMotion), protectedTargets: [...protectedTargets].sort(compareText)}
}

function normalizeExtensionsMap(input: readonly VisualExtension[]) {
  const extensions = new Map<string, VisualExtension>()
  for (const extension of input) {
    const id = isPlainRecord(extension) && isPlainRecord(extension.manifest) && typeof extension.manifest.id === 'string' ? extension.manifest.id : undefined
    if (id && !extensions.has(id)) extensions.set(id, extension)
  }
  return extensions
}

function normalizeDocumentsMap(input: ReadonlyMap<string, VisualDocumentInput>) {
  const documents = new Map<string, VisualDocumentInput>()
  for (const [reference, entry] of input) {
    if (parseVisualReference(reference)?.kind !== 'plugin') continue
    documents.set(reference, entry)
  }
  return documents
}

function findContributionDeclaration(manifest: VisualManifest, category: VisualCategory, id: string): VisualContribution | undefined {
  const declarations = manifest.contributes?.[category]
  if (!Array.isArray(declarations)) return undefined
  for (const item of declarations as unknown[]) {
    if (!isPlainRecord(item) || item.id !== id || typeof item.title !== 'string') continue
    return {id, title: item.title, entry: typeof item.entry === 'string' ? item.entry : ''}
  }
  return undefined
}

type PreparedContributionDocument = {readonly ok: true; readonly document: Record<string, unknown>; readonly base?: VisualBuiltinLayoutReference} | {readonly ok: false; readonly reason: VisualUnavailableReason}

function validateFullContributionDocument(manifest: VisualManifest, category: VisualCategory, document: unknown, documents: ReadonlyMap<string, unknown>): boolean {
  try {
    validateVisualDocument(manifest as unknown as Parameters<typeof validateVisualDocument>[0], category, document, {documents})
    return true
  } catch {
    return false
  }
}

function prepareContributionDocument(manifest: VisualManifest, category: VisualCategory, document: unknown, reference: string, documents: ReadonlyMap<string, unknown>): PreparedContributionDocument {
  if (!isPlainRecord(document)) return {ok: false, reason: 'invalid_document'}
  if (category === 'layouts' && isVisualDerivedLayoutDocument(document)) {
    const expanded = expandVisualLayoutDocument(document, {reference, manifestPlatforms: manifest.platforms, manifest})
    if (!expanded.ok) return {ok: false, reason: expanded.reason}
    if (!validateFullContributionDocument(manifest, category, expanded.document, documents)) return {ok: false, reason: 'invalid_document'}
    return {ok: true, document: {...expanded.document}, base: expanded.base}
  }
  if (!validateFullContributionDocument(manifest, category, document, documents)) return {ok: false, reason: 'invalid_document'}
  return {ok: true, document}
}

function capabilitySupported(name: string, platform: string) {
  const supported = capabilityPlatforms(name)
  return Boolean(supported && !UNAVAILABLE_CAPABILITIES.has(name) && supported.includes(platform))
}

function capabilityReason(document: Record<string, unknown>, category: VisualCategory, platform: string): VisualUnavailableReason | undefined {
  const required = collectRequiredVisualCapabilities(category, document)
  const declared = Array.isArray(document.capabilities) ? document.capabilities.filter((item): item is string => typeof item === 'string') : undefined
  if (required.some(name => !capabilitySupported(name, platform))) return 'capability_unavailable'
  if (!declared) return undefined
  if (declared.some(name => !capabilitySupported(name, platform))) return 'capability_unavailable'
  if (required.some(name => !declared.includes(name))) return 'capability_unavailable'
  return undefined
}

function permissionReason(manifest: VisualManifest, document: Record<string, unknown>, grants: readonly VisualGrant[] | undefined, platform: string): VisualUnavailableReason | undefined {
  const granted = grants ?? []
  for (const {action, meta} of visualActionBindings(document)) {
    const permission = meta.permission
    if (!permission) continue
    const request = manifest.permissions?.find(entry => entry.name === permission && entry.required !== false)
    if (!request) return 'permission_denied'
    if (request.platforms && !request.platforms.includes(platform)) return 'permission_denied'
    const grant = granted.find(entry => entry && entry.name === permission)
    if (!grant) return 'permission_denied'
    const requestScope = (request as VisualPermissionRequest & {readonly scope?: unknown}).scope
    if (!actionScopeAllowed(grant.scope ?? requestScope, action)) return 'permission_denied'
  }
  return undefined
}

function dependencyAllowed(manifest: VisualManifest, namespace: string, platform: string) {
  if (namespace === manifest.id) return true
  const dependency = manifest.dependencies?.find(entry => entry.id === namespace)
  if (!dependency) return false
  return !dependency.platforms || dependency.platforms.includes(platform)
}

function mappedChildReason(reason: VisualUnavailableReason): VisualUnavailableReason {
  if (reason === 'inactive') return 'reference_inactive'
  if (reason === 'not_found') return 'reference_missing'
  return reason
}

function findLoadedContribution(state: CatalogState, parsed: PluginReference): {ok: true; value: LoadedContribution} | {ok: false; reason: VisualUnavailableReason} {
  const extension = state.extensions.get(parsed.namespace)
  if (!extension) return {ok: false, reason: 'inactive'}
  const manifest = extension.manifest
  if (Array.isArray(manifest.platforms) && !manifest.platforms.includes(state.context.platform)) return {ok: false, reason: 'platform_excluded'}
  const declaration = findContributionDeclaration(manifest, parsed.category, parsed.id)
  if (!declaration) return {ok: false, reason: 'not_found'}
  const documentInput = state.documents.get(parsed.reference)
  if (!documentInput) return {ok: false, reason: 'not_found'}
  const prepared = prepareContributionDocument(manifest, parsed.category, documentInput.document, parsed.reference, state.packageDocuments)
  if (!prepared.ok) return {ok: false, reason: prepared.reason}
  return {ok: true, value: {extension, manifest, declaration, documentInput, document: prepared.document, ...(prepared.base ? {base: prepared.base} : {})}}
}

function contributionDigest(loaded: LoadedContribution) {
  if (typeof loaded.extension.digest === 'string' && loaded.extension.digest) return loaded.extension.digest
  if (typeof loaded.documentInput.digest === 'string' && loaded.documentInput.digest) return loaded.documentInput.digest
  return loaded.manifest.version
}

function contributionEligibilityReason(category: VisualCategory, loaded: LoadedContribution, platform: string): VisualUnavailableReason | undefined {
  if (!documentPlatforms(loaded.manifest, loaded.document).includes(platform)) return 'platform_excluded'
  const capability = capabilityReason(loaded.document, category, platform)
  if (capability) return capability
  return permissionReason(loaded.manifest, loaded.document, loaded.extension.grants, platform)
}

function createContributionRecord(reference: string, parsed: PluginReference, loaded: LoadedContribution): VisualContributionRecord {
  return {
    reference,
    plugin: parsed.namespace,
    category: parsed.category,
    id: parsed.id,
    title: loaded.declaration.title,
    digest: contributionDigest(loaded),
    extension: loaded.extension,
    document: freezeValue(loaded.document),
    ...(loaded.base ? {base: loaded.base} : {}),
    platforms: documentPlatforms(loaded.manifest, loaded.document),
    requiredCapabilities: collectRequiredVisualCapabilities(parsed.category, loaded.document),
    requiredPermissions: requiredVisualActionPermissions(loaded.document)
  }
}

function createProviderRecord(record: VisualContributionRecord): VisualProviderRecord {
  return {
    provider: record.plugin,
    id: record.id,
    contract: record.category,
    version: 1,
    registrationId: `${record.digest}:${record.category}:${record.id}`,
    digest: record.digest,
    title: record.title,
    record
  }
}

export function buildVisualCatalog(input: {extensions: readonly VisualExtension[]; documents: ReadonlyMap<string, VisualDocumentInput>; context: VisualResolutionContext}): VisualCatalog {
  const context = normalizeContext(input.context)
  const documents = normalizeDocumentsMap(input.documents)
  const packageDocuments = new Map<string, unknown>()
  for (const [reference, entry] of documents) packageDocuments.set(reference, entry.document)
  const state: CatalogState = {
    context,
    extensions: normalizeExtensionsMap(input.extensions),
    documents,
    packageDocuments,
    assessments: new Map(),
    records: new Map(),
    providers: []
  }
  function embeddedReferenceReason(category: VisualCategory, document: Record<string, unknown>, manifest: VisualManifest): VisualUnavailableReason | undefined {
    if (category !== 'layouts' && category !== 'widgets') return undefined
    for (const childReference of collectDocumentReferences(category, document)) {
      const child = parseVisualReference(childReference)
      if (!child) return 'reference_denied'
      if (child.kind === 'host') continue
      if (!['widgets', 'effects'].includes(child.category)) return 'reference_denied'
      if (!dependencyAllowed(manifest, child.namespace, context.platform)) return 'reference_denied'
      const result = assessReference(child.reference)
      if (!result.ok) return mappedChildReason(result.reason)
    }
    return undefined
  }

  type MeasureResult = {ok: true; size: ExpandedSize} | {ok: false; reason: VisualUnavailableReason}
  const leafSize: MeasureResult = {ok: true, size: {nodes: 1, depth: 1}}

  function measureComponentNode(value: Record<string, unknown>, manifest: VisualManifest): MeasureResult {
    const child = parseVisualReference(value.ref)
    if (!child) return {ok: false, reason: 'reference_denied'}
    if (child.kind === 'host') return leafSize
    if (!['widgets', 'effects'].includes(child.category)) return {ok: false, reason: 'reference_denied'}
    if (!dependencyAllowed(manifest, child.namespace, context.platform)) return {ok: false, reason: 'reference_denied'}
    if (child.category === 'effects') return leafSize
    const assessment = assessReference(child.reference)
    if (!assessment.ok) return {ok: false, reason: mappedChildReason(assessment.reason)}
    const entry = state.assessments.get(child.reference)
    if (!entry || entry.status !== 'done' || !entry.metrics) return {ok: false, reason: 'unavailable'}
    return {
      ok: true,
      size: {
        nodes: Math.min(1 + entry.metrics.nodes, EXPANSION_NODE_CAP),
        depth: Math.min(1 + entry.metrics.depth, EXPANSION_DEPTH_CAP)
      }
    }
  }

  function measureChildren(value: Record<string, unknown>, manifest: VisualManifest): MeasureResult {
    let nodes = 1
    let depth = 1
    if (!Array.isArray(value.children)) return {ok: true, size: {nodes, depth}}
    for (const child of value.children) {
      const measured = measureTree(child, manifest)
      if (!measured.ok) return measured
      nodes = Math.min(nodes + measured.size.nodes, EXPANSION_NODE_CAP)
      depth = Math.max(depth, Math.min(measured.size.depth + 1, EXPANSION_DEPTH_CAP))
    }
    return {ok: true, size: {nodes, depth}}
  }

  function measureTree(value: unknown, manifest: VisualManifest): MeasureResult {
    if (!isPlainRecord(value)) return {ok: false, reason: 'invalid_document'}
    if (value.type === 'component' || value.type === 'widget') {
      return typeof value.ref === 'string' ? measureComponentNode(value, manifest) : leafSize
    }
    return measureChildren(value, manifest)
  }

  function measureLayout(document: Record<string, unknown>, manifest: VisualManifest): MeasureResult {
    const roots: unknown[] = [document.root]
    if (Array.isArray(document.breakpoints)) {
      for (const point of document.breakpoints) if (isPlainRecord(point)) roots.push(point.root)
    }
    let nodes = 0
    let depth = 0
    for (const root of roots) {
      const measured = measureTree(root, manifest)
      if (!measured.ok) return measured
      nodes = Math.min(nodes + measured.size.nodes, EXPANSION_NODE_CAP)
      depth = Math.max(depth, measured.size.depth)
    }
    return {ok: true, size: {nodes, depth}}
  }

  function measureContribution(category: VisualCategory, document: Record<string, unknown>, manifest: VisualManifest): MeasureResult {
    if (category === 'widgets') return measureTree(document.root, manifest)
    if (category === 'layouts') return measureLayout(document, manifest)
    return leafSize
  }

  function assessReference(reference: string): VisualAssessment {
    const parsed = parseVisualReference(reference)
    if (!parsed || parsed.kind !== 'plugin') return {ok: false, reason: 'reference_denied'}
    const existing = state.assessments.get(reference)
    if (existing?.status === 'visiting') return {ok: false, reason: 'reference_cycle'}
    if (existing?.status === 'done') return existing.result
    const reject = (reason: VisualUnavailableReason): VisualAssessment => {
      const result = {ok: false, reason} as const
      state.assessments.set(reference, {status: 'done', result})
      return result
    }
    const found = findLoadedContribution(state, parsed)
    if (!found.ok) return reject(found.reason)
    const loaded = found.value
    const eligibility = contributionEligibilityReason(parsed.category, loaded, context.platform)
    if (eligibility) return reject(eligibility)
    state.assessments.set(reference, {status: 'visiting'})
    const embedded = embeddedReferenceReason(parsed.category, loaded.document, loaded.manifest)
    if (embedded) return reject(embedded)
    const measured = measureContribution(parsed.category, loaded.document, loaded.manifest)
    if (!measured.ok) return reject(measured.reason)
    if (measured.size.depth > MAX_EXPANSION_DEPTH) return reject('reference_depth')
    if (measured.size.nodes > MAX_EXPANSION_NODES) return reject('unavailable')
    const record = createContributionRecord(reference, parsed, loaded)
    state.records.set(reference, record)
    state.providers.push(createProviderRecord(record))
    const result = {ok: true, record} as const
    state.assessments.set(reference, {status: 'done', result, metrics: measured.size})
    return result
  }
  return {
    context,
    extensions: state.extensions,
    records: state.records,
    get providers() {
      return sortCapabilityProviders(state.providers)
    },
    assess: reference => assessReference(reference)
  }
}

function allowedCategories(target: string): readonly VisualCategory[] {
  if (target === VISUAL_TARGET_PRESET) return ['presets']
  if (target.startsWith('layout:')) return ['layouts']
  return ['effects', 'widgets']
}

function layoutRequiredActions(document: Readonly<Record<string, unknown>>): Map<string, string> {
  const actions = new Map<string, string>()
  const visit = (node: unknown) => {
    if (!isPlainRecord(node)) return
    if (node.type === 'region' && typeof node.id === 'string' && typeof node.requiredAction === 'string' && HOST_CONTROLS.has(node.requiredAction)) {
      actions.set(node.id, node.requiredAction)
    }
    if (Array.isArray(node.children)) for (const child of node.children) visit(child)
  }
  visit(document.root)
  if (Array.isArray(document.breakpoints)) for (const point of document.breakpoints) if (isPlainRecord(point)) visit(point.root)
  return actions
}

function effectRoute(document: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (!document || !isPlainRecord(document.match)) return undefined
  const match = document.match
  if (typeof match.role !== 'string') return undefined
  const intent = typeof match.intent === 'string' ? match.intent : 'default'
  return `${match.role}.${intent}`
}

function freezeEntry(entry: VisualEffectiveEntry): VisualEffectiveEntry {
  return Object.freeze({...entry})
}

function builtinLayoutMetadata(target: string, version?: number): VisualBuiltinLayoutReference | undefined {
  if (!target.startsWith('layout:')) return undefined
  const record = getVisualBuiltinLayout(target.slice('layout:'.length), version)
  if (!record) return undefined
  return Object.freeze({kind: 'builtin' as const, surface: record.surface, version: record.version, reference: record.reference})
}

function builtinEntry(target: string, reason?: VisualUnavailableReason, source: VisualSource = 'builtin', hostControl?: string, version?: number): VisualEffectiveEntry {
  const builtin = builtinLayoutMetadata(target, version)
  return freezeEntry({
    target,
    kind: 'builtin',
    source,
    ...(reason ? {reason} : {}),
    ...(hostControl ? {hostControl} : {}),
    ...(builtin ? {builtin} : {})
  })
}

type PresetDefault = {readonly choice?: VisualChoice; readonly reason?: VisualUnavailableReason}
type TargetLayer = {readonly source: VisualSource; readonly choice: VisualChoice; readonly rank: number; readonly local: boolean}
type LayerResult = {readonly kind: 'entry'; readonly entry: VisualEffectiveEntry} | {readonly kind: 'skip'; readonly reason: VisualUnavailableReason}
type TargetResolution = {readonly entry: VisualEffectiveEntry; readonly rank: number; readonly local: boolean}

const RANK_LOCAL_DEVICE = 0
const RANK_LOCAL_PRESET = 1
const RANK_LEGACY_REGION = 2
const RANK_LEGACY_DEVICE = 3
const RANK_LEGACY_GLOBAL = 4
const RANK_LEGACY_PRESET = 5
const RANK_BUILTIN = 6

function hasExplicitBuiltinPreset(intents: VisualIntents, deviceKeys: readonly string[]): boolean {
  for (const key of deviceKeys) {
    const preset = intents.devices[key]?.preset
    if (preset) return preset.kind === 'builtin'
  }
  return false
}

function collectTargetLayers(intents: VisualIntents, target: string, deviceKeys: readonly string[], presetDefault: PresetDefault | undefined, allowPresetDefaults: boolean, localPreset: boolean) {
  const layers: TargetLayer[] = []
  const barrier = hasExplicitBuiltinPreset(intents, deviceKeys)
  // Local overrides form a newer layer: this device's direct choice outranks
  // the values supplied by its explicit preset, and both outrank the legacy
  // inheritance layer. The legacy layer keeps v1 priority verbatim:
  // region > device > global > preset. An explicit local builtin preset also
  // masks the legacy layer without deleting its stored values.
  for (const key of deviceKeys) {
    const deviceChoice = intents.devices[key]?.[target]
    if (deviceChoice) layers.push({source: 'device', choice: deviceChoice, rank: RANK_LOCAL_DEVICE, local: true})
  }
  if (allowPresetDefaults && localPreset && presetDefault?.choice) {
    layers.push({source: 'preset', choice: presetDefault.choice, rank: RANK_LOCAL_PRESET, local: true})
  }
  if (barrier) return layers
  const regionChoice = intents.regions[target]
  if (regionChoice) layers.push({source: 'region', choice: regionChoice, rank: RANK_LEGACY_REGION, local: false})
  for (const key of deviceKeys) {
    const inheritedChoice = intents.inheritedDevices?.[key]?.[target]
    if (inheritedChoice) layers.push({source: 'device', choice: inheritedChoice, rank: RANK_LEGACY_DEVICE, local: false})
  }
  const globalChoice = intents.global[target]
  if (globalChoice) layers.push({source: 'global', choice: globalChoice, rank: RANK_LEGACY_GLOBAL, local: false})
  if (allowPresetDefaults && !localPreset && presetDefault?.choice) {
    layers.push({source: 'preset', choice: presetDefault.choice, rank: RANK_LEGACY_PRESET, local: false})
  }
  return layers
}

function pluginEntry(target: string, source: VisualSource, record: VisualContributionRecord): VisualEffectiveEntry {
  const entry: VisualEffectiveEntry = {
    target,
    kind: 'plugin',
    source,
    reference: record.reference,
    plugin: record.plugin,
    category: record.category,
    id: record.id,
    title: record.title,
    digest: record.digest,
    document: record.document,
    ...(record.base ? {base: record.base} : {})
  }
  const route = record.category === 'effects' ? effectRoute(record.document) : undefined
  return freezeEntry(route ? {...entry, route} : entry)
}

function skipLayer(reason: VisualUnavailableReason): LayerResult {
  return {kind: 'skip', reason}
}

function entryLayer(entry: VisualEffectiveEntry): LayerResult {
  return {kind: 'entry', entry}
}

function hostChoiceResult(target: string, source: VisualSource, reference: string, requiredAction: string | undefined): LayerResult {
  const parsed = parseVisualReference(reference)
  if (!target.startsWith('region:') || !parsed || parsed.kind !== 'host') return skipLayer('reference_denied')
  if (requiredAction && parsed.id !== requiredAction) return skipLayer('host_protected')
  return entryLayer(freezeEntry({target, kind: 'host', source, reference: parsed.reference, hostControl: parsed.id}))
}

function pluginChoiceResult(target: string, source: VisualSource, reference: string, catalog: VisualCatalog, requiredAction: string | undefined, requiredHostControl: string | undefined): LayerResult {
  const parsed = parseVisualReference(reference)
  if (!parsed || parsed.kind !== 'plugin' || !allowedCategories(target).includes(parsed.category)) return skipLayer('reference_denied')
  if (requiredAction) return skipLayer('host_protected')
  const assessment = catalog.assess(parsed.reference)
  if (!assessment.ok) return skipLayer(assessment.reason)
  const record = assessment.record
  if (target.startsWith('layout:') && record.document.surface !== target.slice(7)) return skipLayer('surface_mismatch')
  if (catalog.context.reducedMotion && record.category === 'effects') return entryLayer(builtinEntry(target, 'reduced_motion', 'builtin', requiredHostControl))
  const selected = selectCapabilityProvider(catalog.providers, {preference: {kind: 'plugin', provider: parsed.namespace, id: parsed.id}, allowBuiltIn: false})
  if (selected.status !== 'selected' || selected.provider.record !== record) return skipLayer('not_found')
  return entryLayer(pluginEntry(target, source, selected.provider.record))
}

function evaluateLayer(target: string, layer: TargetLayer, catalog: VisualCatalog, requiredAction: string | undefined, requiredHostControl: string | undefined): LayerResult {
  if (layer.choice.kind === 'off') {
    if (requiredAction) return entryLayer(builtinEntry(target, 'host_protected', 'builtin', requiredHostControl))
    return entryLayer(freezeEntry({target, kind: 'off', source: layer.source}))
  }
  if (layer.choice.kind === 'builtin') {
    if (target.startsWith('layout:')) {
      const builtin = builtinLayoutMetadata(target, layer.choice.version)
      if (!builtin) return skipLayer('not_found')
      return entryLayer(freezeEntry({target, kind: 'builtin', source: layer.source, builtin, ...(requiredHostControl ? {hostControl: requiredHostControl} : {})}))
    }
    return entryLayer(freezeEntry({target, kind: 'builtin', source: layer.source, ...(requiredHostControl ? {hostControl: requiredHostControl} : {})}))
  }
  if (layer.choice.kind === 'host') return hostChoiceResult(target, layer.source, layer.choice.ref, requiredAction)
  return pluginChoiceResult(target, layer.source, layer.choice.ref, catalog, requiredAction, requiredHostControl)
}

function resolveTargetDetailed(target: string, intents: VisualIntents, catalog: VisualCatalog, deviceKeys: readonly string[], requiredActions: ReadonlyMap<string, string>, presetDefaults: ReadonlyMap<string, PresetDefault>, allowPresetDefaults: boolean, localPreset: boolean): TargetResolution {
  if (catalog.context.protectedTargets.includes(target) || catalog.context.protectedTargets.includes('*')) {
    return {entry: builtinEntry(target, 'host_protected'), rank: RANK_BUILTIN, local: false}
  }
  const presetDefault = allowPresetDefaults ? presetDefaults.get(target) : undefined
  const barrier = hasExplicitBuiltinPreset(intents, deviceKeys)
  const layers = collectTargetLayers(intents, target, deviceKeys, presetDefault, allowPresetDefaults, localPreset)
  const requiredAction = target.startsWith('region:') ? requiredActions.get(target.slice(7)) : undefined
  const requiredHostControl = requiredAction ? `host/controls/${requiredAction}` : undefined
  if (barrier && !layers.length) return {entry: builtinEntry(target, undefined, 'builtin', requiredHostControl), rank: RANK_BUILTIN, local: false}
  let firstReason: VisualUnavailableReason | undefined
  for (const layer of layers) {
    const outcome = evaluateLayer(target, layer, catalog, requiredAction, requiredHostControl)
    if (outcome.kind === 'entry') return {entry: outcome.entry, rank: layer.rank, local: layer.local}
    firstReason ??= outcome.reason
  }
  firstReason ??= presetDefault?.reason ?? 'fallback'
  return {entry: builtinEntry(target, firstReason, 'builtin', requiredHostControl), rank: RANK_BUILTIN, local: false}
}

function presetDependencyAllowed(record: VisualContributionRecord, namespace: string, platform: string) {
  return namespace === record.plugin || dependencyAllowed(record.extension.manifest, namespace, platform)
}

function addPresetLayoutDefault(catalog: VisualCatalog, record: VisualContributionRecord, layout: string, platform: string, defaults: Map<string, PresetDefault>) {
  const parsed = parseVisualReference(layout)
  if (parsed?.kind !== 'plugin' || parsed.category !== 'layouts') return
  if (!presetDependencyAllowed(record, parsed.namespace, platform)) return
  const assessment = catalog.assess(layout)
  if (!assessment.ok) return
  const surface = assessment.record.document.surface
  if (typeof surface !== 'string') return
  defaults.set(visualLayoutTarget(surface), {choice: {kind: 'plugin', ref: layout}})
}

function addPresetBindingDefault(catalog: VisualCatalog, record: VisualContributionRecord, region: string, reference: string, platform: string, defaults: Map<string, PresetDefault>) {
  const target = normalizeVisualTarget(region)
  if (!target || !target.startsWith('region:')) return
  const parsed = parseVisualReference(reference)
  if (!parsed) {
    defaults.set(target, {reason: 'reference_denied'})
    return
  }
  if (parsed.kind === 'host') {
    defaults.set(target, {choice: {kind: 'host', ref: parsed.reference}})
    return
  }
  if (parsed.category !== 'effects' && parsed.category !== 'widgets') {
    defaults.set(target, {reason: 'reference_denied'})
    return
  }
  if (!presetDependencyAllowed(record, parsed.namespace, platform)) {
    defaults.set(target, {reason: 'reference_denied'})
    return
  }
  const assessment = catalog.assess(parsed.reference)
  if (!assessment.ok) {
    defaults.set(target, {reason: assessment.reason})
    return
  }
  defaults.set(target, {choice: {kind: 'plugin', ref: parsed.reference}})
}

function presetDefaultsFrom(catalog: VisualCatalog, presetEntry: VisualEffectiveEntry, platform: string) {
  const defaults = new Map<string, PresetDefault>()
  if (presetEntry.kind !== 'plugin' || presetEntry.category !== 'presets' || !presetEntry.reference) return {defaults, preset: undefined}
  const presetRecord = catalog.assess(presetEntry.reference)
  if (!presetRecord.ok) return {defaults, preset: undefined}
  const merged = mergePresetDocument(presetRecord.record.document, platform)
  if (merged.layout) addPresetLayoutDefault(catalog, presetRecord.record, merged.layout, platform, defaults)
  for (const [region, reference] of Object.entries(merged.bindings)) addPresetBindingDefault(catalog, presetRecord.record, region, reference, platform, defaults)
  const preset: ActiveVisualPreset = Object.freeze({
    reference: presetRecord.record.reference,
    plugin: presetRecord.record.plugin,
    id: presetRecord.record.id,
    title: presetRecord.record.title,
    digest: presetRecord.record.digest,
    params: Object.freeze({...merged.params}),
    ...(() => {
      try {
        const options = parseVisualPresetOptions(presetRecord.record.document)
        return options.length ? {options} : {}
      } catch {
        return {}
      }
    })(),
    ...(merged.layout ? {layout: merged.layout} : {}),
    bindings: Object.freeze({...merged.bindings})
  })
  return {defaults, preset}
}

function collectTargetSet(intents: VisualIntents, deviceKeys: readonly string[]) {
  const targets = new Set<string>()
  const addTargets = (map: Readonly<Record<string, VisualChoice>> | undefined) => {
    if (!map) return
    for (const key of Object.keys(map)) {
      const target = normalizeVisualTarget(key)
      if (target) targets.add(target)
    }
  }
  addTargets(intents.regions)
  addTargets(intents.global)
  for (const key of deviceKeys) {
    addTargets(intents.devices[key])
    addTargets(intents.inheritedDevices?.[key])
  }
  return targets
}

function applyLayoutRequiredActions(entry: VisualEffectiveEntry, requiredActions: Map<string, string>) {
  if (entry.kind === 'plugin' && entry.category === 'layouts' && entry.document) {
    for (const [region, action] of layoutRequiredActions(entry.document)) requiredActions.set(region, action)
    return
  }
  if (entry.kind === 'builtin' && entry.builtin) {
    const record = getVisualBuiltinLayout(entry.builtin.surface, entry.builtin.version)
    for (const region of record?.regions ?? []) if (region.requiredAction) requiredActions.set(region.id, region.requiredAction)
  }
}

function resolveLayoutTargets(targets: ReadonlySet<string>, intents: VisualIntents, catalog: VisualCatalog, deviceKeys: readonly string[], defaults: ReadonlyMap<string, PresetDefault>, allowPresetDefaults: boolean, localPreset: boolean, entries: Map<string, VisualEffectiveEntry>, ranks: Map<string, number>) {
  const requiredActions = new Map<string, string>()
  const layoutTargets = [...targets].filter(target => target.startsWith('layout:')).sort(compareText)
  for (const target of layoutTargets) {
    const resolved = resolveTargetDetailed(target, intents, catalog, deviceKeys, new Map(), defaults, allowPresetDefaults, localPreset)
    entries.set(target, resolved.entry)
    ranks.set(target, resolved.rank)
    applyLayoutRequiredActions(resolved.entry, requiredActions)
  }
  return requiredActions
}

function resolveRemainingTargets(
  targets: ReadonlySet<string>,
  intents: VisualIntents,
  catalog: VisualCatalog,
  deviceKeys: readonly string[],
  defaults: ReadonlyMap<string, PresetDefault>,
  allowPresetDefaults: boolean,
  localPreset: boolean,
  requiredActions: ReadonlyMap<string, string>,
  entries: Map<string, VisualEffectiveEntry>,
  ranks: Map<string, number>
) {
  const remaining = [...targets].filter(target => target !== VISUAL_TARGET_PRESET && !target.startsWith('layout:')).sort(compareText)
  for (const target of remaining) {
    const resolved = resolveTargetDetailed(target, intents, catalog, deviceKeys, requiredActions, defaults, allowPresetDefaults, localPreset)
    entries.set(target, resolved.entry)
    ranks.set(target, resolved.rank)
  }
}

export function resolveVisualSelection(input: {readonly intents: VisualIntents; readonly extensions: readonly VisualExtension[]; readonly documents: ReadonlyMap<string, VisualDocumentInput>; readonly context: VisualResolutionContext; readonly revision?: number}): VisualSelectionSnapshot {
  return resolveCatalogSelection(buildVisualCatalog(input), input.intents, input.revision)
}

type InlineComponentQueueItem = {readonly record: VisualContributionRecord; readonly source: VisualSource}

function seedInlineComponentQueue(catalog: VisualCatalog, entries: ReadonlyMap<string, VisualEffectiveEntry>) {
  const visited = new Set<string>()
  const queue: InlineComponentQueueItem[] = []
  const orderedEntries = [...entries.values()].sort((left, right) => compareText(left.target, right.target))
  for (const entry of orderedEntries) {
    if (entry.kind !== 'plugin' || (entry.category !== 'layouts' && entry.category !== 'widgets') || !entry.reference) continue
    const record = catalog.records.get(entry.reference)
    if (!record || visited.has(record.reference)) continue
    visited.add(record.reference)
    queue.push({record, source: entry.source})
  }
  return {visited, queue}
}

function resolveInlineChildWidget(catalog: VisualCatalog, parent: VisualContributionRecord, childReference: string): VisualContributionRecord | undefined {
  const parsed = parseVisualReference(childReference)
  if (!parsed || parsed.kind !== 'plugin' || parsed.category !== 'widgets') return undefined
  if (!dependencyAllowed(parent.extension.manifest, parsed.namespace, catalog.context.platform)) return undefined
  const assessment = catalog.assess(parsed.reference)
  if (!assessment.ok) return undefined
  const selected = selectCapabilityProvider(catalog.providers, {preference: {kind: 'plugin', provider: parsed.namespace, id: parsed.id}, allowBuiltIn: false})
  return selected.status === 'selected' && selected.provider.record === assessment.record ? selected.provider.record : undefined
}

function resolveInlineComponents(catalog: VisualCatalog, entries: ReadonlyMap<string, VisualEffectiveEntry>): Readonly<Record<string, VisualEffectiveEntry>> | undefined {
  const resolved = new Map<string, VisualEffectiveEntry>()
  const {visited, queue} = seedInlineComponentQueue(catalog, entries)
  for (let index = 0; index < queue.length; index += 1) {
    const {record, source} = queue[index]
    for (const childReference of collectDocumentReferences(record.category, record.document)) {
      if (resolved.has(childReference)) continue
      const child = resolveInlineChildWidget(catalog, record, childReference)
      if (!child) continue
      resolved.set(child.reference, pluginEntry(`component:${child.reference}`, source, child))
      if (!visited.has(child.reference)) {
        visited.add(child.reference)
        queue.push({record: child, source})
      }
    }
  }
  if (!resolved.size) return undefined
  const ordered = [...resolved.entries()].sort(([left], [right]) => compareText(left, right))
  return Object.freeze(Object.fromEntries(ordered))
}

export function findVisualComponentEntry(snapshot: VisualSelectionSnapshot, reference: string): VisualEffectiveEntry | undefined {
  const direct = snapshot.components?.[reference]
  if (direct && direct.kind === 'plugin' && direct.category === 'widgets' && direct.document) return direct
  for (const entry of snapshot.entries) {
    if (entry.kind === 'plugin' && entry.category === 'widgets' && entry.document && entry.reference === reference) return entry
  }
  return undefined
}

/** Multiple independent previews can share validation of the same package. */
export function resolveCatalogSelection(catalog: VisualCatalog, choices: VisualIntents, revision = 0): VisualSelectionSnapshot {
  const intents = normalizeVisualIntents(choices)
  const context = catalog.context
  const deviceKeys = visualDeviceKeys({platform: context.platform, device: context.device, window: context.window})
  const targets = collectTargetSet(intents, deviceKeys)
  const presetIntent = targets.has(VISUAL_TARGET_PRESET)
  const entries = new Map<string, VisualEffectiveEntry>()
  const ranks = new Map<string, number>()
  if (presetIntent) {
    targets.add(VISUAL_TARGET_PRESET)
    const emptyDefaults = new Map<string, PresetDefault>()
    const presetResolution = resolveTargetDetailed(VISUAL_TARGET_PRESET, intents, catalog, deviceKeys, new Map(), emptyDefaults, false, false)
    entries.set(VISUAL_TARGET_PRESET, presetResolution.entry)
    ranks.set(VISUAL_TARGET_PRESET, presetResolution.rank)
    const {defaults, preset} = presetDefaultsFrom(catalog, presetResolution.entry, context.platform)
    const localPreset = Boolean(preset) && presetResolution.local
    for (const target of defaults.keys()) targets.add(target)
    const requiredActions = resolveLayoutTargets(targets, intents, catalog, deviceKeys, defaults, true, localPreset, entries, ranks)
    resolveRemainingTargets(targets, intents, catalog, deviceKeys, defaults, true, localPreset, requiredActions, entries, ranks)
    const components = resolveInlineComponents(catalog, entries)
    return freezeSnapshot(intents, context, revision, entries, preset, [], ranks, components)
  }
  const emptyDefaults = new Map<string, PresetDefault>()
  const requiredActions = resolveLayoutTargets(targets, intents, catalog, deviceKeys, emptyDefaults, false, false, entries, ranks)
  resolveRemainingTargets(targets, intents, catalog, deviceKeys, emptyDefaults, false, false, requiredActions, entries, ranks)
  const components = resolveInlineComponents(catalog, entries)
  return freezeSnapshot(intents, context, revision, entries, undefined, [], ranks, components)
}

function freezeSnapshot(
  intents: VisualIntents,
  context: Required<Pick<VisualResolutionContext, 'platform' | 'device' | 'reducedMotion'>> & {readonly window: string},
  revision: number,
  entriesMap: Map<string, VisualEffectiveEntry>,
  preset: ActiveVisualPreset | undefined,
  conflicts: VisualTransitionConflict[],
  ranks: ReadonlyMap<string, number>,
  components?: Readonly<Record<string, VisualEffectiveEntry>>
): VisualSelectionSnapshot {
  const groups = new Map<string, VisualEffectiveEntry[]>()
  for (const entry of entriesMap.values()) {
    if (entry.kind !== 'plugin' || entry.category !== 'effects' || !entry.route) continue
    if (![...NAVIGATION_ROLES].some(role => entry.route!.startsWith(`${role}.`))) continue
    const list = groups.get(entry.route) ?? []
    list.push(entry)
    groups.set(entry.route, list)
  }
  const nextConflicts = [...conflicts]
  for (const [route, group] of [...groups].sort(([left], [right]) => compareText(left, right))) {
    if (group.length <= 1) continue
    const ordered = [...group].sort((left, right) => (ranks.get(left.target) ?? RANK_BUILTIN) - (ranks.get(right.target) ?? RANK_BUILTIN) || compareText(left.target, right.target) || compareText(left.reference ?? '', right.reference ?? ''))
    const kept = ordered[0]
    for (const dropped of ordered.slice(1)) {
      entriesMap.set(dropped.target, builtinEntry(dropped.target, 'duplicate_transition'))
      nextConflicts.push(Object.freeze({route, kept: kept.reference ?? kept.target, dropped: dropped.reference ?? dropped.target, target: dropped.target}))
    }
  }
  const entries = [...entriesMap.values()].sort((left, right) => compareText(left.target, right.target)).map(entry => freezeEntry(entry))
  const byTarget = Object.freeze(Object.fromEntries(entries.map(entry => [entry.target, entry])))
  return Object.freeze({
    revision,
    platform: context.platform,
    device: context.device,
    ...(context.window !== VISUAL_DEVICE_MAIN_WINDOW ? {window: context.window} : {}),
    reducedMotion: context.reducedMotion,
    intents,
    entries: Object.freeze(entries),
    byTarget,
    ...(components ? {components} : {}),
    ...(preset ? {preset} : {}),
    conflicts: Object.freeze(nextConflicts)
  })
}

export function emptyVisualSelection(intents: VisualIntents, context: VisualResolutionContext, revision = 0): VisualSelectionSnapshot {
  const normalized = normalizeContext(context)
  const safeIntents = normalizeVisualIntents(intents)
  return Object.freeze({
    revision,
    platform: normalized.platform,
    device: normalized.device,
    ...(normalized.window !== VISUAL_DEVICE_MAIN_WINDOW ? {window: normalized.window} : {}),
    reducedMotion: normalized.reducedMotion,
    intents: safeIntents,
    entries: EMPTY_ENTRIES,
    byTarget: EMPTY_BY_TARGET,
    conflicts: EMPTY_CONFLICTS
  })
}

const EMPTY_ENTRIES: readonly VisualEffectiveEntry[] = Object.freeze([])
const EMPTY_BY_TARGET: Readonly<Record<string, VisualEffectiveEntry>> = Object.freeze({})
const EMPTY_CONFLICTS: readonly VisualTransitionConflict[] = Object.freeze([])

export function visualIntentPluginReferences(intents: VisualIntents, context: VisualResolutionContext): string[] {
  const normalized = normalizeVisualIntents(intents)
  const normalizedContext = normalizeContext(context)
  const deviceKeys = visualDeviceKeys({platform: normalizedContext.platform, device: normalizedContext.device, window: normalizedContext.window})
  const references = new Set<string>()
  const add = (map: Readonly<Record<string, VisualChoice>> | undefined) => {
    if (!map) return
    for (const [target, choice] of Object.entries(map)) {
      if (!normalizeVisualTarget(target)) continue
      if (choice.kind === 'plugin') {
        const parsed = parseVisualReference(choice.ref)
        if (parsed?.kind === 'plugin') references.add(parsed.reference)
      }
    }
  }
  add(normalized.regions)
  add(normalized.global)
  for (const key of deviceKeys) {
    add(normalized.devices[key])
    add(normalized.inheritedDevices?.[key])
  }
  return [...references].sort(compareText)
}

export function collectTransitiveVisualReferences(category: VisualCategory, document: Record<string, unknown>, platform: string): string[] {
  const references = category === 'presets' ? collectPresetPlatformReferences(document, platform) : collectDocumentReferences(category, document)
  return references.filter(reference => parseVisualReference(reference)?.kind === 'plugin').sort(compareText)
}

export function assessVisualAvailability(input: {available: boolean; authorized: boolean; executionValid?: boolean; reason?: VisualUnavailableReason}) {
  return assessCapabilityAccess({
    available: input.available,
    authorized: input.authorized,
    executionValid: input.executionValid ?? true,
    ...(input.reason ? {reason: input.reason} : {})
  })
}

export const VISUAL_LIMITS = Object.freeze({maxIntentEntries: MAX_INTENT_ENTRIES, maxDocumentRefs: MAX_DOCUMENT_REFS, maxDepth: VISUAL.limits.depth, categories: CATEGORIES, surfaces: SURFACES})
