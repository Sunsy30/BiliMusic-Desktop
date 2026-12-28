import {beforeEach, expect, it, vi} from 'vitest'
import {invoke} from '@tauri-apps/api/core'
import {readWidgetLayout, setWidgetLayout} from '../src/services/widgetLayout'

const device = vi.hoisted(() => ({isAndroid: false}))
vi.mock('../src/services/platform', () => device)
vi.mock('@tauri-apps/api/core', () => ({invoke: vi.fn()}))

beforeEach(() => {
  device.isAndroid = false
  vi.mocked(invoke).mockReset()
})

it('reads the standard layout off Android without calling the plugin', async () => {
  expect(await readWidgetLayout()).toBe('standard')
  await setWidgetLayout('longLyrics')
  expect(invoke).not.toHaveBeenCalled()
})

it('queries the native layout and falls back to standard for unknown values', async () => {
  device.isAndroid = true
  vi.mocked(invoke).mockResolvedValueOnce({layout: 'longLyrics'})
  expect(await readWidgetLayout()).toBe('longLyrics')
  expect(invoke).toHaveBeenCalledWith('plugin:android-player|control', {action: 'widgetLayoutQuery'})
  vi.mocked(invoke).mockResolvedValueOnce({layout: 'bogus'})
  expect(await readWidgetLayout()).toBe('standard')
  vi.mocked(invoke).mockResolvedValueOnce(null)
  expect(await readWidgetLayout()).toBe('standard')
})

it('sends the native index when switching layout', async () => {
  device.isAndroid = true
  vi.mocked(invoke).mockResolvedValue(undefined)
  await setWidgetLayout('standard')
  await setWidgetLayout('longLyrics')
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ['plugin:android-player|control', {action: 'widgetLayout', value: 0}],
    ['plugin:android-player|control', {action: 'widgetLayout', value: 1}]
  ])
})
