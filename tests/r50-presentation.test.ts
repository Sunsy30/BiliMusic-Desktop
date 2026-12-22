// @vitest-environment jsdom
import {readFile} from 'node:fs/promises'
import {describe, expect, test} from 'vitest'
import {
  clearVisualOptionParam,
  createVisualPresenter,
  getVisualComposition,
  getVisualSelection,
  installVisualHost,
  invalidateVisualSession,
  normalizeVisualComposition,
  refreshVisualExtensions,
  setVisualComposition,
  setVisualPreference,
  whenVisualSelectionSettled,
  withVisualOptionParam,
  type VisualDocumentInput,
  type VisualExtension,
  type VisualSelectionSnapshot
} from '../src/features/visual/index'
import {syncCompiledParamResolutions} from '../src/features/visual/compiler'
import {buildHostStageRequest, buildWindowStage, validateWindowStagePayload} from '../src/features/lyrics/pluginWindowStage'

type ParityCase = {id: string; manifest: Record<string, unknown>; files: Record<string, Record<string, unknown> | string>}
type Fixture = {cases: ParityCase[]}

const fixture = JSON.parse(await readFile(`${process.cwd()}/tests/fixtures/m13-parity.json`, 'utf8')) as Fixture
const positive = fixture.cases.find(item => item.id === 'options-valid-and-basic-all-types')!
const manifest = structuredClone(positive.manifest) as Record<string, unknown>
const sourceDocuments = new Map<string, VisualDocumentInput>()
for (const category of ['layouts', 'widgets', 'effects', 'presets'] as const) {
  for (const entry of (manifest.contributes as Record<string, {id: string}[]>)[category] ?? []) {
    const document = structuredClone(positive.files[`${category}/${entry.id}.json`] as Record<string, unknown>)
    if (category === 'effects') document.nodes = [{id: 'glow_node', op: 'param', name: 'glow'}]
    if (category === 'layouts') {
      const root = document.root as {children: Record<string, unknown>[]}
      for (const child of root.children) {
        if (child.type === 'region' && child.id === 'player.effect') {
          child.id = 'player.lyrics'
          child.accept = 'text.line'
        }
      }
    }
    if (category === 'presets') {
      const bindings = document.bindings as Record<string, string>
      delete bindings['player.effect']
      bindings['player.lyrics'] = 'parity.options/effects/glow'
      const options = document.options as {id: string; bindings: Record<string, unknown>[]}[]
      for (const option of options) for (const binding of option.bindings) if (binding.instancePath === 'root/player.effect') binding.instancePath = 'root/player.lyrics'
    }
    sourceDocuments.set(`${String(manifest.id)}/${category}/${entry.id}`, {digest: `${category}-${entry.id}`, document})
  }
}
const extensions: VisualExtension[] = [{manifest: manifest as never, grants: [], digest: 'parity-options-digest'}]

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    values,
    storage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, String(value)),
      removeItem: (key: string) => void values.delete(key)
    }
  }
}

function fakeTarget() {
  const values = new Map<string, string>()
  return {
    values,
    style: {
      getPropertyValue: (name: string) => values.get(name) ?? '',
      getPropertyPriority: () => '',
      setProperty: (name: string, value: string | number) => values.set(name, String(value)),
      removeProperty: (name: string) => {
        const previous = values.get(name) ?? ''
        values.delete(name)
        return previous
      }
    }
  }
}

function startHost() {
  const tracked = memoryStorage()
  const stopHost = installVisualHost({
    storage: tracked.storage,
    loadDocument: async request => {
      const found = sourceDocuments.get(`${request.pluginId}/${request.category}/${request.id}`)
      if (!found) throw Object.assign(new Error('not found'), {code: 'not_found'})
      return {digest: request.digest, document: structuredClone(found.document)}
    }
  })
  return {
    tracked,
    stop: () => {
      stopHost()
    }
  }
}

function optionDeclaration(snapshot: VisualSelectionSnapshot, id: string) {
  const option = snapshot.preset?.options?.find(item => item.id === id)
  if (!option) throw new Error(`missing option ${id}`)
  return option
}

