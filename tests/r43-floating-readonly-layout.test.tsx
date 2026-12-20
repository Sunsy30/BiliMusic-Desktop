// @vitest-environment jsdom
import {cleanup, fireEvent, render} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'

const storeFixture = vi.hoisted(() => {
  const state: Record<string, unknown> = {
    current: null,
    queue: [],
    status: 'idle',
    progressSeconds: 0,
    durationSeconds: 0,
    volume: 0.5,
    muted: false,
    queueOpen: false,
    shuffled: false,
    repeatMode: 'off',
    rate: 1
  }
  return {state, hookCalls: 0, getStateCalls: 0, subscribeCalls: 0, reset: () => Object.assign(state, {current: null, queue: [], status: 'idle', progressSeconds: 0, durationSeconds: 0})}
})

vi.mock('../src/features/player/playerStore', async () => {
  const React = await import('react')
  function usePlayerStore<T>(selector: (state: Record<string, unknown>) => T): T {
    storeFixture.hookCalls++
    return React.useSyncExternalStore(
      () => () => undefined,
      () => selector(storeFixture.state),
      () => selector(storeFixture.state)
    )
  }
  usePlayerStore.getState = () => {
    storeFixture.getStateCalls++
    return storeFixture.state
  }
  usePlayerStore.subscribe = () => {
    storeFixture.subscribeCalls++
    return () => undefined
  }
  return {
    usePlayerStore,
    logicalPlaybackIdentity: () => 'session',
    playbackClock: () => 0,
    playbackRates: [0.5, 1, 1.25, 1.5, 2],
    reloadCurrentAudioSource: () => undefined
  }
})
vi.mock('@tauri-apps/api/core', () => ({invoke: async () => null, isTauri: () => false}))
vi.mock('@tauri-apps/api/event', () => ({listen: async () => () => undefined, emitTo: async () => undefined}))
vi.mock('@tauri-apps/api/window', () => ({getCurrentWindow: () => ({startDragging: async () => undefined})}))

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(globalThis, 'ResizeObserver', {configurable: true, writable: true, value: StubResizeObserver})

const {buildFloatingLayoutModel, buildFloatingLayoutRequest, validateFloatingLayoutPayload} = await import('../src/features/lyrics/floatingLyricsLayout')
const {buildHostStageRequest} = await import('../src/features/lyrics/pluginWindowStage')
const {FloatingLyricsLayoutView, FloatingLyricsLayoutPreview} = await import('../src/features/lyrics/FloatingLyricsLayoutView')
const {FloatingLyricsSurface} = await import('../src/features/lyrics/FloatingLyricsWindow')
const {CompositionPreview} = await import('../src/features/settings/CompositionPreview')
const {normalizeVisualIntents, resolveVisualSelection} = await import('../src/features/visual/rules')
import type {VisualEffectiveEntry, VisualSelectionSnapshot} from '../src/features/visual/rules'
import type {VisualLayoutDocument} from '../src/features/visual/layout'

const allPlatforms = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']

function snapshotWithEntries(entries: VisualEffectiveEntry[]): VisualSelectionSnapshot {
  return {
    revision: 9,
    platform: 'macos',
    device: 'desktop',
    reducedMotion: false,
    intents: {version: 1, regions: {}, devices: {}, global: {}},
    entries,
    byTarget: Object.fromEntries(entries.map(entry => [entry.target, entry])),
    conflicts: []
  }
}

function previewLayout() {
  const root = {
    type: 'column',
    gap: 'small',
    children: [
      {
        type: 'row',
        gap: 'small',
        align: 'center',
        children: [
          {type: 'region', id: 'lyrics.title', accept: 'title', grow: 1},
          {type: 'region', id: 'lyrics.accessory', accept: 'widget', optional: true, width: 148}
        ]
      },
      {
        type: 'row',
        gap: 'small',
        align: 'center',
        grow: 1,
        children: [
          {type: 'region', id: 'lyrics.content', accept: ['text.line', 'text.word'], grow: 1, minHeight: 48},
          {type: 'region', id: 'lyrics.background', accept: ['background', 'scene', 'visualizer'], optional: true, width: 64}
        ]
      },
      {type: 'region', id: 'lyrics.translation', accept: 'text.translation', optional: true}
    ]
  }
  const widget = {
    schema: 1,
    surfaces: ['floating-lyrics'],
    accessibleName: '歌词徽标',
    platforms: allPlatforms,
    capabilities: ['visual.widgets', 'visual.layout'],
    root: {type: 'column', gap: 'small', children: [{type: 'region', id: 'widget.badge', accept: ['background', 'scene', 'visualizer'], height: 24}]}
  }
  return validateFloatingLayoutPayload({
    target: 'layout:floating-lyrics',
    source: 'global',
    reference: 'clear.dream/layouts/floating',
    plugin: 'clear.dream',
    id: 'floating',
    digest: 'clear-digest',
    root,
    widgets: [
      {
        target: 'region:lyrics.accessory',
        source: 'preset',
        reference: 'clear.dream/widgets/lyrics-badge',
        plugin: 'clear.dream',
        id: 'lyrics-badge',
        digest: 'clear-digest',
        accessibleName: '歌词徽标',
        root: structuredClone(widget.root)
      }
    ]
  })
}

