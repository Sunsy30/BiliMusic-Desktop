// Thin adapter between R27 selection / R28 presentation and the R29 host wiring.
// Authorization always comes from the current host extension entry for the
// selected plugin + digest (including its real manifest and grants), never from
// actions inferred out of the document itself.
import {compileVisualEffect, compileVisualWidget, visualActionSpec, type CompiledEffect, type CompiledWidget, type VisualManifestLike} from '../visual/compiler'
import {getVisualComposition} from '../visual/composition'
import {resolveVisualEffectiveAppearance, visualEffectiveTargetParams} from '../visual/optionBindings'
import {createLocalActionGateway, type VisualLocalActionGateway, type VisualLocalActionGatewayOptions} from '../visual/gesture'
import {getVisualExtension, getVisualSelection, isVisualSelectionCurrent} from '../visual/host'
import {getSharedVisualScheduler, type VisualFrameScheduler} from '../visual/sampler'
import type {VisualSchedulerScope} from '../visual/motion'
import {normalizeVisualTarget, type VisualEffectiveEntry, type VisualExtension, type VisualSelectionSnapshot} from '../visual/rules'

export type VisualEffectLookup = {
  readonly role?: string
  readonly intent?: string
  readonly driver?: string
  readonly region?: string
}

export type VisualWidgetLookup = {
  readonly surface?: string
  readonly region?: string
  readonly action?: string
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function regionTarget(region: string): string | undefined {
  return normalizeVisualTarget(region.startsWith('region:') ? region : `region:${region}`) ?? undefined
}

export function visualNavigationTarget(lookup: {readonly region?: string; readonly role?: string; readonly intent?: string}): string | undefined {
  if (lookup.region) return regionTarget(lookup.region)
  if (lookup.role && lookup.intent) return regionTarget(`${lookup.role}.${lookup.intent}`)
  if (lookup.role) return regionTarget(lookup.role)
  return undefined
}

function documentPlatforms(entry: VisualEffectiveEntry, extension: VisualExtension): readonly string[] {
  const document = entry.document
  const fromDocument = document && Array.isArray(document.platforms) ? document.platforms.filter((item): item is string => typeof item === 'string') : []
  if (fromDocument.length) return fromDocument
  return extension.manifest.platforms ?? []
}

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

function actionScopeAllowed(scope: unknown, action: string): boolean {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) || !Object.hasOwn(scope, 'actions')) return true
  const actions = (scope as {readonly actions?: unknown}).actions
  if (!Array.isArray(actions)) return false
  const short = action.slice(action.lastIndexOf('.') + 1)
  const candidates = [action, ...(ACTION_SCOPE_CANDIDATES[action] ?? [short])]
  return actions.some(entry => typeof entry === 'string' && candidates.includes(entry))
}

function actionPermissionAllowed(extension: VisualExtension, action: string, platform?: string): boolean {
  const permission = visualActionSpec(action)?.permission
  if (!permission) return true
  const request = extension.manifest.permissions?.find(item => item.name === permission && item.required !== false)
  if (!request) return false
  if (platform && request.platforms && request.platforms.length && !request.platforms.includes(platform)) return false
  const grant = extension.grants?.find(item => item && item.name === permission)
  if (!grant) return false
  const requestScope = (request as typeof request & {readonly scope?: unknown}).scope
  return actionScopeAllowed(grant.scope ?? requestScope, action)
}

function grantsAllowDocument(extension: VisualExtension, entry: VisualEffectiveEntry, platform?: string): boolean {
  const document = record(entry.document)
  if (!document) return false
  const gestures = Array.isArray(document.gestures) ? document.gestures : []
  for (const gesture of gestures) {
    const item = record(gesture)
    const bindings = Array.isArray(item?.bindings) ? item.bindings : []
    for (const binding of bindings) {
      const action = record(binding)?.action
      if (typeof action === 'string' && !actionPermissionAllowed(extension, action, platform)) return false
    }
  }
  return true
}