describe('R50 presenter effect updates', () => {
  test('composition option changes update effect parameters in place without recompiling or replacing the executor', async () => {
    const host = startHost()
    const presenter = createVisualPresenter({mode: 'base'})
    try {
      await refreshVisualExtensions(extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await setVisualPreference({scope: 'global', target: 'preset', choice: 'parity.options/presets/player'})
      await whenVisualSelectionSettled()
      const target = fakeTarget()
      const mount = presenter.mount({target: 'region:player.lyrics', role: 'player.surface', targets: {'self.content': target as never}})
      expect(getVisualSelection().preset?.reference).toBe('parity.options/presets/player')
      expect(mount.status.kind).toBe('active')
      const executor = mount.executor
      expect(executor).toBeTruthy()
      expect(mount.compiled?.kind).toBe('effect')
      expect(mount.compiled?.params.get('glow')?.resolved).toBeCloseTo(0.5, 5)
      expect(executor!.seek(0, {inputs: {'player.progress': 0}}).nodes.glow_node).toBeCloseTo(0.5, 5)
      const compiledBefore = mount.compiled
      const compileCountBefore = presenter.stats().compileCount
      const currentSnapshot = presenter.snapshot
      expect(currentSnapshot.preset?.options).toBeDefined()

      const glow = optionDeclaration(currentSnapshot, 'glow')
      const composition = withVisualOptionParam(getVisualComposition(), 'glow', 0.8, {compositionRef: currentSnapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: glow})
      setVisualComposition(composition)
      // A composition-only update keeps the same mount, compiled object,
      // executor and presenter revision; only the parameter resolution changes.
      expect(presenter.snapshot.revision).toBe(currentSnapshot.revision)
      expect(mount.compiled).toBe(compiledBefore)
      expect(mount.executor).toBe(executor)
      expect(presenter.stats().compileCount).toBe(compileCountBefore)
      expect(mount.compiled?.params.get('glow')?.resolved).toBeCloseTo(0.8, 5)
      expect(executor!.seek(0, {inputs: {'player.progress': 0}}).nodes.glow_node).toBeCloseTo(0.8, 5)
      expect(executor!.stats().released).toBe(false)
    } finally {
      presenter.destroy()
      host.stop()
    }
  })

  test('session invalidation releases the active executor and window stage carries resolved params', async () => {
    const host = startHost()
    const presenter = createVisualPresenter({mode: 'base'})
    try {
      await refreshVisualExtensions(extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await setVisualPreference({scope: 'global', target: 'preset', choice: 'parity.options/presets/player'})
      await whenVisualSelectionSettled()
      const target = fakeTarget()
      const mount = presenter.mount({target: 'region:player.lyrics', role: 'player.surface', targets: {'self.content': target as never}})
      expect(mount.status.kind).toBe('active')
      const executor = mount.executor
      const snapshot = getVisualSelection()
      const glow = optionDeclaration(snapshot, 'glow')
      const composition = withVisualOptionParam(normalizeVisualComposition({version: 1, params: {}, layouts: {}}), 'glow', 0.75, {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: glow})
      setVisualComposition(composition)
      expect(mount.compiled?.params.get('glow')?.resolved).toBeCloseTo(0.75, 5)

      const stageRequest = buildHostStageRequest(getVisualSelection(), getVisualComposition())
      expect(stageRequest.params?.glow).toBeCloseTo(0.75, 5)
      const effectEntry = getVisualSelection().entries.find(entry => entry.target === 'region:player.lyrics')!
      const stagePayload = validateWindowStagePayload(
        JSON.parse(
          JSON.stringify({
            ...stageRequest,
            entries: [{...effectEntry, route: undefined}],
            extensions: [{manifest: manifest as never, grants: [], digest: extensions[0].digest}],
            resolvedParams: {'region:player.lyrics': {glow: 0.9}}
          })
        )
      )
      expect(stagePayload).not.toBeNull()
      const stage = buildWindowStage(stagePayload)
      expect(stage).not.toBeNull()
      const windowPresenter = createVisualPresenter({snapshot: stage!.snapshot, mode: 'base', extensionResolver: () => extensions[0]})
      try {
        const windowMount = windowPresenter.mount({target: 'region:player.lyrics', role: 'player.surface', targets: {'self.content': target as never}})
        expect(windowMount.status.kind).toBe('active')
        expect(windowMount.compiled?.params.get('glow')?.resolved).toBeCloseTo(0.9, 5)
        expect(windowMount.executor!.seek(0, {inputs: {'player.progress': 0}}).nodes.glow_node).toBeCloseTo(0.9, 5)
      } finally {
        windowPresenter.destroy()
      }

      // Revocation / account invalidation removes the active effect, releases
      // the executor and restores the target without touching other state.
      invalidateVisualSession('account_changed')
      expect(mount.status.kind).toBe('fallback')
      if (mount.status.kind === 'fallback') expect(mount.status.reason).toBe('not_selected')
      expect(mount.executor).toBeUndefined()
      expect(executor!.released || !executor).toBe(true)
      expect(presenter.stats().scheduler.subscribers).toBe(0)
    } finally {
      presenter.destroy()
      host.stop()
    }
  })

  test('composition changes before a delayed mount update precompiled effects without recompiling', async () => {
    const host = startHost()
    try {
      await refreshVisualExtensions(extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await setVisualPreference({scope: 'global', target: 'preset', choice: 'parity.options/presets/player'})
      await whenVisualSelectionSettled()
      const presenter = createVisualPresenter({mode: 'base'})
      try {
        const snapshot = presenter.snapshot
        const glow = optionDeclaration(snapshot, 'glow')
        const compileCountBefore = presenter.stats().compileCount
        expect(presenter.getMounts()).toHaveLength(0)
        setVisualComposition(withVisualOptionParam(normalizeVisualComposition({version: 1, params: {}, layouts: {}}), 'glow', 0.8, {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: glow}))
        expect(presenter.stats().compileCount).toBe(compileCountBefore)
        const target = fakeTarget()
        const mount = presenter.mount({target: 'region:player.lyrics', role: 'player.surface', targets: {'self.content': target as never}})
        expect(mount.status.kind).toBe('active')
        expect(presenter.stats().compileCount).toBe(compileCountBefore)
        expect(mount.compiled?.kind).toBe('effect')
        expect(mount.compiled?.params.get('glow')?.resolved).toBeCloseTo(0.8, 5)
        expect(mount.executor!.seek(0, {inputs: {'player.progress': 0}}).nodes.glow_node).toBeCloseTo(0.8, 5)
      } finally {
        presenter.destroy()
      }
    } finally {
      host.stop()
    }
  })

  test('clearing an option override and missing parameter values restore effect defaults in place', async () => {
    const host = startHost()
    try {
      await refreshVisualExtensions(extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await setVisualPreference({scope: 'global', target: 'preset', choice: 'parity.options/presets/player'})
      await whenVisualSelectionSettled()
      const presenter = createVisualPresenter({mode: 'base'})
      try {
        const snapshot = presenter.snapshot
        const glow = optionDeclaration(snapshot, 'glow')
        const overridden = withVisualOptionParam(normalizeVisualComposition({version: 1, params: {}, layouts: {}}), 'glow', 0.8, {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: glow})
        setVisualComposition(overridden)
        const target = fakeTarget()
        const mount = presenter.mount({target: 'region:player.lyrics', role: 'player.surface', targets: {'self.content': target as never}})
        expect(mount.status.kind).toBe('active')
        const compiled = mount.compiled
        const executor = mount.executor
        expect(compiled?.params.get('glow')?.resolved).toBeCloseTo(0.8, 5)
        const cleared = clearVisualOptionParam(overridden, 'glow', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: glow})
        setVisualComposition(cleared)
        expect(mount.compiled).toBe(compiled)
        expect(mount.executor).toBe(executor)
        expect(compiled?.params.get('glow')?.resolved).toBeCloseTo(0.5, 5)
        expect(executor!.seek(0, {inputs: {'player.progress': 0}}).nodes.glow_node).toBeCloseTo(0.5, 5)
        setVisualComposition(overridden)
        expect(compiled?.params.get('glow')?.resolved).toBeCloseTo(0.8, 5)
        syncCompiledParamResolutions(compiled!, {})
        expect(compiled?.params.get('glow')?.resolved).toBeCloseTo(0.5, 5)
        expect(executor!.seek(0, {inputs: {'player.progress': 0}}).nodes.glow_node).toBeCloseTo(0.5, 5)
      } finally {
        presenter.destroy()
      }
    } finally {
      host.stop()
    }
  })

  test('fixed snapshot previews do not read or subscribe to formal composition state', async () => {
    const host = startHost()
    try {
      await refreshVisualExtensions(extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await setVisualPreference({scope: 'global', target: 'preset', choice: 'parity.options/presets/player'})
      await whenVisualSelectionSettled()
      const selection = getVisualSelection()
      const effectEntry = selection.entries.find(entry => entry.target === 'region:player.lyrics')!
      const stageRequest = buildHostStageRequest(selection, normalizeVisualComposition({version: 1, params: {}, layouts: {}}))
      const stagePayload = validateWindowStagePayload(
        JSON.parse(
          JSON.stringify({
            ...stageRequest,
            params: {glow: 0.2},
            resolvedParams: undefined,
            entries: [{...effectEntry, route: undefined}],
            extensions: [{manifest: manifest as never, grants: [], digest: extensions[0].digest}]
          })
        )
      )
      expect(stagePayload).not.toBeNull()
      const stage = buildWindowStage(stagePayload)
      expect(stage).not.toBeNull()
      setVisualComposition(normalizeVisualComposition({version: 1, params: {glow: 0.8}, layouts: {}}))
      const presenter = createVisualPresenter({snapshot: stage!.snapshot, mode: 'base', extensionResolver: () => extensions[0]})
      try {
        const target = fakeTarget()
        const mount = presenter.mount({target: 'region:player.lyrics', role: 'player.surface', targets: {'self.content': target as never}})
        expect(mount.status.kind).toBe('active')
        expect(mount.compiled?.params.get('glow')?.resolved).toBeCloseTo(0.2, 5)
        expect(mount.executor!.seek(0, {inputs: {'player.progress': 0}}).nodes.glow_node).toBeCloseTo(0.2, 5)
        setVisualComposition(normalizeVisualComposition({version: 1, params: {glow: 0.5}, layouts: {}}))
        expect(mount.compiled?.params.get('glow')?.resolved).toBeCloseTo(0.2, 5)
        expect(mount.executor!.seek(0, {inputs: {'player.progress': 0}}).nodes.glow_node).toBeCloseTo(0.2, 5)
      } finally {
        presenter.destroy()
      }
    } finally {
      host.stop()
    }
  })
})
