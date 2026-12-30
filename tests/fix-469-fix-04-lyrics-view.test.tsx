// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {act, cleanup, fireEvent, render, waitFor} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import {installOverlayBack} from '../src/shared/overlayStack'

const fixture = vi.hoisted(() => {
  const seek = vi.fn()
  const listeners = new Set<() => void>()
  let lines = [
    {timeMs: 0, text: '第一句歌词'},
    {timeMs: 2000, text: '第二句歌词'},
    {timeMs: 5000, text: '第三句歌词'},
    {timeMs: 9000, text: '第四句歌词'}
  ]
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
  const setState = (patch: Record<string, unknown>) => {
    fixture.state = {...fixture.state, ...patch}
    for (const listener of listeners) listener()
  }
  const setLines = (next: Array<{timeMs: number; text: string}>) => {
    lines = next
  }
  const getLines = () => lines
  return {state, seek, listeners, setState, setLines, getLines}
})

vi.mock('../src/features/player/playerStore', async () => {
  const React = await import('react')
  function usePlayerStore<T>(selector: (state: Record<string, unknown>) => T): T {
    return React.useSyncExternalStore(
      listener => {
        fixture.listeners.add(listener)
        return () => fixture.listeners.delete(listener)
      },
      () => selector(fixture.state),
      () => selector(fixture.state)
    )
  }
  usePlayerStore.getState = () => fixture.state
  usePlayerStore.subscribe = (listener: () => void) => {
    fixture.listeners.add(listener)
    return () => fixture.listeners.delete(listener)
  }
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
    getStoredLyrics: async () => {
      const lines = fixture.getLines()
      return {
        trackId: (fixture.state.current as {id: string}).id,
        provider: 'local',
        rawText: lines.map(line => `[${String(Math.floor(line.timeMs / 60000)).padStart(2, '0')}:${String(Math.floor((line.timeMs % 60000) / 1000)).padStart(2, '0')}.00]${line.text}`).join('\n'),
        parsedJson: JSON.stringify(lines),
        biasMs: 0
      }
    },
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
    value: vi.fn((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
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
  fixture.state = {...fixture.state, progressSeconds: 2}
  fixture.setLines([
    {timeMs: 0, text: '第一句歌词'},
    {timeMs: 2000, text: '第二句歌词'},
    {timeMs: 5000, text: '第三句歌词'},
    {timeMs: 9000, text: '第四句歌词'}
  ])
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

  test('opening bias editor via ActionMenu pauses the 6s browsing auto-return timer', async () => {
    const {view} = mountLyrics()
    await waitFor(() => {
      expect(view.container.querySelectorAll('.lyric-scroll-content p').length).toBe(4)
    })
    const scroll = view.container.querySelector('.lyrics-scroll') as HTMLDivElement
    vi.useFakeTimers()

    // Enter browsing mode via wheel
    fireEvent.wheel(scroll)
    expect(scroll.dataset.browsing).toBe('true')

    // Open ActionMenu and assert "调整歌词时间" menuitem exists (no silent fallback)
    const menuTrigger = view.getByRole('button', {name: '歌词页面更多操作'})
    fireEvent.click(menuTrigger)
    const biasItem = view.getByRole('menuitem', {name: '调整歌词时间'})
    expect(biasItem).toBeTruthy()
    fireEvent.click(biasItem)

    // Verify timing preview / biasOpen is active and browsing stays active past 6s
    expect(scroll.classList.contains('lyrics-timing-preview')).toBe(true)
    act(() => {
      vi.advanceTimersByTime(10_000)
    })
    expect(scroll.dataset.browsing).toBe('true')
  })

  test('windowed lyric follow shift does not falsely trigger browsingLyrics', async () => {
    let rowOffsetBase = 0
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
      if (this.dataset?.lyricIndex !== undefined) return rowOffsetBase + Number(this.dataset.lyricIndex) * 72
      return 0
    })
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset?.lyricIndex !== undefined ? 60 : 400
    })
    const longLines = Array.from({length: 360}, (_, index) => ({
      timeMs: index * 1000,
      text: `长歌词第 ${index} 句`
    }))
    fixture.setLines(longLines)
    // Start at line 119 (window start = 20) and advance to 120 (window start shifts to 60)
    fixture.state = {...fixture.state, progressSeconds: 119.1}
    const {view} = mountLyrics()
    await waitFor(() => {
      expect(view.container.querySelectorAll('[data-lyric-index]').length).toBeGreaterThan(20)
    })
    const scroll = view.container.querySelector('.lyrics-scroll') as HTMLDivElement
    Object.defineProperty(scroll, 'clientHeight', {configurable: true, value: 400})
    Object.defineProperty(scroll, 'scrollHeight', {configurable: true, value: 30_000})

    // Place scrollTop near line 119 (8462px) so spring animate stays non-instant and ONLY useLyricWindow shifts scrollTop by +288px
    scroll.scrollTop = 8462
    rowOffsetBase = 288
    act(() => {
      fixture.setState({progressSeconds: 120.1})
    })
    expect(scroll.scrollTop).toBe(8462 + 288)
    // Simulate browser firing native scroll event for the programmatic scrollTop written by useLyricWindow
    fireEvent.scroll(scroll)
    expect(scroll.dataset.browsing).toBeUndefined()
  })
})
