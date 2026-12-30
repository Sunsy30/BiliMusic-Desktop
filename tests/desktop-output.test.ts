import {expect, test, vi} from 'vitest'
import type {NativeAudioState} from '../src/features/player/contracts'
const bridge = vi.hoisted(() => ({listen: vi.fn(), invoke: vi.fn()}))
vi.mock('@tauri-apps/api/core', () => ({invoke: bridge.invoke}))
vi.mock('@tauri-apps/api/event', () => ({listen: bridge.listen}))
test('desktop driver binds once and rejects a late snapshot without restarting audio', async () => {
  vi.stubGlobal('__BM_DOCUMENT__', 'doc')
  const {desktopTransport: driver} = await import('../src/features/player/desktopOutput')
  let send!: (event: {payload: NativeAudioState}) => void
  bridge.listen.mockImplementation((_name, cb) => {
    send = cb
    return () => {}
  })
  const receive = vi.fn()
  await driver.observeMobileAudio(receive)
  await driver.observeMobileAudio(receive)
  const sample = {engineInstanceId: 'mac', sessionId: 'b', id: 'b', sequence: 5, sourceRevision: 2, position: 2, status: 'paused' as const}
  send({payload: sample})
  send({payload: {...sample, id: 'a', sourceRevision: 1, sequence: 4}})
  bridge.invoke.mockResolvedValue({...sample, id: 'a', sourceRevision: 1, sequence: 3})
  expect((await driver.snapshotMobileAudio()).id).toBe('b')
  expect(bridge.listen).toHaveBeenCalledTimes(1)
  expect(receive).toHaveBeenCalledTimes(1)
  vi.unstubAllGlobals()
  expect(bridge.invoke.mock.calls).toEqual([['desktop_audio', {request: {action: 'snapshot', sender: 'doc'}}]])
})
test('a torn or reordered queue cannot escape the hydration barrier', async () => {
  const {readQueuePages} = await import('../src/features/player/queueJournal')
  const page = (offset: number, structure = 'one', id = String(offset)) => ({offset, structure, session: 'A', length: 2, checkpoint: {current: id}, document: {entries: [{queueEntryId: id, track: {id: 'same'}}]}}) as unknown as Awaited<ReturnType<typeof readQueuePages>>
  const preview = vi.fn()
  const loaded = await readQueuePages(
    async offset => page(offset),
    () => true,
    preview
  )
  expect(preview).toHaveBeenCalledWith([{id: 'same'}])
  expect(loaded.document?.entries.map(e => e.queueEntryId)).toEqual(['0', '1'])
  expect(loaded.checkpoint?.current).toBe('1')
  for (const bad of [page(0), page(1, 'two'), page(1, 'one', '0'), {...page(1), session: 'B'}, {...page(1), length: 1}]) {
    await expect(
      readQueuePages(
        async offset => (offset ? bad : page(0)),
        () => true,
        preview
      )
    ).rejects.toThrow()
  }
})

test('binding replay requests unresolved occurrences only and discards a torn delta', async () => {
  const {readBindingChanges} = await import('../src/features/player/queueJournal')
  const entries = Array.from({length: 513}, (_, i) => ({queueEntryId: String(i), sourceEntryId: 'same', bindingVersion: 0, status: 'pending' as const, hidden: i > 0 && i < 512}))
  const queue = {queueId: 'q', revision: 2, entries} as Parameters<typeof readBindingChanges>[0]
  const row = {...entries[512], bindingVersion: 1, status: 'ready' as const}
  const ok = () => true
  const read = vi
    .fn<Parameters<typeof readBindingChanges>[1]>()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([[512, row]])
  expect(await readBindingChanges(queue, read, ok)).toEqual([row])
  expect(read.mock.calls).toEqual([[[[0, '0', 0]]], [[[512, '512', 0]]]])
  expect(await readBindingChanges(queue, async () => [[0, row]], ok)).toBeUndefined()
  read.mockResolvedValueOnce([[0, {...row, queueEntryId: '0'}]]).mockResolvedValueOnce(null)
  expect(await readBindingChanges(queue, read, ok)).toBeUndefined()
  await expect(
    readBindingChanges(
      queue,
      async () => [],
      () => false
    )
  ).rejects.toThrow()
})

test('managed and ordinary views publish a sequenced first screen before the blocked tail', async () => {
  const {readQueuePages} = await import('../src/features/player/queueJournal')
  for (const managed of [false, true]) {
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const offsets: number[] = []
    const preview = vi.fn(),
      project = vi.fn()
    const page = (offset: number, engine = 'mac') =>
      ({
        session: 'A',
        structure: 's',
        length: 65,
        offset,
        playback: {engineInstanceId: engine, id: offset ? 'B' : 'A', sequence: offset ? 5 : 3},
        document: {managed, entries: Array.from({length: offset ? 1 : 64}, (_, i) => ({queueEntryId: String(offset + i), ...(managed ? {content: {title: 'pending'}} : {track: {id: String(i)}})}))}
      }) as unknown as Awaited<ReturnType<typeof readQueuePages>>
    const result = readQueuePages(
      async offset => {
        offsets.push(offset)
        if (offset) await gate
        return page(offset)
      },
      () => true,
      preview,
      project
    )
    await Promise.resolve()
    expect(offsets).toEqual([0, 64])
    const screen = preview.mock.calls[0]?.[0]
    expect(managed ? screen.entries : screen).toHaveLength(64)
    expect(project.mock.calls.map(([s]) => s.sequence)).toEqual([3])
    release()
    expect((await result).document?.entries).toHaveLength(65)
    expect(project.mock.calls.map(([s]) => s.id)).toEqual(['A', 'B'])
    await expect(
      readQueuePages(
        async offset => (offset ? {...page(offset), playback: {engineInstanceId: 'mac', sequence: 2}} : page(offset)),
        () => true,
        preview
      )
    ).rejects.toThrow('播放快照已失效')
    await expect(
      readQueuePages(
        async offset => page(offset, offset ? 'restarted' : 'mac'),
        () => true,
        preview
      )
    ).rejects.toThrow()
  }
})

