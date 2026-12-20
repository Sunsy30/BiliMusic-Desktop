// @vitest-environment jsdom
import {cleanup, fireEvent, render, waitFor} from '@testing-library/react'
import {afterEach, expect, test, vi} from 'vitest'
import type {FloatingLyricsLayout} from '../src/features/lyrics/floatingLyricsLayout'
import type {VisualLayoutDocument, VisualLayoutNode} from '../src/features/visual/layout'
import type {VisualDocumentLoader} from '../src/features/visual/host'
import type {VisualEffectiveEntry, VisualSelectionSnapshot} from '../src/features/visual/rules'

type PlayerMockTrack = {id: string; title: string; artist: string; coverUrl: string; liked: boolean}

type PlayerMockState = {
  current: PlayerMockTrack
  status: string
  progressSeconds: number
  durationSeconds: number
  volume: number
  muted: boolean
  queueOpen: boolean
  shuffled: boolean
  repeatMode: string
  rate: number
  calls: unknown[]
  session: number
  previous: () => void
  next: () => void
  toggle: () => void
  toggleQueue: () => void
  seek: (seconds: number) => void
  setVolume: (value: number) => void
  cyclePlaybackMode: () => void
}

const mocks = vi.hoisted(() => {
  const state: PlayerMockState = {
    current: {id: 'track:r40', title: '有标题的曲目', artist: '测试歌手', coverUrl: '', liked: false},
    status: 'playing',
    progressSeconds: 12,
    durationSeconds: 120,
    volume: 0.5,
    muted: false,
    queueOpen: false,
    shuffled: false,
    repeatMode: 'off',
    rate: 1,
    calls: [],
    session: 0,
    previous: () => {
      state.calls.push('previous')
    },
    next: () => {
      state.calls.push('next')
    },
    toggle: () => {
      state.calls.push('toggle')
    },
    toggleQueue: () => {
      state.calls.push('toggleQueue')
    },
    seek: (seconds: number) => {
      state.calls.push(['seek', seconds])
    },
    setVolume: (value: number) => {
      state.calls.push(['volume', value])
    },
    cyclePlaybackMode: () => {
      state.calls.push('cycle')
    }
  }
  const listeners = new Set<() => void>()
  const hooks: ((state: PlayerMockState) => unknown)[] = []
  const usePlayerStore = Object.assign(
    (selector: (state: PlayerMockState) => unknown) => {
      hooks.push(selector)
      return selector(state)
    },
    {
      getState: () => state,
      setState: (patch: Partial<PlayerMockState> | ((state: PlayerMockState) => Partial<PlayerMockState>)) => {
        Object.assign(state, typeof patch === 'function' ? patch(state) : patch)
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }
    }
  )
  return {state, listeners, hooks, usePlayerStore}
})

vi.mock('../src/features/player/playerStore', () => ({
  logicalPlaybackIdentity: () => mocks.state.session,
  usePlayerStore: mocks.usePlayerStore
}))

const {VisualLayoutView} = await import('../src/features/visual/VisualLayoutView')
const visualHost = await import('../src/features/visual/index')
const {resolveVisualSurfaceLayout} = await import('../src/features/visual/layoutSurface')
const {FloatingLyricsLayoutPreview} = await import('../src/features/lyrics/FloatingLyricsLayoutView')
const {collectLayoutRegions, expandVisualLayoutDocument} = await import('../src/features/visual/layout')

const PLATFORMS = ['macos', 'windows', 'linux', 'ios', 'android', 'harmony']

function resetPlayer() {
  Object.assign(mocks.state, {
    status: 'playing',
    progressSeconds: 12,
    durationSeconds: 120,
    volume: 0.5,
    queueOpen: false,
    shuffled: false,
    repeatMode: 'off',
    rate: 1,
    calls: [],
    previous: () => {
      mocks.state.calls.push('previous')
    },
    next: () => {
      mocks.state.calls.push('next')
    },
    toggle: () => {
      mocks.state.calls.push('toggle')
    },
    toggleQueue: () => {
      mocks.state.calls.push('toggleQueue')
    },
    seek: (seconds: number) => {
      mocks.state.calls.push(['seek', seconds])
    },
    setVolume: (value: number) => {
      mocks.state.calls.push(['volume', value])
    },
    cyclePlaybackMode: () => {
      mocks.state.calls.push('cycle')
    }
  })
}

