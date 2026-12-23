// @vitest-environment jsdom
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import postcss, {type Rule} from 'postcss'
import {act, cleanup, fireEvent, render, waitFor} from '@testing-library/react'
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
  const fixture = {state, calls, listeners, notify, reset, hookCalls: 0, getStateCalls: 0}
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
    logicalPlaybackIdentity: () => 'r54-session',
    getPlayerReadonlyState: () => playerFixture.state,
    playbackClock: () => Number(playerFixture.state.progressSeconds ?? 0),
    playbackRates: [0.5, 1, 1.25, 1.5, 2],
    reloadCurrentAudioSource: () => undefined
  }
})

type ObservedResize = {
  readonly callback: ResizeObserverCallback
  readonly observed: Set<Element>
  disconnected: boolean
}

function installMockResizeObserver() {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver')
  const instances: ObservedResize[] = []
  class MockResizeObserver {
    readonly observed = new Set<Element>()
    disconnected = false
    readonly callback: ResizeObserverCallback
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback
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
  Object.defineProperty(globalThis, 'ResizeObserver', {configurable: true, writable: true, value: MockResizeObserver})
  return {
    instances,
    restore: () => {
      if (previous) Object.defineProperty(globalThis, 'ResizeObserver', previous)
      else Reflect.deleteProperty(globalThis, 'ResizeObserver')
    }
  }
}

const {VisualLayoutView} = await import('../src/features/visual/VisualLayoutView')
const {VisualLayoutViewReadOnly} = await import('../src/features/visual/VisualLayoutViewReadOnly')
const {CompositionPreview} = await import('../src/features/settings/CompositionPreview')
const {LayoutNavigator, NavigationInput} = await import('../src/features/visual/LayoutNavigator')
const {VisualPlaybackProvider} = await import('../src/features/visual/VisualPlaybackProvider')
const {usePreviewVisualPlayback} = await import('../src/features/visual/visualPlayback')
const {auditLayoutMounts} = await import('../src/features/visual/layoutMountAudit')
const {installVisualHost, normalizeVisualIntents, refreshVisualExtensions, visualCompositionState, whenVisualSelectionSettled} = await import('../src/features/visual/index')
const {resolveVisualEffectiveAppearance} = await import('../src/features/visual/optionBindings')

import type {LayoutMountCheck} from '../src/features/visual/layoutMountAudit'
import type {VisualCompositionState, VisualLayoutDocument, VisualSelectionSnapshot} from '../src/features/visual/index'
import type {VisualEffectiveEntry} from '../src/features/visual/rules'

const allPlatforms = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({})
  } as DOMRect
}

function emptyIntents() {
  return normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}})
}

function snapshotWith(entries: VisualEffectiveEntry[] = [], options: {platform?: string; device?: string; reducedMotion?: boolean; revision?: number} = {}): VisualSelectionSnapshot {
  return {
    revision: options.revision ?? 1,
    platform: options.platform ?? 'macos',
    device: options.device ?? 'desktop',
    reducedMotion: options.reducedMotion ?? false,
    intents: emptyIntents(),
    entries,
    byTarget: Object.fromEntries(entries.map(entry => [entry.target, entry])),
    conflicts: []
  }
}

function emptyState(snapshot: VisualSelectionSnapshot): VisualCompositionState {
  return visualCompositionState(snapshot.intents, {version: 1, params: {}, layouts: {}})
}

function completePlayerLayout(): VisualLayoutDocument {
  return {
    schema: 1,
    surface: 'player',
    root: {
      type: 'column',
      id: 'player.root',
      children: [
        {type: 'region', id: 'player.back', accept: 'control'},
        {type: 'region', id: 'player.title', accept: 'title'},
        {type: 'region', id: 'player.lyrics', accept: 'text.line', grow: 1},
        {type: 'region', id: 'player.favorite', accept: 'control'},
        {type: 'region', id: 'player.queue', accept: 'control'},
        {type: 'region', id: 'player.lyrics_toggle', accept: 'control'},
        {type: 'region', id: 'player.transport', accept: 'control'},
        {type: 'region', id: 'player.progress', accept: 'progress'},
        {type: 'region', id: 'player.volume', accept: 'control'}
      ]
    }
  }
}

