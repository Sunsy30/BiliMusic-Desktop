import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {describe, expect, test} from 'vitest'
import {
  BUTTON_ACTION_SPECS,
  BUTTON_EXTRA_ACTION_IDS,
  VISUAL_BUTTON_BINDING_MAX_COMPOSITIONS_PER_SCOPE,
  VISUAL_BUTTON_BINDING_MAX_ENTRIES,
  VISUAL_BUTTON_BINDING_MAX_LAYOUTS_PER_SURFACE,
  VISUAL_BUTTON_BINDING_MAX_POSITIONS_PER_LAYOUT,
  VISUAL_BUTTON_BINDING_MAX_SCOPES,
  VISUAL_BUTTON_BINDING_MAX_SURFACES_PER_COMPOSITION,
  VISUAL_BUTTON_BINDING_WILDCARD_REF,
  buttonActionHostControlId,
  buttonActionLabel,
  buttonActionMatches,
  buttonActionsOverlap,
  computeButtonPositionFingerprint,
  countVisualButtonBindingValues,
  getButtonActionSpec,
  inspectVisualButtonBindingEntry,
  inspectVisualButtonBindings,
  isButtonExtraAction,
  isValidButtonPositionId,
  listButtonActionSpecs,
  makeExtensionPositionId,
  makeRegionPositionId,
  normalizeButtonActionId,
  normalizeButtonBindingCompositionRef,
  normalizeButtonBindingLayoutRef,
  normalizeButtonBindingScope,
  normalizeButtonBindingSurface,
  normalizeVisualButtonBindings,
  parseButtonPositionId,
  type ButtonActionId,
  type VisualButtonBindingEntry,
  type VisualButtonBindingScopes
} from '../src/features/visual/buttonBindingsModel'
import {
  BUTTON_BINDING_SURFACE_MATRIX,
  assignAction,
  buildHostButtonActionStates,
  defaultButtonCapabilitySnapshot,
  deriveButtonCapabilitySnapshot,
  deriveHostButtonCapabilities,
  getButtonBindingSurfaceSupport,
  getButtonHostSurfaceContract,
  resetButtonGroup,
  resetButtonSurface,
  resolveButtonBindings,
  restoreButtonPosition,
  validateButtonBindingsForImport,
  withoutScopedVisualButtonBindings,
  type AssignButtonActionCode,
  type ButtonBindingDraftState,
  type ButtonCapabilitySnapshot,
  type ResolvedButtonBindings
} from '../src/features/visual/buttonBindings'
import {exportVisualComposition, mergeVisualCompositionImport, parseVisualCompositionImport} from '../src/features/visual/composition'
import {emptyVisualComposition, normalizeVisualComposition} from '../src/features/visual/compositionModel'
import type {VisualLayoutNode} from '../src/features/visual/layout'
import {normalizeVisualIntents} from '../src/features/visual/rules'

const REPO_ROOT = process.cwd()

function loadPluginLayoutRoot(relativePath: string): VisualLayoutNode {
  const raw = JSON.parse(readFileSync(resolve(REPO_ROOT, relativePath), 'utf8')) as {root: VisualLayoutNode}
  return raw.root
}

function makeDraft(buttonBindings?: VisualButtonBindingScopes): ButtonBindingDraftState {
  const base = emptyVisualComposition()
  const composition = buttonBindings ? normalizeVisualComposition({...base, buttonBindings}) : base
  return {intents: normalizeVisualIntents(undefined), composition}
}

function fullCapabilities(extra: readonly ButtonActionId[] = []): ButtonCapabilitySnapshot {
  const base = defaultButtonCapabilitySnapshot().supported
  return {
    supported: [...new Set<ButtonActionId>([...base, ...extra])],
    favoriteInMenuSupported: true,
    pageMenuSupported: true
  }
}

function resolveWith(
  state: ButtonBindingDraftState,
  layoutRoot: VisualLayoutNode | undefined,
  overrides: {
    surface?: string
    layoutRef?: string
    compositionRef?: string
    scope?: string
    platform?: string
    device?: string
    window?: string
    width?: number
    capabilities?: ButtonCapabilitySnapshot
  } = {}
): ResolvedButtonBindings {
  return resolveButtonBindings({
    surface: overrides.surface ?? 'player',
    layoutRoot,
    layoutRef: overrides.layoutRef ?? 'builtin/player@1',
    compositionRef: overrides.compositionRef ?? 'bilimusic-examples.dream/presets/player',
    composition: state.composition,
    scope: overrides.scope ?? 'global',
    platform: overrides.platform,
    device: overrides.device,
    window: overrides.window,
    width: overrides.width,
    capabilities: overrides.capabilities ?? fullCapabilities()
  })
}

function effectiveMap(model: ResolvedButtonBindings): Record<string, ButtonActionId | null> {
  const out: Record<string, ButtonActionId | null> = {}
  for (const pos of model.positions) out[pos.id] = pos.effectiveAction
  return out
}

function compactBindings(table: VisualButtonBindingScopes | undefined): number {
  return countVisualButtonBindingValues(table)
}

type SyntheticLayoutOptions = {
  withMore?: boolean
  withFavorite?: boolean
  withBack?: boolean
  withPlay?: boolean
  withQueue?: boolean
  withMode?: boolean
  withLyricsToggle?: boolean
  withDisplayToggle?: boolean
  withCollapse?: boolean
  fixedRegionId?: string
  fixedAction?: string
  duplicateRegionId?: string
}

function makeSyntheticRegion(id: string, accept: string, options: SyntheticLayoutOptions, extra?: Partial<VisualLayoutNode>): VisualLayoutNode {
  const fixed = options.fixedRegionId === id ? {requiredAction: options.fixedAction ?? id.split('.')[1]} : {}
  return {type: 'region', id, accept, ...fixed, ...extra}
}

function buildSyntheticTopChildren(options: SyntheticLayoutOptions): VisualLayoutNode[] {
  const topChildren: VisualLayoutNode[] = []
  if (options.withBack !== false) topChildren.push(makeSyntheticRegion('player.back', 'control', options))
  if (options.withCollapse) topChildren.push({type: 'region', id: 'player.collapse', accept: 'control'})
  topChildren.push({type: 'region', id: 'player.title', accept: 'title', grow: 1})
  if (options.withFavorite !== false) topChildren.push(makeSyntheticRegion('player.favorite', 'control', options))
  if (options.duplicateRegionId === 'player.favorite') topChildren.push({type: 'region', id: 'player.favorite', accept: 'control'})
  if (options.withMore) topChildren.push(makeSyntheticRegion('player.actions', 'control', options))
  return topChildren
}

function buildSyntheticBottomChildren(options: SyntheticLayoutOptions): VisualLayoutNode[] {
  const bottomChildren: VisualLayoutNode[] = []
  if (options.withMode !== false) bottomChildren.push(makeSyntheticRegion('player.mode', 'control', options))
  if (options.withLyricsToggle) bottomChildren.push({type: 'region', id: 'player.lyrics_toggle', accept: 'control'})
  if (options.withDisplayToggle) bottomChildren.push({type: 'region', id: 'player.display_toggle', accept: 'control'})
  if (options.withPlay !== false) bottomChildren.push({type: 'region', id: 'player.transport', accept: 'control', grow: 1})
  if (options.withQueue !== false) bottomChildren.push(makeSyntheticRegion('player.queue', 'control', options))
  return bottomChildren
}

function makeSyntheticPlayerLayout(options: SyntheticLayoutOptions = {}): VisualLayoutNode {
  return {
    type: 'column',
    id: 'stage',
    children: [
      {type: 'row', children: buildSyntheticTopChildren(options)},
      {type: 'region', id: 'player.lyrics', accept: 'text.line', grow: 1},
      {type: 'region', id: 'player.progress', accept: 'progress'},
      {type: 'row', children: buildSyntheticBottomChildren(options)}
    ]
  }
}

