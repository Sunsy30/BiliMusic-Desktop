// @vitest-environment jsdom
import {act, cleanup, fireEvent, render, renderHook, waitFor} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import {CompositionMoreMenu} from '../src/features/settings/CompositionEditorPanels'
import {useCompositionEditor} from '../src/features/settings/useCompositionEditor'
import {assignAction, deriveHostButtonCapabilities} from '../src/features/visual/buttonBindings'
import {inspectCompositionParamsByScope} from '../src/features/visual/compositionModel'
import {
  clearVisualLayoutOverride,
  exportVisualCompositionScope,
  getVisualComposition,
  installVisualComposition,
  installVisualHost,
  mergeVisualCompositionImport,
  normalizeVisualComposition,
  normalizeVisualIntents,
  normalizeVisualLayoutAdjustments,
  refreshVisualExtensions,
  resolveButtonBindings,
  resolveVisualBuiltinLayout,
  selectLayoutRoot,
  setVisualComposition,
  setVisualPreference,
  visualCompositionState,
  visualLayoutAdjustmentKey,
  whenVisualSelectionSettled,
  type VisualCompositionState,
  type VisualExtension,
  type VisualLayoutNode
} from '../src/features/visual/index'
import {inspectVisualLayoutAdjustments} from '../src/features/visual/layoutAdjustments'
import {inspectVisualOptionParams, normalizeVisualOptionParams, VISUAL_OPTION_PARAM_MAX_ENTRIES, VISUAL_OPTION_PARAM_MAX_SCOPES} from '../src/features/visual/optionParamsModel'
import {readVisualStateFromStorage, VISUAL_STATE_STORAGE_KEY} from '../src/features/visual/storage'
import {installDirectionalFocus} from '../src/large-screen/focus'
import {renderLargeSharedDialog} from '../src/large-screen/largeSharedDialog'
import {dispatchBack, installOverlayBack} from '../src/shared/overlayStack'
import {SharedDialog, SharedDialogProvider} from '../src/shared/SharedDialog'

const ALL_PLATFORMS = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony'] as const
const PRESET_REF = 'pr09.pkg/presets/player'
const LAYOUT_REF = 'pr09.pkg/layouts/player'
const BUILTIN_COMP_REF = 'builtin/player'

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    values,
    storage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, String(value))
      },
      removeItem: (key: string) => {
        values.delete(key)
      }
    }
  }
}

function startEditorWorld() {
  const tracked = memoryStorage()
  const extensions: VisualExtension[] = [
    {
      manifest: {
        id: 'pr09.pkg',
        version: '1.0.0',
        platforms: [...ALL_PLATFORMS],
        contributes: {
          layouts: [{id: 'player', title: 'PR09 布局', entry: 'layouts/player.json'}],
          presets: [{id: 'player', title: 'PR09 搭配', entry: 'presets/player.json'}]
        }
      },
      grants: [],
      digest: 'pr09-digest'
    }
  ]
  const documents = new Map<string, unknown>([
    [
      LAYOUT_REF,
      {
        schema: 1,
        surface: 'player',
        capabilities: ['visual.layout'],
        platforms: [...ALL_PLATFORMS],
        root: {
          type: 'column',
          id: 'root',
          children: [
            {
              type: 'row',
              id: 'header',
              children: [
                {type: 'region', id: 'player.back', accept: 'control', requiredAction: 'back'},
                {type: 'region', id: 'player.title', accept: 'title', grow: 1},
                {type: 'region', id: 'player.favorite', accept: 'control', optional: true}
              ]
            },
            {
              type: 'row',
              id: 'footer',
              children: [
                {type: 'region', id: 'player.mode', accept: 'control', optional: true},
                {type: 'region', id: 'player.transport', accept: 'control', optional: true},
                {type: 'region', id: 'player.queue', accept: 'control', optional: true}
              ]
            }
          ]
        }
      }
    ],
    [
      PRESET_REF,
      {
        schema: 1,
        layout: LAYOUT_REF,
        bindings: {},
        params: {accent: '#336699'},
        capabilities: ['visual.presets'],
        platforms: [...ALL_PLATFORMS]
      }
    ]
  ])
  const stopHost = installVisualHost({
    storage: tracked.storage,
    loadDocument: async request => {
      const document = documents.get(`${request.pluginId}/${request.category}/${request.id}`)
      if (document === undefined) throw Object.assign(new Error('not found'), {code: 'not_found'})
      return {digest: request.digest, document}
    }
  })
  const stopComposition = installVisualComposition({storage: tracked.storage})
  return {
    tracked,
    extensions,
    stop: () => {
      stopHost()
      stopComposition()
    }
  }
}

