import {describe, expect, it} from 'vitest'
import {buildStandardEntries, createHarness, openHandler, parseJson, type Frame, type Harness} from './standard-ui-runtime-harness'

type Batch = {batch?: {sequence?: number; revision?: string; baseRevision?: string; changes?: {kind: string; node?: number; event?: string; action?: string; value?: unknown}[]}; result?: unknown; full?: boolean}
type Log = {[key: string]: number}

const hookView = (tag: string) => `
import {h} from 'preact'
import {useState, useEffect, useLayoutEffect, useImperativeHandle} from 'preact/hooks'
import {preactView, Stack, Text, Button} from '@bilimusic/plugin-ui/preact'
const tag = ${JSON.stringify(tag)}
function App({state}) {
  const [n, setN] = useState(0)
  globalThis.__setN = globalThis.__setN || {}
  globalThis.__setN[tag] = setN
  const log = globalThis.__hookLog = globalThis.__hookLog || {}
  log[tag] = log[tag] || {mounted: 0, layout: 0, layoutCleanup: 0, effect: 0, cleanup: 0, imperative: 0, imperativeCleanup: 0}
  const entry = log[tag]
  entry.mounted++
  useLayoutEffect(() => {
    entry.layout++
    return () => { entry.layoutCleanup++ }
  }, [])
  useImperativeHandle(globalThis.__refs && globalThis.__refs[tag], () => {
    entry.imperative++
    return {tag}
  }, [])
  useLayoutEffect(() => () => { entry.imperativeCleanup++ }, [])
  useEffect(() => {
    entry.effect++
    return () => { entry.cleanup++ }
  }, [])
  return h(Stack, null, h(Text, {value: tag + ':' + state + ':' + n}), h(Button, {label: 'Inc', onPress: () => setN(value => value + 1)}))
}
App.displayName = 'App'
export default preactView(function Root({state}) { return h(App, {state}) })
`

const LOOP_VIEW = `
import {h} from 'preact'
import {useState, useEffect} from 'preact/hooks'
import {preactView, Stack, Text} from '@bilimusic/plugin-ui/preact'
const limit = 18
export default preactView(function App({state}) {
  const [n, setN] = useState(0)
  const log = globalThis.__loopLog = globalThis.__loopLog || {effects: 0, cleanups: 0}
  globalThis.__loopSetN = setN
  useEffect(() => {
    log.effects++
    if (n < limit) setN(n + 1)
    return () => { log.cleanups++ }
  }, [n])
  return h(Stack, null, h(Text, {value: 'loop:' + state + ':' + n}))
})`

const LEGACY_ONLY_VIEW = `
import {h, render} from 'preact'
import {useEffect, useLayoutEffect} from 'preact/hooks'
function Legacy({tag}) {
  const log = globalThis.__legacyLogs[tag]
  useLayoutEffect(() => { log.layout++; return () => { log.layoutCleanup++ } }, [])
  useEffect(() => {
    log.effect++
    const runtime = globalThis.__bilimusicStandardRuntime
    if (runtime) runtime.request('host.echo', [tag]).then(() => { log.req = 'ok' }, error => { log.req = error.code })
    return () => { log.cleanup++ }
  }, [])
  return h('div', null, 'legacy:' + tag)
}
export default async function(page, initial) {
  const root = document.createElement('div')
  document.body.appendChild(root)
  root.dataset.legacy = page
  render(h(Legacy, {tag: page}), root)
  return async message => {
    if (message && message.kind === 'close') { render(null, root); root.remove(); return null }
    return {}
  }
}`

const MIXED_VIEW = `
import {h, render} from 'preact'
import {useEffect} from 'preact/hooks'
import {preactView, Stack, Text} from '@bilimusic/plugin-ui/preact'
const base = preactView(function App({state}) {
  const log = globalThis.__mixedLog = globalThis.__mixedLog || {registered: 0, registeredCleanup: 0, legacy: 0, legacyCleanup: 0}
  useEffect(() => { log.registered++; return () => { log.registeredCleanup++ } }, [])
  return h(Stack, null, h(Text, {value: 'mixed:' + state}))
})
function Legacy() {
  const log = globalThis.__mixedLog = globalThis.__mixedLog || {registered: 0, registeredCleanup: 0, legacy: 0, legacyCleanup: 0}
  useEffect(() => {
    log.legacy++
    const runtime = globalThis.__bilimusicStandardRuntime
    runtime.request('host.echo', []).then(() => { log.request = 'ok' }, error => { log.request = error.code })
    try { setTimeout(() => {}, 1); log.timer = 'ok' } catch (error) { log.timer = error.code }
    return () => { log.legacyCleanup++ }
  }, [])
  return h('div', null, 'legacy-root')
}
export default async function(page, initial) {
  const root = document.createElement('div')
  root.dataset.mixedLegacy = page
  globalThis.__mixedRoot = root
  render(h(Legacy), root)
  return base(page, initial)
}`

