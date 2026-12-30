// @vitest-environment jsdom
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {useSyncExternalStore} from 'react'
import {cleanup, render, waitFor} from '@testing-library/react'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import {
  BUILTIN_PLAYER_COMPOSITION_REF,
  VISUAL_STATE_STORAGE_KEY,
  VISUAL_SURFACE_OVERRIDE_CSS_VARS,
  VISUAL_SURFACE_OVERRIDE_DATA_ATTRS,
  assignAction,
  createBuiltinDefaultDraft,
  createBuiltinTargetRestoreDraft,
  deriveHostButtonCapabilities,
  emptyVisualIntents,
  getVisualBuiltinLayout,
  getVisualComposition,
  getVisualIntents,
  getVisualSelection,
  installVisualHost,
  normalizeVisualComposition,
  refreshVisualExtensions,
  resolveButtonBindings,
  resolveVisualEffectiveAppearance,
  resolveVisualSurfaceLayout,
  restoreVisualBuiltinPreference,
  setVisualComposition,
  setVisualPreference,
  subscribeVisualSelection,
  visualLayoutAdjustmentKey,
  whenVisualSelectionSettled,
  type VisualComposition,
  type VisualExtension,
  type VisualHostCallbacks,
  type VisualLayoutDocument,
  type VisualLayoutNode
} from '../src/features/visual/index'
import {VisualLayoutView, VisualSurfaceLayout} from '../src/features/visual/VisualLayoutView'
import {VisualLayoutViewReadOnly} from '../src/features/visual/VisualLayoutViewReadOnly'
import {collectEffectiveVisualAdjustments} from '../src/features/visual/layoutAdjustments'
import {beginEmbeddedView, dismissEmbeddedView, useEmbeddedExtensionView} from '../src/features/plugins/embeddedView'
import {discardAllStandard, openStandard, useStandardPages} from '../src/features/plugins/standardPages'
import {PluginSession} from '../src/features/plugins/context'
import {createContentRegistry} from '../src/features/plugins/contentProviders'
import {useVisualComposition} from '../src/features/visual/composition'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => null),
  isTauri: () => false
}))

function createMemoryStorage() {
  const map = new Map<string, string>()
  return {
    map,
    storage: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value)
      },
      removeItem: (key: string) => {
        map.delete(key)
      }
    }
  }
}

function findRegion(root: VisualLayoutNode | undefined, id: string): VisualLayoutNode | undefined {
  if (!root) return undefined
  if (root.type === 'region' && root.id === id) return root
  for (const child of root.children ?? []) {
    const found = findRegion(child, id)
    if (found) return found
  }
  return undefined
}

function makePlayerCallbacks(): VisualHostCallbacks {
  return {
    onBack: () => undefined,
    onFavorite: () => undefined,
    onQueue: () => undefined,
    onDisplayToggle: () => undefined,
    renderPageMenu: () => <button type="button">更多</button>
  }
}

function makeSwappedButtonBindings(scope: 'global' | 'desktop' | 'tablet') {
  const builtin = getVisualBuiltinLayout('player')!
  const capabilities = deriveHostButtonCapabilities('player', makePlayerCallbacks(), {hasTrack: true, preview: true})
  const model = resolveButtonBindings({
    surface: 'player',
    layoutRoot: builtin.document.root,
    layoutRef: builtin.reference,
    compositionRef: BUILTIN_PLAYER_COMPOSITION_REF,
    composition: normalizeVisualComposition({version: 1, params: {}, layouts: {}}),
    scope,
    ...(scope === 'global' ? {} : {device: scope, platform: scope === 'desktop' ? 'macos' : 'ios'}),
    width: 1280,
    capabilities,
    isBuiltinLayout: true,
    hostActionsSlotProvided: true
  })
  const modePos = model.positions.find(pos => pos.defaultAction === 'mode')!
  const queuePos = model.positions.find(pos => pos.defaultAction === 'queue')!
  const assigned = assignAction({intents: emptyVisualIntents(), composition: normalizeVisualComposition({version: 1, params: {}, layouts: {}})}, {positionId: modePos.id, actionId: queuePos.defaultAction, model})
  expect(assigned.ok).toBe(true)
  return assigned.ok ? assigned.state.composition.buttonBindings![scope]! : {}
}