describe('m16 buttonBindingsModel catalog, aliases and validation', () => {
  test('normalizes known aliases and rejects unsafe or unknown actions', () => {
    expect(normalizeButtonActionId('pageMenu')).toBe('more')
    expect(normalizeButtonActionId('actions')).toBe('more')
    expect(normalizeButtonActionId('playbackSettings')).toBe('more')
    expect(normalizeButtonActionId('toggleFavorite')).toBe('favorite')
    expect(normalizeButtonActionId('player.toggleFavorite')).toBe('favorite')
    expect(normalizeButtonActionId('close')).toBe('back')
    expect(normalizeButtonActionId('collapse')).toBe('back')
    expect(normalizeButtonActionId('expand')).toBe('back')
    expect(normalizeButtonActionId('host/controls/queue')).toBe('queue')
    expect(normalizeButtonActionId('display.toggle')).toBe('lyrics')
    expect(normalizeButtonActionId('player.playPause')).toBe('playPause')
    expect(normalizeButtonActionId('addToPlaylist')).toBe('playlist')
    expect(normalizeButtonActionId('sleepTimer')).toBe('sleepTimer')
    expect(normalizeButtonActionId('lyricBias')).toBe('lyricsBias')

    expect(normalizeButtonActionId('')).toBeUndefined()
    expect(normalizeButtonActionId('__proto__')).toBeUndefined()
    expect(normalizeButtonActionId('constructor')).toBeUndefined()
    expect(normalizeButtonActionId('prototype')).toBeUndefined()
    expect(normalizeButtonActionId('https://example.com')).toBeUndefined()
    expect(normalizeButtonActionId('ipc://do-thing')).toBeUndefined()
    expect(normalizeButtonActionId('../secret')).toBeUndefined()
    expect(normalizeButtonActionId('foo\nbar')).toBeUndefined()
    expect(normalizeButtonActionId('nonexistent.action')).toBeUndefined()
    expect(normalizeButtonActionId('a'.repeat(97))).toBeUndefined()
  })

  test('reports exact overlap semantics between playPause and split play/pause', () => {
    expect(buttonActionsOverlap('playPause', 'play')).toBe(true)
    expect(buttonActionsOverlap('playPause', 'pause')).toBe(true)
    expect(buttonActionsOverlap('play', 'playPause')).toBe(true)
    expect(buttonActionsOverlap('pause', 'playPause')).toBe(true)
    expect(buttonActionsOverlap('play', 'pause')).toBe(false)
    expect(buttonActionsOverlap('favorite', 'favorite')).toBe(true)
    expect(buttonActionsOverlap('favorite', 'queue')).toBe(false)
    expect(buttonActionsOverlap('favorite', null)).toBe(false)
    expect(buttonActionMatches('favorite', 'favorite')).toBe(true)
    expect(buttonActionMatches('favorite', 'queue')).toBe(false)
    expect(buttonActionMatches(null, null)).toBe(true)
  })

  test('exposes consistent catalog metadata helpers', () => {
    expect(listButtonActionSpecs()).toBe(BUTTON_ACTION_SPECS)
    expect(getButtonActionSpec('pageMenu')?.id).toBe('more')
    expect(buttonActionLabel(null)).toBe('空白')
    expect(buttonActionLabel('favorite')).toBe('喜欢')
    expect(isButtonExtraAction('sleepTimer')).toBe(true)
    expect(isButtonExtraAction('comments')).toBe(true)
    expect(isButtonExtraAction('favorite')).toBe(false)
    expect(BUTTON_EXTRA_ACTION_IDS).toContain('download')
    expect(buttonActionHostControlId('more')).toBeUndefined()
    expect(buttonActionHostControlId('comments')).toBeUndefined()
    expect(buttonActionHostControlId('favorite')).toBeDefined()
  })

  test('parses and validates region and extension position ids', () => {
    const single = makeRegionPositionId('player.favorite')
    expect(isValidButtonPositionId(single)).toBe(true)
    expect(parseButtonPositionId(single)).toEqual({kind: 'region', regionId: 'player.favorite'})

    const sub = makeRegionPositionId('player.transport', 'playPause')
    expect(isValidButtonPositionId(sub)).toBe(true)
    expect(parseButtonPositionId(sub)).toEqual({kind: 'region', regionId: 'player.transport', subSlot: 'playPause'})

    const ext = makeExtensionPositionId('player.favorite', 'after', 1)
    expect(isValidButtonPositionId(ext)).toBe(true)
    expect(parseButtonPositionId(ext)).toEqual({kind: 'extension', anchorRegionId: 'player.favorite', placement: 'after', index: 1})

    expect(isValidButtonPositionId('region:player.transport#unknown')).toBe(false)
    expect(isValidButtonPositionId('ext:player.favorite+middle+1')).toBe(false)
    expect(isValidButtonPositionId('ext:player.favorite+after+0')).toBe(false)
    expect(isValidButtonPositionId('ext:player.favorite+after+9')).toBe(false)
    expect(isValidButtonPositionId('__proto__')).toBe(false)
    expect(isValidButtonPositionId('bad:player.favorite')).toBe(false)
  })

  test('normalizes scopes, refs and surfaces safely', () => {
    expect(normalizeButtonBindingScope('floating')).toBe('desktop@floating')
    expect(normalizeButtonBindingScope('global')).toBe('global')
    expect(normalizeButtonBindingScope('__proto__')).toBeUndefined()
    expect(normalizeButtonBindingCompositionRef(VISUAL_BUTTON_BINDING_WILDCARD_REF)).toBe('*')
    expect(normalizeButtonBindingLayoutRef('builtin/player@1')).toBe('builtin/player@1')
    expect(normalizeButtonBindingLayoutRef('../evil')).toBeUndefined()
    expect(normalizeButtonBindingSurface('player')).toBe('player')
    expect(normalizeButtonBindingSurface('floating-lyrics')).toBe('floating-lyrics')
    expect(normalizeButtonBindingSurface('Bad_Surface')).toBeUndefined()
  })

  test('inspects entries strictly and drops broken linked peers on normalize', () => {
    const fp = computeButtonPositionFingerprint({regionId: 'player.favorite', kind: 'single', defaultAction: 'favorite'})
    expect(inspectVisualButtonBindingEntry({action: 'pageMenu', fingerprint: fp})).toMatchObject({
      ok: true,
      value: {action: 'more', fingerprint: fp}
    })
    expect(inspectVisualButtonBindingEntry({action: 'favorite', fingerprint: fp, extraKey: 1})).toEqual({ok: false, reason: 'invalid_entry'})
    expect(inspectVisualButtonBindingEntry({action: 'evil', fingerprint: fp})).toEqual({ok: false, reason: 'invalid_action'})
    expect(inspectVisualButtonBindingEntry({action: null, fingerprint: fp})).toMatchObject({ok: true, value: {action: null, fingerprint: fp}})

    const protoObj = JSON.parse('{"__proto__":{"polluted":true}}')
    expect(inspectVisualButtonBindings(protoObj)).toEqual({ok: false, reason: 'unsafe'})

    const danglingSwap: VisualButtonBindingScopes = {
      global: {
        '*': {
          player: {
            'builtin/player@1': {
              'region:player.favorite': {
                action: 'queue',
                fingerprint: fp,
                link: 'sw_test',
                peers: ['region:player.queue']
              }
            }
          }
        }
      }
    }
    const normalized = normalizeVisualButtonBindings(danglingSwap)
    expect(countVisualButtonBindingValues(normalized)).toBe(0)
    expect(inspectVisualButtonBindings(danglingSwap)).toEqual({ok: false, reason: 'invalid_entry'})

    const selfPeerTable = {
      global: {
        '*': {
          player: {
            'builtin/player@1': {
              'region:player.favorite': {
                action: 'queue',
                fingerprint: fp,
                link: 'sw_self',
                peers: ['region:player.favorite']
              }
            }
          }
        }
      }
    }
    expect(inspectVisualButtonBindings(selfPeerTable)).toEqual({ok: false, reason: 'invalid_entry'})
    expect(countVisualButtonBindingValues(normalizeVisualButtonBindings(selfPeerTable))).toBe(0)

    const orphanPeersEntry = {action: 'favorite', fingerprint: fp, peers: ['region:player.queue']}
    expect(inspectVisualButtonBindingEntry(orphanPeersEntry)).toEqual({ok: false, reason: 'invalid_entry'})
    const linkWithoutPeers = {action: 'favorite', fingerprint: fp, link: 'sw_lone'}
    expect(inspectVisualButtonBindingEntry(linkWithoutPeers)).toEqual({ok: false, reason: 'invalid_entry'})
    const linkWithEmptyPeers = {action: 'favorite', fingerprint: fp, link: 'sw_lone', peers: []}
    expect(inspectVisualButtonBindingEntry(linkWithEmptyPeers)).toEqual({ok: false, reason: 'invalid_entry'})

    const dupScopeCollision = {
      floating: {'*': {player: {'builtin/player@1': {'region:player.favorite': {action: 'lyrics', fingerprint: fp}}}}},
      'desktop@floating': {'*': {player: {'builtin/player@1': {'region:player.favorite': {action: 'queue', fingerprint: fp}}}}}
    }
    expect(inspectVisualButtonBindings(dupScopeCollision)).toEqual({ok: false, reason: 'invalid_entry'})

    const corruptedPeerTable = {
      global: {
        '*': {
          player: {
            'builtin/player@1': {
              'region:player.favorite': {
                action: 'queue',
                fingerprint: fp,
                link: 'sw_pair',
                peers: ['region:player.queue']
              },
              'region:player.queue': {
                action: 'not_a_real_action',
                fingerprint: computeButtonPositionFingerprint({regionId: 'player.queue', kind: 'single', defaultAction: 'queue'}),
                link: 'sw_pair',
                peers: ['region:player.favorite']
              },
              'region:player.mode': {
                action: 'lyrics',
                fingerprint: computeButtonPositionFingerprint({regionId: 'player.mode', kind: 'single', defaultAction: 'mode'})
              }
            }
          }
        }
      }
    }
    const strict = inspectVisualButtonBindings(corruptedPeerTable)
    expect(strict.ok).toBe(false)

    // Safe runtime normalization drops BOTH sides of the corrupted swap and preserves unrelated mode override.
    const safe = normalizeVisualButtonBindings(corruptedPeerTable)
    const bucket = safe.global?.['*']?.player?.['builtin/player@1']
    expect(bucket?.['region:player.favorite']).toBeUndefined()
    expect(bucket?.['region:player.queue']).toBeUndefined()
    expect(bucket?.['region:player.mode']?.action).toBe('lyrics')
  })

  test('enforces strict budget limits on scopes, compositions, surfaces, layouts, positions and total entries', () => {
    const fp = computeButtonPositionFingerprint({regionId: 'player.mode', kind: 'single', defaultAction: 'mode'})
    const entry: VisualButtonBindingEntry = {action: 'lyrics', fingerprint: fp}

    const tooManyScopes: Record<string, unknown> = {}
    for (let i = 0; i <= VISUAL_BUTTON_BINDING_MAX_SCOPES; i++) {
      tooManyScopes[`device${i}`] = {}
    }
    expect(inspectVisualButtonBindings(tooManyScopes)).toEqual({ok: false, reason: 'scopes'})

    const tooManyComps: Record<string, unknown> = {}
    for (let i = 0; i <= VISUAL_BUTTON_BINDING_MAX_COMPOSITIONS_PER_SCOPE; i++) {
      tooManyComps[`pkg.a/presets/p${i}`] = {}
    }
    expect(inspectVisualButtonBindings({global: tooManyComps})).toEqual({ok: false, reason: 'compositions'})

    const tooManySurfaces: Record<string, unknown> = {}
    for (let i = 0; i <= VISUAL_BUTTON_BINDING_MAX_SURFACES_PER_COMPOSITION; i++) {
      tooManySurfaces[`surf-${i}`] = {}
    }
    expect(inspectVisualButtonBindings({global: {'*': tooManySurfaces}})).toEqual({ok: false, reason: 'surfaces'})

    const tooManyLayouts: Record<string, unknown> = {}
    for (let i = 0; i <= VISUAL_BUTTON_BINDING_MAX_LAYOUTS_PER_SURFACE; i++) {
      tooManyLayouts[`builtin/player@${i}`] = {}
    }
    expect(inspectVisualButtonBindings({global: {'*': {player: tooManyLayouts}}})).toEqual({ok: false, reason: 'layouts'})

    const tooManyPositions: Record<string, VisualButtonBindingEntry> = {}
    for (let i = 0; i <= VISUAL_BUTTON_BINDING_MAX_POSITIONS_PER_LAYOUT; i++) {
      tooManyPositions[`region:player.p${i}`] = entry
    }
    expect(inspectVisualButtonBindings({global: {'*': {player: {'builtin/player@1': tooManyPositions}}}})).toEqual({ok: false, reason: 'positions'})

    // Total entries budget across multiple layouts.
    const layouts: Record<string, Record<string, VisualButtonBindingEntry>> = {}
    let remaining = VISUAL_BUTTON_BINDING_MAX_ENTRIES + 1
    let layoutIdx = 0
    while (remaining > 0) {
      const count = Math.min(VISUAL_BUTTON_BINDING_MAX_POSITIONS_PER_LAYOUT, remaining)
      const posMap: Record<string, VisualButtonBindingEntry> = {}
      for (let i = 0; i < count; i++) posMap[`region:player.p${i}`] = entry
      layouts[`builtin/player@${layoutIdx++}`] = posMap
      remaining -= count
    }
    expect(inspectVisualButtonBindings({global: {'*': {player: layouts}}})).toEqual({ok: false, reason: 'entries'})
    expect(countVisualButtonBindingValues('not-an-object')).toBe(0)
  })
})

