import {describe, expect, it} from 'vitest'
import {buildStandardEntries, createHarness, openHandler, parseJson} from './standard-ui-runtime-harness'

type Batch = {batch?: {sequence?: number; revision?: string; baseRevision?: string; changes?: Change[]}; result?: unknown; full?: boolean}
type Change = {kind: string; node?: number; value?: string | {component?: string; props?: Record<string, unknown>}; action?: string; event?: string; parent?: number}
type Log = {layout: number; effect: number; cleanup: number; mounted: number; [key: string]: number}

const COUNTER = `
import {h} from 'preact'
import {useState, useEffect, useLayoutEffect} from 'preact/hooks'
import {preactView, Stack, Text, Button} from '@bilimusic/plugin-ui/preact'
export default preactView(function App({state}) {
  const [n, setN] = useState(0)
  globalThis.__setN = setN
  globalThis.__log = globalThis.__log || {layout: 0, effect: 0, cleanup: 0, mounted: 0}
  globalThis.__log.mounted++
  useLayoutEffect(() => { globalThis.__log.layout++ })
  useEffect(() => {
    globalThis.__log.effect++
    return () => { globalThis.__log.cleanup++ }
  }, [n])
  return h(Stack, null, h(Text, {value: 'state:' + state + ';n:' + n}), h(Button, {label: 'Inc', onPress: () => setN(v => v + 1)}))
})`

const TIMER_VIEW = `
import {h} from 'preact'
import {useState, useEffect} from 'preact/hooks'
import {preactView, Stack, Text, Button} from '@bilimusic/plugin-ui/preact'
export default preactView(function App({state}) {
  const [n, setN] = useState(0)
  globalThis.__timerSetN = setN
  globalThis.__timerEffects = globalThis.__timerEffects || 0
  useEffect(() => { globalThis.__timerEffects++ }, [n])
  return h(Stack, null, h(Text, {value: 'timer:' + state + ':' + n}), h(Button, {label: 'Schedule', onPress: () => {
    globalThis.__timerId = setTimeout(() => setN(v => v + 1), 10)
    return 'scheduled'
  }}))
})`

const CANCEL_VIEW = `
import {h} from 'preact'
import {useState} from 'preact/hooks'
import {preactView, Stack, Text, Button} from '@bilimusic/plugin-ui/preact'
export default preactView(function App({state}) {
  const [busy, setBusy] = useState(false)
  globalThis.__cancelLog = []
  globalThis.__cancelSetBusy = setBusy
  return h(Stack, null, h(Text, {value: 'cancel:' + state + ':' + (busy ? 'busy' : 'idle')}),
    h(Button, {label: 'Run', sourceEntryId: 'entry-1', cancellable: true, cancelLabel: '停止', onPress: () => { globalThis.__cancelLog.push('press'); return 'pressed' }, onCancel: () => { globalThis.__cancelLog.push('cancel'); setBusy(v => !v) }}))
})`

const NO_HOOKS_VIEW = `
import {h} from 'preact'
import {preactView, Stack, Text} from '@bilimusic/plugin-ui/preact'
export default preactView(function App({state}) { return h(Stack, null, h(Text, {value: 'plain:' + state})) })`

const SYNC_VIEW = `
import {h} from 'preact'
import {useState, useLayoutEffect} from 'preact/hooks'
import {preactView, Stack, Text, Button} from '@bilimusic/plugin-ui/preact'
const log = globalThis.__syncLog = globalThis.__syncLog || {layout: 0, cleanup: 0}
export default preactView(function App({state}) {
  const [n, setN] = useState(0)
  globalThis.__syncSetN = setN
  useLayoutEffect(() => { log.layout++; return () => { log.cleanup++ } })
  return h(Stack, null, h(Text, {value: 'sync:' + state + ';n:' + n}), h(Button, {label: 'Inc', onPress: () => setN(v => v + 1)}))
})`

const REQUEST_VIEW = `
import {h} from 'preact'
import {useState, useEffect} from 'preact/hooks'
import {preactView, Stack, Text} from '@bilimusic/plugin-ui/preact'
export default preactView(function App({state}) {
  const [text, setText] = useState('loading')
  useEffect(() => {
    let live = true
    const log = globalThis.__reqLog = globalThis.__reqLog || []
    const runtime = globalThis.__bilimusicStandardRuntime
    runtime.request('host.echo', [state]).then(
      value => { if (live) { log.push([state, 'resolved', value.echo]); setText(value.echo) } },
      error => { log.push([state, 'rejected', error.code]) }
    )
    return () => { live = false }
  }, [])
  return h(Stack, null, h(Text, {value: 'request:' + state + ':' + text}))
})`

