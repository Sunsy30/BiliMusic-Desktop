import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
const {outputFiles} = await build({stdin: {contents: "export * from './src/domain/playbackQueue';export * from './src/features/player/queueJournal'", resolveDir: process.cwd()}, bundle: true, platform: 'node', format: 'esm', write: false})
const {QueueJournal, QueueIndex, editEntries, queueToken, replaceOccurrence, trackOccurrence, newQueue, restoreLegacyPlayer, normalizeQueueSource, queueSourceBindings, persistQueueSources} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
const track = {id: 'bilibili:BV1000000001:1', source: {provider: 'bilibili', bvid: 'BV1000000001', cid: 1, page: 1}, title: 'A', durationSeconds: 300, liked: false}
const key = 'resonance-player-v1'
function storage(t) {
  const data = new Map()
  globalThis.localStorage = {getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v)}
  t.after(() => {
    delete globalThis.localStorage
    delete globalThis.biliMusicQueueRecoveryReady
  })
  const db = {session: 'session-1'}
  const writes = []
  async function ipc(command, payload) {
    if (command === 'account_session') return db.session
    if (command === 'playback_queue_read') return structuredClone(db)
    const {session, change} = payload
    assert.equal(session, db.session)
    assert.equal(change.expected ?? null, db.stamp ?? null)
    writes.push(change)
    if (change.document) db.document = structuredClone(change.document)
    if (change.legacy) db.legacy = structuredClone(change.legacy)
    db.checkpoint = structuredClone(change.checkpoint)
    db.stamp = 's-' + writes.length
    return db.stamp
  }
  const create = () => new QueueJournal(ipc, new QueueIndex())
  return {ipc, db, writes, create}
}

test('legacy migration keeps repeated positions, switches reads after commit and restores both checkpoints', async t => {
  const {ipc, create, writes} = storage(t)
  const old = {version: 2, state: {current: track, currentIndex: 36, queue: Array.from({length: 3000}, () => track), volume: 0.7, progressSeconds: 31}}
  localStorage.setItem(key, JSON.stringify(old))
  const migrated = await create().read(key, old)
  const doc = migrated.state.occurrences
  assert.equal(doc.entries.length, 3000)
  assert.equal(new Set(doc.entries.map(e => e.queueEntryId)).size, 3000)
  assert.equal(doc.entries[36].queueEntryId, doc.current)
  assert.deepEqual(JSON.parse(localStorage.getItem(key)).state, {volume: 0.7})
  const restart = create()
  const restored = await restart.read(key, old)
  assert.deepEqual(restored.state.occurrences, doc)
  assert.equal(writes.length, 1)
  restart.write(key, {...restored, state: {...restored.state, progressSeconds: 37}})
  await restart.settled()
  assert.equal(writes[1].document, undefined)
  assert.ok(await restoreLegacyPlayer(key, false, ipc))
  assert.equal(JSON.parse(localStorage.getItem(key)).state.progressSeconds, 37)
  assert.ok(await restoreLegacyPlayer(key, true, ipc))
  assert.deepEqual(JSON.parse(localStorage.getItem(key)), old)
})
test('failed migration preserves the old read pointer', async t => {
  storage(t)
  const old = {version: 2, state: {current: track, queue: [track], progressSeconds: 23}}
  localStorage.setItem(key, JSON.stringify(old))
  const db = new QueueJournal(async command => {
    if (command === 'playback_queue_read') return {session: 's'}
    throw Error('transaction failed')
  })
  await assert.rejects(db.read(key, old), /transaction failed/)
  assert.deepEqual(JSON.parse(localStorage.getItem(key)), old)
})
test('an edit addresses one occurrence, manual replacement defeats an earlier binding, replacing identical order changes the token', () => {
  const list = [trackOccurrence(track), trackOccurrence(track)]
  const [a, b] = list.map(row => row.queueEntryId)
  const first = newQueue(list, b)
  const moved = editEntries(first, queueToken(first), {kind: 'move', id: b, where: 0})
  assert.equal(moved.entries[0].queueEntryId, b)
  assert.equal(moved.current, b)
  assert.throws(() => editEntries(moved, queueToken(first), {kind: 'remove', ids: [a]}))
  const changed = replaceOccurrence(moved, b, 0, {track: {...track, id: 'replaced'}, manual: true})
  assert.equal(changed.entries[1].track.id, track.id)
  assert.equal(replaceOccurrence(changed, b, 0, {track}), changed)
  const removed = editEntries(changed, queueToken(changed), {kind: 'remove', ids: [a]})
  assert.equal(removed.entries.length, 1)
  assert.equal(removed.entries[0].track.id, 'replaced')
  assert.notEqual(newQueue(list, b).queueId, first.queueId)
})
test('persistence strips session-only references and never persists an in-flight state', async t => {
  const {create, db} = storage(t)
  const journal = create()
  await journal.read(key, null)
  const bound = trackOccurrence({...track, coverUrl: 'https://example.com/image?secret', audioUrl: 'temporary'})
  const doc = newQueue([bound, {queueEntryId: 'q', sourceEntryId: 's', status: 'resolving', bindingVersion: 0, content: {title: 'B', artwork: 'art-ref', playback: {kind: 'track', track: 'page-ref'}}}])
  journal.write(key, {version: 2, state: {occurrences: doc, queue: [track], current: null}})
  await journal.settled()
  assert.doesNotMatch(JSON.stringify(db), /temporary|secret|page-ref|art-ref|resolving/)
  assert.equal(db.document.entries[1].status, 'pending')
})

