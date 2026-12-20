import {describe, expect, test} from 'vitest'
import {collectEffectiveVisualAdjustments, normalizeVisualLayoutAdjustments, resolveVisualLayoutAtWidth, resolveVisualLayoutRuntime, visualLayoutAdjustmentKey, visualLayoutReferenceKey} from '../src/features/visual/layoutAdjustments'
import {
  changedVisualCompositionScopes,
  clearScopedDraftLayoutState,
  clearScopedDraftRegionAdjustment,
  clearVisualLayoutOverride,
  commitVisualCompositionHistory,
  createVisualCompositionHistory,
  diffVisualComposition,
  diffVisualCompositionByScope,
  exportVisualComposition,
  getVisualComposition,
  getVisualLayoutFullOverride,
  getVisualLayoutOverride,
  getVisualScopeParams,
  installVisualComposition,
  listVisualCompositionScopes,
  mergeVisualCompositionImport,
  parseVisualCompositionImport,
  redoVisualCompositionHistory,
  resetVisualCompositionHistory,
  resolveEffectiveVisualParams,
  resolveVisualParamsWithSources,
  restoreVisualScopeDraft,
  setVisualComposition,
  undoVisualCompositionHistory,
  visualCompositionDraft,
  visualCompositionScopeKey,
  visualCompositionState,
  withScopedDraftChoice,
  withScopedDraftLayout,
  withScopedDraftParam,
  withScopedDraftPreset,
  withScopedDraftRegionAdjustment,
  withScopedDraftRegionHide,
  withScopedDraftRegionRestore,
  withVisualCompositionHistoryState,
  type VisualCompositionState
} from '../src/features/visual/composition'
import {normalizeVisualComposition} from '../src/features/visual/compositionModel'
import {collectLayoutRegions, compileVisualLayout, getVisualBuiltinLayout, selectLayoutRoot, type VisualLayoutDocument, type VisualLayoutNode} from '../src/features/visual/layout'
import {resolveVisualSurfaceLayout} from '../src/features/visual/layoutSurface'
import {emptyVisualIntents, normalizeVisualIntents, type ActiveVisualPreset, type VisualEffectiveEntry, type VisualSelectionSnapshot} from '../src/features/visual/rules'
import {VISUAL_STATE_STORAGE_KEY} from '../src/features/visual/storage'
import {buildFloatingLayoutModel, buildFloatingLayoutRequest} from '../src/features/lyrics/floatingLyricsLayout'

const PLATFORMS = ['macos', 'windows', 'linux', 'ios', 'android', 'harmony'] as const
const EMPTY_INTENTS = emptyVisualIntents()

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function mustKey(scope: string, target: string, layoutRef: string): string {
  const key = visualLayoutAdjustmentKey(scope, target, layoutRef)
  if (!key) throw new Error(`layout adjustment key invalid: ${scope}/${target}/${layoutRef}`)
  return key
}

function compositionWith(extra: Record<string, unknown>): VisualCompositionState['composition'] {
  return normalizeVisualComposition({version: 1, params: {}, layouts: {}, ...extra})
}

function stateWith(extra: Record<string, unknown>, intents = EMPTY_INTENTS): VisualCompositionState {
  return visualCompositionState(intents, compositionWith(extra))
}

function memoryStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  const values = new Map<string, string>()
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, String(value))
    },
    removeItem: key => {
      values.delete(key)
    }
  }
}

function makeSnapshot(
  input: {
    readonly platform?: string
    readonly device?: string
    readonly window?: string
    readonly entries?: readonly VisualEffectiveEntry[]
    readonly preset?: ActiveVisualPreset
  } = {}
): VisualSelectionSnapshot {
  const entries = input.entries ? [...input.entries] : []
  const byTarget: Record<string, VisualEffectiveEntry> = {}
  for (const entry of entries) byTarget[entry.target] = entry
  return {
    revision: 1,
    platform: input.platform ?? 'ios',
    device: input.device ?? 'phone',
    ...(input.window ? {window: input.window} : {}),
    reducedMotion: false,
    intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}}),
    entries,
    byTarget,
    ...(input.preset ? {preset: input.preset} : {}),
    conflicts: []
  }
}

function regionMap(root: VisualLayoutNode) {
  return new Map(collectLayoutRegions(root).map(region => [region.id, region]))
}

function regionOrder(root: VisualLayoutNode) {
  return collectLayoutRegions(root).map(region => region.id)
}

function findNode(root: VisualLayoutNode, predicate: (node: VisualLayoutNode) => boolean): VisualLayoutNode | undefined {
  if (predicate(root)) return root
  for (const child of root.children ?? []) {
    const found = findNode(child, predicate)
    if (found) return found
  }
  return undefined
}

function builtinLayout(surface: string): VisualLayoutDocument {
  const record = getVisualBuiltinLayout(surface)
  if (!record) throw new Error(`missing builtin ${surface}`)
  return clone(record.document)
}

function layoutEntry(reference: string, document: VisualLayoutDocument): VisualEffectiveEntry {
  const [plugin, category, id] = reference.split('/')
  return {
    target: `layout:${document.surface}`,
    kind: 'plugin',
    source: 'global',
    reference,
    plugin,
    category: category as 'layouts',
    id,
    title: '测试布局',
    digest: 'digest-r45',
    document: document as unknown as Readonly<Record<string, unknown>>
  }
}

function pluginComposition(entry: VisualEffectiveEntry, extras: Record<string, unknown> = {}): VisualCompositionState {
  const defaultLayouts = {
    'phone|layout:player': {
      layoutRef: entry.reference,
      root: {
        type: 'column',
        children: [
          {type: 'region', id: 'player.back', accept: 'control', optional: true},
          {type: 'region', id: 'player.favorite', accept: 'control', optional: true, width: 321}
        ]
      }
    }
  }
  return stateWith({...extras, layouts: extras.layouts ?? defaultLayouts})
}

describe('R45 composition model normalization', () => {
  test('keeps legacy fields, normalizes scoped params/adjustments and omits empty optional fields', () => {
    const normalized = normalizeVisualComposition({
      version: 1,
      params: {accent: '#112233', 'account-id': 'secret', caption: 'ok', invalid: 'https://example.com'},
      layouts: {
        'phone|layout:player': {layoutRef: 'clear.dream/layouts/player', root: {type: 'column', children: [{type: 'space'}]}},
        'phone|layout:lyrics': {layoutRef: 'builtin/player@1', root: {type: 'column', children: []}}
      },
      paramsByScope: {
        phone: {accent: '#ff0000', 'session-id': 'secret', bad: 'https://example.com'},
        floating: {glow: 0.4},
        'bad scope': {accent: '#000000'}
      },
      adjustments: {
        'phone|layout:player|builtin/player@1': [
          {op: 'hide', region: 'player.title'},
          {op: 'move', region: 'player.back', before: 'player.title', extra: 'drop'},
          {op: 'replace', region: 'player.accessory', node: {type: 'column', children: [{type: 'space'}]}},
          {op: 'restore', region: 'player.volume'},
          {op: 'hide', region: 'bad region'},
          {op: 'hide', region: 'player.queue', secret: 1}
        ],
        'bad key': [{op: 'hide', region: 'player.title'}],
        'phone|layout:player|clear.dream/layouts/player': [{op: 'hide', region: 'player.favorite'}]
      }
    })
    expect(Object.keys(normalized.params).sort()).toEqual(['accent', 'caption'])
    expect(Object.keys(normalized.layouts)).toEqual(['phone|layout:player'])
    expect(normalized.layouts['phone|layout:player'].layoutRef).toBe('clear.dream/layouts/player')
    expect(normalized.paramsByScope).toEqual({phone: {accent: '#ff0000'}, 'desktop@floating': {glow: 0.4}})
    expect(Object.keys(normalized.adjustments ?? {}).sort()).toEqual(['phone|layout:player|builtin/player', 'phone|layout:player|clear.dream/layouts/player'])
    expect(normalized.adjustments?.[mustKey('phone', 'layout:player', 'builtin/player@1')]).toEqual([
      {op: 'hide', region: 'player.title'},
      {op: 'replace', region: 'player.accessory', node: {type: 'column', children: [{type: 'space'}]}},
      {op: 'restore', region: 'player.volume'}
    ])
    expect(visualLayoutReferenceKey('builtin/player@1')).toBe('builtin/player')
    expect(visualLayoutReferenceKey('builtin/player@2')).toBe('builtin/player')
    expect(normalizeVisualLayoutAdjustments({'phone|layout:player|builtin/missing@1': [{op: 'hide', region: 'player.title'}]})).toEqual({})
    expect(Object.keys(normalizeVisualComposition({version: 1, params: {}, layouts: {}}))).toEqual(['version', 'params', 'layouts'])
  })
})

