// @vitest-environment jsdom
import {expect, test, vi} from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({invoke: vi.fn(async () => undefined), isTauri: () => false}))
vi.mock('@tauri-apps/api/event', () => ({emit: vi.fn(async () => undefined), listen: vi.fn(async () => () => {})}))

import {providerExpectedRegistration, useDesktopExtensions, type InstalledExtension} from '../src/features/plugins/host'

const extension = {
  manifest: {
    id: 'demo.registration',
    version: '1.0.0',
    hostApiVersion: 2,
    contributes: {providers: [{id: 'search', contract: 'catalog.lyrics-search', version: 1, title: 'Demo'}]}
  },
  digest: 'digest-1',
  iconDocuments: {},
  grants: [{name: 'extensions.provide', scope: {contracts: ['catalog.lyrics-search']}}]
} as unknown as InstalledExtension

test('providerExpectedRegistration resolves declared providers by plugin, id, contract and version', () => {
  useDesktopExtensions.setState({extensions: [extension], slots: {}, errors: {}})
  expect(providerExpectedRegistration('demo.registration', 'search', 'catalog.lyrics-search', 1)).toBe('$initial')
  expect(providerExpectedRegistration('demo.registration', 'other', 'catalog.lyrics-search', 1)).toBeUndefined()
  expect(providerExpectedRegistration('demo.registration', 'search', 'catalog.other', 1)).toBeUndefined()
  expect(providerExpectedRegistration('demo.registration', 'search', 'catalog.lyrics-search', 2)).toBeUndefined()
  expect(providerExpectedRegistration('other.plugin', 'search', 'catalog.lyrics-search', 1)).toBeUndefined()

  useDesktopExtensions.setState({extensions: []})
  expect(providerExpectedRegistration('demo.registration', 'search', 'catalog.lyrics-search', 1)).toBeUndefined()
})
