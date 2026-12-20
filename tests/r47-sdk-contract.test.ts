import {describe, expect, test} from 'vitest'
import {PROTOCOL_MIN_APP, VISUAL, VISUAL_LAYOUT_DERIVATION_MIN_APP, VISUAL_MIN_APP, expandVisualLayoutDocument, isVisualHostControl, validateManifest, validateVisualDocument, visualDocumentMinimumApp, visualVersionAtLeast} from '../packages/plugin-sdk/contract.mjs'
import * as visual from '../packages/plugin-sdk/visual.mjs'
import type {VisualBuiltinLayoutBaseInput, VisualHostControl, VisualHostReference} from '../packages/plugin-sdk/visual.mjs'
import type {VisualBuiltinLayoutReference as ContractBuiltinLayoutReference} from '../packages/plugin-sdk/src/contract.mjs'
import type {VisualBuiltinLayoutRecord, VisualBuiltinLayoutRegion, VisualLayoutDerivedAdjustment, VisualLayoutDerivedDocument, VisualLayoutNodeDeclaration, VisualStrictLayoutDerivedAdjustment, VisualStrictLayoutDerivedDocument, VisualStrictLayoutNodeDeclaration} from '../packages/plugin-sdk/src/visual.mjs'

const manifest = (overrides: Record<string, unknown> = {}) => ({
  format: 'bmplugin/1',
  id: 'test.r47',
  version: '1.0.0',
  hostApiVersion: 2,
  minAppVersion: '0.6.3',
  platforms: ['macos'],
  entry: null,
  permissions: [],
  dependencies: [],
  contributes: {},
  ...overrides
})

const derivedLayout = (adjustments: unknown[] = [{op: 'hide', region: 'player.lyrics_toggle'}]) => ({
  schema: 1,
  surface: 'player',
  base: 'builtin/player@1',
  adjustments,
  platforms: ['macos'],
  capabilities: ['visual.layout']
})

const fullLayout = () => ({
  schema: 1,
  surface: 'player',
  platforms: ['macos'],
  capabilities: ['visual.layout'],
  root: {
    type: 'column',
    children: [
      {type: 'component', ref: 'host/controls/playPause'},
      {type: 'region', id: 'player.lyrics', accept: 'text.line', grow: 1}
    ]
  }
})

function expectInvalid(operation: () => unknown, field?: string): void {
  try {
    operation()
  } catch (error) {
    const typed = error as {code?: unknown; field?: unknown}
    expect(typed.code).toBe('invalid_argument')
    if (field) expect(typed.field).toBe(field)
    return
  }
  throw new Error('Expected PluginError invalid_argument')
}

