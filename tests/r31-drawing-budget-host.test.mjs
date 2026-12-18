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
