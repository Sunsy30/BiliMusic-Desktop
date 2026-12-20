import type {PluginManifest} from '@bilimusic/plugin-sdk'
import {contract} from './sdk-source.js'

const {VISUAL, expandVisualLayoutDocument, isVisualDerivedLayoutDocument} = contract
const MAX_DEPTH = VISUAL.limits.depth
const MAX_NODES = VISUAL.limits.layoutNodes
const NODE_CAP = MAX_NODES + 1
const DEPTH_CAP = MAX_DEPTH + 1

interface ExpandedSize {
  nodes: number
  depth: number
}

type VisualRecord = Record<string, unknown>

interface ExpansionState {
  manifest: PluginManifest
  widgetRoots: Map<string, unknown>
  states: Map<string, 'visiting' | 'done'>
  metrics: Map<string, ExpandedSize>
}

function record(value: unknown): VisualRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid visual tree node')
  return value as VisualRecord
}

function samePackageWidget(manifest: PluginManifest, node: VisualRecord): string | undefined {
  if (node.type !== 'component' && node.type !== 'widget') return undefined
  if (typeof node.ref !== 'string') return undefined
  const parts = node.ref.split('/')
  if (parts.length !== 3 || parts[0] !== manifest.id || parts[1] !== 'widgets') return undefined
  return parts[2]
}

function cappedSum(left: number, right: number, cap: number): number {
  return Math.min(left + right, cap)
}

function cappedDepth(depth: number): number {
  return Math.min(depth, DEPTH_CAP)
}

function measureNode(state: ExpansionState, value: unknown): ExpandedSize {
  const node = record(value)
  const target = samePackageWidget(state.manifest, node)
  if (target !== undefined) {
    const measured = measureWidget(state, target)
    return {
      nodes: cappedSum(1, measured.nodes, NODE_CAP),
      depth: cappedDepth(measured.depth + 1)
    }
  }
  let nodes = 1
  let depth = 1
  if (node.type === 'component' || node.type === 'widget') return {nodes, depth}
  if (!Array.isArray(node.children)) return {nodes, depth}
  for (const child of node.children) {
    const measured = measureNode(state, child)
    nodes = cappedSum(nodes, measured.nodes, NODE_CAP)
    depth = Math.max(depth, cappedDepth(measured.depth + 1))
  }
  return {nodes, depth}
}

function measureWidget(state: ExpansionState, id: string): ExpandedSize {
  const cached = state.metrics.get(id)
  if (cached) return cached
  if (state.states.get(id) === 'visiting') throw new Error(`Visual reference cycle detected at ${id}`)
  if (!state.widgetRoots.has(id)) throw new Error(`Unresolved visual widget reference: ${id}`)
  state.states.set(id, 'visiting')
  const measured = measureNode(state, state.widgetRoots.get(id))
  state.states.set(id, 'done')
  state.metrics.set(id, measured)
  return measured
}

function checkLayout(state: ExpansionState, id: string, document: unknown): void {
  const item = record(document)
  const expanded = isVisualDerivedLayoutDocument(item) ? expandVisualLayoutDocument(item, {manifestPlatforms: state.manifest.platforms, manifest: state.manifest}) : ({ok: true, document: item} as const)
  if (!expanded.ok) throw new Error(`Invalid derived visual layout ${id}: ${expanded.reason}`)
  const layout = record(expanded.document)
  const roots: unknown[] = [layout.root]
  if (Array.isArray(layout.breakpoints)) {
    for (const breakpoint of layout.breakpoints) roots.push(record(breakpoint).root)
  }
  let total = 0
  for (const root of roots) {
    const measured = measureNode(state, root)
    if (measured.depth > MAX_DEPTH) throw new Error(`Visual layout expansion depth exceeds its limit: ${id}`)
    total = cappedSum(total, measured.nodes, NODE_CAP)
    if (total > MAX_NODES) throw new Error(`Visual layout expansion exceeds its node limit: ${id}`)
  }
}

/**
 * Verify same-package visual reference graphs and their expanded budgets.
 *
 * Each layout expands its root and every breakpoint root under one node budget.
 * Each widget expands its root as a standalone tree. References to other
 * packages and host controls stay leaves; duplicated DAG reuse counts every
 * occurrence without expanding the tree exponentially.
 */
export function validateVisualPackage(manifest: PluginManifest, layouts: ReadonlyMap<string, unknown>, widgets: ReadonlyMap<string, unknown>): void {
  const widgetRoots = new Map<string, unknown>()
  for (const [id, document] of widgets) widgetRoots.set(id, record(document).root)
  const state: ExpansionState = {
    manifest,
    widgetRoots,
    states: new Map(),
    metrics: new Map()
  }
  for (const id of widgetRoots.keys()) {
    const measured = measureWidget(state, id)
    if (measured.depth > MAX_DEPTH) throw new Error(`Visual widget expansion depth exceeds its limit: ${id}`)
    if (measured.nodes > MAX_NODES) throw new Error(`Visual widget expansion exceeds its node limit: ${id}`)
  }
  for (const [id, document] of layouts) checkLayout(state, id, document)
}