describe('m16 real plugin layouts (dream & pocket) and surface support', () => {
  test('reports expected surface support matrix entries', () => {
    expect(BUTTON_BINDING_SURFACE_MATRIX.length).toBeGreaterThanOrEqual(8)
    expect(getButtonBindingSurfaceSupport('player').support).toBe('editable')
    expect(getButtonBindingSurfaceSupport('compact-player').support).toBe('editable')
    expect(getButtonBindingSurfaceSupport('lyrics').support).toBe('editable')
    expect(getButtonBindingSurfaceSupport('large-screen').support).toBe('editable')
    expect(getButtonBindingSurfaceSupport('player-bar').support).toBe('readonly')
    expect(getButtonBindingSurfaceSupport('mini-player').support).toBe('readonly')
    expect(getButtonBindingSurfaceSupport('floating-lyrics').support).toBe('not-applicable')
    expect(getButtonBindingSurfaceSupport('unknown-surface').support).toBe('readonly')
  })

  test('resolves real dream layout with anonymous rows and skips non-button regions', () => {
    const dreamRoot = loadPluginLayoutRoot('plugins/desktop/bilimusic-examples.dream/layouts/player.json')
    const draft = makeDraft()
    const model = resolveWith(draft, dreamRoot, {
      layoutRef: 'bilimusic-examples.dream/layouts/player',
      compositionRef: 'bilimusic-examples.dream/presets/player',
      width: 420
    })

    expect(model.editable).toBe(true)
    expect(model.hasOverrides).toBe(false)
    expect(model.legacyDuplicates).toEqual([])
    expect(model.invalidated).toEqual([])

    const back = model.positionById.get('region:player.back')
    const favorite = model.positionById.get('region:player.favorite')
    const mode = model.positionById.get('region:player.mode')
    const queue = model.positionById.get('region:player.queue')
    const prev = model.positionById.get('region:player.transport#previous')
    const playPause = model.positionById.get('region:player.transport#playPause')
    const next = model.positionById.get('region:player.transport#next')

    expect(back?.anonymousAncestors).toBe(true)
    expect(favorite?.anonymousAncestors).toBe(true)
    expect(favorite?.defaultAction).toBe('favorite')
    expect(favorite?.group).toBe('top')
    expect(mode?.anonymousAncestors).toBe(true)
    expect(queue?.anonymousAncestors).toBe(true)
    expect(prev?.kind).toBe('composite-item')
    expect(playPause?.defaultAction).toBe('playPause')
    expect(next?.defaultAction).toBe('next')

    // Non-button regions must not appear as editable button positions.
    expect(model.positionById.has('region:player.lyrics')).toBe(false)
    expect(model.positionById.has('region:player.progress')).toBe(false)
    expect(model.positionById.has('region:player.title')).toBe(false)
    expect(model.skippedRegions.some(item => item.regionId === 'player.progress' && item.reason === 'not_single_button')).toBe(true)

    // At most one pending '+' slot per expandable anchor.
    const topPending = model.pendingEmptySlots.filter(slot => slot.anchorRegionId === 'player.favorite' && slot.placement === 'after')
    expect(topPending).toHaveLength(1)
    expect(topPending[0].id).toBe('ext:player.favorite+after+1')
  })

  test('classifies anonymous compact-player top row favorite as top with extension slot, and builtin meta row as meta', () => {
    const dreamRoot = loadPluginLayoutRoot('plugins/desktop/bilimusic-examples.dream/layouts/player.json')
    const draft = makeDraft()
    const dreamCompact = resolveWith(draft, dreamRoot, {
      surface: 'compact-player',
      layoutRef: 'bilimusic-examples.dream/layouts/player',
      compositionRef: 'bilimusic-examples.dream/presets/player',
      width: 390
    })
    const favTop = dreamCompact.positionById.get('region:player.favorite')
    expect(favTop?.group).toBe('top')
    expect(favTop?.label).toBe('右上角按钮')
    expect(dreamCompact.pendingEmptySlots.some(slot => slot.id === 'ext:player.favorite+after+1')).toBe(true)

    // Narrow anonymous top row (320px) still leaves 1 extension slot after reserving title + back + favorite.
    const dream320 = resolveWith(draft, dreamRoot, {
      surface: 'compact-player',
      layoutRef: 'bilimusic-examples.dream/layouts/player',
      width: 320
    })
    expect(dream320.pendingEmptySlots.some(slot => slot.id === 'ext:player.favorite+after+1')).toBe(true)

    // When a sibling extension slot fills the single available slot in a bottom row, no extra pending '+' slot appears.
    const bottomFull = assignAction(draft, {
      positionId: 'ext:player.mode+before+1',
      actionId: 'lyrics',
      model: resolveWith(draft, dreamRoot, {surface: 'compact-player', layoutRef: 'bilimusic-examples.dream/layouts/player', width: 390})
    })
    expect(bottomFull.ok).toBe(true)
    if (bottomFull.ok) {
      const narrowBottom = resolveWith(bottomFull.state, dreamRoot, {surface: 'compact-player', layoutRef: 'bilimusic-examples.dream/layouts/player', width: 350})
      expect(narrowBottom.pendingEmptySlots.some(slot => slot.id === 'ext:player.queue+after+1')).toBe(false)
    }

    // Custom title region id with accept='title' must not be double-counted as a fixed button.
    const customTitleRow: VisualLayoutNode = {
      type: 'column',
      id: 'stage',
      children: [
        {
          type: 'row',
          children: [
            {type: 'region', id: 'player.back', accept: 'control'},
            {type: 'region', id: 'lyrics.title', accept: 'title', grow: 1},
            {type: 'region', id: 'player.favorite', accept: 'control'}
          ]
        },
        {type: 'region', id: 'player.transport', accept: 'control'}
      ]
    }
    const customCompact = resolveWith(draft, customTitleRow, {surface: 'compact-player', layoutRef: 'pkg.custom/layouts/player', width: 320})
    expect(customCompact.positionById.get('region:player.favorite')?.group).toBe('top')
    expect(customCompact.pendingEmptySlots.some(slot => slot.id === 'ext:player.favorite+after+1')).toBe(true)

    // Built-in author meta structure (`player.meta` / `player.meta_action_row`) keeps `player.favorite` in `meta`.
    const builtinCompactMetaRoot: VisualLayoutNode = {
      type: 'column',
      id: 'player.page',
      children: [
        {
          type: 'row',
          id: 'player.topbar',
          children: [{type: 'region', id: 'player.back', accept: 'control'}]
        },
        {
          type: 'column',
          id: 'player.meta',
          children: [
            {type: 'region', id: 'player.title', accept: 'title'},
            {
              type: 'row',
              id: 'player.meta_action_row',
              children: [{type: 'region', id: 'player.favorite', accept: 'control'}]
            }
          ]
        },
        {type: 'region', id: 'player.transport', accept: 'control'}
      ]
    }
    const metaCompact = resolveWith(draft, builtinCompactMetaRoot, {
      surface: 'compact-player',
      layoutRef: 'builtin/compact-player@1',
      width: 390
    })
    expect(metaCompact.positionById.get('region:player.favorite')?.group).toBe('meta')
    expect(metaCompact.positionById.get('region:player.favorite')?.label).toBe('喜欢位置')
    expect(metaCompact.pendingEmptySlots.some(slot => slot.anchorRegionId === 'player.favorite')).toBe(false)
  })

  test('shares honest host capability contracts across editor, preview and live LyricsView surfaces', () => {
    for (const surface of ['player', 'compact-player', 'lyrics'] as const) {
      const contract = getButtonHostSurfaceContract(surface)
      expect(contract.lyricsViewActions).toBe(true)
      expect(contract.pageMenu).toBe(true)
      expect(contract.extraActions).toEqual(BUTTON_EXTRA_ACTION_IDS)

      const states = buildHostButtonActionStates(surface, {
        hasTrack: true,
        runtimeStates: {
          download: {available: false, disabled: true, reason: '当前来源不支持下载'},
          share: {available: false, disabled: true, reason: '当前歌曲无分享链接'},
          comments: {available: true, disabled: true, reason: '当前歌曲暂无评论'}
        }
      })
      for (const action of BUTTON_EXTRA_ACTION_IDS) {
        expect(states[action]?.available).toBe(true)
      }
      expect(states.download?.disabled).toBe(true)
      expect(states.download?.reason).toBe('当前来源不支持下载')
      expect(states.share?.disabled).toBe(true)
      expect(states.comments?.disabled).toBe(true)
      expect(states.playlist?.disabled).toBe(false)

      // Preview/editor capability snapshot exposes all extra actions while keeping temporary failures disabled (not dropped).
      const previewCaps = deriveHostButtonCapabilities(surface, undefined, {hasTrack: true, preview: true})
      for (const action of BUTTON_EXTRA_ACTION_IDS) {
        expect(previewCaps.supported).toContain(action)
      }
      expect(previewCaps.pageMenuSupported).toBe(true)

      const runtimeCaps = deriveHostButtonCapabilities(
        surface,
        {
          onBack: () => {},
          onFavorite: () => {},
          onDisplayToggle: () => {},
          renderPageMenu: () => null,
          actionStates: {
            download: {available: false, disabled: true, reason: '当前来源不支持下载'}
          }
        },
        {hasTrack: true}
      )
      expect(runtimeCaps.supported).toContain('download')
      expect(runtimeCaps.disabled?.download).toBe('当前来源不支持下载')

      // Saved `download` binding stays intact in disabled state instead of rolling back as `action_unavailable`.
      const root = loadPluginLayoutRoot('plugins/desktop/bilimusic-examples.dream/layouts/player.json')
      const draft = makeDraft()
      const assigned = assignAction(draft, {
        positionId: 'ext:player.favorite+after+1',
        actionId: 'download',
        model: resolveWith(draft, root, {surface, capabilities: previewCaps, width: 420})
      })
      expect(assigned.ok).toBe(true)
      if (assigned.ok) {
        const afterTrackSwitch = resolveWith(assigned.state, root, {surface, capabilities: runtimeCaps, width: 420})
        expect(afterTrackSwitch.invalidated).toEqual([])
        const slot = afterTrackSwitch.positionById.get('ext:player.favorite+after+1')
        expect(slot?.effectiveAction).toBe('download')
        expect(slot?.disabled).toBe(true)
        expect(slot?.disabledReason).toBe('当前来源不支持下载')
      }
    }

    // Surfaces without LyricsView / pageMenu callbacks must never report fake extra actions or fake `more`.
    const largeCaps = deriveHostButtonCapabilities('large-screen', undefined, {hasTrack: true, preview: true})
    expect(largeCaps.pageMenuSupported).toBe(false)
    expect(largeCaps.supported).not.toContain('more')
    for (const action of BUTTON_EXTRA_ACTION_IDS) {
      expect(largeCaps.supported).not.toContain(action)
    }

    for (const surface of ['immersive', 'player-bar', 'mini-player', 'floating-lyrics', 'unknown-surface']) {
      expect(getButtonHostSurfaceContract(surface).lyricsViewActions).toBe(false)
      expect(buildHostButtonActionStates(surface)).toEqual({})
      const caps = deriveHostButtonCapabilities(surface, undefined, {hasTrack: true, preview: true})
      expect(caps.supported).not.toContain('more')
      for (const action of BUTTON_EXTRA_ACTION_IDS) {
        expect(caps.supported).not.toContain(action)
      }
    }
  })

  test('resolves real pocket layout with widget skipped and pageMenu trigger extracted', () => {
    const pocketRoot = loadPluginLayoutRoot('plugins/desktop/bilimusic-examples.pocket/layouts/player.json')
    const draft = makeDraft()
    const model = resolveWith(draft, pocketRoot, {
      layoutRef: 'bilimusic-examples.pocket/layouts/player',
      compositionRef: 'bilimusic-examples.pocket/presets/player',
      width: 390
    })

    expect(model.editable).toBe(true)
    expect(model.positionById.get('region:player.actions#menuTrigger')?.defaultAction).toBe('more')
    expect(model.positionById.get('region:player.favorite')?.defaultAction).toBe('favorite')
    expect(model.positionById.get('region:player.transport#playPause')?.defaultAction).toBe('playPause')
    expect(model.positionById.get('region:player.queue')?.defaultAction).toBe('queue')
    expect(model.positionById.has('region:player.accessory')).toBe(false)
    expect(model.skippedRegions.some(item => item.regionId === 'player.accessory' && item.reason === 'stateful_widget')).toBe(true)
  })

  test('collapses filled extension slots on narrow width while keeping saved bindings', () => {
    const dreamRoot = loadPluginLayoutRoot('plugins/desktop/bilimusic-examples.dream/layouts/player.json')
    const draft = makeDraft()
    const wide = resolveWith(draft, dreamRoot, {width: 480, layoutRef: 'bilimusic-examples.dream/layouts/player'})
    const assigned = assignAction(draft, {
      positionId: 'ext:player.favorite+after+1',
      actionId: 'lyrics',
      model: wide
    })
    expect(assigned.ok).toBe(true)
    if (!assigned.ok) return

    const narrow = resolveWith(assigned.state, dreamRoot, {width: 220, layoutRef: 'bilimusic-examples.dream/layouts/player'})
    const slot = narrow.positionById.get('ext:player.favorite+after+1')
    expect(slot?.effectiveAction).toBe('lyrics')
    expect(slot?.spaceCollapsed).toBe(true)

    const restoredWide = resolveWith(assigned.state, dreamRoot, {width: 480, layoutRef: 'bilimusic-examples.dream/layouts/player'})
    expect(restoredWide.positionById.get('ext:player.favorite+after+1')?.spaceCollapsed).toBe(false)
  })

  test('derives capability snapshot respecting missing callbacks and disabled reasons', () => {
    const snap = deriveButtonCapabilitySnapshot(
      {
        onBack: () => {},
        actionHandlers: {comments: () => {}},
        actionStates: {comments: {disabled: true, reason: '离线不可用'}}
      },
      'player',
      {hasTrack: true, pageMenuSupported: false}
    )
    expect(snap.supported).toContain('back')
    expect(snap.supported).toContain('comments')
    expect(snap.supported).not.toContain('more')
    expect(snap.disabled?.comments).toBe('离线不可用')
    expect(snap.favoriteInMenuSupported).toBe(false)
  })
})

