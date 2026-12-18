// R25 business experiment: real EntryPlayer -> QueueJournal.read/resolve ->
// playback_queue_resolve/cancel transport, with the Rust queue-resolution
// slots and the per-plugin serial provider modeled at the substitute boundary.
//
// Run from the repository (or set BILIMUSIC_REPO):
//   node scripts/r25-prefetch-bench.mjs
// Output defaults to artifacts/r25-prefetch-bench.json; override with
// BILIMUSIC_R25_BUSINESS_OUT. Small smoke run:
//   BILIMUSIC_R25_BUSINESS_ROUNDS=1 BILIMUSIC_R25_BUSINESS_WARMUP=0 \
//   BILIMUSIC_R25_BUSINESS_OUT=... node scripts/r25-prefetch-bench.mjs
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {cpus, arch, platform, release} from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = process.env.BILIMUSIC_REPO ? path.resolve(process.env.BILIMUSIC_REPO) : path.resolve(scriptDir, '..')
const outFile = process.env.BILIMUSIC_R25_BUSINESS_OUT ?? path.join(repoRoot, 'artifacts', 'r25-prefetch-bench.json')
const LATENCY_MS = Number(process.env.BILIMUSIC_R25_BUSINESS_LATENCY_MS ?? 12)
const ROUNDS_PER_DIRECTION = Number(process.env.BILIMUSIC_R25_BUSINESS_ROUNDS ?? 30)
const WARMUP_ROUNDS = Number(process.env.BILIMUSIC_R25_BUSINESS_WARMUP ?? 2)
const BASELINE_REF = '48ea9d47'
const now = () => performance.now()

function cleanGitEnv() {
  const env = {...process.env}
  for (const key of Object.keys(env)) if (key.startsWith('GIT_CONFIG_')) delete env[key]
  return env
}
function git(args) {
  return execFileSync('git', ['-C', repoRoot, ...args], {env: cleanGitEnv(), encoding: 'utf8'})
}
function sha(text) {
  return createHash('sha256').update(text).digest('hex')
}
function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

const playerDir = path.join(repoRoot, 'src/features/player')
const baselinePlayer = git(['show', `${BASELINE_REF}:src/features/player/entryPlayer.ts`])
const baselineSchedule = git(['show', `${BASELINE_REF}:src/features/player/queueSchedule.ts`])
const baselineJournal = git(['show', `${BASELINE_REF}:src/features/player/queueJournal.ts`])
const candidatePlayer = readFileSync(path.join(playerDir, 'entryPlayer.ts'), 'utf8')
const candidateSchedule = readFileSync(path.join(playerDir, 'queueSchedule.ts'), 'utf8')
const candidateJournal = readFileSync(path.join(playerDir, 'queueJournal.ts'), 'utf8')

