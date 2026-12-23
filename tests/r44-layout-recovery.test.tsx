// @vitest-environment jsdom
import {readFile} from 'node:fs/promises'
import {useRef, useSyncExternalStore, type CSSProperties, type ReactNode} from 'react'
import {act, cleanup, fireEvent, render, waitFor} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'
import {lockDialogBackground} from '../src/shared/overlayStack'
import {useModalFocus} from '../src/shared/useModalFocus'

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
const {
  clearVisualComposition,
  clearVisualLayoutOverride,
  getVisualComposition,
  getVisualIntents,
  getVisualSelection,
  installVisualComposition,
  installVisualHost,
  refreshVisualExtensions,
  restoreVisualBuiltinPreference,
  setVisualComposition,
  setVisualPreference,
  subscribeVisualComposition,
  subscribeVisualSelection,
  VISUAL_STATE_STORAGE_KEY,
  whenVisualSelectionSettled
} = await import('../src/features/visual/index')
const {resolveVisualSurfaceLayout} = await import('../src/features/visual/layoutSurface')
const {advanceAccountEpoch} = await import('../src/services/accountScope')
import type {VisualHostSlots, VisualLayoutMountInfo} from '../src/features/visual/VisualLayoutView'
import type {VisualDocumentLoader} from '../src/features/visual/host'
import type {VisualEffectiveEntry, VisualExtension, VisualSelectionSnapshot} from '../src/features/visual/rules'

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

function HostModalDialog({open}: {readonly open: boolean}) {
  const dialog = useRef<HTMLDivElement>(null)
  useModalFocus(dialog, open)
  if (!open) return null
  return (
    <div ref={dialog} role="dialog" aria-modal="true" aria-label="测试对话框">
      <button type="button">关闭测试对话框</button>
    </div>
  )
}

function VisibilityHost({hidden, children}: {readonly hidden: boolean; readonly children: ReactNode}) {
  return (
    <div data-testid="visibility-host" style={hidden ? {display: 'none'} : undefined}>
      {children}
    </div>
  )
}

const LEGACY_INTENTS_STORAGE_KEY = 'bilimusic.visual.intents.v1'
const RESTORE_STORAGE_KEY = VISUAL_STATE_STORAGE_KEY

function restoreMemoryStorage() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, String(value))
    },
    removeItem: (key: string) => {
      values.delete(key)
    }
  }
}

function expectUniqueClickablePlayback(view: ReturnType<typeof render>) {
  expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
  expect(view.getAllByRole('button', {name: '暂停'})).toHaveLength(1)
  const playback = view.getByRole('button', {name: '暂停'})
  expect(playback.getAttribute('data-visual-control')).toBe('playPause')
  expect(Boolean(playback.getAttribute('data-visual-mount'))).toBe(true)
  fireEvent.click(playback)
  expect(playerFixture.calls).toEqual([['toggle']])
}

