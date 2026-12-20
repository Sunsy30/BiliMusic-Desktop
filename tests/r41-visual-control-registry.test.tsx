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
      occurrences: undefined,
      ...overrides
    })
    notify()
  }
  const replace = (patch: Record<string, unknown>) => {
    Object.assign(state, patch)
    notify()
  }
  const fixture = {state, calls, listeners, notify, reset, replace, session: 0, hookCalls: 0, getStateCalls: 0}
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
    if (next && typeof next === 'object') playerFixture.replace(next as Record<string, unknown>)
  }
  usePlayerStore.subscribe = (listener: () => void) => {
    playerFixture.listeners.add(listener)
    return () => playerFixture.listeners.delete(listener)
  }
  return {
    usePlayerStore,
    logicalPlaybackIdentity: () => playerFixture.session,
    getPlayerReadonlyState: () => playerFixture.state
  }
})

const {compileVisualLayout, resolveVisualLayout} = await import('../src/features/visual/layout')
const {resolveVisualSurfaceLayout} = await import('../src/features/visual/layoutSurface')
const {VisualLayoutView, VisualSurfaceLayout} = await import('../src/features/visual/VisualLayoutView')
const {SeekPreviewRatio} = await import('../src/features/visual/seekPreview')
const {PlayerProgress} = await import('../src/features/player/PlayerProgress')
const {HOST_CONTROL_SPECS, getHostControlSpec, normalizeHostControlParams, resolveHostControlAvailability, resolveHostControlId, resolveVisualRegionPlan} = await import('../src/features/visual/controlRegistry')
const visualHost = await import('../src/features/visual/index')
const {advanceAccountEpoch} = await import('../src/services/accountScope')
import type {VisualLayoutMountInfo} from '../src/features/visual/VisualLayoutView'
import type {VisualEffectiveEntry, VisualSelectionSnapshot} from '../src/features/visual/rules'

const platforms = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']

async function readJson(relative: string) {
  return JSON.parse(await readFile(join(process.cwd(), 'plugins/visual', relative), 'utf8'))
}

async function loadVisualWorld(ids: readonly string[]) {
  const extensions: {manifest: Record<string, unknown>; grants: {name: string}[]; digest: string}[] = []
  const documents = new Map<string, {digest: string; document: Record<string, unknown>}>()
  for (const id of ids) {
    const manifest = await readJson(`${id}/manifest.json`)
    const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : []
    const digest = `${id}-digest`
    extensions.push({manifest, grants: permissions.map((permission: {name: string}) => ({name: permission.name})), digest})
    const contributes = (manifest.contributes ?? {}) as Record<string, {id: string; entry: string}[]>
    for (const category of ['layouts', 'widgets', 'effects', 'presets']) {
      for (const item of contributes[category] ?? []) {
        documents.set(`${id}/${category}/${item.id}`, {digest, document: await readJson(`${id}/${item.entry}`)})
      }
    }
  }
  return {extensions, documents}
}

function memoryStorage(intents?: unknown) {
  const values = new Map<string, string>()
  if (intents) values.set('bilimusic.visual.intents.v1', JSON.stringify(intents))
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, String(value)),
    removeItem: (key: string) => values.delete(key)
  }
}

async function installWorldHost(ids: readonly string[], intents?: unknown, platform = 'macos') {
  const world = await loadVisualWorld(ids)
  const stop = visualHost.installVisualHost({
    storage: memoryStorage(intents),
    loadDocument: async request => {
      const found = world.documents.get(`${request.pluginId}/${request.category}/${request.id}`)
      if (!found) throw Object.assign(new Error('not found'), {code: 'not_found'})
      return {digest: request.digest, document: structuredClone(found.document)}
    }
  })
  await visualHost.refreshVisualExtensions(world.extensions as never, {platform, device: 'desktop', reducedMotion: false})
  await visualHost.whenVisualSelectionSettled()
  return {world, stop, platform}
}

function snapshotState() {
  const current = playerFixture.state.current as Record<string, unknown> | null
  return JSON.stringify({
    current: current ? {id: current.id, title: current.title, liked: current.liked} : null,
    status: playerFixture.state.status,
    progressSeconds: playerFixture.state.progressSeconds,
    durationSeconds: playerFixture.state.durationSeconds,
    volume: playerFixture.state.volume,
    queueOpen: playerFixture.state.queueOpen
  })
}

function pointerEvent(type: string, clientX: number, clientY: number, pointerType = 'mouse') {
  const event = new window.MouseEvent(type, {bubbles: true, cancelable: true, button: 0, clientX, clientY})
  Object.defineProperties(event, {isPrimary: {value: true}, pointerId: {value: 3}, pointerType: {value: pointerType}})
  return event
}

function prepareRangeSlider(element: HTMLElement) {
  element.getBoundingClientRect = () => ({left: 0, top: 0, width: 100, height: 20, right: 100, bottom: 20, x: 0, y: 0, toJSON: () => ({})})
  ;(element as HTMLInputElement & {setPointerCapture: () => void}).setPointerCapture = () => undefined
}

