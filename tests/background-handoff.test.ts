import {expect, test} from 'vitest'
import {canDestroy, sameOwner, saveForeground} from '../src/runtime/backgroundHandoff'

const owner = {epoch: 2, document: 'doc', session: 's', engine: 'e', revision: 3, track: 't'}
const home = {route: '此刻', anchor: 123, search: '', interactive: false, video: false, editing: false, plugin: false}
test('only replayable surfaces are eligible and the anchor cannot cross owners', () => {
  const saved = saveForeground(owner, home)!
  expect(saved.anchor).toBe(123)
  expect(sameOwner(saved, owner)).toBe(true)
  for (const key of Object.keys(owner)) expect(sameOwner(saved, {...owner, [key]: null})).toBe(false)
  for (const patch of [{route: '设置'}, {search: 'text'}, {interactive: true}, {video: true}, {editing: true}, {plugin: true}]) expect(saveForeground(owner, {...home, ...patch})).toBeUndefined()
})
test('background work and page-owned bridges veto destruction even for native audio', () => {
  for (const work of ['download', 'sync', 'renew', 'grant', 'draft', 'subtitle', 'page']) expect(canDestroy(['localPlayback'], [work])).toBe(false)
  expect(canDestroy(['cloudSync', 'extensionHost'], [])).toBe(false)
})