function completeCallbacks() {
  return {
    onBack: () => undefined,
    onQueue: () => undefined,
    onFavorite: () => undefined,
    onDisplayToggle: () => undefined
  }
}

async function flushAudit() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

function normalizedSelector(selector: string) {
  return selector
    .replace(/[ \n\r\t]+/g, ' ')
    .trim()
    .split(',')
    .map(part => part.trim())
    .join(',')
}

function declarations(rule: Rule) {
  const values: Record<string, string> = {}
  rule.walkDecls(decl => {
    values[decl.prop] = decl.value.replace(/\s+/g, ' ').trim()
  })
  return values
}

let resizeMock: ReturnType<typeof installMockResizeObserver>

beforeEach(() => {
  resizeMock = installMockResizeObserver()
  playerFixture.reset()
  playerFixture.hookCalls = 0
  playerFixture.getStateCalls = 0
  runtime.invokeCalls = 0
  runtime.listenCalls = 0
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  cleanup()
  resizeMock.restore()
  vi.unstubAllGlobals()
})

describe('R54 VisualLayoutView measurement loop and stale audit isolation', () => {
  test('safety rail geometry feedback cannot trigger Maximum update depth exceeded', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const originalRect = Element.prototype.getBoundingClientRect
    const previousInnerHeight = window.innerHeight
    const previousInnerWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', {configurable: true, value: 1280})
    Object.defineProperty(window, 'innerHeight', {configurable: true, value: 720})
    // Simulate a layout where play looks clipped/hidden only when the safety
    // toolbar is absent, and becomes visible as soon as the safety toolbar
    // mounts (shrinking the flex column above it). Without oscillation
    // protection this flips S1 -> S2 -> S1 -> ... until React throws
    // "Maximum update depth exceeded".
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if (this.matches?.('[data-focus="visual:play"]')) {
        const surface = this.closest('.visual-layout-surface')
        const hasSafety = Boolean(surface?.querySelector('.visual-layout-safety-controls'))
        if (this.closest('.visual-layout-safety-controls')) return rect(10, 650, 40, 40)
        return hasSafety ? rect(10, 10, 40, 40) : rect(10, 900, 40, 40)
      }
      if (this.matches?.('.visual-layout-surface')) return rect(0, 0, 1280, 720)
      return rect(10, 10, 100, 40)
    }
    try {
      const view = render(<VisualLayoutView layout={completePlayerLayout()} layoutRef="test/layouts/oscillating" surface="player" params={{}} callbacks={completeCallbacks()} previewWidth={1280} />)
      await flushAudit()
      const maxDepthErrors = errorSpy.mock.calls.filter(args => args.some(arg => String(arg).includes('Maximum update depth')))
      expect(maxDepthErrors).toHaveLength(0)
      // Must settle in the safe state with the safety play button accessible.
      expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:play"]') !== null).toBe(true)

      // An echo ResizeObserver tick with identical geometry must not reopen the loop.
      act(() => {
        for (const instance of resizeMock.instances) instance.callback([], {} as ResizeObserver)
      })
      await flushAudit()
      expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:play"]') !== null).toBe(true)

      // Once the control is genuinely visible even without the safety toolbar
      // (after a real layout/size update), an external ResizeObserver event
      // clears the safety rail cleanly.
      Element.prototype.getBoundingClientRect = function (this: Element) {
        if (this.matches?.('.visual-layout-surface')) return rect(0, 0, 1280, 740)
        return rect(10, 10, 40, 40)
      }
      act(() => {
        for (const instance of resizeMock.instances) instance.callback([], {} as ResizeObserver)
      })
      await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls') === null).toBe(true))
      view.unmount()
    } finally {
      Element.prototype.getBoundingClientRect = originalRect
      Object.defineProperty(window, 'innerWidth', {configurable: true, value: previousInnerWidth})
      Object.defineProperty(window, 'innerHeight', {configurable: true, value: previousInnerHeight})
      errorSpy.mockRestore()
    }
  })

  test('switching between layouts with identical node keys never leaks stale audit failures', async () => {
    const originalRect = Element.prototype.getBoundingClientRect
    const previousInnerHeight = window.innerHeight
    const previousInnerWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', {configurable: true, value: 1280})
    Object.defineProperty(window, 'innerHeight', {configurable: true, value: 720})
    let failLayoutA = true
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if (failLayoutA && this.matches?.('[data-focus="visual:favorite"]') && !this.closest('.visual-layout-safety-controls')) {
        return rect(0, 950, 40, 40)
      }
      if (this.matches?.('.visual-layout-surface')) return rect(0, 0, 1280, 720)
      return rect(10, 10, 40, 40)
    }
    try {
      const layout = completePlayerLayout()
      const view = render(<VisualLayoutView layout={layout} layoutRef="alpha.pkg/layouts/player" surface="player" params={{}} callbacks={completeCallbacks()} previewWidth={1280} />)
      await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:favorite"]') !== null).toBe(true))

      failLayoutA = false
      const infos: {readonly safety: {readonly shown: boolean}}[] = []
      view.rerender(<VisualLayoutView layout={layout} layoutRef="beta.pkg/layouts/player" surface="player" params={{}} callbacks={completeCallbacks()} previewWidth={1280} onMountInfo={info => infos.push(info)} />)
      // Stale audit failure from alpha must not be reported for beta.
      expect(infos.every(info => info.safety.shown === false)).toBe(true)
      await waitFor(() => expect(view.container.querySelector('.visual-layout-safety-controls') === null).toBe(true))
      view.unmount()
    } finally {
      Element.prototype.getBoundingClientRect = originalRect
      Object.defineProperty(window, 'innerWidth', {configurable: true, value: previousInnerWidth})
      Object.defineProperty(window, 'innerHeight', {configurable: true, value: previousInnerHeight})
    }
  })
})