test('a control issued before page load needs a document and cannot escape untagged', async () => {
  vi.resetModules()
  vi.stubGlobal('__BM_DESKTOP_OUTPUT__', true)
  vi.stubGlobal('__TAURI_INTERNALS__', {})
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('__BM_DOCUMENT__', undefined)
  try {
    bridge.invoke.mockClear()
    const {audioCommand} = await import('../src/features/player/desktopOutput')
    const request = audioCommand({action: 'pause'})
    expect(bridge.invoke).not.toHaveBeenCalled()
    vi.stubGlobal('__BM_DOCUMENT__', 'ready')
    window.dispatchEvent(new Event('bm-document-ready'))
    await request
    expect(bridge.invoke.mock.calls).toEqual([['desktop_audio', {request: {action: 'pause', sender: 'ready'}}]])
  } finally {
    vi.unstubAllGlobals()
    vi.resetModules()
  }
})

test('core-audio metering survives first-frame async warmup and falls back to browser capture on web handoff', async () => {
  vi.resetModules()
  vi.stubGlobal('__BM_DESKTOP_OUTPUT__', true)
  vi.stubGlobal('__TAURI_INTERNALS__', {})
  vi.stubGlobal('__BM_DOCUMENT__', 'doc')
  vi.stubGlobal('window', new EventTarget())
  try {
    bridge.invoke.mockReset()
    bridge.invoke.mockResolvedValue(null)
    const audioMod = await import('../src/features/visual/audio')
    const hub = audioMod.getSharedAudioFeatures()
    hub.reset()
    const desktopMod = await import('../src/features/player/desktopOutput')
    // Wait for initial async provider registration to finish.
    await new Promise(resolve => setTimeout(resolve, 0))
    const consumer = hub.createConsumer()
    const req = {visible: true, playing: true, positionMs: 500, rate: 1, needsBands: true, needsEnergy: true, needsPeak: true, allowAnalysis: true}

    // Frame 1: meter(true) IPC is in flight and levels are still empty; tap must stay open and not disable itself.
    const first = consumer.sample(req, 10)
    expect(first.source).toBe('time')
    expect(hub.stats().analysisActive).toBe(true)
    expect(hub.stats().tapsOpened).toBe(1)
    expect(hub.stats().tapsClosed).toBe(0)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(bridge.invoke.mock.calls.filter(([, payload]) => payload?.request?.action === 'analysis').map(([, payload]) => payload.request.value)).toEqual([1])

    // Async meter event arrives from native engine -> next frame immediately switches to live analysis.
    const meter = [...Array.from({length: 16}, () => 0.42), 0.55, 0.77]
    desktopMod.receive({engineInstanceId: 'mac', sessionId: 's1', id: 'track-1', sequence: 1, sourceRevision: 1, position: 1, status: 'playing', meter} as NativeAudioState & {meter: number[]})
    const live = consumer.sample(req, 26)
    expect(live.source).toBe('analysis')
    expect(live.energy).toBeCloseTo(0.55, 5)
    expect(live.peak).toBeCloseTo(0.77, 5)
    expect(live.bands[0]).toBeCloseTo(0.42, 5)

    // Quiet native passage (>1.5s of zeros) must not falsely blacklist core-audio.
    const quiet = Array.from({length: 18}, () => 0)
    desktopMod.receive({engineInstanceId: 'mac', sessionId: 's1', id: 'track-1', sequence: 2, sourceRevision: 1, position: 3, status: 'playing', meter: quiet} as NativeAudioState & {meter: number[]})
    expect(consumer.sample(req, 2500).source).toBe('analysis')
    expect(hub.stats().analysisActive).toBe(true)

    // Handoff to web output closes core-audio tap (meter(false)) and restores default browser capture provider.
    const ownerEvents = vi.fn()
    window.addEventListener('bilimusic-desktop-owner', ownerEvents)
    desktopMod.selectDesktopOutput(false)
    expect(ownerEvents).toHaveBeenCalledTimes(1)
    expect(hub.stats().analysisActive).toBe(false)
    expect(hub.stats().tapsClosed).toBe(1)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(bridge.invoke.mock.calls.filter(([, payload]) => payload?.request?.action === 'analysis').map(([, payload]) => payload.request.value)).toEqual([1, 0])

    // Switching back to desktop output re-registers core-audio and can open a new tap cleanly.
    desktopMod.selectDesktopOutput(true)
    const afterReturn = consumer.sample(req, 3000)
    expect(afterReturn.source).toBe('time')
    expect(hub.stats().analysisActive).toBe(true)
    expect(hub.stats().tapsOpened).toBe(2)

    consumer.dispose()
    hub.reset()
  } finally {
    vi.unstubAllGlobals()
    vi.resetModules()
  }
})
