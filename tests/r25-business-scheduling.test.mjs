import test from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate} from 'node:timers/promises'
import {build} from 'esbuild'

const {outputFiles} = await build({
  stdin: {
    contents: "export * from './entryPlayer'; export * from './queueSchedule'",
    resolveDir: 'src/features/player'
  },
  format: 'esm',
  platform: 'node',
  bundle: true,
  write: false
})
const {EntryPlayer, PREFETCH_WAIT_MS} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

const tick = async () => {
  await setImmediate()
  await setImmediate()
}
const cancelled = () => Object.assign(new Error('cancelled'), {code: 'cancelled'})
const track = id => ({id, source: {provider: 'bilibili', bvid: 'BV1234567890', page: 1, cid: 7}, artist: 'artist', title: id, durationSeconds: 180})
const content = id => ({sourceEntryId: id, title: id, artists: ['artist'], playback: {kind: 'resolve', resolver: 'find'}})
const videoContent = id => ({sourceEntryId: id, title: id, artists: ['artist'], playback: {kind: 'source', source: {provider: 'bilibili', videoId: 'BV1234567890', partId: '7', part: 1}}})

// One serial external provider per plugin runtime. Calls wait in FIFO order;
// aborting a waiting or active call releases the slot like host cancellation.
function createProvider() {
  let active = null
  let maxActive = 0
  const pending = []
  const issued = []
  const started = []
  function pump() {
    if (active || !pending.length) return
    const item = pending.shift()
    if (item.done) return pump()
    active = item
    item.active = true
    maxActive = Math.max(maxActive, 1)
    started.push(item)
  }
  function call(kind, payload, signal) {
    return new Promise((resolve, reject) => {
      const item = {kind, payload, signal, done: false, active: false}
      const cleanup = () => signal?.removeEventListener('abort', onAbort)
      const release = () => {
        cleanup()
        if (active === item) {
          active = null
          pump()
        } else {
          const index = pending.indexOf(item)
          if (index >= 0) pending.splice(index, 1)
        }
      }
      item.finish = value => {
        if (item.done) return
        item.done = true
        release()
        resolve(value ?? {kind, payload})
      }
      item.fail = error => {
        if (item.done) return
        item.done = true
        release()
        reject(error ?? new Error('provider failed'))
      }
      const onAbort = () => {
        if (item.done) return
        item.done = true
        release()
        reject(cancelled())
      }
      signal?.addEventListener('abort', onAbort, {once: true})
      if (signal?.aborted) return onAbort()
      issued.push(item)
      pending.push(item)
      pump()
    })
  }
  return {
    call,
    issued,
    started,
    pending,
    get active() {
      return active
    },
    get maxActive() {
      return maxActive
    }
  }
}

function sourceConfig(provider, auth, {plugin = 'music', digest = 'a'.repeat(64), directory = 'songs'} = {}) {
  return {provider, auth, plugin, digest, directory}
}
function adapterFor(config) {
  return {
    signal: config.auth.signal,
    origin: {kind: 'plugin', query: {directory: config.directory}, listRevision: 'v1', orderDigest: config.directory},
    binding: {plugin: config.plugin, digest: config.digest},
    matches: candidate => candidate.kind === 'plugin' && candidate.query.directory === config.directory,
    details: (ids, cancel) => config.provider.call('browse', ids.join(','), cancel).then(() => ids.map(content)),
    resolve: (entry, cancel) => config.provider.call('resolve', entry.sourceEntryId, cancel).then(() => track(entry.sourceEntryId))
  }
}