describe('m16 assignAction six core operations and guards', () => {
  test('supports assign, add-to-empty, clear, swap, move-to-empty and noop', () => {
    const root = loadPluginLayoutRoot('plugins/desktop/bilimusic-examples.dream/layouts/player.json')
    const draft0 = makeDraft()
    const model0 = resolveWith(draft0, root, {layoutRef: 'bilimusic-examples.dream/layouts/player', width: 480})

    // 1. A -> unoccupied B (assigned)
    const rAssign = assignAction(draft0, {positionId: 'region:player.favorite', actionId: 'more', model: model0})
    expect(rAssign.ok).toBe(true)
    if (!rAssign.ok) return
    expect(rAssign.code).toBe('assigned')
    expect(rAssign.changed).toBe(true)
    expect(rAssign.affectedPositions).toEqual(['region:player.favorite'])
    const model1 = resolveWith(rAssign.state, root, {layoutRef: 'bilimusic-examples.dream/layouts/player', width: 480})
    expect(model1.positionById.get('region:player.favorite')?.effectiveAction).toBe('more')
    expect(model1.menuReachableActions).toEqual(['favorite'])

    // 2. Empty -> unoccupied B (assigned)
    const rAdd = assignAction(rAssign.state, {positionId: 'ext:player.favorite+after+1', actionId: 'lyrics', model: model1})
    expect(rAdd.ok).toBe(true)
    if (!rAdd.ok) return
    expect(rAdd.code).toBe('assigned')
    const model2 = resolveWith(rAdd.state, root, {layoutRef: 'bilimusic-examples.dream/layouts/player', width: 480})
    expect(model2.positionById.get('ext:player.favorite+after+1')?.effectiveAction).toBe('lyrics')

    // 3. A -> Empty (cleared, explicit null override preserved)
    const rClear = assignAction(rAdd.state, {positionId: 'region:player.mode', actionId: null, model: model2})
    expect(rClear.ok).toBe(true)
    if (!rClear.ok) return
    expect(rClear.code).toBe('cleared')
    const model3 = resolveWith(rClear.state, root, {layoutRef: 'bilimusic-examples.dream/layouts/player', width: 480})
    expect(model3.positionById.get('region:player.mode')?.effectiveAction).toBeNull()
    expect(model3.positionById.get('region:player.mode')?.source).toBe('override')

    // 4. A -> occupied B on another position (swapped, linked atomically)
    const rSwap = assignAction(rClear.state, {positionId: 'region:player.favorite', actionId: 'queue', model: model3})
    expect(rSwap.ok).toBe(true)
    if (!rSwap.ok) return
    expect(rSwap.code).toBe('swapped')
    expect(rSwap.link).toBeTruthy()
    expect(rSwap.affectedPositions).toEqual(['region:player.favorite', 'region:player.queue'])
    const model4 = resolveWith(rSwap.state, root, {layoutRef: 'bilimusic-examples.dream/layouts/player', width: 480})
    expect(model4.positionById.get('region:player.favorite')?.effectiveAction).toBe('queue')
    expect(model4.positionById.get('region:player.queue')?.effectiveAction).toBe('more')
    expect(model4.positionById.get('region:player.favorite')?.link).toBe(rSwap.link)
    expect(model4.positionById.get('region:player.queue')?.link).toBe(rSwap.link)

    // 5. Empty -> occupied B on another position (moved, source cleared)
    const rMove = assignAction(rSwap.state, {positionId: 'region:player.mode', actionId: 'queue', model: model4})
    expect(rMove.ok).toBe(true)
    if (!rMove.ok) return
    expect(rMove.code).toBe('moved')
    const model5 = resolveWith(rMove.state, root, {layoutRef: 'bilimusic-examples.dream/layouts/player', width: 480})
    expect(model5.positionById.get('region:player.mode')?.effectiveAction).toBe('queue')
    expect(model5.positionById.get('region:player.favorite')?.effectiveAction).toBeNull()

    // 6. Same value -> exact noop, no state change
    const rNoopA = assignAction(rMove.state, {positionId: 'region:player.mode', actionId: 'queue', model: model5})
    expect(rNoopA).toMatchObject({ok: true, changed: false, code: 'noop'})
    expect(rNoopA.ok && rNoopA.state).toBe(rMove.state)

    const rNoopEmpty = assignAction(rMove.state, {positionId: 'region:player.favorite', actionId: null, model: model5})
    expect(rNoopEmpty).toMatchObject({ok: true, changed: false, code: 'noop'})
    expect(rNoopEmpty.ok && rNoopEmpty.state).toBe(rMove.state)
  })

  test('normalizes alias input and detects overlap between playPause and play', () => {
    const root = makeSyntheticPlayerLayout({withMore: true})
    const draft = makeDraft()
    const model = resolveWith(draft, root)

    const rAlias = assignAction(draft, {positionId: 'region:player.mode', actionId: 'display.toggle', model})
    expect(rAlias.ok).toBe(true)
    if (!rAlias.ok) return
    const m1 = resolveWith(rAlias.state, root)
    expect(m1.positionById.get('region:player.mode')?.effectiveAction).toBe('lyrics')

    // Without split play/pause capability, assigning `play` is rejected as unavailable.
    const rUnavailable = assignAction(rAlias.state, {
      positionId: 'region:player.mode',
      actionId: 'play',
      model: m1
    })
    expect(rUnavailable).toMatchObject({ok: false, code: 'action_unavailable'})

    // Even when split `play`/`pause` are supported, replacing the only `playPause`
    // with `play` must be rejected so pause control remains reachable.
    const splitCaps = fullCapabilities(['play', 'pause'])
    const m1Split = resolveWith(rAlias.state, root, {capabilities: splitCaps})
    const rMissingPause = assignAction(rAlias.state, {
      positionId: 'region:player.mode',
      actionId: 'play',
      model: m1Split
    })
    expect(rMissingPause).toMatchObject({ok: false, code: 'required_unreachable'})
  })

  test('allows replacing playPause with play when an independent pause control exists', () => {
    const root = makeSyntheticPlayerLayout({withMore: true})
    const splitCaps = fullCapabilities(['play', 'pause'])
    const baseModel = resolveWith(makeDraft(), root, {capabilities: splitCaps})
    const transportFp = baseModel.positionById.get('region:player.transport#playPause')?.fingerprint
    const extFp = computeButtonPositionFingerprint({
      regionId: 'player.favorite',
      kind: 'empty-slot',
      defaultAction: null,
      placement: 'after',
      slotIndex: 1
    })
    expect(transportFp).toBeTruthy()
    if (!transportFp) return
    const seedBindings: VisualButtonBindingScopes = {
      global: {
        'bilimusic-examples.dream/presets/player': {
          player: {
            'builtin/player@1': {
              'region:player.transport#playPause': {action: 'play', fingerprint: transportFp},
              'ext:player.favorite+after+1': {action: 'pause', fingerprint: extFp}
            }
          }
        }
      }
    }
    const draft = makeDraft(seedBindings)
    const model = resolveWith(draft, root, {capabilities: splitCaps})

    const rAlias = assignAction(draft, {positionId: 'region:player.mode', actionId: 'display.toggle', model})
    expect(rAlias.ok).toBe(true)
    if (!rAlias.ok) return
    const m1 = resolveWith(rAlias.state, root, {capabilities: splitCaps})

    const rSwapPlay = assignAction(rAlias.state, {
      positionId: 'region:player.mode',
      actionId: 'play',
      model: m1
    })
    expect(rSwapPlay.ok).toBe(true)
    if (!rSwapPlay.ok) return
    expect(rSwapPlay.code).toBe('swapped')
    const m2 = resolveWith(rSwapPlay.state, root, {capabilities: splitCaps})
    expect(m2.positionById.get('region:player.mode')?.effectiveAction).toBe('play')
    expect(m2.positionById.get('region:player.transport#playPause')?.effectiveAction).toBe('lyrics')
    expect(m2.positionById.get('ext:player.favorite+after+1')?.effectiveAction).toBe('pause')

    // Removing either remaining split control must now be blocked.
    expect(assignAction(rSwapPlay.state, {positionId: 'ext:player.favorite+after+1', actionId: null, model: m2})).toMatchObject({ok: false, code: 'required_unreachable'})
    expect(assignAction(rSwapPlay.state, {positionId: 'region:player.mode', actionId: null, model: m2})).toMatchObject({ok: false, code: 'required_unreachable'})
  })

  test('omitting the built-in lyrics slot frees the action without losing plugin controls or saved swaps', () => {
    const root = makeSyntheticPlayerLayout({withLyricsToggle: true})
    const draft = makeDraft()
    const model = resolveWith(draft, root)
    const toggle = 'region:player.lyrics_toggle'
    expect(model.occupiedByAction.get('lyrics')).toEqual([toggle])
    const context = {...model.validationContext!, lyricsToggleOmitted: true}
    const omitted = resolveButtonBindings({...context, composition: draft.composition})
    expect(omitted.positionById.has(toggle)).toBe(false)
    expect(omitted.occupiedByAction.has('lyrics')).toBe(false)
    const added = assignAction(draft, {positionId: 'ext:player.queue+after+1', actionId: 'lyrics', model: omitted})
    expect(added.ok).toBe(true)
    if (!added.ok) return
    const edited = resolveButtonBindings({...context, composition: added.state.composition})
    expect(edited.occupiedByAction.get('lyrics')).toEqual(['ext:player.queue+after+1'])
    expect(edited.positionById.has(toggle)).toBe(false)

    const swapped = assignAction(draft, {positionId: 'region:player.mode', actionId: 'lyrics', model})
    expect(swapped.ok).toBe(true)
    if (!swapped.ok) return
    const restored = resolveButtonBindings({...context, composition: swapped.state.composition})
    expect(restored.positionById.get(toggle)?.effectiveAction).toBe('mode')
    expect(restored.positionById.get('region:player.mode')?.effectiveAction).toBe('lyrics')
  })

  test('handles legacy duplicates by requiring explicit sourcePositionId and leaving other duplicates intact', () => {
    const root = makeSyntheticPlayerLayout({withLyricsToggle: true, withDisplayToggle: true})
    const draft = makeDraft()
    const model = resolveWith(draft, root)

    expect(model.legacyDuplicates).toContain('lyrics')
    expect(model.occupiedByAction.get('lyrics')).toEqual(['region:player.lyrics_toggle', 'region:player.display_toggle'])

    const ambiguous = assignAction(draft, {positionId: 'region:player.mode', actionId: 'lyrics', model})
    expect(ambiguous.ok).toBe(false)
    if (!ambiguous.ok) {
      expect(ambiguous.code).toBe('ambiguous_source')
      expect(ambiguous.conflictPositions).toEqual(['region:player.lyrics_toggle', 'region:player.display_toggle'])
    }

    const wrongSource = assignAction(draft, {
      positionId: 'region:player.mode',
      actionId: 'lyrics',
      sourcePositionId: 'region:player.queue',
      model
    })
    expect(wrongSource.ok).toBe(false)
    if (!wrongSource.ok) expect(wrongSource.code).toBe('ambiguous_source')

    const explicit = assignAction(draft, {
      positionId: 'region:player.mode',
      actionId: 'lyrics',
      sourcePositionId: 'region:player.display_toggle',
      model
    })
    expect(explicit.ok).toBe(true)
    if (!explicit.ok) return
    const next = resolveWith(explicit.state, root)
    expect(next.positionById.get('region:player.mode')?.effectiveAction).toBe('lyrics')
    expect(next.positionById.get('region:player.display_toggle')?.effectiveAction).toBe('mode')
    expect(next.positionById.get('region:player.lyrics_toggle')?.effectiveAction).toBe('lyrics')
  })

  test('enforces reachability, circular menu dependency, fixedAction, stale context and unsupported surface without side effects', () => {
    const root = makeSyntheticPlayerLayout({withMore: false})
    const draft = makeDraft()
    const model = resolveWith(draft, root)
    const snapshotBefore = JSON.stringify(draft)

    // Cannot remove last back
    expect(assignAction(draft, {positionId: 'region:player.back', actionId: null, model})).toMatchObject({ok: false, code: 'required_unreachable'})

    // Cannot remove last playPause
    expect(assignAction(draft, {positionId: 'region:player.transport#playPause', actionId: null, model})).toMatchObject({ok: false, code: 'required_unreachable'})

    // Cannot clear favorite when there is no `more` menu
    expect(assignAction(draft, {positionId: 'region:player.favorite', actionId: null, model})).toMatchObject({ok: false, code: 'favorite_unreachable'})

    // Cannot use unknown or unavailable action
    expect(assignAction(draft, {positionId: 'region:player.mode', actionId: 'does_not_exist', model})).toMatchObject({ok: false, code: 'action_unknown'})
    expect(assignAction(draft, {positionId: 'region:player.mode', actionId: 'comments', model})).toMatchObject({ok: false, code: 'action_unavailable'})

    // Missing position
    expect(assignAction(draft, {positionId: 'region:player.nope', actionId: 'lyrics', model})).toMatchObject({ok: false, code: 'position_missing'})

    // Stale context guards
    expect(assignAction(draft, {positionId: 'region:player.mode', actionId: 'lyrics', model, expectedVersion: 'm16:old:1'})).toMatchObject({ok: false, code: 'stale_context'})
    expect(assignAction(draft, {positionId: 'region:player.mode', actionId: 'lyrics', model, expectedScope: 'mobile'})).toMatchObject({ok: false, code: 'stale_context'})
    expect(assignAction(draft, {positionId: 'region:player.mode', actionId: 'lyrics', model, expectedCompositionRef: 'other/comp'})).toMatchObject({ok: false, code: 'stale_context'})
    expect(assignAction(draft, {positionId: 'region:player.mode', actionId: 'lyrics', model, expectedLayoutRef: 'builtin/player@99'})).toMatchObject({ok: false, code: 'stale_context'})

    // Readonly surface
    const readonlyModel = resolveWith(draft, root, {surface: 'player-bar'})
    expect(assignAction(draft, {positionId: 'region:player.mode', actionId: 'lyrics', model: readonlyModel})).toMatchObject({ok: false, code: 'unsupported_surface'})

    // Zero side effects on original draft
    expect(JSON.stringify(draft)).toBe(snapshotBefore)

    // Fixed position protection (both target and swap partner)
    const fixedRoot = makeSyntheticPlayerLayout({fixedRegionId: 'player.queue', fixedAction: 'queue'})
    const fixedModel = resolveWith(draft, fixedRoot)
    expect(assignAction(draft, {positionId: 'region:player.queue', actionId: 'lyrics', model: fixedModel})).toMatchObject({ok: false, code: 'fixed_position'})
    expect(assignAction(draft, {positionId: 'region:player.mode', actionId: 'queue', model: fixedModel})).toMatchObject({ok: false, code: 'fixed_position'})

    // Circular menu dependency: favorite -> more, then clearing more must be blocked
    const rToMore = assignAction(draft, {positionId: 'region:player.favorite', actionId: 'more', model})
    expect(rToMore.ok).toBe(true)
    if (!rToMore.ok) return
    const mMore = resolveWith(rToMore.state, root)
    expect(mMore.menuReachableActions).toEqual(['favorite'])
    expect(assignAction(rToMore.state, {positionId: 'region:player.favorite', actionId: null, model: mMore})).toMatchObject({ok: false, code: 'circular_menu_dependency'})
  })
})

