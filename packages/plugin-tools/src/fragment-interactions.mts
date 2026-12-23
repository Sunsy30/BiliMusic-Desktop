import {contract} from '../dist/sdk-source.js'
import {LayoutFragmentError} from './fragments.mjs'

const RATIO_ACTIONS = new Set(['player.setVolume', 'player.seek'])

export interface FragmentInteractionOptions {
  documents: ReadonlyMap<string, unknown>
  source?: string
}

interface NodeMeta {
  path: string
  depth: number
}

interface IssueMeta {
  ref: string
  path: string
  source?: string
}

interface CheckState {
  documents: ReadonlyMap<string, unknown>
  source?: string
  maxDepth: number
  maxNodes: number
  nodeCount: number
  activeRefs: Set<string>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function fail(message: string, field: string, source?: string): never {
  throw new LayoutFragmentError(message, field, source)
}

function isRatioGesture(gesture: Record<string, unknown>): boolean {
  if (gesture.kind === 'rotation') return true
  return gesture.kind === 'drag' && (!gesture.axis || gesture.axis === 'x')
}

function ratioSlot(gesture: Record<string, unknown>): 'dial' | 'bar' {
  return gesture.kind === 'rotation' || gesture.axis === 'angle' ? 'dial' : 'bar'
}

function isNumericBinding(binding: Record<string, unknown>): boolean {
  return isRecord(binding.mapping) && (binding.event === 'end' || binding.event === 'update')
}

function tapCommandKey(binding: Record<string, unknown>): string {
  const value = Object.hasOwn(binding, 'value') ? binding.value : null
  return JSON.stringify([binding.action, value])
}

function checkWidgetAccessibility(widget: Record<string, unknown>, meta: IssueMeta): void {
  if (widget.focusable !== true) {
    fail(`Gesture widget "${meta.ref}" must declare focusable: true`, meta.path, meta.source)
  }
  if (typeof widget.accessibleName !== 'string' || widget.accessibleName.trim().length === 0) {
    fail(`Gesture widget "${meta.ref}" must declare a non-empty accessibleName`, meta.path, meta.source)
  }
}

function readRatioAction(binding: Record<string, unknown>): string | undefined {
  return typeof binding.action === 'string' && RATIO_ACTIONS.has(binding.action) ? binding.action : undefined
}

function recordTapBinding(binding: Record<string, unknown>, seenTaps: Set<string>, meta: IssueMeta): void {
  if (binding.event !== 'tap' || isRecord(binding.mapping) || typeof binding.action !== 'string') return
  const key = tapCommandKey(binding)
  if (seenTaps.has(key)) {
    fail(`Gesture widget "${meta.ref}" has conflicting duplicate tap command "${binding.action}"`, meta.path, meta.source)
  }
  seenTaps.add(key)
}

function checkSingleGesture(gesture: Record<string, unknown>, seenTaps: Set<string>, meta: IssueMeta): {action: string; slot: 'dial' | 'bar'} | undefined {
  const bindings = Array.isArray(gesture.bindings) ? gesture.bindings : []
  let numericCount = 0
  let ratioAction: string | undefined

  for (const raw of bindings) {
    if (!isRecord(raw)) continue
    if (isNumericBinding(raw)) {
      numericCount += 1
      if (numericCount > 1) {
        fail(`Gesture widget "${meta.ref}" has competing numeric bindings on one gesture`, meta.path, meta.source)
      }
      ratioAction = readRatioAction(raw) ?? ratioAction
      continue
    }
    recordTapBinding(raw, seenTaps, meta)
  }

  return ratioAction && isRatioGesture(gesture) ? {action: ratioAction, slot: ratioSlot(gesture)} : undefined
}

function checkWidgetGestures(widget: Record<string, unknown>, meta: IssueMeta): void {
  const gestures = widget.gestures
  if (!Array.isArray(gestures)) return
  const seenTaps = new Set<string>()
  const seenRatioSlots = new Set<string>()

  for (const raw of gestures) {
    if (!isRecord(raw)) continue
    const ratio = checkSingleGesture(raw, seenTaps, meta)
    if (!ratio) continue
    const slotKey = `${ratio.action}:${ratio.slot}`
    if (seenRatioSlots.has(slotKey)) {
      fail(`Gesture widget "${meta.ref}" declares multiple "${ratio.slot}" gestures for "${ratio.action}"`, meta.path, meta.source)
    }
    seenRatioSlots.add(slotKey)
  }
}

function chargeNode(state: CheckState, meta: NodeMeta): void {
  if (meta.depth > state.maxDepth) {
    fail(`Layout interaction check exceeded maximum depth (${state.maxDepth})`, meta.path, state.source)
  }
  state.nodeCount += 1
  if (state.nodeCount > state.maxNodes) {
    fail(`Layout interaction check exceeded node budget (${state.maxNodes})`, meta.path, state.source)
  }
}

function checkWidgetRef(ref: string, state: CheckState, meta: NodeMeta): void {
  const widget = state.documents.get(ref)
  if (!isRecord(widget)) return
  if (state.activeRefs.has(ref)) {
    fail(`Cyclic widget reference "${ref}"`, meta.path, state.source)
  }
  if (Array.isArray(widget.gestures) && widget.gestures.length > 0) {
    const issueMeta: IssueMeta = {ref, path: meta.path, source: state.source}
    checkWidgetAccessibility(widget, issueMeta)
    checkWidgetGestures(widget, issueMeta)
  }
  if (!Object.hasOwn(widget, 'root')) return
  state.activeRefs.add(ref)
  try {
    walkNode(widget.root, state, {path: `${meta.path}->${ref}.root`, depth: meta.depth + 1})
  } finally {
    state.activeRefs.delete(ref)
  }
}

function walkNode(node: unknown, state: CheckState, meta: NodeMeta): void {
  if (!isRecord(node)) return
  chargeNode(state, meta)
  if (node.type === 'widget' && typeof node.ref === 'string') {
    checkWidgetRef(node.ref, state, meta)
  }
  if (!Array.isArray(node.children)) return
  for (let index = 0; index < node.children.length; index += 1) {
    walkNode(node.children[index], state, {path: `${meta.path}.children[${index}]`, depth: meta.depth + 1})
  }
}

function collectNodeRefs(node: unknown, refs: Set<string>, seen: Set<object>): void {
  if (!isRecord(node) || seen.has(node)) return
  seen.add(node)
  if (node.type === 'widget' && typeof node.ref === 'string') {
    refs.add(node.ref)
  }
  if (!Array.isArray(node.children)) return
  for (const child of node.children) collectNodeRefs(child, refs, seen)
}

/**
 * Collect unique widget reference strings from a layout or widget document tree.
 */
export function collectLayoutWidgetRefs(document: unknown): string[] {
  if (!isRecord(document)) return []
  const refs = new Set<string>()
  const seen = new Set<object>()
  if (Object.hasOwn(document, 'root')) collectNodeRefs(document.root, refs, seen)
  if (Array.isArray(document.breakpoints)) {
    for (const bp of document.breakpoints) {
      if (isRecord(bp) && Object.hasOwn(bp, 'root')) collectNodeRefs(bp.root, refs, seen)
    }
  }
  return [...refs]
}

/**
 * Validate authoring-time gesture conflicts and accessibility requirements for
 * same-package widgets referenced by an expanded fragment-source layout.
 */
export function assertFragmentInteractions(document: unknown, options: FragmentInteractionOptions): void {
  if (!isRecord(document)) return
  const maxDepth = contract.VISUAL.limits.depth
  const maxNodes = contract.VISUAL.limits.layoutNodes * 4
  const state: CheckState = {
    documents: options.documents,
    source: options.source,
    maxDepth,
    maxNodes,
    nodeCount: 0,
    activeRefs: new Set()
  }
  if (Object.hasOwn(document, 'root')) {
    walkNode(document.root, state, {path: 'root', depth: 0})
  }
  if (!Array.isArray(document.breakpoints)) return
  for (let index = 0; index < document.breakpoints.length; index += 1) {
    const bp = document.breakpoints[index]
    if (isRecord(bp) && Object.hasOwn(bp, 'root')) {
      walkNode(bp.root, state, {path: `breakpoints[${index}].root`, depth: 0})
    }
  }
}
