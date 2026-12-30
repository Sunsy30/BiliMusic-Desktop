// @vitest-environment jsdom
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {useState} from 'react'
import {act, cleanup, fireEvent, render, waitFor} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'

const hoisted = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  const platform = {isMobile: true}
  const state: Record<string, unknown> = {
    current: {id: 'track:1', title: '第一首', artist: '歌手', coverUrl: 'data:image/svg+xml,<svg/>', liked: false},
    queue: [
      {id: 'track:1', title: '第一首', artist: '歌手', liked: false},
      {id: 'track:2', title: '第二首', artist: '歌手', liked: false}
    ],
    occurrences: undefined,
    status: 'playing',
    progressSeconds: 30,
    durationSeconds: 100,
    volume: 0.5,
    muted: false,
    queueOpen: false,
    queueSource: undefined,
    shuffled: false,
    repeatMode: 'off',
    rate: 1
  }
  const notify = () => {
    for (const listener of [...listeners]) listener()
  }
  const replace = (patch: Record<string, unknown>) => {
    Object.assign(state, patch)
    notify()
  }
  return {listeners, platform, state, notify, replace}
})

vi.mock('../src/services/platform', () => ({
  get isMobile() {
    return hoisted.platform.isMobile
  },
  isIOS: false,
  isAndroid: false,
  isOHOS: false,
  isDesktop: false
}))

vi.mock('../src/features/player/playerStore', async () => {
  const React = await import('react')
  function usePlayerStore<T>(selector: (state: Record<string, unknown>) => T): T {
    return React.useSyncExternalStore(
      listener => {
        hoisted.listeners.add(listener)
        return () => hoisted.listeners.delete(listener)
      },
      () => selector(hoisted.state),
      () => selector(hoisted.state)
    )
  }
  usePlayerStore.getState = () => hoisted.state
  usePlayerStore.setState = (patch: unknown) => {
    const next = typeof patch === 'function' ? (patch as (state: typeof hoisted.state) => unknown)(hoisted.state) : patch
    if (next && typeof next === 'object') hoisted.replace(next as Record<string, unknown>)
  }
  usePlayerStore.subscribe = (listener: () => void) => {
    hoisted.listeners.add(listener)
    return () => hoisted.listeners.delete(listener)
  }
  return {
    usePlayerStore,
    entryPlayer: {},
    logicalPlaybackIdentity: () => 0,
    getPlayerReadonlyState: () => hoisted.state,
    playbackClock: () => Number(hoisted.state.progressSeconds ?? 0),
    playbackRates: [0.5, 1, 1.25, 1.5, 2],
    reloadCurrentAudioSource: () => undefined
  }
})

vi.mock('../src/features/lyrics/useBiliSubtitles', () => ({
  useBiliSubtitles: () => ({active: false, lines: undefined}),
  useStoredPlaybackLyrics: () => ({saved: {data: {biasMs: 0}}, lyrics: []})
}))
vi.mock('../src/features/chapters/playingChapter', () => ({usePlayingChapter: () => undefined}))
vi.mock('../src/shared/useMarquee', () => ({useMarquee: () => false}))
vi.mock('../src/features/player/EntryList', () => ({EntryList: () => null}))
vi.mock('../src/features/player/useVolumeWheel', () => ({useVolumeWheel: () => undefined}))
vi.mock('../src/services/desktopApi', async importOriginal => {
  const original = await importOriginal<Record<string, unknown>>()
  return {...original, inDesktopShell: false}
})

const {importFavoriteFolders} = await import('../src/services/biliFavoriteImport')
const {useDockSwipe} = await import('../src/app/useDockSwipe')
const {VisualSurfaceLayout} = await import('../src/features/visual/VisualLayoutView')
import type {VisualHostSlots, VisualLayoutMountInfo} from '../src/features/visual/VisualLayoutView'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  hoisted.platform.isMobile = true
})

