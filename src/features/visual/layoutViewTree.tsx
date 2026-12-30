import {Fragment, cloneElement, isValidElement, type CSSProperties, type ReactNode} from 'react'
import type {VisualLayoutNode} from './layout'
import {isContainerType, nodeGapValue, nodeStyle, stableNodeKey, supportsFlexGap} from './layoutViewHelpers'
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

function flexGapFallbackAxis(node: VisualLayoutNode): 'row' | 'column' | undefined {
  if ((node.type === 'row' || node.type === 'column') && nodeGapValue(node) && !supportsFlexGap()) return node.type
  return undefined
}

function containerGeometry(node: VisualLayoutNode, key: string): LayoutTreeContainerGeometry {
  const fallbackAxis = flexGapFallbackAxis(node)
  return {
    node,
    key,
    className: ['visual-layout-node', `visual-layout-${node.type}`, node.clip && 'visual-layout-clip', node.safeArea && 'visual-layout-safe', node.wrap && 'visual-layout-wrap', fallbackAxis && 'visual-layout-gap-fallback'].filter(Boolean).join(' '),
    style: nodeStyle(node)
  }
}

function withFlexGapFallback(content: ReactNode, axis: 'row' | 'column', gap: string, wrap: boolean, visibleIndex: number): ReactNode {
  let result: ReactNode = content
  if (isValidElement<{readonly style?: CSSProperties}>(content) && content.type !== Fragment) {
    const value = visibleIndex === 0 ? '0px' : gap
    const patch: Record<string, string> = axis === 'row' ? {'--visual-layout-gap-x': value} : {'--visual-layout-gap-y': value}
    if (axis === 'row' && wrap) patch['--visual-layout-gap-y'] = gap
    const merged: CSSProperties = {...content.props.style, ...patch}
    result = cloneElement(content, {style: merged})
  }
  return result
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
    const fallbackAxis = flexGapFallbackAxis(node)
    const fallbackGap = fallbackAxis ? nodeGapValue(node) : undefined
    let visibleIndex = 0
    let hasContent = false
    const children = (node.children ?? []).map((child, index) => {
      const childKey = stableNodeKey(child, key, index)
      let content = renderLayoutTree(child, depth + 1, childKey, policies, segments)
      if (hasLayoutTreeContent(content)) {
        hasContent = true
        if (fallbackAxis && fallbackGap) content = withFlexGapFallback(content, fallbackAxis, fallbackGap, Boolean(node.wrap), visibleIndex)
        visibleIndex += 1
      }
      return <Fragment key={childKey}>{content}</Fragment>
    })
    result = policies.container({...containerGeometry(node, key), children, hasContent})
  } else if (node.type === 'space') result = <div key={key} className="visual-layout-space" style={nodeStyle(node)} aria-hidden="true" />
  else if (node.type === 'region') result = policies.region(node, key, path)
  else result = policies.component(node, key, path)
  return result
}