function emptyState(): VisualCompositionState {
  return visualCompositionState(normalizeVisualIntents(undefined), normalizeVisualComposition(undefined))
}

function makeButtonSwap(scope: string): VisualCompositionState {
  const base = emptyState()
  const resolved = resolveVisualBuiltinLayout('player', {platform: 'macos'})
  if (!resolved.ok) throw new Error('missing builtin player layout')
  const root = selectLayoutRoot(resolved.layout, 1280)
  const model = resolveButtonBindings({
    surface: 'player',
    layoutRoot: root,
    layoutRef: resolved.reference,
    compositionRef: BUILTIN_COMP_REF,
    composition: base.composition,
    scope,
    ...(scope === 'global' ? {} : {platform: 'macos', device: scope}),
    width: 1280,
    capabilities: deriveHostButtonCapabilities('player', undefined, {hasTrack: true, preview: true}),
    isBuiltinLayout: true,
    hostActionsSlotProvided: true
  })
  const result = assignAction(base, {model, positionId: 'region:player.favorite', actionId: 'more'})
  if (!result.ok) throw new Error(result.reason)
  return result.state
}

function makeBranchWithNodes(count: number): VisualLayoutNode {
  const children: VisualLayoutNode[] = []
  for (let index = 0; index < count - 1; index++) children.push({type: 'space'})
  return {type: 'column', children}
}

function bounds(element: HTMLElement, left: number, top: number, width: number, height: number) {
  const rect = {left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({})}
  Object.defineProperty(element, 'getBoundingClientRect', {configurable: true, value: () => rect})
  Object.defineProperty(element, 'getClientRects', {configurable: true, value: () => [rect]})
}

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

