import {beforeEach, expect, test, vi} from 'vitest'
import {invoke} from '@tauri-apps/api/core'
import {writeNativeQueue} from '../src/features/player/nativeQueue'
import type {Track} from '../src/domain/track'

const account = vi.hoisted(() => ({epoch: 0}))
vi.mock('../src/services/accountScope', () => ({accountEpoch: () => account.epoch}))
vi.mock('@tauri-apps/api/core', () => ({invoke: vi.fn()}))

const tracks: Track[] = Array.from({length: 10001}, (_, i) => ({
  id: String(i),
  source: {provider: 'bilibili', bvid: 'BV' + i, cid: i + 1, page: 1},
  title: 'test',
  liked: false,
  durationSeconds: 20
}))
beforeEach(() => {
  vi.mocked(invoke).mockReset().mockResolvedValue('session')
})

test.each(['android-player', 'ios-player', 'ohos-player'] as const)('streams ordered pages and commits metadata once on %s', async plugin => {
  await writeNativeQueue(plugin, tracks, 'all', false, 10)
  const calls = vi.mocked(invoke).mock.calls.slice(1)
  expect(calls).toHaveLength(20)
  let owner: string | undefined
  for (const [index, [command, args]] of calls.entries()) {
    expect(command).toBe('plugin:' + plugin + '|queue')
    const page = plugin === 'android-player' ? JSON.parse((args as {data: string}).data) : args
    const start = index * 512
    owner ??= page.owner
    expect(owner).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i)
    expect(page.owner).toBe(owner)
    expect(page.pageOffset).toBe(start)
    expect(page.pageTotal).toBe(tracks.length)
    expect(page.tracks.map((track: Track) => track.id)).toEqual(tracks.slice(start, start + 512).map(track => track.id))
    expect(page.entryOrder?.length).toBe(index === 19 ? tracks.length : undefined)
  }
})

test('account change interrupts transfer before commit', async () => {
  vi.mocked(invoke)
    .mockResolvedValueOnce('session')
    .mockImplementationOnce(async () => {
      account.epoch++
    })
  await expect(writeNativeQueue('ios-player', tracks, 'all', false, 0)).rejects.toThrow('ACCOUNT_SESSION_EXPIRED')
  expect(invoke).toHaveBeenCalledTimes(2)
})

test('a replacement queue stops pending pages and an empty queue is sent once', async () => {
  vi.mocked(invoke)
    .mockResolvedValueOnce('session')
    .mockImplementationOnce(async () => {
      await writeNativeQueue('ios-player', [], 'off', false, null)
    })
  await writeNativeQueue('ios-player', tracks, 'all', false, 0)
  expect(invoke).toHaveBeenCalledTimes(4)
  expect(invoke).toHaveBeenLastCalledWith('plugin:ios-player|queue', expect.objectContaining({tracks: [], entryOrder: []}))
})

test('a superseded writeNativeQueue waits for the superseding write to commit before resolving', async () => {
  let releaseFirstPage!: () => void
  let releaseSecondWrite!: () => void
  let secondCommitted = false
  let firstResolved = false
  const firstPageGate = new Promise<void>(resolve => {
    releaseFirstPage = resolve
  })
  const secondWriteGate = new Promise<void>(resolve => {
    releaseSecondWrite = resolve
  })

  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'account_session') return 'session'
    const page = args as {tracks: Track[]; pageOffset?: number}
    if (page.pageOffset === 0) {
      await firstPageGate
      return undefined
    }
    await secondWriteGate
    secondCommitted = true
    return undefined
  })

  const first = writeNativeQueue('ios-player', tracks, 'all', false, 0).then(session => {
    firstResolved = true
    return session
  })
  await Promise.resolve()
  await Promise.resolve()

  const second = writeNativeQueue('ios-player', tracks.slice(0, 2), 'all', false, 0)
  releaseFirstPage()
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(secondCommitted).toBe(false)
  expect(firstResolved).toBe(false)

  releaseSecondWrite()
  await Promise.all([first, second])
  expect(secondCommitted).toBe(true)
  expect(firstResolved).toBe(true)
})

