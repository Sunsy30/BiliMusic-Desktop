import {readFile} from 'node:fs/promises'
import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
const built = await build({entryPoints: ['native/ohos-player/ohos/NativeQueue.ets'], bundle: true, loader: {'.ets': 'ts'}, resolveExtensions: ['.ets', '.ts'], write: false, format: 'cjs'})
const m = {exports: {}}
new Function('module', 'exports', built.outputFiles[0].text)(m, m.exports)
const {NativeQueue} = m.exports
const track = (id, extra = {}) => ({id, title: id, durationSeconds: 120, source: {provider: 'bilibili', bvid: `BV${id}`, cid: 1, page: 1}, ...extra})
const a = track('a'),
  b = track('b'),
  c = track('c')
const mirror = (extra = {}) => ({tracks: [a, b, c], accountSession: 'account-a', version: 1, owner: 'webview-a', repeatMode: 'off', shuffled: false, ...extra})
test('Harmony mirror is atomic, rejects stale owners and isolates expanded parts across accounts', () => {
  const q = new NativeQueue()
  q.update(mirror({tracks: [track('entry', {resolveParts: true}), c]}))
  q.resolved({entryId: 'entry', parts: [a, b]})
  assert.deepEqual(
    q.tracks.map(t => t.id),
    ['a', 'b', 'c']
  )
  assert.throws(() => q.update(mirror({owner: 'broken', tracks: [{}]})))
  assert.equal(q.owner, 'webview-a')
  assert.equal(q.version, 1)
  q.update(mirror({version: 2, tracks: [track('entry', {resolveParts: true}), c]}))
  assert.deepEqual(
    q.tracks.map(t => t.id),
    ['a', 'b', 'c']
  )
  q.update(mirror({owner: 'webview-b', accountSession: 'account-b', tracks: [track('entry', {resolveParts: true}), c]}))
  assert.deepEqual(
    q.tracks.map(t => t.id),
    ['entry', 'c']
  )
  assert.equal(q.update(mirror({version: 999})), false)
  assert.equal(q.update(mirror({owner: 'webview-b', version: 1})), false)
})
test('Harmony repeat, shuffle, manual wrap and part context match the shared queue policy', () => {
  const q = new NativeQueue()
  q.update(mirror())
  assert.equal(q.target('c', 1, true), undefined)
  assert.equal(q.target('c', 1, false).id, 'a')
  assert.equal(q.target('a', -1, false).id, 'c')
  q.update(mirror({version: 2, repeatMode: 'one'}))
  assert.equal(q.target('b', 1, true).id, 'b')
  assert.equal(q.payload(b, true).restart, true)
  q.update(mirror({version: 3, repeatMode: 'all', shuffled: true}))
  ;[0, 0.3, 0.99].forEach(() => assert.notEqual(q.target('b', 1, true).id, 'b'))
  const p = track('p', {partCount: 2})
  assert.equal(q.payload(p, false).collectionPlayback, true)
})
test('Harmony visibility origins survive lazy resolution and an old WebView mirror, while explicit additions stay explicit', () => {
  const q = new NativeQueue(),
    entry = track('entry', {resolveParts: true})
  const update = mirror({tracks: [entry, c], entryOrigins: {entry: ['season:1:2'], c: ['']}})
  q.update(update)
  q.resolved({entryId: 'entry', parts: [a, b]})
  assert.deepEqual(q.payload(a, false).visibilityScopes, ['season:1:2'])
  assert.deepEqual(q.payload(c, false).visibilityScopes, [''])
  q.update({...update, version: 2})
  assert.deepEqual(q.payload(b, false).visibilityScopes, ['season:1:2'])
  assert.equal(q.skip('a').id, 'b')
  assert.equal(q.skip('b').id, 'c')
  assert.equal(q.skip('c'), undefined)
  assert.equal(q.tracks.length, 0)
})

test('Harmony steps through repeated videos and pending occurrences after the page closes', async () => {
  const {order, media, queueId, revision, next} = JSON.parse(await readFile('tests/fixtures/native-occurrences.json', 'utf8'))
  const q = new NativeQueue()
  const tracks = order.map((key, i) => track(i < 2 ? media[i] : key, {queueId, queueRevision: revision, queueEntryId: key, bindingVersion: 0, ...(i < 2 ? {} : {source: {provider: 'queue', bvid: '', cid: 0, page: 0}})}))
  q.update(mirror({tracks, entryOrder: order, currentQueueEntryId: order[0]}))
  assert.equal(q.tracks.length, order.length)
  for (const [i, key] of next.entries()) {
    const row = q.target(media[i], 1, true)
    assert.equal(row.queueEntryId, key)
    q.select(row)
    q.resolved({track: {...row, ...track(media[i + 1]), bindingVersion: 1, bindingStatus: 'ready'}})
    assert.equal(q.find(media[i + 1]).queueEntryId, key)
  }
  assert.equal(q.target(media.at(-1), 1, true), undefined)
})

