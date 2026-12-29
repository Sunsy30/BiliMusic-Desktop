// @vitest-environment jsdom
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {useEffect, useRef, useState} from 'react'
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
      current: {id: 'track:1', title: '测试曲目', artist: '测试歌手', coverUrl: 'data:image/svg+xml,<svg/>', liked: false},
      queue: [
        {id: 'track:1', title: '测试曲目', artist: '测试歌手', liked: false},
        {id: 'track:2', title: '下一首', artist: '测试歌手', liked: false}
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
  const fixture = {state, calls, listeners, notify, reset, replace, session: 0}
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
    logicalPlaybackIdentity: () => playerFixture.session,
    getPlayerReadonlyState: () => playerFixture.state,
    playbackClock: () => Number(playerFixture.state.progressSeconds ?? 0),
    playbackRates: [0.5, 1, 1.25, 1.5, 2],
    reloadCurrentAudioSource: () => undefined
  }
})

const {compileVisualLayout, collectLayoutRegions, expandVisualLayoutDocument, getVisualBuiltinLayout, resolveVisualBuiltinLayout, resolveVisualLayout} = await import('../src/features/visual/layout')
const {isBuiltinLayoutSurface, resolveVisualSurfaceLayout} = await import('../src/features/visual/layoutSurface')
const {normalizeVisualIntents, resolveVisualSelection} = await import('../src/features/visual/rules')
const {VisualLayoutView, VisualSurfaceLayout} = await import('../src/features/visual/VisualLayoutView')
const {HOST_SLOT_SPECS, resolveHostSlotSpec, resolveVisualRegionPlan} = await import('../src/features/visual/controlRegistry')
const visualHost = await import('../src/features/visual/index')
import type {VisualLayoutMountInfo, VisualHostSlots} from '../src/features/visual/VisualLayoutView'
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

function prepareVolumeSlider(element: HTMLElement) {
  element.getBoundingClientRect = () => ({left: 0, top: 0, width: 100, height: 36, right: 100, bottom: 36, x: 0, y: 0, toJSON: () => ({})})
  ;(element as HTMLElement & {setPointerCapture: () => void}).setPointerCapture = () => undefined
}

function customLayout(root: Record<string, unknown>, surface = 'player') {
  const compiled = compileVisualLayout({schema: 1, surface, platforms, capabilities: ['visual.layout'], root})
  if (!compiled.ok) throw new Error(compiled.reason)
  return compiled.layout
}

function snapshotWithEntries(entries: VisualEffectiveEntry[], extra: Partial<VisualSelectionSnapshot> = {}): VisualSelectionSnapshot {
  return {
    revision: 7,
    platform: 'macos',
    device: 'phone',
    reducedMotion: false,
    intents: {version: 1, regions: {}, devices: {}, global: {}},
    entries,
    byTarget: Object.fromEntries(entries.map(entry => [entry.target, entry])),
    conflicts: [],
    ...extra
  }
}

function SlotProbe({name, onMount, onRender}: {readonly name: string; readonly onMount?: () => void; readonly onRender?: () => void}) {
  const [value, setValue] = useState('')
  const [clock] = useState(() => `clock-${name}-${Math.random()}`)
  const video = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    onMount?.()
  }, [onMount])
  onRender?.()
  return (
    <div data-testid={`${name}-probe`}>
      {name === 'cover' && <video ref={video} data-testid="cover-video" src="blob:r42-video" />}
      <input aria-label={`${name}输入`} value={value} onChange={event => setValue(event.target.value)} />
      <output data-testid={`${name}-clock`}>{clock}</output>
    </div>
  )
}

async function readJson(relative: string) {
  return JSON.parse(await readFile(join(process.cwd(), 'plugins/visual', relative), 'utf8')) as Record<string, unknown>
}

function pluginManifest(overrides: Record<string, unknown> = {}) {
  return {
    id: 'test.pkg',
    version: '1.0.0',
    hostApiVersion: 2,
    platforms,
    entry: null,
    permissions: [],
    dependencies: [],
    contributes: {},
    ...overrides
  }
}

function fullLayout(surface = 'player', root: Record<string, unknown> = {type: 'column', children: [{type: 'region', id: 'player.lyrics', accept: 'text.line', optional: true}]}) {
  return {schema: 1, surface, platforms, capabilities: ['visual.layout'], root}
}

