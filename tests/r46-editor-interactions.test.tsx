// @vitest-environment jsdom
import {readFile, readdir} from 'node:fs/promises'
import {join} from 'node:path'
import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'

type PlayerCall = [string, ...unknown[]]

const playerFixture = vi.hoisted(() => {
  const calls: PlayerCall[] = []
  const listeners = new Set<() => void>()
  const state: Record<string, unknown> = {
    current: null,
    queue: [],
    status: 'idle',
    progressSeconds: 0,
    durationSeconds: 0,
    volume: 0.5,
    muted: false,
    queueOpen: false,
    shuffled: false,
    repeatMode: 'off',
    rate: 1
  }
  const notify = () => {
    for (const listener of [...listeners]) listener()
  }
  const fixture = {
    state,
    calls,
    listeners,
    notify,
    favoriteEvents: 0,
    hookCalls: 0,
    getStateCalls: 0,
    reset(overrides: Record<string, unknown> = {}) {
      calls.length = 0
      Object.assign(state, {
        current: {id: 'track:1', title: '清梦测试曲', artist: '测试歌手', coverUrl: 'data:image/svg+xml,<svg/>', liked: false, durationSeconds: 120},
        queue: [
          {id: 'track:1', title: '清梦测试曲', artist: '测试歌手', coverUrl: 'data:image/svg+xml,<svg/>', liked: false, durationSeconds: 120},
          {id: 'track:2', title: '下一首测试曲', artist: '测试歌手', coverUrl: 'data:image/svg+xml,<svg/>', liked: false, durationSeconds: 180}
        ],
        status: 'playing',
        progressSeconds: 30,
        durationSeconds: 120,
        volume: 0.5,
        muted: false,
        queueOpen: false,
        shuffled: false,
        repeatMode: 'off',
        rate: 1,
        ...overrides
      })
      notify()
    }
  }
  state.toggle = () => {
    calls.push(['toggle'])
    state.status = state.status === 'playing' ? 'paused' : 'playing'
    notify()
  }
  state.previous = async () => {
    calls.push(['previous'])
  }
  state.next = async () => {
    calls.push(['next'])
  }
  state.seek = (seconds: number) => {
    calls.push(['seek', seconds])
  }
  state.setVolume = (value: number) => {
    calls.push(['setVolume', value])
    state.volume = value
    notify()
  }
  state.toggleQueue = () => {
    calls.push(['toggleQueue'])
    state.queueOpen = !state.queueOpen
    notify()
  }
  state.cyclePlaybackMode = () => {
    calls.push(['cyclePlaybackMode'])
  }
  return fixture
})

