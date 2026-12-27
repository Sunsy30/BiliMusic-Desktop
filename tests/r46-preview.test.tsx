// @vitest-environment jsdom
import {cleanup, fireEvent, render, waitFor} from '@testing-library/react'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'

type PlayerCall = [string, ...unknown[]]

const runtime = vi.hoisted(() => ({
  invokeCalls: 0,
  listenCalls: 0
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: async () => {
    runtime.invokeCalls++
    return null
  },
  isTauri: () => false
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: async () => {
    runtime.listenCalls++
    return () => undefined
  },
  emitTo: async () => undefined
}))
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({startDragging: async () => undefined})
}))

const playerFixture = vi.hoisted(() => {
  const calls: PlayerCall[] = []
  const listeners = new Set<() => void>()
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
  const notify = () => {
    for (const listener of [...listeners]) listener()
  }
  const reset = (overrides: Record<string, unknown> = {}) => {
    calls.length = 0
    Object.assign(state, {
      current: {id: 'track:1', title: '清梦测试曲', artist: '测试歌手', coverUrl: 'data:image/svg+xml,<svg/>', liked: false, durationSeconds: 120},
      queue: [
        {id: 'track:1', title: '清梦测试曲', artist: '测试歌手', coverUrl: 'data:image/svg+xml,<svg/>', liked: false, durationSeconds: 120},
        {id: 'track:2', title: '下一首测试曲', artist: '测试歌手', coverUrl: 'data:image/svg+xml,<svg/>', liked: false, durationSeconds: 180}
      ],
      status: 'playing',
      progressSeconds: 30,
      durationSeconds: 120,
      volume: 0.5,
      muted: false,
      queueOpen: false,
      shuffled: false,
      repeatMode: 'off',
      rate: 1,
      ...overrides
    })
    notify()
  }
  const fixture = {state, calls, listeners, notify, reset, session: 'preview-session', hookCalls: 0, getStateCalls: 0}
  state.toggle = () => {
    calls.push(['toggle'])
    fixture.state.status = fixture.state.status === 'playing' ? 'paused' : 'playing'
    notify()
  }
  state.previous = async () => {
    calls.push(['previous'])
  }
  state.next = async () => {
    calls.push(['next'])
  }
  state.seek = (seconds: number) => {
    calls.push(['seek', seconds])
  }
  state.setVolume = (value: number) => {
    calls.push(['setVolume', value])
    fixture.state.volume = value
    notify()
  }
  state.toggleQueue = () => {
    calls.push(['toggleQueue'])
    fixture.state.queueOpen = !fixture.state.queueOpen
    notify()
  }
  state.cyclePlaybackMode = () => {
    calls.push(['cyclePlaybackMode'])
  }
  return fixture
})

vi.mock('../src/features/player/playerStore', async () => {
  const React = await import('react')
  function usePlayerStore<T>(selector: (state: Record<string, unknown>) => T): T {
    playerFixture.hookCalls++
    return React.useSyncExternalStore(
      listener => {
        playerFixture.listeners.add(listener)
        return () => playerFixture.listeners.delete(listener)
      },
      () => selector(playerFixture.state),
      () => selector(playerFixture.state)
    )
  }
  usePlayerStore.getState = () => {
    playerFixture.getStateCalls++
    return playerFixture.state
  }
  usePlayerStore.setState = (patch: unknown) => {
    const next = typeof patch === 'function' ? (patch as (state: typeof playerFixture.state) => unknown)(playerFixture.state) : patch
    if (next && typeof next === 'object') Object.assign(playerFixture.state, next)
    playerFixture.notify()
  }
  usePlayerStore.subscribe = (listener: () => void) => {
    playerFixture.listeners.add(listener)
    return () => playerFixture.listeners.delete(listener)
  }
  return {
    usePlayerStore,
    logicalPlaybackIdentity: () => playerFixture.session,
    getPlayerReadonlyState: () => playerFixture.state,
    playbackClock: () => Number(playerFixture.state.progressSeconds ?? 0),
    playbackRates: [0.5, 1, 1.25, 1.5, 2],
    reloadCurrentAudioSource: () => undefined
  }
})

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