async function bundleVariant(name, sources) {
  const ids = {
    entry: `r25-prefetch-${name}:entry`,
    schedule: `r25-prefetch-${name}:schedule`,
    journal: `r25-prefetch-${name}:journal`
  }
  const virtual = new Set(Object.values(ids))
  const rewrite = source => source.replace(/from\s+['"]\.\/queueSchedule['"]/g, `from '${ids.schedule}'`).replace(/from\s+['"]\.\/queueJournal['"]/g, `from '${ids.journal}'`)
  const result = await build({
    stdin: {
      contents: `export {EntryPlayer} from '${ids.entry}'\nexport {QueueJournal} from '${ids.journal}'`,
      resolveDir: playerDir
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
    plugins: [
      {
        name: `r25-prefetch-${name}`,
        setup(builder) {
          builder.onResolve({filter: /.*/}, args => {
            if (virtual.has(args.path)) return {path: args.path, namespace: 'r25-prefetch'}
            if (args.path === '@tauri-apps/api/core') return {path: args.path, namespace: 'r25-prefetch-tauri'}
            return null
          })
          builder.onLoad({filter: /.*/, namespace: 'r25-prefetch'}, args => {
            let contents = rewrite(sources.queueJournal)
            if (args.path === ids.entry) contents = rewrite(sources.entryPlayer)
            else if (args.path === ids.schedule) contents = sources.queueSchedule
            return {contents, loader: 'ts', resolveDir: playerDir}
          })
          builder.onLoad({filter: /.*/, namespace: 'r25-prefetch-tauri'}, () => ({
            contents: 'export const invoke = () => Promise.reject(new Error("invoke not used by this script"))',
            loader: 'js'
          }))
        }
      }
    ]
  })
  const code = result.outputFiles[0].text
  return import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
}

const variants = {
  baseline: await bundleVariant('baseline', {
    entryPlayer: baselinePlayer,
    queueSchedule: baselineSchedule,
    queueJournal: baselineJournal
  }),
  candidate: await bundleVariant('candidate', {
    entryPlayer: candidatePlayer,
    queueSchedule: candidateSchedule,
    queueJournal: candidateJournal
  })
}

const pluginBinding = {plugin: 'music', digest: 'a'.repeat(64)}
const queueEntries = ['a', 'b', 'c', 'd', 'e', 'f']
const contentLoaded = ['a', 'b', 'c']
const track = id => ({
  id,
  source: {provider: 'bilibili', bvid: 'BV1234567890', page: 1, cid: 7},
  artist: 'artist',
  title: id,
  durationSeconds: 180
})
const content = id => ({
  sourceEntryId: id,
  title: id,
  artists: ['artist'],
  playback: {kind: 'resolve', resolver: 'find'}
})
const cancelledError = () => Object.assign(new Error('cancelled'), {code: 'cancelled'})
const staleError = (message = 'stale_context') => Object.assign(new Error(message), {code: 'stale_context'})
const tick = async () => {
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
}
function assert(condition, message) {
  if (!condition) throw new Error(message)
}

// Substitute boundary: one FIFO serial provider per plugin runtime. A call
// occupies the provider for the fixed latency. Cancelling a queued call removes
// it before it starts; cancelling an in-flight call only marks it cancelled and
// keeps the serial slot until the real latency finishes (no instant abort).
function createPluginProvider(latencyMs, tracksByRef) {
  let active = null
  let maxActive = 0
  let callSeq = 0
  let resolveSeq = 0
  let cancelledPending = 0
  let cancelledInFlight = 0
  const pending = []
  const issued = []
  const started = []
  const completed = []
  const waiters = new Set()
  const labelFor = (kind, payload) => (kind === 'browse' ? `browse:${payload.ids.join(',')}` : `resolve:${payload.sourceEntryId}`)
  const resultFor = (kind, payload) => {
    if (kind === 'browse') return payload.ids.map(id => content(id))
    const entryId = payload.sourceEntryId
    const handle = `ref:${entryId}:${++resolveSeq}`
    tracksByRef.set(handle, track(entryId))
    return handle
  }
  function describe() {
    return `active=${active?.label ?? null} pending=${pending.length}`
  }
  function notify() {
    for (const waiter of [...waiters]) {
      if (!waiter.predicate()) continue
      waiters.delete(waiter)
      clearTimeout(waiter.timer)
      waiter.resolve(now())
    }
  }
  function waitUntil(predicate, timeoutMs = 5000) {
    if (predicate()) return Promise.resolve(now())
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        timer: setTimeout(() => {
          waiters.delete(waiter)
          reject(new Error(`timeout waiting for provider state (${describe()})`))
        }, timeoutMs)
      }
      waiters.add(waiter)
    })
  }
  function finish(item) {
    if (item.done) return
    item.timer = null
    item.done = true
    item.finishedAt = now()
    active = null
    completed.push(item.label)
    item.cleanupSignal?.()
    if (item.cancelled) item.reject(cancelledError())
    else item.resolve(resultFor(item.kind, item.payload))
    notify()
    pump()
  }
  function pump() {
    if (active || !pending.length) return
    const item = pending.shift()
    active = item
    item.started = true
    item.startedAt = now()
    started.push(item.label)
    maxActive = Math.max(maxActive, 1)
    notify()
    item.timer = setTimeout(() => finish(item), latencyMs)
  }
  function call(kind, payload, options = {}) {
    if (options.signal?.aborted) return Promise.reject(cancelledError())
    const item = {
      seq: ++callSeq,
      kind,
      payload,
      label: labelFor(kind, payload),
      started: false,
      done: false,
      cancelled: false,
      enqueuedAt: now(),
      startedAt: null,
      finishedAt: null,
      timer: null,
      cleanupSignal: null
    }
    const promise = new Promise((resolve, reject) => {
      item.resolve = resolve
      item.reject = reject
    })
    const removePending = () => {
      const index = pending.indexOf(item)
      if (index >= 0) pending.splice(index, 1)
      return index >= 0
    }
    item.cancel = () => {
      if (item.done) return
      if (!item.started) {
        item.done = true
        item.finishedAt = now()
        removePending()
        cancelledPending++
        item.cleanupSignal?.()
        item.reject(cancelledError())
        notify()
        return
      }
      if (!item.cancelled) {
        item.cancelled = true
        cancelledInFlight++
        notify()
      }
    }
    if (options.signal) {
      const onAbort = () => item.cancel()
      options.signal.addEventListener('abort', onAbort, {once: true})
      item.cleanupSignal = () => options.signal.removeEventListener('abort', onAbort)
    }
    issued.push(item.label)
    pending.push(item)
    options.onCall?.({label: item.label, cancel: item.cancel})
    pump()
    return promise
  }
  function dispose() {
    for (const waiter of [...waiters]) {
      waiters.delete(waiter)
      clearTimeout(waiter.timer)
    }
    for (const item of pending.splice(0)) {
      if (item.done) continue
      item.done = true
      item.cleanupSignal?.()
      item.reject(cancelledError())
    }
    if (active) {
      const item = active
      active = null
      item.done = true
      if (item.timer) clearTimeout(item.timer)
      item.timer = null
      item.cleanupSignal?.()
      item.reject(cancelledError())
    }
    notify()
  }
  return {
    call,
    waitUntil,
    dispose,
    issued,
    started,
    completed,
    get pendingCount() {
      return pending.length
    },
    get activeLabel() {
      return active?.label ?? null
    },
    get maxActive() {
      return maxActive
    },
    get cancelledPending() {
      return cancelledPending
    },
    get cancelledInFlight() {
      return cancelledInFlight
    }
  }
}

