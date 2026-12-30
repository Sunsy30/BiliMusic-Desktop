// @vitest-environment jsdom
import {cleanup, fireEvent, render, waitFor} from '@testing-library/react'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {afterEach, describe, expect, test, vi} from 'vitest'
import type {LyricLine} from '../src/domain/lyrics'
import type {VisualDocumentInput, VisualEffectiveEntry, VisualExtension, VisualSelectionSnapshot} from '../src/features/visual/rules'
import type {VisualComposition} from '../src/features/visual/composition'
import type {VisualLayoutDocument} from '../src/features/visual/layout'
import type {FloatingLyricsLayout} from '../src/features/lyrics/floatingLyricsLayout'

const mocks = vi.hoisted(() => {
  const playerState = {
    current: {id: 'track:pr08', title: '测试歌曲', artist: '测试歌手', coverUrl: '', liked: false, durationSeconds: 180},
    status: 'playing',
    progressSeconds: 12,
    durationSeconds: 180,
    volume: 0.5,
    muted: false,
    queue: [{id: 'track:pr08', title: '测试歌曲', artist: '测试歌手', coverUrl: '', liked: false, durationSeconds: 180}],
    occurrences: null as unknown,
    queueSource: null as unknown,
    queueOpen: false,
    shuffled: false,
    repeatMode: 'off',
    rate: 1,
    session: 1,
    calls: [] as unknown[],
    previous: () => {
      playerState.calls.push('previous')
    },
    next: () => {
      playerState.calls.push('next')
    },
    toggle: () => {
      playerState.calls.push('toggle')
      playerState.status = playerState.status === 'playing' ? 'paused' : 'playing'
    },
    toggleQueue: () => {
      playerState.calls.push('toggleQueue')
    },
    seek: (seconds: number) => {
      playerState.calls.push(['seek', seconds])
    },
    setVolume: (value: number) => {
      playerState.volume = value
      playerState.calls.push(['volume', value])
    },
    setRate: (value: number) => {
      playerState.rate = value
    },
    cyclePlaybackMode: () => {
      playerState.calls.push('cycle')
    },
    playFromList: () => Promise.resolve()
  }
  const listeners = new Set<() => void>()
  const usePlayerStore = Object.assign((selector: (state: typeof playerState) => unknown) => selector(playerState), {
    getState: () => playerState,
    setState: (patch: Partial<typeof playerState>) => {
      Object.assign(playerState, patch)
      for (const listener of listeners) listener()
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  })
  return {playerState, usePlayerStore}
})

vi.mock('../src/features/player/playerStore', () => ({
  logicalPlaybackIdentity: () => mocks.playerState.session,
  playbackSessionKey: () => `session:${mocks.playerState.session}`,
  playbackClock: () => mocks.playerState.progressSeconds,
  usePlayerStore: mocks.usePlayerStore
}))

vi.mock('../src/services/desktopApi', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/desktopApi')>()
  return {
    ...actual,
    setMiniPlayerPanel: () => Promise.resolve()
  }
})

const {normalizeVisualIntents, resolveVisualSelection} = await import('../src/features/visual/rules')
const {compileVisualLayout, expandVisualLayoutDocument} = await import('../src/features/visual/layout')
const {collectVisualParamInstances, resolveVisualInstanceParams, withVisualInstanceParam} = await import('../src/features/visual/instanceParams')
const {resolveVisualEffectiveAppearance, withVisualOptionParam} = await import('../src/features/visual/optionBindings')
const {emptyVisualComposition} = await import('../src/features/visual/compositionModel')
const {setVisualComposition, visualCompositionState} = await import('../src/features/visual/composition')
const {installVisualHost, refreshVisualExtensions, setVisualPreference, whenVisualSelectionSettled, getVisualSelection} = await import('../src/features/visual/host')
const {createVisualPresenter} = await import('../src/features/visual/presentation')
const {VisualLayoutView} = await import('../src/features/visual/VisualLayoutView')
const {LayoutPresentationBoundary} = await import('../src/features/visual/LayoutPresentationBoundary')
const {compilePartRules} = await import('../src/features/visual/layoutPartRules')
const {MiniPlayer} = await import('../src/features/player/MiniPlayer')
const {resolveVisualSurface, resolveVisualSurfaceLayout} = await import('../src/features/visual/layoutSurface')
const {PluginLyricsStage} = await import('../src/features/lyrics/PluginLyricsStage')
const {FloatingLyricsSurface} = await import('../src/features/lyrics/FloatingLyricsWindow')
const {resolveLyricStage} = await import('../src/features/lyrics/lyricStageRuntime')
const {CompositionPreview} = await import('../src/features/settings/CompositionPreview')

const PLATFORMS = ['macos', 'windows', 'linux', 'ios', 'android', 'harmony']

if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: () => ({matches: false, media: '', onchange: null, addListener: () => undefined, removeListener: () => undefined, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false})
  })
}

function resetPlayer() {
  Object.assign(mocks.playerState, {
    status: 'playing',
    progressSeconds: 12,
    durationSeconds: 180,
    volume: 0.5,
    calls: []
  })
}

function memoryStorage() {
  const store = new Map<string, string>()
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, String(value))
    },
    removeItem: (key: string) => {
      store.delete(key)
    }
  }
}

