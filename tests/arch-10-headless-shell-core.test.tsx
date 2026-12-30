// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react'
import {useRef, useState} from 'react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import type {SeasonSummary} from '../src/domain/bilibili'
import type {Playlist} from '../src/domain/library'
import type {Track} from '../src/domain/track'
import type {TopSearchHandle} from '../src/app/TopSearchField'

const storageMap = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storageMap.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storageMap.set(key, String(value))
  },
  removeItem: (key: string) => {
    storageMap.delete(key)
  },
  clear: () => {
    storageMap.clear()
  }
})

if (typeof window.PointerEvent === 'undefined') {
  class FakePointerEvent extends MouseEvent {
    readonly pointerId: number
    readonly isPrimary: boolean
    readonly pointerType: string
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init)
      this.pointerId = init.pointerId ?? 0
      this.isPrimary = init.isPrimary ?? false
      this.pointerType = init.pointerType ?? ''
    }
  }
  vi.stubGlobal('PointerEvent', FakePointerEvent)
}

vi.stubGlobal('matchMedia', (media: string) => ({
  media,
  matches: media === '(prefers-reduced-motion: reduce)',
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false
}))

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
)

vi.stubGlobal(
  'IntersectionObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
)

const hoisted = vi.hoisted(() => ({
  logoutBilibili: vi.fn<() => Promise<void>>(),
  createPlaylist: vi.fn<(name: string) => Promise<Playlist>>(),
  createLinkedPlaylist: vi.fn<(name: string) => Promise<Playlist>>(),
  listPlaylists: vi.fn<() => Promise<Playlist[]>>(),
  listRecentTracks: vi.fn<() => Promise<Track[]>>(),
  listDownloads: vi.fn<() => Promise<unknown[]>>(),
  getAccountProfile: vi.fn<() => Promise<{loggedIn: boolean; name?: string; userId?: string}>>(),
  controlMobileAudio: vi.fn<(action: string, value?: number) => Promise<void>>(),
  controlDesktopSleep: vi.fn<(action: string, seconds?: number) => Promise<void>>(),
  resetPlayerForAccount: vi.fn<() => Promise<void>>(),
  platform: {
    isAndroid: true,
    isIOS: false,
    isOHOS: false,
    isMobile: true,
    isLargeScreen: false,
    externalDesktopPlugins: false,
    needsDecodedFrameBeforeVideoSeek: false,
    supportsSafeAreaTweak: true
  },
  hostCapabilities: {
    platform: 'macos',
    hasSystemTray: true,
    supportsCloseToTray: false,
    supportsCloseAsk: false,
    supportsSystemTitleLyrics: false,
    supportsDesktopSleep: true,
    supportsMobileAudio: false,
    supportsFloatingLyrics: true,
    supportsGlobalShortcuts: true
  }
}))

vi.mock('../src/services/platform', () => ({
  get isAndroid() {
    return hoisted.platform.isAndroid
  },
  get isIOS() {
    return hoisted.platform.isIOS
  },
  get isOHOS() {
    return hoisted.platform.isOHOS
  },
  get isMobile() {
    return hoisted.platform.isMobile
  },
  get isLargeScreen() {
    return hoisted.platform.isLargeScreen
  },
  get externalDesktopPlugins() {
    return hoisted.platform.externalDesktopPlugins
  },
  get needsDecodedFrameBeforeVideoSeek() {
    return hoisted.platform.needsDecodedFrameBeforeVideoSeek
  },
  get supportsSafeAreaTweak() {
    return hoisted.platform.supportsSafeAreaTweak
  }
}))

vi.mock('../src/services/hostCapabilities', () => ({
  defaultHostCapabilities: () => ({...hoisted.hostCapabilities}),
  useHostCapabilities: () => ({...hoisted.hostCapabilities}),
  readHostCapabilities: () => Promise.resolve({...hoisted.hostCapabilities}),
  resetHostCapabilitiesCache: () => {}
}))