function fixture({entries = ['a', 'b', 'c', 'd', 'e', 'f'], contentFor = ['a', 'b', 'c'], contentById = {}, sourceFor = () => 's', sourceConfigs, resolve} = {}) {
  const fallbackProvider = createProvider()
  const fallbackAuth = new AbortController()
  const configs = sourceConfigs ?? {s: sourceConfig(fallbackProvider, fallbackAuth)}
  const sources = [...new Set(entries.map(sourceFor))]
  for (const id of sources) if (!configs[id]) configs[id] = sourceConfig(createProvider(), new AbortController(), {directory: id})
  const state = {repeatMode: 'off', shuffled: false, playing: false, offline: false}
  const played = []
  const errors = []
  const engine = new EntryPlayer({
    read: () => state,
    commit(queue, options) {
      state.occurrences = queue
      if (options.shuffle) state.shuffleState = options.shuffle
    },
    waiting() {
      state.playing = false
    },
    stopped(error) {
      state.playing = false
      if (error) errors.push(error)
    },
    async play(t) {
      state.playing = true
      played.push(t.id)
    },
    offline: () => state.offline,
    ahead: () => state.playing,
    ...(resolve ? {resolve} : {})
  })
  const queue = {
    queueId: 'q',
    revision: 1,
    sources: Object.fromEntries(sources.map(id => [id, {kind: 'plugin', query: {directory: configs[id].directory}, listRevision: 'v1', orderDigest: configs[id].directory}])),
    managed: true,
    entries: entries.map(key => {
      const rowContent = contentById[key] ?? (contentFor.includes(key) ? content(key) : undefined)
      return {
        queueEntryId: key,
        sourceEntryId: key,
        sourceId: sourceFor(key),
        bindingVersion: 0,
        status: 'pending',
        ...(rowContent ? {content: rowContent} : {})
      }
    })
  }
  engine.install(queue, 'songs', sources[0], adapterFor(configs[sources[0]]))
  for (const id of sources.slice(1)) engine.attach(id, adapterFor(configs[id]))
  return {engine, state, configs, provider: configs[sources[0]].provider, auth: configs[sources[0]].auth, played, errors}
}

const callsOf = provider => provider.issued.map(item => `${item.kind}:${item.payload}`)

async function playFirst(f, id = 'a') {
  const pending = f.engine.select(id)
  await tick()
  const call = f.provider.started.find(item => item.kind === 'resolve' && item.payload === id)
  assert.ok(call, 'first selection should start')
  call.finish()
  await pending
  await tick()
  assert.deepEqual(f.played, [id])
}

test('plugin prefetch dispatches the second lookahead only after the first settles and preserves order', async () => {
  const f = fixture()
  await playFirst(f)
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:b'])
  assert.equal(f.provider.pending.length, 0)
  assert.equal(f.provider.maxActive, 1)

  f.provider.started.at(-1).finish()
  await tick()
  assert.equal(f.engine.queue.entries.find(row => row.queueEntryId === 'b').track.id, 'b')
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:b', 'resolve:c'])
  assert.equal(f.provider.pending.length, 0)

  f.provider.started.at(-1).finish()
  await tick()
  assert.equal(f.engine.queue.entries.find(row => row.queueEntryId === 'c').track.id, 'c')
  assert.equal(f.provider.maxActive, 1)
  assert.equal(f.provider.issued.length, 3)
})

test('visible details waits behind only the first prefetch while the second completes later', async () => {
  const f = fixture()
  await playFirst(f)
  const details = f.engine.details([f.engine.queue.entries.find(row => row.queueEntryId === 'd')])
  await tick()
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:b', 'browse:d'])
  assert.equal(f.provider.pending.length, 1)
  assert.equal(f.provider.active.payload, 'b')

  f.provider.started.find(item => item.kind === 'resolve' && item.payload === 'b').finish()
  await tick()
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:b', 'browse:d', 'resolve:c'])
  assert.equal(f.provider.active.kind, 'browse')
  assert.equal(f.provider.pending.length, 1)

  f.provider.started.find(item => item.kind === 'browse' && item.payload === 'd').finish()
  await details
  assert.equal(f.engine.queue.entries.find(row => row.queueEntryId === 'd').content.title, 'd')
  assert.equal(f.engine.queue.entries.find(row => row.queueEntryId === 'c').track, undefined)

  f.provider.started.find(item => item.kind === 'resolve' && item.payload === 'c').finish()
  await tick()
  assert.equal(f.engine.queue.entries.find(row => row.queueEntryId === 'c').track.id, 'c')
})

test('next track reuses the first prefetch without waiting for the second and keeps queue order', async () => {
  const f = fixture()
  await playFirst(f)
  assert.equal(f.engine.peek().queueEntryId, 'b')
  const next = f.engine.advance(1, true)
  await tick()
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:b'])
  assert.equal(f.engine.queue.current, 'b')
  f.provider.started.find(item => item.kind === 'resolve' && item.payload === 'b').finish()
  await next
  await tick()
  assert.deepEqual(f.played, ['a', 'b'])
  assert.deepEqual(
    f.engine.queue.entries.filter(row => row.track).map(row => row.queueEntryId),
    ['a', 'b']
  )
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:b', 'resolve:c'])
  assert.equal(f.provider.issued.filter(item => item.payload === 'b').length, 1)

  f.provider.started.find(item => item.kind === 'resolve' && item.payload === 'c').finish()
  await tick()
  assert.equal(f.engine.queue.entries.find(row => row.queueEntryId === 'c').track.id, 'c')
  assert.deepEqual(
    f.engine.queue.entries.filter(row => row.track).map(row => row.queueEntryId),
    ['a', 'b', 'c']
  )
  assert.equal(f.provider.maxActive, 1)
})

