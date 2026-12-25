// @vitest-environment jsdom
import {readFile, readdir} from 'node:fs/promises'
import {join} from 'node:path'
import {cleanup, fireEvent, render, waitFor} from '@testing-library/react'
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
const {
  getVisualComposition,
  getVisualIntents,
  getVisualSelection,
  installVisualComposition,
  installVisualHost,
  refreshVisualExtensions,
  resolveVisualLyricScale,
  resolveVisualSurfaceLayout,
  restoreVisualBuiltinPreference,
  setVisualComposition,
  setVisualPreference,
  visualLayoutAdjustmentKey,
  whenVisualSelectionSettled
} = await import('../src/features/visual/index')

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
  let stopComposition: (() => void) | undefined
  try {
    stopComposition = installVisualComposition({storage})
    await refreshVisualExtensions(extensions, {platform: 'macos', device: 'desktop', reducedMotion: false})
    await whenVisualSelectionSettled()
    if (globalPreset) {
      await setVisualPreference({scope: 'global', target: 'preset', choice: 'clear.dream/presets/player'})
      await whenVisualSelectionSettled()
    }
    return {
      stop: () => {
        stopComposition?.()
        stopHost()
      },
      storage,
      values,
      writes,
      control
    }
  } catch (error) {
    stopComposition?.()
    stopHost()
    throw error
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
  const trigger = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="combobox"]')).find(button => button.getAttribute('aria-label') === label)
  if (!trigger) throw new Error(`missing select ${label}`)
  fireEvent.click(trigger)
  let listbox: HTMLElement | undefined
  await waitFor(() => {
    listbox = Array.from(document.querySelectorAll<HTMLElement>('[role="listbox"]')).find(element => element.getAttribute('aria-label') === label)
    expect(listbox).toBeDefined()
  })
  const option = listbox ? Array.from(listbox.querySelectorAll<HTMLButtonElement>('button[role="option"]')).find(button => (button.textContent ?? '').trim() === optionName) : undefined
  if (!option) throw new Error(`missing option ${optionName}`)
  fireEvent.click(option)
  await waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('false'))
}

function requiredElement<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector)
  if (!element) throw new Error(`missing ${selector}`)
  return element
}

async function findElement<T extends Element>(root: ParentNode, selector: string): Promise<T> {
  let element: T | null = null
  await waitFor(() => {
    element = root.querySelector<T>(selector)
    expect(element).not.toBeNull()
  })
  if (!element) throw new Error(`missing ${selector}`)
  return element as T
}

function findButton(root: ParentNode, name: string): HTMLButtonElement {
  for (const button of root.querySelectorAll<HTMLButtonElement>('button')) {
    if (button.getAttribute('aria-label') === name || button.getAttribute('title') === name || (button.textContent ?? '').trim() === name) return button
  }
  throw new Error(`missing button ${name}`)
}

async function findDialog(className: string, title: string): Promise<HTMLElement> {
  const dialog = await findElement<HTMLElement>(document, `.${className}[role="dialog"][aria-modal="true"]`)
  const labelledBy = dialog.getAttribute('aria-labelledby')
  const label = (labelledBy ? document.getElementById(labelledBy)?.textContent : undefined) ?? dialog.getAttribute('aria-label') ?? dialog.querySelector('h3')?.textContent
  expect(label).toBe(title)
  return dialog
}

async function findMoreMenu(): Promise<HTMLElement> {
  const menu = await findElement<HTMLElement>(document, '.composition-more-menu[role="menu"]')
  expect(menu.getAttribute('aria-label')).toBe('更多搭配操作')
  return menu
}

async function runMoreMenuAction(name: string) {
  const trigger = requiredElement<HTMLButtonElement>(document, '[data-focus="composition-more"]')
  expect(trigger.getAttribute('aria-label')).toBe('更多搭配操作')
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger)
  const menu = await findMoreMenu()
  fireEvent.click(findButton(menu, name))
}

function renderedOutputWithoutUserInput(root: ParentNode): string {
  const parts: string[] = []
  const visit = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      if (node.nodeValue) parts.push(node.nodeValue)
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const element = node as Element
    if (element.tagName === 'TEXTAREA' || element.tagName === 'INPUT' || element.tagName === 'SCRIPT' || element.tagName === 'STYLE') return
    for (const child of Array.from(element.childNodes)) visit(child)
  }
  visit(root as Node)
  return parts.join('')
}

function readBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') return blob.text()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
    reader.onerror = () => reject(reader.error ?? new Error('unable to read exported blob'))
    reader.readAsText(blob)
  })
}

function restoreProperty(target: object, name: string, descriptor: PropertyDescriptor | undefined) {
  if (descriptor) Object.defineProperty(target, name, descriptor)
  else Reflect.deleteProperty(target, name)
}

async function captureExportText(action: () => void): Promise<string> {
  const createDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  const revokeDescriptor = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  const clickDescriptor = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, 'click')
  let exported: Blob | undefined
  let downloadName: string | undefined
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: (blob: Blob) => {
      exported = blob
      return 'blob:r46-composition-export'
    }
  })
  Object.defineProperty(URL, 'revokeObjectURL', {configurable: true, writable: true, value: () => undefined})
  Object.defineProperty(HTMLAnchorElement.prototype, 'click', {
    configurable: true,
    writable: true,
    value(this: HTMLAnchorElement) {
      downloadName = this.download
    }
  })
  try {
    action()
    if (!exported) throw new Error('missing exported composition blob')
    expect(downloadName).toBe('bilimusic-composition.json')
    return await readBlobText(exported)
  } finally {
    restoreProperty(URL, 'createObjectURL', createDescriptor)
    restoreProperty(URL, 'revokeObjectURL', revokeDescriptor)
    restoreProperty(HTMLAnchorElement.prototype, 'click', clickDescriptor)
  }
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
      const apply = requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]')
      expect(apply.getAttribute('aria-label')).toBe('应用搭配更改')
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

  test('built-in dock preview lists only mounted controls and keeps transport replacements outside edit mode', async () => {
    const host = await setupHost({withPlugins: false})
    try {
      const view = render(<CompositionEditor initialMode="buttons" />)
      const dock = '.composition-preview-surface .dock-controls'
      const previous = 'region:player.transport#previous'
      const actions = () => Array.from(view.container.querySelectorAll<HTMLElement>(`${dock} .visual-button-preview-slot`), el => el.dataset.buttonAction)
      await waitFor(() => expect(actions()).toEqual(['mode', 'previous', 'playPause', 'next', 'queue']))
      expect(view.container.querySelectorAll('[data-button-row="region:player.lyrics_toggle"]').length).toBe(0)
      expect(view.container.querySelectorAll(`${dock} .visual-button-empty-slot`).length).toBe(2)
      expect(view.container.querySelectorAll('.composition-preview-surface[data-dynamic-dock]').length).toBe(1)
      fireEvent.click(requiredElement(view.container, `[data-button-row="${previous}"]`))
      fireEvent.click(requiredElement(view.container, '[data-button-option="next"]'))
      await waitFor(() => expect(actions()).toEqual(['mode', 'next', 'playPause', 'previous', 'queue']))
      fireEvent.click(requiredElement(view.container, '[data-focus="composition-back-to-select"]'))
      await waitFor(() => expect(view.container.querySelector(`${dock} [data-button-position="${previous}"]`)?.getAttribute('data-button-action')).toBe('next'))
      expect(host.writes).toHaveLength(0)
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('built-in buttons swap updates preview and persists bindings only on apply', async () => {
    const host = await setupHost({withPlugins: false})
    try {
      const view = render(<CompositionEditor />)
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface [data-region="player.mode"]')).not.toBeNull())
      openCategory(view.container, 'layout')
      await waitFor(() => expect(view.container.querySelector('.composition-region[data-region-id="player.favorite"]')).not.toBeNull())
      selectRegion(view.container, 'player.favorite')
      expect(categoryPanel(view.container, 'layout').querySelector('[data-focus="composition-binding"]')).toBeNull()
      expect(view.container.querySelector('[data-focus="composition-layout-open-buttons"]')).toBeNull()
      expect(findButton(view.container, '移除 player.favorite').disabled).toBe(false)
      view.unmount()
      const edit = render(<CompositionEditor initialMode="buttons" />)
      await waitFor(() => expect(edit.container.querySelector('[data-button-row="region:player.favorite"]')).not.toBeNull())
      fireEvent.click(requiredElement(edit.container, '[data-button-row="region:player.favorite"]'))
      fireEvent.click(requiredElement(edit.container, '[data-button-option="queue"]'))
      await waitFor(() => expect(edit.container.querySelector('[data-button-position="region:player.queue"]')?.getAttribute('data-button-action')).toBe('favorite'))
      expect(host.writes).toHaveLength(0)
      fireEvent.click(requiredElement(edit.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(getVisualComposition().buttonBindings).toBeDefined())
      expect(getVisualIntents().devices.desktop?.['region:player.favorite']).toBeUndefined()
      expect(getVisualIntents().devices.desktop?.['region:player.queue']).toBeUndefined()
      expect(getVisualComposition().adjustments).toBeUndefined()
      edit.unmount()
      const buttons = render(<CompositionEditor initialMode="buttons" />)
      await waitFor(() => expect(buttons.container.querySelector('[data-button-position="region:player.favorite"]')?.getAttribute('data-button-action')).toBe('queue'))
      expect(buttons.container.querySelector('[data-button-position="region:player.queue"]')?.getAttribute('data-button-action')).toBe('favorite')
      expect(host.writes).toHaveLength(1)
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('hidden regions restore before and after apply and stay restored across reload', async () => {
    const host = await setupHost({withPlugins: false})
    try {
      const view = render(<CompositionEditor />)
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface [data-region="player.mode"]')).not.toBeNull())
      openCategory(view.container, 'layout')
      await waitFor(() => expect(view.container.querySelector('.composition-region[data-region-id="player.mode"]')).not.toBeNull())

      fireEvent.click(findButton(view.container, '移除 player.mode'))
      await waitFor(() => expect(view.container.querySelector('.composition-region[data-region-id="player.mode"]')).toBeNull())
      expect(view.container.querySelector('.composition-hidden-region[data-hidden-region-id="player.mode"]')).not.toBeNull()
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface [data-region="player.mode"]')).toBeNull())
      fireEvent.click(findButton(view.container, '还原 player.mode'))
      await waitFor(() => expect(view.container.querySelector('.composition-region[data-region-id="player.mode"]')).not.toBeNull())
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface [data-region="player.mode"]')).not.toBeNull())
      expect(view.container.querySelector('.composition-hidden-region[data-hidden-region-id="player.mode"]')).toBeNull()
      expect(host.writes).toHaveLength(0)

      fireEvent.click(findButton(view.container, '移除 player.mode'))
      await waitFor(() => expect(view.container.querySelector('.composition-hidden-region[data-hidden-region-id="player.mode"]')).not.toBeNull())
      const apply = requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]')
      expect(apply.getAttribute('aria-label')).toBe('应用搭配更改')
      expect(apply.hasAttribute('disabled')).toBe(false)
      fireEvent.click(apply)
      const adjustmentKey = visualLayoutAdjustmentKey('desktop', 'layout:player', 'builtin/player@1')
      if (!adjustmentKey) throw new Error('missing adjustment key')
      await waitFor(() => expect(getVisualComposition().adjustments?.[adjustmentKey]).toEqual([{op: 'hide', region: 'player.mode'}]))
      expect(host.writes).toHaveLength(1)
      expect(persistedVisualState(host).composition?.adjustments?.[adjustmentKey]).toEqual([{op: 'hide', region: 'player.mode'}])

      view.unmount()
      const restoredView = render(<CompositionEditor />)
      openCategory(restoredView.container, 'layout')
      await waitFor(() => expect(restoredView.container.querySelector('.composition-hidden-region[data-hidden-region-id="player.mode"]')).not.toBeNull())
      expect(restoredView.container.querySelector('.composition-region[data-region-id="player.mode"]')).toBeNull()
      await waitFor(() => expect(restoredView.container.querySelector('.composition-preview-surface [data-region="player.mode"]')).toBeNull())
      expect(host.writes).toHaveLength(1)
      fireEvent.click(findButton(restoredView.container, '还原 player.mode'))
      await waitFor(() => expect(restoredView.container.querySelector('.composition-preview-surface [data-region="player.mode"]')).not.toBeNull())
      expect(host.writes).toHaveLength(1)
      const restoredApply = requiredElement<HTMLButtonElement>(restoredView.container, '[data-focus="composition-apply"]')
      expect(restoredApply.hasAttribute('disabled')).toBe(false)
      fireEvent.click(restoredApply)
      await waitFor(() => expect(getVisualComposition().adjustments).toBeUndefined())
      expect(host.writes).toHaveLength(2)
      expect(persistedVisualState(host).composition?.adjustments).toBeUndefined()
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
      fireEvent.click(findButton(view.container, '移除 player.mode'))
      await waitFor(() => expect(view.container.querySelector('.composition-hidden-region[data-hidden-region-id="player.mode"]')).not.toBeNull())
      expect(host.writes).toHaveLength(0)

      const closeButton = () => {
        const button = requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-close"]')
        expect(button.getAttribute('aria-label')).toBe('关闭搭配编辑器')
        return button
      }
      fireEvent.click(closeButton())
      const confirm = await findDialog('composition-confirm-dialog', '放弃未保存的修改？')
      expect(confirm.textContent).toContain('当前有 1 项搭配修改还没有应用')
      fireEvent.click(findButton(confirm, '继续编辑'))
      await waitFor(() => expect(document.querySelector('.composition-confirm-dialog')).toBeNull())
      expect(onClose).not.toHaveBeenCalled()
      expect(view.container.querySelector('.composition-hidden-region[data-hidden-region-id="player.mode"]')).not.toBeNull()
      expect(host.writes).toHaveLength(0)

      fireEvent.click(closeButton())
      const confirmAgain = await findDialog('composition-confirm-dialog', '放弃未保存的修改？')
      fireEvent.click(findButton(confirmAgain, '放弃修改'))
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(document.querySelector('.composition-confirm-dialog')).toBeNull())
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
      const preset = findButton(view.container, '满船清梦')
      expect(host.writes).toHaveLength(0)
      fireEvent.click(preset)
      await waitFor(() => expect(preset.getAttribute('aria-pressed')).toBe('true'))
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface .visual-turntable')).not.toBeNull())
      expect(host.writes).toHaveLength(0)
      const apply = requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]')
      expect(apply.getAttribute('aria-label')).toBe('应用搭配更改')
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

  test.each(['preset', 'layout:player'])('reapply a preset directly after resetting %s', async target => {
    const host = await setupHost({withPlugins: true, globalPreset: false})
    try {
      await setVisualPreference({scope: 'device', device: 'tablet', target: 'layout:player', choice: 'builtin'})
      await setVisualPreference({scope: 'device', device: 'desktop', target: 'preset', choice: 'clear.dream/presets/player'})
      await whenVisualSelectionSettled()
      const before = host.writes.length
      expect((await restoreVisualBuiltinPreference({target, device: 'desktop'})).ok).toBe(true)
      expect(host.writes).toHaveLength(before + 1)
      if (target === 'preset') {
        expect(getVisualSelection().preset).toBeUndefined()
        expect(getVisualIntents().devices.desktop).toEqual({preset: {kind: 'builtin'}})
      } else {
        // Older clients wrote only a layout pin and left the preset selected.
        expect(getVisualIntents().devices.desktop?.['layout:player']).toEqual({kind: 'builtin'})
      }
      const view = render(<CompositionEditor />)
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface')?.className).toContain('builtin-page-layout'))
      fireEvent.click(findButton(view.container, '满船清梦'))
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface .visual-turntable')).not.toBeNull())
      fireEvent.click(requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]'))
      await waitFor(() => expect(getVisualSelection().byTarget['layout:player']?.reference).toBe('clear.dream/layouts/player'))
      expect(getVisualIntents().devices.desktop?.['layout:player']).toBeUndefined()
      expect(getVisualIntents().devices.tablet?.['layout:player']).toEqual({kind: 'builtin'})
      expect(host.writes).toHaveLength(before + 2)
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
      const mine = () => requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-preset-mine"]')
      const builtin = () => requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-preset-default"]')
      const apply = () => requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-apply"]')
      expect((mine().textContent ?? '').trim()).toBe('我的搭配')
      expect(mine().getAttribute('aria-pressed')).toBe('true')

      fireEvent.click(builtin())
      await waitFor(() => expect(builtin().getAttribute('aria-pressed')).toBe('true'))
      expect(host.writes).toHaveLength(writesBefore)
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface')?.className).toContain('builtin-page-layout'))
      fireEvent.click(apply())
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

      await waitFor(() => expect(mine().getAttribute('aria-pressed')).toBe('false'))
      fireEvent.click(mine())
      await waitFor(() => expect(mine().getAttribute('aria-pressed')).toBe('true'))
      expect(host.writes).toHaveLength(writesBefore + 1)
      fireEvent.click(apply())
      await waitFor(() => expect(getVisualIntents().devices.desktop?.preset).toBeUndefined())
      await waitFor(() => expect(getVisualSelection().byTarget.preset.reference).toBe('clear.dream/presets/player'))
      expect(host.writes).toHaveLength(writesBefore + 2)
      expect(persistedVisualState(host).intents?.devices?.desktop?.preset).toBeUndefined()
      expect(otherDeviceState()).toBe(otherBefore)

      openCategory(view.container, 'advanced')
      await chooseSelectOption(categoryPanel(view.container, 'advanced'), '选择预览设备', '手机 · 390px')
      await waitFor(() => expect(view.container.querySelector('.composition-readonly-badge')?.textContent).toBe('只读预览'))
      expect(builtin().hasAttribute('disabled')).toBe(true)
      expect(apply().hasAttribute('disabled')).toBe(true)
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
        composition: {
          version: 1,
          params: {legacy: 'should-not-override'},
          layouts: {},
          paramsByScope: {desktop: {accent: '#334455', 'account-id': 'private-account-value', token: 'private-token-value'}}
        }
      }
      const rawBefore = host.values.get(VISUAL_STATE_KEY)
      const writesBefore = host.writes.length
      await runMoreMenuAction('导入搭配 JSON')
      const dialog = await findDialog('composition-import-dialog', '导入搭配')
      const textarea = requiredElement<HTMLTextAreaElement>(dialog, 'textarea[aria-label="导入搭配 JSON 内容"]')
      fireEvent.change(textarea, {target: {value: JSON.stringify(payload)}})
      fireEvent.click(findButton(dialog, '解析并检查依赖'))
      await waitFor(() => expect(renderedOutputWithoutUserInput(dialog)).toContain('所有引用都可用'))
      const rendered = renderedOutputWithoutUserInput(dialog)
      expect(rendered).toContain('已忽略权限或私有字段 permissions')
      expect(rendered).toContain('已忽略不允许分享的设备外观参数')
      expect(rendered).not.toContain('private-account-value')
      expect(rendered).not.toContain('private-token-value')
      expect(rendered).not.toContain('should-not-override')
      expect(textarea.value).toContain('private-account-value')
      expect(renderedOutputWithoutUserInput(view.container)).not.toContain('private-account-value')
      expect(renderedOutputWithoutUserInput(view.container)).not.toContain('private-token-value')
      expect(renderedOutputWithoutUserInput(view.container)).not.toContain('should-not-override')
      expect(host.writes).toHaveLength(writesBefore)
      expect(host.values.get(VISUAL_STATE_KEY)).toBe(rawBefore)
      fireEvent.click(findButton(dialog, '取消'))
      await waitFor(() => expect(document.querySelector('.composition-import-dialog')).toBeNull())
      expect(host.writes).toHaveLength(writesBefore)
      expect(getVisualComposition().paramsByScope?.desktop?.accent).toBeUndefined()
      expect(renderedOutputWithoutUserInput(view.container)).not.toContain('private-account-value')
      expect(renderedOutputWithoutUserInput(view.container)).not.toContain('private-token-value')
      expect(renderedOutputWithoutUserInput(view.container)).not.toContain('should-not-override')

      await runMoreMenuAction('导入搭配 JSON')
      const confirmDialog = await findDialog('composition-import-dialog', '导入搭配')
      const confirmTextarea = requiredElement<HTMLTextAreaElement>(confirmDialog, 'textarea[aria-label="导入搭配 JSON 内容"]')
      fireEvent.change(confirmTextarea, {target: {value: JSON.stringify(payload)}})
      fireEvent.click(findButton(confirmDialog, '解析并检查依赖'))
      await waitFor(() => expect(renderedOutputWithoutUserInput(confirmDialog)).toContain('所有引用都可用'))
      fireEvent.click(findButton(confirmDialog, '应用可用部分'))
      await waitFor(() => expect(getVisualComposition().paramsByScope?.desktop?.accent).toBe('#334455'))
      expect(getVisualIntents().devices.desktop?.['region:player.favorite']).toBeUndefined()
      expect(view.container.querySelector('.composition-preview-surface [data-region="player.favorite"] [data-focus="visual:queue"]')).toBeNull()
      expect(getVisualComposition().params).toEqual({})
      expect(getVisualComposition().paramsByScope?.desktop).not.toHaveProperty('account-id')
      expect(getVisualComposition().paramsByScope?.desktop).not.toHaveProperty('token')
      expect(host.writes).toHaveLength(writesBefore + 1)
      const persisted = persistedVisualState(host)
      expect(persisted.composition?.paramsByScope?.desktop?.accent).toBe('#334455')
      expect(persisted.composition?.paramsByScope?.desktop).not.toHaveProperty('token')
      const previewRendered = renderedOutputWithoutUserInput(previewSurface(view.container))
      expect(previewRendered).not.toContain('private-account-value')
      expect(previewRendered).not.toContain('private-token-value')
      expect(previewRendered).not.toContain('should-not-override')
      expect(renderedOutputWithoutUserInput(view.container)).not.toContain('private-account-value')
      expect(renderedOutputWithoutUserInput(view.container)).not.toContain('private-token-value')
      expect(renderedOutputWithoutUserInput(view.container)).not.toContain('should-not-override')

      const moreTrigger = requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-more"]')
      fireEvent.click(moreTrigger)
      const menu = await findMoreMenu()
      const exportedText = await captureExportText(() => fireEvent.click(findButton(menu, '导出当前搭配 JSON')))
      const exported = JSON.parse(exportedText) as {
        readonly composition?: {readonly params?: Record<string, unknown>; readonly paramsByScope?: {readonly desktop?: Record<string, unknown>}}
      }
      expect(exported.composition?.params).toEqual({})
      expect(exported.composition?.paramsByScope?.desktop).toEqual({accent: '#334455'})
      expect(exportedText).not.toContain('private-account-value')
      expect(exportedText).not.toContain('private-token-value')
      expect(exportedText).not.toContain('should-not-override')
      expect(exportedText).not.toContain('account-id')
      expect(exportedText).not.toContain('token')
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('import confirmation lists candidate diffs, device and fallback before apply while hiding private payload values', async () => {
    const host = await setupHost({withPlugins: false})
    try {
      const view = render(<CompositionEditor />)
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface [data-region="player.title"]')).not.toBeNull())
      const trigger = requiredElement<HTMLButtonElement>(view.container, '[data-focus="composition-more"]')
      expect(trigger.getAttribute('aria-label')).toBe('更多搭配操作')
      trigger.focus()
      fireEvent.click(trigger)
      const menu = await findMoreMenu()
      const importItem = findButton(menu, '导入搭配 JSON')
      importItem.focus()
      fireEvent.click(importItem)
      const dialog = await findDialog('composition-import-dialog', '导入搭配')
      await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true))

      const payload = {
        kind: 'bilimusic.composition',
        schema: 1,
        permissions: [{name: 'player.control'}],
        intents: {
          version: 1,
          regions: {},
          devices: {desktop: {'region:player.favorite': 'host/controls/queue', 'region:player.extra': 'missing.pkg/widgets/turntable'}},
          global: {}
        },
        composition: {
          version: 1,
          params: {legacy: 'should-not-override'},
          layouts: {},
          paramsByScope: {desktop: {accent: '#334455', lyric_scale: 1.2, 'account-id': 'private-account-value', token: 'private-token-value'}}
        }
      }
      const source = requiredElement<HTMLTextAreaElement>(dialog, 'textarea[aria-label="导入搭配 JSON 内容"]')
      fireEvent.change(source, {target: {value: JSON.stringify(payload)}})
      fireEvent.click(findButton(dialog, '解析并检查依赖'))
      await waitFor(() => expect(renderedOutputWithoutUserInput(dialog)).toContain('发现 1 个缺项'))
      const rendered = renderedOutputWithoutUserInput(dialog)
      expect(rendered).toContain('当前设备：桌面')
      expect(rendered).toContain('回退到内置内容')
      expect(rendered).toContain('已忽略权限或私有字段 permissions')
      expect(rendered).toContain('已忽略权限或私有字段 token')
      expect(rendered).toContain('已忽略不允许分享的设备外观参数')
      expect(rendered).toContain('#334455')
      expect(rendered).not.toContain('private-account-value')
      expect(rendered).not.toContain('private-token-value')
      expect(rendered).not.toContain('should-not-override')
      expect(source.value).toContain('private-account-value')
      expect(source.value).toContain('private-token-value')
      expect(source.value).toContain('should-not-override')
      expect(renderedOutputWithoutUserInput(view.container)).not.toContain('private-account-value')
      expect(renderedOutputWithoutUserInput(view.container)).not.toContain('private-token-value')
      expect(renderedOutputWithoutUserInput(view.container)).not.toContain('should-not-override')

      const diffPanel = dialog.querySelector<HTMLElement>('.composition-import-diff-panel')
      expect(diffPanel).not.toBeNull()
      if (!diffPanel) throw new Error('missing import diff panel')
      expect(diffPanel.textContent).not.toContain('喜欢')
      expect(diffPanel.textContent).toContain('跟随上层')
      expect(diffPanel.textContent).not.toContain('宿主控件 · 播放队列')
      expect(diffPanel.textContent).toContain('高亮颜色')
      expect(diffPanel.textContent).toContain('#334455')
      expect(diffPanel.textContent).toContain('歌词字号')
      expect(diffPanel.textContent).toContain('1.2')
      expect(diffPanel.textContent).not.toContain('region:')
      expect(diffPanel.textContent).not.toContain('host/controls/')
      expect(diffPanel.textContent).not.toContain('desktop')
      expect(diffPanel.textContent).not.toContain('accent')
      expect(diffPanel.textContent).not.toContain('lyric_scale')
      await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true))
      const diffsRegion = requiredElement<HTMLElement>(dialog, '.composition-import-diffs[role="region"][aria-label="将产生的更改"]')
      expect(diffsRegion.getAttribute('tabindex')).toBe('0')
      expect(host.writes).toHaveLength(0)

      fireEvent.click(findButton(dialog, '取消'))
      await waitFor(() => expect(document.querySelector('.composition-import-dialog')).toBeNull())
      expect(host.writes).toHaveLength(0)
      await waitFor(() => expect(document.activeElement).toBe(trigger))
      expect(renderedOutputWithoutUserInput(view.container)).not.toContain('private-account-value')
      expect(renderedOutputWithoutUserInput(view.container)).not.toContain('private-token-value')
      expect(renderedOutputWithoutUserInput(view.container)).not.toContain('should-not-override')
    } finally {
      cleanup()
      host.stop()
    }
  })

  test('import confirmation shows the no-diff state and keeps apply disabled until there is a change', async () => {
    const host = await setupHost({withPlugins: false})
    try {
      const view = render(<CompositionEditor />)
      await waitFor(() => expect(view.container.querySelector('.composition-preview-surface [data-region="player.title"]')).not.toBeNull())
      await runMoreMenuAction('导入搭配 JSON')
      const dialog = await findDialog('composition-import-dialog', '导入搭配')
      const textarea = requiredElement<HTMLTextAreaElement>(dialog, 'textarea[aria-label="导入搭配 JSON 内容"]')
      fireEvent.change(textarea, {
        target: {value: JSON.stringify({kind: 'bilimusic.composition', schema: 1, intents: {version: 1, regions: {}, devices: {}, global: {}}, composition: {version: 1, params: {}, layouts: {}}})}
      })
      fireEvent.click(findButton(dialog, '解析并检查依赖'))
      await waitFor(() => expect(renderedOutputWithoutUserInput(dialog)).toContain('所有引用都可用'))
      const rendered = renderedOutputWithoutUserInput(dialog)
      expect(rendered).toContain('当前设备：桌面')
      expect(rendered).toContain('无差异')
      const noDiffApply = findButton(dialog, '应用可用部分')
      expect(noDiffApply.hasAttribute('disabled')).toBe(true)
      fireEvent.click(findButton(dialog, '取消'))
      await waitFor(() => expect(document.querySelector('.composition-import-dialog')).toBeNull())
      expect(host.writes).toHaveLength(0)
    } finally {
      cleanup()
      host.stop()
    }
  })
})
