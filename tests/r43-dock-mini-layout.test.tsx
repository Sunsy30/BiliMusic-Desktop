// @vitest-environment jsdom
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {useEffect, useState} from 'react'
import {act, cleanup, fireEvent, render, waitFor} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'

type PlayerCall = [string, ...unknown[]]

const playerFixture = vi.hoisted(() => {
  const calls: PlayerCall[] = []
  const listeners = new Set<() => void>()
  const panelCalls: boolean[] = []
  const state: Record<string, unknown> = {
    current: null,
    queue: [],
    occurrences: undefined,
    status: 'idle',
    progressSeconds: 0,
    durationSeconds: 0,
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
  const reset = (overrides: Record<string, unknown> = {}) => {
    calls.length = 0
    panelCalls.length = 0
    Object.assign(state, {
      current: {id: 'track:1', title: '测试曲目', artist: '测试歌手', coverUrl: 'data:image/svg+xml,<svg/>', liked: false},
      queue: [
        {id: 'track:1', title: '测试曲目', artist: '测试歌手', liked: false},
        {id: 'track:2', title: '下一首', artist: '测试歌手', liked: false}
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
      rate: 1,
      ...overrides
    })
    notify()
  }
  const replace = (patch: Record<string, unknown>) => {
    Object.assign(state, patch)
    notify()
  }
  const fixture = {state, calls, panelCalls, listeners, notify, reset, replace, session: 0}
  state.toggle = () => {
    calls.push(['toggle'])
    fixture.replace({status: state.status === 'playing' ? 'paused' : 'playing'})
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
    fixture.replace({volume: value})
  }
  state.toggleMute = () => {
    calls.push(['toggleMute'])
    fixture.replace({muted: !state.muted})
  }
  state.toggleQueue = () => {
    calls.push(['toggleQueue'])
    fixture.replace({queueOpen: !state.queueOpen})
  }
  state.cyclePlaybackMode = () => {
    calls.push(['cyclePlaybackMode'])
  }
  state.setPlaybackMode = () => {
    calls.push(['setPlaybackMode'])
  }
  return fixture
})

vi.mock('../src/features/player/playerStore', async () => {
  const React = await import('react')
  function usePlayerStore<T>(selector: (state: Record<string, unknown>) => T): T {
    return React.useSyncExternalStore(
      listener => {
        playerFixture.listeners.add(listener)
        return () => playerFixture.listeners.delete(listener)
      },
      () => selector(playerFixture.state),
      () => selector(playerFixture.state)
    )
  }
  usePlayerStore.getState = () => playerFixture.state
  usePlayerStore.setState = (patch: unknown) => {
    const next = typeof patch === 'function' ? (patch as (state: typeof playerFixture.state) => unknown)(playerFixture.state) : patch
    if (next && typeof next === 'object') playerFixture.replace(next as Record<string, unknown>)
  }
  usePlayerStore.subscribe = (listener: () => void) => {
    playerFixture.listeners.add(listener)
    return () => playerFixture.listeners.delete(listener)
  }
  return {
    usePlayerStore,
    entryPlayer: {},
    logicalPlaybackIdentity: () => playerFixture.session,
    getPlayerReadonlyState: () => playerFixture.state,
    playbackClock: () => Number(playerFixture.state.progressSeconds ?? 0),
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
vi.mock('@tauri-apps/api/window', () => ({getCurrentWindow: () => ({hide: async () => undefined})}))
vi.mock('../src/services/immersiveWindow', () => ({
  setMiniPlayerPanel: async (expanded: boolean) => {
    playerFixture.panelCalls.push(expanded)
  }
}))
vi.mock('../src/services/desktopApi', async importOriginal => {
  const original = await importOriginal<Record<string, unknown>>()
  return {...original, inDesktopShell: false}
})

const {compileVisualLayout, expandVisualLayoutDocument, getVisualBuiltinLayout} = await import('../src/features/visual/layout')
const {resolveVisualSurfaceLayout} = await import('../src/features/visual/layoutSurface')
const {VisualLayoutView, VisualSurfaceLayout} = await import('../src/features/visual/VisualLayoutView')
const {PlayerProgress} = await import('../src/features/player/PlayerProgress')
const {MiniPlayer} = await import('../src/features/player/MiniPlayer')
import type {VisualHostSlots, VisualLayoutMountInfo} from '../src/features/visual/VisualLayoutView'
import type {VisualEffectiveEntry, VisualSelectionSnapshot} from '../src/features/visual/rules'

const platforms = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']

function pointerEvent(type: string, clientX: number, clientY: number, pointerType = 'mouse') {
  const event = new window.MouseEvent(type, {bubbles: true, cancelable: true, button: 0, clientX, clientY})
  Object.defineProperties(event, {isPrimary: {value: true}, pointerId: {value: 3}, pointerType: {value: pointerType}})
  return event
}

function prepareRangeSlider(element: HTMLElement) {
  element.getBoundingClientRect = () => ({left: 0, top: 0, width: 100, height: 20, right: 100, bottom: 20, x: 0, y: 0, toJSON: () => ({})})
  ;(element as HTMLInputElement & {setPointerCapture: () => void}).setPointerCapture = () => undefined
}

function snapshotWithEntries(entries: VisualEffectiveEntry[]): VisualSelectionSnapshot {
  return {
    revision: 7,
    platform: 'macos',
    device: 'desktop',
    reducedMotion: false,
    intents: {version: 1, regions: {}, devices: {}, global: {}},
    entries,
    byTarget: Object.fromEntries(entries.map(entry => [entry.target, entry])),
    conflicts: []
  }
}

async function readJson(relative: string) {
  return JSON.parse(await readFile(join(process.cwd(), 'plugins/visual', relative), 'utf8')) as Record<string, unknown>
}

function SlotProbe({name, onMount, onRender}: {readonly name: string; readonly onMount?: () => void; readonly onRender?: () => void}) {
  const [value, setValue] = useState('')
  const [clock] = useState(() => `bar-clock-${name}-${Math.random()}`)
  useEffect(() => {
    onMount?.()
  }, [onMount])
  onRender?.()
  return (
    <div data-testid={`${name}-probe`}>
      <input aria-label={`${name}输入`} value={value} onChange={event => setValue(event.target.value)} />
      <output data-testid={`${name}-clock`}>{clock}</output>
    </div>
  )
}

afterEach(() => {
  cleanup()
  playerFixture.session = 0
})

Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {configurable: true, writable: true, value: () => undefined})
Object.defineProperty(HTMLElement.prototype, 'animate', {configurable: true, writable: true, value: undefined})

describe('R43 persistent player dock and standalone mini-player window', () => {
  test('built-in dock and mini windows expose real replaceable regions while the legacy attachment stays volume-only', () => {
    const bar = getVisualBuiltinLayout('player-bar')
    const miniWindow = getVisualBuiltinLayout('mini-player-window')
    const attachment = getVisualBuiltinLayout('mini-player')
    expect(bar).toBeDefined()
    expect(miniWindow).toBeDefined()
    expect(attachment).toBeDefined()
    expect(compileVisualLayout(bar?.document).ok).toBe(true)
    expect(compileVisualLayout(miniWindow?.document).ok).toBe(true)
    expect(compileVisualLayout(attachment?.document).ok).toBe(true)
    expect(bar?.regions.map(region => region.id)).toEqual(expect.arrayContaining(['player.title', 'player.favorite', 'player.collapse', 'player.mode', 'player.transport', 'player.lyrics_toggle', 'player.queue', 'player.progress', 'player.toolbar', 'player.volume', 'player.commands']))
    expect(miniWindow?.regions.map(region => region.id)).toEqual(expect.arrayContaining(['player.collapse', 'player.back', 'player.cover', 'player.title', 'player.favorite', 'player.transport', 'player.queue', 'player.lyrics_toggle', 'player.volume', 'player.progress']))
    expect(miniWindow?.regions.map(region => region.id)).not.toContain('player.accessory')
    expect(attachment?.regions.map(region => region.id)).toEqual(expect.arrayContaining(['player.accessory', 'player.volume']))
    expect(attachment?.regions.map(region => region.id)).not.toContain('player.title')
    expect(resolveVisualSurfaceLayout(undefined, undefined, 'player-bar')?.layoutRef).toBe('builtin/player-bar@1')
    expect(resolveVisualSurfaceLayout(undefined, undefined, 'mini-player-window')?.layoutRef).toBe('builtin/mini-player-window@1')
  })

  test('built-in mini window title region stretches to the legacy track-info column without the extra left gap', async () => {
    const css = await readFile(join(process.cwd(), 'src/styles/visual-composition.css'), 'utf8')
    const rule = css.match(/\.builtin-mini-layout \.visual-layout-region\.mini-player-info\s*\{[^}]*\}/)?.[0] ?? ''
    expect(rule).toContain('display: grid;')
    expect(rule).toContain('grid-template-columns: minmax(0, 1fr);')
    expect(rule).toContain('justify-content: stretch;')
    expect(rule).toContain('align-items: stretch;')
  })

  test('built-in dock mounts independent track, control, progress, volume and tool regions with once-only commands', async () => {
    playerFixture.reset({progressSeconds: 30, durationSeconds: 100})
    const calls: string[] = []
    const infos: VisualLayoutMountInfo[] = []
    const slots: VisualHostSlots = {
      title: <SlotProbe name="bar-title" />,
      favorite: (
        <button type="button" data-testid="bar-favorite" onClick={() => calls.push('favorite')}>
          喜欢
        </button>
      ),
      collapse: null,
      mode: (
        <button type="button" data-testid="bar-mode" onClick={() => calls.push('mode')}>
          模式
        </button>
      ),
      transport: (
        <>
          <button type="button" aria-label="上一首" onClick={() => calls.push('previous')} />
          <button type="button" aria-label="暂停" onClick={() => calls.push('toggle')} />
          <button type="button" aria-label="下一首" onClick={() => calls.push('next')} />
        </>
      ),
      lyrics_toggle: null,
      queue: <button type="button" aria-label="播放队列" onClick={() => calls.push('queue')} />,
      progress: <PlayerProgress />,
      toolbar: <SlotProbe name="bar-toolbar" />,
      volume: <SlotProbe name="bar-volume" />,
      commands: <SlotProbe name="bar-commands" />
    }
    const view = render(
      <VisualSurfaceLayout
        surface="player-bar"
        slots={slots}
        callbacks={{
          onBack: () => calls.push('back'),
          onExpand: () => calls.push('expand'),
          onQueue: () => calls.push('queue-callback'),
          onFavorite: () => calls.push('favorite-callback'),
          favoritePending: false
        }}
        previewWidth={1280}
        onMountInfo={info => infos.push(info)}
      />
    )
    expect(view.container.querySelector('.visual-layout-surface[data-visual-layout="player-bar"]')).not.toBeNull()
    for (const name of ['bar-title', 'bar-toolbar', 'bar-volume', 'bar-commands']) expect(view.getByTestId(`${name}-probe`), name).toBeTruthy()
    expect(view.container.querySelector('[data-region="player.title"] [data-testid="bar-title-probe"]')).not.toBeNull()
    expect(view.container.querySelector('[data-region="player.mode"] [data-testid="bar-mode"]')).not.toBeNull()
    expect(view.container.querySelector('[data-region="player.queue"] button[aria-label="播放队列"]')).not.toBeNull()
    expect(view.container.querySelector('[data-region="player.progress"] .progress input[aria-label="播放进度"]')).not.toBeNull()
    expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
    await waitFor(() => expect(infos.length).toBeGreaterThan(0))
    const info = infos.at(-1)
    expect(info?.layoutRef).toBe('builtin/player-bar@1')
    expect(info?.origin).toBe('builtin-default')
    expect(info?.regions.map(region => region.id)).toEqual(expect.arrayContaining(['player.title', 'player.favorite', 'player.mode', 'player.transport', 'player.queue', 'player.progress', 'player.toolbar', 'player.volume', 'player.commands']))
    expect(info?.capabilities).toEqual(expect.arrayContaining(['back', 'previous', 'play', 'next', 'favorite', 'lyrics', 'queue', 'seek', 'volume']))
    expect(info?.safety.shown).toBe(false)

    fireEvent.click(view.getByRole('button', {name: '暂停'}))
    fireEvent.click(view.getByRole('button', {name: '上一首'}))
    fireEvent.click(view.getByRole('button', {name: '下一首'}))
    fireEvent.click(view.getByRole('button', {name: '播放队列'}))
    fireEvent.click(view.getByTestId('bar-favorite'))
    fireEvent.click(view.getByTestId('bar-mode'))
    const slider = view.container.querySelector('.progress input[aria-label="播放进度"]') as HTMLInputElement
    expect(slider).not.toBeNull()
    prepareRangeSlider(slider)
    fireEvent(slider, pointerEvent('pointerdown', 20, 10))
    fireEvent(slider, pointerEvent('pointermove', 80, 10))
    fireEvent(slider, pointerEvent('pointerup', 80, 10))
    expect(playerFixture.calls).toEqual([['seek', 80]])
    expect(calls).toEqual(['toggle', 'previous', 'next', 'queue', 'favorite', 'mode'])
    view.unmount()
  })

  test('local replacement keeps unrelated dock regions, focus and host elements stable without a safety duplicate', async () => {
    playerFixture.reset({progressSeconds: 30, durationSeconds: 100})
    let mounts = 0
    const derived = expandVisualLayoutDocument({
      schema: 1,
      surface: 'player-bar',
      base: 'builtin/player-bar@1',
      adjustments: [{op: 'replace', region: 'player.mode', node: {type: 'component', ref: 'host/controls/mode'}}],
      capabilities: ['visual.layout']
    })
    expect(derived.ok).toBe(true)
    if (!derived.ok) return
    const slots: VisualHostSlots = {
      title: <SlotProbe name="derived-title" onMount={() => mounts++} />,
      favorite: <SlotProbe name="derived-favorite" />,
      collapse: null,
      transport: <SlotProbe name="derived-transport" />,
      lyrics_toggle: null,
      queue: <SlotProbe name="derived-queue" />,
      progress: <SlotProbe name="derived-progress" />,
      toolbar: <SlotProbe name="derived-toolbar" />,
      volume: <SlotProbe name="derived-volume" />,
      commands: <SlotProbe name="derived-commands" />
    }
    const view = render(
      <VisualLayoutView
        layout={derived.document}
        layoutRef="builtin/player-bar@1"
        layoutEntry={{target: 'layout:player-bar', kind: 'builtin', source: 'builtin', reference: 'builtin/player-bar@1'}}
        surface="player-bar"
        params={{}}
        slots={slots}
        callbacks={{onBack: () => undefined, onExpand: () => undefined, onQueue: () => undefined, onFavorite: () => undefined, favoritePending: false}}
        chapters={[]}
        previewWidth={1280}
      />
    )
    expect(view.container.querySelector('[data-ref="host/controls/mode"]')).not.toBeNull()
    expect(view.getByTestId('derived-title-probe')).toBeTruthy()
    expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
    const input = view.getByLabelText('derived-title输入') as HTMLInputElement
    input.focus()
    fireEvent.change(input, {target: {value: '保持输入'}})
    expect(mounts).toBe(1)
    const viewTitle = view.getByTestId('derived-title-probe')
    const clock = view.getByTestId('derived-title-clock').textContent
    act(() => {
      playerFixture.replace({progressSeconds: 90})
    })
    expect(view.getByTestId('derived-title-probe')).toBe(viewTitle)
    expect(view.getByTestId('derived-title-clock').textContent).toBe(clock)
    expect(input.value).toBe('保持输入')
    expect(document.activeElement).toBe(input)
    expect(mounts).toBe(1)
    view.unmount()
  })

  test('revoked plugin layouts do not mount dock host slots and previews never call the live player', async () => {
    playerFixture.reset({progressSeconds: 30, durationSeconds: 100})
    const document = {
      schema: 1,
      surface: 'player-bar',
      platforms,
      capabilities: ['visual.layout'],
      root: {
        type: 'column',
        children: [
          {type: 'region', id: 'player.title', accept: 'title'},
          {type: 'region', id: 'player.transport', accept: 'control'},
          {type: 'region', id: 'player.progress', accept: 'progress'}
        ]
      }
    }
    const entry: VisualEffectiveEntry = {target: 'layout:player-bar', kind: 'plugin', source: 'global', reference: 'test.pkg/layouts/bar', plugin: 'test.pkg', category: 'layouts', id: 'bar', title: '栏', digest: 'digest', document}
    const compiled = compileVisualLayout(document)
    expect(compiled.ok).toBe(true)
    if (!compiled.ok) return
    const view = render(
      <VisualLayoutView
        snapshot={snapshotWithEntries([entry])}
        layout={compiled.layout}
        layoutRef="test.pkg/layouts/bar"
        layoutEntry={entry}
        surface="player-bar"
        params={{}}
        slots={{title: <SlotProbe name="revoked-title" />, transport: <SlotProbe name="revoked-transport" />}}
        callbacks={{onBack: () => undefined, onExpand: () => undefined}}
        previewWidth={1280}
      />
    )
    expect(view.queryByTestId('revoked-title-probe')).toBeNull()
    expect(view.queryByTestId('revoked-transport-probe')).toBeNull()
    expect(view.container.querySelector('.visual-layout-safety-controls')).not.toBeNull()
    view.unmount()

    const previewBar = render(<VisualSurfaceLayout surface="player-bar" preview previewWidth={1280} />)
    fireEvent.click(previewBar.getByRole('button', {name: '暂停'}))
    fireEvent.click(previewBar.getByRole('button', {name: '上一首'}))
    fireEvent.click(previewBar.getByRole('button', {name: '下一首'}))
    const previewSlider = previewBar.container.querySelector('input[aria-label="播放进度"]') as HTMLInputElement
    expect(previewSlider).not.toBeNull()
    prepareRangeSlider(previewSlider)
    fireEvent(previewSlider, pointerEvent('pointerdown', 20, 10))
    fireEvent(previewSlider, pointerEvent('pointermove', 80, 10))
    fireEvent(previewSlider, pointerEvent('pointerup', 80, 10))
    previewBar.unmount()

    const previewWindow = render(<VisualSurfaceLayout surface="mini-player-window" preview previewWidth={480} />)
    fireEvent.click(previewWindow.getByRole('button', {name: '暂停'}))
    fireEvent.click(previewWindow.getByRole('button', {name: '上一首'}))
    fireEvent.click(previewWindow.getByRole('button', {name: '下一首'}))
    previewWindow.unmount()
    expect(playerFixture.calls).toEqual([])
  })

  test('derived hide removes dock regions from shared rendering and restores the required playback action through the safety rail', () => {
    playerFixture.reset({progressSeconds: 30, durationSeconds: 100})
    const hiddenBar = expandVisualLayoutDocument({
      schema: 1,
      surface: 'player-bar',
      base: 'builtin/player-bar@1',
      adjustments: [
        {op: 'hide', region: 'player.title'},
        {op: 'hide', region: 'player.transport'}
      ],
      capabilities: ['visual.layout']
    })
    expect(hiddenBar.ok).toBe(true)
    if (!hiddenBar.ok) return
    const view = render(
      <VisualLayoutView
        layout={hiddenBar.document}
        layoutRef="builtin/player-bar@1"
        layoutEntry={{target: 'layout:player-bar', kind: 'builtin', source: 'builtin', reference: 'builtin/player-bar@1'}}
        surface="player-bar"
        params={{}}
        slots={{title: <SlotProbe name="hidden-title" />, transport: <SlotProbe name="hidden-transport" />}}
        callbacks={{onBack: () => undefined, onExpand: () => undefined, onQueue: () => undefined, onFavorite: () => undefined, favoritePending: false}}
        preview
        previewWidth={1280}
      />
    )
    expect(view.queryByTestId('hidden-title-probe')).toBeNull()
    expect(view.queryByTestId('hidden-transport-probe')).toBeNull()
    expect(view.container.querySelector('[data-region="player.title"]')).toBeNull()
    expect(view.container.querySelector('[data-region="player.transport"]')).toBeNull()
    expect(view.container.querySelector('.visual-layout-safety-controls') !== null).toBe(true)
    expect(view.container.querySelectorAll('[data-focus="visual:play"]').length).toBe(1)
    view.unmount()
  })

  test('mini-player window renders the main layout without opening volume and keeps one volume path with live commands', async () => {
    playerFixture.reset({progressSeconds: 30, durationSeconds: 100})
    const restored: Array<[boolean | undefined, boolean | undefined]> = []
    let favorites = 0
    const windowSurface = resolveVisualSurfaceLayout(undefined, undefined, 'mini-player-window')
    expect(windowSurface?.layoutRef).toBe('builtin/mini-player-window@1')
    const view = render(
      <MiniPlayer
        busy={false}
        onRestore={(lyrics, queue) => restored.push([lyrics, queue])}
        onFavorite={() => {
          favorites++
        }}
        favoritePending={false}
        onError={() => undefined}
        windowSurface={windowSurface}
      />
    )
    const root = view.container.querySelector('.mini-player') as HTMLElement
    expect(root).not.toBeNull()
    expect(view.container.querySelector('.builtin-mini-layout[data-visual-layout="mini-player-window"]')).not.toBeNull()
    for (const region of ['player.collapse', 'player.back', 'player.cover', 'player.title', 'player.favorite', 'player.transport', 'player.queue', 'player.lyrics_toggle', 'player.volume', 'player.progress']) {
      expect(view.container.querySelector(`[data-region="${region}"]`), region).not.toBeNull()
    }
    expect(view.container.querySelector('.mini-player-info .mini-track-title')?.textContent).toContain('测试曲目')
    expect(view.container.querySelector('.mini-volume-accessory')).toBeNull()
    expect(root.hasAttribute('data-volume-expanded')).toBe(false)
    expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
    expect(view.getAllByRole('button', {name: '音量'})).toHaveLength(1)
    expect(view.getAllByRole('button', {name: '暂停'})).toHaveLength(1)
    expect(view.getAllByRole('button', {name: '上一首'})).toHaveLength(1)
    expect(view.getAllByRole('button', {name: '下一首'})).toHaveLength(1)
    expect(view.getAllByRole('slider', {name: '迷你播放器播放进度'})).toHaveLength(1)

    const cover = view.container.querySelector('.mini-artwork-button') as HTMLButtonElement
    const title = view.container.querySelector('.mini-player-info') as HTMLElement
    fireEvent.click(view.getByRole('button', {name: '暂停'}))
    fireEvent.click(view.getByRole('button', {name: '上一首'}))
    fireEvent.click(view.getByRole('button', {name: '下一首'}))
    fireEvent.click(view.getByRole('button', {name: '喜欢'}))
    expect(playerFixture.calls).toEqual([['toggle'], ['previous'], ['next']])
    expect(favorites).toBe(1)
    act(() => {
      playerFixture.replace({progressSeconds: 90})
    })
    await waitFor(() => expect((view.container.querySelector('.mini-player-progress input') as HTMLInputElement).value).toBe('90'))
    expect(view.container.querySelector('.mini-artwork-button')).toBe(cover)
    expect(view.container.querySelector('.mini-player-info')).toBe(title)

    fireEvent.click(view.getByRole('button', {name: '迷你播放队列'}))
    await waitFor(() => expect(view.container.querySelector('.mini-queue')).not.toBeNull())
    expect(root.hasAttribute('data-queue-open')).toBe(true)
    fireEvent.keyDown(root, {key: 'Escape'})
    await waitFor(() => expect(root.hasAttribute('data-queue-open')).toBe(false))
    expect(document.activeElement).toBe(view.getByRole('button', {name: '迷你播放队列'}))

    fireEvent.click(view.getByRole('button', {name: '音量'}))
    await waitFor(() => expect(view.container.querySelector('.mini-volume-panel')).not.toBeNull())
    expect(root.hasAttribute('data-volume-expanded')).toBe(false)
    expect(view.getAllByRole('button', {name: '音量'})).toHaveLength(1)
    expect(view.getAllByRole('slider', {name: '迷你播放器音量'})).toHaveLength(1)
    expect(view.container.querySelectorAll('.mini-volume-panel input')).toHaveLength(1)
    fireEvent.click(view.getByRole('button', {name: '音量'}))
    await waitFor(() => expect(view.container.querySelector('.mini-volume-panel')).toBeNull())
    expect(view.getAllByRole('button', {name: '音量'})).toHaveLength(1)
    expect(root.hasAttribute('data-volume-expanded')).toBe(false)
    view.unmount()
    expect(playerFixture.panelCalls.includes(false)).toBe(true)
  })

  test('legacy mini attachment keeps its old expansion semantics without duplicating the window volume or commands', async () => {
    playerFixture.reset({progressSeconds: 30, durationSeconds: 100})
    const legacyRoot = {
      type: 'column',
      children: [
        {type: 'region', id: 'player.title', accept: 'title'},
        {type: 'region', id: 'player.transport', accept: 'control'},
        {type: 'region', id: 'player.back', accept: 'control'}
      ]
    }
    const legacyLayout = compileVisualLayout({schema: 1, surface: 'mini-player', root: legacyRoot})
    expect(legacyLayout.ok).toBe(true)
    if (!legacyLayout.ok) return
    const legacySurface = {
      snapshot: snapshotWithEntries([]),
      target: 'layout:mini-player',
      surface: 'mini-player',
      layoutRef: 'fixture/layouts/mini',
      resolved: {entry: {reference: 'fixture/layouts/mini'}, layout: legacyLayout.layout},
      params: {}
    }
    const windowSurface = resolveVisualSurfaceLayout(undefined, undefined, 'mini-player-window')
    const view = render(<MiniPlayer busy={false} onRestore={() => undefined} onFavorite={() => undefined} favoritePending={false} onError={() => undefined} layoutSurface={legacySurface as never} windowSurface={windowSurface} />)
    const root = view.container.querySelector('.mini-player') as HTMLElement
    const volume = view.getByRole('button', {name: '音量'})
    expect(root.hasAttribute('data-volume-expanded')).toBe(false)
    expect(view.container.querySelector('.mini-player-info .mini-track-title')).not.toBeNull()
    fireEvent.click(volume)
    await waitFor(() => expect(view.container.querySelector('.mini-volume-accessory [data-visual-layout="mini-player"]')).not.toBeNull())
    expect(root.hasAttribute('data-volume-expanded')).toBe(true)
    expect(view.container.querySelector('.mini-volume-panel')).toBeNull()
    expect(view.container.querySelector('.mini-player-info .mini-track-title')).toBeNull()
    expect(view.getAllByRole('button', {name: '音量'})).toHaveLength(1)
    expect(view.getAllByRole('slider', {name: '迷你播放器播放进度'})).toHaveLength(1)
    expect(view.container.textContent?.split('测试曲目').length - 1).toBe(1)
    fireEvent.click(view.getByRole('button', {name: '返回完整播放页'}))
    await waitFor(() => expect(root.hasAttribute('data-volume-expanded')).toBe(false))
    expect(document.activeElement).toBe(volume)
    expect(view.container.querySelector('.mini-player-info .mini-track-title')?.textContent).toContain('测试曲目')
    view.unmount()
  })

  test('turntable widgets stay in the legacy attachment path and do not duplicate inside mini-player-window', async () => {
    playerFixture.reset({progressSeconds: 30, durationSeconds: 100})
    const dial = await readJson('studio.split/widgets/dial.json')
    const manifest = await readJson('studio.split/manifest.json')
    const widgetEntry: VisualEffectiveEntry = {
      target: 'region:player.accessory',
      kind: 'plugin',
      source: 'preset',
      reference: 'studio.split/widgets/dial',
      plugin: 'studio.split',
      category: 'widgets',
      id: 'dial',
      title: '音量转盘',
      digest: 'dial-digest',
      document: dial
    }
    const snapshot = snapshotWithEntries([widgetEntry])
    const windowLayout = getVisualBuiltinLayout('mini-player-window')
    const attachmentLayout = getVisualBuiltinLayout('mini-player')
    expect(windowLayout).toBeDefined()
    expect(attachmentLayout).toBeDefined()
    const windowView = render(<VisualLayoutView snapshot={snapshot} layout={windowLayout!.document} layoutRef="builtin/mini-player-window@1" surface="mini-player-window" params={{}} preview previewManifestFor={() => manifest} previewWidth={480} />)
    expect(windowView.container.querySelector('.visual-turntable')).toBeNull()
    expect(windowView.container.querySelector('[data-region="player.accessory"]')).toBeNull()
    windowView.unmount()
    const attachmentView = render(<VisualLayoutView snapshot={snapshot} layout={attachmentLayout!.document} layoutRef="builtin/mini-player@1" surface="mini-player" params={{}} preview previewManifestFor={() => manifest} previewWidth={320} />)
    expect(attachmentView.container.querySelector('[data-region="player.accessory"] .visual-turntable')).not.toBeNull()
    attachmentView.unmount()
  })

  test('App wires the built-in dock and mini window through the shared resolver and host presentation', async () => {
    const app = await readFile('src/app/App.tsx', 'utf8')
    const mini = await readFile('src/features/player/MiniPlayer.tsx', 'utf8')
    expect(app).toContain("resolveVisualSurfaceLayout(visualSelection, visualComposition, 'player-bar')")
    expect(app).toContain("resolveVisualSurfaceLayout(visualSelection, visualComposition, 'mini-player-window')")
    expect(app).toContain("['layout:mini-player']")
    expect(app).toContain('BUILTIN_BAR_NODE_CLASSES')
    expect(app).toContain('builtin-bar-layout')
    expect(app).toContain('windowSurface={miniWindowLayout}')
    expect(app).not.toContain('renderDockTrack')
    expect(app).not.toContain('player.lyrics')
    expect(mini).toContain('windowSurface')
    expect(mini).toContain("resolveVisualSurfaceLayout(undefined, undefined, 'mini-player-window')")
    expect(mini).toContain('builtin-mini-layout')
    expect(mini).toContain('layoutSurface')
  })
})
