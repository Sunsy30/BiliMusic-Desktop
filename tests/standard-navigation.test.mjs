import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {defineView, element} from '@bilimusic/plugin-ui'

const {outputFiles} = await build({
  stdin: {contents: "export * from './standardPages'; export * from './embeddedView'; export {PluginSession} from './context'", resolveDir: 'src/features/plugins'},
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  plugins: [
    {
      name: 'ipc',
      setup(plugin) {
        plugin.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'ipc', namespace: 'ipc'}))
        plugin.onResolve({filter: /^@tauri-apps\/api\/event$/}, () => ({path: 'event', namespace: 'ipc'}))
        plugin.onLoad({filter: /.*/, namespace: 'ipc'}, args => ({
          contents: args.path === 'event' ? 'export const listen = async () => () => {}' : 'export const isTauri = () => false;export const invoke = (command, args) => globalThis.send({command, ...args})'
        }))
      }
    }
  ]
})
const {isDetailHeader, openStandard, useStandardPages, backEmbeddedView, useEmbeddedExtensionView, PluginSession} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
const tick = () => new Promise(resolve => setImmediate(resolve))
async function setup(t, dispatch, navigation = 'push', invocations = null) {
  const session = new PluginSession('session', {id: 'example'}, [{name: 'views.open'}])
  const create = defineView((root, initial) => {
    const button = element('Button', {})
    const update = title => {
      button.model = {label: title, onPress: () => ({action: 'open', payload: title, navigation})}
    }
    update(initial)
    root.append(button)
    return {update}
  })
  let worker
  // Initialize the lazy Remote DOM before the host captures the focus origin.
  element('Stack', {})
  globalThis.requestAnimationFrame = () => 0
  globalThis.send = async args => {
    invocations?.push(args)
    const {page, message} = args
    if (!message) return null
    if (message.kind === 'open') worker = await create(page, message.value)
    if (message.kind === 'dispatch') return dispatch(message)
    if (message.kind === 'suspend' || message.kind === 'resume') return {}
    return worker(message)
  }
  t.after(() => {
    session.stop()
    delete globalThis.send
    delete globalThis.requestAnimationFrame
  })
  openStandard(session, {id: 'demo', title: 'Demo', renderer: 'standard'}, {manifest: session.manifest}, {}, 'Home')
  await tick()
  const page = useStandardPages.getState().pages[0]
  const tree = page.runtime.tree
  const current = () => tree.model(tree.roots[0])?.props.label
  const press = () => page.event(tree.roots[0], 'press')
  assert.equal(current(), 'Home')
  return {page, current, press, session}
}
test('standard page restores local state on first back and exits only at root', async t => {
  const {page, current, press} = await setup(t, () => 'Detail')
  page.memory.anchor = 1234
  page.remember('expanded', 'first')
  await press()
  assert.equal(current(), 'Detail')
  assert.ok(page.hasParent)
  assert.equal(page.memory.anchor, undefined)
  assert.equal(page.memory.expanded, undefined)
  assert.equal(page.memory.input.size, 0)
  backEmbeddedView(true)
  await tick()
  assert.equal(current(), 'Home')
  assert.equal(page.hasParent, false)
  assert.equal(page.memory.anchor, 1234)
  assert.equal(page.memory.input.size, 0)
  assert.equal(page.memory.expanded, 'first')
  backEmbeddedView(true)
  assert.equal(useEmbeddedExtensionView.getState().current, undefined)
})
test('route history preserves legacy Input drafts for the parent route', async t => {
  const {page, press} = await setup(t, () => 'Detail')
  page.memory.anchor = 321
  page.remember('expanded', 'first')
  page.memory.input.set('title', 'half-typed')
  await press()
  const savedRoute = page.history.at(-1)
  assert.deepEqual(savedRoute.memory, {expanded: 'first', anchor: 321, input: new Map([['title', 'half-typed']])})
  assert.equal(page.memory.input.size, 0, 'the pushed route starts with its own empty draft map')
  backEmbeddedView(true)
  await tick()
  assert.equal(page.memory.anchor, 321)
  assert.equal(page.memory.expanded, 'first')
  assert.equal(page.memory.input.get('title'), 'half-typed')
  backEmbeddedView(true)
})
test('back during dispatch cancels only that push request and ignores the late child', async t => {
  let complete
  const invocations = []
  const {current, press} = await setup(
    t,
    () =>
      new Promise(resolve => {
        complete = resolve
      }),
    'push',
    invocations
  )
  const request = press()
  await tick()
  const dispatch = invocations.find(entry => entry.command === 'extension_standard_view' && entry.message?.kind === 'dispatch')
  assert.ok(dispatch, 'dispatch invocation was sent')
  assert.equal(typeof dispatch.requestId, 'string')
  assert.equal(invocations.filter(entry => entry.command === 'extension_cancel').length, 0)
  backEmbeddedView()
  await tick()
  const cancels = invocations.filter(entry => entry.command === 'extension_cancel')
  assert.equal(cancels.length, 1)
  assert.equal(cancels[0].requestId, dispatch.requestId)
  complete('Detail')
  await request
  assert.equal(current(), 'Home')
  assert.ok(useEmbeddedExtensionView.getState().current)
  backEmbeddedView()
  assert.equal(useEmbeddedExtensionView.getState().current, undefined)
})
test('suspend drops queued events before sending and quick resume still updates the page', async t => {
  const invocations = []
  const {page, current, press} = await setup(t, () => 'Detail', 'push', invocations)
  const original = globalThis.send
  let releaseFirst
  const held = new Promise(resolve => {
    releaseFirst = resolve
  })
  let first = true
  let seenEvents = 0
  globalThis.send = async args => {
    if (args.message?.kind === 'event') {
      seenEvents++
      if (first) {
        first = false
        await held
      }
    }
    return original(args)
  }
  const firstPress = press()
  const secondPress = press()
  await tick()
  assert.equal(seenEvents, 1)
  page.suspend()
  const resumed = page.show('Resumed')
  releaseFirst()
  await Promise.all([firstPress, secondPress, resumed])
  await tick()
  assert.equal(seenEvents, 1, 'queued event was discarded before reaching the host')
  const events = invocations.filter(entry => entry.command === 'extension_standard_view' && entry.message?.kind === 'event')
  assert.equal(events.length, 1)
  const cancels = invocations.filter(entry => entry.command === 'extension_cancel')
  assert.equal(cancels.length, 1)
  assert.equal(cancels[0].requestId, events[0].requestId)
  assert.equal(current(), 'Resumed')
  const updates = invocations.filter(entry => entry.command === 'extension_standard_view' && entry.message?.kind === 'state')
  assert.equal(updates.length, 1)
  assert.equal(updates[0].message.value, 'Resumed')
  page.destroy()
})
test('ordinary actions retain existing back behavior', async t => {
  const {current, press} = await setup(t, () => 'Other', null)
  await press()
  assert.equal(current(), 'Other')
  backEmbeddedView()
  assert.equal(useEmbeddedExtensionView.getState().current, undefined)
})
test('empty or failed actions never add a level, and stopping a plugin invalidates pending work', async t => {
  let complete,
    count = 0
  const {current, press, session, page} = await setup(t, () => {
    if (++count === 1) return null
    if (count === 2) throw new Error('failed')
    return new Promise(resolve => {
      complete = resolve
    })
  })
  await press()
  await press()
  assert.equal(current(), 'Home')
  assert.equal(page.back(), false)
  const request = press()
  await tick()
  session.stop()
  complete('Detail')
  await request
  assert.equal(useEmbeddedExtensionView.getState().current, undefined)
  assert.equal(useStandardPages.getState().pages.length, 0)
})

