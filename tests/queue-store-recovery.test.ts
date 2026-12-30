import {setImmediate} from 'node:timers/promises'
import {expect, test, vi} from 'vitest'
import type {NativeAudioState} from '../src/features/player/contracts'
import type {Track} from '../src/domain/track'

type Db = {session: string; stamp?: string; document?: unknown; checkpoint?: unknown}
type Commit = {expected?: string | null; document?: {entries: Array<{track?: Track}>}; checkpoint?: Record<string, unknown>}

const control = vi.hoisted(() => ({
  mobile: false,
  transport: vi.fn(async (_action: string) => {}),
  receive: (_state: NativeAudioState) => {},
  sent: [] as string[][],
  header: {} as NativeAudioState,
  page: Promise.resolve({} as NativeAudioState),
  read: async (_payload?: unknown): Promise<unknown> => {
    throw new Error('queue read not configured')
  },
  commit: async (_payload?: unknown): Promise<string> => {
    throw new Error('queue commit not configured')
  }
}))

vi.mock('../src/services/platform', () => ({
  get isMobile() {
    return control.mobile
  },
  isIOS: false,
  get isAndroid() {
    return control.mobile
  },
  isOHOS: false
}))
vi.mock('../src/services/contentVisibility', async () => {
  const {create} = await import('zustand')
  return {useContentVisibility: create(() => ({session: 'preview', rules: []})), ensureVisibility: async () => {}}
})
vi.mock('../src/features/player/mobileAudio', () => ({
  observeMobileAudio: async (cb: typeof control.receive) => {
    control.receive = cb
  },
  snapshotMobileAudio: async () => control.header,
  mobilePlaybackClock: () => 0,
  setMobileCollection: async () => {},
  prepareMobileAudio: async () => {},
  playMobileAudio: async () => {},
  controlMobileAudio: control.transport
}))
vi.mock('../src/features/player/iosAudio', () => ({
  iosListenerAge: () => 0,
  restartIOSAudioObservation: async () => {},
  syncIOSQueue: async () => {}
}))
vi.mock('../src/features/player/androidAudio', () => ({
  syncAndroidQueue: async (rows: Track[]) => {
    control.sent.push(rows.map(r => r.id))
  }
}))
vi.mock('../src/features/player/ohosAudio', () => ({syncOHOSQueue: async () => {}}))
vi.mock('../src/services/desktopApi', () => ({
  inDesktopShell: true,
  configureLoudnessMode: async () => ({gainDb: 0}),
  getTrackPlaybackUrl: async (track: Track) => `local://${track.id}`,
  getTrackPlaybackPlan: async (track: Track) => ({url: `local://${track.id}`}),
  preparePlayedTrack: async (track: Track) => track,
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
vi.mock('../src/services/trackTrim', () => ({effectiveTrackBounds: () => ({introSeconds: 0, endSeconds: undefined}), getTrackTrim: async () => null}))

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

function oldDb() {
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
        if (command === 'plugin:android-player|snapshot') return control.page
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

test.each(['decoder failure', 'pause before ticket', 'confirmed paused reconnect'])('R78 native selection — %s', async scenario => {
  control.mobile = true
  control.header = {}
  try {
    const db = oldDb()
    control.sent = []
    db.document.managed = true
    db.document.entries.push({...db.document.entries[0], track: b, queueEntryId: 'B', sourceEntryId: b.id})
    const writes: Commit[] = []
    control.read = async () => structuredClone(db)
    control.commit = databaseWrites(db, writes)
    setupEnvironment(memoryStorage().storage)
    const store = await loadStore()
    await setImmediate()
    expect(store.getState().current?.id).toEqual(a.id)
    const next: NativeAudioState = {
      id: b.id,
      status: 'buffering',
      position: 0,
      stopped: true,
      awaitingHandoff: false,
      engineInstanceId: 'e',
      sessionId: 'b',
      sourceRevision: 2,
      sequence: 1,
      autonomousQueue: true,
      track: {...b, queueId: 'q-old', queueRevision: 1, queueEntryId: 'B', bindingStatus: 'ready', bindingVersion: 0}
    }
    if (scenario === 'confirmed paused reconnect') {
      control.receive({...next, status: 'paused', position: 21})
      await setImmediate()
      expect(db.checkpoint.current).toBe('B')
      expect(db.checkpoint.progressSeconds).toBe(21)
      return
    }
    control.receive(next)
    await setImmediate()
    control.receive(scenario === 'pause before ticket' ? {...next, status: 'paused', sequence: 2} : {...next, status: 'error', error: 'decoder failed', recoveryAttempted: true, sequence: 2})
    await setImmediate()
    expect(db.checkpoint.current).toEqual('old-entry')
    expect(db.checkpoint.progressSeconds).toBe(12)
    if (scenario === 'pause before ticket') {
      expect(store.getState().status).toBe('paused')
      control.transport.mockClear()
      await store.getState().toggle()
      expect(control.transport.mock.calls).toEqual([['resume-user']])
      expect(db.checkpoint.current).toBe('old-entry')
    }
    control.receive({...next, status: 'paused', awaitingHandoff: true, sequence: 3})
    await setImmediate()
    expect(db.checkpoint.current).toBe('old-entry')
    control.receive({...next, status: 'playing', stopped: false, position: 2, sequence: 4})
    await setImmediate()
    expect(store.getState().current?.id).toBe(b.id)
    expect(db.checkpoint.current).toBe('B')
  } finally {
    control.mobile = false
    control.header = {}
  }
})
test('R74 startup must not mirror stale queue before paused native expansion page', async () => {
  control.mobile = true
  control.header = {}
  try {
    const db = oldDb()
    control.sent = []
    const p = {...b, id: 'placeholder', resolveParts: true, source: {...b.source, cid: 0}}
    db.document.entries.push({...db.document.entries[0], track: p, queueEntryId: 'pending', sourceEntryId: p.id})
    const writes: Commit[] = []
    control.read = async () => structuredClone(db)
    control.commit = databaseWrites(db, writes)
    setupEnvironment(memoryStorage().storage)
    let reply!: (value: NativeAudioState) => void
    control.page = new Promise(resolve => (reply = resolve))
    control.header = {id: b.id, status: 'paused', position: 21, engineInstanceId: 'e', sessionId: 'b', sourceRevision: 2, sequence: 1, autonomousQueue: true, track: b, expansionVersion: 3, hasExpansions: true}
    const store = await loadStore()
    await setImmediate()
    const sent = [...control.sent]
    reply({...control.header, expansionOffset: 0, expandedEntries: {placeholder: [b]}})
    await setImmediate()
    expect(sent).toEqual([])
    expect(store.getState().current?.id).toBe(b.id)
    expect(store.getState().progressSeconds).toBe(21)
    expect(control.sent).toEqual([[a.id, b.id]])
  } finally {
    control.mobile = false
    control.header = {}
  }
})

test.each([true, false])('paused legacy and paged tombstones remove the unresolved group before mirror (legacy=%s)', async legacy => {
  control.mobile = true
  try {
    const db = oldDb()
    const p = {...b, id: 'placeholder', resolveParts: true, source: {...b.source, cid: 0}}
    db.document.entries.push({...db.document.entries[0], track: p, queueEntryId: 'pending', sourceEntryId: p.id})
    control.read = async () => structuredClone(db)
    control.commit = databaseWrites(db, [])
    setupEnvironment(memoryStorage().storage)
    control.sent = []
    const expandedEntries = {placeholder: []}
    control.header = {id: a.id, status: 'paused', position: 17, engineInstanceId: 'e', sessionId: 'a', track: a, ...(legacy ? {expandedEntries} : {expansionVersion: 1, hasExpansions: true})}
    control.page = Promise.resolve({...control.header, expansionOffset: 0, expandedEntries})
    const store = await loadStore()
    await setImmediate()
    expect(store.getState().status).toBe('paused')
    expect(store.getState().queue.map(t => t.id)).toEqual([a.id])
    expect(control.sent).toEqual([[a.id]])
  } finally {
    control.mobile = false
    control.header = {}
  }
})

test.each(['steady', 'startup', 'empty'])('R74 project complete pages before playback confirmation — %s', async mode => {
  control.mobile = true
  control.sent = []
  try {
    const db = oldDb()
    const p = {...b, id: 'placeholder', resolveParts: true, source: {...b.source, cid: 0}}
    db.document.entries.push({...db.document.entries[0], track: p, queueEntryId: 'pending', sourceEntryId: p.id})
    control.read = async () => structuredClone(db)
    control.commit = databaseWrites(db, [])
    setupEnvironment(memoryStorage().storage)
    let reply!: (state: NativeAudioState) => void
    control.page = new Promise(resolve => (reply = resolve))
    const pending: NativeAudioState = {id: b.id, status: 'buffering', position: 0, awaitingHandoff: true, engineInstanceId: 'e', sessionId: 'b', sourceRevision: 2, sequence: 2, autonomousQueue: true, track: b, expansionVersion: 3, hasExpansions: true}
    control.header = mode === 'steady' ? {id: a.id, status: 'playing', position: 12, engineInstanceId: 'e', sessionId: 'a', sourceRevision: 1, sequence: 1, autonomousQueue: true, track: a, expansionVersion: 2, hasExpansions: false} : pending
    const store = await loadStore()
    await setImmediate()
    if (mode === 'steady') {
      control.sent = []
      control.header = pending
      control.receive(pending)
      await setImmediate()
    }
    expect(control.sent).toEqual([])
    reply({...pending, expansionOffset: 0, expandedEntries: {placeholder: mode === 'empty' ? [] : [b]}})
    await setImmediate()
    const expected = mode === 'empty' ? [a.id] : [a.id, b.id]
    expect(store.getState().queue.map(row => row.id)).toEqual(expected)
    expect(store.getState().current?.id).toBe(a.id)
    expect(db.checkpoint.current).toBe('old-entry')
    expect(control.sent).toEqual([expected])
    if (mode === 'empty') return
    control.receive({...pending, sequence: 3, status: 'playing', position: 2, awaitingHandoff: false})
    await setImmediate()
    expect(store.getState().current?.id).toBe(b.id)
    expect(store.getState().queue.map(row => row.id)).toEqual(expected)
    expect(control.sent).toEqual([expected])
  } finally {
    control.mobile = false
    control.header = {}
  }
})