function memoryStorage() {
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

afterEach(() => {
  cleanup()
  playerFixture.session = 0
})

describe('R42 real built-in page tree and typed host slots', () => {
  test('compact defaults keep the comment action clear without an implicit or safety volume control', () => {
    playerFixture.reset()
    const comment = <button type="button">查看评论</button>
    for (const preview of [false, true]) {
      const view = render(<VisualSurfaceLayout surface="compact-player" preview={preview} previewWidth={390} slots={{meta_actions: comment, volume: preview ? undefined : <button className="compact-volume-toggle">音量</button>}} />)
      expect(view.getByRole('button', {name: '查看评论'})).toBeTruthy()
      expect(view.container.querySelectorAll('[data-region="player.volume"], [data-focus="visual:volume"], .compact-volume-toggle')).toHaveLength(0)
      view.unmount()
    }
    const snapshot = snapshotWithEntries([{target: 'region:player.volume', source: 'region', kind: 'host', reference: 'host/controls/volume'}], {platform: 'ios'})
    const view = render(<VisualSurfaceLayout surface="compact-player" snapshot={snapshot} preview previewWidth={320} />)
    expect(view.container.querySelectorAll('[data-region="player.volume"] [data-focus="visual:volume"]')).toHaveLength(1)
  })

  test('built-in player, lyrics and compact templates omit implicit volume in live and preview mounts', async () => {
    const callbacks = {onBack: () => undefined, onExpand: () => undefined, onQueue: () => undefined, onFavorite: () => undefined, onDisplayToggle: () => undefined}
    for (const surface of ['player', 'lyrics', 'compact-player'] as const) {
      playerFixture.reset()
      const platform = surface === 'compact-player' ? 'ios' : 'macos'
      const snapshot = snapshotWithEntries([], {platform, device: surface === 'compact-player' ? 'phone' : 'desktop'})
      for (const preview of [false, true]) {
        const infos: VisualLayoutMountInfo[] = []
        const view = render(
          <VisualSurfaceLayout
            surface={surface}
            snapshot={snapshot}
            preview={preview}
            previewWidth={surface === 'compact-player' ? 390 : 1280}
            slots={{
              volume: (
                <button type="button" className="compact-volume-toggle">
                  音量
                </button>
              )
            }}
            callbacks={callbacks}
            onMountInfo={info => infos.push(info)}
          />
        )
        expect(view.container.querySelectorAll(`[data-region="player.volume"], [data-focus="visual:volume"], .compact-volume-toggle`), surface).toHaveLength(0)
        expect(view.queryAllByRole('slider', {name: '音量'}), surface).toHaveLength(0)
        await waitFor(() => expect(infos.length).toBeGreaterThan(0))
        const info = infos.at(-1)
        expect(info?.requiredCapabilities, surface).not.toContain('volume')
        expect(info?.capabilities, surface).not.toContain('volume')
        expect(info?.safety.shown, surface).toBe(false)
        expect(view.container.querySelector('.visual-layout-safety-controls'), surface).toBeNull()
        view.unmount()
      }
    }
  })

  test('derived player, lyrics and compact templates omit implicit volume in live and preview mounts', () => {
    const callbacks = {onBack: () => undefined, onExpand: () => undefined, onQueue: () => undefined, onFavorite: () => undefined, onDisplayToggle: () => undefined}
    for (const surface of ['player', 'lyrics', 'compact-player'] as const) {
      playerFixture.reset()
      const derived = expandVisualLayoutDocument({
        schema: 1,
        surface,
        base: `builtin/${surface}@1`,
        adjustments: [{op: 'replace', region: 'player.mode', node: {type: 'component', ref: 'host/controls/mode'}}],
        capabilities: ['visual.layout']
      })
      expect(derived.ok, surface).toBe(true)
      if (!derived.ok) continue
      const layoutRef = `test.pkg/layouts/${surface}`
      const entry: VisualEffectiveEntry = {
        target: `layout:${surface}`,
        kind: 'plugin',
        source: 'global',
        reference: layoutRef,
        plugin: 'test.pkg',
        category: 'layouts',
        id: surface,
        title: '派生页面',
        digest: 'derived-digest',
        document: derived.document,
        base: derived.base
      }
      for (const preview of [false, true]) {
        const view = render(
          <VisualLayoutView
            layout={derived.document}
            layoutRef={layoutRef}
            layoutEntry={entry}
            origin="selection"
            surface={surface}
            params={{}}
            slots={{
              volume: (
                <button type="button" className="compact-volume-toggle">
                  音量
                </button>
              )
            }}
            callbacks={callbacks}
            preview={preview}
            previewWidth={surface === 'compact-player' ? 390 : 1280}
          />
        )
        expect(view.container.querySelectorAll('[data-region="player.volume"], [data-focus="visual:volume"], .compact-volume-toggle'), surface).toHaveLength(0)
        expect(view.queryAllByRole('slider', {name: '音量'}), surface).toHaveLength(0)
        expect(view.container.querySelector('.visual-layout-safety-controls'), surface).toBeNull()
        view.unmount()
      }
    }
  })

  test('timer status follows the visible layout once and restores the brand without changing the seek target', () => {
    playerFixture.reset()
    const nodes = [
      {type: 'region', id: 'player.top', accept: 'title'},
      {type: 'region', id: 'player.title', accept: 'title'},
      {type: 'region', id: 'player.progress', accept: 'progress'}
    ]
    for (const preview of [true, false]) {
      for (const [index, node] of nodes.entries()) {
        const layout = customLayout({type: 'column', children: nodes.slice(index)})
        const tree = (active: boolean) => <VisualLayoutView layout={layout} layoutRef="builtin/player@1" surface="player" params={{}} slots={{top: <strong>BiliMusic</strong>, playbackStatus: active ? <span data-testid="timer">15:00</span> : null}} preview={preview} previewWidth={390} />
        const view = render(tree(true))
        expect(view.getByTestId('timer').closest('[data-region]')?.getAttribute('data-region')).toBe(node.id)
        const seek = view.container.querySelector('[data-region="player.progress"] input')
        expect(seek).not.toBeNull()
        view.rerender(tree(false))
        expect(view.queryByTestId('timer')).toBeNull()
        if (index === 0) expect(view.getByText('BiliMusic')).toBeTruthy()
        expect(view.container.querySelector('[data-region="player.progress"] input')).toBe(seek)
        view.unmount()
      }
    }
  })

  test('explicit host and built-in volume bindings stay available in player, lyrics and compact templates', async () => {
    const callbacks = {onBack: () => undefined, onExpand: () => undefined, onQueue: () => undefined, onFavorite: () => undefined, onDisplayToggle: () => undefined}
    for (const surface of ['player', 'lyrics', 'compact-player'] as const) {
      const platform = surface === 'compact-player' ? 'ios' : 'macos'
      for (const binding of [
        {target: 'region:player.volume', kind: 'host' as const, source: 'region' as const, reference: 'host/controls/volume', hostControl: 'volume'},
        {target: 'region:player.volume', kind: 'builtin' as const, source: 'region' as const}
      ]) {
        playerFixture.reset({volume: 0.5})
        const snapshot = snapshotWithEntries([binding], {platform, device: surface === 'compact-player' ? 'phone' : 'desktop'})
        const infos: VisualLayoutMountInfo[] = []
        const view = render(<VisualSurfaceLayout surface={surface} snapshot={snapshot} previewWidth={surface === 'compact-player' ? 390 : 1280} callbacks={callbacks} onMountInfo={info => infos.push(info)} />)
        const volume = view.container.querySelector('[data-region="player.volume"] [data-focus="visual:volume"]') as HTMLInputElement
        expect(volume, surface).not.toBeNull()
        expect(view.container.querySelectorAll('[data-region="player.volume"] [data-focus="visual:volume"]'), surface).toHaveLength(1)
        fireEvent.change(volume, {target: {value: '0.8'}})
        expect(playerFixture.calls, surface).toEqual([['setVolume', 0.8]])
        await waitFor(() => expect(infos.length).toBeGreaterThan(0))
        expect(infos.at(-1)?.safety.shown, surface).toBe(false)
        expect(view.container.querySelector('.visual-layout-safety-controls'), surface).toBeNull()
        view.unmount()
      }
    }
  })

  test('explicit author turntable bindings stay authorized in player, lyrics and compact templates', async () => {
    const dial = await readJson('studio.split/widgets/dial.json')
    const widgetDocument = {...dial, surfaces: ['player', 'lyrics', 'compact-player']}
    const manifest = pluginManifest({
      permissions: [{name: 'player.control'}],
      contributes: {widgets: [{id: 'dial', title: '音量转盘', entry: 'widgets/dial.json'}]}
    })
    const callbacks = {onBack: () => undefined, onExpand: () => undefined, onQueue: () => undefined, onFavorite: () => undefined, onDisplayToggle: () => undefined}
    for (const surface of ['player', 'lyrics', 'compact-player'] as const) {
      playerFixture.reset({volume: 0.5})
      const context = surface === 'compact-player' ? {platform: 'ios', device: 'phone', reducedMotion: false} : {platform: 'macos', device: 'desktop', reducedMotion: false}
      const stop = visualHost.installVisualHost({
        storage: memoryStorage(),
        loadDocument: async request => {
          if (request.pluginId !== 'test.pkg' || request.category !== 'widgets' || request.id !== 'dial') throw Object.assign(new Error('not found'), {code: 'not_found'})
          return {digest: request.digest, document: structuredClone(widgetDocument)}
        }
      })
      try {
        await visualHost.refreshVisualExtensions([{manifest, grants: [{name: 'player.control'}], digest: 'dial-digest'} as never], context)
        await visualHost.setVisualPreference({scope: 'global', target: 'region:player.volume', choice: 'test.pkg/widgets/dial'})
        await visualHost.whenVisualSelectionSettled()
        const snapshot = visualHost.getVisualSelection()
        expect(snapshot.byTarget['region:player.volume']?.reference, surface).toBe('test.pkg/widgets/dial')
        const view = render(<VisualSurfaceLayout surface={surface} snapshot={snapshot} callbacks={callbacks} previewWidth={surface === 'compact-player' ? 390 : 1280} />)
        expect(view.container.querySelectorAll('[data-region="player.volume"] .visual-turntable'), surface).toHaveLength(1)
        expect(view.container.querySelectorAll('[data-region="player.volume"] input[aria-label="音量"]'), surface).toHaveLength(0)
        expect(view.container.querySelector('.visual-layout-safety-controls'), surface).toBeNull()
        const dialElement = view.container.querySelector('[data-focus="volume-dial"]') as HTMLElement
        fireEvent.keyDown(dialElement, {key: 'ArrowRight'})
        await waitFor(() => expect(view.container.querySelector('[data-focus="volume-dial"]')?.getAttribute('aria-valuenow'), surface).toBe('51'))
        expect(playerFixture.calls, surface).toEqual([['setVolume', 0.51]])

        await visualHost.refreshVisualExtensions([{manifest, grants: [], digest: 'dial-digest'} as never], context)
        await visualHost.whenVisualSelectionSettled()
        const revoked = visualHost.getVisualSelection()
        view.rerender(<VisualSurfaceLayout surface={surface} snapshot={revoked} callbacks={callbacks} previewWidth={surface === 'compact-player' ? 390 : 1280} />)
        expect(view.container.querySelector('.visual-turntable'), surface).toBeNull()
        expect(view.container.querySelector('[data-region="player.volume"]'), surface).toBeNull()
        expect(view.queryAllByRole('slider', {name: '音量'}), surface).toHaveLength(0)
        expect(view.container.querySelector('.visual-layout-safety-controls'), surface).toBeNull()
        view.unmount()
      } finally {
        stop()
      }
    }
  })

  test('other built-in surfaces keep their implicit volume behavior', () => {
    const callbacks = {onBack: () => undefined, onExpand: () => undefined, onQueue: () => undefined, onFavorite: () => undefined, onDisplayToggle: () => undefined}
    for (const surface of ['player-bar', 'mini-player', 'mini-player-window']) {
      const view = render(<VisualSurfaceLayout surface={surface} preview previewWidth={1280} callbacks={callbacks} />)
      expect(view.container.querySelector('[data-region="player.volume"]'), surface).not.toBeNull()
      expect(view.container.querySelectorAll('[data-region="player.volume"] input[aria-label="音量"]'), surface).toHaveLength(1)
      view.unmount()
    }
  })

  test('built-in player, lyrics and compact trees publish independently replaceable host regions', () => {
    const required = ['player.back', 'player.title', 'player.favorite', 'player.cover', 'player.lyrics', 'player.progress', 'player.actions', 'player.toolbar', 'player.mode', 'player.volume', 'player.queue', 'player.accessory']
    for (const surface of ['player', 'lyrics']) {
      const record = getVisualBuiltinLayout(surface)
      expect(record, surface).toBeDefined()
      expect(compileVisualLayout(record?.document).ok).toBe(true)
      const ids = collectLayoutRegions(record!.document.root).map(region => region.id)
      expect(ids, surface).toEqual(expect.arrayContaining([...required, 'player.transport', 'player.lyrics_toggle']))
      expect(record?.regions.map(region => region.id)).toEqual(expect.arrayContaining(ids))
    }
    const compact = getVisualBuiltinLayout('compact-player')
    expect(compact).toBeDefined()
    expect(compileVisualLayout(compact?.document).ok).toBe(true)
    const compactIds = collectLayoutRegions(compact!.document.root).map(region => region.id)
    expect(compactIds).toEqual(expect.arrayContaining(['player.back', 'player.actions', 'player.cover', 'player.title', 'player.favorite', 'player.lyrics', 'player.progress', 'player.previous', 'player.primary', 'player.next', 'player.queue', 'player.accessory']))
    expect(compact?.regions.find(region => region.id === 'player.primary')?.requiredAction).toBe('playPause')
    expect(resolveVisualRegionPlan('player.actions', ['control'])?.kind).toBe('slot')
    expect(resolveVisualRegionPlan('player.toolbar', ['control'])?.kind).toBe('slot')
    expect(resolveVisualRegionPlan('player.mode', ['control'])).toEqual({kind: 'control', control: 'mode'})
    expect(resolveVisualRegionPlan('player.previous', ['control'])).toEqual({kind: 'control', control: 'previous'})
    expect(resolveVisualRegionPlan('player.next', ['control'])).toEqual({kind: 'control', control: 'next'})
    expect(HOST_SLOT_SPECS.map(spec => spec.id)).toEqual(expect.arrayContaining(['top', 'back', 'title', 'favorite', 'actions', 'toolbar', 'cover', 'lyrics', 'progress', 'transport', 'volume', 'lyrics_toggle', 'queue', 'mode', 'primary']))
    expect(resolveHostSlotSpec('player.cover')?.controls).toEqual(['cover'])
    expect(resolveHostSlotSpec('player.lyrics')?.controls).toEqual([])

    const derived = expandVisualLayoutDocument({
      schema: 1,
      surface: 'player',
      base: 'builtin/player@1',
      adjustments: [
        {op: 'replace', region: 'player.cover', node: {type: 'region', id: 'player.cover', accept: 'widget', optional: true}},
        {op: 'replace', region: 'player.actions', node: {type: 'region', id: 'player.actions', accept: 'control', optional: true}},
        {op: 'hide', region: 'player.toolbar'}
      ],
      capabilities: ['visual.layout']
    })
    expect(derived.ok).toBe(true)
    if (!derived.ok) return
    const regions = collectLayoutRegions(derived.document.root)
    expect(regions.find(region => region.id === 'player.cover')?.accept).toBe('widget')
    expect(regions.find(region => region.id === 'player.toolbar')?.optional).toBe(true)
    expect(regions.map(region => region.id)).toEqual(expect.arrayContaining(['player.lyrics', 'player.progress', 'player.transport', 'player.queue']))
    const offlinePlayer = resolveVisualBuiltinLayout('player')
    expect(offlinePlayer.ok ? offlinePlayer.reference : offlinePlayer.reason).toBe('builtin/player@1')
    expect(resolveVisualLayout(undefined, 'layout:player')).toBeUndefined()
  })

  test('built-in default mounts top, cover, metadata, lyrics and action slots in separate regions with once-only commands', async () => {
    playerFixture.reset({status: 'playing'})
    const calls: string[] = []
    const infos: VisualLayoutMountInfo[] = []
    const slots: VisualHostSlots = {
      back: <SlotProbe name="back" />,
      title: <SlotProbe name="title" />,
      favorite: (
        <button type="button" data-testid="slot-favorite" onClick={() => calls.push('favorite')}>
          喜欢
        </button>
      ),
      actions: <SlotProbe name="actions" />,
      toolbar: <SlotProbe name="toolbar" />,
      cover: <SlotProbe name="cover" />,
      lyrics: <SlotProbe name="lyrics" />
    }
    const chapters = [
      {startMs: 0, title: 'Intro'},
      {startMs: 60000, title: 'Chorus'}
    ]
    const view = render(
      <VisualSurfaceLayout
        surface="player"
        slots={slots}
        callbacks={{
          onBack: () => calls.push('back'),
          onExpand: () => calls.push('expand'),
          onQueue: () => calls.push('queue'),
          onFavorite: () => calls.push('favorite-callback'),
          favoritePending: false
        }}
        chapters={chapters}
        previewWidth={1280}
        onMountInfo={info => infos.push(info)}
      />
    )
    expect(view.container.querySelector('.visual-layout-surface[data-visual-layout="player"]')).not.toBeNull()
    for (const name of ['back', 'title', 'favorite', 'actions', 'toolbar', 'cover', 'lyrics']) {
      expect(view.getByTestId(name === 'favorite' ? 'slot-favorite' : `${name}-probe`), name).toBeTruthy()
    }
    expect(view.container.querySelector('[data-region="player.cover"] [data-testid="cover-probe"]')).not.toBeNull()
    expect(view.container.querySelector('[data-region="player.lyrics"] [data-testid="lyrics-probe"]')).not.toBeNull()
    expect(view.container.querySelector('[data-region="player.title"] [data-testid="title-probe"]')).not.toBeNull()
    expect(view.container.querySelector('[data-region="player.actions"] [data-testid="actions-probe"]')).not.toBeNull()
    expect(view.container.querySelector('[data-region="player.toolbar"] [data-testid="toolbar-probe"]')).not.toBeNull()
    await waitFor(() => expect(infos.length).toBeGreaterThan(0))
    const info = infos.at(-1)
    expect(info?.layoutRef).toBe('builtin/player@1')
    expect(info?.origin).toBe('builtin-default')
    expect(info?.slots.map(slot => slot.slot)).toEqual(expect.arrayContaining(['back', 'title', 'favorite', 'actions', 'toolbar', 'cover', 'lyrics']))
    expect(info?.slots.filter(slot => slot.slot !== 'volume').every(slot => slot.provided)).toBe(true)
    expect(info?.slots.some(slot => slot.slot === 'volume' && slot.provided)).toBe(false)
    expect(info?.regions.map(region => region.id)).toEqual(expect.arrayContaining(['player.back', 'player.actions', 'player.favorite', 'player.cover', 'player.title', 'player.lyrics', 'player.progress', 'player.transport', 'player.queue']))
    expect(info?.capabilities).toEqual(expect.arrayContaining(['back', 'previous', 'play', 'next', 'favorite', 'lyrics', 'queue', 'seek']))
    expect(info?.capabilities).not.toContain('volume')
    expect(info?.regions.map(region => region.id)).not.toContain('player.volume')
    expect(view.container.querySelector('[data-region="player.volume"]')).toBeNull()
    expect(view.queryAllByRole('slider', {name: '音量'})).toHaveLength(0)
    expect(info?.safety.shown).toBe(false)
    expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()
    expect(view.container.querySelector('.chapter-seek')).not.toBeNull()

    fireEvent.click(view.getByRole('button', {name: '暂停'}))
    fireEvent.click(view.getByRole('button', {name: '上一首'}))
    fireEvent.click(view.getByRole('button', {name: '下一首'}))
    fireEvent.click(view.getByRole('button', {name: '播放队列'}))
    fireEvent.click(view.getByTestId('slot-favorite'))
    const slider = view.container.querySelector('.visual-host-progress input[aria-label="播放进度"]') as HTMLInputElement
    expect(slider).not.toBeNull()
    prepareRangeSlider(slider)
    fireEvent(slider, pointerEvent('pointerdown', 20, 10))
    fireEvent(slider, pointerEvent('pointermove', 80, 10))
    fireEvent(slider, pointerEvent('pointerup', 80, 10))
    expect(playerFixture.calls).toEqual([['toggle'], ['previous'], ['next'], ['seek', 80]])
    expect(calls.filter(item => item === 'favorite')).toEqual(['favorite'])
    view.unmount()
  })

  test('replacing an unrelated region keeps the video element, slot clock, focus and media ownership stable', async () => {
    playerFixture.reset({status: 'playing', progressSeconds: 30, durationSeconds: 100})
    let mounts = 0
    let renders = 0
    const cover = <SlotProbe name="cover" onMount={() => mounts++} onRender={() => renders++} />
    const lyrics = <SlotProbe name="lyrics" />
    const first = customLayout({
      type: 'column',
      children: [
        {type: 'region', id: 'player.cover', accept: 'artwork'},
        {type: 'region', id: 'player.lyrics', accept: 'text.line', grow: 1},
        {type: 'region', id: 'player.progress', accept: 'progress'},
        {type: 'region', id: 'player.favorite', accept: 'control'},
        {type: 'region', id: 'player.queue', accept: 'control'}
      ]
    })
    const callbacks = {onBack: () => undefined, onFavorite: () => undefined, onQueue: () => undefined}
    const view = render(<VisualLayoutView layout={first} layoutRef="builtin/player@1" surface="player" params={{}} slots={{cover, lyrics}} callbacks={callbacks} previewWidth={1280} />)
    const video = view.getByTestId('cover-video') as HTMLVideoElement
    const clock = view.getByTestId('cover-clock').textContent
    const input = view.getByLabelText('cover输入') as HTMLInputElement
    input.focus()
    fireEvent.change(input, {target: {value: '保持媒体'}})
    expect(mounts).toBe(1)
    const rendersBeforeSwap = renders

    const second = customLayout({
      type: 'column',
      children: [
        {type: 'region', id: 'player.cover', accept: 'artwork'},
        {type: 'region', id: 'player.lyrics', accept: 'text.line', grow: 1},
        {type: 'region', id: 'player.progress', accept: 'progress'},
        {type: 'region', id: 'player.favorite', accept: 'control'},
        {type: 'component', ref: 'host/controls/mode'}
      ]
    })
    view.rerender(<VisualLayoutView layout={second} layoutRef="thirdparty.derived/layouts/player" surface="player" params={{}} slots={{cover, lyrics}} callbacks={callbacks} previewWidth={1280} />)
    expect(view.getByTestId('cover-video')).toBe(video)
    expect(view.getByTestId('cover-clock').textContent).toBe(clock)
    expect(view.getByLabelText('cover输入')).toBe(input)
    expect(input.value).toBe('保持媒体')
    expect(document.activeElement).toBe(input)
    expect(mounts).toBe(1)
    expect(renders).toBe(rendersBeforeSwap)
    expect(view.container.querySelector('[data-focus="visual:mode"]')).not.toBeNull()

    fireEvent.click(view.getByRole('button', {name: '暂停'}))
    expect(playerFixture.calls).toEqual([['toggle']])
    act(() => {
      playerFixture.replace({progressSeconds: 90})
    })
    await waitFor(() => expect((view.container.querySelector('.visual-host-progress input[aria-label="播放进度"]') as HTMLInputElement).value).toBe('90'))
    expect(view.getByTestId('cover-video')).toBe(video)
    expect(mounts).toBe(1)
    view.unmount()
  })

  test('a legal widget binding replaces lyrics content while effects keep host lyrics, and forged host slots are rejected', async () => {
    playerFixture.reset({status: 'playing'})
    const dial = await readJson('studio.split/widgets/dial.json')
    const manifest = await readJson('studio.split/manifest.json')
    const widgetEntry: VisualEffectiveEntry = {
      target: 'region:player.lyrics',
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
    const compact = compileVisualLayout(getVisualBuiltinLayout('compact-player')?.document)
    expect(compact.ok).toBe(true)
    if (!compact.ok) return
    const widgetSnapshot = snapshotWithEntries([widgetEntry])
    const widgetView = render(<VisualLayoutView snapshot={widgetSnapshot} layout={compact.layout} layoutRef="builtin/compact-player@1" surface="compact-player" params={{}} slots={{lyrics: <div data-testid="host-lyrics" />}} preview previewManifestFor={() => manifest} previewWidth={390} />)
    expect(widgetView.container.querySelector('[data-region="player.lyrics"] [data-testid="host-lyrics"]')).toBeNull()
    expect(widgetView.container.querySelector('[data-region="player.lyrics"] .visual-turntable')).not.toBeNull()
    widgetView.unmount()

    const effectEntry: VisualEffectiveEntry = {
      target: 'region:player.lyrics',
      kind: 'plugin',
      source: 'preset',
      reference: 'luna.type/effects/word-highlight',
      plugin: 'luna.type',
      category: 'effects',
      id: 'word-highlight',
      title: '逐字高亮',
      digest: 'luna-digest',
      document: {schema: 1, match: {role: 'text.word'}, driver: 'lyrics.word', tracks: [{target: 'text.word', property: 'color', keys: [[0, '#ffffff']]}]}
    }
    const effectSnapshot = snapshotWithEntries([effectEntry])
    const effectView = render(<VisualLayoutView snapshot={effectSnapshot} layout={compact.layout} layoutRef="builtin/compact-player@1" surface="compact-player" params={{}} slots={{lyrics: <div data-testid="host-lyrics" />}} preview previewWidth={390} />)
    expect(effectView.container.querySelector('[data-region="player.lyrics"] [data-testid="host-lyrics"]')).not.toBeNull()
    effectView.unmount()

    const forgedLayout = customLayout({
      type: 'column',
      children: [
        {type: 'component', ref: 'host/slots/lyrics'},
        {type: 'component', ref: 'host/controls/secret'},
        {type: 'region', id: 'player.progress', accept: 'progress'}
      ]
    })
    const forgedView = render(<VisualLayoutView layout={forgedLayout} layoutRef="builtin/player@1" surface="player" params={{}} slots={{lyrics: <div data-testid="host-lyrics" />}} previewWidth={390} />)
    expect(forgedView.container.querySelector('[data-ref="host/slots/lyrics"]')).toBeNull()
    expect(forgedView.container.querySelector('[data-testid="host-lyrics"]')).toBeNull()
    expect(forgedView.container.querySelector('[data-ref="host/controls/secret"]')).toBeNull()
    forgedView.unmount()

    const nestedDocument = {
      ...dial,
      surfaces: ['player'],
      regions: ['player.accessory'],
      gestures: [],
      root: {type: 'column', children: [{type: 'region', id: 'player.lyrics', accept: 'text.line'}]}
    }
    const nestedEntry: VisualEffectiveEntry = {
      target: 'region:player.accessory',
      kind: 'plugin',
      source: 'preset',
      reference: 'studio.split/widgets/nested',
      plugin: 'studio.split',
      category: 'widgets',
      id: 'nested',
      title: '嵌套区域',
      digest: 'nested-digest',
      document: nestedDocument
    }
    const nestedLayout = customLayout({type: 'column', children: [{type: 'region', id: 'player.accessory', accept: 'widget'}]})
    const nestedView = render(<VisualLayoutView snapshot={snapshotWithEntries([nestedEntry])} layout={nestedLayout} layoutRef="builtin/player@1" surface="player" params={{}} slots={{lyrics: <div data-testid="host-lyrics" />}} preview previewManifestFor={() => manifest} previewWidth={390} />)
    expect(nestedView.container.querySelector('.visual-widget-standard')).not.toBeNull()
    expect(nestedView.container.querySelector('[data-testid="host-lyrics"]')).toBeNull()
    nestedView.unmount()
  })

  test('compact layout widgets keep dial and horizontal bar gestures in one control with one command per operation', async () => {
    playerFixture.reset({status: 'playing', volume: 0.5, progressSeconds: 30, durationSeconds: 100})
    const layout = await readJson('clear.dream/layouts/player.json')
    const widget = await readJson('clear.dream/widgets/turntable.json')
    const manifest = await readJson('clear.dream/manifest.json')
    const preset = await readJson('clear.dream/presets/player.json')
    const layoutEntry: VisualEffectiveEntry = {target: 'layout:player', kind: 'plugin', source: 'preset', reference: 'clear.dream/layouts/player', plugin: 'clear.dream', category: 'layouts', id: 'player', title: '清梦行舟', digest: 'clear-digest', document: layout}
    const widgetEntry: VisualEffectiveEntry = {target: 'region:player.accessory', kind: 'plugin', source: 'preset', reference: 'clear.dream/widgets/turntable', plugin: 'clear.dream', category: 'widgets', id: 'turntable', title: '清梦转盘', digest: 'clear-digest', document: widget}
    const snapshot = snapshotWithEntries([layoutEntry, widgetEntry])
    const infos: VisualLayoutMountInfo[] = []
    const compiled = compileVisualLayout(layout)
    if (!compiled.ok) throw new Error(compiled.reason)
    const view = render(
      <VisualLayoutView
        snapshot={snapshot}
        layout={compiled.layout}
        layoutRef="clear.dream/layouts/player"
        surface="compact-player"
        params={preset.params as Readonly<Record<string, unknown>>}
        lyrics={<div data-testid="compact-lyrics" />}
        previewManifestFor={() => manifest}
        previewWidth={320}
        onMountInfo={info => infos.push(info)}
        callbacks={{onBack: () => undefined, onFavorite: () => undefined, onQueue: () => undefined}}
      />
    )
    expect(view.container.querySelectorAll('.visual-volume-control')).toHaveLength(1)
    expect(view.container.querySelectorAll('[data-region="player.accessory"] .visual-volume-control')).toHaveLength(1)
    const dial = view.container.querySelector('[data-focus="volume-dial"]') as HTMLElement
    const slider = view.container.querySelector('[data-focus="volume-slider"]') as HTMLElement
    expect(dial).not.toBeNull()
    expect(slider).not.toBeNull()
    expect(dial.getAttribute('role')).toBe('slider')
    expect(slider.getAttribute('role')).toBe('slider')
    expect(slider.getAttribute('aria-orientation')).toBe('horizontal')
    await waitFor(() => expect(infos.length).toBeGreaterThan(0))
    const info = infos.at(-1)
    expect(info?.widgets).toHaveLength(1)
    expect(info?.widgets[0]?.controls).toEqual(['player.setVolume'])
    expect(info?.controls.filter(item => item.source === 'widget').map(item => item.control)).toEqual(['player.setVolume'])
    expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()

    fireEvent.keyDown(dial, {key: 'ArrowRight'})
    await waitFor(() => expect(dial.getAttribute('aria-valuenow')).toBe('51'))
    expect(playerFixture.calls).toEqual([['setVolume', 0.51]])
    expect(slider.getAttribute('aria-valuenow')).toBe('51')
    playerFixture.calls.length = 0

    prepareVolumeSlider(slider)
    fireEvent(slider, pointerEvent('pointerdown', 20, 18))
    fireEvent(slider, pointerEvent('pointermove', 70, 18))
    expect(slider.getAttribute('aria-valuenow')).toBe('70')
    expect(playerFixture.calls).toEqual([])
    fireEvent(slider, pointerEvent('pointercancel', 70, 18))
    expect(slider.getAttribute('aria-valuenow')).toBe('51')
    expect(playerFixture.calls).toEqual([])

    fireEvent(slider, pointerEvent('pointerdown', 20, 18))
    fireEvent(slider, pointerEvent('pointermove', 70, 18))
    fireEvent(slider, pointerEvent('pointerup', 70, 18))
    await waitFor(() => expect(playerFixture.calls).toEqual([['setVolume', 0.7]]))
    expect(slider.getAttribute('aria-valuenow')).toBe('70')
    expect(dial.getAttribute('aria-valuenow')).toBe('70')
    view.unmount()
  })

  test('compact mobile surfaces keep the cover backdrop below layout content with 44px touch targets', async () => {
    const [immersive, composition, backdrop] = await Promise.all([readFile(join(process.cwd(), 'src/styles/immersive.css'), 'utf8'), readFile(join(process.cwd(), 'src/styles/visual-composition.css'), 'utf8'), readFile(join(process.cwd(), 'src/features/lyrics/lyrics-backdrop.css'), 'utf8')])
    const rule = (css: string, selector: string) => {
      const start = css.indexOf(selector)
      expect(start, selector).toBeGreaterThanOrEqual(0)
      const open = css.indexOf('{', start)
      const close = css.indexOf('}', open)
      return css
        .slice(open + 1, close)
        .replace(/\s+/g, ' ')
        .replace(/:\s*/g, ': ')
        .trim()
    }
    const mobileBackdrop = rule(immersive, '.mobile-player-surface.lyrics-immersive > .immersive-backdrop')
    expect(mobileBackdrop).toContain('position: absolute')
    expect(mobileBackdrop).toContain('z-index: -1')
    expect(rule(backdrop, '.lyrics-backdrop')).toContain('pointer-events: none')
    const touchTargets = rule(composition, '.mobile-player-surface .visual-host-control,')
    const touchSelectorStart = composition.indexOf('.mobile-player-surface .visual-host-control,')
    const touchSelectorEnd = composition.indexOf('{', touchSelectorStart)
    const touchSelectors = composition.slice(touchSelectorStart, touchSelectorEnd).replace(/\s+/g, ' ')
    expect(touchTargets).toContain('min-width: 44px')
    expect(touchTargets).toContain('min-height: 44px')
    for (const selector of ['.lyrics-close', '.compact-volume-toggle', '.lyrics-actions > button', '.lyrics-actions .action-menu-trigger', '.lyrics-meta-actions > [data-region] > button', '.visual-layout-customize', '.visual-layout-reset']) {
      expect(touchSelectors, selector).toContain(selector)
    }
    expect(rule(composition, ":root[data-layout='mobile'] .mobile-player-surface .lyrics-topbar")).toContain('grid-template-columns: 44px minmax(0, 1fr)')
    expect(rule(composition, ":root[data-layout='mobile'] .builtin-page-layout .dock-controls > [data-region] > button > svg")).toContain('width: 20px; height: 20px')
    expect(rule(composition, ":root[data-layout='mobile'] .builtin-page-layout .player-dock .dock-controls > [data-region='player.primary'] > button,")).toContain('width: 44px; height: 44px')
  })

  test('compact playback never mounts a wide built-in tree after reset or plugin loss', () => {
    for (const entry of [
      {kind: 'builtin', source: 'device'},
      {kind: 'builtin', source: 'builtin', reason: 'inactive'}
    ] as const) {
      const snapshot = snapshotWithEntries([{...entry, target: 'layout:player'}], {platform: 'ios', device: 'phone'})
      const page = resolveVisualSurfaceLayout(snapshot, undefined, 'compact-player')
      expect(page?.layoutRef).toBe('builtin/compact-player@1')
      expect(page?.target).toBe('layout:compact-player')
    }
  })

  test('App uses one surface resolver and one LyricsView host path with no whole-page fallback', async () => {
    const app = await readFile('src/app/App.tsx', 'utf8')
    expect(app).toContain('resolveVisualSurfaceLayout')
    expect(app).toContain("['layout:lyrics', 'layout:player']")
    expect(app).toContain("resolveVisualSurfaceLayout(visualSelection, visualComposition, 'compact-player')")
    expect(app).toContain("['layout:mini-player']")
    expect(app).toContain('isBuiltinLayoutSurface')
    expect(app).toContain('renderPlayerLayout')
    expect(app).not.toContain('hostOverlay')
    expect(app).toContain('slots: {lyrics: lyricSlots.lyrics, top: <strong>BiliMusic</strong>, actions: lyricSlots.pageMenu, playbackStatus: lyricSlots.playbackStatus}')
    expect(app).toContain('chapters={chapters.items}')
    expect(app).not.toContain('fromPlugin')
    expect(app).not.toContain('isBuiltinSurface(')
    expect(app).not.toContain('renderPluginVisualLayout')
    expect(app).not.toContain('renderBuiltinLyricsSurface')
    expect(app).not.toContain('renderLyrics()')
    expect(app).not.toContain('lyrics={renderLyrics()}')
    expect(app).not.toContain('layoutRef.startsWith')
    expect(app).not.toContain('renderDock(false, true)')
    expect(app).not.toContain('renderDock(true)')
    expect(app).not.toContain('player.lyrics')
  })

  test('surface resolution keeps desktop lyrics priority, explicit defaults, safe off fallback and failed-candidate order', () => {
    const manifest = pluginManifest({
      contributes: {
        layouts: [
          {id: 'player', title: '通用播放布局', entry: 'layouts/player.json'},
          {id: 'lyrics', title: '歌词页布局', entry: 'layouts/lyrics.json'}
        ]
      }
    })
    const extensions = [{manifest, grants: [], digest: 'test-digest'}]
    const documents = new Map([
      ['test.pkg/layouts/player', {digest: 'test-digest', document: fullLayout('player')}],
      ['test.pkg/layouts/lyrics', {digest: 'test-digest', document: fullLayout('lyrics')}]
    ])
    const context = {platform: 'macos', device: 'desktop'}
    const selected = resolveVisualSelection({
      intents: normalizeVisualIntents({
        version: 1,
        regions: {},
        devices: {},
        global: {
          'layout:player': {kind: 'plugin', ref: 'test.pkg/layouts/player'},
          'layout:lyrics': {kind: 'plugin', ref: 'test.pkg/layouts/lyrics'}
        }
      }),
      extensions: extensions as never,
      documents: documents as never,
      context
    })
    const preferred = resolveVisualSurfaceLayout(selected, undefined, ['layout:lyrics', 'layout:player'], 'player')
    expect(preferred?.target).toBe('layout:lyrics')
    expect(preferred?.layoutRef).toBe('test.pkg/layouts/lyrics')
    expect(isBuiltinLayoutSurface(preferred)).toBe(false)

    const explicit = resolveVisualSelection({
      intents: normalizeVisualIntents({
        version: 1,
        regions: {},
        devices: {},
        global: {
          'layout:compact-player': {kind: 'builtin'},
          'layout:player': {kind: 'plugin', ref: 'test.pkg/layouts/player'}
        }
      }),
      extensions: extensions as never,
      documents: documents as never,
      context: {platform: 'ios', device: 'phone'}
    })
    const explicitCompact = resolveVisualSurfaceLayout(explicit, undefined, ['layout:compact-player', 'layout:player'], 'compact-player')
    expect(explicitCompact?.target).toBe('layout:compact-player')
    expect(explicitCompact?.layoutRef).toBe('builtin/compact-player@1')
    expect(explicitCompact?.origin).toBe('selection')
    expect(explicitCompact?.explicit).toBe(true)
    expect(isBuiltinLayoutSurface(explicitCompact)).toBe(true)

    const offFirst = resolveVisualSelection({
      intents: normalizeVisualIntents({
        version: 1,
        regions: {},
        devices: {},
        global: {
          'layout:lyrics': 'off',
          'layout:player': {kind: 'plugin', ref: 'test.pkg/layouts/player'}
        }
      }),
      extensions: extensions as never,
      documents: documents as never,
      context
    })
    expect(resolveVisualSurfaceLayout(offFirst, undefined, ['layout:lyrics', 'layout:player'], 'player')?.layoutRef).toBe('test.pkg/layouts/player')

    const offOnly = resolveVisualSelection({
      intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {'layout:player': 'off'}}),
      extensions: extensions as never,
      documents: documents as never,
      context
    })
    const builtinFallback = resolveVisualSurfaceLayout(offOnly, undefined, ['layout:player'], 'player')
    expect(builtinFallback?.layoutRef).toBe('builtin/player@1')
    expect(builtinFallback?.origin).toBe('builtin-default')
    expect(isBuiltinLayoutSurface(builtinFallback)).toBe(true)

    const brokenManifest = pluginManifest({
      contributes: {
        layouts: [
          {id: 'broken', title: '错误基底', entry: 'layouts/broken.json'},
          {id: 'player', title: '通用播放布局', entry: 'layouts/player.json'}
        ]
      }
    })
    const brokenDocuments = new Map([
      ['test.pkg/layouts/broken', {digest: 'test-digest', document: {schema: 1, surface: 'lyrics', base: 'builtin/missing@1', adjustments: [], capabilities: ['visual.layout']}}],
      ['test.pkg/layouts/player', {digest: 'test-digest', document: fullLayout('player')}]
    ])
    const brokenFirst = resolveVisualSelection({
      intents: normalizeVisualIntents({
        version: 1,
        regions: {},
        devices: {},
        global: {
          'layout:lyrics': {kind: 'plugin', ref: 'test.pkg/layouts/broken'},
          'layout:player': {kind: 'plugin', ref: 'test.pkg/layouts/player'}
        }
      }),
      extensions: [{manifest: brokenManifest, grants: [], digest: 'test-digest'}] as never,
      documents: brokenDocuments as never,
      context
    })
    expect(brokenFirst.byTarget['layout:lyrics'].kind).toBe('builtin')
    expect(brokenFirst.byTarget['layout:lyrics'].reason).toBe('reference_missing')
    expect(resolveVisualSurfaceLayout(brokenFirst, undefined, ['layout:lyrics', 'layout:player'], 'player')?.layoutRef).toBe('test.pkg/layouts/player')
    const brokenOnly = resolveVisualSurfaceLayout(brokenFirst, undefined, ['layout:lyrics'], 'lyrics')
    expect(brokenOnly?.layoutRef).toBe('builtin/lyrics@1')
    expect(brokenOnly?.origin).toBe('builtin-fallback')
    expect(brokenOnly?.entry.reason).toBe('reference_missing')

    const forgedSnapshot = snapshotWithEntries([{target: 'layout:player', kind: 'plugin', source: 'global', reference: 'builtin/player@1', plugin: 'attacker.pkg', category: 'layouts', id: 'player', title: '伪造', digest: 'forged', document: fullLayout('player')}])
    const forged = resolveVisualSurfaceLayout(forgedSnapshot, undefined, 'player')
    expect(forged?.layoutRef).toBe('builtin/player@1')
    expect(isBuiltinLayoutSurface(forged)).toBe(false)
  })

  test('real derived selection preserves the validated base, partial replacement and plugin authorization gating', async () => {
    playerFixture.reset({status: 'playing', progressSeconds: 30, durationSeconds: 100})
    const derivedManifest = JSON.parse(await readFile(join(process.cwd(), 'plugins/visual-r34/authors/thirdparty.derived/manifest.json'), 'utf8')) as Record<string, unknown>
    const derivedLayout = JSON.parse(await readFile(join(process.cwd(), 'plugins/visual-r34/authors/thirdparty.derived/layouts/player.json'), 'utf8')) as Record<string, unknown>
    const studioManifest = await readJson('studio.split/manifest.json')
    const dial = await readJson('studio.split/widgets/dial.json')
    const extensions = [
      {manifest: derivedManifest, grants: [], digest: 'derived-digest'},
      {manifest: studioManifest, grants: [{name: 'player.control'}], digest: 'studio-digest'}
    ]
    const documents = new Map([
      ['thirdparty.derived/layouts/player', {digest: 'derived-digest', document: derivedLayout}],
      ['studio.split/widgets/dial', {digest: 'studio-digest', document: dial}]
    ])
    const stop = visualHost.installVisualHost({
      storage: memoryStorage(),
      loadDocument: async request => {
        const found = documents.get(`${request.pluginId}/${request.category}/${request.id}`)
        if (!found) throw Object.assign(new Error('not found'), {code: 'not_found'})
        return {digest: request.digest, document: structuredClone(found.document)}
      }
    })
    try {
      await visualHost.refreshVisualExtensions(extensions as never, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await visualHost.setVisualPreference({scope: 'global', target: 'layout:player', choice: 'thirdparty.derived/layouts/player'})
      await visualHost.whenVisualSelectionSettled()
      const snapshot = visualHost.getVisualSelection()
      const resolved = resolveVisualSurfaceLayout(snapshot, undefined, 'player')
      expect(resolved?.layoutRef).toBe('thirdparty.derived/layouts/player')
      expect(resolved?.base?.reference).toBe('builtin/player@1')
      expect(resolved?.entry.kind).toBe('plugin')
      expect(isBuiltinLayoutSurface(resolved)).toBe(true)
      const regionIds = collectLayoutRegions(resolved!.layout.root).map(region => region.id)
      expect(regionIds).not.toContain('player.queue')
      expect(regionIds).toEqual(expect.arrayContaining(['player.lyrics', 'player.favorite', 'player.progress', 'player.volume']))
      expect(JSON.stringify(resolved!.layout.root)).toContain('studio.split/widgets/dial')

      const chapters = [
        {startMs: 0, title: 'Intro'},
        {startMs: 60000, title: 'Chorus'}
      ]
      const slots: VisualHostSlots = {
        back: <SlotProbe name="derived-back" />,
        title: <SlotProbe name="derived-title" />,
        favorite: <SlotProbe name="derived-favorite" />,
        cover: <SlotProbe name="derived-cover" />,
        lyrics: <SlotProbe name="derived-lyrics" />
      }
      const view = render(
        <VisualLayoutView
          snapshot={snapshot}
          layout={resolved!.layout}
          layoutRef={resolved!.layoutRef}
          layoutEntry={resolved!.entry}
          origin={resolved!.origin}
          surface={resolved!.surface}
          params={resolved!.params}
          slots={slots}
          chapters={chapters}
          callbacks={{onBack: () => undefined, onExpand: () => undefined, onQueue: () => undefined, onFavorite: () => undefined}}
          previewWidth={1280}
        />
      )
      expect(view.getByTestId('derived-lyrics-probe')).toBeTruthy()
      expect(view.getByTestId('derived-cover-probe')).toBeTruthy()
      expect(view.getByTestId('derived-title-probe')).toBeTruthy()
      expect(view.getByTestId('derived-back-probe')).toBeTruthy()
      expect(view.getByTestId('derived-favorite-probe')).toBeTruthy()
      expect(view.container.querySelector('.chapter-seek')).not.toBeNull()

      view.rerender(
        <VisualLayoutView
          snapshot={{...snapshot}}
          layout={resolved!.layout}
          layoutRef={resolved!.layoutRef}
          layoutEntry={resolved!.entry}
          origin={resolved!.origin}
          surface={resolved!.surface}
          params={resolved!.params}
          slots={slots}
          chapters={chapters}
          callbacks={{onBack: () => undefined, onExpand: () => undefined, onQueue: () => undefined, onFavorite: () => undefined}}
          previewWidth={1280}
        />
      )
      expect(view.queryByTestId('derived-lyrics-probe')).toBeNull()
      expect(view.queryByTestId('derived-cover-probe')).toBeNull()
      expect(view.queryByTestId('derived-favorite-probe')).toBeNull()
      view.unmount()
    } finally {
      stop()
    }
  })
})
