// @vitest-environment jsdom
import {cleanup, fireEvent, render, waitFor} from '@testing-library/react'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'

const playerFixture = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  const state: Record<string, unknown> = {
    current: {id: 'track:1', title: '清梦测试曲', artist: '测试歌手', coverUrl: 'data:image/svg+xml,<svg/>', liked: false, durationSeconds: 120},
    queue: [],
    status: 'playing',
    progressSeconds: 30,
    durationSeconds: 120,
    volume: 0.5,
    muted: false,
    queueOpen: false,
    shuffled: false,
    repeatMode: 'off',
    rate: 1,
    toggle: () => undefined,
    previous: async () => undefined,
    next: async () => undefined,
    seek: () => undefined,
    setVolume: () => undefined,
    toggleQueue: () => undefined,
    cyclePlaybackMode: () => undefined
  }
  const notify = () => {
    for (const listener of [...listeners]) listener()
  }
  return {state, listeners, notify}
})

vi.mock('@tauri-apps/api/core', () => ({invoke: async () => null, isTauri: () => false}))
vi.mock('@tauri-apps/api/event', () => ({listen: async () => () => undefined, emitTo: async () => undefined}))
vi.mock('@tauri-apps/api/window', () => ({getCurrentWindow: () => ({startDragging: async () => undefined})}))
vi.mock('../src/features/player/playerStore', async () => {
  const React = await import('react')
  function usePlayerStore<T>(selector: (state: Record<string, unknown>) => T): T {
    return React.useSyncExternalStore(
      listener => {
        playerFixture.listeners.add(listener)
        return () => playerFixture.listeners.delete(listener)
      },
      () => selector(playerFixture.state),
      () => selector(playerFixture.state)
    )
  }
  usePlayerStore.getState = () => playerFixture.state
  usePlayerStore.setState = (patch: unknown) => {
    const next = typeof patch === 'function' ? (patch as (state: typeof playerFixture.state) => unknown)(playerFixture.state) : patch
    if (next && typeof next === 'object') Object.assign(playerFixture.state, next)
    playerFixture.notify()
  }
  usePlayerStore.subscribe = (listener: () => void) => {
    playerFixture.listeners.add(listener)
    return () => playerFixture.listeners.delete(listener)
  }
  return {
    usePlayerStore,
    logicalPlaybackIdentity: () => 'preview-session',
    getPlayerReadonlyState: () => playerFixture.state,
    playbackClock: () => Number(playerFixture.state.progressSeconds ?? 0),
    playbackRates: [0.5, 1, 1.25, 1.5, 2],
    reloadCurrentAudioSource: () => undefined
  }
})

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

Object.defineProperty(globalThis, 'ResizeObserver', {configurable: true, writable: true, value: StubResizeObserver})
Object.defineProperty(window, 'matchMedia', {
  configurable: true,
  writable: true,
  value: (query: string) => ({
    media: query,
    matches: false,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false
  })
})

const {CompositionEditor, CompositionEditorDialog, PlayerCompositionSettings} = await import('../src/features/settings/PlayerCompositionSettings')
const {availablePresetChoicesFor, inheritedPresetChoiceFor, summarizeCompositionWork, unavailablePresetReasonFor} = await import('../src/features/settings/compositionEditorData')
const {getVisualIntents, getVisualSelection, installVisualComposition, installVisualHost, normalizeVisualComposition, normalizeVisualIntents, refreshVisualExtensions, setVisualComposition, setVisualPreference, visualCompositionState, visualLayoutAdjustmentKey, whenVisualSelectionSettled} =
  await import('../src/features/visual/index')

type VisualExtension = import('../src/features/visual/index').VisualExtension
type VisualCatalogListing = import('../src/features/visual/index').VisualCatalogListing

const ALL_PLATFORMS = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']
const VISUAL_STATE_KEY = 'bilimusic.visual.state.v2'
const VISUAL_STATE_LOCK_KEY = 'bilimusic.visual.state.v2.lock'

type HostFixture = {
  readonly stop: () => void
  readonly values: Map<string, string>
  readonly writes: {readonly key: string; readonly value: string}[]
}