const LIFECYCLE_VIEW = `
import {h} from 'preact'
import {useState, useEffect} from 'preact/hooks'
import {preactView, Stack, Text} from '@bilimusic/plugin-ui/preact'
export default preactView(function App({state}) {
  const [n, setN] = useState(0)
  const log = globalThis.__lifeLog = globalThis.__lifeLog || []
  useEffect(() => {
    log.push('mount:' + state)
    if (state === 'issues') {
      throw new Error('effect boom')
    }
    if (state === 'reject') return Promise.reject(new Error('effect rejected'))
    return () => {
      log.push('cleanup:' + state)
      if (state === 'throw') throw new Error('cleanup boom')
      if (state === 'reject-cleanup') return Promise.reject(new Error('cleanup rejected'))
    }
  }, [])
  useEffect(() => {
    if (state === 'dirty') setN(1)
  }, [])
  return h(Stack, null, h(Text, {value: 'life:' + state + ':' + n}))
})`

const built = await buildStandardEntries({counter: COUNTER, timer: TIMER_VIEW, cancel: CANCEL_VIEW, plain: NO_HOOKS_VIEW, sync: SYNC_VIEW, requestview: REQUEST_VIEW, lifecycle: LIFECYCLE_VIEW})

function findAction(response: Batch, event = 'click'): {action: string; node: number} | undefined {
  for (const change of response.batch?.changes ?? []) {
    if (change.kind === 'listen' && change.event === event && typeof change.action === 'string' && typeof change.node === 'number') {
      return {action: change.action, node: change.node}
    }
  }
  return undefined
}

function findText(response: Batch, prefix = 'state:'): string | undefined {
  for (const change of response.batch?.changes ?? []) {
    if (change.kind === 'text' && typeof change.value === 'string' && change.value.startsWith(prefix)) return change.value
    const value = typeof change.value === 'object' ? change.value?.props?.value : undefined
    if (typeof value === 'string' && value.startsWith(prefix)) return value
  }
  return undefined
}

async function ack(handler: (message: unknown) => Promise<unknown>, response: Batch): Promise<Batch | undefined> {
  const batch = response.batch
  if (!batch) return undefined
  const next = (await handler({kind: 'ack', sequence: batch.sequence, revision: batch.revision})) as Batch
  return next.batch ? next : undefined
}

async function openCounter(page = 'p1', generation = 1, initial = 'init') {
  const harness = await createHarness(built)
  const view = harness.loadView('counter')
  const handler = await openHandler(harness, view, page, initial, generation)
  return {harness, view, handler}
}

