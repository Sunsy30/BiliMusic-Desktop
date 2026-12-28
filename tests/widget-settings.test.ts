// @vitest-environment jsdom
import {createElement} from 'react'
import {act, cleanup, fireEvent, render} from '@testing-library/react'
import {afterEach, expect, it, vi} from 'vitest'
import {WidgetSettings} from '../src/features/settings/WidgetSettings'
import {readWidgetDensity, setWidgetDensity} from '../src/services/widgetDensity'
import {readWidgetLayout, setWidgetLayout} from '../src/services/widgetLayout'
import {readWidgetLyricMode, setWidgetLyricMode} from '../src/services/widgetLyricMode'

vi.mock('../src/services/widgetDensity', () => ({readWidgetDensity: vi.fn(), setWidgetDensity: vi.fn()}))
vi.mock('../src/services/widgetLayout', () => ({readWidgetLayout: vi.fn(), setWidgetLayout: vi.fn()}))
vi.mock('../src/services/widgetLyricMode', () => ({readWidgetLyricMode: vi.fn(), setWidgetLyricMode: vi.fn()}))
afterEach(cleanup)

async function openSettings() {
  const view = render(createElement(WidgetSettings))
  fireEvent.click(view.container.querySelector('summary')!)
  await view.findByRole('group', {name: '小组件歌词'})
  return view
}

it('keeps each setting usable independently and recovers from a failed read', async () => {
  vi.mocked(readWidgetDensity).mockRejectedValueOnce(new Error('read'))
  vi.mocked(readWidgetLayout).mockResolvedValueOnce('standard')
  vi.mocked(readWidgetLyricMode).mockResolvedValueOnce('translation')
  vi.mocked(setWidgetDensity).mockResolvedValueOnce(undefined)
  vi.mocked(setWidgetLayout).mockResolvedValueOnce(undefined)
  const view = await openSettings()
  expect(view.getByRole('alert').textContent).toContain('无法读取小组件尺寸')
  expect(view.getByRole('button', {name: '译文'}).getAttribute('aria-pressed')).toBe('true')
  expect(view.queryByText('读取中…')).toBeNull()
  fireEvent.click(view.getByRole('button', {name: '舒展'}))
  await view.findByText('当前 舒展 · 标准布局 · 译文')
  fireEvent.click(view.getByRole('button', {name: '长歌词'}))
  await view.findByText('当前 舒展 · 长歌词 · 译文')
  expect(setWidgetLayout).toHaveBeenCalledWith('longLyrics')
  expect(view.queryByRole('alert')).toBeNull()
})

it('blocks edits during reads and overlapping writes and preserves the confirmed mode on failure', async () => {
  let finish!: (v: 'original') => void
  let fail!: (e: Error) => void
  vi.mocked(readWidgetDensity).mockResolvedValueOnce('standard')
  vi.mocked(readWidgetLayout).mockResolvedValueOnce('standard')
  vi.mocked(readWidgetLyricMode).mockReturnValueOnce(
    new Promise(resolve => {
      finish = resolve
    })
  )
  vi.mocked(setWidgetLyricMode).mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      fail = reject
    })
  )
  const view = await openSettings()
  const choose = view.getByRole('button', {name: '双语'}) as HTMLButtonElement
  expect(choose.disabled).toBe(true)
  await act(async () => finish('original'))
  fireEvent.click(choose)
  expect(choose.disabled).toBe(true)
  fireEvent.click(view.getByRole('button', {name: '译文'}))
  expect(setWidgetLyricMode).toHaveBeenCalledTimes(1)
  await act(async () => fail(new Error('save')))
  expect(view.getByRole('alert').textContent).toContain('无法保存歌词内容')
  expect(view.getByText('当前 标准 · 标准布局 · 原文')).toBeTruthy()
  expect(choose.disabled).toBe(false)
})
