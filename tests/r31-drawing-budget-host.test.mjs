import '../scripts/test-guard.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import {createRequire} from 'node:module'
import {build} from 'esbuild'
import {JSDOM} from 'jsdom'

const MIB = 1024 * 1024
const DESKTOP_LIMIT = 64 * MIB
const PHONE_LIMIT = 32 * MIB

const observed = {invoke: [], hostEnabled: false}
globalThis.__r31BudgetHost = observed

const bundle = await build({
  stdin: {
    contents: `
      export * from './src/features/visual/drawing'
      export * from './src/shared/memoryBudget'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent',
  plugins: [
    {
      name: 'r31-budget-host-tauri',
      setup(builder) {
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'core', namespace: 'r31budget'}))
        builder.onLoad({filter: /.*/, namespace: 'r31budget'}, () => ({
          contents: `
            export const isTauri = () => globalThis.__r31BudgetHost.hostEnabled
            export const invoke = async (command, args) => {
              globalThis.__r31BudgetHost.invoke.push({command, args})
              return globalThis.__r31BudgetHost.dispatch(args)
            }
          `,
          loader: 'js'
        }))
        builder.onResolve({filter: /^\.\/drawing(Canvas|Pixi|Three)$/}, args => ({path: args.path, namespace: 'r31budgetrenderer'}))
        builder.onLoad({filter: /.*/, namespace: 'r31budgetrenderer'}, () => ({
          contents: `
            export const createCanvasDrawingRenderer = async () => { throw new Error('canvas stub') }
            export const createPixiDrawingRenderer = async () => { throw new Error('pixi stub') }
            export const createThreeDrawingRenderer = async () => { throw new Error('three stub') }
          `,
          loader: 'js'
        }))
      }
    }
  ]
})

const api = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
})()

const tick = () => new Promise(resolve => setImmediate(resolve))
async function settle(rounds = 8) {
  for (let index = 0; index < rounds; index++) await tick()
}

function deferred() {
  let finish
  const promise = new Promise(resolve => {
    finish = resolve
  })
  return {promise, resolve: finish}
}

function createFakeHost(limitBytes) {
  const state = {limitBytes, totalBytes: 0, peakBytes: 0, windows: new Map(), retired: new Set(), calls: []}
  const reply = (sequence, grantedBytes, applied, stale, revoked) => ({
    sequence,
    grantedBytes,
    limitBytes: state.limitBytes,
    totalBytes: state.totalBytes,
    peakBytes: state.peakBytes,
    applied,
    stale,
    revoked
  })
  const retire = label => {
    const entry = state.windows.get(label)
    if (!entry) return
    state.windows.delete(label)
    state.totalBytes = Math.max(0, state.totalBytes - entry.bytes)
    state.retired.add(entry.session)
  }
  const apply = (label, request) => {
    const {session, sequence, bytes} = request
    state.calls.push({label, ...request})
    if (state.retired.has(session)) return reply(0, 0, false, false, true)
    if (state.windows.has(label) && state.windows.get(label).session !== session) retire(label)
    const existing = state.windows.get(label)
    if (existing) {
      if (sequence < existing.sequence) return reply(existing.sequence, existing.bytes, false, true, false)
      if (sequence === existing.sequence) {
        const applied = existing.bytes === bytes
        return reply(existing.sequence, existing.bytes, applied, !applied, false)
      }
    }
    const previous = existing ? existing.bytes : 0
    const other = Math.max(0, state.totalBytes - previous)
    let next = previous
    let applied = false
    if (bytes === 0) {
      next = 0
      applied = true
    } else if (bytes <= state.limitBytes && bytes <= state.limitBytes - other) {
      next = bytes
      applied = true
    }
    state.totalBytes = other + next
    state.peakBytes = Math.max(state.peakBytes, state.totalBytes)
    state.windows.set(label, {session, sequence, bytes: next, requestedBytes: bytes})
    return reply(sequence, next, applied, false, false)
  }
  const transportFor = (label, around) => async request => {
    const result = apply(label, request)
    return around ? around(result, request) : result
  }
  return {state, apply, transportFor, retire}
}

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {url: 'http://localhost'})
  return dom.window.document.querySelector('#root')
}

function minimalDrawing(backend = 'pixi') {
  return {backend, layers: []}
}

function fakeRendererFactory(log) {
  return async (backend, options) => {
    log.renders = 0
    const canvas = options.canvas
    canvas.width = options.width
    canvas.height = options.height
    return {
      backend,
      resize(next) {
        canvas.width = next.width
        canvas.height = next.height
        log.resizes.push({backend, width: next.width, height: next.height, qualityLevel: next.qualityLevel})
      },
      render() {
        log.renders++
      },
      dispose() {
        log.disposed++
      },
      options
    }
  }
}

function makeStage({root, ledger, width, height, dpr, log, onFallback = () => {}}) {
  const drawingOptions = {
    root,
    drawing: minimalDrawing(),
    paths: new Map(),
    device: 'desktop',
    platform: 'macos',
    width,
    height,
    dpr,
    ...(ledger ? {ledger} : {}),
    probeGpu: () => true,
    loadRenderer: fakeRendererFactory(log),
    onFallback
  }
  const stage = new api.DrawingStageSession(drawingOptions)
  return {stage, drawingOptions}
}

const frame = {timeMs: 0, positionMs: 0, playing: false, progress: 0, audio: null}

test('desktop host ledger keeps the full 64 MiB local budget instead of truncating to 32 MiB', async () => {
  const root = setupDom()
  const log = {resizes: [], renders: 0, disposed: 0}
  const host = createFakeHost(DESKTOP_LIMIT)
  observed.hostEnabled = true
  observed.invoke.length = 0
  observed.dispatch = args => host.apply('main', args)
  try {
    const ledger = api.getSharedDrawingBudgetLedger(DESKTOP_LIMIT)
    assert.equal(ledger.budgetBytes, DESKTOP_LIMIT)
    assert.equal(ledger.hosted, true)
    const {stage} = makeStage({root, ledger, width: 1920, height: 1080, dpr: 2, log})
    await stage.start()
    assert.equal(stage.stats().activeBackend, 'pixi')
    assert.equal(stage.stats().quality.level, 0)
    assert.equal(stage.stats().ledger.host.limit, DESKTOP_LIMIT)
    assert.equal(stage.stats().ledger.host.granted, stage.stats().ledger.total)
    assert.ok(stage.stats().ledger.total > PHONE_LIMIT)
    assert.ok(stage.stats().ledger.host.total <= DESKTOP_LIMIT)
    assert.equal(observed.invoke.length, 1)
    assert.equal(observed.invoke[0].command, 'drawing_budget_lease')
    assert.equal(observed.invoke[0].args.sequence, 1)
    for (let index = 0; index < 12; index++) stage.render(frame)
    assert.equal(observed.invoke.length, 1, 'rendering frames at the same size must not call the host')
    assert.equal(log.renders, 12)

    stage.suspend()
    await settle()
    assert.equal(host.state.totalBytes, 0)
    assert.equal(stage.stats().ledger.total, 0)
    stage.resume()
    await settle()
    assert.equal(stage.stats().activeBackend, 'pixi')
    assert.ok(host.state.totalBytes > PHONE_LIMIT)
    stage.destroy()
    await settle()
    assert.equal(host.state.totalBytes, 0)
    assert.equal(stage.stats().ledger.total, 0)
  } finally {
    observed.hostEnabled = false
  }
})

test('resize adjusts the host lease once and denied host adjustments degrade quality', async () => {
  const root = setupDom()
  const log = {resizes: [], renders: 0, disposed: 0}
  const host = createFakeHost(DESKTOP_LIMIT)
  const ledger = new api.DrawingBudgetLedger(DESKTOP_LIMIT, {host: host.transportFor('main')})
  const {stage, drawingOptions} = makeStage({root, ledger, width: 640, height: 360, dpr: 1, log})
  await stage.start()
  const initialCalls = host.state.calls.length
  assert.equal(stage.stats().activeBackend, 'pixi')

  drawingOptions.width = 4096
  drawingOptions.height = 2160
  drawingOptions.dpr = 2
  stage.render(frame)
  stage.render(frame)
  stage.render(frame)
  await settle()
  assert.equal(host.state.calls.length, initialCalls + 1, 'one size change sends one host adjustment')
  assert.ok(stage.stats().ledger.host.total <= DESKTOP_LIMIT)
  assert.ok(stage.stats().ledger.host.peak <= DESKTOP_LIMIT)
  assert.ok(stage.stats().quality.level >= 1, 'an over-budget buffer lowers quality before rendering')
  assert.ok(log.resizes.at(-1).qualityLevel >= 1)
  stage.destroy()
  await settle()
  assert.equal(host.state.totalBytes, 0)
})

test('main and independent windows share 64 MiB on desktop, reclaim on close and keep the peak', async () => {
  const host = createFakeHost(DESKTOP_LIMIT)
  const root = setupDom()
  const mainLog = {resizes: [], renders: 0, disposed: 0}
  const childLog = {resizes: [], renders: 0, disposed: 0}
  const mainLedger = new api.DrawingBudgetLedger(DESKTOP_LIMIT, {host: host.transportFor('main')})
  const childLedger = new api.DrawingBudgetLedger(DESKTOP_LIMIT, {host: host.transportFor('plugin-page-r32')})
  const main = makeStage({root, ledger: mainLedger, width: 1920, height: 1080, dpr: 2, log: mainLog}).stage
  const child = makeStage({root, ledger: childLedger, width: 1920, height: 1080, dpr: 2, log: childLog}).stage

  await main.start()
  assert.equal(main.stats().quality.level, 0)
  const mainBytes = mainLedger.total()
  assert.ok(mainBytes > PHONE_LIMIT)
  assert.equal(host.state.totalBytes, mainBytes)

  await child.start()
  await settle()
  assert.equal(child.stats().activeBackend, 'pixi')
  assert.ok(child.stats().quality.level >= 1, 'the second window degrades instead of exceeding the shared ceiling')
  assert.ok(host.state.totalBytes <= DESKTOP_LIMIT)
  assert.equal(host.state.totalBytes, mainLedger.total() + childLedger.total())
  assert.ok(host.state.peakBytes <= DESKTOP_LIMIT)
  assert.equal(child.stats().ledger.host.peak, host.state.peakBytes)
  assert.equal(child.stats().ledger.host.total, host.state.totalBytes)

  main.destroy()
  await settle()
  assert.equal(host.state.totalBytes, childLedger.total())
  assert.ok(host.state.totalBytes > 0)
  assert.ok(host.state.peakBytes <= DESKTOP_LIMIT)

  child.destroy()
  await settle()
  assert.equal(host.state.totalBytes, 0)
  assert.equal(mainLedger.total(), 0)
  assert.equal(childLedger.total(), 0)
  assert.ok(host.state.peakBytes > PHONE_LIMIT)
})

test('phone budget enforces 32 MiB and deletes an over-budget independent window after degradation', async () => {
  const host = createFakeHost(PHONE_LIMIT)
  const root = setupDom()
  const firstLog = {resizes: [], renders: 0, disposed: 0}
  const secondLog = {resizes: [], renders: 0, disposed: 0}
  let secondFallback = ''
  const firstLedger = new api.DrawingBudgetLedger(PHONE_LIMIT, {host: host.transportFor('main')})
  const secondLedger = new api.DrawingBudgetLedger(PHONE_LIMIT, {host: host.transportFor('plugin-page-phone')})
  const first = makeStage({root, ledger: firstLedger, width: 1920, height: 1080, dpr: 2, log: firstLog}).stage
  const second = makeStage({
    root,
    ledger: secondLedger,
    width: 1920,
    height: 1080,
    dpr: 2,
    log: secondLog,
    onFallback: reason => {
      secondFallback = reason
    }
  }).stage

  await first.start()
  await settle()
  assert.equal(first.stats().activeBackend, 'pixi')
  assert.ok(first.stats().quality.level >= 1)
  assert.equal(first.stats().ledger.host.limit, PHONE_LIMIT)
  assert.ok(host.state.totalBytes <= PHONE_LIMIT)
  const firstBytes = firstLedger.total()
  assert.ok(firstBytes > 0)
  assert.ok(firstBytes <= PHONE_LIMIT)

  await second.start()
  await settle()
  assert.equal(second.stats().activeBackend, undefined)
  assert.equal(secondFallback, 'drawing_unavailable')
  assert.equal(secondLedger.total(), 0)
  assert.equal(host.state.totalBytes, firstBytes)
  assert.ok(host.state.totalBytes <= PHONE_LIMIT)
  assert.ok(host.state.peakBytes <= PHONE_LIMIT)

  first.destroy()
  await settle()
  assert.equal(host.state.totalBytes, 0)
  assert.ok(host.state.peakBytes > 0 && host.state.peakBytes <= PHONE_LIMIT)
  second.destroy()
})

test('late responses after destroy and out-of-order or revoked replies never leak or revive leases', async () => {
  const root = setupDom()
  const host = createFakeHost(DESKTOP_LIMIT)
  let releaseGate
  const gate = new Promise(resolve => {
    releaseGate = resolve
  })
  let gated = false
  const gatedTransport = async request => {
    const reply = host.apply('window-late', request)
    if (!gated && request.bytes > 0) {
      gated = true
      await gate
    }
    return reply
  }
  const ledger = new api.DrawingBudgetLedger(DESKTOP_LIMIT, {host: gatedTransport})
  const log = {resizes: [], renders: 0, disposed: 0}
  const stage = makeStage({root, ledger, width: 1920, height: 1080, dpr: 2, log}).stage
  const starting = stage.start()
  await tick()
  assert.ok(host.state.totalBytes > 0, 'host accepted the request before the response returned')
  stage.destroy()
  releaseGate()
  await starting.catch(() => {})
  await settle()
  assert.equal(host.state.totalBytes, 0)
  assert.equal(ledger.total(), 0)
  assert.equal(ledger.stats().owners, 0)

  const staleHost = createFakeHost(DESKTOP_LIMIT)
  const staleLedger = new api.DrawingBudgetLedger(DESKTOP_LIMIT, {
    host: staleHost.transportFor('window-stale', (reply, request) => {
      if (request.sequence === 1) return {...reply, sequence: 0}
      return reply
    })
  })
  assert.equal(await staleLedger.reserveHosted('a', 4 * MIB), false)
  assert.equal(staleLedger.total(), 0)
  assert.equal(await staleLedger.reserveHosted('a', 4 * MIB), true)
  assert.equal(staleLedger.total(), 4 * MIB)
  staleLedger.release('a')
  staleLedger.release('a')
  await settle()
  assert.equal(staleLedger.total(), 0)
  assert.equal(staleHost.state.totalBytes, 0)
  assert.equal(staleLedger.stats().host.granted, 0)

  const revokedLedger = new api.DrawingBudgetLedger(DESKTOP_LIMIT, {
    host: async () => ({
      sequence: 1,
      grantedBytes: 0,
      limitBytes: DESKTOP_LIMIT,
      totalBytes: 0,
      peakBytes: 0,
      applied: false,
      stale: false,
      revoked: true
    })
  })
  assert.equal(await revokedLedger.reserveHosted('a', MIB), false)
  assert.equal(revokedLedger.total(), 0)
  assert.equal(revokedLedger.stats().host.granted, 0)
})

test('shared default transport unifies mixed 64 MiB and 32 MiB ledgers in one WebView without eviction', async () => {
  const host = createFakeHost(DESKTOP_LIMIT)
  observed.hostEnabled = true
  observed.invoke.length = 0
  observed.dispatch = args => host.apply('main', args)
  try {
    const high = api.getSharedDrawingBudgetLedger(DESKTOP_LIMIT)
    const low = api.getSharedDrawingBudgetLedger(PHONE_LIMIT)
    assert.notEqual(high, low)
    assert.equal(high.budgetBytes, DESKTOP_LIMIT)
    assert.equal(low.budgetBytes, PHONE_LIMIT)

    assert.equal(await high.reserveHosted('high-a', 40 * MIB), true)
    assert.equal(high.total(), 40 * MIB)
    assert.equal(await low.reserveHosted('low-a', 16 * MIB), true)
    assert.equal(low.total(), 16 * MIB)
    assert.ok(high.total() > PHONE_LIMIT)
    assert.equal(host.state.totalBytes, 56 * MIB)
    assert.equal(host.state.windows.get('main').session, observed.invoke[0].args.session)
    assert.equal(new Set(observed.invoke.map(call => call.args.session)).size, 1, 'both caps must share one host session')
    const sequences = observed.invoke.map(call => call.args.sequence)
    for (let index = 1; index < sequences.length; index++) assert.ok(sequences[index] > sequences[index - 1])
    assert.equal(host.state.retired.size, 0)

    const beforeOverCap = observed.invoke.length
    assert.equal(await low.reserveHosted('low-b', 20 * MIB), false, 'the lower 32 MiB cap still applies on its own')
    assert.equal(observed.invoke.length, beforeOverCap, 'a local cap rejection must not call the host')
    assert.equal(low.total(), 16 * MIB)
    assert.equal(host.state.totalBytes, 56 * MIB)
    assert.equal(high.stats().host.total, host.state.totalBytes)
    assert.equal(low.stats().host.total, host.state.totalBytes)
    assert.equal(low.stats().host.limit, DESKTOP_LIMIT)
    assert.equal(low.budgetBytes, PHONE_LIMIT)

    high.release('high-a')
    low.release('low-a')
    await settle()
    assert.equal(high.total(), 0)
    assert.equal(low.total(), 0)
    assert.equal(host.state.totalBytes, 0)
    assert.equal(host.state.retired.size, 0)
  } finally {
    observed.hostEnabled = false
  }
})

test('mixed budget ledgers aggregate concurrent reservations and releases through one serialized host sequence', async () => {
  const host = createFakeHost(DESKTOP_LIMIT)
  const transport = host.transportFor('main')
  const high = new api.DrawingBudgetLedger(DESKTOP_LIMIT, {host: transport})
  const low = new api.DrawingBudgetLedger(PHONE_LIMIT, {host: transport})

  const [highReserved, lowReserved] = await Promise.all([high.reserveHosted('high-a', 40 * MIB), low.reserveHosted('low-a', 24 * MIB)])
  assert.equal(highReserved, true)
  assert.equal(lowReserved, true)
  assert.equal(high.total(), 40 * MIB)
  assert.equal(low.total(), 24 * MIB)
  assert.equal(host.state.totalBytes, DESKTOP_LIMIT)
  assert.equal(host.state.retired.size, 0)
  const positiveCalls = host.state.calls.filter(call => call.bytes > 0)
  assert.deepEqual(
    positiveCalls.map(call => call.bytes),
    [40 * MIB, 64 * MIB]
  )
  assert.equal(new Set(host.state.calls.map(call => call.session)).size, 1)
  const sequences = host.state.calls.map(call => call.sequence)
  for (let index = 1; index < sequences.length; index++) assert.ok(sequences[index] > sequences[index - 1])

  high.release('high-a')
  low.release('low-a')
  await settle()
  assert.equal(host.state.totalBytes, 0)
  assert.equal(high.total(), 0)
  assert.equal(low.total(), 0)
})

test('release during another ledger request converges the shared host lease without undercounting', async () => {
  const host = createFakeHost(DESKTOP_LIMIT)
  const gate = deferred()
  let gateArmed = false
  let gated = false
  const transport = async request => {
    const reply = host.apply('main', request)
    if (gateArmed && !gated && request.bytes > 0) {
      gated = true
      await gate.promise
    }
    return reply
  }
  const high = new api.DrawingBudgetLedger(DESKTOP_LIMIT, {host: transport})
  const low = new api.DrawingBudgetLedger(PHONE_LIMIT, {host: transport})
  assert.equal(await high.reserveHosted('high-a', 30 * MIB), true)

  gateArmed = true
  const lowPending = low.reserveHosted('low-a', 20 * MIB)
  await tick()
  assert.equal(host.state.totalBytes, 50 * MIB, 'host accepted the low request before its reply returned')
  high.release('high-a')
  assert.equal(high.total(), 0)
  gate.resolve()
  assert.equal(await lowPending, true)
  await settle()
  assert.equal(low.total(), 20 * MIB)
  assert.equal(high.total(), 0)
  assert.equal(host.state.totalBytes, 20 * MIB)
  assert.equal(host.state.windows.get('main').session, host.state.calls[0].session)
  assert.ok(host.state.peakBytes <= DESKTOP_LIMIT)

  low.release('low-a')
  await settle()
  assert.equal(host.state.totalBytes, 0)
})

test('release during a pending reservation cancels the commit and reconciles the host lease', async () => {
  const host = createFakeHost(DESKTOP_LIMIT)
  const gate = deferred()
  const transport = async request => {
    const reply = host.apply('main', request)
    if (request.bytes > 0 && host.state.calls.filter(call => call.bytes > 0).length === 1) await gate.promise
    return reply
  }
  const ledger = new api.DrawingBudgetLedger(DESKTOP_LIMIT, {host: transport})
  const pending = ledger.reserveHosted('a', 40 * MIB)
  await tick()
  assert.equal(host.state.totalBytes, 40 * MIB)
  ledger.release('a')
  assert.equal(ledger.total(), 0)
  gate.resolve()
  assert.equal(await pending, false)
  await settle()
  assert.equal(ledger.total(), 0)
  assert.equal(ledger.stats().owners, 0)
  assert.equal(ledger.stats().host.granted, 0)
  assert.equal(host.state.totalBytes, 0)
})

test('a lower host limit still caps a ledger that requested the larger budget', async () => {
  const host = createFakeHost(PHONE_LIMIT)
  const ledger = new api.DrawingBudgetLedger(DESKTOP_LIMIT, {host: host.transportFor('main')})
  assert.equal(await ledger.reserveHosted('a', 33 * MIB), false)
  assert.equal(ledger.budgetBytes, PHONE_LIMIT)
  assert.equal(ledger.total(), 0)
  assert.equal(await ledger.reserveHosted('a', 32 * MIB), true)
  assert.equal(ledger.total(), 32 * MIB)
  assert.equal(host.state.totalBytes, 32 * MIB)
  ledger.release('a')
  await settle()
  assert.equal(host.state.totalBytes, 0)
})

test('a hung host falls back within a bounded time without retaining local or reconciled host quota', async () => {
  const root = setupDom()
  const log = {resizes: [], renders: 0, disposed: 0}
  const host = createFakeHost(DESKTOP_LIMIT)
  const gate = deferred()
  let gated = false
  const transport = async request => {
    const reply = host.apply('main', request)
    if (!gated && request.bytes > 0) {
      gated = true
      await gate.promise
    }
    return reply
  }
  const ledger = new api.DrawingBudgetLedger(DESKTOP_LIMIT, {host: transport, hostTimeoutMs: 25})
  const baseline = api.memorySnapshot().draw.used
  let fallbackReason = ''
  const {stage} = makeStage({
    root,
    ledger,
    width: 1920,
    height: 1080,
    dpr: 2,
    log,
    onFallback: reason => {
      fallbackReason = reason
    }
  })
  const started = Date.now()
  await stage.start()
  const elapsed = Date.now() - started
  assert.equal(stage.stats().activeBackend, undefined)
  assert.equal(fallbackReason, 'drawing_unavailable')
  assert.ok(elapsed < 1000, `host failure fallback took ${elapsed}ms`)
  assert.equal(stage.stats().ledger.total, 0)
  assert.equal(ledger.total(), 0)
  assert.equal(api.memorySnapshot().draw.used, baseline)
  await settle()
  assert.equal(host.state.totalBytes, 0, 'the timed-out host lease is reconciled back to zero')
  assert.equal(ledger.stats().host.granted, 0)

  gate.resolve()
  await settle()
  assert.equal(ledger.total(), 0, 'a late reply cannot revive a cancelled lease')
  assert.equal(host.state.totalBytes, 0)
  assert.equal(stage.stats().ledger.total, 0)
  stage.destroy()
  await settle()
  assert.equal(host.state.totalBytes, 0)
  assert.equal(api.memorySnapshot().draw.used, baseline)
})

test('IPC rejection fails closed with bounded retries and reconciles a host apply whose reply was lost', async () => {
  const host = createFakeHost(DESKTOP_LIMIT)
  let failPositive = true
  const transport = async request => {
    const reply = host.apply('main', request)
    if (failPositive && request.bytes > 0) {
      failPositive = false
      throw new Error('drawing budget ipc failed')
    }
    return reply
  }
  const ledger = new api.DrawingBudgetLedger(DESKTOP_LIMIT, {host: transport, hostTimeoutMs: 25})
  const baseline = api.memorySnapshot().draw.used
  assert.equal(await ledger.reserveHosted('a', 40 * MIB), false)
  assert.equal(ledger.total(), 0)
  assert.equal(ledger.stats().owners, 0)
  assert.equal(api.memorySnapshot().draw.used, baseline)
  await settle()
  assert.equal(host.state.totalBytes, 0)
  assert.equal(ledger.stats().host.granted, 0)
  assert.equal(await ledger.reserveHosted('a', 8 * MIB), true)
  assert.equal(ledger.total(), 8 * MIB)
  assert.equal(host.state.totalBytes, 8 * MIB)
  ledger.release('a')
  await settle()
  assert.equal(host.state.totalBytes, 0)

  const alwaysFail = new api.DrawingBudgetLedger(DESKTOP_LIMIT, {
    host: async () => {
      throw new Error('drawing budget ipc unavailable')
    },
    hostTimeoutMs: 25
  })
  const firstStarted = Date.now()
  assert.equal(await alwaysFail.reserveHosted('a', MIB), false)
  assert.ok(Date.now() - firstStarted < 500)
  const secondStarted = Date.now()
  assert.equal(await alwaysFail.reserveHosted('a', MIB), false)
  assert.ok(Date.now() - secondStarted < 100, 'a failed transport must fail fast instead of retrying every quality level')
  assert.equal(alwaysFail.total(), 0)
  await settle()
  assert.equal(alwaysFail.stats().host.granted, 0)
})
