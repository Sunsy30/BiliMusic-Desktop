import {readFile} from 'node:fs/promises'
import {describe, expect, it} from 'vitest'

const source = await readFile(new URL('../src-tauri/src/plugin_runtime/standard_ui.mjs', import.meta.url), 'utf8')
type Frame = {type: string; id: number; method?: string}
type SessionState = {pending: Map<number, unknown>; buckets: Map<number | null, Set<number>>}
const frames: Frame[] = []
let nextId = 0
let failNext = false
const scope = globalThis as unknown as Record<string, unknown>
scope.__bilimusicNextCallId = () => ++nextId
scope.__bilimusicStandardSend = (frame: string) => {
  if (failNext) {
    failNext = false
    throw new Error('transport failed')
  }
  frames.push(JSON.parse(frame) as Frame)
}
const code = `${source}\nexport function __state() { return {pending, buckets} }\n`
const originalTimers = {
  setTimeout: Object.getOwnPropertyDescriptor(globalThis, 'setTimeout'),
  clearTimeout: Object.getOwnPropertyDescriptor(globalThis, 'clearTimeout')
}
const runtime = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
for (const key of ['setTimeout', 'clearTimeout'] as const) {
  const descriptor = originalTimers[key]
  if (descriptor) Object.defineProperty(globalThis, key, descriptor)
}
const state = runtime.__state() as SessionState

function reset() {
  frames.length = 0
  failNext = false
  runtime.setInvocation(null)
}
function frameAt(index: number): Frame {
  const frame = frames.at(index)
  expect(frame).toBeDefined()
  return frame as Frame
}
function bucketAt(invocation: number): Set<number> {
  const ids = state.buckets.get(invocation)
  expect(ids).toBeDefined()
  return ids as Set<number>
}
async function rejectionCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
  } catch (error) {
    return (error as {code?: string}).code
  }
  return undefined
}

describe('standard page capability requests', () => {
  it('completed standard page requests release their invocation bucket', async () => {
    reset()
    for (let invocation = 1; invocation <= 1000; invocation++) {
      runtime.setInvocation(invocation)
      const pending = runtime.request('host.getInfo', [])
      const call = frameAt(-1)
      expect(call.type).toBe('call')
      expect(call.id).toBe(invocation)
      expect(runtime.complete(call.id, true, '{"platform":"ok"}')).toBe(true)
      expect((await pending).platform).toBe('ok')
    }
    expect(state.pending.size).toBe(0)
    expect(state.buckets.size).toBe(0)
    expect(runtime.count()).toBe(0)
  })

  it('failed and unsent standard page requests clean buckets without dropping siblings', async () => {
    reset()
    runtime.setInvocation(1)
    const rejected = runtime.request('host.getInfo', [])
    const sibling = runtime.request('workspace.getAppearance', [])
    const first = frameAt(0)
    const second = frameAt(1)
    expect(state.buckets.size).toBe(1)
    expect(bucketAt(1).size).toBe(2)
    expect(runtime.complete(first.id, false, '{"code":"permission_denied","message":"denied"}')).toBe(true)
    expect(await rejectionCode(rejected)).toBe('permission_denied')
    expect(state.pending.size).toBe(1)
    expect(state.buckets.size).toBe(1)
    expect([...bucketAt(1)]).toEqual([second.id])
    expect(runtime.complete(second.id, true, '{"theme":"dark"}')).toBe(true)
    expect((await sibling).theme).toBe('dark')
    expect(state.pending.size).toBe(0)
    expect(state.buckets.size).toBe(0)

    runtime.setInvocation(2)
    failNext = true
    const unsent = runtime.request('host.getInfo', [])
    await expect(unsent).rejects.toThrow('transport failed')
    expect(state.pending.size).toBe(0)
    expect(state.buckets.size).toBe(0)
    expect(runtime.count()).toBe(0)
  })

  it('cancelPending releases only the active invocation and late completes stay discarded', async () => {
    reset()
    runtime.setInvocation(10)
    const kept = runtime.request('host.getInfo', [])
    const keptCall = frameAt(-1)
    runtime.setInvocation(11)
    const cancelledA = runtime.request('host.getInfo', [])
    const cancelledB = runtime.request('workspace.getAppearance', [])
    const cancelledCalls = [frameAt(-2), frameAt(-1)]
    expect(state.buckets.size).toBe(2)
    expect(bucketAt(11).size).toBe(2)
    const before = frames.length
    expect(runtime.cancelPending('cancelled', 'stopped')).toBe(2)
    expect(await rejectionCode(cancelledA)).toBe('cancelled')
    expect(await rejectionCode(cancelledB)).toBe('cancelled')
    const cancels = frames.slice(before)
    expect(cancels).toHaveLength(2)
    expect(cancels.map(frame => [frame.type, frame.id])).toEqual(cancelledCalls.map(frame => ['cancel', frame.id]))
    expect(state.buckets.has(11)).toBe(false)
    expect(bucketAt(10).size).toBe(1)
    expect(state.pending.size).toBe(1)
    expect(runtime.complete(cancelledCalls[0].id, true, '{"platform":"late"}')).toBe(false)
    expect(state.buckets.size).toBe(1)
    expect(runtime.complete(keptCall.id, true, '{"platform":"kept"}')).toBe(true)
    expect((await kept).platform).toBe('kept')
    expect(state.pending.size).toBe(0)
    expect(state.buckets.size).toBe(0)
  })
})