describe('PR-09 · R-BUG-10: buttonBindings preserved on restore, layout clear and storage validation', () => {
  test('restoreComposition preserves buttonBindings across devices and global while clearing only active composition overrides', async () => {
    const world = startEditorWorld()
    try {
      await refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: PRESET_REF})
      await whenVisualSelectionSettled()

      const desktopSwap = makeButtonSwap('desktop')
      const phoneSwap = makeButtonSwap('phone')
      const globalSwap = makeButtonSwap('global')
      const buttonBindings = {
        desktop: desktopSwap.composition.buttonBindings!.desktop,
        phone: phoneSwap.composition.buttonBindings!.phone,
        global: globalSwap.composition.buttonBindings!.global
      }
      setVisualComposition(
        normalizeVisualComposition({
          version: 1,
          params: {},
          layouts: {},
          optionParams: {
            desktop: {[PRESET_REF]: {accent: '#ff0088'}},
            phone: {[PRESET_REF]: {accent: '#00ff88'}}
          },
          buttonBindings
        })
      )
      await whenVisualSelectionSettled()

      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.previewSnapshot.preset?.reference).toBe(PRESET_REF))
      await waitFor(() => expect(result.current.draft.composition.optionParams?.desktop?.[PRESET_REF]?.accent).toBe('#ff0088'))

      act(() => result.current.restoreComposition())
      expect(result.current.draft.composition.optionParams?.desktop?.[PRESET_REF]).toBeUndefined()
      expect(result.current.draft.composition.optionParams?.phone?.[PRESET_REF]?.accent).toBe('#00ff88')
      expect(result.current.draft.composition.buttonBindings).toEqual(buttonBindings)
    } finally {
      world.stop()
    }
  })

  test('clearVisualLayoutOverride preserves buttonBindings and storage rejects corrupt non-record buttonBindings', () => {
    const tracked = memoryStorage()
    const stop = installVisualComposition({storage: tracked.storage})
    try {
      const desktopSwap = makeButtonSwap('desktop')
      const phoneSwap = makeButtonSwap('phone')
      const buttonBindings = {
        desktop: desktopSwap.composition.buttonBindings!.desktop,
        phone: phoneSwap.composition.buttonBindings!.phone
      }
      const adjustmentKey = visualLayoutAdjustmentKey('desktop', 'layout:player', 'builtin/player@1')!
      setVisualComposition(
        normalizeVisualComposition({
          version: 1,
          params: {},
          layouts: {'desktop|layout:player': {layoutRef: LAYOUT_REF, root: {type: 'column', children: [{type: 'space'}]}}},
          adjustments: {[adjustmentKey]: [{op: 'hide', region: 'player.accessory'}]},
          buttonBindings
        })
      )

      const cleared = clearVisualLayoutOverride('layout:player', 'desktop')
      expect(cleared.layouts).toEqual({})
      expect(cleared.adjustments).toBeUndefined()
      expect(cleared.buttonBindings).toEqual(buttonBindings)
      expect(getVisualComposition().buttonBindings).toEqual(buttonBindings)

      const validStored = readVisualStateFromStorage(tracked.storage)
      expect(validStored.status).toBe('v2')
      expect(validStored.state.composition.buttonBindings).toEqual(buttonBindings)

      const raw = JSON.parse(tracked.values.get(VISUAL_STATE_STORAGE_KEY)!) as {composition: Record<string, unknown>}
      raw.composition.buttonBindings = ['corrupt']
      tracked.values.set(VISUAL_STATE_STORAGE_KEY, JSON.stringify(raw))
      expect(readVisualStateFromStorage(tracked.storage).status).toBe('corrupt')
    } finally {
      stop()
    }
  })
})

