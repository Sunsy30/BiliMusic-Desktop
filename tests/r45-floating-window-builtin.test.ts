// @vitest-environment jsdom
import {act, cleanup, render} from '@testing-library/react'
import {createElement} from 'react'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import {normalizeVisualComposition, VISUAL_COMPOSITION_STORAGE_KEY} from '../src/features/visual/compositionModel'
import {normalizeVisualIntents} from '../src/features/visual/rules'
import {VISUAL_LEGACY_COMPOSITION_STORAGE_KEY, VISUAL_STATE_STORAGE_KEY} from '../src/features/visual/storage'
import type {VisualLayoutNode} from '../src/features/visual/layout'

vi.mock('@tauri-apps/api/core', () => ({invoke: async () => null, isTauri: () => false}))
vi.mock('@tauri-apps/api/event', () => ({listen: async () => () => undefined, emitTo: async () => undefined}))
vi.mock('@tauri-apps/api/window', () => ({getCurrentWindow: () => ({startDragging: async () => undefined})}))

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(globalThis, 'ResizeObserver', {configurable: true, writable: true, value: StubResizeObserver})

const {buildFloatingLayoutModel, buildFloatingWindowBuiltin, isFloatingBuiltinLayout} = await import('../src/features/lyrics/floatingLyricsLayout')
const {FloatingLyricsSurface} = await import('../src/features/lyrics/FloatingLyricsWindow')

const frame = {
  id: 'track-1',
  title: '测试歌曲',
  artist: '测试歌手',
  lines: [
    {timeMs: 0, text: '第一句'},
    {timeMs: 1000, text: '第二句'}
  ],
  position: 1,
  rate: 1,
  playing: true,
  biasMs: 0,
  subtitles: false,
  theme: 'dark',
  fontSize: 28
}

const surfaceProps = {
  frame,
  timeMs: 1000,
  fontSize: 28,
  locked: false,
  update: () => undefined,
  control: () => undefined,
  onDrag: () => undefined,
  onClose: () => undefined
}

function findRegion(root: VisualLayoutNode | undefined, id: string): VisualLayoutNode | undefined {
  if (!root) return undefined
  if (root.type === 'region' && root.id === id) return root
  for (const child of root.children ?? []) {
    const found = findRegion(child, id)
    if (found) return found
  }
  return undefined
}

function persistedState(composition: Record<string, unknown>, intents: Record<string, unknown> = {version: 1, regions: {}, devices: {}, global: {}}) {
  return {
    version: 2,
    revision: 1,
    intents: normalizeVisualIntents(intents),
    composition: normalizeVisualComposition(composition)
  }
}

function writeState(state: ReturnType<typeof persistedState>) {
  window.localStorage.setItem(VISUAL_STATE_STORAGE_KEY, JSON.stringify(state))
}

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

let originalLocalStorage: PropertyDescriptor | undefined

beforeEach(() => {
  // Node 25 ships an experimental global localStorage that Vitest's jsdom
  // environment does not replace; install a complete in-memory Storage for
  // these tests instead of depending on that incomplete global.
  originalLocalStorage = Object.getOwnPropertyDescriptor(window, 'localStorage')
  Object.defineProperty(window, 'localStorage', {configurable: true, writable: true, value: createMemoryStorage()})
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  if (originalLocalStorage) Object.defineProperty(window, 'localStorage', originalLocalStorage)
  else Reflect.deleteProperty(window, 'localStorage')
})

