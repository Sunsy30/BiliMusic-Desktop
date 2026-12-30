// @vitest-environment jsdom
import {cleanup, fireEvent, render, waitFor} from '@testing-library/react'
import {afterEach, expect, test, vi} from 'vitest'
import {PluginPageHeader} from '../src/features/settings/ExtensionsSettings'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', async original => ({...(await original<typeof import('@tauri-apps/api/core')>()), invoke}))
const guide = 'https://bilimusic.cn/plugins#plugin-developer'

afterEach(() => {
  cleanup()
  invoke.mockReset()
  vi.unstubAllGlobals()
})

test.each([false, true])('the plugin list links to the official guide in the title row (large=%s)', large => {
  const props = {large, settings: false, onBack: vi.fn(), onError: vi.fn()}
  const {getByRole, queryByRole, rerender} = render(<PluginPageHeader {...props} />)
  const link = getByRole('link', {name: '投稿插件'})
  expect(link.parentElement === getByRole('heading', {name: '插件'}).parentElement).toBe(true)
  expect(link.getAttribute('href')).toBe(guide)
  expect(link.getAttribute('target')).toBe('_blank')
  expect(link.getAttribute('rel')).toContain('noopener')
  expect(link.dataset.focus).toBe('plugin-submit')
  expect(fireEvent.click(link)).toBe(true)
  expect(invoke).not.toHaveBeenCalled()

  rerender(<PluginPageHeader {...props} pluginId="author.example" />)
  expect(queryByRole('link')).toBeNull()
  fireEvent.click(getByRole('button', {name: '返回插件列表'}))
  rerender(<PluginPageHeader {...props} settings />)
  expect(queryByRole('link')).toBeNull()
  fireEvent.click(getByRole('button', {name: '返回设置'}))
  expect(props.onBack).toHaveBeenCalledTimes(2)
})

test('native shells open the guide externally and show a usable fallback when no browser is available', async () => {
  vi.stubGlobal('isTauri', true)
  const onError = vi.fn()
  const {getByRole} = render(<PluginPageHeader settings={false} onBack={vi.fn()} onError={onError} />)
  const link = getByRole('link', {name: '投稿插件'})
  invoke.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('no browser'))
  expect(fireEvent.click(link)).toBe(false)
  expect(invoke).toHaveBeenCalledWith('extension_open_external', {url: guide}, undefined)
  expect(onError).not.toHaveBeenCalled()
  expect(fireEvent.click(link)).toBe(false)
  await waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringContaining('bilimusic.cn/plugins')))
  expect(invoke).toHaveBeenCalledTimes(2)
})