function makePluginLayoutExtension(): {readonly extension: VisualExtension; readonly loadDocument: (request: {readonly digest: string}) => Promise<{readonly digest: string; readonly document: VisualLayoutDocument}>} {
  const platforms = ['macos', 'windows', 'linux']
  const builtinRoot = structuredClone(getVisualBuiltinLayout('player')!.document.root)
  const doc = {
    schema: 1 as const,
    surface: 'player',
    platforms,
    capabilities: ['visual.layout'],
    presentation: {
      rules: [
        {part: 'surface', set: {background: '#0d1b2a', color: '#e0fbfc'}},
        {node: 'player.page', part: 'control', set: {color: '#e0fbfc'}}
      ]
    },
    root: builtinRoot
  } as unknown as VisualLayoutDocument
  const extension: VisualExtension = {
    digest: 'arch12-digest',
    grants: [{name: 'player.control'}],
    manifest: {
      id: 'arch12.pkg',
      version: '1.0.0',
      hostApiVersion: 2,
      platforms,
      permissions: [{name: 'player.control'}],
      dependencies: [],
      contributes: {
        layouts: [{id: 'player', title: '定制布局', entry: 'layouts/player.json'}]
      }
    }
  }
  return {extension, loadDocument: async request => ({digest: request.digest, document: structuredClone(doc)})}
}

function LivePlayerSurface() {
  const snapshot = useSyncExternalStore(subscribeVisualSelection, getVisualSelection, getVisualSelection)
  const composition = useVisualComposition()
  return <VisualSurfaceLayout surface="player" snapshot={snapshot} composition={composition} callbacks={makePlayerCallbacks()} slots={{actions: <button type="button">操作</button>}} previewWidth={1280} />
}

let activeStorage = createMemoryStorage()

beforeEach(() => {
  activeStorage = createMemoryStorage()
  Object.defineProperty(globalThis, 'localStorage', {configurable: true, value: activeStorage.storage})
})

afterEach(() => {
  cleanup()
  activeStorage.map.clear()
  document.documentElement.removeAttribute('style')
  delete document.documentElement.dataset.extensionTheme
  dismissEmbeddedView(false)
  discardAllStandard()
})

