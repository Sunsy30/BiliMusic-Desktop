import {describe, expect, test} from 'vitest'
import {
  countVisualOptionParamValues,
  mergeVisualCompositionImport,
  normalizeVisualComposition,
  visualCompositionState,
  type VisualComposition
} from '../src/features/visual/index'
import {emptyVisualIntents} from '../src/features/visual/rules'

const REF_A = 'parity.options/presets/a'
const REF_B = 'parity.options/presets/b'

function optionValues(prefix: string, count: number): Record<string, number> {
  return Object.fromEntries(Array.from({length: count}, (_, index) => [`${prefix}${index}`, index]))
}

function stateWithOptionParams(optionParams: Record<string, Readonly<Record<string, Readonly<Record<string, number>>>>>) {
  const composition: VisualComposition = normalizeVisualComposition({version: 1, params: {}, layouts: {}, optionParams})
  return visualCompositionState(emptyVisualIntents(), composition)
}

function importErrorFrom(run: () => unknown): unknown {
  try {
    run()
    return undefined
  } catch (error) {
    return error
  }
}

describe('R50 review: optionParams import merge is atomic on budget overflow', () => {
  test('two 64-value references on desktop plus one phone value are rejected without losing optionParams', () => {
    const current = stateWithOptionParams({
      desktop: {
        [REF_A]: optionValues('a', 64),
        [REF_B]: optionValues('b', 64)
      }
    })
    expect(countVisualOptionParamValues(current.composition.optionParams)).toBe(128)
    const before = structuredClone(current.composition.optionParams)
    const imported = stateWithOptionParams({phone: {[REF_A]: {ticks: 41}}})

    const error = importErrorFrom(() => mergeVisualCompositionImport(current, imported, {scope: 'device', device: 'phone', platform: 'ios'}))
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).name).toBe('VisualCompositionImportError')
    const code = String((error as {code?: unknown}).code ?? '')
    expect(code.includes('option') || (error as Error).message.includes('选项')).toBe(true)
    expect(current.composition.optionParams).toEqual(before)
    expect(countVisualOptionParamValues(current.composition.optionParams)).toBe(128)
  })

  test('exactly at the entry limit succeeds, and replacing or clearing an existing scope works', () => {
    const atLimit = stateWithOptionParams({
      desktop: {
        [REF_A]: optionValues('a', 64),
        [REF_B]: optionValues('b', 63)
      }
    })
    expect(countVisualOptionParamValues(atLimit.composition.optionParams)).toBe(127)
    const importedPhone = stateWithOptionParams({phone: {[REF_A]: {ticks: 41}}})
    const merged = mergeVisualCompositionImport(atLimit, importedPhone, {scope: 'device', device: 'phone', platform: 'ios'})
    expect(countVisualOptionParamValues(merged.composition.optionParams)).toBe(128)
    expect(merged.composition.optionParams?.desktop).toEqual(atLimit.composition.optionParams?.desktop)
    expect(merged.composition.optionParams?.phone).toEqual({[REF_A]: {ticks: 41}})

    const full = stateWithOptionParams({
      desktop: {[REF_A]: optionValues('a', 64)},
      phone: {[REF_B]: optionValues('b', 64)}
    })
    expect(countVisualOptionParamValues(full.composition.optionParams)).toBe(128)
    const desktopBefore = structuredClone(full.composition.optionParams?.desktop)
    const replaced = mergeVisualCompositionImport(full, importedPhone, {scope: 'device', device: 'phone', platform: 'ios'})
    expect(replaced.composition.optionParams?.desktop).toEqual(desktopBefore)
    expect(replaced.composition.optionParams?.phone).toEqual({[REF_A]: {ticks: 41}})
    expect(countVisualOptionParamValues(replaced.composition.optionParams)).toBe(65)

    const cleared = mergeVisualCompositionImport(full, stateWithOptionParams({}), {scope: 'device', device: 'phone', platform: 'ios'})
    expect(cleared.composition.optionParams?.desktop).toEqual(desktopBefore)
    expect(cleared.composition.optionParams?.phone).toBeUndefined()
    expect(countVisualOptionParamValues(cleared.composition.optionParams)).toBe(64)
  })
})
