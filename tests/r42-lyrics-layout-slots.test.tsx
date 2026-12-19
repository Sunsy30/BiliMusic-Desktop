// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {cleanup, render, waitFor} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import type {ReactNode} from 'react'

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
const {VisualSurfaceLayout} = await import('../src/features/visual/VisualLayoutView')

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
})
