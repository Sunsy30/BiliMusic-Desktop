import {setImmediate} from 'node:timers/promises'
import {expect, test, vi} from 'vitest'
import type {Track} from '../src/domain/track'

type Db = {session: string; stamp?: string; document?: unknown; checkpoint?: unknown}
type Commit = {expected?: string | null; document?: {entries: Array<{track?: Track}>}; checkpoint?: Record<string, unknown>}

const control = vi.hoisted(() => ({
  read: async (_payload?: unknown): Promise<unknown> => {
    throw new Error('queue read not configured')
  },
  commit: async (_payload?: unknown): Promise<string> => {
    throw new Error('queue commit not configured')
  }
}))

vi.mock('../src/services/platform', () => ({isMobile: false, isIOS: false, isAndroid: false, isOHOS: false}))
vi.mock('../src/services/contentVisibility', async () => {
  const {create} = await import('zustand')
  return {useContentVisibility: create(() => ({session: 'preview', rules: []})), ensureVisibility: async () => {}}
})
vi.mock('../src/features/player/mobileAudio', () => ({
  observeMobileAudio: async () => {},
  snapshotMobileAudio: async () => ({}),
  mobilePlaybackClock: () => 0,
  setMobileCollection: async () => {},
  prepareMobileAudio: async () => {},
  playMobileAudio: async () => {},
  controlMobileAudio: async () => {}
}))
vi.mock('../src/features/player/iosAudio', () => ({
  iosListenerAge: () => 0,
  restartIOSAudioObservation: async () => {},
  syncIOSQueue: async () => {}
}))
vi.mock('../src/features/player/androidAudio', () => ({syncAndroidQueue: async () => {}}))
vi.mock('../src/features/player/ohosAudio', () => ({syncOHOSQueue: async () => {}}))
vi.mock('../src/services/desktopApi', () => ({
  inDesktopShell: true,
  configureLoudnessMode: async () => ({gainDb: 0}),
  getTrackPlaybackUrl: async (track: Track) => `local://${track.id}`,
  getTrackPlaybackPlan: async (track: Track) => ({url: `local://${track.id}`}),
  recordPlayedTrack: async (track: Track) => track,
  getVideoParts: async () => ({parts: []})
}))
vi.mock('../src/features/player/playbackPosition', () => ({
  playbackPositionScope: async () => undefined,
  readPlaybackPosition: async () => 0,
  readPlaybackCheckpoint: async () => null,
  writePlaybackPosition: async () => {},
  usablePlaybackPosition: (position: number) => position
}))
vi.mock('../src/services/mediaSources', () => ({videoDetailFromTrack: () => ({parts: []})}))
vi.mock('../src/services/videoPages', () => ({getVideoPages: async () => []}))
vi.mock('../src/features/library/demoTracks', () => ({demoTracks: []}))
vi.mock('../src/services/playlistProgress', () => ({clearPlaylistProgress: async () => {}, recordPlaylistProgress: async () => {}}))
vi.mock('../src/services/trackTrim', () => ({effectiveTrackBounds: () => undefined, getTrackTrim: async () => null}))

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

function oldDb(): Db {
  return {
    session: 'session-1',
    stamp: 'stamp-old',
    document: {
      queueId: 'q-old',
      revision: 1,
      managed: false,
      current: 'old-entry',
      entries: [{queueEntryId: 'old-entry', sourceEntryId: a.id, sourceId: 'builtin', bindingVersion: 0, status: 'ready', track: a}],
      sources: {}
    },
    checkpoint: {current: 'old-entry', progressSeconds: 12}
  }
}

function memoryStorage() {
  const data = new Map<string, string>()
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, value: string) => void data.set(k, value),
    removeItem: (k: string) => void data.delete(k)
  } as Storage
  return {storage, data}
}

function setupEnvironment(storage: Storage) {
  const windowTarget = Object.assign(new EventTarget(), {
    location: {search: ''},
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout,
    clearTimeout,
    __TAURI_INTERNALS__: {
      invoke: async (command: string, payload?: unknown) => {
        if (command === 'playback_queue_read') return control.read(payload)
        if (command === 'playback_queue_commit') return control.commit(payload)
        if (command === 'account_session') return 'session-1'
        if (command === 'playback_checkpoint') return null
        if (command === 'listening_scope') return 'local'
        throw new Error(`unexpected Tauri command: ${command}`)
      }
    }
  })
  Object.assign(globalThis, {
    window: windowTarget,
    document: Object.assign(new EventTarget(), {hidden: false}),
    localStorage: storage,
    sessionStorage: {removeItem() {}},
    isTauri: true
  })
  return windowTarget
}