describe('R45 trusted built-in floating window layout', () => {
  test('uses only the trusted built-in base while applying floating selection, scoped edits and parameters', () => {
    const composition = normalizeVisualComposition({
      version: 1,
      params: {legacy: '#legacy'},
      layouts: {},
      paramsByScope: {desktop: {accent: '#desktop'}, floating: {accent: '#floating', glow: 0.4}},
      adjustments: {'floating|layout:floating-lyrics|builtin/floating-lyrics@1': [{op: 'hide', region: 'lyrics.content'}]}
    })
    const intents = normalizeVisualIntents({
      version: 1,
      regions: {},
      devices: {floating: {'layout:floating-lyrics': {kind: 'builtin', version: 1}}},
      global: {}
    })

    const result = buildFloatingWindowBuiltin(intents, composition, {platform: 'macos'})
    expect(result.layout?.reference).toBe('builtin/floating-lyrics@1')
    expect(result.layout?.source).toBe('device')
    expect(isFloatingBuiltinLayout(result.layout)).toBe(true)
    expect(findRegion(result.layout?.root, 'lyrics.content')?.hidden).toBe(true)
    expect(result.params).toEqual({legacy: '#legacy', accent: '#floating', glow: 0.4})
    expect(findRegion(buildFloatingLayoutModel(undefined, composition)?.root, 'lyrics.content')?.hidden).toBe(true)
  })

  test('never grants plugin layouts, widgets or plugin-scoped edits from local state', () => {
    const intents = normalizeVisualIntents({
      version: 1,
      regions: {},
      devices: {},
      global: {'layout:floating-lyrics': {kind: 'plugin', ref: 'untrusted.pkg/layouts/floating'}}
    })
    const legacyRoot: VisualLayoutNode = {
      type: 'column',
      children: [{type: 'region', id: 'lyrics.title', accept: 'title'}]
    }
    const composition = normalizeVisualComposition({
      version: 1,
      params: {},
      layouts: {
        'desktop@floating|layout:floating-lyrics': {layoutRef: 'untrusted.pkg/layouts/floating', root: legacyRoot}
      },
      adjustments: {
        'desktop@floating|layout:floating-lyrics|untrusted.pkg/layouts/floating': [{op: 'hide', region: 'lyrics.content'}]
      }
    })

    const result = buildFloatingWindowBuiltin(intents, composition, {platform: 'macos'})
    expect(result.layout?.reference).toBe('builtin/floating-lyrics@1')
    expect(result.layout?.plugin).toBeUndefined()
    expect(result.layout?.widgets).toEqual([])
    expect(findRegion(result.layout?.root, 'lyrics.title')).toBeUndefined()
    expect(findRegion(result.layout?.root, 'lyrics.content')?.hidden).toBeUndefined()
  })

  test('standalone surface reads persisted floating edits and parameters on cold start and reacts to runtime storage changes', async () => {
    writeState(
      persistedState(
        {
          version: 1,
          params: {legacy: '#000000'},
          layouts: {},
          paramsByScope: {desktop: {accent: '#desktop'}, 'desktop@floating': {accent: '#112233', glow: 0.6}},
          adjustments: {
            'desktop@floating|layout:floating-lyrics|builtin/floating-lyrics@1': [{op: 'hide', region: 'lyrics.content'}]
          }
        },
        {version: 1, regions: {}, devices: {'desktop@floating': {'layout:floating-lyrics': {kind: 'builtin'}}}, global: {}}
      )
    )

    const view = render(createElement(FloatingLyricsSurface, surfaceProps))
    const initialSurface = view.container.querySelector('.floating-layout-surface') as HTMLElement
    expect(initialSurface).not.toBeNull()
    expect(initialSurface.getAttribute('data-floating-layout')).toBe('builtin/floating-lyrics@1')
    expect(initialSurface.style.getPropertyValue('--layout-accent')).toBe('#112233')
    expect(initialSurface.style.getPropertyValue('--layout-glow')).toBe('0.6')
    expect(view.container.querySelector('[data-region="lyrics.content"]')).toBeNull()

    const nextState = persistedState({
      version: 1,
      params: {legacy: '#000000'},
      layouts: {},
      paramsByScope: {'desktop@floating': {accent: '#445566'}}
    })
    await act(async () => {
      writeState(nextState)
      window.dispatchEvent(new window.StorageEvent('storage', {key: VISUAL_STATE_STORAGE_KEY}))
    })
    const updatedSurface = view.container.querySelector('.floating-layout-surface') as HTMLElement
    expect(updatedSurface.style.getPropertyValue('--layout-accent')).toBe('#445566')
    expect(updatedSurface.style.getPropertyValue('--layout-glow')).toBe('0')
    expect(view.container.querySelector('[data-region="lyrics.content"]')?.textContent).toContain('第二句')

    view.unmount()
    const restarted = render(createElement(FloatingLyricsSurface, surfaceProps))
    const restartedSurface = restarted.container.querySelector('.floating-layout-surface') as HTMLElement
    expect(restartedSurface.getAttribute('data-floating-layout')).toBe('builtin/floating-lyrics@1')
    expect(restartedSurface.style.getPropertyValue('--layout-accent')).toBe('#445566')
    expect(restarted.container.querySelector('[data-region="lyrics.content"]')?.textContent).toContain('第二句')
    restarted.unmount()
  })

  test('legacy v1 floating parameters and edits migrate into the trusted window layout without writing storage', () => {
    const legacy = {
      version: 1,
      params: {legacy: '#legacy'},
      layouts: {},
      paramsByScope: {floating: {accent: '#778899'}},
      adjustments: {'floating|layout:floating-lyrics|builtin/floating-lyrics@1': [{op: 'hide', region: 'lyrics.content'}]}
    }
    window.localStorage.setItem(VISUAL_LEGACY_COMPOSITION_STORAGE_KEY, JSON.stringify(legacy))

    const view = render(createElement(FloatingLyricsSurface, {...surfaceProps, pluginWindow: true}))
    const surface = view.container.querySelector('.floating-layout-surface') as HTMLElement
    expect(surface.getAttribute('data-floating-layout')).toBe('builtin/floating-lyrics@1')
    expect(surface.style.getPropertyValue('--layout-accent')).toBe('#778899')
    expect(view.container.querySelector('[data-region="lyrics.content"]')).toBeNull()
    expect(window.localStorage.getItem(VISUAL_STATE_STORAGE_KEY)).toBeNull()
    expect(window.localStorage.getItem(VISUAL_LEGACY_COMPOSITION_STORAGE_KEY)).toBe(JSON.stringify(legacy))
    expect(window.localStorage.getItem(VISUAL_COMPOSITION_STORAGE_KEY)).toBe(JSON.stringify(legacy))
    view.unmount()
  })

  test('plugin window built-in fallback renders trusted edits while stage parameters stay authoritative', () => {
    writeState(
      persistedState({
        version: 1,
        params: {},
        layouts: {},
        paramsByScope: {'desktop@floating': {accent: '#111111'}},
        adjustments: {'desktop@floating|layout:floating-lyrics|builtin/floating-lyrics@1': [{op: 'hide', region: 'lyrics.content'}]}
      })
    )

    const props = {...surfaceProps, pluginWindow: true, visualContext: {platform: 'macos', device: 'desktop'}}
    const view = render(createElement(FloatingLyricsSurface, props))
    const surface = view.container.querySelector('.floating-layout-surface') as HTMLElement
    expect(surface.getAttribute('data-floating-layout')).toBe('builtin/floating-lyrics@1')
    expect(surface.style.getPropertyValue('--layout-accent')).toBe('#111111')
    expect(view.container.querySelector('[data-region="lyrics.content"]')).toBeNull()

    view.rerender(createElement(FloatingLyricsSurface, {...props, layoutParams: {accent: '#222222'}, visualStateToken: 'stage-1'}))
    const staged = view.container.querySelector('.floating-layout-surface') as HTMLElement
    expect(staged.style.getPropertyValue('--layout-accent')).toBe('#222222')
    expect(view.container.querySelector('[data-region="lyrics.content"]')).toBeNull()

    writeState(
      persistedState({
        version: 1,
        params: {},
        layouts: {},
        paramsByScope: {'desktop@floating': {accent: '#333333'}}
      })
    )
    view.rerender(createElement(FloatingLyricsSurface, {...props, visualStateToken: 'stage-2'}))
    const refreshed = view.container.querySelector('.floating-layout-surface') as HTMLElement
    expect(refreshed.style.getPropertyValue('--layout-accent')).toBe('#333333')
    expect(view.container.querySelector('[data-region="lyrics.content"]')).not.toBeNull()
    view.unmount()
  })
})
