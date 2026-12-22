import {readFile} from 'node:fs/promises'
import {describe, expect, test} from 'vitest'
import {
  VISUAL_OPTION_PARAM_MAX_ENTRIES,
  applyVisualOptionRegionsToLayout,
  clearScopedDraftOptionParam,
  clearVisualOptionParam,
  collectVisualParamInstances,
  getVisualInstanceParam,
  getVisualOptionParam,
  getScopedDraftOptionParam,
  normalizeVisualComposition,
  normalizeVisualOptionParams,
  resolveEffectiveVisualParams,
  resolveVisualEffectiveAppearance,
  resolveVisualSelection,
  restoreVisualScopeDraft,
  visualCompositionDraft,
  visualCompositionState,
  visualInstanceParamScopeKey,
  visualResolvedInstanceParams,
  visualStyleOverridesForLayout,
  withScopedDraftOptionParam,
  withVisualInstanceParam,
  withVisualOptionParam,
  type VisualComposition,
  type VisualDocumentInput,
  type VisualExtension,
  type VisualSelectionSnapshot
} from '../src/features/visual/index'
import {emptyVisualIntents, normalizeVisualIntents} from '../src/features/visual/rules'
import {normalizeVisualLayoutTree} from '../src/features/visual/layout'

type ParityCase = {
  manifest: Record<string, unknown>
  files: Record<string, Record<string, unknown> | string>
}
type Fixture = {cases: ParityCase[]}

const fixture = JSON.parse(await readFile(new URL('./fixtures/m13-parity.json', import.meta.url), 'utf8')) as Fixture
const positive = fixture.cases.find(item => (item as unknown as {id: string}).id === 'options-valid-and-basic-all-types') as ParityCase & {id: string}
const manifest = structuredClone(positive.manifest) as Record<string, unknown>
const layoutDocument = structuredClone(positive.files['layouts/player.json']) as Record<string, unknown>
const presetDocument = structuredClone(positive.files['presets/player.json']) as Record<string, unknown>

function fixtureDocument(path: string, overrides: {preset?: Record<string, unknown>; layout?: Record<string, unknown>}): Record<string, unknown> | string {
  if (path === 'presets/player.json') return overrides.preset ?? presetDocument
  if (path === 'layouts/player.json') return overrides.layout ?? layoutDocument
  return positive.files[path]
}

function alternateDocument(path: string): Record<string, unknown> | string {
  if (path === 'presets/player.json') return presetDocument
  if (path === 'presets/alternate.json') return {...presetDocument, params: {accent: '#222222'}}
  if (path === 'layouts/player.json') return layoutDocument
  return positive.files[path]
}

function world(overrides: {preset?: Record<string, unknown>; layout?: Record<string, unknown>} = {}): {extensions: VisualExtension[]; documents: Map<string, VisualDocumentInput>} {
  const docs = new Map<string, VisualDocumentInput>()
  for (const category of ['layouts', 'widgets', 'effects', 'presets'] as const) {
    for (const entry of (manifest.contributes as Record<string, {id: string}[]>)[category] ?? []) {
      const path = `${category}/${entry.id}.json`
      docs.set(`${String(manifest.id)}/${category}/${entry.id}`, {
        digest: `${category}-${entry.id}`,
        document: fixtureDocument(path, overrides)
      })
    }
  }
  return {
    extensions: [{manifest: manifest as never, grants: [], digest: 'parity-options-digest'}],
    documents: docs
  }
}

function snapshotFor(options: {preset?: Record<string, unknown>; layout?: Record<string, unknown>; platform?: string; device?: string} = {}): VisualSelectionSnapshot {
  const source = world(options)
  const intents = normalizeVisualIntents({version: 1, regions: {}, global: {preset: {kind: 'plugin', ref: 'parity.options/presets/player'}}, devices: {}})
  return resolveVisualSelection({
    intents,
    extensions: source.extensions,
    documents: source.documents,
    context: {platform: options.platform ?? 'macos', device: options.device ?? 'desktop', reducedMotion: false}
  })
}

function emptyComposition(extra: Record<string, unknown> = {}): VisualComposition {
  return normalizeVisualComposition({version: 1, params: {}, layouts: {}, ...extra})
}

function instanceIdentity(snapshot: VisualSelectionSnapshot, path: string, param: string) {
  const found = collectVisualParamInstances(snapshot).filter(instance => instance.stable && instance.instancePath === path && instance.params.some(declaration => declaration.id === param))
  expect(found).toHaveLength(1)
  return {instance: found[0], identity: {compositionRef: found[0].compositionRef, target: found[0].target, instancePath: found[0].instancePath!, contributionRef: found[0].contributionRef, param}}
}