function buildPluginPack(id: string, title: string, presetId: string, presetTitle: string) {
  const layoutRef = `${id}/layouts/player`
  const manifest = {
    id,
    version: '1.0.0',
    hostApiVersion: 2,
    platforms: [...ALL_PLATFORMS],
    permissions: [],
    contributes: {
      layouts: [{id: 'player', title, entry: 'layouts/player.json'}],
      presets: [{id: presetId, title: presetTitle, entry: `presets/${presetId}.json`}]
    }
  }
  const layout = {
    schema: 1,
    surface: 'player',
    platforms: [...ALL_PLATFORMS],
    capabilities: ['visual.layout'],
    root: {
      type: 'column',
      id: 'root',
      children: [
        {type: 'component', ref: 'host/controls/playPause'},
        {type: 'region', id: 'player.accessory', accept: 'widget', optional: true}
      ]
    }
  }
  const preset = {
    schema: 1,
    layout: layoutRef,
    capabilities: ['visual.presets'],
    platforms: [...ALL_PLATFORMS]
  }
  return {
    extension: {manifest, grants: [], digest: `${id}-digest`} as VisualExtension,
    documents: new Map<string, unknown>([
      [layoutRef, layout],
      [`${id}/presets/${presetId}`, preset]
    ])
  }
}

async function setupHost(options: {readonly packs?: readonly ReturnType<typeof buildPluginPack>[]; readonly device?: string; readonly platform?: string} = {}): Promise<HostFixture> {
  const packs = options.packs ?? []
  const extensions = packs.map(pack => pack.extension)
  const documents = new Map<string, unknown>()
  for (const pack of packs) for (const [key, doc] of pack.documents) documents.set(key, doc)
  const values = new Map<string, string>()
  const writes: {readonly key: string; readonly value: string}[] = []
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, String(value))
      if (key !== VISUAL_STATE_LOCK_KEY) writes.push({key, value: String(value)})
    },
    removeItem: (key: string) => {
      values.delete(key)
    }
  }
  const stopHost = installVisualHost({
    storage,
    loadDocument: async request => {
      const found = documents.get(`${request.pluginId}/${request.category}/${request.id}`)
      if (found === undefined) throw Object.assign(new Error('not found'), {code: 'not_found'})
      return {digest: request.digest, document: structuredClone(found)}
    }
  })
  const stopComposition = installVisualComposition({storage})
  await refreshVisualExtensions(extensions, {platform: options.platform ?? 'macos', device: options.device ?? 'desktop', reducedMotion: false})
  await whenVisualSelectionSettled()
  return {
    values,
    writes,
    stop: () => {
      stopComposition()
      stopHost()
    }
  }
}

function requiredElement<T extends Element>(root: ParentNode, selector: string): T {
  const node = root.querySelector<T>(selector)
  if (!node) throw new Error(`missing ${selector}`)
  return node
}

async function chooseSelectOption(container: HTMLElement, label: string, optionName: string) {
  const trigger = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="combobox"]')).find(button => button.getAttribute('aria-label') === label)
  if (!trigger) throw new Error(`missing select ${label}`)
  fireEvent.click(trigger)
  let listbox: HTMLElement | undefined
  await waitFor(() => {
    listbox = Array.from(document.querySelectorAll<HTMLElement>('[role="listbox"]')).find(element => element.getAttribute('aria-label') === label)
    expect(listbox !== undefined).toBe(true)
  })
  const option = listbox ? Array.from(listbox.querySelectorAll<HTMLButtonElement>('button[role="option"]')).find(button => (button.textContent ?? '').trim() === optionName) : undefined
  if (!option) throw new Error(`missing option ${optionName}`)
  fireEvent.click(option)
  await waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('false'))
}

beforeEach(() => {
  playerFixture.notify()
})

afterEach(() => {
  cleanup()
})