describe('PR-09 · R-BUG-11: global adjustments re-homing and unified multi-scope import fallback', () => {
  test('importing a global-scoped export re-homes global adjustments into the target device without wiping global or sibling scopes', async () => {
    const world = startEditorWorld()
    try {
      await refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await whenVisualSelectionSettled()

      const existingDesktopKey = visualLayoutAdjustmentKey('desktop', 'layout:player', 'builtin/player@1')!
      const existingPhoneKey = visualLayoutAdjustmentKey('phone', 'layout:player', 'builtin/player@1')!
      const existingGlobalKey = visualLayoutAdjustmentKey('global', 'layout:player', 'builtin/player@1')!
      setVisualComposition(
        normalizeVisualComposition({
          version: 1,
          params: {},
          layouts: {},
          adjustments: {
            [existingDesktopKey]: [{op: 'hide', region: 'player.volume'}],
            [existingPhoneKey]: [{op: 'hide', region: 'player.toolbar'}],
            [existingGlobalKey]: [{op: 'hide', region: 'player.lyrics_toggle'}]
          }
        })
      )
      await whenVisualSelectionSettled()

      const exportedGlobal = exportVisualCompositionScope(
        emptyState().intents,
        normalizeVisualComposition({
          version: 1,
          params: {},
          layouts: {},
          adjustments: {
            [existingGlobalKey]: [
              {op: 'hide', region: 'player.accessory'},
              {op: 'move', region: 'player.mode', after: 'player.transport'}
            ]
          }
        }),
        {scope: 'global'}
      )
      expect(Object.keys(exportedGlobal.composition.adjustments ?? {})).toEqual([existingGlobalKey])

      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.previewSnapshot).toBeTruthy())

      act(() => result.current.importFlow.setText(JSON.stringify(exportedGlobal)))
      await act(async () => {
        await result.current.importFlow.parse()
      })
      expect(result.current.importFlow.error).toBe('')
      expect(result.current.importFlow.candidate?.state.composition.adjustments?.[existingDesktopKey]).toEqual([
        {op: 'hide', region: 'player.accessory'},
        {op: 'move', region: 'player.mode', after: 'player.transport'}
      ])
      expect(result.current.importFlow.candidate?.state.composition.adjustments?.[existingPhoneKey]).toEqual([{op: 'hide', region: 'player.toolbar'}])
      expect(result.current.importFlow.candidate?.state.composition.adjustments?.[existingGlobalKey]).toEqual([{op: 'hide', region: 'player.lyrics_toggle'}])
    } finally {
      world.stop()
    }
  })

  test('multi-scope device import never asymmetrically falls back to global for instanceParams, optionParams, buttonBindings or legacyParamOwners', () => {
    const instanceKey = `${PRESET_REF}|layout:player|root/player.favorite|pr09.pkg/widgets/dial`
    const globalSwap = makeButtonSwap('global')
    const adjustmentKeyGlobal = visualLayoutAdjustmentKey('global', 'layout:player', 'builtin/player@1')!

    const current = visualCompositionState(
      normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}}),
      normalizeVisualComposition({
        version: 1,
        params: {},
        layouts: {},
        paramsByScope: {desktop: {accent: '#111111'}},
        optionParams: {desktop: {[PRESET_REF]: {accent: '#111111'}}},
        instanceParams: {desktop: {[instanceKey]: {glow: 0.2}}},
        buttonBindings: {desktop: makeButtonSwap('desktop').composition.buttonBindings!.desktop}
      })
    )
    const importedMultiScope = visualCompositionState(
      normalizeVisualIntents({
        version: 1,
        regions: {},
        devices: {phone: {preset: {kind: 'plugin', ref: PRESET_REF}}},
        global: {preset: {kind: 'plugin', ref: 'other.pkg/presets/global'}}
      }),
      normalizeVisualComposition({
        version: 1,
        params: {accent: '#999999'},
        layouts: {'global|layout:player': {layoutRef: LAYOUT_REF, root: {type: 'column', children: [{type: 'space'}]}}},
        paramsByScope: {phone: {accent: '#222222'}, global: {accent: '#888888'}},
        optionParams: {global: {[PRESET_REF]: {accent: '#888888'}}},
        instanceParams: {global: {[instanceKey]: {glow: 0.9}}},
        buttonBindings: {global: globalSwap.composition.buttonBindings!.global},
        legacyParamOwners: {global: {accent: instanceKey}},
        adjustments: {[adjustmentKeyGlobal]: [{op: 'hide', region: 'player.accessory'}]}
      })
    )

    const merged = mergeVisualCompositionImport(current, importedMultiScope, {scope: 'device', device: 'desktop', sourceScope: 'phone'})
    expect(merged.intents.devices.desktop?.preset).toEqual({kind: 'plugin', ref: PRESET_REF})
    expect(merged.composition.paramsByScope?.desktop).toEqual({accent: '#222222'})
    expect(merged.composition.optionParams?.desktop).toBeUndefined()
    expect(merged.composition.instanceParams?.desktop).toBeUndefined()
    expect(merged.composition.buttonBindings?.desktop).toBeUndefined()
    expect(merged.composition.legacyParamOwners?.desktop).toBeUndefined()
    expect(merged.composition.layouts['desktop|layout:player']).toBeUndefined()
    expect(merged.composition.adjustments).toBeUndefined()
  })
})

