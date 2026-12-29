import {expect, test, vi} from 'vitest'
import type {NativeAudioState} from '../src/features/player/contracts'
const bridge = vi.hoisted(() => ({listen: vi.fn(), invoke: vi.fn()}))
vi.mock('@tauri-apps/api/core', () => ({invoke: bridge.invoke}))
vi.mock('@tauri-apps/api/event', () => ({listen: bridge.listen}))
test('desktop driver binds once and rejects a late snapshot without restarting audio', async () => {
  const {desktopTransport: driver} = await import('../src/features/player/desktopOutput')
  let send!: (event: {payload: NativeAudioState}) => void
  bridge.listen.mockImplementation((_name, cb) => {
    send = cb
    return () => {}
  })
  const receive = vi.fn()
  await driver.observeMobileAudio(receive)
  await driver.observeMobileAudio(receive)
  const sample = {engineInstanceId: 'mac', sessionId: 'b', id: 'b', sequence: 5, sourceRevision: 2, position: 2, status: 'paused' as const}
  send({payload: sample})
  send({payload: {...sample, id: 'a', sourceRevision: 1, sequence: 4}})
  bridge.invoke.mockResolvedValue({...sample, id: 'a', sourceRevision: 1, sequence: 3})
  expect((await driver.snapshotMobileAudio()).id).toBe('b')
  expect(bridge.listen).toHaveBeenCalledTimes(1)
  expect(receive).toHaveBeenCalledTimes(1)
  expect(bridge.invoke.mock.calls).toEqual([['desktop_audio', {request: {action: 'snapshot'}}]])
})
