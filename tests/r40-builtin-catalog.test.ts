import {describe, expect, test} from 'vitest'
import {validateVisualDocument} from '../packages/plugin-sdk/contract.mjs'
import {collectLayoutRegions, compileVisualLayout, expandVisualLayoutDocument, getVisualBuiltinLayout, listVisualBuiltinLayouts, parseVisualBuiltinLayoutReference, resolveVisualBuiltinLayout, VISUAL_BUILTIN_LAYOUTS, visualBuiltinLayoutReference} from '../src/features/visual/layout'
import {floatingLayoutDeclaresRole, floatingLayoutRendersRole, parseFloatingLayoutDocument} from '../src/features/lyrics/floatingLyricsLayout'
import {resolveVisualSurface, resolveVisualSurfaceLayout, visualSurfaceLayoutTargets} from '../src/features/visual/layoutSurface'
import {buildVisualCatalog, emptyVisualIntents, normalizeVisualIntents, resolveVisualSelection} from '../src/features/visual/rules'

const ALL_PLATFORMS = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']
const DESKTOP_PLATFORMS = ['macos', 'windows', 'linux']
const MOBILE_PLATFORMS = ['ios', 'android', 'harmony']
const APP_PLATFORMS = [...DESKTOP_PLATFORMS, ...MOBILE_PLATFORMS]

function pluginManifest(overrides: Record<string, unknown> = {}) {
  return {
    id: 'test.pkg',
    version: '1.0.0',
    hostApiVersion: 2,
    platforms: ALL_PLATFORMS,
    entry: null,
    permissions: [],
    dependencies: [],
    contributes: {},
    ...overrides
  }
}

function widgetDocument(name: string, root: Record<string, unknown>) {
  return {
    schema: 1,
    surfaces: ['player'],
    accessibleName: name,
    platforms: ALL_PLATFORMS,
    capabilities: ['visual.widgets', 'visual.layout'],
    root
  }
}

function fullLayoutDocument(surface = 'player', root: Record<string, unknown> = {type: 'column', children: [{type: 'region', id: 'player.lyrics', accept: 'text.line', optional: true}]}) {
  return {schema: 1, surface, platforms: ALL_PLATFORMS, capabilities: ['visual.layout'], root}
}

const baseDerivedDocument = (overrides: Record<string, unknown> = {}) => ({
  schema: 1,
  surface: 'player',
  base: {kind: 'builtin', surface: 'player', version: 1},
  adjustments: [
    {op: 'replace', region: 'player.volume', node: {type: 'region', id: 'player.volume', accept: 'widget', optional: true}},
    {op: 'hide', region: 'player.lyrics_toggle'},
    {op: 'move', region: 'player.favorite', before: 'player.back'},
    {op: 'remove', region: 'player.queue'}
  ],
  platforms: ALL_PLATFORMS,
  capabilities: ['visual.layout'],
  ...overrides
})

const validateLayout = (document: unknown) => validateVisualDocument(pluginManifest({contributes: {layouts: [{id: 'derived', title: '派生布局', entry: 'layouts/derived.json'}]}}) as never, 'layouts', document)

function layoutWorld(document: unknown, options: {manifest?: Record<string, unknown>; extraExtensions?: Record<string, unknown>[]; extraDocuments?: [string, unknown][]} = {}) {
  const manifest = options.manifest ?? pluginManifest({contributes: {layouts: [{id: 'derived', title: '派生布局', entry: 'layouts/derived.json'}]}})
  const extensions = [{manifest, grants: [], digest: 'test-digest'}]
  const documents = new Map<string, {digest?: string; document: unknown}>([['test.pkg/layouts/derived', {digest: 'test-digest', document}]])
  for (const [reference, doc] of options.extraDocuments ?? []) documents.set(reference, {digest: 'test-digest', document: doc})
  for (const extension of options.extraExtensions ?? []) extensions.push(extension as never)
  return {extensions, documents}
}

