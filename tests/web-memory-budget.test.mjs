import assert from 'node:assert/strict'
import test from 'node:test'
import {build} from 'esbuild'

const stubs = {
  '@tauri-apps/api/core': `export const isTauri = () => false; export const invoke = (command, args) => globalThis.__webMemory.invoke(command, args)`,
  '@tauri-apps/api/event': `export const listen = async event => () => { if (event === 'document-exit') globalThis.__webMemory.stopped++ }; export const emitTo = async () => undefined`,
  '@tauri-apps/plugin-dialog': `export const ask = async () => false`,
  './embeddedView': `export const beginEmbeddedView = () => () => true; export const forgetEmbeddedView = () => {}; export const useEmbeddedExtensionView = {getState: () => ({current: undefined})}`
}

const {outputFiles} = await build({
  stdin: {
    contents: `
      export * from './src/shared/memoryBudget'
      export {listen as listenDocument} from './src/shared/documentEvents'
      export {createArtworkQueue} from './src/shared/artworkQueue'
      export {PluginSession} from './src/features/plugins/context'
      export {StandardTree} from './src/features/plugins/standardTree'
      export {openStandard, discardStandard, findStandard, useStandardPages} from './src/features/plugins/standardPages'
      export {installOperationTimelineConsole} from './src/services/operationTimelineConsole'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  define: {'import.meta.env.DEV': 'true'},
  plugins: [
    {
      name: 'web-memory-stubs',
      setup(build) {
        build.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'web-memory'} : null))
        build.onLoad({filter: /.*/, namespace: 'web-memory'}, args => ({contents: stubs[args.path], loader: 'js'}))
      }
    }
  ]
})
const prod = await build({
  stdin: {contents: "export {installOperationTimelineConsole} from './src/services/operationTimelineConsole'", resolveDir: process.cwd()},
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  define: {'import.meta.env.DEV': 'false'},
  plugins: [
    {
      name: 'web-memory-prod-stubs',
      setup(build) {
        build.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'web-memory-prod'} : null))
        build.onLoad({filter: /.*/, namespace: 'web-memory-prod'}, args => ({contents: stubs[args.path], loader: 'js'}))
      }
    }
  ]
})

const module = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`)
const prodModule = await import(`data:text/javascript;base64,${Buffer.from(prod.outputFiles[0].text).toString('base64')}`)
const tick = () => new Promise(resolve => setImmediate(resolve))
const MIB = 1024 * 1024
const used = kind => module.memorySnapshot()[kind].used

globalThis.window = new EventTarget()
globalThis.__webMemory = {invoke: async () => undefined}

function artworkSource(controller, identity, instance = 'memory.instance') {
  return {
    plugin: 'memory.plugin',
    instance,
    identity,
    revision: '1',
    size: 'thumbnail',
    signal: controller.signal,
    check() {},
    read: async () => identity
  }
}

function treeBatch(page, sequence, revision, baseRevision, changes, full = false) {
  return {full, last: true, batch: {page, sequence, revision, baseRevision, changes}}
}

function treeNodes(label) {
  return [
    {kind: 'create', node: 1, value: {component: 'Stack', props: {}}},
    {kind: 'create', node: 2, value: {component: 'Text', props: {value: label}}},
    {kind: 'insert', node: 1, parent: 0, index: 0},
    {kind: 'insert', node: 2, parent: 1, index: 0}
  ]
}

function standardWorker() {
  const pages = new Map()
  const pageState = page => {
    let state = pages.get(page)
    if (!state) {
      state = {sequence: 0, revision: '0'}
      pages.set(page, state)
    }
    return state
  }
  const nextRevision = (state, page, changes) => {
    state.sequence++
    state.revision = String(state.sequence)
    return treeBatch(page, state.sequence, state.revision, String(state.sequence - 1), changes)
  }
  return async (command, args) => {
    if (command !== 'extension_standard_view') return undefined
    const {page, message} = args
    const state = pageState(page)
    if (message.kind === 'open') {
      const changes = [
        {kind: 'create', node: 1, value: {component: 'Stack', props: {}}},
        {kind: 'create', node: 2, value: {component: 'Button', props: {label: String(message.value ?? 'Home')}}},
        {kind: 'insert', node: 1, parent: 0, index: 0},
        {kind: 'insert', node: 2, parent: 1, index: 0},
        {kind: 'listen', node: 2, event: 'press', action: 'open'}
      ]
      state.sequence = 0
      state.revision = '0'
      const packet = nextRevision(state, page, changes)
      packet.full = true
      return packet
    }
    if (message.kind === 'event') return {result: {action: 'open', navigation: 'push'}}
    if (message.kind === 'dispatch') return 'Detail'
    if (message.kind === 'state') {
      return nextRevision(state, page, [{kind: 'update', node: 2, value: {component: 'Button', props: {label: String(message.value)}}}])
    }
    return {}
  }
}

function standardSession() {
  return new module.PluginSession('memory.standard', {id: 'memory.standard', version: '1.0.0', hostApiVersion: 2, entry: null, platforms: [], permissions: []}, [{name: 'views.open', scope: {renderers: ['standard']}}])
}

async function settle(read) {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (read()) return
    await tick()
  }
  assert.fail('condition did not settle')
}

test('memory leases keep independent decoded, page and draw budgets with peaks and idempotent release', () => {
  const start = module.memorySnapshot()
  const before = {decoded: used('decoded'), page: used('page'), draw: used('draw')}
  assert.deepEqual(module.MEMORY_LIMITS, {decoded: 64 * MIB, page: 64 * MIB, draw: 32 * MIB})
  assert.equal(start.decoded.limit, 64 * MIB)
  assert.equal(start.page.limit, 64 * MIB)
  assert.equal(start.draw.limit, 32 * MIB)
  const decoded = module.reserveMemory('decoded', 2 * MIB)
  const page = module.reserveMemory('page', 3 * MIB)
  const draw = module.reserveMemory('draw', 4 * MIB)
  assert.equal(used('decoded') - before.decoded, 2 * MIB)
  assert.equal(used('page') - before.page, 3 * MIB)
  assert.equal(used('draw') - before.draw, 4 * MIB)
  assert.equal(module.memorySnapshot().decoded.entries, start.decoded.entries + 1)
  assert.equal(module.memoryAvailable('decoded'), module.MEMORY_LIMITS.decoded - used('decoded'))
  decoded.set(5 * MIB)
  assert.equal(used('decoded') - before.decoded, 5 * MIB)
  assert.ok(module.memorySnapshot().decoded.peak >= 5 * MIB)
  decoded.release()
  decoded.release()
  assert.equal(used('decoded') - before.decoded, 0)
  assert.equal(module.memorySnapshot().decoded.entries, start.decoded.entries)
  assert.ok(module.memorySnapshot().decoded.peak >= 5 * MIB)
  module.resetMemoryPeaks()
  assert.equal(module.memorySnapshot().decoded.peak, used('decoded'))
  page.release()
  draw.release()
  assert.equal(used('page') - before.page, 0)
  assert.equal(used('draw') - before.draw, 0)
  assert.equal(module.serializedMemoryBytes(undefined), 0)
  assert.equal(module.serializedMemoryBytes({value: 'ab'}), JSON.stringify({value: 'ab'}).length * 2)
  const circular = {}
  circular.self = circular
  assert.equal(module.serializedMemoryBytes(circular), 0)
})

test('decoded artwork cache charges on store, releases on abort and rejects beyond the shared decoded budget', async () => {
  const disposed = []
  const before = used('decoded')
  const controller = new AbortController()
  const queue = module.createArtworkQueue(async id => ({url: id, cost: 4 * MIB, dispose: () => disposed.push(id)}))
  let release
  try {
    queue.subscribe(artworkSource(controller, 'cover'), {
      visible: true,
      accept(url, done) {
        release = done
      },
      failure() {
        assert.fail('decode should succeed')
      }
    })
    await tick()
    assert.equal(used('decoded') - before, 4 * MIB)
    assert.equal(module.memorySnapshot().decoded.entries, 1)
    assert.equal(queue.stats().bytes, 4 * MIB)
    assert.equal(queue.stats().peak, 4 * MIB)
    assert.equal(queue.stats().entries, 1)
    release()
    controller.abort()
    assert.equal(used('decoded') - before, 0)
    assert.deepEqual(disposed, ['cover'])
    assert.ok(module.memorySnapshot().decoded.peak >= 4 * MIB)
  } finally {
    controller.abort()
  }

  const held = new AbortController()
  const first = module.createArtworkQueue(async id => ({url: id, cost: 16 * MIB, dispose: () => disposed.push(id)}))
  const second = module.createArtworkQueue(async id => ({url: id, cost: 16 * MIB, dispose: () => disposed.push(id)}))
  try {
    for (const identity of ['one', 'two', 'three', 'four']) {
      first.subscribe(artworkSource(held, identity, identity), {
        visible: true,
        accept() {},
        failure() {
          assert.fail('first queue should fit')
        }
      })
    }
    await tick()
    assert.equal(used('decoded') - before, 64 * MIB)
    let failed = 0
    second.subscribe(artworkSource(held, 'overflow'), {
      visible: true,
      accept() {
        assert.fail('overflow must not be accepted')
      },
      failure() {
        failed++
      }
    })
    await tick()
    assert.equal(failed, 1)
    assert.equal(used('decoded') - before, 64 * MIB)
    assert.equal(second.stats().bytes, 0)
  } finally {
    held.abort()
  }
  assert.equal(used('decoded') - before, 0)
})

test('plugin artwork handles share the page budget and release on replace, closeView and stop', () => {
  const before = used('page')
  const session = new module.PluginSession('memory.session', {id: 'memory.session', version: '1.0.0', hostApiVersion: 2, entry: null, platforms: [], permissions: []}, [])
  const image = 'a'.repeat(MIB / 2)
  const call = view => ({context: {view}, signal: session.signal})
  try {
    for (let index = 0; index < 8; index++) session.viewHandle(call('first'), 'artwork', image)
    assert.equal(used('page') - before, 8 * MIB)
    assert.equal(module.memorySnapshot().page.entries, 8)
    assert.throws(() => session.viewHandle(call('first'), 'artwork', image), {code: 'limit_exceeded'})
    session.closeView('first')
    assert.equal(used('page') - before, 0)
    assert.equal(module.memorySnapshot().page.entries, 0)

    const named = session.handle('artwork', image, 'named')
    assert.equal(used('page') - before, MIB)
    const replaced = session.handle('artwork', image + image, 'named')
    assert.equal(replaced, named)
    assert.equal(used('page') - before, 2 * MIB)
    assert.equal(module.memorySnapshot().page.entries, 1)
    session.release(replaced)
    assert.equal(used('page') - before, 0)

    const fill = module.reserveMemory('page', module.memoryAvailable('page'))
    assert.throws(() => session.handle('artwork', image), {code: 'limit_exceeded'})
    fill.release()
    session.viewHandle(call('second'), 'artwork', image, () => {
      throw new Error('release hook')
    })
    assert.equal(used('page') - before, MIB)
    session.stop()
    assert.equal(used('page') - before, 0)
  } finally {
    session.stop()
  }
})

test('standard tree commits account page bytes, reject over-budget updates without mutating and release on close', () => {
  const before = used('page')
  const tree = new module.StandardTree('p', () => true)
  try {
    assert.equal(tree.receive(treeBatch('p', 1, '1', '0', treeNodes('a'), true)).kind, 'ack')
    assert.equal(used('page') - before, tree.memoryBytes)
    assert.ok(tree.memoryBytes > 0)
    const initialBytes = tree.memoryBytes
    assert.equal(tree.receive(treeBatch('p', 2, '2', '1', [{kind: 'update', node: 2, value: {component: 'Text', props: {value: 'b'.repeat(1000)}}}])).kind, 'ack')
    assert.ok(tree.memoryBytes > initialBytes)
    assert.equal(used('page') - before, tree.memoryBytes)
    const model = tree.model(2)
    const bytes = tree.memoryBytes
    const fill = module.reserveMemory('page', module.memoryAvailable('page'))
    assert.equal(tree.receive(treeBatch('p', 3, '3', '2', [{kind: 'update', node: 2, value: {component: 'Text', props: {value: 'c'.repeat(4000)}}}])).kind, 'resync')
    assert.equal(tree.model(2), model)
    assert.equal(tree.memoryBytes, bytes)
    assert.equal(module.memorySnapshot().page.used, module.memorySnapshot().page.limit)
    fill.release()
    assert.equal(tree.retry().kind, 'resync')
    assert.equal(tree.receive(treeBatch('p', 3, '3', '2', treeNodes('c'.repeat(4000)), true)).kind, 'ack')
    assert.equal(tree.model(2).props.value, 'c'.repeat(4000))
    assert.equal(used('page') - before, tree.memoryBytes)
    tree.close()
    assert.equal(used('page') - before, 0)
  } finally {
    tree.close()
  }
})

test('standard page routes retain and discard page memory across navigation, suspension and plugin shutdown', async () => {
  const before = used('page')
  const session = standardSession()
  const worker = standardWorker()
  globalThis.__webMemory = {invoke: worker}
  const declaration = {id: 'memory-view', title: 'Memory', renderer: 'standard'}
  const owner = {manifest: session.manifest}
  try {
    const id = module.openStandard(session, declaration, owner, {}, 'Home')
    const page = module.findStandard(session, id)
    assert.ok(page)
    await settle(() => !page.status.getState().loading)
    const opened = module.memorySnapshot().page.used
    assert.ok(opened > page.runtime.tree.memoryBytes)
    assert.equal(page.runtime.tree.model(2).props.label, 'Home')

    await page.event(2, 'press')
    assert.equal(page.hasParent, true)
    assert.equal(page.runtime.tree.model(2).props.label, 'Detail')
    const pushed = module.memorySnapshot().page.used
    assert.ok(pushed > opened)

    assert.equal(page.back(), true)
    await settle(() => page.runtime.tree.model(2)?.props.label === 'Home')
    assert.equal(page.hasParent, false)
    assert.equal(module.memorySnapshot().page.used, opened)

    page.destroy(true)
    const retained = used('page') - before
    assert.equal(retained, module.serializedMemoryBytes('Home'))
    const reopenedId = module.openStandard(session, declaration, owner, {}, undefined)
    const reopened = module.findStandard(session, reopenedId)
    assert.ok(reopened)
    await settle(() => !reopened.status.getState().loading)
    assert.equal(reopened.runtime.tree.model(2).props.label, 'Home')
    assert.equal(used('page') - before, opened - before)
    module.discardStandard(session)
    assert.equal(used('page') - before, 0)
    assert.equal(module.useStandardPages.getState().pages.length, 0)
  } finally {
    session.stop()
    module.discardStandard(session)
  }
})

test('development timeline console observes memory peaks while production install exposes no console', t => {
  t.mock.method(console, 'info', () => {})
  const stop = module.installOperationTimelineConsole()
  const api = window.__bilimusicTimeline
  assert.ok(api)
  try {
    assert.equal(api.enabled(), false)
    const lease = module.reserveMemory('decoded', 2 * MIB)
    assert.equal(api.enable(), true)
    assert.equal(api.memory().decoded.peak, module.memorySnapshot().decoded.used)
    const extra = module.reserveMemory('decoded', 3 * MIB)
    assert.equal(api.memory().decoded.used, module.memorySnapshot().decoded.used)
    assert.ok(api.memory().decoded.peak >= api.memory().decoded.used)
    extra.release()
    assert.equal(api.resetMemoryPeaks().decoded.peak, api.memory().decoded.used)
    lease.release()
    assert.equal(api.memory().decoded.used, 0)
    api.clear()
    assert.equal(api.memory().decoded.peak, 0)
    assert.equal(api.disable(), false)
    assert.match(api.help(), /memory\(\)/)
  } finally {
    stop()
  }
  assert.equal(window.__bilimusicTimeline, undefined)
  const prodStop = prodModule.installOperationTimelineConsole()
  assert.equal(window.__bilimusicTimeline, undefined)
  prodStop()
})

test('pressure only reclaims unreferenced artwork and does not refill it', async () => {
  const before = used('decoded')
  const disposed = []
  const queue = module.createArtworkQueue(async id => ({url: id, cost: MIB, dispose: () => disposed.push(id)}))
  const controller = new AbortController()
  const releases = new Map()
  for (const id of ['visible', 'idle']) {
    queue.subscribe(artworkSource(controller, id), {
      visible: true,
      accept(url, release) {
        releases.set(url, release)
      },
      failure() {
        assert.fail('unexpected decode failure')
      }
    })
  }
  await settle(() => releases.size === 2)
  releases.get('idle')()
  queue.trim()
  queue.trim()
  assert.deepEqual(disposed, ['idle'])
  assert.equal(used('decoded'), before + MIB)
  assert.equal(queue.stats().active, 0)
  controller.abort()
  releases.get('visible')()
  assert.equal(used('decoded'), before)
})

test('presentation views do not multiply the standard page and resource pools', async () => {
  globalThis.__BM_VIEW_GENERATION__ = '42'
  try {
    const isolated = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}#aux`)
    assert.equal(isolated.memoryAvailable('page'), 0)
    assert.equal(isolated.memoryAvailable('decoded'), 0)
    assert.equal(isolated.memoryAvailable('draw'), 32 * MIB)
  } finally {
    delete globalThis.__BM_VIEW_GENERATION__
  }
})

