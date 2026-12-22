import {readFile} from 'node:fs/promises'
import {describe, expect, test} from 'vitest'
import {
  clearVisualOptionParam,
  isVisualOptionValueCompatible,
  normalizeVisualComposition,
  resolveEffectiveVisualParams,
  resolveVisualEffectiveAppearance,
  resolveVisualSelection,
  restoreVisualScopeDraft,
  visualCompositionDraft,
  visualResolvedInstanceParams,
  visualStyleOverridesForLayout,
  withVisualOptionParam,
  type VisualComposition,
  type VisualDocumentInput,
  type VisualExtension,
  type VisualSelectionSnapshot
} from '../src/features/visual/index'
import {normalizeVisualIntents} from '../src/features/visual/rules'

type ParityCase = {id: string; manifest: Record<string, unknown>; files: Record<string, Record<string, unknown> | string>}
type Fixture = {cases: ParityCase[]}

const fixture = JSON.parse(await readFile(new URL('./fixtures/m13-parity.json', import.meta.url), 'utf8')) as Fixture
const positive = fixture.cases.find(item => item.id === 'options-valid-and-basic-all-types')!
const manifest = structuredClone(positive.manifest) as Record<string, unknown>
const presetDocument = structuredClone(positive.files['presets/player.json']) as Record<string, unknown>
const layoutRef = 'parity.options/layouts/player'
const dialA = {target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial'}
const dialB = {target: 'layout:player', instancePath: 'root/dial_b', contributionRef: 'parity.options/widgets/dial'}

function snapshotFor(preset: Record<string, unknown> = presetDocument): VisualSelectionSnapshot {
  const documents = new Map<string, VisualDocumentInput>()
  for (const category of ['layouts', 'widgets', 'effects', 'presets'] as const) {
    for (const entry of (manifest.contributes as Record<string, {id: string}[]>)[category] ?? []) {
      const path = `${category}/${entry.id}.json`
      const document = path === 'presets/player.json' ? preset : structuredClone(positive.files[path])
      documents.set(`${String(manifest.id)}/${category}/${entry.id}`, {digest: `${category}-${entry.id}`, document})
    }
  }
  const extensions: VisualExtension[] = [{manifest: manifest as never, grants: [], digest: 'parity-options-digest'}]
  return resolveVisualSelection({
    intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {preset: {kind: 'plugin', ref: 'parity.options/presets/player'}}}),
    extensions,
    documents,
    context: {platform: 'macos', device: 'desktop', reducedMotion: false}
  })
}

function snapshotWithOptions(mutate: (options: Record<string, unknown>[]) => void): VisualSelectionSnapshot {
  const base = snapshotFor()
  const options = structuredClone(base.preset!.options ?? []) as unknown as Record<string, unknown>[]
  mutate(options)
  return {...base, preset: {...base.preset!, options: options as never}}
}

function emptyComposition(): VisualComposition {
  return normalizeVisualComposition({version: 1, params: {}, layouts: {}})
}

function optionDeclaration(snapshot: VisualSelectionSnapshot, id: string) {
  const option = snapshot.preset?.options?.find(item => item.id === id)
  if (!option) throw new Error(`missing option ${id}`)
  return option
}

function overrideComposition(snapshot: VisualSelectionSnapshot, id: string, value: number | string | boolean, scope: 'global' | 'device' = 'device') {
  const declaration = optionDeclaration(snapshot, id)
  return withVisualOptionParam(emptyComposition(), id, value, {
    compositionRef: snapshot.preset!.reference,
    scope,
    ...(scope === 'device' ? {device: 'desktop', platform: 'macos'} : {}),
    declaration
  })
}

