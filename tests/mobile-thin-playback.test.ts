import {afterEach, beforeEach, expect, test, vi} from 'vitest'
import {invoke} from '@tauri-apps/api/core'
import {importedPresentation} from '../src/domain/importedPresentation'
import type {EntryQueue} from '../src/domain/playbackQueue'
import type {Track} from '../src/domain/track'
import {playIOSAudio, prepareIOSAudio} from '../src/features/player/iosAudio'
import {createNativeAudio} from '../src/features/player/nativeAudio'
import {mirrorTrack, nativeQueueEnvelope, resolveNativePlaybackBounds, writeNativeQueue} from '../src/features/player/nativeQueue'
import {clearTrackTrim, saveTrackTrim, setTrackTrimScope} from '../src/services/trackTrim'

const account = vi.hoisted(() => ({epoch: 1}))

vi.mock('../src/services/accountScope', () => ({accountEpoch: () => account.epoch}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
  isTauri: () => false,
  addPluginListener: vi.fn(async () => ({unregister: vi.fn(async () => undefined)}))
}))

function importedTrack(): Track {
  const base: Track = {
    id: 'bilibili:BV1GJ411x7h7:1',
    source: {provider: 'bilibili', bvid: 'BV1GJ411x7h7', cid: 1, page: 1},
    title: '毛不易《呓语》现场录屏',
    displayTitle: '毛不易《呓语》现场录屏',
    artist: '搬运UP主',
    coverUrl: 'https://bili.invalid/raw-cover.jpg',
    durationSeconds: 240,
    liked: false,
    titleOverridden: false,
    importedEntry: {
      entryId: 'entry-1',
      playlistId: 'import:qq',
      order: 0,
      trackId: 'bilibili:BV1GJ411x7h7:1',
      revision: 'rev-1',
      song: {
        sourceId: 'qq:1',
        title: '呓语',
        artists: ['毛不易'],
        album: '小王',
        coverUrl: 'https://music.invalid/catalog-cover.jpg'
      }
    }
  }
  return importedPresentation(base)
}

beforeEach(() => {
  account.epoch++
  setTrackTrimScope('test-mobile-scope')
  clearTrackTrim('bilibili:BV1GJ411x7h7:1')
  vi.mocked(invoke)
    .mockReset()
    .mockImplementation(async command => {
      if (command === 'account_session') return 'session-mobile'
      return undefined
    })
})

afterEach(() => {
  clearTrackTrim('bilibili:BV1GJ411x7h7:1')
})

test('D-02: mobile queue mirror, occurrences, and iOS play/prepare preserve importedPresentation catalog metadata', async () => {
  const track = importedTrack()
  const mirrored = mirrorTrack(track)
  expect(mirrored.title).toBe('呓语')
  expect(mirrored.displayTitle).toBe('呓语')
  expect(mirrored.artist).toBe('毛不易')
  expect(mirrored.album).toBe('小王')
  expect(mirrored.coverUrl).toBe('https://music.invalid/catalog-cover.jpg')
  expect(mirrored.importedSourceMetadata?.title).toBe('毛不易《呓语》现场录屏')
  expect(mirrored.importedEntry?.entryId).toBe('entry-1')

  const envelope = await nativeQueueEnvelope([track], 'all', false, 0)
  const firstTrack = envelope.tracks[0] as Track
  expect(firstTrack.title).toBe('呓语')
  expect(firstTrack.artist).toBe('毛不易')
  expect(firstTrack.coverUrl).toBe('https://music.invalid/catalog-cover.jpg')
  expect(firstTrack.importedSourceMetadata?.title).toBe('毛不易《呓语》现场录屏')

  const occurrences: EntryQueue = {
    queueId: 'q-mobile',
    revision: 4,
    current: 'occ-1',
    sources: {},
    entries: [
      {
        queueEntryId: 'occ-1',
        sourceEntryId: 'src-1',
        sourceId: 'playlist',
        bindingVersion: 2,
        status: 'ready',
        track
      }
    ]
  }
  const occEnvelope = await nativeQueueEnvelope([], 'all', false, 0, {kind: 'playlist', occurrences})
  const firstOcc = occEnvelope.tracks[0] as Track
  expect(firstOcc.title).toBe('呓语')
  expect(firstOcc.importedSourceMetadata?.title).toBe('毛不易《呓语》现场录屏')

  await prepareIOSAudio(track, 0)
  const prepareArgs = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'plugin:ios-player|control')?.[1] as {track: Track}
  expect(prepareArgs.track.title).toBe('呓语')
  expect(prepareArgs.track.artist).toBe('毛不易')
  expect(prepareArgs.track.coverUrl).toBe('https://music.invalid/catalog-cover.jpg')
  expect(prepareArgs.track.importedSourceMetadata?.title).toBe('毛不易《呓语》现场录屏')

  await playIOSAudio(track, 'http://127.0.0.1:1234/media', 0, 1, true)
  const playArgs = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'plugin:ios-player|play')?.[1] as {track: Track}
  expect(playArgs.track.title).toBe('呓语')
  expect(playArgs.track.coverUrl).toBe('https://music.invalid/catalog-cover.jpg')
  expect(playArgs.track.importedSourceMetadata?.title).toBe('毛不易《呓语》现场录屏')
})

