import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'

const output = await build({
  entryPoints: ['src/services/backgroundSync.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  plugins: [
    {
      name: 'statistics-boundaries',
      setup(builder) {
        builder.onResolve({filter: /^\.\/platform$/}, () => ({path: 'platform', namespace: 'sync-platform'}))
        builder.onLoad({filter: /.*/, namespace: 'sync-platform'}, () => ({contents: 'export const isIOS = globalThis.iosSyncFixture === true'}))
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'invoke', namespace: 'fixture'}))
        builder.onResolve({filter: /accountScope$/}, () => ({path: 'account', namespace: 'fixture'}))
        builder.onResolve({filter: /playlistImport$/}, () => ({path: 'import-job', namespace: 'fixture'}))
        builder.onLoad({filter: /.*/, namespace: 'fixture'}, ({path}) => ({
          contents: path === 'invoke' ? 'export const invoke=(...args)=>globalThis.statisticsSyncTest.invoke(...args)' : path === 'import-job' ? 'export const usePlaylistImport={getState:()=>({job:globalThis.statisticsSyncTest.job})}' : 'export const accountEpoch=()=>globalThis.statisticsSyncTest.epoch'
        }))
      }
    }
  ]
})
const flush = () => new Promise(setImmediate)
if (!globalThis.CustomEvent)
  globalThis.CustomEvent = class extends Event {
    constructor(type, init) {
      super(type)
      this.detail = init?.detail
    }
  }
