import {expect, test} from 'vitest'
import type {StorageValue} from 'zustand/middleware'
import {QueueIndex, QueueJournal} from '../src/features/player/queueJournal'
import type {Track} from '../src/domain/track'

type JournalTransport = ConstructorParameters<typeof QueueJournal>[0]
type JournalWrite = Parameters<QueueJournal['write']>[1]
type Draft = JournalWrite['state']
type Db = {session: string; stamp?: string; document?: unknown; checkpoint?: unknown}
type Commit = {expected?: string | null; document?: {entries: unknown[]}; checkpoint?: Record<string, unknown>; legacy?: unknown}

const key = 'resonance-player-v1'
const track = (id: string, cid: number): Track => ({
  id,
  title: id,
  durationSeconds: 120,
  source: {provider: 'bilibili', bvid: 'BV1', cid, page: 1},
  liked: false
})
const a = track('bilibili:BV1:1', 1)
const b = track('bilibili:BV1:2', 2)

function memoryStorage() {
  const data = new Map<string, string>()
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, value: string) => void data.set(k, value),
    removeItem: (k: string) => void data.delete(k)
  } as Storage
  Object.assign(globalThis, {localStorage: storage})
  delete (globalThis as {biliMusicQueueRecoveryReady?: boolean}).biliMusicQueueRecoveryReady
  return data
}

function snapshot(state: Draft): JournalWrite {
  return {version: 2, state}
}

function oldDb(): Db {
  return {
    session: 'session-1',
    stamp: 'stamp-old',
    document: {
      queueId: 'q-old',
      revision: 1,
      managed: true,
      current: 'old-entry',
      entries: [{queueEntryId: 'old-entry', sourceEntryId: a.id, sourceId: 'builtin', bindingVersion: 0, status: 'ready', track: a}],
      sources: {}
    },
    checkpoint: {current: 'old-entry', progressSeconds: 12}
  }
}

function entries(db: Db) {
  const document = db.document as {entries?: Array<{queueEntryId: string; track?: Track}>} | undefined
  return document?.entries ?? []
}

function fakeTransport(db: Db, read?: () => Promise<unknown>) {
  const writes: Commit[] = []
  const transport = (async (command: string, payload?: Record<string, unknown>) => {
    if (command === 'playback_queue_read') return read ? read() : structuredClone(db)
    if (command === 'playback_queue_commit') {
      const {session, change} = payload as {session: string; change: Commit}
      expect(session).toBe(db.session)
      expect(change.expected ?? null).toBe(db.stamp ?? null)
      writes.push(change)
      if (change.document) db.document = structuredClone(change.document)
      db.checkpoint = structuredClone(change.checkpoint)
      db.stamp = `stamp-${writes.length}`
      return db.stamp
    }
    if (command === 'account_session') return db.session
    throw new Error(`unexpected command ${command}`)
  }) as unknown as JournalTransport
  return {transport, writes}
}

test('delayed hydration persists a clear after an earlier add instead of restoring the superseded add', async () => {
  memoryStorage()
  const db = oldDb()
  let openGate!: () => void
  const gate = new Promise<void>(resolve => {
    openGate = resolve
  })
  const {transport, writes} = fakeTransport(db, async () => {
    await gate
    return structuredClone(db)
  })
  const journal = new QueueJournal(transport, new QueueIndex())
  const reading = journal.read(key, null)
  journal.write(key, snapshot({queueId: 'local-add', queue: [b], queueBase: [b], current: null, progressSeconds: 0}))
  journal.write(key, snapshot({queueId: 'local-clear', queue: [], queueBase: [], current: null, progressSeconds: 0}))
  openGate()
  await reading
  await journal.settled()

  expect(writes).toHaveLength(1)
  expect(entries(db)).toHaveLength(0)
  const restarted = new QueueJournal(transport, new QueueIndex())
  const restored = await restarted.read(key, null)
  expect(restored?.state.queue).toEqual([])
  expect(restored?.state.current).toBeNull()
})

test('a failed startup read retries once edits arrive and persists them without committing the initial empty snapshot', async () => {
  memoryStorage()
  const db = oldDb()
  let failRead = true
  const {transport, writes} = fakeTransport(db, async () => {
    if (failRead) throw new Error('temporary read failure')
    return structuredClone(db)
  })
  const journal = new QueueJournal(transport, new QueueIndex())
  await expect(journal.read(key, null)).rejects.toThrow('temporary read failure')

  journal.write(key, snapshot({queueId: 'initial-empty', queue: [], queueBase: [], current: null, progressSeconds: 5}))
  failRead = false
  journal.write(key, snapshot({queueId: 'local-edit', queue: [b], queueBase: [b], current: b, progressSeconds: 17}))
  await journal.settled()

  expect(writes.length).toBeGreaterThan(0)
  for (const write of writes) {
    if (write.document) expect(write.document.entries.length).toBeGreaterThan(0)
  }
  expect(entries(db).map(row => row.track?.id)).toEqual([b.id])
  expect((db.checkpoint as {progressSeconds?: number}).progressSeconds).toBe(17)
  const restarted = new QueueJournal(transport, new QueueIndex())
  const restored = await restarted.read(key, null)
  expect(restored?.state.queue.map(item => item.id)).toEqual([b.id])
})

test('a failed startup read persists an explicit clear of the fallback queue', async () => {
  memoryStorage()
  const db = oldDb()
  let failRead = true
  const {transport, writes} = fakeTransport(db, async () => {
    if (failRead) throw new Error('temporary read failure')
    return structuredClone(db)
  })
  const legacy: StorageValue<Draft> = {version: 2, state: {queueId: 'q-old', queue: [a], queueBase: [a], current: a, progressSeconds: 12}}
  const journal = new QueueJournal(transport, new QueueIndex())
  await expect(journal.read(key, legacy)).rejects.toThrow('temporary read failure')

  failRead = false
  journal.write(key, snapshot({queueId: 'cleared', queue: [], queueBase: [], current: null, progressSeconds: 0}))
  await journal.settled()

  expect(writes).toHaveLength(1)
  expect(entries(db)).toHaveLength(0)
  const restarted = new QueueJournal(transport, new QueueIndex())
  const restored = await restarted.read(key, null)
  expect(restored?.state.queue).toEqual([])
})
