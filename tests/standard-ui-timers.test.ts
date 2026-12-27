import {readFile} from 'node:fs/promises'
import {createContext, runInContext} from 'node:vm'
import {describe, expect, it} from 'vitest'

const source = await readFile(new URL('../src-tauri/src/plugin_runtime/standard_ui.mjs', import.meta.url), 'utf8')
type Frame = {type: string; id: number; method?: string; args?: unknown[]}
type TimerRecord = {id: number; page: string; phase: string}
type PluginApi = {
  setTimeout: (callback: unknown, millis?: unknown, ...args: unknown[]) => number
  clearTimeout: (id: unknown) => void
  setInvocation: (invocation: number | null, page?: string | null) => void
  activatePage: (page: string) => void
  suspendPage: (page: string) => void
  closePage: (page: string) => void
  count: () => number
  cancelPending: (code: string, message: string) => number
  runTimer: (id: number) => Promise<unknown>
  timers: Map<number, TimerRecord>
  pageStates: Map<string, string>
}
const script = `${source.replace(/^export function /gm, 'function ')}
;globalThis.__plugin = {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInvocation,
  complete,
  cancelPending,
  count,
  resolved,
  activatePage,
  suspendPage,
  closePage,
  runTimer,
  timers,
  pageStates
}`
const code = `(() => {${script}})()`

function createRuntime() {
  const frames: Frame[] = []
  let nextId = 0
  let failNext = false
  const sandbox: Record<string, unknown> = {
    __bilimusicNextCallId: () => ++nextId,
    __bilimusicStandardSend: (frame: string) => {
      if (failNext) {
        failNext = false
        throw new Error('transport failed')
      }
      frames.push(JSON.parse(frame) as Frame)
    }
  }
  const context = createContext(sandbox)
  // eslint-disable-next-line sonarjs/code-eval -- evaluates the checked-in standard UI runtime in an isolated VM context.
  runInContext(code, context)
  const api = sandbox.__plugin as PluginApi
  const reset = () => {
    api.timers.clear()
    api.pageStates.clear()
    api.setInvocation(null, null)
    frames.length = 0
    failNext = false
  }
  return {
    api,
    frames,
    context,
    sandbox,
    reset,
    failNext() {
      failNext = true
    }
  }
}

function setup(runtime: ReturnType<typeof createRuntime>, page = 'p1') {
  runtime.api.activatePage(page)
  runtime.api.setInvocation(1, page)
}

function errorCode(error: unknown): string | undefined {
  return (error as {code?: string})?.code
}

function setFrames(frames: Frame[]): {id: number; duration: number}[] {
  return frames.filter(frame => frame.type === 'call' && frame.method === '$timerSet').map(frame => ({id: frame.args?.[0] as number, duration: frame.args?.[1] as number}))
}

