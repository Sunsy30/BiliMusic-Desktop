// @vitest-environment jsdom
import {act, cleanup, renderHook, waitFor} from '@testing-library/react'
import {afterEach, describe, expect, test} from 'vitest'
import {availableTargetsFor, defaultTargetFor, readOnlyPreviewFor} from '../src/features/settings/compositionEditorData'
import {useCompositionEditor} from '../src/features/settings/useCompositionEditor'
import {
  exportVisualCompositionScope,
  getVisualComposition,
  getVisualIntents,
  getVisualSelection,
  installVisualComposition,
  installVisualHost,
  normalizeVisualComposition,
  normalizeVisualIntents,
  normalizeVisualLyricScale,
  refreshVisualExtensions,
  resolveEffectiveVisualParams,
  resolveVisualLyricScale,
  resolveVisualSelection,
  setVisualComposition,
  setVisualPreference,
  visualLayoutAdjustmentKey,
  whenVisualSelectionSettled
} from '../src/features/visual'

const STATE_KEY = 'bilimusic.visual.state.v2'
const LOCK_KEY = 'bilimusic.visual.state.v2.lock'

function mustAdjustmentKey(scope: string, target: string, layoutRef: string): string {
  const key = visualLayoutAdjustmentKey(scope, target, layoutRef)
  if (!key) throw new Error(`invalid adjustment key: ${scope}|${target}|${layoutRef}`)
  return key
}

function memoryStorage() {
  const values = new Map<string, string>()
  const writes: {readonly key: string; readonly value: string}[] = []
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, String(value))
      if (key !== LOCK_KEY) writes.push({key, value: String(value)})
    },
    removeItem: (key: string) => {
      values.delete(key)
    }
  }
  return {storage, values, writes}
}

function startHost() {
  const tracked = memoryStorage()
  const stopHost = installVisualHost({
    storage: tracked.storage,
    loadDocument: async () => {
      throw Object.assign(new Error('not found'), {code: 'not_found'})
    }
  })
  const stopComposition = installVisualComposition({storage: tracked.storage})
  const stop = () => {
    stopHost()
    stopComposition()
  }
  return {tracked, stop}
}

async function settleHost(platform = 'macos', device = 'desktop') {
  await refreshVisualExtensions([], {platform, device, reducedMotion: false})
  await whenVisualSelectionSettled()
}

afterEach(() => {
  cleanup()
})

