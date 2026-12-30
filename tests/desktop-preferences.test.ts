import {vi, test, expect, afterEach} from 'vitest'
vi.mock('../src/features/player/desktopOutput', () => ({desktopOutput: true, receive: vi.fn()}))
import {QueueJournal, QueueIndex} from '../src/features/player/queueJournal'
afterEach(() => {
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