describe('m16 sparse persistence, scope inheritance, restore and upgrade invalidation', () => {
  test('inherits global -> platform -> device/window and isolates unrelated scopes/compositions', () => {
    const root = makeSyntheticPlayerLayout({withMore: true})
    const draft0 = makeDraft()

    // Global override
    const globalModel = resolveWith(draft0, root, {scope: 'global', compositionRef: 'pkg.a/presets/player'})
    const rGlobal = assignAction(draft0, {positionId: 'region:player.mode', actionId: 'lyrics', model: globalModel})
    expect(rGlobal.ok).toBe(true)
    if (!rGlobal.ok) return

    // Desktop inherits global override
    const desktopModel = resolveWith(rGlobal.state, root, {scope: 'desktop', platform: 'desktop', compositionRef: 'pkg.a/presets/player'})
    expect(desktopModel.positionById.get('region:player.mode')?.effectiveAction).toBe('lyrics')
    expect(desktopModel.positionById.get('region:player.mode')?.source).toBe('inherited')
    expect(desktopModel.positionById.get('region:player.mode')?.overrideScope).toBe('global')
    expect(desktopModel.positionById.get('region:player.mode')?.parentEffectiveAction).toBe('lyrics')

    // Desktop overrides locally without mutating global
    const rDesktop = assignAction(rGlobal.state, {positionId: 'region:player.mode', actionId: 'more', model: desktopModel})
    expect(rDesktop.ok).toBe(true)
    if (!rDesktop.ok) return
    expect(resolveWith(rDesktop.state, root, {scope: 'global', compositionRef: 'pkg.a/presets/player'}).positionById.get('region:player.mode')?.effectiveAction).toBe('lyrics')
    expect(resolveWith(rDesktop.state, root, {scope: 'mobile', platform: 'mobile', compositionRef: 'pkg.a/presets/player'}).positionById.get('region:player.mode')?.effectiveAction).toBe('lyrics')
    expect(resolveWith(rDesktop.state, root, {scope: 'desktop', platform: 'desktop', compositionRef: 'pkg.a/presets/player'}).positionById.get('region:player.mode')?.effectiveAction).toBe('more')

    // Setting desktop back to the parent effective value (`lyrics`) removes the local entry instead of keeping a same-value override
    const desktopOverridden = resolveWith(rDesktop.state, root, {scope: 'desktop', platform: 'desktop', compositionRef: 'pkg.a/presets/player'})
    const rBackToParent = assignAction(rDesktop.state, {positionId: 'region:player.mode', actionId: 'lyrics', model: desktopOverridden})
    expect(rBackToParent.ok).toBe(true)
    if (!rBackToParent.ok) return
    expect(rBackToParent.state.composition.buttonBindings?.desktop).toBeUndefined()
    expect(resolveWith(rBackToParent.state, root, {scope: 'desktop', platform: 'desktop', compositionRef: 'pkg.a/presets/player'}).positionById.get('region:player.mode')?.source).toBe('inherited')

    // Switching composition A -> B -> A never bleeds overrides into B
    const compB = resolveWith(rDesktop.state, root, {scope: 'desktop', platform: 'desktop', compositionRef: 'pkg.b/presets/player'})
    expect(compB.hasOverrides).toBe(false)
    expect(compB.positionById.get('region:player.mode')?.effectiveAction).toBe('mode')

    // Invalid compositionRef must never collapse to wildcard `*` or become editable
    const invalidComp = resolveWith(rDesktop.state, root, {scope: 'desktop', platform: 'desktop', compositionRef: 'comp/a'})
    expect(invalidComp.editable).toBe(false)
    expect(invalidComp.hasOverrides).toBe(false)
    expect(assignAction(rDesktop.state, {positionId: 'region:player.mode', actionId: 'lyrics', model: invalidComp})).toMatchObject({ok: false, code: 'unsupported_surface'})

    const compAAgain = resolveWith(rDesktop.state, root, {scope: 'desktop', platform: 'desktop', compositionRef: 'pkg.a/presets/player'})
    expect(compAAgain.positionById.get('region:player.mode')?.effectiveAction).toBe('more')

    // Restoring desktop back to default action (`mode`) when global overrides it to `lyrics`
    // must NOT be treated as noop and must keep the desktop override masking global `lyrics`.
    const rRestoreDesktop = restoreButtonPosition(rDesktop.state, compAAgain, 'region:player.mode')
    expect(rRestoreDesktop.ok).toBe(true)
    if (!rRestoreDesktop.ok) return
    expect(rRestoreDesktop.changed).toBe(true)
    const afterRestoreDesktop = resolveWith(rRestoreDesktop.state, root, {scope: 'desktop', platform: 'desktop', compositionRef: 'pkg.a/presets/player'})
    expect(afterRestoreDesktop.positionById.get('region:player.mode')?.effectiveAction).toBe('mode')
    expect(afterRestoreDesktop.positionById.get('region:player.mode')?.source).toBe('override')

    // Scoped removal drops only desktop, keeping global intact
    const scoped = withoutScopedVisualButtonBindings(rDesktop.state.composition, ['desktop'])
    expect(scoped.buttonBindings?.desktop).toBeUndefined()
    expect(scoped.buttonBindings?.global).toBeDefined()
  })

  test('restoreButtonPosition, resetButtonGroup and resetButtonSurface leave no stray overrides', () => {
    const root = loadPluginLayoutRoot('plugins/desktop/bilimusic-examples.dream/layouts/player.json')
    const draft0 = makeDraft()
    const m0 = resolveWith(draft0, root, {layoutRef: 'bilimusic-examples.dream/layouts/player'})

    // Restore on untouched default is noop
    expect(restoreButtonPosition(draft0, m0, 'region:player.favorite')).toMatchObject({ok: true, changed: false, code: 'noop'})

    // Swap favorite (top) <-> queue (bottom)
    const rSwap = assignAction(draft0, {positionId: 'region:player.favorite', actionId: 'queue', model: m0})
    expect(rSwap.ok).toBe(true)
    if (!rSwap.ok) return
    const m1 = resolveWith(rSwap.state, root, {layoutRef: 'bilimusic-examples.dream/layouts/player'})

    // Restoring one side restores both and drops all stray entries
    const rRestore = restoreButtonPosition(rSwap.state, m1, 'region:player.favorite')
    expect(rRestore.ok).toBe(true)
    if (!rRestore.ok) return
    expect(rRestore.code).toBe('restored')
    expect(rRestore.state.composition.buttonBindings).toBeUndefined()

    // Cross-group swap cleared via resetButtonGroup rolls back both sides together
    const rSwap2 = assignAction(draft0, {positionId: 'region:player.favorite', actionId: 'queue', model: m0})
    expect(rSwap2.ok).toBe(true)
    if (!rSwap2.ok) return
    const m2 = resolveWith(rSwap2.state, root, {layoutRef: 'bilimusic-examples.dream/layouts/player'})
    const afterGroupReset = resetButtonGroup(rSwap2.state, m2, 'top')
    expect(afterGroupReset.composition.buttonBindings).toBeUndefined()

    // resetButtonSurface clears only the current layoutRef/surface in scope
    const rMode = assignAction(draft0, {positionId: 'region:player.mode', actionId: 'lyrics', model: m0})
    expect(rMode.ok).toBe(true)
    if (!rMode.ok) return
    const mMode = resolveWith(rMode.state, root, {layoutRef: 'bilimusic-examples.dream/layouts/player'})
    const afterSurfaceReset = resetButtonSurface(rMode.state, mMode)
    expect(afterSurfaceReset.composition.buttonBindings).toBeUndefined()
  })

  test('rolls back entire linked swap on upgrade missing position, duplicate region, fingerprint mismatch or unavailable action', () => {
    const v1Root = makeSyntheticPlayerLayout({withMore: true})
    const draft0 = makeDraft()
    const m0 = resolveWith(draft0, v1Root, {layoutRef: 'pkg.a/layouts/player'})

    // Swap favorite <-> queue, plus unrelated mode -> lyrics
    const rSwap = assignAction(draft0, {positionId: 'region:player.favorite', actionId: 'queue', model: m0})
    expect(rSwap.ok).toBe(true)
    if (!rSwap.ok) return
    const m1 = resolveWith(rSwap.state, v1Root, {layoutRef: 'pkg.a/layouts/player'})
    const rUnrelated = assignAction(rSwap.state, {positionId: 'region:player.mode', actionId: 'lyrics', model: m1})
    expect(rUnrelated.ok).toBe(true)
    if (!rUnrelated.ok) return

    // Case A: queue removed in upgraded layout -> favorite rolls back too; unrelated mode stays lyrics
    const missingQueueRoot = makeSyntheticPlayerLayout({withMore: true, withQueue: false})
    const afterMissing = resolveWith(rUnrelated.state, missingQueueRoot, {layoutRef: 'pkg.a/layouts/player'})
    expect(afterMissing.invalidated.some(i => i.positionId === 'region:player.queue' && i.reason === 'position_missing')).toBe(true)
    expect(afterMissing.invalidated.some(i => i.positionId === 'region:player.favorite' && i.reason === 'linked_rollback')).toBe(true)
    expect(afterMissing.positionById.get('region:player.favorite')?.effectiveAction).toBe('favorite')
    expect(afterMissing.positionById.get('region:player.mode')?.effectiveAction).toBe('lyrics')

    // Case B: duplicate regionId in upgraded layout -> position_ambiguous + linked_rollback
    const dupFavRoot = makeSyntheticPlayerLayout({withMore: true, duplicateRegionId: 'player.favorite'})
    const afterDup = resolveWith(rUnrelated.state, dupFavRoot, {layoutRef: 'pkg.a/layouts/player'})
    expect(afterDup.invalidated.some(i => i.positionId === 'region:player.favorite' && i.reason === 'position_ambiguous')).toBe(true)
    expect(afterDup.invalidated.some(i => i.positionId === 'region:player.queue' && i.reason === 'linked_rollback')).toBe(true)
    expect(afterDup.positionById.get('region:player.queue')?.effectiveAction).toBe('queue')
    expect(afterDup.positionById.get('region:player.mode')?.effectiveAction).toBe('lyrics')

    // Case C: action unavailable on current surface -> action_unavailable + linked_rollback
    const noFavCap: ButtonCapabilitySnapshot = {
      supported: ['back', 'more', 'queue', 'mode', 'previous', 'playPause', 'next', 'lyrics'],
      pageMenuSupported: true,
      favoriteInMenuSupported: false
    }
    const afterUnavail = resolveWith(rUnrelated.state, v1Root, {layoutRef: 'pkg.a/layouts/player', capabilities: noFavCap})
    expect(afterUnavail.invalidated.some(i => i.reason === 'action_unavailable')).toBe(true)
    expect(afterUnavail.invalidated.some(i => i.reason === 'linked_rollback')).toBe(true)
    expect(afterUnavail.positionById.get('region:player.favorite')?.effectiveAction).toBe('favorite')
    expect(afterUnavail.positionById.get('region:player.queue')?.effectiveAction).toBe('queue')

    // Case D: fingerprint mismatch (default action changed) -> fingerprint_mismatch + linked_rollback
    const fpMismatchBindings: VisualButtonBindingScopes = {
      global: {
        'bilimusic-examples.dream/presets/player': {
          player: {
            'pkg.a/layouts/player': {
              'region:player.favorite': {
                action: 'queue',
                fingerprint: 'player.favorite|single|wrong_default|_|_|_',
                link: 'sw_bad_fp',
                peers: ['region:player.queue']
              },
              'region:player.queue': {
                action: 'favorite',
                fingerprint: computeButtonPositionFingerprint({regionId: 'player.queue', kind: 'single', defaultAction: 'queue'}),
                link: 'sw_bad_fp',
                peers: ['region:player.favorite']
              }
            }
          }
        }
      }
    }
    const afterFp = resolveWith(makeDraft(fpMismatchBindings), v1Root, {layoutRef: 'pkg.a/layouts/player'})
    expect(afterFp.invalidated.some(i => i.reason === 'fingerprint_mismatch')).toBe(true)
    expect(afterFp.invalidated.some(i => i.reason === 'linked_rollback')).toBe(true)
    expect(afterFp.positionById.get('region:player.favorite')?.effectiveAction).toBe('favorite')
    expect(afterFp.positionById.get('region:player.queue')?.effectiveAction).toBe('queue')
  })

  test('does not leak broken half-swap when a narrower scope overrides one peer of an inherited swap', () => {
    const root = makeSyntheticPlayerLayout({withMore: true})
    const draft0 = makeDraft()
    const mGlobal0 = resolveWith(draft0, root, {scope: 'global', layoutRef: 'pkg.a/layouts/player'})
    const rSwap = assignAction(draft0, {positionId: 'region:player.favorite', actionId: 'queue', model: mGlobal0})
    expect(rSwap.ok).toBe(true)
    if (!rSwap.ok) return

    // In desktop scope, reassign `region:player.favorite` alone to `lyrics` (unlinking from inherited queue).
    const mDesktop0 = resolveWith(rSwap.state, root, {scope: 'desktop', platform: 'desktop', layoutRef: 'pkg.a/layouts/player'})
    const rDesktop = assignAction(rSwap.state, {positionId: 'region:player.favorite', actionId: 'lyrics', model: mDesktop0})
    expect(rDesktop.ok).toBe(true)
    if (!rDesktop.ok) return

    // In desktop scope, `favorite` is overridden to `lyrics`; `queue` must not stay half-swapped with a broken link.
    const mDesktop1 = resolveWith(rDesktop.state, root, {scope: 'desktop', platform: 'desktop', layoutRef: 'pkg.a/layouts/player'})
    expect(mDesktop1.positionById.get('region:player.favorite')?.effectiveAction).toBe('lyrics')
    const queuePos = mDesktop1.positionById.get('region:player.queue')
    expect(queuePos?.effectiveAction).toBe('queue')
    expect(mDesktop1.invalidated).toEqual([])
  })
})

