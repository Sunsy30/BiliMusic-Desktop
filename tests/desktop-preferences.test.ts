import {vi, test, expect, afterEach} from 'vitest'
const output = vi.hoisted(() => ({enabled: true}))
vi.mock('../src/features/player/desktopOutput', () => ({
  get desktopOutput() {
    return output.enabled
  },
  receive: vi.fn()
}))
import {QueueJournal, QueueIndex} from '../src/features/player/queueJournal'
afterEach(() => {
  output.enabled = true
  vi.unstubAllGlobals()
})
test('muting the desktop owner must survive reload without writing its clock', async () => {
  const key = 'bm-review'
  const ls = new Map<string, string>()
  vi.stubGlobal('localStorage', {getItem: (k: string) => ls.get(k) ?? null, setItem: (k: string, v: string) => ls.set(k, v)})
  const t = {id: 'a', source: {provider: 'bilibili', cid: 1, bvid: 'a'}, title: 'A'}
  const page = {session: 'account', stamp: 's:1', structure: 's', offset: 0, length: 1, document: {queueId: 'q', revision: 1, sources: [], entries: [{queueEntryId: 'e', track: t, status: 'ready', bindingVersion: 1}]}, checkpoint: {current: 'e', progressSeconds: 42}}
  const calls: string[] = []
  const send = async (name: string) => {
    calls.push(name)
    return structuredClone(page)
  }
  const j = new QueueJournal(send as never, new QueueIndex())
  const initial = {queue: [], current: null, volume: 0.7, muted: false}
  const saved = await j.read(key, {state: initial, version: 2})
  j.observeNative('engine:session')
  const state = {...saved!.state, volume: 0.1, muted: true}
  j.write(key, {state, version: 2})
  await j.settled()
  const stored = JSON.parse(ls.get(key)!).state

  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatch(/^(desktop_audio|playback_queue_read)$/)
  expect(stored).toEqual({volume: 0.1, muted: true})
  const stale = {...state, volume: 0.9, muted: false}
  j.write(key, {state: stale, version: 2})
  j.observeNative('engine:replacement')
  await j.settled()
  expect(JSON.parse(ls.get(key)!).state).toEqual(stored)
  expect(calls).toHaveLength(1)
  const reload = new QueueJournal(send as never, new QueueIndex())
  const result = await reload.read(key, JSON.parse(ls.get(key)!))
  expect(result?.state).toMatchObject({...stored, progressSeconds: 42})
})

test('handoffToWeb clears native authority and refreshes stamp so progress and preferences keep persisting', async () => {
  const key = 'bm-handoff-web'
  const ls = new Map<string, string>()
  vi.stubGlobal('localStorage', {getItem: (k: string) => ls.get(k) ?? null, setItem: (k: string, v: string) => ls.set(k, v)})
  const t1 = {id: 'a', source: {provider: 'bilibili' as const, cid: 1, bvid: 'a', page: 1}, title: 'A', durationSeconds: 180, liked: false}
  const t2 = {id: 'b', source: {provider: 'bilibili' as const, cid: 2, bvid: 'b', page: 1}, title: 'B', durationSeconds: 180, liked: false}
  let dbStamp = 's:1'
  let dbCheckpoint: Record<string, unknown> = {current: 'e1', progressSeconds: 10}
  const doc = {
    queueId: 'q',
    revision: 1,
    sources: {},
    entries: [
      {queueEntryId: 'e1', sourceEntryId: 'a', bindingVersion: 1, status: 'ready', track: t1},
      {queueEntryId: 'e2', sourceEntryId: 'b', bindingVersion: 1, status: 'ready', track: t2}
    ]
  }
  const commits: Record<string, unknown>[] = []
  const send = async (name: string, args?: {change?: {expected?: string; checkpoint?: Record<string, unknown>}}) => {
    if (name === 'desktop_audio') {
      return {session: 'account', stamp: dbStamp, structure: 's', offset: 0, length: 2, document: structuredClone(doc), checkpoint: structuredClone(dbCheckpoint)}
    }
    if (name === 'playback_queue_read') {
      return {session: 'account', stamp: dbStamp, document: structuredClone(doc), checkpoint: structuredClone(dbCheckpoint)}
    }
    if (name === 'playback_queue_commit') {
      const change = args?.change
      if (change?.expected && change.expected !== dbStamp) {
        throw Object.assign(new Error('conflict'), {code: 'queue_conflict'})
      }
      dbStamp = 's:' + (commits.length + 10)
      dbCheckpoint = structuredClone(change?.checkpoint ?? {})
      commits.push(dbCheckpoint)
      return dbStamp
    }
    throw new Error(`unexpected command ${name}`)
  }

  const j = new QueueJournal(send as never, new QueueIndex())
  const initial = {queue: [], current: null, volume: 0.7, muted: false}
  const saved = await j.read(key, {state: initial, version: 2})
  j.observeNative('engine:s1')

  // Simulate desktop Rust advancing checkpoints directly in SQLite while desktopOutput is true.
  dbStamp = 's:5'
  dbCheckpoint = {current: 'e1', progressSeconds: 45, nativeSession: 'engine:s1'}

  // Handoff back to Web Audio.
  output.enabled = false
  j.handoffToWeb()

  // Subsequent non-document writes (track switch, progress tick, preference changes) must persist.
  const webState1 = {...saved!.state, current: t2, progressSeconds: 12, volume: 0.4, muted: true}
  j.write(key, {state: webState1, version: 2})
  await j.settled()
  expect(commits).toHaveLength(1)
  expect(dbCheckpoint).toMatchObject({current: 'e2', progressSeconds: 12})
  expect(dbCheckpoint.nativeSession).toBeUndefined()
  expect(JSON.parse(ls.get(key)!).state).toMatchObject({volume: 0.4, muted: true})

  const webState2 = {...webState1, progressSeconds: 88, volume: 0.85, muted: false}
  j.write(key, {state: webState2, version: 2})
  await j.settled()
  expect(commits).toHaveLength(2)
  expect(dbCheckpoint).toMatchObject({current: 'e2', progressSeconds: 88})
  expect(JSON.parse(ls.get(key)!).state).toMatchObject({volume: 0.85, muted: false})
})
