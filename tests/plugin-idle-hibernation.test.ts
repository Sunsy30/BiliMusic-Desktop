// @vitest-environment jsdom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const listeners = new Map<string, (event: {payload: unknown}) => void>()
const invokeMock = vi.fn()

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  isTauri: () => true
}))

vi.mock('@tauri-apps/api/event', () => ({
  emit: vi.fn(() => Promise.resolve())
}))

vi.mock('../src/shared/documentEvents', () => ({
  listen: vi.fn(async (name: string, callback: (event: {payload: unknown}) => void) => {
    listeners.set(name, callback)
    return () => {
      listeners.delete(name)
    }
  })
}))

vi.mock('../src/services/desktopApi', () => ({
  inDesktopShell: true,
  listPlaylists: vi.fn(() => Promise.resolve([]))
}))

vi.mock('../src/services/platform', () => ({
  isAndroid: false,
  isIOS: false,
  isLargeScreen: false,
  isMobile: false,
  isOHOS: false
}))

vi.mock('../src/services/pluginRegistry', () => ({
  isPluginActive: () => true,
  pluginCapability: () => ({available: true}),
  readPluginSnapshot: vi.fn(() => Promise.resolve({platform: 'macos', appVersion: '0.6.6', installed: []})),
  supportsPluginPermission: () => true,
  usePluginStore: {
    getState: () => ({snapshot: {platform: 'macos', appVersion: '0.6.6', installed: []}}),
    subscribe: () => () => {}
  }
}))

vi.mock('../src/services/extensionIconTheme', () => ({
  ICON_THEME_CHANGED: 'icon-theme-changed',
  createExtensionIconTheme: () => ({refresh: () => {}}),
  useExtensionIconTheme: {
    getState: () => ({}),
    subscribe: () => () => {}
  }
}))

vi.mock('../src/features/player/playerStore', () => ({
  usePlayerStore: {
    getState: () => ({}),
    subscribe: () => () => {}
  }
}))

vi.mock('../src/features/visual/host', () => ({
  installVisualHost: () => () => {},
  invalidateVisualExtensions: () => {},
  invalidateVisualSession: () => {},
  refreshVisualExtensions: () => Promise.resolve()
}))

vi.mock('../src/features/plugins/appearanceRuntime', () => ({
  installExtensionAppearance: () => ({stop: () => {}, refresh: () => {}, invalidateWallpaper: () => {}})
}))

vi.mock('../src/features/plugins/downloadEvents', () => ({
  installDownloadEvents: () => ({stop: () => {}, refresh: () => {}})
}))

vi.mock('../src/features/plugins/embeddedView', () => ({
  beginEmbeddedView: () => {},
  closeNativeView: () => Promise.resolve(),
  dismissEmbeddedView: () => {},
  forgetEmbeddedView: () => {},
  markEmbeddedViewShown: () => {},
  skeletonTiming: () => ({}),
  useEmbeddedExtensionView: {getState: () => ({})}
}))

import {findPluginSession, installExtensionHost, providerExpectedRegistration, slotKey, useDesktopExtensions} from '../src/features/plugins/host'
import type {Grant, PluginManifest} from '../src/features/plugins/context'

const EXPLORE_MANIFEST: PluginManifest = {
  id: 'demo.explore',
  version: '1.0.0',
  hostApiVersion: 2,
  platforms: ['macos', 'windows', 'linux'],
  entry: 'code/index.js',
  permissions: [
    {name: 'views.contribute', required: true},
    {name: 'extensions.provide', required: true, scope: {contracts: ['demo.format']}}
  ],
  contributes: {
    slots: [{id: 'featured', title: 'Featured', placement: 'explore.cards', template: 'card'}],
    providers: [{id: 'fmt', title: 'Formatter', contract: 'demo.format', version: 1}]
  }
}

const EXPLORE_GRANTS: Grant[] = [{name: 'views.contribute'}, {name: 'extensions.provide', scope: {contracts: ['demo.format']}}]

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