vi.mock('../src/features/player/mobileAudio', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/features/player/mobileAudio')>()
  return {
    ...actual,
    controlMobileAudio: (...args: [string, number?]) => hoisted.controlMobileAudio(...args)
  }
})

vi.mock('../src/services/desktopApi', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/desktopApi')>()
  return {
    ...actual,
    logoutBilibili: () => hoisted.logoutBilibili(),
    createPlaylist: (name: string) => hoisted.createPlaylist(name),
    createLinkedPlaylist: (name: string) => hoisted.createLinkedPlaylist(name),
    listPlaylists: () => hoisted.listPlaylists(),
    listRecentTracks: () => hoisted.listRecentTracks(),
    listDownloads: () => hoisted.listDownloads(),
    getAccountProfile: () => hoisted.getAccountProfile()
  }
})

vi.mock('../src/features/player/playerStore', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/features/player/playerStore')>()
  return {
    ...actual,
    controlDesktopSleep: (action: string, seconds?: number) => hoisted.controlDesktopSleep(action, seconds),
    resetPlayerForAccount: () => hoisted.resetPlayerForAccount(),
    startPlaybackOnLaunch: () => Promise.resolve()
  }
})

const {accountEpoch, advanceAccountEpoch} = await import('../src/services/accountScope')
const {EXTENSION_NAVIGATION} = await import('../src/features/plugins/workspace')
const {chooseTrackPlaylist, clearTrackActions} = await import('../src/features/library/trackActionStore')
const {LARGE_KEEP_AWAKE_EVENT, dispatchSleepTimerAction, largeKeepAwakePreference, logoutAccountSession, lyricsKeepAwakeActive, setLargeKeepAwakePreference, useExtensionNavigation, useKeepScreenAwake, useListSearchInput, useSharedPlaylistSelection} = await import('../src/runtime/appShellCore')
const {LargeSleep} = await import('../src/large-screen/Sleep')
const {LargeScreenApp} = await import('../src/large-screen/LargeScreenApp')
const {TopSearchField} = await import('../src/app/TopSearchField')
const {CreatePlaylistDialog} = await import('../src/app/CreatePlaylistDialog')
const {useDockSwipe} = await import('../src/app/useDockSwipe')
const {ListSearch} = await import('../src/shared/ListSearch')

function createClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {retry: false, staleTime: Infinity, gcTime: Infinity},
      mutations: {retry: false}
    }
  })
}

const sampleTrack: Track = {
  id: 'bilibili:BV1arch10test:101',
  title: '跨端测试曲目',
  artist: '测试歌手',
  durationSeconds: 215,
  liked: false,
  partCount: 1,
  source: {provider: 'bilibili', bvid: 'BV1arch10test', cid: 101, page: 1}
}

const samplePlaylist: Playlist = {
  id: 'pl-arch-10',
  name: '车机通勤歌单',
  description: '',
  trackCount: 3,
  isSystem: false
}

const sampleSeason: SeasonSummary = {
  id: 9001,
  uploaderId: 42,
  title: '测试合集',
  coverUrl: '',
  uploaderName: '测试 UP'
}

afterEach(() => {
  cleanup()
  clearTrackActions()
  localStorage.clear()
  vi.clearAllMocks()
  hoisted.platform.isAndroid = true
  hoisted.platform.isMobile = true
  hoisted.hostCapabilities.platform = 'macos'
  hoisted.hostCapabilities.supportsDesktopSleep = true
  hoisted.hostCapabilities.supportsMobileAudio = false
})

