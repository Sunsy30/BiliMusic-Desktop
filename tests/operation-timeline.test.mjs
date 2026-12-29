import assert from 'node:assert/strict'
import {test} from 'node:test'
import {setImmediate as tick} from 'node:timers/promises'
import {build} from 'esbuild'
import {ERROR_CODES} from '../packages/plugin-sdk/contract.mjs'
import {feedbackDiagnostic} from '../website/validation.mjs'
import {entries} from './fixtures/ui-plugin/content.mjs'

const invocations = []
const nativeSnapshots = new Map()
globalThis.__timelineFixture = {
  tauri: false,
  invoke: async (command, args) => {
    invocations.push({command, args})
    if (command === 'operation_timeline_snapshot') {
      const id = args?.id
      if (id) return nativeSnapshots.get(id) ?? []
      return [...nativeSnapshots.values()].flat()
    }
    return undefined
  }
}

const bundled = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      export * from './src/services/operationTimeline'
      export * from './src/services/accountScope'
      export * from './src/features/plugins/callContext'
      export * from './src/features/plugins/hostDispatch'
      export * from './src/features/plugins/inflightQueries'
      export * from './src/features/plugins/content'
      export * from './src/features/plugins/contentProviders'
    `
  },
  bundle: true,
  format: 'esm',
  write: false,
  define: {'import.meta.env.DEV': 'true'},
  plugins: [
    {
      name: 'timeline-ipc',
      setup(build) {
        build.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'tauri', namespace: 'fixture'}))
        build.onLoad({filter: /^tauri$/, namespace: 'fixture'}, () => ({
          contents: `export const isTauri = () => globalThis.__timelineFixture.tauri; export const invoke = (command, args) => globalThis.__timelineFixture.invoke(command, args)`
        }))
      }
    }
  ]
})
const timeline = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`)
globalThis.window = new EventTarget()

const {
  advanceAccountEpoch,
  beginOperationTimeline,
  clearOperationTimelines,
  createCallContext,
  createContentRegistry,
  createExtensionInvoker,
  deriveCallContext,
  finishOperationTimeline,
  InflightQueryPool,
  localOperationTimeline,
  operationTimelineEnabled,
  operationTimelineForContext,
  operationTimelineForId,
  operationTimelineForLocal,
  operationTimelineSnapshot,
  setOperationTimelineEnabled,
  summarizeTimeline,
  timelineNow
} = timeline

test('SDK error codes survive the plugin timeline and feedback allowlists', () => {
  const operation = crypto.randomUUID()
  for (const code of [...ERROR_CODES, 'standard_runtime_options', 'plugin_safe_mode', 'plugin_worker_exit']) {
    const safe = timeline.pluginTimelineCode({code})
    const aliases = {user_cancelled: 'cancelled', plugin_worker_exit: 'worker_exit'}
    assert.equal(safe, aliases[code] ?? code)
    const event = {operation, area: 'plugin', step: 'plugin-capability', outcome: 'failed', pluginId: 'demo.test', pluginVersion: '1.0.0', code}
    const report = {schemaVersion: 1, operation, records: [{at: 1795000000000, build: '0.6.5.1', event}]}
    assert.deepEqual(feedbackDiagnostic(report), report)
  }
  assert.equal(timeline.pluginTimelineCode({code: 'private/token'}), 'failed')
})

function resetFixture() {
  invocations.length = 0
  nativeSnapshots.clear()
  globalThis.__timelineFixture.tauri = false
  globalThis.__timelineFixture.invoke = async (command, args) => {
    invocations.push({command, args})
    if (command === 'operation_timeline_snapshot') {
      const id = args?.id
      if (id) return nativeSnapshots.get(id) ?? []
      return [...nativeSnapshots.values()].flat()
    }
    return undefined
  }
}

function enableFresh() {
  setOperationTimelineEnabled(false)
  invocations.length = 0
  assert.equal(setOperationTimelineEnabled(true), true)
  invocations.length = 0
}

test('dev timeline is disabled by default and samples nothing until explicitly enabled', () => {
  resetFixture()
  setOperationTimelineEnabled(false)
  assert.equal(operationTimelineEnabled(), false)
  assert.equal(beginOperationTimeline('plugin'), undefined)
  assert.deepEqual(localOperationTimeline(), [])
  assert.equal(setOperationTimelineEnabled(true), true)
  assert.equal(operationTimelineEnabled(), true)
  clearOperationTimelines()
  assert.equal(setOperationTimelineEnabled(false), false)
  assert.equal(operationTimelineEnabled(), false)
})

