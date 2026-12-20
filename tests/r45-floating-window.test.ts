// @vitest-environment jsdom
import {beforeEach, describe, expect, test, vi} from 'vitest'
import type {VisualComposition} from '../src/features/visual/composition'
import type {VisualLayoutDocument, VisualLayoutNode} from '../src/features/visual/layout'
import type {VisualEffectiveEntry, VisualSelectionSnapshot} from '../src/features/visual/rules'
import type {PluginWindowStageRequest} from '../src/features/lyrics/pluginWindowStage'

const fixture = vi.hoisted(() => ({
  selection: null as unknown,
  prepared: null as unknown,
  composition: null as unknown,
  prepareCalls: [] as unknown[],
  invokes: [] as {command: string; args: Record<string, unknown>}[],
  listeners: new Map<string, (event: {payload: unknown}) => void>(),
  compositionListeners: new Set<() => void>(),
  active: false
}))

vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => true,
  invoke: async (command: string, args: Record<string, unknown>) => {
    fixture.invokes.push({command, args})
    if (command === 'plugin_window_activity') return fixture.active
    return null
  }
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, callback: (event: {payload: unknown}) => void) => {
    fixture.listeners.set(name, callback)
    return () => {
      if (fixture.listeners.get(name) === callback) fixture.listeners.delete(name)
    }
  }
}))
vi.mock('../src/features/player/playerShell', () => ({
  getPlayerReadonlyState: () => ({current: null, status: 'idle', progressSeconds: 0, durationSeconds: 0, rate: 1}),
  subscribePlayerReadonly: () => () => undefined
}))
vi.mock('../src/features/player/playerStore', () => ({
  logicalPlaybackIdentity: () => 'session',
  playbackClock: () => 0
}))
vi.mock('../src/features/lyrics/lyricStageRuntime', () => ({
  resolveLyricStage: (snapshot: {revision: number; reducedMotion: boolean}) => ({snapshot, revision: snapshot.revision, effects: [], reducedMotion: snapshot.reducedMotion, layout: 'horizontal', pathAvailable: false, errors: []})
}))
vi.mock('../src/features/visual/composition', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/features/visual/composition')>()
  return {
    ...actual,
    getVisualComposition: () => fixture.composition,
    subscribeVisualComposition: (listener: () => void) => {
      fixture.compositionListeners.add(listener)
      return () => {
        fixture.compositionListeners.delete(listener)
      }
    }
  }
})
vi.mock('../src/features/visual/host', () => ({
  getVisualSelection: () => fixture.selection,
  subscribeVisualSelection: () => () => undefined,
  prepareVisualSelection: async (input: unknown) => {
    fixture.prepareCalls.push(input)
    return {ok: true, snapshot: fixture.prepared, dispose: () => undefined}
  }
}))

const {buildFloatingLayoutModel, buildFloatingLayoutRequest, selectFloatingLayoutRoot} = await import('../src/features/lyrics/floatingLyricsLayout')
const {buildHostStageRequest} = await import('../src/features/lyrics/pluginWindowStage')
const {startPluginWindowHost} = await import('../src/features/lyrics/pluginWindowHost')

const PLUGIN_REF = 'ext.pkg/layouts/floating'
const layoutDocument: VisualLayoutDocument = {
  schema: 1,
  surface: 'floating-lyrics',
  platforms: ['macos'],
  capabilities: ['visual.layout'],
  root: {
    type: 'column',
    gap: 'small',
    children: [
      {type: 'region', id: 'lyrics.title', accept: 'title'},
      {type: 'region', id: 'lyrics.content', accept: ['text.line', 'text.word'], grow: 1},
      {type: 'region', id: 'lyrics.translation', accept: 'text.translation', optional: true}
    ]
  },
  breakpoints: [
    {
      minWidth: 0,
      maxWidth: 599,
      root: {
        type: 'column',
        children: [
          {type: 'region', id: 'lyrics.narrow_content', accept: ['text.line', 'text.word'], grow: 1},
          {type: 'region', id: 'lyrics.narrow_title', accept: 'title', optional: true}
        ]
      }
    },
    {
      minWidth: 600,
      root: {
        type: 'column',
        children: [
          {type: 'region', id: 'lyrics.wide_title', accept: 'title'},
          {type: 'region', id: 'lyrics.wide_content', accept: ['text.line', 'text.word'], grow: 1}
        ]
      }
    }
  ]
}
const layoutEntry: VisualEffectiveEntry = {
  target: 'layout:floating-lyrics',
  kind: 'plugin',
  source: 'global',
  reference: PLUGIN_REF,
  plugin: 'ext.pkg',
  category: 'layouts',
  id: 'floating',
  title: '测试悬浮布局',
  digest: 'digest-r45',
  document: layoutDocument as unknown as Readonly<Record<string, unknown>>
}

