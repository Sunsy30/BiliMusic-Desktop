import assert from 'node:assert/strict'
import test from 'node:test'
import {build} from 'esbuild'

const fixture = {epoch: 0, calls: [], reads: [], details: new Map(), snapshots: []}
globalThis.collectionFixture = fixture
const modules = {
  '@tauri-apps/api/core': `export async function invoke(command, args) {
    const fixture = globalThis.collectionFixture
    fixture.calls.push([command, args])
    if (command === 'account_session') return 'account-' + fixture.epoch
    if (command === 'collection_snapshots') return fixture.snapshots.filter(item => !args.reference || item.reference === args.reference)
    if (fixture.saveError) throw fixture.saveError
  }`,
  './accountScope': 'export const accountEpoch = () => globalThis.collectionFixture.epoch',
  './desktopApi': 'export const inDesktopShell = true',
  './collectionTrack': 'export const toTrack = (video, part) => part',
  './mediaSources': `export const parseSeasonReference = reference => {
    if (!reference.startsWith('season:')) return undefined
    const [,mid,seasonId] = reference.split(':')
    return {mid, seasonId}
  }
  export const seasonTracks = season => season.parts
  export const seasonVideoRow = video => video
  export const getSeason = (mid, seasonId, refresh) => globalThis.collectionFixture.load('season:' + mid + ':' + seasonId, refresh)`,
  './videoPages': 'export const getVideoParts = (...args) => globalThis.collectionFixture.load(...args)'
}
fixture.load = (reference, refresh) => {
  fixture.reads.push([reference, refresh])
  return fixture.details.get(reference)
}
const output = await build({
  stdin: {
    contents: "export * from './src/services/collectionSnapshots'; export * from './src/domain/downloadDirectories'",
    resolveDir: process.cwd()
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  plugins: [
    {
      name: 'collection-fixture',
      setup(builder) {
        builder.onResolve({filter: /.*/}, ({path}) => (path in modules ? {path, namespace: 'fixture'} : undefined))
        builder.onLoad({filter: /.*/, namespace: 'fixture'}, ({path}) => ({contents: modules[path]}))
      }
    }
  ]
})
const {collectionDownloadDirectories, directoryRows, downloadCount, matchesDownloadDirectory, groupedHits, playlistDownloadDirectories, listCollectionSnapshots, loadCollectionCatalog, localCollectionTracks, collectionVideoRows} = await import(
  'data:text/javascript;base64,' + Buffer.from(output.outputFiles[0].contents).toString('base64')
)

const reference = 'season:7:9'
const track = (bvid, cid, title, extra) => ({
  id: `bilibili:${bvid}:${cid}`,
  source: {provider: 'bilibili', bvid, cid, page: cid, uploaderName: 'Artist'},
  title,
  ...extra
})
const first = track('BVfirst', 1, 'First')
const chapter = track('BVfirst', 2, 'Second chapter')
const missing = track('BVother', 1, 'Unavailable')
const unsaved = track('BVextra', 1, 'Single')
const metadata = {title: 'Series', coverUrl: '', uploaderName: 'Artist'}
const snapshot = {reference, ...metadata, tracks: [first, chapter, missing]}

test('only opening a collection requests and saves a scoped catalog; reads never fetch it', async () => {
  fixture.snapshots = [snapshot]
  fixture.details.set(reference, {summary: metadata, tracks: [first, missing], parts: [{...first, liked: true, album: 'Private tag', lyrics: ['Private lyrics']}, chapter, missing], unavailable: 0})
  assert.deepEqual(await listCollectionSnapshots(), [snapshot])
  assert.deepEqual(await listCollectionSnapshots('season:7:10'), [])
  assert.deepEqual(fixture.reads, [])
  assert.equal(
    fixture.calls.some(([command]) => command === 'collection_snapshot_save'),
    false
  )
  let notifications = 0
  const loaded = await loadCollectionCatalog(reference, true, new AbortController().signal, () => notifications++)
  assert.deepEqual(loaded.tracks, [first, missing])
  assert.deepEqual(fixture.reads, [[reference, true]])
  const [command, saved] = fixture.calls.at(-1)
  assert.equal(command, 'collection_snapshot_save')
  assert.equal(saved.expectedAccountSession, 'account-0')
  assert.equal(saved.complete, true)
  assert.deepEqual(
    saved.snapshot.tracks.map(track => track.id),
    snapshot.tracks.map(track => track.id)
  )
  assert.equal(saved.snapshot.tracks[0].liked, false)
  assert.equal('album' in saved.snapshot.tracks[0] || 'lyrics' in saved.snapshot.tracks[0], false)
  assert.equal(notifications, 1)
})

test('partial, failed, superseded and canceled loads protect the saved catalog', async () => {
  const controller = new AbortController()
  fixture.details.set(reference, {summary: metadata, tracks: [first], parts: [first], unavailable: 1})
  await loadCollectionCatalog(reference, false, controller.signal, () => undefined)
  assert.equal(fixture.calls.at(-1)[1].complete, false)

  fixture.details.set(reference, {summary: metadata, tracks: [], parts: [], unavailable: 2})
  await loadCollectionCatalog(reference, false, controller.signal, assert.fail)
  assert.equal(fixture.calls.at(-1)[0], 'account_session')

  fixture.details.set(first.source.bvid, {...metadata, parts: [first, chapter]})
  fixture.saveError = new Error('Disk unavailable')
  const video = await loadCollectionCatalog(first.source.bvid, false, controller.signal, assert.fail)
  assert.deepEqual(video.tracks, [first, chapter])
  fixture.saveError = undefined

  for (const supersede of [() => fixture.epoch++, () => controller.abort()]) {
    let finish
    fixture.details.set(
      reference,
      new Promise(resolve => {
        finish = resolve
      })
    )
    const request = loadCollectionCatalog(reference, true, controller.signal, assert.fail)
    await Promise.resolve()
    supersede()
    finish({summary: metadata, tracks: [first], parts: [first], unavailable: 0})
    await assert.rejects(request, /ACCOUNT_SESSION_EXPIRED/)
    assert.equal(fixture.calls.at(-1)[0], 'account_session')
  }
})

test('offline collection rows use saved membership or known local parts and preserve video-level matching', () => {
  const known = {...chapter, sourceTitleContext: {season: {uploaderId: 7, id: 9, title: 'Series', coverUrl: 'cover'}}}
  const local = new Map([
    ['BVfirst', [known]],
    ['BVextra', [unsaved]]
  ])
  assert.deepEqual(localCollectionTracks(reference, snapshot, local), snapshot.tracks)
  assert.deepEqual(localCollectionTracks(reference, undefined, local), [known])
  assert.deepEqual(localCollectionTracks('season:7:10', undefined, local), [])
  assert.deepEqual(localCollectionTracks('BVfirst', undefined, local), [known])
  assert.deepEqual(localCollectionTracks('BVunknown', undefined, local), [])
  assert.deepEqual(collectionVideoRows(snapshot.tracks), [
    {...first, resolveParts: true},
    {...missing, resolveParts: true}
  ])
})

function download(id, track, status = 'completed', includeTrack = true) {
  return {id, trackId: track.id, status, receivedBytes: 17, targetPath: '/existing/downloads/' + id + '.m4a', track: includeTrack ? track : undefined}
}

test('collection directories are flat, use saved membership, and leave legacy paths intact', () => {
  const firstFile = download('first', first, 'completed', false)
  const secondFile = download('second', chapter)
  const failed = download('failed', missing, 'failed')
  const other = download('other', unsaved)
  const records = [firstFile, secondFile, failed, other]
  const collections = {
    items: [
      {bvid: reference, folderId: '1', ...metadata},
      {bvid: 'season:7:10', title: 'Unvisited'}
    ],
    folders: [{id: '1', name: 'Soundtracks'}]
  }
  const [series, multi, singles] = collectionDownloadDirectories(records, collections, [snapshot])
  assert.equal(series.id, reference)
  assert.equal(series.folder, 'Soundtracks')
  assert.equal(multi.id, first.source.bvid)
  assert.deepEqual(singles.records, [other])
  assert.deepEqual(series.records, records.slice(0, 3))
  assert.equal(series.records[0], firstFile)
  assert.equal(downloadCount(series), '已下载 2 / 3 首')
  assert.equal(matchesDownloadDirectory(series, 'soundtracks'), true)
  assert.equal(matchesDownloadDirectory(series, 'bvfirst'), true)
  assert.equal(matchesDownloadDirectory(series, 'unvisited'), false)
  assert.deepEqual(directoryRows(series, false), directoryRows(series, true))
  assert.equal(
    collectionDownloadDirectories(records, collections, []).some(group => group.id === reference),
    false
  )
})

test('playlist catalog mode distinguishes uncached tracks and never duplicates matched files', () => {
  const firstFile = download('first', first)
  const secondFile = download('second', chapter)
  const other = download('other', unsaved)
  const [playlist, unmatched] = playlistDownloadDirectories(
    [firstFile, secondFile, other],
    [
      {
        playlist: {id: 'linked', name: 'Linked playlist', biliFolderId: 42},
        tracks: [{...first, resolveParts: true}, chapter, missing]
      }
    ]
  )
  assert.equal(playlist.type, '关联收藏夹')
  assert.deepEqual(unmatched.records, [other])
  assert.deepEqual(
    directoryRows(playlist, false).map(row => row.kind),
    ['download', 'download']
  )
  assert.deepEqual(directoryRows(playlist, true), [
    {kind: 'download', record: firstFile},
    {kind: 'download', record: secondFile},
    {kind: 'catalog', track: missing}
  ])
  assert.equal(matchesDownloadDirectory(playlist, 'unavailable'), true)
})

test('batch directory hits preserve multi-part coverage, overlapping folders and exact ordering', () => {
  const a = download('a', first),
    b = download('b', chapter),
    c = download('c', unsaved)
  const lists = [
    {id: 'x', name: 'local', trackCount: 2},
    {id: 'y', name: 'linked', biliFolderId: 4, trackCount: 4}
  ]
  const [x, y, z] = groupedHits(
    [a, b, c],
    lists,
    [
      ['x', chapter.id, false],
      ['x', first.id, false],
      ['y', first.source.bvid, true]
    ],
    ['y']
  )
  assert.deepEqual(x.records, [b, a])
  assert.ok(y.records.includes(a))
  assert.equal(matchesDownloadDirectory(y, 'unavailable'), true)
  assert.equal(y.total, 4)
  assert.deepEqual(z.records, [c])
  assert.equal(groupedHits([a], lists, [], [])[0].id, 'no-playlist')
})

test('multiple download records share one covered slot without removing either file', () => {
  const files = [download('pending', first, 'pending'), download('saved', first)]
  const [directory] = groupedHits(files, [{id: 'p', name: 'mix', trackCount: 1}], [['p', first.id, false]], ['p', 'p'])
  assert.equal(directory.covered, 1)
  assert.equal(directory.searchHit, true)
  assert.deepEqual(directory.records, files)
})