Object.defineProperty(globalThis, 'ResizeObserver', {configurable: true, writable: true, value: StubResizeObserver})

const {CompositionPreview} = await import('../src/features/settings/CompositionPreview')
const {visualCompositionState, normalizeVisualIntents, expandVisualLayoutDocument} = await import('../src/features/visual/index')
import type {VisualCompositionState, VisualSelectionSnapshot} from '../src/features/visual/index'
import type {VisualEffectiveEntry} from '../src/features/visual/rules'

const allPlatforms = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']

function emptyIntents() {
  return normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}})
}

function snapshotWith(entries: VisualEffectiveEntry[] = [], options: {platform?: string; device?: string} = {}): VisualSelectionSnapshot {
  return {
    revision: 1,
    platform: options.platform ?? 'macos',
    device: options.device ?? 'desktop',
    reducedMotion: false,
    intents: emptyIntents(),
    entries,
    byTarget: Object.fromEntries(entries.map(entry => [entry.target, entry])),
    conflicts: []
  }
}

function emptyState(snapshot: VisualSelectionSnapshot): VisualCompositionState {
  return visualCompositionState(snapshot.intents, {version: 1, params: {}, layouts: {}})
}

function pointerEvent(type: string, clientX: number, clientY: number) {
  const event = new window.MouseEvent(type, {bubbles: true, cancelable: true, button: 0, clientX, clientY})
  Object.defineProperties(event, {
    isPrimary: {value: true},
    pointerId: {value: 1},
    pointerType: {value: 'mouse'}
  })
  return event
}

function pluginPlayerLayout() {
  return {
    schema: 1,
    surface: 'player',
    platforms: allPlatforms,
    capabilities: ['visual.layout'],
    root: {
      type: 'column',
      gap: 'small',
      padding: 'small',
      children: [
        {
          type: 'row',
          gap: 'small',
          align: 'center',
          children: [
            {type: 'region', id: 'player.back', accept: 'control'},
            {type: 'region', id: 'player.title', accept: 'title', grow: 1},
            {type: 'region', id: 'player.favorite', accept: 'control'}
          ]
        },
        {type: 'region', id: 'player.lyrics', accept: 'text.line', grow: 1, minHeight: 120},
        {
          type: 'row',
          gap: 'small',
          align: 'center',
          children: [
            {type: 'region', id: 'player.progress', accept: 'progress', grow: 1},
            {type: 'region', id: 'player.transport', accept: 'control'},
            {type: 'region', id: 'player.queue', accept: 'control'}
          ]
        }
      ]
    }
  }
}

function pluginEntry(document: unknown, reference = 'test.pkg/layouts/player'): VisualEffectiveEntry {
  return {
    target: 'layout:player',
    kind: 'plugin',
    source: 'global',
    reference,
    plugin: 'test.pkg',
    category: 'layouts',
    id: 'player',
    title: '测试布局',
    digest: 'test-preview-digest',
    document: document as Readonly<Record<string, unknown>>
  }
}