// Substitute boundary for the Rust queue-resolution command plus its lower
// provider: playback_queue_read returns the fixture document; resolve validates
// the ticket/target, acquires one of two global resolution slots, and makes the
// same provider calls as queue_resolution.rs (browse when content is absent,
// then resolve). Cancel rejects the transport call and releases the Rust slot
// promptly; an in-flight provider call keeps its serial-provider slot until its
// fixed latency finishes, while queued provider calls are dropped before start.
function createRustTransport({document, checkpoint, session, provider}) {
  const tickets = new Map()
  const slotQueue = []
  const resolveIssued = []
  const cancelIssued = []
  const transportLog = []
  const ticketLabels = new Map()
  let ticketSeq = 0
  let activeSlots = 0
  let maxResolveSlots = 0
  let maxSlotQueue = 0
  let staleTargets = 0
  let cancelCalls = 0
  let cancelledTickets = 0
  const stats = {
    readCalls: 0,
    resolveCalls: 0,
    targetErrors: []
  }
  const rowFor = entryId => document.entries.find(row => row.queueEntryId === entryId)
  function validateTarget(target) {
    if (!target || typeof target !== 'object') return 'missing target'
    if (target.session !== session) return 'session'
    if (target.queueId !== document.queueId) return 'queueId'
    if (typeof target.prefetch !== 'boolean') return 'prefetch'
    const row = rowFor(target.entryId)
    if (!row) return 'entryId'
    if (row.hidden === true) return 'hidden'
    if (row.bindingVersion !== target.bindingVersion) return 'bindingVersion'
    if (row.track) return 'already_ready'
    return undefined
  }
  function releaseSlot(job) {
    if (!job.slotHeld) return
    job.slotHeld = false
    activeSlots--
    pumpSlots()
  }
  function settleResolve(job, value) {
    if (job.settled) return
    job.settled = true
    tickets.delete(job.ticket)
    job.resolve(value)
  }
  function settleReject(job, error) {
    if (job.settled) return
    job.settled = true
    tickets.delete(job.ticket)
    job.reject(error)
  }
  function callProvider(job, kind, payload) {
    job.providerCall = null
    return provider.call(kind, payload, {
      onCall: callHandle => {
        job.providerCall = callHandle
      }
    })
  }
  async function runJob(job) {
    try {
      const row = rowFor(job.target.entryId)
      let entry = row?.content
      if (!entry) {
        const items = await callProvider(job, 'browse', {ids: [row.sourceEntryId], queueResolution: true})
        if (job.cancelled || job.settled) return
        entry = items?.[0]
      }
      if (!entry) throw staleError('source missing after browse')
      const handle = await callProvider(job, 'resolve', {
        sourceEntryId: row.sourceEntryId,
        purpose: job.target.prefetch ? 'prefetch' : 'play',
        queueResolution: true
      })
      if (job.cancelled || job.settled) return
      if (typeof handle !== 'string') throw new Error('provider resolve must return a track handle')
      releaseSlot(job)
      settleResolve(job, {ref: handle})
    } catch (error) {
      if (job.cancelled || job.settled) return
      releaseSlot(job)
      settleReject(job, error)
    }
  }
  function pumpSlots() {
    while (activeSlots < 2 && slotQueue.length) {
      const job = slotQueue.shift()
      if (job.cancelled || job.settled) continue
      activeSlots++
      job.slotHeld = true
      maxResolveSlots = Math.max(maxResolveSlots, activeSlots)
      void runJob(job)
    }
  }
  function cancelJob(job) {
    if (job.cancelled || job.settled) return
    job.cancelled = true
    cancelledTickets++
    const callHandle = job.providerCall
    job.providerCall = null
    callHandle?.cancel()
    const index = slotQueue.indexOf(job)
    if (index >= 0) slotQueue.splice(index, 1)
    releaseSlot(job)
    pumpSlots()
    settleReject(job, staleError('cancelled ticket'))
  }
  function handleResolveArgs(args) {
    stats.resolveCalls++
    const {ticket, target} = args ?? {}
    if (typeof ticket !== 'string' || !ticket || ticket.length > 80 || tickets.size >= 16 || tickets.has(ticket)) {
      return Promise.reject(staleError())
    }
    const invalid = validateTarget(target)
    if (invalid) {
      staleTargets++
      stats.targetErrors.push({entryId: target?.entryId, reason: invalid})
      return Promise.reject(staleError(`stale target: ${invalid}`))
    }
    return new Promise((resolve, reject) => {
      const ticketLabel = `t${++ticketSeq}`
      ticketLabels.set(ticket, ticketLabel)
      const job = {
        ticket,
        ticketLabel,
        target: {...target},
        cancelled: false,
        settled: false,
        slotHeld: false,
        providerCall: null,
        resolve,
        reject
      }
      tickets.set(ticket, job)
      resolveIssued.push({
        entryId: target.entryId,
        prefetch: target.prefetch,
        ticket: ticketLabel,
        at: now()
      })
      transportLog.push(`resolve:${ticketLabel}:${target.entryId}:prefetch=${target.prefetch}`)
      maxSlotQueue = Math.max(maxSlotQueue, slotQueue.length + 1)
      slotQueue.push(job)
      pumpSlots()
    })
  }
  function handleCancelArgs(args) {
    cancelCalls++
    const ticket = args?.ticket
    const job = tickets.get(ticket)
    const label = ticketLabels.get(ticket) ?? 'unknown'
    cancelIssued.push({ticket: label, at: now()})
    transportLog.push(`cancel:${label}`)
    if (job) cancelJob(job)
    return Promise.resolve(null)
  }
  function transport(command, args) {
    if (command === 'playback_queue_read') {
      stats.readCalls++
      return Promise.resolve({
        session,
        stamp: 'stamp-1',
        document: clone(document),
        checkpoint: clone(checkpoint)
      })
    }
    if (command === 'playback_queue_resolve') return handleResolveArgs(args)
    if (command === 'playback_queue_cancel') return handleCancelArgs(args)
    return Promise.reject(staleError(`unexpected transport command: ${command}`))
  }
  return {
    transport,
    resolveIssued,
    cancelIssued,
    ticketLabels,
    get trace() {
      return [...transportLog]
    },
    get stats() {
      return {...stats, cancelCalls, cancelledTickets, staleTargets}
    },
    get maxResolveSlots() {
      return maxResolveSlots
    },
    get maxSlotQueue() {
      return maxSlotQueue
    },
    get activeSlots() {
      return activeSlots
    }
  }
}