describe('Bug 1: biliFavoriteImport copy mode skips invalid entries and accepts trailing empty terminal page', () => {
  test('skips attr !== 0 and empty bvid entries without calling detail or recording failures, and completes on empty !has_more page', async () => {
    const detailCalls: string[] = []
    const saved = new Map<string, Set<string>>()
    const results: unknown[] = []
    const output = await importFavoriteFolders({
      folders: [{id: 101, title: '术力口', media_count: 29}],
      mode: 'copy',
      scope: 'account-1',
      copyIds: new Map(),
      stopped: () => false,
      progress: () => undefined,
      result: item => results.push(item),
      link: async () => undefined,
      videos: async (_id, page) => {
        if (page === 1) {
          return {
            medias: [
              {bvid: '', title: '缺失 BV', cover: '', attr: 0},
              {bvid: '   ', title: '空白 BV', cover: '', attr: 0},
              {bvid: 'BV1EXPIRED001', title: '已失效视频', cover: '', attr: 9},
              {bvid: 'BV1DELETED002', title: '已失效视频', cover: '', attr: 1},
              {bvid: 'BV1VALID00001', title: '有效曲目', cover: 'https://example.com/a.jpg', attr: 0}
            ],
            has_more: true
          }
        }
        return {medias: [], has_more: false}
      },
      detail: async bvid => {
        detailCalls.push(bvid)
        return {
          bvid,
          aid: 1,
          title: '有效曲目',
          coverUrl: 'https://example.com/a.jpg',
          uploaderName: 'UP',
          uploaderId: 1,
          parts: [{cid: 1, page: 1, title: 'P1', durationSeconds: 180, coverUrl: ''}]
        }
      },
      save: async (_scope, id, name, entries) => {
        const set = saved.get(id) ?? new Set<string>()
        for (const entry of entries) set.add(entry.track.id)
        saved.set(id, set)
        return {id, name, description: '', isSystem: false, createdAt: 0, updatedAt: 0, trackCount: set.size}
      }
    })
    expect(detailCalls).toEqual(['BV1VALID00001'])
    expect(output).toHaveLength(1)
    expect(output[0].error).toBeUndefined()
    expect(output[0].count).toBe(1)
    expect(results).toHaveLength(1)
  })
})

describe('Bug 2: mobile full-screen player .lyrics-topbar keeps 3 single-row columns when sleep timer is active', () => {
  test('mobile.css, visual-composition.css and controls.css assign col 1 back, col 2 sleep badge and col 3 actions without :has()', async () => {
    const [mobileCss, visualCss, controlsCss] = await Promise.all([readFile(join(process.cwd(), 'src/styles/mobile.css'), 'utf8'), readFile(join(process.cwd(), 'src/styles/visual-composition.css'), 'utf8'), readFile(join(process.cwd(), 'src/styles/controls.css'), 'utf8')])

    // Both mobile.css blocks use a 3-column grid (40px minmax(0,1fr) auto)
    const mobileTopbarCols = [...mobileCss.matchAll(/\.lyrics-topbar\s*\{[^}]*grid-template-columns:\s*([^;}]+)/g)].map(match => match[1].trim())
    expect(mobileTopbarCols.length).toBeGreaterThanOrEqual(2)
    for (const columns of mobileTopbarCols) {
      expect(columns).toMatch(/^40px\s+minmax\(0,\s*1fr\)\s+auto$/)
    }
    expect(mobileCss).toContain('.lyrics-topbar .lyrics-actions { grid-area:1/3;justify-self:end; }')

    // visual-composition.css mobile-player-surface uses 44px minmax(0, 1fr) auto and explicit col 1 / col 3 placement
    const visualMobileTopbar = visualCss.match(/:root\[data-layout='mobile'\] \.mobile-player-surface \.lyrics-topbar\s*\{[^}]*\}/)?.[0] ?? ''
    expect(visualMobileTopbar).toContain('grid-template-columns: 44px minmax(0, 1fr) auto;')
    expect(visualCss).toContain(":root[data-layout='mobile'] .mobile-player-surface .lyrics-topbar > [data-region='player.back'] > button")
    expect(visualCss).toContain(":root[data-layout='mobile'] .mobile-player-surface .lyrics-topbar .lyrics-actions")
    const visualMobileActions = visualCss.match(/:root\[data-layout='mobile'\] \.mobile-player-surface \.lyrics-topbar \.lyrics-actions\s*\{[^}]*\}/)?.[0] ?? ''
    expect(visualMobileActions).toContain('grid-area: 1 / 3;')
    expect(visualMobileActions).toContain('justify-self: end;')
    expect(visualMobileActions).toContain('flex-wrap: nowrap;')

    // Duplicate preview stays 3 centered columns
    const visualDupPreview = visualCss.match(/:root\[data-layout='mobile'\] \.mobile-player-surface \.lyrics-topbar\[data-duplicate-preview\]\s*\{[^}]*\}/)?.[0] ?? ''
    expect(visualDupPreview).toContain('grid-template-columns: minmax(44px, 1fr) max-content minmax(44px, 1fr);')

    // Sleep status sits in col 2 with safe overflow clamping and no :has() selector
    const mobileSleepRule = controlsCss.match(/:root\[data-layout='mobile'\] \.lyrics-topbar \.lyrics-sleep-status\s*\{[^}]*\}/)?.[0] ?? ''
    expect(mobileSleepRule).toContain('grid-area: 1 / 2;')
    expect(mobileSleepRule).toContain('justify-self: start;')
    expect(mobileSleepRule).toContain('min-width: 0;')
    expect(mobileSleepRule).toContain('max-width: 100%;')
    expect(mobileCss).not.toContain('.lyrics-topbar:has(')
    expect(controlsCss).not.toContain('.lyrics-topbar:has(')
    expect(visualCss).not.toContain('.lyrics-topbar:has(')
  })
})