beforeEach(() => {
  playerFixture.reset()
  playerFixture.hookCalls = 0
  playerFixture.getStateCalls = 0
  runtime.invokeCalls = 0
  runtime.listenCalls = 0
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('R46 composition preview renders real surfaces and keeps interactions local', () => {
  test('built-in player preview uses the production page tree, sample lyrics, host slots and scaled pointer math', async () => {
    const snapshot = snapshotWith()
    const state = emptyState(snapshot)
    const selected: string[] = []
    const realBefore = JSON.stringify(playerFixture.state)
    const view = render(<CompositionPreview snapshot={snapshot} state={state} device="desktop" target="layout:player" selectedRegion="player.title" onSelectRegion={id => selected.push(id)} />)
    const frame = view.container.querySelector('.composition-preview-frame') as HTMLElement
    expect(frame.dataset.previewDevice).toBe('desktop')
    expect(frame.dataset.previewTarget).toBe('player')
    expect(frame.dataset.previewView).toBe('true')
    expect(frame.dataset.previewWidth).toBe('1280')
    expect(frame.dataset.previewHeight).toBe('800')
    const surface = view.container.querySelector('.composition-preview-surface') as HTMLElement
    expect(surface.className).toContain('builtin-page-layout')
    expect(surface.className).toContain('desktop-player-layout')
    expect(surface.getAttribute('data-visual-layout')).toBe('player')
    expect(surface.getAttribute('data-layout-preview')).toBe('true')
    expect(view.container.querySelector('.lyrics-view')).not.toBeNull()
    expect(view.container.querySelector('.lyrics-topbar')).not.toBeNull()
    expect(view.container.querySelector('.lyrics-album-pane')).not.toBeNull()
    expect(view.container.querySelector('.lyrics-track-meta')).not.toBeNull()
    expect(view.container.querySelector('.lyrics-scroll.composition-preview-lyrics')).not.toBeNull()
    expect(view.container.querySelector('.player-dock')).not.toBeNull()
    expect(view.container.querySelector('.visual-layout-lyrics-placeholder')).toBeNull()
    expect(view.container.querySelector('.visual-host-title strong')?.textContent).toBe('清梦测试曲')
    expect(view.container.querySelector('.lyrics-meta-heading h1')?.textContent).toContain('清梦测试曲')
    expect(view.container.querySelector('.composition-preview-lyrics .lyric-line-body')).not.toBeNull()
    expect(view.container.querySelector('.lyrics-cover[data-theme-part="cover-frame"] .artwork')).not.toBeNull()
    const selectedTitle = view.container.querySelector('[data-region="player.title"]') as HTMLElement
    expect(selectedTitle.dataset.previewSelected).toBe('true')
    expect(selectedTitle.dataset.previewSelectable).toBe('true')
    fireEvent.click(view.container.querySelector('[data-region="player.lyrics"]') as HTMLElement)
    expect(selected).toContain('player.lyrics')
    expect(selected.length).toBe(1)

    const play = view.container.querySelector('[data-focus="visual:play"]') as HTMLButtonElement
    expect(play.getAttribute('aria-label')).toBe('暂停')
    fireEvent.click(play)
    await waitFor(() => expect(view.container.querySelector('[data-focus="visual:play"]')?.getAttribute('aria-label')).toBe('播放'))
    fireEvent.click(view.container.querySelector('[data-focus="visual:next"]') as HTMLButtonElement)
    await waitFor(() => expect(view.container.querySelector('.visual-host-title strong')?.textContent).toBe('下一首测试曲'))
    fireEvent.click(view.container.querySelector('[data-focus="visual:previous"]') as HTMLButtonElement)
    await waitFor(() => expect(view.container.querySelector('.visual-host-title strong')?.textContent).toBe('清梦测试曲'))

    const favorite = view.container.querySelector('[data-focus="visual:favorite"]') as HTMLButtonElement
    expect(favorite.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(favorite)
    await waitFor(() => expect(view.container.querySelector('[data-focus="visual:favorite"]')?.getAttribute('aria-pressed')).toBe('true'))

    const progress = view.container.querySelector('input[aria-label="播放进度"]') as HTMLInputElement
    expect(progress).not.toBeNull()
    // A 0.5x scaled container reports half-sized rects; pointer math must use the
    // real rect rather than the logical preview width.
    progress.getBoundingClientRect = () => ({left: 10, top: 0, width: 50, height: 10, right: 60, bottom: 10, x: 10, y: 0, toJSON: () => ({})})
    progress.setPointerCapture = () => undefined
    fireEvent(progress, pointerEvent('pointerdown', 35, 5))
    fireEvent(progress, pointerEvent('pointermove', 35, 5))
    fireEvent(progress, pointerEvent('pointerup', 35, 5))
    await waitFor(() => expect(progress.value).toBe('60'))

    expect(globalThis.fetch).not.toHaveBeenCalled()
    expect(runtime.invokeCalls).toBe(0)
    expect(runtime.listenCalls).toBe(0)
    expect(playerFixture.hookCalls).toBe(0)
    expect(playerFixture.calls).toEqual([])
    expect(selected).toEqual(['player.lyrics'])
    expect(JSON.stringify(playerFixture.state)).toBe(realBefore)
  })

  test('preview play, favorite, progress, playback order and queue clicks only change the local sample', async () => {
    const snapshot = snapshotWith()
    const state = emptyState(snapshot)
    const realBefore = JSON.stringify(playerFixture.state)
    const view = render(<CompositionPreview snapshot={snapshot} state={state} device="desktop" target="layout:player" />)
    playerFixture.calls.length = 0
    playerFixture.getStateCalls = 0

    const play = view.container.querySelector('[data-focus="visual:play"]') as HTMLButtonElement
    expect(play.getAttribute('aria-label')).toBe('暂停')
    fireEvent.click(play)
    await waitFor(() => expect(view.container.querySelector('[data-focus="visual:play"]')?.getAttribute('aria-label')).toBe('播放'))

    const favorite = view.container.querySelector('[data-focus="visual:favorite"]') as HTMLButtonElement
    expect(favorite.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(favorite)
    await waitFor(() => expect(view.container.querySelector('[data-focus="visual:favorite"]')?.getAttribute('aria-pressed')).toBe('true'))

    const progress = view.container.querySelector('input[aria-label="播放进度"]') as HTMLInputElement
    expect(progress).not.toBeNull()
    progress.getBoundingClientRect = () => ({left: 10, top: 0, width: 50, height: 10, right: 60, bottom: 10, x: 10, y: 0, toJSON: () => ({})})
    progress.setPointerCapture = () => undefined
    fireEvent(progress, pointerEvent('pointerdown', 35, 5))
    fireEvent(progress, pointerEvent('pointermove', 35, 5))
    fireEvent(progress, pointerEvent('pointerup', 35, 5))
    await waitFor(() => expect(progress.value).toBe('60'))

    const mode = view.container.querySelector('[data-focus="visual:mode"]') as HTMLButtonElement
    expect(mode.getAttribute('aria-label')).toBe('播放模式：顺序播放，点击切换')
    fireEvent.click(mode)
    await waitFor(() => expect(view.container.querySelector('[data-focus="visual:mode"]')?.getAttribute('aria-label')).toBe('播放模式：列表循环，点击切换'))
    fireEvent.click(view.container.querySelector('[data-focus="visual:mode"]') as HTMLButtonElement)
    await waitFor(() => expect(view.container.querySelector('[data-focus="visual:mode"]')?.getAttribute('aria-label')).toBe('播放模式：单曲循环，点击切换'))
    fireEvent.click(view.container.querySelector('[data-focus="visual:mode"]') as HTMLButtonElement)
    await waitFor(() => expect(view.container.querySelector('[data-focus="visual:mode"]')?.getAttribute('aria-label')).toBe('播放模式：随机播放，点击切换'))
    fireEvent.click(view.container.querySelector('[data-focus="visual:mode"]') as HTMLButtonElement)
    await waitFor(() => expect(view.container.querySelector('[data-focus="visual:mode"]')?.getAttribute('aria-label')).toBe('播放模式：顺序播放，点击切换'))

    const queue = view.container.querySelector('[data-focus="visual:queue"]') as HTMLButtonElement
    expect(queue.className).not.toContain('visual-host-active')
    fireEvent.click(queue)
    await waitFor(() => expect(view.container.querySelector('[data-focus="visual:queue"]')?.className).toContain('visual-host-active'))
    fireEvent.click(view.container.querySelector('[data-focus="visual:queue"]') as HTMLButtonElement)
    await waitFor(() => expect(view.container.querySelector('[data-focus="visual:queue"]')?.className).not.toContain('visual-host-active'))

    const back = view.container.querySelector('[data-focus="visual:back"]') as HTMLButtonElement
    expect(back).not.toBeNull()
    fireEvent.click(back)

    expect(playerFixture.getStateCalls).toBe(0)
    expect(playerFixture.hookCalls).toBe(0)
    expect(playerFixture.calls).toEqual([])
    expect(JSON.stringify(playerFixture.state)).toBe(realBefore)
    expect(runtime.invokeCalls).toBe(0)
    expect(runtime.listenCalls).toBe(0)
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  test('phone compact preview uses the shared compact wrapper and keeps controls local', async () => {
    const snapshot = snapshotWith([], {platform: 'ios', device: 'phone'})
    const state = emptyState(snapshot)
    const view = render(<CompositionPreview snapshot={snapshot} state={state} device="phone" target="layout:compact-player" />)
    const frame = view.container.querySelector('.composition-preview-frame') as HTMLElement
    expect(frame.dataset.previewDevice).toBe('phone')
    expect(frame.dataset.previewTarget).toBe('compact-player')
    expect(frame.dataset.previewWidth).toBe('390')
    expect(view.container.querySelector('.mobile-player-surface')).not.toBeNull()
    const surface = view.container.querySelector('.composition-preview-surface') as HTMLElement
    expect(surface.className).toContain('builtin-page-layout')
    expect(surface.className).toContain('builtin-compact-layout')
    expect(view.container.querySelector('.lyrics-meta-heading h1')?.textContent).toContain('清梦测试曲')
    expect(view.container.querySelector('.player-dock')).not.toBeNull()
    expect(view.container.querySelector('.lyrics-cover')?.getAttribute('data-theme-part')).toBe('cover-frame')
    expect(view.container.querySelector('.compact-volume')).toBeNull()
    expect(playerFixture.hookCalls).toBe(0)
    expect(playerFixture.calls).toEqual([])
  })

  test('default preview falls back to a local sample when the real player is idle', async () => {
    playerFixture.reset({current: null, queue: [], status: 'idle', progressSeconds: 0, durationSeconds: 0})
    const snapshot = snapshotWith()
    const state = emptyState(snapshot)
    const view = render(<CompositionPreview snapshot={snapshot} state={state} device="desktop" target="layout:player" />)
    expect(view.container.querySelector('.visual-host-title strong')?.textContent).toBe('清梦测试曲')
    expect(view.container.querySelector('.lyrics-scroll.composition-preview-lyrics')).not.toBeNull()
    const play = view.container.querySelector('[data-focus="visual:play"]') as HTMLButtonElement
    fireEvent.click(play)
    await waitFor(() => expect(view.container.querySelector('[data-focus="visual:play"]')?.getAttribute('aria-label')).toBe('暂停'))
    expect(playerFixture.calls).toEqual([])
    expect(playerFixture.hookCalls).toBe(0)
  })

  test('plugin layout preview renders the real layout tree without plugin communication or real controls', async () => {
    const layout = pluginPlayerLayout()
    const entry = pluginEntry(layout)
    const snapshot = snapshotWith([entry])
    const state = emptyState(snapshot)
    const selected: string[] = []
    const view = render(<CompositionPreview snapshot={snapshot} state={state} device="desktop" target="layout:player" onSelectRegion={id => selected.push(id)} />)
    const surface = view.container.querySelector('.composition-preview-surface') as HTMLElement
    expect(surface.className).not.toContain('builtin-page-layout')
    expect(surface.getAttribute('data-layout-preview')).toBe('true')
    expect(view.container.querySelector('.lyrics-scroll.composition-preview-lyrics')).not.toBeNull()
    expect(view.container.querySelector('[data-region="player.title"] .visual-host-title strong')?.textContent).toBe('清梦测试曲')
    const play = view.container.querySelector('[data-focus="visual:play"]') as HTMLButtonElement
    fireEvent.click(play)
    await waitFor(() => expect(view.container.querySelector('[data-focus="visual:play"]')?.getAttribute('aria-label')).toBe('播放'))
    const favorite = view.container.querySelector('[data-focus="visual:favorite"]') as HTMLButtonElement
    fireEvent.click(favorite)
    await waitFor(() => expect(view.container.querySelector('[data-focus="visual:favorite"]')?.getAttribute('aria-pressed')).toBe('true'))
    fireEvent.click(view.container.querySelector('[data-region="player.title"]') as HTMLElement)
    expect(selected).toContain('player.title')
    expect(selected.length).toBe(1)
    expect(globalThis.fetch).not.toHaveBeenCalled()
    expect(runtime.invokeCalls).toBe(0)
    expect(runtime.listenCalls).toBe(0)
    expect(playerFixture.hookCalls).toBe(0)
    expect(playerFixture.calls).toEqual([])
  })

  test('derived plugin layouts based on built-in pages keep the shared page structure and slots', async () => {
    const expanded = expandVisualLayoutDocument({schema: 1, surface: 'player', base: 'builtin/player@1', adjustments: [{op: 'hide', region: 'player.accessory'}], capabilities: ['visual.layout']})
    expect(expanded.ok).toBe(true)
    if (!expanded.ok) return
    const entry: VisualEffectiveEntry = {
      ...pluginEntry(expanded.document),
      reference: 'test.pkg/layouts/derived-player',
      base: expanded.base
    }
    const snapshot = snapshotWith([entry])
    const state = emptyState(snapshot)
    const view = render(<CompositionPreview snapshot={snapshot} state={state} device="desktop" target="layout:player" />)
    const surface = view.container.querySelector('.composition-preview-surface') as HTMLElement
    expect(surface.className).toContain('builtin-page-layout')
    expect(view.container.querySelector('.lyrics-view')).not.toBeNull()
    expect(view.container.querySelector('.lyrics-scroll.composition-preview-lyrics')).not.toBeNull()
    expect(view.container.querySelector('.player-dock')).not.toBeNull()
    expect(playerFixture.hookCalls).toBe(0)
    expect(playerFixture.calls).toEqual([])
  })

  test('mini window uses the playback theme only for the central play control', () => {
    const snapshot = snapshotWith()
    const view = render(<CompositionPreview snapshot={snapshot} state={emptyState(snapshot)} device="desktop" target="layout:mini-player-window" />)
    const buttons = view.container.querySelectorAll('[data-theme-variant="playback"]')
    expect(buttons.length).toBe(1)
    expect(buttons[0].getAttribute('data-visual-control')).toBe('playPause')
  })

  test('car large-screen preview renders the built-in large layout with local controls and region selection', async () => {
    const snapshot = snapshotWith([], {platform: 'car', device: 'car'})
    const state = emptyState(snapshot)
    const selected: string[] = []
    const view = render(<CompositionPreview snapshot={snapshot} state={state} device="car" target="layout:large-screen" selectedRegion="player.title" onSelectRegion={id => selected.push(id)} />)
    const frame = view.container.querySelector('.composition-preview-frame') as HTMLElement
    expect(frame.dataset.previewTarget).toBe('large-screen')
    expect(frame.querySelector('[data-visual-control="playPause"]')?.getAttribute('data-theme-variant')).toBe('playback')
    expect(frame.dataset.previewWidth).toBe('1280')
    expect(frame.dataset.previewHeight).toBe('720')
    expect(view.container.querySelector('.composition-preview-large.large-player')).not.toBeNull()
    const surface = view.container.querySelector('.composition-preview-surface') as HTMLElement
    expect(surface.className).toContain('builtin-large-layout')
    expect(surface.parentElement?.classList.contains('composition-preview-stage')).toBe(true)
    expect(surface.querySelector('.large-player.composition-preview-large')).not.toBeNull()
    expect(view.container.querySelector('.visual-layout-surface[data-visual-layout="large-screen"]')?.parentElement?.classList.contains('large-player')).toBe(true)
    expect(view.container.querySelector('[data-region="player.title"] .large-player-title h1')?.textContent).toBe('清梦测试曲')
    expect(view.container.querySelector('[data-region="player.lyrics"] .large-lyrics .large-lyric-line.active')).not.toBeNull()
    expect(view.container.querySelector('[data-region="player.title"]')?.getAttribute('data-preview-selected')).toBe('true')
    const play = view.container.querySelector('[data-focus="visual:play"]') as HTMLButtonElement
    expect(play.getAttribute('aria-label')).toBe('暂停')
    fireEvent.click(play)
    await waitFor(() => expect(view.container.querySelector('[data-focus="visual:play"]')?.getAttribute('aria-label')).toBe('播放'))
    const favorite = view.container.querySelector('[data-focus="visual:favorite"]') as HTMLButtonElement
    fireEvent.click(favorite)
    await waitFor(() => expect(view.container.querySelector('[data-focus="visual:favorite"]')?.getAttribute('aria-pressed')).toBe('true'))
    expect(view.container.querySelector('input[aria-label="播放进度"]')).not.toBeNull()
    const mode = view.container.querySelector('[data-focus="visual:mode"]') as HTMLButtonElement
    expect(mode).not.toBeNull()
    fireEvent.click(mode)
    await waitFor(() => expect(view.container.querySelector('[data-focus="visual:mode"]')?.getAttribute('aria-label')).toBe('播放模式：列表循环，点击切换'))
    fireEvent.click(view.container.querySelector('[data-region="player.lyrics"]') as HTMLElement)
    expect(selected).toContain('player.lyrics')
    expect(selected.length).toBe(1)
    expect(playerFixture.hookCalls).toBe(0)
    expect(playerFixture.calls).toEqual([])
    expect(runtime.invokeCalls).toBe(0)
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  test('standalone floating lyrics preview supports selection callback and lyric scale', async () => {
    const snapshot = snapshotWith()
    const state = emptyState(snapshot)
    const selected: string[] = []
    const view = render(<CompositionPreview snapshot={snapshot} state={state} device="desktop" target="layout:floating-lyrics" selectedRegion="lyrics.content" onSelectRegion={id => selected.push(id)} lyricScale={1.3} />)
    const frame = view.container.querySelector('.composition-preview-frame[data-preview-target="floating-lyrics"]') as HTMLElement
    expect(frame.dataset.previewLyricScale).toBe('1.3')
    expect(frame.style.getPropertyValue('--preview-lyric-scale')).toBe('1.3')
    const preview = view.container.querySelector('.floating-layout-preview') as HTMLElement
    expect(preview).not.toBeNull()
    const region = view.container.querySelector('[data-region="lyrics.content"]') as HTMLElement
    expect(region.dataset.previewSelected).toBe('true')
    fireEvent.click(region)
    expect(selected).toEqual(['lyrics.content'])
    expect(view.container.querySelectorAll('button, input, select, textarea, [role="slider"]')).toHaveLength(0)
    expect(playerFixture.hookCalls).toBe(0)
    expect(runtime.invokeCalls).toBe(0)
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  test('lyricScale prop accepts percentages and scales only the sampled lyrics', async () => {
    const snapshot = snapshotWith()
    const state = emptyState(snapshot)
    const view = render(<CompositionPreview snapshot={snapshot} state={state} device="desktop" target="layout:player" lyricScale={130} />)
    const frame = view.container.querySelector('.composition-preview-frame') as HTMLElement
    expect(frame.dataset.previewLyricScale).toBe('1.3')
    const lyrics = view.container.querySelector('.composition-preview-lyrics') as HTMLElement
    expect(lyrics.dataset.lyricScale).toBe('1.3')
    expect(lyrics.style.getPropertyValue('--preview-lyric-scale')).toBe('1.3')
    expect(view.container.querySelector('.lyric-line-scale')).not.toBeNull()
  })
})