afterEach(() => {
  cleanup()
  setVisualComposition(emptyVisualComposition())
})

const turntableFixture = JSON.parse(readFileSync(resolve(process.cwd(), 'plugins/visual/clear.dream/widgets/turntable.json'), 'utf8')) as Record<string, unknown>

describe('PR-08 regressions: R-BUG-2 inline plugin widgets without preset.bindings', () => {
  test('renders inline plugin widget and nested sub-widget without preset.bindings and resolves R48 params + R50 options', () => {
    resetPlayer()
    const dialWidget = {
      ...structuredClone(turntableFixture),
      platforms: PLATFORMS,
      surfaces: ['player', 'compact-player', 'mini-player'],
      accessibleName: '内联转盘'
    }
    const wrapperWidget = {
      schema: 1,
      surfaces: ['player'],
      regions: ['player.accessory'],
      minSize: {width: 72, height: 72},
      idealSize: {width: 96, height: 96},
      focusable: false,
      platforms: PLATFORMS,
      capabilities: ['visual.widgets', 'visual.layout'],
      accessibleName: '外层容器小组件',
      root: {
        type: 'column',
        id: 'wrap_root',
        children: [{type: 'widget', id: 'nested_dial', ref: 'inline.pkg/widgets/dial'}]
      }
    }
    const layoutDoc = {
      schema: 1,
      surface: 'player',
      platforms: PLATFORMS,
      capabilities: ['visual.layout'],
      root: {
        type: 'column',
        id: 'root',
        children: [
          {type: 'region', id: 'player.back', accept: 'control'},
          {type: 'region', id: 'player.transport', accept: 'control'},
          {type: 'component', id: 'inline_dial', ref: 'inline.pkg/widgets/dial'},
          {type: 'widget', id: 'inline_wrap', ref: 'inline.pkg/widgets/wrapper'}
        ]
      }
    }
    const presetDoc = {
      schema: 1,
      platforms: PLATFORMS,
      capabilities: ['visual.presets'],
      layout: 'inline.pkg/layouts/player',
      bindings: {},
      options: [
        {
          id: 'dial_accent',
          type: 'color',
          label: '转盘颜色',
          default: '#225588',
          bindings: [
            {
              type: 'component',
              target: 'layout:player',
              instancePath: 'root/inline_dial',
              contributionRef: 'inline.pkg/widgets/dial',
              param: 'accent'
            }
          ]
        }
      ]
    }
    const manifest: VisualExtension['manifest'] = {
      id: 'inline.pkg',
      version: '1.0.0',
      hostApiVersion: 2,
      platforms: PLATFORMS,
      permissions: [{name: 'player.control'}],
      dependencies: [],
      contributes: {
        layouts: [{id: 'player', title: '内联布局', entry: 'layouts/player.json'}],
        widgets: [
          {id: 'dial', title: '内联转盘', entry: 'widgets/dial.json'},
          {id: 'wrapper', title: '容器小组件', entry: 'widgets/wrapper.json'}
        ],
        presets: [{id: 'player', title: '内联预设', entry: 'presets/player.json'}]
      }
    }
    const extensions: VisualExtension[] = [{manifest, grants: [{name: 'player.control'}], digest: 'inline-digest'}]
    const documents = new Map<string, VisualDocumentInput>([
      ['inline.pkg/layouts/player', {digest: 'inline-digest', document: layoutDoc}],
      ['inline.pkg/widgets/dial', {digest: 'inline-digest', document: dialWidget}],
      ['inline.pkg/widgets/wrapper', {digest: 'inline-digest', document: wrapperWidget}],
      ['inline.pkg/presets/player', {digest: 'inline-digest', document: presetDoc}]
    ])

    const snapshot = resolveVisualSelection({
      intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {preset: {kind: 'plugin', ref: 'inline.pkg/presets/player'}}}),
      extensions,
      documents,
      context: {platform: 'macos', device: 'desktop', reducedMotion: false}
    })

    // No preset.bindings exist, yet both direct and nested transitive widgets are exposed in snapshot.components.
    expect(snapshot.entries.some(entry => entry.category === 'widgets')).toBe(false)
    expect(snapshot.components?.['inline.pkg/widgets/dial']).toMatchObject({kind: 'plugin', category: 'widgets', reference: 'inline.pkg/widgets/dial'})
    expect(snapshot.components?.['inline.pkg/widgets/wrapper']).toMatchObject({kind: 'plugin', category: 'widgets', reference: 'inline.pkg/widgets/wrapper'})

    // R48 instance collection discovers the inline widget without any region binding.
    const instances = collectVisualParamInstances(snapshot)
    const inlineInstance = instances.find(item => item.instancePath === 'root/inline_dial' && item.contributionRef === 'inline.pkg/widgets/dial')
    expect(inlineInstance?.stable).toBe(true)

    // R48 direct instance override resolves on the inline widget.
    const r48Composition = withVisualInstanceParam(emptyVisualComposition(), {compositionRef: snapshot.preset!.reference, target: 'layout:player', instancePath: 'root/inline_dial', contributionRef: 'inline.pkg/widgets/dial', param: 'accent'}, '#11aa44', {scope: 'device', device: 'desktop', platform: 'macos'})
    const r48Resolved = resolveVisualInstanceParams(snapshot, r48Composition).find(item => item.identity.instancePath === 'root/inline_dial' && item.identity.param === 'accent')
    expect(r48Resolved?.value).toBe('#11aa44')
    expect(r48Resolved?.source).toBe('override')

    // R50 option binding resolves and propagates into rendered inline widget!
    const option = snapshot.preset!.options!.find(item => item.id === 'dial_accent')!
    const r50Composition = withVisualOptionParam(emptyVisualComposition(), 'dial_accent', '#ee3377', {
      compositionRef: snapshot.preset!.reference,
      scope: 'device',
      device: 'desktop',
      platform: 'macos',
      declaration: option
    })
    const appearance = resolveVisualEffectiveAppearance(snapshot, r50Composition)
    const compiled = compileVisualLayout(layoutDoc)
    expect(compiled.ok).toBe(true)
    if (!compiled.ok) return

    const view = render(<VisualLayoutView snapshot={snapshot} layout={compiled.layout} layoutRef="inline.pkg/layouts/player" surface="player" appearance={appearance} preview previewWidth={1024} previewManifestFor={() => manifest} />)
    const directDial = view.container.querySelector('[data-layout-id="inline_dial"] section.visual-turntable') as HTMLElement | null
    const nestedDial = view.container.querySelector('[data-layout-id="inline_wrap"] [data-layout-id="nested_dial"] section.visual-turntable') as HTMLElement | null
    expect(directDial).not.toBeNull()
    expect(nestedDial).not.toBeNull()
    expect(directDial?.style.getPropertyValue('--tt-accent')).toBe('#ee3377')
  })
})