test('canonical origins separate list kind from plugin binding and malformed sources fail closed', () => {
  const builtinOrigin = {kind: 'builtin', query: {directory: 'songs'}, listRevision: 'v1', orderDigest: 'songs'}
  const pluginOrigin = {kind: 'plugin', query: {directory: 'music'}, listRevision: 'r1', orderDigest: 'd'}
  const binding = {plugin: 'acme.music', digest: 'a'.repeat(64)}
  const legacyBuiltin = {plugin: 'builtin', digest: 'builtin', query: {directory: 'songs'}, listRevision: 'v1', orderDigest: 'songs'}
  assert.deepEqual(normalizeQueueSource({version: 1, origin: builtinOrigin, binding}), {origin: builtinOrigin})
  assert.deepEqual(normalizeQueueSource({kind: 'builtin', query: {directory: 'songs'}, listRevision: 'v1', orderDigest: 'songs'}), {origin: builtinOrigin})
  assert.deepEqual(normalizeQueueSource(legacyBuiltin), {origin: builtinOrigin})
  assert.deepEqual(normalizeQueueSource({version: 1, origin: pluginOrigin, binding}), {origin: pluginOrigin, binding})
  assert.deepEqual(normalizeQueueSource({plugin: 'acme.music', digest: 'a'.repeat(64), query: {directory: 'music'}, listRevision: 'r1', orderDigest: 'd'}), {origin: pluginOrigin, binding})
  for (const malformed of [
    {version: 2, origin: pluginOrigin, binding},
    {version: 1, origin: pluginOrigin},
    {version: 1, origin: {kind: 'plugin', query: {directory: 'music'}}, binding: {plugin: 'builtin', digest: 'a'}},
    {kind: 'plugin', query: {directory: 'music'}, listRevision: 'r1', orderDigest: 'd'},
    {kind: 'unknown', query: {directory: 'music'}, listRevision: 'r1', orderDigest: 'd'},
    {plugin: 'builtin', query: {directory: 'music'}, listRevision: 'r1', orderDigest: 'd'},
    {plugin: 'builtin', digest: 'other', query: {directory: 'music'}, listRevision: 'r1', orderDigest: 'd'},
    {plugin: 'acme.music', digest: '', query: {directory: 'music'}},
    null,
    'legacy'
  ]) {
    const normalized = normalizeQueueSource(malformed)
    assert.equal(normalized.origin.kind, 'plugin')
    assert.equal(normalized.binding, undefined)
    assert.equal('plugin' in normalized.origin, false)
    assert.equal('digest' in normalized.origin, false)
  }
  assert.deepEqual(
    queueSourceBindings({
      builtin: {version: 1, origin: builtinOrigin, binding},
      plugin: {version: 1, origin: pluginOrigin, binding},
      missing: {version: 1, origin: pluginOrigin}
    }),
    {plugin: binding}
  )
  const persisted = persistQueueSources({builtin: builtinOrigin, plugin: pluginOrigin, missing: {kind: 'plugin', query: {directory: 'music'}, listRevision: 'r1', orderDigest: 'd'}}, {builtin: binding, plugin: binding})
  assert.deepEqual(persisted.builtin, {version: 1, origin: builtinOrigin})
  assert.deepEqual(persisted.plugin, {version: 1, origin: pluginOrigin, binding})
  assert.deepEqual(persisted.missing, {version: 1, origin: pluginOrigin})
  assert.equal(JSON.stringify(persisted.builtin).includes('plugin'), false)
  assert.equal(JSON.stringify(persisted.builtin).includes('digest'), false)
  const queue = newQueue(
    [
      {...trackOccurrence(track, 'b-row'), sourceId: 'builtin'},
      {...trackOccurrence({...track, id: 'plugin-track'}, 'p-row'), sourceId: 'plugin'}
    ],
    'p-row',
    {builtin: builtinOrigin, plugin: pluginOrigin}
  )
  const pruned = editEntries(queue, queueToken(queue), {kind: 'remove', ids: ['b-row']})
  assert.deepEqual(Object.keys(pruned.sources), ['plugin'])
  assert.deepEqual(pruned.sources.plugin, pluginOrigin)
})