function derivedDocument(surface: string, adjustments: readonly unknown[]) {
  return {schema: 1, surface, base: `builtin/${surface}@1`, adjustments, platforms: PLATFORMS, capabilities: ['visual.layout']}
}

function expandedDocument(surface: string, adjustments: readonly unknown[]): VisualLayoutDocument {
  const expanded = expandVisualLayoutDocument(derivedDocument(surface, adjustments))
  expect(expanded.ok).toBe(true)
  if (!expanded.ok) throw new Error('派生布局展开失败')
  return expanded.document
}

function layoutSnapshot(document: VisualLayoutDocument, extraEntries: readonly VisualEffectiveEntry[] = []): VisualSelectionSnapshot {
  const layoutEntry: VisualEffectiveEntry = {
    target: 'layout:player',
    kind: 'plugin',
    source: 'global',
    reference: 'test.pkg/layouts/derived',
    plugin: 'test.pkg',
    category: 'layouts',
    id: 'derived',
    title: '隐藏测试',
    digest: 'digest-r40',
    document: document as unknown as Readonly<Record<string, unknown>>
  }
  const entries = [layoutEntry, ...extraEntries]
  return {
    revision: 1,
    platform: 'macos',
    device: 'desktop',
    reducedMotion: false,
    intents: {version: 1, regions: {}, devices: {}, global: {}},
    entries,
    byTarget: Object.fromEntries(entries.map(entry => [entry.target, entry])),
    conflicts: []
  }
}

function memoryStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  const values = new Map<string, string>()
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, String(value))
    },
    removeItem: key => {
      values.delete(key)
    }
  }
}

afterEach(() => cleanup())

test('hide removes a titled region from live and preview rendering and restores it when undone', () => {
  resetPlayer()
  const hidden = expandedDocument('player', [{op: 'hide', region: 'player.title'}])
  const binding: VisualEffectiveEntry = {target: 'region:player.title', kind: 'host', source: 'global', reference: 'host/controls/title', hostControl: 'title'}
  const hiddenSnapshot = layoutSnapshot(hidden, [binding])
  const hiddenView = render(<VisualLayoutView snapshot={hiddenSnapshot} layout={hidden} layoutRef="test.pkg/layouts/derived" surface="player" preview previewWidth={390} lyrics={<div data-testid="lyrics">歌词</div>} />)
  expect(hiddenView.container.querySelectorAll('[data-region="player.title"]').length).toBe(0)
  expect((hiddenView.container.textContent ?? '').includes('有标题的曲目')).toBe(false)
  expect(hiddenView.container.querySelector('[data-focus="visual:play"]') !== null).toBe(true)
  expect(hiddenSnapshot.byTarget['region:player.title'] === binding).toBe(true)
  expect(hiddenSnapshot.byTarget['region:player.title'].reference).toBe('host/controls/title')
  const titleNode = collectLayoutRegions(hidden.root).find(region => region.id === 'player.title')
  expect(titleNode?.hidden).toBe(true)
  expect(titleNode?.node.accept).toBe('title')
  hiddenView.unmount()

  const restored = expandedDocument('player', [])
  const restoredView = render(<VisualLayoutView snapshot={layoutSnapshot(restored, [binding])} layout={restored} layoutRef="test.pkg/layouts/derived" surface="player" preview previewWidth={390} lyrics={<div>歌词</div>} />)
  expect(restoredView.container.querySelectorAll('[data-region="player.title"]').length).toBe(1)
  expect(restoredView.container.querySelector('[data-region="player.title"]')?.textContent?.includes('有标题的曲目')).toBe(true)
  restoredView.unmount()
})