describe('PR-08 regressions: R-BUG-9 safety rail on derived and user-hidden layouts', () => {
  test('R40 derived layout hiding player.back/player.transport keeps safety controls and reset entry', () => {
    resetPlayer()
    const derivedRaw = {
      schema: 1,
      surface: 'player',
      base: 'builtin/player@1',
      platforms: PLATFORMS,
      capabilities: ['visual.layout'],
      adjustments: [
        {op: 'hide', region: 'player.back'},
        {op: 'hide', region: 'player.transport'}
      ]
    }
    const expanded = expandVisualLayoutDocument(derivedRaw)
    expect(expanded.ok).toBe(true)
    if (!expanded.ok) return

    const entry: VisualEffectiveEntry = {
      target: 'layout:player',
      kind: 'plugin',
      source: 'global',
      reference: 'derived.pkg/layouts/player',
      plugin: 'derived.pkg',
      category: 'layouts',
      id: 'player',
      title: '派生隐藏布局',
      digest: 'derived-digest',
      base: expanded.base,
      document: expanded.document as unknown as Readonly<Record<string, unknown>>
    }
    const snapshot: VisualSelectionSnapshot = {
      revision: 1,
      platform: 'macos',
      device: 'desktop',
      reducedMotion: false,
      intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}}),
      entries: [entry],
      byTarget: {'layout:player': entry},
      conflicts: []
    }
    const onBack = vi.fn()
    const onReset = vi.fn()
    const view = render(<VisualLayoutView snapshot={snapshot} layout={expanded.document} layoutRef="derived.pkg/layouts/player" layoutEntry={entry} surface="player" callbacks={{onBack}} onReset={onReset} preview previewWidth={1024} lyrics={<div>歌词</div>} />)
    expect(view.container.querySelector('.visual-layout-safety')).not.toBeNull()
    expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:play"]')).not.toBeNull()
    expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:previous"]')).not.toBeNull()
    expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:next"]')).not.toBeNull()
    const resetButton = view.getByRole('button', {name: '恢复默认搭配'})
    fireEvent.click(resetButton)
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  test('standalone plugin layout missing back or play restores missing safety control and reset entry, while healthy standalone omits safety rail', () => {
    resetPlayer()
    const makeLayout = (children: unknown[]) => ({
      schema: 1,
      surface: 'player',
      platforms: PLATFORMS,
      capabilities: ['visual.layout'],
      root: {type: 'column', id: 'root', children}
    })
    const incompleteDoc = makeLayout([{type: 'region', id: 'player.lyrics', accept: 'text.line'}])
    const healthyDoc = makeLayout([
      {type: 'region', id: 'player.back', accept: 'control'},
      {type: 'region', id: 'player.transport', accept: 'control'},
      {type: 'region', id: 'player.lyrics', accept: 'text.line'}
    ])
    const makeSnapshot = (doc: Record<string, unknown>): {snapshot: VisualSelectionSnapshot; entry: VisualEffectiveEntry; layout: VisualLayoutDocument} => {
      const compiled = compileVisualLayout(doc)
      if (!compiled.ok) throw new Error('compile failed')
      const entry: VisualEffectiveEntry = {
        target: 'layout:player',
        kind: 'plugin',
        source: 'global',
        reference: 'standalone.pkg/layouts/player',
        plugin: 'standalone.pkg',
        category: 'layouts',
        id: 'player',
        title: '独立布局',
        digest: 'standalone-digest',
        document: doc
      }
      return {
        entry,
        layout: compiled.layout,
        snapshot: {
          revision: 1,
          platform: 'macos',
          device: 'desktop',
          reducedMotion: false,
          intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}}),
          entries: [entry],
          byTarget: {'layout:player': entry},
          conflicts: []
        }
      }
    }

    const onReset = vi.fn()
    const incomplete = makeSnapshot(incompleteDoc)
    const viewIncomplete = render(<VisualLayoutView snapshot={incomplete.snapshot} layout={incomplete.layout} layoutRef="standalone.pkg/layouts/player" layoutEntry={incomplete.entry} surface="player" callbacks={{onBack: vi.fn()}} onReset={onReset} preview previewWidth={1024} />)
    expect(viewIncomplete.container.querySelector('.visual-layout-safety')).not.toBeNull()
    expect(viewIncomplete.container.querySelector('.visual-layout-safety-controls [data-focus="visual:play"]')).not.toBeNull()
    expect(viewIncomplete.container.querySelector('.visual-layout-safety-controls [data-focus="visual:back"]')).not.toBeNull()
    expect(viewIncomplete.queryByRole('button', {name: '恢复默认搭配'})).not.toBeNull()
    viewIncomplete.unmount()

    // User hides a region via composition adjustments on a healthy standalone layout -> safety rail stays available.
    const healthy = makeSnapshot(healthyDoc)
    const adjustedComposition: VisualComposition = {
      ...emptyVisualComposition(),
      adjustments: {
        'global|layout:player|standalone.pkg/layouts/player': [{op: 'hide', region: 'player.transport'}]
      }
    }
    const resolvedAdjusted = resolveVisualSurfaceLayout(healthy.snapshot, adjustedComposition, 'player')!
    const viewAdjusted = render(<VisualLayoutView snapshot={healthy.snapshot} layout={resolvedAdjusted.layout} layoutRef={resolvedAdjusted.layoutRef} layoutEntry={resolvedAdjusted.entry} composition={adjustedComposition} surface="player" callbacks={{onBack: vi.fn()}} onReset={onReset} preview previewWidth={1024} />)
    expect(viewAdjusted.container.querySelector('.visual-layout-safety')).not.toBeNull()
    expect(viewAdjusted.container.querySelector('.visual-layout-safety-controls [data-focus="visual:play"]')).not.toBeNull()
    expect(viewAdjusted.queryByRole('button', {name: '恢复默认搭配'})).not.toBeNull()
    viewAdjusted.unmount()

    // Healthy standalone layout with reachable back and play omits safety clutter.
    const viewHealthy = render(<VisualLayoutView snapshot={healthy.snapshot} layout={healthy.layout} layoutRef="standalone.pkg/layouts/player" layoutEntry={healthy.entry} surface="player" callbacks={{onBack: vi.fn()}} onReset={onReset} preview previewWidth={1024} />)
    expect(viewHealthy.container.querySelector('.visual-layout-safety')).toBeNull()
  })
})