describe('ARCH-10 L-04: atomic account logout and shell reset orchestration', () => {
  test('logoutAccountSession awaits logoutBilibili BEFORE advancing accountEpoch and broadcasts events only on success', async () => {
    const client = createClient()
    const order: string[] = []
    let resolveLogout!: () => void
    const startEpoch = accountEpoch()

    const changingListener = () => order.push(`changing:${accountEpoch()}`)
    const changedListener = () => order.push(`changed:${accountEpoch()}`)
    const syncListener = () => order.push(`sync:${accountEpoch()}`)
    window.addEventListener('bilimusic-account-changing', changingListener)
    window.addEventListener('bilimusic-account-changed', changedListener)
    window.addEventListener('bilimusic-sync-configured', syncListener)

    try {
      const pending = logoutAccountSession(client, {
        logoutBilibili: () =>
          new Promise<void>(resolve => {
            order.push('logout:start')
            resolveLogout = () => {
              order.push('logout:done')
              resolve()
            }
          }),
        resetPlayerForAccount: async () => {
          order.push('reset-player')
          advanceAccountEpoch()
        },
        resetAccountQueries: async () => {
          order.push('reset-queries')
        }
      })

      await Promise.resolve()
      expect(order).toEqual(['logout:start'])
      expect(accountEpoch()).toBe(startEpoch)

      resolveLogout()
      await pending

      expect(accountEpoch()).toBe(startEpoch + 1)
      expect(order).toEqual(['logout:start', 'logout:done', 'reset-player', `changing:${startEpoch + 1}`, 'reset-queries', `changed:${startEpoch + 1}`, `sync:${startEpoch + 1}`])
    } finally {
      window.removeEventListener('bilimusic-account-changing', changingListener)
      window.removeEventListener('bilimusic-account-changed', changedListener)
      window.removeEventListener('bilimusic-sync-configured', syncListener)
    }
  })

  test('logoutAccountSession does not advance accountEpoch or broadcast account-changed when logoutBilibili rejects', async () => {
    const client = createClient()
    const startEpoch = accountEpoch()
    const resetPlayer = vi.fn(async () => {
      advanceAccountEpoch()
    })
    const events: string[] = []

    await expect(
      logoutAccountSession(client, {
        logoutBilibili: async () => {
          throw new Error('后端同步锁繁忙')
        },
        resetPlayerForAccount: resetPlayer,
        dispatchEvent: event => {
          events.push(event.type)
          return true
        }
      })
    ).rejects.toThrow('后端同步锁繁忙')

    expect(resetPlayer).not.toHaveBeenCalled()
    expect(accountEpoch()).toBe(startEpoch)
    expect(events).toEqual([])
  })

  test('account-changing event clears top search query and closes create-playlist dialog', () => {
    const client = createClient()
    const onClose = vi.fn()
    function Harness() {
      const handleRef = useRef<TopSearchHandle>(null)
      const inputRef = useRef<HTMLInputElement>(null)
      return (
        <QueryClientProvider client={client}>
          <TopSearchField handleRef={handleRef} inputRef={inputRef} history={[]} hasSubmittedQuery={false} onActivateSearch={() => {}} onClearSubmitted={() => {}} onSubmitSearch={() => {}} onClear={() => {}} onClearHistory={async () => {}} />
          <CreatePlaylistDialog onClose={onClose} onCreated={() => {}} />
        </QueryClientProvider>
      )
    }

    render(<Harness />)
    const searchInput = screen.getByRole<HTMLInputElement>('combobox', {name: '搜索歌曲、歌手、BV 号或链接'})
    const nameInput = screen.getByRole<HTMLInputElement>('textbox', {name: '歌单名称'})
    fireEvent.change(searchInput, {target: {value: '旧账号关键词'}})
    fireEvent.change(nameInput, {target: {value: '旧账号草稿歌单'}})
    expect(searchInput.value).toBe('旧账号关键词')
    expect(nameInput.value).toBe('旧账号草稿歌单')

    act(() => {
      advanceAccountEpoch()
    })

    expect(searchInput.value).toBe('')
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('ARCH-10 L-17: platform-aware sleep timer dispatch', () => {
  test('LargeSleep dispatches controlDesktopSleep on desktop and never calls controlMobileAudio', async () => {
    hoisted.hostCapabilities.platform = 'macos'
    hoisted.hostCapabilities.supportsMobileAudio = false
    hoisted.hostCapabilities.supportsDesktopSleep = true
    hoisted.controlDesktopSleep.mockResolvedValueOnce(undefined)
    const onClose = vi.fn()

    render(<LargeSleep open onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', {name: '开始计时'}))

    await waitFor(() => expect(hoisted.controlDesktopSleep).toHaveBeenCalledWith('sleepStart', 1800))
    expect(hoisted.controlMobileAudio).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  test('LargeSleep dispatches controlMobileAudio on mobile hosts', async () => {
    hoisted.hostCapabilities.platform = 'android'
    hoisted.hostCapabilities.supportsMobileAudio = true
    hoisted.hostCapabilities.supportsDesktopSleep = false
    hoisted.controlMobileAudio.mockResolvedValueOnce(undefined)
    const onClose = vi.fn()

    render(<LargeSleep open onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', {name: '播完暂停'}))

    await waitFor(() => expect(hoisted.controlMobileAudio).toHaveBeenCalledWith('sleepAfterTrack', undefined))
    expect(hoisted.controlDesktopSleep).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  test('dispatchSleepTimerAction respects injected capabilities cleanly', async () => {
    const mobile = vi.fn(async () => {})
    const desktop = vi.fn(async () => {})
    await dispatchSleepTimerAction('sleepCancel', 0, {
      capabilities: {supportsMobileAudio: false, supportsDesktopSleep: true},
      controlMobileAudio: mobile,
      controlDesktopSleep: desktop
    })
    expect(desktop).toHaveBeenCalledWith('sleepCancel', 0)
    expect(mobile).not.toHaveBeenCalled()

    await dispatchSleepTimerAction('sleepStart', 900, {
      capabilities: {supportsMobileAudio: true, supportsDesktopSleep: false},
      controlMobileAudio: mobile,
      controlDesktopSleep: desktop
    })
    expect(mobile).toHaveBeenCalledWith('sleepStart', 900)
  })
})

describe('ARCH-10 L-18: large-screen playlist picker host and EXTENSION_NAVIGATION routing', () => {
  test('useSharedPlaylistSelection receives EntryList chooseTrackPlaylist requests and clears on close or account change', () => {
    let observedCount = 0
    function Probe() {
      const {adding, close} = useSharedPlaylistSelection()
      observedCount = adding?.items.length ?? 0
      return (
        <div>
          <span data-testid="selection-count">{observedCount}</span>
          {adding && (
            <button type="button" onClick={close}>
              关闭选择
            </button>
          )}
        </div>
      )
    }

    render(<Probe />)
    expect(screen.getByTestId('selection-count').textContent).toBe('0')

    act(() => {
      chooseTrackPlaylist([sampleTrack])
    })
    expect(screen.getByTestId('selection-count').textContent).toBe('1')

    fireEvent.click(screen.getByRole('button', {name: '关闭选择'}))
    expect(screen.getByTestId('selection-count').textContent).toBe('0')

    act(() => {
      chooseTrackPlaylist([sampleTrack])
    })
    expect(screen.getByTestId('selection-count').textContent).toBe('1')

    act(() => {
      advanceAccountEpoch()
    })
    expect(screen.getByTestId('selection-count').textContent).toBe('0')
  })

  test('LargeScreenApp opens PlaylistPicker on chooseTrackPlaylist and routes EXTENSION_NAVIGATION targets', async () => {
    const client = createClient()
    hoisted.listPlaylists.mockResolvedValue([samplePlaylist])
    hoisted.listRecentTracks.mockResolvedValue([sampleTrack])
    hoisted.listDownloads.mockResolvedValue([])
    hoisted.getAccountProfile.mockResolvedValue({loggedIn: false})

    render(
      <QueryClientProvider client={client}>
        <LargeScreenApp />
      </QueryClientProvider>
    )

    // EntryList "加入歌单…" dispatches chooseTrackPlaylist([track])
    act(() => {
      chooseTrackPlaylist([sampleTrack])
    })
    expect(await screen.findByRole('dialog', {name: '收藏到歌单'})).toBeTruthy()
    fireEvent.click(screen.getByRole('button', {name: '关闭收藏到歌单'}))
    await waitFor(() => expect(screen.queryByRole('dialog', {name: '收藏到歌单'})).toBeNull())

    // EXTENSION_NAVIGATION -> account
    act(() => {
      window.dispatchEvent(new CustomEvent(EXTENSION_NAVIGATION, {detail: {kind: 'account'}}))
    })
    expect(await screen.findByText('外观与显示')).toBeTruthy()

    // EXTENSION_NAVIGATION -> search
    act(() => {
      window.dispatchEvent(new CustomEvent(EXTENSION_NAVIGATION, {detail: {kind: 'search', query: '晴天'}}))
    })
    const searchBox = await screen.findByRole<HTMLInputElement>('textbox', {name: '搜索歌曲、歌手、BV 号或链接'})
    expect(searchBox.value).toBe('晴天')

    // EXTENSION_NAVIGATION -> playlist (uses cached or fetched listPlaylists)
    act(() => {
      window.dispatchEvent(new CustomEvent(EXTENSION_NAVIGATION, {detail: {kind: 'playlist', id: samplePlaylist.id}}))
    })
    expect(await screen.findByRole('heading', {name: samplePlaylist.name})).toBeTruthy()

    // EXTENSION_NAVIGATION -> collection
    act(() => {
      window.dispatchEvent(new CustomEvent(EXTENSION_NAVIGATION, {detail: {kind: 'collection', collection: sampleSeason}}))
    })
    expect(await screen.findByRole('heading', {name: sampleSeason.title})).toBeTruthy()
  })

  test('useExtensionNavigation dispatches all four target kinds to registered handlers', () => {
    const handlers = {
      onSearch: vi.fn(),
      onPlaylist: vi.fn(),
      onCollection: vi.fn(),
      onAccount: vi.fn()
    }
    function Probe() {
      useExtensionNavigation(handlers)
      return null
    }
    render(<Probe />)
    window.dispatchEvent(new CustomEvent(EXTENSION_NAVIGATION, {detail: {kind: 'search', query: '稻香'}}))
    window.dispatchEvent(new CustomEvent(EXTENSION_NAVIGATION, {detail: {kind: 'playlist', id: 'pl-1'}}))
    window.dispatchEvent(new CustomEvent(EXTENSION_NAVIGATION, {detail: {kind: 'collection', collection: sampleSeason}}))
    window.dispatchEvent(new CustomEvent(EXTENSION_NAVIGATION, {detail: {kind: 'account'}}))
    expect(handlers.onSearch).toHaveBeenCalledWith('稻香')
    expect(handlers.onPlaylist).toHaveBeenCalledWith('pl-1')
    expect(handlers.onCollection).toHaveBeenCalledWith(sampleSeason)
    expect(handlers.onAccount).toHaveBeenCalledTimes(1)
  })
})

describe('ARCH-10 D-12: shared useKeepScreenAwake releases wake lock on pause and unmount', () => {
  test('large-screen keep-awake acquires only while playing and releases immediately when paused or unmounted', () => {
    hoisted.controlMobileAudio.mockResolvedValue(undefined)
    setLargeKeepAwakePreference(true)
    expect(largeKeepAwakePreference()).toBe(true)

    function Probe({open, status}: {readonly open: boolean; readonly status: 'playing' | 'paused' | 'idle'}) {
      useKeepScreenAwake(lyricsKeepAwakeActive(open, status), {
        readPreference: largeKeepAwakePreference,
        preferenceEvent: LARGE_KEEP_AWAKE_EVENT
      })
      return null
    }

    const view = render(<Probe open status="paused" />)
    expect(hoisted.controlMobileAudio).not.toHaveBeenCalled()

    view.rerender(<Probe open status="playing" />)
    expect(hoisted.controlMobileAudio).toHaveBeenLastCalledWith('keepAwake', 1)

    view.rerender(<Probe open status="paused" />)
    expect(hoisted.controlMobileAudio).toHaveBeenLastCalledWith('keepAwake', 0)

    view.rerender(<Probe open status="playing" />)
    expect(hoisted.controlMobileAudio).toHaveBeenLastCalledWith('keepAwake', 1)

    view.unmount()
    expect(hoisted.controlMobileAudio).toHaveBeenLastCalledWith('keepAwake', 0)
  })
})

describe('ARCH-10 D-13 (ui) & U-01 (IME): isolated render boundaries, role="alert", and IME-safe list search', () => {
  test('typing in TopSearchField or CreatePlaylistDialog does not re-render sibling views, and creation error uses role="alert"', async () => {
    const client = createClient()
    let shellRenders = 0
    let siblingRenders = 0
    hoisted.createLinkedPlaylist.mockRejectedValueOnce(new Error('歌单名称已存在'))

    function SiblingView() {
      siblingRenders += 1
      return <div data-testid="sibling-view">retained</div>
    }

    function ShellHarness() {
      shellRenders += 1
      const [creating, setCreating] = useState(false)
      const topSearch = useRef<TopSearchHandle>(null)
      const inputRef = useRef<HTMLInputElement>(null)
      return (
        <QueryClientProvider client={client}>
          <TopSearchField handleRef={topSearch} inputRef={inputRef} history={[]} hasSubmittedQuery={false} onActivateSearch={() => {}} onClearSubmitted={() => {}} onSubmitSearch={() => {}} onClear={() => {}} onClearHistory={async () => {}} />
          <button type="button" onClick={() => setCreating(true)}>
            打开新建歌单
          </button>
          <SiblingView />
          {creating && <CreatePlaylistDialog onClose={() => setCreating(false)} onCreated={() => setCreating(false)} />}
        </QueryClientProvider>
      )
    }

    render(<ShellHarness />)
    expect(shellRenders).toBe(1)
    expect(siblingRenders).toBe(1)

    const searchBox = screen.getByRole<HTMLInputElement>('combobox', {name: '搜索歌曲、歌手、BV 号或链接'})
    fireEvent.focus(searchBox)
    fireEvent.change(searchBox, {target: {value: '周'}})
    fireEvent.change(searchBox, {target: {value: '周杰'}})
    fireEvent.change(searchBox, {target: {value: '周杰伦'}})
    fireEvent.blur(searchBox)

    expect(shellRenders).toBe(1)
    expect(siblingRenders).toBe(1)

    fireEvent.click(screen.getByRole('button', {name: '打开新建歌单'}))
    expect(shellRenders).toBe(2)
    expect(siblingRenders).toBe(2)

    const playlistInput = screen.getByRole<HTMLInputElement>('textbox', {name: '歌单名称'})
    fireEvent.change(playlistInput, {target: {value: '夜'}})
    fireEvent.change(playlistInput, {target: {value: '夜晚电台'}})
    fireEvent.click(screen.getByRole('checkbox'))

    // Typing and toggling inside CreatePlaylistDialog must not re-render parent shell or siblings.
    expect(shellRenders).toBe(2)
    expect(siblingRenders).toBe(2)

    fireEvent.click(screen.getByRole('button', {name: '创建歌单'}))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('歌单名称已存在')
    expect(shellRenders).toBe(2)
    expect(siblingRenders).toBe(2)
  })

  test('useDockSwipe updates drag phase and CSS variable without triggering React re-renders', () => {
    hoisted.platform.isMobile = true
    let renders = 0
    const onNext = vi.fn()
    const onPrevious = vi.fn()

    function DockHarness() {
      renders += 1
      const {dockHostRef, startDockSwipe, moveDockSwipe, settleDockSwipe, onDockAnimationEnd} = useDockSwipe({
        currentId: sampleTrack.id,
        onNext,
        onPrevious
      })
      return (
        <footer ref={dockHostRef} data-testid="dock" onPointerDown={startDockSwipe} onPointerMove={moveDockSwipe} onPointerUp={event => settleDockSwipe(event, true, performance.now() + 1200)} onAnimationEnd={onDockAnimationEnd}>
          <div className="dock-track-group dock-swipe-idle" data-testid="dock-group">
            <button type="button" className="dock-track">
              {sampleTrack.title}
            </button>
          </div>
        </footer>
      )
    }

    render(<DockHarness />)
    expect(renders).toBe(1)
    const dock = screen.getByTestId('dock')
    const group = screen.getByTestId('dock-group')
    const button = screen.getByRole('button', {name: sampleTrack.title})
    button.setPointerCapture = vi.fn()

    fireEvent(button, new PointerEvent('pointerdown', {bubbles: true, pointerId: 1, isPrimary: true, button: 0, pointerType: 'touch', clientX: 200, clientY: 20}))
    fireEvent(dock, new PointerEvent('pointermove', {bubbles: true, pointerId: 1, isPrimary: true, button: 0, pointerType: 'touch', clientX: 120, clientY: 22}))
    expect(group.classList.contains('dock-swipe-dragging')).toBe(true)
    expect(group.style.getPropertyValue('--dock-drag-x')).not.toBe('')
    expect(renders).toBe(1)

    fireEvent(dock, new PointerEvent('pointerup', {bubbles: true, pointerId: 1, isPrimary: true, button: 0, pointerType: 'touch', clientX: 90, clientY: 22}))
    expect(group.classList.contains('dock-swipe-idle')).toBe(true)
    expect(group.style.getPropertyValue('--dock-drag-x')).toBe('')
    expect(onNext).toHaveBeenCalledTimes(1)
    expect(renders).toBe(1)
  })

  test('unified list-search controller honors IME composition and prevents Escape from leaking to global back', () => {
    const windowEscape = vi.fn()
    const onEscape = vi.fn()
    const onEnter = vi.fn()
    window.addEventListener('keydown', windowEscape)

    function SearchProbe() {
      const [value, setValue] = useState('周杰伦')
      const props = useListSearchInput({value, onChange: setValue, onEscape, onEnter, preventEnterSubmit: true})
      return <input aria-label="列表搜索" value={value} onChange={event => setValue(event.target.value)} {...props} />
    }

    try {
      render(<SearchProbe />)
      const input = screen.getByRole<HTMLInputElement>('textbox', {name: '列表搜索'})

      // Active composition via compositionstart/compositionend must ignore Escape & Enter
      fireEvent.compositionStart(input)
      fireEvent.keyDown(input, {key: 'Escape'})
      fireEvent.keyDown(input, {key: 'Enter'})
      expect(onEscape).not.toHaveBeenCalled()
      expect(onEnter).not.toHaveBeenCalled()
      fireEvent.compositionEnd(input)

      // Safari/WebKit keyCode 229 or Process key must also be ignored
      fireEvent.keyDown(input, {key: 'Process', keyCode: 229})
      fireEvent.keyDown(input, {key: 'Escape', keyCode: 229})
      expect(onEscape).not.toHaveBeenCalled()

      // Non-composing Escape must be handled locally and stop propagation to window
      windowEscape.mockClear()
      fireEvent.keyDown(input, {key: 'Escape'})
      expect(onEscape).toHaveBeenCalledTimes(1)
      expect(windowEscape).not.toHaveBeenCalled()

      // Non-composing Enter invokes onEnter
      fireEvent.keyDown(input, {key: 'Enter'})
      expect(onEnter).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('keydown', windowEscape)
    }
  })

  test('ListSearch component ignores Escape while IME is composing and closes when not composing', () => {
    function Harness() {
      const [query, setQuery] = useState('晴天')
      return <ListSearch query={query} onChange={setQuery} count={1} />
    }

    render(<Harness />)
    const searchbox = screen.getByRole<HTMLInputElement>('searchbox')

    fireEvent.compositionStart(searchbox)
    fireEvent.keyDown(searchbox, {key: 'Escape'})
    expect(screen.getByRole('searchbox')).toBeTruthy()
    fireEvent.compositionEnd(searchbox)

    fireEvent.keyDown(searchbox, {key: 'Escape'})
    expect(screen.queryByRole('searchbox')).toBeNull()
  })
})
