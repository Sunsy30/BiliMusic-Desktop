import {contract} from '../dist/sdk-source.js'
import {LayoutFragmentError} from './fragments.mjs'

const RATIO_ACTIONS = new Set(['player.setVolume', 'player.seek'])

export interface FragmentInteractionOptions {
  documents: ReadonlyMap<string, unknown>
  source?: string
  pluginId?: string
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
  pluginId?: string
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

interface TapBindingRecord {
  key: string
  action: string
}

interface TapState {
  existing?: TapBindingRecord
}

function recordTapBinding(binding: Record<string, unknown>, tapState: TapState, meta: IssueMeta): void {
  if (binding.event !== 'tap' || isRecord(binding.mapping) || typeof binding.action !== 'string') return
  const key = tapCommandKey(binding)
  if (tapState.existing) {
    if (tapState.existing.key === key) {
      fail(`Gesture widget "${meta.ref}" has conflicting duplicate tap command "${binding.action}"`, meta.path, meta.source)
    }
    fail(`Gesture widget "${meta.ref}" has conflicting tap commands "${tapState.existing.action}" and "${binding.action}"`, meta.path, meta.source)
  }
  tapState.existing = {key, action: binding.action}
}

function checkSingleGesture(gesture: Record<string, unknown>, tapState: TapState, meta: IssueMeta): {action: string; slot: 'dial' | 'bar'} | undefined {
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
    recordTapBinding(raw, tapState, meta)
  }

  return ratioAction && isRatioGesture(gesture) ? {action: ratioAction, slot: ratioSlot(gesture)} : undefined
}

function checkWidgetGestures(widget: Record<string, unknown>, meta: IssueMeta): void {
  const gestures = widget.gestures
  if (!Array.isArray(gestures)) return
  const tapState: TapState = {}
  const seenRatioSlots = new Set<string>()

  for (const raw of gestures) {
    if (!isRecord(raw)) continue
    const ratio = checkSingleGesture(raw, tapState, meta)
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

function readWidgetNodeRef(node: Record<string, unknown>): string | undefined {
  if ((node.type !== 'widget' && node.type !== 'component') || typeof node.ref !== 'string') return undefined
  const parts = node.ref.split('/')
  if (parts.length !== 3 || parts[1] !== 'widgets' || !parts[0] || parts[0] === 'host' || !parts[2]) return undefined
  return node.ref
}

function checkWidgetRef(ref: string, state: CheckState, meta: NodeMeta): void {
  const widget = state.documents.get(ref)
  if (!isRecord(widget)) {
    if (state.pluginId && ref.startsWith(`${state.pluginId}/widgets/`)) {
      fail(`Missing widget document "${ref}"`, meta.path, state.source)
    }
    return
  }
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
  const ref = readWidgetNodeRef(node)
  if (ref) checkWidgetRef(ref, state, meta)
  if (!Array.isArray(node.children)) return
  for (let index = 0; index < node.children.length; index += 1) {
    walkNode(node.children[index], state, {path: `${meta.path}.children[${index}]`, depth: meta.depth + 1})
  }
}

function collectNodeRefs(node: unknown, refs: Set<string>, seen: Set<object>): void {
  if (!isRecord(node) || seen.has(node)) return
  seen.add(node)
  const ref = readWidgetNodeRef(node)
  if (ref) refs.add(ref)
  if (!Array.isArray(node.children)) return
  for (const child of node.children) collectNodeRefs(child, refs, seen)
}

function documentRoots(document: Record<string, unknown>): {path: string; node: unknown}[] {
  const roots: {path: string; node: unknown}[] = []
  if (Object.hasOwn(document, 'root')) {
    roots.push({path: 'root', node: document.root})
  }
  if (Array.isArray(document.breakpoints)) {
    for (let index = 0; index < document.breakpoints.length; index += 1) {
      const bp = document.breakpoints[index]
      if (isRecord(bp) && Object.hasOwn(bp, 'root')) {
        roots.push({path: `breakpoints[${index}].root`, node: bp.root})
      }
    }
  }
  if (Array.isArray(document.adjustments)) {
    for (let index = 0; index < document.adjustments.length; index += 1) {
      const adj = document.adjustments[index]
      if (isRecord(adj) && Object.hasOwn(adj, 'node')) {
        roots.push({path: `adjustments[${index}].node`, node: adj.node})
      }
    }
  }
  return roots
}

/**
 * Collect unique widget reference strings from a layout or widget document tree.
 */
export function collectLayoutWidgetRefs(document: unknown): string[] {
  if (!isRecord(document)) return []
  const refs = new Set<string>()
  const seen = new Set<object>()
  for (const entry of documentRoots(document)) {
    collectNodeRefs(entry.node, refs, seen)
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
    pluginId: options.pluginId,
    maxDepth,
    maxNodes,
    nodeCount: 0,
    activeRefs: new Set()
  }
  for (const entry of documentRoots(document)) {
    walkNode(entry.node, state, {path: entry.path, depth: 0})
  }
}
