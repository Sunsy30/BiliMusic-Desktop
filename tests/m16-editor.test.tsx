// @vitest-environment jsdom
import {useState} from 'react'
import {cleanup, fireEvent, render, waitFor} from '@testing-library/react'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'

const playerFixture = vi.hoisted(() => {
  const calls: string[] = []
  const listeners = new Set<() => void>()
  const state: Record<string, unknown> = {
    current: {id: 'track:1', title: '测试曲', artist: '歌手', coverUrl: 'data:image/svg+xml,<svg/>', liked: false, durationSeconds: 120},
    queue: [],
    status: 'playing',
    progressSeconds: 20,
    durationSeconds: 120,
    volume: 0.5,
    muted: false,
    queueOpen: false,
    shuffled: false,
    repeatMode: 'off',
    rate: 1
  }
  state.toggle = () => calls.push('toggle')
  state.next = async () => calls.push('next')
  state.previous = async () => calls.push('previous')
  state.toggleQueue = () => calls.push('toggleQueue')
  return {calls, listeners, state}
})

vi.mock('@tauri-apps/api/core', () => ({invoke: async () => null, isTauri: () => false}))
vi.mock('@tauri-apps/api/event', () => ({listen: async () => () => undefined, emitTo: async () => undefined}))
vi.mock('@tauri-apps/api/window', () => ({getCurrentWindow: () => ({startDragging: async () => undefined})}))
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
  usePlayerStore.subscribe = (listener: () => void) => {
    playerFixture.listeners.add(listener)
    return () => playerFixture.listeners.delete(listener)
  }
  return {usePlayerStore, logicalPlaybackIdentity: () => 'm16-preview-session', getPlayerReadonlyState: () => playerFixture.state, playbackClock: () => 20, playbackRates: [1], reloadCurrentAudioSource: () => undefined}
})

Object.defineProperty(globalThis, 'ResizeObserver', {
  configurable: true,
  writable: true,
  value: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

const {CompositionButtonBindingsPanel} = await import('../src/features/settings/CompositionButtonBindingsPanel')
const {CompositionPreview} = await import('../src/features/settings/CompositionPreview')
const {emptyVisualComposition} = await import('../src/features/visual/compositionModel')
const {assignAction, deriveHostButtonCapabilities, makeRegionPositionId, normalizeVisualIntents, resetButtonGroup, resetButtonSurface, resolveButtonBindings, restoreButtonPosition, visualCompositionState} = await import('../src/features/visual/index')
import type {VisualCompositionState, VisualLayoutNode, VisualSelectionSnapshot} from '../src/features/visual/index'

const PLAYER_LAYOUT: VisualLayoutNode = {
  type: 'column',
  id: 'stage',
  children: [
    {
      type: 'row',
      children: [
        {type: 'region', id: 'player.back', accept: 'control'},
        {type: 'region', id: 'player.title', accept: 'title', grow: 1},
        {type: 'region', id: 'player.favorite', accept: 'control'},
        {type: 'region', id: 'player.actions', accept: 'control'}
      ]
    },
    {type: 'region', id: 'player.lyrics', accept: 'text.line', grow: 1},
    {type: 'region', id: 'player.progress', accept: 'progress'},
    {
      type: 'row',
      children: [
        {type: 'region', id: 'player.mode', accept: 'control'},
        {type: 'region', id: 'player.transport', accept: 'control', grow: 1},
        {type: 'region', id: 'player.queue', accept: 'control'}
      ]
    }
  ]
}
const makeModel = (state: VisualCompositionState) =>
  resolveButtonBindings({
    surface: 'player',
    layoutRoot: PLAYER_LAYOUT,
    layoutRef: 'builtin/player@1',
    compositionRef: 'bilimusic-examples.dream/presets/player',
    composition: state.composition,
    scope: 'global',
    capabilities: deriveHostButtonCapabilities('player', undefined, {hasTrack: true, preview: true})
  })
const makeSnapshot = (): VisualSelectionSnapshot => ({revision: 1, platform: 'macos', device: 'desktop', reducedMotion: false, intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}}), entries: [], byTarget: {}, conflicts: []})

function Harness({onChange}: Readonly<{onChange: () => void}>) {
  const [state, setState] = useState<VisualCompositionState>(() => visualCompositionState(normalizeVisualIntents(undefined), emptyVisualComposition()))
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const [token, setToken] = useState(0)
  const model = makeModel(state)
  return (
    <CompositionButtonBindingsPanel
      model={model}
      targetLabel="完整播放页"
      selectedPositionId={selected}
      focusPickerToken={token}
      readOnly={false}
      onSelectPosition={id => {
        setSelected(id)
        if (id) setToken(value => value + 1)
      }}
      onAssign={(positionId, actionId, options) => {
        const result = assignAction(state, {model, positionId, actionId, ...options})
        if (result.ok && result.changed) {
          setState(result.state)
          onChange()
        }
        return result
      }}
      onRestorePosition={(positionId, options) => {
        const result = restoreButtonPosition(state, model, positionId, options)
        if (result.ok && result.changed) setState(result.state)
        return result
      }}
      onResetGroup={group => setState(resetButtonGroup(state, model, group))}
      onResetSurface={() => setState(resetButtonSurface(state, model))}
    />
  )
}