describe('Bug 3: dock swipe animation and local track never spawn a ghost favorite safety-rail button', () => {
  function buildMobileBarSlots(favorite: VisualHostSlots['favorite']): VisualHostSlots {
    return {
      title: (
        <button type="button" className="dock-track" data-visual-control="title" data-visual-binding="title">
          第一首
        </button>
      ),
      favorite,
      collapse: null,
      transport: (
        <>
          <button type="button" data-visual-control="previous" data-visual-binding="previous" aria-label="上一首" style={{display: 'none'}} />
          <button type="button" data-visual-control="playPause" data-visual-binding="playPause" className="play-toggle" aria-label="播放" />
          <button type="button" data-visual-control="next" data-visual-binding="next" aria-label="下一首" style={{display: 'none'}} />
        </>
      ),
      lyrics_toggle: null,
      queue: <button type="button" data-visual-control="queue" data-visual-binding="queue" className="queue-control" aria-label="播放队列" />,
      progress: <input type="range" data-visual-control="seek" data-visual-binding="seek" aria-label="播放进度" min={0} max={100} defaultValue={30} />,
      volume: <input type="range" data-visual-control="volume" data-visual-binding="volume" aria-label="音量" min={0} max={1} step={0.01} defaultValue={0.5} style={{display: 'none'}} />
    }
  }

  test('VisualLayoutView on player-bar defers audit during dock-swipe-enter-left (opacity: 0) and re-audits cleanly on dock-swipe-idle', async () => {
    const previousWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', {value: 390, configurable: true, writable: true})
    try {
      const infos: VisualLayoutMountInfo[] = []
      const slots = buildMobileBarSlots(
        <button type="button" className="dock-heart" data-visual-control="favorite" data-visual-binding="favorite" aria-label="喜欢当前歌曲">
          喜欢
        </button>
      )
      const view = render(
        <VisualSurfaceLayout
          surface="player-bar"
          hostLayout="mobile"
          slots={slots}
          nodeClasses={{
            'player.bar_track_group': 'dock-track-group dock-swipe-idle',
            'player.bar_track_group_lyrics': 'dock-track-group dock-swipe-idle'
          }}
          callbacks={{onBack: () => undefined, onExpand: () => undefined, onQueue: () => undefined, onFavorite: () => undefined, favoritePending: false}}
          onMountInfo={info => infos.push(info)}
        />
      )
      await waitFor(() => expect(infos.length).toBeGreaterThan(0))
      expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
      expect(infos.at(-1)?.capabilities).toContain('favorite')

      const trackGroup = view.container.querySelector('.dock-track-group') as HTMLElement
      expect(trackGroup).not.toBeNull()

      // Simulate dock swipe enter animation: opacity: 0 + dock-swipe-enter-left class
      await act(async () => {
        trackGroup.style.opacity = '0'
        trackGroup.classList.remove('dock-swipe-idle')
        trackGroup.classList.add('dock-swipe-enter-left')
        await Promise.resolve()
      })
      expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
      expect(view.container.querySelector('.visual-layout-safety [data-focus="visual:favorite"]')).toBeNull()

      // Settle back to dock-swipe-idle and opacity: 1 -> observer re-audits cleanly with no stuck safety button
      await act(async () => {
        trackGroup.style.opacity = '1'
        trackGroup.classList.remove('dock-swipe-enter-left')
        trackGroup.classList.add('dock-swipe-idle')
        await Promise.resolve()
      })
      await waitFor(() => {
        expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
        expect(infos.at(-1)?.capabilities).toContain('favorite')
        expect(infos.at(-1)?.safety.shown).toBe(false)
      })
    } finally {
      Object.defineProperty(window, 'innerWidth', {value: previousWidth, configurable: true, writable: true})
    }
  })

  test('VisualLayoutView on player-bar does not spawn a ghost favorite safety control when local track omits favorite slot and callback', async () => {
    const previousWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', {value: 390, configurable: true, writable: true})
    try {
      const infos: VisualLayoutMountInfo[] = []
      const slots = buildMobileBarSlots(null)
      const view = render(
        <VisualSurfaceLayout
          surface="player-bar"
          hostLayout="mobile"
          slots={slots}
          nodeClasses={{
            'player.bar_track_group': 'dock-track-group dock-swipe-idle',
            'player.bar_track_group_lyrics': 'dock-track-group dock-swipe-idle'
          }}
          callbacks={{onBack: () => undefined, onExpand: () => undefined, onQueue: () => undefined, onFavorite: undefined, favoritePending: false}}
          onMountInfo={info => infos.push(info)}
        />
      )
      await waitFor(() => expect(infos.length).toBeGreaterThan(0))
      expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
      expect(view.container.querySelector('.visual-layout-safety [data-focus="visual:favorite"]')).toBeNull()
      expect(infos.at(-1)?.safety.shown).toBe(false)
    } finally {
      Object.defineProperty(window, 'innerWidth', {value: previousWidth, configurable: true, writable: true})
    }
  })

  test('useDockSwipe skips enter animation under prefers-reduced-motion and clears stuck enter phase via fallback timer', () => {
    vi.useFakeTimers()

    function SwipeHarness({initialId}: {readonly initialId: string}) {
      const [currentId, setCurrentId] = useState(initialId)
      const {dockHostRef, startDockSwipe, moveDockSwipe, settleDockSwipe, onDockAnimationEnd} = useDockSwipe({
        currentId,
        onNext: () => setCurrentId('track:2'),
        onPrevious: () => setCurrentId('track:0')
      })
      return (
        <footer ref={dockHostRef} data-testid="dock" onPointerDown={startDockSwipe} onPointerMove={moveDockSwipe} onPointerUp={event => settleDockSwipe(event, true, performance.now() + 1200)} onAnimationEnd={onDockAnimationEnd}>
          <div className="dock-track-group dock-swipe-idle" data-testid="dock-group">
            <button type="button" className="dock-track">
              {currentId}
            </button>
          </div>
        </footer>
      )
    }

    const touchPointerEvent = (type: string, clientX: number, clientY: number) => {
      const event = new window.MouseEvent(type, {bubbles: true, cancelable: true, button: 0, clientX, clientY})
      Object.defineProperties(event, {isPrimary: {value: true}, pointerId: {value: 1}, pointerType: {value: 'touch'}})
      return event
    }

    const swipeLeft = (dock: HTMLElement, button: HTMLElement) => {
      button.setPointerCapture = vi.fn()
      fireEvent(button, touchPointerEvent('pointerdown', 220, 20))
      fireEvent(dock, touchPointerEvent('pointermove', 120, 22))
      fireEvent(dock, touchPointerEvent('pointerup', 80, 22))
    }

    // (1) Under prefers-reduced-motion: reduce, enter-left is never left stuck on the DOM
    window.matchMedia = vi.fn().mockImplementation(query => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
    const reducedView = render(<SwipeHarness initialId="track:1" />)
    swipeLeft(reducedView.getByTestId('dock'), reducedView.getByRole('button', {name: 'track:1'}))
    expect(reducedView.getByRole('button', {name: 'track:2'})).toBeTruthy()
    expect(reducedView.getByTestId('dock-group').classList.contains('dock-swipe-idle')).toBe(true)
    expect(reducedView.getByTestId('dock-group').classList.contains('dock-swipe-enter-left')).toBe(false)
    reducedView.unmount()

    // (2) With motion enabled, if animationend never fires, the fallback timer settles back to dock-swipe-idle
    window.matchMedia = vi.fn().mockImplementation(query => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
    const motionView = render(<SwipeHarness initialId="track:1" />)
    swipeLeft(motionView.getByTestId('dock'), motionView.getByRole('button', {name: 'track:1'}))
    const group = motionView.getByTestId('dock-group')
    expect(group.classList.contains('dock-swipe-enter-left')).toBe(true)

    act(() => {
      vi.advanceTimersByTime(400)
    })
    expect(group.classList.contains('dock-swipe-idle')).toBe(true)
    expect(group.classList.contains('dock-swipe-enter-left')).toBe(false)
    motionView.unmount()
  })
})