describe('PR-08 regressions: R-BUG-13 nested presentation boundary isolation and single surface.background', () => {
  test('nested LayoutPresentationBoundary prevents outer override rules from leaking into inner boundary', () => {
    const view = render(
      <LayoutPresentationBoundary presentation={{rules: [{part: 'playPause', set: {color: '#ff0000'}}]}} styleOverrides={[{node: 'root', part: 'playPause', property: 'background', value: '#112233'}]}>
        <div data-layout-id="root">
          <button type="button" data-visual-control="playPause" data-case="outer">
            Outer
          </button>
          <LayoutPresentationBoundary presentation={{rules: [{part: 'playPause', set: {color: '#00aa00'}}]}}>
            <div data-layout-id="root">
              <button type="button" data-visual-control="playPause" data-case="inner">
                Inner
              </button>
            </div>
          </LayoutPresentationBoundary>
        </div>
      </LayoutPresentationBoundary>
    )

    const outerButton = view.container.querySelector('[data-case="outer"]') as HTMLButtonElement
    const innerButton = view.container.querySelector('[data-case="inner"]') as HTMLButtonElement
    const boundaries = view.container.querySelectorAll('.presentation-boundary')
    const outerStyle = boundaries[0].querySelector(':scope > style')?.textContent ?? ''

    expect(getComputedStyle(outerButton).color).toBe('rgb(255, 0, 0)')
    expect(getComputedStyle(outerButton).backgroundColor).toBe('rgb(17, 34, 51)')
    expect(getComputedStyle(innerButton).color).toBe('rgb(0, 170, 0)')
    expect(getComputedStyle(innerButton).backgroundColor).not.toBe('rgb(17, 34, 51)')
    expect(outerStyle).toContain(':not([data-presentation-isolated~=')
  })

  test('MiniPlayer renders mini-player accessory outside mini-player-window presentation boundary', async () => {
    resetPlayer()
    const windowSurface = resolveVisualSurfaceLayout(undefined, undefined, 'mini-player-window')!
    const themedWindowSurface = {
      ...windowSurface,
      appearance: {
        ...windowSurface.appearance,
        styles: {
          [windowSurface.target]: [{layoutTarget: windowSurface.target, layoutRef: windowSurface.layoutRef, node: 'mini.window', part: 'playPause', property: 'color', value: '#ff0000'}]
        }
      }
    }
    const miniDoc = {
      schema: 1,
      surface: 'mini-player',
      platforms: PLATFORMS,
      capabilities: ['visual.layout'],
      root: {
        type: 'column',
        id: 'mini_inner',
        children: [{type: 'region', id: 'player.transport', accept: 'control'}]
      }
    }
    const miniEntry: VisualEffectiveEntry = {
      target: 'layout:mini-player',
      kind: 'plugin',
      source: 'global',
      reference: 'mini.pkg/layouts/mini',
      plugin: 'mini.pkg',
      category: 'layouts',
      id: 'mini',
      title: '迷你布局',
      digest: 'mini-digest',
      document: miniDoc
    }
    const miniSnapshot: VisualSelectionSnapshot = {
      revision: 1,
      platform: 'macos',
      device: 'desktop',
      reducedMotion: false,
      intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}}),
      entries: [miniEntry],
      byTarget: {'layout:mini-player': miniEntry},
      conflicts: []
    }
    const layoutSurface = resolveVisualSurface(miniSnapshot, emptyVisualComposition(), ['layout:mini-player'], 'mini-player')!

    const queryClient = new QueryClient({defaultOptions: {queries: {retry: false}}})
    const view = render(
      <QueryClientProvider client={queryClient}>
        <MiniPlayer busy={false} onRestore={vi.fn()} onFavorite={vi.fn()} favoritePending={false} onError={vi.fn()} windowSurface={themedWindowSurface} layoutSurface={layoutSurface} />
      </QueryClientProvider>
    )
    fireEvent.click(view.getByRole('button', {name: '音量'}))
    await waitFor(() => expect(view.container.querySelector('.mini-volume-accessory [data-visual-layout="mini-player"]')).not.toBeNull())
    const accessory = view.container.querySelector('.mini-volume-accessory') as HTMLElement
    // Accessory must NOT be a descendant of the outer mini-player-window presentation-boundary.
    expect(accessory.closest('.presentation-boundary')).toBeNull()
  })

  test('surface.background override is painted only on outer .visual-layout-surface and never duplicated in presentation boundary style', () => {
    resetPlayer()
    const css = compilePartRules(undefined, 'alpha-scope', [
      {node: 'root', part: 'surface', property: 'background', value: 'rgba(16, 32, 48, 0.5)'},
      {node: 'root', part: 'surface', property: 'color', value: '#eef6ff'}
    ])
    expect(css).not.toContain('rgba(16, 32, 48, 0.5)')
    expect(css).toContain('color:#eef6ff')

    const surfaceLayout = resolveVisualSurfaceLayout(undefined, undefined, 'player')!
    const themedAppearance = {
      ...surfaceLayout.appearance,
      styles: {
        [surfaceLayout.target]: [
          {layoutTarget: surfaceLayout.target, layoutRef: surfaceLayout.layoutRef, node: 'player.page', part: 'surface', property: 'background', value: 'rgba(16, 32, 48, 0.5)'},
          {layoutTarget: surfaceLayout.target, layoutRef: surfaceLayout.layoutRef, node: 'player.page', part: 'surface', property: 'color', value: '#eef6ff'}
        ]
      }
    }
    const view = render(<VisualLayoutView layout={surfaceLayout.layout} layoutRef={surfaceLayout.layoutRef} layoutEntry={surfaceLayout.entry} surface="player" appearance={themedAppearance} preview previewWidth={1024} />)
    const surface = view.container.querySelector('.visual-layout-surface') as HTMLElement
    const boundary = view.container.querySelector('.presentation-boundary') as HTMLElement
    const boundaryCss = boundary.querySelector('style')?.textContent ?? ''
    expect(surface.style.background).toBe('rgba(16, 32, 48, 0.5)')
    expect(boundaryCss).not.toContain('background:')
    expect(boundaryCss).toContain('color:#eef6ff')
  })
})

