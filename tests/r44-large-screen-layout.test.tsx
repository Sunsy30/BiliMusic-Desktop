// @vitest-environment jsdom
import {readFile} from 'node:fs/promises'
import {useEffect, useState} from 'react'
import {act, cleanup, fireEvent, render, waitFor} from '@testing-library/react'
import {afterEach, describe, expect, test, vi} from 'vitest'

type PlayerCall = [string, ...unknown[]]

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
      current: {id: 'track:1', title: '大屏曲目', artist: '车机歌手', coverUrl: 'data:image/svg+xml,<svg/>', liked: false},
      queue: [
        {id: 'track:1', title: '大屏曲目', liked: false},
        {id: 'track:2', title: '下一首', liked: false}
      ],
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

const {compileVisualLayout, expandVisualLayoutDocument, getVisualBuiltinLayout} = await import('../src/features/visual/layout')
const {resolveVisualSurfaceLayout} = await import('../src/features/visual/layoutSurface')
const {VisualLayoutView, VisualSurfaceLayout} = await import('../src/features/visual/VisualLayoutView')
import type {VisualHostSlots, VisualLayoutMountInfo} from '../src/features/visual/VisualLayoutView'
import type {VisualEffectiveEntry, VisualSelectionSnapshot} from '../src/features/visual/rules'

const platforms = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']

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

function SlotProbe({name, onMount}: {readonly name: string; readonly onMount?: () => void}) {
  const [value, setValue] = useState('')
  const [clock] = useState(() => `large-clock-${name}-${Math.random()}`)
  useEffect(() => {
    onMount?.()
  }, [onMount])
  return (
    <div data-testid={`${name}-probe`}>
      <input aria-label={`${name}输入`} value={value} onChange={event => setValue(event.target.value)} />
      <output data-testid={`${name}-clock`}>{clock}</output>
    </div>
  )
}

afterEach(() => {
  cleanup()
})

