import {getVisualLayoutFullOverride, resolveVisualParamsWithSources, type VisualComposition} from './composition'
import {getVisualBuiltinLayout, resolveVisualBuiltinLayout, resolveVisualLayout, type ResolvedVisualLayout, type VisualBuiltinLayoutReference, type VisualLayoutDocument, type VisualLayoutOverride, type VisualLayoutValue} from './layout'
import {applyVisualOptionRegionsToLayout, resolveVisualEffectiveAppearance, unhideOptionRegionsInLayout, type VisualEffectiveAppearance} from './optionBindings'
import {resolveVisualLayoutRuntime, type VisualLayoutRuntimeAdjustment} from './layoutAdjustments'
import {visualLayoutTarget, type VisualEffectiveEntry, type VisualSelectionSnapshot} from './rules'
import {VISUAL_LAYOUT_TOKEN_PARAM_KEYS} from './slotContract'

const LEGACY_LAYOUT_TOKEN_KEYS: ReadonlySet<string> = new Set(VISUAL_LAYOUT_TOKEN_PARAM_KEYS)

function appearanceForExplicitBuiltinSurface(snapshot: VisualSelectionSnapshot | undefined, composition: VisualComposition, appearance: VisualEffectiveAppearance, entry: VisualEffectiveEntry): VisualEffectiveAppearance {
  if (entry.kind !== 'builtin' || entry.source !== 'device') return appearance
  const {sources} = resolveVisualParamsWithSources(snapshot, composition)
  let changed = false
  const nextParams: Record<string, VisualLayoutValue> = {}
  for (const [key, value] of Object.entries(appearance.params)) {
    if (LEGACY_LAYOUT_TOKEN_KEYS.has(key) && sources[key] === 'legacy') {
      changed = true
      continue
    }
    nextParams[key] = value
  }
  if (!changed) return appearance
  return Object.freeze({...appearance, params: Object.freeze(nextParams)})
}

export type ResolvedVisualSurface = {
  readonly snapshot: VisualSelectionSnapshot
  readonly target: string
  readonly surface: string
  readonly layoutRef: string
  readonly resolved: ResolvedVisualLayout
  readonly override?: VisualLayoutOverride
  readonly params: Readonly<Record<string, VisualLayoutValue>>
  readonly appearance: VisualEffectiveAppearance
  readonly adjustmentReport?: VisualLayoutRuntimeAdjustment
}

export type ResolvedVisualSurfaceLayout = {
  readonly snapshot?: VisualSelectionSnapshot
  readonly target: string
  readonly surface: string
  readonly layoutRef: string
  readonly entry: VisualEffectiveEntry
  readonly resolved: ResolvedVisualLayout
  readonly layout: VisualLayoutDocument
  readonly override?: VisualLayoutOverride
  readonly params: Readonly<Record<string, VisualLayoutValue>>
  readonly appearance: VisualEffectiveAppearance
  readonly builtin?: VisualBuiltinLayoutReference
  readonly base?: VisualBuiltinLayoutReference
  readonly explicit: boolean
  readonly origin: 'selection' | 'builtin-fallback' | 'builtin-default'
  readonly adjustmentReport?: VisualLayoutRuntimeAdjustment
}

const EMPTY_COMPOSITION: VisualComposition = Object.freeze({version: 1 as const, params: Object.freeze({}), layouts: Object.freeze({})})

export const VISUAL_SURFACE_LAYOUT_CANDIDATES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  player: Object.freeze(['layout:player']),
  'player-bar': Object.freeze(['layout:player-bar']),
  'compact-player': Object.freeze(['layout:compact-player', 'layout:player']),
  lyrics: Object.freeze(['layout:lyrics', 'layout:player']),
  immersive: Object.freeze(['layout:immersive', 'layout:player']),
  'mini-player': Object.freeze(['layout:mini-player']),
  'mini-player-window': Object.freeze(['layout:mini-player-window']),
  'floating-lyrics': Object.freeze(['layout:floating-lyrics']),
  'large-screen': Object.freeze(['layout:large-screen']),
  'large-screen-dock': Object.freeze(['layout:large-screen-dock'])
})

