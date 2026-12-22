// @vitest-environment jsdom
import {act, cleanup, fireEvent, render, renderHook, waitFor} from '@testing-library/react'
import {afterEach, describe, expect, test} from 'vitest'
import {CompositionAdvancedPanel} from '../src/features/settings/CompositionEditorPanels'
import {useCompositionEditor} from '../src/features/settings/useCompositionEditor'
import {
  collectVisualParamInstances,
  getVisualComposition,
  getVisualIntents,
  getVisualSelection,
  installVisualComposition,
  installVisualHost,
  normalizeVisualComposition,
  normalizeVisualIntents,
  refreshVisualExtensions,
  resolveVisualInstanceParam,
  setVisualComposition,
  setVisualPreference,
  visualInstanceParamEntryKey,
  whenVisualSelectionSettled,
  withScopedDraftInstanceParam,
  type VisualExtension,
  type VisualInstanceParamIdentity
} from '../src/features/visual'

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

function dialWidget(defaultValue: string) {
  return {
    schema: 1,
    accessibleName: '旋钮',
    surfaces: ['player'],
    capabilities: ['visual.widgets', 'visual.layout'],
    platforms: [...ALL_PLATFORMS],
    params: [
      {id: 'accent', type: 'color', default: defaultValue, label: '主色'},
      {id: 'level', type: 'number', min: 0, max: 10, step: 1, default: 5, label: '强度'}
    ],
    root: {type: 'stack', children: [{type: 'component', ref: 'host/controls/seek'}]}
  }
}

function editorWorld() {
  const alphaLayout = {
    schema: 1,
    surface: 'player',
    platforms: [...ALL_PLATFORMS],
    capabilities: ['visual.layout'],
    root: {
      type: 'column',
      id: 'root',
      children: [
        {type: 'region', id: 'player.accessory', accept: 'widget', optional: true},
        {type: 'region', id: 'lyrics.accessory', accept: 'widget', optional: true},
        {type: 'region', id: 'player.top', accept: 'widget', optional: true}
      ]
    }
  }
  const alphaPreset = {
    schema: 1,
    layout: 'alpha.pkg/layouts/player',
    bindings: {'player.accessory': 'alpha.pkg/widgets/dial', 'lyrics.accessory': 'alpha.pkg/widgets/dial'},
    params: {accent: '#123456'},
    capabilities: ['visual.presets'],
    platforms: [...ALL_PLATFORMS]
  }
  const alphaPresetB = {
    ...alphaPreset,
    params: {level: 7}
  }
  const alphaPresetC = {
    ...alphaPreset,
    bindings: {'player.accessory': 'alpha.pkg/widgets/dial'},
    params: {}
  }
  const alphaPresetD = {
    ...alphaPreset,
    bindings: {'lyrics.accessory': 'alpha.pkg/widgets/dial'},
    params: {}
  }
  const extensions: VisualExtension[] = [
    {
      manifest: {
        id: 'alpha.pkg',
        version: '1.0.0',
        hostApiVersion: 2,
        platforms: [...ALL_PLATFORMS],
        permissions: [],
        contributes: {
          layouts: [{id: 'player', title: 'Alpha 播放页', entry: 'layouts/player.json'}],
          widgets: [{id: 'dial', title: 'Alpha 旋钮', entry: 'widgets/dial.json'}],
          presets: [
            {id: 'a', title: 'Alpha A', entry: 'presets/a.json'},
            {id: 'b', title: 'Alpha B', entry: 'presets/b.json'},
            {id: 'c', title: 'Alpha C', entry: 'presets/c.json'},
            {id: 'd', title: 'Alpha D', entry: 'presets/d.json'}
          ]
        }
      },
      grants: [],
      digest: 'alpha-digest'
    },
    {
      manifest: {
        id: 'beta.pkg',
        version: '1.0.0',
        hostApiVersion: 2,
        platforms: [...ALL_PLATFORMS],
        permissions: [],
        contributes: {
          widgets: [{id: 'dial2', title: 'Beta 旋钮', entry: 'widgets/dial2.json'}]
        }
      },
      grants: [],
      digest: 'beta-digest'
    }
  ]
  const documents = new Map<string, unknown>([
    ['alpha.pkg/layouts/player', alphaLayout],
    ['alpha.pkg/widgets/dial', dialWidget('#000000')],
    ['alpha.pkg/presets/a', alphaPreset],
    ['alpha.pkg/presets/b', alphaPresetB],
    ['alpha.pkg/presets/c', alphaPresetC],
    ['alpha.pkg/presets/d', alphaPresetD],
    ['beta.pkg/widgets/dial2', dialWidget('#222222')]
  ])
  return {extensions, documents}
}