test('D-09: mobile queue mirrors and native play serialize trackTrim bounds and resync on trim edits', async () => {
  const track = importedTrack()
  saveTrackTrim(track.id, 12, 15)

  const bounds = resolveNativePlaybackBounds(track)
  expect(bounds).toEqual({
    startMs: 12_000,
    endMs: 225_000,
    introSeconds: 12,
    endSeconds: 225
  })

  // Tracks with unknown duration keep deferred outroMs so Rust/native clamp once duration is known.
  const unknownDurationBounds = resolveNativePlaybackBounds({...track, durationSeconds: 0})
  expect(unknownDurationBounds).toEqual({
    startMs: 12_000,
    outroMs: 15_000,
    introSeconds: 12
  })

  // Tracks shorter than or equal to MIN_PLAYABLE_SPAN_SECONDS (5s) collapse to untrimmed.
  expect(resolveNativePlaybackBounds({...track, durationSeconds: 5})).toBeUndefined()

  await writeNativeQueue('android-player', [track], 'all', false, 0)
  const androidQueueCall = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'plugin:android-player|queue')
  expect(androidQueueCall).toBeDefined()
  const androidPayload = JSON.parse((androidQueueCall![1] as {data: string}).data) as {tracks: Array<Track & {bounds?: unknown}>}
  expect(androidPayload.tracks[0].bounds).toEqual(bounds)

  // Updating trackTrim automatically pushes refreshed bounds to the active mobile queue.
  vi.mocked(invoke).mockClear()
  saveTrackTrim(track.id, 20, 10)
  await vi.waitFor(() => {
    expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'plugin:android-player|queue')).toBe(true)
  })
  const refreshedCall = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'plugin:android-player|queue')
  const refreshedPayload = JSON.parse((refreshedCall![1] as {data: string}).data) as {tracks: Array<Track & {bounds?: unknown}>}
  expect(refreshedPayload.tracks[0].bounds).toEqual({
    startMs: 20_000,
    endMs: 230_000,
    introSeconds: 20,
    endSeconds: 230
  })

  // Direct mobile play payload also carries bounds for Android/OHOS.
  const ohos = createNativeAudio('ohos-player', async () => undefined)
  await ohos.observe(() => undefined)
  await ohos.play(track, 'http://127.0.0.1:1234/media', 0, 1, true)
  const ohosPlay = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'plugin:ohos-player|play')?.[1] as {bounds?: unknown}
  expect(ohosPlay.bounds).toEqual({
    startMs: 20_000,
    endMs: 230_000,
    introSeconds: 20,
    endSeconds: 230
  })
})