describe('versioned built-in layout catalog', () => {
  test('publishes real versioned full layouts for host surfaces with real platform constraints', () => {
    const expected: Record<string, string[]> = {
      player: APP_PLATFORMS,
      'compact-player': MOBILE_PLATFORMS,
      lyrics: APP_PLATFORMS,
      immersive: APP_PLATFORMS,
      'mini-player': DESKTOP_PLATFORMS,
      'mini-player-window': DESKTOP_PLATFORMS,
      'player-bar': APP_PLATFORMS,
      'floating-lyrics': [...DESKTOP_PLATFORMS, 'android'],
      'large-screen': ['car']
    }
    expect(VISUAL_BUILTIN_LAYOUTS.map(record => record.surface)).toEqual(expect.arrayContaining(Object.keys(expected)))
    for (const [surface, platforms] of Object.entries(expected)) {
      const record = getVisualBuiltinLayout(surface)
      expect(record).toBeDefined()
      expect(record?.version).toBe(1)
      expect(record?.default).toBe(true)
      expect(record?.reference).toBe(visualBuiltinLayoutReference(surface, 1))
      expect(record?.document.surface).toBe(surface)
      expect(record?.regions.length).toBeGreaterThan(0)
      expect(record?.platforms).toEqual(platforms)
      expect(record?.capabilities).toEqual(['visual.layout'])
      expect(compileVisualLayout(record?.document).ok).toBe(true)
    }
    expect(listVisualBuiltinLayouts('player')).toHaveLength(1)
    expect(parseVisualBuiltinLayoutReference('builtin/player@1')).toEqual({
      kind: 'builtin',
      surface: 'player',
      version: 1,
      reference: 'builtin/player@1'
    })
    expect(parseVisualBuiltinLayoutReference({kind: 'builtin', surface: 'player', version: 1})?.reference).toBe('builtin/player@1')
    expect(parseVisualBuiltinLayoutReference('builtin/player@0')).toBeUndefined()
    expect(parseVisualBuiltinLayoutReference('builtin/unknown@1')).toBeUndefined()
    expect(parseVisualBuiltinLayoutReference('other.pkg/layouts/player')).toBeUndefined()

    const offline = resolveVisualBuiltinLayout('player')
    expect(offline.ok).toBe(true)
    if (!offline.ok) return
    expect(offline.entry.kind).toBe('builtin')
    expect(offline.entry.target).toBe('layout:player')
    expect(offline.entry.builtin).toMatchObject({kind: 'builtin', surface: 'player', version: 1, reference: 'builtin/player@1'})
    expect(offline.layout.surface).toBe('player')
    expect(collectLayoutRegions(offline.layout.root).map(region => region.id)).toContain('player.volume')
    expect(resolveVisualBuiltinLayout('player', {version: 2})).toEqual({ok: false, reason: 'not_found'})
    expect(resolveVisualBuiltinLayout('unknown')).toEqual({ok: false, reason: 'not_found'})
    expect(resolveVisualBuiltinLayout('player', {platform: 'macos'}).ok).toBe(true)
    expect(resolveVisualBuiltinLayout('mini-player-window', {platform: 'macos'}).ok).toBe(true)
    expect(resolveVisualBuiltinLayout('mini-player-window', {platform: 'android'})).toEqual({ok: false, reason: 'platform_excluded'})
    expect(resolveVisualBuiltinLayout('large-screen', {platform: 'macos'})).toEqual({ok: false, reason: 'platform_excluded'})
    const legacyAttachment = getVisualBuiltinLayout('mini-player')
    expect(legacyAttachment?.regions.map(region => region.id)).toContain('player.volume')
    expect(legacyAttachment?.regions.map(region => region.id)).not.toContain('player.title')
    const wholeWindow = getVisualBuiltinLayout('mini-player-window')
    expect(wholeWindow?.regions.map(region => region.id)).toEqual(expect.arrayContaining(['player.title', 'player.progress', 'player.back']))
    expect(getVisualBuiltinLayout('player-bar')?.regions.map(region => region.id)).toEqual(expect.arrayContaining(['player.title', 'player.progress', 'player.transport']))
  })

  test('derived layouts expand against public bases and keep the expanded full document for existing consumers', () => {
    const world = layoutWorld(baseDerivedDocument())
    const catalog = buildVisualCatalog({extensions: world.extensions as never, documents: world.documents as never, context: {platform: 'macos'}})
    const assessed = catalog.assess('test.pkg/layouts/derived')
    expect(assessed.ok).toBe(true)
    if (!assessed.ok) return
    expect(assessed.record.base).toMatchObject({kind: 'builtin', surface: 'player', version: 1, reference: 'builtin/player@1'})
    const document = assessed.record.document as Record<string, unknown>
    expect(document.surface).toBe('player')
    expect(document.root).toBeDefined()
    expect((document as {base?: unknown}).base).toBeUndefined()
    const compiled = compileVisualLayout(document)
    expect(compiled.ok).toBe(true)
    if (!compiled.ok) return
    const base = getVisualBuiltinLayout('player')
    expect(base).toBeDefined()
    if (!base) return
    const baseToggle = collectLayoutRegions(base.document.root).find(region => region.id === 'player.lyrics_toggle')
    expect(baseToggle).toBeDefined()
    const regions = collectLayoutRegions(compiled.layout.root)
    const byId = new Map(regions.map(region => [region.id, region]))
    expect(byId.get('player.volume')?.accept).toBe('widget')
    expect(byId.get('player.lyrics_toggle')?.hidden).toBe(true)
    expect(byId.get('player.lyrics_toggle')?.optional).toBe(baseToggle?.optional)
    expect(byId.has('player.queue')).toBe(false)
    const ordered = regions.map(region => region.id)
    expect(ordered.indexOf('player.favorite')).toBeLessThan(ordered.indexOf('player.back'))

    const direct = compileVisualLayout(baseDerivedDocument())
    expect(direct.ok).toBe(true)
    if (direct.ok) expect(direct.layout.surface).toBe('player')
  })

  test('hide marks regions hidden without rewriting optional and restores declarations when undone', () => {
    const base = getVisualBuiltinLayout('player')
    const derived = {
      schema: 1,
      surface: 'player',
      base: 'builtin/player@1',
      adjustments: [
        {op: 'hide', region: 'player.title'},
        {op: 'hide', region: 'player.accessory'},
        {op: 'move', region: 'player.title', before: 'player.back'}
      ],
      platforms: ALL_PLATFORMS,
      capabilities: ['visual.layout']
    }
    const derivedBefore = JSON.stringify(derived)
    const baseBefore = JSON.stringify(base?.document)
    expect(() => validateLayout(derived)).not.toThrow()
    const expanded = expandVisualLayoutDocument(derived)
    expect(expanded.ok).toBe(true)
    if (!expanded.ok) return
    expect(() => validateLayout(expanded.document)).not.toThrow()
    const regions = new Map(collectLayoutRegions(expanded.document.root).map(region => [region.id, region]))
    expect(regions.get('player.title')?.hidden).toBe(true)
    expect(regions.get('player.title')?.optional).toBe(false)
    expect(regions.get('player.title')?.node.optional).toBeUndefined()
    expect(regions.get('player.title')?.accept).toBe('title')
    expect(regions.get('player.accessory')?.hidden).toBe(true)
    expect(regions.get('player.accessory')?.optional).toBe(true)
    expect(regions.get('player.accessory')?.node.optional).toBe(true)
    const ordered = collectLayoutRegions(expanded.document.root).map(region => region.id)
    expect(ordered.indexOf('player.title')).toBeLessThan(ordered.indexOf('player.back'))
    expect(JSON.stringify(derived)).toBe(derivedBefore)
    expect(JSON.stringify(base?.document)).toBe(baseBefore)
    const restored = expandVisualLayoutDocument({...derived, adjustments: [{op: 'move', region: 'player.title', before: 'player.back'}]})
    expect(restored.ok).toBe(true)
    if (!restored.ok) return
    const restoredRegions = new Map(collectLayoutRegions(restored.document.root).map(region => [region.id, region]))
    expect(restoredRegions.get('player.title')?.hidden).toBe(false)
    expect(restoredRegions.get('player.title')?.node.hidden).toBeUndefined()
    expect(restoredRegions.get('player.title')?.accept).toBe('title')
    expect(restoredRegions.get('player.accessory')?.hidden).toBe(false)
    expect(restoredRegions.get('player.accessory')?.optional).toBe(true)
    const compiled = compileVisualLayout(derived)
    expect(compiled.ok).toBe(true)
    if (compiled.ok) expect(collectLayoutRegions(compiled.layout.root).find(region => region.id === 'player.title')?.hidden).toBe(true)
  })

  test('old full layout documents keep their behavior while derived references load through manifests', () => {
    const full = layoutWorld(fullLayoutDocument(), {
      manifest: pluginManifest({contributes: {layouts: [{id: 'derived', title: '旧布局', entry: 'layouts/derived.json'}]}})
    })
    const fullCatalog = buildVisualCatalog({extensions: full.extensions as never, documents: full.documents as never, context: {platform: 'macos'}})
    const fullAssessed = fullCatalog.assess('test.pkg/layouts/derived')
    expect(fullAssessed.ok).toBe(true)
    if (fullAssessed.ok) {
      expect(fullAssessed.record.base).toBeUndefined()
      expect(fullAssessed.record.document.root).toEqual(fullLayoutDocument().root)
    }

    const withWidget = layoutWorld(
      baseDerivedDocument({
        adjustments: [{op: 'replace', region: 'player.accessory', node: {type: 'component', ref: 'other.pkg/widgets/dial'}}]
      }),
      {
        manifest: pluginManifest({
          dependencies: [{id: 'other.pkg', range: '>=1.0.0'}],
          contributes: {layouts: [{id: 'derived', title: '派生布局', entry: 'layouts/derived.json'}]}
        }),
        extraExtensions: [
          {
            manifest: pluginManifest({
              id: 'other.pkg',
              contributes: {widgets: [{id: 'dial', title: '转盘', entry: 'widgets/dial.json'}]}
            }),
            grants: [],
            digest: 'other-digest'
          }
        ],
        extraDocuments: [['other.pkg/widgets/dial', widgetDocument('转盘', {type: 'space'})]]
      }
    )
    const widgetCatalog = buildVisualCatalog({extensions: withWidget.extensions as never, documents: withWidget.documents as never, context: {platform: 'macos'}})
    const widgetAssessed = widgetCatalog.assess('test.pkg/layouts/derived')
    expect(widgetAssessed.ok).toBe(true)
    if (widgetAssessed.ok) {
      expect(JSON.stringify(widgetAssessed.record.document.root)).toContain('other.pkg/widgets/dial')
    }
  })

  test('rejects malformed bases, surfaces, regions, protected actions, budgets and cycles before/after expansion', () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ['unknown base', baseDerivedDocument({base: 'builtin/nope@1'}), 'reference_missing'],
      ['unknown version', baseDerivedDocument({base: {kind: 'builtin', surface: 'player', version: 9}}), 'reference_missing'],
      ['plugin base', baseDerivedDocument({base: 'other.pkg/layouts/base'}), 'reference_denied'],
      ['self cycle', baseDerivedDocument({base: 'test.pkg/layouts/derived'}), 'reference_cycle'],
      ['surface mismatch', baseDerivedDocument({surface: 'lyrics'}), 'surface_mismatch'],
      ['mixed document', baseDerivedDocument({root: {type: 'space'}}), 'invalid_document'],
      ['unknown field', baseDerivedDocument({extra: true}), 'invalid_document'],
      ['unpublished region', baseDerivedDocument({adjustments: [{op: 'hide', region: 'player.missing'}]}), 'reference_denied'],
      ['unpublished anchor', baseDerivedDocument({adjustments: [{op: 'move', region: 'player.favorite', before: 'player.missing'}]}), 'reference_denied'],
      ['protected hide', baseDerivedDocument({surface: 'compact-player', base: {kind: 'builtin', surface: 'compact-player', version: 1}, adjustments: [{op: 'hide', region: 'player.primary'}]}), 'host_protected'],
      [
        'protected hidden replace',
        baseDerivedDocument({surface: 'compact-player', base: {kind: 'builtin', surface: 'compact-player', version: 1}, adjustments: [{op: 'replace', region: 'player.primary', node: {type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'playPause', hidden: true}}]}),
        'host_protected'
      ],
      ['protected remove', baseDerivedDocument({surface: 'compact-player', base: {kind: 'builtin', surface: 'compact-player', version: 1}, adjustments: [{op: 'remove', region: 'player.primary'}]}), 'host_protected'],
      ['protected replace', baseDerivedDocument({surface: 'compact-player', base: {kind: 'builtin', surface: 'compact-player', version: 1}, adjustments: [{op: 'replace', region: 'player.primary', node: {type: 'region', id: 'player.primary', accept: 'control'}}]}), 'host_protected'],
      ['unsupported capability', baseDerivedDocument({capabilities: ['visual.layout', 'render.worker']}), 'capability_unavailable'],
      ['missing required capability', baseDerivedDocument({capabilities: []}), 'capability_unavailable']
    ]
    for (const [name, document, reason] of cases) {
      const world = layoutWorld(document)
      const catalog = buildVisualCatalog({extensions: world.extensions as never, documents: world.documents as never, context: {platform: 'macos'}})
      const assessed = catalog.assess('test.pkg/layouts/derived')
      expect(assessed.ok, name).toBe(false)
      if (!assessed.ok) expect(assessed.reason, name).toBe(reason)
    }

    let deepNode: Record<string, unknown> = {type: 'space'}
    for (let index = 0; index < 12; index++) deepNode = {type: 'row', children: [deepNode]}
    const deepWorld = layoutWorld(baseDerivedDocument({adjustments: [{op: 'replace', region: 'player.lyrics', node: deepNode}]}))
    const deepCatalog = buildVisualCatalog({extensions: deepWorld.extensions as never, documents: deepWorld.documents as never, context: {platform: 'macos'}})
    expect(deepCatalog.assess('test.pkg/layouts/derived')).toMatchObject({ok: false, reason: 'reference_depth'})

    const wideNode = {type: 'row', children: Array.from({length: 250}, () => ({type: 'space'}))}
    const wideWorld = layoutWorld(baseDerivedDocument({surface: 'compact-player', base: {kind: 'builtin', surface: 'compact-player', version: 1}, adjustments: [{op: 'replace', region: 'player.lyrics', node: wideNode}]}))
    const wideCatalog = buildVisualCatalog({extensions: wideWorld.extensions as never, documents: wideWorld.documents as never, context: {platform: 'macos'}})
    expect(wideCatalog.assess('test.pkg/layouts/derived')).toMatchObject({ok: false, reason: 'unavailable'})

    const cycleWorld = layoutWorld(baseDerivedDocument({adjustments: [{op: 'replace', region: 'player.accessory', node: {type: 'component', ref: 'test.pkg/widgets/cycle'}}]}), {
      manifest: pluginManifest({
        contributes: {
          layouts: [{id: 'derived', title: '派生布局', entry: 'layouts/derived.json'}],
          widgets: [{id: 'cycle', title: '循环', entry: 'widgets/cycle.json'}]
        }
      }),
      extraDocuments: [['test.pkg/widgets/cycle', widgetDocument('循环', {type: 'component', ref: 'test.pkg/widgets/cycle'})]]
    })
    const cycleCatalog = buildVisualCatalog({extensions: cycleWorld.extensions as never, documents: cycleWorld.documents as never, context: {platform: 'macos'}})
    expect(cycleCatalog.assess('test.pkg/layouts/derived')).toMatchObject({ok: false, reason: 'reference_cycle'})
    expect(expandVisualLayoutDocument(baseDerivedDocument()).ok).toBe(true)
    expect(() => validateLayout({schema: 1, surface: 'player', platforms: ALL_PLATFORMS, capabilities: ['visual.layout'], root: {type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'playPause', hidden: true}})).toThrow()
    expect(() => validateLayout({schema: 1, surface: 'player', platforms: ALL_PLATFORMS, capabilities: ['visual.layout'], root: {type: 'region', id: 'player.title', accept: 'title', hidden: 'yes'}})).toThrow()
    expect(compileVisualLayout({schema: 1, surface: 'player', platforms: ALL_PLATFORMS, capabilities: ['visual.layout'], root: {type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'playPause', hidden: true}}).ok).toBe(false)
  })
})

