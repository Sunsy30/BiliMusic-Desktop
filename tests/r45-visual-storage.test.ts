// @vitest-environment jsdom
import {readFile} from 'node:fs/promises'
import {afterEach, beforeEach, describe, expect, test} from 'vitest'
import {advanceAccountEpoch} from '../src/services/accountScope'
import {
  classifyVisualDevice,
  clearVisualPreference,
  commitVisualSelection,
  commitVisualEditSnapshot,
  commitVisualEditSnapshotAsync,
  commitVisualState,
  getVisualComposition,
  getVisualEditSnapshot,
  getVisualIntents,
  getVisualLayoutOverride,
  getVisualSelection,
  getVisualState,
  getVisualStorageDiagnostics,
  installVisualHost,
  normalizeVisualComposition,
  normalizeVisualIntents,
  prepareVisualSelection,
  readVisualStateFromStorage,
  refreshVisualExtensions,
  resolveVisualDeviceContext,
  resolveVisualSelection,
  restoreVisualBuiltinPreference,
  setVisualComposition,
  setVisualPreference,
  subscribeVisualComposition,
  subscribeVisualSelection,
  visualDeviceScopeKey,
  whenVisualSelectionSettled,
  withVisualStateLock,
  writeVisualStateTransaction,
  writeVisualStateTransactionAsync,
  VISUAL_LEGACY_COMPOSITION_STORAGE_KEY,
  VISUAL_LEGACY_FLOATING_SCOPE_KEY,
  VISUAL_LEGACY_INTENTS_STORAGE_KEY,
  VISUAL_STATE_LOCK_KEY,
  VISUAL_STATE_STORAGE_KEY,
  type VisualStorageLike
} from '../src/features/visual/index'

type TrackedStorage = {
  readonly storage: VisualStorageLike
  readonly writes: {readonly key: string; readonly value: string}[]
  readonly allWrites: {readonly key: string; readonly value: string}[]
  readonly control: {failWrites: boolean; failStateWrites: boolean}
}

const cleanupHosts: (() => void)[] = []
let originalLocalStorage: PropertyDescriptor | undefined

function createMemoryStorage(): Storage {
  const values = new Map<string, string>()
  return {
    get length() {
      return values.size
    },
    clear: () => {
      values.clear()
    },
    getItem: (key: string) => (values.has(key) ? (values.get(key) ?? null) : null),
    key: (index: number) => [...values.keys()][index] ?? null,
    removeItem: (key: string) => {
      values.delete(key)
    },
    setItem: (key: string, value: string) => {
      values.set(key, String(value))
    }
  }
}

function createTrackedStorage(): TrackedStorage {
  const base = window.localStorage
  const writes: {readonly key: string; readonly value: string}[] = []
  const allWrites: {readonly key: string; readonly value: string}[] = []
  const control = {failWrites: false, failStateWrites: false}
  return {
    writes,
    allWrites,
    control,
    storage: {
      getItem: (key: string) => base.getItem(key),
      setItem: (key: string, value: string) => {
        if (control.failWrites || (control.failStateWrites && key === VISUAL_STATE_STORAGE_KEY)) throw new Error('storage write failed')
        const entry = {key, value: String(value)}
        allWrites.push(entry)
        if (key !== VISUAL_STATE_LOCK_KEY) writes.push(entry)
        base.setItem(key, String(value))
      },
      removeItem: (key: string) => base.removeItem(key)
    }
  }
}

function setRuntimeHints(options: {screen?: readonly [number, number]; userAgent?: string; maxTouchPoints?: number; innerWidth?: number}): () => void {
  const restores: (() => void)[] = []
  if (options.screen) {
    const [width, height] = options.screen
    for (const [key, value] of [
      ['width', width],
      ['height', height]
    ] as const) {
      Object.defineProperty(window.screen, key, {value, configurable: true, writable: true})
      restores.push(() => Reflect.deleteProperty(window.screen, key))
    }
  }
  if (options.userAgent !== undefined) {
    Object.defineProperty(navigator, 'userAgent', {value: options.userAgent, configurable: true})
    restores.push(() => Reflect.deleteProperty(navigator, 'userAgent'))
  }
  if (options.maxTouchPoints !== undefined) {
    Object.defineProperty(navigator, 'maxTouchPoints', {value: options.maxTouchPoints, configurable: true})
    restores.push(() => Reflect.deleteProperty(navigator, 'maxTouchPoints'))
  }
  if (options.innerWidth !== undefined) {
    const previous = window.innerWidth
    Object.defineProperty(window, 'innerWidth', {value: options.innerWidth, configurable: true, writable: true})
    restores.push(() => Object.defineProperty(window, 'innerWidth', {value: previous, configurable: true, writable: true}))
  }
  return () => {
    for (const restore of restores.reverse()) restore()
  }
}

function startHost(storage: VisualStorageLike) {
  const stop = installVisualHost({
    storage,
    loadDocument: async () => {
      throw Object.assign(new Error('not found'), {code: 'not_found'})
    }
  })
  cleanupHosts.push(stop)
  return stop
}

async function loadVisualWorld(names: readonly string[]) {
  const fixture = JSON.parse(await readFile('tests/fixtures/ui-plugin/protocols.json', 'utf8')) as {
    visual: {samples: Record<string, {manifest: Record<string, unknown>; files: Record<string, Record<string, unknown>>}>}
  }
  const extensions: {manifest: Record<string, unknown>; grants: {name: string; scope?: unknown}[]; digest: string}[] = []
  const documents = new Map<string, {digest: string; document: Record<string, unknown>}>()
  for (const name of names) {
    const sample = fixture.visual.samples[name]
    const manifest = structuredClone(sample.manifest)
    const digest = `${name}-digest`
    const rawPermissions = Array.isArray(manifest.permissions) ? manifest.permissions : []
    const grants = rawPermissions.filter((item): item is {name: string; scope?: unknown} => typeof item === 'object' && item !== null && typeof (item as {name?: unknown}).name === 'string').map(permission => ({name: permission.name, ...(permission.scope !== undefined ? {scope: permission.scope} : {})}))
    extensions.push({manifest, grants, digest})
    const contributes = manifest.contributes && typeof manifest.contributes === 'object' ? (manifest.contributes as Record<string, {id: string; entry: string}[]>) : {}
    const pluginId = typeof manifest.id === 'string' ? manifest.id : ''
    for (const category of ['layouts', 'widgets', 'effects', 'presets']) {
      for (const item of contributes[category] ?? []) {
        documents.set(`${pluginId}/${category}/${item.id}`, {digest, document: structuredClone(sample.files[item.entry])})
      }
    }
  }
  return {extensions, documents}
}

async function settleHost(platform = 'macos', device = 'desktop', windowName?: string) {
  await refreshVisualExtensions([], {platform, device, ...(windowName ? {window: windowName} : {})})
  await whenVisualSelectionSettled()
}

beforeEach(() => {
  // Node 25 ships an experimental global localStorage that Vitest's jsdom
  // environment does not replace; install a complete in-memory Storage for
  // these tests instead of depending on that incomplete global.
  originalLocalStorage = Object.getOwnPropertyDescriptor(window, 'localStorage')
  Object.defineProperty(window, 'localStorage', {configurable: true, writable: true, value: createMemoryStorage()})
  window.localStorage.clear()
})

