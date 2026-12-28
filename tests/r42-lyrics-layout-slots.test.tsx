// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {cleanup, fireEvent, render, waitFor, within} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import type {ReactNode} from 'react'
import type {VisualLayoutDocument} from '../src/features/visual/layout'
import {dispatchBack, installOverlayBack} from '../src/shared/overlayStack'

const fixture = vi.hoisted(() => {
  const state: Record<string, unknown> = {
    current: {
      id: 'local:r42-track',
      title: '固定曲目 · 星河入梦',
      artist: '固定歌手',
      album: '固定专辑',
      coverUrl: 'data:image/svg+xml,<svg/>',
      durationSeconds: 240,
      liked: false,
      source: {provider: 'local'}
    },
    status: 'paused',
    progressSeconds: 42,
    durationSeconds: 240,
    volume: 0.7,
    muted: false,
    queueOpen: false,
    shuffled: false,
    repeatMode: 'off',
    rate: 1,
    sleep: {deadline: 0, duration: 0, expired: false},
    updateTrack: () => undefined,
    seek: () => undefined,
    toggle: () => undefined
  }
  return {state}
})

vi.mock('../src/features/player/playerStore', async () => {
  const React = await import('react')
  function usePlayerStore<T>(selector: (state: Record<string, unknown>) => T): T {
    return React.useSyncExternalStore(
      () => () => undefined,
      () => selector(fixture.state),
      () => selector(fixture.state)
    )
  }
  usePlayerStore.getState = () => fixture.state
  usePlayerStore.subscribe = () => () => undefined
  return {
    usePlayerStore,
    logicalPlaybackIdentity: () => 0,
    playbackClock: () => Number(fixture.state.progressSeconds ?? 0),
    playbackRates: [0.5, 1, 1.25, 1.5, 2],
    reloadCurrentAudioSource: () => undefined
  }
})

vi.mock('@tauri-apps/api/event', () => ({listen: async () => () => undefined}))
vi.mock('../src/features/player/keepAwake', () => ({lyricsKeepAwakeActive: () => false, useKeepScreenAwake: () => undefined}))
vi.mock('../src/services/desktopApi', async importOriginal => {
  const original = await importOriginal<Record<string, unknown>>()
  return {
    ...original,
    getComments: async () => ({items: [], next: 1, isEnd: true, total: 0}),
    getStoredLyrics: async () => ({
      trackId: 'local:r42-track',
      provider: 'local',
      rawText: '[00:00.000]第一句固定歌词\n[00:30.000]第二句固定歌词',
      parsedJson: JSON.stringify([
        {timeMs: 0, text: '第一句固定歌词'},
        {timeMs: 30000, text: '第二句固定歌词'}
      ]),
      biasMs: 0
    }),
    getDanmaku: async () => [],
    getVideoSource: async () => ({videoUrl: '', codecs: '', diagnostic: {}}),
    doNotUse: null
  }
})

const {LyricsView} = await import('../src/features/lyrics/LyricsView')
const {VisualLayoutView, VisualSurfaceLayout} = await import('../src/features/visual/VisualLayoutView')
const {compileVisualLayout, expandVisualLayoutDocument} = await import('../src/features/visual/layout')
const {hasRegionRole} = await import('../src/features/visual/layoutViewHelpers')

installOverlayBack()

function installBrowserStubs() {
  const values = new Map<string, string>()
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, String(value))
    },
    removeItem: (key: string) => {
      values.delete(key)
    },
    clear: () => {
      values.clear()
    }
  }
  Object.defineProperty(window, 'localStorage', {configurable: true, writable: true, value: storage})
  Object.defineProperty(globalThis, 'localStorage', {configurable: true, writable: true, value: storage})
  Object.defineProperty(document, 'fonts', {configurable: true, writable: true, value: {ready: Promise.resolve()}})
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      media: query,
      matches: false,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false
    })
  })
  class StubResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', {configurable: true, writable: true, value: StubResizeObserver})
  Object.defineProperty(HTMLElement.prototype, 'animate', {configurable: true, writable: true, value: undefined})
}

afterEach(() => {
  cleanup()
  delete document.documentElement.dataset.videoFullscreen
})