describe('PR-08 regressions: R-BUG-14 decoration-only lyric stage keeps built-in WordLyric styles', () => {
  test('lyrics.css only suppresses stage-owned [data-stage-word] spans and LyricsView gates .lyrics-scroll data-lyric-stage on stageTextActive', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/styles/components/lyrics.css'), 'utf8')
    const tsx = readFileSync(resolve(process.cwd(), 'src/features/lyrics/LyricsView.tsx'), 'utf8')
    expect(css).toContain('.lyrics-scroll[data-lyric-stage] .lyric-word[data-stage-word]')
    expect(css).toContain('.lyrics-scroll[data-lyric-stage] .lyric-original[data-stage-line]:not([data-stage-active]) .lyric-word[data-stage-word]')
    expect(css).not.toMatch(/\.lyrics-scroll\[data-lyric-stage\]\s+\.lyric-word\s*\{[^}]*background-image:none/)
    expect(tsx).toContain('const stageTextState = lyricStageState(stageTextActive, stageSelection.reducedMotion)')
    expect(tsx).toContain('data-lyric-stage={stageTextState}')
  })

  test('decoration-only lyric stage effect does not set data-lyric-stage on .lyrics-scroll while primary text effect does', async () => {
    resetPlayer()
    const bgDoc = {
      schema: 1,
      match: {role: 'background'},
      driver: 'lyrics.clock',
      platforms: PLATFORMS,
      capabilities: ['visual.keyframes', 'lyrics.clock'],
      tracks: [
        {
          target: 'background',
          property: 'opacity',
          keys: [
            [0, 0.3],
            [1, 0.8]
          ]
        }
      ]
    }
    const wordDoc = {
      schema: 1,
      match: {role: 'text.word'},
      driver: 'lyrics.clock',
      platforms: PLATFORMS,
      capabilities: ['visual.keyframes', 'lyrics.clock'],
      tracks: [
        {
          target: 'text.word',
          property: 'opacity',
          keys: [
            [0, 0.3],
            [1, 1]
          ]
        }
      ]
    }
    const manifest: VisualExtension['manifest'] = {
      id: 'deco.pkg',
      version: '1.0.0',
      hostApiVersion: 2,
      platforms: PLATFORMS,
      contributes: {
        effects: [
          {id: 'bg-only', title: '纯背景装饰', entry: 'effects/bg-only.json'},
          {id: 'word-stage', title: '主文本舞台', entry: 'effects/word-stage.json'}
        ]
      }
    }
    const makeSnapshot = (effectId: string, doc: Record<string, unknown>): VisualSelectionSnapshot => {
      const entry: VisualEffectiveEntry = {
        target: 'region:player.lyrics',
        kind: 'plugin',
        source: 'global',
        reference: `deco.pkg/effects/${effectId}`,
        plugin: 'deco.pkg',
        category: 'effects',
        id: effectId,
        title: effectId,
        digest: 'deco-digest',
        document: doc
      }
      return {
        revision: 1,
        platform: 'macos',
        device: 'desktop',
        reducedMotion: false,
        intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}}),
        entries: [entry],
        byTarget: {'region:player.lyrics': entry},
        conflicts: []
      }
    }
    const catalog = {
      available: [
        {reference: 'deco.pkg/effects/bg-only', category: 'effects', plugin: 'deco.pkg', title: 'bg', digest: 'deco-digest', extension: {manifest, grants: [], digest: 'deco-digest'}, document: bgDoc},
        {reference: 'deco.pkg/effects/word-stage', category: 'effects', plugin: 'deco.pkg', title: 'word', digest: 'deco-digest', extension: {manifest, grants: [], digest: 'deco-digest'}, document: wordDoc}
      ]
    } as never

    const decoSnapshot = makeSnapshot('bg-only', bgDoc)
    expect(resolveLyricStage(decoSnapshot).primary).toBeUndefined()
    expect(resolveLyricStage(decoSnapshot).effects).toHaveLength(1)
    const decoView = render(<CompositionPreview snapshot={decoSnapshot} state={visualCompositionState(decoSnapshot.intents, emptyVisualComposition())} device="desktop" catalog={catalog} target="layout:player" sampleQueue={[{id: 'sample:deco', title: '装饰测试', artist: '歌手', coverUrl: '', durationSeconds: 180}]} />)
    expect(decoView.container.querySelector('.lyrics-scroll')?.getAttribute('data-lyric-stage')).toBeNull()
    decoView.unmount()

    const primarySnapshot = makeSnapshot('word-stage', wordDoc)
    expect(resolveLyricStage(primarySnapshot).primary).toBeDefined()
    const primaryView = render(
      <CompositionPreview snapshot={primarySnapshot} state={visualCompositionState(primarySnapshot.intents, emptyVisualComposition())} device="desktop" catalog={catalog} target="layout:player" sampleQueue={[{id: 'sample:primary', title: '主舞台测试', artist: '歌手', coverUrl: '', durationSeconds: 180}]} />
    )
    expect(primaryView.container.querySelector('.lyrics-scroll')?.getAttribute('data-lyric-stage')).toBe('active')
  })
})

