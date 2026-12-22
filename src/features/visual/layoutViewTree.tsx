import {Fragment, type CSSProperties, type ReactNode} from 'react'
import type {VisualLayoutNode} from './layout'
import {isContainerType, nodeStyle, stableNodeKey} from './layoutViewHelpers'
import {isVisualRegionId} from './layout'

const MAX_LAYOUT_TREE_DEPTH = 12

export type LayoutTreeContainerGeometry = {
  readonly node: VisualLayoutNode
  readonly key: string
  readonly className: string
  readonly style: CSSProperties
}

export type LayoutTreeContainer = LayoutTreeContainerGeometry & {
  readonly children: readonly ReactNode[]
  readonly hasContent: boolean
}

export type LayoutTreePolicies = {
  readonly container: (container: LayoutTreeContainer) => ReactNode
  readonly region: (node: VisualLayoutNode, nodeKey: string, path: string) => ReactNode
  readonly component: (node: VisualLayoutNode, nodeKey: string, path: string) => ReactNode
}

export function hasLayoutTreeContent(value: ReactNode): boolean {
  return value !== null && value !== undefined && value !== false
}

function containerGeometry(node: VisualLayoutNode, key: string): LayoutTreeContainerGeometry {
  return {
    node,
    key,
    className: ['visual-layout-node', `visual-layout-${node.type}`, node.clip && 'visual-layout-clip', node.safeArea && 'visual-layout-safe'].filter(Boolean).join(' '),
    style: nodeStyle(node)
  }
}

/** Single layout tree traversal shared by the interactive and read-only views.
 * Container geometry, depth limiting and stable child keys live here; callers
 * only supply region, component and container presentation policies. */
export function renderLayoutTree(node: VisualLayoutNode, depth: number, key: string, policies: LayoutTreePolicies, parentPath: readonly string[] = []): ReactNode {
  let result: ReactNode = null
  if (depth > MAX_LAYOUT_TREE_DEPTH || node.hidden) return result
  const segments = typeof node.id === 'string' && isVisualRegionId(node.id) ? [...parentPath, node.id] : parentPath
  const path = segments.join('/')
  if (isContainerType(node.type)) {
    let hasContent = false
    const children = (node.children ?? []).map((child, index) => {
      const childKey = stableNodeKey(child, key, index)
      const content = renderLayoutTree(child, depth + 1, childKey, policies, segments)
      if (hasLayoutTreeContent(content)) hasContent = true
      return <Fragment key={childKey}>{content}</Fragment>
    })
    result = policies.container({...containerGeometry(node, key), children, hasContent})
  } else if (node.type === 'space') result = <div key={key} className="visual-layout-space" style={nodeStyle(node)} aria-hidden="true" />
  else if (node.type === 'region') result = policies.region(node, key, path)
  else result = policies.component(node, key, path)
  return result
}
