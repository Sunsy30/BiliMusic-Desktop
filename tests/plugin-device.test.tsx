// @vitest-environment jsdom
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react'
import {afterEach, expect, test, vi} from 'vitest'

const mock = vi.hoisted(() => ({invoke: vi.fn(), updates: vi.fn()}))
vi.mock('@tauri-apps/api/core', () => ({invoke: mock.invoke, isTauri: () => true}))
vi.mock('../src/services/updates', () => ({useUpdateStore: () => ({phase: 'idle'}), checkUpdates: mock.updates}))
vi.mock('../src/features/player/playerStore', () => ({prepareForApplicationUpdate: vi.fn()}))
vi.mock('../src/shared/SharedDialog', () => ({SharedDialog: () => null}))
vi.mock('../src/shared/icons', () => ({ArrowUpCircle: () => null, RefreshCw: () => null}))
const {UpdateSettings} = await import('../src/features/settings/UpdateSettings')
const {usePluginStore} = await import('../src/services/pluginRegistry')
const {connectDevice, disconnect} = await import('../src/features/settings/pluginDevice')
const pending = () => usePluginStore.getState().permissionConsent
afterEach(async () => {
  cleanup()
  pending()?.finish(false)
  await disconnect()
  vi.clearAllMocks()
})
test('版本入口中断后重新计数，不提前提示、不触发更新，取消不启用', async () => {
  mock.invoke.mockResolvedValue({enabled: false, active: null})
  render(<UpdateSettings />)
  const button = screen.getByRole('button', {name: /当前版本/})
  const six = () => {
    for (let i = 0; i < 6; i++) fireEvent.click(button)
  }
  six()
  document.dispatchEvent(new Event('visibilitychange'))
  six()
  expect(mock.invoke).not.toHaveBeenCalled()
  expect(document.body.textContent).not.toMatch(/开发者|还需|次/)
  fireEvent.click(button)
  await waitFor(() => expect(pending()?.device?.title).toContain('开启插件开发者模式'))
  pending()?.finish(false)
  await waitFor(() => expect(mock.invoke).toHaveBeenCalledTimes(1))
  expect(mock.updates).not.toHaveBeenCalled()
})
test('配对前不接受命令，授权后只重用相同范围，切换账号撤销待确认的安装', async () => {
  let installs = 0
  let exchange = 0
  const active = {id: 'test.device', alias: 'dev-test.device', version: '1.0.0'}
  const calls: string[] = []
  mock.invoke.mockImplementation(async (command, {action, data} = {}) => {
    if (command === 'plugin_snapshot') return {desktopInstalled: []}
    calls.push(action)
    switch (action) {
      case 'pair':
        return {session: 'target', id: active.id, computer: 'PC'}
      case 'status':
        return {enabled: true, active}
      case 'exchange':
        return {op: 'install', request: String(++exchange), bytes: 'test'}
      case 'preview':
        return {...active, permissions: [{name: 'http.request', scope: {allow: exchange < 3 ? ['first'] : ['another']}}], sha256: 'abc'}
      case 'install':
        expect(data.session).toBe('target')
        installs++
        return {enabled: true, active}
    }
  })
  const connected = connectDevice('code')
  await vi.waitFor(() => expect(pending()?.device?.title).toContain('允许这台电脑'))
  expect(calls).toEqual(['pair'])
  pending()?.finish(true)
  await connected
  await vi.waitFor(() => expect(pending()?.device?.title).toContain('安装本地插件'))
  pending()?.finish(true)
  await vi.waitFor(() => expect(exchange).toBe(3))
  expect(installs).toBe(2)
  expect(pending()?.permissions[0].scope).toEqual({allow: ['another']})
  window.dispatchEvent(new Event('bilimusic-account-changing'))
  await vi.waitFor(() => expect(calls.at(-1)).toBe('disconnect'))
  expect(pending()).toBeUndefined()
  expect(installs).toBe(2)
})