describe('R45 scoped parameters, presets, layouts and region drafts', () => {
  test('resolves device/window parameters with legacy fallback and keeps other scopes untouched', () => {
    const snapshot = makeSnapshot({
      platform: 'ios',
      device: 'phone',
      preset: {
        reference: 'clear.dream/presets/player',
        plugin: 'clear.dream',
        id: 'player',
        title: '预设',
        digest: 'd',
        layout: 'clear.dream/layouts/player',
        bindings: {},
        params: {accent: '#preset', font: 12}
      }
    })
    const composition = compositionWith({
      params: {accent: '#legacy', legacy_only: true, shared: 'legacy'},
      paramsByScope: {
        global: {shared: 'global'},
        ios: {shared: 'ios', platform_only: true},
        phone: {accent: '#phone'},
        tablet: {accent: '#tablet'}
      }
    })
    expect(resolveEffectiveVisualParams(snapshot, composition)).toEqual({
      accent: '#phone',
      font: 12,
      legacy_only: true,
      shared: 'ios',
      platform_only: true
    })
    const withSources = resolveVisualParamsWithSources(snapshot, composition)
    expect(withSources.sources.accent).toBe('phone')
    expect(withSources.sources.shared).toBe('ios')
    expect(withSources.sources.legacy_only).toBe('legacy')
    expect(withSources.sources.font).toBe('preset')
    expect(getVisualScopeParams(composition, {scope: 'device', device: 'phone', platform: 'ios'})).toEqual({accent: '#phone'})
    expect(getVisualScopeParams(composition, {scope: 'device', device: 'tablet', platform: 'ios'})).toEqual({accent: '#tablet'})
    expect(visualCompositionScopeKey({scope: 'device', device: 'floating', platform: 'macos'})).toBe('desktop@floating')
  })

  test('pure draft edits default to the current scope and do not change tablet, desktop, car or global records', () => {
    const base = stateWith(
      {
        params: {legacy: true},
        paramsByScope: {phone: {accent: '#phone'}, tablet: {accent: '#tablet'}, global: {accent: '#global'}},
        layouts: {
          'phone|layout:player': {layoutRef: 'test.pkg/layouts/player', root: {type: 'column', children: [{type: 'space'}]}},
          'tablet|layout:player': {layoutRef: 'test.pkg/layouts/player', root: {type: 'column', children: [{type: 'space'}]}}
        },
        adjustments: {
          [mustKey('phone', 'layout:player', 'builtin/player@1')]: [{op: 'hide', region: 'player.title'}],
          [mustKey('tablet', 'layout:player', 'builtin/player@1')]: [{op: 'hide', region: 'player.volume'}]
        }
      },
      normalizeVisualIntents({
        version: 1,
        regions: {preset: {kind: 'plugin', ref: 'global.pkg/presets/player'} as never},
        devices: {
          phone: {preset: {kind: 'plugin', ref: 'phone.pkg/presets/player'}},
          tablet: {preset: {kind: 'plugin', ref: 'tablet.pkg/presets/player'}}
        },
        global: {preset: {kind: 'plugin', ref: 'global.pkg/presets/player'}}
      })
    )
    let draft: VisualCompositionState = visualCompositionDraft(base.intents, base.composition, 'device', 'phone', {platform: 'ios'})
    draft = withScopedDraftParam(draft, 'accent', '#edited')
    draft = withScopedDraftChoice(draft, {target: 'region:player.volume', choice: 'off'})
    draft = withScopedDraftPreset(draft, 'clear.dream/presets/player')
    const phoneAdjustmentKey = mustKey('phone', 'layout:player', 'builtin/player@1')
    draft = withScopedDraftRegionHide(draft, {target: 'layout:player', layoutRef: 'builtin/player@1', region: 'player.queue'})
    expect(draft.composition.paramsByScope?.phone).toEqual({accent: '#edited'})
    expect(draft.composition.paramsByScope?.tablet).toEqual({accent: '#tablet'})
    expect(draft.composition.paramsByScope?.global).toEqual({accent: '#global'})
    expect(draft.composition.params).toEqual({legacy: true})
    expect(draft.intents.devices.phone?.preset).toEqual({kind: 'plugin', ref: 'clear.dream/presets/player'})
    expect(draft.intents.devices.phone?.['region:player.volume']).toEqual({kind: 'off'})
    expect(draft.intents.devices.tablet?.preset).toEqual({kind: 'plugin', ref: 'tablet.pkg/presets/player'})
    expect(draft.intents.global.preset).toEqual({kind: 'plugin', ref: 'global.pkg/presets/player'})
    expect(draft.composition.adjustments?.[phoneAdjustmentKey]).toEqual([
      {op: 'hide', region: 'player.title'},
      {op: 'hide', region: 'player.queue'}
    ])
    expect(draft.composition.adjustments?.[mustKey('tablet', 'layout:player', 'builtin/player@1')]).toEqual([{op: 'hide', region: 'player.volume'}])
    expect(draft.composition.layouts['tablet|layout:player'].layoutRef).toBe('test.pkg/layouts/player')

    draft = withScopedDraftRegionRestore(draft, {target: 'layout:player', layoutRef: 'builtin/player@1', region: 'player.queue'})
    expect(draft.composition.adjustments?.[phoneAdjustmentKey]).toEqual([
      {op: 'hide', region: 'player.title'},
      {op: 'restore', region: 'player.queue'}
    ])
    draft = clearScopedDraftRegionAdjustment(draft, {target: 'layout:player', layoutRef: 'builtin/player@1', region: 'player.queue'})
    expect(draft.composition.adjustments?.[phoneAdjustmentKey]).toEqual([{op: 'hide', region: 'player.title'}])
    draft = clearScopedDraftRegionAdjustment(draft, {target: 'layout:player', layoutRef: 'builtin/player@1', region: 'player.title'})
    expect(Object.hasOwn(draft.composition.adjustments ?? {}, phoneAdjustmentKey)).toBe(false)
    const moved = withScopedDraftRegionAdjustment(draft, {
      target: 'layout:player',
      layoutRef: 'builtin/player@1',
      region: 'player.queue',
      adjustment: {op: 'move', region: 'player.queue', before: 'player.progress'}
    })
    expect(moved.composition.adjustments?.[phoneAdjustmentKey]).toEqual([{op: 'move', region: 'player.queue', before: 'player.progress'}])

    const floatingDraft = visualCompositionDraft(base.intents, base.composition, 'device', 'floating', {platform: 'macos'})
    const floatingEdited = withScopedDraftParam(floatingDraft, 'glow', 0.5)
    expect(floatingEdited.composition.paramsByScope?.['desktop@floating']).toEqual({glow: 0.5})
    expect(floatingEdited.composition.paramsByScope?.phone).toEqual({accent: '#phone'})
    const scopedLayout = withScopedDraftLayout(draft, {
      target: 'layout:player',
      layoutRef: 'test.pkg/layouts/player',
      root: {type: 'column', children: [{type: 'space'}, {type: 'space'}]}
    })
    expect(scopedLayout.composition.layouts['phone|layout:player']?.layoutRef).toBe('test.pkg/layouts/player')
    expect(scopedLayout.composition.layouts['tablet|layout:player']?.layoutRef).toBe('test.pkg/layouts/player')
    expect(scopedLayout.composition.layouts['phone|layout:player']?.root.children?.length).toBe(2)
    expect(scopedLayout.composition.layouts['tablet|layout:player']?.root.children?.length).toBe(1)
  })

  test('explicit builtin and clearing local scope keep legacy inheritance recoverable', () => {
    const legacyState = visualCompositionState(
      normalizeVisualIntents({
        version: 1,
        regions: {'region:player.volume': {kind: 'off'}},
        devices: {},
        global: {'layout:player': {kind: 'plugin', ref: 'global.pkg/layouts/player'}}
      }),
      compositionWith({
        params: {accent: '#legacy'},
        paramsByScope: {phone: {accent: '#phone'}, tablet: {accent: '#tablet'}, global: {accent: '#global'}},
        layouts: {
          'phone|layout:player': {layoutRef: 'test.pkg/layouts/player', root: {type: 'column', children: [{type: 'space'}]}},
          'tablet|layout:player': {layoutRef: 'test.pkg/layouts/player', root: {type: 'column', children: [{type: 'space'}]}}
        },
        adjustments: {
          [mustKey('phone', 'layout:player', 'builtin/player@1')]: [{op: 'hide', region: 'player.title'}],
          [mustKey('tablet', 'layout:player', 'builtin/player@1')]: [{op: 'hide', region: 'player.volume'}]
        }
      })
    )
    let draft: VisualCompositionState = visualCompositionDraft(legacyState.intents, legacyState.composition, 'device', 'phone', {platform: 'ios'})
    draft = withScopedDraftChoice(draft, {target: 'layout:player', choice: {kind: 'builtin'}})
    expect(draft.intents.devices.phone?.['layout:player']).toEqual({kind: 'builtin'})
    const restored = restoreVisualScopeDraft(draft, {scope: 'device', device: 'phone', platform: 'ios'})
    expect(restored.intents.devices.phone).toBeUndefined()
    expect(restored.intents.global['layout:player']).toEqual({kind: 'plugin', ref: 'global.pkg/layouts/player'})
    expect(restored.intents.regions['region:player.volume']).toEqual({kind: 'off'})
    expect(restored.composition.params).toEqual({accent: '#legacy'})
    expect(restored.composition.paramsByScope).toEqual({tablet: {accent: '#tablet'}, global: {accent: '#global'}})
    expect(Object.hasOwn(restored.composition.layouts, 'phone|layout:player')).toBe(false)
    expect(Object.hasOwn(restored.composition.layouts, 'tablet|layout:player')).toBe(true)
    expect(Object.hasOwn(restored.composition.adjustments ?? {}, mustKey('phone', 'layout:player', 'builtin/player@1'))).toBe(false)
    expect(restored.composition.adjustments?.[mustKey('tablet', 'layout:player', 'builtin/player@1')]).toEqual([{op: 'hide', region: 'player.volume'}])

    const clearedTarget = clearScopedDraftLayoutState(draft, {target: 'layout:player'})
    expect(Object.hasOwn(clearedTarget.composition.layouts, 'phone|layout:player')).toBe(false)
    expect(Object.hasOwn(clearedTarget.composition.adjustments ?? {}, mustKey('phone', 'layout:player', 'builtin/player@1'))).toBe(false)
    expect(clearedTarget.composition.paramsByScope?.phone).toEqual({accent: '#phone'})
    expect(clearedTarget.intents.devices.phone?.['layout:player']).toEqual({kind: 'builtin'})
    expect(Object.hasOwn(clearedTarget.composition.layouts, 'tablet|layout:player')).toBe(true)
  })

  test('draft history supports undo, redo, deduplication and reset as pure values', () => {
    const initial = stateWith({params: {accent: '#000000'}})
    let history = createVisualCompositionHistory(initial, 2)
    const first = withScopedDraftParam(initial, 'accent', '#111111', {device: 'phone'})
    const second = withScopedDraftParam(first, 'accent', '#222222', {device: 'phone'})
    const third = withScopedDraftParam(second, 'accent', '#333333', {device: 'phone'})
    history = commitVisualCompositionHistory(history, first)
    expect(commitVisualCompositionHistory(history, first)).toBe(history)
    history = commitVisualCompositionHistory(history, second)
    history = commitVisualCompositionHistory(history, third)
    expect(history.past).toHaveLength(2)
    expect(history.present.composition.paramsByScope?.phone.accent).toBe('#333333')
    history = undoVisualCompositionHistory(history)
    expect(history.present.composition.paramsByScope?.phone.accent).toBe('#222222')
    history = undoVisualCompositionHistory(history)
    expect(history.present.composition.paramsByScope?.phone.accent).toBe('#111111')
    expect(undoVisualCompositionHistory(history).present.composition.paramsByScope?.phone.accent).toBe('#111111')
    history = redoVisualCompositionHistory(history)
    expect(history.present.composition.paramsByScope?.phone.accent).toBe('#222222')
    history = resetVisualCompositionHistory(history, initial)
    expect(history.past).toEqual([])
    expect(history.future).toEqual([])
    expect(history.present).toEqual(withVisualCompositionHistoryState(initial))
  })
})