test('direct select promotes a queued prefetch immediately and does not wait for the first network flow', async () => {
  const f = fixture()
  await playFirst(f)
  const first = f.provider.started.find(item => item.kind === 'resolve' && item.payload === 'b')
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:b'])
  assert.equal(f.provider.pending.length, 0)

  const selection = f.engine.select('c')
  await tick()
  assert.equal(first.signal.aborted, true)
  assert.deepEqual(f.played, ['a'])
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:b', 'resolve:c'])
  assert.equal(f.provider.issued.filter(item => item.payload === 'c').length, 1)
  assert.equal(f.engine.queue.current, 'c')

  f.provider.started.find(item => item.kind === 'resolve' && item.payload === 'c').finish()
  await selection
  await tick()
  assert.deepEqual(f.played, ['a', 'c'])
  const rows = f.engine.queue.entries
  assert.equal(rows.find(row => row.queueEntryId === 'b').track, undefined)
  assert.equal(rows.find(row => row.queueEntryId === 'c').track.id, 'c')
  assert.deepEqual(
    rows.map(row => row.queueEntryId),
    ['a', 'b', 'c', 'd', 'e', 'f']
  )
})

test('pause cancels active and queued prefetches, resume works, and removal drops a queued row', async () => {
  const f = fixture()
  await playFirst(f)
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:b'])
  const active = f.provider.issued.find(item => item.payload === 'b')
  // Playback control pauses the player; the store status subscription then
  // runs schedule() with ahead disabled, which cancels speculative lookahead.
  f.state.playing = false
  f.engine.schedule()
  await tick()
  assert.equal(active.signal.aborted, true)
  assert.equal(f.provider.active, null)
  assert.equal(f.provider.pending.length, 0)
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:b'])
  assert.equal(f.engine.queue.entries.find(row => row.queueEntryId === 'b').track, undefined)

  const resume = f.engine.select('b')
  await tick()
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:b', 'resolve:b'])
  f.provider.started.find(item => item.kind === 'resolve' && item.payload === 'b' && !item.done).finish()
  await resume
  await tick()
  assert.deepEqual(f.played, ['a', 'b'])
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:b', 'resolve:b', 'resolve:c'])
  assert.equal(f.provider.issued.filter(item => item.payload === 'c').length, 1)
  const cCall = f.provider.issued.find(item => item.payload === 'c')
  assert.equal(cCall.signal.aborted, false)
  // d is only queued in the prefetch scheduler, never submitted to the provider.
  assert.equal(
    f.provider.issued.some(item => item.payload === 'd'),
    false
  )

  f.engine.change({kind: 'remove', ids: ['d']})
  await tick()
  assert.equal(cCall.signal.aborted, false)
  assert.equal(
    f.provider.issued.some(item => item.payload === 'd'),
    false
  )
  assert.equal(
    f.engine.queue.entries.some(row => row.queueEntryId === 'd'),
    false
  )
  assert.deepEqual(
    f.engine.queue.entries.map(row => row.queueEntryId),
    ['a', 'b', 'c', 'e', 'f']
  )
})

test('revoked serial source cancels active prefetch and never submits queued work', async () => {
  const f = fixture()
  await playFirst(f)
  const first = f.provider.issued.find(item => item.payload === 'b')
  assert.equal(
    f.provider.issued.some(item => item.payload === 'c'),
    false
  )
  f.auth.abort()
  await tick()
  assert.equal(first.signal.aborted, true)
  assert.equal(f.provider.active, null)
  assert.equal(f.provider.pending.length, 0)
  assert.equal(
    f.provider.issued.some(item => item.payload === 'c'),
    false
  )
  assert.equal(f.engine.queue.entries.find(row => row.queueEntryId === 'b').track, undefined)
  assert.equal(f.engine.queue.entries.find(row => row.queueEntryId === 'c').track, undefined)
})