describe('R52 picker data helpers', () => {
  test('classifies available, unavailable and inherited presets cleanly', () => {
    const emptyCatalog: VisualCatalogListing = {available: [], unavailable: []}
    expect(availablePresetChoicesFor(emptyCatalog)).toEqual([])
    expect(unavailablePresetReasonFor(undefined, 'alpha.pkg/presets/one')).toBeUndefined()
    expect(unavailablePresetReasonFor(emptyCatalog, '__builtin')).toBeUndefined()
    expect(unavailablePresetReasonFor(emptyCatalog, '__inherit')).toBeUndefined()
    expect(unavailablePresetReasonFor(emptyCatalog, 'alpha.pkg/presets/one')).toBe('暂不可用，可能已停用或卸载')

    const catalog: VisualCatalogListing = {
      available: [
        {
          reference: 'alpha.pkg/presets/one',
          plugin: 'alpha.pkg',
          category: 'presets',
          id: 'one',
          title: '极简搭配',
          digest: 'd1',
          extension: {manifest: {id: 'alpha.pkg', version: '1.0.0', hostApiVersion: 2, platforms: ALL_PLATFORMS, permissions: []}, grants: [], digest: 'd1'},
          document: {schema: 1, options: [{id: 'accent', type: 'color', label: '主色', default: '#4fa3a5', bindings: []}]},
          platforms: ALL_PLATFORMS,
          requiredCapabilities: [],
          requiredPermissions: []
        },
        {
          reference: 'alpha.pkg/layouts/one',
          plugin: 'alpha.pkg',
          category: 'layouts',
          id: 'one',
          title: '极简布局',
          digest: 'd1',
          extension: {manifest: {id: 'alpha.pkg', version: '1.0.0', hostApiVersion: 2, platforms: ALL_PLATFORMS, permissions: []}, grants: [], digest: 'd1'},
          document: {schema: 1},
          platforms: ALL_PLATFORMS,
          requiredCapabilities: [],
          requiredPermissions: []
        }
      ],
      unavailable: [
        {
          reference: 'beta.pkg/presets/off',
          plugin: 'beta.pkg',
          category: 'presets',
          id: 'off',
          title: '离线搭配',
          reason: 'inactive'
        }
      ]
    }
    expect(availablePresetChoicesFor(catalog)).toEqual([{value: 'alpha.pkg/presets/one', title: '极简搭配', plugin: 'alpha.pkg', label: '极简搭配', optionCount: 1}])
    expect(unavailablePresetReasonFor(catalog, 'alpha.pkg/presets/one')).toBeUndefined()
    expect(unavailablePresetReasonFor(catalog, 'beta.pkg/presets/off')).toBe('插件未启用或未安装')

    const globalPluginState = visualCompositionState(normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {preset: {kind: 'plugin', ref: 'alpha.pkg/presets/one'}}}), normalizeVisualComposition({version: 1, params: {}, layouts: {}}))
    expect(inheritedPresetChoiceFor(globalPluginState, catalog)).toEqual({value: '__inherit', label: '跟随全局 · 极简搭配'})
    const globalBuiltinState = visualCompositionState(normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {preset: {kind: 'builtin'}}}), normalizeVisualComposition({version: 1, params: {}, layouts: {}}))
    expect(inheritedPresetChoiceFor(globalBuiltinState, catalog)).toEqual({value: '__inherit', label: '跟随全局 · 内置播放器'})
  })

  test('summarizes layout, binding, lyric scale, option and legacy edits without false positives on masked builtin', () => {
    const clean = visualCompositionState(normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}}), normalizeVisualComposition({version: 1, params: {}, layouts: {}}))
    expect(summarizeCompositionWork(clean, {device: 'desktop'}).hasCustomWork).toBe(false)

    const lyricOnly = visualCompositionState(normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}}), normalizeVisualComposition({version: 1, params: {}, layouts: {}, paramsByScope: {desktop: {lyric_scale: 1.2}}}))
    expect(summarizeCompositionWork(lyricOnly, {device: 'desktop'})).toMatchObject({hasCustomWork: true, hasLyricScale: true, hasLegacyWork: false, suggestedPanel: 'lyrics', tags: ['歌词字号']})

    const legacy = visualCompositionState(normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}}), normalizeVisualComposition({version: 1, params: {accent: '#123456'}, layouts: {}}))
    expect(summarizeCompositionWork(legacy, {device: 'desktop'})).toMatchObject({hasCustomWork: true, hasLegacyWork: true, suggestedPanel: 'advanced', tags: ['旧版参数']})

    const maskedByBuiltin = visualCompositionState(normalizeVisualIntents({version: 1, regions: {}, devices: {desktop: {preset: {kind: 'builtin'}}}, global: {}}), normalizeVisualComposition({version: 1, params: {accent: '#123456'}, layouts: {}}))
    expect(summarizeCompositionWork(maskedByBuiltin, {device: 'desktop'}).hasCustomWork).toBe(false)

    const adjKey = visualLayoutAdjustmentKey('desktop', 'layout:player', 'builtin/player@1')!
    const layoutEdited = visualCompositionState(normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {}}), normalizeVisualComposition({version: 1, params: {}, layouts: {}, adjustments: {[adjKey]: [{op: 'hide', region: 'player.mode'}]}}))
    expect(summarizeCompositionWork(layoutEdited, {device: 'desktop'})).toMatchObject({hasCustomWork: true, hasLayoutEdits: true, suggestedPanel: 'layout', tags: ['布局与顺序']})
  })
})