export function visualSurfaceLayoutTargets(surface: string): readonly string[] {
  if (Object.hasOwn(VISUAL_SURFACE_LAYOUT_CANDIDATES, surface)) return VISUAL_SURFACE_LAYOUT_CANDIDATES[surface]
  return Object.freeze([visualLayoutTarget(surface)])
}

function applyCompositionLayout(layout: VisualLayoutDocument, layoutRef: string, target: string, composition: VisualComposition, snapshot: VisualSelectionSnapshot | undefined): {readonly layout: VisualLayoutDocument; readonly override?: VisualLayoutOverride; readonly report: VisualLayoutRuntimeAdjustment} {
  const legacy = snapshot ? getVisualLayoutFullOverride(composition, target, snapshot.device, snapshot.window) : undefined
  const platform = snapshot?.platform
  const device = snapshot?.device
  const windowName = snapshot?.window
  const runtime = resolveVisualLayoutRuntime({
    layout,
    layoutRef,
    target,
    ...(composition.adjustments ? {adjustments: composition.adjustments} : {}),
    ...(legacy ? {legacyOverride: legacy} : {}),
    ...(platform ? {platform} : {}),
    ...(device ? {device} : {}),
    ...(windowName ? {window: windowName} : {})
  })
  return {
    layout: runtime.layout,
    ...(runtime.override ? {override: runtime.override} : {}),
    report: runtime.adjustment
  }
}

/** Resolve the first configured layout target for a host surface, preserving the
 * caller's original rendering path when none of the targets is available. */
export function resolveVisualSurface(snapshot: VisualSelectionSnapshot | undefined, composition: VisualComposition, targets: readonly string[], surface: string): ResolvedVisualSurface | undefined {
  if (!snapshot) return undefined
  const appearance = resolveVisualEffectiveAppearance(snapshot, composition)
  for (const target of targets) {
    const resolved = resolveVisualLayout(snapshot, target)
    if (!resolved) continue
    const layoutRef = resolved.entry.reference ?? ''
    const applied = applyCompositionLayout(resolved.layout, layoutRef, target, composition, snapshot)
    const layout = applyVisualOptionRegionsToLayout(applied.layout, target, layoutRef, appearance)
    return {
      snapshot,
      target,
      surface,
      layoutRef,
      resolved: {...resolved, layout},
      ...(applied.override ? {override: applied.override} : {}),
      params: appearance.params,
      appearance,
      adjustmentReport: applied.report
    }
  }
  return undefined
}

/** R41 entry point: resolve a host surface with candidate rules and the
 * versioned built-in catalog, including snapshot-free offline resolution. */
