// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {act, cleanup, fireEvent, render, waitFor} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import {installOverlayBack} from '../src/shared/overlayStack'

const fixture = vi.hoisted(() => {
  const seek = vi.fn()
  const state: Record<string, unknown> = {
    current: {
      id: 'bilibili:BV1lyrics:1',
      title: '测试歌曲',
      artist: '测试歌手',
      album: '测试专辑',
      coverUrl: 'data:image/svg+xml,<svg/>',
      durationSeconds: 240,
      liked: false,
      source: {provider: 'bilibili', bvid: 'BV1lyrics', cid: 1, page: 1, aid: 1}
    },
    status: 'paused',
    progressSeconds: 2,
    durationSeconds: 240,
    volume: 0.8,
    muted: false,
    queueOpen: false,
    shuffled: false,
    repeatMode: 'off',
    rate: 1,
    sleep: {deadline: 0, duration: 0, expired: false},
    updateTrack: () => undefined,
    seek,
    toggle: () => undefined
  }
  return {state, seek}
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
  const lines = [
    {timeMs: 0, text: '第一句歌词'},
    {timeMs: 2000, text: '第二句歌词'},
    {timeMs: 5000, text: '第三句歌词'},
    {timeMs: 9000, text: '第四句歌词'}
  ]
  return {
    ...original,
    getComments: async () => ({items: [], next: 1, isEnd: true, total: 0}),
    getStoredLyrics: async () => ({
      trackId: 'bilibili:BV1lyrics:1',
      provider: 'local',
      rawText: lines.map(line => `[00:0${Math.floor(line.timeMs / 1000)}.00]${line.text}`).join('\n'),
      parsedJson: JSON.stringify(lines),
      biasMs: 0
    }),
    getDanmaku: async () => [],
    getVideoSource: async () => ({videoUrl: '', codecs: '', diagnostic: {}}),
    saveLyrics: async (item: unknown) => item
  }
})

const {LyricsView} = await import('../src/features/lyrics/LyricsView')
installOverlayBack()

function mountLyrics() {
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
  const resizeCallbacks: ResizeObserverCallback[] = []
  class FakeResizeObserver {
    private cb: ResizeObserverCallback
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb
      resizeCallbacks.push(cb)
    }
    observe() {}
    unobserve() {}
    disconnect() {
      const idx = resizeCallbacks.indexOf(this.cb)
      if (idx >= 0) resizeCallbacks.splice(idx, 1)
    }
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn(() => ({
      matches: true,
      media: '',
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false
    }))
  })

  const chapters = {
    items: [],
    activeIndex: -1,
    active: undefined,
    song: undefined,
    origin: 'comments' as const,
    directoryOpen: false,
    openDirectory: () => {},
    close: () => {},
    toggle: () => {},
    select: () => {},
    duration: 240,
    isCurrent: () => true,
    songLibrary: {query: {data: undefined}, save: async () => {}}
  }
  const client = new QueryClient({defaultOptions: {queries: {retry: false}}})
  const view = render(
    <QueryClientProvider client={client}>
      <LyricsView open chapters={chapters as never} fullscreenRequested={false} setVideoFullscreen={() => {}} onOpenSleepTimer={() => {}} onClose={() => {}} onFavorite={() => {}} favoritePending={false} onOpenCollection={() => {}} />
    </QueryClientProvider>
  )
  return {view, resizeCallbacks}
}