test('an exited page rejects in-flight and later plugin responses until it is reopened', async t => {
  let complete,
    dispatched = 0
  const {page, current, press} = await setup(t, () => {
    dispatched++
    return new Promise(resolve => {
      complete = resolve
    })
  })
  const request = press()
  await tick()
  assert.equal(dispatched, 1)
  page.exit()
  assert.equal(page.status.getState().exited, true)
  complete('Late')
  await request
  assert.equal(current(), 'Home')
  assert.equal(page.status.getState().exited, true)
  await press()
  assert.equal(dispatched, 1, 'events are ignored while the page is exited')
  assert.equal(current(), 'Home')
})

test('exit, suspend and destroy cancel every pending page request id', async t => {
  for (const mode of ['exit', 'suspend', 'destroy']) {
    let complete
    const invocations = []
    const {page, press} = await setup(
      t,
      () =>
        new Promise(resolve => {
          complete = resolve
        }),
      'push',
      invocations
    )
    const request = press()
    await tick()
    const dispatch = invocations.find(entry => entry.command === 'extension_standard_view' && entry.message?.kind === 'dispatch')
    assert.ok(dispatch, 'dispatch invocation was sent')
    assert.equal(typeof dispatch.requestId, 'string')
    if (mode === 'exit') page.exit()
    else if (mode === 'suspend') page.suspend()
    else page.destroy()
    await tick()
    const cancels = invocations.filter(entry => entry.command === 'extension_cancel' && entry.requestId === dispatch.requestId)
    assert.equal(cancels.length, 1, `${mode} sends extension_cancel for the pending request`)
    complete('Late')
    await request
    if (mode !== 'destroy') page.destroy()
  }
})