describe('R44 large-screen unified layout integration', () => {
  test('built-in catalog splits the large-screen page into replaceable regions without a whole-page wrapper', () => {
    const large = getVisualBuiltinLayout('large-screen')
    expect(large).toBeDefined()
    expect(compileVisualLayout(large?.document).ok).toBe(true)
    const ids = large!.regions.map(region => region.id)
    expect(ids).toEqual(
      expect.arrayContaining([
        'player.back',
        'player.heading',
        'player.toolbar',
        'player.queue',
        'player.replace_video',
        'player.lyrics_toggle',
        'player.cover',
        'player.title',
        'player.progress',
        'player.transport',
        'player.error',
        'player.lyrics',
        'player.lyrics_progress',
        'player.favorite',
        'player.mode',
        'player.collection',
        'player.lyrics_queue',
        'player.lyrics_chapter',
        'player.actions',
        'player.volume',
        'player.lyrics_transport',
        'player.lyrics_tools',
        'player.lyrics_error'
      ])
    )
    expect(ids).not.toEqual(['player.main'])
    expect(large?.document.root.id).toBe('large.player')
    expect(resolveVisualSurfaceLayout(undefined, undefined, 'large-screen')?.layoutRef).toBe('builtin/large-screen@1')

    const derived = expandVisualLayoutDocument({
      schema: 1,
      surface: 'large-screen',
      base: 'builtin/large-screen@1',
      adjustments: [{op: 'replace', region: 'player.mode', node: {type: 'component', ref: 'host/controls/mode'}}],
      capabilities: ['visual.layout']
    })
    expect(derived.ok).toBe(true)
  })

  test('built-in large-screen mounts host slots in independent regions with once-only playback commands and no duplicate safety rail', async () => {
    playerFixture.reset()
    const calls: string[] = []
    const infos: VisualLayoutMountInfo[] = []
    const slots: VisualHostSlots = {
      back: (
        <button type="button" data-testid="large-back" onClick={() => calls.push('back')}>
          返回
        </button>
      ),
      title: <SlotProbe name="large-title" />,
      favorite: (
        <button type="button" data-testid="large-favorite" onClick={() => calls.push('favorite')}>
          喜欢
        </button>
      ),
      mode: (
        <button type="button" data-testid="large-mode" onClick={() => calls.push('mode')}>
          模式
        </button>
      ),
      toolbar: (
        <button type="button" data-testid="large-chapter" onClick={() => calls.push('chapter')}>
          章节
        </button>
      ),
      queue: (
        <button type="button" data-testid="large-queue" onClick={() => calls.push('queue')}>
          队列
        </button>
      ),
      lyrics_toggle: (
        <button type="button" data-testid="large-lyrics-toggle" onClick={() => calls.push('lyrics')}>
          歌词
        </button>
      ),
      cover: <SlotProbe name="large-cover" />,
      lyrics: <SlotProbe name="large-lyrics" />,
      progress: (
        <button type="button" data-testid="large-progress" onClick={() => calls.push('progress')}>
          进度
        </button>
      ),
      transport: (
        <>
          <button type="button" aria-label="上一首" onClick={() => calls.push('previous')} />
          <button type="button" aria-label="暂停" onClick={() => calls.push('toggle')} />
          <button type="button" aria-label="下一首" onClick={() => calls.push('next')} />
        </>
      ),
      collection: (
        <button type="button" data-testid="large-collection" onClick={() => calls.push('collection')}>
          选集
        </button>
      ),
      actions: <SlotProbe name="large-actions" />,
      volume: null,
      lyrics_tools: <SlotProbe name="large-tools" />
    }
    const view = render(
      <VisualSurfaceLayout
        surface="large-screen"
        slots={slots}
        callbacks={{
          onBack: () => calls.push('back-callback'),
          onQueue: () => calls.push('queue-callback'),
          onFavorite: () => calls.push('favorite-callback'),
          onDisplayToggle: () => calls.push('display-toggle')
        }}
        previewWidth={1280}
        onMountInfo={info => infos.push(info)}
      />
    )
    expect(view.container.querySelector('.visual-layout-surface[data-visual-layout="large-screen"]')).not.toBeNull()
    for (const [region, testId] of [
      ['player.back', 'large-back'],
      ['player.title', 'large-title-probe'],
      ['player.favorite', 'large-favorite'],
      ['player.mode', 'large-mode'],
      ['player.toolbar', 'large-chapter'],
      ['player.queue', 'large-queue'],
      ['player.lyrics_toggle', 'large-lyrics-toggle'],
      ['player.cover', 'large-cover-probe'],
      ['player.lyrics', 'large-lyrics-probe'],
      ['player.progress', 'large-progress'],
      ['player.actions', 'large-actions-probe']
    ]) {
      expect(view.container.querySelector(`[data-region="${region}"] [data-testid="${testId}"]`), region).not.toBeNull()
    }
    expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
    await waitFor(() => expect(infos.length).toBeGreaterThan(0))
    const info = infos.at(-1)
    expect(info?.layoutRef).toBe('builtin/large-screen@1')
    expect(info?.origin).toBe('builtin-default')
    expect(info?.capabilities).toEqual(expect.arrayContaining(['back', 'previous', 'play', 'next', 'favorite', 'lyrics', 'queue', 'seek']))
    expect(info?.capabilities).not.toContain('volume')
    expect(info?.requiredCapabilities).not.toContain('volume')
    expect(info?.safety.shown).toBe(false)
    expect(info?.regions.map(region => region.id)).toEqual(expect.arrayContaining(['player.back', 'player.title', 'player.favorite', 'player.mode', 'player.queue', 'player.cover', 'player.lyrics', 'player.progress', 'player.transport']))

    fireEvent.click(view.getByRole('button', {name: '暂停'}))
    fireEvent.click(view.getByRole('button', {name: '上一首'}))
    fireEvent.click(view.getByRole('button', {name: '下一首'}))
    fireEvent.click(view.getByTestId('large-favorite'))
    fireEvent.click(view.getByTestId('large-mode'))
    fireEvent.click(view.getByTestId('large-queue'))
    fireEvent.click(view.getByTestId('large-back'))
    expect(playerFixture.calls).toEqual([])
    expect(calls).toEqual(['toggle', 'previous', 'next', 'favorite', 'mode', 'queue', 'back'])
    view.unmount()
  })

  test('derived replacement keeps the video slot, focus and host clocks stable without a duplicate safety rail', async () => {
    playerFixture.reset()
    let mounts = 0
    const cover = <SlotProbe name="derived-cover" onMount={() => mounts++} />
    const lyrics = <SlotProbe name="derived-lyrics" />
    const title = <SlotProbe name="derived-title" />
    const transport = (
      <>
        <button type="button" aria-label="上一首" onClick={() => undefined} />
        <button type="button" aria-label="暂停" onClick={() => undefined} />
        <button type="button" aria-label="下一首" onClick={() => undefined} />
      </>
    )
    const derived = expandVisualLayoutDocument({
      schema: 1,
      surface: 'large-screen',
      base: 'builtin/large-screen@1',
      adjustments: [{op: 'replace', region: 'player.mode', node: {type: 'component', ref: 'host/controls/mode'}}],
      capabilities: ['visual.layout']
    })
    expect(derived.ok).toBe(true)
    if (!derived.ok) return
    const slots: VisualHostSlots = {
      back: <button type="button">返回</button>,
      title,
      favorite: <button type="button">喜欢</button>,
      toolbar: <button type="button">章节</button>,
      queue: <button type="button">队列</button>,
      collection: <button type="button">选集</button>,
      lyrics_toggle: <button type="button">歌词</button>,
      cover,
      lyrics,
      progress: <button type="button">进度</button>,
      transport,
      actions: <SlotProbe name="derived-actions" />,
      volume: null,
      lyrics_tools: <SlotProbe name="derived-tools" />
    }
    const callbacks = {onBack: () => undefined, onQueue: () => undefined, onFavorite: () => undefined, onDisplayToggle: () => undefined}
    const view = render(
      <VisualLayoutView
        layout={derived.document}
        layoutRef="thirdparty.derived/layouts/large"
        layoutEntry={{target: 'layout:large-screen', kind: 'builtin', source: 'builtin', reference: 'thirdparty.derived/layouts/large'}}
        surface="large-screen"
        params={{}}
        slots={slots}
        callbacks={callbacks}
        chapters={[]}
        previewWidth={1280}
      />
    )
    expect(view.container.querySelector('[data-ref="host/controls/mode"]')).not.toBeNull()
    expect(view.getByTestId('derived-cover-probe')).toBeTruthy()
    expect(view.getByTestId('derived-lyrics-probe')).toBeTruthy()
    expect(view.getByTestId('derived-title-probe')).toBeTruthy()
    expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
    const input = view.getByLabelText('derived-title输入') as HTMLInputElement
    input.focus()
    fireEvent.change(input, {target: {value: '保持焦点'}})
    const titleProbe = view.getByTestId('derived-title-probe')
    const titleClock = view.getByTestId('derived-title-clock').textContent
    expect(mounts).toBe(1)
    act(() => {
      playerFixture.replace({progressSeconds: 85})
    })
    expect(view.getByTestId('derived-title-probe')).toBe(titleProbe)
    expect(view.getByTestId('derived-title-clock').textContent).toBe(titleClock)
    expect(input.value).toBe('保持焦点')
    expect(document.activeElement).toBe(input)
    expect(mounts).toBe(1)
    view.unmount()
  })

  test('external large-screen layouts use generic host controls and revoked layouts never mount host slots', () => {
    playerFixture.reset()
    const document = {
      schema: 1,
      surface: 'large-screen',
      platforms,
      capabilities: ['visual.layout'],
      root: {
        type: 'column',
        children: [
          {type: 'region', id: 'player.back', accept: 'control'},
          {type: 'region', id: 'player.cover', accept: 'artwork'},
          {type: 'region', id: 'player.lyrics', accept: 'text.line'},
          {type: 'region', id: 'player.progress', accept: 'progress'},
          {type: 'region', id: 'player.transport', accept: 'control'}
        ]
      }
    }
    const compiled = compileVisualLayout(document)
    expect(compiled.ok).toBe(true)
    if (!compiled.ok) return
    const external = render(<VisualLayoutView layout={compiled.layout} layoutRef="test.pkg/layouts/large" surface="large-screen" params={{}} callbacks={{onBack: () => undefined, onQueue: () => undefined, onFavorite: () => undefined}} previewWidth={1280} />)
    expect(external.container.querySelector('[data-region="player.transport"] .visual-host-control')).not.toBeNull()
    expect(external.container.querySelector('[data-region="player.progress"] .visual-host-progress')).not.toBeNull()
    expect(external.container.querySelector('.visual-layout-safety-controls')).not.toBeNull()
    external.unmount()

    const entry: VisualEffectiveEntry = {
      target: 'layout:large-screen',
      kind: 'plugin',
      source: 'global',
      reference: 'test.pkg/layouts/large',
      plugin: 'test.pkg',
      category: 'layouts',
      id: 'large',
      title: '大屏',
      digest: 'digest',
      document
    }
    const revoked = render(
      <VisualLayoutView
        snapshot={snapshotWithEntries([entry])}
        layout={compiled.layout}
        layoutRef="test.pkg/layouts/large"
        layoutEntry={entry}
        surface="large-screen"
        params={{}}
        slots={{title: <SlotProbe name="revoked-title" />, cover: <SlotProbe name="revoked-cover" />}}
        callbacks={{onBack: () => undefined, onQueue: () => undefined, onFavorite: () => undefined}}
        previewWidth={1280}
      />
    )
    expect(revoked.queryByTestId('revoked-title-probe')).toBeNull()
    expect(revoked.queryByTestId('revoked-cover-probe')).toBeNull()
    expect(revoked.container.querySelector('.visual-layout-safety-controls')).not.toBeNull()
    revoked.unmount()
  })

  test('Player wiring resolves the large-screen surface with a safe built-in fallback and no phone stylesheet dependency', async () => {
    const player = await readFile('src/large-screen/Player.tsx', 'utf8')
    const main = await readFile('src/large-screen/main.tsx', 'utf8')
    expect(player).toContain("resolveVisualSurfaceLayout(visualSelection, visualComposition, 'large-screen')")
    expect(player).toContain("resolveVisualSurfaceLayout(undefined, visualComposition, 'large-screen')")
    expect(player).toContain('VisualLayoutView')
    expect(player).toContain('builtin-large-layout')
    expect(player).toContain('external-large-layout')
    expect(player).toContain('BUILTIN_LARGE_NODE_CLASSES')
    expect(player).not.toContain('../app/')
    expect(main).not.toContain('../app/')
    expect(main).not.toContain('visual-composition.css')
  })
})
