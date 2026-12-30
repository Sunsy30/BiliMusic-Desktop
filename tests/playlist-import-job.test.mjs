import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {webcrypto} from 'node:crypto'
import {importEntryCommand} from './fixtures/import-entry-store.mjs'

globalThis.window = new EventTarget()
globalThis.__entryCommand = importEntryCommand
globalThis.__importTest = {
  epoch: 0,
  commits: [],
  calls: [],
  scope: 'profile-A',
  tracks: [],
  activeJob: null,
  eventHandler: null
}

const {outputFiles} = await build({
  entryPoints: ['src/services/playlistImport.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  plugins: [
    {
      name: 'isolated-import-adapters',
      setup(build) {
        build.onResolve({filter: /desktopApi$|accountScope$|^@tauri-apps\/api\/core$|^@tauri-apps\/api\/event$/}, args => ({path: args.path, namespace: 'import-test'}))
        build.onLoad({filter: /.*/, namespace: 'import-test'}, args => {
          if (args.path.endsWith('desktopApi')) {
            return {
              loader: 'js',
              contents: `
                export const inDesktopShell = true;
                export const loadRecognitionUploaderAffinities = async () => new Map();
                export const commandErrorMessage = e => e.message || String(e);
                export const listPlaylistTracks = async () => globalThis.__importTest.tracks || [];
                export const searchBilibili = async () => ({items: [], page: 1, pageSize: 20, total: 0});
                export const getVideoParts = async () => { throw new Error('unexpected detail'); };
              `
            }
          }
          if (args.path.endsWith('accountScope')) {
            return {loader: 'js', contents: 'export const accountEpoch = () => globalThis.__importTest.epoch;'}
          }
          if (args.path === '@tauri-apps/api/event') {
            return {
              loader: 'js',
              contents: `
                export const listen = async (event, handler) => {
                  if (event === 'playlist-import-job-changed') globalThis.__importTest.eventHandler = handler;
                  return () => {};
                };
              `
            }
          }
          return {
            loader: 'js',
            contents: `
              export const invoke = async (command, args) => {
                const state = globalThis.__importTest;
                state.calls.push({command, args});
                if (command === 'playlist_import_scope') return state.scope;
                if (command === 'playlist_import_job_status') return state.activeJob;
                if (command === 'playlist_import_job_create') {
                  const req = args.request;
                  const id = 'rust-job-1';
                  const playlistId = 'import:' + id;
                  const entries = req.songs.map((song, order) => ({entryId: playlistId + ':' + order, playlistId, order, song, revision: '1'}));
                  state.activeJob = {
                    id,
                    scope: state.scope,
                    session: req.expectedAccountSession,
                    playlistId,
                    name: req.name,
                    source: req.source,
                    state: req.autoStart ? 'matching' : 'ready',
                    message: req.autoStart ? '正在匹配歌曲' : '',
                    retries: 0,
                    rows: req.songs.map((song, order) => ({order, entryId: entries[order].entryId, song, status: 'pending'})),
                    entries
                  };
                  return state.activeJob;
                }
                if (command === 'playlist_import_job_start') {
                  if (!state.activeJob) throw new Error('no job');
                  if (args.request.skipCurrent) {
                    const pending = state.activeJob.rows.find(row => row.status === 'pending');
                    if (pending) {
                      pending.status = 'missing';
                      pending.message = '已手动跳过，可稍后查找匹配';
                    }
                  }
                  state.activeJob = {...state.activeJob, state: 'matching', message: '正在匹配歌曲', error: null};
                  return state.activeJob;
                }
                if (command === 'playlist_import_job_pause') {
                  if (state.activeJob) state.activeJob = {...state.activeJob, state: 'paused', message: '已暂停，进度已保留'};
                  return state.activeJob;
                }
                if (command === 'playlist_import_job_clear') {
                  state.activeJob = null;
                  return null;
                }
                if (command === 'playlist_import_job_retry_playlist') {
                  const req = args.request;
                  state.activeJob = {
                    id: 'retry:' + req.playlistId,
                    scope: state.scope,
                    session: req.expectedAccountSession,
                    playlistId: req.playlistId,
                    name: req.name,
                    source: 'text',
                    state: 'matching',
                    message: '正在匹配歌曲',
                    retries: 0,
                    rows: [{order: 0, entryId: req.entryId || 'e1', song: {sourceId: '1', title: '晴天', artists: ['周杰伦']}, status: 'pending'}],
                    entries: [{entryId: req.entryId || 'e1', playlistId: req.playlistId, order: 0, song: {sourceId: '1', title: '晴天', artists: ['周杰伦']}, revision: '1'}]
                  };
                  return state.activeJob;
                }
                const entriesResult = globalThis.__entryCommand(state, command, args);
                if (entriesResult !== undefined) return entriesResult;
                if (command === 'playlist_import_commit') {
                  if (args.expectedScope !== state.scope) throw new Error('wrong profile');
                  state.commits.push(args);
                  return {id: args.playlistId, trackCount: state.commits.flatMap(x => x.entries).length};
                }
                throw new Error('unexpected command: ' + command);
              };
            `
          }
        })
      }
    }
  ]
})

