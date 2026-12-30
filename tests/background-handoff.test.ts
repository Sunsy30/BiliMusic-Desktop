import {expect, test} from 'vitest'
import {canDestroy, sameOwner, sameViewOwner, saveForeground} from '../src/runtime/backgroundHandoff'

const owner = {epoch: 2, document: 'doc', session: 's', engine: 'e', revision: 3, track: 't'}
const home = {route: '此刻', anchor: 123, search: '', interactive: false, video: false, editing: false, plugin: false}
test('only replayable surfaces are eligible and the anchor cannot cross owners', () => {
  const saved = saveForeground(owner, home)!
  expect(saved.anchor).toBe(123)
  expect(sameOwner(saved, owner)).toBe(true)
  for (const key of Object.keys(owner)) expect(sameOwner(saved, {...owner, [key]: null})).toBe(false)
  expect(sameViewOwner(saved, {epoch: 2, document: 'doc', route: '此刻'})).toBe(true)
  expect(sameViewOwner(saved, {epoch: 3, document: 'doc', route: '此刻'})).toBe(false)
  expect(sameViewOwner(saved, {epoch: 2, document: 'other', route: '此刻'})).toBe(false)
  expect(sameViewOwner(saved, {epoch: 2, document: 'doc', route: '探索'})).toBe(false)
  for (const patch of [{route: '设置'}, {search: 'text'}, {interactive: true}, {video: true}, {editing: true}, {plugin: true}]) expect(saveForeground(owner, {...home, ...patch})).toBeUndefined()
})
test('background work and page-owned bridges veto destruction even for native audio', () => {
  for (const work of ['download', 'sync', 'renew', 'grant', 'draft', 'subtitle', 'page']) expect(canDestroy(['localPlayback'], [work])).toBe(false)
  expect(canDestroy(['cloudSync', 'extensionHost'], [])).toBe(false)
})

import {vi} from 'vitest'
import {trayGrace} from '../src/runtime/trayGrace'
test.each([30, 120])('recall during the %i second grace or pending receipt invalidates release', async seconds => {
  vi.useFakeTimers()
  try {
    const saved = saveForeground(owner, home)!
    let finish!: (v: boolean) => void
    const wait = new Promise<boolean>(resolve => {
      finish = resolve
    })
    const change = vi.fn(),
      confirm = vi.fn(() => wait)
    const grace = trayGrace(() => saved, confirm, change)
    grace.hide(seconds)
    await vi.advanceTimersByTimeAsync(seconds * 1000 - 1)
    expect(confirm).not.toHaveBeenCalled()
    grace.wake()
    await vi.advanceTimersByTimeAsync(1)
    expect(confirm).not.toHaveBeenCalled()
    grace.hide(seconds)
    await vi.advanceTimersByTimeAsync(seconds * 1000)
    grace.wake()
    finish(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(change).not.toHaveBeenCalledWith(saved)
    grace.hide(seconds)
    await vi.advanceTimersByTimeAsync(seconds * 1000)
    expect(change).toHaveBeenLastCalledWith(saved)
  } finally {
    vi.useRealTimers()
  }
})

test('replacement, stale and missing documents cannot claim cold startup', async () => {
  const {firstHostDocument} = await import('../src/shared/documentSession')
  try {
    vi.stubGlobal('__BM_FIRST_DOCUMENT__', 'initial')
    vi.stubGlobal('__BM_DOCUMENT__', 'initial')
    expect(await firstHostDocument()).toBe(true)
    vi.stubGlobal('__BM_DOCUMENT__', 'reconnected')
    expect(await firstHostDocument()).toBe(false)
    vi.stubGlobal('__BM_DOCUMENT__', undefined)
    expect(await firstHostDocument()).toBe(false)
  } finally {
    vi.unstubAllGlobals()
  }
})
