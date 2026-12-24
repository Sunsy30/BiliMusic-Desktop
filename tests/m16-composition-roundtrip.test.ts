import {describe, expect, test} from 'vitest'
import {assignAction, defaultButtonCapabilitySnapshot, resetButtonSurface, resolveButtonBindings} from '../src/features/visual/buttonBindings'
import {VISUAL_BUTTON_BINDING_MAX_POSITIONS_PER_LAYOUT, makeRegionPositionId} from '../src/features/visual/buttonBindingsModel'
import {
  VisualCompositionImportError,
  diffVisualComposition,
  diffVisualCompositionByScope,
  exportVisualComposition,
  exportVisualCompositionScope,
  listVisualCompositionScopes,
  mergeVisualCompositionImport,
  parseVisualCompositionImport,
  visualCompositionState,
  withScopedDraftParam,
  type VisualCompositionState
} from '../src/features/visual/composition'
import {emptyVisualComposition} from '../src/features/visual/compositionModel'
import type {VisualLayoutNode} from '../src/features/visual/layout'
import {normalizeVisualIntents} from '../src/features/visual/rules'

const COMP_REF = 'bilimusic-examples.dream/presets/player'
const LAYOUT_REF = 'builtin/player@1'
const PLAYER_LAYOUT: VisualLayoutNode = {
  type: 'column',
  id: 'stage',
  children: [
    {
      type: 'row',
      children: [
        {type: 'region', id: 'player.back', accept: 'control'},
        {type: 'region', id: 'player.title', accept: 'title', grow: 1},
        {type: 'region', id: 'player.favorite', accept: 'control'},
        {type: 'region', id: 'player.actions', accept: 'control'}
      ]
    },
    {type: 'region', id: 'player.lyrics', accept: 'text.line', grow: 1},
    {type: 'region', id: 'player.progress', accept: 'progress'},
    {
      type: 'row',
      children: [
        {type: 'region', id: 'player.mode', accept: 'control'},
        {type: 'region', id: 'player.transport', accept: 'control', grow: 1},
        {type: 'region', id: 'player.queue', accept: 'control'}
      ]
    }
  ]
}
const baseState = (): VisualCompositionState => visualCompositionState(normalizeVisualIntents(undefined), emptyVisualComposition())
const resolveFor = (state: VisualCompositionState, scope = 'global') =>
  resolveButtonBindings({surface: 'player', layoutRoot: PLAYER_LAYOUT, layoutRef: LAYOUT_REF, compositionRef: COMP_REF, composition: state.composition, scope, capabilities: {...defaultButtonCapabilitySnapshot(), favoriteInMenuSupported: true, pageMenuSupported: true}})

function swappedState(state: VisualCompositionState, scope = 'global'): VisualCompositionState {
  const result = assignAction(state, {model: resolveFor(state, scope), positionId: makeRegionPositionId('player.favorite'), actionId: 'more'})
  expect(result.ok && result.changed).toBe(true)
  if (!result.ok) throw new Error(result.reason)
  return result.state
}