describe('R54 preview audit isolation and cleanup', () => {
  test('preview mode ignores off-viewport scrolling and outer dialog opacity while keeping inner checks strict', () => {
    const outer = document.createElement('div')
    outer.style.opacity = '0'
    outer.style.overflow = 'auto'
    outer.getBoundingClientRect = () => rect(0, 0, 390, 844)
    const surface = document.createElement('div')
    surface.getBoundingClientRect = () => rect(12, -500, 366, 380)
    const okButton = document.createElement('button')
    okButton.setAttribute('data-visual-mount', 'ok:1')
    okButton.getBoundingClientRect = () => rect(20, -480, 40, 40)
    const innerHidden = document.createElement('button')
    innerHidden.setAttribute('data-visual-mount', 'hidden:1')
    innerHidden.style.opacity = '0'
    innerHidden.getBoundingClientRect = () => rect(80, -480, 40, 40)
    surface.append(okButton, innerHidden)
    outer.appendChild(surface)
    document.body.appendChild(outer)
    const previousInnerWidth = window.innerWidth
    const previousInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', {configurable: true, value: 390})
    Object.defineProperty(window, 'innerHeight', {configurable: true, value: 844})
    try {
      const checks: LayoutMountCheck[] = [
        {key: 'ok', control: 'playPause', capability: 'play', actions: ['player.toggle'], source: 'layout', params: {}, nodeKey: 'n1', kind: 'control', mountId: 'ok:1', interactive: true, capabilityActive: true, declaredAvailable: true, authorize: () => true},
        {key: 'hidden', control: 'favorite', capability: 'favorite', actions: ['player.favorite'], source: 'layout', params: {}, nodeKey: 'n2', kind: 'control', mountId: 'hidden:1', interactive: true, capabilityActive: true, declaredAvailable: true, authorize: () => true}
      ]
      // Preview: off-viewport okButton stays usable, outer opacity=0 ignored, inner opacity=0 still caught.
      const previewResults = auditLayoutMounts(surface, checks, {ignoreViewport: true, ignoreOuterOpacity: true})
      expect(previewResults.get('ok')?.effective).toBe(true)
      expect(previewResults.get('hidden')?.effective).toBe(false)

      const inner = document.createElement('div')
      inner.style.overflow = 'hidden'
      inner.getBoundingClientRect = () => rect(100, -400, 50, 50)
      surface.appendChild(inner)
      inner.appendChild(okButton)
      expect(auditLayoutMounts(surface, checks, {ignoreViewport: true, ignoreOuterOpacity: true}).get('ok')?.effective).toBe(false)
      surface.appendChild(okButton)

      // Real player: strict outer opacity=0 and viewport checks remain intact.
      const liveResults = auditLayoutMounts(surface, checks)
      expect(liveResults.get('ok')?.effective).toBe(false)
      expect(liveResults.get('hidden')?.effective).toBe(false)
    } finally {
      outer.remove()
      Object.defineProperty(window, 'innerWidth', {configurable: true, value: previousInnerWidth})
      Object.defineProperty(window, 'innerHeight', {configurable: true, value: previousInnerHeight})
    }
  })

  test('unauthorized and inactive layouts do not leak surface style overrides or layout tokens', async () => {
    const layout = completePlayerLayout()
    const entry: VisualEffectiveEntry = {
      target: 'layout:player',
      kind: 'plugin',
      source: 'global',
      reference: 'leak.pkg/layouts/player',
      plugin: 'leak.pkg',
      category: 'layouts',
      id: 'player',
      title: 'Leaking',
      digest: 'd1',
      document: layout as unknown as Readonly<Record<string, unknown>>
    }
    const snapshot = snapshotWith([entry], {revision: 99})
    const appearance = resolveVisualEffectiveAppearance(snapshot, emptyState(snapshot).composition)
    const themedAppearance = {
      ...appearance,
      styles: {
        'layout:player': [
          {layoutTarget: 'layout:player', layoutRef: 'leak.pkg/layouts/player', node: 'player.root', part: 'surface', property: 'background', value: '#0c2238'},
          {layoutTarget: 'layout:player', layoutRef: 'leak.pkg/layouts/player', node: 'player.root', part: 'surface', property: 'color', value: '#c80a0a'}
        ]
      }
    }
    const view = render(<VisualLayoutViewReadOnly layout={layout} layoutRef="leak.pkg/layouts/player" surface="player" params={{accent: '#ff0055'}} appearance={themedAppearance} authorized={false} />)
    const surface = view.container.querySelector('.visual-layout-surface') as HTMLElement
    expect(surface.style.background).toBe('')
    expect(surface.style.color).toBe('')
    expect(surface.style.getPropertyValue('--layout-accent')).toBe('')
    view.unmount()

    const stopHost = installVisualHost({
      storage: {getItem: () => null, setItem: () => undefined, removeItem: () => undefined},
      loadDocument: async () => {
        throw new Error('not_found')
      }
    })
    try {
      await refreshVisualExtensions([], {platform: 'macos', device: 'desktop', reducedMotion: false})
      await whenVisualSelectionSettled()
      const inactiveView = render(<VisualLayoutView layout={layout} layoutRef="builtin/player@1" surface="player" params={{accent: '#ff0055'}} appearance={themedAppearance} inactive callbacks={completeCallbacks()} previewWidth={1280} />)
      const inactiveSurface = inactiveView.container.querySelector('.visual-layout-surface') as HTMLElement
      expect(inactiveSurface.style.background).toBe('')
      expect(inactiveSurface.style.color).toBe('')
      expect(inactiveSurface.style.getPropertyValue('--layout-accent')).toBe('')
      inactiveView.unmount()
    } finally {
      stopHost()
    }
  })

  test('LayoutNavigator clears active pointer drag state on pointercancel', () => {
    playerFixture.reset({
      queue: [1, 2, 3, 4, 5].map(n => ({id: `track:${n}`, title: `曲目 ${n}`, artist: '测试歌手', coverUrl: 'data:image/svg+xml,<svg/>', liked: false, durationSeconds: 120}))
    })
    const config = {
      initial: 'queue' as const,
      input: 'nav.input',
      display: 'nav.display',
      heading: 'nav.heading',
      axis: 'vertical' as const,
      step: 0.1,
      pages: {
        queue: {select: 'confirm' as const},
        lyrics: {menu: 'queue' as const}
      }
    }
    function NavigatorHost() {
      const playback = usePreviewVisualPlayback()
      return (
        <VisualPlaybackProvider playback={playback}>
          <LayoutNavigator config={config} preview={false} guard={() => true}>
            <NavigationInput id="nav.input">
              <span />
            </NavigationInput>
          </LayoutNavigator>
        </VisualPlaybackProvider>
      )
    }
    const picker = render(<NavigatorHost />)
    const slider = picker.container.querySelector('.presentation-picker') as HTMLElement
    expect(slider !== null).toBe(true)
    slider.setPointerCapture = () => undefined
    slider.hasPointerCapture = () => true
    slider.getBoundingClientRect = () => rect(0, 0, 100, 100)
    const initial = slider.getAttribute('aria-valuenow')
    const makePointer = (type: string, clientY: number) => {
      const event = new window.MouseEvent(type, {bubbles: true, cancelable: true, clientX: 50, clientY})
      Object.defineProperties(event, {isPrimary: {value: true}, pointerId: {value: 1}})
      return event
    }
    fireEvent(slider, makePointer('pointerdown', 50))
    fireEvent(slider, makePointer('pointermove', 70))
    expect(slider.getAttribute('aria-valuenow')).not.toBe(initial)
    const afterMove = slider.getAttribute('aria-valuenow')
    fireEvent(slider, makePointer('pointercancel', 70))
    fireEvent(slider, makePointer('pointermove', 120))
    expect(slider.getAttribute('aria-valuenow')).toBe(afterMove)
    expect(playerFixture.calls).toEqual([])
    picker.unmount()
  })

  test('switching layouts with identical layoutRef and different digest resets presentation boundary', async () => {
    const layout = {
      ...completePlayerLayout(),
      presentation: {
        rules: [{part: 'surface' as const, set: {color: '#0a141e'}}]
      }
    }
    const makeEntry = (digest: string): VisualEffectiveEntry => ({
      target: 'layout:player',
      kind: 'plugin',
      source: 'global',
      reference: 'pkg/layouts/player',
      plugin: 'pkg',
      category: 'layouts',
      id: 'player',
      title: 'Test',
      digest,
      document: layout as unknown as Readonly<Record<string, unknown>>
    })
    const view = render(<VisualLayoutView layout={layout} layoutRef="pkg/layouts/player" layoutEntry={makeEntry('digest-1')} surface="player" params={{}} preview callbacks={completeCallbacks()} previewWidth={1280} />)
    const firstBoundary = view.container.querySelector('.presentation-boundary') as HTMLElement
    const firstStyle = firstBoundary.querySelector('style')
    view.rerender(<VisualLayoutView layout={layout} layoutRef="pkg/layouts/player" layoutEntry={makeEntry('digest-2')} surface="player" params={{}} preview callbacks={completeCallbacks()} previewWidth={1280} />)
    const secondBoundary = view.container.querySelector('.presentation-boundary') as HTMLElement
    const secondStyle = secondBoundary.querySelector('style')
    expect(secondBoundary !== firstBoundary).toBe(true)
    expect(secondStyle !== firstStyle).toBe(true)
    view.unmount()
  })
})

