import {expect, test} from 'vitest'
import {EntryPlayer, type QueueSourceAdapter} from '../src/features/player/entryPlayer'
import {newQueue, type Occurrence, type QueueOrigin} from '../src/domain/playbackQueue'
import type {Track} from '../src/domain/track'
import type {State} from '../src/features/player/queueSchedule'

const track = (n: number): Track => ({
  id: `track-${n}`,
  title: `Track ${n}`,
  durationSeconds: 120,
  liked: false,
  source: {provider: 'bilibili', bvid: `BV${String(n).padStart(10, '0')}`, cid: n, page: 1}
})

const occurrence = (n: number): Occurrence => {
  const value = track(n)
  return {queueEntryId: `entry-${n}`, sourceEntryId: value.id, sourceId: 'list', bindingVersion: 0, status: 'ready', track: value}
}

type Deferred<T> = {promise: Promise<T>; resolve: (value: T) => void}
function deferred<T>(): Deferred<T> {
  let settle: (value: T) => void = () => {}
  const promise = new Promise<T>(resolve => {
    settle = resolve
  })
  return {promise, resolve: settle}
}

function createHarness(pages?: Occurrence[][]) {
  const played: Track[] = []
  const errors: unknown[] = []
  let pendingPage: Deferred<Occurrence[]> | undefined
  const origin: QueueOrigin = {kind: 'builtin', query: {directory: 'list'}, listRevision: 'r1', orderDigest: 'digest', continuous: true}
  const adapter: QueueSourceAdapter = {
    signal: new AbortController().signal,
    origin,
    details: async ids => ids.map(id => ({sourceEntryId: id, title: id, playback: {kind: 'track', track: id}})),
    resolve: async () => undefined,
    more: () => {
      if (pages) return Promise.resolve(pages.shift() ?? [])
      pendingPage = deferred<Occurrence[]>()
      return pendingPage.promise
    }
  }
  const player: State & {status: string; current: Track | null} = {
    occurrences: undefined,
    shuffled: false,
    repeatMode: 'off',
    status: 'idle',
    current: null
  }
  const engine = new EntryPlayer({
    read: () => player,
    commit(queue, options) {
      player.occurrences = queue
      player.shuffleState = options.shuffle
    },
    waiting() {},
    stopped(error) {
      if (error) errors.push(error)
    },
    offline: () => false,
    async play(value) {
      player.current = value
      played.push(value)
    }
  })
  const rows = [occurrence(1), occurrence(2)]
  engine.admit(newQueue(rows, rows[1].queueEntryId, {list: origin}), {sourceId: 'list', source: adapter})
  return {engine, player, played, errors, rows, page: () => pendingPage}
}

test('manual next at the page boundary plays the next page in single repeat mode', async () => {
  const {engine, player, played, rows, page} = createHarness()
  player.repeatMode = 'one'
  expect(await engine.select(rows[1].queueEntryId)).toBe(true)

  const advancing = engine.advance(1)
  expect(page()).toBeDefined()
  page()!.resolve([occurrence(3), occurrence(4)])
  await advancing

  expect(played.map(row => row.id)).toEqual(['track-2', 'track-3'])
  expect(player.repeatMode).toBe('one')
})

test('natural end at the page boundary repeats the current track without loading another page', async () => {
  const {engine, player, played, rows, page} = createHarness()
  player.repeatMode = 'one'
  expect(await engine.select(rows[1].queueEntryId)).toBe(true)

  const advancing = engine.advance(1, true)
  expect(page()).toBeUndefined()
  await advancing

  expect(played.map(row => row.id)).toEqual(['track-2', 'track-2'])
})

test('system pause during plugin list pagination appends the next page without autoplaying', async () => {
  const {engine, player, played, errors, rows, page} = createHarness()
  expect(await engine.select(rows[1].queueEntryId)).toBe(true)
  expect(played.map(row => row.id)).toEqual(['track-2'])

  const advancing = engine.advance(1, true)
  expect(page()).toBeDefined()
  engine.notePause()
  page()!.resolve([occurrence(3), occurrence(4)])
  await advancing

  expect(engine.queue?.entries.map(row => row.sourceEntryId)).toEqual(['track-1', 'track-2', 'track-3', 'track-4'])
  expect(played.map(row => row.id)).toEqual(['track-2'])
  expect(player.current?.id).toBe('track-2')
  expect(engine.pausedIntent).toBe(true)
  expect(errors).toEqual([])
})

for (const mode of ['one', 'off'] as const)
  test('manual or automatic next at last visible track: ' + mode, async () => {
    const {engine, player, played, rows, page} = createHarness()
    player.repeatMode = mode
    await engine.select(rows[0].queueEntryId)
    engine.filter(t => t.id !== 'track-2')
    const step = engine.advance(1, mode === 'off')
    expect(page()).toBeDefined()
    page()?.resolve([occurrence(3)])
    await step
    expect(played.map(t => t.id)).toEqual(['track-1', 'track-3'])
  })

test('pagination crosses an entirely hidden page without wrapping', async () => {
  const {engine, played, rows} = createHarness([[{...occurrence(3), hidden: true}], [occurrence(4)]])
  await engine.select(rows[1].queueEntryId)
  await engine.advance(1, true)
  expect(played.map(row => row.id)).toEqual(['track-2', 'track-4'])
})
