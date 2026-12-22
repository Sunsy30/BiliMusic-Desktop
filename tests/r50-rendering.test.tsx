// @vitest-environment jsdom
import {readFile} from 'node:fs/promises'
import {cleanup, render} from '@testing-library/react'
import {afterEach, describe, expect, test} from 'vitest'
import {LayoutPresentationBoundary} from '../src/features/visual/LayoutPresentationBoundary'
import {FloatingLyricsLayoutView} from '../src/features/lyrics/FloatingLyricsLayoutView'
import {CompositionPreview} from '../src/features/settings/CompositionPreview'
import {buildFloatingLayoutModel, buildFloatingLayoutRequest, validateFloatingLayoutPayload} from '../src/features/lyrics/floatingLyricsLayout'
import {VisualLayoutView} from '../src/features/visual/VisualLayoutView'
import {normalizeVisualComposition, resolveEffectiveVisualParams, visualCompositionState, resolveVisualEffectiveAppearance, resolveVisualSurfaceLayout, withVisualOptionParam, type VisualComposition, type VisualDocumentInput, type VisualExtension} from '../src/features/visual/index'
import {normalizeVisualIntents, resolveVisualSelection, type VisualSelectionSnapshot} from '../src/features/visual/rules'

const ALL_PLATFORMS = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']
const manifest = JSON.parse(await readFile(`${process.cwd()}/plugins/visual/silver.classic/manifest.json`, 'utf8')) as Record<string, unknown>
const turntable = JSON.parse(await readFile(`${process.cwd()}/plugins/visual/silver.classic/widgets/turntable.json`, 'utf8')) as Record<string, unknown>

manifest.id = 'r50.render'
manifest.version = '1.0.0'
manifest.minAppVersion = '0.6.4'
manifest.contributes = {
  layouts: [{id: 'player', title: 'R50 播放页', entry: 'layouts/player.json'}],
  widgets: [{id: 'dial', title: 'R50 转盘', entry: 'widgets/dial.json'}],
  presets: [{id: 'player', title: 'R50 预设', entry: 'presets/player.json'}]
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
      {type: 'component', id: 'dial_a', ref: 'r50.render/widgets/dial'},
      {type: 'component', id: 'dial_b', ref: 'r50.render/widgets/dial'}
    ]
  }
}

const preset = {
  schema: 1,
  layout: 'r50.render/layouts/player',
  bindings: {'player.accessory': 'r50.render/widgets/dial'},
  params: {accent: '#101010', ticks: 36},
  capabilities: ['visual.presets'],
  platforms: ALL_PLATFORMS,
  options: [
    {
      id: 'accent',
      type: 'color',
      label: '强调色',
      default: '#4fa3a5',
      bindings: [
        {type: 'component', target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'r50.render/widgets/dial', param: 'accent'},
        {type: 'component', target: 'layout:player', instancePath: 'root/dial_b', contributionRef: 'r50.render/widgets/dial', param: 'accent'},
        {type: 'style', target: 'layout:player', instancePath: 'root', contributionRef: 'r50.render/layouts/player', part: 'lyrics.currentText', property: 'color'}
      ]
    },
    {
      id: 'ticks_a',
      type: 'number',
      label: '左侧刻度',
      default: 12,
      min: 0,
      max: 48,
      step: 1,
      bindings: [{type: 'component', target: 'layout:player', instancePath: 'root/dial_a', contributionRef: 'r50.render/widgets/dial', param: 'ticks'}]
    },
    {
      id: 'ticks_b',
      type: 'number',
      label: '右侧刻度',
      default: 30,
      min: 0,
      max: 48,
      step: 1,
      bindings: [{type: 'component', target: 'layout:player', instancePath: 'root/dial_b', contributionRef: 'r50.render/widgets/dial', param: 'ticks'}]
    },
    {
      id: 'show_extra',
      type: 'boolean',
      label: '显示转盘区域',
      default: true,
      bindings: [{type: 'region', target: 'layout:player', instancePath: 'root/player.accessory', contributionRef: 'r50.render/layouts/player', region: 'player.accessory'}]
    }
  ]
}

