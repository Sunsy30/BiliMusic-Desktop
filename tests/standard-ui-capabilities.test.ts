import '../scripts/test-guard.mjs'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'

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
const runtime = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
const state = runtime.__state() as SessionState
function reset() {
  frames.length = 0
  failNext = false
  runtime.setInvocation(null)
}
function frameAt(index: number): Frame {
  const frame = frames.at(index)
  assert.ok(frame)
  return frame
}
function bucketAt(invocation: number): Set<number> {
  const ids = state.buckets.get(invocation)
  assert.ok(ids)
  return ids
}

test('completed standard page requests release their invocation bucket', async () => {
  reset()
  for (let invocation = 1; invocation <= 1000; invocation++) {
    runtime.setInvocation(invocation)
    const pending = runtime.request('host.getInfo', [])
    const call = frameAt(-1)
    assert.equal(call.type, 'call')
    assert.equal(call.id, invocation)
    assert.equal(runtime.complete(call.id, true, '{"platform":"ok"}'), true)
    assert.equal((await pending).platform, 'ok')
  }
  assert.equal(state.pending.size, 0)
  assert.equal(state.buckets.size, 0)
  assert.equal(runtime.count(), 0)
})

test('failed and unsent standard page requests clean buckets without dropping siblings', async () => {
  reset()
  runtime.setInvocation(1)
  const rejected = runtime.request('host.getInfo', [])
  const sibling = runtime.request('workspace.getAppearance', [])
  const first = frameAt(0)
  const second = frameAt(1)
  assert.equal(state.buckets.size, 1)
  assert.equal(bucketAt(1).size, 2)
  assert.equal(runtime.complete(first.id, false, '{"code":"permission_denied","message":"denied"}'), true)
  await assert.rejects(rejected, error => (error as {code?: string}).code === 'permission_denied')
  assert.equal(state.pending.size, 1)
  assert.equal(state.buckets.size, 1)
  assert.deepEqual([...bucketAt(1)], [second.id])
  assert.equal(runtime.complete(second.id, true, '{"theme":"dark"}'), true)
  assert.equal((await sibling).theme, 'dark')
  assert.equal(state.pending.size, 0)
  assert.equal(state.buckets.size, 0)

  runtime.setInvocation(2)
  failNext = true
  const unsent = runtime.request('host.getInfo', [])
  await assert.rejects(unsent, /transport failed/)
  assert.equal(state.pending.size, 0)
  assert.equal(state.buckets.size, 0)
  assert.equal(runtime.count(), 0)
})

test('cancelPending releases only the active invocation and late completes stay discarded', async () => {
  reset()
  runtime.setInvocation(10)
  const kept = runtime.request('host.getInfo', [])
  const keptCall = frameAt(-1)
  runtime.setInvocation(11)
  const cancelledA = runtime.request('host.getInfo', [])
  const cancelledB = runtime.request('workspace.getAppearance', [])
  const cancelledCalls = [frameAt(-2), frameAt(-1)]
  assert.equal(state.buckets.size, 2)
  assert.equal(bucketAt(11).size, 2)
  const before = frames.length
  assert.equal(runtime.cancelPending('cancelled', 'stopped'), 2)
  await assert.rejects(cancelledA, error => (error as {code?: string}).code === 'cancelled')
  await assert.rejects(cancelledB, error => (error as {code?: string}).code === 'cancelled')
  const cancels = frames.slice(before)
  assert.equal(cancels.length, 2)
  assert.deepEqual(
    cancels.map(frame => [frame.type, frame.id]),
    cancelledCalls.map(frame => ['cancel', frame.id])
  )
  assert.equal(state.buckets.has(11), false)
  assert.equal(bucketAt(10).size, 1)
  assert.equal(state.pending.size, 1)
  assert.equal(runtime.complete(cancelledCalls[0].id, true, '{"platform":"late"}'), false)
  assert.equal(state.buckets.size, 1)
  assert.equal(runtime.complete(keptCall.id, true, '{"platform":"kept"}'), true)
  assert.equal((await kept).platform, 'kept')
  assert.equal(state.pending.size, 0)
  assert.equal(state.buckets.size, 0)
})
