// @vitest-environment jsdom
import {cleanup, render} from '@testing-library/react'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'

type PlayerCall = [string, ...unknown[]]

vi.mock('@tauri-apps/api/core', () => ({invoke: async () => null, isTauri: () => false}))
vi.mock('@tauri-apps/api/event', () => ({listen: async () => () => undefined, emitTo: async () => undefined}))
vi.mock('@tauri-apps/api/window', () => ({getCurrentWindow: () => ({startDragging: async () => undefined})}))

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
  const reset = () => {
    calls.length = 0
    Object.assign(state, {
      current: {id: 'track:1', title: '清梦测试曲', artist: '测试歌手', coverUrl: 'data:image/svg+xml,<svg/>', liked: false, durationSeconds: 120},
      queue: [{id: 'track:1', title: '清梦测试曲', artist: '测试歌手', coverUrl: 'data:image/svg+xml,<svg/>', liked: false, durationSeconds: 120}],
      status: 'playing',
      progressSeconds: 30,
      durationSeconds: 120,
      volume: 0.5,
      muted: false,
      queueOpen: false,
      shuffled: false,
      repeatMode: 'off',
      rate: 1
    })
    notify()
  }
  return {state, calls, listeners, notify, reset, session: 'host-slot-session'}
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
const {VisualSurfaceLayout} = await import('../src/features/visual/VisualLayoutView')
const {normalizeVisualIntents, visualCompositionState} = await import('../src/features/visual/index')
import type {VisualCompositionState, VisualSelectionSnapshot} from '../src/features/visual/index'
import type {VisualEffectiveEntry} from '../src/features/visual/rules'
import type {VisualHostSlots} from '../src/features/visual/VisualLayoutView'

const CALLBACKS = {
  onBack: () => undefined,
  onExpand: () => undefined,
  onQueue: () => undefined,
  onFavorite: () => undefined
} as const

type SnapshotOptions = {
  readonly revision?: number
  readonly platform?: string
  readonly device?: string
}

function snapshotWith(entries: readonly VisualEffectiveEntry[] = [], options: SnapshotOptions = {}): VisualSelectionSnapshot {
  return {
    revision: options.revision ?? 1,
    platform: options.platform ?? 'macos',
    device: options.device ?? 'desktop',
    reducedMotion: false,
    intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}}),
    entries,
    byTarget: Object.fromEntries(entries.map(entry => [entry.target, entry])),
    conflicts: []
  }
}

function hostEntry(target: string, hostControl: string): VisualEffectiveEntry {
  return {target, kind: 'host', source: 'device', reference: `host/controls/${hostControl}`, hostControl}
}

function builtinEntry(target: string): VisualEffectiveEntry {
  return {target, kind: 'builtin', source: 'device'}
}

function offEntry(target: string): VisualEffectiveEntry {
  return {target, kind: 'off', source: 'device'}
}

function fallbackEntry(target: string, reason?: string): VisualEffectiveEntry {
  return {target, kind: 'builtin', source: 'builtin', ...(reason ? {reason} : {})}
}

function hostSlots(): VisualHostSlots {
  return {
    top: null,
    back: (
      <button type="button" data-testid="host-back">
        返回
      </button>
    ),
    title: <div data-testid="host-title">标题</div>,
    favorite: (
      <button type="button" data-testid="host-favorite">
        喜欢
      </button>
    ),
    actions: <div data-testid="host-actions">操作</div>,
    toolbar: <div data-testid="host-toolbar">工具</div>,
    cover: <div data-testid="host-cover">封面</div>,
    lyrics: <div data-testid="host-lyrics">歌词</div>,
    overlay: <div data-testid="host-overlay">装饰</div>,
    mode: (
      <button type="button" data-testid="host-mode">
        模式
      </button>
    ),
    queue: (
      <button type="button" data-testid="host-queue">
        队列
      </button>
    ),
    progress: <div data-testid="host-progress">进度</div>,
    transport: <div data-testid="host-transport">播控</div>,
    collapse: (
      <button type="button" data-testid="host-collapse">
        收起
      </button>
    ),
    volume: <div data-testid="host-volume">音量</div>,
    lyrics_toggle: null,
    commands: null
  }
}

function emptyComposition(snapshot: VisualSelectionSnapshot): VisualCompositionState {
  return visualCompositionState(snapshot.intents, {version: 1, params: {}, layouts: {}})
}

function renderReal(snapshot: VisualSelectionSnapshot, slots: VisualHostSlots = hostSlots()) {
  return render(<VisualSurfaceLayout surface="player" snapshot={snapshot} slots={slots} callbacks={CALLBACKS} previewWidth={1280} />)
}