afterEach(() => {
  for (const stop of cleanupHosts.splice(0)) stop()
  window.localStorage.clear()
  if (originalLocalStorage) Object.defineProperty(window, 'localStorage', originalLocalStorage)
  else Reflect.deleteProperty(window, 'localStorage')
})

describe('R45 device classification and storage foundation', () => {
  test('classifies devices from stable platform identifiers and keeps display windows separate', async () => {
    expect(classifyVisualDevice('macos')).toBe('desktop')
    expect(classifyVisualDevice('windows')).toBe('desktop')
    expect(classifyVisualDevice('linux')).toBe('desktop')
    expect(classifyVisualDevice('ios')).toBe('phone')
    expect(classifyVisualDevice('android')).toBe('phone')
    expect(classifyVisualDevice('harmony')).toBe('phone')
    expect(classifyVisualDevice('car')).toBe('car')
    expect(resolveVisualDeviceContext({platform: 'macos', device: 'tablet'})).toMatchObject({device: 'tablet', window: 'main', scopeKey: 'tablet'})
    expect(resolveVisualDeviceContext({platform: 'macos', device: 'desktop', window: 'floating'})).toMatchObject({device: 'desktop', window: 'floating', scopeKey: 'desktop@floating'})
    expect(resolveVisualDeviceContext({platform: 'macos', device: 'floating'})).toMatchObject({device: 'desktop', window: 'floating', scopeKey: 'desktop@floating'})
    expect(resolveVisualDeviceContext({platform: 'android', device: 'floating'})).toMatchObject({device: 'phone', window: 'floating', scopeKey: 'phone@floating'})
    expect(visualDeviceScopeKey('desktop', 'floating')).toBe('desktop@floating')
    const hostSource = await readFile('src/features/visual/host.ts', 'utf8')
    const deviceSource = await readFile('src/features/visual/device.ts', 'utf8')
    expect(hostSource.includes('innerWidth')).toBe(false)
    expect(hostSource.includes('window=lyrics')).toBe(false)
    expect(hostSource.includes('window=tray')).toBe(false)
    expect(deviceSource.includes('innerWidth')).toBe(false)
    expect(deviceSource.includes('window=lyrics')).toBe(false)
    expect(deviceSource.includes('window=tray')).toBe(false)
  })

  test('narrow desktop cold start stays on the desktop device and never writes phone preferences', async () => {
    const previousWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', {value: 390, configurable: true, writable: true})
    try {
      const tracked = createTrackedStorage()
      startHost(tracked.storage)
      await refreshVisualExtensions([], {platform: 'macos'})
      await whenVisualSelectionSettled()
      expect(getVisualSelection().device).toBe('desktop')
      expect(getVisualState().intents.devices.phone).toBeUndefined()
      expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBeNull()
      expect(tracked.writes).toHaveLength(0)
      expect(tracked.allWrites).toHaveLength(0)
    } finally {
      Object.defineProperty(window, 'innerWidth', {value: previousWidth, configurable: true, writable: true})
    }
  })

  test('v1 intents and composition stay read-only at init and migrate into one revisioned v2 document on first commit', async () => {
    const intentsV1 = {
      version: 1,
      regions: {'region:player.favorite': 'off'},
      devices: {
        floating: {'layout:player': {kind: 'plugin', ref: 'legacy.pkg/layouts/player'}},
        tablet: {'region:player.volume': {kind: 'builtin'}}
      },
      global: {
        preset: {kind: 'plugin', ref: 'legacy.pkg/presets/player'},
        'layout:lyrics': {kind: 'builtin'}
      }
    }
    const floatingTree = {type: 'column', children: [{type: 'space'}]}
    const floatingOverride = {layoutRef: 'legacy.pkg/layouts/player', root: floatingTree}
    const compositionV1 = {
      version: 1,
      params: {accent: '#123456'},
      layouts: {
        'floating|layout:player': floatingOverride,
        'tablet|layout:player': {layoutRef: 'legacy.pkg/layouts/player', root: {type: 'row', children: [{type: 'space'}]}}
      }
    }
    const intentsRaw = JSON.stringify(intentsV1)
    const compositionRaw = JSON.stringify(compositionV1)
    window.localStorage.setItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY, intentsRaw)
    window.localStorage.setItem(VISUAL_LEGACY_COMPOSITION_STORAGE_KEY, compositionRaw)
    const tracked = createTrackedStorage()
    startHost(tracked.storage)

    expect(tracked.writes).toHaveLength(0)
    expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBeNull()
    expect(tracked.storage.getItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY)).toBe(intentsRaw)
    expect(tracked.storage.getItem(VISUAL_LEGACY_COMPOSITION_STORAGE_KEY)).toBe(compositionRaw)
    expect(getVisualStorageDiagnostics()).toMatchObject({status: 'legacy', writable: true, readOnly: false})

    let intents = getVisualIntents()
    expect(intents.regions['region:player.favorite']).toEqual({kind: 'off'})
    expect(intents.devices).toEqual({})
    expect(intents.inheritedDevices).toEqual({
      [VISUAL_LEGACY_FLOATING_SCOPE_KEY]: {'layout:player': {kind: 'plugin', ref: 'legacy.pkg/layouts/player'}},
      tablet: {'region:player.volume': {kind: 'builtin'}}
    })
    expect(intents.global).toEqual({
      preset: {kind: 'plugin', ref: 'legacy.pkg/presets/player'},
      'layout:lyrics': {kind: 'builtin'}
    })

    const composition = getVisualComposition()
    expect(composition.params).toEqual({accent: '#123456'})
    expect(composition.layouts['floating|layout:player']).toBeUndefined()
    expect(composition.layouts[`${VISUAL_LEGACY_FLOATING_SCOPE_KEY}|layout:player`]).toEqual(floatingOverride)
    expect(composition.layouts['tablet|layout:player']).toEqual({
      layoutRef: 'legacy.pkg/layouts/player',
      root: {type: 'row', children: [{type: 'space'}]}
    })
    expect(getVisualLayoutOverride(composition, 'layout:player', 'desktop', 'floating')).toEqual(floatingOverride)
    expect(getVisualLayoutOverride(composition, 'layout:player', 'desktop')).toBeUndefined()

    await settleHost()
    expect(tracked.writes).toHaveLength(0)
    expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBeNull()

    const restored = await restoreVisualBuiltinPreference({target: 'region:player.favorite', device: 'desktop'})
    expect(restored.ok).toBe(true)
    expect(tracked.writes).toHaveLength(1)
    expect(tracked.writes[0]?.key).toBe(VISUAL_STATE_STORAGE_KEY)
    expect(tracked.storage.getItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY)).toBe(intentsRaw)
    expect(tracked.storage.getItem(VISUAL_LEGACY_COMPOSITION_STORAGE_KEY)).toBe(compositionRaw)
    const persisted = JSON.parse(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY) ?? '{}') as Record<string, unknown>
    expect(persisted.version).toBe(2)
    expect(persisted.revision).toBe(1)

    intents = getVisualIntents()
    expect(intents.regions['region:player.favorite']).toEqual({kind: 'off'})
    expect(intents.devices.desktop?.['region:player.favorite']).toEqual({kind: 'builtin'})
    expect(intents.devices.floating).toBeUndefined()
    expect(intents.inheritedDevices).toEqual({
      [VISUAL_LEGACY_FLOATING_SCOPE_KEY]: {'layout:player': {kind: 'plugin', ref: 'legacy.pkg/layouts/player'}},
      tablet: {'region:player.volume': {kind: 'builtin'}}
    })
    expect(intents.global).toEqual({
      preset: {kind: 'plugin', ref: 'legacy.pkg/presets/player'},
      'layout:lyrics': {kind: 'builtin'}
    })
  })

  test('explicit local device scope outranks legacy regions/global, legacy region still outranks global, and cleared device preferences re-inherit', () => {
    const intents = normalizeVisualIntents({
      version: 1,
      regions: {'region:player.favorite': 'off'},
      devices: {
        desktop: {'region:player.favorite': {kind: 'builtin'}},
        'desktop@floating': {'region:player.favorite': 'off'}
      },
      global: {'region:player.favorite': {kind: 'plugin', ref: 'test.pkg/widgets/dial'}}
    })
    const context = {platform: 'macos', device: 'desktop'}
    const resolved = resolveVisualSelection({intents, extensions: [], documents: new Map(), context})
    expect(resolved.byTarget['region:player.favorite']).toMatchObject({kind: 'builtin', source: 'device'})

    const windowed = resolveVisualSelection({intents, extensions: [], documents: new Map(), context: {...context, window: 'floating'}})
    expect(windowed.byTarget['region:player.favorite']).toMatchObject({kind: 'off', source: 'device'})
    expect(windowed.window).toBe('floating')

    const inherited = resolveVisualSelection({
      intents: normalizeVisualIntents({version: 1, regions: intents.regions, devices: {}, global: intents.global}),
      extensions: [],
      documents: new Map(),
      context
    })
    expect(inherited.byTarget['region:player.favorite']).toMatchObject({kind: 'off', source: 'region'})

    const legacy = resolveVisualSelection({
      intents: normalizeVisualIntents({
        version: 1,
        regions: {'region:player.favorite': {kind: 'builtin'}},
        devices: {},
        global: {'region:player.favorite': 'off'}
      }),
      extensions: [],
      documents: new Map(),
      context
    })
    expect(legacy.byTarget['region:player.favorite']).toMatchObject({kind: 'builtin', source: 'region'})

    const presetLayers = normalizeVisualIntents({
      version: 1,
      regions: {preset: {kind: 'builtin'}},
      devices: {desktop: {preset: {kind: 'off'}}},
      global: {preset: {kind: 'builtin'}}
    })
    expect(resolveVisualSelection({intents: presetLayers, extensions: [], documents: new Map(), context}).byTarget.preset).toMatchObject({kind: 'off', source: 'device'})
    const afterClear = resolveVisualSelection({
      intents: normalizeVisualIntents({version: 1, regions: presetLayers.regions, devices: {}, global: presetLayers.global}),
      extensions: [],
      documents: new Map(),
      context
    })
    expect(afterClear.byTarget.preset).toMatchObject({kind: 'builtin', source: 'region'})
  })

  test('v1 device/region conflicts keep legacy order through migration and clearing local restores the inherited layer', async () => {
    const intentsV1 = {
      version: 1,
      regions: {'region:player.favorite': {kind: 'off'}},
      devices: {
        desktop: {
          'region:player.favorite': {kind: 'builtin'},
          'region:player.volume': {kind: 'off'}
        },
        tablet: {'region:player.volume': {kind: 'off'}}
      },
      global: {'region:player.volume': {kind: 'builtin'}}
    }
    const intentsRaw = JSON.stringify(intentsV1)
    const compositionRaw = JSON.stringify({
      version: 1,
      params: {accent: '#123456'},
      layouts: {
        'tablet|layout:player': {layoutRef: 'legacy.pkg/layouts/player', root: {type: 'row', children: [{type: 'space'}]}}
      }
    })
    window.localStorage.setItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY, intentsRaw)
    window.localStorage.setItem(VISUAL_LEGACY_COMPOSITION_STORAGE_KEY, compositionRaw)
    const tracked = createTrackedStorage()
    startHost(tracked.storage)
    await settleHost()
    expect(tracked.writes).toHaveLength(0)
    expect(getVisualIntents().devices).toEqual({})
    expect(getVisualIntents().inheritedDevices).toEqual({
      desktop: {
        'region:player.favorite': {kind: 'builtin'},
        'region:player.volume': {kind: 'off'}
      },
      tablet: {'region:player.volume': {kind: 'off'}}
    })
    const context = {platform: 'macos', device: 'desktop'}
    let resolved = resolveVisualSelection({intents: getVisualIntents(), extensions: [], documents: new Map(), context})
    expect(resolved.byTarget['region:player.favorite']).toMatchObject({kind: 'off', source: 'region'})
    expect(resolved.byTarget['region:player.volume']).toMatchObject({kind: 'off', source: 'device'})

    await setVisualPreference({scope: 'device', device: 'desktop', target: 'region:player.favorite', choice: {kind: 'builtin'}})
    await whenVisualSelectionSettled()
    expect(tracked.storage.getItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY)).toBe(intentsRaw)
    expect(tracked.storage.getItem(VISUAL_LEGACY_COMPOSITION_STORAGE_KEY)).toBe(compositionRaw)
    expect(getVisualIntents().devices.desktop?.['region:player.favorite']).toEqual({kind: 'builtin'})
    resolved = resolveVisualSelection({intents: getVisualIntents(), extensions: [], documents: new Map(), context})
    expect(resolved.byTarget['region:player.favorite']).toMatchObject({kind: 'builtin', source: 'device'})
    expect(resolved.byTarget['region:player.volume']).toMatchObject({kind: 'off', source: 'device'})
    const persistedAfterDesktop = JSON.parse(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY) ?? '{}') as {
      version?: number
      intents?: {devices?: Record<string, unknown>; inheritedDevices?: Record<string, unknown>}
    }
    expect(persistedAfterDesktop.version).toBe(2)
    expect(persistedAfterDesktop.intents?.devices?.desktop).toEqual({'region:player.favorite': {kind: 'builtin'}})
    expect(persistedAfterDesktop.intents?.inheritedDevices).toEqual({
      desktop: {
        'region:player.favorite': {kind: 'builtin'},
        'region:player.volume': {kind: 'off'}
      },
      tablet: {'region:player.volume': {kind: 'off'}}
    })

    await setVisualPreference({scope: 'device', device: 'tablet', target: 'region:player.volume', choice: {kind: 'builtin'}})
    await whenVisualSelectionSettled()
    expect(getVisualIntents().devices.tablet?.['region:player.volume']).toEqual({kind: 'builtin'})
    expect(getVisualIntents().devices.desktop).toEqual({'region:player.favorite': {kind: 'builtin'}})
    expect(getVisualIntents().inheritedDevices?.tablet).toEqual({'region:player.volume': {kind: 'off'}})
    expect(getVisualIntents().inheritedDevices?.desktop).toEqual({
      'region:player.favorite': {kind: 'builtin'},
      'region:player.volume': {kind: 'off'}
    })

    const restoredDefault = await restoreVisualBuiltinPreference({target: 'region:player.volume', device: 'desktop'})
    expect(restoredDefault.ok).toBe(true)
    await whenVisualSelectionSettled()
    expect(getVisualIntents().devices.desktop?.['region:player.volume']).toEqual({kind: 'builtin'})
    resolved = resolveVisualSelection({intents: getVisualIntents(), extensions: [], documents: new Map(), context})
    expect(resolved.byTarget['region:player.volume']).toMatchObject({kind: 'builtin', source: 'device'})
    await clearVisualPreference({scope: 'device', device: 'desktop', target: 'region:player.volume'})
    await whenVisualSelectionSettled()
    expect(getVisualIntents().devices.desktop).toEqual({'region:player.favorite': {kind: 'builtin'}})
    resolved = resolveVisualSelection({intents: getVisualIntents(), extensions: [], documents: new Map(), context})
    expect(resolved.byTarget['region:player.volume']).toMatchObject({kind: 'off', source: 'device'})

    await clearVisualPreference({scope: 'device', device: 'desktop', target: 'region:player.favorite'})
    await whenVisualSelectionSettled()
    expect(getVisualIntents().devices.desktop).toBeUndefined()
    expect(getVisualIntents().devices.tablet?.['region:player.volume']).toEqual({kind: 'builtin'})
    expect(getVisualIntents().inheritedDevices?.desktop).toEqual({
      'region:player.favorite': {kind: 'builtin'},
      'region:player.volume': {kind: 'off'}
    })
    resolved = resolveVisualSelection({intents: getVisualIntents(), extensions: [], documents: new Map(), context})
    expect(resolved.byTarget['region:player.favorite']).toMatchObject({kind: 'off', source: 'region'})
    expect(tracked.storage.getItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY)).toBe(intentsRaw)
    expect(tracked.storage.getItem(VISUAL_LEGACY_COMPOSITION_STORAGE_KEY)).toBe(compositionRaw)

    const stateBeforeReload = getVisualState()
    expect(stateBeforeReload.composition.layouts['tablet|layout:player']?.layoutRef).toBe('legacy.pkg/layouts/player')
    const reread = readVisualStateFromStorage(tracked.storage)
    expect(reread.status).toBe('v2')
    expect(reread.state).toEqual(stateBeforeReload)
    stopHosts()
    startHost(tracked.storage)
    await settleHost()
    expect(getVisualIntents()).toEqual(stateBeforeReload.intents)
    expect(getVisualState().revision).toBe(stateBeforeReload.revision)
  })

  test('local device preset defaults outrank legacy region/global while local direct choices outrank the preset and clearing restores legacy', async () => {
    const preset = 'studio.split/presets/clear-dream'
    const legacyIntents = {
      version: 1,
      regions: {
        'layout:player': {kind: 'builtin'},
        'region:player.lyrics': {kind: 'off'},
        'region:player.accessory': {kind: 'off'},
        'region:navigation.stack.back': {kind: 'off'}
      },
      devices: {},
      global: {'layout:player': {kind: 'builtin'}}
    }
    const legacyRaw = JSON.stringify(legacyIntents)
    window.localStorage.setItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY, legacyRaw)
    const tracked = createTrackedStorage()
    startHost(tracked.storage)
    await settleHost()
    const world = await loadVisualWorld(['river', 'luna', 'studio'])
    const context = {platform: 'macos', device: 'desktop'}
    const resolveCurrent = () =>
      resolveVisualSelection({
        intents: getVisualIntents(),
        extensions: world.extensions as never,
        documents: world.documents as never,
        context
      })

    const inherited = resolveCurrent()
    expect(inherited.byTarget['layout:player']).toMatchObject({kind: 'builtin', source: 'region'})
    expect(inherited.byTarget['region:player.lyrics']).toMatchObject({kind: 'off', source: 'region'})

    await setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: {kind: 'plugin', ref: preset}})
    await whenVisualSelectionSettled()
    const withLocalPreset = resolveCurrent()
    expect(withLocalPreset.byTarget.preset).toMatchObject({kind: 'plugin', reference: preset, source: 'device'})
    expect(withLocalPreset.preset?.reference).toBe(preset)
    expect(withLocalPreset.byTarget['layout:player']).toMatchObject({kind: 'plugin', reference: 'studio.split/layouts/compact', source: 'preset'})
    expect(withLocalPreset.byTarget['region:player.lyrics']).toMatchObject({kind: 'plugin', reference: 'luna.type/effects/word-highlight', source: 'preset'})
    expect(withLocalPreset.byTarget['region:player.accessory']).toMatchObject({kind: 'plugin', reference: 'studio.split/widgets/dial', source: 'preset'})
    expect(withLocalPreset.byTarget['region:navigation.stack.back']).toMatchObject({kind: 'plugin', reference: 'river.motion/effects/depth', source: 'preset'})

    await setVisualPreference({scope: 'device', device: 'desktop', target: 'region:player.lyrics', choice: {kind: 'off'}})
    await whenVisualSelectionSettled()
    const withDirect = resolveCurrent()
    expect(withDirect.byTarget['region:player.lyrics']).toMatchObject({kind: 'off', source: 'device'})
    expect(withDirect.byTarget['region:player.accessory']).toMatchObject({kind: 'plugin', reference: 'studio.split/widgets/dial', source: 'preset'})

    await clearVisualPreference({scope: 'device', device: 'desktop', target: 'region:player.lyrics'})
    await whenVisualSelectionSettled()
    const reboundLyrics = resolveCurrent()
    expect(reboundLyrics.byTarget['region:player.lyrics']).toMatchObject({kind: 'plugin', reference: 'luna.type/effects/word-highlight', source: 'preset'})

    await clearVisualPreference({scope: 'device', device: 'desktop', target: 'preset'})
    await whenVisualSelectionSettled()
    const restoredLegacy = resolveCurrent()
    expect(restoredLegacy.preset).toBeUndefined()
    expect(restoredLegacy.byTarget['layout:player']).toMatchObject({kind: 'builtin', source: 'region'})
    expect(restoredLegacy.byTarget['region:player.lyrics']).toMatchObject({kind: 'off', source: 'region'})
    expect(restoredLegacy.byTarget['region:player.accessory']).toMatchObject({kind: 'off', source: 'region'})
    expect(tracked.storage.getItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY)).toBe(legacyRaw)
  })

  test('explicit builtin masks legacy inheritance and clearing the device preference re-inherits it', async () => {
    window.localStorage.setItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY, JSON.stringify({version: 1, regions: {'region:player.favorite': 'off'}, devices: {}, global: {}}))
    const tracked = createTrackedStorage()
    startHost(tracked.storage)
    await settleHost()
    const restored = await restoreVisualBuiltinPreference({target: 'region:player.favorite', device: 'desktop'})
    expect(restored.ok).toBe(true)
    expect(getVisualIntents().regions['region:player.favorite']).toEqual({kind: 'off'})
    expect(getVisualIntents().devices.desktop?.['region:player.favorite']).toEqual({kind: 'builtin'})
    expect(getVisualSelection().byTarget['region:player.favorite']).toMatchObject({kind: 'builtin', source: 'device'})

    await clearVisualPreference({scope: 'device', device: 'desktop', target: 'region:player.favorite'})
    expect(getVisualIntents().devices.desktop?.['region:player.favorite']).toBeUndefined()
    expect(getVisualSelection().byTarget['region:player.favorite']).toMatchObject({kind: 'off', source: 'region'})
    expect(getVisualIntents().regions['region:player.favorite']).toEqual({kind: 'off'})
  })

  test('intent and composition edits commit in one v2 write and stale edit snapshots do not overwrite', async () => {
    const tracked = createTrackedStorage()
    startHost(tracked.storage)
    await settleHost()
    const snapshot = getVisualEditSnapshot({platform: 'macos', device: 'desktop'})
    const nextIntents = normalizeVisualIntents({
      version: 1,
      regions: {},
      devices: {desktop: {'region:player.favorite': 'off'}},
      global: {}
    })
    const nextComposition = normalizeVisualComposition({
      version: 1,
      params: {accent: '#112233'},
      layouts: {'desktop|layout:player': {layoutRef: 'test.pkg/layouts/player', root: {type: 'column', children: [{type: 'space'}]}}}
    })
    const committed = commitVisualEditSnapshot(snapshot, {intents: nextIntents, composition: nextComposition})
    expect(committed.ok).toBe(true)
    if (!committed.ok) return
    expect(committed.persisted).toBe(true)
    expect(committed.state.revision).toBe(snapshot.revision + 1)
    expect(tracked.writes).toHaveLength(1)
    expect(tracked.writes[0]?.key).toBe(VISUAL_STATE_STORAGE_KEY)
    const persisted = JSON.parse(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY) ?? '{}') as {
      revision?: number
      intents?: {devices?: {desktop?: Record<string, unknown>}}
      composition?: {params?: Record<string, unknown>}
    }
    expect(persisted.revision).toBe(snapshot.revision + 1)
    expect(persisted.intents?.devices?.desktop?.['region:player.favorite']).toEqual({kind: 'off'})
    expect(persisted.composition?.params).toEqual({accent: '#112233'})
    expect(tracked.storage.getItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY)).toBeNull()
    expect(tracked.storage.getItem(VISUAL_LEGACY_COMPOSITION_STORAGE_KEY)).toBeNull()

    const raw = tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)
    const stale = commitVisualEditSnapshot(snapshot, {composition: normalizeVisualComposition({version: 1, params: {glow: 0.25}, layouts: {}})})
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.reason).toBe('stale_revision')
    expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBe(raw)
    expect(getVisualState().revision).toBe(snapshot.revision + 1)
  })

  test('prepared selection and composition commit atomically while a stale prepared selection does not overwrite', async () => {
    const tracked = createTrackedStorage()
    startHost(tracked.storage)
    await settleHost()
    const prepared = await prepareVisualSelection({
      intents: normalizeVisualIntents({
        version: 1,
        regions: {},
        devices: {desktop: {'region:player.favorite': 'off'}},
        global: {}
      }),
      composition: normalizeVisualComposition({version: 1, params: {accent: '#778899'}, layouts: {}}),
      context: {device: 'desktop'}
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    const revisionBefore = getVisualState().revision
    expect(commitVisualSelection(prepared)).toBe(true)
    expect(tracked.writes).toHaveLength(1)
    expect(getVisualSelection().byTarget['region:player.favorite']).toMatchObject({kind: 'off', source: 'device'})
    expect(getVisualComposition().params).toEqual({accent: '#778899'})
    expect(getVisualState().revision).toBe(revisionBefore + 1)

    const stale = await prepareVisualSelection({
      intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}}),
      composition: normalizeVisualComposition({version: 1, params: {glow: 0.1}, layouts: {}}),
      context: {device: 'desktop'}
    })
    expect(stale.ok).toBe(true)
    if (!stale.ok) return
    const external = writeVisualStateTransaction(tracked.storage, {
      baseRevision: getVisualState().revision,
      composition: normalizeVisualComposition({version: 1, params: {accent: '#aa5500'}, layouts: {}})
    })
    expect(external.ok).toBe(true)
    const raw = tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)
    expect(commitVisualSelection(stale)).toBe(false)
    expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBe(raw)
    expect(getVisualComposition().params).toEqual({accent: '#778899'})
  })

  test('cross-window writes fail on a stale revision and never overwrite the newer v2 document', async () => {
    const tracked = createTrackedStorage()
    const initial = readVisualStateFromStorage(tracked.storage)
    expect(initial.state.revision).toBe(0)
    const first = writeVisualStateTransaction(tracked.storage, {
      baseRevision: 0,
      intents: normalizeVisualIntents({version: 1, regions: {'region:player.favorite': 'off'}, devices: {}, global: {}})
    })
    expect(first.ok).toBe(true)
    const afterFirst = tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)
    const second = writeVisualStateTransaction(tracked.storage, {
      baseRevision: 0,
      composition: normalizeVisualComposition({version: 1, params: {accent: '#223344'}, layouts: {}})
    })
    expect(second.ok).toBe(false)
    if (!second.ok) expect(second.reason).toBe('stale_revision')
    expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBe(afterFirst)

    startHost(tracked.storage)
    await settleHost()
    const hostSnapshot = getVisualEditSnapshot({platform: 'macos', device: 'desktop'})
    const external = writeVisualStateTransaction(tracked.storage, {
      baseRevision: hostSnapshot.revision,
      composition: normalizeVisualComposition({version: 1, params: {accent: '#334455'}, layouts: {}})
    })
    expect(external.ok).toBe(true)
    const afterExternal = tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)
    await setVisualPreference({scope: 'global', target: 'preset', choice: 'test.pkg/presets/player'})
    expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBe(afterExternal)
    expect(getVisualState().revision).toBe(hostSnapshot.revision)
    expect(getVisualIntents().global.preset).toBeUndefined()
  })

  test('a failed write leaves memory and listeners on the previous valid state', async () => {
    const tracked = createTrackedStorage()
    startHost(tracked.storage)
    await settleHost()
    const selectionChanges = {count: 0}
    const compositionChanges = {count: 0}
    const unsubscribeSelection = subscribeVisualSelection(() => {
      selectionChanges.count += 1
    })
    const unsubscribeComposition = subscribeVisualComposition(() => {
      compositionChanges.count += 1
    })
    try {
      tracked.control.failWrites = true
      const snapshot = getVisualEditSnapshot({platform: 'macos', device: 'desktop'})
      const intentsBefore = getVisualIntents()
      const compositionBefore = getVisualComposition()
      const selectionBefore = getVisualSelection()

      const afterPreference = await setVisualPreference({scope: 'global', target: 'preset', choice: 'test.pkg/presets/player'})
      expect(afterPreference).toBe(selectionBefore)
      expect(getVisualIntents()).toBe(intentsBefore)
      expect(getVisualSelection()).toBe(selectionBefore)

      const afterComposition = setVisualComposition({version: 1, params: {accent: '#445566'}, layouts: {}})
      expect(afterComposition).toBe(compositionBefore)
      expect(getVisualComposition()).toBe(compositionBefore)

      const failed = commitVisualEditSnapshot(snapshot, {composition: normalizeVisualComposition({version: 1, params: {glow: 0.4}, layouts: {}})})
      expect(failed.ok).toBe(false)
      if (!failed.ok) expect(failed.reason).toBe('write_failed')
      expect(getVisualState().revision).toBe(snapshot.revision)
      expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBeNull()
      expect(selectionChanges.count).toBe(0)
      expect(compositionChanges.count).toBe(0)
    } finally {
      unsubscribeSelection()
      unsubscribeComposition()
    }
  })

  test('unknown or corrupt v2 data is read non-destructively and cannot be overwritten', async () => {
    const unsupported = '{"version":3,"revision":7,"payload":true}'
    const legacyIntentsRaw = JSON.stringify({version: 1, regions: {}, devices: {}, global: {preset: {kind: 'plugin', ref: 'legacy.pkg/presets/player'}}})
    window.localStorage.setItem(VISUAL_STATE_STORAGE_KEY, unsupported)
    window.localStorage.setItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY, legacyIntentsRaw)
    const tracked = createTrackedStorage()
    startHost(tracked.storage)
    expect(getVisualStorageDiagnostics()).toMatchObject({status: 'unsupported', writable: false})
    expect(getVisualIntents().global.preset).toEqual({kind: 'plugin', ref: 'legacy.pkg/presets/player'})
    expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBe(unsupported)
    expect(tracked.storage.getItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY)).toBe(legacyIntentsRaw)

    const writeAttempt = commitVisualState({
      baseRevision: 0,
      intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}})
    })
    expect(writeAttempt.ok).toBe(false)
    if (!writeAttempt.ok) expect(writeAttempt.reason).toBe('unsupported_version')
    expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBe(unsupported)

    window.localStorage.clear()
    const corrupt = '{broken'
    const corruptIntentsRaw = '{also-broken'
    window.localStorage.setItem(VISUAL_STATE_STORAGE_KEY, corrupt)
    window.localStorage.setItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY, corruptIntentsRaw)
    stopHosts()
    const second = createTrackedStorage()
    startHost(second.storage)
    expect(getVisualStorageDiagnostics()).toMatchObject({status: 'corrupt', writable: false})
    expect(getVisualIntents()).toEqual(normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}}))
    const corruptAttempt = commitVisualEditSnapshot(getVisualEditSnapshot(), {
      composition: normalizeVisualComposition({version: 1, params: {accent: '#556677'}, layouts: {}})
    })
    expect(corruptAttempt.ok).toBe(false)
    if (!corruptAttempt.ok) expect(corruptAttempt.reason).toBe('storage_corrupt')
    expect(second.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBe(corrupt)
    expect(second.storage.getItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY)).toBe(corruptIntentsRaw)
  })

  test('v2 scoped params and semantic adjustments survive write/reread and malformed new fields stay non-destructive', async () => {
    const tracked = createTrackedStorage()
    startHost(tracked.storage)
    await settleHost()
    const snapshot = getVisualEditSnapshot({platform: 'macos', device: 'desktop'})
    const composition = normalizeVisualComposition({
      version: 1,
      params: {accent: '#101010'},
      layouts: {},
      paramsByScope: {
        'desktop@floating': {glow: 0.4},
        tablet: {accent: '#202020'}
      },
      adjustments: {
        'desktop|layout:player|builtin/player@1': [{op: 'hide', region: 'player.title'}]
      }
    })
    const committed = await commitVisualEditSnapshotAsync(snapshot, {composition})
    expect(committed.ok).toBe(true)
    if (!committed.ok) return
    expect(committed.state.revision).toBe(snapshot.revision + 1)
    const raw = tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)
    expect(raw).toBeTruthy()
    const reread = readVisualStateFromStorage(tracked.storage)
    expect(reread.status).toBe('v2')
    expect(reread.state.composition.params).toEqual({accent: '#101010'})
    expect(reread.state.composition.paramsByScope).toEqual({
      'desktop@floating': {glow: 0.4},
      tablet: {accent: '#202020'}
    })
    expect(reread.state.composition.adjustments).toEqual({
      'desktop|layout:player|builtin/player': [{op: 'hide', region: 'player.title'}]
    })

    const phoneSnapshot = getVisualEditSnapshot({platform: 'ios', device: 'phone'})
    const scopedEdit = await commitVisualEditSnapshotAsync(phoneSnapshot, {
      composition: normalizeVisualComposition({
        ...reread.state.composition,
        paramsByScope: {
          ...(reread.state.composition.paramsByScope ?? {}),
          phone: {accent: '#303030'}
        }
      })
    })
    expect(scopedEdit.ok).toBe(true)
    if (!scopedEdit.ok) return
    expect(scopedEdit.state.composition.paramsByScope).toEqual({
      'desktop@floating': {glow: 0.4},
      tablet: {accent: '#202020'},
      phone: {accent: '#303030'}
    })
    expect(scopedEdit.state.composition.adjustments?.['desktop|layout:player|builtin/player']).toEqual([{op: 'hide', region: 'player.title'}])
    const persisted = JSON.parse(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY) ?? '{}') as {
      composition?: {paramsByScope?: Record<string, unknown>; adjustments?: Record<string, unknown>}
    }
    expect(persisted.composition?.paramsByScope).toEqual({
      'desktop@floating': {glow: 0.4},
      tablet: {accent: '#202020'},
      phone: {accent: '#303030'}
    })
    expect(persisted.composition?.adjustments).toEqual({
      'desktop|layout:player|builtin/player': [{op: 'hide', region: 'player.title'}]
    })

    stopHosts()
    const unsupported = JSON.stringify({
      version: 2,
      revision: 3,
      intents: {version: 1, regions: {}, devices: {}, global: {}},
      composition: {version: 2, params: {}, layouts: {}}
    })
    window.localStorage.setItem(VISUAL_STATE_STORAGE_KEY, unsupported)
    const unsupportedStore = createTrackedStorage()
    startHost(unsupportedStore.storage)
    expect(getVisualStorageDiagnostics()).toMatchObject({status: 'unsupported', writable: false})
    const blocked = await commitVisualEditSnapshotAsync(getVisualEditSnapshot(), {
      composition: normalizeVisualComposition({version: 1, params: {accent: '#404040'}, layouts: {}})
    })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.reason).toBe('unsupported_version')
    expect(unsupportedStore.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBe(unsupported)

    stopHosts()
    const malformed = JSON.stringify({
      version: 2,
      revision: 4,
      intents: {version: 1, regions: {}, devices: {}, global: {}},
      composition: {version: 1, params: {}, layouts: {}, paramsByScope: ['phone'], adjustments: 'bad'}
    })
    window.localStorage.setItem(VISUAL_STATE_STORAGE_KEY, malformed)
    const malformedStore = createTrackedStorage()
    startHost(malformedStore.storage)
    expect(getVisualStorageDiagnostics()).toMatchObject({status: 'corrupt', writable: false})
    const corruptAttempt = commitVisualState({
      baseRevision: 0,
      composition: normalizeVisualComposition({version: 1, params: {accent: '#505050'}, layouts: {}})
    })
    expect(corruptAttempt.ok).toBe(false)
    if (!corruptAttempt.ok) expect(corruptAttempt.reason).toBe('storage_corrupt')
    expect(malformedStore.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBe(malformed)
  })

  test('corrupt legacy v1 keys are preserved while safe reads and later v2 saves work', async () => {
    const intentsRaw = '{broken'
    const compositionRaw = '{"version":9}'
    window.localStorage.setItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY, intentsRaw)
    window.localStorage.setItem(VISUAL_LEGACY_COMPOSITION_STORAGE_KEY, compositionRaw)
    const tracked = createTrackedStorage()
    startHost(tracked.storage)
    expect(tracked.writes).toHaveLength(0)
    expect(getVisualIntents()).toEqual(normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}}))
    expect(getVisualComposition()).toEqual(normalizeVisualComposition({version: 1, params: {}, layouts: {}}))
    expect(tracked.storage.getItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY)).toBe(intentsRaw)
    expect(tracked.storage.getItem(VISUAL_LEGACY_COMPOSITION_STORAGE_KEY)).toBe(compositionRaw)

    await settleHost()
    await setVisualPreference({scope: 'global', target: 'preset', choice: 'test.pkg/presets/player'})
    expect(tracked.writes).toHaveLength(1)
    expect(tracked.writes[0]?.key).toBe(VISUAL_STATE_STORAGE_KEY)
    expect(tracked.storage.getItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY)).toBe(intentsRaw)
    expect(tracked.storage.getItem(VISUAL_LEGACY_COMPOSITION_STORAGE_KEY)).toBe(compositionRaw)
  })

  test('production tablet hints use platform markers and stable screen short side without window reclassification', () => {
    const restore = setRuntimeHints({
      screen: [800, 1280],
      userAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
      maxTouchPoints: 5,
      innerWidth: 420
    })
    try {
      const portrait = resolveVisualDeviceContext({platform: 'android'})
      expect(portrait).toMatchObject({device: 'tablet', deviceClass: 'tablet', window: 'main', scopeKey: 'tablet'})
      Object.defineProperty(window.screen, 'width', {value: 1280, configurable: true, writable: true})
      Object.defineProperty(window.screen, 'height', {value: 800, configurable: true, writable: true})
      Object.defineProperty(window, 'innerWidth', {value: 320, configurable: true, writable: true})
      const landscapeShrunk = resolveVisualDeviceContext({platform: 'android'})
      expect(landscapeShrunk).toMatchObject({device: 'tablet', deviceClass: 'tablet', window: 'main', scopeKey: 'tablet'})
    } finally {
      restore()
    }

    expect(classifyVisualDevice('ios', {userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'})).toBe('tablet')
    expect(classifyVisualDevice('ios', {userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15', maxTouchPoints: 5})).toBe('tablet')
    expect(classifyVisualDevice('ios', {userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1', screenWidth: 390, screenHeight: 844, maxTouchPoints: 5})).toBe('phone')
    expect(classifyVisualDevice('android', {userAgent: 'Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', screenWidth: 800, screenHeight: 1280})).toBe('tablet')
    expect(classifyVisualDevice('android', {userAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36', screenWidth: 412, screenHeight: 915})).toBe('phone')
    expect(classifyVisualDevice('harmony', {deviceModel: 'MatePad Pro', screenWidth: 390, screenHeight: 844})).toBe('tablet')
    expect(classifyVisualDevice('harmony', {userAgent: 'Mozilla/5.0 (Phone; OpenHarmony 5.0) AppleWebKit/537.36 Mobile', screenWidth: 390, screenHeight: 844})).toBe('phone')
    expect(classifyVisualDevice('android', {screenShortSide: 600})).toBe('tablet')

    for (const platform of ['macos', 'windows', 'linux']) {
      expect(resolveVisualDeviceContext({platform, hints: {screenWidth: 390, screenHeight: 844, deviceHint: 'phone'}})).toMatchObject({
        device: 'desktop',
        deviceClass: 'desktop',
        scopeKey: 'desktop'
      })
    }
    expect(resolveVisualDeviceContext({platform: 'macos', window: 'lyrics'})).toMatchObject({device: 'desktop', window: 'floating', scopeKey: 'desktop@floating'})
    expect(resolveVisualDeviceContext({platform: 'macos', window: 'tray'})).toMatchObject({device: 'desktop', window: 'floating', scopeKey: 'desktop@floating'})
  })

  test('host refresh classifies a production tablet from stable platform and screen hints without persisting', async () => {
    const restore = setRuntimeHints({
      screen: [800, 1280],
      userAgent: 'Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      maxTouchPoints: 5,
      innerWidth: 420
    })
    const tracked = createTrackedStorage()
    try {
      startHost(tracked.storage)
      await refreshVisualExtensions([], {platform: 'android'})
      await whenVisualSelectionSettled()
      expect(getVisualSelection()).toMatchObject({platform: 'android', device: 'tablet'})
      expect(tracked.writes).toHaveLength(0)
      expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBeNull()
    } finally {
      restore()
    }
  })

  test('explicit preset defaults to the current device scope and shadows legacy global preferences', async () => {
    window.localStorage.setItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY, JSON.stringify({version: 1, regions: {}, devices: {}, global: {preset: {kind: 'off'}}}))
    const tracked = createTrackedStorage()
    startHost(tracked.storage)
    await settleHost()
    await setVisualPreference({target: 'preset', choice: {kind: 'builtin'}})
    expect(getVisualIntents().devices.desktop?.preset).toEqual({kind: 'builtin'})
    expect(getVisualSelection().byTarget.preset).toMatchObject({kind: 'builtin', source: 'device'})

    await clearVisualPreference({target: 'preset'})
    expect(getVisualIntents().devices.desktop?.preset).toBeUndefined()
    expect(getVisualSelection().byTarget.preset).toMatchObject({kind: 'off', source: 'global'})
  })

  test('async locked transactions serialize interleaved writes and never overwrite stale data', async () => {
    const tracked = createTrackedStorage()
    const first = writeVisualStateTransactionAsync(tracked.storage, {
      baseRevision: 0,
      intents: normalizeVisualIntents({version: 1, regions: {'region:player.favorite': 'off'}, devices: {}, global: {}})
    })
    const second = writeVisualStateTransactionAsync(tracked.storage, {
      baseRevision: 0,
      composition: normalizeVisualComposition({version: 1, params: {accent: '#223344'}, layouts: {}})
    })
    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(firstResult.ok).toBe(true)
    expect(secondResult.ok).toBe(false)
    if (!secondResult.ok) expect(secondResult.reason).toBe('stale_revision')
    expect(tracked.writes.filter(item => item.key === VISUAL_STATE_STORAGE_KEY)).toHaveLength(1)
    expect(tracked.storage.getItem(VISUAL_STATE_LOCK_KEY)).toBeNull()
    const raw = tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)
    const persisted = JSON.parse(raw ?? '{}') as {
      revision?: number
      intents?: {regions?: Record<string, unknown>}
      composition?: {params?: Record<string, unknown>}
    }
    expect(persisted.revision).toBe(1)
    expect(persisted.intents?.regions?.['region:player.favorite']).toEqual({kind: 'off'})
    expect(persisted.composition?.params).toEqual({})

    const third = await writeVisualStateTransactionAsync(tracked.storage, {
      baseRevision: 0,
      composition: normalizeVisualComposition({version: 1, params: {accent: '#445566'}, layouts: {}})
    })
    expect(third.ok).toBe(false)
    if (!third.ok) expect(third.reason).toBe('stale_revision')
    expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBe(raw)
  })

  test('async transactions use Web Locks when available', async () => {
    const tracked = createTrackedStorage()
    let calls = 0
    let tail: Promise<void> = Promise.resolve()
    const fakeLocks = {
      request: (name: string, options: {readonly mode?: string}, task: () => unknown) => {
        calls += 1
        expect(name).toContain('bilimusic.visual.state')
        expect(options.mode).toBe('exclusive')
        const run = tail.then(() => task())
        tail = run.then(
          () => undefined,
          () => undefined
        )
        return run
      }
    }
    const previous = Object.getOwnPropertyDescriptor(navigator, 'locks')
    Object.defineProperty(navigator, 'locks', {value: fakeLocks, configurable: true})
    try {
      const first = writeVisualStateTransactionAsync(tracked.storage, {
        baseRevision: 0,
        intents: normalizeVisualIntents({version: 1, regions: {'region:player.favorite': 'off'}, devices: {}, global: {}})
      })
      const second = writeVisualStateTransactionAsync(tracked.storage, {
        baseRevision: 0,
        composition: normalizeVisualComposition({version: 1, params: {accent: '#223344'}, layouts: {}})
      })
      const [firstResult, secondResult] = await Promise.all([first, second])
      expect(calls).toBe(2)
      expect(firstResult.ok).toBe(true)
      expect(secondResult.ok).toBe(false)
      if (!secondResult.ok) expect(secondResult.reason).toBe('stale_revision')
    } finally {
      if (previous) Object.defineProperty(navigator, 'locks', previous)
      else Reflect.deleteProperty(navigator, 'locks')
    }
    expect(tracked.storage.getItem(VISUAL_STATE_LOCK_KEY)).toBeNull()
  })

  test('async commit waits for the lock and fails stale if storage changed while waiting', async () => {
    const tracked = createTrackedStorage()
    let release: () => void = () => undefined
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const holder = withVisualStateLock(tracked.storage, async () => {
      await gate
      const written = writeVisualStateTransaction(tracked.storage, {
        baseRevision: 0,
        composition: normalizeVisualComposition({version: 1, params: {accent: '#abcdef'}, layouts: {}})
      })
      expect(written.ok).toBe(true)
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    const pending = writeVisualStateTransactionAsync(tracked.storage, {
      baseRevision: 0,
      intents: normalizeVisualIntents({version: 1, regions: {'region:player.favorite': 'off'}, devices: {}, global: {}})
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    release()
    await holder
    const rawBeforePending = tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)
    const result = await pending
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('stale_revision')
    expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBe(rawBeforePending)
    const persisted = JSON.parse(rawBeforePending ?? '{}') as {composition?: {params?: Record<string, unknown>}}
    expect(persisted.composition?.params).toEqual({accent: '#abcdef'})
  })

  test('async transaction refuses to write when its lock was lost or cannot be acquired', async () => {
    const base = window.localStorage
    const tracked = createTrackedStorage()
    let stateReads = 0
    let stolen = false
    const stealingStorage: VisualStorageLike = {
      getItem: (key: string) => {
        if (key === VISUAL_STATE_STORAGE_KEY) {
          stateReads += 1
          if (stateReads === 2 && !stolen) {
            stolen = true
            base.setItem(VISUAL_STATE_LOCK_KEY, JSON.stringify({owner: 'foreign', expires: Date.now() + 10_000}))
          }
        }
        return base.getItem(key)
      },
      setItem: tracked.storage.setItem,
      removeItem: tracked.storage.removeItem
    }
    const lost = await writeVisualStateTransactionAsync(stealingStorage, {
      baseRevision: 0,
      intents: normalizeVisualIntents({version: 1, regions: {}, devices: {desktop: {preset: {kind: 'builtin'}}}, global: {}})
    })
    expect(lost.ok).toBe(false)
    if (!lost.ok) expect(lost.reason).toBe('lock_failed')
    expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBeNull()
    expect(tracked.writes).toHaveLength(0)

    window.localStorage.clear()
    window.localStorage.setItem(VISUAL_STATE_LOCK_KEY, JSON.stringify({owner: 'foreign', expires: Date.now() + 60_000}))
    const blocked = await writeVisualStateTransactionAsync(
      tracked.storage,
      {
        baseRevision: 0,
        intents: normalizeVisualIntents({version: 1, regions: {}, devices: {desktop: {preset: {kind: 'builtin'}}}, global: {}})
      },
      {timeoutMs: 40, pollMs: 5}
    )
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.reason).toBe('lock_failed')
    expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBeNull()
  })

  test('async commits revalidate the account epoch inside the lock', async () => {
    const tracked = createTrackedStorage()
    let release: () => void = () => undefined
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const holder = withVisualStateLock(tracked.storage, async () => {
      await gate
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    const pending = writeVisualStateTransactionAsync(tracked.storage, {
      baseRevision: 0,
      intents: normalizeVisualIntents({version: 1, regions: {}, devices: {desktop: {preset: {kind: 'builtin'}}}, global: {}})
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    advanceAccountEpoch()
    release()
    await holder
    const result = await pending
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('stale_account')
    expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBeNull()

    const snapshot = getVisualEditSnapshot({platform: 'macos', device: 'desktop'})
    advanceAccountEpoch()
    const rejected = await commitVisualEditSnapshotAsync(snapshot, {
      composition: normalizeVisualComposition({version: 1, params: {accent: '#010203'}, layouts: {}})
    })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) expect(rejected.reason).toBe('stale_account')
    expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBeNull()
  })

  test('read-only floating host loads legacy data without migrating and keeps early window context', async () => {
    const legacyRaw = JSON.stringify({version: 1, regions: {'region:player.favorite': 'off'}, devices: {}, global: {}})
    window.localStorage.setItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY, legacyRaw)
    const tracked = createTrackedStorage()
    const stop = installVisualHost({storage: tracked.storage, platform: 'ios', window: 'lyrics'})
    cleanupHosts.push(stop)
    expect(getVisualSelection()).toMatchObject({platform: 'ios', device: 'phone', window: 'floating'})
    expect(getVisualStorageDiagnostics()).toMatchObject({status: 'legacy', writable: false, readOnly: true})
    expect(tracked.writes).toHaveLength(0)
    const before = getVisualSelection()
    const after = await setVisualPreference({target: 'region:player.favorite', choice: {kind: 'builtin'}})
    expect(after).toBe(before)
    expect(getVisualIntents().devices['phone@floating']).toBeUndefined()
    expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBeNull()
    expect(tracked.storage.getItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY)).toBe(legacyRaw)
    expect(tracked.allWrites).toHaveLength(0)

    stopHosts()
    window.localStorage.clear()
    const second = createTrackedStorage()
    const stopSecond = installVisualHost({storage: second.storage, device: 'tablet', window: 'floating'})
    cleanupHosts.push(stopSecond)
    expect(getVisualSelection()).toMatchObject({device: 'tablet', window: 'floating'})
    await refreshVisualExtensions([], {platform: 'ios'})
    await whenVisualSelectionSettled()
    expect(getVisualSelection()).toMatchObject({platform: 'ios', device: 'tablet', window: 'floating'})
    expect(second.writes).toHaveLength(0)
    expect(second.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBeNull()
  })

  test('a state write failure after lock acquisition releases the lock and keeps previous state', async () => {
    const tracked = createTrackedStorage()
    startHost(tracked.storage)
    await settleHost()
    const before = getVisualSelection()
    tracked.control.failStateWrites = true
    const after = await setVisualPreference({scope: 'global', target: 'preset', choice: 'test.pkg/presets/player'})
    expect(after).toBe(before)
    expect(tracked.storage.getItem(VISUAL_STATE_STORAGE_KEY)).toBeNull()
    expect(tracked.storage.getItem(VISUAL_STATE_LOCK_KEY)).toBeNull()
    expect(tracked.writes).toHaveLength(0)
  })
})

function stopHosts() {
  for (const stop of cleanupHosts.splice(0)) stop()
}