beforeEach(() => {
  playerFixture.calls.length = 0
})
afterEach(() => cleanup())

describe('m16 editor panel and preview isolation', () => {
  test('inline picker handles selection, no-op, blank clear and Escape close', async () => {
    let changes = 0
    const view = render(
      <Harness
        onChange={() => {
          changes++
        }}
      />
    )
    const favId = makeRegionPositionId('player.favorite')
    const favRow = view.container.querySelector<HTMLButtonElement>(`[data-button-row="${favId}"]`)
    expect(favRow !== null).toBe(true)
    fireEvent.click(favRow!)
    expect(view.container.querySelector(`[data-button-picker="${favId}"]`) !== null).toBe(true)

    const sameOption = view.container.querySelector<HTMLButtonElement>('[data-button-option="favorite"]')
    expect(sameOption?.getAttribute('aria-selected')).toBe('true')
    fireEvent.click(sameOption!)
    expect(changes).toBe(0)
    await waitFor(() => expect(view.container.querySelector(`[data-button-picker="${favId}"]`) === null).toBe(true))

    fireEvent.click(favRow!)
    const blankOption = view.container.querySelector<HTMLButtonElement>('[data-button-option="__blank"]')
    expect(blankOption !== null).toBe(true)
    expect(blankOption?.querySelector('.composition-btn-option-title strong')?.textContent).toBe('空白')
    fireEvent.click(blankOption!)
    expect(changes).toBe(1)
    expect(favRow?.getAttribute('data-button-empty')).toBe('true')

    fireEvent.click(favRow!)
    const reopened = view.container.querySelector<HTMLElement>(`[data-button-picker="${favId}"]`)
    expect(reopened !== null).toBe(true)
    fireEvent.keyDown(reopened!, {key: 'Escape'})
    expect(view.container.querySelector(`[data-button-picker="${favId}"]`) === null).toBe(true)
    expect(changes).toBe(1)
  })

  test('binding the sleep action previews an isolated timer without controlling real playback', () => {
    const snapshot = makeSnapshot()
    const state = visualCompositionState(snapshot.intents, emptyVisualComposition())
    const result = assignAction(state, {model: makeModel(state), positionId: makeRegionPositionId('player.favorite'), actionId: 'sleepTimer'})
    if (!result.ok) throw Error('Cannot assign timer')
    const model = makeModel(result.state)
    expect(model.occupiedByAction.has('sleepTimer')).toBe(true)
    const view = render(<CompositionPreview snapshot={snapshot} state={result.state} device="desktop" target="layout:player" buttonBindingEditing buttonBindings={model} />)
    expect(view.container.querySelector('.lyrics-sleep-status')?.textContent).toBe('15:00')
    expect(playerFixture.calls).toHaveLength(0)
  })

  test('preview editing hit layer isolates playback and dispatches position selection', () => {
    const snapshot = makeSnapshot()
    const state = visualCompositionState(snapshot.intents, emptyVisualComposition())
    const model = makeModel(state)
    const favId = makeRegionPositionId('player.favorite')
    const picked: string[] = []
    const view = render(<CompositionPreview snapshot={snapshot} state={state} device="desktop" target="layout:player" buttonBindingEditing buttonBindings={model} onSelectButtonPosition={id => picked.push(id)} />)
    const hitLayer = view.container.querySelector<HTMLElement>('[data-button-hit-layer="true"]')
    expect(hitLayer !== null && view.container.querySelector('[data-button-hit-mode="active"]') !== null).toBe(true)
    const targetNode = view.container.querySelector<HTMLElement>(`[data-button-position="${favId}"]`)
    expect(targetNode !== null).toBe(true)
    if (targetNode) targetNode.getBoundingClientRect = () => ({left: 10, top: 10, right: 50, bottom: 50, width: 40, height: 40, x: 10, y: 10, toJSON: () => ({})})
    fireEvent.click(hitLayer!, {clientX: 25, clientY: 25})
    expect(picked).toEqual([favId])
    expect(playerFixture.calls.length).toBe(0)
    view.rerender(<CompositionPreview snapshot={snapshot} state={state} device="desktop" target="layout:player" buttonBindingEditing={false} buttonBindings={model} />)
    expect(view.container.querySelector('[data-button-hit-layer="true"]') === null).toBe(true)
  })
})