import {NativeExpansions} from '../src/features/player/nativeExpansions'
import type {NativeAudioState} from '../src/features/player/contracts'

test('reverse pages commit once, keep empty tombstones, and recover a missing revision without replay', async () => {
  const got: NativeAudioState[] = []
  const header = {engineInstanceId: 'e', expansionVersion: 5, hasExpansions: true, status: 'paused' as const}
  const pull = vi.fn(async (offset: number) => ({...header, expansionOffset: offset, expandedEntries: offset === 0 ? {group: tracks.slice(0, 512)} : {group: tracks.slice(512, 514), gone: []}}) as NativeAudioState)
  const receiver = new NativeExpansions(
    pull,
    () => 0,
    s => {
      got.push(s)
    }
  )
  receiver.receive({...header, expansionVersion: 1, hasExpansions: false})
  receiver.receive(header)
  receiver.receive({...header, position: 5})
  receiver.receive({...header, expansionVersion: 3})
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(pull.mock.calls).toEqual([[0], [512]])
  expect(got[1].position).toBe(5)
  expect(got[1].status).toBe('paused')
  expect(got[1].expandedEntries?.group).toHaveLength(514)
  expect(got[1].expandedEntries?.gone).toEqual([])
  receiver.receive(header)
  expect(got[2].expandedEntries).toBeUndefined()
  expect(pull).toHaveBeenCalledTimes(2)
  receiver.receive({expandedEntries: {legacy: []}})
  expect(got[3].expandedEntries?.legacy).toEqual([])
})
test('late reverse page cannot cross account, engine or replacement snapshot', async () => {
  let epoch = 1
  const got: NativeAudioState[] = []
  const header = {engineInstanceId: 'engine', expansionVersion: 1, hasExpansions: true, awaitingHandoff: true}
  const receiver = new NativeExpansions(
    async () => ({...header, expansionOffset: 0, expandedEntries: {late: []}}),
    () => epoch,
    s => {
      got.push(s)
    }
  )
  receiver.receive(header)
  epoch++
  await Promise.resolve()
  expect(got).toHaveLength(0)
  receiver.receive(header)
  receiver.receive({...header, engineInstanceId: 'replacement', hasExpansions: false})
  await Promise.resolve()
  expect(got.map(s => s.engineInstanceId)).toEqual(['replacement'])
})

test('a repeated full page cannot append to itself or publish a partial structure', async () => {
  const header = {engineInstanceId: 'e', expansionVersion: 9, hasExpansions: true}
  const page = {...header, expansionOffset: 0, expandedEntries: {group: tracks.slice(0, 512)}} as NativeAudioState
  const pull = vi.fn(async (offset: number) => {
    if (offset > 512) throw Error('unexpected third pull')
    return page
  })
  const deliver = vi.fn()
  const receiver = new NativeExpansions(pull, () => 1, deliver)
  receiver.receive(header)
  await new Promise(resolve => setImmediate(resolve))
  expect(pull.mock.calls).toEqual([[0], [512]])
  expect(deliver).not.toHaveBeenCalled()
})

