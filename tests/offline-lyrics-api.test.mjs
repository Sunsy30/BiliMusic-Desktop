import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {test} from 'node:test'
import {build} from 'esbuild'

const compiled = await build({
  stdin: {
    contents: `
      export {getStoredLyrics, setStoredLyricsBias, saveLibraryTrack, recordPlayedTrack, addTracksToPlaylist, toggleStoredFavorite} from './src/services/desktopApi'
      export {fillLocalMusicCover} from './src/services/localMusicLyrics'
      export {fromStoredTrack} from './src/services/trackSerialization'
      export {nativeQueueEnvelope} from './src/features/player/nativeQueue'
      export {getSubtitles, getSubtitleLines} from './src/services/mediaSources'
      export {advanceAccountEpoch} from './src/services/accountScope'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  plugins: [
    {
      name: 'offline-lyrics-ipc',
      setup(builder) {
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'core', namespace: 'offline'}))
        builder.onLoad({filter: /^core$/, namespace: 'offline'}, () => ({
          contents: 'export const isTauri=()=>true; export const invoke=(...args)=>fixture.invoke(...args); export class Channel {}'
        }))
      }
    }
  ]
})
const module = {exports: {}}
const calls = []
let stored
const choice = {language: 'ai-zh', languageKey: 'zh', ai: true, label: 'AI 中文'}
const line = {timeMs: 0, endTimeMs: 1000, text: '离线字幕'}
new Function('require', 'module', 'exports', 'fixture', compiled.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports, {
  invoke(command, args) {
    calls.push([command, args])
    switch (command) {
      case 'lyrics_get':
        return stored
      case 'bili_subtitles':
        return [choice]
      case 'bili_subtitle_lines':
        return [line]
      default:
        throw new Error('unexpected online lookup')
    }
  }
})
const {getStoredLyrics, getSubtitles, getSubtitleLines} = module.exports
const bvid = 'BV1test12345'
const cid = 42
const trackId = `bilibili:${bvid}:${cid}`

test('offline lyrics query SQLite even with an uncached sync selection, without rehydrating over the network', async () => {
  for (const rawText of ['[00:00]离线歌词', '']) {
    stored = {trackId, rawText, provider: 'lrclib', providerLyricId: '7'}
    assert.equal(await getStoredLyrics(trackId, true), stored)
  }
  assert.deepEqual(calls.splice(0), [
    ['lyrics_get', {trackId}],
    ['lyrics_get', {trackId}]
  ])
})

test('offline subtitle list and selected cue reads pass the local-only flag to IPC', async () => {
  assert.deepEqual(await getSubtitles(bvid, cid, true), [choice])
  assert.deepEqual(await getSubtitleLines(bvid, cid, choice.language, true), [line])
  assert.deepEqual(calls.splice(0), [
    ['bili_subtitles', {bvid, cid, offlineOnly: true}],
    ['bili_subtitle_lines', {bvid, cid, language: choice.language, offlineOnly: true}]
  ])
})

const id = 'local:music:00000000-0000-4000-8000-000000000001'
const record = {id, bvid: id, cid: 1, page: 1, title: '测试样本', artist: '演唱者', liked: false, durationSeconds: 180}
const fileLyrics = '[00:01.50]第一段\n[00:02.20]第二段'

function fixture(replies = {}) {
  const mod = {exports: {}}
  const calls = []
  const events = []
  globalThis.window = {dispatchEvent: event => events.push(event)}
  new Function('require', 'module', 'exports', 'fixture', compiled.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports, {
    invoke: (command, args) => {
      calls.push([command, args])
      if (command === 'account_session') return 'account-a'
      if (replies[command]) return replies[command](args)
      assert.fail('Unexpected IPC: ' + command)
    }
  })
  return {api: mod.exports, track: mod.exports.fromStoredTrack(record), calls, events}
}

test('local playback never records a fake video or writes a mixed playlist, and the mobile mirror carries no image bytes', async () => {
  const {api, track, calls} = fixture()
  assert.equal(track.source.provider, 'local')
  assert.equal(await api.recordPlayedTrack(track), track)
  await assert.rejects(api.toggleStoredFavorite(id))
  await assert.rejects(api.saveLibraryTrack(track))
  await assert.rejects(api.addTracksToPlaylist('playlist', ['bilibili:BV123:1', id]))
  assert.deepEqual(calls, [])
  const mirror = await api.nativeQueueEnvelope([{...track, coverUrl: 'data:image/jpeg;base64,AAAA'}], 'all', false, null)
  assert.equal(mirror.tracks[0].coverUrl, undefined)
  assert.equal(mirror.tracks[0].source.provider, 'local')
  assert.equal(mirror.entryOrder, undefined)
  assert.deepEqual(mirror.entryOrigins, {})
})

test('offline file lyrics load before playback, share one read and support manual timing without cloud events', async () => {
  let saved = null
  const {api, calls, events} = fixture({
    lyrics_get: () => saved,
    local_music_lyrics: input => {
      assert.deepEqual(input, {trackId: id, expectedAccountSession: 'account-a'})
      return fileLyrics
    },
    lyrics_save: input => {
      assert.equal(input.manual, false)
      assert.equal(input.expectedAccountSession, 'account-a')
      saved = {...input.lyrics, trackId: input.trackId, biasMs: 0, writeToken: 'v1', accountSession: 'account-a'}
      return saved
    },
    lyrics_set_bias: input => {
      assert.equal(input.expectedAccountSession, 'account-a')
      assert.equal(input.trackId, id)
      assert.equal(input.expected, saved)
      saved = {...saved, biasMs: input.biasMs, writeToken: 'v2'}
      return {status: 'saved', lyrics: saved}
    }
  })
  const [lyrics, duplicate] = await Promise.all([api.getStoredLyrics(id, true), api.getStoredLyrics(id, true)])
  assert.equal(lyrics, duplicate)
  assert.equal(lyrics.provider, 'local')
  assert.deepEqual(
    JSON.parse(lyrics.parsedJson).map(line => line.timeMs),
    [1500, 2200]
  )
  assert.equal((await api.setStoredLyricsBias(id, -500, lyrics, 'manual')).biasMs, -500)
  assert.equal((await api.getStoredLyrics(id, true)).biasMs, -500)
  assert.equal(calls.filter(([key]) => key === 'local_music_lyrics').length, 1)
  assert.equal(calls.filter(([key]) => key === 'lyrics_save').length, 1)
  assert.deepEqual(events, [])
})

test('manual lyric selections win over file tags and an account change cannot save a pending file read', async () => {
  const manual = {trackId: id, rawText: '用户已选', provider: 'local', selectedManually: true}
  const existing = fixture({lyrics_get: () => manual})
  assert.equal(await existing.api.getStoredLyrics(id), manual)
  const {api, calls} = fixture({
    lyrics_get: () => null,
    local_music_lyrics: () => {
      api.advanceAccountEpoch()
      return fileLyrics
    }
  })
  await assert.rejects(api.getStoredLyrics(id), /ACCOUNT_SESSION_EXPIRED/)
  assert.equal(
    calls.some(([key]) => key === 'lyrics_save'),
    false
  )
})

test('cover matching skips embedded artwork and mismatched catalog records and only patches the current recording', async () => {
  const matching = {trackName: record.title, artistName: record.artist, durationSeconds: record.durationSeconds, artworkUrl: 'https://example.test/match.jpg'}
  const {api, track, calls, events} = fixture({
    metadata_catalog_search: () => [{...matching, artistName: '另一歌手', artworkUrl: 'https://example.test/wrong.jpg'}, matching],
    local_music_fill_cover: input => {
      assert.deepEqual(input, {expectedAccountSession: 'account-a', trackId: id, coverUrl: matching.artworkUrl})
      return {...record, coverUrl: input.coverUrl}
    }
  })
  const query = {title: record.title, artist: record.artist}
  assert.equal(await api.fillLocalMusicCover({...track, coverUrl: id}, query, undefined, () => true), undefined)
  assert.equal(await api.fillLocalMusicCover(track, query, matching.artworkUrl, () => false), undefined)
  assert.deepEqual(calls, [])
  const updated = await api.fillLocalMusicCover(track, query, undefined, () => true)
  assert.equal(updated.coverUrl, matching.artworkUrl)
  assert.deepEqual(
    events.map(event => [event.type, event.detail]),
    [['bilimusic-local-music-updated', updated]]
  )
})
