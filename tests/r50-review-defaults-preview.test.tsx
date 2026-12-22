// @vitest-environment jsdom
import {readFile} from 'node:fs/promises'
import {cleanup, render} from '@testing-library/react'
import {afterEach, describe, expect, test} from 'vitest'
import {CompositionPreview} from '../src/features/settings/CompositionPreview'
import {
  clearScopedDraftOptionParam,
  normalizeVisualComposition,
  resolveEffectiveVisualParams,
  resolveVisualEffectiveAppearance,
  resolveVisualSelection,
  resolveVisualSurfaceLayout,
  restoreVisualScopeDraft,
  visualCompositionDraft,
  visualCompositionState,
  visualResolvedInstanceParams,
  withScopedDraftOptionParam,
  type VisualComposition,
  type VisualDocumentInput,
  type VisualExtension
} from '../src/features/visual/index'
import {normalizeVisualIntents} from '../src/features/visual/rules'

const ALL_PLATFORMS = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']
const manifest = JSON.parse(await readFile(`${process.cwd()}/plugins/visual/silver.classic/manifest.json`, 'utf8')) as Record<string, unknown>
const turntable = JSON.parse(await readFile(`${process.cwd()}/plugins/visual/silver.classic/widgets/turntable.json`, 'utf8')) as Record<string, unknown>

manifest.id = 'r50.review'
manifest.version = '1.0.0'
manifest.minAppVersion = '0.6.4'
manifest.contributes = {
  layouts: [{id: 'player', title: 'R50 review defaults', entry: 'layouts/player.json'}],
  widgets: [{id: 'dial', title: 'R50 review dial', entry: 'widgets/dial.json'}],
  presets: [{id: 'player', title: 'R50 review preset', entry: 'presets/player.json'}]
}

const layout = {
  schema: 1,
  surface: 'player',
  capabilities: ['visual.layout'],
  platforms: ALL_PLATFORMS,
  root: {
    type: 'column',
    id: 'root',
    gap: 'small',
    children: [
      {type: 'region', id: 'player.lyrics', accept: 'text.line', optional: true},
      {type: 'region', id: 'player.accessory', accept: 'widget', optional: true},
      {type: 'component', id: 'dial_a', ref: 'r50.review/widgets/dial'},
      {type: 'component', id: 'dial_b', ref: 'r50.review/widgets/dial'}
    ]
  }
}

const preset = {
  schema: 1,
  layout: 'r50.review/layouts/player',
  bindings: {'player.accessory': 'r50.review/widgets/dial'},
  params: {accent: '#101010', ticks: 36},
  capabilities: ['visual.presets'],
  platforms: ALL_PLATFORMS,
  options: [
    {
      id: 'accent',
      type: 'color',
      label: '强调色',
      bindings: [
        {type: 'component', target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'r50.review/widgets/dial', param: 'accent'},
        {type: 'component', target: 'layout:player', instancePath: 'root/dial_b', contributionRef: 'r50.review/widgets/dial', param: 'accent'},
        {type: 'style', target: 'layout:player', instancePath: 'root', contributionRef: 'r50.review/layouts/player', part: 'lyrics.currentText', property: 'color'}
      ]
    },
    {
      id: 'show_extra',
      type: 'boolean',
      label: '显示转盘区域',
      bindings: [{type: 'region', target: 'layout:player', instancePath: 'root/player.accessory', contributionRef: 'r50.review/layouts/player', region: 'player.accessory'}]
    }
  ]
}

const extensions: VisualExtension[] = [{manifest: manifest as never, grants: [{name: 'player.control'}], digest: 'r50-review-defaults-digest'}]
const documents = new Map<string, VisualDocumentInput>([
  ['r50.review/layouts/player', {digest: 'layout-digest', document: layout}],
  ['r50.review/widgets/dial', {digest: 'widget-digest', document: turntable}],
  ['r50.review/presets/player', {digest: 'preset-digest', document: preset}]
])

function snapshotFor() {
  return resolveVisualSelection({
    intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {preset: {kind: 'plugin', ref: 'r50.review/presets/player'}}}),
    extensions,
    documents,
    context: {platform: 'macos', device: 'desktop', reducedMotion: false}
  })
}

function emptyComposition(): VisualComposition {
  return normalizeVisualComposition({version: 1, params: {}, layouts: {}})
}