describe('ARCH-12 & L-14: cross-scope atomic builtin restore transaction', () => {
  test('one restoreVisualBuiltinPreference(layout:player) clears/masks global + platform + device adjustments, optionParams hide rules, instanceParams, buttonBindings and legacy builtin overrides while preserving other devices', async () => {
    const {storage} = createMemoryStorage()
    const plugin = makePluginLayoutExtension()
    const stop = installVisualHost({storage, loadDocument: plugin.loadDocument})
    const instanceEntryKey = 'builtin/player|layout:player|player.page/player.accessory|demo.pkg/widgets/dial'
    const otherSurfaceInstanceKey = 'builtin/player|layout:lyrics|player.page/player.accessory|demo.pkg/widgets/dial'
    try {
      await refreshVisualExtensions([plugin.extension], {platform: 'macos', device: 'desktop', reducedMotion: false})
      await setVisualPreference({scope: 'global', target: 'layout:player', choice: 'arch12.pkg/layouts/player'})
      await setVisualPreference({scope: 'device', device: 'tablet', target: 'layout:player', choice: 'arch12.pkg/layouts/player'})
      await whenVisualSelectionSettled()

      const globalSwap = makeSwappedButtonBindings('global')
      const desktopSwap = makeSwappedButtonBindings('desktop')
      const tabletSwap = makeSwappedButtonBindings('tablet')

      const damagedComposition: VisualComposition = normalizeVisualComposition({
        version: 1,
        params: {},
        paramsByScope: {
          desktop: {face: '#112233', ink: '#f8fafc', accent: '#ff0088'},
          tablet: {face: '#332211'}
        },
        layouts: {
          'global|layout:player': {
            layoutRef: 'builtin/player@1',
            root: {type: 'column', id: 'player.page', children: [{type: 'space'}]}
          },
          'desktop|layout:player': {
            layoutRef: 'arch12.pkg/layouts/player',
            root: {type: 'column', id: 'player.page', children: [{type: 'space'}]}
          },
          'tablet|layout:player': {
            layoutRef: 'arch12.pkg/layouts/player',
            root: {type: 'column', id: 'player.page', children: [{type: 'space'}]}
          }
        },
        adjustments: {
          [visualLayoutAdjustmentKey('global', 'layout:player', 'builtin/player@1')!]: [
            {op: 'hide', region: 'player.cover'},
            {op: 'move', region: 'player.title', after: 'player.queue'}
          ],
          [visualLayoutAdjustmentKey('macos', 'layout:player', 'builtin/player@1')!]: [{op: 'hide', region: 'player.mode'}],
          [visualLayoutAdjustmentKey('desktop', 'layout:player', 'builtin/player@1')!]: [{op: 'hide', region: 'player.queue'}],
          [visualLayoutAdjustmentKey('tablet', 'layout:player', 'builtin/player@1')!]: [{op: 'hide', region: 'player.cover'}]
        },
        optionParams: {
          global: {[BUILTIN_PLAYER_COMPOSITION_REF]: {show_cover: false, show_mode: false, lyric_align: 'end', lyric_opacity: 0.2}},
          macos: {[BUILTIN_PLAYER_COMPOSITION_REF]: {show_cover: false}},
          desktop: {[BUILTIN_PLAYER_COMPOSITION_REF]: {show_mode: false, lyric_scale: 1.3}},
          tablet: {[BUILTIN_PLAYER_COMPOSITION_REF]: {show_cover: false}}
        },
        instanceParams: {
          global: {[instanceEntryKey]: {accent: '#aa0000'}, [otherSurfaceInstanceKey]: {accent: '#00aa00'}},
          desktop: {[instanceEntryKey]: {accent: '#bb0000'}},
          tablet: {[instanceEntryKey]: {accent: '#cc0000'}}
        },
        buttonBindings: {
          global: globalSwap,
          desktop: desktopSwap,
          tablet: tabletSwap
        }
      })
      setVisualComposition(damagedComposition)
      await whenVisualSelectionSettled()

      // Single atomic "恢复内置" transaction.
      const result = await restoreVisualBuiltinPreference({target: 'layout:player', device: 'desktop'})
      expect(result.ok).toBe(true)

      const restoredSelection = getVisualSelection()
      const restoredComposition = getVisualComposition()
      const resolved = resolveVisualSurfaceLayout(restoredSelection, restoredComposition, 'player')
      expect(resolved?.entry.kind).toBe('builtin')
      expect(resolved?.layoutRef).toBe('builtin/player@1')
      expect(resolved?.override).toBeUndefined()

      // Inherited global & platform adjustments must NOT leak back.
      const effectiveAdjustments = collectEffectiveVisualAdjustments(restoredComposition.adjustments, {
        target: 'layout:player',
        layoutRef: 'builtin/player@1',
        platform: 'macos',
        device: 'desktop'
      })
      expect(effectiveAdjustments.effective).toEqual([])
      expect(findRegion(resolved?.layout.root, 'player.cover')?.hidden).not.toBe(true)
      expect(findRegion(resolved?.layout.root, 'player.mode')?.hidden).not.toBe(true)
      expect(findRegion(resolved?.layout.root, 'player.queue')?.hidden).not.toBe(true)

      // optionParams hide rules & style overrides across global/macos/desktop must be cleared.
      const appearance = resolveVisualEffectiveAppearance(restoredSelection, restoredComposition)
      expect(appearance.options.show_cover.value).toBe(true)
      expect(appearance.options.show_cover.source).toBe('default')
      expect(appearance.options.show_mode.value).toBe(true)
      expect(appearance.options.show_mode.source).toBe('default')
      expect(appearance.styles['layout:player']).toBeUndefined()
      expect((appearance.regions['layout:player'] ?? []).every(rule => rule.visible === true)).toBe(true)
      expect(restoredComposition.optionParams?.global).toBeUndefined()
      expect(restoredComposition.optionParams?.macos).toBeUndefined()
      expect(restoredComposition.optionParams?.desktop).toBeUndefined()

      // buttonBindings for player surface across global/desktop must be cleared.
      const capabilities = deriveHostButtonCapabilities('player', makePlayerCallbacks(), {hasTrack: true, preview: true})
      const bindings = resolveButtonBindings({
        surface: 'player',
        layoutRoot: resolved!.layout.root,
        layoutRef: resolved!.layoutRef,
        compositionRef: BUILTIN_PLAYER_COMPOSITION_REF,
        composition: restoredComposition,
        scope: 'desktop',
        platform: 'macos',
        device: 'desktop',
        width: 1280,
        capabilities,
        isBuiltinLayout: true,
        hostActionsSlotProvided: true
      })
      expect(bindings.hasOverrides).toBe(false)
      expect(restoredComposition.buttonBindings?.global).toBeUndefined()
      expect(restoredComposition.buttonBindings?.desktop).toBeUndefined()

      // instanceParams for layout:player cleared across scope chain; unrelated surface & tablet preserved.
      expect(restoredComposition.instanceParams?.desktop).toBeUndefined()
      expect(restoredComposition.instanceParams?.global?.[instanceEntryKey]).toBeUndefined()
      expect(restoredComposition.instanceParams?.global?.[otherSurfaceInstanceKey]).toEqual({accent: '#00aa00'})
      expect(restoredComposition.instanceParams?.tablet?.[instanceEntryKey]).toEqual({accent: '#cc0000'})

      // Global intent and other devices remain intact.
      expect(getVisualIntents().global['layout:player']).toEqual({kind: 'plugin', ref: 'arch12.pkg/layouts/player'})
      expect(getVisualIntents().devices.tablet?.['layout:player']).toEqual({kind: 'plugin', ref: 'arch12.pkg/layouts/player'})
      expect(restoredComposition.optionParams?.tablet?.[BUILTIN_PLAYER_COMPOSITION_REF]).toEqual({show_cover: false})
      expect(restoredComposition.buttonBindings?.tablet).toEqual(tabletSwap)
      expect(restoredComposition.paramsByScope?.desktop).toBeUndefined()
      expect(restoredComposition.paramsByScope?.tablet).toEqual({face: '#332211'})
    } finally {
      stop()
    }

    // Reload from persisted storage to confirm zero leakage after restart.
    const reloadStop = installVisualHost({storage, loadDocument: plugin.loadDocument})
    try {
      await refreshVisualExtensions([plugin.extension], {platform: 'macos', device: 'desktop', reducedMotion: false})
      await whenVisualSelectionSettled()
      const reloaded = resolveVisualSurfaceLayout(getVisualSelection(), getVisualComposition(), 'player')
      expect(reloaded?.entry.kind).toBe('builtin')
      expect(
        collectEffectiveVisualAdjustments(getVisualComposition().adjustments, {
          target: 'layout:player',
          layoutRef: 'builtin/player@1',
          platform: 'macos',
          device: 'desktop'
        }).effective
      ).toEqual([])
      expect(findRegion(reloaded?.layout.root, 'player.cover')?.hidden).not.toBe(true)
      expect(findRegion(reloaded?.layout.root, 'player.mode')?.hidden).not.toBe(true)
      expect(storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBeTruthy()
    } finally {
      reloadStop()
    }
  })

  test('restoreVisualBuiltinPreference(preset) with resetAppearance atomically clears cross-scope rules, inherited builtin layout overrides, layout tokens and style[data-extension-theme-styles] while respecting stale revision guards', async () => {
    const {storage} = createMemoryStorage()
    const stop = installVisualHost({storage})
    try {
      await refreshVisualExtensions([], {platform: 'macos', device: 'desktop', reducedMotion: false})
      const damagedPluginOverride = {
        layoutRef: 'arch12.pkg/layouts/player',
        root: {type: 'column' as const, id: 'player.page', children: [{type: 'space' as const}]}
      }
      setVisualComposition(
        normalizeVisualComposition({
          version: 1,
          params: {accent: '#ff0044', custom_flag: 'keep'},
          layouts: {
            'desktop|layout:player': damagedPluginOverride,
            'tablet|layout:player': damagedPluginOverride
          },
          paramsByScope: {
            global: {face: '#220022', glow: 12},
            macos: {blur: 10},
            tablet: {face: '#332211'}
          },
          adjustments: {
            [visualLayoutAdjustmentKey('global', 'layout:player', 'builtin/player@1')!]: [{op: 'hide', region: 'player.cover'}]
          },
          optionParams: {
            global: {[BUILTIN_PLAYER_COMPOSITION_REF]: {show_cover: false, show_mode: false}},
            tablet: {[BUILTIN_PLAYER_COMPOSITION_REF]: {show_cover: false}}
          },
          buttonBindings: {
            global: makeSwappedButtonBindings('global'),
            tablet: makeSwappedButtonBindings('tablet')
          }
        })
      )
      await whenVisualSelectionSettled()

      localStorage.setItem('bilimusic-extension-theme', 'broken.theme:main')
      localStorage.setItem('bilimusic-extension-theme-boot', '{"v":1,"plugin":"broken.theme"}')
      document.documentElement.dataset.extensionTheme = 'broken.theme'
      document.documentElement.style.setProperty('--cyan', '#ff0000')
      const themeStyleNode = document.createElement('style')
      themeStyleNode.dataset.extensionThemeStyles = ''
      themeStyleNode.textContent = 'body { color: magenta; }'
      document.head.append(themeStyleNode)

      // Stale revision must reject before mutating visual state or appearance storage.
      const stale = await restoreVisualBuiltinPreference({
        target: 'preset',
        device: 'desktop',
        expectedSelectionRevision: getVisualSelection().revision + 999,
        resetAppearance: true
      })
      expect(stale).toEqual({ok: false, reason: 'stale_context'})
      expect(localStorage.getItem('bilimusic-extension-theme')).toBe('broken.theme:main')
      expect(localStorage.getItem('bilimusic-extension-theme-boot')).toBe('{"v":1,"plugin":"broken.theme"}')
      expect(document.querySelector('style[data-extension-theme-styles]') !== null).toBe(true)

      const themeEvents: unknown[] = []
      const onThemeSelected = (event: Event) => themeEvents.push((event as CustomEvent).detail)
      window.addEventListener('bilimusic-extension-theme-selected', onThemeSelected)
      try {
        const applied = await restoreVisualBuiltinPreference({target: 'preset', device: 'desktop', resetAppearance: true})
        expect(applied.ok).toBe(true)
      } finally {
        window.removeEventListener('bilimusic-extension-theme-selected', onThemeSelected)
      }

      const nextComposition = getVisualComposition()
      expect(nextComposition.layouts['desktop|layout:player']).toBeUndefined()
      expect(nextComposition.layouts['tablet|layout:player']).toBeDefined()
      // Legacy flat global params stay intact for sibling devices while active desktop scope resolves cleanly to builtin defaults.
      expect(nextComposition.params).toEqual({accent: '#ff0044', custom_flag: 'keep'})
      expect(nextComposition.paramsByScope?.global).toBeUndefined()
      expect(nextComposition.paramsByScope?.macos).toBeUndefined()
      expect(nextComposition.paramsByScope?.tablet).toEqual({face: '#332211'})
      expect(nextComposition.optionParams?.global).toBeUndefined()
      expect(nextComposition.optionParams?.tablet?.[BUILTIN_PLAYER_COMPOSITION_REF]).toEqual({show_cover: false})
      expect(nextComposition.buttonBindings?.global).toBeUndefined()
      expect(nextComposition.buttonBindings?.tablet).toBeDefined()

      const resolvedPlayer = resolveVisualSurfaceLayout(getVisualSelection(), nextComposition, 'player')
      expect(resolvedPlayer?.entry.kind).toBe('builtin')
      expect(resolvedPlayer?.params.accent).toBeUndefined()
      expect(resolvedPlayer?.params.face).toBeUndefined()
      expect(resolvedPlayer?.params.glow).toBeUndefined()
      expect(resolvedPlayer?.params.blur).toBeUndefined()
      expect(findRegion(resolvedPlayer?.layout.root, 'player.cover')).toBeDefined()
      expect(findRegion(resolvedPlayer?.layout.root, 'player.cover')?.hidden).not.toBe(true)

      expect(localStorage.getItem('bilimusic-extension-theme')).toBe('default')
      expect(localStorage.getItem('bilimusic-extension-theme-boot')).toBeNull()
      expect(document.documentElement.dataset.extensionTheme).toBeUndefined()
      expect(document.documentElement.style.getPropertyValue('--cyan')).toBe('')
      expect(document.querySelector('style[data-extension-theme-styles]') === null).toBe(true)
      expect(themeEvents).toEqual([{plugin: 'default', themeId: ''}])
    } finally {
      for (const node of Array.from(document.querySelectorAll('style[data-extension-theme-styles]'))) node.remove()
      stop()
    }
  })

  test('createBuiltinDefaultDraft(clearInheritedRules) strips inherited global/platform builtin/* complete-tree overrides while preserving sibling devices', () => {
    const legacyBuiltinTree = {layoutRef: 'builtin/player@1', root: {type: 'column' as const, id: 'player.page', children: [{type: 'space' as const}]}}
    const siblingPluginTree = {layoutRef: 'arch12.pkg/layouts/player', root: {type: 'column' as const, id: 'player.page', children: [{type: 'space' as const}]}}
    const rawState = {
      intents: emptyVisualIntents(),
      composition: {
        version: 1 as const,
        params: {},
        layouts: {
          'global|layout:player': legacyBuiltinTree,
          'macos|layout:player': legacyBuiltinTree,
          'tablet|layout:player': siblingPluginTree
        }
      }
    }
    const restored = createBuiltinDefaultDraft(rawState, {platform: 'macos', device: 'desktop', window: 'main'}, {clearInheritedRules: true})
    expect(restored.composition.layouts['global|layout:player']).toBeUndefined()
    expect(restored.composition.layouts['macos|layout:player']).toBeUndefined()
    expect(restored.composition.layouts['tablet|layout:player']).toEqual(siblingPluginTree)
  })

  test('createBuiltinTargetRestoreDraft returns unchanged state for non-layout targets', () => {
    const state = {intents: emptyVisualIntents(), composition: normalizeVisualComposition({version: 1, params: {}, layouts: {}})}
    expect(createBuiltinTargetRestoreDraft(state, {platform: 'macos', device: 'desktop', window: 'main'}, 'region:player.favorite')).toBe(state)
  })
})

describe('ARCH-12: composable UI style slot contract & builtin reset DOM cleanup', () => {
  test('live surface emits explicit data-visual-slot & data-composition-* attributes and removes all override attributes, style tags and --layout-* CSS vars after builtin restore', async () => {
    const {storage} = createMemoryStorage()
    const plugin = makePluginLayoutExtension()
    const stop = installVisualHost({storage, loadDocument: plugin.loadDocument})
    try {
      await refreshVisualExtensions([plugin.extension], {platform: 'macos', device: 'desktop', reducedMotion: false})
      await setVisualPreference({scope: 'device', device: 'desktop', target: 'layout:player', choice: 'arch12.pkg/layouts/player'})
      setVisualComposition(
        normalizeVisualComposition({
          version: 1,
          params: {face: '#101010', accent: '#ff00ff', custom_keep: 'ok'},
          layouts: {},
          paramsByScope: {
            global: {ink: '#eeeeee', glow: 8},
            macos: {blur: 14},
            desktop: {face: '#112233', ink: '#f8fafc', accent: '#ff0088'},
            tablet: {face: '#332211'}
          },
          optionParams: {global: {[BUILTIN_PLAYER_COMPOSITION_REF]: {show_cover: false, lyric_align: 'end'}}},
          buttonBindings: {desktop: makeSwappedButtonBindings('desktop')}
        })
      )
      await whenVisualSelectionSettled()

      const view = render(<LivePlayerSurface />)
      const surface = view.container.querySelector('.visual-layout-surface') as HTMLElement
      expect(surface).not.toBeNull()
      expect(surface.getAttribute('data-composition-surface')).toBe('player')
      expect(surface.getAttribute('data-composition-mode')).toBe('custom')
      expect(surface.getAttribute('data-composition-customized')).toBe('true')
      expect(surface.getAttribute('data-composition-palette')).toBe('face ink')
      expect(surface.getAttribute('data-composition-styled')).toBe('true')
      expect(surface.style.getPropertyValue('--layout-face')).toBe('#112233')
      expect(surface.style.getPropertyValue('--layout-ink')).toBe('#f8fafc')
      expect(surface.style.getPropertyValue('--layout-accent')).toBe('#ff0088')
      expect(surface.querySelector('[data-visual-slot="presentation.boundary"]')).not.toBeNull()
      expect(surface.querySelector('[data-visual-slot="page.root"]')).not.toBeNull()
      expect(surface.querySelector('[data-visual-slot="topbar"]')).not.toBeNull()
      expect(surface.querySelector('[data-visual-slot="topbar.actions"]')).not.toBeNull()
      expect(surface.querySelector('[data-visual-slot="lyrics.stage"]')).not.toBeNull()
      expect(surface.querySelector('[data-visual-slot="dock.root"]')).not.toBeNull()
      expect(surface.querySelector('[data-visual-slot="dock.controls"]')).not.toBeNull()

      const restored = await restoreVisualBuiltinPreference({target: 'layout:player', device: 'desktop'})
      expect(restored.ok).toBe(true)

      await waitFor(() => {
        const nextSurface = view.container.querySelector('.visual-layout-surface') as HTMLElement
        expect(nextSurface.getAttribute('data-composition-mode')).toBe('builtin')
      })

      const restoredSurface = view.container.querySelector('.visual-layout-surface') as HTMLElement
      expect(restoredSurface.getAttribute('data-composition-surface')).toBe('player')
      for (const attr of VISUAL_SURFACE_OVERRIDE_DATA_ATTRS) {
        expect(restoredSurface.hasAttribute(attr), attr).toBe(false)
      }
      for (const cssVar of VISUAL_SURFACE_OVERRIDE_CSS_VARS) {
        expect(restoredSurface.style.getPropertyValue(cssVar), cssVar).toBe('')
      }
      expect(restoredSurface.querySelector('[data-visual-slot="presentation.boundary"]')).toBeNull()
      expect(restoredSurface.querySelector('style')).toBeNull()
      expect(restoredSurface.querySelector('[data-visual-slot="media.cover"]')).not.toBeNull()
      expect(restoredSurface.querySelector('[data-visual-slot="control.mode"]')).not.toBeNull()

      // Inherited scope-chain layout tokens are pruned while legacy flat params & sibling devices stay intact in storage
      // and never leak --layout-* variables onto the restored built-in surface.
      const nextComp = getVisualComposition()
      expect(nextComp.params).toEqual({face: '#101010', accent: '#ff00ff', custom_keep: 'ok'})
      expect(nextComp.paramsByScope?.global).toBeUndefined()
      expect(nextComp.paramsByScope?.macos).toBeUndefined()
      expect(nextComp.paramsByScope?.desktop).toBeUndefined()
      expect(nextComp.paramsByScope?.tablet).toEqual({face: '#332211'})
      view.unmount()
    } finally {
      stop()
    }
  })

  test('builtin/player-bar@1 emits bar.* slot attributes matching visual-composition.css bar layout selectors', async () => {
    const builtinBar = getVisualBuiltinLayout('player-bar')!
    const css = await readFile(join(process.cwd(), 'src/styles/visual-composition.css'), 'utf8')
    const view = render(
      <div className="player-dock" data-wide-tablet-dock="">
        <VisualLayoutView
          layout={builtinBar.document}
          layoutRef={builtinBar.reference}
          surface="player-bar"
          params={{}}
          className="builtin-bar-layout"
          slots={{
            volume: (
              <>
                <button type="button" className="dock-mute-toggle">
                  静音
                </button>
                <input type="range" aria-label="音量" />
              </>
            )
          }}
        />
      </div>
    )
    try {
      expect(view.container.querySelector('[data-visual-slot="bar.root"]')).not.toBeNull()
      expect(view.container.querySelector('[data-visual-slot="bar.track-group"]')).not.toBeNull()
      expect(view.container.querySelector('[data-visual-slot="bar.track-lyrics"]')).not.toBeNull()
      expect(view.container.querySelector('[data-visual-slot="bar.center"]')).not.toBeNull()
      expect(view.container.querySelector('[data-visual-slot="bar.controls"]')).not.toBeNull()
      expect(view.container.querySelector('[data-visual-slot="bar.tools"]')).not.toBeNull()
      expect(view.container.querySelector('[data-visual-slot="player.volume"]')).not.toBeNull()

      // Verify both visual-composition.css bar-layout slot selectors match real rendered builtin/player-bar@1 DOM nodes.
      expect(view.container.querySelector(".player-dock[data-wide-tablet-dock] > .builtin-bar-layout [data-visual-slot='bar.track-group']")).not.toBeNull()
      expect(view.container.querySelector(".player-dock[data-wide-tablet-dock] > .builtin-bar-layout [data-visual-slot='bar.track-lyrics']")).not.toBeNull()
      expect(view.container.querySelector(".builtin-bar-layout [data-visual-slot='bar.tools'] [data-visual-slot='player.volume'] > .dock-mute-toggle")).not.toBeNull()
      expect(view.container.querySelector(".builtin-bar-layout [data-visual-slot='bar.tools'] [data-visual-slot='player.volume'] > input")).not.toBeNull()

      expect(css).toContain(".player-dock[data-wide-tablet-dock] > .builtin-bar-layout [data-visual-slot='bar.track-group']")
      expect(css).toContain(".player-dock[data-wide-tablet-dock] > .builtin-bar-layout [data-visual-slot='bar.track-lyrics']")
      expect(css).toContain(".builtin-bar-layout [data-visual-slot='bar.tools'] [data-visual-slot='player.volume'] > .dock-mute-toggle")
      expect(css).toContain(".builtin-bar-layout [data-visual-slot='bar.tools'] [data-visual-slot='player.volume'] > input")
    } finally {
      view.unmount()
    }
  })

  test('VisualLayoutViewReadOnly emits slot contract attributes and omits --layout-* override variables on clean builtin layout', () => {
    const builtin = getVisualBuiltinLayout('floating-lyrics')!
    const view = render(
      <VisualLayoutViewReadOnly
        layout={builtin.document}
        layoutRef={builtin.reference}
        surface="floating-lyrics"
        readOnlySlots={{
          lyrics: () => <p>测试歌词</p>
        }}
      />
    )
    const surface = view.container.querySelector('.visual-layout-surface') as HTMLElement
    expect(surface.getAttribute('data-composition-surface')).toBe('floating-lyrics')
    expect(surface.getAttribute('data-composition-mode')).toBe('builtin')
    expect(surface.hasAttribute('data-composition-customized')).toBe(false)
    for (const cssVar of VISUAL_SURFACE_OVERRIDE_CSS_VARS) {
      expect(surface.style.getPropertyValue(cssVar), cssVar).toBe('')
    }
    expect(surface.querySelector('[data-visual-slot="lyrics.content"]')).not.toBeNull()
    view.unmount()
  })

  test('visual-composition.css uses explicit data-visual-slot & data-composition-* contracts and controlled CSS variables instead of deep host DOM chains', async () => {
    const css = await readFile(join(process.cwd(), 'src/styles/visual-composition.css'), 'utf8')
    expect(css).toContain('--visual-slot-control-size:')
    expect(css).toContain('--visual-slot-actions-gap:')
    expect(css).toContain("[data-composition-dynamic-dock='true'] [data-visual-slot='dock.controls']")
    expect(css).toContain("[data-visual-slot='topbar.actions-group']")
    expect(css).toContain("[data-visual-slot='button.extension']")
    expect(css).toContain("[data-visual-slot='bar.track-lyrics']")
    expect(css).toContain("[data-visual-slot='safety.rail']")
    expect(css).not.toContain(".builtin-page-layout .lyrics-topbar > [data-region='player.actions'] > .visual-button-actions-group")
    expect(css).not.toContain(":root[data-platform='desktop'] .app-shell > .player-dock .builtin-bar-layout .dock-tools [data-region='player.volume']")
  })
})

describe('U-03 (reset): runtime safe-mode teardown closes declarative embedded pages', () => {
  test('discardAllStandard + dismissEmbeddedView clears mounted declarative standard pages and embedded view state', () => {
    const viewDeclaration = {id: 'home', title: '声明页', renderer: 'standard' as const, presentation: 'page' as const, registration: 'home', uiEntry: 'ui/home.js'}
    const session = new PluginSession(
      'decl.pkg:1',
      {
        id: 'decl.pkg',
        version: '1.0.0',
        entry: null,
        hostApiVersion: 2,
        platforms: ['macos'],
        permissions: [],
        contributes: {
          views: [viewDeclaration]
        }
      },
      [{name: 'views.open', scope: {renderers: ['standard']}}]
    )
    const registry = createContentRegistry(
      async () => ({entries: []}),
      () => 1
    )
    const viewId = openStandard(session, viewDeclaration, {manifest: session.manifest}, registry, undefined)
    expect(viewId).toBeTruthy()
    expect(useStandardPages.getState().pages).toHaveLength(1)
    expect(useEmbeddedExtensionView.getState().current?.view).toBe(viewId)

    // Safe-mode runtime teardown closes both active embedded view and all declarative pages.
    dismissEmbeddedView(false)
    discardAllStandard()
    expect(useEmbeddedExtensionView.getState().current).toBeUndefined()
    expect(useStandardPages.getState().pages).toHaveLength(0)

    // Also verifies pending embedded views are dismissed cleanly.
    beginEmbeddedView({instance: 'native.pkg:1', title: '嵌入页'})
    expect(useEmbeddedExtensionView.getState().current?.pending).toBe(true)
    dismissEmbeddedView(false)
    expect(useEmbeddedExtensionView.getState().current).toBeUndefined()
  })
})