describe('R47 shared visual contract', () => {
  test('publishes one version policy for legacy visuals and derived built-in layouts', () => {
    expect(PROTOCOL_MIN_APP).toBe('0.6.0')
    expect(VISUAL.minimumApp).toBe('0.6.0')
    expect(VISUAL_MIN_APP).toBe('0.6.0')
    expect(VISUAL.layoutDerivation.minimumApp).toBe('0.6.3')
    expect(VISUAL_LAYOUT_DERIVATION_MIN_APP).toBe('0.6.3')
    expect(visual.VISUAL_MIN_APP).toBe('0.6.0')
    expect(visual.VISUAL_LAYOUT_DERIVATION_MIN_APP).toBe('0.6.3')
    expect(visual.visualDocumentMinimumApp).toBe(visualDocumentMinimumApp)
    expect(visual.visualVersionAtLeast).toBe(visualVersionAtLeast)
    expect(visual.isVisualHostControl).toBe(isVisualHostControl)

    expect(visualVersionAtLeast('0.6.3', '0.6.3')).toBe(true)
    expect(visualVersionAtLeast('0.6.4', '0.6.3')).toBe(true)
    expect(visualVersionAtLeast('0.7.0', '0.6.3')).toBe(true)
    expect(visualVersionAtLeast('1.0.0', '0.6.3')).toBe(true)
    expect(visualVersionAtLeast('0.6.2', '0.6.3')).toBe(false)
    expect(visualVersionAtLeast('0.6.10', '0.6.3')).toBe(true)
    expect(visualVersionAtLeast('0.5.99', '0.6.3')).toBe(false)
    expect(visualVersionAtLeast('0.6', '0.6.3')).toBe(false)
    expect(visualVersionAtLeast('bad', '0.6.3')).toBe(false)

    const baseReference: VisualBuiltinLayoutBaseInput = {kind: 'builtin', surface: 'player', version: 1}
    const hostControl: VisualHostControl = 'playPause'
    const hostReference: VisualHostReference = 'host/controls/playPause'
    expect(baseReference.surface).toBe('player')
    expect(isVisualHostControl(hostControl)).toBe(true)
    expect(isVisualHostControl(hostReference)).toBe(false)
  })

  test('gates only derived built-in layout documents at minAppVersion 0.6.3', () => {
    const derivedManifest = manifest({contributes: {layouts: [{id: 'derived', title: '派生布局', entry: 'layouts/derived.json'}]}})
    expect(validateManifest(derivedManifest)).toEqual(derivedManifest)
    expect(validateVisualDocument(derivedManifest as never, 'layouts', derivedLayout())).toEqual(derivedLayout())
    for (const version of ['0.6.0', '0.6.2']) {
      const oldManifest = {...derivedManifest, minAppVersion: version}
      expect(validateManifest(oldManifest)).toEqual(oldManifest)
      expectInvalid(() => validateVisualDocument(oldManifest as never, 'layouts', derivedLayout()), 'minAppVersion')
      expect(expandVisualLayoutDocument(derivedLayout(), {manifestPlatforms: ['macos'], manifest: oldManifest})).toEqual({ok: false, reason: 'invalid_document', field: 'minAppVersion'})
    }
    expect(expandVisualLayoutDocument(derivedLayout(), {manifestPlatforms: ['macos'], manifest: derivedManifest}).ok).toBe(true)
    expect(expandVisualLayoutDocument(derivedLayout()).ok).toBe(true)

    expect(visualDocumentMinimumApp('layouts', derivedLayout())).toBe('0.6.3')
    expect(visualDocumentMinimumApp('layouts', fullLayout())).toBe('0.6.0')
    expect(visualDocumentMinimumApp('effects', {schema: 1})).toBe('0.6.0')

    const legacyManifest = manifest({minAppVersion: '0.6.0', contributes: {layouts: [{id: 'player', title: '旧完整布局', entry: 'layouts/player.json'}]}})
    expect(validateManifest(legacyManifest)).toEqual(legacyManifest)
    expect(validateVisualDocument(legacyManifest as never, 'layouts', fullLayout())).toEqual(fullLayout())
  })

  test('keeps host/controls public references strict across layout, preset and derived targets', () => {
    expect(VISUAL.hostControls).toEqual([...new Set(VISUAL.hostControls)])
    expect(VISUAL.hostRefCategories).toEqual(['controls'])
    for (const control of VISUAL.hostControls) {
      expect(isVisualHostControl(control)).toBe(true)
      expect(isVisualHostControl(`host/controls/${control}`)).toBe(false)
    }
    expect(isVisualHostControl('secret')).toBe(false)
    expect(isVisualHostControl(42)).toBe(false)

    const layoutManifest = manifest({contributes: {layouts: [{id: 'player', title: '布局', entry: 'layouts/player.json'}]}})
    expect(validateVisualDocument(layoutManifest as never, 'layouts', fullLayout())).toEqual(fullLayout())
    for (const invalid of [
      {schema: 1, surface: 'player', platforms: ['macos'], capabilities: ['visual.layout'], root: {type: 'component', ref: 'host/controls/secret'}},
      {schema: 1, surface: 'player', platforms: ['macos'], capabilities: ['visual.layout'], root: {type: 'component', ref: 'host/private/playPause'}},
      {schema: 1, surface: 'player', platforms: ['macos'], capabilities: ['visual.layout'], root: {type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'destroyAll'}},
      {schema: 1, surface: 'player', platforms: ['macos'], capabilities: ['visual.layout'], root: {type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'secret'}}
    ]) {
      expectInvalid(() => validateVisualDocument(layoutManifest as never, 'layouts', invalid))
    }
  })

  test('allows added legal regions in replace sub-trees while reserving base regions and preset layout host refs', () => {
    const derivedManifest = manifest({contributes: {layouts: [{id: 'derived', title: '派生布局', entry: 'layouts/derived.json'}]}})
    const addedRegions = derivedLayout([
      {
        op: 'replace',
        region: 'player.volume',
        node: {
          type: 'column',
          children: [
            {type: 'region', id: 'player.volume', accept: 'control', optional: true},
            {type: 'region', id: 'player.extra', accept: 'control'}
          ]
        }
      }
    ])
    expect(validateVisualDocument(derivedManifest as never, 'layouts', addedRegions)).toEqual(addedRegions)
    const expandedAdded = expandVisualLayoutDocument(addedRegions, {manifestPlatforms: ['macos'], manifest: derivedManifest})
    expect(expandedAdded.ok).toBe(true)
    if (expandedAdded.ok) expect(JSON.stringify(expandedAdded.document.root)).toContain('player.extra')

    const floatingManifest = manifest({contributes: {layouts: [{id: 'floating', title: '派生歌词窗', entry: 'layouts/floating.json'}]}})
    const floating = {
      schema: 1,
      surface: 'floating-lyrics',
      base: 'builtin/floating-lyrics@1',
      adjustments: [
        {
          op: 'replace',
          region: 'lyrics.content',
          node: {
            type: 'column',
            gap: 'small',
            padding: 'small',
            children: [
              {
                type: 'row',
                gap: 'small',
                align: 'center',
                children: [
                  {type: 'region', id: 'lyrics.title', accept: 'title', grow: 1},
                  {type: 'region', id: 'lyrics.accessory', accept: 'widget', optional: true, width: 148}
                ]
              },
              {
                type: 'row',
                gap: 'small',
                align: 'center',
                grow: 1,
                children: [
                  {type: 'region', id: 'lyrics.content', accept: ['text.line', 'text.word'], grow: 1, minHeight: 48},
                  {type: 'region', id: 'lyrics.background', accept: ['background', 'scene', 'visualizer'], optional: true, width: 64}
                ]
              },
              {type: 'region', id: 'lyrics.translation', accept: 'text.translation', optional: true}
            ]
          }
        }
      ],
      platforms: ['macos'],
      capabilities: ['visual.layout']
    }
    expect(validateVisualDocument(floatingManifest as never, 'layouts', floating)).toEqual(floating)
    const expandedFloating = expandVisualLayoutDocument(floating, {manifestPlatforms: ['macos'], manifest: floatingManifest})
    expect(expandedFloating.ok).toBe(true)
    if (expandedFloating.ok) {
      const serialized = JSON.stringify(expandedFloating.document.root)
      for (const id of ['lyrics.title', 'lyrics.accessory', 'lyrics.content', 'lyrics.background', 'lyrics.translation']) expect(serialized).toContain('"' + id + '"')
    }

    const occupiedDirect = derivedLayout([{op: 'replace', region: 'player.volume', node: {type: 'region', id: 'player.title', accept: 'title'}}])
    expectInvalid(() => validateVisualDocument(derivedManifest as never, 'layouts', occupiedDirect))
    expect(expandVisualLayoutDocument(occupiedDirect, {manifestPlatforms: ['macos'], manifest: derivedManifest})).toEqual({
      ok: false,
      reason: 'reference_denied',
      field: 'layout.adjustments[0].node'
    })
    const occupiedRemoved = derivedLayout([
      {op: 'remove', region: 'player.queue'},
      {op: 'replace', region: 'player.accessory', node: {type: 'column', children: [{type: 'region', id: 'player.queue', accept: 'control'}]}}
    ])
    expectInvalid(() => validateVisualDocument(derivedManifest as never, 'layouts', occupiedRemoved))
    expect(expandVisualLayoutDocument(occupiedRemoved, {manifestPlatforms: ['macos'], manifest: derivedManifest})).toEqual({
      ok: false,
      reason: 'reference_denied',
      field: 'layout.adjustments[1].node'
    })
    expectInvalid(() =>
      validateVisualDocument(
        derivedManifest as never,
        'layouts',
        derivedLayout([
          {op: 'hide', region: 'player.commands'},
          {op: 'replace', region: 'player.volume', node: {type: 'region', id: 'player.commands', accept: 'control', optional: true}}
        ])
      )
    )
    expectInvalid(() =>
      validateVisualDocument(
        derivedManifest as never,
        'layouts',
        derivedLayout([
          {
            op: 'replace',
            region: 'player.volume',
            node: {
              type: 'column',
              children: [
                {type: 'region', id: 'player.extra', accept: 'control'},
                {type: 'region', id: 'player.extra', accept: 'control'}
              ]
            }
          }
        ])
      )
    )

    const validReplace = derivedLayout([
      {op: 'replace', region: 'player.volume', node: {type: 'region', id: 'player.volume', accept: 'widget', optional: true}},
      {op: 'replace', region: 'player.mode', node: {type: 'component', ref: 'host/controls/mode'}}
    ])
    expect(validateVisualDocument(derivedManifest as never, 'layouts', validReplace)).toEqual(validReplace)
    expect(validateVisualDocument(derivedManifest as never, 'layouts', derivedLayout([{op: 'move', region: 'player.favorite', before: 'player.back'}]))).toBeDefined()
    expectInvalid(() => validateVisualDocument(derivedManifest as never, 'layouts', derivedLayout([{op: 'move', region: 'player.favorite', before: 'player.missing'}])))
    const compactManifest = manifest({platforms: ['ios'], contributes: {layouts: [{id: 'derived', title: '派生布局', entry: 'layouts/derived.json'}]}})
    const compactDerived = (node: Record<string, unknown>) => ({
      schema: 1,
      surface: 'compact-player',
      base: 'builtin/compact-player@1',
      adjustments: [{op: 'replace', region: 'player.primary', node}],
      platforms: ['ios'],
      capabilities: ['visual.layout']
    })
    expectInvalid(() => validateVisualDocument(compactManifest as never, 'layouts', compactDerived({type: 'region', id: 'player.primary', accept: 'control'})))
    expect(validateVisualDocument(compactManifest as never, 'layouts', compactDerived({type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'playPause'}))).toBeDefined()

    const presetManifest = manifest({
      contributes: {
        layouts: [{id: 'player', title: '布局', entry: 'layouts/player.json'}],
        presets: [{id: 'preset', title: '预设', entry: 'presets/preset.json'}]
      }
    })
    const pluginLayoutPreset = {
      schema: 1,
      layout: 'test.r47/layouts/player',
      bindings: {'player.primary': 'host/controls/playPause'},
      platforms: ['macos'],
      capabilities: ['visual.presets']
    }
    expect(validateVisualDocument(presetManifest as never, 'presets', pluginLayoutPreset)).toEqual(pluginLayoutPreset)
    expectInvalid(() => validateVisualDocument(presetManifest as never, 'presets', {...pluginLayoutPreset, layout: 'host/controls/playPause'}))
  })

  test('keeps legacy visual SDK types assignable while adding optional strict authoring types', () => {
    const legacyAction: string = 'custom-action'
    const legacyNode: VisualLayoutNodeDeclaration = {type: 'region', id: 'player.primary', accept: 'control', requiredAction: legacyAction}
    const legacyMoveBefore: VisualLayoutDerivedAdjustment = {op: 'move', region: 'player.favorite', before: 'player.back'}
    const legacyMoveAfter: VisualLayoutDerivedAdjustment = {op: 'move', region: 'player.favorite', after: 'player.back'}
    const legacyMoveBoth: VisualLayoutDerivedAdjustment = {op: 'move', region: 'player.favorite', before: 'player.back', after: 'player.queue'}
    const legacyMoveNone: VisualLayoutDerivedAdjustment = {op: 'move', region: 'player.favorite'}
    const legacyDerived: VisualLayoutDerivedDocument = {schema: 1, surface: 'player', base: 'builtin/player@1', adjustments: [legacyMoveBefore, legacyMoveAfter, legacyMoveBoth, legacyMoveNone]}
    expect(legacyNode.requiredAction).toBe(legacyAction)
    expect(legacyDerived.adjustments).toHaveLength(4)

    const legacySurface: string = 'player'
    const legacyReference: ContractBuiltinLayoutReference = {kind: 'builtin', surface: legacySurface, version: 1, reference: 'builtin/player@1'}
    const legacyRegion: VisualBuiltinLayoutRegion = {id: 'player.primary', accept: 'control', optional: false, requiredAction: legacyAction}
    const legacyRecord: VisualBuiltinLayoutRecord = {kind: 'builtin', schema: 1, reference: legacyReference.reference, surface: legacySurface, version: 1, title: 'Player', default: true, document: {}, regions: [legacyRegion], capabilities: [], platforms: ['ios']}
    expect(legacyRecord.regions[0]?.requiredAction).toBe(legacyAction)

    const strictNode: VisualStrictLayoutNodeDeclaration = {type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'playPause'}
    const strictMoveBefore: VisualStrictLayoutDerivedAdjustment = {op: 'move', region: 'player.favorite', before: 'player.back'}
    const strictMoveAfter: VisualStrictLayoutDerivedAdjustment = {op: 'move', region: 'player.favorite', after: 'player.back'}
    const strictDerived: VisualStrictLayoutDerivedDocument = {schema: 1, surface: 'player', base: 'builtin/player@1', adjustments: [strictMoveBefore, strictMoveAfter, {op: 'replace', region: 'player.primary', node: strictNode}]}
    // @ts-expect-error strict authoring types only accept published host controls
    const invalidStrictNode: VisualStrictLayoutNodeDeclaration = {type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'custom-action'}
    // @ts-expect-error strict move requires one anchor
    const invalidStrictMoveNone: VisualStrictLayoutDerivedAdjustment = {op: 'move', region: 'player.favorite'}
    // @ts-expect-error strict move rejects both anchors
    const invalidStrictMoveBoth: VisualStrictLayoutDerivedAdjustment = {op: 'move', region: 'player.favorite', before: 'player.back', after: 'player.queue'}
    // @ts-expect-error legacy string requiredAction is not a strict host control
    const invalidStrictLegacyNode: VisualStrictLayoutNodeDeclaration = legacyNode
    // @ts-expect-error legacy move without an anchor is not a strict adjustment
    const invalidStrictLegacyMove: VisualStrictLayoutDerivedAdjustment = legacyMoveNone

    const broadNode: VisualLayoutNodeDeclaration = strictNode
    const broadAdjustment: VisualLayoutDerivedAdjustment = strictMoveBefore
    const broadDerived: VisualLayoutDerivedDocument = strictDerived
    expect(broadNode.requiredAction).toBe('playPause')
    expect(broadAdjustment.op).toBe('move')
    expect(broadDerived.adjustments).toHaveLength(3)
    expect(invalidStrictNode.requiredAction).toBe('custom-action')
    expect(invalidStrictMoveNone.region).toBe('player.favorite')
    expect(invalidStrictMoveBoth.region).toBe('player.favorite')
    expect(invalidStrictLegacyNode.type).toBe('region')
    expect(invalidStrictLegacyMove.region).toBe('player.favorite')

    const derivedManifest = manifest({contributes: {layouts: [{id: 'derived', title: '派生布局', entry: 'layouts/derived.json'}]}})
    expectInvalid(() => validateVisualDocument(derivedManifest as never, 'layouts', derivedLayout([{op: 'move', region: 'player.favorite', before: 'player.back', after: 'player.queue'}])))
    expectInvalid(() => validateVisualDocument(derivedManifest as never, 'layouts', derivedLayout([{op: 'move', region: 'player.favorite'}])))
    expect(validateVisualDocument(derivedManifest as never, 'layouts', derivedLayout([{op: 'move', region: 'player.favorite', before: 'player.back'}]))).toBeDefined()
  })
})
