import assert from 'node:assert/strict'
import {test} from 'vitest'
import {floatingPublisher, floatingReceiver} from '../src/features/lyrics/floatingTransport'
import type {FloatingFrame} from '../src/services/floatingLyrics'
const lines = Array.from({length: 6000}, (_, i) => ({text: 'Verse ' + i, timeMs: i * 1500}))
const frame = {id: 'a', title: 'Title', artist: 'Artist', position: 1, rate: 1, playing: true, theme: 'dark', lines, biasMs: 0, capturedAt: 12345}
test('each subscriber sends content once, including after reset, and calibrates without lyric copies', () => {
  for (const pub of [floatingPublisher(), floatingPublisher()]) {
    assert.equal(pub.packet(frame, 1, 's').lines?.length, 6000)
    const clock = pub.packet({...frame, position: 30, rate: 2}, 1, 's')
    assert.equal(clock.clockOnly, true)
    assert.ok(JSON.stringify(clock).length < 180)
    assert.equal(pub.packet({...frame, playing: false, theme: 'light', biasMs: 350}, 1, 's').lines, undefined)
    assert.equal(pub.packet({...frame, lines: []}, 2, 's').lines?.length, 0)
    pub.reset()
    assert.equal(pub.packet(frame, 1, 's').lines?.length, 6000)
  }
})
test('stale snapshot and clock cannot replace a newer timeline', async () => {
  const got: FloatingFrame[] = []
  const receive = floatingReceiver(f => got.push(f))
  const old = {...frame, contentVersion: 1, delivery: 1}
  receive({clockOnly: true, contentVersion: 1, delivery: 2}, async () => old)
  receive({...frame, lines: [], contentVersion: 3, delivery: 3})
  await Promise.resolve()
  receive(old)
  receive({clockOnly: true, contentVersion: 1, delivery: 4})
  receive({clockOnly: true, contentVersion: 3, delivery: 5, position: 9})
  assert.equal(got.length, 2)
  assert.equal(got.at(-1)?.position, 9)
  assert.deepEqual(got.at(-1)?.lines, [])
})

test('paused seek and style received during subscribe survive a delayed snapshot', async () => {
  const got: FloatingFrame[] = []
  const receive = floatingReceiver(f => got.push(f))
  const snapshot = async () => ({...frame, delivery: 1, contentVersion: 1})
  receive({clockOnly: true, position: 20, playing: false, contentVersion: 1, delivery: 3}, snapshot)
  receive({...frame, lines: undefined, theme: 'light', contentVersion: 1, delivery: 2}, snapshot)
  await Promise.resolve()
  assert.equal(got.length, 1)
  assert.equal(got[0].playing, false)
  assert.equal(got[0].theme, 'light')
  assert.equal(got[0].position, 20)
  receive({clockOnly: true, position: 50, contentVersion: 2, delivery: 4})
  receive({...frame, id: 'c', delivery: 5, contentVersion: 3})
  assert.equal(got.at(-1)?.position, 1)
})

test('a new paused song can recover when the shared initial request still returns the previous song', async () => {
  const got: FloatingFrame[] = []
  const receive = floatingReceiver(f => got.push(f))
  let calls = 0
  receive({clockOnly: true, contentVersion: 2, delivery: 3, position: 42, playing: false}, async () => {
    calls++
    return calls === 1 ? {...frame, delivery: 1, contentVersion: 1} : {...frame, id: 'b', delivery: 2, contentVersion: 2}
  })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(calls, 2)
  assert.deepEqual(
    got.map(f => [f.id, f.position, f.playing]),
    [['b', 42, false]]
  )
})