function SlotProbe({onMount, onRender}: {readonly onMount: () => void; readonly onRender: () => void}) {
  const [value, setValue] = useState('')
  const [clock] = useState(() => `clock-${Math.random()}`)
  useEffect(() => {
    onMount()
  }, [onMount])
  onRender()
  return (
    <div data-testid="slot-probe">
      <input aria-label="测试输入" value={value} onChange={event => setValue(event.target.value)} />
      <output data-testid="slot-clock">{clock}</output>
    </div>
  )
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

afterEach(() => {
  cleanup()
  playerFixture.session = 0
  playerFixture.hookCalls = 0
  playerFixture.getStateCalls = 0
})

describe('R41 typed registry and mounted behavior', () => {
  test('registry exposes typed purpose, restricted params, focus, capability and real available actions', () => {
    expect(HOST_CONTROL_SPECS.map(spec => spec.id)).toEqual(expect.arrayContaining(['playPause', 'previous', 'next', 'seek', 'volume', 'queue', 'favorite', 'lyrics', 'back']))
    expect(resolveHostControlId('host/controls/playPause')).toBe('playPause')
    expect(resolveHostControlId('toggle')).toBe('playPause')
    expect(resolveHostControlId('toggleFavorite')).toBe('favorite')
    expect(resolveHostControlId('display')).toBe('lyrics')
    expect(resolveHostControlId('progress')).toBe('seek')
    expect(resolveHostControlId('host/controls/secret')).toBeUndefined()
    expect(getHostControlSpec('host/controls/playPause')?.focus).toBe('visual:play')
    expect(getHostControlSpec('queue')?.capabilities).toEqual(['queue'])
    expect(normalizeHostControlParams('playPause', {label: '播放', command: 'pause', long: 'x'.repeat(50)})).toEqual({label: '播放'})
    expect(normalizeHostControlParams('playPause', {label: 'x'.repeat(80)})).toEqual({})
    expect(resolveVisualRegionPlan('player.progress', ['progress'], 'favorite')).toEqual({kind: 'control', control: 'seek'})
    expect(resolveVisualRegionPlan('player.primary', ['control'], 'playPause')?.kind).toBe('control')
    playerFixture.reset()
    const missing = resolveHostControlAvailability('favorite', {
      preview: false,
      state: {current: {id: 'track:1'}, status: 'playing', durationSeconds: 100},
      callbacks: {},
      authorized: true
    })
    expect(missing.available).toBe(false)
    expect(missing.capabilities).toEqual([])
    expect(missing.actions).toEqual([])
    expect(missing.reason).toBe('missing_callback')
    const ready = resolveHostControlAvailability('favorite', {
      preview: false,
      state: {current: {id: 'track:1'}, status: 'playing', durationSeconds: 100},
      callbacks: {onFavorite: () => undefined},
      authorized: true
    })
    expect(ready.available).toBe(true)
    expect(ready.capabilities).toEqual(['favorite'])
    expect(ready.actions).toEqual(['player.toggleFavorite'])
    const unauthorized = resolveHostControlAvailability('playPause', {
      preview: false,
      state: {current: {id: 'track:1'}, status: 'playing', durationSeconds: 100},
      callbacks: {},
      authorized: false
    })
    expect(unauthorized.available).toBe(false)
    expect(unauthorized.reason).toBe('unauthorized')
  })

  test('cold-start built-in default mounts through VisualSurfaceLayout and issues each command exactly once', async () => {
    playerFixture.reset({status: 'playing'})
    const calls: string[] = []
    const infos: VisualLayoutMountInfo[] = []
    const chapters = [
      {startMs: 0, title: 'Intro'},
      {startMs: 60000, title: 'Chorus'}
    ]
    const view = render(
      <VisualSurfaceLayout
        surface="player"
        lyrics={<SlotProbe onMount={() => calls.push('slot-mount')} onRender={() => undefined} />}
        callbacks={{
          onBack: () => calls.push('back'),
          onExpand: () => calls.push('expand'),
          onQueue: () => calls.push('queue'),
          onFavorite: () => calls.push('favorite'),
          favoritePending: false
        }}
        chapters={chapters}
        previewWidth={390}
        onMountInfo={info => infos.push(info)}
      />
    )
    waitFor(() => expect(view.container.querySelector('.visual-layout-surface[data-visual-layout="player"]')).not.toBeNull())
    expect(resolveVisualSurfaceLayout(undefined, undefined, 'player')?.layoutRef).toBe('builtin/player@1')
    expect(view.container.querySelector('[data-region="player.lyrics"] #slot-probe, [data-region="player.lyrics"] [data-testid="slot-probe"]')).not.toBeNull()
    await waitFor(() => expect(infos.length).toBeGreaterThan(0))
    const info = infos.at(-1)
    expect(info?.origin).toBe('builtin-default')
    expect(info?.slots[0]?.slot).toBe('lyrics')
    expect(info?.slots[0]?.provided).toBe(true)
    expect(info?.regions.map(region => region.id)).toEqual(expect.arrayContaining(['player.back', 'player.title', 'player.favorite', 'player.lyrics', 'player.progress', 'player.transport', 'player.lyrics_toggle', 'player.queue']))
    expect(info?.capabilities).toEqual(expect.arrayContaining(['back', 'previous', 'play', 'next', 'favorite', 'lyrics', 'queue', 'seek']))
    expect(info?.capabilities).not.toContain('volume')
    expect(info?.actions).toEqual(expect.arrayContaining(['player.toggle', 'player.previous', 'player.next', 'player.seek', 'host.openQueue', 'player.toggleFavorite', 'host.back', 'display.toggle']))
    expect(info?.actions).not.toContain('player.setVolume')
    expect(view.container.querySelector('[data-region="player.volume"]')).toBeNull()
    expect(view.queryAllByRole('slider', {name: '音量'})).toHaveLength(0)

    fireEvent.click(view.getByRole('button', {name: '暂停'}))
    fireEvent.click(view.getByRole('button', {name: '上一首'}))
    fireEvent.click(view.getByRole('button', {name: '下一首'}))
    fireEvent.click(view.getByRole('button', {name: '播放队列'}))
    fireEvent.click(view.getByRole('button', {name: '喜欢当前歌曲'}))
    fireEvent.change(view.getByRole('slider', {name: '播放进度'}), {target: {value: '75'}})
    fireEvent.click(view.getByRole('button', {name: '返回完整播放页'}))
    expect(playerFixture.calls).toEqual([['toggle'], ['previous'], ['next'], ['seek', 75]])
    expect(calls).toEqual(['slot-mount', 'queue', 'favorite', 'back'])
    expect(view.container.querySelector('.visual-host-progress .chapter-seek')).not.toBeNull()
    expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()

    fireEvent.click(view.getByRole('button', {name: '切换歌词与封面'}))
    expect(view.container.querySelector('.visual-cover-display')).not.toBeNull()
    fireEvent.click(view.getByRole('button', {name: '切换歌词与封面'}))
    expect(view.container.querySelector('[data-testid="slot-probe"]')).not.toBeNull()
    view.unmount()
  })

  test('external layouts and legacy host references keep working through the same registry', async () => {
    playerFixture.reset()
    const layout = await readJson('clear.dream/layouts/player.json')
    const widget = await readJson('clear.dream/widgets/turntable.json')
    const manifest = await readJson('clear.dream/manifest.json')
    const preset = await readJson('clear.dream/presets/player.json')
    const layoutEntry: VisualEffectiveEntry = {target: 'layout:player', kind: 'plugin', source: 'preset', reference: 'clear.dream/layouts/player', plugin: 'clear.dream', category: 'layouts', id: 'player', title: '清梦行舟', digest: 'clear-digest', document: layout}
    const widgetEntry: VisualEffectiveEntry = {target: 'region:player.accessory', kind: 'plugin', source: 'preset', reference: 'clear.dream/widgets/turntable', plugin: 'clear.dream', category: 'widgets', id: 'turntable', title: '清梦转盘', digest: 'clear-digest', document: widget}
    const snapshot = snapshotWithEntries([layoutEntry, widgetEntry], {preset: {reference: 'clear.dream/presets/player', plugin: 'clear.dream', id: 'player', title: '满船清梦', digest: 'clear-digest', params: preset.params, layout: 'clear.dream/layouts/player', bindings: preset.bindings}})
    const calls: string[] = []
    const compiled = compileVisualLayout(layout)
    if (!compiled.ok) throw new Error(compiled.reason)
    const view = render(
      <VisualLayoutView
        snapshot={snapshot}
        layout={compiled.layout}
        layoutRef="clear.dream/layouts/player"
        surface="player"
        params={preset.params}
        lyrics={<div data-testid="lyrics-host" />}
        previewManifestFor={() => manifest}
        previewWidth={390}
        callbacks={{onBack: () => calls.push('back'), onFavorite: () => calls.push('favorite'), onQueue: () => calls.push('queue')}}
      />
    )
    expect(view.container.querySelector('[data-region="player.accessory"] .visual-turntable')).not.toBeNull()
    expect(view.container.querySelector('[data-region="player.lyrics"] [data-testid="lyrics-host"]')).not.toBeNull()
    fireEvent.click(view.getByRole('button', {name: '暂停'}))
    fireEvent.click(view.getByRole('button', {name: '喜欢当前歌曲'}))
    fireEvent.click(view.getByRole('button', {name: '播放队列'}))
    expect(playerFixture.calls).toEqual([['toggle']])
    expect(calls).toEqual(['favorite', 'queue'])

    view.unmount()
    playerFixture.reset({status: 'playing'})
    const legacyLayout = customLayout({type: 'column', children: [{type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'playPause'}]})
    const legacySnapshot = snapshotWithEntries([{target: 'region:player.primary', kind: 'builtin', source: 'preset', reason: 'host_protected', hostControl: 'host/controls/playPause'}])
    const legacyView = render(<VisualLayoutView snapshot={legacySnapshot} layout={legacyLayout} layoutRef="builtin/player@1" surface="player" params={{}} callbacks={{onBack: () => undefined}} />)
    expect(legacyView.getByRole('button', {name: '暂停'})).not.toBeNull()
    fireEvent.click(legacyView.getByRole('button', {name: '暂停'}))
    expect(playerFixture.calls).toEqual([['toggle']])
    legacyView.unmount()
  })

  test('preview uses local playback only and never touches real commands or subscriptions', async () => {
    playerFixture.reset({status: 'playing'})
    const layout = await readJson('clear.dream/layouts/player.json')
    const widget = await readJson('clear.dream/widgets/turntable.json')
    const manifest = await readJson('clear.dream/manifest.json')
    const preset = await readJson('clear.dream/presets/player.json')
    const entries: VisualEffectiveEntry[] = [
      {target: 'layout:player', kind: 'plugin', source: 'preset', reference: 'clear.dream/layouts/player', plugin: 'clear.dream', category: 'layouts', id: 'player', title: '清梦行舟', digest: 'clear-digest', document: layout},
      {target: 'region:player.accessory', kind: 'plugin', source: 'preset', reference: 'clear.dream/widgets/turntable', plugin: 'clear.dream', category: 'widgets', id: 'turntable', title: '清梦转盘', digest: 'clear-digest', document: widget}
    ]
    const snapshot = snapshotWithEntries(entries)
    const before = snapshotState()
    const hooksBefore = playerFixture.hookCalls
    const calls: string[] = []
    const view = render(
      <VisualLayoutView
        snapshot={snapshot}
        layout={(compileVisualLayout(layout) as {ok: true; layout: ReturnType<typeof customLayout>}).layout}
        layoutRef="clear.dream/layouts/player"
        surface="player"
        params={preset.params}
        lyrics={<div data-testid="preview-lyrics" />}
        preview
        previewWidth={390}
        previewManifestFor={() => manifest}
        callbacks={{onBack: () => calls.push('preview-back'), onFavorite: () => calls.push('preview-favorite'), onQueue: () => calls.push('preview-queue')}}
      />
    )
    expect(playerFixture.hookCalls).toBe(hooksBefore)
    const play = view.container.querySelector('[data-focus="visual:play"]') as HTMLButtonElement
    expect(play.getAttribute('aria-label')).toBe('暂停')
    fireEvent.click(play)
    await waitFor(() => expect(view.container.querySelector('[data-focus="visual:play"]')?.getAttribute('aria-label')).toBe('播放'))
    fireEvent.click(view.container.querySelector('[data-focus="visual:next"]') as HTMLButtonElement)
    await waitFor(() => expect(view.container.querySelector('.visual-host-title strong')?.textContent).toBe('下一首'))
    fireEvent.change(view.getByRole('slider', {name: '播放进度'}), {target: {value: '55'}})
    const dial = view.container.querySelector('[data-focus="volume-dial"]') as HTMLElement
    fireEvent.keyDown(dial, {key: 'ArrowRight'})
    await waitFor(() => expect(view.container.querySelector('[data-focus="volume-dial"]')?.getAttribute('aria-valuenow')).toBe('51'))
    const favorite = view.container.querySelector('[data-focus="visual:favorite"]') as HTMLButtonElement
    expect(favorite.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(favorite)
    await waitFor(() => expect(view.container.querySelector('[data-focus="visual:favorite"]')?.getAttribute('aria-pressed')).toBe('true'))
    expect(playerFixture.calls).toEqual([])
    expect(calls).toEqual([])
    expect(playerFixture.hookCalls).toBe(hooksBefore)
    expect(snapshotState()).toBe(before)
    view.unmount()
  })

  test('missing callbacks are not counted as capabilities and the safety rail never duplicates a mounted control', async () => {
    playerFixture.reset({status: 'playing'})
    const layout = customLayout({
      type: 'column',
      children: [
        {type: 'region', id: 'player.favorite', accept: 'control'},
        {type: 'region', id: 'player.back', accept: 'control'},
        {type: 'region', id: 'player.progress', accept: 'progress'}
      ]
    })
    const infos: VisualLayoutMountInfo[] = []
    const onMountInfo = (info: VisualLayoutMountInfo) => infos.push(info)
    const view = render(<VisualLayoutView layout={layout} layoutRef="builtin/player@1" surface="player" params={{}} previewWidth={390} onMountInfo={onMountInfo} />)
    await waitFor(() => expect(infos.length).toBeGreaterThan(0))
    const info = infos.at(-1)
    expect(info?.capabilities).toContain('seek')
    expect(info?.capabilities.includes('back')).toBe(false)
    expect(info?.capabilities.includes('favorite')).toBe(false)
    expect(info?.controls.filter(item => item.source === 'layout').map(item => [item.control, item.available])).toEqual([
      ['favorite', false],
      ['back', false],
      ['seek', true]
    ])
    expect(view.getAllByRole('button', {name: '返回完整播放页'})).toHaveLength(1)
    expect(view.getAllByRole('button', {name: '喜欢当前歌曲'})).toHaveLength(1)
    expect((view.getByRole('button', {name: '返回完整播放页'}) as HTMLButtonElement).disabled).toBe(true)
    expect((view.getByRole('button', {name: '喜欢当前歌曲'}) as HTMLButtonElement).disabled).toBe(true)
    expect(info?.safety.controls.some(item => item.control === 'back' && item.available)).toBe(false)
    expect(info?.actions).toContain('player.seek')
    expect(info?.actions.includes('host.back')).toBe(false)
    expect(info?.actions.includes('player.toggleFavorite')).toBe(false)
  })

  test('real host permission revocation and account switch stop host and widget commands immediately', async () => {
    playerFixture.reset({status: 'playing'})
    const host = await installWorldHost(['clear.dream', 'luna.type', 'river.motion'], {version: 1, regions: {}, devices: {}, global: {preset: {kind: 'plugin', ref: 'clear.dream/presets/player'}}})
    try {
      const snapshot = visualHost.getVisualSelection()
      const resolved = resolveVisualLayout(snapshot, 'layout:player')
      expect(resolved).toBeDefined()
      const calls: string[] = []
      const view = render(
        <VisualLayoutView
          snapshot={snapshot}
          layout={resolved!.layout}
          layoutRef="clear.dream/layouts/player"
          surface="player"
          params={snapshot.preset?.params ?? {}}
          lyrics={<div data-testid="live-lyrics" />}
          callbacks={{onBack: () => calls.push('back'), onFavorite: () => calls.push('favorite'), onQueue: () => calls.push('queue')}}
        />
      )
      const playButton = view.container.querySelector('[data-focus="visual:play"]') as HTMLButtonElement
      const favoriteButton = view.container.querySelector('[data-focus="visual:favorite"]') as HTMLButtonElement
      fireEvent.click(playButton)
      fireEvent.click(favoriteButton)
      const dial = view.container.querySelector('[data-focus="volume-dial"]') as HTMLElement
      fireEvent.keyDown(dial, {key: 'ArrowRight'})
      expect(playerFixture.calls).toEqual([['toggle'], ['setVolume', 0.51]])
      expect(calls).toEqual(['favorite'])
      expect(view.container.querySelector('.visual-layout-safety-controls')).toBeNull()

      const revoked = host.world.extensions.map(extension => ({...extension, grants: []}))
      await visualHost.refreshVisualExtensions(revoked as never, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await visualHost.whenVisualSelectionSettled()
      const callsBefore = playerFixture.calls.length
      const callbacksBefore = calls.length
      fireEvent.click(playButton)
      fireEvent.click(favoriteButton)
      fireEvent.keyDown(view.container.querySelector('[data-focus="volume-dial"]') as HTMLElement, {key: 'ArrowRight'})
      expect(playerFixture.calls.length).toBe(callsBefore)
      expect(calls.length).toBe(callbacksBefore)
      view.unmount()

      const restored = host.world.extensions
      await visualHost.refreshVisualExtensions(restored as never, {platform: 'macos', device: 'desktop', reducedMotion: false})
      await visualHost.whenVisualSelectionSettled()
      const fresh = visualHost.getVisualSelection()
      const freshResolved = resolveVisualLayout(fresh, 'layout:player')
      const freshView = render(
        <VisualLayoutView
          snapshot={fresh}
          layout={freshResolved!.layout}
          layoutRef="clear.dream/layouts/player"
          surface="player"
          params={fresh.preset?.params ?? {}}
          lyrics={<div data-testid="live-lyrics" />}
          callbacks={{onBack: () => calls.push('back'), onFavorite: () => calls.push('favorite'), onQueue: () => calls.push('queue')}}
        />
      )
      const freshPlay = freshView.container.querySelector('[data-focus="visual:play"]') as HTMLButtonElement
      fireEvent.click(freshPlay)
      expect(playerFixture.calls.at(-1)).toEqual(['toggle'])
      const countAfterToggle = playerFixture.calls.length
      act(() => {
        advanceAccountEpoch()
      })
      fireEvent.click(freshPlay)
      fireEvent.keyDown(freshView.container.querySelector('[data-focus="volume-dial"]') as HTMLElement, {key: 'ArrowRight'})
      expect(playerFixture.calls.length).toBe(countAfterToggle)
      freshView.unmount()
    } finally {
      host.stop()
    }
  })

  test('replacing an unrelated control keeps the host slot, focus, clock and mount identity intact, and progress updates stay local', async () => {
    playerFixture.reset({status: 'playing', progressSeconds: 30, durationSeconds: 100})
    let mounts = 0
    let renders = 0
    const probe = <SlotProbe onMount={() => mounts++} onRender={() => renders++} />
    const callbacks = {onFavorite: () => undefined, onQueue: () => undefined}
    const first = customLayout({
      type: 'column',
      children: [
        {type: 'region', id: 'player.lyrics', accept: 'text.line', grow: 1},
        {type: 'region', id: 'player.progress', accept: 'progress'},
        {type: 'region', id: 'player.favorite', accept: 'control'},
        {type: 'region', id: 'player.queue', accept: 'control'}
      ]
    })
    const view = render(<VisualLayoutView layout={first} layoutRef="builtin/player@1" surface="player" params={{}} slots={{lyrics: probe}} callbacks={callbacks} previewWidth={390} />)
    const input = view.getByLabelText('测试输入') as HTMLInputElement
    input.focus()
    fireEvent.change(input, {target: {value: '保持'}})
    expect(mounts).toBe(1)
    const clock = view.getByTestId('slot-clock').textContent
    const progress = view.getByRole('slider', {name: '播放进度'}) as HTMLInputElement
    expect(progress.value).toBe('30')
    const rendersBeforeSwap = renders

    const second = customLayout({
      type: 'column',
      children: [
        {type: 'region', id: 'player.lyrics', accept: 'text.line', grow: 1},
        {type: 'region', id: 'player.progress', accept: 'progress'},
        {type: 'component', ref: 'host/controls/mode'},
        {type: 'region', id: 'player.queue', accept: 'control'}
      ]
    })
    view.rerender(<VisualLayoutView layout={second} layoutRef="builtin/player@1" surface="player" params={{}} slots={{lyrics: probe}} callbacks={callbacks} previewWidth={390} />)
    expect(mounts).toBe(1)
    expect(renders).toBe(rendersBeforeSwap)
    expect(document.activeElement).toBe(input)
    expect(input.value).toBe('保持')
    expect(view.getByTestId('slot-clock').textContent).toBe(clock)
    expect(view.container.querySelector('[data-focus="visual:mode"]')).not.toBeNull()

    const rendersBeforeTick = renders
    act(() => {
      playerFixture.replace({progressSeconds: 90})
    })
    await waitFor(() => expect((view.getByRole('slider', {name: '播放进度'}) as HTMLInputElement).value).toBe('90'))
    expect(renders).toBe(rendersBeforeTick)
    expect(mounts).toBe(1)
    expect(document.activeElement).toBe(input)
    expect(view.getByTestId('slot-clock').textContent).toBe(clock)
    view.unmount()
  })

  test('dial preview updates the layout time and thumb locally without seeking or leaking to the dock', () => {
    playerFixture.reset({progressSeconds: 30, durationSeconds: 100})
    const layout = customLayout({type: 'column', children: [{type: 'region', id: 'player.progress', accept: 'progress'}]})
    const surface = (ratio?: number) => (
      <>
        <PlayerProgress />
        <SeekPreviewRatio.Provider value={ratio}>
          <VisualLayoutView layout={layout} layoutRef="builtin/player@1" surface="player" params={{}} chapters={[]} previewWidth={390} />
        </SeekPreviewRatio.Provider>
      </>
    )
    const view = render(surface())
    for (const [ratio, seconds, time] of [
      [0.75, '75', '1:15'],
      [0, '0', '0:00'],
      [undefined, '30', '0:30']
    ] as const) {
      view.rerender(surface(ratio))
      const sliders = view.getAllByRole('slider', {name: '播放进度'}) as HTMLInputElement[]
      expect(sliders.map(slider => slider.value)).toEqual(['30', seconds])
      expect(view.container.querySelector('.visual-host-progress small')?.textContent).toBe(time)
      expect(playerFixture.calls).toEqual([])
    }
  })

  test('PlayerProgress and VisualHostProgress share chapter preview and cancel/commit gesture semantics', async () => {
    playerFixture.reset({progressSeconds: 30, durationSeconds: 100})
    const chapters = [
      {startMs: 0, title: 'Intro'},
      {startMs: 60000, title: 'Chorus'}
    ]
    const view = render(
      <>
        <PlayerProgress chapters={chapters} />
        <VisualLayoutView layout={customLayout({type: 'column', children: [{type: 'region', id: 'player.progress', accept: 'progress'}]})} layoutRef="builtin/player@1" surface="player" params={{}} chapters={chapters} previewWidth={390} />
      </>
    )
    expect(view.container.querySelectorAll('.chapter-seek')).toHaveLength(2)
    const hostProgress = view.container.querySelector('.visual-host-progress') as HTMLElement
    const chapterArea = hostProgress.querySelector('.chapter-seek') as HTMLElement
    chapterArea.getBoundingClientRect = () => ({left: 0, top: 0, width: 100, height: 20, right: 100, bottom: 20, x: 0, y: 0, toJSON: () => ({})})
    fireEvent(chapterArea, pointerEvent('pointermove', 70, 10, 'mouse'))
    expect(hostProgress.querySelector('.chapter-seek-preview')?.textContent).toContain('Chorus')
    fireEvent.pointerLeave(chapterArea)
    expect(hostProgress.querySelector('.chapter-seek-preview')).toBeNull()

    const slider = view.container.querySelector('.progress input[aria-label="播放进度"]') as HTMLInputElement
    prepareRangeSlider(slider)
    fireEvent(slider, pointerEvent('pointerdown', 20, 10))
    fireEvent(slider, pointerEvent('pointermove', 80, 10))
    expect(slider.value).toBe('80')
    expect(playerFixture.calls).toEqual([])
    fireEvent(slider, pointerEvent('pointercancel', 80, 10))
    expect(playerFixture.calls).toEqual([])
    expect(slider.value).toBe('30')
    fireEvent(slider, pointerEvent('pointerdown', 20, 10))
    fireEvent(slider, pointerEvent('pointermove', 50, 10))
    fireEvent(slider, pointerEvent('pointerup', 50, 10))
    expect(playerFixture.calls).toEqual([['seek', 50]])

    playerFixture.calls.length = 0
    const hostSlider = hostProgress.querySelector('input[aria-label="播放进度"]') as HTMLInputElement
    expect(hostSlider).not.toBeNull()
    prepareRangeSlider(hostSlider)
    fireEvent(hostSlider, pointerEvent('pointerdown', 20, 10))
    fireEvent(hostSlider, pointerEvent('pointermove', 90, 10))
    expect(hostSlider.value).toBe('90')
    expect(playerFixture.calls).toEqual([])
    fireEvent(hostSlider, pointerEvent('lostpointercapture', 90, 10))
    expect(playerFixture.calls).toEqual([])
    expect(hostSlider.value).toBe('30')
    fireEvent(hostSlider, pointerEvent('pointerdown', 20, 10))
    fireEvent(hostSlider, pointerEvent('pointermove', 65, 10))
    fireEvent(hostSlider, pointerEvent('pointerup', 65, 10))
    expect(playerFixture.calls).toEqual([['seek', 65]])

    playerFixture.calls.length = 0
    fireEvent(hostSlider, pointerEvent('pointerdown', 20, 10))
    fireEvent(hostSlider, pointerEvent('pointermove', 40, 10))
    act(() => {
      playerFixture.replace({current: {id: 'track:2', title: '下一首', artist: '测试歌手', liked: false}, progressSeconds: 10, durationSeconds: 100})
    })
    fireEvent(hostSlider, pointerEvent('pointerup', 40, 10))
    expect(playerFixture.calls).toEqual([])
    view.unmount()
  })

  test('mount info reports only actual mounted regions/controls and restores removed controls in the safety rail', async () => {
    playerFixture.reset({status: 'playing'})
    const infos: VisualLayoutMountInfo[] = []
    const onMountInfo = (info: VisualLayoutMountInfo) => infos.push(info)
    const layout = customLayout({
      type: 'column',
      children: [
        {type: 'region', id: 'player.back', accept: 'control'},
        {type: 'region', id: 'player.lyrics', accept: 'text.line'},
        {type: 'region', id: 'player.accessory', accept: 'widget', optional: true},
        {type: 'region', id: 'player.progress', accept: 'progress'}
      ]
    })
    const calls: string[] = []
    const callbacks: {onBack: () => void; onFavorite: () => void; onQueue: () => void; onExpand: () => void} = {
      onBack: () => calls.push('back'),
      onExpand: () => calls.push('expand'),
      onFavorite: () => calls.push('favorite'),
      onQueue: () => calls.push('queue')
    }
    const view = render(<VisualLayoutView layout={layout} layoutRef="builtin/player@1" surface="player" params={{}} callbacks={callbacks} previewWidth={390} onMountInfo={onMountInfo} />)
    await waitFor(() => expect(infos.length).toBeGreaterThan(0))
    const info = infos.at(-1)
    expect(info?.skippedRegions).toEqual(['player.accessory'])
    expect(info?.regions.map(region => region.id)).toEqual(['player.back', 'player.lyrics', 'player.progress'])
    expect(info?.safety.shown).toBe(true)
    expect(info?.safety.controls.map(item => item.control)).toEqual(expect.arrayContaining(['previous', 'playPause', 'next', 'favorite', 'lyrics', 'queue']))
    expect(info?.safety.controls.find(item => item.control === 'favorite')?.available).toBe(true)
    expect(info?.safety.seek).toBe(false)
    const safetyFavorite = view.container.querySelector('.visual-layout-safety-controls [data-focus="visual:favorite"]') as HTMLButtonElement
    fireEvent.click(safetyFavorite)
    expect(calls).toEqual(['favorite'])
  })

  test('an exposed host layout entry cannot be spoofed by plugin documents or ignored forbidden host references', async () => {
    playerFixture.reset()
    const layout = customLayout({
      type: 'column',
      children: [
        {type: 'component', ref: 'host/controls/secret'},
        {type: 'region', id: 'player.progress', accept: 'progress', requiredAction: 'favorite'},
        {type: 'component', ref: 'host/controls/playPause'}
      ]
    })
    const fakePluginEntry: VisualEffectiveEntry = {
      target: 'region:player.progress',
      kind: 'plugin',
      source: 'preset',
      reference: 'evil.pkg/widgets/fake',
      plugin: 'evil.pkg',
      category: 'widgets',
      id: 'fake',
      title: '伪造',
      digest: 'evil-digest',
      hostControl: 'playPause'
    } as VisualEffectiveEntry
    const snapshot = snapshotWithEntries([fakePluginEntry])
    const infos: VisualLayoutMountInfo[] = []
    const view = render(<VisualLayoutView snapshot={snapshot} layout={layout} layoutRef="clear.dream/layouts/player" surface="player" params={{}} previewWidth={390} onMountInfo={info => infos.push(info)} />)
    expect(view.container.querySelector('[data-ref="host/controls/secret"]')).toBeNull()
    expect(view.container.querySelector('[data-region="player.progress"] input[aria-label="播放进度"]')).not.toBeNull()
    expect(view.container.querySelector('[data-ref="host/controls/playPause"]')).not.toBeNull()
    await waitFor(() => expect(infos.length).toBeGreaterThan(0))
    expect(infos.at(-1)?.controls.some(item => item.control === 'playPause' && item.available)).toBe(true)
    expect(infos.at(-1)?.regions.find(region => region.id === 'player.progress')?.control).toBe('seek')
    view.unmount()
  })

  test('PlayerProgress and VisualHostProgress reject stale drags after replay and A-B-A while a new drag writes once', () => {
    const trackOne = {id: 'track:1', title: '测试曲目', artist: '测试歌手', liked: false}
    const trackTwo = {id: 'track:2', title: '下一首', artist: '测试歌手', liked: false}
    playerFixture.reset({progressSeconds: 30, durationSeconds: 100})
    const layout = customLayout({type: 'column', children: [{type: 'region', id: 'player.progress', accept: 'progress'}]})
    const view = render(
      <>
        <PlayerProgress />
        <VisualLayoutView layout={layout} layoutRef="builtin/player@1" surface="player" params={{}} previewWidth={390} />
      </>
    )
    const entries = [
      {name: 'PlayerProgress', slider: () => view.container.querySelector('.progress input[aria-label="播放进度"]') as HTMLInputElement},
      {name: 'VisualHostProgress', slider: () => view.container.querySelector('.visual-host-progress input[aria-label="播放进度"]') as HTMLInputElement}
    ]
    for (const entry of entries) {
      playerFixture.session = 0
      playerFixture.calls.length = 0
      act(() => {
        playerFixture.replace({current: {...trackOne}, occurrences: undefined, progressSeconds: 30, durationSeconds: 100})
      })
      let slider = entry.slider()
      prepareRangeSlider(slider)

      fireEvent(slider, pointerEvent('pointerdown', 20, 10))
      fireEvent(slider, pointerEvent('pointermove', 75, 10))
      expect(slider.value, `${entry.name} local preview`).toBe('75')
      act(() => {
        playerFixture.session += 1
        playerFixture.replace({current: {...trackOne}, progressSeconds: 0, durationSeconds: 100})
      })
      slider = entry.slider()
      prepareRangeSlider(slider)
      fireEvent(slider, pointerEvent('pointerup', 75, 10))
      expect(playerFixture.calls, `${entry.name} same-track replay`).toEqual([])

      fireEvent(slider, pointerEvent('pointerdown', 20, 10))
      fireEvent(slider, pointerEvent('pointermove', 60, 10))
      fireEvent(slider, pointerEvent('pointerup', 60, 10))
      expect(playerFixture.calls, `${entry.name} new drag`).toEqual([['seek', 60]])

      playerFixture.calls.length = 0
      fireEvent(slider, pointerEvent('pointerdown', 20, 10))
      fireEvent(slider, pointerEvent('pointermove', 70, 10))
      act(() => {
        playerFixture.session += 1
        playerFixture.replace({current: {...trackTwo}, progressSeconds: 0, durationSeconds: 100})
      })
      act(() => {
        playerFixture.session += 1
        playerFixture.replace({current: {...trackOne}, progressSeconds: 0, durationSeconds: 100})
      })
      slider = entry.slider()
      prepareRangeSlider(slider)
      fireEvent(slider, pointerEvent('pointerup', 70, 10))
      expect(playerFixture.calls, `${entry.name} A-B-A`).toEqual([])

      fireEvent(slider, pointerEvent('pointerdown', 20, 10))
      fireEvent(slider, pointerEvent('pointermove', 50, 10))
      fireEvent(slider, pointerEvent('pointerup', 50, 10))
      expect(playerFixture.calls, `${entry.name} new drag after A-B-A`).toEqual([['seek', 50]])
    }
    view.unmount()
  })

  test('progress commits read the live host session and occurrence without relying on a render refresh', () => {
    const trackOne = {id: 'track:1', title: '测试曲目', artist: '测试歌手', liked: false}
    playerFixture.reset({progressSeconds: 30, durationSeconds: 100})
    const layout = customLayout({type: 'column', children: [{type: 'region', id: 'player.progress', accept: 'progress'}]})
    const view = render(
      <>
        <PlayerProgress />
        <VisualLayoutView layout={layout} layoutRef="builtin/player@1" surface="player" params={{}} previewWidth={390} />
      </>
    )
    const entries = [
      {name: 'PlayerProgress', slider: () => view.container.querySelector('.progress input[aria-label="播放进度"]') as HTMLInputElement},
      {name: 'VisualHostProgress', slider: () => view.container.querySelector('.visual-host-progress input[aria-label="播放进度"]') as HTMLInputElement}
    ]
    for (const entry of entries) {
      playerFixture.session = 0
      playerFixture.calls.length = 0
      act(() => {
        playerFixture.replace({current: {...trackOne}, occurrences: undefined, progressSeconds: 30, durationSeconds: 100})
      })
      const slider = entry.slider()
      prepareRangeSlider(slider)

      fireEvent(slider, pointerEvent('pointerdown', 20, 10))
      fireEvent(slider, pointerEvent('pointermove', 75, 10))
      playerFixture.session += 1
      playerFixture.state.current = {...trackOne}
      playerFixture.state.progressSeconds = 0
      fireEvent(slider, pointerEvent('pointerup', 75, 10))
      expect(playerFixture.calls, `${entry.name} live replay`).toEqual([])

      fireEvent(slider, pointerEvent('pointerdown', 20, 10))
      fireEvent(slider, pointerEvent('pointermove', 60, 10))
      fireEvent(slider, pointerEvent('pointerup', 60, 10))
      expect(playerFixture.calls, `${entry.name} live new drag`).toEqual([['seek', 60]])

      playerFixture.calls.length = 0
      act(() => {
        playerFixture.replace({occurrences: {current: 'entry:1'}})
      })
      fireEvent(slider, pointerEvent('pointerdown', 20, 10))
      fireEvent(slider, pointerEvent('pointermove', 80, 10))
      playerFixture.state.occurrences = {current: 'entry:2'}
      fireEvent(slider, pointerEvent('pointerup', 80, 10))
      expect(playerFixture.calls, `${entry.name} live occurrence change`).toEqual([])

      fireEvent(slider, pointerEvent('pointerdown', 20, 10))
      fireEvent(slider, pointerEvent('pointermove', 65, 10))
      fireEvent(slider, pointerEvent('pointerup', 65, 10))
      expect(playerFixture.calls, `${entry.name} live occurrence new drag`).toEqual([['seek', 65]])
    }
    view.unmount()
  })

  test('progress gestures cover touch, cancel, lost capture, unmount, keyboard and old release isolation', () => {
    const trackOne = {id: 'track:1', title: '测试曲目', artist: '测试歌手', liked: false}
    playerFixture.reset({progressSeconds: 30, durationSeconds: 100})
    const layout = customLayout({type: 'column', children: [{type: 'region', id: 'player.progress', accept: 'progress'}]})
    const view = render(
      <>
        <PlayerProgress />
        <VisualLayoutView layout={layout} layoutRef="builtin/player@1" surface="player" params={{}} previewWidth={390} />
      </>
    )
    const entries = [
      {name: 'PlayerProgress', slider: () => view.container.querySelector('.progress input[aria-label="播放进度"]') as HTMLInputElement},
      {name: 'VisualHostProgress', slider: () => view.container.querySelector('.visual-host-progress input[aria-label="播放进度"]') as HTMLInputElement}
    ]
    for (const entry of entries) {
      playerFixture.session = 0
      playerFixture.calls.length = 0
      act(() => {
        playerFixture.replace({current: {...trackOne}, occurrences: undefined, progressSeconds: 30, durationSeconds: 100})
      })
      const slider = entry.slider()
      prepareRangeSlider(slider)

      fireEvent(slider, pointerEvent('pointerdown', 20, 10, 'touch'))
      fireEvent(slider, pointerEvent('pointermove', 70, 10, 'touch'))
      fireEvent(slider, pointerEvent('pointerup', 70, 10, 'touch'))
      // Touch drags are relative to the pressed value (30) after crossing the
      // 4px slop: 30 + ((70 - (20 + 4)) / 100) * 100 = 76.
      expect(playerFixture.calls, `${entry.name} touch`).toEqual([['seek', 76]])

      for (const type of ['pointercancel', 'lostpointercapture']) {
        playerFixture.calls.length = 0
        fireEvent(slider, pointerEvent('pointerdown', 20, 10))
        fireEvent(slider, pointerEvent('pointermove', 75, 10))
        fireEvent(slider, pointerEvent(type, 75, 10))
        fireEvent(slider, pointerEvent('pointerup', 75, 10))
        expect(playerFixture.calls, `${entry.name} ${type}`).toEqual([])
      }

      playerFixture.calls.length = 0
      fireEvent(slider, pointerEvent('pointerdown', 20, 10))
      fireEvent(slider, pointerEvent('pointermove', 75, 10))
      playerFixture.session += 1
      playerFixture.state.progressSeconds = 0
      fireEvent(slider, pointerEvent('pointerup', 75, 10))
      fireEvent.click(slider)
      expect(playerFixture.calls, `${entry.name} old release`).toEqual([])

      fireEvent(slider, pointerEvent('pointerdown', 20, 10))
      fireEvent(slider, pointerEvent('pointermove', 65, 10))
      fireEvent(slider, pointerEvent('pointerup', 65, 10))
      expect(playerFixture.calls, `${entry.name} keyboard/pointer after stale`).toEqual([['seek', 65]])

      playerFixture.calls.length = 0
      fireEvent.change(slider, {target: {value: '55'}})
      expect(playerFixture.calls, `${entry.name} keyboard change`).toEqual([['seek', 55]])

      playerFixture.calls.length = 0
      fireEvent(slider, pointerEvent('pointerdown', 20, 10))
      fireEvent(slider, pointerEvent('pointermove', 75, 10))
      playerFixture.session += 1
      playerFixture.state.progressSeconds = 0
      fireEvent(slider, pointerEvent('pointerdown', 30, 10))
      fireEvent(slider, pointerEvent('pointermove', 60, 10))
      fireEvent(slider, pointerEvent('pointerup', 60, 10))
      expect(playerFixture.calls, `${entry.name} new drag replaces stale drag`).toEqual([['seek', 60]])
    }
    view.unmount()

    playerFixture.calls.length = 0
    const temporary = render(<PlayerProgress />)
    const temporarySlider = temporary.container.querySelector('input[aria-label="播放进度"]') as HTMLInputElement
    prepareRangeSlider(temporarySlider)
    fireEvent(temporarySlider, pointerEvent('pointerdown', 20, 10))
    fireEvent(temporarySlider, pointerEvent('pointermove', 75, 10))
    temporary.unmount()
    fireEvent(temporarySlider, pointerEvent('pointerup', 75, 10))
    expect(playerFixture.calls).toEqual([])
  })
})