describe('R42 LyricsView layout host slots', () => {
  test('mounts back, title, favorite, actions, toolbar, cover and lyrics as separate typed slots without wrapping the whole old page', async () => {
    installBrowserStubs()
    let captured: Record<string, ReactNode> | undefined
    const chapters = {
      items: [],
      directoryOpen: false,
      duration: 240,
      origin: 'official',
      songLibrary: {query: {data: null}},
      activeIndex: -1,
      isCurrent: () => true,
      toggle: () => undefined,
      close: () => undefined,
      seek: () => undefined,
      canImport: false,
      existingChapters: [],
      save: async () => undefined
    }
    const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
    try {
      const view = render(
        <QueryClientProvider client={client}>
          <LyricsView
            chapters={chapters as never}
            fullscreenRequested={false}
            setVideoFullscreen={() => undefined}
            onOpenSleepTimer={() => undefined}
            onClose={() => undefined}
            onFavorite={() => undefined}
            favoritePending={false}
            onOpenCollection={() => undefined}
            renderLayout={slots => {
              captured = slots as unknown as Record<string, ReactNode>
              return (
                <div data-testid="fake-layout">
                  <div data-slot="top">{slots.top}</div>
                  <div data-slot="back">{slots.back}</div>
                  <div data-slot="title">{slots.title}</div>
                  <div data-slot="favorite">{slots.favorite}</div>
                  <div data-slot="actions">{slots.actions}</div>
                  <div data-slot="toolbar">{slots.toolbar}</div>
                  <div data-slot="cover">{slots.cover}</div>
                  <div data-slot="lyrics">{slots.lyrics}</div>
                </div>
              )
            }}
          />
        </QueryClientProvider>
      )
      await waitFor(() => expect(view.container.querySelector('.lyrics-scroll')).not.toBeNull())
      expect(captured).toBeDefined()
      expect(Object.keys(captured ?? {})).toEqual(expect.arrayContaining(['top', 'back', 'title', 'favorite', 'actions', 'toolbar', 'cover', 'lyrics', 'overlay']))
      expect(view.container.querySelector('.lyrics-view')).toBeNull()
      expect(view.container.querySelector('[data-slot="back"] .lyrics-close')).not.toBeNull()
      expect(view.container.querySelector('[data-slot="back"] .lyrics-close')?.getAttribute('data-focus')).toBe('visual:back')
      expect(view.container.querySelector('[data-slot="favorite"] button[data-focus="visual:favorite"]')).not.toBeNull()
      expect(view.container.querySelector('[data-slot="actions"] .lyrics-actions')).not.toBeNull()
      expect(view.container.querySelector('[data-slot="title"] .lyrics-meta-heading')).not.toBeNull()
      expect(view.container.querySelector('[data-slot="cover"] .lyrics-media')).not.toBeNull()
      expect(view.container.querySelector('[data-slot="lyrics"] .lyrics-scroll')).not.toBeNull()
      expect(view.container.querySelector('[data-slot="toolbar"] .lyrics-dock-actions')).not.toBeNull()
      expect(view.container.querySelector('[data-slot="cover"] .lyrics-scroll')).toBeNull()
      expect(view.container.querySelector('[data-slot="lyrics"] .lyrics-media')).toBeNull()
      expect(view.container.querySelector('[data-slot="lyrics"] .lyrics-close')).toBeNull()
      expect(view.container.querySelector('[data-slot="lyrics"] .lyrics-meta-heading')).toBeNull()
    } finally {
      client.clear()
    }
  })

  test('mounts the real LyricsView slots into the built-in compact layout tree without duplicating page content', async () => {
    installBrowserStubs()
    const chapters = {
      items: [],
      directoryOpen: false,
      duration: 240,
      origin: 'official',
      songLibrary: {query: {data: null}},
      activeIndex: -1,
      isCurrent: () => true,
      toggle: () => undefined,
      close: () => undefined,
      seek: () => undefined,
      canImport: false,
      existingChapters: [],
      save: async () => undefined
    }
    const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
    try {
      const view = render(
        <QueryClientProvider client={client}>
          <LyricsView
            chapters={chapters as never}
            fullscreenRequested={false}
            setVideoFullscreen={() => undefined}
            onOpenSleepTimer={() => undefined}
            onClose={() => undefined}
            onFavorite={() => undefined}
            favoritePending={false}
            onOpenCollection={() => undefined}
            layoutSurface="compact-player"
            renderLayout={slots => <VisualSurfaceLayout surface="compact-player" slots={slots} callbacks={{onBack: () => undefined, onExpand: () => undefined, onQueue: () => undefined, onFavorite: () => undefined}} chapters={[]} previewWidth={390} />}
          />
        </QueryClientProvider>
      )
      await waitFor(() => expect(view.container.querySelector('.visual-layout-surface[data-visual-layout="compact-player"]')).not.toBeNull())
      await waitFor(() => expect(view.container.querySelector('[data-region="player.lyrics"] .lyrics-scroll')).not.toBeNull())
      expect(view.container.querySelector('[data-region="player.back"] .lyrics-close')).not.toBeNull()
      expect(view.container.querySelector('[data-region="player.favorite"] button[data-focus="visual:favorite"]')).not.toBeNull()
      expect(view.container.querySelector('[data-region="player.title"] .lyrics-meta-heading')).not.toBeNull()
      expect(view.container.querySelector('[data-region="player.cover"] .lyrics-media')).not.toBeNull()
      expect(view.container.querySelectorAll('.lyrics-scroll')).toHaveLength(1)
      expect(view.container.querySelectorAll('.lyrics-media')).toHaveLength(1)
      expect(view.container.querySelectorAll('.lyrics-close')).toHaveLength(1)
      expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
    } finally {
      client.clear()
    }
  })

  test('imported local music keeps lyric editing and timing without video, remote favorites or quality options', async () => {
    installBrowserStubs()
    const previous = fixture.state.current
    const id = 'local:music:12345678-0000-4000-8000-000000000001'
    fixture.state.current = {...(previous as object), id, source: {provider: 'local', bvid: id, cid: 1, page: 1}}
    const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
    try {
      const view = render(hostLayoutTree(expandDerivedPlayerLayout([]), client, chaptersFixture()))
      await waitFor(() => expect(Boolean(view.container.querySelector('.lyrics-scroll'))).toBe(true))
      expect(Boolean(view.container.querySelector('.lyrics-dock-comments,.lyrics-dock-ai,[data-visual-control="favorite"]'))).toBe(false)
      fireEvent.click(view.getByRole('button', {name: '歌词页面更多操作'}))
      await view.findByRole('menuitem', {name: '调整歌词时间'})
      expect(Boolean(view.queryByText(/加入本地歌单/))).toBe(true)
      expect(view.queryAllByText(/音质|查看分 P|下载歌曲|视频字幕|查看评论/).length).toBe(0)
    } finally {
      fixture.state.current = previous
      client.clear()
    }
  })

  test('host interaction panels survive a real derived layout that removes player.overlay and stay single-instance with back dismissal', async () => {
    installBrowserStubs()
    const previousTrack = fixture.state.current
    fixture.state.current = {
      id: 'bilibili:BV1r42test:1',
      title: '固定曲目 · 星河入梦',
      artist: '固定歌手',
      album: '固定专辑',
      coverUrl: 'data:image/svg+xml,<svg/>',
      durationSeconds: 240,
      liked: false,
      source: {provider: 'bilibili', bvid: 'BV1r42test', cid: 1, page: 1, aid: 42}
    }
    const expanded = expandVisualLayoutDocument({
      schema: 1,
      surface: 'player',
      base: 'builtin/player@1',
      adjustments: [{op: 'remove', region: 'player.overlay'}],
      capabilities: ['visual.layout']
    })
    expect(expanded.ok).toBe(true)
    if (!expanded.ok) return
    const chapters = chaptersFixture()
    const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
    try {
      const view = render(hostLayoutTree(expanded.document, client, chapters))
      await waitFor(() => expect(view.container.querySelector('[data-region="player.toolbar"] .lyrics-dock-comments')).not.toBeNull())
      expect(view.container.querySelector('[data-region="player.overlay"]')).toBeNull()
      expect(view.container.querySelectorAll('.comments-panel')).toHaveLength(0)

      fireEvent.click(view.getByRole('button', {name: '查看评论'}))
      await waitFor(() => expect(view.container.querySelectorAll('.comments-panel')).toHaveLength(1))
      const comments = view.container.querySelector('.comments-panel')
      const host = view.container.querySelector('.lyrics-host-layer')
      expect(host?.hasAttribute('data-metadata-open')).toBe(false)
      expect(comments?.closest('.lyrics-view')).not.toBeNull()
      expect(comments?.getAttribute('aria-label')).toBe('歌曲评论')
      expect(view.getByRole('button', {name: '收起评论'})).toBeTruthy()
      fireEvent.click(view.getByRole('button', {name: '收起评论'}))
      await waitFor(() => expect(view.container.querySelector('.comments-panel')).toBeNull())

      fireEvent.click(view.getByRole('button', {name: '查看评论'}))
      await waitFor(() => expect(view.container.querySelectorAll('.comments-panel')).toHaveLength(1))
      expect(dispatchBack()).toBe(true)
      await waitFor(() => expect(view.container.querySelector('.comments-panel')).toBeNull())

      fireEvent.click(view.getByRole('button', {name: '歌词页面更多操作'}))
      fireEvent.click(await view.findByRole('menuitem', {name: '编辑歌曲信息'}))
      await waitFor(() => expect(view.container.querySelectorAll('.metadata-dialog')).toHaveLength(1))
      const editor = view.container.querySelector('.metadata-dialog')
      expect(editor?.closest('.lyrics-view')).toBe(host)
      expect(host?.hasAttribute('data-metadata-open')).toBe(true)
      const dialog = view.getByRole('dialog', {name: '编辑歌曲信息'})
      fireEvent.click(within(dialog).getByRole('button', {name: '关闭'}))
      await waitFor(() => expect(view.container.querySelector('.metadata-dialog')).toBeNull())
      expect(host?.hasAttribute('data-metadata-open')).toBe(false)

      fireEvent.click(view.getByRole('button', {name: '歌词页面更多操作'}))
      fireEvent.click(await view.findByRole('menuitem', {name: '编辑歌曲信息'}))
      await waitFor(() => expect(view.container.querySelectorAll('.metadata-dialog')).toHaveLength(1))
      expect(host?.hasAttribute('data-metadata-open')).toBe(true)
      expect(dispatchBack()).toBe(true)
      await waitFor(() => expect(view.container.querySelector('.metadata-dialog')).toBeNull())
      expect(host?.hasAttribute('data-metadata-open')).toBe(false)
    } finally {
      client.clear()
      fixture.state.current = previousTrack
    }
  })

  test('host interaction layer stays reused through hidden/removed overlay layouts and mounts once for an empty layout', async () => {
    installBrowserStubs()
    const previousTrack = fixture.state.current
    fixture.state.current = {
      id: 'bilibili:BV1r42test:1',
      title: '固定曲目 · 星河入梦',
      artist: '固定歌手',
      album: '固定专辑',
      coverUrl: 'data:image/svg+xml,<svg/>',
      durationSeconds: 240,
      liked: false,
      source: {provider: 'bilibili', bvid: 'BV1r42test', cid: 1, page: 1, aid: 42}
    }
    const chapters = chaptersFixture()
    const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
    let emptyClient: QueryClient | undefined
    try {
      const defaultLayout = expandDerivedPlayerLayout([])
      const removedLayout = expandDerivedPlayerLayout([{op: 'remove', region: 'player.overlay'}])
      const hiddenLayout = expandDerivedPlayerLayout([{op: 'hide', region: 'player.overlay'}])
      const view = render(hostLayoutTree(defaultLayout, client, chapters))
      await waitFor(() => expect(view.container.querySelector('.lyrics-view')).not.toBeNull())
      expect(view.container.querySelectorAll('.comments-panel')).toHaveLength(0)

      fireEvent.click(view.getByRole('button', {name: '查看评论'}))
      await waitFor(() => expect(view.container.querySelectorAll('.comments-panel')).toHaveLength(1))
      const comments = view.container.querySelector('.comments-panel')
      expect(comments?.closest('.lyrics-view')).not.toBeNull()
      view.rerender(hostLayoutTree(removedLayout, client, chapters))
      await waitFor(() => expect(view.container.querySelector('.visual-layout-surface')).not.toBeNull())
      expect(view.container.querySelectorAll('.comments-panel')).toHaveLength(1)
      expect(view.container.querySelector('.comments-panel') === comments).toBe(true)
      expect(view.container.querySelector('.comments-panel')?.closest('.lyrics-view')).not.toBeNull()
      view.rerender(hostLayoutTree(hiddenLayout, client, chapters))
      expect(view.container.querySelectorAll('.comments-panel')).toHaveLength(1)
      expect(view.container.querySelector('.comments-panel') === comments).toBe(true)
      fireEvent.click(view.getByRole('button', {name: '收起评论'}))
      await waitFor(() => expect(view.container.querySelector('.comments-panel')).toBeNull())
      view.unmount()

      const emptyLayout: VisualLayoutDocument = {schema: 1, surface: 'player', root: {type: 'column', children: []}}
      emptyClient = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
      const emptyView = render(hostLayoutTree(emptyLayout, emptyClient, chapters, 'player', 'test.empty/layouts/player'))
      await waitFor(() => expect(emptyView.container.querySelector('.visual-layout-surface')).not.toBeNull())
      expect(emptyView.container.querySelectorAll('.lyrics-host-layer')).toHaveLength(1)
      expect(emptyView.container.querySelector('.lyrics-host-layer')?.closest('.visual-layout-surface')).toBeNull()
      expect(emptyView.container.querySelectorAll('.visual-layout-surface .lyrics-view')).toHaveLength(0)
      expect(emptyView.container.querySelector('.lyrics-host-layer')?.getAttribute('inert')).toBeNull()
      emptyView.unmount()
    } finally {
      client.clear()
      emptyClient?.clear()
      fixture.state.current = previousTrack
    }
  })

  test('interaction panels mount in the host layer outside an arbitrary clipped layout and forged player.view', async () => {
    installBrowserStubs()
    const previousTrack = fixture.state.current
    fixture.state.current = {
      id: 'bilibili:BV1r42test:1',
      title: '固定曲目 · 星河入梦',
      artist: '固定歌手',
      album: '固定专辑',
      coverUrl: 'data:image/svg+xml,<svg/>',
      durationSeconds: 240,
      liked: false,
      source: {provider: 'bilibili', bvid: 'BV1r42test', cid: 1, page: 1, aid: 42}
    }
    const compiled = compileVisualLayout({
      schema: 1,
      surface: 'player',
      capabilities: ['visual.layout'],
      root: {
        type: 'column',
        clip: true,
        height: 120,
        children: [
          {
            type: 'column',
            id: 'player.view',
            clip: true,
            height: 60,
            children: [{type: 'region', id: 'player.lyrics', accept: 'text.line'}]
          },
          {type: 'region', id: 'player.toolbar', accept: 'control'}
        ]
      }
    })
    expect(compiled.ok).toBe(true)
    if (!compiled.ok) return
    const chapters = chaptersFixture()
    const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
    try {
      const view = render(hostLayoutTree(compiled.layout, client, chapters, 'player', 'test.forged/layouts/player'))
      await waitFor(() => expect(view.container.querySelector('[data-layout-id="player.view"].visual-layout-clip')).not.toBeNull())
      await waitFor(() => expect(view.container.querySelector('[data-region="player.toolbar"] .lyrics-dock-comments')).not.toBeNull())
      fireEvent.click(view.getByRole('button', {name: '查看评论'}))
      await waitFor(() => expect(view.container.querySelectorAll('.comments-panel')).toHaveLength(1))
      const comments = view.container.querySelector('.comments-panel')
      expect(comments?.closest('.lyrics-host-layer')).not.toBeNull()
      expect(comments?.closest('.visual-layout-surface')).toBeNull()
      expect(comments?.closest('[data-layout-id="player.view"]')).toBeNull()
      expect(view.container.querySelector('.lyrics-host-layer')?.closest('.visual-layout-surface')).toBeNull()
    } finally {
      client.clear()
      fixture.state.current = previousTrack
    }
  })

  test('hidden title and cover regions stay hidden from the compact cover fallback', async () => {
    installBrowserStubs()
    const previousTrack = fixture.state.current
    fixture.state.current = {
      id: 'bilibili:BV1r42test:1',
      title: '固定曲目 · 星河入梦',
      artist: '固定歌手',
      album: '固定专辑',
      coverUrl: 'data:image/svg+xml,<svg/>',
      durationSeconds: 240,
      liked: false,
      source: {provider: 'bilibili', bvid: 'BV1r42test', cid: 1, page: 1, aid: 42}
    }
    const hiddenLayout = expandDerivedPlayerLayout([
      {op: 'hide', region: 'player.title'},
      {op: 'hide', region: 'player.cover'}
    ])
    expect(hasRegionRole(hiddenLayout.root, 'player.title', 'title')).toBe(false)
    expect(hasRegionRole(hiddenLayout.root, 'player.cover', 'artwork')).toBe(false)
    expect(hasRegionRole(hiddenLayout.root, 'player.title', 'title', {includeHidden: true})).toBe(true)
    expect(hasRegionRole(hiddenLayout.root, 'player.cover', 'artwork', {includeHidden: true})).toBe(true)
    const chapters = chaptersFixture()
    const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
    try {
      const view = render(hostLayoutTree(hiddenLayout, client, chapters))
      await waitFor(() => expect(view.container.querySelector('[data-region="player.lyrics"] .lyrics-scroll')).not.toBeNull())
      expect(view.container.querySelector('[data-region="player.title"]')).toBeNull()
      expect(view.container.querySelector('[data-region="player.cover"]')).toBeNull()
      expect(view.container.textContent).not.toContain('固定曲目 · 星河入梦')
      fireEvent.click(view.getByRole('button', {name: '切换歌词与封面'}))
      await waitFor(() => expect(view.container.querySelector('.visual-cover-display')).not.toBeNull())
      const fallback = view.container.querySelector('.visual-cover-display')
      expect(fallback?.querySelector('img')).toBeNull()
      expect(fallback?.querySelector('strong')).toBeNull()
      expect(fallback?.textContent).not.toContain('固定曲目 · 星河入梦')
      expect(fallback?.getAttribute('aria-label')).toBe('封面显示中')
    } finally {
      client.clear()
      fixture.state.current = previousTrack
    }
  })
})

