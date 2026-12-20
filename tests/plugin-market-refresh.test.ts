import {expect, test, vi} from 'vitest'
import {invoke} from '@tauri-apps/api/core'
import {marketPlugins, usePluginStore} from '../src/services/pluginRegistry'

vi.mock('@tauri-apps/api/core', () => ({isTauri: () => true, invoke: vi.fn()}))

test('refreshing the catalog within 30 minutes also refreshes release dates for latest sorting', async () => {
  let updated = false
  vi.mocked(invoke).mockImplementation(async command => {
    const entry = (id: string, version: string, publishedAt: number) => ({
      id,
      author: 'example',
      name: id,
      category: 'tool',
      keywords: [],
      description: '',
      releases: [{version, publishedAt, hostApiVersion: 2, format: 'bmplugin/1', platforms: ['ios'], minAppVersion: '0.6.0'}]
    })
    const index = {schemaVersion: 4, issuedAt: 30, authors: [], revoked: [], plugins: [entry('example.first', '1.0.0', 20), updated ? entry('example.second', '1.0.1', 30) : entry('example.second', '1.0.0', 10)]}
    if (command === 'plugin_market_display') return index
    if (command === 'plugin_market_stats') return {}
    return {desktopCatalog: index, platform: 'ios', status: 'online', appVersion: '0.6.3'}
  })
  const latest = async () => {
    await usePluginStore.getState().refresh()
    const {snapshot, display} = usePluginStore.getState()
    return marketPlugins(snapshot, '', 'all', 'current', 'latest', undefined, display)[0]?.id
  }
  expect(await latest()).toBe('example.first')
  updated = true
  expect(await latest()).toBe('example.second')
})