test('Harmony advances past 10,000 imported tracks and retains the remote queue bound', () => {
  const q = new NativeQueue()
  const tracks = Array.from({length: 10001}, (_, i) => {
    const id = 'local:music:00000000-0000-4000-8000-' + String(i).padStart(12, '0')
    return track(id, {source: {provider: 'local', bvid: id, cid: 1, page: 1}})
  })
  q.update(mirror({tracks}))
  assert.equal(q.target(tracks[9999].id, 1, true).id, tracks[10000].id)
  assert.throws(() => q.update(mirror({version: 2, tracks: tracks.map((_, i) => track(String(i)))})))
  assert.equal(q.tracks.length, tracks.length)
})

test('paged remote mirrors commit atomically across the old limit and reject mixed sessions', () => {
  const q = new NativeQueue()
  q.update(mirror())
  const tracks = Array.from({length: 10001}, (_, i) => track(String(i)))
  const page = pageOffset => mirror({version: 2, pageTotal: tracks.length, pageOffset, tracks: tracks.slice(pageOffset, pageOffset + 512)})
  assert.equal(q.update(page(0)), false)
  assert.throws(() => q.update({...page(512), accountSession: 'other'}))
  assert.throws(() => q.update(page(1024)))
  for (let i = 512; i < tracks.length; i += 512) {
    assert.equal(q.version, 1)
    assert.equal(q.tracks[0].id, 'a')
    q.update(page(i))
  }
  assert.equal(q.tracks.length, tracks.length)
  assert.equal(q.target('511', 1, true).id, '512')
  assert.equal(q.target('10000', -1, false).id, '9999')
  assert.equal(q.target('9999', 1, true).id, '10000')
  assert.equal(q.update(page(0)), false)
  assert.equal(q.version, 2)
})

test('negotiated reverse pages include explicit skipped placeholders and preserve legacy mode', () => {
  const q = new NativeQueue()
  const rows = Array.from({length: 1100}, (_, i) => track(String(i)))
  q.update(mirror({tracks: [track('g', {resolveParts: true}), track('gone', {resolveParts: true})], expansionProtocol: 1}))
  const before = q.expansionVersion
  q.resolved({entryId: 'g', parts: rows})
  q.skip('gone')
  assert.ok(q.expansionVersion > before)
  assert.equal(q.expansionPage(0).g.length, 512)
  assert.equal(q.expansionPage(1024).g.length, 76)
  assert.deepEqual(q.expansionPage(1024).gone, [])
  q.update(mirror({version: 2}))
  assert.equal(q.pagedExpansions, false)
})

test('Harmony shuffle playNext preserves current track in history and played set without premature consumption', () => {
  const q = new NativeQueue()
  const items = [track('1'), track('2'), track('3'), track('4')]
  const sync = (version, firstTicket) =>
    q.update(
      mirror({
        version,
        tracks: items,
        repeatMode: 'all',
        shuffled: true,
        playNextEntries: [
          {id: '4', ticket: firstTicket},
          {id: '3', ticket: 1}
        ]
      })
    )
  sync(1, 1)
  const initialDeck = q.snapshotDeck()
  assert.equal(q.target('1', 1, true).id, '4')
  assert.deepEqual(q.snapshotDeck(), initialDeck)
  // Unconfirmed target does not consume playNext.
  assert.equal(q.target('1', 1, true).id, '4')
  q.observe('4')
  // Track '1' must be preserved in shuffle history so previous returns to '1'.
  assert.equal(q.target('4', -1, false).id, '1')
  sync(2, 1)
  assert.equal(q.target('4', 1, false).id, '3')
  q.observe('3')
  sync(3, 1)
  assert.equal(q.target('3', -1, false).id, '4')
  q.observe('4')
  assert.equal(q.target('4', 1, false).id, '3')
  q.observe('3')
  // Track '1' must also be in played set so the remaining track in the round is '2'.
  assert.equal(q.target('3', 1, true).id, '2')
  q.observe('2')
  sync(4, 2)
  assert.equal(q.target('2', 1, true).id, '4')
})

test('Harmony NativeQueue.resolved deduplicates by queueEntryId instead of track.id (L-12)', () => {
  const q = new NativeQueue()
  const occ1 = track('dup', {queueEntryId: 'slot-1', queueId: 'q1', bindingVersion: 1})
  const occ2 = track('dup', {queueEntryId: 'slot-2', queueId: 'q1', bindingVersion: 1})
  const multiPart = track('entry', {resolveParts: true})
  q.update(mirror({tracks: [occ1, multiPart, occ2], entryOrder: ['slot-1', 'entry', 'slot-2']}))
  assert.deepEqual(
    q.tracks.map(item => q.key(item)),
    ['slot-1', 'entry', 'slot-2']
  )
  q.resolved({entryId: 'entry', parts: [a, b]})
  assert.deepEqual(
    q.tracks.map(item => q.key(item)),
    ['slot-1', 'a', 'b', 'slot-2']
  )
  assert.equal(q.tracks.filter(item => item.id === 'dup').length, 2, 'both duplicate occurrences with distinct queueEntryId must survive part expansion')
})
