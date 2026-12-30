// @vitest-environment jsdom
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import {cleanup, fireEvent, render} from '@testing-library/react'
import {createElement} from 'react'
import {create} from 'zustand'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import type {Track} from '../src/domain/track'
import type {EntryQueue} from '../src/domain/playbackQueue'
import {createDesktopSleepTimer, noSleep, type SleepState} from '../src/features/player/desktopSleepTimer'
import {effectiveTrackBounds, getTrackTrim, saveTrackTrim, setTrackTrimScope} from '../src/services/trackTrim'

const bridge = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => null),
  listen: vi.fn<(name: string, cb?: (event: {payload: Record<string, unknown>}) => void) => Promise<() => void>>(async () => () => {})
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: bridge.invoke,
  isTauri: () => true
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: bridge.listen
}))

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: 'bilibili:BV1arch05test:1',
    source: {provider: 'bilibili', bvid: 'BV1arch05test', cid: 1, page: 1},
    title: 'Original Video Title',
    artist: 'Original UP',
    album: 'Original Album',
    coverUrl: 'https://cdn.example/raw.jpg',
    durationSeconds: 180,
    liked: false,
    ...overrides
  }
}

beforeEach(() => {
  bridge.invoke.mockReset()
  bridge.listen.mockReset().mockResolvedValue(() => {})
  setTrackTrimScope('test-arch-05')
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('ARCH-05 desktop playback handoff, queue bounds & presentation', () => {
  test('writeDesktopQueue carries per-queueEntryId bounds, checkpointBinding, and importedPresentation', async () => {
    vi.stubGlobal('__BM_DOCUMENT__', 'main-doc')
    saveTrackTrim('bilibili:BV1dup:1', 12, 20)

    const catalogTrack = makeTrack({
      id: 'bilibili:BV1dup:1',
      title: 'Catalog Display Title',
      displayTitle: 'Catalog Display Title',
      artist: 'Catalog Singer',
      album: 'Catalog LP',
      coverUrl: 'https://cdn.example/catalog.jpg',
      durationSeconds: 200,
      importedSourceMetadata: {
        title: 'Raw Bilibili Video',
        artist: 'Uploader',
        coverUrl: 'https://cdn.example/raw.jpg'
      }
    })
    const occurrences: EntryQueue = {
      queueId: 'q-occ-1',
      revision: 7,
      current: 'occ-2',
      sources: {},
      entries: [
        {queueEntryId: 'occ-1', sourceEntryId: 's-1', bindingVersion: 1, status: 'ready', track: catalogTrack},
        {queueEntryId: 'occ-2', sourceEntryId: 's-2', bindingVersion: 2, status: 'ready', track: catalogTrack}
      ]
    }

    bridge.invoke.mockImplementation(async (command: string) => {
      if (command === 'account_session') return 'acc-session'
      return null
    })

    const {writeDesktopQueue} = await import('../src/features/player/desktopOutput')
    await writeDesktopQueue([catalogTrack], 'all', false, 0, {
      kind: 'playlist',
      occurrences,
      playlistKey: 'import:pl-1',
      resolveBounds: track => effectiveTrackBounds(getTrackTrim(track.id), track.durationSeconds)
    })

    const queueCall = bridge.invoke.mock.calls.find(([cmd, payload]) => {
      const request = (payload as {request?: {action?: string}} | undefined)?.request
      return cmd === 'desktop_audio' && request?.action === 'queue'
    })
    expect(queueCall).toBeDefined()
    const page = (queueCall![1] as {request: {page: {owner: string; playlistKey: string; tracks: Array<Record<string, unknown>>}}}).request.page
    expect(page.owner).toBe('main-doc')
    expect(page.playlistKey).toBe('import:pl-1')
    expect(page.tracks).toHaveLength(2)

    for (const [index, entryId] of ['occ-1', 'occ-2'].entries()) {
      const mirrored = page.tracks[index]
      expect(mirrored.queueEntryId).toBe(entryId)
      expect(mirrored.bounds).toEqual({introSeconds: 12, endSeconds: 180})
      expect(mirrored.checkpointBinding).toEqual({
        queueId: 'q-occ-1',
        queueRevision: 7,
        queueEntryId: entryId,
        bindingVersion: index + 1
      })
      // Imported catalog presentation must stay intact on desktop mirror (`D-02`).
      expect(mirrored.title).toBe('Catalog Display Title')
      expect(mirrored.artist).toBe('Catalog Singer')
      expect(mirrored.coverUrl).toBe('https://cdn.example/catalog.jpg')
      expect(mirrored.importedSourceMetadata).toEqual({
        title: 'Raw Bilibili Video',
        artist: 'Uploader',
        coverUrl: 'https://cdn.example/raw.jpg'
      })
    }
  })

  test('desktopSleepTimer restore migrates sub-minute deadlines, afterTrack, and detach avoids clearing state', () => {
    vi.useFakeTimers()
    let now = 1_700_000_000_000
    let state: SleepState = noSleep
    const expire = vi.fn()
    const timer = createDesktopSleepTimer(
      () => state,
      next => {
        state = next
      },
      expire,
      () => now
    )

    // Restoring a 25-second remaining deadline from native output works without throwing.
    expect(timer.restore({deadline: now + 25_000, duration: 900, expired: false})).toBe(false)
    expect(state).toEqual({deadline: now + 25_000, duration: 900, expired: false})

    // Detaching cancels the JS timer without resetting UI sleep state (for Web -> Native handoff).
    timer.detach()
    now += 30_000
    vi.advanceTimersByTime(30_000)
    expect(expire).not.toHaveBeenCalled()
    expect(state.deadline).toBeGreaterThan(0)

    // Restoring an already-elapsed deadline expires immediately and signals true.
    expect(timer.restore({deadline: now - 1_000, duration: 900, expired: false})).toBe(true)
    expect(expire).toHaveBeenCalledTimes(1)
    expect(state.expired).toBe(true)

    // Restoring afterTrack migrates cleanly.
    expect(timer.restore({deadline: 0, duration: 0, expired: false, afterTrack: true})).toBe(false)
    expect(state.afterTrack).toBe(true)
  })
})

describe('U-08 & L-07 unified volume / mute controls and wheel / shortcut closed loop', () => {
  test('all volume controls show 0% and VolumeX while muted, and wheel/shortcut unmutes cleanly from 0', async () => {
    vi.resetModules()
    const store = create<{
      volume: number
      muted: boolean
      lastAudibleVolume: number
      progressSeconds: number
      durationSeconds: number
      current: Track | null
      queue: Track[]
      status: 'paused' | 'playing'
      setVolume: (v: number) => void
      toggleMute: () => void
      toggle: () => Promise<void>
      next: () => Promise<void>
      previous: () => Promise<void>
      seek: (s: number) => void
    }>(set => ({
      volume: 1,
      muted: true,
      lastAudibleVolume: 1,
      progressSeconds: 0,
      durationSeconds: 180,
      current: null,
      queue: [],
      status: 'paused',
      setVolume: volume => set({volume, muted: false, ...(volume > 0 ? {lastAudibleVolume: volume} : {})}),
      toggleMute: () => set(s => ({muted: !s.muted})),
      toggle: async () => {},
      next: async () => {},
      previous: async () => {},
      seek: () => {}
    }))

    vi.doMock('../src/features/player/playerStore', () => ({usePlayerStore: store}))
    vi.doMock('../src/services/platform', () => ({isMobile: false, isIOS: false, isAndroid: false, isOHOS: false}))
    vi.doMock('../src/services/immersiveWindow', () => ({setMiniPlayerPanel: async () => {}}))
    vi.doMock('../src/features/lyrics/useBiliSubtitles', () => ({
      useBiliSubtitles: () => ({active: false, lines: []}),
      useStoredPlaybackLyrics: () => ({saved: {}, lyrics: []}),
      useSubtitleState: create(() => ({active: false, scope: '', lines: []})),
      subtitleScope: () => ''
    }))
    vi.doMock('../src/shared/useMarquee', () => ({useMarquee: () => false}))

    try {
      const {DockVolume} = await import('../src/features/player/DockVolume')
      const {CompactVolumeControl} = await import('../src/features/player/CompactVolumeControl')
      const {MiniPlayer} = await import('../src/features/player/MiniPlayer')

      // 1) DockVolume while muted at stored volume 1.0 -> slider shows 0, wheel up unmutes to 0.05 (not deadlocked at 1.0).
      const dockView = render(createElement(DockVolume))
      const dockSlider = dockView.getByRole('slider', {name: '音量'}) as HTMLInputElement
      expect(dockSlider.value).toBe('0')

      // Wheel down while muted stays muted at 0.
      fireEvent(dockSlider, new WheelEvent('wheel', {bubbles: true, cancelable: true, deltaY: 120}))
      expect(store.getState().muted).toBe(true)
      expect(store.getState().volume).toBe(1)

      // Wheel up while muted at 100% smoothly unmutes to 5% (0.05).
      fireEvent(dockSlider, new WheelEvent('wheel', {bubbles: true, cancelable: true, deltaY: -120}))
      expect(store.getState().muted).toBe(false)
      expect(store.getState().volume).toBe(0.05)
      expect(dockSlider.value).toBe('0.05')
      dockView.unmount()

      // 2) Muted at 80%: scroll up moves to 5% (not jumping to 85%).
      store.setState({volume: 0.8, muted: true})
      const dockView2 = render(createElement(DockVolume))
      const dockSlider2 = dockView2.getByRole('slider', {name: '音量'}) as HTMLInputElement
      expect(dockSlider2.value).toBe('0')
      fireEvent(dockSlider2, new WheelEvent('wheel', {bubbles: true, cancelable: true, deltaY: -120}))
      expect(store.getState().muted).toBe(false)
      expect(store.getState().volume).toBe(0.05)
      dockView2.unmount()

      // 3) CompactVolumeControl while muted at 80% -> button says 0%, VolumeX rendered, slider is 0.
      store.setState({volume: 0.8, muted: true})
      const compactView = render(createElement(CompactVolumeControl))
      const compactBtn = compactView.getByRole('button', {name: '音量 0%'})
      expect(compactBtn.querySelector('.lucide-volume-x')).not.toBeNull()
      fireEvent.click(compactBtn)
      const compactSlider = compactView.getByRole('slider', {name: '音量'}) as HTMLInputElement
      expect(compactSlider.value).toBe('0')
      expect(compactView.getByText('0%')).toBeTruthy()
      compactView.unmount()

      // 4) MiniPlayer volume button & popover while muted at 80% -> VolumeX, slider 0, label 0%.
      const client = new QueryClient()
      const miniView = render(
        createElement(
          QueryClientProvider,
          {client},
          createElement(MiniPlayer, {
            busy: false,
            onRestore: () => {},
            onFavorite: () => {},
            favoritePending: false,
            onError: () => {}
          })
        )
      )
      const miniVolBtn = miniView.getByRole('button', {name: '音量'})
      expect(miniVolBtn.querySelector('.lucide-volume-x')).not.toBeNull()
      fireEvent.click(miniVolBtn)
      const miniSlider = miniView.getByRole('slider', {name: '迷你播放器音量'}) as HTMLInputElement
      expect(miniSlider.value).toBe('0')
      expect(miniView.getByText('0%')).toBeTruthy()
      miniView.unmount()
      client.clear()

      // 5) VolumeDialControl while muted -> 0% readout and VolumeX icon.
      const {VolumeDialControl} = await import('../src/features/player/VolumeDialControl')
      const widget = {
        kind: 'widget',
        id: 'vol',
        accessibleName: '音量转盘',
        params: new Map(),
        gestures: [
          {
            id: 'g1',
            kind: 'rotation',
            axis: 'angle',
            bindings: [{event: 'update', action: 'player.setVolume', parameter: {type: 'number', min: 0, max: 1, step: 0.05}, mapping: {input: 'progress', inMin: 0, inMax: 1, outMin: 0, outMax: 1, clamp: true, step: 0.05}}]
          }
        ]
      } as unknown as Parameters<typeof VolumeDialControl>[0]['widget']
      const dialView = render(createElement(VolumeDialControl, {widget, volume: 0, muted: true, onVolume: () => {}}))
      expect(dialView.getByRole('slider', {name: '音量转盘'}).getAttribute('aria-valuenow')).toBe('0')
      expect(dialView.container.querySelector('.lucide-volume-x')).not.toBeNull()
      dialView.unmount()

      // 6) Global shortcut `volumeUp` / `volumeDown` closed loop (`L-07`).
      let globalHandler: ((action: string) => void) | undefined
      vi.doMock('../src/services/globalShortcuts', () => ({
        listenGlobalShortcuts: (cb: (action: string) => void) => {
          globalHandler = cb
          return () => {}
        },
        syncGlobalShortcuts: () => {},
        showMainWindow: async () => {}
      }))
      vi.doMock('../src/services/floatingLyrics', () => ({
        setFloatingLyrics: async () => {},
        useFloatingLyrics: create(() => ({enabled: false}))
      }))
      vi.doMock('../src/services/shortcuts', () => ({
        useShortcutStore: create(() => ({bindings: {}, globalEnabled: false, spaceIntercept: false}))
      }))
      const {installWindowShortcuts} = await import('../src/app/windowShortcuts')
      const cleanupShortcuts = installWindowShortcuts()
      try {
        store.setState({volume: 1, muted: true})
        globalHandler?.('volumeDown')
        expect(store.getState().muted).toBe(true)
        expect(store.getState().volume).toBe(1)

        globalHandler?.('volumeUp')
        expect(store.getState().muted).toBe(false)
        expect(store.getState().volume).toBe(0.05)

        globalHandler?.('volumeUp')
        expect(store.getState().volume).toBe(0.1)
      } finally {
        cleanupShortcuts()
      }
    } finally {
      vi.doUnmock('../src/features/player/playerStore')
      vi.doUnmock('../src/services/platform')
      vi.doUnmock('../src/services/immersiveWindow')
      vi.doUnmock('../src/features/lyrics/useBiliSubtitles')
      vi.doUnmock('../src/shared/useMarquee')
      vi.doUnmock('../src/services/globalShortcuts')
      vi.doUnmock('../src/services/floatingLyrics')
      vi.doUnmock('../src/services/shortcuts')
      vi.resetModules()
    }
  }, 15_000)
})

describe('L-11 floatingLyricsRuntime querying unlock on empty track and lookup failure', () => {
  test('resets querying to false on !id and in finally when getStoredLyrics throws', async () => {
    vi.resetModules()
    vi.stubGlobal('__BM_DOCUMENT__', 'main-doc')
    const frames: Array<Record<string, unknown>> = []
    const player = create<{current: Track | null; rate: number; status: string; progressSeconds: number}>(() => ({
      current: null,
      rate: 1,
      status: 'paused',
      progressSeconds: 0
    }))
    const floating = create(() => ({enabled: true}))
    const getStoredLyrics = vi.fn<() => Promise<null>>()

    bridge.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      const frame = args?.frame as Record<string, unknown> | undefined
      if (command === 'floating_lyrics_update' && frame) frames.push(frame)
      return null
    })

    vi.doMock('../src/features/player/desktopOutput', () => ({
      desktopAvailable: true,
      desktopOutput: true,
      desktopSession: (id: string) => (id ? `drv-${id}` : undefined),
      audioCommand: vi.fn(async () => null)
    }))
    vi.doMock('../src/services/platform', () => ({isMobile: false, isIOS: false, isAndroid: false, isOHOS: false}))
    vi.doMock('../src/services/desktopApi', () => ({
      inDesktopShell: true,
      getStoredLyrics,
      enrichStoredLyricLines: async () => null
    }))
    vi.doMock('../src/services/floatingLyrics', () => ({
      useFloatingLyrics: floating,
      syncFloatingLyricsEnabled: () => {},
      nativeLyrics: async () => ({}),
      setFloatingLyrics: async () => {},
      setSystemTitleLyrics: async () => {}
    }))
    vi.doMock('../src/services/theme', () => ({
      useThemeStore: create(() => ({theme: 'dark'}))
    }))
    vi.doMock('../src/services/subtitlePreference', () => ({
      readSubtitleMode: () => 'off',
      readSubtitlePreference: () => undefined
    }))
    vi.doMock('../src/features/player/playerStore', () => ({
      usePlayerStore: player,
      logicalPlaybackIdentity: () => 'logical-1',
      playbackClock: () => player.getState().progressSeconds,
      nativeLyricPlaybackSession: () => undefined
    }))
    vi.doMock('../src/features/player/playerShell', () => ({
      getPlayerReadonlyState: () => player.getState(),
      subscribePlayerReadonly: (listener: (s: ReturnType<typeof player.getState>, p: ReturnType<typeof player.getState>) => void) => player.subscribe(listener)
    }))

    const {startFloatingLyrics} = await import('../src/features/lyrics/floatingLyricsRuntime')
    const stop = startFloatingLyrics()
    try {
      await new Promise(resolve => setTimeout(resolve, 10))
      // Initial publish with no track (`!id`) must NOT leave querying=true.
      expect(frames.length).toBeGreaterThan(0)
      expect(frames.at(-1)?.querying).not.toBe(true)

      // Lookup throwing must still reset querying=false in `finally` and publish again.
      getStoredLyrics.mockRejectedValueOnce(new Error('db busy'))
      player.setState({current: makeTrack({id: 'track-err'}), status: 'playing'})
      await new Promise(resolve => setTimeout(resolve, 25))
      const trackFrames = frames.filter(f => f.id === 'track-err')
      expect(trackFrames.some(f => f.querying === true)).toBe(true)
      expect(trackFrames.at(-1)?.querying).toBe(false)
    } finally {
      stop?.()
      vi.doUnmock('../src/features/player/desktopOutput')
      vi.doUnmock('../src/services/platform')
      vi.doUnmock('../src/services/desktopApi')
      vi.doUnmock('../src/services/floatingLyrics')
      vi.doUnmock('../src/services/theme')
      vi.doUnmock('../src/services/subtitlePreference')
      vi.doUnmock('../src/features/player/playerStore')
      vi.doUnmock('../src/features/player/playerShell')
      vi.resetModules()
    }
  })
})