describe('R50 review: option binding degradation, float conditions and restore', () => {
  test('invalid declared defaults are ignored instead of leaking placeholders or raw values', () => {
    const snapshot = snapshotWithOptions(options => {
      const accent = options.find(option => option.id === 'accent')!
      const ticks = options.find(option => option.id === 'ticks')!
      const showExtra = options.find(option => option.id === 'show_extra')!
      accent.default = 'not-a-color'
      ticks.default = 999
      showExtra.default = 'yes'
    })
    const appearance = resolveVisualEffectiveAppearance(snapshot, emptyComposition())
    const rules = visualStyleOverridesForLayout(appearance, 'layout:player', layoutRef)
    expect(rules.filter(rule => rule.part === 'lyrics.currentText' && rule.property === 'color')).toEqual([])
    expect(rules.some(rule => rule.value === '#000000')).toBe(false)
    expect(appearance.regions['layout:player'] ?? []).toEqual([])
    expect(visualResolvedInstanceParams(appearance, dialA)).toMatchObject({accent: '#112233', ticks: 12})
    expect(visualResolvedInstanceParams(appearance, dialB)).toMatchObject({accent: '#112233'})
    expect(appearance.params.accent).toBe('#112233')
    expect(appearance.params.ticks).toBeUndefined()
    expect(appearance.params.show_extra).toBeUndefined()
    expect(resolveEffectiveVisualParams(snapshot, emptyComposition())).toEqual(appearance.params)
    for (const id of ['accent', 'ticks', 'show_extra']) {
      expect(isVisualOptionValueCompatible(optionDeclaration(snapshot, id), appearance.options[id].value)).toBe(true)
    }
  })

  test('temporary grid and function-list style parsers no longer accept values outside finite VISUAL.options values', () => {
    const ruleFor = (property: string, value: string) => {
      const snapshot = snapshotWithOptions(options => {
        options.push({
          id: 'legacy_style',
          type: 'enum',
          label: 'legacy style',
          values: [value],
          default: value,
          bindings: [{type: 'style', target: 'layout:player', instancePath: 'root', contributionRef: layoutRef, part: 'queue', property}]
        })
      })
      const appearance = resolveVisualEffectiveAppearance(snapshot, emptyComposition())
      return visualStyleOverridesForLayout(appearance, 'layout:player', layoutRef).find(rule => rule.property === property)
    }
    expect(ruleFor('filter', 'var(--layout-ink)')).toBeUndefined()
    expect(ruleFor('transform', 'scale(var(--layout-ink))')).toBeUndefined()
    expect(ruleFor('mask-image', 'linear-gradient(var(--layout-ink))')).toBeUndefined()
    expect(ruleFor('grid-template-columns', '1fr 1fr 1fr 1fr')).toBeUndefined()
    expect(ruleFor('grid-column', '99 / 100')).toBeUndefined()
  })

  test('numeric when conditions match accepted grid values within step tolerance and negative zero', () => {
    const floatSnapshot = snapshotWithOptions(options => {
      const glow = options.find(option => option.id === 'glow')!
      const showExtra = options.find(option => option.id === 'show_extra')!
      glow.min = 0.1
      glow.max = 0.9
      glow.step = 0.2
      glow.default = 0.5
      showExtra.when = {option: 'glow', equals: 0.3}
    })
    const rounded = 0.1 + 0.2
    expect(isVisualOptionValueCompatible(optionDeclaration(floatSnapshot, 'glow'), rounded)).toBe(true)
    const near = overrideComposition(floatSnapshot, 'glow', rounded)
    expect(near.optionParams?.desktop?.[floatSnapshot.preset!.reference]).toEqual({glow: rounded})
    const nearAppearance = resolveVisualEffectiveAppearance(floatSnapshot, near)
    expect(nearAppearance.options.glow).toMatchObject({source: 'override', value: rounded})
    expect(nearAppearance.options.show_extra.active).toBe(true)
    expect(nearAppearance.regions['layout:player']).toEqual([expect.objectContaining({visible: true})])
    const otherGridPoint = overrideComposition(floatSnapshot, 'glow', 0.5)
    expect(resolveVisualEffectiveAppearance(floatSnapshot, otherGridPoint).options.show_extra.active).toBe(false)

    const zeroSnapshot = snapshotWithOptions(options => {
      const ticks = options.find(option => option.id === 'ticks')!
      const caption = options.find(option => option.id === 'caption')!
      ticks.min = 0
      ticks.max = 48
      ticks.step = 1
      ticks.default = 1
      caption.when = {option: 'ticks', equals: 0}
      caption.default = 'ON_ZERO'
    })
    expect(resolveVisualEffectiveAppearance(zeroSnapshot, emptyComposition()).options.caption.active).toBe(false)
    const zero = overrideComposition(zeroSnapshot, 'ticks', -0)
    expect(Object.is(zero.optionParams?.desktop?.[zeroSnapshot.preset!.reference]?.ticks, -0)).toBe(true)
    const zeroAppearance = resolveVisualEffectiveAppearance(zeroSnapshot, zero)
    expect(zeroAppearance.options.caption.active).toBe(true)
    expect(visualResolvedInstanceParams(zeroAppearance, dialA)?.caption).toBe('ON_ZERO')
  })

  test('unset numeric placeholders remain compatible with bounds and the step grid', () => {
    const snapshot = snapshotWithOptions(options => {
      const ticks = options.find(option => option.id === 'ticks')!
      delete ticks.default
      ticks.min = -0.3
      ticks.max = 0.7
      ticks.step = 0.2
    })
    const declaration = optionDeclaration(snapshot, 'ticks')
    const appearance = resolveVisualEffectiveAppearance(snapshot, emptyComposition())
    expect(declaration.default).toBeUndefined()
    expect(appearance.options.ticks.source).toBe('default')
    expect(isVisualOptionValueCompatible(declaration, appearance.options.ticks.value)).toBe(true)
    expect(visualResolvedInstanceParams(appearance, dialA)?.ticks).toBe(12)
  })

  test('unset option conditions stay inactive across assignment, clearing and scope restore', () => {
    const preset = structuredClone(presetDocument)
    const options = preset.options as {id: string; default?: unknown; when?: unknown}[]
    options.find(option => option.id === 'accent')!.default = undefined
    delete (options.find(option => option.id === 'accent') as {default?: unknown}).default
    const caption = options.find(option => option.id === 'caption')!
    caption.when = {option: 'accent', equals: '#000000'}
    caption.default = 'ON_GRID'
    const snapshot = snapshotFor(preset)
    expect(resolveVisualEffectiveAppearance(snapshot, emptyComposition()).options.caption.active).toBe(false)
    expect(visualResolvedInstanceParams(resolveVisualEffectiveAppearance(snapshot, emptyComposition()), dialA)?.caption).toBe('SAMPLE')
    const assigned = overrideComposition(snapshot, 'accent', '#000000')
    expect(resolveVisualEffectiveAppearance(snapshot, assigned).options.caption.active).toBe(true)
    expect(visualResolvedInstanceParams(resolveVisualEffectiveAppearance(snapshot, assigned), dialA)?.caption).toBe('ON_GRID')
    const accent = optionDeclaration(snapshot, 'accent')
    const cleared = clearVisualOptionParam(assigned, 'accent', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: accent})
    const restored = resolveVisualEffectiveAppearance(snapshot, cleared)
    expect(restored.options.caption.active).toBe(false)
    expect(visualResolvedInstanceParams(restored, dialA)?.caption).toBe('SAMPLE')
  })

  test('scope restore keeps lower option scopes and clears only the matching window scope', () => {
    const snapshot = snapshotFor()
    const ticks = optionDeclaration(snapshot, 'ticks')
    let composition = overrideComposition(snapshot, 'ticks', 21, 'global')
    composition = withVisualOptionParam(composition, 'ticks', 31, {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: ticks})
    composition = withVisualOptionParam(composition, 'ticks', 41, {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', window: 'floating', platform: 'macos', declaration: ticks})
    expect(composition.optionParams).toEqual({
      global: {[snapshot.preset!.reference]: {ticks: 21}},
      desktop: {[snapshot.preset!.reference]: {ticks: 31}},
      'desktop@floating': {[snapshot.preset!.reference]: {ticks: 41}}
    })
    const draft = visualCompositionDraft(snapshot.intents, composition, 'device', 'desktop', {window: 'floating', platform: 'macos'})
    const restoredFloating = restoreVisualScopeDraft(draft, {scope: 'device', device: 'desktop', window: 'floating', platform: 'macos'})
    expect(restoredFloating.composition.optionParams).toEqual({
      global: {[snapshot.preset!.reference]: {ticks: 21}},
      desktop: {[snapshot.preset!.reference]: {ticks: 31}}
    })
    expect(visualResolvedInstanceParams(resolveVisualEffectiveAppearance(snapshot, restoredFloating.composition, {context: {device: 'desktop', window: 'floating', platform: 'macos'}}), dialA)?.ticks).toBe(31)
    const desktopDraft = visualCompositionDraft(snapshot.intents, restoredFloating.composition, 'device', 'desktop', {platform: 'macos'})
    const restoredDesktop = restoreVisualScopeDraft(desktopDraft, {scope: 'device', device: 'desktop', platform: 'macos'})
    expect(restoredDesktop.composition.optionParams).toEqual({global: {[snapshot.preset!.reference]: {ticks: 21}}})
    const restoredGlobal = restoreVisualScopeDraft(restoredDesktop, {scope: 'global'})
    expect(restoredGlobal.composition.optionParams).toBeUndefined()
    expect(visualResolvedInstanceParams(resolveVisualEffectiveAppearance(snapshot, restoredGlobal.composition), dialA)?.ticks).toBe(3)
  })
})
