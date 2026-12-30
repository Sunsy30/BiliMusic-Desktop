import {test, expect} from 'vitest'
import {lastView, type Preflight} from '../scripts/experiments/lastView'

const plan: Preflight = {owner: {epoch: 1, session: 's', document: 'd', engine: 'e', revision: 0, track: 'one', route: '此刻', anchor: 0}, modules: ['localPlayback'], pending: [], operation: 4, reliableRecall: true, audioOnly: true, deadline: 5}
test('loss of tray, GPU or browser, pending work, changed owner or deadline cancels removal', () => {
  for (const patch of [{reliableRecall: false}, {pending: ['gpu']}, {pending: ['browser']}, {pending: ['grant']}, {operation: 5}, {owner: {...plan.owner, epoch: 2}}, {modules: ['extensionHost'] as const}, {audioOnly: false}, {deadline: 3}]) {
    expect(lastView(plan).destroy({...plan, ...patch}, 3)).toBe(false)
  }
  const s = lastView(plan)
  s.wake()
  expect(s.destroy(plan, 1)).toBe(false)
})
test('one rebuild on four concurrent entry points and explicit retry only on failure', () => {
  const s = lastView(plan)
  expect(s.destroy(plan, 1)).toBe(true)
  for (const entry of ['tray', 'shortcut', 'dock', 'second-launch']) expect(s.wake(), entry).toBeUndefined()
  expect(s.destroyed(true)).toBe(1)
  expect(s.destroyed(true)).toBeUndefined()
  expect(s.wake()).toBeUndefined()
  s.built(1, false)
  expect(s.phase()).toBe('absent')
  expect(s.wake()).toBe(2)
  s.built(1, true)
  expect(s.phase()).toBe('building')
  s.built(2, true)
  expect(s.phase()).toBe('live')
})