function setup(t, invoke = async () => ({statistics: false})) {
  let now = 0
  let nextTimerId = 1
  const timers = new Map()
  const fixture = {
    epoch: 0,
    calls: [],
    invalidations: [],
    library: [],
    intervalCalls: 0,
    scheduledDelays: [],
    get pendingTimers() {
      return timers.size
    },
    advance(ms) {
      const target = now + ms
      while (true) {
        let nextId = null
        let nextAt = Infinity
        for (const [id, entry] of timers.entries()) {
          if (entry.at <= target && entry.at < nextAt) {
            nextAt = entry.at
            nextId = id
          }
        }
        if (nextId === null) break
        const entry = timers.get(nextId)
        timers.delete(nextId)
        now = entry.at
        entry.fn()
      }
      now = target
    }
  }
  fixture.invoke = (...args) => {
    fixture.calls.push(args)
    return invoke(...args)
  }
  globalThis.statisticsSyncTest = fixture
  globalThis.window = Object.assign(new EventTarget(), {
    setInterval() {
      fixture.intervalCalls++
      throw new Error('backgroundSync must not register a setInterval polling loop')
    },
    clearInterval() {},
    setTimeout(fn, delay = 0) {
      const id = nextTimerId++
      fixture.scheduledDelays.push(delay)
      timers.set(id, {fn, at: now + delay})
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    }
  })
  globalThis.document = Object.assign(new EventTarget(), {hidden: false})
  const module = {exports: {}}
  new Function('require', 'module', 'exports', output.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  fixture.stop = module.exports.startBackgroundSync({invalidateQueries: async args => fixture.invalidations.push(args)}, async outcome => fixture.library.push(outcome))
  t.after(fixture.stop)
  return fixture
}
test('event-driven bridge never uses setInterval and wakes only on real events or nextDueMs', async t => {
  const f = setup(t, async (_cmd, args) => ({
    statistics: false,
    nextDueMs: args.hint === 'configured' ? 180_000 : null
  }))
  await flush()
  assert.equal(f.intervalCalls, 0)
  assert.deepEqual(f.calls, [['sync_background', {hint: 'configured', bulkImport: false}]])
  assert.deepEqual(f.scheduledDelays, [180_000])
  // Sitting idle for 60 seconds fires ZERO sync_background IPC calls.
  f.advance(60_000)
  await flush()
  assert.equal(f.calls.length, 1, '0 IPC calls during 60 seconds of idle time')
  // Advancing to the exact nextDueMs deadline fires one single-shot tick.
  f.advance(120_000)
  await flush()
  assert.deepEqual(
    f.calls.map(c => c[1].hint),
    ['configured', 'tick']
  )
  assert.equal(f.pendingTimers, 0, 'no timer scheduled when Rust returns nextDueMs: null')
  window.dispatchEvent(new Event('bilimusic-data-changed'))
  await flush()
  window.dispatchEvent(new Event('bilimusic-statistics-sync-requested'))
  await flush()
  assert.deepEqual(
    f.calls.map(c => c[1].hint),
    ['configured', 'tick', 'data', 'statistics']
  )
  assert.equal(f.invalidations.length, 0, 'an admission-only wake does not refetch UI data')
})
test('unconfigured idle session schedules zero timers and zero IPC calls over 60 seconds', async t => {
  const f = setup(t, async () => ({statistics: false}))
  await flush()
  assert.equal(f.calls.length, 1)
  assert.equal(f.pendingTimers, 0)
  f.advance(60_000)
  await flush()
  assert.equal(f.calls.length, 1)
})
test('single-flight coalesces concurrent triggers within the same account epoch', async t => {
  const pending = []
  const f = setup(
    t,
    () =>
      new Promise(resolve => {
        pending.push(resolve)
      })
  )
  assert.equal(f.calls.length, 1)
  // Multiple concurrent events while configured is in flight must NOT overlap IPC calls.
  window.dispatchEvent(new Event('online'))
  document.dispatchEvent(new Event('visibilitychange'))
  window.dispatchEvent(new Event('bilimusic-statistics-sync-requested'))
  window.dispatchEvent(new Event('bilimusic-data-changed'))
  window.dispatchEvent(new Event('bilimusic-data-changed'))
  await flush()
  assert.equal(f.calls.length, 1, 'only 1 in-flight sync_background call at a time')
  // Settling the first call runs at most one coalesced highest-priority follow-up ('data').
  pending.shift()({statistics: false, nextDueMs: 180_000})
  await flush()
  assert.deepEqual(
    f.calls.map(c => c[1].hint),
    ['configured', 'data']
  )
  pending.shift()({statistics: false, nextDueMs: 10_000})
  await flush()
  assert.equal(f.calls.length, 2)
  assert.equal(f.scheduledDelays.at(-1), 10_000)
})
test('switching accounts suppresses old results and follows up for the new account', async t => {
  let release
  const f = setup(
    t,
    () =>
      new Promise(resolve => {
        release = resolve
      })
  )
  const finishOld = release
  f.epoch++
  window.dispatchEvent(new Event('bilimusic-account-changing'))
  window.dispatchEvent(new Event('bilimusic-data-changed'))
  await flush()
  assert.equal(f.calls.length, 1)
  window.dispatchEvent(new Event('bilimusic-account-changed'))
  const finishNew = release
  finishOld({statistics: true, library: {changed: true, conflicts: []}})
  await flush()
  assert.equal(f.invalidations.length, 0)
  assert.equal(f.library.length, 0)
  finishNew({statistics: true})
  await flush()
  assert.equal(f.invalidations.length, 1)
})
test('hidden and stopped views cancel timers and never start work; resume and network recovery report hints', async t => {
  const f = setup(t, async () => ({statistics: false, nextDueMs: 15_000}))
  await flush()
  assert.equal(f.pendingTimers, 1)
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(f.pendingTimers, 0, 'hiding the view clears any pending wake timer')
  window.dispatchEvent(new Event('online'))
  f.advance(60_000)
  await flush()
  assert.equal(f.calls.length, 1)
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  await flush()
  window.dispatchEvent(new Event('online'))
  await flush()
  assert.deepEqual(
    f.calls.map(c => c[1].hint),
    ['configured', 'foreground', 'online']
  )
  f.stop()
  assert.equal(f.pendingTimers, 0, 'stopping clears any pending wake timer')
  window.dispatchEvent(new Event('online'))
  f.advance(60_000)
  await flush()
  assert.equal(f.calls.length, 3)
})
test('library and statistics outcomes refresh independently', async t => {
  const f = setup(t, async () => ({library: {changed: true, conflicts: []}, statisticsError: 'offline'}))
  await flush()
  assert.equal(f.library.length, 1)
  assert.deepEqual(f.invalidations, [{queryKey: ['listening-statistics', {accountSession: 0}]}, {queryKey: ['sync-status', {accountSession: 0}]}])
})
test('IPC failures do not produce a frontend retry loop', async t => {
  const f = setup(t, async () => {
    throw new Error('offline')
  })
  await flush()
  assert.equal(f.calls.length, 1)
  assert.equal(f.invalidations.length, 0)
  assert.equal(f.pendingTimers, 0)
  f.advance(60_000)
  await flush()
  assert.equal(f.calls.length, 1, 'IPC failure schedules no automatic timer retry')
  window.dispatchEvent(new Event('online'))
  await flush()
  assert.equal(f.calls.length, 2)
})
test('bulk import hints coalesce library work until matching and saving finish', async t => {
  const f = setup(t)
  await flush()
  for (const state of ['matching', 'saving', 'waiting']) {
    f.job = {state}
    window.dispatchEvent(new Event('bilimusic-data-changed'))
    await flush()
    assert.equal(f.calls.at(-1)[1].bulkImport, true)
  }
  for (const state of ['paused', 'done']) {
    f.job = {state}
    window.dispatchEvent(new Event('bilimusic-data-changed'))
    await flush()
    assert.equal(f.calls.at(-1)[1].bulkImport, false)
  }
})

test('a restored iOS document only sends foreground, stale startup cannot retry authentication', async t => {
  t.after(() => {
    delete globalThis.iosSyncFixture
    delete globalThis.__BM_FIRST_DOCUMENT__
    delete globalThis.__BM_DOCUMENT__
  })
  globalThis.iosSyncFixture = true
  globalThis.__BM_FIRST_DOCUMENT__ = 'initial'
  globalThis.__BM_DOCUMENT__ = 'replacement'
  const reconnect = setup(t)
  await flush()
  assert.deepEqual(reconnect.calls, [['sync_background', {hint: 'foreground', bulkImport: false}]])
  reconnect.stop()
  const switched = setup(t)
  switched.epoch++
  await flush()
  assert.deepEqual(switched.calls, [])
})

test('a restored Rust document only sends foreground, stale startup cannot retry authentication', async t => {
  t.after(() => {
    delete globalThis.__BM_DESKTOP_OUTPUT__
    delete globalThis.__BM_FIRST_DOCUMENT__
    delete globalThis.__BM_DOCUMENT__
  })
  globalThis.__BM_DESKTOP_OUTPUT__ = true
  globalThis.__BM_FIRST_DOCUMENT__ = 'initial'
  globalThis.__BM_DOCUMENT__ = 'replacement'
  const reconnect = setup(t)
  await flush()
  assert.deepEqual(reconnect.calls, [['sync_background', {hint: 'foreground', bulkImport: false}]])
  reconnect.stop()
  const switched = setup(t)
  switched.epoch++
  await flush()
  assert.deepEqual(switched.calls, [])
})