function createFixture(mod, latencyMs, options = {}) {
  const tracksByRef = new Map()
  const provider = createPluginProvider(latencyMs, tracksByRef)
  const auth = new AbortController()
  const ready = new Set(options.ready ?? [])
  const current = options.current
  const document = {
    queueId: 'q',
    revision: 1,
    current,
    sources: {
      s: {
        version: 1,
        origin: {kind: 'plugin', query: {directory: 'songs'}, listRevision: 'v1', orderDigest: 'songs'},
        binding: pluginBinding
      }
    },
    managed: true,
    entries: queueEntries.map(key => ({
      queueEntryId: key,
      sourceEntryId: key,
      sourceId: 's',
      bindingVersion: 0,
      status: ready.has(key) ? 'ready' : 'pending',
      ...(ready.has(key) ? {track: track(key)} : {}),
      ...(contentLoaded.includes(key) ? {content: content(key)} : {})
    }))
  }
  const checkpoint = current ? {current} : {}
  const transport = createRustTransport({document, checkpoint, session: 'session-r25', provider})
  const journal = new mod.QueueJournal(transport.transport)
  const state = {repeatMode: 'off', shuffled: false, playing: Boolean(options.playing), offline: false}
  const played = []
  const playedAt = new Map()
  const errors = []
  const adapterCalls = {details: 0, resolve: 0}
  const trackTimes = new Map()
  const trackWaiters = new Map()
  const recordTracks = next => {
    const at = now()
    for (const row of next.entries) {
      if (!row.track || trackTimes.has(row.queueEntryId)) continue
      trackTimes.set(row.queueEntryId, at)
      const waiters = trackWaiters.get(row.queueEntryId)
      trackWaiters.delete(row.queueEntryId)
      for (const resolve of waiters ?? []) resolve(at)
    }
  }
  const engine = new mod.EntryPlayer({
    read: () => state,
    commit(next, commitOptions) {
      state.occurrences = next
      if (commitOptions.shuffle) state.shuffleState = commitOptions.shuffle
      recordTracks(next)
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
      playedAt.set(t.id, now())
    },
    offline: () => state.offline,
    ahead: () => state.playing,
    resolve: (q, row, ...rest) => journal.resolve(q, row, ...rest)
  })
  const adapter = {
    signal: auth.signal,
    origin: {kind: 'plugin', query: {directory: 'songs'}, listRevision: 'v1', orderDigest: 'songs'},
    binding: pluginBinding,
    matches: origin => origin.kind === 'plugin' && origin.query.directory === 'songs',
    read: ref => {
      const value = tracksByRef.get(ref)
      if (!value) throw new Error('invalid track ref')
      return value
    },
    details(ids, cancel) {
      adapterCalls.details++
      return provider.call('browse', {ids: [...ids], source: 'details'}, {signal: cancel}).then(() => ids.map(id => content(id)))
    },
    resolve(entry, cancel) {
      adapterCalls.resolve++
      return provider.call('resolve', {sourceEntryId: entry.sourceEntryId, purpose: 'adapter'}, {signal: cancel}).then(handle => tracksByRef.get(handle) ?? track(entry.sourceEntryId))
    }
  }
  async function readyFixture() {
    const saved = await journal.read('r25', null)
    if (!saved?.state?.occurrences) throw new Error('QueueJournal.read did not restore the fixture queue')
    engine.install(saved.state.occurrences, 'songs', 's', adapter)
    return saved
  }
  function waitForTrack(id, timeoutMs = 5000) {
    if (trackTimes.has(id)) return Promise.resolve(trackTimes.get(id))
    return new Promise((resolve, reject) => {
      let timer
      const waiter = at => {
        clearTimeout(timer)
        resolve(at)
      }
      const list = trackWaiters.get(id) ?? []
      list.push(waiter)
      trackWaiters.set(id, list)
      timer = setTimeout(() => {
        const remaining = (trackWaiters.get(id) ?? []).filter(item => item !== waiter)
        if (remaining.length) trackWaiters.set(id, remaining)
        else trackWaiters.delete(id)
        reject(new Error(`timeout waiting for track ${id}`))
      }, timeoutMs)
    })
  }
  async function playFirst(id = 'a') {
    const startedAt = now()
    const pending = engine.select(id)
    const ok = await pending
    if (!ok) throw new Error(`select ${id} returned ${ok}`)
    if (played.at(-1) !== id) throw new Error(`played order mismatch: ${played.join(',')}`)
    return {startedAt, at: playedAt.get(id) ?? now()}
  }
  function dispose() {
    engine.reset()
    state.playing = false
    state.occurrences = undefined
    auth.abort()
    journal.suspend()
    provider.dispose()
  }
  return {
    ready: readyFixture,
    document,
    engine,
    state,
    provider,
    transport,
    journal,
    played,
    playedAt,
    errors,
    adapterCalls,
    tracksByRef,
    entries: queueEntries,
    trackTimes,
    waitForTrack,
    playFirst,
    dispose
  }
}