test('journal restores mixed legacy sources and writes canonical envelopes without pseudo identities', async t => {
  const {create, db} = storage(t)
  const legacyTrack = {...track, id: 'plugin-track'}
  const legacyDoc = {
    queueId: 'q-mixed',
    revision: 2,
    managed: true,
    current: 'p-row',
    entries: [
      {queueEntryId: 'b-row', sourceEntryId: 'a', sourceId: 'builtin', bindingVersion: 0, status: 'pending', content: {sourceEntryId: 'a', title: 'A'}},
      {queueEntryId: 'p-row', sourceEntryId: 'b', sourceId: 'plugin', bindingVersion: 0, status: 'ready', track: legacyTrack}
    ],
    sources: {
      builtin: {plugin: 'builtin', digest: 'builtin', query: {directory: 'songs'}, listRevision: 'v1', orderDigest: 'songs'},
      plugin: {plugin: 'acme.music', digest: 'a'.repeat(64), query: {directory: 'music'}, listRevision: 'r1', orderDigest: 'd'}
    }
  }
  db.document = structuredClone(legacyDoc)
  db.checkpoint = {current: 'p-row'}
  db.stamp = 's-old'
  const journal = create()
  const restored = await journal.read(key, null)
  const occurrences = restored.state.occurrences
  assert.deepEqual(occurrences.sources.builtin, {kind: 'builtin', query: {directory: 'songs'}, listRevision: 'v1', orderDigest: 'songs'})
  assert.deepEqual(occurrences.sources.plugin, {kind: 'plugin', query: {directory: 'music'}, listRevision: 'r1', orderDigest: 'd'})
  assert.equal('plugin' in occurrences.sources.builtin, false)
  assert.equal('digest' in occurrences.sources.plugin, false)
  assert.deepEqual(restored.state.queueSourceBindings, {plugin: {plugin: 'acme.music', digest: 'a'.repeat(64)}})
  journal.write(key, {...restored, state: {...restored.state, progressSeconds: 9, occurrences: {...occurrences, revision: occurrences.revision + 1}}})
  await journal.settled()
  const builtinOrigin = {kind: 'builtin', query: {directory: 'songs'}, listRevision: 'v1', orderDigest: 'songs'}
  const pluginOrigin = {kind: 'plugin', query: {directory: 'music'}, listRevision: 'r1', orderDigest: 'd'}
  assert.deepEqual(db.document.sources, {
    builtin: {version: 1, origin: builtinOrigin},
    plugin: {version: 1, origin: pluginOrigin, binding: {plugin: 'acme.music', digest: 'a'.repeat(64)}}
  })
  assert.equal('queueSourceBindings' in db.document, false)
  assert.doesNotMatch(JSON.stringify(db.document.sources.builtin), /plugin|digest/)

  db.document = {
    ...legacyDoc,
    queueId: 'q-malformed',
    sources: {
      missing: {version: 1, origin: pluginOrigin},
      evil: {version: 1, origin: builtinOrigin, binding: {plugin: 'acme.music', digest: 'a'.repeat(64)}}
    }
  }
  db.checkpoint = {current: 'p-row'}
  db.stamp = 's-older'
  const repaired = create()
  const loaded = await repaired.read(key, null)
  assert.equal(loaded.state.queueSourceBindings, undefined)
  assert.deepEqual(loaded.state.occurrences.sources.missing, pluginOrigin)
  assert.deepEqual(loaded.state.occurrences.sources.evil, builtinOrigin)
  repaired.write(key, {...loaded, state: {...loaded.state, progressSeconds: 10, occurrences: {...loaded.state.occurrences, revision: loaded.state.occurrences.revision + 1}}})
  await repaired.settled()
  assert.deepEqual(db.document.sources, {
    missing: {version: 1, origin: pluginOrigin},
    evil: {version: 1, origin: builtinOrigin}
  })
})

