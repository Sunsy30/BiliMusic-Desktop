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