const TOGGLE_VIEW = `
import {h} from 'preact'
import {useState, useEffect} from 'preact/hooks'
import {preactView, Stack, Text, Button} from '@bilimusic/plugin-ui/preact'
export default preactView(function App({state}) {
  const [on, setOn] = useState(false)
  globalThis.__toggleSet = setOn
  const log = globalThis.__toggleLog = globalThis.__toggleLog || {outer: 0, inner: 0, innerCleanup: 0}
  useEffect(() => {
    log.outer++
    if (state === 'timer') setTimeout(() => setOn(true), 0)
  }, [])
  useEffect(() => {
    if (!on) return
    log.inner++
    return () => { log.innerCleanup++ }
  }, [on])
  return h(Stack, null, h(Text, {value: 'toggle:' + state + ':' + on}), h(Button, {label: 'Toggle', onPress: () => setOn(value => !value)}))
})`

const ERRORS_VIEW = `
import {h} from 'preact'
import {useEffect} from 'preact/hooks'
import {preactView, Stack, Text} from '@bilimusic/plugin-ui/preact'
export default preactView(function App({state}) {
  const log = globalThis.__errorsLog = globalThis.__errorsLog || {effect: 0, cleanup: 0}
  useEffect(() => {
    log.effect++
    if (state === 'throw') throw new Error('boom-effect')
    if (state === 'reject') return Promise.reject(new Error('boom-reject'))
    return () => {
      log.cleanup++
      if (state === 'cleanup') throw new Error('boom-cleanup')
    }
  }, [state])
  return h(Stack, null, h(Text, {value: 'errors:' + state}))
})`

const built = await buildStandardEntries({
  hooka: hookView('A'),
  hookb: hookView('B'),
  loop: LOOP_VIEW,
  legacya: LEGACY_ONLY_VIEW,
  legacyb: LEGACY_ONLY_VIEW,
  mixed: MIXED_VIEW,
  toggle: TOGGLE_VIEW,
  errors: ERRORS_VIEW
})

function findAction(response: Batch, event = 'press'): {action: string; node: number} | undefined {
  for (const change of response.batch?.changes ?? []) {
    if (change.kind === 'listen' && change.event === event && typeof change.action === 'string' && typeof change.node === 'number') {
      return {action: change.action, node: change.node}
    }
  }
  return undefined
}

function findText(response: Batch, prefix = 'state:'): string | undefined {
  for (const change of response.batch?.changes ?? []) {
    const value = change.value as {component?: string; props?: {value?: unknown}} | string | undefined
    if (change.kind === 'text' && typeof value === 'string' && value.startsWith(prefix)) return value
    if (value && typeof value === 'object' && typeof value.props?.value === 'string' && value.props.value.startsWith(prefix)) return value.props.value
  }
  return undefined
}

async function ack(handler: (message: unknown) => Promise<unknown>, response: Batch): Promise<void> {
  const batch = response.batch
  if (!batch) return
  await handler({kind: 'ack', sequence: batch.sequence, revision: batch.revision})
}

function timerFrames(frames: Frame[], page?: string) {
  return frames.filter(frame => frame.type === 'call' && frame.method === '$timerSet' && (page === undefined || frame.page === page))
}

async function runTimerFrame(harness: Harness, frame: Frame, generation = 1) {
  harness.rt.setInvocation(99, frame.page ?? null, generation, false)
  const id = (frame.args as [number, number])[0]
  await harness.rt.runTimer(id)
  await harness.runMicrotasks()
}

function openPage(harness: Harness, view: ReturnType<Harness['loadView']>, page: string, initial: unknown, generation = 1) {
  return openHandler(harness, view, page, initial, generation)
}