describe('PR-08 regressions: R-BUG-15 PluginLyricsStage romanization and deduplicated translation', () => {
  function stageFixture() {
    const effectDoc = {
      schema: 1,
      match: {role: 'text.word'},
      driver: 'lyrics.clock',
      platforms: PLATFORMS,
      capabilities: ['visual.keyframes', 'lyrics.clock'],
      tracks: [
        {
          target: 'text.word',
          property: 'opacity',
          keys: [
            [0, 0.5],
            [1, 1]
          ]
        }
      ]
    }
    const manifest: VisualExtension['manifest'] = {
      id: 'stage.pkg',
      version: '1.0.0',
      hostApiVersion: 2,
      platforms: PLATFORMS,
      contributes: {
        effects: [{id: 'word-glow', title: '逐字微光', entry: 'effects/word-glow.json'}]
      }
    }
    const entry: VisualEffectiveEntry = {
      target: 'region:player.lyrics',
      kind: 'plugin',
      source: 'global',
      reference: 'stage.pkg/effects/word-glow',
      plugin: 'stage.pkg',
      category: 'effects',
      id: 'word-glow',
      title: '逐字微光',
      digest: 'stage-digest',
      document: effectDoc
    }
    const snapshot: VisualSelectionSnapshot = {
      revision: 1,
      platform: 'macos',
      device: 'desktop',
      reducedMotion: false,
      intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}}),
      entries: [entry],
      byTarget: {'region:player.lyrics': entry},
      conflicts: []
    }
    const selection = resolveLyricStage(snapshot)
    const extensions = new Map<string, VisualExtension & {readonly digest: string}>([['stage.pkg', {manifest, grants: [], digest: 'stage-digest'}]])
    const lines: LyricLine[] = [{timeMs: 0, text: '夢の中へ', translation: '走进梦中', romanization: 'yume no naka e'}]
    return {selection, extensions, lines}
  }

  test('PluginLyricsStage renders romanization reading when language is romanization', () => {
    const {selection, extensions, lines} = stageFixture()
    const view = render(
      <PluginLyricsStage
        selection={selection}
        extensions={extensions}
        id="track:rom"
        title="歌"
        artist="人"
        lines={lines}
        biasMs={0}
        subtitles={false}
        language="romanization"
        activeIndex={0}
        playing={false}
        getPlaying={() => false}
        getPositionSeconds={() => 1}
        getDurationSeconds={() => 100}
        getRate={() => 1}
        paintToken={0}
        primary
        onFailure={vi.fn()}
      />
    )
    const reading = view.container.querySelector('.lyric-secondary.lyric-reading')
    expect(reading?.textContent).toBe('yume no naka e')
    expect(view.container.textContent).not.toContain('走进梦中')
  })

  test('FloatingLyricsSurface passes originalContent to lyrics slot when layout has dedicated translation region', () => {
    const {selection, extensions, lines} = stageFixture()
    const makeStage = (language: string) => (
      <PluginLyricsStage
        selection={selection}
        extensions={extensions}
        id="track:dup"
        title="歌"
        artist="人"
        lines={lines}
        biasMs={0}
        subtitles={false}
        language={language}
        activeIndex={0}
        playing={false}
        getPlaying={() => false}
        getPositionSeconds={() => 1}
        getDurationSeconds={() => 100}
        getRate={() => 1}
        paintToken={0}
        primary
        onFailure={vi.fn()}
      />
    )
    const layoutWithTranslation: FloatingLyricsLayout = {
      target: 'layout:floating-lyrics',
      source: 'global',
      reference: 'float.pkg/layouts/split',
      plugin: 'float.pkg',
      id: 'split',
      digest: 'float-digest',
      root: {
        type: 'column',
        children: [
          {type: 'region', id: 'lyrics.content', accept: 'text.line', grow: 1},
          {type: 'region', id: 'lyrics.translation', accept: 'text.translation'}
        ]
      },
      widgets: []
    }
    const view = render(
      <FloatingLyricsSurface
        pluginWindow
        externalUnlock
        layout={layoutWithTranslation}
        stage={{state: 'active', layout: selection.layout, overlay: false, content: makeStage('bilingual'), originalContent: makeStage('original')}}
        frame={{id: 'track:dup', title: '歌', artist: '人', lines, biasMs: 0, subtitles: false, playing: false, position: 1, rate: 1, theme: 'dark', fontSize: 28, language: 'bilingual'}}
        timeMs={1000}
        fontSize={28}
        locked={false}
        language="bilingual"
        update={vi.fn()}
        control={vi.fn()}
        onDrag={vi.fn()}
        onClose={vi.fn()}
      />
    )
    const translationMatches = (view.container.textContent ?? '').match(/走进梦中/g) ?? []
    expect(translationMatches).toHaveLength(1)
    expect(view.container.querySelector('.floating-layout-translation')?.textContent).toBe('走进梦中')
    expect(view.container.querySelector('.floating-layout-lyrics .lyric-secondary')).toBeNull()
  })
})

