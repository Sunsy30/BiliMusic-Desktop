import {expect, it, vi} from 'vitest'
import {invoke} from '@tauri-apps/api/core'
import {selectionFeedback} from '../src/services/selectionFeedback'

const device = vi.hoisted(() => ({isIOS: false, isAndroid: false}))
vi.mock('../src/services/platform', () => device)
vi.mock('@tauri-apps/api/core', () => ({invoke: vi.fn().mockResolvedValue(undefined)}))

it('skips unsupported devices and drops rapid ticks without queuing them', () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(0)
  try {
    selectionFeedback()
    expect(invoke).not.toHaveBeenCalled()
    device.isIOS = true
    selectionFeedback()
    now.mockReturnValue(30)
    selectionFeedback()
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith('plugin:ios-player|control', {action: 'selectionFeedback', value: 0})
    device.isIOS = false
    device.isAndroid = true
    now.mockReturnValue(80)
    selectionFeedback()
    expect(invoke).toHaveBeenCalledTimes(2)
    expect(invoke).toHaveBeenLastCalledWith('plugin:android-player|control', {action: 'selectionFeedback', value: 0})
  } finally {
    now.mockRestore()
  }
})
