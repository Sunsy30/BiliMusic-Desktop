import {beforeEach, expect, it, vi} from 'vitest'
import {invoke} from '@tauri-apps/api/core'
import {readWidgetLyricMode, setWidgetLyricMode} from '../src/services/widgetLyricMode'

const device = vi.hoisted(() => ({isAndroid: false}))
vi.mock('../src/services/platform', () => device)
vi.mock('@tauri-apps/api/core', () => ({invoke: vi.fn()}))

beforeEach(() => {
  device.isAndroid = false
  vi.mocked(invoke).mockReset()
})

it('reads the original mode off Android without calling the plugin', async () => {
  expect(await readWidgetLyricMode()).toBe('original')
  await setWidgetLyricMode('bilingual')
  expect(invoke).not.toHaveBeenCalled()
})

it('queries the native mode and falls back to original for unknown values', async () => {
  device.isAndroid = true
  vi.mocked(invoke).mockResolvedValueOnce({mode: 'translation'})
  expect(await readWidgetLyricMode()).toBe('translation')
  expect(invoke).toHaveBeenCalledWith('plugin:android-player|control', {action: 'widgetLyricModeQuery'})
  vi.mocked(invoke).mockResolvedValueOnce({mode: 'bogus'})
  expect(await readWidgetLyricMode()).toBe('original')
  vi.mocked(invoke).mockResolvedValueOnce(null)
  expect(await readWidgetLyricMode()).toBe('original')
})

it('sends the native index when switching mode', async () => {
  device.isAndroid = true
  vi.mocked(invoke).mockResolvedValue(undefined)
  await setWidgetLyricMode('original')
  await setWidgetLyricMode('translation')
  await setWidgetLyricMode('bilingual')
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ['plugin:android-player|control', {action: 'widgetLyricMode', value: 0}],
    ['plugin:android-player|control', {action: 'widgetLyricMode', value: 1}],
    ['plugin:android-player|control', {action: 'widgetLyricMode', value: 2}],
  ])
})