test('hide keeps the original optional declaration and binding while suppressing bound content', async () => {
  resetPlayer()
  const manifest = {
    id: 'test.pkg',
    version: '1.0.0',
    hostApiVersion: 2,
    platforms: PLATFORMS,
    permissions: [],
    dependencies: [],
    contributes: {
      layouts: [{id: 'derived', title: '隐藏测试', entry: 'layouts/derived.json'}]
    }
  }
  const documents = new Map([['test.pkg/layouts/derived', {digest: 'digest-r40', document: derivedDocument('player', [{op: 'hide', region: 'player.accessory'}])}]])
  const loadDocument: VisualDocumentLoader = async request => {
    const found = documents.get(`${request.pluginId}/${request.category}/${request.id}`)
    if (!found) throw Object.assign(new Error('not found'), {code: 'not_found'})
    return {digest: found.digest, document: structuredClone(found.document)}
  }
  const stop = visualHost.installVisualHost({storage: memoryStorage(), loadDocument})
  try {
    await visualHost.refreshVisualExtensions([{manifest, grants: [], digest: 'digest-r40'}] as never, {platform: 'macos', device: 'desktop', reducedMotion: false})
    await visualHost.setVisualPreference({scope: 'global', target: 'layout:player', choice: 'test.pkg/layouts/derived'})
    await visualHost.setVisualPreference({scope: 'region', target: 'region:player.accessory', choice: 'host/controls/title'})
    await visualHost.whenVisualSelectionSettled()

    const hiddenSnapshot = visualHost.getVisualSelection()
    expect(visualHost.isVisualSelectionCurrent(hiddenSnapshot)).toBe(true)
    expect(hiddenSnapshot.byTarget['region:player.accessory']).toMatchObject({kind: 'host', reference: 'host/controls/title', hostControl: 'title'})
    const hiddenResolved = resolveVisualSurfaceLayout(hiddenSnapshot, undefined, 'player')
    expect(hiddenResolved?.origin).toBe('selection')
    expect(hiddenResolved?.layoutRef).toBe('test.pkg/layouts/derived')
    expect(hiddenResolved?.entry.kind).toBe('plugin')
    if (!hiddenResolved) throw new Error('隐藏派生布局解析失败')
    const hiddenAccessory = collectLayoutRegions(hiddenResolved.layout.root).find(region => region.id === 'player.accessory')
    expect(hiddenAccessory?.hidden).toBe(true)
    expect(hiddenAccessory?.optional).toBe(true)
    expect(hiddenAccessory?.node.optional).toBe(true)
    const hiddenView = render(<VisualLayoutView snapshot={hiddenSnapshot} layout={hiddenResolved.layout} layoutRef={hiddenResolved.layoutRef} layoutEntry={hiddenResolved.entry} origin={hiddenResolved.origin} surface={hiddenResolved.surface} params={hiddenResolved.params} previewWidth={390} lyrics={<div>歌词</div>} />)
    expect(hiddenView.container.querySelector('[data-layout-recovery]') === null).toBe(true)
    expect(hiddenView.container.querySelector('[data-focus="visual:recovery-restore"]') === null).toBe(true)
    expect(hiddenView.container.querySelectorAll('[data-region="player.accessory"]').length).toBe(0)
    expect(hiddenSnapshot.byTarget['region:player.accessory']?.reference).toBe('host/controls/title')
    hiddenView.unmount()

    documents.set('test.pkg/layouts/derived', {digest: 'digest-r40-restored', document: derivedDocument('player', [])})
    await visualHost.refreshVisualExtensions([{manifest: {...manifest, version: '1.0.1'}, grants: [], digest: 'digest-r40-restored'}] as never, {platform: 'macos', device: 'desktop', reducedMotion: false})
    await visualHost.whenVisualSelectionSettled()
    const restoredSnapshot = visualHost.getVisualSelection()
    expect(visualHost.isVisualSelectionCurrent(restoredSnapshot)).toBe(true)
    expect(visualHost.getVisualIntents().regions['region:player.accessory']).toEqual({kind: 'host', ref: 'host/controls/title'})
    expect(restoredSnapshot.byTarget['layout:player']).toMatchObject({kind: 'plugin', reference: 'test.pkg/layouts/derived'})
    expect(restoredSnapshot.byTarget['region:player.accessory']).toMatchObject({kind: 'host', reference: 'host/controls/title', hostControl: 'title'})
    const restoredResolved = resolveVisualSurfaceLayout(restoredSnapshot, undefined, 'player')
    expect(restoredResolved?.origin).toBe('selection')
    expect(restoredResolved?.layoutRef).toBe('test.pkg/layouts/derived')
    expect(restoredResolved?.entry.kind).toBe('plugin')
    if (!restoredResolved) throw new Error('恢复派生布局解析失败')
    const restoredView = render(
      <VisualLayoutView snapshot={restoredSnapshot} layout={restoredResolved.layout} layoutRef={restoredResolved.layoutRef} layoutEntry={restoredResolved.entry} origin={restoredResolved.origin} surface={restoredResolved.surface} params={restoredResolved.params} previewWidth={390} lyrics={<div>歌词</div>} />
    )
    expect(restoredView.container.querySelector('[data-layout-recovery]') === null).toBe(true)
    expect(restoredView.container.querySelector('[data-focus="visual:recovery-restore"]') === null).toBe(true)
    const accessory = restoredView.container.querySelector('[data-region="player.accessory"]')
    expect(accessory !== null).toBe(true)
    expect(accessory?.textContent?.includes('有标题的曲目')).toBe(true)
    restoredView.unmount()
  } finally {
    stop()
  }
})

