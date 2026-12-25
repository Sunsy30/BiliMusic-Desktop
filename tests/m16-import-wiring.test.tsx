// @vitest-environment jsdom
import {act, cleanup, renderHook, waitFor} from '@testing-library/react'
import {afterEach, describe, expect, test} from 'vitest'
import {useCompositionEditor} from '../src/features/settings/useCompositionEditor'
import {
  BUILTIN_PLAYER_COMPOSITION_REF,
  VisualCompositionImportError,
  assignAction,
  exportVisualComposition,
  getVisualComposition,
  installVisualComposition,
  installVisualHost,
  mergeVisualCompositionImport,
  normalizeVisualComposition,
  normalizeVisualIntents,
  refreshVisualExtensions,
  resolveButtonBindings,
  resolveVisualBuiltinLayout,
  selectLayoutRoot,
  setVisualComposition,
  setVisualPreference,
  visualCompositionState,
  whenVisualSelectionSettled,
  type VisualButtonBindingScopes,
  type VisualCompositionState,
  type VisualExtension,
  type VisualLayoutNode
} from '../src/features/visual'
import {deriveHostButtonCapabilities} from '../src/features/visual/buttonBindings'

const STATE_KEY = 'bilimusic.visual.state.v2'
const LOCK_KEY = 'bilimusic.visual.state.v2.lock'
const ALL_PLATFORMS = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']

function memoryStorage() {
  const values = new Map<string, string>()
  const writes: {readonly key: string; readonly value: string}[] = []
  return {
    values,
    writes,
    storage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, String(value))
        if (key !== LOCK_KEY) writes.push({key, value: String(value)})
      },
      removeItem: (key: string) => {
        values.delete(key)
      }
    }
  }
}

const NO_MENU_PLAYER_LAYOUT = {
  schema: 1,
  surface: 'player',
  platforms: [...ALL_PLATFORMS],
  capabilities: ['visual.layout'],
  root: {
    type: 'column',
    id: 'stage',
    children: [
      {
        type: 'row',
        children: [
          {type: 'region', id: 'player.back', accept: 'control'},
          {type: 'region', id: 'player.title', accept: 'title', grow: 1},
          {type: 'region', id: 'player.favorite', accept: 'control'}
        ]
      },
      {type: 'region', id: 'player.lyrics', accept: 'text.line', grow: 1},
      {type: 'region', id: 'player.progress', accept: 'progress'},
      {
        type: 'row',
        children: [
          {type: 'region', id: 'player.mode', accept: 'control'},
          {type: 'region', id: 'player.transport', accept: 'control', grow: 1},
          {type: 'region', id: 'player.queue', accept: 'control'}
        ]
      }
    ]
  }
}

const FULL_PLAYER_LAYOUT = {
  schema: 1,
  surface: 'player',
  platforms: [...ALL_PLATFORMS],
  capabilities: ['visual.layout'],
  root: {
    type: 'column',
    id: 'stage',
    children: [
      {
        type: 'row',
        children: [
          {type: 'region', id: 'player.back', accept: 'control'},
          {type: 'region', id: 'player.title', accept: 'title', grow: 1},
          {type: 'region', id: 'player.favorite', accept: 'control'},
          {type: 'region', id: 'player.actions', accept: 'control'}
        ]
      },
      {type: 'region', id: 'player.lyrics', accept: 'text.line', grow: 1},
      {type: 'region', id: 'player.progress', accept: 'progress'},
      {
        type: 'row',
        children: [
          {type: 'region', id: 'player.mode', accept: 'control'},
          {type: 'region', id: 'player.transport', accept: 'control', grow: 1},
          {type: 'region', id: 'player.queue', accept: 'control'}
        ]
      }
    ]
  }
}

const LARGE_SCREEN_PLAYER_LAYOUT = {
  schema: 1,
  surface: 'large-screen',
  platforms: [...ALL_PLATFORMS],
  capabilities: ['visual.layout'],
  root: FULL_PLAYER_LAYOUT.root
}

