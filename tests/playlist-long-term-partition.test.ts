import {expect, test, vi} from 'vitest'
import {installVitestBrowserGlobals} from './helpers/vitest-env'

type PlayerSnapshot = {status: string; current: {id: string} | null; rate: number}

type Fixture = {
  calls: string[]
  scope: string
  session: string
  scopeFailure: Error | null
  records: Array<{command: string; args: unknown}>
  position: number
  playerState: PlayerSnapshot
  playerListeners: Array<(state: PlayerSnapshot) => void>
}

const fixture = vi.hoisted((): Fixture => ({
  calls: [],
  scope: '',
  session: '',
  scopeFailure: null,
  records: [],
  position: 0,
  playerState: {status: 'playing', current: null, rate: 1},
  playerListeners: []
}))

vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => true,
  invoke: async (command: string, args?: unknown) => {
    fixture.calls.push(command)
    if (command === 'listening_scope') {
      if (fixture.scopeFailure) throw fixture.scopeFailure
      return fixture.scope
    }
    if (command === 'account_session') return fixture.session
    if (command === 'listening_record' || command === 'playback_checkpoint') {
      fixture.records.push({command, args})
      return command === 'playback_checkpoint' ? null : undefined
    }
    throw new Error(`unexpected Tauri command: ${command}`)
  }
}))
vi.mock('../src/services/platform', () => ({isMobile: false, isIOS: false, isAndroid: false, isOHOS: false}))
vi.mock('../src/services/desktopApi', () => ({inDesktopShell: true}))
vi.mock('../src/shared/randomUuid', () => ({randomUuid: () => 'fixed-session-id'}))
vi.mock('../src/features/player/playerStore', () => ({
  playbackClock: () => fixture.position,
  usePlayerStore: {
    getState: () => fixture.playerState,
    subscribe: (callback: (state: PlayerSnapshot) => void) => {
      fixture.playerListeners.push(callback)
      return () => {}
    }
  }
}))

let stored = new Map<string, string>()

function installStorage() {
  Object.assign(globalThis, {
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, String(value)),
      removeItem: (key: string) => void stored.delete(key),
      clear: () => stored.clear()
    } as Storage
  })
}

function resetFixture(scope: string, session: string) {
  fixture.calls = []
  fixture.scope = scope
  fixture.session = session
  fixture.scopeFailure = null
  fixture.records = []
  fixture.position = 0
  fixture.playerState = {status: 'playing', current: null, rate: 1}
  fixture.playerListeners = []
}

async function bootPartition(scope: string, session: string) {
  vi.resetModules()
  resetFixture(scope, session)
  installVitestBrowserGlobals()
  installStorage()
  const playlist = await import('../src/services/playlistProgress')
  const trim = await import('../src/services/trackTrim')
  await vi.waitFor(() => {
    expect(playlist.usePlaylistProgress.getState().ready).toBe(true)
    expect(trim.useTrackTrim.getState().ready).toBe(true)
  })
  return {playlist, trim}
}

const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise(resolve => setImmediate(resolve))
}