describe('standard UI async state runtime', () => {
  it('includes a synchronous handler setState in the response and tracks dirty after snapshots', async () => {
    const {harness, handler} = await openCounter()
    const open = (await handler({kind: 'open', value: 'init'})) as Batch
    expect(findText(open)).toBe('state:init;n:0')
    const log = harness.sandbox.__log as Log
    expect(log.layout).toBe(1)
    expect(log.effect).toBe(0)
    const action = findAction(open, 'press')
    expect(action).toBeTruthy()
    await ack(handler, open)
    const updated = (await handler({kind: 'event', action: action!.action, value: undefined, revision: open.batch!.revision})) as Batch
    expect(findText(updated)).toBe('state:init;n:1')
    await ack(handler, updated)
    expect(log.layout).toBe(2)
    expect(log.effect).toBe(1)
    expect(log.cleanup).toBe(0)
    expect(harness.internal.snapshotVersion('p1')).toBe(2)
    expect(harness.internal.pendingDirty('p1')).toBe(false)

    harness.beginTick()
    const tick = parseJson<{touched: {page: string; generation: number}[]; pending: boolean; worked: boolean}>(harness.rt.endFrameTick())
    expect(tick.touched).toEqual([{page: 'p1', generation: 1}])
    expect(tick.worked).toBe(true)
    expect(log.effect).toBe(2)
    expect(log.cleanup).toBe(1)

    const before = harness.frames.length
    ;(harness.sandbox.__setN as (value: number | ((value: number) => number)) => void)(v => v + 1)
    await harness.runMicrotasks()
    harness.rt.flushPendingNotifications()
    expect(harness.internal.snapshotVersion('p1')).toBe(3)
    expect(harness.internal.pendingDirty('p1')).toBe(true)
    const dirty = harness.frames.slice(before).filter(frame => frame.event?.type === 'dirty')
    expect(dirty).toHaveLength(1)
    expect(dirty[0].event).toMatchObject({type: 'dirty', page: 'p1', generation: 1})
    const stated = (await handler({kind: 'state', value: 'next'})) as Batch
    expect(findText(stated)).toBe('state:next;n:2')
    expect(harness.internal.pendingDirty('p1')).toBe(false)
    expect(log.effect).toBe(3)
    expect(harness.frames.filter(frame => frame.event?.type === 'dirty')).toHaveLength(1)
  })

  it('merges asynchronous setState outside messages into one dirty notification and keeps frame work absent', async () => {
    const {harness, handler} = await openCounter()
    const open = (await handler({kind: 'open', value: 'init'})) as Batch
    await ack(handler, open)
    const before = harness.frames.length
    ;(harness.sandbox.__setN as (value: number | ((value: number) => number)) => void)(1)
    ;(harness.sandbox.__setN as (value: number | ((value: number) => number)) => void)(2)
    await harness.runMicrotasks()
    harness.rt.flushPendingNotifications()
    expect(harness.internal.snapshotVersion('p1')).toBe(2)
    expect(harness.internal.pendingDirty('p1')).toBe(true)
    const dirty = harness.frames.slice(before).filter(frame => frame.event?.type === 'dirty')
    expect(dirty).toHaveLength(1)
    expect(harness.internal.pendingFrame()).toBe(true)
    // Render without a pending effect still uses the same dirty version once.
    const rendered = (await handler({kind: 'render'})) as Batch
    expect(findText(rendered)).toBe('state:init;n:2')
    expect(harness.internal.pendingDirty('p1')).toBe(false)
    expect(harness.frames.filter(frame => frame.event?.type === 'dirty')).toHaveLength(1)
  })

  it('commits timer callback setState into dirty and renders into the host tree', async () => {
    const harness = await createHarness(built)
    const view = harness.loadView('timer')
    const handler = await openHandler(harness, view, 'p1', 'init')
    const open = (await handler({kind: 'open', value: 'init'})) as Batch
    await ack(handler, open)
    const action = findAction(open, 'press')
    const pressed = (await handler({kind: 'event', action: action!.action, value: undefined, revision: open.batch!.revision})) as Batch
    expect(pressed.result).toBe('scheduled')
    await ack(handler, pressed)
    const timerId = harness.sandbox.__timerId as number
    expect(typeof timerId).toBe('number')
    const before = harness.frames.length
    harness.rt.setInvocation(2, 'p1', 1, false)
    await harness.rt.runTimer(timerId)
    await harness.runMicrotasks()
    harness.rt.flushPendingNotifications()
    expect(harness.internal.snapshotVersion('p1')).toBe(2)
    expect(harness.internal.pendingDirty('p1')).toBe(true)
    const dirty = harness.frames.slice(before).filter(frame => frame.event?.type === 'dirty')
    expect(dirty).toHaveLength(1)
    const rendered = (await handler({kind: 'render'})) as Batch
    expect(findText(rendered, 'timer:')).toBe('timer:init:1')
    await ack(handler, rendered)
    harness.beginTick()
    const tick = parseJson<{touched: unknown[]; worked: boolean}>(harness.rt.endFrameTick())
    expect(tick.touched).toEqual([{page: 'p1', generation: 1}])
    expect(tick.worked).toBe(true)
    expect(harness.sandbox.__timerEffects).toBeGreaterThanOrEqual(1)
  })

  it('preserves local state for a legacy page across suspend/resume and remounts async pages', async () => {
    const harness = await createHarness(built)
    const view = harness.loadView('sync')
    const legacy = await openHandler(harness, view, 'p1', 'init')
    const open = (await legacy({kind: 'open', value: 'init'})) as Batch
    await ack(legacy, open)
    const action = findAction(open, 'press')!
    const updated = (await legacy({kind: 'event', action: action.action, value: undefined, revision: open.batch!.revision})) as Batch
    expect(findText(updated, 'sync:')).toBe('sync:init;n:1')
    await ack(legacy, updated)
    const syncLog = harness.sandbox.__syncLog as {layout: number; cleanup: number}
    const cleanupsBefore = syncLog.cleanup
    harness.rt.suspendPage('p1')
    // No passive effects and no out-of-message commits: the old page keeps its root and state.
    expect(harness.internal.isActive('p1')).toBe(false)
    expect(syncLog.cleanup).toBe(cleanupsBefore)
    harness.rt.setInvocation(3, 'p1', 2, true)
    expect(harness.rt.activatePage('p1', 2)).toBe(false)
    const resumed = (await legacy({kind: 'state', value: 'resumed'})) as Batch
    expect(findText(resumed, 'sync:')).toBe('sync:resumed;n:1')
    await ack(legacy, resumed)

    // Introduce an effect so the page becomes async-state and sticky.
    const asyncHarness = await createHarness(built)
    const asyncView = asyncHarness.loadView('counter')
    const asyncHandler = await openHandler(asyncHarness, asyncView, 'p2', 'init')
    const first = (await asyncHandler({kind: 'open', value: 'init'})) as Batch
    await ack(asyncHandler, first)
    const firstAction = findAction(first, 'press')!
    const afterPress = (await asyncHandler({kind: 'event', action: firstAction.action, value: undefined, revision: first.batch!.revision})) as Batch
    await ack(asyncHandler, afterPress)
    const asyncLog = asyncHarness.sandbox.__log as Log
    expect(asyncLog.effect).toBe(1)
    asyncHarness.rt.suspendPage('p2')
    expect(asyncLog.cleanup).toBe(1)
    expect(asyncHarness.internal.isActive('p2')).toBe(false)
    // Old generation cannot write back into the new mount.
    const oldSetter = asyncHarness.sandbox.__setN as (value: number) => void
    asyncHarness.rt.setInvocation(4, 'p2', 2, true)
    expect(asyncHarness.rt.activatePage('p2', 2)).toBe(true)
    const remounted = (await asyncHandler({kind: 'state', value: 'back'})) as Batch
    expect(findText(remounted)).toBe('state:back;n:0')
    await ack(asyncHandler, remounted)
    // Fresh components and listeners from the remounted tree handle events.
    const remountAction = findAction(remounted, 'press')
    expect(remountAction).toBeTruthy()
    const pressedAgain = (await asyncHandler({kind: 'event', action: remountAction!.action, value: undefined, revision: remounted.batch!.revision})) as Batch
    expect(findText(pressedAgain)).toBe('state:back;n:1')
    await ack(asyncHandler, pressedAgain)
    const mountedVersion = asyncHarness.internal.snapshotVersion('p2')
    oldSetter(5)
    await asyncHarness.runMicrotasks()
    asyncHarness.rt.flushPendingNotifications()
    expect(asyncHarness.internal.snapshotVersion('p2')).toBe(mountedVersion)
    const stateAfterOld = (await asyncHandler({kind: 'state', value: 'again'})) as Batch
    expect(findText(stateAfterOld)).toBe('state:again;n:1')
    await ack(asyncHandler, stateAfterOld)
    // A fresh suspend reports the remount requirement again; the previous
    // successful state commit cleared the consumed flag.
    asyncHarness.rt.suspendPage('p2')
    asyncHarness.rt.setInvocation(5, 'p2', 3, true)
    expect(asyncHarness.rt.activatePage('p2', 3)).toBe(true)
  })

  it('runs a synchronous bundle built for an older host as an unmarked legacy page in the new host', async () => {
    const legacyBuilt = await buildStandardEntries({sync: SYNC_VIEW}, {minAppVersion: '0.6.2'})
    expect(legacyBuilt.sync).not.toContain('@bilimusic/standard-view-runtime')
    expect(legacyBuilt.sync).not.toContain('standard-ui.async-state/1')
    const harness = await createHarness({})
    const view = harness.loadRaw(legacyBuilt.sync)
    harness.rt.setInvocation(1, 'p1', 1, true)
    harness.rt.activatePage('p1', 1)
    const handler = await view('p1', 'init')
    const open = (await handler({kind: 'open', value: 'init'})) as Batch
    expect(findText(open, 'sync:')).toBe('sync:init;n:0')
    await ack(handler, open)
    const action = findAction(open, 'press')!
    const updated = (await handler({kind: 'event', action: action.action, value: undefined, revision: open.batch!.revision})) as Batch
    expect(findText(updated, 'sync:')).toBe('sync:init;n:1')
    await ack(handler, updated)
    expect(harness.internal.pageFailed('p1')).toBe(false)
  })

  it('rejects evaluation of new marked entries after legacy contamination and cleans up without calling hooks', async () => {
    const harness = await createHarness(built)
    const view = harness.loadView('counter')
    const handler = await openHandler(harness, view, 'p1', 'init')
    const open = (await handler({kind: 'open', value: 'init'})) as Batch
    await ack(handler, open)
    const log = harness.sandbox.__log as Log
    const version = harness.internal.snapshotVersion('p1')
    // An old, unmarked entry evaluated later permanently contaminates the worker.
    harness.loadRaw('module.exports.default = async function(){ return async function(){ return null } }')
    expect(harness.internal.pageFailed('p1')).toBe(true)
    expect(harness.internal.isActive('p1')).toBe(false)
    expect(log.cleanup).toBe(0)
    ;(harness.sandbox.__setN as (value: number) => void)(9)
    await harness.runMicrotasks()
    expect(harness.internal.snapshotVersion('p1')).toBe(version)
    expect(harness.internal.diagnostics().some(line => line.includes('standard_runtime_contaminated'))).toBe(true)
    // New marked entries can no longer register pages.
    const plain = harness.loadView('plain')
    harness.rt.setInvocation(2, 'p2', 1, true)
    harness.rt.activatePage('p2', 1)
    await expect(plain('p2', 'x')).rejects.toThrow('Standard page runtime unavailable')
    expect(harness.internal.pageFailed('p2')).toBe(false)
    expect(harness.internal.takeTaskFailure()).toContain('standard_runtime_contaminated')
  })

  it('contaminates when an unmarked entry throws after touching Preact options', async () => {
    const harness = await createHarness(built)
    const options = harness.preact.options as {__c?: unknown}
    const original = options.__c
    expect(() => harness.loadRaw('require("preact").options.__c = function broken() {}; throw new Error("old entry")')).toThrow('old entry')
    expect(options.__c).not.toBe(original)
    expect(harness.internal.diagnostics().some(line => line.includes('standard_runtime_contaminated'))).toBe(true)
    expect(() => harness.loadView('plain')).not.toThrow()
    harness.rt.setInvocation(1, 'p1', 1, true)
    harness.rt.activatePage('p1', 1)
    await expect(harness.loadView('plain')('p1', 'x')).rejects.toThrow()
  })

  it('keeps Preact option accessors locked and reports tampering', async () => {
    const harness = await createHarness(built)
    harness.loadView('plain')
    for (const name of ['requestAnimationFrame', 'debounceRendering', '__h', '__c']) {
      const descriptor = Object.getOwnPropertyDescriptor(harness.preact.options, name)
      expect(descriptor).toBeTruthy()
      expect(descriptor!.configurable).toBe(false)
    }
    const options = harness.preact.options as {requestAnimationFrame: unknown}
    const original = options.requestAnimationFrame
    const descriptor = Object.getOwnPropertyDescriptor(harness.preact.options, 'requestAnimationFrame')!
    expect(descriptor.writable).toBe(false)
    expect(() => {
      Object.defineProperty(harness.preact.options, 'requestAnimationFrame', {value: () => 1})
    }).toThrow()
    expect(options.requestAnimationFrame).toBe(original)
  })

  it('delivers cancel to the current listener and reports dirty after onCancel setState', async () => {
    const harness = await createHarness(built)
    const view = harness.loadView('cancel')
    const handler = await openHandler(harness, view, 'p1', 'init')
    const open = (await handler({kind: 'open', value: 'init'})) as Batch
    await ack(handler, open)
    const action = findAction(open, 'press')!
    const token = 'actionToken0123456789'
    const revision = open.batch!.revision!
    const pressed = (await handler({kind: 'event', action: action.action, event: 'press', entry: 'entry-1', actionToken: token, value: undefined, revision})) as Batch
    expect(pressed.result).toBe('pressed')
    expect(pressed.batch).toBeUndefined()
    const log = harness.sandbox.__cancelLog as string[]
    expect(log).toEqual(['press'])
    const version = harness.internal.snapshotVersion('p1')
    const before = harness.frames.length
    // Wrong revision / entry / token are ignored without invoking onCancel.
    expect(await handler({kind: 'cancel', actionToken: token, node: action.node, entry: 'entry-1', revision: '99'})).toBeNull()
    expect(await handler({kind: 'cancel', actionToken: token, node: action.node, entry: 'other', revision})).toBeNull()
    expect(await handler({kind: 'cancel', actionToken: 'wrongToken0123456789', node: action.node, entry: 'entry-1', revision})).toBeNull()
    expect(await handler({kind: 'cancel', actionToken: token, node: action.node + 1, entry: 'entry-1', revision})).toBeNull()
    expect(log).toEqual(['press'])
    expect(harness.internal.snapshotVersion('p1')).toBe(version)
    expect(harness.frames.slice(before).filter(frame => frame.event?.type === 'dirty')).toHaveLength(0)
    expect(await handler({kind: 'cancel', actionToken: token, node: action.node, entry: 'entry-1', revision})).toBeNull()
    expect(log).toEqual(['press', 'cancel'])
    expect(harness.internal.snapshotVersion('p1')).toBe(version + 1)
    expect(harness.internal.pendingDirty('p1')).toBe(true)
    harness.rt.flushPendingNotifications()
    const dirty = harness.frames.slice(before).filter(frame => frame.event?.type === 'dirty')
    expect(dirty).toHaveLength(1)
    expect(dirty[0]).toEqual({type: 'standardEvent', event: {type: 'dirty', page: 'p1', generation: 1}})
    const rendered = (await handler({kind: 'render'})) as Batch
    expect(findText(rendered, 'cancel:')).toBe('cancel:init:busy')
    await ack(handler, rendered)
    // Tokens are single use.
    expect(await handler({kind: 'cancel', actionToken: token, node: action.node, entry: 'entry-1', revision: rendered.batch!.revision})).toBeNull()
    expect(log).toEqual(['press', 'cancel'])
  })

  it('keeps effect and cleanup failures inside diagnostics and runs passive cleanup once on close', async () => {
    const harness = await createHarness(built)
    const view = harness.loadView('lifecycle')
    const handler = await openHandler(harness, view, 'p1', 'throw')
    const open = (await handler({kind: 'open', value: 'throw'})) as Batch
    await ack(handler, open)
    harness.beginTick()
    parseJson(harness.rt.endFrameTick())
    const log = harness.sandbox.__lifeLog as string[]
    expect(log).toContain('mount:throw')
    // Closing unmounts and runs the passive cleanup synchronously once.
    expect(await handler({kind: 'close'})).toBeNull()
    expect(log.filter(item => item === 'cleanup:throw')).toHaveLength(1)
    expect(harness.internal.diagnostics().some(line => line.includes('cleanup_error'))).toBe(true)
    expect(harness.internal.pageFailed('p1')).toBe(false)
    await expect(handler({kind: 'state', value: 'x'})).rejects.toThrow('Closed page')
  })

  it('logs effect errors and rejected effects and cleanups without failing the page', async () => {
    const harness = await createHarness(built)
    const view = harness.loadView('lifecycle')
    for (const [index, state] of ['issues', 'reject', 'reject-cleanup'].entries()) {
      const page = 'p' + (index + 1)
      const handler = await openHandler(harness, view, page, state)
      const open = (await handler({kind: 'open', value: state})) as Batch
      await ack(handler, open)
      harness.beginTick()
      parseJson(harness.rt.endFrameTick())
      await harness.runMicrotasks()
      if (state === 'reject-cleanup') {
        await handler({kind: 'close'})
        await harness.runMicrotasks()
      }
    }
    const diagnostics = harness.internal.diagnostics()
    expect(diagnostics.some(line => line.includes('effect_error'))).toBe(true)
    expect(diagnostics.some(line => line.includes('effect_rejected'))).toBe(true)
    expect(diagnostics.some(line => line.includes('cleanup_rejected'))).toBe(true)
  })

  it('runs effect updates through frame ticks and advertises pending frame work', async () => {
    const harness = await createHarness(built)
    const view = harness.loadView('lifecycle')
    const handler = await openHandler(harness, view, 'p1', 'dirty')
    const open = (await handler({kind: 'open', value: 'dirty'})) as Batch
    await ack(handler, open)
    const framesBefore = harness.frames.length
    harness.beginTick()
    const first = parseJson<{touched: unknown[]; pending: boolean; worked: boolean}>(harness.rt.endFrameTick())
    expect(first.touched).toEqual([{page: 'p1', generation: 1}])
    expect(first.worked).toBe(true)
    // scheduled frame updates must be visible in the pending frame signal
    const pendingFrame = harness.frames.slice(framesBefore).filter(frame => frame.event?.type === 'framePending')
    if (first.pending) {
      expect(pendingFrame.length).toBeGreaterThanOrEqual(1)
    }
    await harness.runMicrotasks()
    harness.rt.flushPendingNotifications()
    const rendered = (await handler({kind: 'render'})) as Batch
    if (rendered.batch) {
      expect(findText(rendered, 'life:')).toBe('life:dirty:1')
      await ack(handler, rendered)
    }
    expect(harness.internal.prepareNormalTask()).toContain('"drained":true')
    // A second tick settles any still-pending effects.
    harness.beginTick()
    const second = parseJson<{pending: boolean}>(harness.rt.endFrameTick())
    expect(second.pending).toBe(false)
  })

  it('scopes host requests to the effect page and cancels them when that page closes', async () => {
    const harness = await createHarness(built)
    const view = harness.loadView('requestview')
    const openA = await openHandler(harness, view, 'p1', 'a')
    const openB = await openHandler(harness, view, 'p2', 'b')
    const a = (await openA({kind: 'open', value: 'a'})) as Batch
    const b = (await openB({kind: 'open', value: 'b'})) as Batch
    await ack(openA, a)
    await ack(openB, b)
    harness.rt.setInvocation(9, null, null, false)
    harness.beginTick()
    parseJson(harness.rt.endFrameTick())
    const calls = harness.frames.filter(frame => frame.type === 'call' && frame.method === 'host.echo')
    expect(calls.map(frame => frame.page).sort()).toEqual(['p1', 'p2'])
    expect(calls.map(frame => frame.pageGeneration).sort()).toEqual([1, 1])
    const callA = calls.find(frame => frame.page === 'p1')!
    const callB = calls.find(frame => frame.page === 'p2')!
    expect(harness.rt.complete(callB.id!, true, '{"echo":"B"}')).toBe(true)
    expect(harness.rt.complete(callA.id!, true, '{"echo":"A"}')).toBe(true)
    await harness.runMicrotasks()
    harness.rt.flushPendingNotifications()
    // Closing p2 cancels none of p1's requests; a fresh pending request on p1 is cancelled on close.
    expect(await openB({kind: 'close'})).toBeNull()
    const log = harness.sandbox.__reqLog as unknown[]
    expect(log).toContainEqual(['a', 'resolved', 'A'])
    expect(log).toContainEqual(['b', 'resolved', 'B'])
    expect(harness.internal.snapshotVersion('p1')).toBeGreaterThan(0)
    expect(harness.internal.snapshotVersion('p2')).toBeGreaterThan(0)
    // A pending request is cancelled when its own page closes and not when a sibling closes.
    const openC = await openHandler(harness, view, 'p3', 'hang')
    const c = (await openC({kind: 'open', value: 'hang'})) as Batch
    await ack(openC, c)
    harness.rt.setInvocation(10, null, null, false)
    harness.beginTick()
    parseJson(harness.rt.endFrameTick())
    const hang = harness.frames.find(frame => frame.type === 'call' && frame.method === 'host.echo' && frame.page === 'p3')!
    expect(hang).toBeTruthy()
    harness.rt.closePage('p3')
    expect(await openC({kind: 'close'})).toBeNull()
    await harness.runMicrotasks()
    expect(log).toContainEqual(['hang', 'rejected', 'cancelled'])
    const cancelFrame = harness.frames.find(frame => frame.type === 'cancel' && frame.id === hang.id!)
    expect(cancelFrame).toBeTruthy()
    // Closing p3 does not cancel p1's pending request.
    const openD = await openHandler(harness, view, 'p4', 'stay')
    const d = (await openD({kind: 'open', value: 'stay'})) as Batch
    await ack(openD, d)
    harness.rt.setInvocation(11, null, null, false)
    harness.beginTick()
    parseJson(harness.rt.endFrameTick())
    const stay = harness.frames.find(frame => frame.type === 'call' && frame.method === 'host.echo' && frame.page === 'p4')!
    harness.rt.closePage('p1')
    expect(await openA({kind: 'close'})).toBeNull()
    expect(harness.rt.complete(stay.id!, true, '{"echo":"stay"}')).toBe(true)
    await harness.runMicrotasks()
    expect(log).toContainEqual(['stay', 'resolved', 'stay'])
  })
})
