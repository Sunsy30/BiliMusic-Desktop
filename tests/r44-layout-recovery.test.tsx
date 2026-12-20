// @vitest-environment jsdom
import {readFile} from 'node:fs/promises'
import type {CSSProperties, ReactNode} from 'react'
import {act, cleanup, fireEvent, render, waitFor} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'

type PlayerCall = [string, ...unknown[]]

const playerFixture = vi.hoisted(() => {
  const calls: PlayerCall[] = []
  const listeners = new Set<() => void>()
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
      current: {id: 'track:1', title: '恢复测试曲目', artist: '车机歌手', coverUrl: 'data:image/svg+xml,<svg/>', liked: false},
      queue: [
        {id: 'track:1', title: '恢复测试曲目', liked: false},
        {id: 'track:2', title: '下一首', liked: false}
      ],
      occurrences: undefined,
      status: 'playing',
      progressSeconds: 30,
      durationSeconds: 100,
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
  const replace = (patch: Record<string, unknown>) => {
    Object.assign(state, patch)
    notify()
  }
  const fixture = {state, calls, listeners, reset, replace}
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
  }
  state.toggleQueue = () => {
    calls.push(['toggleQueue'])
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
    logicalPlaybackIdentity: () => 1,
    getPlayerReadonlyState: () => playerFixture.state,
    playbackClock: () => Number(playerFixture.state.progressSeconds ?? 0),
    playbackRates: [0.5, 1, 1.25, 1.5, 2],
    reloadCurrentAudioSource: () => undefined
  }
})

const {compileVisualLayout, getVisualBuiltinLayout} = await import('../src/features/visual/layout')
const {VisualLayoutView, VisualSurfaceLayout} = await import('../src/features/visual/VisualLayoutView')
const {PlayerProgress} = await import('../src/features/player/PlayerProgress')
import type {VisualHostSlots, VisualLayoutMountInfo} from '../src/features/visual/VisualLayoutView'
import type {VisualEffectiveEntry, VisualSelectionSnapshot} from '../src/features/visual/rules'

const platforms = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']

function customLayout(root: Record<string, unknown>, surface = 'player') {
  const compiled = compileVisualLayout({schema: 1, surface, platforms, capabilities: ['visual.layout'], root})
  if (!compiled.ok) throw new Error(compiled.reason)
  return compiled.layout
}

function snapshotWithEntries(entries: VisualEffectiveEntry[]): VisualSelectionSnapshot {
  return {
    revision: 7,
    platform: 'car',
    device: 'car',
    reducedMotion: false,
    intents: {version: 1, regions: {}, devices: {}, global: {}},
    entries,
    byTarget: Object.fromEntries(entries.map(entry => [entry.target, entry])),
    conflicts: []
  }
}

function box(left: number, top: number, width: number, height: number) {
  return {left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({})}
}

async function flushAudit() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

function fullRequiredSlots(overrides: VisualHostSlots = {}): VisualHostSlots {
  return {
    back: (
      <button type="button" data-testid="slot-back" onClick={() => undefined}>
        返回
      </button>
    ),
    title: <div data-testid="slot-title">曲目</div>,
    favorite: <button type="button">喜欢</button>,
    mode: <button type="button">模式</button>,
    toolbar: <button type="button">章节</button>,
    queue: <button type="button">队列</button>,
    lyrics_toggle: <button type="button">歌词</button>,
    cover: <div>封面</div>,
    lyrics: <div>歌词</div>,
    progress: <button type="button">进度</button>,
    transport: (
      <>
        <button type="button" aria-label="上一首" />
        <button type="button" aria-label="暂停" />
        <button type="button" aria-label="下一首" />
      </>
    ),
    actions: <div>操作</div>,
    volume: null,
    ...overrides
  }
}

function completePlayerLayout() {
  return customLayout({
    type: 'column',
    children: [
      {type: 'region', id: 'player.back', accept: 'control'},
      {type: 'region', id: 'player.transport', accept: 'control', clip: true},
      {type: 'region', id: 'player.favorite', accept: 'control'},
      {type: 'region', id: 'player.lyrics_toggle', accept: 'control'},
      {type: 'region', id: 'player.queue', accept: 'control'},
      {type: 'region', id: 'player.progress', accept: 'progress'},
      {type: 'region', id: 'player.volume', accept: 'control'},
      {type: 'region', id: 'player.lyrics', accept: 'text.line'}
    ]
  })
}

function completePlayerCallbacks(calls: string[] = []) {
  return {onBack: () => calls.push('back'), onQueue: () => calls.push('queue'), onFavorite: () => calls.push('favorite'), onDisplayToggle: () => calls.push('display')}
}

function VisibilityHost({hidden, children}: {readonly hidden: boolean; readonly children: ReactNode}) {
  return (
    <div data-testid="visibility-host" style={hidden ? {display: 'none'} : undefined}>
      {children}
    </div>
  )
}

afterEach(() => {
  cleanup()
})