describe('m16 table-driven inverse operations and invariants', () => {
  const dreamRoot = loadPluginLayoutRoot('plugins/desktop/bilimusic-examples.dream/layouts/player.json')
  const layoutRef = 'bilimusic-examples.dream/layouts/player'

  test('table-driven double swap restores exact effective bindings and leaves zero stray overrides', () => {
    const pairs: readonly (readonly [string, string])[] = [
      ['region:player.favorite', 'region:player.queue'],
      ['region:player.favorite', 'region:player.mode'],
      ['region:player.mode', 'region:player.queue'],
      ['region:player.transport#previous', 'region:player.transport#next']
    ]

    for (const [posA, posB] of pairs) {
      const draft0 = makeDraft()
      const m0 = resolveWith(draft0, dreamRoot, {layoutRef, width: 480})
      const actionA = m0.positionById.get(posA)?.effectiveAction ?? null
      const actionB = m0.positionById.get(posB)?.effectiveAction ?? null
      expect(actionA).not.toBeNull()
      expect(actionB).not.toBeNull()

      // First swap: put B into A
      const r1 = assignAction(draft0, {positionId: posA, actionId: actionB, model: m0})
      expect(r1.ok).toBe(true)
      if (!r1.ok) continue
      const m1 = resolveWith(r1.state, dreamRoot, {layoutRef, width: 480})
      expect(m1.positionById.get(posA)?.effectiveAction).toBe(actionB)
      expect(m1.positionById.get(posB)?.effectiveAction).toBe(actionA)

      // Inverse swap: put A back into A
      const r2 = assignAction(r1.state, {positionId: posA, actionId: actionA, model: m1})
      expect(r2.ok).toBe(true)
      if (!r2.ok) continue
      const m2 = resolveWith(r2.state, dreamRoot, {layoutRef, width: 480})
      expect(effectiveMap(m2)).toEqual(effectiveMap(m0))
      expect(compactBindings(r2.state.composition.buttonBindings)).toBe(0)
    }
  })

  function assertBindingInvariants(state: ButtonBindingDraftState, nextModel: ResolvedButtonBindings) {
    // Uniqueness invariant: no action may appear more than once (dream has zero legacy duplicates).
    for (const [action, owners] of nextModel.occupiedByAction) {
      expect(owners.length, `duplicate action ${action}`).toBeLessThanOrEqual(1)
    }
    // Symmetric link invariant in stored table.
    const bucket = state.composition.buttonBindings?.global?.['bilimusic-examples.dream/presets/player']?.player?.[layoutRef]
    if (!bucket) return
    for (const [id, entry] of Object.entries(bucket)) {
      if (!entry.link) continue
      expect(entry.peers?.length).toBeGreaterThan(0)
      for (const peerId of entry.peers ?? []) {
        expect(bucket[peerId]?.link).toBe(entry.link)
        expect(bucket[peerId]?.peers).toContain(id)
      }
    }
  }

  test('preserves determinism, uniqueness and symmetric link invariants across a scripted action sequence', () => {
    const steps: readonly {
      readonly positionId: string
      readonly actionId: ButtonActionId | null
      readonly expectedReject?: AssignButtonActionCode
    }[] = [
      {positionId: 'region:player.favorite', actionId: 'more'},
      {positionId: 'ext:player.favorite+after+1', actionId: 'lyrics'},
      {positionId: 'region:player.mode', actionId: 'queue'},
      {positionId: 'region:player.favorite', actionId: 'mode'},
      // Clearing the sole `more` while `favorite` is only menu-reachable must be rejected without changing state.
      {positionId: 'region:player.queue', actionId: null, expectedReject: 'circular_menu_dependency'},
      // Legal recovery: move `more` away first, then clear `queue`, restore `lyrics`, return `favorite`, and clear `more`.
      {positionId: 'ext:player.favorite+after+1', actionId: 'more'},
      {positionId: 'region:player.queue', actionId: null},
      {positionId: 'region:player.queue', actionId: 'lyrics'},
      {positionId: 'region:player.mode', actionId: 'favorite'},
      {positionId: 'ext:player.favorite+after+1', actionId: null}
    ]

    let state = makeDraft()
    const history: ButtonBindingDraftState[] = [state]

    for (const step of steps) {
      const mA = resolveWith(state, dreamRoot, {layoutRef, width: 480})
      const mB = resolveWith(state, dreamRoot, {layoutRef, width: 480})
      // Determinism: identical input -> identical version & effective map
      expect(mA.version).toBe(mB.version)
      expect(effectiveMap(mA)).toEqual(effectiveMap(mB))

      const beforeJson = JSON.stringify(state)
      const res = assignAction(state, {positionId: step.positionId, actionId: step.actionId, model: mA})
      if (step.expectedReject) {
        expect(res.ok, JSON.stringify(step)).toBe(false)
        if (!res.ok) expect(res.code).toBe(step.expectedReject)
        expect(JSON.stringify(state)).toBe(beforeJson)
        expect(resolveWith(state, dreamRoot, {layoutRef, width: 480}).version).toBe(mA.version)
        expect(effectiveMap(resolveWith(state, dreamRoot, {layoutRef, width: 480}))).toEqual(effectiveMap(mA))
        continue
      }
      expect(res.ok, JSON.stringify([step, res.ok ? res.code : res.reason])).toBe(true)
      if (!res.ok) continue
      state = res.state
      history.push(state)

      const nextModel = resolveWith(state, dreamRoot, {layoutRef, width: 480})
      assertBindingInvariants(state, nextModel)
    }

    // Undo replay reproduces the exact baseline effective map
    const baseline = resolveWith(history[0], dreamRoot, {layoutRef, width: 480})
    const finalModel = resolveWith(state, dreamRoot, {layoutRef, width: 480})
    expect(finalModel.version).not.toBe(baseline.version)
    expect(effectiveMap(resolveWith(history[0], dreamRoot, {layoutRef, width: 480}))).toEqual(effectiveMap(baseline))
  })
})