test('disabling propagates set_enabled false and disabled paths avoid extra native work', async () => {
  resetFixture()
  globalThis.__timelineFixture.tauri = true
  setOperationTimelineEnabled(false)
  invocations.length = 0
  assert.equal(setOperationTimelineEnabled(true), true)
  assert.deepEqual(invocations.at(-1), {command: 'operation_timeline_set_enabled', args: {enabled: true}})
  const handle = beginOperationTimeline('storage')
  assert.ok(handle)
  invocations.length = 0
  assert.equal(setOperationTimelineEnabled(false), false)
  assert.deepEqual(invocations, [{command: 'operation_timeline_set_enabled', args: {enabled: false}}])
  assert.equal(
    invocations.some(item => item.command === 'operation_timeline_clear'),
    false
  )
  invocations.length = 0
  assert.equal(setOperationTimelineEnabled(false), false)
  assert.deepEqual(invocations, [])
  clearOperationTimelines()
  finishOperationTimeline(handle.id, 'cancelled')
  handle.record({event: 'state', subject: 'storage', outcome: 'succeeded'})
  handle.recordLocal({event: 'state', subject: 'storage', outcome: 'succeeded'})
  handle.link('view:missing')
  assert.equal(beginOperationTimeline('page'), undefined)
  assert.deepEqual(await operationTimelineSnapshot(), [])
  assert.equal(invocations.length, 0)
})

test('overlapping waits use interval union, parent round trip is not double counted, and clocks stay separate', () => {
  const events = [
    {timeline: 't', id: 'w1', event: 'click', clock: 'web', atMs: 10},
    {timeline: 't', id: 'w2', event: 'queue', clock: 'web', atMs: 30, durationMs: 20},
    {timeline: 't', id: 'w3', event: 'queue', clock: 'web', atMs: 40, durationMs: 20},
    {timeline: 't', id: 'w4', event: 'dispatch', clock: 'web', atMs: 50, durationMs: 45},
    {timeline: 't', id: 'w5', event: 'queue', clock: 'native', atMs: 100, durationMs: 30},
    {timeline: 't', id: 'w6', event: 'skeleton', clock: 'web', atMs: 60, durationMs: 12},
    {timeline: 't', id: 'w7', event: 'callback', clock: 'web', atMs: 70, durationMs: 5},
    {timeline: 't', id: 'w8', event: 'playback-progress', clock: 'web', atMs: 80, value: 12000, unit: 'ms'}
  ]
  const summary = summarizeTimeline(events)
  assert.equal(summary.waitUnion.web.value, 30)
  assert.equal(summary.waitUnion.native.value, 30)
  assert.equal(summary.parentRoundTrip.value.includesChild, true)
  assert.equal(summary.parentRoundTrip.value.durationMs, 45)
  assert.equal(summary.skeleton.value.clock, 'web')
  assert.equal(summary.callback.value.clock, 'web')
  assert.equal(summary.progress.value, 12000)
  assert.equal(summary.progress.unit, 'ms')
  assert.deepEqual(summary.clockDomains, ['native', 'web'])
})