const extensions: VisualExtension[] = [{manifest: manifest as never, grants: [{name: 'player.control'}], digest: 'r50-render-digest'}]
const documents = new Map<string, VisualDocumentInput>([
  ['r50.render/layouts/player', {digest: 'layout-digest', document: layout}],
  ['r50.render/widgets/dial', {digest: 'widget-digest', document: turntable}],
  ['r50.render/presets/player', {digest: 'preset-digest', document: preset}]
])

function snapshotFor(): VisualSelectionSnapshot {
  return resolveVisualSelection({
    intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {preset: {kind: 'plugin', ref: 'r50.render/presets/player'}}}),
    extensions,
    documents,
    context: {platform: 'macos', device: 'desktop', reducedMotion: false}
  })
}

function emptyComposition(extra: Record<string, unknown> = {}): VisualComposition {
  return normalizeVisualComposition({version: 1, params: {}, layouts: {}, ...extra})
}

afterEach(() => cleanup())

describe('R50 layout surface rendering', () => {
  test('two component instances, local styles, optional regions and continuous updates share one mapping', () => {
    const snapshot = snapshotFor()
    expect(snapshot.preset?.options?.map(option => option.id)).toEqual(['accent', 'show_extra', 'ticks_a', 'ticks_b'])
    const accent = snapshot.preset!.options!.find(option => option.id === 'accent')!
    const ticksB = snapshot.preset!.options!.find(option => option.id === 'ticks_b')!
    const showExtra = snapshot.preset!.options!.find(option => option.id === 'show_extra')!
    const initial = resolveVisualSurfaceLayout(snapshot, emptyComposition(), 'player')!
    expect(initial).toBeDefined()
    const lyrics = (
      <div className="lyrics-scroll" data-testid="lyrics">
        <p className="active">
          <span className="lyric-original">当前歌词</span>
        </p>
      </div>
    )
    const view = (composition: VisualComposition) => {
      const resolved = resolveVisualSurfaceLayout(snapshot, composition, 'player')!
      return (
        <div>
          <VisualLayoutView
            snapshot={resolved.snapshot}
            layout={resolved.layout}
            layoutRef={resolved.layoutRef}
            layoutEntry={resolved.entry}
            origin={resolved.origin}
            surface={resolved.surface}
            params={resolved.params}
            appearance={resolved.appearance}
            preview
            previewWidth={1280}
            lyrics={lyrics}
            previewManifestFor={() => manifest as never}
          />
        </div>
      )
    }
    const rendered = render(view(emptyComposition()))
    const sections = () => [...rendered.container.querySelectorAll('.visual-layout-component[data-ref="r50.render/widgets/dial"] section.visual-turntable')] as HTMLElement[]
    expect(sections()).toHaveLength(2)
    expect(sections()[0].style.getPropertyValue('--tt-accent')).toBe('#4fa3a5')
    expect(sections()[1].style.getPropertyValue('--tt-accent')).toBe('#4fa3a5')
    expect(sections()[0].querySelectorAll('.visual-turntable-ticks i')).toHaveLength(12)
    expect(sections()[1].querySelectorAll('.visual-turntable-ticks i')).toHaveLength(30)
    expect(rendered.container.querySelector('[data-region="player.accessory"]')).toBeTruthy()
    const styleText = () => [...rendered.container.querySelectorAll('style')].map(node => node.textContent ?? '').join('\n')
    expect(styleText()).toMatch(/\[data-presentation="[^"]+"\] \[data-layout-id="root"\] \.lyrics-scroll p\.active \.lyric-original\{color:#4fa3a5\}/)
    const firstSection = sections()[0]
    const secondSection = sections()[1]

    const linked = withVisualOptionParam(emptyComposition(), 'accent', '#ff0000', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: accent})
    const withTicks = withVisualOptionParam(linked, 'ticks_b', 40, {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: ticksB})
    rendered.rerender(view(withTicks))
    expect(sections()).toHaveLength(2)
    expect(sections()[0] === firstSection).toBe(true)
    expect(sections()[1] === secondSection).toBe(true)
    expect(sections()[0].style.getPropertyValue('--tt-accent')).toBe('#ff0000')
    expect(sections()[1].style.getPropertyValue('--tt-accent')).toBe('#ff0000')
    expect(sections()[0].querySelectorAll('.visual-turntable-ticks i')).toHaveLength(12)
    expect(sections()[1].querySelectorAll('.visual-turntable-ticks i')).toHaveLength(40)
    expect(styleText()).toMatch(/color:#ff0000/)
    expect(styleText()).not.toMatch(/color:#4fa3a5/)
    expect(rendered.container.querySelector('[data-region="player.accessory"]')).toBeTruthy()

    const hidden = withVisualOptionParam(withTicks, 'show_extra', false, {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: showExtra})
    rendered.rerender(view(hidden))
    expect(rendered.container.querySelector('[data-region="player.accessory"]')).toBeNull()
    expect(sections()).toHaveLength(2)
    expect(sections()[0] === firstSection).toBe(true)
    expect(sections()[1] === secondSection).toBe(true)
  })

  test('style overrides stay scoped to their presentation boundary and target layout reference', () => {
    const accent = preset.options.find(option => option.id === 'accent')!
    const snapshot = snapshotFor()
    const composition = withVisualOptionParam(emptyComposition(), 'accent', '#00aa00', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: accent as never})
    const appearance = resolveVisualEffectiveAppearance(snapshot, composition)
    const rules = appearance.styles['layout:player'] ?? []
    expect(rules).toHaveLength(1)
    const renderedA = render(
      <LayoutPresentationBoundary styleOverrides={[{node: 'root', part: 'lyrics.currentText', property: 'color', value: '#00aa00'}]}>
        <div data-layout-id="root">A</div>
      </LayoutPresentationBoundary>
    )
    const renderedB = render(
      <LayoutPresentationBoundary styleOverrides={[{node: 'root', part: 'lyrics.currentText', property: 'color', value: '#0000ff'}]}>
        <div data-layout-id="root">B</div>
      </LayoutPresentationBoundary>
    )
    const styleA = renderedA.container.querySelector('style')?.textContent ?? ''
    const styleB = renderedB.container.querySelector('style')?.textContent ?? ''
    const scopeA = renderedA.container.querySelector('[data-presentation]')?.getAttribute('data-presentation')
    const scopeB = renderedB.container.querySelector('[data-presentation]')?.getAttribute('data-presentation')
    expect(scopeA).toBeTruthy()
    expect(scopeB).toBeTruthy()
    expect(scopeA === scopeB).toBe(false)
    expect(styleA).toContain(`[data-presentation="${scopeA}"]`)
    expect(styleA).toContain('color:#00aa00')
    expect(styleA).not.toContain('#0000ff')
    expect(styleB).toContain(`[data-presentation="${scopeB}"]`)
    expect(styleB).toContain('color:#0000ff')
    expect(styleB).not.toContain('#00aa00')
    expect(visualStyleRulesFor(composition, snapshot)).toHaveLength(1)
  })
  test('compiled local style selectors match their target node and sibling instance separately', () => {
    const rendered = render(
      <LayoutPresentationBoundary
        styleOverrides={[
          {node: 'dial_a', part: 'lyrics.current', property: 'color', value: '#ff0000'},
          {node: 'dial_b', part: 'lyrics.current', property: 'color', value: '#0000ff'}
        ]}
      >
        <div data-layout-id="dial_a">
          <div className="lyrics-scroll">
            <p className="active">A</p>
          </div>
        </div>
        <div data-layout-id="dial_b">
          <div className="lyrics-scroll">
            <p className="active">B</p>
          </div>
        </div>
      </LayoutPresentationBoundary>
    )
    const lines = [...rendered.container.querySelectorAll('.lyrics-scroll p.active')] as HTMLElement[]
    expect(lines).toHaveLength(2)
    expect(getComputedStyle(lines[0]).color).toBe('rgb(255, 0, 0)')
    expect(getComputedStyle(lines[1]).color).toBe('rgb(0, 0, 255)')
    const css = [...rendered.container.querySelectorAll('style')].map(node => node.textContent ?? '').join('\n')
    expect(css).toContain('[data-layout-id="dial_a"] .lyrics-scroll p.active{')
    expect(css).toContain('[data-layout-id="dial_b"] .lyrics-scroll p.active{')
  })

  test('CompositionPreview uses the same draft option mapping without remounting on continuous updates', () => {
    const snapshot = snapshotFor()
    const accent = snapshot.preset!.options!.find(option => option.id === 'accent')!
    const showExtra = snapshot.preset!.options!.find(option => option.id === 'show_extra')!
    const baseComposition = emptyComposition()
    const draft = (composition: VisualComposition) => visualCompositionState(snapshot.intents, composition)
    const catalog = {available: [{reference: 'r50.render/widgets/dial', category: 'widgets', plugin: 'r50.render', title: 'R50 转盘', extension: {manifest}, document: turntable}]} as never
    const rendered = render(<CompositionPreview snapshot={snapshot} state={draft(baseComposition)} device="desktop" catalog={catalog} target="layout:player" />)
    const sections = () => [...rendered.container.querySelectorAll('.visual-layout-component[data-ref="r50.render/widgets/dial"] section.visual-turntable')] as HTMLElement[]
    expect(sections()).toHaveLength(2)
    expect(sections()[0].style.getPropertyValue('--tt-accent')).toBe('#4fa3a5')
    expect(rendered.container.querySelector('[data-region="player.accessory"]')).toBeTruthy()
    const first = sections()[0]
    const second = sections()[1]
    const updated = withVisualOptionParam(withVisualOptionParam(baseComposition, 'accent', '#123456', {compositionRef: snapshot.preset!.reference, scope: 'device', device: 'desktop', platform: 'macos', declaration: accent}), 'show_extra', false, {
      compositionRef: snapshot.preset!.reference,
      scope: 'device',
      device: 'desktop',
      platform: 'macos',
      declaration: showExtra
    })
    rendered.rerender(<CompositionPreview snapshot={snapshot} state={draft(updated)} device="desktop" catalog={catalog} target="layout:player" />)
    expect(sections()).toHaveLength(2)
    expect(sections()[0] === first).toBe(true)
    expect(sections()[1] === second).toBe(true)
    expect(sections()[0].style.getPropertyValue('--tt-accent')).toBe('#123456')
    expect(rendered.container.querySelector('[data-region="player.accessory"]')).toBeNull()
    expect([...rendered.container.querySelectorAll('style')].map(node => node.textContent ?? '').join('\n')).toMatch(/color:#123456/)
  })

  test('floating lyrics window carries option styles/regions through layout model and request payload', () => {
    const floatManifest = {
      format: 'bmplugin/1',
      id: 'r50.float',
      version: '1.0.0',
      hostApiVersion: 2,
      minAppVersion: '0.6.4',
      platforms: ALL_PLATFORMS,
      entry: null,
      permissions: [],
      contributes: {
        layouts: [{id: 'floating', title: 'R50 悬浮', entry: 'layouts/floating.json'}],
        presets: [{id: 'player', title: 'R50 悬浮预设', entry: 'presets/player.json'}]
      }
    }
    const floatLayout = {
      schema: 1,
      surface: 'floating-lyrics',
      capabilities: ['visual.layout'],
      platforms: ALL_PLATFORMS,
      root: {
        type: 'column',
        id: 'root',
        children: [
          {type: 'region', id: 'lyrics.title', accept: 'title', optional: true},
          {type: 'region', id: 'lyrics.content', accept: 'text.line', grow: 1}
        ]
      }
    }
    const floatPreset = {
      schema: 1,
      layout: 'r50.float/layouts/floating',
      capabilities: ['visual.presets'],
      platforms: ALL_PLATFORMS,
      options: [
        {
          id: 'title_color',
          type: 'color',
          label: '标题色',
          default: '#abcdef',
          bindings: [{type: 'style', target: 'layout:floating-lyrics', instancePath: 'root', contributionRef: 'r50.float/layouts/floating', part: 'heading.primary', property: 'color'}]
        },
        {
          id: 'show_title',
          type: 'boolean',
          label: '显示标题',
          default: true,
          bindings: [{type: 'region', target: 'layout:floating-lyrics', instancePath: 'root/lyrics.title', contributionRef: 'r50.float/layouts/floating', region: 'lyrics.title'}]
        }
      ]
    }
    const floatExtensions: VisualExtension[] = [{manifest: floatManifest as never, grants: [], digest: 'float-digest'}]
    const floatDocuments = new Map<string, VisualDocumentInput>([
      ['r50.float/layouts/floating', {digest: 'float-layout', document: floatLayout}],
      ['r50.float/presets/player', {digest: 'float-preset', document: floatPreset}]
    ])
    const snapshot = resolveVisualSelection({
      intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {preset: {kind: 'plugin', ref: 'r50.float/presets/player'}}}),
      extensions: floatExtensions,
      documents: floatDocuments,
      context: {platform: 'macos', device: 'desktop', reducedMotion: false}
    })
    const titleColor = snapshot.preset!.options!.find(option => option.id === 'title_color')!
    const showTitle = snapshot.preset!.options!.find(option => option.id === 'show_title')!
    let composition = withVisualOptionParam(normalizeVisualComposition({version: 1, params: {}, layouts: {}}), 'title_color', '#00ff00', {compositionRef: snapshot.preset!.reference, scope: 'global', declaration: titleColor})
    composition = withVisualOptionParam(composition, 'show_title', false, {compositionRef: snapshot.preset!.reference, scope: 'global', declaration: showTitle})
    const model = buildFloatingLayoutModel(snapshot, composition)
    expect(model).toBeDefined()
    expect(model?.styles).toContainEqual(expect.objectContaining({node: 'root', part: 'heading.primary', property: 'color', value: '#00ff00'}))
    expect(model?.root.children?.find(child => child.id === 'lyrics.title')?.hidden).toBe(true)
    const params = resolveEffectiveVisualParams(snapshot, composition)
    expect(params.title_color).toBe('#00ff00')
    const request = buildFloatingLayoutRequest(snapshot, composition)
    expect(request?.styles).toContainEqual(expect.objectContaining({node: 'root', part: 'heading.primary', property: 'color', value: '#00ff00'}))
    const payload = validateFloatingLayoutPayload({
      target: 'layout:floating-lyrics',
      source: 'preset',
      reference: 'r50.float/layouts/floating',
      plugin: 'r50.float',
      id: 'floating',
      digest: 'float-digest',
      root: model!.root,
      widgets: [],
      ...(model!.styles ? {styles: model!.styles} : {})
    })
    expect(payload).not.toBeNull()
    expect(payload?.styles).toContainEqual(expect.objectContaining({part: 'heading.primary', property: 'color', value: '#00ff00'}))
    expect(
      validateFloatingLayoutPayload({target: 'layout:floating-lyrics', source: 'preset', reference: 'r50.float/layouts/floating', plugin: 'r50.float', id: 'floating', digest: 'float-digest', root: model!.root, widgets: [], styles: [{node: 'root', part: 'heading.primary', property: 'color', value: 'red; color: blue'}]})
    ).toBeUndefined()
    const rendered = render(<FloatingLyricsLayoutView layout={model!} title="测试标题" artist="测试歌手" lyrics={<span>歌词</span>} originalLyrics={<span>歌词</span>} translation="翻译" params={params} />)
    expect(rendered.container.querySelector('[data-region="lyrics.title"]')).toBeNull()
    expect(rendered.container.querySelector('style')?.textContent ?? '').toMatch(/color:#00ff00/)
    expect(rendered.container.querySelector('[data-region="lyrics.content"]')).toBeTruthy()
  })
})

function visualStyleRulesFor(composition: VisualComposition, snapshot: VisualSelectionSnapshot) {
  const resolved = resolveVisualSurfaceLayout(snapshot, composition, 'player')!
  return resolved.appearance.styles[resolved.target] ?? []
}