describe('R50 unified option resolution', () => {
  test('defaults, multi-instance bindings, style, effect and optional region share one resolution', () => {
    const snapshot = snapshotFor()
    expect(snapshot.preset?.options).toHaveLength(9)
    const appearance = resolveVisualEffectiveAppearance(snapshot, emptyComposition())
    expect(visualResolvedInstanceParams(appearance, {target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial'})).toMatchObject({accent: '#4fa3a5', ticks: 3, caption: 'SAMPLE', show: true})
    expect(visualResolvedInstanceParams(appearance, {target: 'layout:player', instancePath: 'root/dial_b', contributionRef: 'parity.options/widgets/dial'})).toMatchObject({accent: '#4fa3a5', mode: 'a'})
    expect(appearance.entryParams['region:player.effect']).toMatchObject({glow: 0.5})
    expect(appearance.params.accent).toBe('#4fa3a5')
    expect(resolveEffectiveVisualParams(snapshot, emptyComposition())).toEqual(appearance.params)
    expect(visualStyleOverridesForLayout(appearance, 'layout:player', 'parity.options/layouts/player')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({node: 'root', part: 'lyrics.currentText', property: 'color', value: '#4fa3a5'}),
        expect.objectContaining({node: 'root', part: 'queue', property: 'align-items', value: 'center'}),
        expect.objectContaining({node: 'dial_a', part: 'lyrics.current', property: 'opacity', value: '1'})
      ])
    )
    expect(appearance.regions['layout:player']).toEqual([expect.objectContaining({instancePath: 'root/player.accessory', region: 'player.accessory', visible: true})])
  })

  test('an option links multiple instances and clearing the override restores independent values', () => {
    const snapshot = snapshotFor()
    const dialA = instanceIdentity(snapshot, 'root/dial_a', 'accent')
    const declaration = snapshot.preset!.options!.find(option => option.id === 'accent')!
    let composition = emptyComposition()
    composition = withVisualInstanceParam(composition, dialA.identity, '#000000', {scope: 'device', device: 'desktop', platform: 'macos', declaration: dialA.instance.params.find(item => item.id === 'accent')})
    const beforeLink = resolveVisualEffectiveAppearance(snapshot, composition)
    expect(visualResolvedInstanceParams(beforeLink, {target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial'})!.accent).toBe('#000000')
    expect(visualResolvedInstanceParams(beforeLink, {target: 'layout:player', instancePath: 'root/dial_b', contributionRef: 'parity.options/widgets/dial'})!.accent).toBe('#4fa3a5')

    composition = withVisualOptionParam(composition, 'accent', '#ff0000', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration})
    const linked = resolveVisualEffectiveAppearance(snapshot, composition)
    expect(visualResolvedInstanceParams(linked, {target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial'})!.accent).toBe('#ff0000')
    expect(visualResolvedInstanceParams(linked, {target: 'layout:player', instancePath: 'root/dial_b', contributionRef: 'parity.options/widgets/dial'})!.accent).toBe('#ff0000')
    expect(visualStyleOverridesForLayout(linked, 'layout:player', 'parity.options/layouts/player')).toContainEqual(expect.objectContaining({part: 'lyrics.currentText', property: 'color', value: '#ff0000'}))
    expect(linked.params.accent).toBe('#ff0000')
    expect(getVisualOptionParam(composition, 'accent', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration})).toBe('#ff0000')

    const unlinkedComposition = clearVisualOptionParam(composition, 'accent', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration})
    const unlinked = resolveVisualEffectiveAppearance(snapshot, unlinkedComposition)
    expect(visualResolvedInstanceParams(unlinked, {target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial'})!.accent).toBe('#000000')
    expect(visualResolvedInstanceParams(unlinked, {target: 'layout:player', instancePath: 'root/dial_b', contributionRef: 'parity.options/widgets/dial'})!.accent).toBe('#4fa3a5')
    expect(unlinked.params.accent).toBe('#4fa3a5')
    expect(getVisualInstanceParam(composition, dialA.identity, {scope: 'device', device: 'desktop', platform: 'macos'})).toBe('#000000')
    expect(getVisualOptionParam(unlinkedComposition, 'accent', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration})).toBeUndefined()
  })

  test('same-named options in different presets do not share overrides across A → B → A', () => {
    const manifestA = structuredClone(manifest) as Record<string, unknown>
    const contributes = manifestA.contributes as Record<string, {id: string; title: string; entry: string}[]>
    const presets = contributes.presets
    presets.push({id: 'alternate', title: 'Alternate preset', entry: 'presets/alternate.json'})
    const docMap = new Map<string, VisualDocumentInput>()
    for (const category of ['layouts', 'widgets', 'effects', 'presets'] as const) {
      for (const entry of contributes[category] ?? []) {
        const path = `${category}/${entry.id}.json`
        docMap.set(`${String(manifestA.id)}/${category}/${entry.id}`, {
          digest: `${category}-${entry.id}`,
          document: alternateDocument(path)
        })
      }
    }
    const extensionsA: VisualExtension[] = [{manifest: manifestA as never, grants: [], digest: 'parity-options-digest'}]
    const snapshotForPreset = (ref: string) =>
      resolveVisualSelection({
        intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {preset: {kind: 'plugin', ref}}}),
        extensions: extensionsA,
        documents: docMap,
        context: {platform: 'macos', device: 'desktop', reducedMotion: false}
      })
    const snapshotA = snapshotForPreset('parity.options/presets/player')
    const snapshotB = snapshotForPreset('parity.options/presets/alternate')
    const declarationA = snapshotA.preset!.options!.find(option => option.id === 'accent')!
    const composition = withVisualOptionParam(emptyComposition(), 'accent', '#ff0000', {compositionRef: snapshotA.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: declarationA})
    expect(visualResolvedInstanceParams(resolveVisualEffectiveAppearance(snapshotA, composition), {target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial'})!.accent).toBe('#ff0000')
    expect(visualResolvedInstanceParams(resolveVisualEffectiveAppearance(snapshotB, composition), {target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial'})!.accent).toBe('#4fa3a5')
    expect(visualResolvedInstanceParams(resolveVisualEffectiveAppearance(snapshotA, composition), {target: 'layout:player', instancePath: 'root/dial_b', contributionRef: 'parity.options/widgets/dial'})!.accent).toBe('#ff0000')
  })

  test('two options with the same target parameter name stay independent per instance', () => {
    const preset = structuredClone(presetDocument) as Record<string, unknown>
    const options = (preset.options as Record<string, unknown>[])
      .filter(option => option.id !== 'ticks')
      .map(option => {
        const when = option.when as {readonly option: string; readonly equals: unknown} | undefined
        return when?.option === 'ticks' ? {...option, when: {option: 'ticks_a', equals: 17}} : option
      })
    const template = structuredClone(positive.files['presets/player.json'] as Record<string, unknown>)
    const originalTicks = (template.options as Record<string, unknown>[]).find(option => option.id === 'ticks')!
    options.push({...originalTicks, id: 'ticks_a', default: 17, bindings: [{type: 'component', target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial', param: 'ticks'}]})
    options.push({...originalTicks, id: 'ticks_b', default: 31, bindings: [{type: 'component', target: 'layout:player', instancePath: 'root/dial_b', contributionRef: 'parity.options/widgets/dial', param: 'ticks'}]})
    preset.options = options
    const snapshot = snapshotFor({preset})
    const declarationA = snapshot.preset!.options!.find(option => option.id === 'ticks_a')!
    const declarationB = snapshot.preset!.options!.find(option => option.id === 'ticks_b')!
    let composition = withVisualOptionParam(emptyComposition(), 'ticks_a', 21, {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: declarationA})
    composition = withVisualOptionParam(composition, 'ticks_b', 41, {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: declarationB})
    const appearance = resolveVisualEffectiveAppearance(snapshot, composition)
    expect(visualResolvedInstanceParams(appearance, {target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial'})!.ticks).toBe(21)
    expect(visualResolvedInstanceParams(appearance, {target: 'layout:player', instancePath: 'root/dial_b', contributionRef: 'parity.options/widgets/dial'})!.ticks).toBe(41)
    const onlyB = clearVisualOptionParam(composition, 'ticks_b', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: declarationB})
    const split = resolveVisualEffectiveAppearance(snapshot, onlyB)
    expect(visualResolvedInstanceParams(split, {target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial'})!.ticks).toBe(21)
    expect(visualResolvedInstanceParams(split, {target: 'layout:player', instancePath: 'root/dial_b', contributionRef: 'parity.options/widgets/dial'})!.ticks).toBe(31)
  })

  test('device scopes stay isolated and option overrides require 0.6.4 preset declarations', () => {
    const snapshot = snapshotFor()
    const declaration = snapshot.preset!.options!.find(option => option.id === 'ticks')!
    const composition = withVisualOptionParam(emptyComposition(), 'ticks', 19, {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'phone', platform: 'macos', declaration})
    const desktop = resolveVisualEffectiveAppearance(snapshot, composition, {context: {platform: 'macos', device: 'desktop'}})
    const phone = resolveVisualEffectiveAppearance(snapshot, composition, {context: {platform: 'macos', device: 'phone'}})
    expect(visualResolvedInstanceParams(desktop, {target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial'})!.ticks).toBe(3)
    expect(visualResolvedInstanceParams(phone, {target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial'})!.ticks).toBe(19)
    const preset = structuredClone(presetDocument)
    delete (preset as Record<string, unknown>).options
    const legacy = snapshotFor({preset: preset as Record<string, unknown>})
    expect(legacy.preset?.options).toBeUndefined()
    expect(resolveEffectiveVisualParams(legacy, withVisualOptionParam(emptyComposition(), 'ticks', 19, {compositionRef: snapshot.preset!.reference, scope: 'device', platform: 'macos'}))).toMatchObject({accent: '#112233'})
  })

  test('platform conditions and option when conditions gate bindings', () => {
    const snapshot = snapshotFor()
    const extra = snapshot.preset!.options!.find(option => option.id === 'show_extra')!
    const caption = snapshot.preset!.options!.find(option => option.id === 'caption')!
    const mode = snapshot.preset!.options!.find(option => option.id === 'mode')!
    let composition = withVisualOptionParam(emptyComposition(), 'show_extra', false, {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: extra})
    composition = withVisualOptionParam(composition, 'caption', 'HIDDEN', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: caption})
    const macos = resolveVisualEffectiveAppearance(snapshot, composition, {context: {platform: 'macos', device: 'desktop'}})
    expect(macos.regions['layout:player']).toEqual([expect.objectContaining({visible: false})])
    const layout = resolveVisualSelection({
      intents: snapshot.intents,
      extensions: world().extensions,
      documents: world().documents,
      context: {platform: 'macos', device: 'desktop', reducedMotion: false}
    })
    const resolvedLayout = layout.byTarget['layout:player']!
    const parsed = normalizeVisualLayoutTree(resolvedLayout.document?.root, 'layout.root')!
    const hidden = applyVisualOptionRegionsToLayout({schema: 1, surface: 'player', root: parsed}, 'layout:player', 'parity.options/layouts/player', macos)
    const region = hidden.root.children?.find(child => child.type === 'region' && child.id === 'player.accessory')
    expect(region?.hidden).toBe(true)
    // mode is still "a", so caption applies; changing mode to b hides caption binding.
    expect(visualResolvedInstanceParams(macos, {target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial'})!.caption).toBe('HIDDEN')
    const modeB = withVisualOptionParam(composition, 'mode', 'b', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: mode})
    const captioned = resolveVisualEffectiveAppearance(snapshot, modeB, {context: {platform: 'macos', device: 'desktop'}})
    expect(visualResolvedInstanceParams(captioned, {target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial'})!.caption).toBe('SAMPLE')
    const linuxSnapshot = snapshotFor({platform: 'linux'})
    const linuxDeclaration = linuxSnapshot.preset!.options!.find(option => option.id === 'show_extra')!
    const linux = resolveVisualEffectiveAppearance(linuxSnapshot, withVisualOptionParam(composition, 'show_extra', false, {compositionRef: snapshot.preset!.reference, scope: 'device', platform: 'linux', declaration: linuxDeclaration}), {context: {platform: 'linux', device: 'desktop'}})
    expect(linux.regions['layout:player']).toBeUndefined()
  })

  test('runtime validation ignores invalid targets, type mismatches and required regions', () => {
    const base = snapshotFor()
    const options = [
      {id: 'bad_path', type: 'number', label: 'bad', default: 2, min: 0, max: 10, bindings: [{type: 'component', target: 'layout:player', instancePath: 'root/missing', contributionRef: 'parity.options/widgets/dial', param: 'ticks'}]},
      {id: 'bad_param', type: 'number', label: 'bad', default: 2, min: 0, max: 10, bindings: [{type: 'component', target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial', param: 'missing'}]},
      {id: 'bad_style', type: 'number', label: 'bad', default: 2, min: 0, max: 10, bindings: [{type: 'style', target: 'layout:player', instancePath: 'root', contributionRef: 'parity.options/layouts/player', part: 'lyrics.currentText', property: 'color'}]},
      {id: 'bad_region', type: 'boolean', label: 'bad', default: false, bindings: [{type: 'region', target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/layouts/player', region: 'player.accessory'}]}
    ] as never
    const mutated: VisualSelectionSnapshot = {...base, preset: {...base.preset!, options}}
    const appearance = resolveVisualEffectiveAppearance(mutated, emptyComposition())
    expect(appearance.styles['layout:player']).toBeUndefined()
    expect(appearance.regions['layout:player']).toBeUndefined()
    expect(visualResolvedInstanceParams(appearance, {target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial'})!.ticks).toBe(12)

    // A layout override that turns the optional region into a required action
    // keeps the binding from hiding a required control at runtime.
    const baseRoot = structuredClone(normalizeVisualLayoutTree(layoutDocument.root, 'layout.root'))!
    const overrideRoot = {
      ...baseRoot,
      children: (baseRoot.children ?? []).map(child => (child.type === 'region' && child.id === 'player.accessory' ? {...child, requiredAction: 'playPause'} : child))
    }
    const requiredSnapshot: VisualSelectionSnapshot = {
      ...base,
      entries: base.entries.map(entry => (entry.target === 'layout:player' ? {...entry, document: {...(entry.document ?? {}), root: overrideRoot}} : entry)),
      byTarget: Object.fromEntries(base.entries.map(entry => [entry.target, entry.target === 'layout:player' ? {...entry, document: {...(entry.document ?? {}), root: overrideRoot}} : entry]))
    }
    const declaration = base.preset!.options!.find(option => option.id === 'show_extra')!
    const hiddenComposition = withVisualOptionParam(emptyComposition(), 'show_extra', false, {compositionRef: base.preset!.reference, scope: 'device', platform: 'macos', declaration})
    const requiredAppearance = resolveVisualEffectiveAppearance(requiredSnapshot, hiddenComposition)
    expect(requiredAppearance.regions['layout:player']).toBeUndefined()
    const preserved = applyVisualOptionRegionsToLayout({schema: 1, surface: 'player', root: overrideRoot}, 'layout:player', 'parity.options/layouts/player', requiredAppearance)
    expect(preserved.root.children?.find(child => child.id === 'player.accessory')?.hidden).not.toBe(true)
  })

  test('option table normalization, write validation, draft scope and restore stay bounded', () => {
    const dangerousInput = JSON.parse('{"desktop":{"parity.options/presets/player":{"accent":"#ffffff","__proto__":"#000000","bad":{"x":1}}}}')
    expect(normalizeVisualOptionParams(dangerousInput)).toEqual({})
    const overBudgetOptions = Object.fromEntries(Array.from({length: VISUAL_OPTION_PARAM_MAX_ENTRIES + 1}, (_, index) => [`o${index}`, 1]))
    expect(normalizeVisualOptionParams({desktop: {'parity.options/presets/player': overBudgetOptions}} as never)).toEqual({})
    const snapshot = snapshotFor()
    const declaration = snapshot.preset!.options!.find(option => option.id === 'accent')!
    const composition = emptyComposition()
    expect(withVisualOptionParam(composition, 'accent', 'not-a-color', {compositionRef: snapshot.preset!.reference, scope: 'device', platform: 'macos', declaration})).toBe(composition)
    expect(withVisualOptionParam(composition, 'accent', '#00ff00', {compositionRef: snapshot.preset!.reference, scope: 'device', platform: 'macos', declaration})).not.toBe(composition)
    const state = visualCompositionState(emptyVisualIntents(), withVisualOptionParam(emptyComposition(), 'accent', '#00ff00', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration}))
    const draft = visualCompositionDraft(state.intents, withVisualOptionParam(state.composition, 'ticks', 21, {compositionRef: snapshot.preset!.reference, scope: 'global', declaration: snapshot.preset!.options!.find(option => option.id === 'ticks')!}), 'device', 'desktop', {platform: 'macos'})
    expect(getScopedDraftOptionParam(draft, 'accent', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration})).toBe('#00ff00')
    const changed = withScopedDraftOptionParam(draft, 'accent', '#0000ff', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration})
    expect(getScopedDraftOptionParam(changed, 'accent', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration})).toBe('#0000ff')
    const cleared = clearScopedDraftOptionParam(changed, 'accent', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration})
    expect(getScopedDraftOptionParam(cleared, 'accent', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration})).toBeUndefined()
    const restored = restoreVisualScopeDraft(cleared, {scope: 'device', device: 'desktop', platform: 'macos'})
    expect(restored.composition.optionParams).toEqual({global: {'parity.options/presets/player': {ticks: 21}}})
    expect(visualInstanceParamScopeKey({scope: 'device', device: 'desktop', platform: 'macos'})).toBe('desktop')
  })
})