function renderPreview(snapshot: VisualSelectionSnapshot) {
  return render(<CompositionPreview snapshot={snapshot} state={emptyComposition(snapshot)} device="desktop" target="layout:player" />)
}

function regionFocus(container: HTMLElement, region: string): string[] {
  return [...container.querySelectorAll(`[data-region="${region}"] [data-focus]`)].map(element => element.getAttribute('data-focus') ?? '')
}

beforeEach(() => {
  playerFixture.reset()
})

afterEach(() => {
  cleanup()
})

describe('R46 explicit region bindings preserve default host content and authorization', () => {
  test('explicit host control replacements beat real host slots and match preview region by region', () => {
    const snapshot = snapshotWith([hostEntry('region:player.favorite', 'queue'), hostEntry('region:player.queue', 'favorite'), hostEntry('region:player.actions', 'queue')])
    const real = renderReal(snapshot)
    const preview = renderPreview(snapshot)

    expect(real.container.querySelector('[data-testid="host-favorite"]')).toBeNull()
    expect(real.container.querySelector('[data-testid="host-queue"]')).toBeNull()
    expect(real.container.querySelector('[data-testid="host-actions"]')).toBeNull()
    for (const region of ['player.favorite', 'player.queue', 'player.actions']) {
      expect(regionFocus(real.container, region), region).toEqual(regionFocus(preview.container, region))
    }
    expect(regionFocus(real.container, 'player.favorite')).toEqual(['visual:queue'])
    expect(regionFocus(real.container, 'player.queue')).toEqual(['visual:favorite'])
    expect(regionFocus(real.container, 'player.actions')).toEqual(['visual:queue'])
  })

  test('explicit builtin restores dedicated title, lyrics, action and control host content while off still hides', () => {
    const snapshot = snapshotWith([
      builtinEntry('region:player.favorite'),
      builtinEntry('region:player.mode'),
      builtinEntry('region:player.volume'),
      builtinEntry('region:player.title'),
      builtinEntry('region:player.lyrics'),
      builtinEntry('region:player.actions'),
      builtinEntry('region:player.toolbar'),
      offEntry('region:player.overlay'),
      offEntry('region:player.queue')
    ])
    const real = renderReal(snapshot)

    for (const [region, testId] of [
      ['player.favorite', 'host-favorite'],
      ['player.mode', 'host-mode'],
      ['player.volume', 'host-volume'],
      ['player.title', 'host-title'],
      ['player.lyrics', 'host-lyrics'],
      ['player.actions', 'host-actions'],
      ['player.toolbar', 'host-toolbar']
    ]) {
      expect(real.container.querySelector(`[data-region="${region}"] [data-testid="${testId}"]`), region).not.toBeNull()
      expect(real.container.querySelector(`[data-region="${region}"] [data-focus]`), region).toBeNull()
    }
    expect(real.container.querySelector('[data-region="player.overlay"]')).toBeNull()
    expect(real.container.querySelector('[data-testid="host-overlay"]')).toBeNull()
    const queueRegion = real.container.querySelector('[data-region="player.queue"]')
    expect(queueRegion?.querySelector('[data-testid="host-queue"]')).toBeNull()
    expect(queueRegion?.querySelector('[data-focus]')).toBeNull()
    expect(queueRegion?.textContent ?? '').toBe('')
    real.unmount()

    const preview = renderPreview(snapshot)
    expect(preview.container.querySelector('[data-region="player.title"] .lyrics-meta-heading h1')?.textContent).toContain('清梦测试曲')
    expect(preview.container.querySelector('[data-region="player.lyrics"] .lyrics-scroll.composition-preview-lyrics')).not.toBeNull()
    expect(preview.container.querySelector('[data-region="player.actions"] .lyrics-actions')).not.toBeNull()
    expect(preview.container.querySelector('[data-region="player.toolbar"] .lyrics-dock-actions')).not.toBeNull()
    expect(regionFocus(preview.container, 'player.title')).toEqual([])
    expect(regionFocus(preview.container, 'player.lyrics')).toEqual([])
    expect(regionFocus(preview.container, 'player.actions')).toEqual([])
    expect(regionFocus(preview.container, 'player.toolbar')).toEqual([])
    expect(regionFocus(preview.container, 'player.favorite')).toEqual(['visual:favorite'])
    expect(regionFocus(preview.container, 'player.mode')).toEqual(['visual:mode'])
    expect(regionFocus(preview.container, 'player.volume')).toEqual(['visual:volume'])
    expect(preview.container.querySelector('[data-region="player.overlay"]')).toBeNull()
    const previewQueue = preview.container.querySelector('[data-region="player.queue"]')
    expect(previewQueue?.querySelector('[data-focus]')).toBeNull()
    expect(previewQueue?.textContent ?? '').toBe('')
  })

  test('default, missing, revoked widget and fallback entries keep dedicated host slots', () => {
    const defaultReal = renderReal(snapshotWith())
    for (const [region, testId] of [
      ['player.favorite', 'host-favorite'],
      ['player.mode', 'host-mode'],
      ['player.queue', 'host-queue'],
      ['player.actions', 'host-actions'],
      ['player.toolbar', 'host-toolbar'],
      ['player.overlay', 'host-overlay'],
      ['player.title', 'host-title'],
      ['player.lyrics', 'host-lyrics']
    ]) {
      expect(defaultReal.container.querySelector(`[data-region="${region}"] [data-testid="${testId}"]`), region).not.toBeNull()
    }
    expect(regionFocus(defaultReal.container, 'player.favorite')).toEqual([])
    expect(regionFocus(defaultReal.container, 'player.mode')).toEqual([])
    defaultReal.unmount()

    const fallbackSnapshot = snapshotWith([fallbackEntry('region:player.favorite', 'reference_missing'), fallbackEntry('region:player.mode', 'permission_denied'), fallbackEntry('region:player.queue'), fallbackEntry('region:player.title', 'inactive')])
    const fallbackReal = renderReal(fallbackSnapshot)
    for (const testId of ['host-favorite', 'host-mode', 'host-queue', 'host-title']) {
      expect(fallbackReal.container.querySelector(`[data-testid="${testId}"]`), testId).not.toBeNull()
    }
    expect(regionFocus(fallbackReal.container, 'player.favorite')).toEqual([])
    expect(regionFocus(fallbackReal.container, 'player.mode')).toEqual([])
    expect(regionFocus(fallbackReal.container, 'player.queue')).toEqual([])
    expect(regionFocus(fallbackReal.container, 'player.title')).toEqual([])
    fallbackReal.unmount()

    const fallbackPreview = renderPreview(fallbackSnapshot)
    expect(regionFocus(fallbackPreview.container, 'player.favorite')).toEqual(['visual:favorite'])
    expect(regionFocus(fallbackPreview.container, 'player.mode')).toEqual(['visual:mode'])
    expect(regionFocus(fallbackPreview.container, 'player.queue')).toEqual(['visual:queue'])
    expect(fallbackPreview.container.querySelector('[data-region="player.title"] .visual-host-title')?.textContent).toContain('清梦测试曲')
    fallbackPreview.unmount()

    const revokedWidget: VisualEffectiveEntry = {
      target: 'region:player.favorite',
      kind: 'plugin',
      source: 'preset',
      reference: 'revoked.pkg/widgets/dial',
      plugin: 'revoked.pkg',
      category: 'widgets',
      id: 'dial',
      title: '已撤权转盘',
      digest: 'revoked-widget-digest',
      document: {schema: 1, surfaces: ['player'], regions: ['player.favorite'], accessibleName: '已撤权转盘', root: {type: 'column', children: []}, gestures: []}
    }
    const revokedSnapshot = snapshotWith([revokedWidget])
    const revokedReal = renderReal(revokedSnapshot)
    expect(revokedReal.container.querySelector('[data-region="player.favorite"] [data-testid="host-favorite"]')).not.toBeNull()
    expect(regionFocus(revokedReal.container, 'player.favorite')).toEqual([])
    revokedReal.unmount()
    const revokedPreview = renderPreview(revokedSnapshot)
    expect(regionFocus(revokedPreview.container, 'player.favorite')).toEqual(['visual:favorite'])
    revokedPreview.unmount()
  })

  test('revoked plugin layouts preserve authorization and do not mount host slots', () => {
    const revokedLayout: VisualEffectiveEntry = {
      target: 'layout:player',
      kind: 'plugin',
      source: 'global',
      reference: 'revoked.pkg/layouts/player',
      plugin: 'revoked.pkg',
      category: 'layouts',
      id: 'player',
      title: '已撤权布局',
      digest: 'revoked-layout-digest',
      document: {
        schema: 1,
        surface: 'player',
        platforms: ['macos', 'windows', 'linux'],
        capabilities: ['visual.layout'],
        root: {
          type: 'column',
          children: [
            {type: 'region', id: 'player.title', accept: 'title'},
            {type: 'region', id: 'player.favorite', accept: 'control'},
            {type: 'region', id: 'player.actions', accept: 'control'}
          ]
        }
      }
    }
    const snapshot = snapshotWith([revokedLayout, builtinEntry('region:player.title'), builtinEntry('region:player.favorite'), builtinEntry('region:player.actions')])
    const view = render(<VisualSurfaceLayout surface="player" snapshot={snapshot} slots={hostSlots()} callbacks={CALLBACKS} previewWidth={1280} />)
    expect(view.container.querySelector('[data-layout-recovery="unauthorized"]')).not.toBeNull()
    expect(view.container.querySelector('[data-testid="host-title"]')).toBeNull()
    expect(view.container.querySelector('[data-testid="host-favorite"]')).toBeNull()
    expect(view.container.querySelector('[data-testid="host-actions"]')).toBeNull()
  })

  test('explicit off on a protected required region still falls back to the required control', () => {
    const snapshot = snapshotWith([offEntry('region:player.primary')], {platform: 'ios', device: 'phone'})
    const view = render(<VisualSurfaceLayout surface="compact-player" snapshot={snapshot} callbacks={CALLBACKS} previewWidth={390} />)
    expect(view.container.querySelector('[data-region="player.primary"] [data-focus="visual:play"]')).not.toBeNull()
  })

  test('switching a region between host control, builtin, off and inherit updates real and preview trees', () => {
    const slots = hostSlots()
    const real = renderReal(snapshotWith([], {revision: 1}))
    expect(real.container.querySelector('[data-region="player.favorite"] [data-testid="host-favorite"]')).not.toBeNull()
    expect(regionFocus(real.container, 'player.favorite')).toEqual([])

    real.rerender(<VisualSurfaceLayout surface="player" snapshot={snapshotWith([hostEntry('region:player.favorite', 'queue')], {revision: 2})} slots={slots} callbacks={CALLBACKS} previewWidth={1280} />)
    expect(real.container.querySelector('[data-testid="host-favorite"]')).toBeNull()
    expect(regionFocus(real.container, 'player.favorite')).toEqual(['visual:queue'])
    expect(real.container.querySelector('[data-region="player.queue"] [data-testid="host-queue"]')).not.toBeNull()
    expect(regionFocus(real.container, 'player.queue')).toEqual([])

    real.rerender(<VisualSurfaceLayout surface="player" snapshot={snapshotWith([builtinEntry('region:player.favorite')], {revision: 3})} slots={slots} callbacks={CALLBACKS} previewWidth={1280} />)
    expect(real.container.querySelector('[data-region="player.favorite"] [data-testid="host-favorite"]')).not.toBeNull()
    expect(regionFocus(real.container, 'player.favorite')).toEqual([])

    real.rerender(<VisualSurfaceLayout surface="player" snapshot={snapshotWith([offEntry('region:player.favorite')], {revision: 4})} slots={slots} callbacks={CALLBACKS} previewWidth={1280} />)
    expect(real.container.querySelector('[data-region="player.favorite"] [data-testid="host-favorite"]')).toBeNull()
    expect(regionFocus(real.container, 'player.favorite')).toEqual([])
    expect(real.container.querySelector('[data-region="player.favorite"]')?.textContent ?? '').toBe('')

    real.rerender(<VisualSurfaceLayout surface="player" snapshot={snapshotWith([], {revision: 5})} slots={slots} callbacks={CALLBACKS} previewWidth={1280} />)
    expect(real.container.querySelector('[data-region="player.favorite"] [data-testid="host-favorite"]')).not.toBeNull()
    expect(regionFocus(real.container, 'player.favorite')).toEqual([])
    real.unmount()

    const preview = renderPreview(snapshotWith([hostEntry('region:player.favorite', 'queue')], {revision: 1}))
    expect(regionFocus(preview.container, 'player.favorite')).toEqual(['visual:queue'])
    const builtinSnapshot = snapshotWith([builtinEntry('region:player.favorite')], {revision: 2})
    preview.rerender(<CompositionPreview snapshot={builtinSnapshot} state={emptyComposition(builtinSnapshot)} device="desktop" target="layout:player" />)
    expect(regionFocus(preview.container, 'player.favorite')).toEqual(['visual:favorite'])
    const offSnapshot = snapshotWith([offEntry('region:player.favorite')], {revision: 3})
    preview.rerender(<CompositionPreview snapshot={offSnapshot} state={emptyComposition(offSnapshot)} device="desktop" target="layout:player" />)
    expect(regionFocus(preview.container, 'player.favorite')).toEqual([])
    expect(preview.container.querySelector('[data-region="player.favorite"]')?.textContent ?? '').toBe('')
  })
})