describe('PR-09 · R-BUG-21: same-container visible move anchors and car more-menu overlay/focus containment', () => {
  test('moveRegion skips hidden siblings in the same container and refuses cross-container moves or legacy layout fallback', async () => {
    const world = startEditorWorld()
    try {
      await refreshVisualExtensions(world.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: PRESET_REF})
      await whenVisualSelectionSettled()

      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.selectedLayoutRef).toBe(LAYOUT_REF))

      // Edge of container: player.mode is first in footer, player.favorite is last in header.
      expect(result.current.canMoveRegion('player.mode', -1)).toBe(false)
      expect(result.current.canMoveRegion('player.favorite', 1)).toBe(false)
      expect(result.current.canMoveRegion('player.queue', -1)).toBe(true)

      // Attempting a cross-container move does nothing and never writes a legacy layout override.
      act(() => result.current.moveRegion('player.mode', -1))
      act(() => result.current.moveRegion('player.favorite', 1))
      expect(result.current.draft.composition.adjustments).toBeUndefined()
      expect(result.current.draft.composition.layouts).toEqual({})

      // Hide middle sibling player.transport, then move player.queue up:
      // must skip hidden player.transport and land before player.mode (not no-op before player.transport).
      act(() => result.current.removeRegion('player.transport'))
      expect(result.current.allRegions.find(region => region.id === 'player.transport')?.hidden).toBe(true)
      expect(result.current.canMoveRegion('player.queue', -1)).toBe(true)
      expect(result.current.canMoveRegion('player.queue', 1)).toBe(false)

      act(() => result.current.moveRegion('player.queue', -1))
      const adjustmentKey = visualLayoutAdjustmentKey('desktop', 'layout:player', LAYOUT_REF)!
      expect(result.current.draft.composition.adjustments?.[adjustmentKey]).toEqual([
        {op: 'hide', region: 'player.transport'},
        {op: 'move', region: 'player.queue', before: 'player.mode'}
      ])
      expect(result.current.draft.composition.layouts).toEqual({})
      expect(result.current.regions.filter(region => ['player.mode', 'player.queue'].includes(region.id)).map(region => region.id)).toEqual(['player.queue', 'player.mode'])
    } finally {
      world.stop()
    }
  })

  test('CompositionMoreMenu marks data-overflow-panel, traps directional focus on car and consumes bilimusic-back before outer dialog', () => {
    installOverlayBack()
    const onDialogClose = vi.fn()
    const noop = () => undefined
    const view = render(
      <SharedDialogProvider renderer={renderLargeSharedDialog}>
        <SharedDialog title="搭配编辑器" className="composition-dialog" onClose={onDialogClose}>
          <button type="button" data-focus="composition-behind">
            编辑器背景按钮
          </button>
          <CompositionMoreMenu disabled={false} canRedo onRedo={noop} onImport={noop} onExport={noop} onResetDefaults={noop} onInheritDevice={noop} />
        </SharedDialog>
      </SharedDialogProvider>
    )

    const dialog = view.getByRole('dialog', {name: '搭配编辑器'})
    const behindButton = dialog.querySelector<HTMLButtonElement>('[data-focus="composition-behind"]')!
    const trigger = dialog.querySelector<HTMLButtonElement>('[data-focus="composition-more"]')!
    bounds(dialog, 0, 0, 1280, 720)
    bounds(behindButton, 40, 40, 180, 44)
    bounds(trigger, 1000, 40, 120, 44)

    fireEvent.click(trigger)
    const menu = dialog.querySelector<HTMLElement>('.composition-more-menu[role="menu"]')!
    expect(menu).not.toBeNull()
    expect(menu.hasAttribute('data-overflow-panel')).toBe(true)
    bounds(menu, 960, 90, 200, 240)
    const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    items.forEach((item, index) => bounds(item, 968, 96 + index * 44, 184, 40))

    const stopFocus = installDirectionalFocus()
    try {
      expect(menu.contains(document.activeElement)).toBe(true)
      // Repeated ArrowLeft / ArrowDown / Tab must stay inside the overflow menu and never escape to behindButton.
      for (const key of ['ArrowLeft', 'ArrowDown', 'ArrowDown', 'ArrowUp', 'Tab']) {
        ;(document.activeElement as HTMLElement)?.dispatchEvent(new KeyboardEvent('keydown', {key, bubbles: true, cancelable: true}))
        expect(menu.contains(document.activeElement)).toBe(true)
        expect(document.activeElement).not.toBe(behindButton)
      }
    } finally {
      stopFocus()
    }

    // First bilimusic-back closes only the more-menu and restores focus to trigger; dialog stays open.
    act(() => {
      expect(dispatchBack()).toBe(true)
    })
    expect(dialog.querySelector('.composition-more-menu')).toBeNull()
    expect(onDialogClose).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(trigger)

    // Second bilimusic-back now reaches the outer dialog.
    act(() => {
      expect(dispatchBack()).toBe(true)
    })
    expect(onDialogClose).toHaveBeenCalledTimes(1)
  })
})