test('only a passive avatar and title group above a nested track list becomes a detail heading', () => {
  const node = (component, props = {}, children = []) => ({value: {component, props}, children})
  const rows = [node('Stack', {direction: 'row'}, [2, 3]), node('TrackList'), node('Artwork', {shape: 'avatar'}), node('Stack', {direction: 'column'}, [4, 5]), node('Text', {tone: 'primary'}), node('Text', {tone: 'secondary'}), node('Button')]
  const tree = {roots: [0, 1], row: id => rows[id], model: id => rows[id].value}
  assert.equal(isDetailHeader(tree, false), false)
  assert.equal(isDetailHeader(tree, true), true)
  rows[2].value.props.shape = 'cover'
  assert.equal(isDetailHeader(tree, true), false)
  rows[0].children = [3]
  assert.equal(isDetailHeader(tree, true), true)
  rows[3].children = [4]
  assert.equal(isDetailHeader(tree, true), true)
  rows[3].children = [4, 6]
  assert.equal(isDetailHeader(tree, true), false)
  rows[3].children = [5]
  assert.equal(isDetailHeader(tree, true), false)
  rows[3].children = [4]
  tree.roots = [0, 6]
  assert.equal(isDetailHeader(tree, true), false)
})

for (const mode of ['back', 'suspend', 'lost response']) {
  test(`a child batch pending delivery never blocks parent recovery on ${mode}`, async t => {
    const calls = []
    const {page, current, press} = await setup(t, () => 'Child', 'push', calls)
    const original = globalThis.send
    const gate = Promise.withResolvers()
    const commits = []
    const unsubscribe = page.runtime.tree.subscribe('commit', () => commits.push(current()))
    let waiting = false
    globalThis.send = async args => {
      const packet = await original(args)
      if (args.message?.kind === 'state' && args.message.value === 'Child' && packet?.batch && !waiting) {
        waiting = true
        await gate.promise
        if (mode === 'lost response') throw Object.assign(new Error('cancelled'), {code: 'cancelled'})
      }
      return packet
    }
    const child = press()
    await tick()
    assert.equal(waiting, true)
    if (mode === 'back') assert.equal(page.back(), true)
    else page.suspend()
    gate.resolve()
    await child
    await tick()
    if (mode === 'suspend') {
      assert.equal(page.visible, false)
      assert.ok(calls.some(entry => entry.message?.kind === 'state' && entry.message.value === 'Home'))
      assert.ok(!calls.some(entry => entry.message?.kind === 'resume'))
    }
    if (mode !== 'back') await page.show(undefined)
    assert.equal(page.status.getState().error, false)
    assert.equal(current(), 'Home')
    assert.equal(page.hasParent, false)
    assert.equal(commits.includes('Child'), false)
    unsubscribe()
    await press()
    assert.equal(current(), 'Child')
    assert.equal(page.back(), true)
    await tick()
    assert.equal(current(), 'Home')
    page.destroy()
  })
}