describe('R45 semantic region adjustments', () => {
  test('applies hide, move and replace by stable region id, keeps unmodified regions from the new builtin version and supports builtin/derived/external bases', () => {
    const base = builtinLayout('player')
    const adjustments = compositionWith({
      adjustments: {
        'phone|layout:player|builtin/player@1': [
          {op: 'hide', region: 'player.title'},
          {op: 'move', region: 'player.queue', before: 'player.progress'},
          {op: 'replace', region: 'player.accessory', node: {type: 'component', ref: 'test.pkg/widgets/dial'}},
          {op: 'hide', region: 'player.volume'}
        ]
      }
    })
    const runtime = resolveVisualLayoutRuntime({
      layout: base,
      layoutRef: 'builtin/player@1',
      target: 'layout:player',
      adjustments: adjustments.adjustments,
      platform: 'ios',
      device: 'phone'
    })
    expect(runtime.adjustment.semantic).toBe(true)
    expect(runtime.adjustment.applied).toHaveLength(4)
    expect(runtime.adjustment.skipped).toEqual([])
    const regions = regionMap(runtime.layout.root)
    expect(regions.get('player.title')?.hidden).toBe(true)
    expect(regions.get('player.volume')?.hidden).toBe(true)
    expect(regions.get('player.favorite')?.hidden).toBe(false)
    expect(regionOrder(runtime.layout.root).indexOf('player.queue')).toBeLessThan(regionOrder(runtime.layout.root).indexOf('player.progress'))
    expect(regions.has('player.accessory')).toBe(false)
    expect(findNode(runtime.layout.root, node => node.type === 'component' && node.ref === 'test.pkg/widgets/dial')).toBeDefined()

    // An upgraded built-in version at the same stable family keeps user edits
    // while unmodified regions and newly added regions follow the new document.
    const upgraded = builtinLayout('player')
    const favorite = findNode(upgraded.root, node => node.type === 'region' && node.id === 'player.favorite') as unknown as {width?: number} | undefined
    expect(favorite).toBeDefined()
    if (favorite) favorite.width = 99
    expect(upgraded.root.type).toBe('column')
    const rootChildren = upgraded.root as unknown as {children?: VisualLayoutNode[]}
    rootChildren.children = [...(rootChildren.children ?? []), {type: 'region', id: 'player.new_region', accept: 'control', optional: true}]
    const upgradedRuntime = resolveVisualLayoutRuntime({
      layout: upgraded,
      layoutRef: 'builtin/player@2',
      target: 'layout:player',
      adjustments: adjustments.adjustments,
      platform: 'ios',
      device: 'phone'
    })
    const upgradedRegions = regionMap(upgradedRuntime.layout.root)
    expect(upgradedRegions.get('player.title')?.hidden).toBe(true)
    expect(upgradedRegions.get('player.favorite')?.node.width).toBe(99)
    expect(upgradedRegions.get('player.new_region')).toBeDefined()
    expect(upgradedRegions.get('player.new_region')?.hidden).toBe(false)

    // A derived layout first expands its author adjustments, then user edits apply.
    const derived = compileVisualLayout({
      schema: 1,
      surface: 'player',
      base: 'builtin/player@1',
      adjustments: [{op: 'hide', region: 'player.volume'}],
      platforms: [...PLATFORMS],
      capabilities: ['visual.layout']
    })
    expect(derived.ok).toBe(true)
    if (!derived.ok) return
    const derivedAdjustments = compositionWith({
      adjustments: {'phone|layout:player|test.pkg/layouts/derived': [{op: 'hide', region: 'player.title'}]}
    })
    const derivedRuntime = resolveVisualLayoutRuntime({
      layout: derived.layout,
      layoutRef: 'test.pkg/layouts/derived',
      target: 'layout:player',
      adjustments: derivedAdjustments.adjustments,
      platform: 'ios',
      device: 'phone'
    })
    const derivedRegions = regionMap(derivedRuntime.layout.root)
    expect(derivedRegions.get('player.volume')?.hidden).toBe(true)
    expect(derivedRegions.get('player.title')?.hidden).toBe(true)
    expect(derivedRegions.get('player.favorite')?.hidden).toBe(false)

    // External complete pages accept the same semantic edits.
    const external: VisualLayoutDocument = {
      schema: 1,
      surface: 'player',
      root: {
        type: 'column',
        children: [
          {type: 'region', id: 'player.back', accept: 'control', optional: true},
          {type: 'region', id: 'player.title', accept: 'title', optional: true}
        ]
      }
    }
    const externalAdjustments = compositionWith({
      adjustments: {'phone|layout:player|other.pkg/layouts/full': [{op: 'move', region: 'player.title', before: 'player.back'}]}
    })
    const externalRuntime = resolveVisualLayoutRuntime({
      layout: external,
      layoutRef: 'other.pkg/layouts/full',
      target: 'layout:player',
      adjustments: externalAdjustments.adjustments,
      platform: 'ios',
      device: 'phone'
    })
    expect(regionOrder(externalRuntime.layout.root)).toEqual(['player.title', 'player.back'])
  })

  test('selects the current breakpoint before applying edits and skips missing targets or anchors independently with recoverable details', () => {
    const rawDocument: VisualLayoutDocument = {
      schema: 1,
      surface: 'player',
      platforms: [...PLATFORMS],
      capabilities: ['visual.layout'],
      root: {
        type: 'column',
        children: [
          {type: 'region', id: 'player.narrow_title', accept: 'title', optional: true},
          {type: 'region', id: 'player.narrow_back', accept: 'control', optional: true},
          {type: 'region', id: 'player.narrow_queue', accept: 'control', optional: true},
          {type: 'region', id: 'player.narrow_favorite', accept: 'control', optional: true}
        ]
      },
      breakpoints: [
        {
          minWidth: 600,
          root: {
            type: 'column',
            children: [
              {type: 'region', id: 'player.wide_title', accept: 'title', optional: true},
              {type: 'region', id: 'player.wide_back', accept: 'control', optional: true}
            ]
          }
        }
      ]
    }
    const compiled = compileVisualLayout(rawDocument)
    expect(compiled.ok).toBe(true)
    if (!compiled.ok) return
    const adjustments = compositionWith({
      adjustments: {
        'phone|layout:player|test.pkg/layouts/breakpoints': [
          {op: 'hide', region: 'player.narrow_title'},
          {op: 'move', region: 'player.narrow_queue', before: 'player.missing_anchor'},
          {op: 'move', region: 'player.narrow_favorite', after: 'player.narrow_back'},
          {op: 'hide', region: 'player.narrow_missing'},
          {op: 'hide', region: 'player.wide_title'}
        ]
      }
    })
    const input = {
      layout: compiled.layout,
      layoutRef: 'test.pkg/layouts/breakpoints',
      target: 'layout:player',
      adjustments: adjustments.adjustments,
      platform: 'ios',
      device: 'phone'
    }
    const narrow = resolveVisualLayoutAtWidth({...input, width: 390})
    expect(regionMap(narrow.root).get('player.narrow_title')?.hidden).toBe(true)
    expect(regionOrder(narrow.root)).toEqual(['player.narrow_title', 'player.narrow_back', 'player.narrow_favorite', 'player.narrow_queue'])
    expect(narrow.adjustment.skipped.some(item => item.region === 'player.narrow_missing' && item.reason === 'region_missing' && item.recoverable)).toBe(true)
    expect(narrow.adjustment.skipped.some(item => item.region === 'player.narrow_queue' && item.reason === 'anchor_missing' && item.adjustment.op === 'move')).toBe(true)
    expect(narrow.adjustment.skipped.some(item => item.region === 'player.wide_title' && item.reason === 'region_missing')).toBe(true)
    expect(narrow.adjustment.skipped.some(item => item.slot === 'root')).toBe(true)

    // Switching width changes only the selected breakpoint; edits are applied
    // to that root instead of being baked into a single copied tree.
    const wide = resolveVisualLayoutAtWidth({...input, width: 900})
    expect(regionMap(wide.root).get('player.wide_title')?.hidden).toBe(true)
    expect(wide.adjustment.skipped.some(item => item.region === 'player.wide_title')).toBe(false)
    expect(wide.adjustment.skipped.filter(item => item.reason === 'region_missing').length).toBeGreaterThanOrEqual(4)

    const documentRuntime = resolveVisualLayoutRuntime(input)
    expect(selectLayoutRoot(documentRuntime.layout, 390)).toEqual(narrow.root)
    expect(selectLayoutRoot(documentRuntime.layout, 900)).toEqual(wide.root)
    // Stored adjustments are kept so a later base update can apply them again.
    const preserved = normalizeVisualComposition({version: 1, params: {}, layouts: {}, adjustments: adjustments.adjustments})
    expect(preserved.adjustments?.[mustKey('phone', 'layout:player', 'test.pkg/layouts/breakpoints')]).toHaveLength(5)
  })

  test('protects required actions, honors default visibility and explicit restore across inherited scopes', () => {
    const compact = builtinLayout('compact-player')
    const compactRef = 'builtin/compact-player@1'
    const protectedHide = compositionWith({
      adjustments: {'phone|layout:compact-player|builtin/compact-player': [{op: 'hide', region: 'player.primary'}]}
    })
    const hiddenRuntime = resolveVisualLayoutRuntime({
      layout: compact,
      layoutRef: compactRef,
      target: 'layout:compact-player',
      adjustments: protectedHide.adjustments,
      platform: 'ios',
      device: 'phone'
    })
    expect(hiddenRuntime.adjustment.skipped).toEqual([expect.objectContaining({region: 'player.primary', reason: 'host_protected', recoverable: true, op: 'hide'})])
    const primary = regionMap(hiddenRuntime.layout.root).get('player.primary')
    expect(primary?.requiredAction).toBe('playPause')
    expect(primary?.hidden).toBe(false)

    const invalidReplace = compositionWith({
      adjustments: {'phone|layout:compact-player|builtin/compact-player': [{op: 'replace', region: 'player.primary', node: {type: 'component', ref: 'test.pkg/widgets/dial'}}]}
    })
    const invalidReplaceRuntime = resolveVisualLayoutRuntime({
      layout: compact,
      layoutRef: compactRef,
      target: 'layout:compact-player',
      adjustments: invalidReplace.adjustments,
      platform: 'ios',
      device: 'phone'
    })
    expect(invalidReplaceRuntime.adjustment.skipped[0]).toMatchObject({region: 'player.primary', reason: 'host_protected'})
    expect(regionMap(invalidReplaceRuntime.layout.root).get('player.primary')?.requiredAction).toBe('playPause')

    const validReplace = compositionWith({
      adjustments: {
        'phone|layout:compact-player|builtin/compact-player': [{op: 'replace', region: 'player.primary', node: {type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'playPause', width: 88}}]
      }
    })
    const validReplaceRuntime = resolveVisualLayoutRuntime({
      layout: compact,
      layoutRef: compactRef,
      target: 'layout:compact-player',
      adjustments: validReplace.adjustments,
      platform: 'ios',
      device: 'phone'
    })
    expect(validReplaceRuntime.adjustment.skipped).toEqual([])
    expect(regionMap(validReplaceRuntime.layout.root).get('player.primary')?.node.width).toBe(88)

    const displayDocument: VisualLayoutDocument = {
      schema: 1,
      surface: 'player',
      root: {
        type: 'column',
        children: [
          {type: 'region', id: 'player.back', accept: 'control', optional: true},
          {type: 'region', id: 'player.title', accept: 'title', optional: true},
          {type: 'region', id: 'player.accessory', accept: 'widget', optional: true, hidden: true}
        ]
      }
    }
    const displayRef = 'test.pkg/layouts/display'
    const displayAdjustments = compositionWith({
      adjustments: {
        [`phone|layout:player|${displayRef}`]: [
          {op: 'hide', region: 'player.title'},
          {op: 'restore', region: 'player.title'}
        ]
      }
    })
    const effective = collectEffectiveVisualAdjustments(displayAdjustments.adjustments, {target: 'layout:player', layoutRef: displayRef, platform: 'ios', device: 'phone'})
    expect(effective.effective).toEqual([])
    expect(effective.restoredRegions).toEqual(['player.title'])
    const displayRuntime = resolveVisualLayoutRuntime({
      layout: displayDocument,
      layoutRef: displayRef,
      target: 'layout:player',
      adjustments: displayAdjustments.adjustments,
      platform: 'ios',
      device: 'phone'
    })
    const displayRegions = regionMap(displayRuntime.layout.root)
    expect(displayRegions.get('player.title')?.hidden).toBe(false)
    expect(displayRegions.get('player.accessory')?.hidden).toBe(true)

    const inheriting = stateWith({
      adjustments: {
        [mustKey('global', 'layout:player', 'builtin/player@1')]: [{op: 'hide', region: 'player.title'}],
        [mustKey('phone', 'layout:player', 'builtin/player@1')]: [{op: 'restore', region: 'player.title'}]
      }
    })
    const player = builtinLayout('player')
    const phoneRuntime = resolveVisualLayoutRuntime({
      layout: player,
      layoutRef: 'builtin/player@1',
      target: 'layout:player',
      adjustments: inheriting.composition.adjustments,
      platform: 'ios',
      device: 'phone'
    })
    const tabletRuntime = resolveVisualLayoutRuntime({
      layout: player,
      layoutRef: 'builtin/player@1',
      target: 'layout:player',
      adjustments: inheriting.composition.adjustments,
      platform: 'ios',
      device: 'tablet'
    })
    expect(regionMap(phoneRuntime.layout.root).get('player.title')?.hidden).toBe(false)
    expect(regionMap(tabletRuntime.layout.root).get('player.title')?.hidden).toBe(true)
  })

  test('preserves legacy full-tree overrides and layers semantic edits and explicit restore on top', () => {
    const base = builtinLayout('player')
    const legacyRoot: VisualLayoutNode = {
      type: 'column',
      children: [
        {type: 'region', id: 'player.back', accept: 'control', optional: true},
        {type: 'region', id: 'player.title', accept: 'title', optional: true, width: 123},
        {type: 'region', id: 'player.favorite', accept: 'control', optional: true, width: 1}
      ]
    }
    const legacyRef = 'legacy.pkg/layouts/player'
    const layoutOnly = compositionWith({layouts: {'phone|layout:player': {layoutRef: legacyRef, root: legacyRoot}}})
    const noSemantic = resolveVisualLayoutRuntime({
      layout: base,
      layoutRef: legacyRef,
      target: 'layout:player',
      adjustments: layoutOnly.adjustments,
      legacyOverride: getVisualLayoutFullOverride(layoutOnly, 'layout:player', 'phone'),
      platform: 'ios',
      device: 'phone'
    })
    expect(noSemantic.adjustment.semantic).toBe(false)
    expect(noSemantic.adjustment.usedLegacyOverride).toBe(true)
    expect(noSemantic.override?.root).toEqual(legacyRoot)
    expect(noSemantic.layout).toBe(base)
    expect(getVisualLayoutOverride(layoutOnly, 'layout:player', 'phone')?.root).toEqual(legacyRoot)

    const layered = compositionWith({
      layouts: {'phone|layout:player': {layoutRef: legacyRef, root: legacyRoot}},
      adjustments: {'phone|layout:player|legacy.pkg/layouts/player': [{op: 'hide', region: 'player.favorite'}]}
    })
    const layeredRuntime = resolveVisualLayoutRuntime({
      layout: base,
      layoutRef: legacyRef,
      target: 'layout:player',
      adjustments: layered.adjustments,
      legacyOverride: getVisualLayoutFullOverride(layered, 'layout:player', 'phone'),
      platform: 'ios',
      device: 'phone'
    })
    expect(layeredRuntime.adjustment.usedLegacyOverride).toBe(true)
    expect(layeredRuntime.override).toBeUndefined()
    const layeredRegions = regionMap(layeredRuntime.layout.root)
    expect(layeredRegions.get('player.title')?.node.width).toBe(123)
    expect(layeredRegions.get('player.favorite')?.hidden).toBe(true)
    // Preview/live must not re-apply the stale complete tree over the resolved layout.
    expect(getVisualLayoutOverride(layered, 'layout:player', 'phone')).toBeUndefined()
    expect(getVisualLayoutFullOverride(layered, 'layout:player', 'phone')?.root).toEqual(legacyRoot)

    const restored = compositionWith({
      layouts: {'phone|layout:player': {layoutRef: legacyRef, root: legacyRoot}},
      adjustments: {'phone|layout:player|legacy.pkg/layouts/player': [{op: 'restore', region: 'player.favorite'}]}
    })
    const restoredRuntime = resolveVisualLayoutRuntime({
      layout: base,
      layoutRef: legacyRef,
      target: 'layout:player',
      adjustments: restored.adjustments,
      legacyOverride: getVisualLayoutFullOverride(restored, 'layout:player', 'phone'),
      platform: 'ios',
      device: 'phone'
    })
    const restoredRegions = regionMap(restoredRuntime.layout.root)
    expect(restoredRuntime.adjustment.usedLegacyOverride).toBe(true)
    expect(restoredRegions.get('player.title')?.node.width).toBe(123)
    expect(restoredRegions.get('player.favorite')?.node.width).toBe(regionMap(base.root).get('player.favorite')?.node.width)
  })

  test('preview and live surface resolution share the same semantic layout and scoped parameters', () => {
    const composition = compositionWith({
      params: {accent: '#legacy'},
      paramsByScope: {phone: {accent: '#phone'}, tablet: {accent: '#tablet'}},
      adjustments: {
        'phone|layout:player|builtin/player@1': [
          {op: 'hide', region: 'player.title'},
          {op: 'move', region: 'player.queue', before: 'player.progress'}
        ]
      }
    })
    const phoneSnapshot = makeSnapshot({platform: 'ios', device: 'phone'})
    const phoneSurface = resolveVisualSurfaceLayout(phoneSnapshot, composition, 'player')
    expect(phoneSurface?.layoutRef).toBe('builtin/player@1')
    expect(phoneSurface?.override).toBeUndefined()
    expect(phoneSurface?.adjustmentReport?.semantic).toBe(true)
    expect(regionMap(phoneSurface!.layout.root).get('player.title')?.hidden).toBe(true)
    expect(regionOrder(phoneSurface!.layout.root).indexOf('player.queue')).toBeLessThan(regionOrder(phoneSurface!.layout.root).indexOf('player.progress'))
    expect(phoneSurface?.params.accent).toBe('#phone')

    const tabletSurface = resolveVisualSurfaceLayout(makeSnapshot({platform: 'ios', device: 'tablet'}), composition, 'player')
    expect(regionMap(tabletSurface!.layout.root).get('player.title')?.hidden).toBe(false)
    expect(tabletSurface?.params.accent).toBe('#tablet')

    // Legacy plugin override + user semantic edit also resolves once for live and preview.
    const externalDoc: VisualLayoutDocument = {
      schema: 1,
      surface: 'player',
      root: {
        type: 'column',
        children: [
          {type: 'region', id: 'player.back', accept: 'control', optional: true},
          {type: 'region', id: 'player.title', accept: 'title', optional: true},
          {type: 'region', id: 'player.favorite', accept: 'control', optional: true}
        ]
      }
    }
    const entry = layoutEntry('ext.pkg/layouts/player', externalDoc)
    const pluginSnapshot = makeSnapshot({platform: 'ios', device: 'phone', entries: [entry]})
    const legacyRoot: VisualLayoutNode = {
      type: 'column',
      children: [
        {type: 'region', id: 'player.back', accept: 'control', optional: true},
        {type: 'region', id: 'player.title', accept: 'title', optional: true, width: 77},
        {type: 'region', id: 'player.favorite', accept: 'control', optional: true, width: 321}
      ]
    }
    const pluginState = pluginComposition(entry, {
      params: {},
      layouts: {'phone|layout:player': {layoutRef: entry.reference, root: legacyRoot}},
      adjustments: {'phone|layout:player|ext.pkg/layouts/player': [{op: 'hide', region: 'player.title'}]}
    })
    const resolvedPlugin = resolveVisualSurfaceLayout(pluginSnapshot, pluginState.composition, 'player')
    expect(resolvedPlugin?.override).toBeUndefined()
    expect(resolvedPlugin?.adjustmentReport?.usedLegacyOverride).toBe(true)
    expect(regionMap(resolvedPlugin!.layout.root).get('player.title')?.hidden).toBe(true)
    expect(regionMap(resolvedPlugin!.layout.root).get('player.favorite')?.node.width).toBe(321)
    expect(getVisualLayoutOverride(pluginState.composition, 'layout:player', 'phone')).toBeUndefined()
  })

  test('floating window model and request keep semantic edits and window-scoped parameters', () => {
    const floatingDoc: VisualLayoutDocument = {
      schema: 1,
      surface: 'floating-lyrics',
      platforms: ['macos'],
      capabilities: ['visual.layout'],
      root: {
        type: 'column',
        children: [
          {type: 'region', id: 'lyrics.content', accept: ['text.line', 'text.word'], optional: true},
          {type: 'region', id: 'lyrics.title', accept: 'title', optional: true}
        ]
      }
    }
    const entry = layoutEntry('ext.pkg/layouts/floating', floatingDoc)
    const snapshot = makeSnapshot({platform: 'macos', device: 'desktop', window: 'floating', entries: [entry]})
    const composition = compositionWith({
      params: {},
      paramsByScope: {desktop: {accent: '#desktop'}, 'desktop@floating': {accent: '#floating'}},
      adjustments: {'desktop|layout:floating-lyrics|ext.pkg/layouts/floating': [{op: 'hide', region: 'lyrics.title'}]}
    })
    const resolved = resolveVisualSurfaceLayout(snapshot, composition, 'floating-lyrics')
    expect(resolved?.params.accent).toBe('#floating')
    expect(resolved?.adjustmentReport?.semantic).toBe(true)
    const model = buildFloatingLayoutModel(snapshot, composition)
    expect(model).toBeDefined()
    expect(regionMap(model!.root).get('lyrics.title')?.hidden).toBe(true)
    const request = buildFloatingLayoutRequest(snapshot, composition)
    expect(request?.override).toBeDefined()
    expect(findNode(request!.override!, node => node.type === 'region' && node.id === 'lyrics.title')?.hidden).toBe(true)
  })
})