function restorePlugin() {
  const layoutDocument = {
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
  const presetDocument = {
    schema: 1,
    platforms,
    capabilities: ['visual.presets'],
    layout: 'test.pkg/layouts/player'
  }
  const documents = new Map<string, unknown>([
    ['test.pkg/layouts/player', layoutDocument],
    ['test.pkg/presets/fault', presetDocument]
  ])
  const manifest: VisualExtension['manifest'] = {
    id: 'test.pkg',
    version: '1.0.0',
    hostApiVersion: 2,
    platforms,
    permissions: [{name: 'player.control'}],
    dependencies: [],
    contributes: {
      layouts: [{id: 'player', title: '测试布局', entry: 'layouts/player.json'}],
      presets: [{id: 'fault', title: '测试预设', entry: 'presets/fault.json'}]
    }
  }
  const loadDocument: VisualDocumentLoader = async request => {
    const document = documents.get(`${request.pluginId}/${request.category}/${request.id}`)
    if (!document) throw Object.assign(new Error('not found'), {code: 'not_found'})
    return {digest: request.digest, document: structuredClone(document)}
  }
  return {extension: {manifest, grants: [{name: 'player.control'}], digest: 'test-pkg-digest-1'} satisfies VisualExtension, loadDocument}
}

async function mountRestoreHost(storage: ReturnType<typeof restoreMemoryStorage>, loadDocument?: VisualDocumentLoader) {
  const plugin = restorePlugin()
  const stop = installVisualHost({storage, loadDocument: loadDocument ?? plugin.loadDocument})
  await refreshVisualExtensions([plugin.extension], {platform: 'macos', device: 'desktop'})
  await whenVisualSelectionSettled()
  return {...plugin, storage, stop}
}

function RestorableSurface() {
  const snapshot = useSyncExternalStore(subscribeVisualSelection, getVisualSelection, getVisualSelection)
  const composition = useSyncExternalStore(subscribeVisualComposition, getVisualComposition, getVisualComposition)
  const resolved = resolveVisualSurfaceLayout(snapshot, composition, ['layout:player'], 'player')
  if (!resolved) return <div data-testid="restore-no-layout" />
  const pluginFailed = resolved.entry.kind === 'plugin'
  return (
    <VisualLayoutView
      snapshot={resolved.snapshot ?? snapshot}
      layout={pluginFailed ? {schema: 1 as const, surface: 'player', root: null as never} : resolved.layout}
      layoutRef={resolved.layoutRef}
      layoutEntry={resolved.entry}
      origin={resolved.origin}
      surface={resolved.surface}
      params={resolved.params}
      override={resolved.override}
      callbacks={{onBack: () => undefined, onQueue: () => undefined, onFavorite: () => undefined, onDisplayToggle: () => undefined}}
      previewWidth={390}
    />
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
    expect(view.container.querySelector('[data-region="player.volume"]')).toBeNull()
    expect(view.container.querySelectorAll('input[aria-label="音量"]')).toHaveLength(0)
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
    expect(localView.container.querySelector('[data-region="player.volume"]')).toBeNull()
    expect(localView.queryAllByRole('slider', {name: '音量'})).toHaveLength(0)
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
    expect(view.container.querySelector('[data-region="player.volume"]')).toBeNull()
    expect(view.queryAllByRole('slider', {name: '音量'})).toHaveLength(0)
    expect(view.container.querySelector('.visual-layout-safety-controls input[aria-label="音量"]')).toBeNull()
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

  test('the real restore action masks a faulty device layout with an explicit device builtin preference and survives reload', async () => {
    playerFixture.reset()
    const storage = restoreMemoryStorage()
    const host = await mountRestoreHost(storage)
    try {
      await setVisualPreference({scope: 'device', device: 'desktop', target: 'layout:player', choice: 'test.pkg/layouts/player'})
      await setVisualPreference({scope: 'global', target: 'region:player.volume', choice: 'off'})
      await setVisualPreference({scope: 'device', device: 'tablet', target: 'region:player.volume', choice: 'builtin'})
      expect(getVisualSelection().byTarget['layout:player']).toMatchObject({kind: 'plugin', source: 'device'})
      const view = render(<RestorableSurface />)
      expect(view.container.querySelector('[data-layout-recovery="invalid"]')).not.toBeNull()
      fireEvent.click(view.getByRole('button', {name: '恢复内置'}))
      await waitFor(() => expect(getVisualSelection().byTarget['layout:player']).toMatchObject({kind: 'builtin', source: 'device'}))
      expect(getVisualSelection().byTarget['layout:player'].builtin?.reference).toBe('builtin/player@1')
      expect(getVisualIntents().devices.desktop?.['layout:player']).toEqual({kind: 'builtin'})
      expect(getVisualIntents().global['region:player.volume']).toEqual({kind: 'off'})
      expect(getVisualIntents().devices.tablet?.['region:player.volume']).toEqual({kind: 'builtin'})
      await waitFor(() => expect(view.container.querySelector('[data-layout-recovery]')).toBeNull())
      expectUniqueClickablePlayback(view)
      const raw = storage.getItem(RESTORE_STORAGE_KEY)
      expect(raw).toBeTruthy()
      const persisted = JSON.parse(raw ?? '{}') as {version?: number; intents?: {devices?: Record<string, Record<string, unknown>>; global?: Record<string, unknown>}}
      expect(persisted.version).toBe(2)
      expect(persisted.intents?.devices?.desktop?.['layout:player']).toEqual({kind: 'builtin'})
      expect(persisted.intents?.devices?.tablet?.['region:player.volume']).toEqual({kind: 'builtin'})
      expect(persisted.intents?.global?.['region:player.volume']).toEqual({kind: 'off'})
      view.unmount()
    } finally {
      host.stop()
    }

    playerFixture.reset()
    const reloaded = await mountRestoreHost(storage, host.loadDocument)
    try {
      expect(getVisualSelection().byTarget['layout:player']).toMatchObject({kind: 'builtin', source: 'device'})
      expect(getVisualIntents().devices.desktop?.['layout:player']).toEqual({kind: 'builtin'})
      expect(getVisualIntents().global['region:player.volume']).toEqual({kind: 'off'})
      expect(getVisualIntents().devices.tablet?.['region:player.volume']).toEqual({kind: 'builtin'})
      const view = render(<RestorableSurface />)
      expect(view.container.querySelector('[data-layout-recovery]')).toBeNull()
      expectUniqueClickablePlayback(view)
      view.unmount()
    } finally {
      reloaded.stop()
    }
  })

  test('restoring a faulty layout returns to the built-in default without implicit volume or safety fill', async () => {
    playerFixture.reset()
    const storage = restoreMemoryStorage()
    const host = await mountRestoreHost(storage)
    try {
      await setVisualPreference({scope: 'device', device: 'desktop', target: 'layout:player', choice: 'test.pkg/layouts/player'})
      const view = render(<RestorableSurface />)
      expect(view.container.querySelector('[data-layout-recovery="invalid"]')).not.toBeNull()
      fireEvent.click(view.getByRole('button', {name: '恢复内置'}))
      await waitFor(() => expect(getVisualSelection().byTarget['layout:player']).toMatchObject({kind: 'builtin', source: 'device'}))
      await waitFor(() => expect(view.container.querySelector('[data-layout-recovery]')).toBeNull())
      expect(view.container.querySelector('[data-region="player.volume"]')).toBeNull()
      expect(view.queryAllByRole('slider', {name: '音量'})).toHaveLength(0)
      expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
      expectUniqueClickablePlayback(view)
      view.unmount()
    } finally {
      host.stop()
    }
  })

  test('the real restore action masks a faulty preset layout while keeping the global user preset and unrelated preferences', async () => {
    playerFixture.reset()
    const storage = restoreMemoryStorage()
    const host = await mountRestoreHost(storage)
    try {
      await setVisualPreference({scope: 'global', target: 'preset', choice: 'test.pkg/presets/fault'})
      await setVisualPreference({scope: 'global', target: 'region:player.volume', choice: 'off'})
      await setVisualPreference({scope: 'device', device: 'tablet', target: 'region:player.volume', choice: 'builtin'})
      expect(getVisualSelection().byTarget['layout:player']).toMatchObject({kind: 'plugin', source: 'preset'})
      const view = render(<RestorableSurface />)
      expect(view.container.querySelector('[data-layout-recovery="invalid"]')).not.toBeNull()
      fireEvent.click(view.getByRole('button', {name: '恢复内置'}))
      await waitFor(() => expect(getVisualSelection().byTarget['layout:player']).toMatchObject({kind: 'builtin', source: 'device'}))
      expect(getVisualSelection().preset?.reference).toBe('test.pkg/presets/fault')
      expect(getVisualIntents().global.preset).toEqual({kind: 'plugin', ref: 'test.pkg/presets/fault'})
      expect(getVisualIntents().global['region:player.volume']).toEqual({kind: 'off'})
      expect(getVisualIntents().devices.tablet?.['region:player.volume']).toEqual({kind: 'builtin'})
      expect(getVisualIntents().devices.desktop?.['layout:player']).toEqual({kind: 'builtin'})
      await waitFor(() => expect(view.container.querySelector('[data-layout-recovery]')).toBeNull())
      expectUniqueClickablePlayback(view)
      view.unmount()
    } finally {
      host.stop()
    }

    playerFixture.reset()
    const reloaded = await mountRestoreHost(storage, host.loadDocument)
    try {
      expect(getVisualSelection().byTarget.preset).toMatchObject({kind: 'plugin', source: 'global'})
      expect(getVisualSelection().byTarget['layout:player']).toMatchObject({kind: 'builtin', source: 'device'})
      expect(getVisualIntents().devices.desktop?.['layout:player']).toEqual({kind: 'builtin'})
      expect(getVisualIntents().devices.tablet?.['region:player.volume']).toEqual({kind: 'builtin'})
      const view = render(<RestorableSurface />)
      expect(view.container.querySelector('[data-layout-recovery]')).toBeNull()
      expectUniqueClickablePlayback(view)
      view.unmount()
    } finally {
      reloaded.stop()
    }
  })

  test('the real restore action masks a faulty global layout without deleting global or other-device preferences', async () => {
    playerFixture.reset()
    const storage = restoreMemoryStorage()
    const host = await mountRestoreHost(storage)
    try {
      await setVisualPreference({scope: 'global', target: 'layout:player', choice: 'test.pkg/layouts/player'})
      await setVisualPreference({scope: 'global', target: 'region:player.volume', choice: 'off'})
      await setVisualPreference({scope: 'device', device: 'tablet', target: 'region:player.volume', choice: 'builtin'})
      expect(getVisualSelection().byTarget['layout:player']).toMatchObject({kind: 'plugin', source: 'global'})
      const view = render(<RestorableSurface />)
      expect(view.container.querySelector('[data-layout-recovery="invalid"]')).not.toBeNull()
      fireEvent.click(view.getByRole('button', {name: '恢复内置'}))
      await waitFor(() => expect(getVisualSelection().byTarget['layout:player']).toMatchObject({kind: 'builtin', source: 'device'}))
      expect(getVisualIntents().global['layout:player']).toEqual({kind: 'plugin', ref: 'test.pkg/layouts/player'})
      expect(getVisualIntents().global['region:player.volume']).toEqual({kind: 'off'})
      expect(getVisualIntents().devices.tablet?.['region:player.volume']).toEqual({kind: 'builtin'})
      expect(getVisualIntents().devices.desktop?.['layout:player']).toEqual({kind: 'builtin'})
      await waitFor(() => expect(view.container.querySelector('[data-layout-recovery]')).toBeNull())
      expectUniqueClickablePlayback(view)
      view.unmount()
    } finally {
      host.stop()
    }

    playerFixture.reset()
    const reloaded = await mountRestoreHost(storage, host.loadDocument)
    try {
      expect(getVisualSelection().byTarget['layout:player']).toMatchObject({kind: 'builtin', source: 'device'})
      expect(getVisualIntents().global['layout:player']).toEqual({kind: 'plugin', ref: 'test.pkg/layouts/player'})
      expect(getVisualIntents().devices.tablet?.['region:player.volume']).toEqual({kind: 'builtin'})
    } finally {
      reloaded.stop()
    }
  })

  test('builtin restore is atomic on async failure and rejects a stale account session', async () => {
    const storage = restoreMemoryStorage()
    const initialIntents = {
      version: 1,
      regions: {},
      devices: {desktop: {'layout:player': 'test.pkg/layouts/player'}},
      global: {preset: 'test.pkg/presets/fault'}
    }
    storage.setItem(LEGACY_INTENTS_STORAGE_KEY, JSON.stringify(initialIntents))
    const plugin = restorePlugin()
    const legacyBefore = storage.getItem(LEGACY_INTENTS_STORAGE_KEY)
    const failing = installVisualHost({
      storage,
      loadDocument: async () => {
        throw Object.assign(new Error('loader failed'), {code: 'load_failed'})
      }
    })
    try {
      await refreshVisualExtensions([plugin.extension], {platform: 'macos', device: 'desktop'})
      await whenVisualSelectionSettled()
      const failed = await restoreVisualBuiltinPreference({target: 'layout:player', device: 'desktop'})
      expect(failed.ok).toBe(false)
      expect(failed.ok === false ? failed.reason : '').toBe('load_failed')
      expect(getVisualIntents().inheritedDevices?.desktop?.['layout:player']).toEqual({kind: 'plugin', ref: 'test.pkg/layouts/player'})
      expect(getVisualIntents().devices.desktop).toBeUndefined()
      expect(storage.getItem(LEGACY_INTENTS_STORAGE_KEY)).toBe(legacyBefore)
      expect(storage.getItem(RESTORE_STORAGE_KEY)).toBeNull()
    } finally {
      failing()
    }

    storage.setItem(LEGACY_INTENTS_STORAGE_KEY, JSON.stringify(initialIntents))
    const stale = installVisualHost({storage, loadDocument: plugin.loadDocument})
    try {
      await refreshVisualExtensions([plugin.extension], {platform: 'macos', device: 'desktop'})
      await whenVisualSelectionSettled()
      const pending = restoreVisualBuiltinPreference({target: 'layout:player', device: 'desktop'})
      advanceAccountEpoch()
      const rejected = await pending
      expect(rejected.ok).toBe(false)
      expect(rejected.ok === false ? rejected.reason : '').toBe('stale_context')
      expect(getVisualIntents().inheritedDevices?.desktop?.['layout:player']).toEqual({kind: 'plugin', ref: 'test.pkg/layouts/player'})
      expect(getVisualIntents().devices.desktop).toBeUndefined()
      expect(storage.getItem(LEGACY_INTENTS_STORAGE_KEY)).toBe(legacyBefore)
      expect(storage.getItem(RESTORE_STORAGE_KEY)).toBeNull()
    } finally {
      stale()
    }
  })

  test('player recovery and editor defaults use atomic selection commits and scoped composition updates', async () => {
    const app = await readFile('src/app/App.tsx', 'utf8')
    expect(app).toContain('restoreVisualBuiltinPreference')
    expect(app).not.toContain('clearVisualLayoutOverride')
    expect(app).not.toContain('emptyVisualIntents()')
    expect(app).not.toContain('clearVisualComposition()')
    const editor = await readFile('src/features/settings/useCompositionEditor.ts', 'utf8')
    expect(editor).toContain('commitVisualSelectionAsync')
    expect(editor).toContain('visualCompositionDraft')
    expect(editor).toContain('withScopedDraftPreset')
    expect(editor).toContain('withScopedDraftParam')
    expect(editor).toContain('withScopedDraftRegionAdjustment')
    expect(editor).toContain('restoreVisualScopeDraft')
    expect(editor).not.toMatch(/\bcommitVisualSelection\(/)
    expect(editor).not.toContain('setVisualComposition(')
    expect(editor).not.toContain('clearVisualComposition(')
    expect(editor).not.toContain('clearVisualLayoutOverride')
    expect(editor).not.toContain('clearParams')
    expect(editor).not.toContain('normalizeVisualIntents({version: 1})')
  })

  test('scoped layout override clearing preserves unrelated composition while full reset is explicit', () => {
    const storage = restoreMemoryStorage()
    const stop = installVisualComposition({storage})
    try {
      setVisualComposition({
        version: 1,
        params: {accent: '#123456'},
        layouts: {
          'desktop|layout:player': {layoutRef: 'test.pkg/layouts/player', root: {type: 'column', children: []}},
          'tablet|layout:player': {layoutRef: 'test.pkg/layouts/player', root: {type: 'column', children: []}}
        }
      })
      clearVisualLayoutOverride('layout:player', 'desktop')
      expect(getVisualComposition().params).toEqual({accent: '#123456'})
      expect(Object.hasOwn(getVisualComposition().layouts, 'desktop|layout:player')).toBe(false)
      expect(Object.hasOwn(getVisualComposition().layouts, 'tablet|layout:player')).toBe(true)
      const afterOverrideClear = JSON.parse(storage.getItem(VISUAL_STATE_STORAGE_KEY) ?? '{}') as {composition?: {layouts?: Record<string, unknown>}}
      expect(afterOverrideClear.composition?.layouts?.['tablet|layout:player']).toBeDefined()
      expect(afterOverrideClear.composition?.layouts?.['desktop|layout:player']).toBeUndefined()
      clearVisualComposition()
      expect(getVisualComposition().params).toEqual({})
      expect(Object.keys(getVisualComposition().layouts)).toHaveLength(0)
      const afterClear = JSON.parse(storage.getItem(VISUAL_STATE_STORAGE_KEY) ?? '{}') as {composition?: {params?: Record<string, unknown>; layouts?: Record<string, unknown>}}
      expect(afterClear.composition?.params).toEqual({})
      expect(afterClear.composition?.layouts).toEqual({})
      expect(storage.getItem('bilimusic.visual.composition.v1')).toBeNull()
    } finally {
      stop()
    }
  })

  test('default restore clears only the current device composition override and preserves the rest across reload', async () => {
    playerFixture.reset()
    const storage = restoreMemoryStorage()
    const host = await mountRestoreHost(storage)
    try {
      setVisualComposition({
        version: 1,
        params: {accent: '#112233'},
        layouts: {
          'desktop|layout:player': {layoutRef: 'test.pkg/layouts/player', root: {type: 'column', children: []}},
          'tablet|layout:player': {layoutRef: 'test.pkg/layouts/player', root: {type: 'column', children: []}}
        }
      })
      await setVisualPreference({scope: 'device', device: 'desktop', target: 'layout:player', choice: 'test.pkg/layouts/player'})
      await setVisualPreference({scope: 'global', target: 'region:player.volume', choice: 'off'})
      await setVisualPreference({scope: 'device', device: 'tablet', target: 'region:player.volume', choice: 'builtin'})
      const view = render(<RestorableSurface />)
      expect(view.container.querySelector('[data-layout-recovery="invalid"]')).not.toBeNull()
      fireEvent.click(view.getByRole('button', {name: '恢复内置'}))
      await waitFor(() => expect(getVisualSelection().byTarget['layout:player']).toMatchObject({kind: 'builtin', source: 'device'}))
      await waitFor(() => expect(view.container.querySelector('[data-layout-recovery]')).toBeNull())
      expect(Object.hasOwn(getVisualComposition().layouts, 'desktop|layout:player')).toBe(false)
      expect(getVisualComposition().layouts['tablet|layout:player']?.layoutRef).toBe('test.pkg/layouts/player')
      expect(getVisualComposition().params).toEqual({accent: '#112233'})
      expect(getVisualIntents().global['region:player.volume']).toEqual({kind: 'off'})
      expect(getVisualIntents().devices.tablet?.['region:player.volume']).toEqual({kind: 'builtin'})
      expectUniqueClickablePlayback(view)
      const persisted = JSON.parse(storage.getItem(VISUAL_STATE_STORAGE_KEY) ?? '{}') as {
        intents?: {devices?: Record<string, Record<string, unknown>>; global?: Record<string, unknown>}
        composition?: {params?: Record<string, unknown>; layouts?: Record<string, unknown>}
      }
      expect(persisted.intents?.devices?.desktop?.['layout:player']).toEqual({kind: 'builtin'})
      expect(persisted.intents?.devices?.tablet?.['region:player.volume']).toEqual({kind: 'builtin'})
      expect(persisted.intents?.global?.['region:player.volume']).toEqual({kind: 'off'})
      expect(persisted.composition?.params).toEqual({accent: '#112233'})
      expect(Object.hasOwn(persisted.composition?.layouts ?? {}, 'desktop|layout:player')).toBe(false)
      expect(Object.hasOwn(persisted.composition?.layouts ?? {}, 'tablet|layout:player')).toBe(true)
      view.unmount()
    } finally {
      host.stop()
    }

    playerFixture.reset()
    const reloaded = await mountRestoreHost(storage, host.loadDocument)
    try {
      expect(getVisualSelection().byTarget['layout:player']).toMatchObject({kind: 'builtin', source: 'device'})
      expect(getVisualComposition().params).toEqual({accent: '#112233'})
      expect(Object.hasOwn(getVisualComposition().layouts, 'desktop|layout:player')).toBe(false)
      expect(getVisualComposition().layouts['tablet|layout:player']?.layoutRef).toBe('test.pkg/layouts/player')
      const view = render(<RestorableSurface />)
      expect(view.container.querySelector('[data-layout-recovery]')).toBeNull()
      expectUniqueClickablePlayback(view)
      view.unmount()
    } finally {
      reloaded.stop()
    }
  })

  test.each(['player', 'compact-player', 'lyrics'])('healthy plugin %s pages render only the selected controls', async surface => {
    playerFixture.reset()
    const host = await mountRestoreHost(restoreMemoryStorage())
    try {
      await setVisualPreference({scope: 'device', device: 'desktop', target: 'layout:player', choice: 'test.pkg/layouts/player'})
      const snapshot = getVisualSelection()
      const resolved = resolveVisualSurfaceLayout(snapshot, getVisualComposition(), ['layout:player'], 'player')
      if (resolved?.entry.kind !== 'plugin') throw new Error('Expected plugin layout')
      const view = render(<VisualLayoutView snapshot={snapshot} layout={resolved.layout} layoutRef={resolved.layoutRef} layoutEntry={resolved.entry} surface={surface} params={resolved.params} callbacks={{onBack: vi.fn()}} onCustomize={vi.fn()} onReset={vi.fn()} previewWidth={390} />)
      expect(view.container.querySelector('[data-region="player.transport"]')).not.toBeNull()
      expect(view.container.querySelector('.visual-layout-safety')).toBeNull()
      expect(view.container.querySelector('.visual-host-volume')).toBeNull()
      view.unmount()
    } finally {
      host.stop()
    }
  })

  test('a stale layout snapshot cannot commit default restore or clear the current composition override', async () => {
    playerFixture.reset()
    const storage = restoreMemoryStorage()
    const host = await mountRestoreHost(storage)
    try {
      const staleSnapshot = getVisualSelection()
      await setVisualPreference({scope: 'device', device: 'desktop', target: 'layout:player', choice: 'test.pkg/layouts/player'})
      setVisualComposition({
        version: 1,
        params: {accent: '#445566'},
        layouts: {'desktop|layout:player': {layoutRef: 'test.pkg/layouts/player', root: {type: 'column', children: []}}}
      })
      const rawBefore = storage.getItem(RESTORE_STORAGE_KEY)
      const view = render(
        <VisualLayoutView
          snapshot={staleSnapshot}
          layout={{schema: 1, surface: 'player', root: null as never}}
          layoutRef="test.pkg/layouts/player"
          layoutEntry={{target: 'layout:player', kind: 'plugin', source: 'device', reference: 'test.pkg/layouts/player'}}
          surface="player"
          params={{}}
          callbacks={{onBack: () => undefined, onQueue: () => undefined, onFavorite: () => undefined, onDisplayToggle: () => undefined}}
          previewWidth={390}
        />
      )
      fireEvent.click(view.getByRole('button', {name: '恢复内置'}))
      await flushAudit()
      expect(storage.getItem(RESTORE_STORAGE_KEY)).toBe(rawBefore)
      expect(getVisualIntents().devices.desktop?.['layout:player']).toMatchObject({kind: 'plugin', ref: 'test.pkg/layouts/player'})
      expect(getVisualComposition().layouts['desktop|layout:player']?.layoutRef).toBe('test.pkg/layouts/player')
      view.unmount()
    } finally {
      host.stop()
    }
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
    expect(view.container.querySelector('[data-region="player.volume"]')).toBeNull()
    expect(view.queryAllByRole('slider', {name: '音量'})).toHaveLength(0)
    expect(Array.from(view.container.querySelectorAll('input[aria-label="音量"]')).length).toBe(0)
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
      for (const type of ['transitionend', 'transitioncancel', 'animationend', 'animationcancel']) {
        lyricLine.dispatchEvent(new Event(type, {bubbles: true}))
        lyricWords[0].dispatchEvent(new Event(type, {bubbles: true}))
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

  test('entry animation end and cancellation re-audit without resize or polling', async () => {
    const callbacks = completePlayerCallbacks()
    const layout = completePlayerLayout()
    for (const eventName of ['transitionend', 'animationend', 'transitioncancel', 'animationcancel'] as const) {
      playerFixture.reset()
      const geometry = {offscreen: true}
      const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => (geometry.offscreen ? box(0, 2000, 40, 40) : box(10, 10, 40, 40)))
      try {
        const view = render(
          <div data-testid="motion-parent">
            <VisualLayoutView layout={layout} layoutRef="test/layouts/motion-entry" surface="player" params={{}} callbacks={callbacks} previewWidth={390} />
          </div>
        )
        await flushAudit()
        await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:play"]')).not.toBeNull())
        geometry.offscreen = false
        act(() => {
          view.getByTestId('motion-parent').dispatchEvent(new Event(eventName, {bubbles: true}))
        })
        await flushAudit()
        await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull())
        expect(view.getAllByRole('button', {name: '暂停'})).toHaveLength(1)
        view.unmount()
      } finally {
        rectSpy.mockRestore()
      }
    }
  })

  test('mobile entrance defers clipping checks until the slide settles', async () => {
    playerFixture.reset()
    const geometry = {offscreen: true}
    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => (geometry.offscreen ? box(0, 2000, 40, 40) : box(10, 10, 40, 40)))
    try {
      const view = render(
        <div className="mobile-player-surface" data-testid="player-surface-parent" data-player-moving="" style={{'--player-offset': '100%'} as CSSProperties}>
          <VisualLayoutView layout={completePlayerLayout()} layoutRef="test/layouts/parent-motion" surface="player" params={{}} callbacks={completePlayerCallbacks()} previewWidth={390} />
        </div>
      )
      await flushAudit()
      expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
      act(() => {
        const parent = view.getByTestId('player-surface-parent')
        parent.style.setProperty('--player-offset', '0px')
        parent.removeAttribute('data-player-moving')
      })
      await flushAudit()
      await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:play"]')).not.toBeNull())
      geometry.offscreen = false
      window.dispatchEvent(new Event('resize'))
      await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull())
      expect(view.getAllByRole('button', {name: '暂停'})).toHaveLength(1)
      view.unmount()
    } finally {
      rectSpy.mockRestore()
    }
  })

  test('genuine clipping keeps the safety fill and recovers only when the clipping animation ends', async () => {
    playerFixture.reset()
    const geometry = {offscreen: true}
    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => (geometry.offscreen ? box(0, 2000, 40, 40) : box(10, 10, 40, 40)))
    try {
      const view = render(
        <div data-testid="clip-parent">
          <VisualLayoutView layout={completePlayerLayout()} layoutRef="test/layouts/clip-motion" surface="player" params={{}} callbacks={completePlayerCallbacks()} previewWidth={390} />
        </div>
      )
      await flushAudit()
      await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:play"]')).not.toBeNull())
      act(() => {
        view.getByTestId('clip-parent').dispatchEvent(new Event('animationend', {bubbles: true}))
      })
      await flushAudit()
      expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:play"]')).not.toBeNull()
      geometry.offscreen = false
      act(() => {
        view.getByTestId('clip-parent').dispatchEvent(new Event('transitionend', {bubbles: true}))
      })
      await flushAudit()
      await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull())
      expect(view.getAllByRole('button', {name: '暂停'})).toHaveLength(1)
      view.unmount()
    } finally {
      rectSpy.mockRestore()
    }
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
    type ListenerEntry = {readonly type: string; readonly listener: EventListenerOrEventListenerObject}
    const scrollListeners = new Map<EventTarget, ListenerEntry[]>()
    const motionListeners = new Map<EventTarget, ListenerEntry[]>()
    const motionEventTypes = new Set(['transitionend', 'transitioncancel', 'animationend', 'animationcancel'])
    const listenerMapFor = (type: string) => (type === 'scroll' ? scrollListeners : motionEventTypes.has(type) ? motionListeners : undefined)
    const recordAdd = (target: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null) => {
      const map = listenerMapFor(type)
      if (!map || !listener) return
      const entries = map.get(target) ?? []
      entries.push({type, listener})
      map.set(target, entries)
    }
    const recordRemove = (target: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null) => {
      const map = listenerMapFor(type)
      if (!map || !listener) return
      const entries = map.get(target)
      if (!entries) return
      const index = entries.findIndex(entry => entry.type === type && entry.listener === listener)
      if (index < 0) return
      entries.splice(index, 1)
      if (entries.length === 0) map.delete(target)
    }
    const activeOwnedListeners = (map: Map<EventTarget, ListenerEntry[]>, identities: ReadonlySet<EventListenerOrEventListenerObject>) => {
      let count = 0
      for (const entries of map.values()) for (const entry of entries) if (identities.has(entry.listener)) count++
      return count
    }
    const originalAdd = EventTarget.prototype.addEventListener
    const originalRemove = EventTarget.prototype.removeEventListener
    const addSpy = vi.spyOn(EventTarget.prototype, 'addEventListener').mockImplementation(function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
      recordAdd(this, type, listener)
      return originalAdd.call(this, type, listener, options)
    })
    const removeSpy = vi.spyOn(EventTarget.prototype, 'removeEventListener').mockImplementation(function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) {
      recordRemove(this, type, listener)
      return originalRemove.call(this, type, listener, options)
    })
    try {
      Object.defineProperty(globalThis, 'MutationObserver', {configurable: true, writable: true, value: MockMutationObserver})
      Object.defineProperty(globalThis, 'ResizeObserver', {configurable: true, writable: true, value: MockResizeObserver})
      const view = render(<VisualLayoutView layout={completePlayerLayout()} layoutRef="test/layouts/unmount" surface="player" params={{}} callbacks={completePlayerCallbacks()} previewWidth={390} />)
      await flushAudit()
      expect(mutationInstances.length).toBeGreaterThan(0)
      expect(resizeInstances.length).toBeGreaterThan(0)
      const surface = view.container.querySelector('.visual-layout-surface')
      expect(Boolean(surface)).toBe(true)
      const surfaceMotion = surface ? (motionListeners.get(surface) ?? []) : []
      const surfaceScroll = surface ? (scrollListeners.get(surface) ?? []) : []
      expect(surfaceMotion.length).toBe(4)
      expect(new Set(surfaceMotion.map(entry => entry.type)).size).toBe(4)
      expect(surfaceScroll.length).toBe(1)
      const observerMotionListeners = new Set(surfaceMotion.map(entry => entry.listener))
      const observerScrollListeners = new Set(surfaceScroll.map(entry => entry.listener))
      expect(observerMotionListeners.size).toBeGreaterThan(0)
      expect(observerScrollListeners.size).toBeGreaterThan(0)
      expect(activeOwnedListeners(motionListeners, observerMotionListeners)).toBeGreaterThan(4)
      expect(activeOwnedListeners(scrollListeners, observerScrollListeners)).toBeGreaterThan(2)
      view.unmount()
      expect(mutationInstances.every(instance => instance.disconnected && instance.observed.size === 0)).toBe(true)
      expect(resizeInstances.every(instance => instance.disconnected && instance.observed.size === 0)).toBe(true)
      expect(activeOwnedListeners(motionListeners, observerMotionListeners)).toBe(0)
      expect(activeOwnedListeners(scrollListeners, observerScrollListeners)).toBe(0)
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
      expect(Array.from(view.container.querySelectorAll('input[aria-label="音量"]')).length, surface).toBe(surface === 'builtin' ? 0 : 1)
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

  test.each([false, true])('separate artwork ignores a stale cover state when the layout changes (hidden=%s)', async hidden => {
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
        {type: 'region', id: 'player.cover', accept: 'artwork', optional: true, hidden},
        {type: 'region', id: 'player.lyrics', accept: 'text.line'}
      ]
    })
    const view = render(<VisualLayoutView layout={coverToggleLayout} layoutRef={layoutRef} surface="player" params={{}} lyrics={<div data-testid="external-lyrics">外部歌词</div>} callbacks={callbacks} previewWidth={1280} />)
    fireEvent.click(view.getByRole('button', {name: '切换歌词与封面'}))
    expect(view.container.querySelector('.visual-cover-display')).not.toBeNull()
    view.rerender(<VisualLayoutView layout={simultaneousLayout} layoutRef={layoutRef} surface="player" params={{}} slots={{cover: <div data-testid="simultaneous-cover">封面</div>, lyrics: <div data-testid="simultaneous-lyrics">歌词</div>, lyrics_toggle: null}} callbacks={callbacks} previewWidth={1280} />)
    expect(Boolean(view.queryByTestId('simultaneous-cover'))).toBe(!hidden)
    expect(view.container.querySelector('[data-focus="visual:lyrics-toggle"]')).toBeNull()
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

  test('host dialog inert on the layout surface pauses the safety fill and resumes auditing on close', async () => {
    playerFixture.reset()
    const layout = completePlayerLayout()
    const infos: VisualLayoutMountInfo[] = []
    const renderHost = (open: boolean) => (
      <div data-testid="modal-host">
        <VisualLayoutView layout={layout} layoutRef="test/layouts/modal-inert" surface="player" params={{}} callbacks={completePlayerCallbacks()} previewWidth={390} onMountInfo={info => infos.push(info)} />
        <div data-testid="host-interaction-layer">
          <HostModalDialog open={open} />
        </div>
      </div>
    )
    const view = render(renderHost(false))
    await flushAudit()
    await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull())
    const surface = view.container.querySelector('.visual-layout-surface') as HTMLElement
    expect(surface.hasAttribute('inert')).toBe(false)

    view.rerender(renderHost(true))
    await waitFor(() => expect(surface.hasAttribute('inert')).toBe(true))
    await flushAudit()
    await waitFor(() => expect(infos.at(-1)?.layoutCapabilities).not.toContain('play'))
    expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
    expect(infos.at(-1)?.safety.shown).toBe(false)
    expect(infos.at(-1)?.controls.find(item => item.control === 'playPause')?.available).toBe(false)

    view.rerender(renderHost(false))
    await waitFor(() => expect(surface.hasAttribute('inert')).toBe(false))
    await flushAudit()
    await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull())
    await waitFor(() => expect(infos.at(-1)?.layoutCapabilities).toContain('play'))
    expectUniqueClickablePlayback(view)
    view.unmount()
  })

  test('host inert lock on an ancestor pauses the safety fill and immediately resumes it after release', async () => {
    playerFixture.reset()
    const layout = customLayout({type: 'column', children: [{type: 'region', id: 'player.mode', accept: 'control'}]})
    const view = render(
      <div data-testid="locked-host-root">
        <VisualLayoutView layout={layout} layoutRef="test/layouts/ancestor-lock" surface="player" params={{}} callbacks={completePlayerCallbacks()} previewWidth={390} />
      </div>
    )
    await flushAudit()
    await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:play"]')).not.toBeNull())
    const root = view.getByTestId('locked-host-root')
    let release: () => void = () => undefined
    act(() => {
      release = lockDialogBackground(root)
    })
    await waitFor(() => expect(root.hasAttribute('inert')).toBe(true))
    await flushAudit()
    await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull())
    act(() => release())
    await waitFor(() => expect(root.hasAttribute('inert')).toBe(false))
    await flushAudit()
    await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:play"]')).not.toBeNull())
    expect(view.getAllByRole('button', {name: '暂停'})).toHaveLength(1)
    view.unmount()
  })

  test('local inert inside the active surface still fills missing controls', async () => {
    playerFixture.reset()
    const view = render(<VisualLayoutView layout={completePlayerLayout()} layoutRef="test/layouts/local-inert" surface="player" params={{}} callbacks={completePlayerCallbacks()} previewWidth={390} />)
    await flushAudit()
    await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull())
    const surface = view.container.querySelector('.visual-layout-surface') as HTMLElement
    const region = view.container.querySelector('[data-region="player.transport"]') as HTMLElement
    act(() => {
      region.setAttribute('inert', '')
    })
    await flushAudit()
    await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:play"]')).not.toBeNull())
    expect(surface.hasAttribute('inert')).toBe(false)
    act(() => {
      region.removeAttribute('inert')
    })
    await flushAudit()
    await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull())
    expect(view.getAllByRole('button', {name: '暂停'})).toHaveLength(1)
    view.unmount()
  })
})