vi.mock('@tauri-apps/api/core', () => ({invoke: async () => null, isTauri: () => false}))
vi.mock('@tauri-apps/api/event', () => ({listen: async () => () => undefined, emitTo: async () => undefined}))
vi.mock('@tauri-apps/api/window', () => ({getCurrentWindow: () => ({startDragging: async () => undefined})}))
vi.mock('../src/features/player/playerStore', async () => {
  const React = await import('react')
  function usePlayerStore<T>(selector: (state: Record<string, unknown>) => T): T {
    playerFixture.hookCalls++
    return React.useSyncExternalStore(
      listener => {
        playerFixture.listeners.add(listener)
        return () => playerFixture.listeners.delete(listener)
      },
      () => selector(playerFixture.state),
      () => selector(playerFixture.state)
    )
  }
  usePlayerStore.getState = () => {
    playerFixture.getStateCalls++
    return playerFixture.state
  }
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
const elementPrototype = window.HTMLElement.prototype as unknown as {
  setPointerCapture?: (pointerId: number) => void
  releasePointerCapture?: (pointerId: number) => void
}
elementPrototype.setPointerCapture ??= () => {}
elementPrototype.releasePointerCapture ??= () => {}
window.addEventListener('bilimusic-favorite-toggle', () => {
  playerFixture.favoriteEvents++
})

const {CompositionEditor} = await import('../src/features/settings/PlayerCompositionSettings')
const {getVisualComposition, getVisualIntents, getVisualSelection, installVisualComposition, installVisualHost, refreshVisualExtensions, resolveVisualLyricScale, resolveVisualSurfaceLayout, setVisualComposition, setVisualPreference, visualLayoutAdjustmentKey, whenVisualSelectionSettled} =
  await import('../src/features/visual/index')

const VISUAL_STATE_KEY = 'bilimusic.visual.state.v2'
const VISUAL_STATE_LOCK_KEY = 'bilimusic.visual.state.v2.lock'

type PluginManifest = {
  readonly id: string
  readonly permissions?: readonly {readonly name: string}[]
  readonly contributes?: Partial<Record<'layouts' | 'widgets' | 'effects' | 'presets', readonly {readonly id: string; readonly entry: string}[]>>
}

type PluginFixture = {
  readonly extensions: unknown[]
  readonly documents: Map<string, {readonly digest: string; readonly document: unknown}>
}

type MemoryStorage = {
  readonly getItem: (key: string) => string | null
  readonly setItem: (key: string, value: string) => void
  readonly removeItem: (key: string) => void
}

type HostFixture = {
  readonly stop: () => void
  readonly storage: MemoryStorage
  readonly values: Map<string, string>
  readonly writes: {key: string; value: string}[]
  readonly control: {failWrites: boolean}
}

type PersistedVisualState = {
  readonly version?: number
  readonly revision?: number
  readonly intents?: {
    readonly global?: Record<string, unknown>
    readonly devices?: Record<string, Record<string, unknown> | undefined>
  }
  readonly composition?: {
    readonly params?: Record<string, unknown>
    readonly paramsByScope?: Record<string, Record<string, unknown> | undefined>
    readonly layouts?: Record<string, unknown>
    readonly adjustments?: Record<string, unknown>
  }
}

let pluginFixturePromise: Promise<PluginFixture> | undefined

async function readPluginJson<T>(relativePath: string): Promise<T> {
  return JSON.parse(await readFile(join(process.cwd(), 'plugins/visual', relativePath), 'utf8')) as T
}

function loadPluginFixture(): Promise<PluginFixture> {
  if (!pluginFixturePromise) {
    pluginFixturePromise = (async () => {
      const extensions: unknown[] = []
      const documents = new Map<string, {readonly digest: string; readonly document: unknown}>()
      for (const dir of await readdir(join(process.cwd(), 'plugins/visual'))) {
        let manifest: PluginManifest
        try {
          manifest = await readPluginJson<PluginManifest>(`${dir}/manifest.json`)
        } catch {
          continue
        }
        const grants = (manifest.permissions ?? []).map(permission => ({name: permission.name}))
        const digest = `${dir}-digest`
        extensions.push({manifest, grants, digest})
        for (const category of ['layouts', 'widgets', 'effects', 'presets'] as const) {
          for (const item of manifest.contributes?.[category] ?? []) {
            documents.set(`${manifest.id}/${category}/${item.id}`, {
              digest,
              document: await readPluginJson<unknown>(`${dir}/${item.entry}`)
            })
          }
        }
      }
      return {extensions, documents}
    })()
  }
  return pluginFixturePromise
}

async function setupHost(options: {withPlugins?: boolean; globalPreset?: boolean} = {}): Promise<HostFixture> {
  const {withPlugins = true, globalPreset = withPlugins} = options
  let extensions: unknown[] = []
  let documents = new Map<string, {readonly digest: string; readonly document: unknown}>()
  if (withPlugins) {
    const fixture = await loadPluginFixture()
    extensions = structuredClone(fixture.extensions)
    documents = fixture.documents
  }
  const values = new Map<string, string>()
  const writes: {key: string; value: string}[] = []
  const control = {failWrites: false}
  const storage: MemoryStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => {
      if (control.failWrites) throw new Error('storage write failed')
      values.set(key, String(value))
      if (key !== VISUAL_STATE_LOCK_KEY) writes.push({key, value: String(value)})
    },
    removeItem: key => values.delete(key)
  }
  const stopHost = installVisualHost({
    storage,
    loadDocument: async request => {
      const found = documents.get(`${request.pluginId}/${request.category}/${request.id}`)
      if (!found) throw Object.assign(new Error('not found'), {code: 'not_found'})
      return {digest: request.digest, document: structuredClone(found.document)}
    }
  })
  const stopComposition = installVisualComposition({storage})
  await refreshVisualExtensions(extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
  await whenVisualSelectionSettled()
  if (globalPreset) {
    await setVisualPreference({scope: 'global', target: 'preset', choice: 'clear.dream/presets/player'})
    await whenVisualSelectionSettled()
  }
  return {
    stop: () => {
      stopHost()
      stopComposition()
    },
    storage,
    values,
    writes,
    control
  }
}

function persistedVisualState(host: HostFixture): PersistedVisualState {
  const raw = host.values.get(VISUAL_STATE_KEY)
  return raw ? (JSON.parse(raw) as PersistedVisualState) : {}
}

function openCategory(container: HTMLElement, id: string) {
  const selector = `[data-focus="composition-category-${id}"]`
  const button = container.querySelector<HTMLButtonElement>(selector)
  if (!button) throw new Error(`missing composition category ${id}`)
  if (button.getAttribute('aria-expanded') !== 'true') fireEvent.click(button)
  expect(container.querySelector(selector)?.getAttribute('aria-expanded')).toBe('true')
}

function selectRegion(container: HTMLElement, id: string) {
  const row = container.querySelector<HTMLButtonElement>(`.composition-region[data-region-id="${id}"] .composition-region-main`)
  if (!row) throw new Error(`missing composition region ${id}`)
  fireEvent.click(row)
}

function categoryPanel(container: HTMLElement, id: string) {
  const panel = container.querySelector<HTMLElement>(`#composition-panel-${id}`)
  if (!panel) throw new Error(`missing composition panel ${id}`)
  return panel
}

async function chooseSelectOption(container: HTMLElement, label: string, optionName: string) {
  const trigger = within(container).getByRole('combobox', {name: label})
  fireEvent.click(trigger)
  const listbox = await screen.findByRole('listbox', {name: label})
  fireEvent.click(within(listbox).getByRole('option', {name: optionName}))
  await waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('false'))
}

async function runMoreMenuAction(name: string) {
  const trigger = screen.getByRole('button', {name: '更多搭配操作'})
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger)
  const menu = await screen.findByRole('menu', {name: '更多搭配操作'})
  fireEvent.click(within(menu).getByRole('menuitem', {name}))
}