test('resuming an idle page reuses its tree after notifying the host of suspend', async t => {
  const calls = []
  const {page, current} = await setup(t, () => 'Child', 'push', calls)
  const before = calls.length
  page.suspend()
  await page.show(undefined)
  assert.equal(current(), 'Home')
  const extra = calls.slice(before)
  assert.deepEqual(
    extra.map(entry => entry.message.kind),
    ['suspend', 'resume']
  )
  assert.equal(extra[0].command, 'extension_standard_view')
  assert.equal(extra[0].message.kind, 'suspend')
  assert.equal(extra[0].requestId, undefined)
  page.destroy()
})
test('a failed resume can be retried without recreating the page', async t => {
  const {page, current} = await setup(t, () => 'Child')
  const original = globalThis.send
  let attempts = 0
  globalThis.send = async args => {
    if (args.message?.kind === 'resume' && ++attempts === 1) throw new Error('interrupted')
    return original(args)
  }
  page.suspend()
  await page.show('Resumed')
  assert.equal(page.status.getState().error, true)
  await page.retry()
  assert.equal(attempts, 2)
  assert.equal(current(), 'Resumed')
  assert.equal(page.status.getState().error, false)
  page.destroy()
})

test('resume waits until the host receives the page suspension', async t => {
  const calls = []
  const {page, current} = await setup(t, () => 'Child', 'push', calls)
  const original = globalThis.send
  const gate = Promise.withResolvers()
  let seenSuspend = false
  globalThis.send = async args => {
    if (args.message?.kind === 'suspend') {
      seenSuspend = true
      await gate.promise
    }
    return original(args)
  }
  const before = calls.length
  page.suspend()
  const resumed = page.show('Resumed')
  await tick()
  assert.equal(seenSuspend, true)
  assert.deepEqual(
    calls.slice(before).map(entry => entry.message?.kind),
    [],
    'state update waits for the suspension command to finish'
  )
  gate.resolve()
  await resumed
  await tick()
  const after = calls.slice(before).map(entry => entry.message?.kind)
  assert.deepEqual(after.slice(0, 3), ['suspend', 'resume', 'state'])
  assert.equal(current(), 'Resumed')
  page.destroy()
})
test('exit and suspend share one host suspension notice and reopening allows another', async t => {
  const calls = []
  const {page} = await setup(t, () => 'Child', 'push', calls)
  const before = calls.length
  page.exit()
  page.suspend()
  await tick()
  assert.deepEqual(
    calls.slice(before).map(entry => entry.message?.kind),
    ['suspend']
  )
  await page.show('Again')
  await tick()
  page.suspend()
  await tick()
  assert.deepEqual(
    calls.slice(before).map(entry => entry.message?.kind),
    ['suspend', 'resume', 'state', 'ack', 'suspend']
  )
  page.destroy()
})

test('suspending again during resync does not create a duplicate parent', async t => {
  const {page, current, press} = await setup(t, () => 'Child')
  const original = globalThis.send
  const child = Promise.withResolvers()
  const recovery = Promise.withResolvers()
  let resyncs = 0
  globalThis.send = async args => {
    const packet = await original(args)
    if (args.message?.kind === 'state' && args.message.value === 'Child') await child.promise
    if (args.message?.kind === 'resync' && ++resyncs === 1) await recovery.promise
    return packet
  }
  const request = press()
  await tick()
  assert.equal(page.back(), true)
  child.resolve()
  await request
  await tick()
  assert.equal(resyncs, 1)
  page.suspend()
  recovery.resolve()
  await tick()
  await page.show(undefined)
  assert.equal(current(), 'Home')
  assert.equal(page.hasParent, false)
  assert.equal(page.status.getState().error, false)
  assert.equal(resyncs, 2)
  page.destroy()
})