describe('m16 composition import/export/diff roundtrip', () => {
  test('legacy export without buttonBindings imports cleanly with no warnings', () => {
    const legacy = {kind: 'bilimusic.composition', schema: 1, intents: {version: 1, regions: {}, devices: {}, global: {}}, composition: {version: 1, params: {lyric_scale: 1.1}, layouts: {}}}
    const parsed = parseVisualCompositionImport(JSON.stringify(legacy))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.warnings).toEqual([])
    expect(parsed.state.composition.buttonBindings).toBeUndefined()
    expect(parsed.state.composition.params.lyric_scale).toBeCloseTo(1.1)
  })

  test('valid sparse bindings roundtrip and report diff and scope summary', () => {
    const initial = baseState()
    const exported = exportVisualComposition(initial.intents, swappedState(initial).composition)
    expect(exported.composition.buttonBindings?.global?.[COMP_REF]?.player?.[LAYOUT_REF]).toBeDefined()
    const parsed = parseVisualCompositionImport(JSON.stringify(exported))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.warnings).toEqual([])
    const diffs = diffVisualComposition(initial, parsed.state).filter(item => item.kind === 'button-bindings')
    expect(diffs).toHaveLength(2)
    expect(diffs.every(item => item.ownerScope === 'global' && item.surface === 'player')).toBe(true)
    expect(diffVisualCompositionByScope(initial, parsed.state).map(group => group.scope)).toEqual(['global'])
    expect(listVisualCompositionScopes(parsed.state).find(item => item.scope === 'global')?.buttonBindings).toBe(true)
  })

  test('scoped export and merge isolate target device from other devices', () => {
    const desktop = swappedState(baseState(), 'desktop')
    const exported = exportVisualCompositionScope(desktop.intents, desktop.composition, {scope: 'device', device: 'desktop'})
    const parsed = parseVisualCompositionImport(JSON.stringify(exported))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const merged = mergeVisualCompositionImport(swappedState(baseState(), 'phone'), parsed.state, {scope: 'device', device: 'desktop', sourceScope: 'desktop'})
    expect(merged.composition.buttonBindings?.desktop).toBeDefined()
    expect(merged.composition.buttonBindings?.phone).toBeDefined()
  })

  test('corrupted and oversized buttonBindings are rejected safely', () => {
    const base = exportVisualComposition(baseState().intents, baseState().composition)
    const badAction = {...base, composition: {...base.composition, buttonBindings: {global: {[COMP_REF]: {player: {[LAYOUT_REF]: {'reg:player.favorite': {action: 'ipc://evil', fingerprint: 'fp'}}}}}}}}
    expect(parseVisualCompositionImport(badAction).ok).toBe(false)
    const protoRejected = parseVisualCompositionImport('{"kind":"bilimusic.composition","schema":1,"intents":{"version":1,"regions":{},"devices":{},"global":{}},"composition":{"version":1,"params":{},"layouts":{},"buttonBindings":{"__proto__":{}}}}')
    expect(protoRejected).toEqual({ok: false, reason: '导入内容包含无效字段'})

    const overPositions: Record<string, {action: null; fingerprint: string}> = {}
    for (let i = 0; i <= VISUAL_BUTTON_BINDING_MAX_POSITIONS_PER_LAYOUT; i++) overPositions[`reg:player.slot_${i}`] = {action: null, fingerprint: 'fp'}
    const overTable = {global: {[COMP_REF]: {player: {[LAYOUT_REF]: overPositions}}}}
    expect(parseVisualCompositionImport({...base, composition: {...base.composition, buttonBindings: overTable}}).ok).toBe(false)
    expect(() => mergeVisualCompositionImport(baseState(), {...baseState(), composition: {...baseState().composition, buttonBindings: overTable}}, {scope: 'global'})).toThrow(VisualCompositionImportError)
  })

  test('coexists with scoped fine-tuning params and clears cleanly on surface reset', () => {
    const tuned = withScopedDraftParam(baseState(), 'lyric_scale', 1.2, {scope: 'global'})
    const combined = swappedState(tuned)
    const diffs = diffVisualComposition(baseState(), combined)
    expect(diffs.some(item => item.kind === 'params')).toBe(true)
    expect(diffs.some(item => item.kind === 'button-bindings')).toBe(true)
    const cleared = resetButtonSurface(combined, resolveFor(combined))
    expect(cleared.composition.buttonBindings).toBeUndefined()
    expect(cleared.composition.paramsByScope?.global?.lyric_scale).toBeCloseTo(1.2)
    expect(diffVisualComposition(tuned, cleared)).toEqual([])
    expect(exportVisualComposition(cleared.intents, cleared.composition).composition.buttonBindings).toBeUndefined()
  })
})