describe('R44 real mounted controls, local degradation and tree-outside recovery', () => {
  test('mode-only layout still exposes every required surface capability once without duplicating mounted controls', async () => {
    playerFixture.reset()
    const calls: string[] = []
    const infos: VisualLayoutMountInfo[] = []
    const layout = customLayout({type: 'column', children: [{type: 'region', id: 'player.mode', accept: 'control'}]})
    const view = render(
      <VisualLayoutView
        layout={layout}
        layoutRef="test/layouts/mode-only"
        surface="player"
        params={{}}
        callbacks={{onBack: () => calls.push('back'), onQueue: () => calls.push('queue'), onFavorite: () => calls.push('favorite'), onDisplayToggle: () => calls.push('display')}}
        previewWidth={390}
        onMountInfo={info => infos.push(info)}
      />
    )
    await waitFor(() => expect(infos.length).toBeGreaterThan(0))
    const info = infos.at(-1)
    expect(info?.requiredCapabilities).toEqual(expect.arrayContaining(['back', 'previous', 'play', 'next', 'favorite', 'lyrics', 'queue', 'seek', 'volume']))
    expect(info?.safety.shown).toBe(true)
    expect(info?.capabilities).toEqual(expect.arrayContaining(['back', 'previous', 'play', 'next', 'favorite', 'lyrics', 'queue', 'seek', 'volume']))
    expect(info?.safety.controls.map(item => item.control)).toEqual(expect.arrayContaining(['back', 'previous', 'playPause', 'next', 'favorite', 'lyrics', 'queue', 'seek', 'volume']))
    fireEvent.click(view.getByRole('button', {name: '暂停'}))
    fireEvent.click(view.getByRole('button', {name: '返回完整播放页'}))
    expect(playerFixture.calls).toEqual([['toggle']])
    expect(calls).toEqual(['back'])
    view.unmount()
  })

  test('a progress control bound into the volume region never counts as volume and safety supplies a real volume control', async () => {
    playerFixture.reset()
    const infos: VisualLayoutMountInfo[] = []
    const layout = customLayout({type: 'column', children: [{type: 'region', id: 'player.volume', accept: 'control'}]})
    const view = render(
      <VisualLayoutView
        layout={layout}
        layoutRef="test/layouts/misbound-volume"
        surface="player"
        params={{}}
        slots={{volume: <PlayerProgress />}}
        callbacks={{onBack: () => undefined, onQueue: () => undefined, onFavorite: () => undefined, onDisplayToggle: () => undefined}}
        previewWidth={390}
        onMountInfo={info => infos.push(info)}
      />
    )
    await waitFor(() => expect(infos.length).toBeGreaterThan(0))
    const info = infos.at(-1)
    expect(info?.layoutCapabilities).not.toContain('volume')
    expect(info?.safety.controls.some(item => item.control === 'volume' && item.available)).toBe(true)
    const volumeRegion = view.container.querySelector('[data-region="player.volume"]') as HTMLElement
    expect(volumeRegion.querySelector('[data-visual-control="seek"]')).not.toBeNull()
    expect(volumeRegion.querySelector('[data-visual-control="volume"]')).toBeNull()
    const misbound = volumeRegion.querySelector('input') as HTMLInputElement
    fireEvent.change(misbound, {target: {value: '50'}})
    expect(playerFixture.calls).toEqual([['seek', 50]])
    const safetyVolume = view.container.querySelector('.visual-layout-safety-controls input[aria-label="音量"]') as HTMLInputElement
    expect(safetyVolume).not.toBeNull()
    fireEvent.change(safetyVolume, {target: {value: '0.8'}})
    expect(playerFixture.calls.at(-1)).toEqual(['setVolume', 0.8])
    view.unmount()
  })

  test('clipped and disabled controls stop being effective, ResizeObserver rechecks them and cleanup releases observers', async () => {
    playerFixture.reset()
    const instances: MockResizeObserver[] = []
    class MockResizeObserver {
      readonly observed = new Set<Element>()
      disconnected = false
      constructor(readonly callback: ResizeObserverCallback) {
        instances.push(this)
      }
      observe(element: Element) {
        this.observed.add(element)
      }
      unobserve(element: Element) {
        this.observed.delete(element)
      }
      disconnect() {
        this.disconnected = true
        this.observed.clear()
      }
    }
    const previous = globalThis.ResizeObserver
    Object.defineProperty(globalThis, 'ResizeObserver', {configurable: true, writable: true, value: MockResizeObserver})
    try {
      const layout = customLayout({
        type: 'column',
        children: [
          {type: 'region', id: 'player.back', accept: 'control'},
          {type: 'region', id: 'player.favorite', accept: 'control'},
          {type: 'region', id: 'player.queue', accept: 'control'},
          {type: 'region', id: 'player.lyrics_toggle', accept: 'control'},
          {type: 'region', id: 'player.transport', accept: 'control', clip: true},
          {type: 'region', id: 'player.progress', accept: 'progress'},
          {type: 'region', id: 'player.volume', accept: 'control'}
        ]
      })
      const view = render(<VisualLayoutView layout={layout} layoutRef="test/layouts/geometry" surface="player" params={{}} callbacks={{onBack: () => undefined, onQueue: () => undefined, onFavorite: () => undefined, onDisplayToggle: () => undefined}} previewWidth={390} />)
      expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
      const region = view.container.querySelector('[data-region="player.transport"]') as HTMLElement
      const play = region.querySelector('[data-focus="visual:play"]') as HTMLElement
      expect(play).not.toBeNull()
      region.getBoundingClientRect = () => box(0, 0, 100, 40)
      play.getBoundingClientRect = () => box(200, 0, 40, 40)
      const observerInstance = instances[0]
      expect(observerInstance).toBeDefined()
      act(() => {
        observerInstance.callback([], {} as ResizeObserver)
      })
      await flushAudit()
      await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:play"]')).not.toBeNull())
      fireEvent.click(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:play"]') as HTMLElement)
      expect(playerFixture.calls).toEqual([['toggle']])

      play.getBoundingClientRect = () => box(10, 0, 40, 40)
      act(() => {
        observerInstance.callback([], {} as ResizeObserver)
      })
      await flushAudit()
      await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull())

      play.setAttribute('disabled', '')
      await flushAudit()
      await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:play"]')).not.toBeNull())
      play.removeAttribute('disabled')
      await flushAudit()
      await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull())

      view.unmount()
      expect(instances.every(instance => instance.disconnected && instance.observed.size === 0)).toBe(true)
    } finally {
      if (previous) Object.defineProperty(globalThis, 'ResizeObserver', {configurable: true, writable: true, value: previous})
      else Reflect.deleteProperty(globalThis, 'ResizeObserver')
    }
  })

  test('a region render exception degrades only that region and does not retry the same broken configuration', async () => {
    playerFixture.reset()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      let explosions = 0
      function ExplodingVolume(): never {
        explosions++
        throw new Error('volume region failed')
      }
      const layout = customLayout({
        type: 'column',
        children: [
          {type: 'region', id: 'player.title', accept: 'title'},
          {type: 'region', id: 'player.volume', accept: 'control'},
          {type: 'region', id: 'player.back', accept: 'control'},
          {type: 'region', id: 'player.transport', accept: 'control'},
          {type: 'region', id: 'player.progress', accept: 'progress'}
        ]
      })
      const props = {
        layout,
        layoutRef: 'test/layouts/throwing-region',
        surface: 'player',
        params: {},
        slots: {title: <div data-testid="unaffected-title">其他区域正常</div>, volume: <ExplodingVolume />},
        callbacks: {onBack: () => undefined, onQueue: () => undefined, onFavorite: () => undefined, onDisplayToggle: () => undefined},
        previewWidth: 390
      }
      const view = render(<VisualLayoutView {...props} />)
      expect(view.getByTestId('unaffected-title').textContent).toBe('其他区域正常')
      expect(view.container.querySelector('[data-region="player.volume"] [data-layout-fallback="region"]')).not.toBeNull()
      expect(explosions).toBeGreaterThan(0)
      const settledExplosions = explosions
      expect(view.container.querySelector('[data-region="player.back"]')).not.toBeNull()
      expect(view.container.querySelector('[data-focus="visual:play"]')).not.toBeNull()
      await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).not.toBeNull())
      expect(Array.from(view.container.querySelectorAll('input[aria-label="音量"]')).length).toBe(1)
      view.rerender(<VisualLayoutView {...props} />)
      expect(explosions).toBe(settledExplosions)
      expect(view.getByTestId('unaffected-title').textContent).toBe('其他区域正常')
      view.unmount()
    } finally {
      errorSpy.mockRestore()
    }
  })

  test('unauthorized plugin layouts and revoked widgets degrade without mounting host slots and recover built-in commands', async () => {
    playerFixture.reset()
    const calls: string[] = []
    const document = {
      schema: 1,
      surface: 'player',
      platforms,
      capabilities: ['visual.layout'],
      root: {
        type: 'column',
        children: [
          {type: 'region', id: 'player.back', accept: 'control'},
          {type: 'region', id: 'player.transport', accept: 'control'},
          {type: 'region', id: 'player.progress', accept: 'progress'}
        ]
      }
    }
    const entry: VisualEffectiveEntry = {
      target: 'layout:player',
      kind: 'plugin',
      source: 'global',
      reference: 'test.pkg/layouts/player',
      plugin: 'test.pkg',
      category: 'layouts',
      id: 'player',
      title: '插件布局',
      digest: 'digest',
      document
    }
    const compiled = compileVisualLayout(document)
    expect(compiled.ok).toBe(true)
    if (!compiled.ok) return
    const view = render(
      <VisualLayoutView
        snapshot={snapshotWithEntries([entry])}
        layout={compiled.layout}
        layoutRef="test.pkg/layouts/player"
        surface="player"
        params={{}}
        slots={{title: <div data-testid="revoked-title">不应挂载</div>, cover: <div data-testid="revoked-cover">不应挂载</div>}}
        callbacks={{onBack: () => calls.push('back'), onQueue: () => calls.push('queue'), onFavorite: () => calls.push('favorite'), onDisplayToggle: () => calls.push('display')}}
        previewWidth={390}
      />
    )
    expect(view.queryByTestId('revoked-title')).toBeNull()
    expect(view.queryByTestId('revoked-cover')).toBeNull()
    expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:recovery-restore"]')).not.toBeNull()
    fireEvent.click(view.getByRole('button', {name: '暂停'}))
    expect(playerFixture.calls).toEqual([['toggle']])
    view.unmount()

    playerFixture.reset()
    const widgetEntry: VisualEffectiveEntry = {
      target: 'region:player.volume',
      kind: 'plugin',
      source: 'global',
      reference: 'test.pkg/widgets/dial',
      plugin: 'test.pkg',
      category: 'widgets',
      id: 'dial',
      title: '转盘',
      digest: 'widget-digest',
      document: {schema: 1, surfaces: ['player'], regions: ['player.volume'], root: {type: 'column', children: []}, gestures: []}
    }
    const builtin = getVisualBuiltinLayout('player')
    expect(builtin).toBeDefined()
    const localView = render(
      <VisualLayoutView
        snapshot={snapshotWithEntries([widgetEntry])}
        layout={builtin!.document}
        layoutRef="builtin/player@1"
        layoutEntry={{target: 'layout:player', kind: 'builtin', source: 'builtin', reference: 'builtin/player@1'}}
        surface="player"
        params={{}}
        callbacks={{onBack: () => calls.push('back'), onQueue: () => calls.push('queue'), onFavorite: () => calls.push('favorite'), onDisplayToggle: () => calls.push('display')}}
        previewWidth={390}
      />
    )
    expect(localView.container.querySelector('.visual-turntable')).toBeNull()
    expect(localView.container.querySelector('[data-region="player.volume"] input[aria-label="音量"]')).not.toBeNull()
    expect(localView.container.querySelector('.visual-layout-safety-controls')).toBeNull()
    localView.unmount()
  })

  test('whole-tree parse failure falls back to the trusted built-in document and keeps restore reachable', async () => {
    playerFixture.reset()
    const calls: string[] = []
    const infos: VisualLayoutMountInfo[] = []
    const view = render(
      <VisualLayoutView
        layout={{schema: 1, surface: 'player', root: null as never}}
        layoutRef="test/layouts/broken"
        surface="player"
        params={{}}
        callbacks={{onBack: () => calls.push('back'), onQueue: () => calls.push('queue'), onFavorite: () => calls.push('favorite'), onDisplayToggle: () => calls.push('display')}}
        onRestoreBuiltin={() => calls.push('restore')}
        previewWidth={390}
        onMountInfo={info => infos.push(info)}
      />
    )
    expect(view.container.querySelector('[data-visual-layout="player"][data-layout-recovery="invalid"]')).not.toBeNull()
    expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:recovery-restore"]')).not.toBeNull()
    await waitFor(() => expect(infos.length).toBeGreaterThan(0))
    expect(infos.at(-1)?.layoutRef).toBe('builtin/player@1')
    expect(infos.at(-1)?.origin).toBe('builtin-fallback')
    expect(view.getAllByRole('button', {name: '暂停'})).toHaveLength(1)
    fireEvent.click(view.getByRole('button', {name: '恢复内置'}))
    expect(calls).toEqual(['restore'])
    view.unmount()
  })

  test('fatal whole-tree recovery renders play, back and restore outside the layout tree exactly once', () => {
    playerFixture.reset()
    const calls: string[] = []
    const view = render(
      <VisualLayoutView
        layout={{schema: 1, surface: 'unknown-surface', root: null as never}}
        layoutRef="test/layouts/fatal"
        surface="unknown-surface"
        params={{}}
        callbacks={{onBack: () => calls.push('back'), onQueue: () => calls.push('queue'), onFavorite: () => calls.push('favorite'), onDisplayToggle: () => calls.push('display')}}
        onRestoreBuiltin={() => calls.push('restore')}
      />
    )
    expect(view.container.querySelector('[data-layout-recovery="fatal"]')).not.toBeNull()
    expect(view.getAllByRole('button', {name: '暂停'})).toHaveLength(1)
    expect(view.getAllByRole('button', {name: '返回'})).toHaveLength(1)
    expect(view.getAllByRole('button', {name: '恢复内置'})).toHaveLength(1)
    fireEvent.click(view.getByRole('button', {name: '暂停'}))
    fireEvent.click(view.getByRole('button', {name: '返回'}))
    fireEvent.click(view.getByRole('button', {name: '恢复内置'}))
    expect(playerFixture.calls).toEqual([['toggle']])
    expect(calls).toEqual(['back', 'restore'])
    view.unmount()
  })

  test('normal built-in layouts show no duplicate safety or recovery controls and preview recovery stays local', async () => {
    playerFixture.reset()
    const infos: VisualLayoutMountInfo[] = []
    const view = render(<VisualSurfaceLayout surface="player" callbacks={{onBack: () => undefined, onQueue: () => undefined, onFavorite: () => undefined, onDisplayToggle: () => undefined}} previewWidth={390} onMountInfo={info => infos.push(info)} />)
    await waitFor(() => expect(infos.length).toBeGreaterThan(0))
    expect(infos.at(-1)?.safety.shown).toBe(false)
    expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
    expect(view.container.querySelector('[data-layout-recovery]')).toBeNull()
    expect(view.getAllByRole('button', {name: '暂停'})).toHaveLength(1)
    expect(view.getAllByRole('button', {name: '返回完整播放页'})).toHaveLength(1)
    expect(Array.from(view.container.querySelectorAll('input[aria-label="播放进度"]')).length).toBe(1)
    expect(Array.from(view.container.querySelectorAll('input[aria-label="音量"]')).length).toBe(1)
    view.unmount()

    playerFixture.reset()
    const callsBefore = playerFixture.calls.length
    const preview = render(<VisualLayoutView layout={{schema: 1, surface: 'unknown-surface', root: null as never}} layoutRef="test/layouts/preview-broken" surface="unknown-surface" params={{}} preview callbacks={{onBack: () => undefined, onQueue: () => undefined, onFavorite: () => undefined}} />)
    expect(preview.container.querySelector('[data-layout-recovery="fatal"]')).not.toBeNull()
    expect(preview.queryByRole('button', {name: '恢复内置'})).toBeNull()
    fireEvent.click(preview.getByRole('button', {name: '暂停'}))
    expect(playerFixture.calls.length).toBe(callsBefore)
    preview.unmount()
  })

  test('large-screen built-in omits the platform-not-required volume capability while keeping its controls effective', async () => {
    playerFixture.reset()
    const infos: VisualLayoutMountInfo[] = []
    const view = render(<VisualSurfaceLayout surface="large-screen" slots={fullRequiredSlots()} callbacks={{onBack: () => undefined, onQueue: () => undefined, onFavorite: () => undefined, onDisplayToggle: () => undefined}} previewWidth={1280} onMountInfo={info => infos.push(info)} />)
    await waitFor(() => expect(infos.length).toBeGreaterThan(0))
    const info = infos.at(-1)
    expect(info?.capabilities).toEqual(expect.arrayContaining(['back', 'previous', 'play', 'next', 'favorite', 'lyrics', 'queue', 'seek']))
    expect(info?.capabilities).not.toContain('volume')
    expect(info?.requiredCapabilities).not.toContain('volume')
    expect(info?.safety.shown).toBe(false)
    expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
    expect(Array.from(view.container.querySelectorAll('input[aria-label="音量"]')).length).toBe(0)
    expect(view.getAllByRole('button', {name: '暂停'})).toHaveLength(1)
    view.unmount()
  })

  test('large-screen dock and shell use the unified resolver instead of the old parallel control path', async () => {
    const shell = await readFile('src/large-screen/LargeScreenApp.tsx', 'utf8')
    const player = await readFile('src/large-screen/Player.tsx', 'utf8')
    expect(shell).toContain('<LargeDock')
    expect(shell).not.toContain('<LargeControls')
    expect(shell).not.toContain('large-dock-song')
    expect(shell).not.toContain('large-dock-actions')
    expect(player).toContain("resolveVisualSurfaceLayout(visualSelection, visualComposition, 'large-screen-dock')")
    expect(player).toContain('builtin-large-dock-layout')
    expect(player).toContain('large-screen-dock')
    expect(getVisualBuiltinLayout('large-screen-dock')?.regions.map(region => region.id)).toEqual(expect.arrayContaining(['player.title', 'player.transport', 'player.actions', 'player.queue']))
  })

  test('high-frequency lyric, progress and unrelated updates do not traverse or measure the layout', async () => {
    playerFixture.reset()
    const layout = completePlayerLayout()
    const callbacks = completePlayerCallbacks()
    const params = {}
    const lyrics = (
      <div data-testid="lyrics-probe">
        <p className="lyric-line active">
          <span className="lyric-word" style={{'--word-progress': '0%'} as CSSProperties}>
            逐
          </span>
          <span className="lyric-word" style={{'--word-lift': '0px'} as CSSProperties}>
            字
          </span>
        </p>
      </div>
    )
    const view = render(<VisualLayoutView layout={layout} layoutRef="test/layouts/steady" surface="player" params={params} lyrics={lyrics} callbacks={callbacks} previewWidth={390} />)
    await flushAudit()
    await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull())
    const progressInput = view.container.querySelector('input[aria-label="播放进度"]') as HTMLInputElement
    const lyricLine = view.container.querySelector('.lyric-line') as HTMLElement
    const lyricWords = Array.from(view.container.querySelectorAll('.lyric-word')) as HTMLElement[]
    expect(progressInput).not.toBeNull()
    expect(lyricLine).not.toBeNull()
    expect(lyricWords.length).toBe(2)
    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect')
    const querySpy = vi.spyOn(Element.prototype, 'querySelectorAll')
    try {
      rectSpy.mockClear()
      querySpy.mockClear()
      for (let index = 0; index < 60; index++) {
        progressInput.style.setProperty('--range-fill', `${(index % 100) + 0.5}%`)
        lyricLine.className = index % 2 === 0 ? 'lyric-line active' : 'lyric-line past'
        lyricLine.style.setProperty('--lyric-opacity', String(0.4 + (index % 5) * 0.1))
        for (const word of lyricWords) {
          word.style.setProperty('--word-progress', `${(index % 100) + 0.5}%`)
          word.style.setProperty('--word-lift', `${(index % 7) - 3}px`)
          word.style.setProperty('--word-glow', String((index % 10) / 10))
          word.textContent = `逐${index % 10}`
        }
      }
      await flushAudit()
      expect(rectSpy).not.toHaveBeenCalled()
      expect(querySpy).not.toHaveBeenCalled()

      act(() => {
        for (let index = 0; index < 20; index++) playerFixture.replace({progressSeconds: 30 + index})
      })
      await flushAudit()
      expect(progressInput.style.getPropertyValue('--range-fill')).not.toBe('')
      expect(rectSpy).not.toHaveBeenCalled()
      expect(querySpy).not.toHaveBeenCalled()

      view.rerender(<VisualLayoutView layout={layout} layoutRef="test/layouts/steady" surface="player" params={params} lyrics={lyrics} callbacks={callbacks} previewWidth={390} />)
      await flushAudit()
      expect(rectSpy).not.toHaveBeenCalled()
      expect(querySpy).not.toHaveBeenCalled()
    } finally {
      rectSpy.mockRestore()
      querySpy.mockRestore()
    }
    view.unmount()
  })

  test('control replacement is re-audited and the replacement node keeps being observed', async () => {
    playerFixture.reset()
    const layout = completePlayerLayout()
    const callbacks = completePlayerCallbacks()
    const params = {}
    const props = {layout, layoutRef: 'test/layouts/replace', surface: 'player', params, callbacks, previewWidth: 390}
    const favoriteSlot = (key: string, binding: string) => (
      <button key={key} type="button" data-focus="visual:favorite" data-visual-control={binding} data-visual-binding={binding} aria-label="喜欢当前歌曲">
        喜欢
      </button>
    )
    const view = render(<VisualLayoutView {...props} slots={{favorite: favoriteSlot('slot-a', 'favorite')}} />)
    await flushAudit()
    await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull())
    const region = view.container.querySelector('[data-region="player.favorite"]') as HTMLElement
    expect(region.querySelector('[data-visual-control="favorite"]')).not.toBeNull()

    view.rerender(<VisualLayoutView {...props} slots={{favorite: favoriteSlot('slot-b', 'queue')}} />)
    await flushAudit()
    await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:favorite"]')).not.toBeNull())

    view.rerender(<VisualLayoutView {...props} slots={{favorite: favoriteSlot('slot-c', 'favorite')}} />)
    await flushAudit()
    await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull())
    const replacement = view.container.querySelector('[data-region="player.favorite"] [data-visual-control="favorite"]') as HTMLElement
    expect(replacement).not.toBeNull()
    replacement.setAttribute('disabled', '')
    await flushAudit()
    await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:favorite"]')).not.toBeNull())
    replacement.removeAttribute('disabled')
    await flushAudit()
    await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull())
    view.unmount()
  })

  test('ancestor scroll and clipping invalidate only when they affect mounted controls', async () => {
    playerFixture.reset()
    const layout = completePlayerLayout()
    const callbacks = completePlayerCallbacks()
    const view = render(<VisualLayoutView layout={layout} layoutRef="test/layouts/scroll-clip" surface="player" params={{}} callbacks={callbacks} previewWidth={390} />)
    await flushAudit()
    await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull())
    const region = view.container.querySelector('[data-region="player.transport"]') as HTMLElement
    const play = region.querySelector('[data-focus="visual:play"]') as HTMLElement
    const lyricsRegion = view.container.querySelector('[data-region="player.lyrics"]') as HTMLElement
    region.getBoundingClientRect = () => box(0, 0, 100, 40)
    play.getBoundingClientRect = () => box(10, 0, 40, 40)
    const querySpy = vi.spyOn(Element.prototype, 'querySelectorAll')
    try {
      querySpy.mockClear()
      act(() => {
        lyricsRegion.dispatchEvent(new Event('scroll'))
      })
      await flushAudit()
      expect(querySpy).not.toHaveBeenCalled()
      expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()

      play.getBoundingClientRect = () => box(200, 0, 40, 40)
      act(() => {
        view.container.dispatchEvent(new Event('scroll'))
      })
      await flushAudit()
      await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:play"]')).not.toBeNull())

      play.getBoundingClientRect = () => box(10, 0, 40, 40)
      region.dispatchEvent(new Event('scroll'))
      await flushAudit()
      await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull())
    } finally {
      querySpy.mockRestore()
    }
    view.unmount()
  })

  test('unmount disconnects all observers and removes scroll listeners', async () => {
    playerFixture.reset()
    const mutationInstances: {observed: Set<Element>; disconnected: boolean}[] = []
    class MockMutationObserver {
      readonly observed = new Set<Element>()
      disconnected = false
      constructor(readonly callback: MutationCallback) {
        mutationInstances.push(this)
      }
      observe(target: Element) {
        this.observed.add(target)
      }
      disconnect() {
        this.disconnected = true
        this.observed.clear()
      }
    }
    const resizeInstances: {observed: Set<Element>; disconnected: boolean}[] = []
    class MockResizeObserver {
      readonly observed = new Set<Element>()
      disconnected = false
      constructor(readonly callback: ResizeObserverCallback) {
        resizeInstances.push(this)
      }
      observe(element: Element) {
        this.observed.add(element)
      }
      unobserve(element: Element) {
        this.observed.delete(element)
      }
      disconnect() {
        this.disconnected = true
        this.observed.clear()
      }
    }
    const previousMutation = globalThis.MutationObserver
    const previousResize = globalThis.ResizeObserver
    const scrollListeners = new Map<EventTarget, EventListenerOrEventListenerObject[]>()
    const originalAdd = EventTarget.prototype.addEventListener
    const originalRemove = EventTarget.prototype.removeEventListener
    const addSpy = vi.spyOn(EventTarget.prototype, 'addEventListener').mockImplementation(function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
      if (type === 'scroll' && listener) {
        const listeners = scrollListeners.get(this) ?? []
        listeners.push(listener)
        scrollListeners.set(this, listeners)
      }
      return originalAdd.call(this, type, listener, options)
    })
    const removeSpy = vi.spyOn(EventTarget.prototype, 'removeEventListener').mockImplementation(function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) {
      if (type === 'scroll' && listener) {
        const listeners = scrollListeners.get(this)
        const index = listeners?.indexOf(listener) ?? -1
        if (index >= 0) listeners?.splice(index, 1)
      }
      return originalRemove.call(this, type, listener, options)
    })
    try {
      Object.defineProperty(globalThis, 'MutationObserver', {configurable: true, writable: true, value: MockMutationObserver})
      Object.defineProperty(globalThis, 'ResizeObserver', {configurable: true, writable: true, value: MockResizeObserver})
      const view = render(<VisualLayoutView layout={completePlayerLayout()} layoutRef="test/layouts/unmount" surface="player" params={{}} callbacks={completePlayerCallbacks()} previewWidth={390} />)
      await flushAudit()
      expect(mutationInstances.length).toBeGreaterThan(0)
      expect(resizeInstances.length).toBeGreaterThan(0)
      const container = view.container
      expect([...scrollListeners.entries()].some(([target, listeners]) => target !== container && listeners.length > 0)).toBe(true)
      view.unmount()
      expect(mutationInstances.every(instance => instance.disconnected && instance.observed.size === 0)).toBe(true)
      expect(resizeInstances.every(instance => instance.disconnected && instance.observed.size === 0)).toBe(true)
      expect(
        [...scrollListeners.entries()]
          .filter(([target, listeners]) => listeners.length > (target === container ? 1 : 0))
          .map(([target, listeners]) => [target === window ? 'window' : target === document ? 'document' : `${(target as Element).tagName}:${(target as Element).className}:${(target as Element).getAttribute('data-region') ?? ''}:${(target as Element).getAttribute('data-mount-key') ?? ''}`, listeners.length])
      ).toEqual([])
    } finally {
      addSpy.mockRestore()
      removeSpy.mockRestore()
      if (previousMutation) Object.defineProperty(globalThis, 'MutationObserver', {configurable: true, writable: true, value: previousMutation})
      else Reflect.deleteProperty(globalThis, 'MutationObserver')
      if (previousResize) Object.defineProperty(globalThis, 'ResizeObserver', {configurable: true, writable: true, value: previousResize})
      else Reflect.deleteProperty(globalThis, 'ResizeObserver')
    }
  })

  test('initially hidden built-in and external layouts do not duplicate safety controls when revealed', async () => {
    const callbacks = completePlayerCallbacks()
    const layout = completePlayerLayout()
    for (const surface of ['builtin', 'external'] as const) {
      playerFixture.reset()
      const content = surface === 'builtin' ? <VisualSurfaceLayout surface="player" callbacks={callbacks} previewWidth={390} /> : <VisualLayoutView layout={layout} layoutRef="test/layouts/reveal" surface="player" params={{}} callbacks={callbacks} previewWidth={390} />
      const view = render(<VisibilityHost hidden>{content}</VisibilityHost>)
      await flushAudit()
      await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).not.toBeNull())
      view.rerender(<VisibilityHost hidden={false}>{content}</VisibilityHost>)
      await flushAudit()
      await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull())
      expect(view.container.querySelector('[data-layout-recovery]')).toBeNull()
      expect(view.getAllByRole('button', {name: '暂停'})).toHaveLength(1)
      expect(view.getAllByRole('button', {name: '返回完整播放页'})).toHaveLength(1)
      expect(Array.from(view.container.querySelectorAll('input[aria-label="播放进度"]')).length).toBe(1)
      expect(Array.from(view.container.querySelectorAll('input[aria-label="音量"]')).length).toBe(1)
      view.unmount()
    }
  })

  test('inactive covered player bar stays mounted without a safety rail or recovery entry', async () => {
    playerFixture.reset()
    const calls: string[] = []
    const callbacks = completePlayerCallbacks(calls)
    const Dock = ({inactive}: {readonly inactive: boolean}) => (
      <footer className="player-dock" data-testid="player-dock" inert={inactive}>
        <VisualSurfaceLayout surface="player-bar" inactive={inactive} callbacks={callbacks} previewWidth={390} />
      </footer>
    )
    const view = render(<Dock inactive />)
    await flushAudit()
    expect(view.container.querySelector('[data-testid="player-dock"]')?.hasAttribute('inert')).toBe(true)
    expect(view.container.querySelector('.visual-layout-surface[data-visual-layout="player-bar"]')).not.toBeNull()
    expect(view.container.querySelector('[data-visual-control="queue"]')).not.toBeNull()
    expect(view.container.querySelector('.visual-layout-safety')).toBeNull()
    expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
    expect(view.container.querySelector('[data-layout-recovery]')).toBeNull()

    view.rerender(<Dock inactive={false} />)
    await flushAudit()
    expect(view.container.querySelector('[data-testid="player-dock"]')?.hasAttribute('inert')).toBe(false)
    expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
    expect(view.container.querySelector('.visual-layout-safety')?.children.length).toBe(0)
    const queue = view.container.querySelector('[data-visual-control="queue"]') as HTMLElement
    fireEvent.click(queue)
    expect(calls).toEqual(['queue'])
    view.unmount()

    const fatalProps = {layout: {schema: 1 as const, surface: 'unknown-surface', root: null as never}, layoutRef: 'test/layouts/hidden-fatal', surface: 'unknown-surface', params: {}, callbacks: completePlayerCallbacks(), previewWidth: 390}
    const fatal = render(<VisualLayoutView {...fatalProps} inactive />)
    await flushAudit()
    expect(fatal.container.querySelector('[data-layout-recovery]')).toBeNull()
    fatal.rerender(<VisualLayoutView {...fatalProps} inactive={false} />)
    await flushAudit()
    expect(fatal.container.querySelector('[data-layout-recovery="fatal"]')).not.toBeNull()
    fatal.unmount()
  })

  test('simultaneous built-in cover and lyrics display keeps the invalid lyrics switch out of safety requirements', async () => {
    const layoutCallbacks = {onBack: () => undefined, onQueue: () => undefined, onFavorite: () => undefined}
    const slots = {
      cover: <div data-testid="simultaneous-cover">封面</div>,
      lyrics: <div data-testid="simultaneous-lyrics">歌词</div>,
      lyrics_toggle: null
    }
    const derived = compileVisualLayout({
      schema: 1,
      surface: 'player',
      base: 'builtin/player@1',
      adjustments: [{op: 'replace', region: 'player.mode', node: {type: 'component', ref: 'host/controls/mode'}}],
      capabilities: ['visual.layout']
    })
    expect(derived.ok).toBe(true)
    if (!derived.ok) return
    for (const variant of ['builtin-player', 'derived-player', 'builtin-compact'] as const) {
      playerFixture.reset()
      const infos: VisualLayoutMountInfo[] = []
      const onMountInfo = (info: VisualLayoutMountInfo) => infos.push(info)
      const mount = () => {
        if (variant === 'builtin-player') return render(<VisualSurfaceLayout surface="player" slots={slots} callbacks={layoutCallbacks} previewWidth={1280} onMountInfo={onMountInfo} />)
        if (variant === 'derived-player') return render(<VisualLayoutView layout={derived.layout} layoutRef="test.derived/layouts/player" surface="player" params={{}} slots={slots} callbacks={layoutCallbacks} previewWidth={1280} onMountInfo={onMountInfo} />)
        return render(<VisualSurfaceLayout surface="compact-player" slots={slots} callbacks={layoutCallbacks} previewWidth={390} onMountInfo={onMountInfo} />)
      }
      const view = mount()
      await flushAudit()
      await waitFor(() => expect(infos.length).toBeGreaterThan(0))
      const info = infos.at(-1)
      expect(view.getByTestId('simultaneous-cover')).toBeTruthy()
      expect(view.getByTestId('simultaneous-lyrics')).toBeTruthy()
      expect(info?.requiredCapabilities).not.toContain('lyrics')
      expect(info?.capabilities).not.toContain('lyrics')
      expect(info?.safety.shown).toBe(false)
      expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
      expect(view.container.querySelector('[data-focus="visual:lyrics-toggle"]')).toBeNull()
      expect(view.queryByRole('button', {name: '切换歌词与封面'})).toBeNull()
      view.unmount()
    }
  })

  test('external lyrics-only layouts still receive a working lyrics switch in the safety fill', async () => {
    playerFixture.reset()
    const infos: VisualLayoutMountInfo[] = []
    const layout = customLayout({type: 'column', children: [{type: 'region', id: 'player.lyrics', accept: 'text.line'}]})
    const view = render(
      <VisualLayoutView layout={layout} layoutRef="test/layouts/lyrics-only" surface="player" params={{}} lyrics={<div data-testid="external-lyrics">歌词</div>} callbacks={{onBack: () => undefined, onQueue: () => undefined, onFavorite: () => undefined}} previewWidth={1280} onMountInfo={info => infos.push(info)} />
    )
    await waitFor(() => expect(infos.length).toBeGreaterThan(0))
    const info = infos.at(-1)
    expect(info?.requiredCapabilities).toContain('lyrics')
    expect(info?.safety.controls.map(item => item.control)).toContain('lyrics')
    const safetyToggle = view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:lyrics-toggle"]') as HTMLElement
    expect(safetyToggle).not.toBeNull()
    fireEvent.click(safetyToggle)
    expect(view.container.querySelector('.visual-cover-display')).not.toBeNull()
    expect(view.queryByTestId('external-lyrics')).toBeNull()
    view.unmount()
  })

  test('a layout that declares a required lyrics switch keeps the safety fill when the switch is not provided', async () => {
    playerFixture.reset()
    const infos: VisualLayoutMountInfo[] = []
    const layout = customLayout({
      type: 'column',
      children: [
        {type: 'region', id: 'player.cover', accept: 'artwork'},
        {type: 'region', id: 'player.lyrics', accept: 'text.line'},
        {type: 'region', id: 'player.lyrics_toggle', accept: 'control'}
      ]
    })
    const view = render(
      <VisualLayoutView
        layout={layout}
        layoutRef="test/layouts/required-switch"
        surface="player"
        params={{}}
        slots={{cover: <div>封面</div>, lyrics: <div>歌词</div>, lyrics_toggle: null}}
        callbacks={{onBack: () => undefined, onQueue: () => undefined, onFavorite: () => undefined}}
        previewWidth={1280}
        onMountInfo={info => infos.push(info)}
      />
    )
    await waitFor(() => expect(infos.length).toBeGreaterThan(0))
    const info = infos.at(-1)
    expect(info?.requiredCapabilities).toContain('lyrics')
    expect(info?.layoutCapabilities).not.toContain('lyrics')
    expect(info?.safety.controls.map(item => item.control)).toContain('lyrics')
    expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:lyrics-toggle"]')).not.toBeNull()
    view.unmount()
  })

  test('switching from a cover-toggled external layout to simultaneous cover and lyrics restores lyrics while preserving external toggle behavior', async () => {
    playerFixture.reset()
    const callbacks = {onBack: () => undefined, onQueue: () => undefined, onFavorite: () => undefined}
    const externalLayout = customLayout({
      type: 'column',
      children: [
        {type: 'region', id: 'player.back', accept: 'control'},
        {type: 'region', id: 'player.transport', accept: 'control'},
        {type: 'region', id: 'player.favorite', accept: 'control'},
        {type: 'region', id: 'player.lyrics', accept: 'text.line'},
        {type: 'region', id: 'player.lyrics_toggle', accept: 'control'},
        {type: 'region', id: 'player.queue', accept: 'control'},
        {type: 'region', id: 'player.progress', accept: 'progress'},
        {type: 'region', id: 'player.volume', accept: 'control'}
      ]
    })
    const builtinPlayer = getVisualBuiltinLayout('player')
    expect(builtinPlayer).toBeDefined()
    const view = render(<VisualLayoutView layout={externalLayout} layoutRef="test/layouts/cover-toggle" surface="player" params={{}} lyrics={<div data-testid="external-lyrics">外部歌词</div>} callbacks={callbacks} previewWidth={1280} />)
    expect(view.getByTestId('external-lyrics')).toBeTruthy()
    const toggle = view.getByRole('button', {name: '切换歌词与封面'})
    fireEvent.click(toggle)
    expect(view.container.querySelector('.visual-cover-display')).not.toBeNull()
    expect(view.queryByTestId('external-lyrics')).toBeNull()

    view.rerender(<VisualLayoutView layout={externalLayout} layoutRef="test/layouts/cover-toggle" surface="player" params={{}} lyrics={<div data-testid="external-lyrics">外部歌词</div>} callbacks={{onBack: () => undefined, onQueue: () => undefined, onFavorite: () => undefined}} previewWidth={1280} />)
    expect(view.container.querySelector('.visual-cover-display')).not.toBeNull()
    fireEvent.click(view.getByRole('button', {name: '切换歌词与封面'}))
    expect(view.getByTestId('external-lyrics')).toBeTruthy()
    expect(view.container.querySelector('.visual-cover-display')).toBeNull()
    fireEvent.click(view.getByRole('button', {name: '切换歌词与封面'}))
    expect(view.container.querySelector('.visual-cover-display')).not.toBeNull()

    view.rerender(<VisualLayoutView layout={builtinPlayer!.document} layoutRef="builtin/player@1" surface="player" params={{}} slots={{cover: <div data-testid="builtin-cover">封面</div>, lyrics: <div data-testid="builtin-lyrics">内置歌词</div>, lyrics_toggle: null}} callbacks={callbacks} previewWidth={1280} />)
    expect(view.getByTestId('builtin-cover')).toBeTruthy()
    expect(view.getByTestId('builtin-lyrics')).toBeTruthy()
    expect(view.container.querySelector('.visual-cover-display')).toBeNull()
    expect(view.queryByRole('button', {name: '切换歌词与封面'})).toBeNull()
    view.unmount()
  })

  test('a simultaneous no-toggle layout ignores a stale cover state when only the active layout tree changes', async () => {
    playerFixture.reset()
    const callbacks = {onBack: () => undefined, onQueue: () => undefined, onFavorite: () => undefined}
    const layoutRef = 'test/layouts/mutable-cover'
    const coverToggleLayout = customLayout({
      type: 'column',
      children: [
        {type: 'region', id: 'player.back', accept: 'control'},
        {type: 'region', id: 'player.transport', accept: 'control'},
        {type: 'region', id: 'player.favorite', accept: 'control'},
        {type: 'region', id: 'player.lyrics', accept: 'text.line'},
        {type: 'region', id: 'player.lyrics_toggle', accept: 'control'},
        {type: 'region', id: 'player.queue', accept: 'control'},
        {type: 'region', id: 'player.progress', accept: 'progress'},
        {type: 'region', id: 'player.volume', accept: 'control'}
      ]
    })
    const simultaneousLayout = customLayout({
      type: 'column',
      children: [
        {type: 'region', id: 'player.cover', accept: 'artwork'},
        {type: 'region', id: 'player.lyrics', accept: 'text.line'}
      ]
    })
    const view = render(<VisualLayoutView layout={coverToggleLayout} layoutRef={layoutRef} surface="player" params={{}} lyrics={<div data-testid="external-lyrics">外部歌词</div>} callbacks={callbacks} previewWidth={1280} />)
    fireEvent.click(view.getByRole('button', {name: '切换歌词与封面'}))
    expect(view.container.querySelector('.visual-cover-display')).not.toBeNull()
    view.rerender(<VisualLayoutView layout={simultaneousLayout} layoutRef={layoutRef} surface="player" params={{}} slots={{cover: <div data-testid="simultaneous-cover">封面</div>, lyrics: <div data-testid="simultaneous-lyrics">歌词</div>, lyrics_toggle: null}} callbacks={callbacks} previewWidth={1280} />)
    expect(view.getByTestId('simultaneous-cover')).toBeTruthy()
    expect(view.getByTestId('simultaneous-lyrics')).toBeTruthy()
    expect(view.container.querySelector('.visual-cover-display')).toBeNull()
    view.unmount()
  })

  test('App marks a hidden or covered resident player bar inert and inactive', async () => {
    const app = await readFile('src/app/App.tsx', 'utf8')
    expect(app).toContain('const barInactive = miniMode || browseInert || (queueSheet && queueOpen)')
    const dockStart = app.indexOf('className="player-dock"')
    const dockEnd = app.indexOf('</footer>', dockStart)
    expect(dockStart).toBeGreaterThanOrEqual(0)
    expect(dockEnd).toBeGreaterThan(dockStart)
    const dock = app.slice(dockStart, dockEnd)
    expect(dock).toContain('inert={barInactive}')
    expect(dock).toContain('inactive={barInactive}')
  })
})