test('account reset clears active and queued prefetch work without submitting late entries', async () => {
  const f = fixture()
  await playFirst(f)
  const active = f.provider.issued.find(item => item.payload === 'b')
  f.engine.reset()
  f.state.occurrences = undefined
  await tick()
  assert.equal(active.signal.aborted, true)
  assert.equal(f.provider.active, null)
  assert.equal(
    f.provider.issued.some(item => item.payload === 'c'),
    false
  )
})

test('a failed first prefetch does not starve the second or retry unboundedly, and explicit selection recovers', async () => {
  const f = fixture()
  await playFirst(f)
  const firstB = f.provider.issued.find(item => item.payload === 'b')
  firstB.fail(new Error('offline'))
  await tick()
  assert.equal(f.provider.issued.filter(item => item.payload === 'b').length, 1)
  assert.equal(f.provider.issued.filter(item => item.payload === 'c').length, 1)
  assert.equal(f.provider.active.payload, 'c')
  assert.equal(f.provider.pending.length, 0)

  f.engine.schedule()
  await tick()
  assert.equal(f.provider.issued.filter(item => item.payload === 'b').length, 1)

  f.provider.started.find(item => item.payload === 'c').finish()
  await tick()
  assert.equal(f.engine.queue.entries.find(row => row.queueEntryId === 'c').track.id, 'c')

  const retry = f.engine.select('b')
  await tick()
  assert.equal(f.provider.issued.filter(item => item.payload === 'b').length, 2)
  f.provider.started.find(item => item.kind === 'resolve' && item.payload === 'b' && !item.done).finish()
  await retry
  await tick()
  assert.deepEqual(f.played, ['a', 'b'])
})

test('a slow plugin source does not block another plugin source and each serial source keeps one prefetch', async () => {
  const providers = {s1: createProvider(), s2: createProvider()}
  const auth1 = new AbortController()
  const auth2 = new AbortController()
  const entries = ['a1', 'b1', 'c2', 'd2', 'e1']
  const sourceFor = id => (id === 'c2' || id === 'd2' ? 's2' : 's1')
  const f = fixture({
    entries,
    contentFor: ['a1', 'b1', 'c2', 'e1'],
    sourceFor,
    sourceConfigs: {
      s1: sourceConfig(providers.s1, auth1, {plugin: 'one.music', digest: '1'.repeat(64), directory: 'one'}),
      s2: sourceConfig(providers.s2, auth2, {plugin: 'two.music', digest: '2'.repeat(64), directory: 'two'})
    }
  })
  const start = f.engine.select('a1')
  await tick()
  providers.s1.started[0].finish()
  await start
  await tick()
  // Lookahead from a1 is b1 (s1) then c2 (s2); the two serial sources start
  // their own first prefetch without waiting for each other.
  assert.deepEqual(callsOf(providers.s1), ['resolve:a1', 'resolve:b1'])
  assert.deepEqual(callsOf(providers.s2), ['resolve:c2'])
  assert.equal(providers.s1.pending.length, 0)
  assert.equal(providers.s2.pending.length, 0)
  assert.equal(providers.s1.maxActive, 1)
  assert.equal(providers.s2.maxActive, 1)

  const details = f.engine.details([f.engine.queue.entries.find(row => row.queueEntryId === 'd2')])
  await tick()
  assert.deepEqual(callsOf(providers.s1), ['resolve:a1', 'resolve:b1'])
  assert.deepEqual(callsOf(providers.s2), ['resolve:c2', 'browse:d2'])
  assert.equal(providers.s2.pending.length, 1)
  providers.s2.started.find(item => item.kind === 'resolve' && item.payload === 'c2').finish()
  await tick()
  providers.s2.started.find(item => item.kind === 'browse' && item.payload === 'd2').finish()
  await details
  // s1 still has its first prefetch in flight while the unrelated s2 details
  // request completed; s1's slow network does not block s2.
  assert.equal(providers.s1.active.payload, 'b1')
  assert.equal(f.engine.queue.entries.find(row => row.queueEntryId === 'd2').content.title, 'd2')
  assert.equal(f.engine.queue.entries.find(row => row.queueEntryId === 'c2').track.id, 'c2')
})