describe('R46 editor targets, scoped masks and public export', () => {
  test('available targets stay platform scoped and cross-device previews are read-only', () => {
    expect(availableTargetsFor('ios', 'phone').map(option => option.value)).toEqual(['layout:compact-player'])
    expect(availableTargetsFor('android', 'phone').map(option => option.value)).toEqual(['layout:compact-player'])
    const desktop = availableTargetsFor('macos', 'desktop').map(option => option.value)
    expect(desktop).toContain('layout:player')
    expect(desktop).toContain('layout:floating-lyrics')
    expect(desktop).toContain('layout:mini-player-window')
    expect(desktop).not.toContain('layout:large-screen')
    const tablet = availableTargetsFor('android', 'tablet').map(option => option.value)
    expect(tablet).toContain('layout:player')
    expect(tablet).not.toContain('layout:floating-lyrics')
    expect(availableTargetsFor('car', 'car').map(option => option.value)).toEqual(['layout:large-screen'])
    expect(defaultTargetFor('ios', 'phone')).toBe('layout:compact-player')
    expect(defaultTargetFor('macos', 'desktop')).toBe('layout:player')
    expect(defaultTargetFor('macos', 'desktop', 'floating')).toBe('layout:floating-lyrics')
    expect(defaultTargetFor('car', 'car')).toBe('layout:large-screen')
    expect(defaultTargetFor('android', 'tablet', 'main', true)).toBe('layout:compact-player')
    expect(defaultTargetFor('android', 'tablet', 'main', false)).toBe('layout:player')
    expect(defaultTargetFor('macos', 'desktop', 'floating', true)).toBe('layout:floating-lyrics')
    expect(readOnlyPreviewFor('desktop', 'phone')).toBe(true)
    expect(readOnlyPreviewFor('desktop', 'desktop')).toBe(false)
  })

  test('explicit builtin preset masks legacy regions, preset and params without deleting originals', () => {
    const legacyIntents = normalizeVisualIntents({
      version: 1,
      regions: {'region:player.queue': {kind: 'off'}},
      devices: {},
      global: {preset: {kind: 'off'}, 'region:player.favorite': {kind: 'off'}}
    })
    const maskedIntents = normalizeVisualIntents({
      version: 1,
      regions: legacyIntents.regions,
      devices: {desktop: {preset: {kind: 'builtin'}}},
      global: legacyIntents.global
    })
    const composition = normalizeVisualComposition({
      version: 1,
      params: {accent: '#legacy', lyric_scale: 1.3},
      layouts: {},
      paramsByScope: {desktop: {accent: '#desktop'}}
    })
    const documents = new Map()
    const legacySnapshot = resolveVisualSelection({intents: legacyIntents, extensions: [], documents, context: {platform: 'macos', device: 'desktop', reducedMotion: false}})
    expect(legacySnapshot.byTarget.preset).toMatchObject({kind: 'off'})
    expect(legacySnapshot.byTarget['region:player.favorite']).toMatchObject({kind: 'off'})
    expect(legacySnapshot.byTarget['region:player.queue']).toMatchObject({kind: 'off'})
    expect(resolveEffectiveVisualParams(legacySnapshot, composition)).toEqual({accent: '#desktop', lyric_scale: 1.3})
    expect(resolveVisualLyricScale(legacySnapshot, composition)).toBeCloseTo(1.3)

    const maskedSnapshot = resolveVisualSelection({intents: maskedIntents, extensions: [], documents, context: {platform: 'macos', device: 'desktop', reducedMotion: false}})
    expect(maskedSnapshot.byTarget.preset).toMatchObject({kind: 'builtin', source: 'device'})
    expect(maskedSnapshot.byTarget['region:player.favorite']).toMatchObject({kind: 'builtin'})
    expect(maskedSnapshot.byTarget['region:player.queue']).toMatchObject({kind: 'builtin'})
    expect(maskedSnapshot.byTarget['region:player.favorite'].reason).toBeUndefined()
    expect(resolveEffectiveVisualParams(maskedSnapshot, composition)).toEqual({accent: '#desktop'})
    expect(resolveVisualLyricScale(maskedSnapshot, composition)).toBe(1)
    expect(maskedIntents.regions['region:player.queue']).toEqual({kind: 'off'})
    expect(maskedIntents.global['region:player.favorite']).toEqual({kind: 'off'})
    expect(composition.params).toEqual({accent: '#legacy', lyric_scale: 1.3})
    expect(normalizeVisualLyricScale(1.3)).toBeCloseTo(1.3)
    expect(normalizeVisualLyricScale(130)).toBeCloseTo(1.3)
    expect(normalizeVisualLyricScale(180)).toBeCloseTo(1.3)
    expect(normalizeVisualLyricScale(0.8)).toBe(1)
  })

  test('scoped export contains only public values owned by the current scope', () => {
    const desktopAdjustment = mustAdjustmentKey('desktop', 'layout:player', 'builtin/player@1')
    const phoneAdjustment = mustAdjustmentKey('phone', 'layout:player', 'builtin/player@1')
    const intents = normalizeVisualIntents({
      version: 1,
      regions: {'region:player.favorite': {kind: 'off'}},
      devices: {
        phone: {preset: {kind: 'plugin', ref: 'phone.pkg/presets/player'}},
        desktop: {'region:player.queue': {kind: 'off'}}
      },
      global: {preset: {kind: 'plugin', ref: 'global.pkg/presets/player'}}
    })
    const composition = normalizeVisualComposition({
      version: 1,
      params: {legacy: 'keep'},
      layouts: {
        'phone|layout:player': {layoutRef: 'phone.pkg/layouts/player', root: {type: 'column', children: [{type: 'space'}]}},
        'desktop|layout:player': {layoutRef: 'desktop.pkg/layouts/player', root: {type: 'column', children: [{type: 'space'}]}}
      },
      paramsByScope: {
        phone: {accent: '#phone'},
        desktop: {accent: '#desktop', token: 'secret'},
        global: {accent: '#global'}
      },
      adjustments: {
        [desktopAdjustment]: [{op: 'hide', region: 'player.queue'}],
        [phoneAdjustment]: [{op: 'hide', region: 'player.title'}]
      }
    })
    const desktopExport = exportVisualCompositionScope(intents, composition, {scope: 'device', device: 'desktop', platform: 'macos'})
    const desktopJson = JSON.stringify(desktopExport)
    expect(desktopJson).not.toContain('phone')
    expect(desktopJson).not.toContain('#phone')
    expect(desktopJson).not.toContain('legacy')
    expect(desktopJson).not.toContain('secret')
    expect(desktopExport.intents).toEqual({version: 1, regions: {}, devices: {desktop: {'region:player.queue': {kind: 'off'}}}, global: {}})
    expect(desktopExport.composition.params).toEqual({})
    expect(desktopExport.composition.paramsByScope).toEqual({desktop: {accent: '#desktop'}})
    expect(Object.keys(desktopExport.composition.layouts)).toEqual(['desktop|layout:player'])
    expect(desktopExport.composition.adjustments).toEqual({[desktopAdjustment]: [{op: 'hide', region: 'player.queue'}]})

    const globalExport = exportVisualCompositionScope(intents, composition, {scope: 'global'})
    expect(globalExport.intents).toEqual({version: 1, regions: {}, devices: {}, global: {preset: {kind: 'plugin', ref: 'global.pkg/presets/player'}}})
    expect(globalExport.composition.params).toEqual({legacy: 'keep'})
    expect(globalExport.composition.paramsByScope).toEqual({global: {accent: '#global'}})
    expect(globalExport.composition.layouts).toEqual({})
    expect(globalExport.composition.adjustments).toBeUndefined()
  })
})