const targetSummary = transport => transport.resolveIssued.map(item => `${item.entryId}:prefetch=${item.prefetch}`)

// 1) Interaction: the visible details request uses the real EntryPlayer.details
// path and competes with background prefetch for the same serial provider.
async function scenarioInteraction(mod) {
  const f = createFixture(mod, LATENCY_MS)
  try {
    await f.ready()
    const first = await f.playFirst('a')
    const firstPlayMs = first.at - first.startedAt
    const t0 = now()
    const detailsRow = f.engine.queue.entries.find(row => row.queueEntryId === 'd')
    await f.engine.details([detailsRow])
    const detailsWaitMs = now() - t0
    const cAt = await f.waitForTrack('c')
    const backgroundCompleteMs = cAt - t0
    const bAt = f.trackTimes.get('b') ?? cAt
    const queue = f.engine.queue
    const order = queue.entries.map(row => row.queueEntryId)
    assert(order.join(',') === f.entries.join(','), `interaction queue order changed: ${order.join(',')}`)
    assert(queue.entries.find(row => row.queueEntryId === 'd')?.content?.title === 'd', 'visible details d missing')
    assert(queue.entries.find(row => row.queueEntryId === 'b')?.track?.id === 'b', 'background b not bound')
    assert(queue.entries.find(row => row.queueEntryId === 'c')?.track?.id === 'c', 'background c not bound')
    assert(f.adapterCalls.resolve === 0, `adapter.resolve used instead of ports.resolve: ${f.adapterCalls.resolve}`)
    assert(f.errors.length === 0, `interaction errors: ${f.errors.map(String).join('; ')}`)
    assert(f.provider.maxActive <= 1, `provider concurrency ${f.provider.maxActive}`)
    assert(f.transport.maxResolveSlots <= 2, `rust resolve slots ${f.transport.maxResolveSlots}`)
    return {
      first_play_ms: firstPlayMs,
      details_wait_ms: detailsWaitMs,
      background_complete_ms: backgroundCompleteMs,
      prefetch_b_ms: bAt - t0,
      prefetch_c_ms: cAt - t0,
      queue_order: order,
      played: [...f.played],
      transport_order: f.transport.trace,
      resolve_targets: targetSummary(f.transport),
      provider_issued: [...f.provider.issued],
      provider_started: [...f.provider.started],
      provider_max_active: f.provider.maxActive,
      rust_max_slots: f.transport.maxResolveSlots,
      failures: f.errors.length
    }
  } finally {
    f.dispose()
    await tick()
  }
}

// 2) Next track: a restorable queue owns a bound current track and no lookahead
// has been initiated yet. Selecting the second track is a foreground resolve
// (prefetch=false); its lookahead then runs as background prefetch.
async function scenarioNext(mod) {
  const f = createFixture(mod, LATENCY_MS, {current: 'a', ready: ['a'], playing: true})
  try {
    await f.ready()
    const t0 = now()
    await f.engine.advance(1, true)
    const nextTrackMs = (f.playedAt.get('b') ?? now()) - t0
    const cAt = await f.waitForTrack('c')
    const dAt = await f.waitForTrack('d')
    const backgroundCompleteMs = Math.max(cAt, dAt) - t0
    const bTarget = f.transport.resolveIssued.find(item => item.entryId === 'b')
    const bTargets = f.transport.resolveIssued.filter(item => item.entryId === 'b')
    const queue = f.engine.queue
    const order = queue.entries.map(row => row.queueEntryId)
    assert(order.join(',') === f.entries.join(','), `next queue order changed: ${order.join(',')}`)
    assert(f.played.join(',') === 'b', `next played order: ${f.played.join(',')}`)
    assert(queue.entries.find(row => row.queueEntryId === 'b')?.track?.id === 'b', 'next b not bound')
    assert(queue.entries.find(row => row.queueEntryId === 'c')?.track?.id === 'c', 'background c not bound')
    assert(queue.entries.find(row => row.queueEntryId === 'd')?.track?.id === 'd', 'background d not bound')
    assert(bTarget, 'foreground resolve target b missing')
    assert(bTargets.length === 1, `foreground b resolve submitted ${bTargets.length} times`)
    assert(bTarget.prefetch === false, `foreground second track prefetch=${bTarget.prefetch}`)
    for (const item of f.transport.resolveIssued) {
      if (item.entryId === 'b') continue
      assert(item.prefetch === true, `background target ${item.entryId} prefetch=${item.prefetch}`)
    }
    assert(f.adapterCalls.resolve === 0, `adapter.resolve used instead of ports.resolve: ${f.adapterCalls.resolve}`)
    assert(f.errors.length === 0, `next errors: ${f.errors.map(String).join('; ')}`)
    assert(f.provider.maxActive <= 1, `provider concurrency ${f.provider.maxActive}`)
    assert(f.transport.maxResolveSlots <= 2, `rust resolve slots ${f.transport.maxResolveSlots}`)
    return {
      next_track_ms: nextTrackMs,
      background_complete_ms: backgroundCompleteMs,
      foreground_prefetch: bTarget.prefetch,
      queue_order: order,
      played: [...f.played],
      transport_order: f.transport.trace,
      resolve_targets: targetSummary(f.transport),
      provider_issued: [...f.provider.issued],
      provider_started: [...f.provider.started],
      provider_max_active: f.provider.maxActive,
      rust_max_slots: f.transport.maxResolveSlots,
      failures: f.errors.length
    }
  } finally {
    f.dispose()
    await tick()
  }
}