describe('hidden layout bindings and required actions', () => {
  test('hide keeps bindings and required actions addressable in resolved snapshots', () => {
    const manifest = pluginManifest({contributes: {layouts: [{id: 'compact', title: '紧凑派生', entry: 'layouts/compact.json'}]}})
    const document = {schema: 1, surface: 'compact-player', base: 'builtin/compact-player@1', adjustments: [{op: 'hide', region: 'player.title'}], platforms: MOBILE_PLATFORMS, capabilities: ['visual.layout']}
    const documents = new Map([['test.pkg/layouts/compact', {digest: 'test-digest', document}]])
    const snapshot = resolveVisualSelection({
      intents: normalizeVisualIntents({
        version: 1,
        regions: {'region:player.title': {kind: 'host', ref: 'host/controls/title'}},
        devices: {},
        global: {'layout:compact-player': {kind: 'plugin', ref: 'test.pkg/layouts/compact'}}
      }),
      extensions: [{manifest, grants: [], digest: 'test-digest'}] as never,
      documents: documents as never,
      context: {platform: 'ios', device: 'phone'}
    })
    const entry = snapshot.byTarget['layout:compact-player']
    expect(entry.kind).toBe('plugin')
    expect(entry.reference).toBe('test.pkg/layouts/compact')
    const regions = collectLayoutRegions(entry.document?.root as never)
    expect(regions.find(region => region.id === 'player.title')?.hidden).toBe(true)
    expect(regions.find(region => region.id === 'player.primary')?.requiredAction).toBe('playPause')
    expect(regions.find(region => region.id === 'player.primary')?.hidden).toBe(false)
    expect(snapshot.byTarget['region:player.title']?.reference).toBe('host/controls/title')
  })

  test('floating layout parsing accepts hidden markers and treats hidden roles as absent', () => {
    const derived = {
      schema: 1,
      surface: 'floating-lyrics',
      base: 'builtin/floating-lyrics@1',
      adjustments: [{op: 'hide', region: 'lyrics.content'}],
      platforms: ALL_PLATFORMS,
      capabilities: ['visual.layout']
    }
    const expanded = expandVisualLayoutDocument(derived)
    expect(expanded.ok).toBe(true)
    if (!expanded.ok) return
    const parsed = parseFloatingLayoutDocument(expanded.document.root, expanded.document.breakpoints, true)
    expect(parsed).toBeDefined()
    if (!parsed) return
    expect(floatingLayoutRendersRole({root: parsed.root, ...(parsed.breakpoints ? {breakpoints: parsed.breakpoints} : {}), widgets: []}, 'lyrics', 720)).toBe(false)
    const restored = expandVisualLayoutDocument({...derived, adjustments: []})
    expect(restored.ok).toBe(true)
    if (!restored.ok) return
    const restoredParsed = parseFloatingLayoutDocument(restored.document.root, restored.document.breakpoints, true)
    expect(restoredParsed).toBeDefined()
    if (!restoredParsed) return
    expect(floatingLayoutRendersRole({root: restoredParsed.root, ...(restoredParsed.breakpoints ? {breakpoints: restoredParsed.breakpoints} : {}), widgets: []}, 'lyrics', 720)).toBe(true)

    const hiddenParsed = parseFloatingLayoutDocument(
      {
        type: 'column',
        children: [
          {type: 'region', id: 'lyrics.title', accept: 'title', hidden: true},
          {type: 'region', id: 'lyrics.accessory', accept: 'widget', optional: true, hidden: true},
          {type: 'region', id: 'lyrics.content', accept: ['text.line', 'text.word']}
        ]
      },
      undefined,
      true
    )
    expect(hiddenParsed).toBeDefined()
    if (!hiddenParsed) return
    const hiddenLayout = {root: hiddenParsed.root, ...(hiddenParsed.breakpoints ? {breakpoints: hiddenParsed.breakpoints} : {}), widgets: []}
    expect(floatingLayoutRendersRole(hiddenLayout, 'title', 720)).toBe(false)
    expect(floatingLayoutRendersRole(hiddenLayout, 'widget', 720)).toBe(false)
    expect(floatingLayoutDeclaresRole(hiddenLayout, 'title', 720)).toBe(true)
    expect(floatingLayoutRendersRole(hiddenLayout, 'lyrics', 720)).toBe(true)
    const restoredDocument = parseFloatingLayoutDocument(
      {
        type: 'column',
        children: [
          {type: 'region', id: 'lyrics.title', accept: 'title'},
          {type: 'region', id: 'lyrics.accessory', accept: 'widget', optional: true},
          {type: 'region', id: 'lyrics.content', accept: ['text.line', 'text.word']}
        ]
      },
      undefined,
      true
    )
    expect(restoredDocument).toBeDefined()
    if (!restoredDocument) return
    const restoredLayout = {root: restoredDocument.root, ...(restoredDocument.breakpoints ? {breakpoints: restoredDocument.breakpoints} : {}), widgets: []}
    expect(floatingLayoutRendersRole(restoredLayout, 'title', 720)).toBe(true)
    expect(floatingLayoutRendersRole(restoredLayout, 'widget', 720)).toBe(true)
  })
})