function snapshot(entries: readonly VisualEffectiveEntry[], extra: Partial<VisualSelectionSnapshot> = {}): VisualSelectionSnapshot {
  const byTarget = Object.fromEntries(entries.map(entry => [entry.target, entry]))
  return {
    revision: 5,
    platform: 'macos',
    device: 'desktop',
    reducedMotion: false,
    intents: {version: 1, regions: {}, devices: {}, global: {}},
    entries,
    byTarget,
    conflicts: [],
    ...extra
  }
}

function composition(extra: Record<string, unknown>): VisualComposition {
  return {version: 1, params: {}, layouts: {}, ...extra} as VisualComposition
}

function findRegion(root: VisualLayoutNode, id: string): VisualLayoutNode | undefined {
  if (root.type === 'region' && root.id === id) return root
  for (const child of root.children ?? []) {
    const found = findRegion(child, id)
    if (found) return found
  }
  return undefined
}

beforeEach(() => {
  fixture.selection = null
  fixture.prepared = null
  fixture.composition = composition({})
  fixture.prepareCalls.length = 0
  fixture.invokes.length = 0
  fixture.listeners.clear()
  fixture.compositionListeners.clear()
  fixture.active = false
})

describe('R45 floating plugin layout window', () => {
  test('semantic adjustments preserve every breakpoint and resolve scoped floating parameters from a main-window snapshot', () => {
    const main = snapshot([layoutEntry])
    const adjusted = composition({
      params: {accent: '#legacy', density: 0.5},
      paramsByScope: {desktop: {accent: '#desktop'}, floating: {accent: '#floating', glow: 0.4}},
      adjustments: {
        'floating|layout:floating-lyrics|ext.pkg/layouts/floating': [
          {op: 'hide', region: 'lyrics.title'},
          {op: 'hide', region: 'lyrics.narrow_title'},
          {op: 'hide', region: 'lyrics.wide_title'}
        ]
      }
    })
    const stage = buildHostStageRequest(main, adjusted)
    expect(stage.params).toEqual({accent: '#floating', density: 0.5, glow: 0.4})
    expect(stage.layout?.reference).toBe(PLUGIN_REF)
    expect(stage.layout?.override).toBeDefined()
    expect(findRegion(stage.layout!.override!, 'lyrics.title')?.hidden).toBe(true)
    expect(stage.layout?.overrideBreakpoints).toHaveLength(2)
    const narrow = stage.layout!.overrideBreakpoints![0]!
    const wide = stage.layout!.overrideBreakpoints![1]!
    expect(narrow.minWidth).toBe(0)
    expect(narrow.maxWidth).toBe(599)
    expect(findRegion(narrow.root, 'lyrics.narrow_title')?.hidden).toBe(true)
    expect(findRegion(narrow.root, 'lyrics.narrow_content')).toBeDefined()
    expect(wide.minWidth).toBe(600)
    expect(findRegion(wide.root, 'lyrics.wide_title')?.hidden).toBe(true)
    expect(findRegion(wide.root, 'lyrics.wide_content')).toBeDefined()

    const model = buildFloatingLayoutModel(main, adjusted)
    expect(model?.breakpoints).toHaveLength(2)
    expect(findRegion(selectFloatingLayoutRoot(model!, 390), 'lyrics.narrow_title')?.hidden).toBe(true)
    expect(findRegion(selectFloatingLayoutRoot(model!, 720), 'lyrics.wide_title')?.hidden).toBe(true)
    expect(findRegion(selectFloatingLayoutRoot(model!, 720), 'lyrics.wide_content')).toBeDefined()
  })

  test('legacy complete-tree overrides keep their single-root semantics and old floating keys stay inherited', () => {
    const main = snapshot([layoutEntry])
    const legacyRoot: VisualLayoutNode = {
      type: 'column',
      children: [
        {type: 'region', id: 'lyrics.content', accept: ['text.line', 'text.word'], grow: 1},
        {type: 'region', id: 'lyrics.title', accept: 'title'}
      ]
    }
    const legacy = composition({
      params: {accent: '#legacy'},
      paramsByScope: {floating: {accent: '#floating'}},
      layouts: {'floating|layout:floating-lyrics': {layoutRef: PLUGIN_REF, root: legacyRoot}}
    })
    const request = buildFloatingLayoutRequest(main, legacy)
    expect(request?.override).toEqual(legacyRoot)
    expect(request?.overrideBreakpoints).toBeUndefined()
    const model = buildFloatingLayoutModel(main, legacy)
    expect(model?.breakpoints).toBeUndefined()
    expect(selectFloatingLayoutRoot(model!, 720)).toEqual(legacyRoot)
    const stage = buildHostStageRequest(main, legacy)
    expect(stage.params).toMatchObject({accent: '#floating'})
    expect(stage.layout?.override).toEqual(legacyRoot)
    expect(stage.layout?.overrideBreakpoints).toBeUndefined()
  })

  test('plugin window host prepares a floating snapshot and publishes adjusted breakpoints and scoped params', async () => {
    const main = snapshot([], {revision: 4})
    const prepared = snapshot([layoutEntry], {window: 'floating', revision: 9})
    fixture.selection = main
    fixture.prepared = prepared
    fixture.composition = composition({
      paramsByScope: {desktop: {accent: '#desktop'}, floating: {accent: '#floating'}},
      adjustments: {'desktop@floating|layout:floating-lyrics|ext.pkg/layouts/floating': [{op: 'hide', region: 'lyrics.wide_title'}]}
    })
    const stop = startPluginWindowHost()
    try {
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(fixture.invokes.some(call => call.command === 'plugin_window_host_stage')).toBe(false)
      const listener = fixture.listeners.get('plugin-window-activity')
      expect(typeof listener).toBe('function')
      listener!({payload: true})
      await new Promise(resolve => setTimeout(resolve, 0))
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(fixture.prepareCalls[0]).toMatchObject({context: {platform: 'macos', device: 'desktop', window: 'floating'}})
      const call = fixture.invokes.find(item => item.command === 'plugin_window_host_stage')
      expect(call).toBeDefined()
      const stage = call!.args.stage as unknown as PluginWindowStageRequest
      expect(stage.revision).toBe(9)
      expect(stage.params).toMatchObject({accent: '#floating'})
      expect(stage.layout?.overrideBreakpoints).toHaveLength(2)
      expect(findRegion(stage.layout!.overrideBreakpoints![0]!.root, 'lyrics.narrow_content')).toBeDefined()
      expect(findRegion(stage.layout!.overrideBreakpoints![1]!.root, 'lyrics.wide_title')?.hidden).toBe(true)

      fixture.composition = composition({
        paramsByScope: {'desktop@floating': {accent: '#runtime'}},
        adjustments: {'desktop@floating|layout:floating-lyrics|ext.pkg/layouts/floating': [{op: 'hide', region: 'lyrics.narrow_content'}]}
      })
      for (const listener of fixture.compositionListeners) listener()
      await new Promise(resolve => setTimeout(resolve, 0))
      await new Promise(resolve => setTimeout(resolve, 0))
      const updates = fixture.invokes.filter(item => item.command === 'plugin_window_host_stage').map(item => item.args.stage as unknown as PluginWindowStageRequest)
      expect(updates.length).toBeGreaterThanOrEqual(2)
      const latest = updates.at(-1)!
      expect(fixture.prepareCalls.length).toBeGreaterThanOrEqual(2)
      expect(fixture.prepareCalls.at(-1)).toMatchObject({context: {platform: 'macos', device: 'desktop', window: 'floating'}})
      expect(latest.params).toMatchObject({accent: '#runtime'})
      expect(findRegion(latest.layout!.overrideBreakpoints![0]!.root, 'lyrics.narrow_content')?.hidden).toBe(true)
      expect(findRegion(latest.layout!.overrideBreakpoints![1]!.root, 'lyrics.wide_title')?.hidden).toBeUndefined()
    } finally {
      stop()
    }
  })
})
