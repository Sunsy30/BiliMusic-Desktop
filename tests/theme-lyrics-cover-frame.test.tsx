// @vitest-environment jsdom
import assert from 'node:assert/strict'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {cleanup, render, waitFor} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import type {ReactNode} from 'react'
import {installOverlayBack} from '../src/shared/overlayStack'

const fixture = vi.hoisted(() => {
  const state: Record<string, unknown> = {
    current: {
      id: 'bilibili:BV1theme:1',
      title: '封面测试曲目',
      artist: '固定歌手',
      album: '固定专辑',
      coverUrl: 'data:image/svg+xml,<svg/>',
      durationSeconds: 240,
      liked: false,
      source: {provider: 'bilibili', bvid: 'BV1theme', cid: 1, page: 1, aid: 42}
    },
    status: 'paused',
    progressSeconds: 0,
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
      trackId: 'bilibili:BV1theme:1',
      provider: 'local',
      rawText: '[00:00.000]第一句固定歌词',
      parsedJson: JSON.stringify([{timeMs: 0, text: '第一句固定歌词'}]),
      biasMs: 0
    }),
    getDanmaku: async () => [],
    getVideoSource: async () => ({videoUrl: '', codecs: '', diagnostic: {}}),
    doNotUse: null
  }
})

const {LyricsView} = await import('../src/features/lyrics/LyricsView')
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
  Object.defineProperty(document, 'fonts', {configurable: true, writable: true, value: {ready: Promise.resolve(), addEventListener: () => {}, removeEventListener: () => {}}})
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

function renderLyrics(fullscreenRequested = false) {
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
  let captured: Record<string, ReactNode> | undefined
  const view = render(
    <QueryClientProvider client={client}>
      <LyricsView
        chapters={chapters as never}
        fullscreenRequested={fullscreenRequested}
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
              <div data-slot="cover">{slots.cover}</div>
            </div>
          )
        }}
      />
    </QueryClientProvider>
  )
  return {view, client, captured: () => captured}
}

afterEach(() => {
  cleanup()
  delete document.documentElement.dataset.videoFullscreen
})

describe('B1 lyrics cover-frame marker', () => {
  test('marks only the cover-mode lyrics cover as cover-frame while keeping artists and inner artwork variant', async () => {
    installBrowserStubs()
    const {view, client} = renderLyrics()
    try {
      await waitFor(() => expect(view.container.querySelector('.lyrics-cover .artwork')).not.toBeNull())
      const cover = view.container.querySelector('.lyrics-cover') as HTMLElement | null
      assert.ok(cover !== null)
      assert.ok(cover?.getAttribute('data-theme-part') === 'cover-frame')
      assert.equal(cover?.getAttribute('data-theme-variant'), null)
      assert.ok(cover?.getAttribute('data-media-mode') === 'cover')
      assert.ok(cover?.querySelector('.artwork')?.getAttribute('data-theme-part') === 'cover')
      assert.ok(cover?.querySelector('.artwork')?.getAttribute('data-theme-variant') === 'artwork')
      assert.ok(cover?.closest('.lyrics-media') !== null)
    } finally {
      client.clear()
    }
  })

  test('omits cover-frame in lyrics video mode and in video fullscreen or when video fails back to cover keeps cover-frame', async () => {
    installBrowserStubs()
    window.localStorage.setItem('lyrics-media-mode', 'video')
    const video = renderLyrics()
    try {
      await waitFor(() => expect(video.view.container.querySelector('.lyrics-cover.video-active')).not.toBeNull())
      const cover = video.view.container.querySelector('.lyrics-cover') as HTMLElement | null
      assert.ok(cover !== null)
      assert.ok(cover?.getAttribute('data-media-mode') === 'video')
      assert.equal(cover?.getAttribute('data-theme-part'), null)
      assert.ok(video.view.container.querySelector('[data-theme-part="cover-frame"]') === null)
    } finally {
      video.client.clear()
    }
    cleanup()

    installBrowserStubs()
    window.localStorage.setItem('lyrics-media-mode', 'video')
    const fullscreen = renderLyrics(true)
    try {
      await waitFor(() => expect(fullscreen.view.container.querySelector('.lyrics-cover.video-active')).not.toBeNull())
      assert.equal(fullscreen.view.container.querySelector('.lyrics-cover')?.getAttribute('data-theme-part'), null)
      assert.ok(fullscreen.view.container.querySelector('[data-theme-part="cover-frame"]') === null)
    } finally {
      fullscreen.client.clear()
    }
  })
})