export function resolveVisualSurfaceLayout(snapshot: VisualSelectionSnapshot | undefined, composition: VisualComposition | undefined, surface: string, options?: {readonly targets?: readonly string[]}): ResolvedVisualSurfaceLayout | undefined
export function resolveVisualSurfaceLayout(snapshot: VisualSelectionSnapshot | undefined, composition: VisualComposition | undefined, targets: readonly string[], surface: string): ResolvedVisualSurfaceLayout | undefined
// eslint-disable-next-line sonarjs/cognitive-complexity -- Surface resolution applies candidates, explicit defaults and built-in fallback in one ordered entry point.
export function resolveVisualSurfaceLayout(snapshot: VisualSelectionSnapshot | undefined, composition: VisualComposition | undefined, surfaceOrTargets: string | readonly string[], optionsOrSurface?: string | {readonly targets?: readonly string[]}): ResolvedVisualSurfaceLayout | undefined {
  let surface: string
  let targets: readonly string[]
  if (typeof surfaceOrTargets === 'string') {
    surface = surfaceOrTargets
    const options = typeof optionsOrSurface === 'object' && optionsOrSurface ? optionsOrSurface : {}
    targets = options.targets ?? visualSurfaceLayoutTargets(surface)
  } else {
    targets = surfaceOrTargets
    surface = typeof optionsOrSurface === 'string' ? optionsOrSurface : ''
  }
  const effectiveComposition = composition ?? EMPTY_COMPOSITION
  const appearance = resolveVisualEffectiveAppearance(snapshot, effectiveComposition)
  const params = appearance.params
  let fallbackEntry: VisualEffectiveEntry | undefined
  for (const target of targets) {
    const entry = snapshot?.byTarget[target]
    if (!entry) continue
    // Standalone plugin pages own their controls. A built-in (or a derived
    // tree) must match the slots supplied by the compact host, even when
    // another surface was explicitly reset or its plugin is unavailable.
    if (surface === 'compact-player' && target !== visualLayoutTarget(surface) && (entry.kind === 'builtin' || entry.base)) continue
    // An off target keeps the legacy candidate path moving and, when nothing
    // else is selected, falls through to the trusted built-in below instead of
    // leaving the player surface empty.
    if (entry.kind === 'off') continue
    // A built-in entry created because an earlier candidate failed is only a
    // fallback marker, not an explicit default: keep evaluating later
    // candidates, then prefer the explicit target's trusted fallback metadata
    // when no later candidate is selected.
    if (entry.kind === 'builtin' && entry.source === 'builtin' && entry.reason && entry.reason !== 'host_protected') {
      fallbackEntry ??= entry
      continue
    }
    if (entry.kind === 'plugin' && entry.category === 'layouts' && entry.document) {
      const resolved = resolveVisualLayout(snapshot, target)
      if (!resolved) continue
      const layoutRef = entry.reference ?? ''
      const applied = applyCompositionLayout(resolved.layout, layoutRef, target, effectiveComposition, snapshot)
      const layout = applyVisualOptionRegionsToLayout(applied.layout, target, layoutRef, appearance)
      return {
        ...(snapshot ? {snapshot} : {}),
        target,
        surface,
        layoutRef,
        entry,
        resolved: {...resolved, layout},
        layout,
        ...(applied.override ? {override: applied.override} : {}),
        params,
        appearance,
        ...(entry.base ? {base: entry.base} : {}),
        explicit: true,
        origin: 'selection',
        adjustmentReport: applied.report
      }
    }
    if (entry.kind === 'builtin' && target.startsWith('layout:')) {
      const targetSurface = target.slice('layout:'.length)
      const expectedSurface = entry.builtin?.surface
      const version = expectedSurface === undefined || expectedSurface === targetSurface ? entry.builtin?.version : undefined
      const resolvedBuiltin = resolveVisualBuiltinLayout(targetSurface, {version, ...(snapshot?.platform ? {platform: snapshot.platform} : {})})
      if (!resolvedBuiltin.ok) continue
      const reference: VisualBuiltinLayoutReference = Object.freeze({
        kind: 'builtin' as const,
        surface: resolvedBuiltin.surface,
        version: resolvedBuiltin.version,
        reference: resolvedBuiltin.reference
      })
      const resolvedEntry = entry.builtin ? entry : Object.freeze({...entry, builtin: reference})
      const surfaceAppearance = appearanceForExplicitBuiltinSurface(snapshot, effectiveComposition, appearance, resolvedEntry)
      const resolved: ResolvedVisualLayout = {entry: resolvedEntry, layout: resolvedBuiltin.layout}
      const applied = applyCompositionLayout(resolvedBuiltin.layout, reference.reference, target, effectiveComposition, snapshot)
      const layout = applyVisualOptionRegionsToLayout(applied.layout, target, reference.reference, surfaceAppearance)
      return {
        ...(snapshot ? {snapshot} : {}),
        target,
        surface,
        layoutRef: reference.reference,
        entry: resolvedEntry,
        resolved: {...resolved, layout},
        layout,
        ...(applied.override ? {override: applied.override} : {}),
        params: surfaceAppearance.params,
        appearance: surfaceAppearance,
        builtin: reference,
        explicit: true,
        origin: entry.reason ? 'builtin-fallback' : 'selection',
        adjustmentReport: applied.report
      }
    }
  }
  const fallbackSurface = fallbackEntry?.target.startsWith('layout:') ? fallbackEntry.target.slice('layout:'.length) : surface
  const fallback = resolveVisualBuiltinLayout(fallbackSurface, snapshot?.platform ? {platform: snapshot.platform} : {})
  if (!fallback.ok) return undefined
  const fallbackTarget = fallbackEntry?.target ?? visualLayoutTarget(surface)
  const fallbackReference: VisualBuiltinLayoutReference = Object.freeze({
    kind: 'builtin' as const,
    surface: fallback.surface,
    version: fallback.version,
    reference: fallback.reference
  })
  const reference = fallbackReference
  const target = fallbackTarget
  const entry: VisualEffectiveEntry = fallbackEntry
    ? Object.freeze({...fallbackEntry, builtin: reference})
    : Object.freeze({
        target,
        kind: 'builtin',
        source: 'builtin',
        builtin: reference
      })
  const resolved: ResolvedVisualLayout = {entry, layout: fallback.layout}
  const applied = applyCompositionLayout(fallback.layout, reference.reference, target, effectiveComposition, snapshot)
  const layout = applyVisualOptionRegionsToLayout(applied.layout, target, reference.reference, appearance)
  return {
    ...(snapshot ? {snapshot} : {}),
    target,
    surface,
    layoutRef: reference.reference,
    entry,
    resolved: {...resolved, layout},
    layout,
    ...(applied.override ? {override: applied.override} : {}),
    params,
    appearance,
    builtin: reference,
    explicit: false,
    origin: fallbackEntry ? 'builtin-fallback' : 'builtin-default',
    adjustmentReport: applied.report
  }
}