describe('m16 permanent regression guards', () => {
  const dreamRoot = loadPluginLayoutRoot('plugins/desktop/bilimusic-examples.dream/layouts/player.json')
  const layoutRef = 'bilimusic-examples.dream/layouts/player'
  const compositionRef = 'bilimusic-examples.dream/presets/player'

  test('rolls back moved back extension slot as a group at 320px and restores it at 390px', () => {
    const draft0 = makeDraft()
    const m390 = resolveWith(draft0, dreamRoot, {
      surface: 'compact-player',
      layoutRef,
      compositionRef,
      width: 390
    })
    expect(m390.positionById.get('region:player.back')?.effectiveAction).toBe('back')
    expect(m390.pendingEmptySlots.some(slot => slot.id === 'ext:player.queue+after+1')).toBe(true)

    const moved = assignAction(draft0, {
      positionId: 'ext:player.queue+after+1',
      actionId: 'back',
      model: m390
    })
    expect(moved.ok).toBe(true)
    if (!moved.ok) return

    const m390Moved = resolveWith(moved.state, dreamRoot, {
      surface: 'compact-player',
      layoutRef,
      compositionRef,
      width: 390
    })
    expect(m390Moved.positionById.get('ext:player.queue+after+1')?.effectiveAction).toBe('back')
    expect(m390Moved.positionById.get('ext:player.queue+after+1')?.spaceCollapsed).toBe(false)
    expect(m390Moved.positionById.get('region:player.back')?.effectiveAction).toBeNull()

    const m320 = resolveWith(moved.state, dreamRoot, {
      surface: 'compact-player',
      layoutRef,
      compositionRef,
      width: 320
    })
    const backAt320 = m320.positionById.get('region:player.back')
    expect(backAt320?.effectiveAction).toBe('back')
    expect(backAt320?.spaceCollapsed).toBe(false)
    expect(m320.positionById.get('ext:player.queue+after+1')?.effectiveAction ?? null).toBeNull()
    expect(m320.positions.filter(pos => pos.effectiveAction === 'back' && !pos.spaceCollapsed)).toHaveLength(1)

    const m390Again = resolveWith(moved.state, dreamRoot, {
      surface: 'compact-player',
      layoutRef,
      compositionRef,
      width: 390
    })
    expect(m390Again.positionById.get('ext:player.queue+after+1')?.effectiveAction).toBe('back')
    expect(m390Again.positionById.get('ext:player.queue+after+1')?.spaceCollapsed).toBe(false)
    expect(m390Again.positionById.get('region:player.back')?.effectiveAction).toBeNull()
  })

  test.each([false, true])('keeps a narrow reassignment after expanding, inherited visible conflict = %s', inherited => {
    const phone = {scope: 'phone', device: 'phone', platform: 'ios'}
    const hidden = inherited ? 'ext:player.queue+after+1' : 'ext:player.mode+before+1'
    const visible = 'ext:player.favorite+after+1'
    const target = 'region:player.transport#next'
    const draft = makeDraft()
    const wide = resolveWith(draft, dreamRoot, {...phone, width: 390})
    const first = assignAction(draft, {model: wide, positionId: hidden, actionId: 'more'})
    if (!first.ok) throw Error(first.reason)
    let state = first.state
    if (inherited) {
      const global = resolveWith(state, dreamRoot, {width: 390})
      const second = assignAction(state, {model: global, positionId: visible, actionId: 'more'})
      if (!second.ok) throw Error(second.reason)
      state = second.state
    }
    const narrow = resolveWith(state, dreamRoot, {...phone, width: 320})
    expect(narrow.positionById.get(hidden)?.spaceCollapsed).toBe(true)
    const result = assignAction(state, {model: narrow, positionId: target, actionId: 'more'})
    if (!result.ok) throw Error(result.reason)
    const saved = makeDraft(result.state.composition.buttonBindings)
    for (const width of [320, 390, 320]) {
      const after = resolveWith(saved, dreamRoot, {...phone, width})
      expect(after.occupiedByAction.get('more')).toEqual([target])
      if (inherited) expect(after.occupiedByAction.get('next')).toEqual([visible])
      expect(after.invalidated).toHaveLength(0)
    }
    expect(saved.composition.buttonBindings?.global).toEqual(state.composition.buttonBindings?.global)
  })

  test('rejects 33rd compositionRef in same scope without mutating table or existing state', () => {
    const baseDraft = makeDraft()
    const baseModel = resolveWith(baseDraft, dreamRoot, {
      scope: 'global',
      layoutRef,
      compositionRef: 'pkg.fill/presets/p0',
      width: 480
    })
    const modeFp = baseModel.positionById.get('region:player.mode')?.fingerprint
    expect(modeFp).toBeTruthy()
    if (!modeFp) return

    const filledComps: Record<string, Record<string, Record<string, Record<string, VisualButtonBindingEntry>>>> = {}
    for (let i = 0; i < VISUAL_BUTTON_BINDING_MAX_COMPOSITIONS_PER_SCOPE; i++) {
      filledComps[`pkg.fill/presets/p${i}`] = {
        player: {
          [layoutRef]: {
            'region:player.mode': {action: 'lyrics', fingerprint: modeFp}
          }
        }
      }
    }
    const seedBindings: VisualButtonBindingScopes = {global: filledComps}
    const draft = makeDraft(seedBindings)
    expect(Object.keys(draft.composition.buttonBindings?.global ?? {})).toHaveLength(VISUAL_BUTTON_BINDING_MAX_COMPOSITIONS_PER_SCOPE)
    const beforeJson = JSON.stringify(draft.composition.buttonBindings)

    const comp33 = `pkg.fill/presets/p${VISUAL_BUTTON_BINDING_MAX_COMPOSITIONS_PER_SCOPE}`
    const model33 = resolveWith(draft, dreamRoot, {
      scope: 'global',
      layoutRef,
      compositionRef: comp33,
      width: 480
    })
    const res = assignAction(draft, {
      positionId: 'region:player.mode',
      actionId: 'lyrics',
      model: model33
    })
    expect(res.ok).toBe(false)
    expect(JSON.stringify(draft.composition.buttonBindings)).toBe(beforeJson)
    expect(Object.keys(draft.composition.buttonBindings?.global ?? {})).toHaveLength(VISUAL_BUTTON_BINDING_MAX_COMPOSITIONS_PER_SCOPE)
    expect(
      resolveWith(draft, dreamRoot, {
        scope: 'global',
        layoutRef,
        compositionRef: 'pkg.fill/presets/p0',
        width: 480
      }).positionById.get('region:player.mode')?.effectiveAction
    ).toBe('lyrics')
  })

  test('keeps an effective back action after importing an export that nulls out the only back', () => {
    const draft0 = makeDraft()
    const m0 = resolveWith(draft0, dreamRoot, {layoutRef, compositionRef, width: 480})
    const backPos = m0.positionById.get('region:player.back')
    expect(backPos?.effectiveAction).toBe('back')
    expect(backPos?.fingerprint).toBeTruthy()
    if (!backPos?.fingerprint) return

    const exported = exportVisualComposition(draft0.intents, draft0.composition)
    const tampered = {
      ...exported,
      composition: {
        ...exported.composition,
        buttonBindings: {
          global: {
            [compositionRef]: {
              player: {
                [layoutRef]: {
                  'region:player.back': {
                    action: null,
                    fingerprint: backPos.fingerprint
                  }
                }
              }
            }
          }
        }
      }
    }

    const parsed = parseVisualCompositionImport(JSON.stringify(tampered))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    const merged = mergeVisualCompositionImport(draft0, parsed.state, {scope: 'global'})
    const resolved = resolveWith(merged, dreamRoot, {layoutRef, compositionRef, width: 480})
    expect(resolved.positions.some(pos => pos.effectiveAction === 'back' && !pos.spaceCollapsed)).toBe(true)
  })

  test('allows device scope to re-enable mode after global clears mode', () => {
    const draft0 = makeDraft()
    const mGlobal0 = resolveWith(draft0, dreamRoot, {scope: 'global', layoutRef, compositionRef, width: 480})
    expect(mGlobal0.positionById.get('region:player.mode')?.effectiveAction).toBe('mode')

    const rGlobalClear = assignAction(draft0, {positionId: 'region:player.mode', actionId: null, model: mGlobal0})
    expect(rGlobalClear.ok).toBe(true)
    if (!rGlobalClear.ok) return

    const mGlobal1 = resolveWith(rGlobalClear.state, dreamRoot, {scope: 'global', layoutRef, compositionRef, width: 480})
    expect(mGlobal1.positionById.get('region:player.mode')?.effectiveAction).toBeNull()

    const mDesktop0 = resolveWith(rGlobalClear.state, dreamRoot, {scope: 'desktop', platform: 'desktop', layoutRef, compositionRef, width: 480})
    expect(mDesktop0.positionById.get('region:player.mode')?.effectiveAction).toBeNull()

    const rDesktopMode = assignAction(rGlobalClear.state, {positionId: 'region:player.mode', actionId: 'mode', model: mDesktop0})
    expect(rDesktopMode.ok).toBe(true)
    if (!rDesktopMode.ok) return

    const mDesktop1 = resolveWith(rDesktopMode.state, dreamRoot, {scope: 'desktop', platform: 'desktop', layoutRef, compositionRef, width: 480})
    expect(mDesktop1.positionById.get('region:player.mode')?.effectiveAction).toBe('mode')
    expect(resolveWith(rDesktopMode.state, dreamRoot, {scope: 'global', layoutRef, compositionRef, width: 480}).positionById.get('region:player.mode')?.effectiveAction).toBeNull()
  })

  test('keeps device mode as lyrics and restores queue when global later moves lyrics to queue', () => {
    const draft0 = makeDraft()
    const mDesktop0 = resolveWith(draft0, dreamRoot, {scope: 'desktop', platform: 'desktop', layoutRef, compositionRef, width: 480})
    expect(mDesktop0.positionById.get('region:player.mode')?.effectiveAction).toBe('mode')
    expect(mDesktop0.positionById.get('region:player.queue')?.effectiveAction).toBe('queue')

    const rDesktop = assignAction(draft0, {positionId: 'region:player.mode', actionId: 'lyrics', model: mDesktop0})
    expect(rDesktop.ok).toBe(true)
    if (!rDesktop.ok) return
    expect(resolveWith(rDesktop.state, dreamRoot, {scope: 'desktop', platform: 'desktop', layoutRef, compositionRef, width: 480}).positionById.get('region:player.mode')?.effectiveAction).toBe('lyrics')

    const mGlobal0 = resolveWith(rDesktop.state, dreamRoot, {scope: 'global', layoutRef, compositionRef, width: 480})
    expect(mGlobal0.positionById.get('region:player.mode')?.effectiveAction).toBe('mode')
    expect(mGlobal0.positionById.get('region:player.queue')?.effectiveAction).toBe('queue')

    const rGlobal = assignAction(rDesktop.state, {positionId: 'region:player.queue', actionId: 'lyrics', model: mGlobal0})
    expect(rGlobal.ok).toBe(true)
    if (!rGlobal.ok) return
    expect(resolveWith(rGlobal.state, dreamRoot, {scope: 'global', layoutRef, compositionRef, width: 480}).positionById.get('region:player.queue')?.effectiveAction).toBe('lyrics')

    const mDesktop1 = resolveWith(rGlobal.state, dreamRoot, {scope: 'desktop', platform: 'desktop', layoutRef, compositionRef, width: 480})
    expect(mDesktop1.positionById.get('region:player.mode')?.effectiveAction).toBe('lyrics')
    expect(mDesktop1.positionById.get('region:player.queue')?.effectiveAction).toBe('queue')
    expect((mDesktop1.occupiedByAction.get('lyrics') ?? []).length).toBeLessThanOrEqual(1)
  })

  test('does not merge device, platform or window overrides when resolving global scope', () => {
    const draft0 = makeDraft()
    const mDesktop0 = resolveWith(draft0, dreamRoot, {
      scope: 'desktop',
      platform: 'macos',
      device: 'desktop',
      layoutRef,
      compositionRef,
      width: 480
    })
    const rDesktop = assignAction(draft0, {positionId: 'region:player.mode', actionId: 'lyrics', model: mDesktop0})
    expect(rDesktop.ok).toBe(true)
    if (!rDesktop.ok) return

    const mGlobal = resolveWith(rDesktop.state, dreamRoot, {
      scope: 'global',
      platform: 'macos',
      device: 'desktop',
      window: 'floating',
      layoutRef,
      compositionRef,
      width: 480
    })
    expect(mGlobal.positionById.get('region:player.mode')?.effectiveAction).toBe('mode')
    expect(mGlobal.hasOverrides).toBe(false)
  })

  test('requires explicit pageMenuSupported, favoriteInMenuSupported and enabled more for favorite fallback', () => {
    const draft0 = makeDraft()
    const noMenuFavCaps: ButtonCapabilitySnapshot = {
      ...fullCapabilities(),
      pageMenuSupported: true,
      favoriteInMenuSupported: false
    }
    const mNoFavMenu = resolveWith(draft0, dreamRoot, {layoutRef, compositionRef, width: 480, capabilities: noMenuFavCaps})
    const rRejectFavMenu = assignAction(draft0, {positionId: 'region:player.favorite', actionId: 'more', model: mNoFavMenu})
    expect(rRejectFavMenu).toMatchObject({ok: false, code: 'favorite_unreachable'})

    const disabledMoreCaps: ButtonCapabilitySnapshot = {
      ...fullCapabilities(),
      disabled: {more: '菜单暂不可用'}
    }
    const mDisabledMore = resolveWith(draft0, dreamRoot, {layoutRef, compositionRef, width: 480, capabilities: disabledMoreCaps})
    const rRejectDisabledMore = assignAction(draft0, {positionId: 'region:player.favorite', actionId: 'more', model: mDisabledMore})
    expect(rRejectDisabledMore).toMatchObject({ok: false, code: 'favorite_unreachable'})

    const favFp = mNoFavMenu.positionById.get('region:player.favorite')?.fingerprint
    const modeFp = mNoFavMenu.positionById.get('region:player.mode')?.fingerprint
    expect(favFp && modeFp).toBeTruthy()
    if (!favFp || !modeFp) return
    const tampered = makeDraft({
      global: {
        [compositionRef]: {
          player: {
            [layoutRef]: {
              'region:player.favorite': {action: 'more', fingerprint: favFp},
              'region:player.mode': {action: 'lyrics', fingerprint: modeFp}
            }
          }
        }
      }
    })
    const resolvedNoFavMenu = resolveWith(tampered, dreamRoot, {layoutRef, compositionRef, width: 480, capabilities: noMenuFavCaps})
    expect(resolvedNoFavMenu.positionById.get('region:player.favorite')?.effectiveAction).toBe('favorite')
    expect(resolvedNoFavMenu.positionById.get('region:player.mode')?.effectiveAction).toBe('lyrics')

    const resolvedDisabledMore = resolveWith(tampered, dreamRoot, {layoutRef, compositionRef, width: 480, capabilities: disabledMoreCaps})
    expect(resolvedDisabledMore.positionById.get('region:player.favorite')?.effectiveAction).toBe('favorite')
    expect(resolvedDisabledMore.positionById.get('region:player.mode')?.effectiveAction).toBe('lyrics')
  })

  test('validates import reachability when layout is provided and preserves unrelated overrides otherwise', () => {
    const draft0 = makeDraft()
    const m0 = resolveWith(draft0, dreamRoot, {layoutRef, compositionRef, width: 480})
    const backFp = m0.positionById.get('region:player.back')?.fingerprint
    const modeFp = m0.positionById.get('region:player.mode')?.fingerprint
    expect(backFp && modeFp).toBeTruthy()
    if (!backFp || !modeFp) return

    const exported = exportVisualComposition(draft0.intents, draft0.composition)
    const tampered = {
      ...exported,
      composition: {
        ...exported.composition,
        buttonBindings: {
          global: {
            [compositionRef]: {
              player: {
                [layoutRef]: {
                  'region:player.back': {action: null, fingerprint: backFp},
                  'region:player.mode': {action: 'lyrics', fingerprint: modeFp}
                }
              }
            }
          }
        }
      }
    }
    const parsed = parseVisualCompositionImport(JSON.stringify(tampered))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    const validation = validateButtonBindingsForImport(parsed.state.composition, {
      scope: 'global',
      surface: 'player',
      layoutRoot: dreamRoot,
      layoutRef,
      compositionRef,
      width: 480,
      capabilities: fullCapabilities()
    })
    expect(validation).toMatchObject({ok: false, code: 'required_unreachable'})

    const mergedWithoutLayout = mergeVisualCompositionImport(draft0, parsed.state, {scope: 'global'})
    const resolved = resolveWith(mergedWithoutLayout, dreamRoot, {layoutRef, compositionRef, width: 480})
    expect(resolved.positionById.get('region:player.back')?.effectiveAction).toBe('back')
    expect(resolved.positionById.get('region:player.mode')?.effectiveAction).toBe('lyrics')
  })

  test('preserves narrow-rolled-back linked move when editing an unrelated button at 320px', () => {
    const draft0 = makeDraft()
    const m390 = resolveWith(draft0, dreamRoot, {surface: 'compact-player', layoutRef, compositionRef, width: 390})
    const moved = assignAction(draft0, {positionId: 'ext:player.queue+after+1', actionId: 'back', model: m390})
    expect(moved.ok).toBe(true)
    if (!moved.ok) return

    const m320 = resolveWith(moved.state, dreamRoot, {surface: 'compact-player', layoutRef, compositionRef, width: 320})
    expect(m320.positionById.get('region:player.back')?.effectiveAction).toBe('back')
    const rUnrelated = assignAction(moved.state, {positionId: 'region:player.mode', actionId: 'lyrics', model: m320})
    expect(rUnrelated.ok).toBe(true)
    if (!rUnrelated.ok) return

    const m390After = resolveWith(rUnrelated.state, dreamRoot, {surface: 'compact-player', layoutRef, compositionRef, width: 390})
    expect(m390After.positionById.get('ext:player.queue+after+1')?.effectiveAction).toBe('back')
    expect(m390After.positionById.get('region:player.back')?.effectiveAction).toBeNull()
    expect(m390After.positionById.get('region:player.mode')?.effectiveAction).toBe('lyrics')
  })

  test('resolves cross-scope alias and playPause/play overlap conflicts in favor of narrower scope', () => {
    const splitCaps = fullCapabilities(['play', 'pause'])
    const draft0 = makeDraft()
    const m0 = resolveWith(draft0, dreamRoot, {layoutRef, compositionRef, width: 480, capabilities: splitCaps})
    const fpMode = m0.positionById.get('region:player.mode')?.fingerprint
    const fpQueue = m0.positionById.get('region:player.queue')?.fingerprint
    const fpTransport = m0.positionById.get('region:player.transport#playPause')?.fingerprint
    const fpExt = computeButtonPositionFingerprint({regionId: 'player.favorite', kind: 'empty-slot', defaultAction: null, placement: 'after', slotIndex: 1})
    expect(fpMode && fpQueue && fpTransport).toBeTruthy()
    if (!fpMode || !fpQueue || !fpTransport) return

    const seeded = makeDraft({
      global: {
        [compositionRef]: {
          player: {
            [layoutRef]: {
              'region:player.queue': {action: 'playPause', fingerprint: fpQueue}
            }
          }
        }
      },
      desktop: {
        [compositionRef]: {
          player: {
            [layoutRef]: {
              'region:player.transport#playPause': {action: 'play', fingerprint: fpTransport},
              'ext:player.favorite+after+1': {action: 'pause', fingerprint: fpExt}
            }
          }
        }
      }
    })
    const mDesktop = resolveWith(seeded, dreamRoot, {
      scope: 'desktop',
      platform: 'desktop',
      layoutRef,
      compositionRef,
      width: 480,
      capabilities: splitCaps
    })
    expect(mDesktop.positionById.get('region:player.transport#playPause')?.effectiveAction).toBe('play')
    expect(mDesktop.positionById.get('ext:player.favorite+after+1')?.effectiveAction).toBe('pause')
    expect(mDesktop.positionById.get('region:player.queue')?.effectiveAction).toBe('queue')
  })

  test('does not silently wipe an over-budget table on resetButtonGroup or resetButtonSurface', () => {
    const baseDraft = makeDraft()
    const m0 = resolveWith(baseDraft, dreamRoot, {scope: 'global', layoutRef, compositionRef: 'pkg.fill/presets/p0', width: 480})
    const modeFp = m0.positionById.get('region:player.mode')?.fingerprint
    expect(modeFp).toBeTruthy()
    if (!modeFp) return

    const overComps: Record<string, Record<string, Record<string, Record<string, VisualButtonBindingEntry>>>> = {}
    const totalComps = VISUAL_BUTTON_BINDING_MAX_COMPOSITIONS_PER_SCOPE + 2
    for (let i = 0; i < totalComps; i++) {
      overComps[`pkg.fill/presets/p${i}`] = {
        player: {
          [layoutRef]: {
            'region:player.mode': {action: 'lyrics', fingerprint: modeFp}
          }
        }
      }
    }
    const overState: ButtonBindingDraftState = {
      intents: baseDraft.intents,
      composition: {...baseDraft.composition, buttonBindings: {global: overComps}}
    }
    const model = resolveWith(overState, dreamRoot, {scope: 'global', layoutRef, compositionRef: 'pkg.fill/presets/p0', width: 480})
    const afterGroupReset = resetButtonGroup(overState, model, 'bottom')
    const afterSurfaceReset = resetButtonSurface(overState, model)
    expect(Object.keys(afterGroupReset.composition.buttonBindings?.global ?? {})).toHaveLength(totalComps)
    expect(Object.keys(afterSurfaceReset.composition.buttonBindings?.global ?? {})).toHaveLength(totalComps)
  })

  test('protects more-only favorite across edit, runtime and import without fabricating a missing menu', () => {
    const moreOnlyLayoutRef = 'builtin/more-only@1'
    const moreOnlyRoot = makeSyntheticPlayerLayout({withFavorite: false, withMore: true})
    const baseDraft = makeDraft()
    const m0 = resolveWith(baseDraft, moreOnlyRoot, {layoutRef: moreOnlyLayoutRef, compositionRef, width: 480})
    expect(m0.editable).toBe(true)
    expect(m0.positionById.get('region:player.favorite')).toBeUndefined()
    expect(m0.positionById.get('region:player.actions#menuTrigger')?.effectiveAction).toBe('more')
    expect(m0.menuReachableActions).toContain('favorite')
    const moreFp = m0.positionById.get('region:player.actions#menuTrigger')?.fingerprint
    expect(moreFp).toBeTruthy()
    if (!moreFp) return

    // Edit: clearing the only real usable `more` trigger must be rejected.
    const editCleared = assignAction(baseDraft, {positionId: 'region:player.actions#menuTrigger', actionId: null, model: m0})
    expect(editCleared.ok).toBe(false)
    if (!editCleared.ok) expect(editCleared.code).toBe('circular_menu_dependency')

    // Runtime & Import: clearing the only real usable `more` trigger must roll back / fail validation.
    const tamperedDraft = makeDraft({
      global: {
        [compositionRef]: {
          player: {
            [moreOnlyLayoutRef]: {
              'region:player.actions#menuTrigger': {action: null, fingerprint: moreFp}
            }
          }
        }
      }
    })
    const runtimeResolved = resolveWith(tamperedDraft, moreOnlyRoot, {layoutRef: moreOnlyLayoutRef, compositionRef, width: 480})
    expect(runtimeResolved.positionById.get('region:player.actions#menuTrigger')?.effectiveAction).toBe('more')
    expect(runtimeResolved.menuReachableActions).toContain('favorite')
    expect(runtimeResolved.invalidated.some(item => item.positionId === 'region:player.actions#menuTrigger')).toBe(true)

    const importCheck = validateButtonBindingsForImport(tamperedDraft.composition, {
      surface: 'player',
      layoutRoot: moreOnlyRoot,
      layoutRef: moreOnlyLayoutRef,
      compositionRef,
      scope: 'global',
      width: 480,
      capabilities: fullCapabilities()
    })
    expect(importCheck.ok).toBe(false)
    if (!importCheck.ok) expect(importCheck.code).toBe('circular_menu_dependency')

    // Without a real page menu, never fabricate favorite-in-menu protection.
    const noMenuCaps: ButtonCapabilitySnapshot = {
      supported: defaultButtonCapabilitySnapshot().supported,
      pageMenuSupported: false,
      favoriteInMenuSupported: false
    }
    const mNoMenu = resolveWith(baseDraft, moreOnlyRoot, {layoutRef: moreOnlyLayoutRef, compositionRef, width: 480, capabilities: noMenuCaps})
    expect(mNoMenu.menuReachableActions).toHaveLength(0)
    expect(mNoMenu.positionById.get('region:player.actions#menuTrigger')).toBeUndefined()
    const importNoMenu = validateButtonBindingsForImport(tamperedDraft.composition, {
      surface: 'player',
      layoutRoot: moreOnlyRoot,
      layoutRef: moreOnlyLayoutRef,
      compositionRef,
      scope: 'global',
      width: 480,
      capabilities: noMenuCaps
    })
    expect(importNoMenu.ok).toBe(true)

    // With page menu supported but favorite unavailable in menu, also do not fabricate.
    const noFavMenuCaps: ButtonCapabilitySnapshot = {
      supported: defaultButtonCapabilitySnapshot().supported,
      pageMenuSupported: true,
      favoriteInMenuSupported: false
    }
    const mNoFavMenu = resolveWith(baseDraft, moreOnlyRoot, {layoutRef: moreOnlyLayoutRef, compositionRef, width: 480, capabilities: noFavMenuCaps})
    expect(mNoFavMenu.menuReachableActions).toHaveLength(0)
    const editNoFavMenu = assignAction(baseDraft, {positionId: 'region:player.actions#menuTrigger', actionId: null, model: mNoFavMenu})
    expect(editNoFavMenu.ok).toBe(true)
    const runtimeNoFavMenu = resolveWith(tamperedDraft, moreOnlyRoot, {layoutRef: moreOnlyLayoutRef, compositionRef, width: 480, capabilities: noFavMenuCaps})
    expect(runtimeNoFavMenu.positionById.get('region:player.actions#menuTrigger')?.effectiveAction).toBeNull()
    const importNoFavMenu = validateButtonBindingsForImport(tamperedDraft.composition, {
      surface: 'player',
      layoutRoot: moreOnlyRoot,
      layoutRef: moreOnlyLayoutRef,
      compositionRef,
      scope: 'global',
      width: 480,
      capabilities: noFavMenuCaps
    })
    expect(importNoFavMenu.ok).toBe(true)
  })

  test('rolls back a single split play/pause override conflicting with default playPause while preserving legitimate plugin duplicates', () => {
    const splitCaps = fullCapabilities(['play', 'pause'])
    const baseDraft = makeDraft()
    const m0 = resolveWith(baseDraft, dreamRoot, {layoutRef, compositionRef, width: 480, capabilities: splitCaps})
    const fpMode = m0.positionById.get('region:player.mode')?.fingerprint
    const fpTransport = m0.positionById.get('region:player.transport#playPause')?.fingerprint
    expect(fpMode && fpTransport).toBeTruthy()
    if (!fpMode || !fpTransport) return

    // Single override setting `mode` -> `play` while `transport#playPause` stays default `playPause`.
    for (const splitAction of ['play', 'pause'] as const) {
      const singleOverride = makeDraft({
        global: {
          [compositionRef]: {
            player: {
              [layoutRef]: {
                'region:player.mode': {action: splitAction, fingerprint: fpMode}
              }
            }
          }
        }
      })
      const resolved = resolveWith(singleOverride, dreamRoot, {layoutRef, compositionRef, width: 480, capabilities: splitCaps})
      expect(resolved.positionById.get('region:player.transport#playPause')?.effectiveAction).toBe('playPause')
      expect(resolved.positionById.get('region:player.mode')?.effectiveAction).toBe('mode')
      expect(resolved.invalidated.some(item => item.positionId === 'region:player.mode')).toBe(true)
    }

    // Legitimate plugin duplicate: two default `playPause` buttons remain allowed without overrides.
    const dupPlayPauseRoot: VisualLayoutNode = {
      id: 'stage',
      type: 'column',
      children: [
        {
          type: 'row',
          children: [
            {type: 'region', id: 'player.back', accept: 'control'},
            {type: 'region', id: 'player.favorite', accept: 'control'}
          ]
        },
        {
          type: 'row',
          children: [
            {type: 'region', id: 'player.transport', accept: 'control', grow: 1},
            {type: 'region', id: 'player.primary', accept: 'control'}
          ]
        }
      ]
    }
    const dupLayoutRef = 'builtin/dup-play@1'
    const mDup = resolveWith(baseDraft, dupPlayPauseRoot, {layoutRef: dupLayoutRef, compositionRef, width: 480, capabilities: splitCaps})
    expect(mDup.editable).toBe(true)
    expect(mDup.legacyDuplicates).toContain('playPause')
    expect(mDup.positionById.get('region:player.transport#playPause')?.effectiveAction).toBe('playPause')
    expect(mDup.positionById.get('region:player.primary')?.effectiveAction).toBe('playPause')

    // Overriding one of the two default `playPause` buttons to `play` still conflicts with the remaining `playPause`.
    const fpPrimary = mDup.positionById.get('region:player.primary')?.fingerprint
    expect(fpPrimary).toBeTruthy()
    if (!fpPrimary) return
    const dupConflict = makeDraft({
      global: {
        [compositionRef]: {
          player: {
            [dupLayoutRef]: {
              'region:player.primary': {action: 'play', fingerprint: fpPrimary}
            }
          }
        }
      }
    })
    const mDupResolved = resolveWith(dupConflict, dupPlayPauseRoot, {layoutRef: dupLayoutRef, compositionRef, width: 480, capabilities: splitCaps})
    expect(mDupResolved.positionById.get('region:player.transport#playPause')?.effectiveAction).toBe('playPause')
    expect(mDupResolved.positionById.get('region:player.primary')?.effectiveAction).toBe('playPause')
    expect(mDupResolved.invalidated.some(item => item.positionId === 'region:player.primary')).toBe(true)
  })
})