describe('R52 finished-product picker and layered advanced editor', () => {
  test('ordinary settings entry opens in select mode with offline built-in player and no empty form', async () => {
    const host = await setupHost()
    try {
      const view = render(<PlayerCompositionSettings />)
      const trigger = requiredElement<HTMLButtonElement>(view.container, 'button.composition-setting')
      expect(trigger.textContent).toContain('播放搭配')
      expect(trigger.textContent).toContain('当前 内置播放器 · 桌面')
      // Grouped settings rows sit on the group surface; painting a nested card surface makes the row read as pressed.
      expect(trigger.getAttribute('data-material-role')).toBeNull()
      expect(trigger.getAttribute('data-surface')).toBeNull()
      fireEvent.click(trigger)

      await waitFor(() => expect(document.querySelector('.composition-editor[data-composition-mode="select"]') !== null).toBe(true))
      const editor = requiredElement<HTMLElement>(document, '.composition-editor')
      expect(editor.querySelector('.composition-device-chip')?.textContent).toBe('当前设备 · 桌面')
      expect(editor.querySelector('.composition-picker-status')?.textContent).not.toContain('桌面')
      expect(editor.querySelector('.composition-inspector') === null).toBe(true)
      expect(editor.querySelector('.composition-params-panel')?.getAttribute('aria-label')).toBe('基础微调')
      expect(editor.querySelector('[data-focus="composition-params-more"]')?.getAttribute('aria-expanded')).toBe('false')
      expect(editor.querySelector('.composition-params-panel')?.textContent).toContain('歌词字号')
      expect(editor.querySelector('.composition-params-panel')?.textContent).toContain('显示封面')
      expect(editor.querySelector('.composition-params-panel')?.textContent).not.toContain('主色')
      expect(editor.querySelector('.composition-params-panel')?.textContent).not.toContain('强度')
      expect(editor.querySelector('[data-focus="composition-preview-device"]') === null).toBe(true)
      expect(requiredElement<HTMLButtonElement>(editor, '[data-focus="composition-choice-builtin"]').getAttribute('aria-pressed')).toBe('true')
      expect(editor.querySelector('.composition-picker-empty')?.textContent).toContain('当前未安装其他播放搭配')
      expect(editor.querySelector('.composition-picker-work') === null).toBe(true)
      await waitFor(() => expect(editor.querySelector('.composition-preview-surface') !== null).toBe(true))
      expect(host.writes).toHaveLength(0)
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('single and multiple installed presets apply in two clicks without entering advanced editing', async () => {
    const singleHost = await setupHost({packs: [buildPluginPack('alpha.pkg', '清简版', 'clean', '清简播放页')]})
    try {
      const view = render(<CompositionEditorDialog onClose={() => undefined} />)
      await waitFor(() => expect(document.querySelector('[data-focus="composition-choice-0"]') !== null).toBe(true))
      const editor = requiredElement<HTMLElement>(document, '.composition-editor')
      expect(editor.getAttribute('data-composition-mode')).toBe('select')
      expect(editor.querySelector('.composition-picker-empty') === null).toBe(true)
      expect(editor.querySelector('.composition-params-panel')?.getAttribute('aria-label')).toBe('基础微调')

      const choice = requiredElement<HTMLButtonElement>(editor, '[data-focus="composition-choice-0"]')
      expect(choice.textContent).toContain('清简播放页')
      expect(choice.textContent).not.toContain('alpha.pkg')
      expect(choice.title).not.toContain('alpha.pkg')
      fireEvent.click(choice)
      await waitFor(() => expect(choice.getAttribute('aria-pressed')).toBe('true'))
      await waitFor(() => expect(editor.querySelector('.composition-params-panel') === null).toBe(true))
      expect(editor.querySelector('.composition-picker-meta')?.textContent).not.toContain('可调')
      expect(editor.querySelector('.composition-picker-meta')?.textContent).not.toContain('选项')
      expect(singleHost.writes).toHaveLength(0)

      fireEvent.click(requiredElement<HTMLButtonElement>(editor, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(getVisualSelection().byTarget.preset.reference).toBe('alpha.pkg/presets/clean'))
      expect(singleHost.writes.filter(write => write.key === VISUAL_STATE_KEY)).toHaveLength(1)
      view.unmount()
    } finally {
      cleanup()
      singleHost.stop()
    }

    const multiHost = await setupHost({
      packs: [buildPluginPack('alpha.pkg', '清简版', 'clean', '清简播放页'), buildPluginPack('beta.pkg', '黑胶版', 'vinyl', '黑胶唱片')]
    })
    try {
      render(<CompositionEditorDialog onClose={() => undefined} />)
      await waitFor(() => expect(document.querySelectorAll('.composition-choice').length).toBe(3))
      const editor = requiredElement<HTMLElement>(document, '.composition-editor')
      expect(editor.querySelector('.composition-picker-count')?.textContent).toBe('3 款可用')
      fireEvent.click(requiredElement<HTMLButtonElement>(editor, '[data-focus="composition-choice-1"]'))
      await waitFor(() => expect(requiredElement<HTMLButtonElement>(editor, '[data-focus="composition-choice-1"]').getAttribute('aria-pressed')).toBe('true'))
      expect(multiHost.writes).toHaveLength(0)
      fireEvent.click(requiredElement<HTMLButtonElement>(editor, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(getVisualIntents().devices.desktop?.preset).toEqual({kind: 'plugin', ref: 'beta.pkg/presets/vinyl'}))
    } finally {
      cleanup()
      multiHost.stop()
    }
  })

  test('unavailable active preset shows fallback notice and allows restoring built-in player', async () => {
    const host = await setupHost()
    try {
      await setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: 'missing.pkg/presets/gone'})
      await whenVisualSelectionSettled()
      const view = render(<CompositionEditor initialMode="select" />)
      await waitFor(() => expect(view.container.querySelector('.composition-picker-alert') !== null).toBe(true))
      expect(view.container.querySelector('.composition-status-badge')?.textContent).toBe('已回退内置')
      expect(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-choice-builtin"]').getAttribute('aria-pressed')).toBe('false')

      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-choice-builtin"]'))
      await waitFor(() => expect(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-choice-builtin"]').getAttribute('aria-pressed')).toBe('true'))
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(getVisualIntents().devices.desktop?.preset).toEqual({kind: 'builtin'}))
      await waitFor(() => expect(view.container.querySelector('.composition-picker-alert') === null).toBe(true))
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('existing custom and legacy works expose continue-editing directly to the relevant advanced panel', async () => {
    const host = await setupHost()
    try {
      setVisualComposition(normalizeVisualComposition({version: 1, params: {accent: '#123456'}, layouts: {}}))
      await whenVisualSelectionSettled()
      const settingsView = render(<PlayerCompositionSettings />)
      expect(requiredElement<HTMLButtonElement>(settingsView.container, 'button.composition-setting').textContent).toContain('已自定义')
      settingsView.unmount()

      const view = render(<CompositionEditor initialMode="select" />)
      await waitFor(() => expect(view.container.querySelector('.composition-picker-work') !== null).toBe(true))
      expect(view.container.querySelector('.composition-picker-work')?.textContent).toContain('检测到已有搭配配置')
      expect(view.container.querySelector('.composition-picker-work')?.textContent).toContain('旧版参数')

      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-continue-editing"]'))
      await waitFor(() => expect(view.container.querySelector('.composition-editor')?.getAttribute('data-composition-mode')).toBe('advanced'))
      expect(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-category-advanced"]').getAttribute('aria-expanded')).toBe('true')
      expect(document.activeElement === view.container.querySelector('[data-focus="composition-category-advanced"]')).toBe(true)
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('large edition keeps select mode, stable focus hooks and advanced entry accessible', async () => {
    const host = await setupHost({packs: [buildPluginPack('alpha.pkg', '清简版', 'clean', '清简播放页')], device: 'car', platform: 'car'})
    try {
      const view = render(<CompositionEditorDialog large onClose={() => undefined} />)
      await waitFor(() => expect(document.querySelector('.composition-editor.composition-editor-large') !== null).toBe(true))
      const editor = requiredElement<HTMLElement>(document, '.composition-editor')
      expect(editor.getAttribute('data-composition-mode')).toBe('select')
      expect(editor.querySelector('.composition-device-chip')?.textContent).toBe('当前设备 · 车机')
      expect(editor.querySelector('[data-focus="composition-choice-builtin"]') !== null).toBe(true)
      expect(editor.querySelector('[data-focus="composition-open-advanced"]') !== null).toBe(true)
      view.unmount()
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('switching between select and advanced keeps the same preview mount, preserves draft and restores focus', async () => {
    const host = await setupHost({packs: [buildPluginPack('alpha.pkg', '清简版', 'clean', '清简播放页')]})
    try {
      const view = render(<CompositionEditor initialMode="select" />)
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface') !== null).toBe(true))
      const initialPreviewSurface = view.container.querySelector('.composition-preview-surface')
      const openAdvanced = requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-open-advanced"]')
      openAdvanced.focus()
      fireEvent.click(openAdvanced)

      await waitFor(() => expect(view.container.querySelector('.composition-editor')?.getAttribute('data-composition-mode')).toBe('advanced'))
      expect(view.container.querySelector('.composition-preview-surface') === initialPreviewSurface).toBe(true)
      expect(document.activeElement === view.container.querySelector('[data-focus="composition-back-to-select"]')).toBe(true)
      expect(view.container.querySelectorAll('.composition-category').length).toBe(4)

      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-category-lyrics"]'))
      const scale = requiredElement<HTMLInputElement>(view.container, '#composition-lyric-scale')
      fireEvent.change(scale, {target: {value: '120'}})
      await waitFor(() => expect(view.container.textContent).toContain('1 项改动未应用'))

      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-back-to-select"]'))
      await waitFor(() => expect(view.container.querySelector('.composition-editor')?.getAttribute('data-composition-mode')).toBe('select'))
      expect(view.container.querySelector('.composition-preview-surface') === initialPreviewSurface).toBe(true)
      expect(view.container.querySelector('.composition-status-badge')?.textContent).toBe('1 项未应用')
      expect(document.activeElement === view.container.querySelector('[data-focus="composition-open-advanced"]')).toBe(true)
      expect(host.writes).toHaveLength(0)

      // Returning to select while on a cross-device preview provides a one-click reset back to local device.
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-open-advanced"]'))
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-category-advanced"]'))
      await chooseSelectOption(requiredElement<HTMLElement>(view.container, '#composition-panel-advanced'), '选择预览设备', '手机 · 390px')
      await waitFor(() => expect(view.container.querySelector('.composition-readonly-badge') !== null).toBe(true))
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-back-to-select"]'))
      await waitFor(() => expect(view.container.querySelector('.composition-picker-readonly') !== null).toBe(true))
      expect(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-choice-builtin"]').disabled).toBe(true)
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-reset-device-preview"]'))
      await waitFor(() => expect(view.container.querySelector('.composition-picker-readonly') === null).toBe(true))
      expect(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-choice-builtin"]').disabled).toBe(false)
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('standalone CompositionEditor defaults to advanced mode to preserve legacy callers', async () => {
    const host = await setupHost()
    try {
      const view = render(<CompositionEditor />)
      await waitFor(() => expect(view.container.querySelector('.composition-editor')?.getAttribute('data-composition-mode')).toBe('advanced'))
      expect(view.container.querySelector('.composition-inspector') !== null).toBe(true)
      expect(view.container.querySelector('[data-focus="composition-category-advanced"]') !== null).toBe(true)
    } finally {
      cleanup()
      host.stop()
    }
  })
})