test('native resolve path serializes prefetches in the same plugin source', async () => {
  const provider = createProvider()
  const auth = new AbortController()
  const calls = []
  const state = {repeatMode: 'off', shuffled: false, playing: false, offline: false}
  const played = []
  const engine = new EntryPlayer({
    read: () => state,
    commit(queue) {
      state.occurrences = queue
    },
    waiting() {},
    stopped() {},
    async play(t) {
      state.playing = true
      played.push(t.id)
    },
    offline: () => false,
    ahead: () => state.playing,
    async resolve(queue, row, signal, prefetch) {
      calls.push({queue, row, signal, prefetch})
      await provider.call('queue-resolve', row.queueEntryId, signal)
      return {track: track(row.queueEntryId)}
    }
  })
  const config = sourceConfig(provider, auth)
  const queue = {
    queueId: 'q',
    revision: 1,
    sources: {s: {kind: 'plugin', query: {directory: 'songs'}, listRevision: 'v1', orderDigest: 'songs'}},
    managed: true,
    entries: ['a', 'b', 'c', 'd'].map(key => ({queueEntryId: key, sourceEntryId: key, sourceId: 's', bindingVersion: 0, status: 'pending', content: content(key)}))
  }
  engine.install(queue, 'songs', 's', adapterFor(config))
  const start = engine.select('a')
  await tick()
  provider.started[0].finish()
  await start
  await tick()
  assert.deepEqual(
    calls.map(call => [call.row.queueEntryId, call.prefetch]),
    [
      ['a', false],
      ['b', true]
    ]
  )
  for (const call of calls) {
    assert.equal(call.queue.queueId, 'q')
    assert.equal(
      call.row,
      call.queue.entries.find(entry => entry.queueEntryId === call.row.queueEntryId)
    )
    assert.equal(call.row.sourceEntryId, call.row.queueEntryId)
    assert.ok(call.row.content)
    assert.ok(call.signal instanceof AbortSignal)
    assert.equal(call.signal.aborted, false)
  }
  assert.deepEqual(
    provider.issued.map(item => item.payload),
    ['a', 'b']
  )
  provider.started.find(item => item.payload === 'b').finish()
  await tick()
  assert.equal(provider.issued.at(-1).payload, 'c')
  provider.started.find(item => item.payload === 'c').finish()
  await tick()
  assert.equal(engine.queue.entries.find(row => row.queueEntryId === 'c').track.id, 'c')
  assert.deepEqual(played, ['a'])
})

test('a slow first prefetch submits the second after the bounded wait and rescheduling does not extend it', async t => {
  t.mock.timers.enable({apis: ['setTimeout']})
  const f = fixture()
  await playFirst(f)
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:b'])
  assert.equal(
    f.provider.issued.some(item => item.payload === 'c'),
    false
  )

  const firstHalf = Math.floor(PREFETCH_WAIT_MS / 2)
  t.mock.timers.tick(firstHalf)
  await tick()
  f.engine.schedule()
  await tick()
  t.mock.timers.tick(PREFETCH_WAIT_MS - firstHalf - 1)
  await tick()
  assert.equal(
    f.provider.issued.some(item => item.payload === 'c'),
    false
  )
  t.mock.timers.tick(1)
  await tick()
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:b', 'resolve:c'])
  assert.equal(f.provider.active.payload, 'b')
  assert.deepEqual(
    f.provider.pending.map(item => item.payload),
    ['c']
  )

  f.provider.started.find(item => item.kind === 'resolve' && item.payload === 'b').finish()
  await tick()
  assert.equal(f.provider.active.payload, 'c')
  f.provider.started.find(item => item.kind === 'resolve' && item.payload === 'c').finish()
  await tick()
  assert.equal(f.engine.queue.entries.find(row => row.queueEntryId === 'b').track.id, 'b')
  assert.equal(f.engine.queue.entries.find(row => row.queueEntryId === 'c').track.id, 'c')
})

test('cancelling a deferred prefetch clears its bounded wait timer', async t => {
  t.mock.timers.enable({apis: ['setTimeout']})
  const f = fixture()
  await playFirst(f)
  f.state.playing = false
  f.engine.schedule()
  await tick()
  assert.equal(f.provider.active, null)
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:b'])
  t.mock.timers.tick(PREFETCH_WAIT_MS * 2)
  await tick()
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:b'])
  assert.equal(f.provider.active, null)
  assert.equal(f.provider.pending.length, 0)
  assert.equal(f.engine.queue.entries.find(row => row.queueEntryId === 'c').track, undefined)
})