function previewSurface(container: HTMLElement) {
  const surface = container.querySelector<HTMLElement>('.composition-preview-surface')
  if (!surface) throw new Error('missing preview surface')
  return surface
}

beforeEach(() => {
  playerFixture.reset()
  playerFixture.favoriteEvents = 0
  playerFixture.hookCalls = 0
  playerFixture.getStateCalls = 0
})

afterEach(() => {
  cleanup()
})

describe('R46 editor real interactions', () => {
  test('no-plugin built-in preview is real, preview actions stay local, lyrics scale applies and only apply writes', async () => {
    const host = await setupHost({withPlugins: false})
    try {
      const view = render(<CompositionEditor />)
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface [data-region="player.title"]')).not.toBeNull())
      const surface = previewSurface(view.container)
      expect(surface.className).toContain('builtin-page-layout')
      expect(surface.getAttribute('data-visual-layout')).toBe('player')
      expect(surface.getAttribute('data-layout-preview')).toBe('true')
      expect(view.container.querySelector('.composition-preview-frame')?.getAttribute('data-preview-device')).toBe('desktop')
      expect(view.container.querySelector('.composition-preview-surface .lyrics-view')).not.toBeNull()
      expect(view.container.querySelector('.composition-preview-surface .player-dock')).not.toBeNull()
      expect(view.container.querySelector('.composition-preview-surface .lyrics-scroll.composition-preview-lyrics')).not.toBeNull()
      expect(view.container.querySelector('.composition-preview-surface .visual-host-title strong')?.textContent).toBe('清梦测试曲')
      expect(view.container.querySelector('.composition-preview-empty')).toBeNull()
      expect(host.writes).toHaveLength(0)

      const hooksBefore = playerFixture.hookCalls
      const callsBefore = playerFixture.calls.length
      const realBefore = JSON.stringify(playerFixture.state)
      const preview = () => previewSurface(view.container)
      expect(preview().querySelector('[data-focus="visual:play"]')?.getAttribute('aria-label')).toBe('暂停')
      fireEvent.click(preview().querySelector('[data-focus="visual:play"]') as HTMLButtonElement)
      await waitFor(() => expect(preview().querySelector('[data-focus="visual:play"]')?.getAttribute('aria-label')).toBe('播放'))
      fireEvent.click(preview().querySelector('[data-focus="visual:next"]') as HTMLButtonElement)
      await waitFor(() => expect(preview().querySelector('.visual-host-title strong')?.textContent).toBe('下一首测试曲'))
      fireEvent.click(preview().querySelector('[data-focus="visual:previous"]') as HTMLButtonElement)
      await waitFor(() => expect(preview().querySelector('.visual-host-title strong')?.textContent).toBe('清梦测试曲'))
      const favorite = preview().querySelector('[data-focus="visual:favorite"]') as HTMLButtonElement
      expect(favorite.getAttribute('aria-pressed')).toBe('false')
      fireEvent.click(favorite)
      await waitFor(() => expect(preview().querySelector('[data-focus="visual:favorite"]')?.getAttribute('aria-pressed')).toBe('true'))
      expect(playerFixture.hookCalls).toBe(hooksBefore)
      expect(playerFixture.calls).toHaveLength(callsBefore)
      expect(playerFixture.favoriteEvents).toBe(0)
      expect(JSON.stringify(playerFixture.state)).toBe(realBefore)

      openCategory(view.container, 'lyrics')
      const scale = view.container.querySelector<HTMLInputElement>('#composition-lyric-scale')
      if (!scale) throw new Error('missing lyric scale control')
      expect(scale.value).toBe('100')
      fireEvent.change(scale, {target: {value: '130'}})
      await waitFor(() => expect(view.container.querySelector('.composition-lyrics output')?.textContent).toBe('130%'))
      await waitFor(() => expect(view.container.querySelector('.composition-preview-frame')?.getAttribute('data-preview-lyric-scale')).toBe('1.3'))
      expect(view.container.querySelector('.composition-preview-lyrics')?.getAttribute('data-lyric-scale')).toBe('1.3')
      expect(host.writes).toHaveLength(0)
      const apply = view.getByRole('button', {name: '应用搭配更改'}) as HTMLButtonElement
      expect(apply.hasAttribute('disabled')).toBe(false)
      fireEvent.click(apply)
      await waitFor(() => expect(getVisualComposition().paramsByScope?.desktop?.lyric_scale).toBeCloseTo(1.3))
      expect(getVisualComposition().params).toEqual({})
      expect(host.writes).toHaveLength(1)
      expect(host.writes[0]?.key).toBe(VISUAL_STATE_KEY)
      const persisted = persistedVisualState(host)
      expect(persisted.version).toBe(2)
      expect(persisted.composition?.paramsByScope?.desktop?.lyric_scale).toBeCloseTo(1.3)
      await waitFor(() => expect(resolveVisualLyricScale(getVisualSelection(), getVisualComposition())).toBeCloseTo(1.3))
      expect(playerFixture.calls).toHaveLength(callsBefore)
      expect(JSON.stringify(playerFixture.state)).toBe(realBefore)
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('built-in buttons swap, hidden regions restore before and after apply, and semantic edits persist', async () => {
    const host = await setupHost({withPlugins: false})
    try {
      const view = render(<CompositionEditor />)
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface [data-region="player.mode"]')).not.toBeNull())
      openCategory(view.container, 'layout')
      await waitFor(() => expect(view.container.querySelector('.composition-region[data-region-id="player.favorite"]')).not.toBeNull())
      selectRegion(view.container, 'player.favorite')
      await chooseSelectOption(categoryPanel(view.container, 'layout'), 'player.favorite 的绑定', '宿主控件 · queue')
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface [data-region="player.favorite"] [data-focus="visual:queue"]')).not.toBeNull())
      selectRegion(view.container, 'player.queue')
      await chooseSelectOption(categoryPanel(view.container, 'layout'), 'player.queue 的绑定', '宿主控件 · favorite')
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface [data-region="player.queue"] [data-focus="visual:favorite"]')).not.toBeNull())
      expect(view.container.querySelector('.composition-preview-surface [data-region="player.favorite"] [data-focus="visual:queue"]')).not.toBeNull()
      expect(host.writes).toHaveLength(0)

      fireEvent.click(view.getByRole('button', {name: '移除 player.mode'}))
      await waitFor(() => expect(view.container.querySelector('.composition-region[data-region-id="player.mode"]')).toBeNull())
      expect(view.container.querySelector('.composition-hidden-region[data-hidden-region-id="player.mode"]')).not.toBeNull()
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface [data-region="player.mode"]')).toBeNull())
      fireEvent.click(view.getByRole('button', {name: '还原 player.mode'}))
      await waitFor(() => expect(view.container.querySelector('.composition-region[data-region-id="player.mode"]')).not.toBeNull())
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface [data-region="player.mode"]')).not.toBeNull())
      expect(view.container.querySelector('.composition-hidden-region[data-hidden-region-id="player.mode"]')).toBeNull()
      expect(host.writes).toHaveLength(0)

      fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
      await waitFor(() => expect(getVisualIntents().devices.desktop?.['region:player.favorite']).toEqual({kind: 'host', ref: 'host/controls/queue'}))
      await waitFor(() => expect(getVisualIntents().devices.desktop?.['region:player.queue']).toEqual({kind: 'host', ref: 'host/controls/favorite'}))
      await waitFor(() => expect(getVisualSelection().byTarget['region:player.favorite']).toMatchObject({kind: 'host', hostControl: 'queue'}))
      await waitFor(() => expect(getVisualSelection().byTarget['region:player.queue']).toMatchObject({kind: 'host', hostControl: 'favorite'}))
      expect(getVisualComposition().adjustments).toBeUndefined()
      expect(host.writes).toHaveLength(1)

      fireEvent.click(view.getByRole('button', {name: '移除 player.mode'}))
      await waitFor(() => expect(view.container.querySelector('.composition-hidden-region[data-hidden-region-id="player.mode"]')).not.toBeNull())
      fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
      const adjustmentKey = visualLayoutAdjustmentKey('desktop', 'layout:player', 'builtin/player@1')
      if (!adjustmentKey) throw new Error('missing adjustment key')
      await waitFor(() => expect(getVisualComposition().adjustments?.[adjustmentKey]).toEqual([{op: 'hide', region: 'player.mode'}]))
      expect(host.writes).toHaveLength(2)
      expect(persistedVisualState(host).composition?.adjustments?.[adjustmentKey]).toEqual([{op: 'hide', region: 'player.mode'}])
      expect(getVisualIntents().devices.desktop?.['region:player.favorite']).toEqual({kind: 'host', ref: 'host/controls/queue'})

      view.unmount()
      const restoredView = render(<CompositionEditor />)
      openCategory(restoredView.container, 'layout')
      await waitFor(() => expect(restoredView.container.querySelector('.composition-hidden-region[data-hidden-region-id="player.mode"]')).not.toBeNull())
      expect(restoredView.container.querySelector('.composition-region[data-region-id="player.mode"]')).toBeNull()
      await waitFor(() => expect(restoredView.container.querySelector('.composition-preview-surface [data-region="player.mode"]')).toBeNull())
      expect(restoredView.container.querySelector('.composition-preview-surface [data-region="player.favorite"] [data-focus="visual:queue"]')).not.toBeNull()
      expect(restoredView.container.querySelector('.composition-preview-surface [data-region="player.queue"] [data-focus="visual:favorite"]')).not.toBeNull()
      fireEvent.click(restoredView.getByRole('button', {name: '还原 player.mode'}))
      await waitFor(() => expect(restoredView.container.querySelector('.composition-preview-surface [data-region="player.mode"]')).not.toBeNull())
      expect(host.writes).toHaveLength(2)
      fireEvent.click(restoredView.getByRole('button', {name: '应用搭配更改'}))
      await waitFor(() => expect(getVisualComposition().adjustments).toBeUndefined())
      expect(host.writes).toHaveLength(3)
      expect(persistedVisualState(host).composition?.adjustments).toBeUndefined()
      expect(getVisualIntents().devices.desktop?.['region:player.favorite']).toEqual({kind: 'host', ref: 'host/controls/queue'})
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('closing the editor cancels exit and discards changes without writing storage', async () => {
    const host = await setupHost({withPlugins: false})
    try {
      const onClose = vi.fn()
      const view = render(<CompositionEditor onClose={onClose} />)
      await waitFor(() => expect(view.container.querySelector('.composition-region[data-region-id="player.mode"]')).not.toBeNull())
      openCategory(view.container, 'layout')
      fireEvent.click(view.getByRole('button', {name: '移除 player.mode'}))
      await waitFor(() => expect(view.container.querySelector('.composition-hidden-region[data-hidden-region-id="player.mode"]')).not.toBeNull())
      expect(host.writes).toHaveLength(0)

      fireEvent.click(view.getByRole('button', {name: '关闭搭配编辑器'}))
      const confirm = await screen.findByRole('dialog', {name: '放弃未保存的修改？'})
      expect(confirm.textContent).toContain('当前有 1 项搭配修改还没有应用')
      fireEvent.click(within(confirm).getByRole('button', {name: '继续编辑'}))
      await waitFor(() => expect(screen.queryByRole('dialog', {name: '放弃未保存的修改？'})).toBeNull())
      expect(onClose).not.toHaveBeenCalled()
      expect(view.container.querySelector('.composition-hidden-region[data-hidden-region-id="player.mode"]')).not.toBeNull()
      expect(host.writes).toHaveLength(0)

      fireEvent.click(view.getByRole('button', {name: '关闭搭配编辑器'}))
      const confirmAgain = await screen.findByRole('dialog', {name: '放弃未保存的修改？'})
      fireEvent.click(within(confirmAgain).getByRole('button', {name: '放弃修改'}))
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(screen.queryByRole('dialog', {name: '放弃未保存的修改？'})).toBeNull())
      expect(host.writes).toHaveLength(0)
      expect(getVisualComposition().adjustments).toBeUndefined()
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('choosing an installed preset and applying takes two clicks without intermediate writes', async () => {
    const host = await setupHost({withPlugins: true, globalPreset: false})
    try {
      const view = render(<CompositionEditor />)
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface [data-region="player.title"]')).not.toBeNull())
      const preset = await view.findByRole('button', {name: '满船清梦 · clear.dream'})
      expect(host.writes).toHaveLength(0)
      fireEvent.click(preset)
      await waitFor(() => expect(preset.getAttribute('aria-pressed')).toBe('true'))
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface .visual-turntable')).not.toBeNull())
      expect(host.writes).toHaveLength(0)
      const apply = view.getByRole('button', {name: '应用搭配更改'}) as HTMLButtonElement
      expect(apply.hasAttribute('disabled')).toBe(false)
      fireEvent.click(apply)
      await waitFor(() => expect(getVisualSelection().byTarget.preset.reference).toBe('clear.dream/presets/player'))
      expect(getVisualIntents().devices.desktop?.preset).toEqual({kind: 'plugin', ref: 'clear.dream/presets/player'})
      expect(host.writes).toHaveLength(1)
      expect(persistedVisualState(host).intents?.devices?.desktop?.preset).toEqual({kind: 'plugin', ref: 'clear.dream/presets/player'})
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('default and re-inherit stay draft-only, preserve other devices and global values, and read-only preview blocks edits', async () => {
    const host = await setupHost({withPlugins: true, globalPreset: true})
    try {
      await setVisualPreference({scope: 'device', device: 'tablet', target: 'layout:player', choice: 'builtin'})
      await setVisualPreference({scope: 'device', device: 'phone', target: 'region:player.favorite', choice: 'off'})
      await setVisualPreference({scope: 'global', target: 'region:player.queue', choice: 'builtin'})
      await whenVisualSelectionSettled()
      setVisualComposition({version: 1, params: {accent: '#123456'}, layouts: {}, paramsByScope: {tablet: {accent: '#aa0000'}, phone: {accent: '#00aa00'}}})
      const otherDeviceState = () =>
        JSON.stringify({
          globalPreset: getVisualIntents().global.preset,
          globalQueue: getVisualIntents().global['region:player.queue'],
          regions: getVisualIntents().regions,
          tablet: getVisualIntents().devices.tablet,
          phone: getVisualIntents().devices.phone,
          globalParams: getVisualComposition().params,
          tabletParams: getVisualComposition().paramsByScope?.tablet,
          phoneParams: getVisualComposition().paramsByScope?.phone
        })
      const otherBefore = otherDeviceState()
      const writesBefore = host.writes.length
      const view = render(<CompositionEditor />)
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface [data-region="player.title"]')).not.toBeNull())
      expect(view.getByRole('button', {name: '我的搭配'}).getAttribute('aria-pressed')).toBe('true')

      fireEvent.click(view.getByRole('button', {name: '默认'}))
      await waitFor(() => expect(view.getByRole('button', {name: '默认'}).getAttribute('aria-pressed')).toBe('true'))
      expect(host.writes).toHaveLength(writesBefore)
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface')?.className).toContain('builtin-page-layout'))
      fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
      await waitFor(() => expect(getVisualIntents().devices.desktop?.preset).toEqual({kind: 'builtin'}))
      await waitFor(() => expect(getVisualSelection().byTarget.preset.kind).toBe('builtin'))
      await waitFor(() => {
        const resolved = resolveVisualSurfaceLayout(getVisualSelection(), getVisualComposition(), 'player')
        expect(resolved?.entry.kind).toBe('builtin')
        expect(resolved?.layoutRef).toBe('builtin/player@1')
      })
      expect(host.writes).toHaveLength(writesBefore + 1)
      expect(persistedVisualState(host).intents?.devices?.desktop?.preset).toEqual({kind: 'builtin'})
      expect(otherDeviceState()).toBe(otherBefore)

      await waitFor(() => expect(view.getByRole('button', {name: '我的搭配'}).getAttribute('aria-pressed')).toBe('false'))
      fireEvent.click(view.getByRole('button', {name: '我的搭配'}))
      await waitFor(() => expect(view.getByRole('button', {name: '我的搭配'}).getAttribute('aria-pressed')).toBe('true'))
      expect(host.writes).toHaveLength(writesBefore + 1)
      fireEvent.click(view.getByRole('button', {name: '应用搭配更改'}))
      await waitFor(() => expect(getVisualIntents().devices.desktop?.preset).toBeUndefined())
      await waitFor(() => expect(getVisualSelection().byTarget.preset.reference).toBe('clear.dream/presets/player'))
      expect(host.writes).toHaveLength(writesBefore + 2)
      expect(persistedVisualState(host).intents?.devices?.desktop?.preset).toBeUndefined()
      expect(otherDeviceState()).toBe(otherBefore)

      openCategory(view.container, 'advanced')
      await chooseSelectOption(categoryPanel(view.container, 'advanced'), '选择预览设备', '手机 · 390px')
      await waitFor(() => expect(view.container.querySelector('.composition-readonly-badge')?.textContent).toBe('只读预览'))
      expect((view.getByRole('button', {name: '默认'}) as HTMLButtonElement).hasAttribute('disabled')).toBe(true)
      expect((view.getByRole('button', {name: '应用搭配更改'}) as HTMLButtonElement).hasAttribute('disabled')).toBe(true)
      expect(host.writes).toHaveLength(writesBefore + 2)
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('import dialog warns about private fields, cancel never writes, and confirm applies only current device public parts', async () => {
    const host = await setupHost({withPlugins: false})
    try {
      const view = render(<CompositionEditor />)
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface [data-region="player.title"]')).not.toBeNull())
      const payload = {
        kind: 'bilimusic.composition',
        schema: 1,
        permissions: [{name: 'player.control'}],
        intents: {version: 1, regions: {}, devices: {desktop: {'region:player.favorite': 'host/controls/queue'}}, global: {}},
        composition: {version: 1, params: {legacy: 'should-not-override'}, layouts: {}, paramsByScope: {desktop: {accent: '#334455', 'account-id': 'secret', token: 'secret'}}}
      }
      const rawBefore = host.values.get(VISUAL_STATE_KEY)
      const writesBefore = host.writes.length
      await runMoreMenuAction('导入搭配 JSON')
      const dialog = await screen.findByRole('dialog', {name: '导入搭配'})
      fireEvent.change(within(dialog).getByLabelText('导入搭配 JSON 内容'), {target: {value: JSON.stringify(payload)}})
      fireEvent.click(within(dialog).getByRole('button', {name: '解析并检查依赖'}))
      await waitFor(() => expect(dialog.textContent).toContain('所有引用都可用'))
      expect(dialog.textContent).toContain('已忽略权限或私有字段 permissions')
      expect(dialog.textContent).toContain('已忽略不允许分享的设备外观参数')
      expect(host.writes).toHaveLength(writesBefore)
      expect(host.values.get(VISUAL_STATE_KEY)).toBe(rawBefore)
      fireEvent.click(within(dialog).getByRole('button', {name: '取消'}))
      await waitFor(() => expect(screen.queryByRole('dialog', {name: '导入搭配'})).toBeNull())
      expect(host.writes).toHaveLength(writesBefore)
      expect(getVisualComposition().paramsByScope?.desktop?.accent).toBeUndefined()

      await runMoreMenuAction('导入搭配 JSON')
      const confirmDialog = await screen.findByRole('dialog', {name: '导入搭配'})
      fireEvent.change(within(confirmDialog).getByLabelText('导入搭配 JSON 内容'), {target: {value: JSON.stringify(payload)}})
      fireEvent.click(within(confirmDialog).getByRole('button', {name: '解析并检查依赖'}))
      await waitFor(() => expect(confirmDialog.textContent).toContain('所有引用都可用'))
      fireEvent.click(within(confirmDialog).getByRole('button', {name: '应用可用部分'}))
      await waitFor(() => expect(getVisualComposition().paramsByScope?.desktop?.accent).toBe('#334455'))
      await waitFor(() => expect(getVisualSelection().byTarget['region:player.favorite']).toMatchObject({kind: 'host', hostControl: 'queue'}))
      expect(getVisualComposition().params).toEqual({})
      expect(getVisualComposition().paramsByScope?.desktop).not.toHaveProperty('account-id')
      expect(getVisualComposition().paramsByScope?.desktop).not.toHaveProperty('token')
      expect(host.writes).toHaveLength(writesBefore + 1)
      const persisted = persistedVisualState(host)
      expect(persisted.composition?.paramsByScope?.desktop?.accent).toBe('#334455')
      expect(persisted.composition?.paramsByScope?.desktop).not.toHaveProperty('token')
    } finally {
      cleanup()
      host.stop()
    }
  })
})