test('hiding a transport region keeps required playback actions reachable through the safety rail', async () => {
  resetPlayer()
  const hidden = expandedDocument('player', [{op: 'hide', region: 'player.transport'}])
  const snapshot = layoutSnapshot(hidden)
  const view = render(<VisualLayoutView snapshot={snapshot} layout={hidden} layoutRef="test.pkg/layouts/derived" surface="player" preview previewWidth={390} lyrics={<div>歌词</div>} />)
  expect(view.container.querySelectorAll('[data-region="player.transport"]').length).toBe(0)
  expect(view.container.querySelector('.visual-layout-safety-controls') !== null).toBe(true)
  const play = view.getByRole('button', {name: '暂停'}) as HTMLButtonElement
  expect(play.disabled).toBe(false)
  fireEvent.click(play)
  await waitFor(() => {
    expect(view.queryByRole('button', {name: '播放'}) !== null).toBe(true)
  })
  expect(view.container.querySelector('[data-region="player.progress"]') !== null).toBe(true)
  expect(view.container.querySelector('[data-region="player.primary"]') === null).toBe(true)
  view.unmount()
})

test('floating lyrics preview skips a hidden title region and shows it again when the layout is no longer hidden', () => {
  const root: VisualLayoutNode = {
    type: 'column',
    children: [
      {type: 'region', id: 'lyrics.title', accept: 'title'},
      {type: 'region', id: 'lyrics.content', accept: ['text.line', 'text.word']}
    ]
  }
  const hiddenRoot: VisualLayoutNode = {
    ...root,
    children: (root.children ?? []).map(child => (child.type === 'region' && child.id === 'lyrics.title' ? {...child, hidden: true} : child))
  }
  const hiddenModel: FloatingLyricsLayout = {target: 'layout:floating-lyrics', source: 'global', reference: 'test.pkg/layouts/floating', plugin: 'test.pkg', id: 'floating', digest: 'digest-r40', root: hiddenRoot, widgets: []}
  const hiddenView = render(<FloatingLyricsLayoutPreview layout={hiddenModel} width={720} />)
  expect(hiddenView.container.querySelectorAll('.floating-layout-title').length).toBe(0)
  expect(hiddenView.container.querySelectorAll('[data-region="lyrics.title"]').length).toBe(0)
  expect(hiddenView.container.querySelectorAll('[data-region="lyrics.content"]').length).toBe(1)
  hiddenView.unmount()

  const restoredModel = {...hiddenModel, root}
  const restoredView = render(<FloatingLyricsLayoutPreview layout={restoredModel} width={720} />)
  expect(restoredView.container.querySelectorAll('.floating-layout-title').length).toBe(1)
  expect(restoredView.container.querySelector('.floating-layout-title')?.textContent?.includes('清梦测试曲')).toBe(true)
  restoredView.unmount()
})