// 3) Prefetch: after the first track plays, background lookahead resolves the
// next two rows through the same transport and provider serialization.
async function scenarioPrefetch(mod) {
  const f = createFixture(mod, LATENCY_MS)
  try {
    await f.ready()
    const first = await f.playFirst('a')
    const firstPlayMs = first.at - first.startedAt
    const t0 = first.startedAt
    const bAt = await f.waitForTrack('b')
    const cAt = await f.waitForTrack('c')
    const queue = f.engine.queue
    const order = queue.entries.map(row => row.queueEntryId)
    assert(order.join(',') === f.entries.join(','), `prefetch queue order changed: ${order.join(',')}`)
    assert(queue.entries.find(row => row.queueEntryId === 'b')?.track?.id === 'b', 'prefetch b not bound')
    assert(queue.entries.find(row => row.queueEntryId === 'c')?.track?.id === 'c', 'prefetch c not bound')
    assert(f.transport.resolveIssued.find(item => item.entryId === 'a')?.prefetch === false, 'first play was marked prefetch')
    for (const item of f.transport.resolveIssued) {
      if (item.entryId === 'a') continue
      assert(item.prefetch === true, `prefetch target ${item.entryId} prefetch=${item.prefetch}`)
    }
    assert(f.adapterCalls.resolve === 0, `adapter.resolve used instead of ports.resolve: ${f.adapterCalls.resolve}`)
    assert(f.errors.length === 0, `prefetch errors: ${f.errors.map(String).join('; ')}`)
    assert(f.provider.maxActive <= 1, `provider concurrency ${f.provider.maxActive}`)
    assert(f.transport.maxResolveSlots <= 2, `rust resolve slots ${f.transport.maxResolveSlots}`)
    return {
      first_play_ms: firstPlayMs,
      prefetch_b_ms: bAt - t0,
      prefetch_c_ms: cAt - t0,
      background_complete_ms: cAt - t0,
      queue_order: order,
      played: [...f.played],
      transport_order: f.transport.trace,
      resolve_targets: targetSummary(f.transport),
      provider_issued: [...f.provider.issued],
      provider_started: [...f.provider.started],
      provider_max_active: f.provider.maxActive,
      rust_max_slots: f.transport.maxResolveSlots,
      failures: f.errors.length
    }
  } finally {
    f.dispose()
    await tick()
  }
}

// 4) Cancel: playback leaves playing while the first prefetch is in flight, so
// the status-driven schedule() aborts it. The Rust transport cancels the ticket
// immediately, but the already in-flight provider call keeps the serial slot
// for its remaining fixed latency; no late track may be saved.
async function scenarioCancel(mod) {
  const f = createFixture(mod, LATENCY_MS)
  try {
    await f.ready()
    await f.playFirst('a')
    await f.provider.waitUntil(() => f.provider.activeLabel === 'resolve:b')
    const issuedBeforeCancel = f.transport.resolveIssued.length
    const t0 = now()
    f.state.playing = false
    f.engine.schedule()
    const cancelCallMs = now() - t0
    const activeAfterCancel = f.provider.activeLabel
    const pendingAfterCancel = f.provider.pendingCount
    const statsAfterCancel = f.transport.stats
    const idleAt = await f.provider.waitUntil(() => f.provider.activeLabel === null && f.provider.pendingCount === 0)
    const inFlightFinishMs = idleAt - t0
    await tick()
    const queue = f.engine.queue
    const order = queue.entries.map(row => row.queueEntryId)
    const lateTracks = ['b', 'c'].filter(id => queue.entries.find(row => row.queueEntryId === id)?.track)
    assert(activeAfterCancel === 'resolve:b', `in-flight provider call cancelled instantly: ${activeAfterCancel}`)
    assert(pendingAfterCancel === 0, `cancel left pending provider calls: ${pendingAfterCancel}`)
    assert(statsAfterCancel.cancelledTickets >= 1, `no resolve ticket cancelled: ${statsAfterCancel.cancelledTickets}`)
    assert(lateTracks.length === 0, `late tracks saved after cancel: ${lateTracks.join(',')}`)
    assert(order.join(',') === f.entries.join(','), `cancel queue order changed: ${order.join(',')}`)
    assert(f.adapterCalls.resolve === 0, `adapter.resolve used instead of ports.resolve: ${f.adapterCalls.resolve}`)
    assert(f.errors.length === 0, `cancel errors: ${f.errors.map(String).join('; ')}`)
    assert(f.provider.activeLabel === null && f.provider.pendingCount === 0, 'provider did not settle after cancel')
    return {
      cancel_call_ms: cancelCallMs,
      in_flight_finish_ms: inFlightFinishMs,
      issued_before_cancel: issuedBeforeCancel,
      cancelled_tickets: statsAfterCancel.cancelledTickets,
      transport_cancel_calls: statsAfterCancel.cancelCalls,
      provider_cancelled_in_flight: f.provider.cancelledInFlight,
      provider_cancelled_pending: f.provider.cancelledPending,
      active_after_cancel: activeAfterCancel,
      pending_after_cancel: pendingAfterCancel,
      active_after_settle: f.provider.activeLabel,
      pending_after_settle: f.provider.pendingCount,
      late_tracks: lateTracks,
      queue_order: order,
      played: [...f.played],
      transport_order: f.transport.trace,
      resolve_targets: targetSummary(f.transport),
      provider_issued: [...f.provider.issued],
      provider_started: [...f.provider.started],
      provider_max_active: f.provider.maxActive,
      rust_max_slots: f.transport.maxResolveSlots,
      failures: f.errors.length
    }
  } finally {
    f.dispose()
    await tick()
  }
}