describe('PR-09 · R-BUG-22: colliding normalized aliases merge non-conflicting entries and count merged budgets', () => {
  test('optionParamsModel merges colliding scope and reference aliases without wiping keys or double-counting budget', () => {
    const refCollided = inspectVisualOptionParams({
      desktop: {
        'builtin/player@1': {alpha: 1, shared: 'old'},
        'builtin/player': {shared: 'new', beta: 2}
      }
    })
    expect(refCollided.ok).toBe(true)
    if (!refCollided.ok) return
    expect(refCollided.value).toEqual({
      desktop: {
        'builtin/player': {alpha: 1, beta: 2, shared: 'new'}
      }
    })

    // Scope alias collision (floating + desktop@floating) preserves both compositions and merges options.
    const scopeCollided = inspectVisualOptionParams({
      floating: {
        'builtin/floating-lyrics@1': {alpha: 1, shared: 'old'},
        'pr09.pkg/presets/player': {only_floating: true}
      },
      'desktop@floating': {
        'builtin/floating-lyrics': {shared: 'new', beta: 2}
      }
    })
    expect(scopeCollided.ok).toBe(true)
    if (!scopeCollided.ok) return
    expect(scopeCollided.value).toEqual({
      'desktop@floating': {
        'builtin/floating-lyrics': {alpha: 1, beta: 2, shared: 'new'},
        'pr09.pkg/presets/player': {only_floating: true}
      }
    })

    // Entry budget must count merged entries (128), not double-count overwritten keys across aliases.
    const sixtyFourA = Object.fromEntries(Array.from({length: 64}, (_, index) => [`a${index}`, index]))
    const sixtyFourB = Object.fromEntries(Array.from({length: 64}, (_, index) => [`b${index}`, index]))
    const atExactLimit = inspectVisualOptionParams({
      floating: {'builtin/floating-lyrics@1': sixtyFourA},
      'desktop@floating': {'builtin/floating-lyrics': {a0: 999}, 'pr09.pkg/presets/player': sixtyFourB}
    })
    expect(atExactLimit.ok).toBe(true)
    if (!atExactLimit.ok) return
    expect(Object.keys(atExactLimit.value['desktop@floating']['builtin/floating-lyrics']).length + Object.keys(atExactLimit.value['desktop@floating']['pr09.pkg/presets/player']).length).toBe(VISUAL_OPTION_PARAM_MAX_ENTRIES)
    expect(atExactLimit.value['desktop@floating']['builtin/floating-lyrics'].a0).toBe(999)
    expect(atExactLimit.value['desktop@floating']['builtin/floating-lyrics'].a1).toBe(1)

    // Scope budget at 32 merged scopes (31 scopes + floating + desktop@floating) succeeds.
    const scopesAtLimit: Record<string, Record<string, Record<string, number>>> = {
      floating: {'builtin/floating-lyrics': {a: 1}},
      'desktop@floating': {'builtin/floating-lyrics': {b: 2}}
    }
    for (let index = 0; index < VISUAL_OPTION_PARAM_MAX_SCOPES - 1; index++) {
      scopesAtLimit[`device${index}`] = {'builtin/player': {v: index}}
    }
    const normalizedScopes = normalizeVisualOptionParams(scopesAtLimit)
    expect(Object.keys(normalizedScopes)).toHaveLength(VISUAL_OPTION_PARAM_MAX_SCOPES)
    expect(normalizedScopes['desktop@floating']['builtin/floating-lyrics']).toEqual({a: 1, b: 2})
  })

  test('compositionModel paramsByScope merges floating and desktop@floating aliases and counts merged scope budget', () => {
    const merged = inspectCompositionParamsByScope({
      floating: {accent: '#111111', lyric_scale: 1.1},
      'desktop@floating': {lyric_scale: 1.2, glow: 0.5}
    })
    expect(merged.ok).toBe(true)
    if (!merged.ok) return
    expect(merged.value).toEqual({
      'desktop@floating': {accent: '#111111', lyric_scale: 1.2, glow: 0.5}
    })

    // 63 other scopes + floating + desktop@floating = 64 merged scopes (must not fail 64-scope budget).
    const atLimit: Record<string, Record<string, number>> = {
      floating: {a: 1},
      'desktop@floating': {b: 2}
    }
    for (let index = 0; index < 63; index++) atLimit[`device${index}`] = {v: index}
    const inspected = inspectCompositionParamsByScope(atLimit)
    expect(inspected.ok).toBe(true)
    if (!inspected.ok) return
    expect(Object.keys(inspected.value)).toHaveLength(64)
    expect(inspected.value['desktop@floating']).toEqual({a: 1, b: 2})
  })

  test('layoutAdjustments merges colliding scope/layoutRef aliases and counts node and entry budgets after merging', () => {
    const merged = normalizeVisualLayoutAdjustments({
      'floating|layout:floating-lyrics|builtin/floating-lyrics@1': [{op: 'hide', region: 'lyrics.title'}],
      'desktop@floating|layout:floating-lyrics|builtin/floating-lyrics': [{op: 'hide', region: 'lyrics.translation'}]
    })
    expect(merged).toEqual({
      'desktop@floating|layout:floating-lyrics|builtin/floating-lyrics': [
        {op: 'hide', region: 'lyrics.title'},
        {op: 'hide', region: 'lyrics.translation'}
      ]
    })

    // Two colliding pairs of 180-node replace adjustments (360 nodes per alias) collapse to 360 nodes (<= 512), not 720 (> 512).
    const branchOldA = makeBranchWithNodes(180)
    const branchOldB = makeBranchWithNodes(180)
    const branchNewA = makeBranchWithNodes(180)
    const branchNewB = makeBranchWithNodes(180)
    const inspectedNodes = inspectVisualLayoutAdjustments({
      'desktop|layout:player|builtin/player@1': [
        {op: 'hide', region: 'player.volume'},
        {op: 'replace', region: 'player.accessory', node: branchOldA},
        {op: 'replace', region: 'player.toolbar', node: branchOldB}
      ],
      'desktop|layout:player|builtin/player': [
        {op: 'replace', region: 'player.accessory', node: branchNewA},
        {op: 'replace', region: 'player.toolbar', node: branchNewB}
      ]
    })
    expect(inspectedNodes.ok).toBe(true)
    if (!inspectedNodes.ok) return
    expect(inspectedNodes.value['desktop|layout:player|builtin/player']).toEqual([
      {op: 'hide', region: 'player.volume'},
      {op: 'replace', region: 'player.accessory', node: branchNewA},
      {op: 'replace', region: 'player.toolbar', node: branchNewB}
    ])

    // 63 other entries + colliding floating & desktop@floating pair = 64 merged entries (must pass strict 64-entry budget).
    const atEntryLimit: Record<string, readonly unknown[]> = {
      'floating|layout:floating-lyrics|builtin/floating-lyrics@1': [{op: 'hide', region: 'lyrics.title'}],
      'desktop@floating|layout:floating-lyrics|builtin/floating-lyrics': [{op: 'hide', region: 'lyrics.translation'}]
    }
    for (let index = 0; index < 63; index++) {
      atEntryLimit[`device${index}|layout:player|builtin/player`] = [{op: 'hide', region: 'player.accessory'}]
    }
    const inspectedEntries = inspectVisualLayoutAdjustments(atEntryLimit)
    expect(inspectedEntries.ok).toBe(true)
    if (!inspectedEntries.ok) return
    expect(Object.keys(inspectedEntries.value)).toHaveLength(64)
    expect(inspectedEntries.value['desktop@floating|layout:floating-lyrics|builtin/floating-lyrics']).toHaveLength(2)
  })
})