function databaseWrites(db: Db, writes: Commit[]) {
  return async (payload?: unknown) => {
    const {session, change} = payload as {session: string; change: Commit}
    expect(session).toBe(db.session)
    expect(change.expected ?? null).toBe(db.stamp ?? null)
    writes.push(change)
    if (change.document) db.document = structuredClone(change.document)
    db.checkpoint = structuredClone(change.checkpoint)
    db.stamp = `stamp-${writes.length}`
    return db.stamp
  }
}

async function loadStore() {
  vi.resetModules()
  return (await import('../src/features/player/playerStore')).usePlayerStore
}

async function waitFor(check: () => boolean, label: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return
    await setImmediate()
  }
  throw new Error(`timed out waiting for ${label}`)
}

function entries(db: Db) {
  return (db.document as {entries?: Array<{track?: Track}>} | undefined)?.entries ?? []
}

test('delayed hydration persists add then clear and leaves an empty queue', async () => {
  const {storage} = memoryStorage()
  const db = oldDb()
  let openGate!: () => void
  const gate = new Promise<void>(resolve => {
    openGate = resolve
  })
  const writes: Commit[] = []
  let reads = 0
  control.read = async () => {
    reads++
    await gate
    return structuredClone(db)
  }
  control.commit = databaseWrites(db, writes)
  setupEnvironment(storage)
  const store = await loadStore()
  store.getState().enqueue([b])
  expect(store.getState().queue.map(item => item.id)).toEqual([b.id])
  store.getState().clearQueue()
  expect(store.getState().queue).toEqual([])
  openGate()
  await waitFor(() => reads === 1 && writes.length === 1, 'clear snapshot commit')
  expect(entries(db)).toHaveLength(0)
  expect((db.checkpoint as {current?: string}).current).toBeUndefined()
})

test('a transient startup read failure retries and keeps old plus edited queue entries', async () => {
  const {storage} = memoryStorage()
  const db = oldDb()
  const writes: Commit[] = []
  let reads = 0
  control.read = async () => {
    reads++
    if (reads === 1) throw new Error('temporary read failure')
    return structuredClone(db)
  }
  control.commit = databaseWrites(db, writes)
  setupEnvironment(storage)
  const store = await loadStore()
  await waitFor(
    () =>
      reads === 2 &&
      store
        .getState()
        .queue.map(item => item.id)
        .join(',') === a.id,
    'recovered hydration'
  )
  store.getState().enqueue([b])
  await waitFor(() => writes.length === 1, 'queue edit commit')
  expect(entries(db).map(row => row.track?.id)).toEqual([a.id, b.id])
  for (const write of writes) if (write.document) expect(write.document.entries.length).toBeGreaterThan(0)
})

test('a later edit retries after the startup read recovers without committing an empty queue', async () => {
  const {storage} = memoryStorage()
  const db = oldDb()
  const writes: Commit[] = []
  let failRead = true
  let reads = 0
  control.read = async () => {
    reads++
    if (failRead) throw new Error('queue database unavailable')
    return structuredClone(db)
  }
  control.commit = databaseWrites(db, writes)
  setupEnvironment(storage)
  const store = await loadStore()
  await waitFor(() => reads === 2, 'initial retry failure')
  await setImmediate() // Let the failed request settle before simulating a later edit.
  expect(store.getState().queue).toEqual([])
  failRead = false
  store.getState().enqueue([b])
  await waitFor(() => writes.length === 1, 'edit retry commit')
  expect(entries(db).map(row => row.track?.id)).toEqual([b.id])
  for (const write of writes) if (write.document) expect(write.document.entries.length).toBeGreaterThan(0)
})

test('persisted empty fallback is not written as an empty document when no edit happened', async () => {
  const {storage} = memoryStorage()
  const db = oldDb()
  const writes: Commit[] = []
  control.read = async () => {
    throw new Error('queue database unavailable')
  }
  control.commit = databaseWrites(db, writes)
  setupEnvironment(storage)
  const store = await loadStore()
  await waitFor(() => store.getState().queue.length === 0, 'fallback hydration')
  await setImmediate()
  expect(writes).toHaveLength(0)
  expect(entries(db).map(row => row.track?.id)).toEqual([a.id])
  expect(JSON.parse(storage.getItem(key) ?? '{"state":{}}').state.queue).toBeUndefined()
})

test('an edit during a failed initial read shares the hydration retry and commits once', async () => {
  const {storage} = memoryStorage()
  const db = oldDb()
  const writes: Commit[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  let reads = 0
  control.read = async () => {
    if (++reads === 1) {
      await gate
      throw new Error('temporary read failure')
    }
    return structuredClone(db)
  }
  control.commit = databaseWrites(db, writes)
  setupEnvironment(storage)
  const store = await loadStore()
  store.getState().enqueue([b])
  release()
  await waitFor(() => writes.length > 0, 'retry commit')
  expect(reads).toBe(2)
  expect(writes).toHaveLength(1)
  expect(entries(db).map(row => row.track?.id)).toEqual([b.id])
})