// Returns the currently active extension only when its digest matches the
// selection entry, its real manifest declares the document's action permissions
// and the host still holds matching grants. Revocation, account switches and
// explicit off/fallback selections therefore never resolve to a stale plugin.
export function visualExtensionForEntry(entry: VisualEffectiveEntry | undefined, snapshot?: VisualSelectionSnapshot): VisualExtension | undefined {
  if (!entry || entry.kind !== 'plugin' || !entry.plugin || !entry.document) return undefined
  if (snapshot && !isVisualSelectionCurrent(snapshot)) return undefined
  const extension = getVisualExtension(entry.plugin, entry.digest)
  if (!extension) return undefined
  const platform = snapshot?.platform
  if (platform) {
    const platforms = documentPlatforms(entry, extension)
    if (platforms.length && !platforms.includes(platform)) return undefined
    const manifestPlatforms = extension.manifest.platforms
    if (manifestPlatforms && manifestPlatforms.length && !manifestPlatforms.includes(platform)) return undefined
  }
  if (!grantsAllowDocument(extension, entry, platform)) return undefined
  return extension
}

export function visualManifestForEntry(entry: VisualEffectiveEntry, snapshot?: VisualSelectionSnapshot): VisualManifestLike | undefined {
  return visualExtensionForEntry(entry, snapshot)?.manifest
}

function effectDocumentMatches(document: Record<string, unknown>, lookup: VisualEffectLookup): boolean {
  const match = record(document.match)
  if (lookup.role && match?.role !== lookup.role) return false
  if (lookup.intent !== undefined && match?.intent !== undefined && match.intent !== lookup.intent) return false
  if (lookup.driver && document.driver !== lookup.driver) return false
  if (lookup.region && match?.region !== undefined && match.region !== lookup.region) return false
  return true
}

function documentSurfaces(document: Record<string, unknown>): string[] {
  if (Array.isArray(document.surfaces)) return document.surfaces.filter((item): item is string => typeof item === 'string')
  return typeof document.surface === 'string' ? [document.surface] : []
}

function documentHasAction(document: Record<string, unknown>, action: string): boolean {
  const gestures = Array.isArray(document.gestures) ? document.gestures : []
  for (const gesture of gestures) {
    const bindings = Array.isArray(record(gesture)?.bindings) ? (record(gesture)?.bindings as unknown[]) : []
    for (const binding of bindings) if (record(binding)?.action === action) return true
  }
  return false
}

export function visualWidgetEntryMatches(entry: VisualEffectiveEntry, lookup: VisualWidgetLookup = {}): boolean {
  const document = record(entry.document)
  if (!document || entry.kind !== 'plugin' || entry.category !== 'widgets') return false
  const surfaces = documentSurfaces(document)
  if (lookup.surface && surfaces.length && !surfaces.includes(lookup.surface)) return false
  if (lookup.action && !documentHasAction(document, lookup.action)) return false
  return true
}

function selectedEntry(snapshot: VisualSelectionSnapshot | undefined, target: string | undefined): VisualEffectiveEntry | undefined {
  if (!snapshot || !target || !isVisualSelectionCurrent(snapshot)) return undefined
  return snapshot.byTarget[target]
}

function effectiveEntryParams(snapshot: VisualSelectionSnapshot, entry: VisualEffectiveEntry): Readonly<Record<string, unknown>> {
  if (snapshot.resolvedParams && Object.hasOwn(snapshot.resolvedParams, entry.target)) return snapshot.resolvedParams[entry.target]
  const appearance = resolveVisualEffectiveAppearance(snapshot, getVisualComposition())
  return visualEffectiveTargetParams(appearance, entry.target) ?? appearance.params
}

export function findVisualEffectEntry(snapshot: VisualSelectionSnapshot | undefined, lookup: VisualEffectLookup): VisualEffectiveEntry | undefined {
  const target = visualNavigationTarget(lookup)
  if (!target) return undefined
  const entry = selectedEntry(snapshot, target)
  if (!entry || entry.kind !== 'plugin' || entry.category !== 'effects' || !entry.document) return undefined
  if (!effectDocumentMatches(record(entry.document) ?? {}, lookup)) return undefined
  return visualExtensionForEntry(entry, snapshot) ? entry : undefined
}