describe('standard UI async-state runtime matrix', () => {
  it('caps frame process rounds per tick and drains pending process work in normal tasks', async () => {
    const harness = await createHarness(built)
    const view = harness.loadView('hooka')
    harness.sandbox.__refs = {A: {current: null}}
    const handler = await openPage(harness, view, 'p1', 's')
    const open = (await handler({kind: 'open', value: 's'})) as Batch
    await ack(handler, open)
    const log = harness.sandbox.__hookLog as Record<'A', Log>
    expect(log.A.effect).toBe(0)
    harness.rt.setInvocation(50, null, null, false)
    harness.beginTick()
    let calls = 0
    const debounce = harness.preact.options.debounceRendering as (callback: () => void) => void
    const injected = Array.from({length: 20}, () => () => {
      calls++
    })
    for (const callback of injected) debounce(callback)
    const tick = parseJson<{pending: boolean; touched: unknown[]; worked: boolean}>(harness.rt.endFrameTick())
    expect(calls).toBe(8)
    expect(log.A.effect).toBe(1)
    expect(tick.touched).toEqual([{page: 'p1', generation: 1}])
    expect(tick.worked).toBe(true)
    expect(tick.pending).toBe(true)
    expect(harness.internal.pendingFrame()).toBe(true)
    const drained = parseJson<{drained: boolean; remaining: boolean}>(harness.rt.prepareNormalTask())
    expect(calls).toBe(16)
    expect(drained.remaining).toBe(true)
    expect(harness.internal.diagnostics().some(line => line.includes('standard_runtime_pending'))).toBe(true)
    const final = parseJson<{drained: boolean; remaining: boolean}>(harness.rt.prepareNormalTask())
    expect(calls).toBe(20)
    expect(final.remaining).toBe(false)
    expect(harness.internal.pendingFrame()).toBe(false)
    const state = (await handler({kind: 'state', value: 'next'})) as Batch
    expect(findText(state, 'A:')).toBe('A:next:0')
    await ack(handler, state)
  })

  it('bounds passive effect update loops to one turn per frame tick', async () => {
    const harness = await createHarness(built)
    const view = harness.loadView('loop')
    const handler = await openPage(harness, view, 'p1', 's')
    const open = (await handler({kind: 'open', value: 's'})) as Batch
    await ack(handler, open)
    const log = harness.sandbox.__loopLog as Log
    expect(log.effects).toBe(0)
    harness.rt.setInvocation(49, null, null, false)
    let ticks = 0
    let pending = true
    let touched = false
    while (pending && ticks < 25) {
      harness.beginTick()
      const frame = parseJson<{pending: boolean; touched: unknown[]; worked: boolean}>(harness.rt.endFrameTick())
      ticks++
      pending = frame.pending
      touched = touched || frame.touched.some(item => (item as {page: string}).page === 'p1')
      if (ticks === 1) {
        expect(log.effects).toBe(1)
        expect(frame.pending).toBe(true)
        expect(frame.worked).toBe(true)
      }
    }
    expect(touched).toBe(true)
    expect(ticks).toBe(19)
    expect(log).toMatchObject({effects: 19, cleanups: 18})
    expect(pending).toBe(false)
    const state = (await handler({kind: 'state', value: 'next'})) as Batch
    expect(findText(state, 'loop:')).toBe('loop:next:18')
    await ack(handler, state)
  })

  it('isolates hooks owners across copies, runs useImperativeHandle once and cleans up once', async () => {
    const harness = await createHarness(built)
    const viewA = harness.loadView('hooka')
    const viewB = harness.loadView('hookb')
    harness.sandbox.__refs = {A: {current: null}, B: {current: null}}
    const handlerA = await openPage(harness, viewA, 'pa', 'sa')
    const handlerB = await openPage(harness, viewB, 'pb', 'sb')
    const openA = (await handlerA({kind: 'open', value: 'sa'})) as Batch
    const openB = (await handlerB({kind: 'open', value: 'sb'})) as Batch
    expect(findText(openA, 'A:')).toBe('A:sa:0')
    expect(findText(openB, 'B:')).toBe('B:sb:0')
    await ack(handlerA, openA)
    await ack(handlerB, openB)
    const logs = harness.sandbox.__hookLog as Record<'A' | 'B', Log>
    expect(logs.A).toMatchObject({mounted: 1, layout: 1, imperative: 1, effect: 0})
    expect(logs.B).toMatchObject({mounted: 1, layout: 1, imperative: 1, effect: 0})
    const refs = harness.sandbox.__refs as Record<string, {current: {tag: string} | null}>
    expect(refs.A.current).toEqual({tag: 'A'})
    expect(refs.B.current).toEqual({tag: 'B'})
    harness.rt.setInvocation(51, null, null, false)
    harness.beginTick()
    const tick = parseJson<{touched: unknown[]; worked: boolean; pending: boolean}>(harness.rt.endFrameTick())
    expect(tick.touched.map(item => (item as {page: string}).page).sort()).toEqual(['pa', 'pb'])
    expect(tick.worked).toBe(true)
    expect(logs.A.effect).toBe(1)
    expect(logs.B.effect).toBe(1)
    // Updating A goes through both copy chains but only A's owner handles its render/commit.
    const actionA = findAction(openA)!
    const pressed = (await handlerA({kind: 'event', action: actionA.action, value: undefined, revision: openA.batch!.revision})) as Batch
    expect(findText(pressed, 'A:')).toBe('A:sa:1')
    await ack(handlerA, pressed)
    expect(logs.A.effect).toBe(1)
    expect(logs.A.cleanup).toBe(0)
    expect(logs.A.layout).toBe(1)
    expect(logs.B.layout).toBe(1)
    // Unmounting B runs each layout/passive cleanup once; A is untouched.
    expect(await handlerB({kind: 'close'})).toBeNull()
    expect(logs.B).toMatchObject({layoutCleanup: 1, imperativeCleanup: 1, cleanup: 1})
    expect(refs.B.current).toBeNull()
    expect(refs.A.current).toEqual({tag: 'A'})
    expect(logs.A).toMatchObject({layoutCleanup: 0, imperativeCleanup: 0, cleanup: 0})
    // Suspending A (async page) also cleans up once and remount resets it.
    harness.rt.suspendPage('pa')
    expect(logs.A).toMatchObject({layoutCleanup: 1, imperativeCleanup: 1, cleanup: 1})
    expect(refs.A.current).toBeNull()
    harness.rt.setInvocation(52, 'pa', 2, true)
    harness.rt.activatePage('pa', 2)
    const resumed = (await handlerA({kind: 'state', value: 'again'})) as Batch
    expect(findText(resumed, 'A:')).toBe('A:again:0')
    expect(logs.A.layout).toBe(2)
    expect(logs.A.imperative).toBe(2)
    expect(refs.A.current).toEqual({tag: 'A'})
    await ack(handlerA, resumed)
  })

  it('drops next-frame callbacks for all suspended pages, resumes with a fresh generation and reports an empty page wake', async () => {
    const harness = await createHarness(built)
    const view = harness.loadView('hooka')
    harness.sandbox.__refs = {A: {current: null}}
    const handler = await openPage(harness, view, 'p1', 'x')
    const open = (await handler({kind: 'open', value: 'x'})) as Batch
    await ack(handler, open)
    const log = harness.sandbox.__hookLog as Record<'A', Log>
    // Suspend the only registered page; the coordinator still has a pending
    // callback and must advertise a legal plugin-level tick without pages.
    harness.rt.suspendPage('p1')
    const before = harness.frames.length
    harness.rt.flushPendingNotifications()
    const empty = harness.frames.slice(before).filter(frame => frame.event?.type === 'framePending')
    expect(empty.some(frame => Array.isArray(frame.event?.pages) && frame.event!.pages!.length === 0)).toBe(true)
    harness.rt.setInvocation(53, null, null, false)
    harness.beginTick()
    const tick = parseJson<{touched: unknown[]; pending: boolean; worked: boolean}>(harness.rt.endFrameTick())
    expect(tick).toEqual({touched: [], pending: false, worked: false})
    expect(log.A.effect).toBe(0)
    // Resuming the page with a new generation advertises work again and runs the effect once.
    harness.rt.setInvocation(54, 'p1', 2, true)
    harness.rt.activatePage('p1', 2)
    const resumed = (await handler({kind: 'state', value: 'resume'})) as Batch
    await ack(handler, resumed)
    const frames = harness.frames.filter(frame => frame.event?.type === 'framePending' && frame.event.pages?.some(page => page.page === 'p1' && page.generation === 2))
    expect(frames.length).toBeGreaterThanOrEqual(1)
    harness.rt.setInvocation(55, null, null, false)
    harness.beginTick()
    const resumedTick = parseJson<{touched: unknown[]; worked: boolean}>(harness.rt.endFrameTick())
    expect(resumedTick.touched).toEqual([{page: 'p1', generation: 2}])
    expect(resumedTick.worked).toBe(true)
    expect(log.A.effect).toBe(1)
  })

  it('keeps legacy-only copies isolated from the coordinator and runs mixed registered and legacy effects once', async () => {
    const harness = await createHarness(built)
    harness.sandbox.__legacyLogs = {
      la: {layout: 0, layoutCleanup: 0, effect: 0, cleanup: 0, req: ''},
      lb: {layout: 0, layoutCleanup: 0, effect: 0, cleanup: 0, req: ''}
    }
    const legacyAView = harness.loadView('legacya')
    const legacyBView = harness.loadView('legacyb')
    const mixed = harness.loadView('mixed')
    await openPage(harness, legacyAView, 'la', 'a')
    await openPage(harness, legacyBView, 'lb', 'b')
    const lockedLogs = harness.sandbox.__legacyLogs as Record<'la' | 'lb', Log>
    expect(lockedLogs.la.effect).toBe(0)
    expect(lockedLogs.lb.effect).toBe(0)
    // Both legacy-only copies scheduled 35ms/0ms page-timer fallbacks.
    const timersA = timerFrames(harness.frames, 'la')
    const timersB = timerFrames(harness.frames, 'lb')
    expect(timersA).toHaveLength(1)
    expect(timersB).toHaveLength(1)
    expect((timersA[0].args as [number, number])[1]).toBe(35)
    const mixedHandler = await openPage(harness, mixed, 'pc', 'c')
    const openMixed = (await mixedHandler({kind: 'open', value: 'c'})) as Batch
    await ack(mixedHandler, openMixed)
    // Run A's fallback while C still has coordinator work. A flushes only its
    // own legacy copy and does not execute C's registered effect.
    await runTimerFrame(harness, timersA[0])
    const innerA = timerFrames(harness.frames, 'la').find(frame => frame !== timersA[0])!
    expect(innerA).toBeTruthy()
    expect((innerA.args as [number, number])[1]).toBe(0)
    await runTimerFrame(harness, innerA)
    const legacyLogs = harness.sandbox.__legacyLogs as Record<'la' | 'lb', Log>
    expect(legacyLogs.la.effect).toBe(1)
    expect(legacyLogs.la.layout).toBe(1)
    expect(legacyLogs.lb.effect).toBe(0)
    const mixedLog = harness.sandbox.__mixedLog as Log
    expect(mixedLog.registered).toBe(0)
    expect(mixedLog.legacy).toBe(0)
    // C's own fallback was queued before promotion; when it fires it must go
    // through the coordinator instead of executing directly.
    const timerC = timerFrames(harness.frames, 'pc')
    expect(timerC.length).toBeGreaterThanOrEqual(1)
    await runTimerFrame(harness, timerC[0])
    const innerC = timerFrames(harness.frames, 'pc').find(frame => frame !== timerC[0])!
    expect(innerC).toBeTruthy()
    await runTimerFrame(harness, innerC)
    expect(mixedLog.legacy).toBe(0)
    expect(mixedLog.registered).toBe(0)
    // Coordinator tick flushes both the mixed legacy effect (without page
    // context) and the registered wrapped effect once.
    harness.rt.setInvocation(60, null, null, false)
    harness.beginTick()
    const tick = parseJson<{touched: unknown[]; worked: boolean}>(harness.rt.endFrameTick())
    expect(tick.touched).toEqual([{page: 'pc', generation: 1}])
    expect(tick.worked).toBe(true)
    expect(mixedLog.legacy).toBe(1)
    expect(mixedLog.registered).toBe(1)
    await harness.runMicrotasks()
    expect(mixedLog.request).toBe('stale_context')
    expect(mixedLog.timer).toBe('stale_context')
    expect(harness.internal.diagnostics().some(line => line.includes('missing_page_context'))).toBe(true)
  })

  it('supports old unmarked bundles only as legacy pages and keeps them contaminated', async () => {
    const harness = await createHarness(built)
    const oldEntry = `
      const {h, render} = require('preact')
      const {useState, useEffect, useLayoutEffect} = require('preact/hooks')
      module.exports.default = async function(page, initial) {
        const root = document.createElement('div')
        document.body.appendChild(root)
        const log = globalThis.__oldLog = globalThis.__oldLog || {layout: 0, effect: 0, cleanup: 0, layoutCleanup: 0}
        function App() {
          const [n, setN] = useState(0)
          globalThis.__oldSetN = setN
          useLayoutEffect(() => { log.layout++; return () => { log.layoutCleanup++ } }, [])
          useEffect(() => { log.effect++; return () => { log.cleanup++ } }, [])
          return h('div', null, 'old:' + initial + ':' + n)
        }
        render(h(App), root)
        return async message => {
          if (message && message.kind === 'render') return {}
          if (message && message.kind === 'state') { render(h(App), root); return {} }
          if (message && message.kind === 'close') { render(null, root); root.remove(); return null }
          return {}
        }
      }`
    const oldView = harness.loadRaw(oldEntry)
    expect(harness.internal.diagnostics().some(line => line.includes('standard_runtime_contaminated'))).toBe(true)
    const old = await openPage(harness, oldView, 'old', 'init')
    const open = (await old({kind: 'open', value: 'init'})) as unknown
    expect(open).toEqual({})
    const log = harness.sandbox.__oldLog as Log
    expect(log.layout).toBe(1)
    // Old hooks fall back to page timers (35ms then 0ms) instead of the coordinator.
    const timer35 = timerFrames(harness.frames, 'old')[0]
    expect(timer35).toBeTruthy()
    expect((timer35.args as [number, number])[1]).toBe(35)
    await runTimerFrame(harness, timer35)
    const timer0 = timerFrames(harness.frames, 'old').find(frame => frame !== timer35)!
    await runTimerFrame(harness, timer0)
    expect(log.effect).toBe(1)
    // Old legacy page still updates state, and no new marked entry can mount.
    ;(harness.sandbox.__oldSetN as (value: number) => void)(1)
    await harness.runMicrotasks()
    expect(harness.internal.pendingDirty('old')).toBe(false)
    const plain = harness.loadView('mixed')
    harness.rt.setInvocation(61, 'new', 1, true)
    harness.rt.activatePage('new', 1)
    await expect(plain('new', 'x')).rejects.toThrow()
    expect(harness.internal.pageFailed('old')).toBe(false)
  })

  it('rejects tampered chain wrappers with a task failure and keeps the original chain', async () => {
    const harness = await createHarness(built)
    harness.loadView('hooka')
    const options = harness.preact.options as Record<string, unknown>
    const original = options.__c
    options.__c = options.__r
    expect(options.__c).toBe(original)
    const failure = parseJson<{code: string; message: string}>(harness.internal.takeTaskFailure()!)
    expect(failure.code).toBe('standard_runtime_options')
    expect(harness.internal.diagnostics().some(line => line.includes('standard_runtime_options'))).toBe(true)
  })

  it('counts blocked effect skips as an empty tick and only blocks the matching generation', async () => {
    const harness = await createHarness(built)
    const view = harness.loadView('hooka')
    harness.sandbox.__refs = {A: {current: null}, B: {current: null}}
    const handler = await openPage(harness, view, 'pa', 'sa')
    const open = (await handler({kind: 'open', value: 'sa'})) as Batch
    await ack(handler, open)
    const log = harness.sandbox.__hookLog as Record<'A', Log>
    harness.rt.setInvocation(62, null, null, false)
    harness.rt.beginFrameTick(JSON.stringify({blockedPages: [{page: 'pa', generation: 1}]}))
    const skipped = parseJson<{touched: unknown[]; pending: boolean; worked: boolean}>(harness.rt.endFrameTick())
    expect(skipped).toEqual({touched: [], pending: false, worked: false})
    expect(log.A.effect).toBe(0)
    expect(harness.internal.diagnostics().some(line => line.includes('limit_exceeded'))).toBe(true)
    // A mismatched blocked generation is ignored; the effect executes normally.
    const second = await createHarness(built)
    const view2 = second.loadView('hooka')
    second.sandbox.__refs = {A: {current: null}, B: {current: null}}
    const handler2 = await openPage(second, view2, 'pa', 'sa')
    const open2 = (await handler2({kind: 'open', value: 'sa'})) as Batch
    await ack(handler2, open2)
    second.rt.setInvocation(63, null, null, false)
    second.rt.beginFrameTick(JSON.stringify({blockedPages: [{page: 'pa', generation: 99}]}))
    const ran = parseJson<{touched: unknown[]; pending: boolean; worked: boolean}>(second.rt.endFrameTick())
    expect(ran.touched).toEqual([{page: 'pa', generation: 1}])
    expect(ran.worked).toBe(true)
    const log2 = second.sandbox.__hookLog as Record<'A', Log>
    expect(log2.A.effect).toBe(1)
  })

  it('reports FramePending for initial, event and timer-added effects, dedupes, and keeps Dirty independent', async () => {
    const harness = await createHarness(built)
    const view = harness.loadView('toggle')
    const beforeOpen = harness.frames.length
    const handler = await openPage(harness, view, 'p1', 's')
    const open = (await handler({kind: 'open', value: 's'})) as Batch
    await ack(handler, open)
    harness.internal.flushPendingNotifications()
    const pendingAfter = (from: number) =>
      harness.frames
        .slice(from)
        .filter(frame => frame.event?.type === 'framePending')
        .map(frame => frame.event!.pages)
    expect(pendingAfter(beforeOpen).some(pages => pages?.some(item => item.page === 'p1' && item.generation === 1))).toBe(true)
    // Multiple notifications without a tick are deduped by signature.
    const beforeDedupe = harness.frames.length
    harness.internal.flushPendingNotifications()
    harness.internal.flushPendingNotifications()
    expect(pendingAfter(beforeDedupe)).toHaveLength(0)
    harness.rt.setInvocation(70, null, null, false)
    harness.beginTick()
    const first = parseJson<{touched: unknown[]; pending: boolean; worked: boolean}>(harness.rt.endFrameTick())
    expect(first.touched).toEqual([{page: 'p1', generation: 1}])
    expect(first.pending).toBe(false)
    expect(first.worked).toBe(true)
    const log = harness.sandbox.__toggleLog as Log
    expect(log).toMatchObject({outer: 1, inner: 0})

    // An event handler that adds an effect reports Dirty and FramePending.
    const action = findAction(open)!
    const beforeEvent = harness.frames.length
    const pressed = (await handler({kind: 'event', action: action.action, value: undefined, revision: open.batch!.revision})) as Batch
    expect(findText(pressed, 'toggle:')).toBe('toggle:s:true')
    await ack(handler, pressed)
    harness.internal.flushPendingNotifications()
    const eventFrames = harness.frames.slice(beforeEvent)
    // The handler's synchronous state change is covered by the event response,
    // so it only needs a frame wake for the newly mounted effect.
    expect(eventFrames.some(frame => frame.event?.type === 'dirty')).toBe(false)
    expect(eventFrames.some(frame => frame.event?.type === 'framePending' && frame.event.pages?.some(item => item.page === 'p1' && item.generation === 1))).toBe(true)
    harness.rt.setInvocation(71, null, null, false)
    harness.beginTick()
    const second = parseJson<{touched: unknown[]; pending: boolean; worked: boolean}>(harness.rt.endFrameTick())
    expect(second.pending).toBe(false)
    expect(log).toMatchObject({outer: 1, inner: 1})

    // A state update with no new effects only reports no frame wake and updates the tree.
    const beforePlain = harness.frames.length
    const state = (await handler({kind: 'state', value: 'plain'})) as Batch
    expect(findText(state, 'toggle:')).toBe('toggle:plain:true')
    await ack(handler, state)
    harness.internal.flushPendingNotifications()
    const plainFrames = harness.frames.slice(beforePlain)
    expect(plainFrames.some(frame => frame.event?.type === 'dirty')).toBe(false)
    expect(plainFrames.some(frame => frame.event?.type === 'framePending')).toBe(false)

    // A timer callback toggling state mounts an effect and reports Dirty and FramePending.
    const timerHarness = await createHarness(built)
    const timerView = timerHarness.loadView('toggle')
    const timerHandler = await openPage(timerHarness, timerView, 'p2', 'timer')
    const timerOpen = (await timerHandler({kind: 'open', value: 'timer'})) as Batch
    await ack(timerHandler, timerOpen)
    timerHarness.rt.setInvocation(72, null, null, false)
    timerHarness.beginTick()
    timerHarness.rt.endFrameTick()
    const timerLog = timerHarness.sandbox.__toggleLog as Log
    expect(timerLog).toMatchObject({outer: 1, inner: 0})
    const scheduled = timerFrames(timerHarness.frames, 'p2')[0]
    expect(scheduled).toBeTruthy()
    const beforeTimer = timerHarness.frames.length
    await runTimerFrame(timerHarness, scheduled)
    timerHarness.internal.flushPendingNotifications()
    const timerFramesAfter = timerHarness.frames.slice(beforeTimer)
    expect(timerFramesAfter.some(frame => frame.event?.type === 'dirty' && frame.event.page === 'p2' && frame.event.generation === 1)).toBe(true)
    expect(timerFramesAfter.some(frame => frame.event?.type === 'framePending' && frame.event.pages?.some(item => item.page === 'p2' && item.generation === 1))).toBe(true)
    timerHarness.rt.setInvocation(73, null, null, false)
    timerHarness.beginTick()
    const timerTick = parseJson<{touched: unknown[]; pending: boolean; worked: boolean}>(timerHarness.rt.endFrameTick())
    expect(timerTick.touched).toEqual([{page: 'p2', generation: 1}])
    expect(timerTick.worked).toBe(true)
    expect(timerLog.inner).toBe(1)
  })

  it('keeps the worker and stable tree alive across effect errors, rejections, cleanup errors and frame catch routing', async () => {
    const harness = await createHarness(built)
    const view = harness.loadView('errors')
    const handler = await openPage(harness, view, 'p1', 'throw')
    const open = (await handler({kind: 'open', value: 'throw'})) as Batch
    await ack(handler, open)
    harness.rt.setInvocation(73, null, null, false)
    harness.beginTick()
    const throwing = parseJson<{touched: unknown[]; worked: boolean}>(harness.rt.endFrameTick())
    expect(throwing.worked).toBe(true)
    expect(throwing.touched).toEqual([{page: 'p1', generation: 1}])
    expect(harness.internal.diagnostics().some(line => line.includes('effect_error'))).toBe(true)
    expect(harness.internal.pageFailed('p1')).toBe(false)

    const rejected = (await handler({kind: 'state', value: 'reject'})) as Batch
    expect(findText(rejected, 'errors:')).toBe('errors:reject')
    await ack(handler, rejected)
    harness.rt.setInvocation(74, null, null, false)
    harness.beginTick()
    harness.rt.endFrameTick()
    await harness.runMicrotasks()
    expect(harness.internal.diagnostics().some(line => line.includes('effect_rejected'))).toBe(true)

    // A layout/render throw during a frame commit is routed to the host catch once and logged.
    const log = harness.sandbox.__errorsLog as Log
    expect(log.effect).toBe(2)
    const cleanupState = (await handler({kind: 'state', value: 'cleanup'})) as Batch
    await ack(handler, cleanupState)
    harness.rt.setInvocation(75, null, null, false)
    harness.beginTick()
    harness.rt.endFrameTick()
    const end = (await handler({kind: 'state', value: 'end'})) as Batch
    expect(findText(end, 'errors:')).toBe('errors:end')
    await ack(handler, end)
    harness.rt.setInvocation(76, null, null, false)
    harness.beginTick()
    const cleanupTick = parseJson<{worked: boolean; touched: unknown[]}>(harness.rt.endFrameTick())
    expect(cleanupTick.worked).toBe(true)
    expect(cleanupTick.touched).toEqual([{page: 'p1', generation: 1}])
    expect(harness.internal.diagnostics().some(line => line.includes('cleanup_error'))).toBe(true)
    expect(harness.internal.pageFailed('p1')).toBe(false)
    expect(log.cleanup).toBeGreaterThanOrEqual(1)
    const finalState = (await handler({kind: 'state', value: 'ok'})) as Batch
    expect(findText(finalState, 'errors:')).toBe('errors:ok')
    await ack(handler, finalState)
  })

  it('fails the current task when injected options wrappers are tampered with, including mixed chain kinds', async () => {
    const harness = await createHarness(built)
    harness.loadView('hooka')
    const options = harness.preact.options as Record<string, unknown>
    for (const name of ['requestAnimationFrame', 'debounceRendering', '__h']) {
      const descriptor = Object.getOwnPropertyDescriptor(options, name)!
      expect(descriptor.writable).toBe(false)
      expect(descriptor.configurable).toBe(false)
      expect(typeof descriptor.value).toBe('function')
    }
    const originalCommit = options.__c
    const failure = (() => {
      try {
        options.__c = options.__r
        return harness.internal.takeTaskFailure()
      } catch (error) {
        return `threw:${String(error)}`
      }
    })()
    expect(options.__c).toBe(originalCommit)
    expect(failure).toBeTruthy()
    if (failure && failure.startsWith('{')) {
      expect(parseJson<{code: string}>(failure).code).toBe('standard_runtime_options')
    } else {
      expect(failure).toContain('standard_runtime_options')
    }
    // Non-function replacement and arbitrary unmarked function also fail closed.
    options.__c = 'not-a-function'
    const second = harness.internal.takeTaskFailure()
    if (second) expect(parseJson<{code: string}>(second).code).toBe('standard_runtime_options')
    expect(options.__c).toBe(originalCommit)
  })

  it('keeps marked pages isolated from later unmarked entry evaluation and blocks no-hooks entries only after contamination', async () => {
    const harness = await createHarness(built)
    const view = harness.loadView('hooka')
    harness.sandbox.__refs = {A: {current: null}}
    const handler = await openPage(harness, view, 'p', 's')
    const open = (await handler({kind: 'open', value: 's'})) as Batch
    await ack(handler, open)
    expect(harness.internal.pendingFrame()).toBe(true)
    // Evaluating an unmarked legacy entry afterwards contaminates and cancels P without calling its chain.
    const legacy = harness.loadRaw(`module.exports.default = async function() { return async () => null }`)
    expect(typeof legacy).toBe('function')
    expect(harness.internal.pageFailed('p')).toBe(true)
    expect(harness.internal.pendingFrame()).toBe(false)
    expect(harness.internal.diagnostics().some(line => line.includes('standard_runtime_contaminated'))).toBe(true)
    harness.rt.setInvocation(77, null, null, false)
    harness.beginTick()
    const tick = parseJson<{touched: unknown[]; pending: boolean; worked: boolean}>(harness.rt.endFrameTick())
    expect(tick).toEqual({touched: [], pending: false, worked: false})
    const log = harness.sandbox.__hookLog as Record<'A', Log>
    expect(log.A.effect).toBe(0)
    expect(log.A.layoutCleanup).toBe(0)
    // Opening any further marked standard page is rejected until the worker is rebuilt.
    const fresh = harness.loadView('hookb')
    harness.rt.setInvocation(78, 'p2', 1, true)
    harness.rt.activatePage('p2', 1)
    await expect(fresh('p2', 'x')).rejects.toThrow()
    // An unmarked entry that throws after partially mutating options still contaminates.
    const second = await createHarness(built)
    second.loadView('hooka')
    expect(() =>
      second.loadRaw(`
        const preact = require('preact')
        try { preact.options.debounceRendering = () => {} } catch {}
        throw new Error('old entry failed during evaluation')
      `)
    ).toThrow('old entry failed during evaluation')
    expect(second.internal.diagnostics().some(line => line.includes('standard_runtime_contaminated'))).toBe(true)
    const markedAfterError = second.loadView('hookb')
    second.rt.setInvocation(79, 'p3', 1, true)
    second.rt.activatePage('p3', 1)
    await expect(markedAfterError('p3', 'x')).rejects.toThrow()
  })
})