test('explicit video lookahead does not delay the next plugin provider prefetch', async () => {
  const f = fixture({
    entries: ['a', 'v', 'b', 'd'],
    contentFor: ['a', 'b'],
    contentById: {v: videoContent('v'), d: content('d')}
  })
  await playFirst(f)
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:v', 'resolve:b'])
  assert.equal(f.provider.active.payload, 'v')
  assert.deepEqual(
    f.provider.pending.map(item => item.payload),
    ['b']
  )
  assert.equal(f.provider.maxActive, 1)

  f.provider.started.find(item => item.kind === 'resolve' && item.payload === 'v').finish()
  await tick()
  assert.equal(f.provider.active.payload, 'b')
  f.provider.started.find(item => item.kind === 'resolve' && item.payload === 'b').finish()
  await tick()
  assert.equal(f.engine.queue.entries.find(row => row.queueEntryId === 'v').track.id, 'v')
  assert.equal(f.engine.queue.entries.find(row => row.queueEntryId === 'b').track.id, 'b')
})

test('a deferred prefetch that becomes the immediate next track is promoted without waiting', async () => {
  const f = fixture({entries: ['a', 'b', 'c', 'd'], contentFor: ['a', 'b', 'c', 'd']})
  await playFirst(f)
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:b'])
  assert.equal(f.provider.active.payload, 'b')

  f.engine.change({kind: 'remove', ids: ['b']})
  await tick()
  assert.deepEqual(callsOf(f.provider), ['resolve:a', 'resolve:b', 'resolve:c'])
  assert.equal(f.provider.active.payload, 'c')
  assert.equal(f.provider.issued.filter(item => item.payload === 'c').length, 1)
  assert.equal(f.provider.started.find(item => item.kind === 'resolve' && item.payload === 'b').signal.aborted, true)
  assert.equal(
    f.provider.issued.some(item => item.payload === 'd'),
    false
  )

  f.provider.started.find(item => item.kind === 'resolve' && item.payload === 'c').finish()
  await tick()
  assert.equal(f.engine.queue.entries.find(row => row.queueEntryId === 'c').track.id, 'c')
  assert.equal(f.provider.active.payload, 'd')
})

test('native resolve foreground selection of a deferred second uses a fresh prefetch=false call', async () => {
  const provider = createProvider()
  const auth = new AbortController()
  const calls = []
  const state = {repeatMode: 'off', shuffled: false, playing: false, offline: false}
  const played = []
  const engine = new EntryPlayer({
    read: () => state,
    commit(queue) {
      state.occurrences = queue
    },
    waiting() {},
    stopped() {},
    async play(t) {
      state.playing = true
      played.push(t.id)
    },
    offline: () => false,
    ahead: () => state.playing,
    async resolve(queue, row, signal, prefetch) {
      calls.push({queue, row, signal, prefetch})
      await provider.call('queue-resolve', row.queueEntryId, signal)
      return {track: track(row.queueEntryId)}
    }
  })
  const config = sourceConfig(provider, auth)
  const queue = {
    queueId: 'q',
    revision: 1,
    sources: {s: {kind: 'plugin', query: {directory: 'songs'}, listRevision: 'v1', orderDigest: 'songs'}},
    managed: true,
    entries: ['a', 'b', 'c', 'd'].map(key => ({queueEntryId: key, sourceEntryId: key, sourceId: 's', bindingVersion: 0, status: 'pending', content: content(key)}))
  }
  engine.install(queue, 'songs', 's', adapterFor(config))
  const start = engine.select('a')
  await tick()
  provider.started[0].finish()
  await start
  await tick()
  assert.deepEqual(
    calls.map(call => [call.row.queueEntryId, call.prefetch]),
    [
      ['a', false],
      ['b', true]
    ]
  )

  const selection = engine.select('c')
  await tick()
  assert.deepEqual(
    calls.map(call => [call.row.queueEntryId, call.prefetch]),
    [
      ['a', false],
      ['b', true],
      ['c', false]
    ]
  )
  const foreground = calls.find(call => call.row.queueEntryId === 'c')
  assert.equal(foreground.queue.queueId, 'q')
  assert.equal(
    foreground.row,
    foreground.queue.entries.find(entry => entry.queueEntryId === 'c')
  )
  assert.ok(foreground.signal instanceof AbortSignal)
  assert.equal(foreground.signal.aborted, false)
  assert.equal(provider.issued.find(item => item.payload === 'b').signal.aborted, true)
  assert.equal(provider.issued.filter(item => item.payload === 'c').length, 1)

  provider.started.find(item => item.kind === 'queue-resolve' && item.payload === 'c').finish()
  await selection
  await tick()
  assert.deepEqual(played, ['a', 'c'])
})