describe('QuickJS worker idle hibernation UI & provider preservation (ARCH-03)', () => {
  let uninstall: (() => void) | undefined

  beforeEach(() => {
    listeners.clear()
    invokeMock.mockReset()
    invokeMock.mockImplementation((command: string) => {
      if (command === 'extension_active') {
        return Promise.resolve([{manifest: EXPLORE_MANIFEST, grants: EXPLORE_GRANTS, digest: 'digest-1'}])
      }
      if (command === 'extension_task_scope') return Promise.resolve('acct-1')
      return Promise.resolve(null)
    })
    useDesktopExtensions.setState({extensions: [], slots: {}, errors: {}})
  })

  afterEach(() => {
    uninstall?.()
    uninstall = undefined
    useDesktopExtensions.setState({extensions: [], slots: {}, errors: {}})
  })

  it('preserves published Explore slots and declared providers on idle hibernation while disposing the dead session', async () => {
    uninstall = installExtensionHost()
    await flushMicrotasks()

    const requestListener = listeners.get('bilimusic-extension-request')
    const hibernatedListener = listeners.get('bilimusic-extension-hibernated')
    const stoppedListener = listeners.get('bilimusic-extension-stopped')
    expect(requestListener).toBeTypeOf('function')
    expect(hibernatedListener).toBeTypeOf('function')
    expect(stoppedListener).toBeTypeOf('function')

    // 1. Worker generation 1 publishes an Explore card slot and binds its declared provider.
    requestListener!({
      payload: {
        request: 'req-slot-1',
        plugin: EXPLORE_MANIFEST.id,
        version: EXPLORE_MANIFEST.version,
        instance: 'inst-gen-1',
        method: 'views.publishSlot',
        args: ['featured', {title: 'Daily Mix', description: 'Fresh picks'}],
        context: {},
        manifest: EXPLORE_MANIFEST,
        grants: EXPLORE_GRANTS
      }
    })
    await flushMicrotasks()

    const key = slotKey(EXPLORE_MANIFEST.id, 'featured')
    expect(findPluginSession('inst-gen-1')).toBeDefined()
    expect(useDesktopExtensions.getState().slots[key]).toEqual({title: 'Daily Mix', description: 'Fresh picks'})
    expect(providerExpectedRegistration(EXPLORE_MANIFEST.id, 'fmt', 'demo.format', 1)).toBe('$initial')

    // 2. Worker goes idle and Rust emits HIBERNATED_EVENT.
    hibernatedListener!({payload: 'inst-gen-1'})
    await flushMicrotasks()

    // Dead session is disposed, but published Explore slot & declared provider remain intact!
    expect(findPluginSession('inst-gen-1')).toBeUndefined()
    expect(useDesktopExtensions.getState().slots[key]).toEqual({title: 'Daily Mix', description: 'Fresh picks'})
    expect(providerExpectedRegistration(EXPLORE_MANIFEST.id, 'fmt', 'demo.format', 1)).toBe('$initial')

    // 3. Cold-restart creates inst-gen-2 and updates the slot.
    requestListener!({
      payload: {
        request: 'req-slot-2',
        plugin: EXPLORE_MANIFEST.id,
        version: EXPLORE_MANIFEST.version,
        instance: 'inst-gen-2',
        method: 'views.publishSlot',
        args: ['featured', {title: 'Daily Mix v2', description: 'Refreshed'}],
        context: {},
        manifest: EXPLORE_MANIFEST,
        grants: EXPLORE_GRANTS
      }
    })
    await flushMicrotasks()
    expect(findPluginSession('inst-gen-2')).toBeDefined()
    expect(useDesktopExtensions.getState().slots[key]).toEqual({title: 'Daily Mix v2', description: 'Refreshed'})

    // Late STOPPED_EVENT for old generation does not clobber inst-gen-2's slot.
    stoppedListener!({payload: 'inst-gen-1'})
    expect(useDesktopExtensions.getState().slots[key]).toEqual({title: 'Daily Mix v2', description: 'Refreshed'})

    // Real STOPPED_EVENT for active generation clears its slot as expected.
    stoppedListener!({payload: 'inst-gen-2'})
    expect(findPluginSession('inst-gen-2')).toBeUndefined()
    expect(useDesktopExtensions.getState().slots[key]).toBeUndefined()
  })
})