describe('R45 diff, import/export and scope-safe recovery', () => {
  test('reports scope differences and leaves other devices/global records untouched', () => {
    const baseState = stateWith(
      {
        params: {legacy: true},
        paramsByScope: {phone: {accent: '#phone'}, tablet: {accent: '#tablet'}},
        layouts: {
          'phone|layout:player': {layoutRef: 'test.pkg/layouts/player', root: {type: 'column', children: [{type: 'space'}]}},
          'tablet|layout:player': {layoutRef: 'test.pkg/layouts/player', root: {type: 'column', children: [{type: 'space'}]}}
        },
        adjustments: {
          [mustKey('phone', 'layout:player', 'builtin/player@1')]: [{op: 'hide', region: 'player.title'}],
          [mustKey('tablet', 'layout:player', 'builtin/player@1')]: [{op: 'hide', region: 'player.volume'}]
        }
      },
      normalizeVisualIntents({
        version: 1,
        regions: {},
        devices: {tablet: {'layout:player': {kind: 'builtin'}}},
        global: {}
      })
    )
    let draft: VisualCompositionState = visualCompositionDraft(baseState.intents, baseState.composition, 'device', 'phone', {platform: 'ios'})
    draft = withScopedDraftParam(draft, 'accent', '#edited')
    draft = withScopedDraftChoice(draft, {target: 'layout:player', choice: 'test.pkg/layouts/player'})
    draft = withScopedDraftRegionHide(draft, {target: 'layout:player', layoutRef: 'builtin/player@1', region: 'player.queue'})
    const diffs = diffVisualComposition(baseState, draft)
    expect(diffs.some(item => item.kind === 'params' && item.key === 'accent' && item.scope === 'phone' && item.after === '#edited')).toBe(true)
    expect(diffs.some(item => item.kind === 'adjustment' && item.target === 'layout:player' && item.device === 'phone' && item.region === 'player.queue')).toBe(true)
    expect(diffs.some(item => item.kind === 'binding' && item.target === 'layout:player' && item.ownerScope === 'phone')).toBe(true)
    const byScope = diffVisualCompositionByScope(baseState, draft)
    expect(byScope.map(group => group.scope)).toEqual(['phone'])
    expect(changedVisualCompositionScopes(baseState, draft)).toEqual(['phone'])
    const scopes = listVisualCompositionScopes(draft)
    expect(scopes.map(item => item.scope)).toEqual(expect.arrayContaining(['global', 'phone', 'tablet']))
    expect(scopes.find(item => item.scope === 'phone')).toMatchObject({params: true, adjustments: true})

    const imported = stateWith(
      {
        params: {legacy: 'imported'},
        paramsByScope: {phone: {accent: '#imported'}, tablet: {accent: '#imported-tablet'}, global: {accent: '#imported-global'}},
        layouts: {
          'phone|layout:player': {layoutRef: 'import.pkg/layouts/player', root: {type: 'column', children: [{type: 'space'}]}},
          'tablet|layout:player': {layoutRef: 'import.pkg/layouts/player', root: {type: 'column', children: [{type: 'space'}]}}
        },
        adjustments: {
          [mustKey('phone', 'layout:player', 'builtin/player@1')]: [{op: 'hide', region: 'player.queue'}],
          [mustKey('tablet', 'layout:player', 'builtin/player@1')]: [{op: 'hide', region: 'player.title'}]
        }
      },
      normalizeVisualIntents({
        version: 1,
        regions: {},
        devices: {
          phone: {preset: {kind: 'plugin', ref: 'import.pkg/presets/player'}},
          tablet: {preset: {kind: 'plugin', ref: 'tablet.pkg/presets/player'}}
        },
        global: {preset: {kind: 'plugin', ref: 'global.pkg/presets/player'}}
      })
    )
    const merged = mergeVisualCompositionImport(baseState, imported, {scope: 'device', device: 'phone', platform: 'ios'})
    expect(merged.intents.devices.phone?.preset).toEqual({kind: 'plugin', ref: 'import.pkg/presets/player'})
    expect(merged.intents.devices.tablet).toEqual({'layout:player': {kind: 'builtin'}})
    expect(merged.intents.global).toEqual({})
    expect(merged.composition.params).toEqual({legacy: true})
    expect(merged.composition.paramsByScope).toEqual({phone: {accent: '#imported'}, tablet: {accent: '#tablet'}})
    expect(merged.composition.layouts['phone|layout:player']?.layoutRef).toBe('import.pkg/layouts/player')
    expect(merged.composition.layouts['tablet|layout:player']?.layoutRef).toBe('test.pkg/layouts/player')
    expect(merged.composition.adjustments?.[mustKey('phone', 'layout:player', 'builtin/player@1')]).toEqual([{op: 'hide', region: 'player.queue'}])
    expect(merged.composition.adjustments?.[mustKey('tablet', 'layout:player', 'builtin/player@1')]).toEqual([{op: 'hide', region: 'player.volume'}])
    expect(Object.hasOwn(merged.composition.paramsByScope ?? {}, 'global')).toBe(false)

    const remapped = mergeVisualCompositionImport(baseState, imported, {scope: 'device', device: 'phone', platform: 'ios', sourceScope: 'tablet'})
    expect(remapped.intents.devices.phone?.preset).toEqual({kind: 'plugin', ref: 'tablet.pkg/presets/player'})
    expect(remapped.composition.paramsByScope).toEqual({phone: {accent: '#imported-tablet'}, tablet: {accent: '#tablet'}})
    expect(remapped.composition.layouts['phone|layout:player']?.layoutRef).toBe('import.pkg/layouts/player')
    expect(remapped.composition.adjustments?.[mustKey('phone', 'layout:player', 'builtin/player@1')]).toEqual([{op: 'hide', region: 'player.title'}])
    expect(remapped.composition.adjustments?.[mustKey('tablet', 'layout:player', 'builtin/player@1')]).toEqual([{op: 'hide', region: 'player.volume'}])

    const mergedGlobal = mergeVisualCompositionImport(baseState, imported, {scope: 'global'})
    expect(mergedGlobal.intents.global.preset).toEqual({kind: 'plugin', ref: 'global.pkg/presets/player'})
    expect(mergedGlobal.intents.devices.tablet).toEqual({'layout:player': {kind: 'builtin'}})
    expect(mergedGlobal.composition.params).toEqual({legacy: 'imported'})
    expect(mergedGlobal.composition.paramsByScope).toEqual({phone: {accent: '#phone'}, tablet: {accent: '#tablet'}, global: {accent: '#imported-global'}})
    expect(mergedGlobal.composition.layouts['phone|layout:player']?.layoutRef).toBe('test.pkg/layouts/player')
    expect(mergedGlobal.composition.adjustments?.[mustKey('phone', 'layout:player', 'builtin/player@1')]).toEqual([{op: 'hide', region: 'player.title'}])
  })

  test('export/import keeps only public fields, rejects unknown versions and preserves old complete-tree imports', () => {
    const legacyRoot: VisualLayoutNode = {
      type: 'column',
      children: [
        {type: 'region', id: 'player.back', accept: 'control', optional: true},
        {type: 'region', id: 'player.accessory', accept: 'widget', optional: true, width: 64}
      ]
    }
    const state = stateWith({
      params: {accent: '#123456'},
      paramsByScope: {phone: {accent: '#abcdef'}},
      layouts: {'desktop|layout:player': {layoutRef: 'legacy.pkg/layouts/player', root: legacyRoot}},
      adjustments: {[mustKey('phone', 'layout:player', 'builtin/player@1')]: [{op: 'hide', region: 'player.title'}]}
    })
    const exported = exportVisualComposition(
      {...state.intents, permissions: [{name: 'player.control'}], grants: [{name: 'library.write'}], account: 'private'} as unknown as VisualCompositionState['intents'],
      {...state.composition, private: {account: 'a'}, paramsByScope: {phone: {accent: '#abcdef', token: 'secret'}}, session: 'private'} as unknown as VisualCompositionState['composition']
    )
    const serialized = JSON.stringify(exported)
    expect(serialized.includes('permissions')).toBe(false)
    expect(serialized.includes('grants')).toBe(false)
    expect(serialized.includes('library.write')).toBe(false)
    expect(serialized.includes('token')).toBe(false)
    expect(serialized.includes('session')).toBe(false)
    expect(serialized.includes('private')).toBe(false)
    expect(exported.composition.paramsByScope).toEqual({phone: {accent: '#abcdef'}})
    expect(exported.composition.adjustments?.[mustKey('phone', 'layout:player', 'builtin/player@1')]).toEqual([{op: 'hide', region: 'player.title'}])
    expect(exported.composition.layouts['desktop|layout:player']?.root).toEqual(legacyRoot)

    const tampered = {
      kind: 'bilimusic.composition',
      schema: 1,
      intents: {version: 1, regions: {}, devices: {}, global: {}},
      composition: {
        version: 1,
        params: {accent: '#123456'},
        layouts: {},
        paramsByScope: {phone: {accent: '#abcdef', session: 'secret'}},
        adjustments: {
          'phone|layout:player|builtin/player@1': [
            {op: 'hide', region: 'player.title', account: 'secret'},
            {op: 'hide', region: 'bad region'}
          ]
        }
      },
      credentials: {cookie: 'private'}
    }
    const parsed = parseVisualCompositionImport(JSON.stringify(tampered))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.warnings.some(warning => warning.includes('credentials'))).toBe(true)
    expect(parsed.warnings.some(warning => warning.includes('account'))).toBe(true)
    expect(parsed.warnings.some(warning => warning.includes('设备外观参数'))).toBe(true)
    expect(parsed.warnings.some(warning => warning.includes('布局区域调整'))).toBe(true)
    expect(parsed.state.composition.paramsByScope).toEqual({phone: {accent: '#abcdef'}})
    expect(parsed.state.composition.adjustments).toBeUndefined()
    expect(parseVisualCompositionImport('{bad').ok).toBe(false)
    expect(parseVisualCompositionImport({kind: 'bilimusic.composition', schema: 2}).ok).toBe(false)
    expect(parseVisualCompositionImport({kind: 'bilimusic.composition', schema: 1, intents: {version: 1, regions: {}, devices: {}, global: {}}, composition: {version: 2, params: {}, layouts: {}}}).ok).toBe(false)
    expect(parseVisualCompositionImport('{"kind":"bilimusic.composition","schema":1,"intents":{"version":1,"regions":{},"devices":{},"global":{}},"composition":{"version":1,"params":{},"layouts":{}},"__proto__":{"polluted":true}}').ok).toBe(false)

    const oldPayload = {
      kind: 'bilimusic.composition',
      schema: 1,
      intents: {version: 1, regions: {}, devices: {}, global: {}},
      composition: {version: 1, params: {accent: '#abc'}, layouts: {'desktop|layout:player': {layoutRef: 'legacy.pkg/layouts/player', root: legacyRoot}}}
    }
    const oldParsed = parseVisualCompositionImport(JSON.stringify(oldPayload))
    expect(oldParsed.ok).toBe(true)
    if (!oldParsed.ok) return
    expect(oldParsed.state.composition.adjustments).toBeUndefined()
    const legacyOverride = oldParsed.state.composition.layouts['desktop|layout:player']
    expect(legacyOverride?.root).toEqual(legacyRoot)
    const oldRuntime = resolveVisualLayoutRuntime({
      layout: builtinLayout('player'),
      layoutRef: 'legacy.pkg/layouts/player',
      target: 'layout:player',
      adjustments: oldParsed.state.composition.adjustments,
      legacyOverride,
      platform: 'macos',
      device: 'desktop'
    })
    expect(oldRuntime.adjustment.semantic).toBe(false)
    expect(oldRuntime.adjustment.usedLegacyOverride).toBe(true)
    expect(oldRuntime.override?.root).toEqual(legacyRoot)
  })

  test('clearing one device layout override also clears its semantic edits and keeps other scopes/params', () => {
    const storage = memoryStorage()
    const stop = installVisualComposition({storage})
    try {
      setVisualComposition({
        version: 1,
        params: {accent: '#111111'},
        paramsByScope: {phone: {accent: '#222222'}},
        layouts: {
          'desktop|layout:player': {layoutRef: 'test.pkg/layouts/player', root: {type: 'column', children: []}},
          'tablet|layout:player': {layoutRef: 'test.pkg/layouts/player', root: {type: 'column', children: []}}
        },
        adjustments: {
          [mustKey('desktop', 'layout:player', 'test.pkg/layouts/player')]: [{op: 'hide', region: 'player.title'}],
          [mustKey('tablet', 'layout:player', 'test.pkg/layouts/player')]: [{op: 'hide', region: 'player.title'}]
        }
      })
      clearVisualLayoutOverride('layout:player', 'desktop')
      const current = getVisualComposition()
      expect(Object.hasOwn(current.layouts, 'desktop|layout:player')).toBe(false)
      expect(Object.hasOwn(current.layouts, 'tablet|layout:player')).toBe(true)
      expect(Object.hasOwn(current.adjustments ?? {}, mustKey('desktop', 'layout:player', 'test.pkg/layouts/player'))).toBe(false)
      expect(Object.hasOwn(current.adjustments ?? {}, mustKey('tablet', 'layout:player', 'test.pkg/layouts/player'))).toBe(true)
      expect(current.params).toEqual({accent: '#111111'})
      expect(current.paramsByScope).toEqual({phone: {accent: '#222222'}})
    } finally {
      stop()
    }
  })

  test('device edits and cross-device import/export stay public, isolated and uncommitted until applied', () => {
    const baseRoot: VisualLayoutNode = {type: 'column', children: [{type: 'space'}]}
    const base = stateWith(
      {
        params: {legacy: 'keep'},
        paramsByScope: {
          phone: {accent: '#phone'},
          tablet: {accent: '#tablet'},
          desktop: {accent: '#desktop'},
          car: {accent: '#car'},
          global: {accent: '#global'}
        },
        layouts: {
          'phone|layout:player': {layoutRef: 'test.pkg/layouts/player', root: baseRoot},
          'tablet|layout:player': {layoutRef: 'test.pkg/layouts/player', root: baseRoot},
          'desktop|layout:player': {layoutRef: 'test.pkg/layouts/player', root: baseRoot}
        },
        adjustments: {
          [mustKey('phone', 'layout:player', 'builtin/player@1')]: [{op: 'hide', region: 'player.title'}],
          [mustKey('tablet', 'layout:player', 'builtin/player@1')]: [{op: 'hide', region: 'player.volume'}],
          [mustKey('desktop', 'layout:player', 'builtin/player@1')]: [{op: 'hide', region: 'player.favorite'}]
        }
      },
      normalizeVisualIntents({
        version: 1,
        regions: {'region:player.volume': {kind: 'off'}},
        devices: {
          phone: {preset: {kind: 'plugin', ref: 'phone.pkg/presets/player'}},
          tablet: {preset: {kind: 'plugin', ref: 'tablet.pkg/presets/player'}},
          desktop: {preset: {kind: 'plugin', ref: 'desktop.pkg/presets/player'}},
          car: {preset: {kind: 'plugin', ref: 'car.pkg/presets/player'}}
        },
        global: {preset: {kind: 'plugin', ref: 'global.pkg/presets/player'}}
      })
    )
    const phoneDraft = withScopedDraftParam(visualCompositionDraft(base.intents, base.composition, 'device', 'phone', {platform: 'ios'}), 'accent', '#edited')
    expect(phoneDraft.composition.paramsByScope?.phone).toEqual({accent: '#edited'})
    expect(phoneDraft.composition.paramsByScope?.tablet).toEqual({accent: '#tablet'})
    expect(phoneDraft.composition.paramsByScope?.desktop).toEqual({accent: '#desktop'})
    expect(phoneDraft.composition.paramsByScope?.car).toEqual({accent: '#car'})
    expect(phoneDraft.composition.paramsByScope?.global).toEqual({accent: '#global'})
    expect(base.composition.paramsByScope?.phone).toEqual({accent: '#phone'})

    const imported = stateWith(
      {
        params: {legacy: 'imported'},
        paramsByScope: {
          phone: {accent: '#imported-phone'},
          tablet: {accent: '#imported-tablet'},
          global: {accent: '#imported-global'}
        },
        layouts: {
          'phone|layout:player': {layoutRef: 'import.pkg/layouts/player', root: baseRoot},
          'tablet|layout:player': {layoutRef: 'import.pkg/layouts/player', root: baseRoot}
        },
        adjustments: {
          [mustKey('phone', 'layout:player', 'builtin/player@1')]: [{op: 'hide', region: 'player.queue'}],
          [mustKey('tablet', 'layout:player', 'builtin/player@1')]: [{op: 'hide', region: 'player.title'}]
        }
      },
      normalizeVisualIntents({
        version: 1,
        regions: {},
        devices: {
          phone: {preset: {kind: 'plugin', ref: 'import.pkg/presets/phone'}},
          tablet: {preset: {kind: 'plugin', ref: 'import.pkg/presets/tablet'}}
        },
        global: {preset: {kind: 'plugin', ref: 'import.pkg/presets/global'}}
      })
    )
    const storage = memoryStorage()
    const stop = installVisualComposition({storage})
    try {
      setVisualComposition(base.composition)
      const rawBeforePreview = storage.getItem(VISUAL_STATE_STORAGE_KEY)
      const preview = mergeVisualCompositionImport(base, imported, {scope: 'device', device: 'phone', platform: 'ios', sourceScope: 'phone'})
      expect(getVisualComposition()).toEqual(base.composition)
      expect(storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBe(rawBeforePreview)
      expect(preview.intents.devices.phone?.preset).toEqual({kind: 'plugin', ref: 'import.pkg/presets/phone'})
      expect(preview.intents.devices.tablet).toEqual(base.intents.devices.tablet)
      expect(preview.intents.devices.desktop).toEqual(base.intents.devices.desktop)
      expect(preview.intents.devices.car).toEqual(base.intents.devices.car)
      expect(preview.intents.global).toEqual(base.intents.global)
      expect(preview.intents.regions).toEqual(base.intents.regions)
      expect(preview.composition.params).toEqual(base.composition.params)
      expect(preview.composition.paramsByScope).toEqual({
        ...base.composition.paramsByScope,
        phone: {accent: '#imported-phone'}
      })
      expect(preview.composition.layouts['phone|layout:player']?.layoutRef).toBe('import.pkg/layouts/player')
      expect(preview.composition.layouts['tablet|layout:player']).toEqual(base.composition.layouts['tablet|layout:player'])
      expect(preview.composition.layouts['desktop|layout:player']).toEqual(base.composition.layouts['desktop|layout:player'])
      expect(preview.composition.adjustments?.[mustKey('phone', 'layout:player', 'builtin/player@1')]).toEqual([{op: 'hide', region: 'player.queue'}])
      expect(preview.composition.adjustments?.[mustKey('tablet', 'layout:player', 'builtin/player@1')]).toEqual([{op: 'hide', region: 'player.volume'}])
      expect(preview.composition.adjustments?.[mustKey('desktop', 'layout:player', 'builtin/player@1')]).toEqual([{op: 'hide', region: 'player.favorite'}])

      const exported = exportVisualComposition(
        {...preview.intents, permissions: [{name: 'player.control'}], account: 'private-account'} as unknown as VisualCompositionState['intents'],
        {
          ...preview.composition,
          private: {token: 'private-token'},
          paramsByScope: {...(preview.composition.paramsByScope ?? {}), phone: {accent: '#imported-phone', token: 'secret'}}
        } as unknown as VisualCompositionState['composition']
      )
      const serialized = JSON.stringify(exported)
      expect(serialized.includes('private')).toBe(false)
      expect(serialized.includes('secret')).toBe(false)
      expect(serialized.includes('permissions')).toBe(false)
      expect(serialized.includes('account')).toBe(false)
      expect(exported.composition.paramsByScope?.phone).toEqual({accent: '#imported-phone'})
      expect(exported.composition.paramsByScope?.tablet).toEqual({accent: '#tablet'})
      expect(exported.composition.layouts['phone|layout:player']?.layoutRef).toBe('import.pkg/layouts/player')
      expect(exported.composition.adjustments?.[mustKey('phone', 'layout:player', 'builtin/player@1')]).toEqual([{op: 'hide', region: 'player.queue'}])

      setVisualComposition(preview.composition)
      expect(storage.getItem(VISUAL_STATE_STORAGE_KEY)).not.toBe(rawBeforePreview)
      const persisted = JSON.parse(storage.getItem(VISUAL_STATE_STORAGE_KEY) ?? '{}') as {composition?: {paramsByScope?: Record<string, unknown>}}
      expect(persisted.composition?.paramsByScope).toEqual({
        ...base.composition.paramsByScope,
        phone: {accent: '#imported-phone'}
      })
    } finally {
      stop()
    }
  })
})