export function compileVisualEffectEntry(snapshot: VisualSelectionSnapshot | undefined, entry: VisualEffectiveEntry, params?: Readonly<Record<string, unknown>>): CompiledEffect | undefined {
  if (!snapshot || !entry || entry.kind !== 'plugin' || entry.category !== 'effects' || !entry.document) return undefined
  const extension = visualExtensionForEntry(entry, snapshot)
  if (!extension) return undefined
  try {
    return compileVisualEffect(entry.document, {
      manifest: extension.manifest,
      params: params ?? effectiveEntryParams(snapshot, entry)
    })
  } catch {
    return undefined
  }
}

export function resolveVisualEffect(snapshot: VisualSelectionSnapshot | undefined, lookup: VisualEffectLookup): {readonly entry: VisualEffectiveEntry; readonly compiled: CompiledEffect} | undefined {
  const entry = findVisualEffectEntry(snapshot, lookup)
  if (!entry) return undefined
  const compiled = compileVisualEffectEntry(snapshot, entry)
  return compiled ? {entry, compiled} : undefined
}

export function findVisualWidgetEntry(snapshot: VisualSelectionSnapshot | undefined, lookup: VisualWidgetLookup = {}): VisualEffectiveEntry | undefined {
  if (lookup.region) {
    const target = regionTarget(lookup.region)
    const entry = selectedEntry(snapshot, target)
    if (!entry || entry.kind !== 'plugin' || entry.category !== 'widgets') return undefined
    if (!visualWidgetEntryMatches(entry, lookup)) return undefined
    return visualExtensionForEntry(entry, snapshot) ? entry : undefined
  }
  // Without an explicit region only accept the single unambiguous selected
  // widget. Any other region entry (including explicit off/fallback) blocks
  // the global lookup so another region's candidate can never bypass it.
  if (!snapshot || !isVisualSelectionCurrent(snapshot)) return undefined
  const regionEntries = snapshot.entries.filter(entry => entry.target.startsWith('region:'))
  if (regionEntries.length !== 1) return undefined
  const entry = regionEntries[0]
  if (entry.kind !== 'plugin' || entry.category !== 'widgets') return undefined
  if (!visualWidgetEntryMatches(entry, lookup)) return undefined
  return visualExtensionForEntry(entry, snapshot) ? entry : undefined
}

export function compileVisualWidgetEntry(snapshot: VisualSelectionSnapshot | undefined, entry: VisualEffectiveEntry, params?: Readonly<Record<string, unknown>>): CompiledWidget | undefined {
  if (!snapshot || !entry || entry.kind !== 'plugin' || entry.category !== 'widgets' || !entry.document) return undefined
  const extension = visualExtensionForEntry(entry, snapshot)
  if (!extension) return undefined
  try {
    return compileVisualWidget(entry.document, {
      manifest: extension.manifest,
      params: params ?? effectiveEntryParams(snapshot, entry)
    })
  } catch {
    return undefined
  }
}

export function resolveVisualWidget(snapshot: VisualSelectionSnapshot | undefined, lookup: VisualWidgetLookup = {}): {readonly entry: VisualEffectiveEntry; readonly compiled: CompiledWidget} | undefined {
  const entry = findVisualWidgetEntry(snapshot, lookup)
  if (!entry) return undefined
  const compiled = compileVisualWidgetEntry(snapshot, entry)
  return compiled ? {entry, compiled} : undefined
}

export function createEntryActionGateway(entry: VisualEffectiveEntry, snapshot: VisualSelectionSnapshot | undefined, options: Omit<VisualLocalActionGatewayOptions, 'manifest' | 'platforms'>): VisualLocalActionGateway {
  return createLocalActionGateway({
    ...options,
    manifest: visualManifestForEntry(entry, snapshot),
    platforms: snapshot ? [snapshot.platform] : undefined
  })
}

export function sharedVisualScheduler(scope?: VisualSchedulerScope): VisualFrameScheduler {
  return getSharedVisualScheduler(scope)
}

export function currentVisualSelection(): VisualSelectionSnapshot {
  return getVisualSelection()
}