test('an old progress tick cannot overtake a native transition, a valid edit retries once', async t => {
  const {db, ipc, writes} = storage(t)
  const old = {version: 2, state: {current: track, queue: [track, {...track, id: 'b'}]}}
  let attempts = 0
  const journal = new QueueJournal(async (cmd, args) => {
    if (cmd === 'playback_queue_commit' && args.change.expected !== null && args.change.expected !== db.stamp) {
      attempts++
      throw {code: 'queue_conflict'}
    }
    return ipc(cmd, args)
  }, new QueueIndex())
  const {state} = await journal.read(key, old)
  db.stamp += ':native'
  db.checkpoint = {current: db.document.entries[1].queueEntryId, progressSeconds: 42, shuffleState: {history: ['a']}}
  journal.write(key, {state: {...state, progressSeconds: 5}})
  await journal.settled()
  assert.equal(db.checkpoint.progressSeconds, 42)
  const occurrences = {...db.document, revision: 2, entries: [...db.document.entries].reverse()}
  journal.write(key, {state: {...state, occurrences}})
  await journal.settled()
  assert.equal(db.document.revision, 2)
  assert.equal(db.checkpoint.progressSeconds, 42)
  assert.deepEqual(db.checkpoint.shuffleState, {history: ['a']})
  assert.equal(writes.length, 2)
  assert.ok(attempts <= 2)
})

test('a reorder that races native A → B → A preserves the new occurrence and retries only once', async t => {
  const {db, ipc, writes} = storage(t)
  let attempts = 0
  const journal = new QueueJournal(async (command, args) => {
    if (command === 'playback_queue_commit' && args.change.expected) {
      attempts++
      if (args.change.expected !== db.stamp) throw {code: 'queue_conflict'}
    }
    return ipc(command, args)
  }, new QueueIndex())
  const {state} = await journal.read(key, {version: 2, state: {current: track, queue: [track, {...track, id: 'b'}, track]}})
  const first = db.document.entries[0].queueEntryId
  const second = db.document.entries[2].queueEntryId
  assert.notEqual(first, second)
  journal.observeNative('old')
  db.stamp += ':return'
  db.checkpoint = {current: second, progressSeconds: 20, nativeSession: 'new'}
  const occurrences = {...db.document, revision: 2, current: first, managed: true, entries: [...db.document.entries].reverse()}
  journal.write(key, {state: {...state, occurrences}})
  await journal.settled()
  assert.equal(attempts, 2)
  assert.equal(writes.length, 2)
  assert.equal(db.checkpoint.current, second)
  assert.equal(db.checkpoint.progressSeconds, 20)
  journal.observeNative('new')
  journal.write(key, {state: {...state, occurrences: {...occurrences, current: second}, progressSeconds: 38}})
  await journal.settled()
  assert.equal(db.checkpoint.progressSeconds, 38)
})