describe('standard page timers', () => {
  it('exposes only one-shot timers and normalizes delays and arguments', async () => {
    const runtime = createRuntime()
    setup(runtime)
    // eslint-disable-next-line sonarjs/code-eval -- checks globals of the isolated standard page VM context.
    expect(runInContext('typeof setInterval', runtime.context)).toBe('undefined')
    let typeError: unknown
    try {
      runtime.api.setTimeout('nope' as unknown as () => void, 0)
    } catch (error) {
      typeError = error
    }
    expect(typeError).toMatchObject({name: 'TypeError', message: 'Timer callback must be a function'})
    expect(runtime.api.timers.size).toBe(0)

    const calls: unknown[][] = []
    for (const millis of [10, -5, 20000, Number.NaN, 12.9, undefined, Number.POSITIVE_INFINITY]) {
      runtime.api.setTimeout((...args: unknown[]) => calls.push(args), millis, 'a', 2)
    }
    expect(setFrames(runtime.frames).map(frame => frame.duration)).toEqual([10, 0, 15000, 0, 12, 0, 15000])
    expect(setFrames(runtime.frames).map(frame => frame.id)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(runtime.api.timers.size).toBe(7)
    expect(await runtime.api.runTimer(1)).toBeNull()
    expect(calls).toEqual([['a', 2]])
    expect(runtime.api.timers.has(1)).toBe(false)
    expect(await runtime.api.runTimer(1)).toBeNull()
    expect(calls).toHaveLength(1)
  })

  it('awaits async callbacks and releases quota when they settle or throw', async () => {
    const runtime = createRuntime()
    setup(runtime)
    let finish: (value: string) => void = (_value: string) => undefined
    const pending = runtime.api.setTimeout(() => new Promise<string>(resolve => (finish = resolve)), 0)
    let settled = false
    const running = runtime.api.runTimer(pending).then(value => {
      settled = true
      return value
    })
    // A running callback still counts against the active quota.
    for (let id = 2; id <= 16; id++) runtime.api.setTimeout(() => undefined, 1000)
    let limit: unknown
    try {
      runtime.api.setTimeout(() => undefined, 1000)
    } catch (error) {
      limit = error
    }
    expect(errorCode(limit)).toBe('limit_exceeded')
    expect(settled).toBe(false)
    finish('ok')
    expect(await running).toBeNull()
    expect(runtime.api.timers.has(pending)).toBe(false)
    expect(runtime.api.setTimeout(() => undefined, 1000)).toBeGreaterThan(pending)
    for (const id of [...runtime.api.timers.keys()]) runtime.api.clearTimeout(id)

    const throwing = runtime.api.setTimeout(() => {
      throw Object.assign(new Error('boom'), {code: 'busy'})
    }, 0)
    let thrown: unknown
    try {
      await runtime.api.runTimer(throwing)
    } catch (error) {
      thrown = error
    }
    expect(errorCode(thrown)).toBe('busy')
    expect(runtime.api.timers.has(throwing)).toBe(false)

    const rejecting = runtime.api.setTimeout(() => Promise.reject(Object.assign(new Error('bad'), {code: 'offline'})), 0)
    let rejected: unknown
    try {
      await runtime.api.runTimer(rejecting)
    } catch (error) {
      rejected = error
    }
    expect(errorCode(rejected)).toBe('offline')
    expect(runtime.api.timers.has(rejecting)).toBe(false)
  })

  it('clears idempotently and leaves no partial registration on transport failure', () => {
    const runtime = createRuntime()
    setup(runtime)
    const first = runtime.api.setTimeout(() => undefined, 50)
    runtime.api.clearTimeout(first)
    runtime.api.clearTimeout(first)
    runtime.api.clearTimeout(999)
    const clears = runtime.frames.filter(frame => frame.method === '$timerClear')
    expect(clears).toHaveLength(1)
    expect(clears[0].args).toEqual([first])
    expect(runtime.api.timers.size).toBe(0)

    runtime.frames.length = 0
    runtime.failNext()
    expect(() => runtime.api.setTimeout(() => undefined, 0)).toThrow('transport failed')
    expect(runtime.api.timers.size).toBe(0)
    expect(runtime.frames).toHaveLength(0)
    const next = runtime.api.setTimeout(() => undefined, 0)
    expect(runtime.api.timers.size).toBe(1)
    expect(runtime.api.timers.get(next)?.phase).toBe('pending')

    // A failed clear keeps the timer registered rather than silently dropping it.
    runtime.failNext()
    runtime.api.clearTimeout(next)
    expect(runtime.api.timers.has(next)).toBe(true)
    // A running timer cannot clear itself.
    const runningFrames = runtime.frames.length
    let runningId = 0
    runningId = runtime.api.setTimeout(() => runtime.api.clearTimeout(runningId), 0)
    void runtime.api.runTimer(runningId)
    expect(runtime.frames.slice(runningFrames).filter(frame => frame.method === '$timerClear')).toHaveLength(0)
    expect(runtime.api.timers.has(runningId)).toBe(false)
  })

  it('enforces per-page 16 and per-plugin 32 active timers', () => {
    const runtime = createRuntime()
    setup(runtime, 'p1')
    for (let count = 0; count < 16; count++) runtime.api.setTimeout(() => undefined, 1000)
    expect(runtime.api.timers.size).toBe(16)
    const before = runtime.frames.length
    let perPage: unknown
    try {
      runtime.api.setTimeout(() => undefined, 1000)
    } catch (error) {
      perPage = error
    }
    expect(errorCode(perPage)).toBe('limit_exceeded')
    expect(runtime.api.timers.size).toBe(16)
    expect(runtime.frames).toHaveLength(before)

    const first = setFrames(runtime.frames)[0].id
    runtime.api.clearTimeout(first)
    expect(runtime.api.setTimeout(() => undefined, 1000)).toBeGreaterThan(0)
    expect(runtime.api.timers.size).toBe(16)

    runtime.api.activatePage('p2')
    runtime.api.setInvocation(2, 'p2')
    for (let count = 0; count < 16; count++) runtime.api.setTimeout(() => undefined, 1000)
    expect(runtime.api.timers.size).toBe(32)
    runtime.api.activatePage('p3')
    runtime.api.setInvocation(3, 'p3')
    let perPlugin: unknown
    try {
      runtime.api.setTimeout(() => undefined, 1000)
    } catch (error) {
      perPlugin = error
    }
    expect(errorCode(perPlugin)).toBe('limit_exceeded')
    expect(runtime.api.timers.size).toBe(32)

    const p1Timer = [...runtime.api.timers.values()].find(timer => timer.page === 'p1')!.id
    runtime.api.setInvocation(4, 'p1')
    runtime.api.clearTimeout(p1Timer)
    runtime.api.setInvocation(3, 'p3')
    expect(runtime.api.setTimeout(() => undefined, 1000)).toBeGreaterThan(0)
    expect(runtime.api.timers.size).toBe(32)
  })

  it('revokes timers and rejects stale timer registration on suspend and close', async () => {
    const runtime = createRuntime()
    setup(runtime, 'p1')
    let fired = 0
    const one = runtime.api.setTimeout(() => fired++, 10)
    const two = runtime.api.setTimeout(() => fired++, 10)
    runtime.api.suspendPage('p1')
    expect(runtime.api.timers.size).toBe(0)
    expect(runtime.api.pageStates.get('p1')).toBe('suspended')
    expect(runtime.frames.filter(frame => frame.method === '$timerClear').map(frame => frame.args)).toEqual([[one], [two]])
    expect(await runtime.api.runTimer(one)).toBeNull()
    expect(fired).toBe(0)
    let stale: unknown
    try {
      runtime.api.setTimeout(() => undefined, 0)
    } catch (error) {
      stale = error
    }
    expect(errorCode(stale)).toBe('stale_context')
    // Scanning a new page's invocation must not activate the suspended page.
    runtime.api.setInvocation(2, 'p2')
    runtime.api.activatePage('p2')
    runtime.api.setTimeout(() => undefined, 0)
    runtime.api.suspendPage('p1')
    runtime.api.setInvocation(3, 'p1')
    expect(() => runtime.api.setTimeout(() => undefined, 0)).toThrowError()
    runtime.api.activatePage('p1')
    const revived = runtime.api.setTimeout(() => fired++, 0)
    expect(runtime.api.timers.has(revived)).toBe(true)
    runtime.api.closePage('p1')
    runtime.api.suspendPage('p1')
    expect(runtime.api.pageStates.has('p1')).toBe(false)
    expect([...runtime.api.timers.values()].filter(timer => timer.page === 'p1')).toHaveLength(0)
    expect([...runtime.api.timers.values()].filter(timer => timer.page === 'p2')).toHaveLength(1)
    let closedStale: unknown
    try {
      runtime.api.setTimeout(() => undefined, 0)
    } catch (error) {
      closedStale = error
    }
    expect(errorCode(closedStale)).toBe('stale_context')
    expect(await runtime.api.runTimer(revived)).toBeNull()
    expect(fired).toBe(0)
  })

  it('drops a pending timer without firing when its page is no longer active', async () => {
    const runtime = createRuntime()
    setup(runtime, 'p1')
    let fired = 0
    const id = runtime.api.setTimeout(() => fired++, 0)
    // Simulate a timer job that reaches the worker after suspension without a
    // local clear frame (for example a stale host dispatch).
    runtime.api.pageStates.set('p1', 'suspended')
    expect(await runtime.api.runTimer(id)).toBeNull()
    expect(runtime.api.timers.has(id)).toBe(false)
    expect(fired).toBe(0)
  })

  it('checks limits after coercion and never exposes the timer record as this', async () => {
    const runtime = createRuntime()
    setup(runtime)
    const receivers: unknown[] = []
    const first = runtime.api.setTimeout(function (this: unknown) {
      receivers.push(this)
    }, 0)
    for (let i = 1; i < 15; i++) runtime.api.setTimeout(() => {}, 20)
    const delay = {
      valueOf() {
        runtime.api.setTimeout(() => {}, 10)
        return 1
      }
    }
    expect(() => runtime.api.setTimeout(() => {}, delay)).toThrow(expect.objectContaining({code: 'limit_exceeded'}))
    expect(setFrames(runtime.frames)).toHaveLength(16)
    await runtime.api.runTimer(first)
    expect(receivers).toEqual([undefined])
  })

  it('revokes only the cancelled owner and keeps other jobs on the page live', async () => {
    const runtime = createRuntime()
    setup(runtime)
    const calls: string[] = []
    const first = runtime.api.setTimeout(() => calls.push('first'), 10)
    runtime.api.setInvocation(2, 'p1')
    const second = runtime.api.setTimeout(() => calls.push('second'), 10)
    runtime.api.setInvocation(1, 'p1')
    expect(runtime.api.count()).toBe(1)
    runtime.api.cancelPending('cancelled', 'cancelled')
    expect(runtime.api.count()).toBe(0)
    expect(() => runtime.api.setTimeout(() => {}, 0)).toThrow()
    runtime.api.setInvocation(3, 'p1')
    await runtime.api.runTimer(first)
    await runtime.api.runTimer(second)
    expect(calls).toEqual(['second'])
    expect(runtime.api.timers.size).toBe(0)
  })

  it('releases a pending callback and its nested timers on timeout', async () => {
    const runtime = createRuntime()
    setup(runtime)
    const parent = runtime.api.setTimeout(() => new Promise(resolve => runtime.api.setTimeout(resolve, 10)), 0)
    runtime.api.setInvocation(2, 'p1')
    void runtime.api.runTimer(parent)
    expect(runtime.api.count()).toBe(2)
    runtime.api.cancelPending('timeout', 'timeout')
    expect(runtime.api.timers.size).toBe(0)
    expect(runtime.frames.filter(frame => frame.method === '$timerClear')).toHaveLength(2)
  })

  it('rejects timer registration without an active page context', () => {
    const runtime = createRuntime()
    runtime.api.setInvocation(1, null)
    let missing: unknown
    try {
      runtime.api.setTimeout(() => undefined, 0)
    } catch (error) {
      missing = error
    }
    expect(errorCode(missing)).toBe('stale_context')
    runtime.api.activatePage('p1')
    runtime.api.setInvocation(1, 'p1')
    expect(runtime.api.setTimeout(() => undefined, 0)).toBe(1)
  })
})