describe('PR-08 regressions: R-BUG-17 paused param repaint + signature sync & GalleryLyrics isolation', () => {
  test('refreshAppearanceParams repaints paused executor and keeps mount.signature synchronized across snapshot updates', async () => {
    const effectDoc = {
      schema: 1,
      match: {role: 'artwork'},
      driver: 'lyrics.clock',
      platforms: PLATFORMS,
      capabilities: ['visual.keyframes', 'lyrics.clock'],
      params: [{id: 'level', type: 'number', min: 0, max: 1, step: 0.1, default: 0.3, label: '透明度'}],
      nodes: [{id: 'p_level', op: 'param', name: 'level'}],
      tracks: [
        {
          target: 'artwork',
          property: 'opacity',
          keys: [
            [0, 0.2],
            [1, 1]
          ]
        }
      ]
    }
    const manifest: VisualExtension['manifest'] = {
      id: 'pause.pkg',
      version: '1.0.0',
      hostApiVersion: 2,
      platforms: PLATFORMS,
      contributes: {
        effects: [{id: 'fade', title: '透明度', entry: 'effects/fade.json'}]
      }
    }
    const stop = installVisualHost({
      storage: memoryStorage(),
      loadDocument: async () => ({digest: 'pause-digest', document: structuredClone(effectDoc)})
    })
    try {
      await refreshVisualExtensions([{manifest, grants: [], digest: 'pause-digest'}], {platform: 'macos', device: 'desktop', reducedMotion: false})
      await setVisualPreference({scope: 'global', target: 'region:player.cover', choice: 'pause.pkg/effects/fade'})
      await whenVisualSelectionSettled()

      const presenter = createVisualPresenter({mode: 'base'})
      try {
        const target = document.createElement('div')
        const mount = presenter.mount({target: 'region:player.cover', role: 'artwork', targets: {artwork: target as never}})
        const initialExecutor = mount.executor
        expect(initialExecutor).toBeDefined()
        initialExecutor!.play({durationMs: 1000})
        initialExecutor!.pause()
        expect(initialExecutor!.stats().paused).toBe(true)
        const framesBefore = initialExecutor!.stats().frames
        expect(mount.compiled?.params.get('level')?.resolved).toBeCloseTo(0.3, 5)

        // Update live composition param while paused -> must repaint immediately without replacing the executor!
        setVisualComposition({
          version: 1,
          params: {level: 0.8},
          layouts: {}
        })
        expect(mount.compiled?.params.get('level')?.resolved).toBeCloseTo(0.8, 5)
        expect(initialExecutor!.stats().frames).toBeGreaterThan(framesBefore)
        expect(initialExecutor!.stats().paused).toBe(true)
        expect(mount.executor).toBe(initialExecutor)

        // Trigger a fresh snapshot apply (presenter.refresh()) -> mount.signature must match so executor is NOT recreated!
        const compileCountBefore = presenter.stats().compileCount
        presenter.refresh()
        expect(mount.executor).toBe(initialExecutor)
        expect(initialExecutor!.stats().released).toBe(false)
        expect(presenter.stats().compileCount).toBeGreaterThan(compileCountBefore)
      } finally {
        presenter.destroy()
      }
    } finally {
      stop()
    }
  })

  test('CompositionPreview passes draft composition to GalleryLyrics without leaking global composition', async () => {
    resetPlayer()
    const lyricStageModule = await import('../src/features/lyrics/lyricStageRuntime')
    const effectDoc = {
      schema: 1,
      match: {role: 'text.word'},
      driver: 'lyrics.clock',
      platforms: PLATFORMS,
      capabilities: ['visual.keyframes', 'lyrics.clock'],
      params: [{id: 'word_opacity', type: 'number', min: 0, max: 1, step: 0.05, default: 0.4, label: '字透明度'}],
      nodes: [{id: 'p_op', op: 'param', name: 'word_opacity'}],
      tracks: [
        {
          target: 'text.word',
          property: 'opacity',
          keys: [
            [0, 0.2],
            [1, 1]
          ]
        }
      ]
    }
    const manifest: VisualExtension['manifest'] = {
      id: 'gallery.pkg',
      version: '1.0.0',
      hostApiVersion: 2,
      platforms: PLATFORMS,
      contributes: {
        effects: [{id: 'word-op', title: '歌词透明', entry: 'effects/word-op.json'}]
      }
    }
    const stop = installVisualHost({
      storage: memoryStorage(),
      loadDocument: async () => ({digest: 'gallery-digest', document: structuredClone(effectDoc)})
    })
    try {
      await refreshVisualExtensions([{manifest, grants: [], digest: 'gallery-digest'}], {platform: 'macos', device: 'desktop', reducedMotion: false})
      await setVisualPreference({scope: 'global', target: 'region:player.lyrics', choice: 'gallery.pkg/effects/word-op'})
      await whenVisualSelectionSettled()

      // Mutate global live host composition to a distinct sentinel value.
      setVisualComposition({version: 1, params: {word_opacity: 0.15}, layouts: {}})

      const liveSnapshot = getVisualSelection()
      const draftComposition: VisualComposition = {version: 1, params: {word_opacity: 0.85}, layouts: {}}
      const catalog = {
        available: [
          {
            reference: 'gallery.pkg/effects/word-op',
            category: 'effects',
            plugin: 'gallery.pkg',
            title: '歌词透明',
            digest: 'gallery-digest',
            extension: {manifest, grants: [], digest: 'gallery-digest'},
            document: effectDoc
          }
        ]
      } as never

      const originalMount = lyricStageModule.LyricStageController.prototype.paint
      const observedResolved: number[] = []
      const spy = vi.spyOn(lyricStageModule.LyricStageController.prototype, 'paint').mockImplementation(function (this: unknown) {
        const controller = this as {presenter?: {getMounts: () => readonly {compiled?: {params: ReadonlyMap<string, {resolved: unknown}>}}[]}}
        for (const mount of controller.presenter?.getMounts() ?? []) {
          const resolved = mount.compiled?.params.get('word_opacity')?.resolved
          if (typeof resolved === 'number') observedResolved.push(resolved)
        }
        return originalMount.call(this as never)
      })
      try {
        const view = render(<CompositionPreview snapshot={liveSnapshot} state={visualCompositionState(liveSnapshot.intents, draftComposition)} device="desktop" catalog={catalog} target="layout:player" sampleQueue={[{id: 'sample:1', title: '示例曲', artist: '示例歌手', coverUrl: '', durationSeconds: 180}]} />)

        const word = view.container.querySelector('.composition-preview-lyrics .lyric-word[data-stage-word]') as HTMLElement | null
        expect(word).not.toBeNull()
        expect(spy).toHaveBeenCalled()
        expect(observedResolved.length).toBeGreaterThan(0)
        expect(observedResolved.every(value => Math.abs(value - 0.85) < 1e-6)).toBe(true)
      } finally {
        spy.mockRestore()
      }
    } finally {
      stop()
    }
  })
})