describe('R46 composition editor hook', () => {
  test('edits built-in buttons, reorder, hide/restore and lyric scale without writes until apply', async () => {
    const host = startHost()
    try {
      await settleHost()
      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.regions.some(region => region.id === 'player.accessory')).toBe(true))
      expect(result.current.availableTargets.map(option => option.value)).toContain('layout:player')
      expect(result.current.readOnlyPreview).toBe(false)
      expect(result.current.lyricScale).toBe(1)
      const writesBefore = host.tracked.writes.length

      act(() => result.current.removeRegion('player.accessory'))
      expect(result.current.allRegions.find(region => region.id === 'player.accessory')?.hidden).toBe(true)
      expect(host.tracked.writes).toHaveLength(writesBefore)
      act(() => result.current.restoreRegion('player.accessory'))
      expect(result.current.allRegions.find(region => region.id === 'player.accessory')?.hidden).toBe(false)
      expect(result.current.draft.composition.adjustments).toBeUndefined()
      expect(result.current.diffs).toHaveLength(0)

      act(() => result.current.moveRegion('player.mode', 1))
      const adjustmentKey = mustAdjustmentKey('desktop', 'layout:player', 'builtin/player@1')
      expect(result.current.draft.composition.adjustments?.[adjustmentKey]).toEqual([{op: 'move', region: 'player.mode', after: 'player.transport'}])
      act(() => result.current.setBinding('region:player.favorite', 'host/controls/queue'))
      act(() => result.current.setBinding('region:player.queue', 'host/controls/favorite'))
      expect(result.current.draft.intents.devices.desktop?.['region:player.favorite']).toEqual({kind: 'host', ref: 'host/controls/queue'})
      expect(result.current.draft.intents.devices.desktop?.['region:player.queue']).toEqual({kind: 'host', ref: 'host/controls/favorite'})
      act(() => result.current.removeRegion('player.accessory'))
      act(() => result.current.changeLyricScale(1.3))
      expect(result.current.draft.composition.paramsByScope?.desktop?.lyric_scale).toBeCloseTo(1.3)
      expect(result.current.lyricScale).toBeCloseTo(1.3)
      expect(result.current.draft.composition.params).toEqual({})
      expect(host.tracked.writes).toHaveLength(writesBefore)

      await act(async () => {
        await result.current.applyDraft()
      })
      expect(host.tracked.writes.filter(write => write.key === STATE_KEY)).toHaveLength(1)
      expect(getVisualComposition().paramsByScope?.desktop?.lyric_scale).toBeCloseTo(1.3)
      expect(getVisualComposition().params).toEqual({})
      expect(getVisualComposition().adjustments?.[adjustmentKey]).toEqual([
        {op: 'move', region: 'player.mode', after: 'player.transport'},
        {op: 'hide', region: 'player.accessory'}
      ])
      expect(getVisualIntents().devices.desktop?.['region:player.favorite']).toEqual({kind: 'host', ref: 'host/controls/queue'})
      expect(getVisualIntents().devices.desktop?.['region:player.queue']).toEqual({kind: 'host', ref: 'host/controls/favorite'})
      await act(async () => {
        await whenVisualSelectionSettled()
      })
      expect(getVisualSelection().byTarget['region:player.favorite']).toMatchObject({kind: 'host', hostControl: 'queue'})
      expect(getVisualSelection().byTarget['region:player.queue']).toMatchObject({kind: 'host', hostControl: 'favorite'})
      const persisted = JSON.parse(host.tracked.values.get(STATE_KEY) ?? '{}') as {composition?: {paramsByScope?: Record<string, Record<string, unknown>>}}
      expect(persisted.composition?.paramsByScope?.desktop?.lyric_scale).toBeCloseTo(1.3)
    } finally {
      host.stop()
    }
  })

  test('default and re-inherit stay draft-only and explicit builtin masks legacy values until cleared', async () => {
    const host = startHost()
    try {
      await settleHost()
      await setVisualPreference({scope: 'global', target: 'preset', choice: 'off'})
      await setVisualPreference({scope: 'global', target: 'region:player.favorite', choice: 'off'})
      await whenVisualSelectionSettled()
      setVisualComposition(normalizeVisualComposition({version: 1, params: {accent: '#legacy', lyric_scale: 1.3}, layouts: {}}))
      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.regions.some(region => region.id === 'player.accessory')).toBe(true))
      expect(result.current.lyricScale).toBeCloseTo(1.3)
      expect(getVisualSelection().byTarget['region:player.favorite']).toMatchObject({kind: 'off'})
      const writesBefore = host.tracked.writes.length

      act(() => result.current.useBuiltinDefault())
      expect(host.tracked.writes).toHaveLength(writesBefore)
      expect(result.current.draft.intents.devices.desktop?.preset).toEqual({kind: 'builtin'})
      expect(result.current.draft.composition.params).toEqual({accent: '#legacy', lyric_scale: 1.3})
      expect(result.current.lyricScale).toBe(1)
      await waitFor(() => expect(result.current.previewSnapshot?.byTarget['region:player.favorite']?.kind).toBe('builtin'))
      expect(getVisualSelection().byTarget['region:player.favorite']).toMatchObject({kind: 'off'})
      expect(host.tracked.writes).toHaveLength(writesBefore)

      act(() => result.current.inheritDevice())
      expect(host.tracked.writes).toHaveLength(writesBefore)
      expect(result.current.draft.intents.devices.desktop?.preset).toBeUndefined()
      expect(result.current.lyricScale).toBeCloseTo(1.3)
      await waitFor(() => expect(result.current.previewSnapshot?.byTarget['region:player.favorite']?.kind).toBe('off'))

      act(() => result.current.useBuiltinDefault())
      await waitFor(() => expect(result.current.previewSnapshot?.byTarget['region:player.favorite']?.kind).toBe('builtin'))
      const writesBeforeApply = host.tracked.writes.length

      await act(async () => {
        await result.current.applyDraft()
      })
      expect(host.tracked.writes).toHaveLength(writesBeforeApply + 1)
      expect(getVisualIntents().global['region:player.favorite']).toEqual({kind: 'off'})
      expect(getVisualIntents().global.preset).toEqual({kind: 'off'})
      expect(getVisualIntents().devices.desktop?.preset).toEqual({kind: 'builtin'})
      expect(getVisualComposition().params).toEqual({accent: '#legacy', lyric_scale: 1.3})
      await act(async () => {
        await whenVisualSelectionSettled()
      })
      expect(getVisualSelection().byTarget['region:player.favorite']).toMatchObject({kind: 'builtin'})
      expect(getVisualSelection().byTarget.preset).toMatchObject({kind: 'builtin', source: 'device'})
      expect(resolveVisualLyricScale(getVisualSelection(), getVisualComposition())).toBe(1)
    } finally {
      host.stop()
    }
  })

  test('cross-device preview is read-only and blocks draft edits and apply', async () => {
    const host = startHost()
    try {
      await settleHost()
      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.regions.some(region => region.id === 'player.accessory')).toBe(true))
      act(() => result.current.setPreviewDevice('phone'))
      expect(result.current.readOnlyPreview).toBe(true)
      const before = JSON.stringify({intents: result.current.draft.intents, composition: result.current.draft.composition})
      const writesBefore = host.tracked.writes.length
      act(() => {
        const editor = result.current
        editor.setBinding('region:player.favorite', 'host/controls/queue')
        editor.moveRegion('player.mode', 1)
        editor.removeRegion('player.accessory')
        editor.changeParam('accent', '#ff0000')
        editor.changeLyricScale(1.2)
        editor.selectPreset('__inherit')
        editor.useBuiltinDefault()
        editor.inheritDevice()
      })
      expect(JSON.stringify({intents: result.current.draft.intents, composition: result.current.draft.composition})).toBe(before)
      expect(result.current.lyricScale).toBe(1)
      await act(async () => {
        await result.current.applyDraft()
      })
      expect(host.tracked.writes).toHaveLength(writesBefore)
      expect(result.current.notice).toContain('只读')
      act(() => result.current.setPreviewDevice('desktop'))
      expect(result.current.readOnlyPreview).toBe(false)
      act(() => result.current.changeLyricScale(1.2))
      expect(result.current.draft.composition.paramsByScope?.desktop?.lyric_scale).toBeCloseTo(1.2)
      expect(result.current.lyricScale).toBeCloseTo(1.2)
      expect(host.tracked.writes).toHaveLength(writesBefore)
    } finally {
      host.stop()
    }
  })

  test('returning lyric scale to 100% clears this draft edit and keeps the editor clean', async () => {
    const host = startHost()
    try {
      await settleHost()
      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.regions.some(region => region.id === 'player.accessory')).toBe(true))
      expect(result.current.lyricScale).toBe(1)
      expect(result.current.diffs).toHaveLength(0)

      act(() => result.current.changeLyricScale(1.05))
      expect(result.current.draft.composition.paramsByScope?.desktop?.lyric_scale).toBeCloseTo(1.05)
      expect(result.current.diffs).toHaveLength(1)

      act(() => result.current.changeLyricScale(1))
      expect(result.current.draft.composition.paramsByScope?.desktop?.lyric_scale).toBeUndefined()
      expect(result.current.lyricScale).toBe(1)
      expect(result.current.diffs).toHaveLength(0)
      expect(host.tracked.writes).toHaveLength(0)
    } finally {
      host.stop()
    }
  })

  test('returning to 100% preserves an explicit device 100 override when the inherited value is not 100', async () => {
    const host = startHost()
    try {
      await settleHost()
      setVisualComposition(
        normalizeVisualComposition({
          version: 1,
          params: {lyric_scale: 1.2},
          layouts: {},
          paramsByScope: {desktop: {lyric_scale: 1}}
        })
      )
      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.regions.some(region => region.id === 'player.accessory')).toBe(true))
      expect(result.current.lyricScale).toBe(1)
      expect(result.current.draft.composition.paramsByScope?.desktop?.lyric_scale).toBe(1)

      act(() => result.current.changeLyricScale(1.05))
      act(() => result.current.changeLyricScale(1))
      expect(result.current.draft.composition.paramsByScope?.desktop?.lyric_scale).toBe(1)
      expect(result.current.draft.composition.params.lyric_scale).toBeCloseTo(1.2)
      expect(result.current.lyricScale).toBe(1)
      expect(result.current.diffs).toHaveLength(0)
    } finally {
      host.stop()
    }
  })

  test('choosing 100% over a non-100 inherited value writes an explicit device override', async () => {
    const host = startHost()
    try {
      await settleHost()
      setVisualComposition(normalizeVisualComposition({version: 1, params: {lyric_scale: 1.2}, layouts: {}}))
      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.regions.some(region => region.id === 'player.accessory')).toBe(true))
      expect(result.current.lyricScale).toBeCloseTo(1.2)

      act(() => result.current.changeLyricScale(1))
      expect(result.current.draft.composition.paramsByScope?.desktop?.lyric_scale).toBe(1)
      expect(result.current.lyricScale).toBe(1)
      expect(result.current.diffs).toHaveLength(1)
    } finally {
      host.stop()
    }
  })

  test('import edits invalidate prepared and pending results, including late files', async () => {
    const host = startHost()
    try {
      await settleHost()
      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.regions.some(region => region.id === 'player.accessory')).toBe(true))
      const payload = JSON.stringify({
        kind: 'bilimusic.composition',
        schema: 1,
        intents: {version: 1, regions: {}, devices: {desktop: {'region:player.favorite': 'host/controls/queue'}}, global: {}},
        composition: {version: 1, params: {}, layouts: {}, paramsByScope: {desktop: {accent: '#556677'}}}
      })
      const writesBefore = host.tracked.writes.length

      act(() => result.current.importFlow.setText(payload))
      await act(async () => {
        await result.current.importFlow.parse()
      })
      expect(result.current.importFlow.candidate).toBeDefined()
      act(() => result.current.importFlow.setText('{invalid'))
      await act(async () => {
        await result.current.importFlow.confirm()
      })
      expect(host.tracked.writes).toHaveLength(writesBefore)
      expect(result.current.importFlow.candidate).toBeUndefined()
      await act(async () => {
        result.current.importFlow.setText(payload)
        const pending = result.current.importFlow.parse()
        result.current.importFlow.setText('new')
        await pending
      })
      expect(result.current.importFlow.candidate).toBeUndefined()
      expect(result.current.importFlow.busy).toBe(false)
      const file = new File([], 'layout.json')
      file.text = async () => payload
      await act(async () => {
        const pending = result.current.importFlow.handleFile(file)
        result.current.importFlow.setText('newer')
        await pending
      })
      expect(result.current.importFlow.text).toBe('newer')
      await act(async () => {
        const pending = result.current.importFlow.handleFile(file)
        result.current.importFlow.close()
        await pending
      })
      expect(result.current.importFlow.text).toBe('')
    } finally {
      host.stop()
    }
  })

  test('import confirmation keeps read-only, target and session guards before commit', async () => {
    const host = startHost()
    try {
      await settleHost()
      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.regions.some(region => region.id === 'player.accessory')).toBe(true))
      const payload = JSON.stringify({
        kind: 'bilimusic.composition',
        schema: 1,
        intents: {version: 1, regions: {}, devices: {desktop: {'region:player.favorite': 'host/controls/queue'}}, global: {}},
        composition: {version: 1, params: {}, layouts: {}, paramsByScope: {desktop: {accent: '#556677'}}}
      })
      const writesBefore = host.tracked.writes.length

      act(() => {
        result.current.setPreviewDevice('phone')
        result.current.importFlow.setOpen(true)
        result.current.importFlow.setText(payload)
      })
      expect(result.current.readOnlyPreview).toBe(true)
      expect(result.current.importFlow.readOnly).toBe(true)
      await act(async () => {
        await result.current.importFlow.parse()
      })
      expect(result.current.importFlow.candidate?.diffs.length).toBeGreaterThan(0)
      expect(result.current.importFlow.candidate?.target.device).toBe('phone')
      expect(host.tracked.writes).toHaveLength(writesBefore)
      await act(async () => {
        await result.current.importFlow.confirm()
      })
      expect(result.current.importFlow.error).toContain('只读')
      expect(host.tracked.writes).toHaveLength(writesBefore)
      expect(result.current.importFlow.candidate?.diffs.length).toBeGreaterThan(0)

      act(() => result.current.importFlow.close())
      act(() => {
        result.current.setPreviewDevice('desktop')
        result.current.importFlow.setOpen(true)
        result.current.importFlow.setText(payload)
      })
      await act(async () => {
        await result.current.importFlow.parse()
      })
      expect(result.current.importFlow.candidate?.target).toEqual({device: 'desktop', window: 'main', platform: 'macos'})

      act(() => result.current.setPreviewDevice('floating'))
      await act(async () => {
        await result.current.importFlow.confirm()
      })
      expect(result.current.importFlow.error).toContain('当前设备或窗口已变化')
      expect(result.current.importFlow.candidate).toBeUndefined()
      expect(host.tracked.writes).toHaveLength(writesBefore)

      act(() => {
        result.current.setPreviewDevice('desktop')
        result.current.importFlow.setOpen(true)
        result.current.importFlow.setText(payload)
      })
      await act(async () => {
        await result.current.importFlow.parse()
      })
      expect(result.current.importFlow.candidate?.diffs.length).toBeGreaterThan(0)
      act(() => {
        setVisualComposition(normalizeVisualComposition({version: 1, params: {accent: '#000000'}, layouts: {}}))
      })
      const writesBeforeStale = host.tracked.writes.length
      await act(async () => {
        await result.current.importFlow.confirm()
      })
      expect(result.current.importFlow.error).toContain('导入失败')
      expect(result.current.importFlow.candidate).toBeUndefined()
      expect(host.tracked.writes).toHaveLength(writesBeforeStale)
    } finally {
      host.stop()
    }
  })
})