/** Whether a resolved surface renders the built-in page tree, either directly
 * or through a derived document whose built-in base was validated by the real
 * layout contract. Never infer this from the layout reference string. */
export function isBuiltinLayoutSurface(surface: ResolvedVisualSurfaceLayout | undefined): boolean {
  if (!surface) return false
  let reference: VisualBuiltinLayoutReference | undefined
  if (surface.entry.kind === 'builtin') reference = surface.builtin ?? surface.entry.builtin
  else if (surface.entry.kind === 'plugin' && surface.entry.category === 'layouts') reference = surface.base ?? surface.entry.base
  if (!reference || reference.kind !== 'builtin') return false
  const record = getVisualBuiltinLayout(reference.surface, reference.version)
  return Boolean(record && record.reference === reference.reference && record.surface === reference.surface && record.surface === surface.layout.surface)
}

/** Return a surface resolution with option-hidden regions temporarily shown
 * (for example keeping `player.cover` mounted while the video stage plays).
 * Explicit layout adjustments and legacy override trees stay untouched. */
export function withOptionRegionsPreserved(surface: ResolvedVisualSurfaceLayout, regions: readonly string[]): ResolvedVisualSurfaceLayout {
  if (!regions.length) return surface
  const adjustedHiddenRegions = new Set<string>()
  for (const adjustment of surface.adjustmentReport?.applied ?? []) {
    if (adjustment.op === 'hide') adjustedHiddenRegions.add(adjustment.region)
  }
  const layout = unhideOptionRegionsInLayout(surface.layout, surface.target, surface.layoutRef, surface.appearance, regions, {
    adjustedHiddenRegions,
    ...(surface.override ? {overrideRoot: surface.override.root} : {})
  })
  if (layout === surface.layout) return surface
  return {...surface, layout, resolved: {...surface.resolved, layout}}
}