test('shared host forwards pressure and page exit exactly once and detaches both handlers', async () => {
  const {installTestHost} = await import('./fixtures/plugin-request-host.mjs')
  const commands = []
  const previous = globalThis.window
  const stop = await installTestHost(null, {
    listeners: new Map(),
    async invoke(name, args) {
      if (name === 'extension_active') return []
      if (name === 'extension_page_acceleration') commands.push(args.purge)
    }
  })
  const target = globalThis.window
  const pressure = () => {
    for (const type of ['memorypressure', 'pagehide']) target.dispatchEvent(new Event(type))
  }
  try {
    pressure()
  } finally {
    stop()
    globalThis.window = previous
  }
  pressure()
  assert.deepEqual(commands, [true, true])
})

test('document exit detaches active and pending subscriptions once, preserving the page cache', async () => {
  globalThis.__webMemory.stopped = 0
  const first = await module.listenDocument('document-exit', () => {})
  window.dispatchEvent(Object.assign(new Event('pagehide'), {persisted: true}))
  assert.equal(globalThis.__webMemory.stopped, 0)
  const pending = module.listenDocument('document-exit', () => {})
  window.dispatchEvent(new Event('pagehide'))
  const second = await pending
  first()
  second()
  assert.equal(globalThis.__webMemory.stopped, 2)
})

test('pending decode is reserved once and revoked even if decode ignores cancellation', async () => {
  const before = used('decoded')
  const scope = new AbortController()
  let complete
  let disposed = 0
  const queue = module.createArtworkQueue(
    () =>
      new Promise(resolve => {
        complete = resolve
      })
  )
  const item = {visible: true, accept: () => assert.fail('stale decode'), failure: () => assert.fail('revoked consumer')}
  const source = {...artworkSource(scope, 'pending'), read: async () => new Blob(['test'])}
  const stop = queue.subscribe(source, item)
  queue.subscribe(source, {...item})
  await tick()
  assert.equal(used('decoded') - before, 512 * 512 * 4 + 4)
  stop()
  assert.equal(queue.stats().active, 1)
  scope.abort()
  assert.equal(used('decoded'), before)
  assert.equal(queue.stats().active, 0)
  complete({
    url: 'late',
    cost: 42,
    dispose() {
      disposed++
    }
  })
  await tick()
  assert.equal(disposed, 1)
  assert.equal(used('decoded'), before)
})