const scenarios = [
  ['interaction', scenarioInteraction],
  ['next', scenarioNext],
  ['prefetch', scenarioPrefetch],
  ['cancel', scenarioCancel]
]

const forward = ['A0', 'B', 'A1']
const reverse = ['A1', 'B', 'A0']
async function measureSample(group, round, direction) {
  const sequence = direction === 'forward' ? forward : reverse
  const mod = group === 'B' ? variants.candidate : variants.baseline
  const sample = {group, round, direction, sequence: [...sequence], scenarios: {}, failures: []}
  for (const [name, run] of scenarios) {
    try {
      sample.scenarios[name] = await run(mod)
    } catch (error) {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      sample.scenarios[name] = null
      sample.failures.push({scenario: name, error: message})
    }
  }
  sample.peakRssKiB = process.resourceUsage().maxRSS
  sample.rssBytes = process.memoryUsage().rss
  return sample
}

for (let i = 0; i < WARMUP_ROUNDS * 2; i++) {
  const direction = i % 2 === 0 ? 'forward' : 'reverse'
  const sequence = direction === 'forward' ? forward : reverse
  for (const group of sequence) await measureSample(group, -1 - i, direction)
}

const samples = []
const totalSamples = ROUNDS_PER_DIRECTION * 6
for (let i = 0; i < ROUNDS_PER_DIRECTION * 2; i++) {
  const direction = i % 2 === 0 ? 'forward' : 'reverse'
  const sequence = direction === 'forward' ? forward : reverse
  for (const group of sequence) {
    const sample = await measureSample(group, i, direction)
    samples.push(sample)
    process.stdout.write(`\r${samples.length}/${totalSamples} samples (failures ${sample.failures.length})`)
  }
}
process.stdout.write('\n')

const metricPaths = [
  ['interaction.first_play_ms', s => s.interaction?.first_play_ms],
  ['interaction.details_wait_ms', s => s.interaction?.details_wait_ms],
  ['interaction.background_complete_ms', s => s.interaction?.background_complete_ms],
  ['interaction.provider_calls', s => s.interaction?.provider_issued.length],
  ['interaction.provider_max_active', s => s.interaction?.provider_max_active],
  ['interaction.rust_max_slots', s => s.interaction?.rust_max_slots],
  ['next.next_track_ms', s => s.next?.next_track_ms],
  ['next.background_complete_ms', s => s.next?.background_complete_ms],
  ['next.foreground_prefetch', s => (s.next ? Number(s.next.foreground_prefetch) : undefined)],
  ['next.provider_calls', s => s.next?.provider_issued.length],
  ['next.rust_max_slots', s => s.next?.rust_max_slots],
  ['prefetch.first_play_ms', s => s.prefetch?.first_play_ms],
  ['prefetch.prefetch_b_ms', s => s.prefetch?.prefetch_b_ms],
  ['prefetch.prefetch_c_ms', s => s.prefetch?.prefetch_c_ms],
  ['prefetch.provider_calls', s => s.prefetch?.provider_issued.length],
  ['prefetch.provider_max_active', s => s.prefetch?.provider_max_active],
  ['prefetch.rust_max_slots', s => s.prefetch?.rust_max_slots],
  ['cancel.cancel_call_ms', s => s.cancel?.cancel_call_ms],
  ['cancel.in_flight_finish_ms', s => s.cancel?.in_flight_finish_ms],
  ['cancel.issued_before_cancel', s => s.cancel?.issued_before_cancel],
  ['cancel.cancelled_tickets', s => s.cancel?.cancelled_tickets],
  ['cancel.provider_cancelled_in_flight', s => s.cancel?.provider_cancelled_in_flight],
  ['cancel.pending_after_cancel', s => s.cancel?.pending_after_cancel],
  ['cancel.late_tracks', s => s.cancel?.late_tracks.length],
  ['peakRssKiB', s => s.peakRssKiB]
]

function stats(values) {
  const sorted = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b)
  if (!sorted.length) return null
  const at = q => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]
  const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length
  return {n: sorted.length, min: sorted[0], p50: at(0.5), p95: at(0.95), max: sorted.at(-1), mean}
}