test('production dispatch context maps the temporary timeline to the existing request id without guessing latest or active operations', () => {
  resetFixture()
  enableFresh()
  assert.equal(timeline.latestOperationTimeline, undefined)
  assert.equal(timeline.activeOperationTimeline, undefined)
  const first = beginOperationTimeline('plugin', {pluginId: 'demo.plugin', actionAt: 12345})
  const second = beginOperationTimeline('page', {pluginId: 'demo.other', actionAt: 12346})
  assert.ok(first)
  assert.ok(second)
  assert.equal(operationTimelineForContext({}), undefined)
  assert.equal(operationTimelineForContext({view: 'missing-view'}), undefined)
  assert.equal(operationTimelineForContext({traceId: 'not-a-timeline'}), undefined)
  const context = createCallContext({traceId: first.id})
  const derived = deriveCallContext(context, {})
  assert.equal(derived.traceId, first.id)
  assert.notEqual(derived.requestId, first.id)
  const calls = []
  const invoke = createExtensionInvoker((command, args) => {
    calls.push({command, args})
    return Promise.resolve({ok: true})
  })
  return invoke('demo.plugin', 'command', {id: 'run', context: {userInitiated: true, actionAt: 12345}}, undefined, derived).then(() => {
    assert.equal(calls[0].command, 'extension_dispatch')
    assert.equal(calls[0].args.callContext.traceId, first.id)
    assert.equal(calls[0].args.callContext.requestId, derived.requestId)
    first.record({event: 'dispatch', subject: 'plugin', outcome: 'started', link: derived.requestId})
    first.record({event: 'reply', subject: 'plugin', outcome: 'succeeded', durationMs: 8, roundTrips: 1, bytes: 32, link: derived.requestId})
    assert.equal(operationTimelineForContext({traceId: first.id})?.id, first.id)
    assert.equal(operationTimelineForContext({actionAt: 12345})?.id, first.id)
    assert.equal(operationTimelineForLocal(`request:${derived.requestId}`)?.id, first.id)
    assert.equal(operationTimelineForContext({}, derived.requestId)?.id, first.id)
    assert.notEqual(operationTimelineForContext({actionAt: 12346})?.id, first.id)
    first.finish('succeeded')
    assert.equal(operationTimelineForContext({traceId: first.id}), undefined)
    assert.equal(operationTimelineForContext({actionAt: 12345}), undefined)
    assert.equal(operationTimelineForContext({actionAt: 12346})?.id, second.id)
    return true
  })
})

test('late events after finish are dropped and account change clears and isolates old handles', () => {
  resetFixture()
  enableFresh()
  const handle = beginOperationTimeline('page', {pluginId: 'demo.plugin'})
  handle.record({event: 'dispatch', subject: 'page', outcome: 'started', missing: 'ipc-open-view'})
  handle.link(`view:${crypto.randomUUID()}`)
  handle.finish('succeeded')
  handle.record({event: 'callback', subject: 'page', outcome: 'succeeded'})
  const snapshot = localOperationTimeline(handle.id)
  assert.equal(snapshot.length, 1)
  assert.equal(
    snapshot[0].events.some(event => event.event === 'callback'),
    false
  )
  assert.deepEqual(snapshot[0].missingEdges, ['ipc-open-view'])

  const old = beginOperationTimeline('player')
  assert.ok(old)
  advanceAccountEpoch()
  old.record({event: 'playback-progress', subject: 'player', value: 1000, unit: 'ms'})
  assert.equal(old.active, false)
  assert.equal(operationTimelineForId(old.id), undefined)
  finishOperationTimeline(old.id, 'cancelled')
  assert.equal(localOperationTimeline(old.id).length, 0)
  const fresh = beginOperationTimeline('player')
  assert.ok(fresh)
  assert.notEqual(fresh.id, old.id)
  fresh.recordLocal({event: 'playback-progress', subject: 'player', value: 250, unit: 'ms'})
  assert.equal(localOperationTimeline(fresh.id)[0].events.at(-1).value, 250)
})

test('bounded stores, privacy sentinels and storage/queue metrics are enforced locally', () => {
  resetFixture()
  enableFresh()
  const handle = beginOperationTimeline('storage', {pluginId: 'demo.plugin'})
  const sentinel = 'https://secret.example/account/private-token'
  handle.record({event: 'state', subject: 'plugin', parent: sentinel, edge: sentinel})
  handle.record({message: sentinel, event: 'state'})
  assert.doesNotMatch(JSON.stringify(localOperationTimeline(handle.id)), /private-token/)
  for (let index = 0; index < 400; index++) handle.recordLocal({event: 'playback-progress', subject: 'player', value: index, unit: 'ms'})
  handle.recordLocal({event: 'storage', subject: 'storage', outcome: 'succeeded', durationMs: 4, bytes: 128, hit: 'local', roundTrips: 1})
  handle.recordLocal({event: 'queue', subject: 'queue', outcome: 'started', depth: 3, peak: 5})
  handle.recordLocal({event: 'storage', subject: 'storage', outcome: 'failed', code: sentinel, pluginId: sentinel})
  const own = localOperationTimeline(handle.id)[0]
  assert.ok(own.events.length <= 256)
  assert.equal(own.summary.bytes.value, 128)
  assert.equal(own.summary.hit.value, 'local')
  assert.equal(own.summary.queue.value, 3)
  assert.equal(own.summary.peak.value, 5)
  assert.equal(
    own.events.some(event => event.code === sentinel),
    false
  )
  for (let index = 0; index < 80; index++) beginOperationTimeline('content')
  const snapshots = localOperationTimeline()
  assert.ok(snapshots.length <= 48)
  assert.equal(localOperationTimeline(handle.id).length, 0)
  assert.doesNotMatch(JSON.stringify(snapshots), /private-token/)
  assert.equal(timelineNow() >= 0, true)
})