function startEditorWorld() {
  const tracked = memoryStorage()
  const extensions: VisualExtension[] = [
    {
      manifest: {
        id: 'nomenu.pkg',
        version: '1.0.0',
        hostApiVersion: 2,
        platforms: [...ALL_PLATFORMS],
        permissions: [],
        contributes: {
          layouts: [{id: 'player', title: '无菜单播放页', entry: 'layouts/player.json'}],
          presets: [{id: 'player', title: '无菜单搭配', entry: 'presets/player.json'}]
        }
      },
      grants: [],
      digest: 'nomenu-digest'
    },
    {
      manifest: {
        id: 'full.pkg',
        version: '1.0.0',
        hostApiVersion: 2,
        platforms: [...ALL_PLATFORMS],
        permissions: [],
        contributes: {
          layouts: [
            {id: 'player', title: '完整播放页', entry: 'layouts/player.json'},
            {id: 'large-screen', title: '大屏播放页', entry: 'layouts/large-screen.json'}
          ],
          presets: [{id: 'player', title: '完整搭配', entry: 'presets/player.json'}]
        }
      },
      grants: [],
      digest: 'full-digest'
    }
  ]
  const documents = new Map<string, unknown>([
    ['nomenu.pkg/layouts/player', NO_MENU_PLAYER_LAYOUT],
    ['nomenu.pkg/presets/player', {schema: 1, layout: 'nomenu.pkg/layouts/player', bindings: {}, params: {}, capabilities: ['visual.presets'], platforms: [...ALL_PLATFORMS]}],
    ['full.pkg/layouts/player', FULL_PLAYER_LAYOUT],
    ['full.pkg/layouts/large-screen', LARGE_SCREEN_PLAYER_LAYOUT],
    ['full.pkg/presets/player', {schema: 1, layout: 'full.pkg/layouts/player', bindings: {}, params: {}, capabilities: ['visual.presets'], platforms: [...ALL_PLATFORMS]}]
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

function builtinPlayerInfo(width = 1280): {readonly layoutRef: string; readonly root: VisualLayoutNode} {
  const resolved = resolveVisualBuiltinLayout('player', {platform: 'macos'})
  if (!resolved.ok) throw new Error('missing builtin player layout')
  return {layoutRef: resolved.reference, root: selectLayoutRoot(resolved.layout, width)}
}

function makeSwapState(scope: string, surface = 'player', width = 1280): VisualCompositionState {
  const base = emptyState()
  const info = builtinPlayerInfo(width)
  const model = resolveButtonBindings({
    surface,
    layoutRoot: info.root,
    layoutRef: info.layoutRef,
    compositionRef: BUILTIN_PLAYER_COMPOSITION_REF,
    composition: base.composition,
    scope,
    ...(scope === 'global' ? {} : {platform: 'macos', device: scope}),
    width,
    capabilities: deriveHostButtonCapabilities(surface, undefined, {hasTrack: true, preview: true}),
    isBuiltinLayout: true,
    hostActionsSlotProvided: true
  })
  const result = assignAction(base, {model, positionId: 'region:player.favorite', actionId: 'more'})
  if (!result.ok) throw new Error(result.reason)
  return result.state
}

afterEach(() => {
  cleanup()
})

describe('m16 real import wiring and strict buttonBindings handling', () => {
  test('preserves device-scoped import containing only buttonBindings from another device', async () => {
    const host = startEditorWorld()
    try {
      await refreshVisualExtensions(host.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await whenVisualSelectionSettled()
      const existingGlobal = makeSwapState('global')
      setVisualComposition(existingGlobal.composition)

      const phoneOnly = makeSwapState('phone')
      const payload = exportVisualComposition(emptyState().intents, phoneOnly.composition)
      expect(Object.keys(payload.composition.buttonBindings ?? {})).toEqual(['phone'])

      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.previewSnapshot).toBeTruthy())

      act(() => result.current.importFlow.setText(JSON.stringify(payload)))
      await act(async () => {
        await result.current.importFlow.parse()
      })
      expect(result.current.importFlow.error).toBe('')
      expect(result.current.importFlow.candidate?.state.composition.buttonBindings?.desktop).toBeDefined()
      expect(result.current.importFlow.candidate?.state.composition.buttonBindings?.global).toEqual(existingGlobal.composition.buttonBindings?.global)

      await act(async () => {
        await result.current.importFlow.confirm()
      })
      await act(async () => {
        await whenVisualSelectionSettled()
      })
      expect(getVisualComposition().buttonBindings?.desktop).toEqual(phoneOnly.composition.buttonBindings?.phone)
      expect(getVisualComposition().buttonBindings?.global).toEqual(existingGlobal.composition.buttonBindings?.global)
    } finally {
      host.stop()
    }
  })

  test('rehomes legacy global buttonBindings into target device without overwriting global or writing on failure', async () => {
    const host = startEditorWorld()
    try {
      await refreshVisualExtensions(host.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await whenVisualSelectionSettled()
      const existingPhone = makeSwapState('phone')
      setVisualComposition(existingPhone.composition)

      const globalSwap = makeSwapState('global')
      const payload = exportVisualComposition(emptyState().intents, globalSwap.composition)

      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.previewSnapshot).toBeTruthy())

      act(() => result.current.importFlow.setText(JSON.stringify(payload)))
      await act(async () => {
        await result.current.importFlow.parse()
      })
      expect(result.current.importFlow.error).toBe('')
      expect(result.current.importFlow.candidate?.state.composition.buttonBindings?.desktop).toEqual(globalSwap.composition.buttonBindings?.global)
      expect(result.current.importFlow.candidate?.state.composition.buttonBindings?.global).toBeUndefined()
      expect(result.current.importFlow.candidate?.state.composition.buttonBindings?.phone).toEqual(existingPhone.composition.buttonBindings?.phone)
    } finally {
      host.stop()
    }
  })

  test('rejects import that removes the last back button on built-in player without writing', async () => {
    const host = startEditorWorld()
    try {
      await refreshVisualExtensions(host.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await whenVisualSelectionSettled()
      const info = builtinPlayerInfo(1280)
      const model = resolveButtonBindings({
        surface: 'player',
        layoutRoot: info.root,
        layoutRef: info.layoutRef,
        compositionRef: BUILTIN_PLAYER_COMPOSITION_REF,
        composition: emptyState().composition,
        scope: 'desktop',
        platform: 'macos',
        device: 'desktop',
        width: 1280,
        capabilities: deriveHostButtonCapabilities('player', undefined, {hasTrack: true, preview: true}),
        isBuiltinLayout: true,
        hostActionsSlotProvided: true
      })
      const backFp = model.positionById.get('region:player.back')?.fingerprint
      const collapseFp = model.positionById.get('region:player.collapse')?.fingerprint
      expect(backFp).toBeTruthy()
      const backOverrides: Record<string, {action: null; fingerprint: string}> = {
        'region:player.back': {action: null, fingerprint: backFp!}
      }
      if (collapseFp) backOverrides['region:player.collapse'] = {action: null, fingerprint: collapseFp}
      const payload = {
        kind: 'bilimusic.composition',
        schema: 1,
        intents: {version: 1, regions: {}, devices: {}, global: {}},
        composition: {
          version: 1,
          params: {},
          layouts: {},
          buttonBindings: {
            desktop: {
              [BUILTIN_PLAYER_COMPOSITION_REF]: {
                player: {
                  [info.layoutRef]: backOverrides
                }
              }
            }
          }
        }
      }
      const writesBefore = host.tracked.writes.length
      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.previewSnapshot).toBeTruthy())

      act(() => result.current.importFlow.setText(JSON.stringify(payload)))
      await act(async () => {
        await result.current.importFlow.parse()
      })
      expect(result.current.importFlow.candidate).toBeUndefined()
      expect(result.current.importFlow.error).toMatch(/返回/)
      expect(host.tracked.writes).toHaveLength(writesBefore)
      expect(getVisualComposition().buttonBindings).toBeUndefined()
    } finally {
      host.stop()
    }
  })

  test('validates against actually imported plugin layout instead of active layout when rejecting unreachable favorite', async () => {
    const host = startEditorWorld()
    try {
      await refreshVisualExtensions(host.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await whenVisualSelectionSettled()
      // Active layout HAS player.actions (more), while imported preset switches to nomenu.pkg (NO more).
      await setVisualPreference({scope: 'global', target: 'preset', choice: 'full.pkg/presets/player'})
      await whenVisualSelectionSettled()

      const noMenuModel = resolveButtonBindings({
        surface: 'player',
        layoutRoot: NO_MENU_PLAYER_LAYOUT.root as VisualLayoutNode,
        layoutRef: 'nomenu.pkg/layouts/player',
        compositionRef: 'nomenu.pkg/presets/player',
        composition: emptyState().composition,
        scope: 'desktop',
        platform: 'macos',
        device: 'desktop',
        width: 1280,
        capabilities: deriveHostButtonCapabilities('player', undefined, {hasTrack: true, preview: true})
      })
      const favFp = noMenuModel.positionById.get('region:player.favorite')?.fingerprint
      expect(favFp).toBeTruthy()
      const payload = {
        kind: 'bilimusic.composition',
        schema: 1,
        intents: {
          version: 1,
          regions: {},
          devices: {desktop: {preset: {kind: 'plugin', ref: 'nomenu.pkg/presets/player'}}},
          global: {}
        },
        composition: {
          version: 1,
          params: {},
          layouts: {},
          buttonBindings: {
            desktop: {
              'nomenu.pkg/presets/player': {
                player: {
                  'nomenu.pkg/layouts/player': {
                    'region:player.favorite': {action: null, fingerprint: favFp}
                  }
                }
              }
            }
          }
        }
      }
      const writesBefore = host.tracked.writes.length
      const stateBefore = host.tracked.values.get(STATE_KEY)
      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.previewSnapshot?.preset?.reference).toBe('full.pkg/presets/player'))

      act(() => result.current.importFlow.setText(JSON.stringify(payload)))
      await act(async () => {
        await result.current.importFlow.parse()
      })
      expect(result.current.importFlow.candidate).toBeUndefined()
      expect(result.current.importFlow.error).toMatch(/喜欢|更多/)
      expect(host.tracked.writes).toHaveLength(writesBefore)
      expect(host.tracked.values.get(STATE_KEY)).toBe(stateBefore)
      expect(getVisualComposition().buttonBindings).toBeUndefined()
    } finally {
      host.stop()
    }
  })

  test('rejects removing favorite via more on large-screen where real menu capability is disabled', async () => {
    const host = startEditorWorld()
    try {
      await refreshVisualExtensions(host.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await whenVisualSelectionSettled()
      const model = resolveButtonBindings({
        surface: 'large-screen',
        layoutRoot: LARGE_SCREEN_PLAYER_LAYOUT.root as VisualLayoutNode,
        layoutRef: 'full.pkg/layouts/large-screen',
        compositionRef: BUILTIN_PLAYER_COMPOSITION_REF,
        composition: emptyState().composition,
        scope: 'desktop',
        platform: 'macos',
        device: 'desktop',
        width: 1280,
        capabilities: deriveHostButtonCapabilities('large-screen', undefined, {hasTrack: true, preview: true})
      })
      const favFp = model.positionById.get('region:player.favorite')?.fingerprint
      expect(favFp).toBeTruthy()
      const payload = {
        kind: 'bilimusic.composition',
        schema: 1,
        intents: {
          version: 1,
          regions: {},
          devices: {desktop: {'layout:large-screen': {kind: 'plugin', ref: 'full.pkg/layouts/large-screen'}}},
          global: {}
        },
        composition: {
          version: 1,
          params: {},
          layouts: {},
          buttonBindings: {
            desktop: {
              [BUILTIN_PLAYER_COMPOSITION_REF]: {
                'large-screen': {
                  'full.pkg/layouts/large-screen': {
                    'region:player.favorite': {action: null, fingerprint: favFp}
                  }
                }
              }
            }
          }
        }
      }
      const writesBefore = host.tracked.writes.length
      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.previewSnapshot).toBeTruthy())

      act(() => result.current.importFlow.setText(JSON.stringify(payload)))
      await act(async () => {
        await result.current.importFlow.parse()
      })
      expect(result.current.importFlow.candidate).toBeUndefined()
      expect(result.current.importFlow.error).toMatch(/喜欢|更多/)
      expect(host.tracked.writes).toHaveLength(writesBefore)
    } finally {
      host.stop()
    }
  })

  test('rejects wildcard binding removing back even when plugin layout falls back to built-in', async () => {
    const host = startEditorWorld()
    try {
      await refreshVisualExtensions(host.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await whenVisualSelectionSettled()
      const info = builtinPlayerInfo(1280)
      const fallbackModel = resolveButtonBindings({
        surface: 'player',
        layoutRoot: info.root,
        layoutRef: info.layoutRef,
        compositionRef: BUILTIN_PLAYER_COMPOSITION_REF,
        composition: emptyState().composition,
        scope: 'desktop',
        platform: 'macos',
        device: 'desktop',
        width: 1280,
        capabilities: deriveHostButtonCapabilities('player', undefined, {hasTrack: true, preview: true}),
        isBuiltinLayout: true,
        hostActionsSlotProvided: true
      })
      const backFp = fallbackModel.positionById.get('region:player.back')?.fingerprint
      const collapseFp = fallbackModel.positionById.get('region:player.collapse')?.fingerprint
      expect(backFp).toBeTruthy()
      const backOverrides: Record<string, {action: null; fingerprint: string}> = {
        'region:player.back': {action: null, fingerprint: backFp!}
      }
      if (collapseFp) backOverrides['region:player.collapse'] = {action: null, fingerprint: collapseFp}
      const payload = {
        kind: 'bilimusic.composition',
        schema: 1,
        intents: {
          version: 1,
          regions: {},
          devices: {desktop: {preset: {kind: 'plugin', ref: 'missing.pkg/presets/player'}}},
          global: {}
        },
        composition: {
          version: 1,
          params: {},
          layouts: {},
          buttonBindings: {
            desktop: {
              '*': {
                player: {
                  '*': backOverrides
                }
              }
            }
          }
        }
      }
      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.previewSnapshot).toBeTruthy())

      act(() => result.current.importFlow.setText(JSON.stringify(payload)))
      await act(async () => {
        await result.current.importFlow.parse()
      })
      expect(result.current.importFlow.candidate).toBeUndefined()
      expect(result.current.importFlow.error).toMatch(/返回/)
    } finally {
      host.stop()
    }
  })

  test('keeps safe runtime fallback when imported plugin dependency is missing', async () => {
    const host = startEditorWorld()
    try {
      await refreshVisualExtensions(host.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await whenVisualSelectionSettled()
      const payload = {
        kind: 'bilimusic.composition',
        schema: 1,
        intents: {
          version: 1,
          regions: {},
          devices: {desktop: {preset: {kind: 'plugin', ref: 'missing.pkg/presets/player'}}},
          global: {}
        },
        composition: {
          version: 1,
          params: {},
          layouts: {},
          buttonBindings: {
            desktop: {
              'missing.pkg/presets/player': {
                player: {
                  'missing.pkg/layouts/player': {
                    'region:player.back': {action: null, fingerprint: 'player.back|region|back|_|_|_'}
                  }
                }
              }
            }
          }
        }
      }
      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.previewSnapshot).toBeTruthy())

      act(() => result.current.importFlow.setText(JSON.stringify(payload)))
      await act(async () => {
        await result.current.importFlow.parse()
      })
      expect(result.current.importFlow.error).toBe('')
      expect(result.current.importFlow.candidate).toBeTruthy()
      expect(result.current.importFlow.candidate?.missing.length).toBeGreaterThan(0)
    } finally {
      host.stop()
    }
  })

  test('mergeVisualCompositionImport strictly validates the whole imported buttonBindings table', () => {
    const validDesktop = makeSwapState('desktop').composition.buttonBindings?.desktop
    expect(validDesktop).toBeDefined()
    const badImported: VisualCompositionState = {
      intents: emptyState().intents,
      composition: {
        ...emptyState().composition,
        buttonBindings: {
          desktop: validDesktop!,
          phone: {
            [BUILTIN_PLAYER_COMPOSITION_REF]: {
              player: {
                '*': {
                  'region:player.favorite': {action: 'ipc://evil' as unknown as null, fingerprint: 'fp'}
                }
              }
            }
          }
        } as unknown as VisualButtonBindingScopes
      }
    }
    expect(() => mergeVisualCompositionImport(emptyState(), badImported, {scope: 'device', device: 'desktop', sourceScope: 'desktop'})).toThrow(VisualCompositionImportError)
  })
})