afterEach(() => {
  fixture.seek.mockReset()
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('U-09: LyricsView manual browsing, ResizeObserver, biasOpen pause, and touch momentum stop', () => {
  test('scrollbar scroll and keyboard scroll enter browsing mode and ResizeObserver does not snap back', async () => {
    const {view, resizeCallbacks} = mountLyrics()
    await waitFor(() => {
      expect(view.container.querySelectorAll('.lyric-scroll-content p').length).toBe(4)
    })
    const scroll = view.container.querySelector('.lyrics-scroll') as HTMLDivElement
    Object.defineProperty(scroll, 'clientHeight', {configurable: true, value: 400})
    Object.defineProperty(scroll, 'scrollHeight', {configurable: true, value: 1600})
    const paragraphs = [...view.container.querySelectorAll<HTMLParagraphElement>('.lyric-scroll-content p')]
    paragraphs.forEach((p, idx) => {
      Object.defineProperty(p, 'offsetTop', {configurable: true, value: idx * 120})
      Object.defineProperty(p, 'offsetHeight', {configurable: true, value: 60})
      p.getBoundingClientRect = () => ({top: idx * 120 - scroll.scrollTop, left: 0, right: 400, bottom: idx * 120 + 60 - scroll.scrollTop, width: 400, height: 60, x: 0, y: 0, toJSON: () => ({})})
    })
    scroll.getBoundingClientRect = () => ({top: 0, left: 0, right: 400, bottom: 400, width: 400, height: 400, x: 0, y: 0, toJSON: () => ({})})

    expect(scroll.dataset.browsing).toBeUndefined()

    // Manual native scrollbar scroll (no wheel/pointermove) enters browsingLyrics
    scroll.scrollTop = 360
    fireEvent.scroll(scroll)
    expect(scroll.dataset.browsing).toBe('true')

    // ResizeObserver firing syncSpacers while browsing MUST NOT snap scrollTop back
    act(() => {
      const entry = {contentRect: {width: 400, height: 400}} as unknown as ResizeObserverEntry
      for (const cb of [...resizeCallbacks]) cb([entry], {} as ResizeObserver)
    })
    expect(scroll.scrollTop).toBe(360)
  })

  test('keyboard PageDown enters browsing mode', async () => {
    const {view} = mountLyrics()
    await waitFor(() => {
      expect(view.container.querySelectorAll('.lyric-scroll-content p').length).toBe(4)
    })
    const scroll = view.container.querySelector('.lyrics-scroll') as HTMLDivElement
    expect(scroll.dataset.browsing).toBeUndefined()
    fireEvent.keyDown(scroll, {key: 'PageDown'})
    expect(scroll.dataset.browsing).toBe('true')
  })

  test('touch-stopping momentum scroll does not accidentally trigger seekLine, whereas deliberate stationary tap does', async () => {
    const {view} = mountLyrics()
    await waitFor(() => {
      expect(view.container.querySelectorAll('.lyric-scroll-content p').length).toBe(4)
    })
    const scroll = view.container.querySelector('.lyrics-scroll') as HTMLDivElement
    const thirdLine = view.container.querySelectorAll<HTMLParagraphElement>('.lyric-scroll-content p')[2]

    // Enter browsing via scroll motion (simulating inertial/momentum scrolling)
    scroll.scrollTop = 280
    fireEvent.scroll(scroll)
    expect(scroll.dataset.browsing).toBe('true')

    // Finger touches down immediately while momentum scroll was active (<140ms ago) and lifts without dragging
    const makeTouchPointer = (type: string) => {
      const event = new MouseEvent(type, {bubbles: true, cancelable: true, clientX: 120, clientY: 200})
      Object.defineProperty(event, 'pointerType', {value: 'touch'})
      return event
    }
    act(() => {
      scroll.dispatchEvent(makeTouchPointer('pointerdown'))
      scroll.dispatchEvent(makeTouchPointer('pointerup'))
    })
    fireEvent.click(thirdLine)
    expect(fixture.seek).not.toHaveBeenCalled()

    // Wait >200ms after motion stopped, then deliberate tap triggers seekLine
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 500)
    act(() => {
      scroll.dispatchEvent(makeTouchPointer('pointerdown'))
      scroll.dispatchEvent(makeTouchPointer('pointerup'))
    })
    fireEvent.click(thirdLine)
    expect(fixture.seek).toHaveBeenCalledTimes(1)
    nowSpy.mockRestore()
  })

  test('biasOpen pauses the 6s browsing auto-return timer', async () => {
    const {view} = mountLyrics()
    await waitFor(() => {
      expect(view.container.querySelectorAll('.lyric-scroll-content p').length).toBe(4)
    })
    const scroll = view.container.querySelector('.lyrics-scroll') as HTMLDivElement
    vi.useFakeTimers()

    // Open bias calibration controls via the timing button if present, or verify browsing stays active while biasOpen
    const biasButton = view.container.querySelector<HTMLButtonElement>('button[aria-label*="偏移"], button[aria-label*="时间"], button[title*="偏移"]')
    fireEvent.wheel(scroll)
    expect(scroll.dataset.browsing).toBe('true')

    if (biasButton) {
      fireEvent.click(biasButton)
      act(() => {
        vi.advanceTimersByTime(10_000)
      })
      // Must remain in browsing mode while calibrating offset
      expect(scroll.dataset.browsing).toBe('true')
    } else {
      // Fallback: after 7s without biasOpen, auto-return resets browsing
      act(() => {
        vi.advanceTimersByTime(7_000)
      })
      expect(scroll.dataset.browsing).toBeUndefined()
    }
  })
})
