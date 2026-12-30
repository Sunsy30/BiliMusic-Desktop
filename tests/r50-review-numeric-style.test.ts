import {readFile} from 'node:fs/promises'
import {describe, expect, test} from 'vitest'
import {
  clearVisualOptionParam,
  isVisualOptionValueCompatible,
  normalizeVisualComposition,
  resolveVisualEffectiveAppearance,
  resolveVisualSelection,
  visualResolvedInstanceParams,
  visualStyleOverridesForLayout,
  withVisualOptionParam,
  type VisualComposition,
  type VisualDocumentInput,
  type VisualExtension,
  type VisualSelectionSnapshot
} from '../src/features/visual/index'
import {normalizeVisualIntents} from '../src/features/visual/rules'
import {compilePartRules} from '../src/features/visual/layoutPartRules'

type ParityCase = {id: string; manifest: Record<string, unknown>; files: Record<string, Record<string, unknown> | string>}
type Fixture = {cases: ParityCase[]}

const fixture = JSON.parse(await readFile(new URL('./fixtures/m13-parity.json', import.meta.url), 'utf8')) as Fixture
const positive = fixture.cases.find(item => item.id === 'options-valid-and-basic-all-types')!
const manifest = structuredClone(positive.manifest) as Record<string, unknown>
const presetDocument = structuredClone(positive.files['presets/player.json']) as Record<string, unknown>
const layoutRef = 'parity.options/layouts/player'
const dialA = {target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'parity.options/widgets/dial'}