afterEach(() => {
  cleanup()
  storeFixture.hookCalls = 0
  storeFixture.getStateCalls = 0
  storeFixture.subscribeCalls = 0
  storeFixture.reset()
})

describe('R43 standalone lyrics window read-only layout assembly', () => {
  test('cold start resolves the built-in default through the shared resolver and mounts only read-only layout regions', () => {
    const model = buildFloatingLayoutModel(undefined)
    expect(model?.reference).toBe('builtin/floating-lyrics@1')
    expect(model?.origin).toBe('builtin-default')
    expect(model?.base).toBeUndefined()
    expect(model?.plugin).toBeUndefined()
    expect(model?.root.type).toBe('column')
    expect(model?.root.children?.map(node => (node.type === 'region' ? node.id : node.type))).toEqual(['lyrics.content'])

    const view = render(
      <FloatingLyricsLayoutView
        layout={model!}
        title="测试歌曲"
        artist="测试歌手"
        lyrics={
          <div className="floating-lyric-lines">
            <div className="floating-lyric-line current">当前歌词</div>
          </div>
        }
        translation="当前翻译"
        preview
        width={1280}
      />
    )
    const surface = view.container.querySelector('.floating-layout-surface') as HTMLElement
    expect(surface).not.toBeNull()
    expect(surface.className).toContain('visual-layout-surface-floating-lyrics')
    expect(surface.className).toContain('composition-preview-surface')
    expect(surface.getAttribute('data-visual-layout')).toBe('floating-lyrics')
    expect(surface.getAttribute('data-floating-layout')).toBe('builtin/floating-lyrics@1')
    expect(surface.getAttribute('data-layout-preview')).toBe('true')
    expect(surface.hasAttribute('data-compact')).toBe(false)
    expect([...view.container.querySelectorAll('[data-region]')].map(node => node.getAttribute('data-region'))).toEqual(['lyrics.content'])
    expect(view.container.querySelector('.floating-layout-title')).toBeNull()
    expect(view.container.querySelector('[data-region-role="lyrics"] .floating-layout-lyrics .floating-lyric-line.current')?.textContent).toBe('当前歌词')
    expect(view.container.querySelector('[data-region-role="translation"]')).toBeNull()
    expect(view.container.querySelector('[data-region-role="decoration"]')).toBeNull()
    expect(view.container.querySelector('.visual-layout-safety, .visual-host-control, .visual-turntable')).toBeNull()
    expect(view.container.querySelectorAll('button, input, select, textarea, [role="slider"]')).toHaveLength(0)
    expect(storeFixture.hookCalls).toBe(0)
    expect(storeFixture.getStateCalls).toBe(0)
    expect(storeFixture.subscribeCalls).toBe(0)
    view.unmount()
  })

  test('no-plugin window and preview fall back to the built-in layout even without frame data', () => {
    const view = render(<FloatingLyricsSurface pluginWindow frame={null} timeMs={0} fontSize={28} locked={false} update={() => undefined} control={() => undefined} onDrag={() => undefined} onClose={() => undefined} />)
    expect(view.container.querySelector('.floating-layout-surface')?.getAttribute('data-floating-layout')).toBe('builtin/floating-lyrics@1')
    expect(view.container.querySelector('.floating-drag span')?.textContent).toBe('BiliMusic')
    const regions = [...view.container.querySelectorAll('[data-region]')].map(node => node.getAttribute('data-region'))
    expect(regions).toEqual(['lyrics.content'])
    const lines = [...view.container.querySelectorAll('.floating-lyric-line')]
    expect(lines).toHaveLength(2)
    expect(lines[0]?.textContent).toBe('开始播放，让歌词陪着你')
    expect(lines[1]?.textContent?.trim()).toBe('')
    expect(view.container.querySelector('.floating-layout-title')).toBeNull()
    expect(view.container.querySelectorAll('button')).toHaveLength(1)
    expect(view.container.querySelector('button')?.getAttribute('aria-label')).toBe('关闭歌词窗口')
    expect(view.container.querySelectorAll('input, select, textarea, [role="slider"], .visual-host-control, .visual-turntable')).toHaveLength(0)
    expect(storeFixture.hookCalls + storeFixture.getStateCalls + storeFixture.subscribeCalls).toBe(0)
    view.unmount()

    const preview = render(<FloatingLyricsLayoutPreview layout={buildFloatingLayoutModel(undefined)!} width={1280} />)
    expect(preview.container.querySelector('.floating-layout-preview[data-floating-layout="builtin/floating-lyrics@1"]')).not.toBeNull()
    expect(preview.container.querySelector('.floating-layout-title')).toBeNull()
    expect(preview.container.querySelector('[data-region="lyrics.content"] .floating-lyric-line.current')?.textContent).toBe('清梦测试曲 · 第一句')
    expect(preview.container.querySelectorAll('.floating-lyric-line')).toHaveLength(2)
    expect(preview.container.querySelectorAll('button, input, select, textarea, [role="slider"]')).toHaveLength(0)
    expect(storeFixture.hookCalls + storeFixture.getStateCalls + storeFixture.subscribeCalls).toBe(0)
    preview.unmount()
  })

  test('interactive and read-only views share one layout tree traversal, stable keys and container geometry policy', async () => {
    const {VisualLayoutView} = await import('../src/features/visual/VisualLayoutView')
    const {VisualLayoutViewReadOnly} = await import('../src/features/visual/VisualLayoutViewReadOnly')
    const {readFile} = await import('node:fs/promises')
    const readVisualSource = (name: string) => readFile(`${process.cwd()}/src/features/visual/${name}`, 'utf8')
    const [interactiveSource, readOnlySource, treeSource] = await Promise.all([readVisualSource('VisualLayoutView.tsx'), readVisualSource('VisualLayoutViewReadOnly.tsx'), readVisualSource('layoutViewTree.tsx')])
    expect(treeSource).toContain('export function renderLayoutTree')
    expect(interactiveSource).toContain("from './layoutViewTree'")
    expect(readOnlySource).toContain("from './layoutViewTree'")
    expect(interactiveSource.includes('function renderLayoutNode(')).toBe(false)
    expect(readOnlySource.includes('function renderReadOnlyLayoutNode(')).toBe(false)
    expect(readOnlySource.includes('function renderReadOnlyContainer(')).toBe(false)

    const layout: VisualLayoutDocument = {
      schema: 1,
      surface: 'player',
      root: {
        type: 'column',
        gap: 'small',
        padding: 'medium',
        minHeight: 120,
        children: [
          {
            type: 'row',
            id: 'layout.row',
            gap: 'small',
            align: 'center',
            clip: true,
            children: [
              {type: 'space', grow: 1},
              {type: 'region', id: 'lyrics.content', accept: ['text.line', 'text.word'], grow: 1}
            ]
          }
        ]
      }
    }
    const interactive = render(<VisualLayoutView layout={layout} layoutRef="test/shared-tree" surface="player" slots={{lyrics: <span>交互歌词</span>}} preview previewWidth={390} />)
    storeFixture.hookCalls = 0
    storeFixture.getStateCalls = 0
    storeFixture.subscribeCalls = 0
    const readOnly = render(<VisualLayoutViewReadOnly layout={layout} layoutRef="test/shared-tree" surface="player" previewWidth={390} readOnlySlots={{lyrics: () => <span>只读歌词</span>}} />)
    for (const selector of ['.visual-layout-column', '.visual-layout-row', '.visual-layout-space']) {
      const left = interactive.container.querySelector(selector) as HTMLElement | null
      const right = readOnly.container.querySelector(selector) as HTMLElement | null
      expect(left !== null).toBe(true)
      expect(right !== null).toBe(true)
      expect(left?.className).toBe(right?.className)
      expect(left?.getAttribute('data-layout-id')).toBe(right?.getAttribute('data-layout-id'))
      expect(left?.getAttribute('data-anchor')).toBe(right?.getAttribute('data-anchor'))
      expect(left?.getAttribute('style')).toBe(right?.getAttribute('style'))
    }
    expect(interactive.container.querySelector('.visual-layout-row')?.getAttribute('data-layout-id')).toBe('layout.row')
    expect(readOnly.container.querySelector('.visual-layout-row')?.getAttribute('data-layout-id')).toBe('layout.row')
    expect(readOnly.container.querySelectorAll('.visual-layout-space').length).toBe(1)
    expect(readOnly.container.querySelectorAll('button, input, select, textarea, [role="slider"]').length).toBe(0)
    expect(storeFixture.hookCalls + storeFixture.getStateCalls + storeFixture.subscribeCalls).toBe(0)
    interactive.unmount()
    readOnly.unmount()

    const emptyLayout: VisualLayoutDocument = {
      schema: 1,
      surface: 'player',
      root: {
        type: 'column',
        children: [{type: 'row', children: [{type: 'region', id: 'lyrics.translation', accept: 'text.translation', optional: true}]}]
      }
    }
    const interactiveEmpty = render(<VisualLayoutView layout={emptyLayout} layoutRef="test/empty-tree" surface="player" preview previewWidth={390} />)
    const readOnlyEmpty = render(<VisualLayoutViewReadOnly layout={emptyLayout} layoutRef="test/empty-tree" surface="player" previewWidth={390} readOnlySlots={{translation: ({node}) => (node.optional ? undefined : <span />)}} />)
    expect(interactiveEmpty.container.querySelectorAll('.visual-layout-column, .visual-layout-row').length).toBe(2)
    expect(readOnlyEmpty.container.querySelectorAll('.visual-layout-column, .visual-layout-row').length).toBe(0)
    interactiveEmpty.unmount()
    readOnlyEmpty.unmount()
  })

  test('editor preview uses shared floating resolution for the built-in default when no plugin layout is selected', () => {
    const snapshot = snapshotWithEntries([])
    const view = render(<CompositionPreview snapshot={snapshot} state={{intents: snapshot.intents, composition: {version: 1, params: {}, layouts: {}}}} device="desktop" target="layout:floating-lyrics" />)
    const preview = view.container.querySelector('.composition-preview-frame[data-preview-target="floating-lyrics"] .floating-layout-preview')
    expect(preview).not.toBeNull()
    expect(preview?.getAttribute('data-floating-layout')).toBe('builtin/floating-lyrics@1')
    expect(view.container.querySelector('.floating-layout-title')).toBeNull()
    expect(view.container.querySelector('[data-region="lyrics.content"] .floating-lyric-line.current')?.textContent).toBe('清梦测试曲 · 第一句')
    expect(view.container.querySelectorAll('.floating-lyric-line')).toHaveLength(2)
    expect(view.container.querySelectorAll('.composition-preview-surface button, .composition-preview-surface input, .composition-preview-surface [role="slider"], .composition-preview-surface .visual-host-control')).toHaveLength(0)
    view.unmount()
  })

  test('derived plugin layouts resolve through the shared catalog and stay read-only in request, preview and window rendering', () => {
    const manifest = {
      id: 'test.derived',
      version: '1.0.0',
      hostApiVersion: 2,
      platforms: allPlatforms,
      entry: null,
      permissions: [],
      dependencies: [],
      contributes: {layouts: [{id: 'floating', title: '派生歌词窗', entry: 'layouts/floating.json'}]}
    }
    const document = {
      schema: 1,
      surface: 'floating-lyrics',
      base: 'builtin/floating-lyrics@1',
      adjustments: [
        {
          op: 'replace',
          region: 'lyrics.content',
          node: {
            type: 'column',
            gap: 'small',
            padding: 'small',
            children: [
              {
                type: 'row',
                gap: 'small',
                align: 'center',
                children: [
                  {type: 'region', id: 'lyrics.title', accept: 'title', grow: 1},
                  {type: 'region', id: 'lyrics.accessory', accept: 'widget', optional: true, width: 148}
                ]
              },
              {
                type: 'row',
                gap: 'small',
                align: 'center',
                grow: 1,
                children: [
                  {type: 'region', id: 'lyrics.content', accept: ['text.line', 'text.word'], grow: 1, minHeight: 48},
                  {type: 'region', id: 'lyrics.background', accept: ['background', 'scene', 'visualizer'], optional: true, width: 64}
                ]
              },
              {type: 'region', id: 'lyrics.translation', accept: 'text.translation', optional: true}
            ]
          }
        }
      ],
      capabilities: ['visual.layout']
    }
    const snapshot = resolveVisualSelection({
      intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {'layout:floating-lyrics': {kind: 'plugin', ref: 'test.derived/layouts/floating'}}}),
      extensions: [{manifest, grants: [], digest: 'derived-digest'}] as never,
      documents: new Map([['test.derived/layouts/floating', {digest: 'derived-digest', document}]]) as never,
      context: {platform: 'macos', device: 'desktop'}
    })
    expect(snapshot.byTarget['layout:floating-lyrics'].base?.reference).toBe('builtin/floating-lyrics@1')
    const model = buildFloatingLayoutModel(snapshot)
    expect(model?.reference).toBe('test.derived/layouts/floating')
    expect(model?.origin).toBe('selection')
    expect(model?.base?.reference).toBe('builtin/floating-lyrics@1')
    expect(model?.root.type).toBe('column')
    expect(JSON.stringify(model?.root)).toContain('lyrics.title')
    expect(JSON.stringify(model?.root)).toContain('lyrics.translation')
    const request = buildFloatingLayoutRequest(snapshot)
    expect(request?.reference).toBe('test.derived/layouts/floating')
    expect(request?.plugin).toBe('test.derived')
    expect(request?.target).toBe('layout:floating-lyrics')

    const preview = render(<FloatingLyricsLayoutPreview layout={model!} width={1280} />)
    expect(preview.container.querySelector('.floating-layout-preview')?.getAttribute('data-floating-layout')).toBe('test.derived/layouts/floating')
    expect(preview.container.querySelector('[data-region="lyrics.title"] .floating-layout-title strong')?.textContent).toBe('清梦测试曲')
    expect(preview.container.querySelector('[data-region="lyrics.title"] .floating-layout-title small')?.textContent).toBe('测试歌手')
    expect(preview.container.querySelector('[data-region="lyrics.content"]')).not.toBeNull()
    expect(preview.container.querySelector('[data-region="lyrics.translation"] .floating-layout-translation')?.textContent).toBe('测试翻译 · 让歌词陪着你')
    expect(preview.container.querySelector('[data-region-role="decoration"] .floating-layout-decoration-mark')).not.toBeNull()
    expect(preview.container.querySelectorAll('button, input, select, textarea, [role="slider"], .visual-host-control')).toHaveLength(0)
    expect(storeFixture.hookCalls + storeFixture.getStateCalls + storeFixture.subscribeCalls).toBe(0)
    preview.unmount()
  })

  test('validated legacy plugin layouts keep readonly regions, widgets, drag lock and close without mounting controls or the player store', () => {
    const layout = previewLayout()
    expect(layout).toBeDefined()
    const frame = {
      id: 'track-1',
      title: '测试歌曲',
      artist: '测试歌手',
      lines: [
        {timeMs: 0, text: '还没开口', translation: 'Before'},
        {timeMs: 1000, text: '你好', translation: 'Hello'}
      ],
      position: 1,
      rate: 1,
      playing: true,
      biasMs: 0,
      subtitles: false,
      theme: 'dark',
      fontSize: 28,
      language: 'bilingual' as const
    }
    let drags = 0
    let closes = 0
    let controls = 0
    const props = {
      pluginWindow: true,
      frame,
      timeMs: 1000,
      fontSize: 28,
      locked: false,
      update: () => undefined,
      control: () => controls++,
      onDrag: () => drags++,
      onClose: () => closes++
    }
    const view = render(<FloatingLyricsSurface {...props} layout={layout} layoutParams={{accent: '#51dbea'}} />)
    const surface = view.container.querySelector('.floating-layout-surface') as HTMLElement
    expect(surface).not.toBeNull()
    expect(surface.getAttribute('data-floating-layout')).toBe('clear.dream/layouts/floating')
    expect(view.container.querySelector('.floating-layout-title strong')?.textContent).toBe('测试歌曲')
    expect(view.container.querySelector('[data-region-role="lyrics"]')?.textContent).toContain('你好')
    expect(view.container.querySelector('[data-region-role="translation"]')?.textContent).toBe('Hello')
    expect(view.container.querySelector('[data-region-role="decoration"] .floating-layout-decoration-mark')).not.toBeNull()
    const widget = view.container.querySelector('.floating-layout-widget[role="group"][aria-label="歌词徽标"]')
    expect(widget).not.toBeNull()
    expect(widget?.querySelector('[data-region-role="decoration"] .floating-layout-decoration-mark')).not.toBeNull()
    expect(widget?.textContent?.trim()).toBe('')
    expect(view.container.querySelector('.visual-layout-safety, .visual-host-control, .visual-turntable')).toBeNull()
    expect(view.container.querySelectorAll('.floating-layout-surface button, .floating-layout-surface input, .floating-layout-surface select, .floating-layout-surface textarea, .floating-layout-surface [role="slider"]')).toHaveLength(0)
    expect([...view.container.querySelectorAll('button')].map(button => button.getAttribute('aria-label'))).toEqual(['关闭歌词窗口'])

    fireEvent.pointerDown(surface, {button: 0})
    expect(drags).toBe(1)
    view.rerender(<FloatingLyricsSurface {...props} locked layout={layout} layoutParams={{accent: '#51dbea'}} />)
    fireEvent.pointerDown(view.container.querySelector('.floating-layout-surface') as HTMLElement, {button: 0})
    expect(drags).toBe(1)
    fireEvent.click(view.getByRole('button', {name: '关闭歌词窗口'}))
    expect(closes).toBe(1)
    expect(controls).toBe(0)
    expect(storeFixture.hookCalls + storeFixture.getStateCalls + storeFixture.subscribeCalls).toBe(0)
    view.unmount()
  })

  test('invalid selected plugin layouts degrade to the built-in default without reaching the window channel or mounting controls', () => {
    const invalid = snapshotWithEntries([
      {
        target: 'layout:floating-lyrics',
        kind: 'plugin',
        source: 'global',
        reference: 'bad.pkg/layouts/floating',
        plugin: 'bad.pkg',
        category: 'layouts',
        id: 'floating',
        digest: 'bad-digest',
        document: {
          schema: 1,
          surface: 'floating-lyrics',
          platforms: allPlatforms,
          capabilities: ['visual.layout'],
          root: {type: 'column', children: [{type: 'region', id: 'lyrics.control', accept: 'control', requiredAction: 'playPause'}]}
        }
      }
    ])
    expect(buildFloatingLayoutRequest(invalid)).toBeUndefined()
    expect(buildHostStageRequest(invalid).layout).toBeUndefined()
    const model = buildFloatingLayoutModel(invalid)
    expect(model?.reference).toBe('builtin/floating-lyrics@1')
    expect(model?.origin).toBe('builtin-default')

    const view = render(<FloatingLyricsSurface pluginWindow frame={null} timeMs={0} fontSize={28} locked={false} update={() => undefined} control={() => undefined} onDrag={() => undefined} onClose={() => undefined} layout={undefined} />)
    expect(view.container.querySelector('.floating-layout-surface')?.getAttribute('data-floating-layout')).toBe('builtin/floating-lyrics@1')
    expect([...view.container.querySelectorAll('[data-region]')].map(node => node.getAttribute('data-region'))).toEqual(['lyrics.content'])
    expect(view.container.querySelector('.floating-layout-title')).toBeNull()
    expect(view.container.querySelector('[data-region="lyrics.control"]')).toBeNull()
    expect(view.container.querySelectorAll('input, select, textarea, [role="slider"], .visual-host-control, .visual-turntable')).toHaveLength(0)
    expect(view.container.querySelectorAll('button')).toHaveLength(1)
    expect(view.container.querySelector('button')?.getAttribute('aria-label')).toBe('关闭歌词窗口')
    expect(storeFixture.hookCalls + storeFixture.getStateCalls + storeFixture.subscribeCalls).toBe(0)
    view.unmount()
  })

  test('default built-in window keeps the legacy two-line appearance, no-lyrics identity, lock and drag gestures at narrow widths', () => {
    const previousWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', {value: 400, configurable: true, writable: true})
    try {
      const frame = {
        id: 'track-legacy',
        title: '固定曲目',
        artist: '固定歌手',
        lines: [
          {timeMs: 0, text: '上一句'},
          {timeMs: 1000, text: '当前歌词'},
          {timeMs: 3000, text: '下一句'}
        ],
        position: 1,
        rate: 1,
        playing: true,
        biasMs: 0,
        subtitles: false,
        theme: 'dark',
        fontSize: 28
      }
      let drags = 0
      let controls = 0
      const surfaceProps = {
        frame,
        timeMs: 1000,
        fontSize: 28,
        locked: false,
        update: () => undefined,
        control: () => controls++,
        onDrag: () => drags++,
        onClose: () => undefined
      }
      const view = render(<FloatingLyricsSurface {...surfaceProps} />)
      const surface = view.container.querySelector('.floating-layout-surface') as HTMLElement
      expect(surface).not.toBeNull()
      expect(surface.getAttribute('data-floating-layout')).toBe('builtin/floating-lyrics@1')
      expect(surface.hasAttribute('data-compact')).toBe(false)
      expect([...view.container.querySelectorAll('.floating-layout-surface [data-region]')].map(node => node.getAttribute('data-region'))).toEqual(['lyrics.content'])
      expect(view.container.querySelectorAll('.floating-lyric-line')).toHaveLength(2)
      expect(view.container.querySelector('.floating-lyric-line.current')?.textContent).toBe('当前歌词')
      expect(view.container.querySelector('.floating-drag span')?.textContent).toBe('固定曲目')
      expect(view.container.querySelector('.floating-layout-title')).toBeNull()
      expect(view.container.querySelector('.floating-layout-translation')).toBeNull()
      expect(view.container.querySelector('.floating-layout-decoration')).toBeNull()
      expect(view.container.querySelectorAll('.floating-layout-surface button, .floating-layout-surface input, .floating-layout-surface [role="slider"]')).toHaveLength(0)
      fireEvent.pointerDown(surface, {button: 0})
      expect(drags).toBe(1)
      expect(controls).toBe(0)

      const noLyrics = {...frame, lines: []}
      view.rerender(<FloatingLyricsSurface {...surfaceProps} frame={noLyrics} />)
      const emptyLines = [...view.container.querySelectorAll('.floating-lyric-line')]
      expect(emptyLines).toHaveLength(2)
      expect(emptyLines[0]?.textContent).toBe('固定曲目')
      expect(emptyLines[1]?.textContent).toBe('固定歌手')
      fireEvent.pointerDown(view.container.querySelector('.floating-layout-surface') as HTMLElement, {button: 0})
      expect(drags).toBe(2)

      view.rerender(<FloatingLyricsSurface {...surfaceProps} frame={noLyrics} locked />)
      fireEvent.pointerDown(view.container.querySelector('.floating-layout-surface') as HTMLElement, {button: 0})
      expect(drags).toBe(2)
      expect(controls).toBe(0)
      expect(storeFixture.hookCalls + storeFixture.getStateCalls + storeFixture.subscribeCalls).toBe(0)
      view.unmount()
    } finally {
      Object.defineProperty(window, 'innerWidth', {value: previousWidth, configurable: true, writable: true})
    }
  })

  test('hidden regions stay out of the shared read-only tree and hidden outer roles do not block visible widget content', () => {
    const layout = validateFloatingLayoutPayload({
      target: 'layout:floating-lyrics',
      source: 'global',
      reference: 'clear.dream/layouts/floating',
      plugin: 'clear.dream',
      id: 'floating',
      digest: 'clear-digest',
      root: {
        type: 'column',
        children: [
          {type: 'region', id: 'lyrics.title', accept: 'title', hidden: true},
          {type: 'region', id: 'lyrics.content', accept: ['text.line', 'text.word'], grow: 1},
          {type: 'region', id: 'lyrics.accessory', accept: 'widget', optional: true}
        ]
      },
      widgets: [
        {
          target: 'region:lyrics.accessory',
          source: 'preset',
          reference: 'clear.dream/widgets/lyrics-badge',
          plugin: 'clear.dream',
          id: 'lyrics-badge',
          digest: 'clear-digest',
          accessibleName: '歌词徽标',
          root: {type: 'column', children: [{type: 'region', id: 'widget.title', accept: 'title'}]}
        }
      ]
    })
    expect(layout).toBeDefined()
    if (!layout) return
    const preview = render(
      <FloatingLyricsLayoutView
        layout={layout}
        title="隐藏标题测试"
        artist="测试歌手"
        lyrics={
          <div className="floating-lyric-lines">
            <div className="floating-lyric-line current">当前歌词</div>
          </div>
        }
        translation="当前翻译"
        preview
        width={720}
      />
    )
    expect(preview.container.querySelectorAll('[data-region="lyrics.title"]').length).toBe(0)
    expect(preview.container.querySelector('[data-region="lyrics.content"] .floating-lyric-line.current')?.textContent).toBe('当前歌词')
    expect(preview.container.querySelectorAll('.floating-layout-widget .floating-layout-title').length).toBe(1)
    expect(preview.container.querySelector('[data-region="lyrics.accessory"] .floating-layout-title strong')?.textContent).toBe('隐藏标题测试')
    expect(preview.container.querySelectorAll('button, input, select, textarea, [role="slider"]').length).toBe(0)
    preview.unmount()
    expect(storeFixture.hookCalls + storeFixture.getStateCalls + storeFixture.subscribeCalls).toBe(0)
  })

  test('window drag title does not bring back a title region hidden by the layout', () => {
    const layout = validateFloatingLayoutPayload({
      target: 'layout:floating-lyrics',
      source: 'global',
      reference: 'clear.dream/layouts/floating',
      plugin: 'clear.dream',
      id: 'floating',
      digest: 'clear-digest',
      root: {
        type: 'column',
        children: [
          {type: 'region', id: 'lyrics.title', accept: 'title', hidden: true},
          {type: 'region', id: 'lyrics.content', accept: ['text.line', 'text.word'], grow: 1}
        ]
      },
      widgets: []
    })
    expect(layout).toBeDefined()
    if (!layout) return
    const frame = {
      id: 'track-hidden-title',
      title: '隐藏标题测试',
      artist: '测试歌手',
      lines: [
        {timeMs: 0, text: '上一句'},
        {timeMs: 1000, text: '你好'},
        {timeMs: 3000, text: '下一句'}
      ],
      position: 1,
      rate: 1,
      playing: true,
      biasMs: 0,
      subtitles: false,
      theme: 'dark',
      fontSize: 28
    }
    const surface = render(<FloatingLyricsSurface pluginWindow frame={frame} timeMs={1000} fontSize={28} locked={false} update={() => undefined} control={() => undefined} onDrag={() => undefined} onClose={() => undefined} layout={layout} />)
    expect(surface.container.querySelector('.floating-drag span')).toBeNull()
    expect(surface.container.querySelectorAll('[data-region="lyrics.title"]').length).toBe(0)
    expect(surface.container.querySelectorAll('.floating-layout-title').length).toBe(0)
    expect(surface.container.querySelector('[data-region="lyrics.content"]')?.textContent).toContain('你好')
    expect(storeFixture.hookCalls + storeFixture.getStateCalls + storeFixture.subscribeCalls).toBe(0)
    surface.unmount()
  })

  test('unmounting the read-only surface releases shared layout subscriptions and window listeners', () => {
    const added: EventListenerOrEventListenerObject[] = []
    const removed: EventListenerOrEventListenerObject[] = []
    const originalAdd = window.addEventListener.bind(window)
    const originalRemove = window.removeEventListener.bind(window)
    const addSpy = vi.spyOn(window, 'addEventListener').mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      if (type === 'resize' || type === 'bilimusic-viewport') added.push(listener)
      originalAdd(type, listener, options)
    })
    const removeSpy = vi.spyOn(window, 'removeEventListener').mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
      if (type === 'resize' || type === 'bilimusic-viewport') removed.push(listener)
      originalRemove(type, listener, options)
    })
    try {
      const model = buildFloatingLayoutModel(undefined)!
      const view = render(<FloatingLyricsLayoutView layout={model} title="测试歌曲" artist="测试歌手" lyrics={<div />} width={1280} />)
      expect(added.length).toBeGreaterThan(0)
      view.unmount()
      expect(removed).toEqual(expect.arrayContaining(added))
      expect(storeFixture.hookCalls + storeFixture.getStateCalls + storeFixture.subscribeCalls).toBe(0)
    } finally {
      addSpy.mockRestore()
      removeSpy.mockRestore()
    }
  })

  test('plugin window consumer selects adjusted breakpoints at the current viewport width', () => {
    const previousWidth = window.innerWidth
    try {
      const layout = validateFloatingLayoutPayload({
        target: 'layout:floating-lyrics',
        source: 'global',
        reference: 'clear.dream/layouts/floating',
        plugin: 'clear.dream',
        id: 'floating',
        digest: 'clear-digest',
        root: {
          type: 'column',
          children: [{type: 'region', id: 'lyrics.content', accept: ['text.line', 'text.word'], grow: 1}]
        },
        breakpoints: [
          {
            minWidth: 600,
            root: {
              type: 'column',
              children: [
                {type: 'region', id: 'lyrics.wide_title', accept: 'title'},
                {type: 'region', id: 'lyrics.wide_content', accept: ['text.line', 'text.word'], grow: 1}
              ]
            }
          }
        ],
        widgets: []
      })
      expect(layout).toBeDefined()
      if (!layout) return
      const props = {
        pluginWindow: true,
        frame: null,
        timeMs: 0,
        fontSize: 28,
        locked: false,
        update: () => undefined,
        control: () => undefined,
        onDrag: () => undefined,
        onClose: () => undefined,
        layout
      }
      Object.defineProperty(window, 'innerWidth', {value: 390, configurable: true, writable: true})
      const narrow = render(<FloatingLyricsSurface {...props} />)
      expect(narrow.container.querySelector('[data-region="lyrics.content"]')).not.toBeNull()
      expect(narrow.container.querySelector('[data-region="lyrics.wide_content"]')).toBeNull()
      narrow.unmount()
      Object.defineProperty(window, 'innerWidth', {value: 720, configurable: true, writable: true})
      const wide = render(<FloatingLyricsSurface {...props} />)
      expect(wide.container.querySelector('[data-region="lyrics.wide_content"]')).not.toBeNull()
      expect(wide.container.querySelector('[data-region="lyrics.wide_title"]')).not.toBeNull()
      expect(wide.container.querySelector('[data-region="lyrics.content"]')).toBeNull()
      wide.unmount()
    } finally {
      Object.defineProperty(window, 'innerWidth', {value: previousWidth, configurable: true, writable: true})
    }
  })
})