describe('selection priority, explicit default and snapshot-free resolution', () => {
  test('selection keeps region/device/global/preset priority and separates explicit builtin from unspecified', () => {
    const manifest = pluginManifest({
      contributes: {
        layouts: [{id: 'player', title: '通用播放布局', entry: 'layouts/player.json'}],
        presets: [{id: 'preset', title: '预设', entry: 'presets/preset.json'}]
      }
    })
    const extensions = [{manifest, grants: [], digest: 'test-digest'}]
    const documents = new Map([
      ['test.pkg/layouts/player', {digest: 'test-digest', document: fullLayoutDocument()}],
      [
        'test.pkg/presets/preset',
        {
          digest: 'test-digest',
          document: {schema: 1, layout: 'test.pkg/layouts/player', bindings: {}, params: {}, platforms: ALL_PLATFORMS, capabilities: ['visual.presets']}
        }
      ]
    ])
    const context = {platform: 'macos', device: 'desktop'}

    const fresh = resolveVisualSelection({intents: emptyVisualIntents(), extensions: [], documents: new Map(), context})
    expect(fresh.entries).toHaveLength(0)
    expect(resolveVisualSurface(undefined, {version: 1, params: {}, layouts: {}}, ['layout:player'], 'player')).toBeUndefined()
    const freshSurface = resolveVisualSurfaceLayout(fresh, undefined, 'player')
    expect(freshSurface?.target).toBe('layout:player')
    expect(freshSurface?.origin).toBe('builtin-default')
    expect(freshSurface?.explicit).toBe(false)
    expect(freshSurface?.entry.builtin?.reference).toBe('builtin/player@1')
    expect(resolveVisualSurface(fresh, {version: 1, params: {}, layouts: {}}, ['layout:player'], 'player')).toBeUndefined()
    expect(resolveVisualSurfaceLayout(undefined, undefined, 'player')?.layoutRef).toBe('builtin/player@1')

    const presetSnapshot = resolveVisualSelection({
      intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {preset: {kind: 'plugin', ref: 'test.pkg/presets/preset'}}}),
      extensions: extensions as never,
      documents: documents as never,
      context
    })
    expect(presetSnapshot.byTarget['layout:player'].source).toBe('preset')
    expect(presetSnapshot.byTarget['layout:player'].reference).toBe('test.pkg/layouts/player')
    expect(resolveVisualSurfaceLayout(presetSnapshot, undefined, 'player')?.origin).toBe('selection')

    const explicitBuiltin = resolveVisualSelection({
      intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {preset: {kind: 'plugin', ref: 'test.pkg/presets/preset'}, 'layout:player': {kind: 'builtin', version: 1}}}),
      extensions: extensions as never,
      documents: documents as never,
      context
    })
    expect(explicitBuiltin.byTarget['layout:player'].kind).toBe('builtin')
    expect(explicitBuiltin.byTarget['layout:player'].source).toBe('global')
    expect(explicitBuiltin.byTarget['layout:player'].reason).toBeUndefined()
    expect(explicitBuiltin.byTarget['layout:player'].builtin).toMatchObject({version: 1, reference: 'builtin/player@1'})
    expect(resolveVisualSurfaceLayout(explicitBuiltin, undefined, 'player')?.origin).toBe('selection')
    expect(resolveVisualSurfaceLayout(explicitBuiltin, undefined, 'player')?.builtin?.reference).toBe('builtin/player@1')

    const deviceOverride = resolveVisualSelection({
      intents: normalizeVisualIntents({
        version: 1,
        regions: {},
        devices: {desktop: {'layout:player': {kind: 'plugin', ref: 'test.pkg/layouts/player'}}},
        global: {'layout:player': {kind: 'builtin', version: 1}}
      }),
      extensions: extensions as never,
      documents: documents as never,
      context
    })
    expect(deviceOverride.byTarget['layout:player'].source).toBe('device')
    expect(deviceOverride.byTarget['layout:player'].kind).toBe('plugin')

    const invalidVersion = resolveVisualSelection({
      intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {'layout:player': {kind: 'builtin', version: 9}}}),
      extensions: [],
      documents: new Map(),
      context
    })
    expect(invalidVersion.byTarget['layout:player'].kind).toBe('builtin')
    expect(invalidVersion.byTarget['layout:player'].reason).toBe('not_found')
    expect(invalidVersion.byTarget['layout:player'].builtin?.version).toBe(1)
  })

  test('unspecified surfaces follow compact-player/lyrics candidate rules before built-in defaults while legacy calls stay plugin-only', () => {
    const manifest = pluginManifest({contributes: {layouts: [{id: 'player', title: '通用播放布局', entry: 'layouts/player.json'}]}})
    const extensions = [{manifest, grants: [], digest: 'test-digest'}]
    const documents = new Map([['test.pkg/layouts/player', {digest: 'test-digest', document: fullLayoutDocument()}]])
    const snapshot = resolveVisualSelection({
      intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {'layout:player': {kind: 'plugin', ref: 'test.pkg/layouts/player'}}}),
      extensions: extensions as never,
      documents: documents as never,
      context: {platform: 'ios', device: 'phone'}
    })
    expect(visualSurfaceLayoutTargets('compact-player')).toEqual(['layout:compact-player', 'layout:player'])
    expect(visualSurfaceLayoutTargets('lyrics')).toEqual(['layout:lyrics', 'layout:player'])
    const compact = resolveVisualSurfaceLayout(snapshot, undefined, 'compact-player')
    expect(compact?.target).toBe('layout:player')
    expect(compact?.layoutRef).toBe('test.pkg/layouts/player')
    expect(compact?.surface).toBe('compact-player')
    const lyrics = resolveVisualSurfaceLayout(snapshot, undefined, 'lyrics')
    expect(lyrics?.target).toBe('layout:player')
    expect(lyrics?.layoutRef).toBe('test.pkg/layouts/player')
    const legacy = resolveVisualSurface(snapshot, {version: 1, params: {}, layouts: {}}, ['layout:compact-player', 'layout:player'], 'compact-player')
    expect(legacy?.target).toBe('layout:player')

    const explicitCompact = resolveVisualSelection({
      intents: normalizeVisualIntents({
        version: 1,
        regions: {},
        devices: {},
        global: {
          'layout:compact-player': {kind: 'builtin'},
          'layout:player': {kind: 'plugin', ref: 'test.pkg/layouts/player'}
        }
      }),
      extensions: extensions as never,
      documents: documents as never,
      context: {platform: 'ios', device: 'phone'}
    })
    const explicitResult = resolveVisualSurfaceLayout(explicitCompact, undefined, 'compact-player')
    expect(explicitResult?.target).toBe('layout:compact-player')
    expect(explicitResult?.layoutRef).toBe('builtin/compact-player@1')
    expect(explicitResult?.origin).toBe('selection')
    expect(explicitResult?.explicit).toBe(true)
    expect(visualSurfaceLayoutTargets('mini-player')).toEqual(['layout:mini-player'])
    expect(visualSurfaceLayoutTargets('mini-player-window')).toEqual(['layout:mini-player-window'])
    expect(visualSurfaceLayoutTargets('player-bar')).toEqual(['layout:player-bar'])
    expect(resolveVisualSurfaceLayout(undefined, undefined, 'mini-player-window')?.layoutRef).toBe('builtin/mini-player-window@1')
    expect(resolveVisualSurfaceLayout(undefined, undefined, 'player-bar')?.layoutRef).toBe('builtin/player-bar@1')
  })

  test('plugin failure falls back to a trusted built-in entry without swallowing the legacy render path', () => {
    const manifest = pluginManifest({contributes: {layouts: [{id: 'broken', title: '错误基底', entry: 'layouts/broken.json'}]}})
    const extensions = [{manifest, grants: [], digest: 'test-digest'}]
    const documents = new Map([['test.pkg/layouts/broken', {digest: 'test-digest', document: baseDerivedDocument({base: 'builtin/missing@1'})}]])
    const snapshot = resolveVisualSelection({
      intents: normalizeVisualIntents({version: 1, regions: {}, devices: {}, global: {'layout:player': {kind: 'plugin', ref: 'test.pkg/layouts/broken'}}}),
      extensions: extensions as never,
      documents: documents as never,
      context: {platform: 'macos', device: 'desktop'}
    })
    expect(snapshot.byTarget['layout:player'].kind).toBe('builtin')
    expect(snapshot.byTarget['layout:player'].reason).toBe('reference_missing')
    expect(snapshot.byTarget['layout:player'].builtin?.reference).toBe('builtin/player@1')
    expect(resolveVisualSurface(snapshot, {version: 1, params: {}, layouts: {}}, ['layout:player'], 'player')).toBeUndefined()
    const resolved = resolveVisualSurfaceLayout(snapshot, undefined, 'player')
    expect(resolved?.origin).toBe('builtin-fallback')
    expect(resolved?.layoutRef).toBe('builtin/player@1')
    expect(resolved?.entry.reason).toBe('reference_missing')
  })

  test('new surfaces keep real platform constraints and derived platform intersections', () => {
    const miniWindow = {
      schema: 1,
      surface: 'mini-player-window',
      base: 'builtin/mini-player-window@1',
      adjustments: [{op: 'hide', region: 'player.lyrics_toggle'}],
      platforms: ALL_PLATFORMS,
      capabilities: ['visual.layout']
    }
    const world = layoutWorld(miniWindow)
    const desktop = buildVisualCatalog({extensions: world.extensions as never, documents: world.documents as never, context: {platform: 'macos', device: 'desktop'}})
    const desktopAssessment = desktop.assess('test.pkg/layouts/derived')
    expect(desktopAssessment.ok).toBe(true)
    if (!desktopAssessment.ok) return
    expect(desktopAssessment.record.document.platforms).toEqual(DESKTOP_PLATFORMS)
    expect(desktopAssessment.record.base?.reference).toBe('builtin/mini-player-window@1')

    const android = buildVisualCatalog({extensions: world.extensions as never, documents: world.documents as never, context: {platform: 'android', device: 'phone'}})
    expect(android.assess('test.pkg/layouts/derived')).toMatchObject({ok: false, reason: 'platform_excluded'})

    const bar = layoutWorld({
      schema: 1,
      surface: 'player-bar',
      base: 'builtin/player-bar@1',
      adjustments: [{op: 'move', region: 'player.queue', before: 'player.progress'}],
      platforms: ['macos'],
      capabilities: ['visual.layout']
    })
    const barCatalog = buildVisualCatalog({extensions: bar.extensions as never, documents: bar.documents as never, context: {platform: 'macos', device: 'desktop'}})
    const barAssessment = barCatalog.assess('test.pkg/layouts/derived')
    expect(barAssessment.ok).toBe(true)
    if (!barAssessment.ok) return
    expect(JSON.stringify(barAssessment.record.document.root).indexOf('player.queue')).toBeLessThan(JSON.stringify(barAssessment.record.document.root).indexOf('player.progress'))

    const mobileSnapshot = resolveVisualSelection({
      intents: emptyVisualIntents(),
      extensions: [],
      documents: new Map(),
      context: {platform: 'android', device: 'phone'}
    })
    expect(resolveVisualSurfaceLayout(mobileSnapshot, undefined, 'compact-player')?.layoutRef).toBe('builtin/compact-player@1')
    expect(resolveVisualSurfaceLayout(mobileSnapshot, undefined, 'mini-player-window')).toBeUndefined()
    expect(resolveVisualSurfaceLayout(undefined, undefined, 'mini-player-window')?.layoutRef).toBe('builtin/mini-player-window@1')
  })
})