test('native snapshot merges web recordLocal events with native events, dedupes by event id and recomputes summary', async () => {
  resetFixture()
  globalThis.__timelineFixture.tauri = true
  enableFresh()
  const handle = beginOperationTimeline('storage', {pluginId: 'demo.plugin'})
  handle.recordLocal({event: 'storage', subject: 'storage', outcome: 'succeeded', durationMs: 3, bytes: 64, hit: 'local', roundTrips: 1})
  handle.record({event: 'host-call', subject: 'plugin', outcome: 'started', pluginId: 'demo.plugin', link: '11111111-1111-4111-8111-111111111111'})
  const mirrored = invocations.find(item => item.command === 'operation_timeline_record' && item.args.event.event === 'host-call').args.event
  nativeSnapshots.set(handle.id, [
    {
      timeline: handle.id,
      events: [
        {...mirrored, clock: 'web'},
        {timeline: handle.id, id: 'n1', event: 'host-call', clock: 'native', atMs: 10, subject: 'plugin', outcome: 'started', pluginId: 'demo.plugin'},
        {timeline: handle.id, id: 'n2', event: 'reply', clock: 'native', atMs: 20, durationMs: 5, subject: 'plugin', outcome: 'succeeded', pluginId: 'demo.plugin', roundTrips: 1, bytes: 10}
      ],
      summary: {bytes: {value: 999}, roundTrips: {value: 999}},
      missingEdges: ['native-edge']
    }
  ])
  const [merged] = await operationTimelineSnapshot(handle.id)
  assert.equal(merged.id, handle.id)
  assert.equal(merged.events.filter(event => event.event === 'host-call').length, 2)
  assert.equal(
    merged.events.some(event => event.event === 'storage' && event.clock === 'web' && event.bytes === 64),
    true
  )
  assert.equal(
    merged.events.some(event => event.id === 'n2' && event.clock === 'native'),
    true
  )
  assert.equal(new Set(merged.events.map(event => event.id)).size, merged.events.length)
  assert.equal(merged.summary.bytes.value, 74)
  assert.equal(merged.summary.roundTrips.value, 2)
  assert.equal(merged.summary.storage.value.bytes, 64)
  assert.equal(merged.summary.hostCalls.value, 2)
  assert.equal(merged.summary.replies.value, 1)
  assert.deepEqual(merged.missingEdges, ['native-edge'])
  assert.deepEqual(merged.summary.clockDomains, ['native', 'web'])
  assert.equal(invocations.at(-1).command, 'operation_timeline_snapshot')
  assert.deepEqual(invocations.at(-1).args, {id: handle.id})
})

