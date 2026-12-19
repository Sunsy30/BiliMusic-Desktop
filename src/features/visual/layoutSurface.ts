import {getVisualLayoutOverride, resolveEffectiveVisualParams, type VisualComposition} from './composition'
import {resolveVisualLayout, type ResolvedVisualLayout, type VisualLayoutOverride, type VisualLayoutValue} from './layout'
import type {VisualSelectionSnapshot} from './rules'

export type ResolvedVisualSurface = {
  readonly snapshot: VisualSelectionSnapshot
  readonly target: string
  readonly surface: string
  readonly layoutRef: string
  readonly resolved: ResolvedVisualLayout
  readonly override?: VisualLayoutOverride
  readonly params: Readonly<Record<string, VisualLayoutValue>>
}

/** Resolve the first configured layout target for a host surface, preserving the
 * caller's original rendering path when none of the targets is available. */
export function resolveVisualSurface(snapshot: VisualSelectionSnapshot | undefined, composition: VisualComposition, targets: readonly string[], surface: string): ResolvedVisualSurface | undefined {
  if (!snapshot) return undefined
  for (const target of targets) {
    const resolved = resolveVisualLayout(snapshot, target)
    if (!resolved) continue
    const layoutRef = resolved.entry.reference ?? ''
    const candidate = getVisualLayoutOverride(composition, target, snapshot.device)
    const override = candidate && candidate.layoutRef === layoutRef ? candidate : undefined
    return {
      snapshot,
      target,
      surface,
      layoutRef,
      resolved,
      override,
      params: resolveEffectiveVisualParams(snapshot, composition)
    }
  }
  return undefined
}
