import {readFile} from 'node:fs/promises'
import {describe, expect, test} from 'vitest'
import {
  applyVisualOptionRegionsToLayout,
  clearVisualOptionParam,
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
import {normalizeVisualLayoutTree} from '../src/features/visual/layout'

type ParityCase = {id: string; manifest: Record<string, unknown>; files: Record<string, Record<string, unknown> | string>}
type Fixture = {cases: ParityCase[]}

const fixture = JSON.parse(await readFile(new URL('./fixtures/m13-parity.json', import.meta.url), 'utf8')) as Fixture
const positive = fixture.cases.find(item => item.id === 'options-valid-and-basic-all-types')!
const manifest = structuredClone(positive.manifest) as Record<string, unknown>
const layoutDocument = structuredClone(positive.files['layouts/player.json']) as Record<string, unknown>
const presetDocument = structuredClone(positive.files['presets/player.json']) as Record<string, unknown>
const layoutRef = 'parity.options/layouts/player'
const dialA = {target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial'}
const dialB = {target: 'layout:player', instancePath: 'root/dial_b', contributionRef: 'parity.options/widgets/dial'}

function presetWithoutDefaults(): Record<string, unknown> {
  const preset = structuredClone(presetDocument)
  for (const option of preset.options as {id: string; default?: unknown}[]) {
    if (option.id === 'accent' || option.id === 'show_extra') delete option.default
  }
  return preset
}

function snapshotFor(preset: Record<string, unknown>): VisualSelectionSnapshot {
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

function emptyComposition(): VisualComposition {
  return normalizeVisualComposition({version: 1, params: {}, layouts: {}})
}

function appliedLayoutRoot(snapshot: VisualSelectionSnapshot) {
  const appearance = resolveVisualEffectiveAppearance(snapshot, emptyComposition())
  const parsed = normalizeVisualLayoutTree(layoutDocument.root, 'layout.root')!
  return applyVisualOptionRegionsToLayout({schema: 1, surface: 'player', root: parsed}, 'layout:player', layoutRef, appearance).root
}

function accessoryHidden(root: ReturnType<typeof appliedLayoutRoot>) {
  const region = root.children?.find(child => child.type === 'region' && child.id === 'player.accessory')
  return region?.hidden === true
}

function optionDeclaration(snapshot: VisualSelectionSnapshot, id: string) {
  const option = snapshot.preset?.options?.find(item => item.id === id)
  if (!option) throw new Error(`missing option ${id}`)
  return option
}

describe('R50 review: unset option declarations must not create real assignments', () => {
  test('deleting accent/show_extra defaults preserves style, optional region and component behavior', () => {
    const snapshot = snapshotFor(presetWithoutDefaults())
    expect(optionDeclaration(snapshot, 'accent').default).toBeUndefined()
    expect(optionDeclaration(snapshot, 'show_extra').default).toBeUndefined()

    const appearance = resolveVisualEffectiveAppearance(snapshot, emptyComposition())
    const rules = visualStyleOverridesForLayout(appearance, 'layout:player', layoutRef)
    expect(rules.filter(rule => rule.part === 'lyrics.currentText' && rule.property === 'color')).toEqual([])
    expect(rules.some(rule => rule.value === '#000000')).toBe(false)
    expect(appearance.regions['layout:player'] ?? []).toEqual([])
    expect(visualResolvedInstanceParams(appearance, dialA)?.accent).toBe('#112233')
    expect(visualResolvedInstanceParams(appearance, dialB)?.accent).toBe('#112233')
    expect(resolveEffectiveVisualParams(snapshot, emptyComposition()).accent).toBe('#112233')
    expect(accessoryHidden(appliedLayoutRoot(snapshot))).toBe(false)

    const accent = optionDeclaration(snapshot, 'accent')
    const showExtra = optionDeclaration(snapshot, 'show_extra')
    let composition = emptyComposition()
    composition = withVisualOptionParam(composition, 'accent', '#ff0000', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: accent})
    composition = withVisualOptionParam(composition, 'show_extra', false, {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: showExtra})
    const overridden = resolveVisualEffectiveAppearance(snapshot, composition)
    expect(visualStyleOverridesForLayout(overridden, 'layout:player', layoutRef)).toContainEqual(expect.objectContaining({part: 'lyrics.currentText', property: 'color', value: '#ff0000'}))
    expect(overridden.regions['layout:player']).toEqual([expect.objectContaining({visible: false})])
    expect(visualResolvedInstanceParams(overridden, dialA)?.accent).toBe('#ff0000')
    expect(visualResolvedInstanceParams(overridden, dialB)?.accent).toBe('#ff0000')
    const hiddenRoot = applyVisualOptionRegionsToLayout(
      {schema: 1, surface: 'player', root: normalizeVisualLayoutTree(layoutDocument.root, 'layout.root')!},
      'layout:player',
      layoutRef,
      overridden
    ).root
    expect(accessoryHidden(hiddenRoot)).toBe(true)

    let cleared = clearVisualOptionParam(composition, 'accent', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: accent})
    cleared = clearVisualOptionParam(cleared, 'show_extra', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: showExtra})
    const restored = resolveVisualEffectiveAppearance(snapshot, cleared)
    const restoredRules = visualStyleOverridesForLayout(restored, 'layout:player', layoutRef)
    expect(restoredRules.filter(rule => rule.part === 'lyrics.currentText' && rule.property === 'color')).toEqual([])
    expect(restoredRules.some(rule => rule.value === '#000000')).toBe(false)
    expect(restored.regions['layout:player'] ?? []).toEqual([])
    expect(visualResolvedInstanceParams(restored, dialA)?.accent).toBe('#112233')
    expect(visualResolvedInstanceParams(restored, dialB)?.accent).toBe('#112233')
    const restoredRoot = applyVisualOptionRegionsToLayout(
      {schema: 1, surface: 'player', root: normalizeVisualLayoutTree(layoutDocument.root, 'layout.root')!},
      'layout:player',
      layoutRef,
      restored
    ).root
    expect(accessoryHidden(restoredRoot)).toBe(false)
  })

  test('conditions do not treat an unset option placeholder as a real value', () => {
    const preset = presetWithoutDefaults()
    const options = preset.options as {id: string; when?: {option: string; equals: unknown}}[]
    const caption = options.find(option => option.id === 'caption')!
    caption.when = {option: 'accent', equals: '#000000'}
    caption.default = 'ON_GRID'
    const snapshot = snapshotFor(preset)

    const unset = resolveVisualEffectiveAppearance(snapshot, emptyComposition())
    expect(unset.options.caption.active).toBe(false)
    expect(visualResolvedInstanceParams(unset, dialA)?.caption).toBe('SAMPLE')

    const accent = optionDeclaration(snapshot, 'accent')
    const composition = withVisualOptionParam(emptyComposition(), 'accent', '#000000', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: accent})
    const assigned = resolveVisualEffectiveAppearance(snapshot, composition)
    expect(assigned.options.caption.active).toBe(true)
    expect(visualResolvedInstanceParams(assigned, dialA)?.caption).toBe('ON_GRID')
  })

  test('explicit placeholder-like values still apply and local scope restore returns to unset presentation', () => {
    const snapshot = snapshotFor(presetWithoutDefaults())
    const accent = optionDeclaration(snapshot, 'accent')
    const showExtra = optionDeclaration(snapshot, 'show_extra')
    let composition = emptyComposition()
    composition = withVisualOptionParam(composition, 'accent', '#000000', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: accent})
    composition = withVisualOptionParam(composition, 'show_extra', false, {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: showExtra})
    const explicit = resolveVisualEffectiveAppearance(snapshot, composition)
    expect(visualStyleOverridesForLayout(explicit, 'layout:player', layoutRef)).toContainEqual(expect.objectContaining({part: 'lyrics.currentText', property: 'color', value: '#000000'}))
    expect(explicit.regions['layout:player']).toEqual([expect.objectContaining({visible: false})])
    expect(visualResolvedInstanceParams(explicit, dialA)?.accent).toBe('#000000')

    const draft = visualCompositionDraft(snapshot.intents, composition, 'device', 'desktop', {platform: 'macos'})
    const restored = restoreVisualScopeDraft(draft, {scope: 'device', device: 'desktop', platform: 'macos'})
    expect(restored.composition.optionParams).toBeUndefined()
    const restoredAppearance = resolveVisualEffectiveAppearance(snapshot, restored.composition)
    const restoredRules = visualStyleOverridesForLayout(restoredAppearance, 'layout:player', layoutRef)
    expect(restoredRules.some(rule => rule.part === 'lyrics.currentText' && rule.property === 'color')).toBe(false)
    expect(restoredRules.some(rule => rule.value === '#000000')).toBe(false)
    expect(restoredAppearance.regions['layout:player'] ?? []).toEqual([])
    expect(visualResolvedInstanceParams(restoredAppearance, dialA)?.accent).toBe('#112233')
    expect(visualResolvedInstanceParams(restoredAppearance, dialB)?.accent).toBe('#112233')
  })
})