function chaptersFixture() {
  return {
    items: [],
    directoryOpen: false,
    duration: 240,
    origin: 'official',
    songLibrary: {query: {data: null}},
    activeIndex: -1,
    isCurrent: () => true,
    toggle: () => undefined,
    close: () => undefined,
    seek: () => undefined,
    canImport: false,
    existingChapters: [],
    save: async () => undefined
  }
}

function expandDerivedPlayerLayout(adjustments: readonly Record<string, unknown>[]): VisualLayoutDocument {
  const expanded = expandVisualLayoutDocument({
    schema: 1,
    surface: 'player',
    base: 'builtin/player@1',
    adjustments: adjustments as never,
    capabilities: ['visual.layout']
  })
  if (!expanded.ok) throw new Error(expanded.reason)
  return expanded.document
}

function hostLayoutTree(layout: VisualLayoutDocument, client: QueryClient, chapters: ReturnType<typeof chaptersFixture>, layoutSurface = 'player', layoutRef = 'test.derived/layouts/player') {
  return (
    <QueryClientProvider client={client}>
      <LyricsView
        chapters={chapters as never}
        fullscreenRequested={false}
        setVideoFullscreen={() => undefined}
        onOpenSleepTimer={() => undefined}
        onClose={() => undefined}
        onFavorite={() => undefined}
        favoritePending={false}
        onOpenCollection={() => undefined}
        layoutSurface={layoutSurface}
        renderLayout={slots => <VisualLayoutView layout={layout} layoutRef={layoutRef} surface={layoutSurface} slots={slots} chapters={[]} callbacks={{onBack: () => undefined, onExpand: () => undefined, onQueue: () => undefined, onFavorite: () => undefined}} previewWidth={1280} />}
      />
    </QueryClientProvider>
  )
}