describe('R54 no lyrics, long title, reduced motion, font/safe-area and short landscape parity', () => {
  test('explicit null lyrics shows placeholder in both preview and live layout view', () => {
    const snapshot = snapshotWith()
    const state = emptyState(snapshot)
    const preview = render(<CompositionPreview snapshot={snapshot} state={state} device="desktop" target="layout:player" lyrics={null} />)
    expect(preview.container.querySelector('.visual-layout-lyrics-placeholder') !== null).toBe(true)
    expect(preview.container.querySelector('.composition-preview-lyrics') === null).toBe(true)
    preview.unmount()

    const live = render(<VisualLayoutView layout={completePlayerLayout()} layoutRef="test/layouts/null-lyrics" surface="player" params={{}} lyrics={null} preview callbacks={completeCallbacks()} previewWidth={1280} />)
    expect(live.container.querySelector('.visual-layout-lyrics-placeholder') !== null).toBe(true)
    live.unmount()
  })

  test('preview stays isolated and skips path decorations when reducedMotion is enabled', () => {
    const effectDoc = {
      schema: 1,
      platforms: allPlatforms,
      capabilities: ['visual.effects'],
      driver: 'lyrics.line',
      paths: [{id: 'arc', type: 'quadratic', from: [0, 50], control: [50, 10], to: [100, 50]}],
      tracks: [
        {
          target: 'text.line',
          property: 'opacity',
          keys: [
            {at: 0, value: 0.5},
            {at: 1, value: 1}
          ]
        }
      ]
    }
    const effectEntry: VisualEffectiveEntry = {
      target: 'region:lyrics.path',
      kind: 'plugin',
      source: 'global',
      reference: 'fx.pkg/effects/path',
      plugin: 'fx.pkg',
      category: 'effects',
      id: 'path',
      title: '路径歌词',
      digest: 'fx-digest',
      document: effectDoc
    }
    const snapshot = snapshotWith([effectEntry], {reducedMotion: true})
    const state = emptyState(snapshot)
    const view = render(<CompositionPreview snapshot={snapshot} state={state} device="desktop" target="layout:player" />)
    expect(view.container.querySelector('[data-stage-typography="path"]') === null).toBe(true)
    expect(view.container.querySelector('.composition-preview-lyrics')?.getAttribute('data-lyric-stage')).toBeNull()
    expect(playerFixture.hookCalls).toBe(0)
    expect(playerFixture.calls).toEqual([])
    expect(runtime.invokeCalls).toBe(0)
    view.unmount()
  })

  test('preview and editor CSS align short landscape fallback height, short mobile dock bottom, long titles and wrapping', () => {
    const editorCss = postcss.parse(readFileSync(join(process.cwd(), 'src/styles/composition-editor.css'), 'utf8'))
    const shortLandscapeDecls: {selector: string; values: Record<string, string>}[] = []
    editorCss.walkAtRules('media', at => {
      if (!/max-height\s*:\s*520px/.test(at.params)) return
      at.walkRules(rule => {
        shortLandscapeDecls.push({selector: normalizedSelector(rule.selector), values: declarations(rule)})
      })
    })
    const shortFallback = shortLandscapeDecls.find(entry => entry.selector.split(',').some(selector => selector.trim() === '.composition-preview-frame'))
    const floating = shortLandscapeDecls.find(entry => entry.selector.includes("[data-preview-target='floating-lyrics']"))
    expect(shortFallback?.values['--composition-preview-fallback-height']).toBe('280px')
    expect(floating?.values['--composition-preview-fallback-height']).toBe('220px')
    expect(shortLandscapeDecls.indexOf(floating!)).toBeGreaterThan(shortLandscapeDecls.indexOf(shortFallback!))

    const previewCss = postcss.parse(readFileSync(join(process.cwd(), 'src/features/settings/composition-preview.css'), 'utf8'))
    const previewRules: {selector: string; values: Record<string, string>}[] = []
    previewCss.walkRules(rule => {
      previewRules.push({selector: normalizedSelector(rule.selector), values: declarations(rule)})
    })
    const titleTrack = previewRules.find(entry => entry.selector.endsWith('.lyrics-track-title .lyrics-title-track.visual-host-title'))
    expect(titleTrack?.values).toMatchObject({'min-width': '0', 'max-width': '100%'})
    const titleStrong = previewRules.find(entry => entry.selector.endsWith('.lyrics-track-title .lyrics-title-track.visual-host-title strong'))
    expect(titleStrong?.values).toMatchObject({'min-width': '0', 'max-width': '100%'})
    const lyricPara = previewRules.find(entry => entry.selector.endsWith('.composition-preview-lyrics p'))
    expect(lyricPara?.values).toMatchObject({'min-width': '0', 'overflow-wrap': 'break-word'})

    const shortMobileRules: {selector: string; values: Record<string, string>}[] = []
    previewCss.walkAtRules('media', at => {
      if (!/max-width\s*:\s*960px/.test(at.params) || !/max-height\s*:\s*700px/.test(at.params)) return
      at.walkRules(rule => {
        shortMobileRules.push({selector: normalizedSelector(rule.selector), values: declarations(rule)})
      })
    })
    const shortMobileLyrics = shortMobileRules.find(entry => entry.selector.includes('.mobile-player-surface') && entry.selector.endsWith('.lyrics-view'))
    expect(shortMobileLyrics?.values.bottom).toBe('calc(78px + var(--layout-safe-bottom, 0px))')

    const visualCss = postcss.parse(readFileSync(join(process.cwd(), 'src/styles/visual-composition.css'), 'utf8'))
    let placeholderValues: Record<string, string> | undefined
    visualCss.walkRules(rule => {
      if (normalizedSelector(rule.selector) === '.visual-layout-lyrics-placeholder') placeholderValues = declarations(rule)
    })
    expect(placeholderValues).toMatchObject({'min-width': '0', 'max-width': '100%', 'overflow-wrap': 'break-word'})

    const collectionsCss = postcss.parse(readFileSync(join(process.cwd(), 'src/styles/collections.css'), 'utf8'))
    const dialogInputRules: string[] = []
    collectionsCss.walkRules(rule => {
      const sel = normalizedSelector(rule.selector)
      if (sel.includes('.collection-dialog input:where(')) dialogInputRules.push(sel)
    })
    expect(dialogInputRules.length).toBeGreaterThan(0)
    expect(dialogInputRules.every(sel => sel.includes(':not([type=range])'))).toBe(true)

    const mobileTouchAreas = ['.composition-header', '.composition-footer', '.composition-presets', '.composition-picker', '.composition-inspector', '.composition-stage-state', '.composition-missing']
    const expectedMobileTargetSelectors = [...mobileTouchAreas.flatMap(area => [`.composition-editor ${area} .ui-btn`, `.composition-editor ${area} button`]), ".composition-editor .composition-picker input[type='range']", ".composition-editor .composition-inspector input[type='range']"]
    const mobile44pxSelectors: string[] = []
    editorCss.walkAtRules('media', at => {
      if (!/max-width\s*:\s*960px/.test(at.params) || !/pointer\s*:\s*coarse/.test(at.params)) return
      at.walkRules(rule => {
        if (declarations(rule)['min-height'] !== '44px') return
        for (const rawPart of normalizedSelector(rule.selector).split(',')) {
          const part = rawPart.trim()
          if (part) mobile44pxSelectors.push(part)
        }
      })
    })
    expect(mobile44pxSelectors.length).toBeGreaterThanOrEqual(expectedMobileTargetSelectors.length)
    for (const selector of expectedMobileTargetSelectors) {
      expect(mobile44pxSelectors).toContain(selector)
    }
    expect(mobile44pxSelectors.some(sel => sel.startsWith('.composition-editor .ui-btn'))).toBe(false)
    expect(mobile44pxSelectors.some(sel => sel.startsWith('.composition-editor button'))).toBe(false)
    expect(mobile44pxSelectors.some(sel => sel.startsWith(".composition-editor input[type='range']"))).toBe(false)
    expect(mobile44pxSelectors.some(sel => sel.includes(':not('))).toBe(false)
  })

  test('VisualLayoutView propagates safe area custom properties onto the surface root', () => {
    const previousTop = document.documentElement.style.getPropertyValue('--safe-area-top')
    const previousBottom = document.documentElement.style.getPropertyValue('--safe-area-bottom')
    document.documentElement.style.setProperty('--safe-area-top', '24px')
    document.documentElement.style.setProperty('--safe-area-bottom', '34px')
    try {
      const view = render(<VisualLayoutView layout={completePlayerLayout()} layoutRef="test/layouts/safe-area" surface="player" params={{}} preview callbacks={completeCallbacks()} previewWidth={390} />)
      const surface = view.container.querySelector('.visual-layout-surface') as HTMLElement
      expect(surface.style.getPropertyValue('--layout-safe-top')).toBe('24px')
      expect(surface.style.getPropertyValue('--layout-safe-bottom')).toBe('34px')
      view.unmount()
    } finally {
      if (previousTop) document.documentElement.style.setProperty('--safe-area-top', previousTop)
      else document.documentElement.style.removeProperty('--safe-area-top')
      if (previousBottom) document.documentElement.style.setProperty('--safe-area-bottom', previousBottom)
      else document.documentElement.style.removeProperty('--safe-area-bottom')
    }
  })

  test('CompositionPreview follows live window orientation only for current phone/tablet/desktop player surfaces', () => {
    const previousInnerWidth = window.innerWidth
    const previousInnerHeight = window.innerHeight
    const setViewport = (width: number, height: number) => {
      Object.defineProperty(window, 'innerWidth', {configurable: true, value: width})
      Object.defineProperty(window, 'innerHeight', {configurable: true, value: height})
    }
    const snapshot = snapshotWith()
    const state = emptyState(snapshot)
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    setViewport(844, 390)
    try {
      const view = render(<CompositionPreview snapshot={snapshot} state={state} device="phone" target="layout:player" currentDevice />)
      const frame = () => view.container.querySelector('.composition-preview-frame') as HTMLElement
      expect(frame().getAttribute('data-preview-device')).toBe('phone')
      expect(frame().getAttribute('data-preview-width')).toBe('844')
      expect(frame().getAttribute('data-preview-height')).toBe('390')
      expect(addSpy.mock.calls.some(([type]) => type === 'resize')).toBe(true)

      act(() => {
        setViewport(390, 844)
        window.dispatchEvent(new Event('resize'))
      })
      expect(frame().getAttribute('data-preview-device')).toBe('phone')
      expect(frame().getAttribute('data-preview-width')).toBe('390')
      expect(frame().getAttribute('data-preview-height')).toBe('844')

      // Special window keeps fixed sample even on current device.
      view.rerender(<CompositionPreview snapshot={snapshot} state={state} device="phone" target="layout:mini-player-window" currentDevice />)
      expect(frame().getAttribute('data-preview-width')).toBe('480')
      expect(frame().getAttribute('data-preview-height')).toBe('72')

      // Cross-device preview keeps fixed sample dimensions even while window is landscape.
      setViewport(844, 390)
      view.rerender(<CompositionPreview snapshot={snapshot} state={state} device="phone" target="layout:player" currentDevice={false} />)
      expect(frame().getAttribute('data-preview-device')).toBe('phone')
      expect(frame().getAttribute('data-preview-width')).toBe('390')
      expect(frame().getAttribute('data-preview-height')).toBe('844')

      view.unmount()
      expect(removeSpy.mock.calls.some(([type]) => type === 'resize')).toBe(true)
    } finally {
      addSpy.mockRestore()
      removeSpy.mockRestore()
      setViewport(previousInnerWidth, previousInnerHeight)
    }
  })
})
