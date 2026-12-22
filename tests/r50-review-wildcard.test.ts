import {readFile} from 'node:fs/promises'
import {describe, expect, test} from 'vitest'
import {
  clearVisualOptionParam,
  getVisualOptionParam,
  normalizeVisualComposition,
  resolveEffectiveVisualParams,
  resolveVisualEffectiveAppearance,
  resolveVisualSelection,
  restoreVisualScopeDraft,
  visualCompositionDraft,
  visualResolvedInstanceParams,
  withVisualOptionParam,
  type VisualComposition,
  type VisualDocumentInput,
  type VisualExtension
} from '../src/features/visual/index'
import {normalizeVisualIntents} from '../src/features/visual/rules'

type ParityCase = {id: string; manifest: Record<string, unknown>; files: Record<string, Record<string, unknown> | string>}
type Fixture = {cases: ParityCase[]}

const fixture = JSON.parse(await readFile(new URL('./fixtures/m13-parity.json', import.meta.url), 'utf8')) as Fixture
const positive = fixture.cases.find(item => item.id === 'options-valid-and-basic-all-types')!
const manifest = structuredClone(positive.manifest) as Record<string, unknown>
const contributes = manifest.contributes as Record<string, {id: string; title: string; entry: string}[]>
contributes.presets.push({id: 'alternate', title: 'Alternate preset', entry: 'presets/alternate.json'})
const presetDocument = structuredClone(positive.files['presets/player.json']) as Record<string, unknown>
const documents = new Map<string, VisualDocumentInput>()
for (const category of ['layouts', 'widgets', 'effects', 'presets'] as const) {
  for (const entry of contributes[category] ?? []) {
    const path = `${category}/${entry.id}.json`
    const document = path === 'presets/alternate.json' ? {...structuredClone(presetDocument), params: {accent: '#222222'}} : structuredClone(positive.files[path])
    documents.set(`${String(manifest.id)}/${category}/${entry.id}`, {digest: `${category}-${entry.id}`, document})
  }
}
const extensions: VisualExtension[] = [{manifest: manifest as never, grants: [], digest: 'parity-options-digest'}]

function snapshotForPreset(reference: string) {
  return resolveVisualSelection({
    intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {preset: {kind: 'plugin', ref: reference}}}),
    extensions,
    documents,
    context: {platform: 'macos', device: 'desktop', reducedMotion: false}
  })
}

function emptyComposition(): VisualComposition {
  return normalizeVisualComposition({version: 1, params: {}, layouts: {}})
}

function resolvedTicks(snapshot: ReturnType<typeof snapshotForPreset>, composition: VisualComposition) {
  const appearance = resolveVisualEffectiveAppearance(snapshot, composition)
  return {
    option: appearance.options.ticks?.value,
    source: appearance.options.ticks?.source,
    instance: visualResolvedInstanceParams(appearance, {target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial'})?.ticks,
    params: resolveEffectiveVisualParams(snapshot, composition).ticks
  }
}

describe('R50 review: named preset option resolution must not fall back to wildcard overrides', () => {
  test('explicit wildcard values do not leak into named presets and clearing restores inheritance', () => {
    const snapshotA = snapshotForPreset('parity.options/presets/player')
    const snapshotB = snapshotForPreset('parity.options/presets/alternate')
    const declarationA = snapshotA.preset!.options!.find(option => option.id === 'ticks')!
    expect(snapshotA.preset!.options!.some(option => option.id === 'ticks')).toBe(true)
    expect(snapshotB.preset!.options!.some(option => option.id === 'ticks')).toBe(true)

    let composition = emptyComposition()
    composition = withVisualOptionParam(composition, 'ticks', 41, {compositionRef: '*', scope: 'global', declaration: declarationA})
    expect(composition.optionParams?.global?.['*']).toEqual({ticks: 41})
    expect(getVisualOptionParam(composition, 'ticks', {scope: 'global', declaration: declarationA})).toBe(41)
    expect(resolvedTicks(snapshotA, composition)).toMatchObject({option: 3, instance: 3, params: 3})
    expect(resolvedTicks(snapshotB, composition)).toMatchObject({option: 3, instance: 3, params: 3})

    composition = withVisualOptionParam(composition, 'ticks', 21, {compositionRef: snapshotA.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: declarationA})
    expect(resolvedTicks(snapshotA, composition)).toMatchObject({option: 21, instance: 21, params: 21})
    expect(resolvedTicks(snapshotB, composition)).toMatchObject({option: 3, instance: 3, params: 3})
    expect(resolvedTicks(snapshotA, composition)).toMatchObject({option: 21, instance: 21, params: 21})

    const cleared = clearVisualOptionParam(composition, 'ticks', {compositionRef: snapshotA.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: declarationA})
    expect(cleared.optionParams?.global?.['*']).toEqual({ticks: 41})
    expect(resolvedTicks(snapshotA, cleared)).toMatchObject({option: 3, instance: 3, params: 3})
    expect(resolvedTicks(snapshotB, cleared)).toMatchObject({option: 3, instance: 3, params: 3})

    const draft = visualCompositionDraft(snapshotA.intents, composition, 'device', 'desktop', {platform: 'macos'})
    const restored = restoreVisualScopeDraft(draft, {scope: 'device', device: 'desktop', platform: 'macos'})
    expect(restored.composition.optionParams?.global?.['*']).toEqual({ticks: 41})
    expect(resolvedTicks(snapshotA, restored.composition)).toMatchObject({option: 3, instance: 3, params: 3})
  })
})