test('same account reconnect restores playlist progress and trim while another account stays isolated', async () => {
  stored = new Map()
  const first = await bootPartition('42', 'session-1')
  expect(fixture.calls).toEqual(['listening_scope', 'listening_scope'])
  first.playlist.recordPlaylistProgress('playlist:a', 't2', 'BV1t2')
  first.trim.saveTrackTrim('t1', 18, 0)
  expect(first.playlist.usePlaylistProgress.getState().entries['playlist:a']?.trackId).toBe('t2')
  expect(first.trim.getTrackTrim('t1')).toMatchObject({introSeconds: 18, outroSeconds: 0})

  // Reconnect with the same long-term account partition and a fresh session.
  const reconnected = await bootPartition('42', 'session-reconnected')
  expect(reconnected.playlist.usePlaylistProgress.getState().scope).toBe('42')
  expect(reconnected.trim.useTrackTrim.getState().scope).toBe('42')
  expect(reconnected.playlist.usePlaylistProgress.getState().entries['playlist:a']?.trackId).toBe('t2')
  expect(reconnected.trim.getTrackTrim('t1')).toMatchObject({introSeconds: 18, outroSeconds: 0})

  // A different account partition cannot read or overwrite the first account's entries.
  const other = await bootPartition('43', 'session-other')
  expect(other.playlist.usePlaylistProgress.getState().entries).toEqual({})
  expect(other.trim.getTrackTrim('t1')).toBeUndefined()
  other.playlist.recordPlaylistProgress('playlist:b', 'b1', 'BV1b1')
  other.trim.saveTrackTrim('b1', 4, 7)

  const restored = await bootPartition('42', 'session-3')
  expect(restored.playlist.usePlaylistProgress.getState().entries['playlist:a']?.trackId).toBe('t2')
  expect(restored.playlist.usePlaylistProgress.getState().entries['playlist:b']).toBeUndefined()
  expect(restored.trim.getTrackTrim('t1')?.introSeconds).toBe(18)
  expect(restored.trim.getTrackTrim('b1')).toBeUndefined()
  const progress = JSON.parse(stored.get('bilimusic-playlist-progress-v1') ?? '{}')
  const trim = JSON.parse(stored.get('bilimusic-track-trim-v1') ?? '{}')
  expect(progress['42']?.['playlist:a']?.trackId).toBe('t2')
  expect(progress['43']?.['playlist:b']?.trackId).toBe('b1')
  expect(trim['42']?.t1?.introSeconds).toBe(18)
  expect(trim['43']?.b1?.introSeconds).toBe(4)
})

test('playback validation uses the ephemeral account session instead of the long-term partition', async () => {
  stored = new Map()
  vi.resetModules()
  resetFixture('42', 'session-1')
  installVitestBrowserGlobals()
  installStorage()
  const position = await import('../src/features/player/playbackPosition')

  expect(await position.playbackPositionScope()).toBe('session-1')
  await position.readPlaybackCheckpoint('t1', await position.playbackPositionScope())
  expect(fixture.records).toEqual([{command: 'playback_checkpoint', args: {trackId: 't1', scope: 'session-1'}}])

  fixture.session = 'session-2'
  expect(await position.playbackPositionScope()).toBe('session-2')
  expect(fixture.calls).not.toContain('listening_scope')
  expect(fixture.calls).not.toContain('42')
})

test('listening statistics validate records with the current account session only', async () => {
  stored = new Map()
  vi.resetModules()
  resetFixture('42', 'session-1')
  const window = installVitestBrowserGlobals()
  Object.assign(window, {clearInterval: () => {}})
  installStorage()
  const now = vi.spyOn(performance, 'now').mockReturnValue(0)
  const statistics = await import('../src/features/player/listeningStatistics')

  fixture.playerState = {status: 'playing', current: {id: 'track-a'}, rate: 1}
  const stop = statistics.startListeningStatistics()
  await flush()
  expect(fixture.calls).toContain('account_session')
  expect(fixture.calls).not.toContain('listening_scope')

  // Refresh the session, then flush by switching tracks.
  fixture.session = 'session-2'
  window.dispatchEvent(new Event('bilimusic-account-changed'))
  await flush()
  now.mockReturnValue(2000)
  fixture.position = 2
  fixture.playerState = {status: 'playing', current: {id: 'track-b'}, rate: 1}
  fixture.playerListeners.at(-1)?.(fixture.playerState)
  await vi.waitFor(() => expect(fixture.records.length).toBeGreaterThan(0))
  expect(fixture.records[0]).toMatchObject({
    command: 'listening_record',
    args: {scope: 'session-2', trackId: 'track-a', seconds: 2, sessionId: 'fixed-session-id'}
  })
  expect(stop).toBeTypeOf('function')
  stop?.()
  now.mockRestore()
})