test.each([false, true])('5,000 rows restore without autoplay across gaps, reconnect and account switch (expanded=%s)', async expanded => {
  let epoch = 0,
    revision = 1
  const initial = tracks.slice(0, 5000)
  let rows = initial
  const received: NativeAudioState[] = []
  const head = () => ({engineInstanceId: 'mobile', status: 'paused' as const, expansionVersion: revision, hasExpansions: expanded})
  const pull = vi.fn(async (offset: number) => ({...head(), expansionOffset: offset, expandedEntries: {album: rows.slice(offset, offset + 512)}}))
  const connect = () =>
    new NativeExpansions(
      pull,
      () => epoch,
      s => {
        received.push(s)
      }
    )
  const settle = () => new Promise(resolve => setTimeout(resolve, 0))
  let receiver = connect()
  receiver.receive(head())
  await settle()
  for (let i = 0; i < 120; i++) receiver.receive({...head(), position: i})
  expect(pull).toHaveBeenCalledTimes(expanded ? 10 : 0)
  expect(received.at(-1)?.expandedEntries).toBeUndefined()
  rows = [...initial.slice(1), tracks[5000]]
  revision = 4
  receiver.receive(head())
  receiver.receive({...head(), expansionVersion: 3, status: 'playing'})
  await settle()
  const ids = () => received.at(-1)?.expandedEntries?.album.map(row => row.id)
  const expected = expanded ? rows.map(row => row.id) : undefined
  expect(ids()).toEqual(expected)
  receiver = connect()
  receiver.receive(head())
  await settle()
  expect(ids()).toEqual(expected)
  epoch++
  rows = initial
  revision = 1
  receiver.receive(head())
  await settle()
  expect(ids()).toEqual(expanded ? initial.map(row => row.id) : undefined)
  expect(received.every(row => row.status === 'paused')).toBe(true)
  expect(pull).toHaveBeenCalledTimes(expanded ? 40 : 0)
})

test('paused recovery restarts at offset zero after version change and transient failure', async () => {
  const header = {engineInstanceId: 'e', expansionVersion: 1, hasExpansions: true, status: 'paused' as const}
  let version = 1
  const pull = vi.fn(async (offset: number) => {
    if (offset === 512) version = 2
    else if (version === 2) {
      version = 3
      throw Error('offline')
    }
    return {...header, expansionVersion: version, expansionOffset: offset, expandedEntries: {group: version === 1 ? tracks.slice(0, 512) : []}}
  })
  const got: NativeAudioState[] = []
  const receiver = new NativeExpansions(
    pull,
    () => 1,
    s => {
      got.push(s)
    },
    async () => ({...header, expansionVersion: version})
  )
  receiver.receive(header)
  await receiver.settled()
  expect(got).toEqual([{...header, expansionVersion: 3, expandedEntries: {group: []}}])
  expect(pull.mock.calls).toEqual([[0], [512], [0], [0]])
})
test('missing reverse pages block stale writes with bounded retries, later intent supersedes them', async () => {
  let intent = 0
  const header = {engineInstanceId: 'e', expansionVersion: 9, hasExpansions: true}
  const pull = vi.fn(async () => header)
  const deliver = vi.fn()
  const receiver = new NativeExpansions(
    pull,
    () => 1,
    deliver,
    async () => header,
    () => intent
  )
  receiver.receive(header)
  await expect(receiver.settled()).rejects.toThrow()
  expect(pull).toHaveBeenCalledTimes(3)
  receiver.receive(header)
  intent++
  await receiver.settled()
  expect(deliver).not.toHaveBeenCalled()
})

test('a rejected projection cannot mark a pending expansion applied or unblock a stale mirror', async () => {
  const header = {engineInstanceId: 'e', expansionVersion: 3, hasExpansions: true}
  const pull = vi.fn(async () => ({...header, expansionOffset: 0, expandedEntries: {placeholder: []}}))
  const accepted: NativeAudioState[] = []
  const receiver = new NativeExpansions(
    pull,
    () => 1,
    state => {
      if (state.awaitingHandoff) return false
      accepted.push(state)
    }
  )
  receiver.receive({...header, awaitingHandoff: true})
  await expect(receiver.settled()).rejects.toThrow('原生队列尚未恢复')
  receiver.receive({...header, status: 'playing'})
  await receiver.settled()
  expect(pull).toHaveBeenCalledTimes(2)
  expect(accepted[0].expandedEntries).toEqual({placeholder: []})
})