function optionDeclaration(snapshot: ReturnType<typeof snapshotFor>, id: string) {
  const option = snapshot.preset?.options?.find(item => item.id === id)
  if (!option) throw new Error(`missing option ${id}`)
  return option
}

afterEach(() => cleanup())

describe('R50 review: draft preview, apply and restore with default-less options', () => {
  test('preview and applied values preserve original presentation and only apply real overrides', () => {
    const snapshot = snapshotFor()
    const accent = optionDeclaration(snapshot, 'accent')
    const showExtra = optionDeclaration(snapshot, 'show_extra')
    expect(accent.default).toBeUndefined()
    expect(showExtra.default).toBeUndefined()

    const catalog = {available: [{reference: 'r50.review/widgets/dial', category: 'widgets', plugin: 'r50.review', title: 'R50 转盘', extension: {manifest}, document: turntable}]} as never
    let draft = visualCompositionDraft(snapshot.intents, emptyComposition(), 'device', 'desktop', {platform: 'macos'})
    const rendered = render(<CompositionPreview snapshot={snapshot} state={draft} device="desktop" catalog={catalog} target="layout:player" />)
    const sections = () => [...rendered.container.querySelectorAll('.visual-layout-component[data-ref="r50.review/widgets/dial"] section.visual-turntable')] as HTMLElement[]
    const styleText = () => [...rendered.container.querySelectorAll('style')].map(node => node.textContent ?? '').join('\n')

    expect(sections()).toHaveLength(2)
    expect(sections()[0].style.getPropertyValue('--tt-accent')).toBe('#101010')
    expect(sections()[1].style.getPropertyValue('--tt-accent')).toBe('#101010')
    expect(rendered.container.querySelector('[data-region="player.accessory"]')).toBeTruthy()
    expect(styleText()).not.toContain('color:#000000')

    draft = withScopedDraftOptionParam(draft, 'accent', '#ff0000', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: accent})
    draft = withScopedDraftOptionParam(draft, 'show_extra', false, {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: showExtra})
    rendered.rerender(<CompositionPreview snapshot={snapshot} state={draft} device="desktop" catalog={catalog} target="layout:player" />)
    expect(sections()).toHaveLength(2)
    expect(sections()[0].style.getPropertyValue('--tt-accent')).toBe('#ff0000')
    expect(sections()[1].style.getPropertyValue('--tt-accent')).toBe('#ff0000')
    expect(rendered.container.querySelector('[data-region="player.accessory"]')).toBeNull()
    expect(styleText()).toMatch(/color:#ff0000/)

    // Applying the draft keeps the same resolved values in the real surface path.
    const applied = visualCompositionState(draft.intents, draft.composition)
    const appliedAppearance = resolveVisualEffectiveAppearance(snapshot, applied.composition)
    expect(visualResolvedInstanceParams(appliedAppearance, {target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'r50.review/widgets/dial'})?.accent).toBe('#ff0000')
    expect(resolveEffectiveVisualParams(snapshot, applied.composition).accent).toBe('#ff0000')
    const appliedLayout = resolveVisualSurfaceLayout(snapshot, applied.composition, 'player')!
    expect(appliedLayout.appearance.regions['layout:player']).toEqual([expect.objectContaining({visible: false})])

    let cleared = clearScopedDraftOptionParam(draft, 'accent', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: accent})
    cleared = clearScopedDraftOptionParam(cleared, 'show_extra', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: showExtra})
    const restored = restoreVisualScopeDraft(cleared, {scope: 'device', device: 'desktop', platform: 'macos'})
    expect(restored.composition.optionParams).toBeUndefined()
    rendered.rerender(<CompositionPreview snapshot={snapshot} state={restored} device="desktop" catalog={catalog} target="layout:player" />)
    expect(sections()).toHaveLength(2)
    expect(sections()[0].style.getPropertyValue('--tt-accent')).toBe('#101010')
    expect(sections()[1].style.getPropertyValue('--tt-accent')).toBe('#101010')
    expect(rendered.container.querySelector('[data-region="player.accessory"]')).toBeTruthy()
    expect(styleText()).not.toContain('color:#000000')
    expect(styleText()).not.toContain('color:#ff0000')
  })
})