const groups = ['A0', 'B', 'A1']
const summary = {}
for (const group of groups) {
  const groupSamples = samples.filter(sample => sample.group === group)
  const metrics = {}
  for (const [name, pick] of metricPaths) metrics[name] = stats(groupSamples.map(sample => pick(sample.scenarios)))
  summary[group] = {
    samples: groupSamples.length,
    directions: {
      forward: groupSamples.filter(sample => sample.direction === 'forward').length,
      reverse: groupSamples.filter(sample => sample.direction === 'reverse').length
    },
    failures: groupSamples.reduce((sum, sample) => sum + sample.failures.length, 0),
    failure_details: groupSamples.flatMap(sample => sample.failures.map(failure => ({round: sample.round, direction: sample.direction, ...failure}))),
    metrics
  }
}

const baselineCommit = git(['rev-parse', BASELINE_REF]).trim()
const headCommit = git(['rev-parse', 'HEAD']).trim()
const environment = {
  platform: platform(),
  arch: arch(),
  release: release(),
  node: process.version,
  cpu: cpus()[0]?.model ?? 'unknown',
  cpuCount: cpus().length,
  measurement: 'performance.now() milliseconds; RSS is process.resourceUsage().maxRSS KiB (process-wide high-water mark)'
}
const output = {
  title: 'R25 prefetch business experiment: EntryPlayer -> QueueJournal -> playback_queue_resolve/cancel',
  generatedAt: new Date().toISOString(),
  experiment: {
    script: path.relative(repoRoot, path.join(scriptDir, 'r25-prefetch-bench.mjs')).split(path.sep).join('/'),
    baselineRef: BASELINE_REF,
    baselineCommit,
    headCommit,
    baselineEntryPlayerSha256: sha(baselinePlayer),
    baselineQueueScheduleSha256: sha(baselineSchedule),
    baselineQueueJournalSha256: sha(baselineJournal),
    candidateEntryPlayerSha256: sha(candidatePlayer),
    candidateQueueScheduleSha256: sha(candidateSchedule),
    candidateQueueJournalSha256: sha(candidateJournal),
    fixedInput: {
      queue: queueEntries,
      contentLoaded,
      current: 'a',
      source: {id: 's', plugin: pluginBinding.plugin, digest: pluginBinding.digest, directory: 'songs'},
      providerLatencyMs: LATENCY_MS,
      scenarios: ['interaction: visible EntryPlayer.details during background prefetch', 'next: foreground selection of second track with prefetch=false, then background prefetch', 'prefetch: background lookahead of next two rows after first play', 'cancel: pause-driven schedule() cancels in-flight prefetch']
    },
    roundsPerDirection: ROUNDS_PER_DIRECTION,
    warmupRounds: WARMUP_ROUNDS,
    alternating: 'forward A0/B/A1 and reverse A1/B/A0 alternate each round; A0/A1 load the 48ea9d47 baseline TS files and B loads the worktree TS files',
    sampleCount: samples.length,
    substitutions: [
      'Only the external plugin provider and Rust queue-resolution command layer are simulated; no real IPC, QuickJS, WebView, network, device or serde/rank step is exercised.',
      'Every sample runs the real bundled EntryPlayer -> QueueJournal.read/resolve -> transport playback_queue_resolve/cancel path. Visible content uses only real EntryPlayer.details.',
      'Provider substitute: one FIFO serial provider per plugin runtime with fixed latency per call; provider calls from details and queue resolution share it, so provider_max_active never exceeds 1.',
      'Rust substitute: playback_queue_read returns the fixture document; playback_queue_resolve validates session/queue/entry/version and runs under two global resolution slots; missing content first calls provider browse, then provider resolve. playback_queue_cancel rejects and releases the Rust slot promptly, queued provider calls are dropped before start, and an in-flight provider call keeps its serial slot until the fixed latency finishes (no instant in-flight cancellation).',
      'Peak RSS is the process-wide high-water mark shared across all samples, not a per-group exclusive measurement.'
    ]
  },
  environment,
  summary,
  rawSamples: samples
}
mkdirSync(path.dirname(outFile), {recursive: true})
writeFileSync(outFile, JSON.stringify(output, null, 2))
const totalFailures = groups.reduce((sum, group) => sum + summary[group].failures, 0)
if (totalFailures) process.exitCode = 1
console.log(
  JSON.stringify(
    {
      outFile,
      latencyMs: LATENCY_MS,
      samples: samples.length,
      failures: totalFailures,
      groups: Object.fromEntries(
        groups.map(group => [
          group,
          {
            samples: summary[group].samples,
            failures: summary[group].failures,
            interaction: {
              details_wait_ms: summary[group].metrics['interaction.details_wait_ms'],
              background_complete_ms: summary[group].metrics['interaction.background_complete_ms']
            },
            next: {
              next_track_ms: summary[group].metrics['next.next_track_ms'],
              foreground_prefetch: summary[group].metrics['next.foreground_prefetch']
            },
            prefetch: {
              prefetch_b_ms: summary[group].metrics['prefetch.prefetch_b_ms'],
              prefetch_c_ms: summary[group].metrics['prefetch.prefetch_c_ms']
            },
            cancel: {
              cancel_call_ms: summary[group].metrics['cancel.cancel_call_ms'],
              in_flight_finish_ms: summary[group].metrics['cancel.in_flight_finish_ms'],
              cancelled_tickets: summary[group].metrics['cancel.cancelled_tickets'],
              late_tracks: summary[group].metrics['cancel.late_tracks']
            }
          }
        ])
      )
    },
    null,
    2
  )
)