function startHost() {
  const tracked = memoryStorage()
  const {extensions, documents} = editorWorld()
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

afterEach(() => {
  cleanup()
})

describe('R48 editor enumeration and save chain', () => {
  test('enumerates same-name parameters per contribution instance and saves scoped overrides through the real editor pipeline', async () => {
    const host = startHost()
    try {
      await refreshVisualExtensions(host.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await whenVisualSelectionSettled()
      await setVisualPreference({scope: 'global', target: 'preset', choice: 'alpha.pkg/presets/a'})
      await setVisualPreference({scope: 'global', target: 'region:player.top', choice: 'beta.pkg/widgets/dial2'})
      await whenVisualSelectionSettled()
      const {result} = renderHook(() => useCompositionEditor())
      await waitFor(() => expect(result.current.declaredParams.filter(param => param.id === 'accent')).toHaveLength(3))
      const accents = result.current.declaredParams.filter(param => param.id === 'accent')
      expect(new Set(accents.map(param => param.instanceId)).size).toBe(3)
      expect(new Set(accents.map(param => param.inputId)).size).toBe(3)
      expect(accents.map(param => `${param.contributionRef}:${param.instancePath}`).sort()).toEqual(['alpha.pkg/widgets/dial:root/lyrics.accessory', 'alpha.pkg/widgets/dial:root/player.accessory', 'beta.pkg/widgets/dial2:root/player.top'])
      expect(accents.every(param => param.stable && param.ambiguous === false)).toBe(true)

      const target = accents.find(param => param.contributionRef === 'alpha.pkg/widgets/dial' && param.instancePath === 'root/player.accessory')!
      const identity: VisualInstanceParamIdentity = {
        compositionRef: target.compositionRef!,
        target: target.target!,
        instancePath: target.instancePath!,
        contributionRef: target.contributionRef!,
        param: 'accent'
      }
      const entryKey = visualInstanceParamEntryKey(identity)!
      const writesBefore = host.tracked.writes.length

      act(() => {
        result.current.changeDraft(withScopedDraftInstanceParam(result.current.draft, identity, '#eeeeee', {scope: 'device', device: 'desktop', platform: 'macos'}))
      })
      expect(result.current.draft.composition.instanceParams?.desktop?.[entryKey]?.accent).toBe('#eeeeee')
      expect(result.current.draft.composition.params).toEqual({})
      expect(result.current.diffs).toEqual([expect.objectContaining({kind: 'instance-params', param: 'accent', scope: 'desktop'})])
      expect(host.tracked.writes).toHaveLength(writesBefore)

      await act(async () => {
        await result.current.applyDraft()
      })
      await act(async () => {
        await whenVisualSelectionSettled()
      })
      expect(getVisualComposition().instanceParams?.desktop?.[entryKey]?.accent).toBe('#eeeeee')
      expect(getVisualComposition().params).toEqual({})
      const persisted = JSON.parse(host.tracked.values.get(STATE_KEY) ?? '{}') as {composition?: {instanceParams?: Record<string, Record<string, Record<string, unknown>>>}}
      expect(persisted.composition?.instanceParams?.desktop?.[entryKey]?.accent).toBe('#eeeeee')
      expect(getVisualIntents()).toEqual(
        normalizeVisualIntents({
          version: 1,
          regions: {},
          devices: {},
          global: {
            preset: {kind: 'plugin', ref: 'alpha.pkg/presets/a'},
            'region:player.top': {kind: 'plugin', ref: 'beta.pkg/widgets/dial2'}
          }
        })
      )

      // Re-inherit clears only the current device layer in draft and preserves other layers until applied.
      act(() => result.current.inheritDevice())
      expect(result.current.draft.composition.instanceParams?.desktop).toBeUndefined()
      expect(result.current.diffs.some(item => item.kind === 'instance-params')).toBe(true)
      expect(getVisualComposition().instanceParams?.desktop?.[entryKey]?.accent).toBe('#eeeeee')
    } finally {
      host.stop()
    }
  })

  test('real parameter panel interactions edit one same-name instance and reset only that instance', async () => {
    const host = startHost()
    let editor: ReturnType<typeof useCompositionEditor> | undefined
    function Harness() {
      editor = useCompositionEditor()
      return (
        <CompositionAdvancedPanel
          previewDevice={editor.previewDevice}
          onPreviewDeviceChange={editor.setPreviewDevice}
          deviceOptions={[{value: 'desktop', label: '桌面'}]}
          readOnlyPreview={editor.readOnlyPreview}
          scope={editor.scope}
          onScopeChange={value => editor?.setScope(value === 'global' ? 'global' : 'device')}
          scopeOptions={[
            {value: 'device', label: '当前设备'},
            {value: 'global', label: '全局'}
          ]}
          params={editor.declaredParams}
          values={editor.paramValues}
          overridden={editor.paramOverrides}
          onChangeParam={editor.changeParam}
          diffs={editor.diffs}
          locked={false}
          onResetDefaults={editor.resetDefaults}
          onInheritDevice={editor.inheritDevice}
        />
      )
    }
    try {
      await refreshVisualExtensions(host.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await whenVisualSelectionSettled()
      await setVisualPreference({scope: 'global', target: 'preset', choice: 'alpha.pkg/presets/a'})
      await setVisualPreference({scope: 'global', target: 'region:player.top', choice: 'beta.pkg/widgets/dial2'})
      await whenVisualSelectionSettled()
      const view = render(<Harness />)
      await waitFor(() => expect(editor?.declaredParams.filter(param => param.id === 'level')).toHaveLength(3))
      const levelBlocks = () => [...view.container.querySelectorAll<HTMLElement>('.composition-param')].filter(block => block.querySelector('.composition-param-label label')?.textContent === '强度')
      await waitFor(() => expect(levelBlocks()).toHaveLength(3))
      expect(levelBlocks().map(block => block.querySelector<HTMLInputElement>('input[type="range"]')?.value)).toEqual(['5', '5', '5'])
      expect(levelBlocks().every(block => block.querySelector('[aria-label="重置参数 强度"]') === null)).toBe(true)

      const first = levelBlocks()[0]!.querySelector<HTMLInputElement>('input[type="range"]')!
      const second = levelBlocks()[1]!.querySelector<HTMLInputElement>('input[type="range"]')!
      fireEvent.change(first, {target: {value: '8'}})
      fireEvent.change(second, {target: {value: '3'}})
      await waitFor(() => expect(levelBlocks().map(block => block.querySelector<HTMLInputElement>('input[type="range"]')?.value)).toEqual(['8', '3', '5']))
      expect(levelBlocks().map(block => block.querySelector('[aria-label="重置参数 强度"]') !== null)).toEqual([true, true, false])
      expect(editor?.draft.composition.params).toEqual({})
      expect(
        Object.values(editor?.draft.composition.instanceParams?.desktop ?? {})
          .map(entry => entry.level)
          .sort()
      ).toEqual([3, 8])

      fireEvent.click(levelBlocks()[0]!.querySelector<HTMLButtonElement>('[aria-label="重置参数 强度"]')!)
      await waitFor(() => expect(levelBlocks().map(block => block.querySelector<HTMLInputElement>('input[type="range"]')?.value)).toEqual(['5', '3', '5']))
      expect(levelBlocks().map(block => block.querySelector('[aria-label="重置参数 强度"]') !== null)).toEqual([false, true, false])
      expect(Object.values(editor?.draft.composition.instanceParams?.desktop ?? {}).map(entry => entry.level)).toEqual([3])
      expect(editor?.draft.composition.params).toEqual({})

      await act(async () => {
        await editor?.applyDraft()
      })
      await act(async () => {
        await whenVisualSelectionSettled()
      })
      expect(Object.values(getVisualComposition().instanceParams?.desktop ?? {}).map(entry => entry.level)).toEqual([3])
      expect(getVisualComposition().params).toEqual({})
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('persisted preference switching locks legacy ownership before A switches to B and returns intact to A', async () => {
    const host = startHost()
    try {
      await refreshVisualExtensions(host.extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await whenVisualSelectionSettled()
      await setVisualPreference({scope: 'global', target: 'preset', choice: 'alpha.pkg/presets/c'})
      await whenVisualSelectionSettled()
      const snapshotA = getVisualSelection()
      const instanceA = collectVisualParamInstances(snapshotA).find(instance => instance.compositionRef === 'alpha.pkg/presets/c' && instance.contributionRef === 'alpha.pkg/widgets/dial' && instance.params.some(param => param.id === 'accent'))
      if (!instanceA?.key) throw new Error('missing alpha instance A')
      setVisualComposition(normalizeVisualComposition({version: 1, params: {accent: '#old-a'}, layouts: {}}))
      const writesBefore = host.tracked.writes.length

      await setVisualPreference({scope: 'global', target: 'preset', choice: 'alpha.pkg/presets/d'})
      await whenVisualSelectionSettled()
      expect(host.tracked.writes.length).toBe(writesBefore + 1)
      expect(getVisualComposition().legacyParamOwners).toEqual({global: {accent: instanceA.key}})
      expect(getVisualComposition().params).toEqual({accent: '#old-a'})
      const snapshotB = getVisualSelection()
      const instanceB = collectVisualParamInstances(snapshotB).find(instance => instance.compositionRef === 'alpha.pkg/presets/d' && instance.contributionRef === 'alpha.pkg/widgets/dial' && instance.params.some(param => param.id === 'accent'))
      if (!instanceB?.compositionRef || !instanceB.target || !instanceB.instancePath || !instanceB.contributionRef) throw new Error('missing alpha instance B')
      expect(
        resolveVisualInstanceParam(snapshotB, getVisualComposition(), {
          compositionRef: instanceB.compositionRef,
          target: instanceB.target,
          instancePath: instanceB.instancePath,
          contributionRef: instanceB.contributionRef,
          param: 'accent'
        })
      ).toMatchObject({value: '#000000', source: 'default', legacyAttribution: 'unmatched'})

      await setVisualPreference({scope: 'global', target: 'preset', choice: 'alpha.pkg/presets/c'})
      await whenVisualSelectionSettled()
      expect(
        resolveVisualInstanceParam(getVisualSelection(), getVisualComposition(), {
          compositionRef: instanceA.compositionRef,
          target: instanceA.target,
          instancePath: instanceA.instancePath!,
          contributionRef: instanceA.contributionRef,
          param: 'accent'
        })
      ).toMatchObject({value: '#old-a', source: 'legacy', legacyAttribution: 'unique'})
    } finally {
      host.stop()
    }
  })
})