test('R75 queued edit during change of owner must survive', async t => {
  const {db, create} = storage(t),
    j = create()
  const {state} = await j.read(key, {version: 2, state: {current: track, queue: [track, {...track, id: 'b'}]}})
  j.observeNative('e:a')
  const entries = [...db.document.entries].reverse()
  j.write(key, {state: {...state, occurrences: {...db.document, revision: 2, entries}}})
  j.observeNative('e:b')
  await j.settled()
  assert.deepEqual(
    db.document.entries.map(r => r.track.id),
    ['b', track.id]
  )
})
test('R75 after foreign structure conflict, explicit replacement can be saved', async t => {
  const {db, ipc} = storage(t)
  const j = new QueueJournal(async (cmd, args) => {
    if (cmd === 'playback_queue_commit' && args.change.expected && args.change.expected !== db.stamp) throw {code: 'queue_conflict'}
    return ipc(cmd, args)
  }, new QueueIndex())
  const {state} = await j.read(key, {version: 2, state: {current: track, queue: [track, {...track, id: 'b'}]}})
  db.stamp = 'other'
  db.document.revision++
  db.document.entries.reverse()
  j.write(key, {state: {...state, progressSeconds: 5}})
  await j.settled()
  const c = {...track, id: 'c'}
  j.write(key, {state: {current: c, queue: [c], queueId: 'fresh'}})
  await j.settled()
  assert.equal(db.document.queueId, 'fresh')
})

test('an account change during conflict read cannot replay the old edit', async t => {
  const {ipc, writes, db} = storage(t)
  const journal = new QueueJournal(async (cmd, args) => {
    if (cmd === 'playback_queue_commit' && args.change.expected) {
      db.session = 'other'
      throw {code: 'queue_conflict'}
    }
    return ipc(cmd, args)
  }, new QueueIndex())
  const {state} = await journal.read(key, {version: 2, state: {current: track, queue: [track]}})
  journal.write(key, {state: {...state, occurrences: {...db.document, revision: 2}}})
  await journal.settled()
  assert.equal(writes.length, 1)
})

for (const [before, after] of [
  [5, 42],
  [42, 5]
])
  test('same owner reorder retains the authoritative deck and position ' + before + ' -> ' + after, async t => {
    const {db, ipc} = storage(t)
    let attempts = 0
    const journal = new QueueJournal(async (cmd, args) => {
      if (cmd === 'playback_queue_commit' && args.change.expected) {
        attempts++
        if (args.change.expected !== db.stamp) throw {code: 'queue_conflict'}
      }
      return ipc(cmd, args)
    }, new QueueIndex())
    await journal.read(key, {version: 2, state: {current: track, queue: [track, {...track, id: 'b'}]}})
    const current = db.document.entries[0].queueEntryId
    db.document.managed = true
    db.document.current = current
    db.checkpoint = {current, nativeSession: 'e:a', progressSeconds: before}
    const {state} = await journal.read(key, null)
    journal.observeNative('e:a')
    const occurrences = {...db.document, revision: 2, entries: [...db.document.entries].reverse()}
    journal.write(key, {state: {...state, occurrences, progressSeconds: before, shuffleState: {history: []}}})
    db.stamp += ':renew'
    const confirmed = {current, nativeSession: 'e:a', progressSeconds: after, shuffleState: {history: [current], cursor: 0}}
    db.checkpoint = confirmed
    await journal.settled()
    assert.equal(attempts, 2)
    assert.deepEqual(
      db.document.entries.map(row => row.track.id),
      ['b', track.id]
    )
    assert.deepEqual(db.checkpoint, confirmed)
    journal.write(key, {state: {...state, occurrences, progressSeconds: 2}})
    await journal.settled()
    assert.equal(db.checkpoint.progressSeconds, 2)
  })