test('shared content reads enter the real inflight pool and record queue depth, peak and hit type through traceId', async () => {
  resetFixture()
  enableFresh()
  const handle = beginOperationTimeline('content')
  assert.ok(handle)
  const pool = new InflightQueryPool()
  let release
  const gate = new Promise(resolve => {
    release = resolve
  })
  const first = pool.run({key: 'shared-key', context: createCallContext({traceId: handle.id})}, async () => {
    await gate
    return {items: ['a']}
  })
  const second = pool.run({key: 'shared-key', context: createCallContext({traceId: handle.id})}, async () => ({items: ['b']}))
  release()
  const [left, right] = await Promise.all([first, second])
  assert.deepEqual(left, {items: ['a']})
  assert.deepEqual(right, {items: ['a']})
  const snapshot = localOperationTimeline(handle.id)[0]
  assert.ok(snapshot.events.some(event => event.event === 'content' && event.hit === 'network'))
  assert.ok(snapshot.events.some(event => event.event === 'content' && event.hit === 'shared'))
  assert.ok(snapshot.events.some(event => event.event === 'queue' && event.depth === 1 && event.peak === 1))
  assert.equal(snapshot.summary.hit.value, 'mixed')
  assert.deepEqual(snapshot.summary.roundTrips, {unknown: true})
  assert.equal(pool.maxSize, 1)

  const aborted = new AbortController()
  aborted.abort()
  const cancelled = beginOperationTimeline('content')
  await assert.rejects(
    pool.run({key: 'cancelled', context: createCallContext({traceId: cancelled.id, signal: aborted.signal})}, async () => ({})),
    {code: 'cancelled'}
  )
  assert.equal(localOperationTimeline(cancelled.id)[0].summary.cancelled.value, true)

  const expired = beginOperationTimeline('content')
  await assert.rejects(
    pool.run({key: 'expired', context: createCallContext({traceId: expired.id, now: 0, budgetMs: 1}), now: () => 1000}, async () => ({})),
    {code: 'timeout'}
  )
  assert.equal(
    localOperationTimeline(expired.id)[0].events.some(event => event.event === 'timeout' && event.outcome === 'timeout'),
    true
  )
})

test('content registry records network and memory hits and cancellation through production dispatch', async () => {
  resetFixture()
  enableFresh()
  const rows = entries(4).map(({sourceEntryId, title, artist}) => ({sourceEntryId, title, artists: [artist], playback: {kind: 'resolve', resolver: 'find'}}))
  const contracts = ['bilimusic.content.browse', 'bilimusic.content.resolve']
  const sent = []
  let account = 1
  let release
  const gate = new Promise(resolve => {
    release = resolve
  })
  const registry = createContentRegistry(
    async (plugin, kind, payload, context) => {
      sent.push({plugin, kind, payload, context})
      if (payload.method === 'browse') {
        await gate
        return {directory: 'music', listRevision: 'v1', reread: true, total: rows.length, items: rows}
      }
      return {kind: 'unavailable'}
    },
    () => account
  )
  registry.reconcile([
    {
      manifest: {id: 'demo.music', hostApiVersion: 2, contributes: {providers: contracts.map((contract, index) => ({id: ['songs', 'find'][index], contract, title: 'Music', version: 1}))}},
      digest: 'a'.repeat(64),
      grants: [{name: 'extensions.provide', scope: {contracts}}]
    }
  ])
  const source = registry.forPlugin('demo.music')
  const directory = source.open({directory: 'music'})
  const cold = beginOperationTimeline('content', {pluginId: 'demo.music'})
  const pending = directory.ensure({context: createCallContext({traceId: cold.id, authVersion: 'a'.repeat(64)})})
  await tick()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].context.traceId, cold.id)
  release()
  const snapshot = await pending
  assert.equal(snapshot.items.size, rows.length)
  const coldSnapshot = localOperationTimeline(cold.id)[0]
  const coldEvents = coldSnapshot.events
  assert.ok(coldEvents.some(event => event.event === 'content' && event.hit === 'network' && event.outcome === 'succeeded' && (event.bytes ?? 0) > 0))
  assert.ok(coldEvents.some(event => event.event === 'queue' && typeof event.depth === 'number'))
  assert.equal(coldSnapshot.summary.roundTrips.value, 1)
  const hot = beginOperationTimeline('content', {pluginId: 'demo.music'})
  await directory.ensure({context: createCallContext({traceId: hot.id, authVersion: 'a'.repeat(64)})})
  const hotEvents = localOperationTimeline(hot.id)[0].events
  assert.ok(hotEvents.some(event => event.event === 'content' && event.hit === 'memory' && event.roundTrips === 0 && event.value === rows.length))
  assert.equal(sent.length, 1)
  account++
  registry.reconcile([])
})

test('summaries mark missing values as unknown instead of inventing zeros', () => {
  const summary = summarizeTimeline([{timeline: 't', id: 'w1', event: 'click', clock: 'web', atMs: 5}])
  assert.deepEqual(summary.queue, {unknown: true})
  assert.deepEqual(summary.peak, {unknown: true})
  assert.deepEqual(summary.progress, {unknown: true})
  assert.deepEqual(summary.bytes, {unknown: true})
  assert.deepEqual(summary.hit, {unknown: true})
  assert.deepEqual(summary.parentRoundTrip, {unknown: true})
})