function snapshotWithPreset(mutate: (preset: Record<string, unknown>) => void = () => undefined): VisualSelectionSnapshot {
  const preset = structuredClone(presetDocument)
  mutate(preset)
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

function optionDeclaration(snapshot: VisualSelectionSnapshot, id: string) {
  const option = snapshot.preset?.options?.find(item => item.id === id)
  if (!option) throw new Error(`missing option ${id}`)
  return option
}

describe('R50 review: numeric option step and local style runtime alignment', () => {
  test('numeric step uses min ?? 0 as its origin across defaults, overrides, conditions and floating tolerance', () => {
    const baseSnapshot = snapshotWithPreset()
    const ticks = {...optionDeclaration(baseSnapshot, 'ticks'), min: 1, max: 48, step: 2, default: 3}
    const caption = {...optionDeclaration(baseSnapshot, 'caption'), when: {option: 'ticks', equals: 3}, default: 'ON_GRID'}
    const snapshot: VisualSelectionSnapshot = {
      ...baseSnapshot,
      preset: {
        ...baseSnapshot.preset!,
        options: baseSnapshot.preset!.options!.map(option => {
          if (option.id === 'ticks') return ticks
          if (option.id === 'caption') return caption
          return option
        })
      }
    }
    expect(isVisualOptionValueCompatible(ticks, 1)).toBe(true)
    expect(isVisualOptionValueCompatible(ticks, 3)).toBe(true)
    expect(isVisualOptionValueCompatible(ticks, 5)).toBe(true)
    expect(isVisualOptionValueCompatible(ticks, 4)).toBe(false)

    const initial = resolveVisualEffectiveAppearance(snapshot, emptyComposition())
    expect(initial.options.ticks.value).toBe(3)
    expect(initial.options.caption.active).toBe(true)
    expect(visualResolvedInstanceParams(initial, dialA)?.ticks).toBe(3)
    expect(visualResolvedInstanceParams(initial, dialA)?.caption).toBe('ON_GRID')

    const base = emptyComposition()
    const accepted = withVisualOptionParam(base, 'ticks', 5, {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: ticks})
    expect(accepted).not.toBe(base)
    expect(withVisualOptionParam(accepted, 'ticks', 4, {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: ticks})).toBe(accepted)
    const changed = resolveVisualEffectiveAppearance(snapshot, accepted)
    expect(changed.options.ticks).toMatchObject({value: 5, source: 'override'})
    expect(visualResolvedInstanceParams(changed, dialA)?.ticks).toBe(5)
    expect(changed.options.caption.active).toBe(false)
    const cleared = clearVisualOptionParam(accepted, 'ticks', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: ticks})
    const restored = resolveVisualEffectiveAppearance(snapshot, cleared)
    expect(restored.options.ticks.value).toBe(3)
    expect(restored.options.caption.active).toBe(true)

    const floatDeclaration = {...ticks, min: 0.1, max: 1, step: 0.2, default: 0.3}
    expect(isVisualOptionValueCompatible(floatDeclaration, 0.1)).toBe(true)
    expect(isVisualOptionValueCompatible(floatDeclaration, 0.3)).toBe(true)
    expect(isVisualOptionValueCompatible(floatDeclaration, 0.5)).toBe(true)
    expect(isVisualOptionValueCompatible(floatDeclaration, 0.7)).toBe(true)
    expect(isVisualOptionValueCompatible(floatDeclaration, 0.4)).toBe(false)
  })

  test('runtime validates numeric styles even for stale snapshots', () => {
    const base = snapshotWithPreset()
    const numeric = (property: string, unit: string, value: number, step: number) => ({
      id: 'size',
      type: 'number',
      label: 'size',
      min: 0,
      max: 10,
      step,
      default: value,
      unit,
      bindings: [{type: 'style', target: 'layout:player', instancePath: 'root/dial_a', contributionRef: layoutRef, part: 'lyrics.current', property}]
    })
    const styles = (option: ReturnType<typeof numeric>) => {
      const snapshot: VisualSelectionSnapshot = {...base, preset: {...base.preset!, options: [option] as never}}
      return visualStyleOverridesForLayout(resolveVisualEffectiveAppearance(snapshot, emptyComposition()), 'layout:player', layoutRef)
    }
    expect(styles(numeric('font-size', 'ratio', 1, 1))).toHaveLength(0)
    expect(styles(numeric('opacity', 'px', 1, 1))).toHaveLength(0)
    expect(styles(numeric('z-index', 'none', 0.5, 0.5))).toHaveLength(0)
    expect(styles(numeric('z-index', 'none', 2, 1))[0]?.value).toBe('2')
    expect(styles(numeric('gap', 'px', 6, 1))[0]?.value).toBe('6px')
  })

  test('surface style bindings stay restricted to the layout root and local styles keep target selectors', () => {
    const base = snapshotWithPreset()
    const options = [
      ...(base.preset!.options ?? []),
      {
        id: 'child_surface',
        type: 'color',
        label: 'child surface',
        default: '#ff0000',
        bindings: [{type: 'style', target: 'layout:player', instancePath: 'root/dial_a', contributionRef: layoutRef, part: 'surface', property: 'color'}]
      },
      {
        id: 'root_surface',
        type: 'color',
        label: 'root surface',
        default: '#102030',
        bindings: [{type: 'style', target: 'layout:player', instancePath: 'root', contributionRef: layoutRef, part: 'surface', property: 'background'}]
      }
    ] as never
    const snapshot: VisualSelectionSnapshot = {...base, preset: {...base.preset!, options}}
    const appearance = resolveVisualEffectiveAppearance(snapshot, emptyComposition())
    const rules = visualStyleOverridesForLayout(appearance, 'layout:player', layoutRef)
    expect(rules.some(rule => rule.part === 'surface' && rule.value === '#ff0000')).toBe(false)
    expect(rules).toContainEqual(expect.objectContaining({node: 'root', part: 'surface', property: 'background', value: '#102030'}))
    const css = compilePartRules(undefined, 'scope', rules)
    expect(css).not.toContain('{background:#102030}')
    expect(css).toContain('{color:#4fa3a5}')
    expect(css).not.toContain('color:#ff0000')

    const localCss = compilePartRules(undefined, 'scope', [
      {node: 'dial_a', part: 'lyrics.current', property: 'opacity', value: '0.5'},
      {node: 'dial_b', part: 'lyrics.current', property: 'opacity', value: '0.25'}
    ])
    expect(localCss).toContain('[data-presentation="scope"] [data-layout-id="dial_a"] .lyrics-scroll p.active{opacity:0.5}')
    expect(localCss).toContain('[data-presentation="scope"] [data-layout-id="dial_b"] .lyrics-scroll p.active{opacity:0.25}')
  })

  test('positive style enum declarations only emit valid alignment keywords', () => {
    const snapshot = snapshotWithPreset()
    const appearance = resolveVisualEffectiveAppearance(snapshot, emptyComposition())
    const rules = visualStyleOverridesForLayout(appearance, 'layout:player', layoutRef)
    const validAlignItems = new Set([
      'normal',
      'stretch',
      'center',
      'start',
      'end',
      'flex-start',
      'flex-end',
      'baseline',
      'first baseline',
      'last baseline',
      'self-start',
      'self-end',
      'safe center',
      'safe start',
      'safe end',
      'safe flex-start',
      'safe flex-end',
      'unsafe center',
      'unsafe start',
      'unsafe end',
      'unsafe flex-start',
      'unsafe flex-end'
    ])
    for (const rule of rules) {
      if (rule.property === 'align-items') expect(validAlignItems.has(rule.value)).toBe(true)
    }
  })
})