const api = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`)
const source = {sourceId: '1', title: '晴天', artists: ['周杰伦'], durationSeconds: 269}

const reset = async () => {
  api.clearPlaylistImport()
  window.dispatchEvent(new Event('bilimusic-account-changing'))
  api.usePlaylistImport.setState({job: null, scope: ''})
  Object.assign(globalThis.__importTest, {epoch: 0, commits: [], calls: [], scope: 'profile-A', tracks: [], activeJob: null, imports: undefined})
  await api.bootPlaylistImport()
}

test('startNewPlaylistImport creates a persisted Rust job and updates reactively from Rust events', async () => {
  await reset()
  await api.startNewPlaylistImport({source: 'text', name: '歌单', songs: [source]}, '歌单')
  const job = api.usePlaylistImport.getState().job
  assert.equal(job.id, 'rust-job-1')
  assert.equal(job.state, 'matching')
  assert.equal(job.persisted, true)
  assert.equal(
    globalThis.__importTest.calls.some(call => call.command === 'playlist_import_job_create'),
    true
  )

  // Simulate Rust background worker pushing a verification pause event, then skip & finish.
  globalThis.__importTest.eventHandler({
    payload: {
      ...globalThis.__importTest.activeJob,
      state: 'paused',
      message: 'B 站要求安全验证',
      error: {code: 'bili_verification_required', message: 'B 站要求安全验证', retryable: false, stage: 'search'}
    }
  })
  const paused = api.usePlaylistImport.getState().job
  assert.equal(paused.state, 'paused')
  assert.equal(paused.error.code, 'bili_verification_required')
  assert.equal(paused.biliPause.reason, 'verificationRequired')

  await api.skipCurrentPlaylistImport()
  const skipped = api.usePlaylistImport.getState().job
  assert.equal(skipped.state, 'matching')
  assert.equal(skipped.rows[0].status, 'missing')
})

test('bootPlaylistImport hydrates persisted SQLite job across simulated restart', async () => {
  await reset()
  globalThis.__importTest.activeJob = {
    id: 'persisted-job',
    scope: 'profile-A',
    session: 'profile-A',
    playlistId: 'import:persisted-job',
    name: '重启恢复歌单',
    source: 'netease',
    state: 'paused',
    message: '上次进度已保留，可以继续导入',
    retries: 0,
    rows: [
      {order: 0, entryId: 'e0', song: source, status: 'saved', trackId: 'bilibili:BV1GJ411x7h7:123'},
      {order: 1, entryId: 'e1', song: {...source, sourceId: '2', title: '异常曲'}, status: 'failed', message: 'B 站返回了无法读取的响应', error: {code: 'bili_unexpected_response', message: 'B 站返回了无法读取的响应', retryable: true, operation: 'op-123'}},
      {order: 2, entryId: 'e2', song: {...source, sourceId: '3', title: '待续曲'}, status: 'pending'}
    ],
    entries: [
      {entryId: 'e0', playlistId: 'import:persisted-job', order: 0, song: source, trackId: 'bilibili:BV1GJ411x7h7:123', revision: '2'},
      {entryId: 'e1', playlistId: 'import:persisted-job', order: 1, song: {...source, sourceId: '2', title: '异常曲'}, revision: '1'},
      {entryId: 'e2', playlistId: 'import:persisted-job', order: 2, song: {...source, sourceId: '3', title: '待续曲'}, revision: '1'}
    ]
  }
  api.usePlaylistImport.setState({job: null, scope: ''})
  await api.bootPlaylistImport()
  const hydrated = api.usePlaylistImport.getState().job
  assert.equal(hydrated.id, 'persisted-job')
  assert.equal(hydrated.state, 'paused')
  assert.deepEqual(
    hydrated.rows.map(r => r.status),
    ['saved', 'failed', 'pending']
  )
  assert.equal(hydrated.rows[1].error.operation, 'op-123')
})

test('a playlist import can stage without crypto.randomUUID', async () => {
  await reset()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  Object.defineProperty(globalThis, 'crypto', {configurable: true, value: {getRandomValues: bytes => webcrypto.getRandomValues(bytes)}})
  try {
    api.newPlaylistImport({source: 'text', name: '歌单', songs: [source]}, '歌单')
    const job = api.usePlaylistImport.getState().job
    assert.match(job.id, /^[0-9a-f-]{36}$/)
    assert.equal(job.playlistId, `import:${job.id}`)
    assert.equal(job.state, 'ready')
  } finally {
    Object.defineProperty(globalThis, 'crypto', original)
  }
})

test('pausePlaylistImport and clearPlaylistImport issue typed Rust commands and account switch clears state', async () => {
  await reset()
  await api.startNewPlaylistImport({source: 'text', name: '歌单', songs: [source]}, '歌单')
  api.pausePlaylistImport()
  assert.equal(api.usePlaylistImport.getState().job.state, 'paused')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(
    globalThis.__importTest.calls.some(call => call.command === 'playlist_import_job_pause'),
    true
  )

  api.clearPlaylistImport()
  assert.equal(api.usePlaylistImport.getState().job, null)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(
    globalThis.__importTest.calls.some(call => call.command === 'playlist_import_job_clear'),
    true
  )

  await api.startNewPlaylistImport({source: 'text', name: '切号前', songs: [source]}, '切号前')
  globalThis.__importTest.epoch++
  globalThis.__importTest.scope = 'profile-B'
  window.dispatchEvent(new Event('bilimusic-account-changing'))
  assert.equal(api.usePlaylistImport.getState().job, null)
})

test('loadPlaylistReview and replaceImportedPlaylistEntry work cleanly via typed commands', async () => {
  await reset()
  const playlist = {id: 'import:old', name: '已导入的歌单', isSystem: false}
  const track = {id: 'bilibili:BV1GJ411x7h7:123', source: {provider: 'bilibili', bvid: 'BV1GJ411x7h7', cid: 123, page: 1}, title: '晴天', artist: '周杰伦', album: '叶惠美', coverUrl: 'https://example.com/cover.jpg', durationSeconds: 269, liked: false}
  globalThis.__entryCommand(globalThis.__importTest, 'playlist_import_seed', {expectedSession: 'profile-A', playlistId: playlist.id, rows: [{order: 0, song: source}]})
  globalThis.__importTest.imports.get('profile-A:' + playlist.id)[0].trackId = track.id
  const job = await api.loadPlaylistReview(playlist, [track], 'profile-A')
  assert.equal(job.rows[0].song.title, '晴天')
  assert.deepEqual(job.rows[0].candidates, [])
  const replacement = {...track, id: 'bilibili:BV1GJ411x7h7:456', source: {...track.source, cid: 456}, title: 'B站标题'}
  await api.replaceImportedPlaylistEntry(playlist, track, {track: replacement, evidence: {}}, 'profile-A')
  const write = globalThis.__importTest.commits[0]
  assert.equal(write.playlistId, playlist.id)
  assert.equal(write.entries[0].replaceTrackId, track.id)
})
