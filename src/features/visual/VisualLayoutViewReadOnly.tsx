import {presentationBackdrop, type VisualStyleOverride} from './layoutPartRules'
import {LayoutPresentationBoundary} from './LayoutPresentationBoundary'
import {useMemo, type CSSProperties, type PointerEventHandler, type ReactNode} from 'react'
import {cloneLayoutTree, layoutRegionTarget, normalizeVisualLayoutTree, selectLayoutRoot, visualLayoutTokens, type VisualLayoutDocument, type VisualLayoutNode, type VisualLayoutOverride} from './layout'
import {applyVisualOptionRegionsToLayout, visualStyleOverridesForLayout, type VisualEffectiveAppearance} from './optionBindings'
import {nodeStyle, walkLayoutTree} from './layoutViewHelpers'
import {hasLayoutTreeContent, renderLayoutTree, type LayoutTreePolicies} from './layoutViewTree'
import {resolveReadOnlyVisualRegionPlan, type ReadOnlyVisualRegionRole} from './controlRegistry'
import {useSafeArea, useViewportWidth} from './layoutViewHooks'
import {previewRegionSelectionProps, useVisualPreviewContext} from './visualPreviewContext'
import {hasExplicitVisualLayoutTokens, visualSlotForNodeId, visualSurfaceContractAttributes} from './slotContract'

export type VisualReadOnlyWidget = {
  readonly target: string
  readonly reference: string
  readonly accessibleName: string
  readonly root: VisualLayoutNode
}

export type VisualReadOnlySlotContext = {
  readonly node: VisualLayoutNode
  readonly role: ReadOnlyVisualRegionRole
  readonly insideWidget: boolean
  readonly widget?: {readonly reference: string; readonly accessibleName: string; readonly content: ReactNode}
  readonly decorationContent?: ReactNode
}

export type VisualReadOnlySlotRenderer = (context: VisualReadOnlySlotContext) => ReactNode

export type VisualReadOnlySlots = Partial<Record<ReadOnlyVisualRegionRole, VisualReadOnlySlotRenderer>>

export type VisualLayoutViewReadOnlyProps = {
  readonly layout: VisualLayoutDocument
  readonly layoutRef: string
  readonly surface: string
  readonly params?: Readonly<Record<string, unknown>>
  readonly appearance?: VisualEffectiveAppearance
  readonly styleOverrides?: readonly VisualStyleOverride[]
  readonly override?: VisualLayoutOverride
  readonly preview?: boolean
  readonly previewWidth?: number
  readonly className?: string
  readonly readOnlySlots?: VisualReadOnlySlots
  readonly readOnlyWidgets?: readonly VisualReadOnlyWidget[]
  readonly readOnlyDecoration?: ReactNode
  readonly surfaceAttributes?: Readonly<Record<string, string | number | boolean | undefined>>
  readonly onPointerDown?: PointerEventHandler<HTMLDivElement>
  readonly authorized?: boolean
}

type ReadOnlyRenderContext = {
  readonly readOnlySlots?: VisualReadOnlySlots
  readonly readOnlyWidgets: ReadonlyMap<string, VisualReadOnlyWidget>
  readonly readOnlyDecoration?: ReactNode
  readonly selectedRegion?: string
  readonly onSelectRegion?: (id: string) => void
  readonly state: ReadOnlyRenderState
}

type ReadOnlyRenderState = {
  readonly renderedPrimary: Set<ReadOnlyVisualRegionRole>
  readonly primaryRoles: ReadonlySet<ReadOnlyVisualRegionRole>
  decorationPlaced: boolean
  readonly insideWidget: boolean
}

function classNames(...values: readonly (string | false | undefined)[]): string {
  return values.filter(Boolean).join(' ')
}

function collectPrimaryRoles(root: VisualLayoutNode, roles: Set<ReadOnlyVisualRegionRole>) {
  walkLayoutTree(root, node => {
    if (node.type !== 'region') return
    const plan = resolveReadOnlyVisualRegionPlan(node.accept)
    if (!plan || plan.kind === 'widget') return
    if (plan.kind === 'slot') roles.add(plan.slot)
  })
}

function renderReadOnlySlot(node: VisualLayoutNode, role: 'title' | 'lyrics' | 'translation', context: ReadOnlyRenderContext): ReactNode {
  let result: ReactNode = null
  const {state} = context
  if (state.renderedPrimary.has(role)) return result
  if (state.insideWidget && state.primaryRoles.has(role)) return result
  const renderer = context.readOnlySlots?.[role]
  if (!renderer) return result
  const content = renderer({node, role, insideWidget: state.insideWidget})
  if (hasLayoutTreeContent(content)) {
    state.renderedPrimary.add(role)
    result = content
  }
  return result
}

function renderReadOnlyDecoration(node: VisualLayoutNode, context: ReadOnlyRenderContext): ReactNode {
  let result: ReactNode = null
  const renderer = context.readOnlySlots?.decoration
  if (!renderer) return result
  const {state} = context
  const decorationContent = !state.insideWidget && !state.decorationPlaced ? context.readOnlyDecoration : undefined
  if (!state.insideWidget) state.decorationPlaced = true
  const content = renderer({node, role: 'decoration', insideWidget: state.insideWidget, ...(decorationContent === undefined ? {} : {decorationContent})})
  if (hasLayoutTreeContent(content)) result = content
  return result
}

function renderReadOnlyWidget(node: VisualLayoutNode, nodeKey: string, context: ReadOnlyRenderContext): ReactNode {
  let result: ReactNode = null
  const renderer = context.readOnlySlots?.widget
  if (!renderer) return result
  const {state} = context
  const widget = node.id ? context.readOnlyWidgets.get(layoutRegionTarget(node.id)) : undefined
  if (!widget) {
    const content = renderer({node, role: 'widget', insideWidget: state.insideWidget})
    if (hasLayoutTreeContent(content)) result = content
    return result
  }
  const widgetRoot = normalizeVisualLayoutTree(widget.root, 'widget.root')
  if (!widgetRoot) return result
  const widgetContext: ReadOnlyRenderContext = {
    ...context,
    state: {
      renderedPrimary: state.renderedPrimary,
      primaryRoles: state.primaryRoles,
      decorationPlaced: false,
      insideWidget: true
    }
  }
  const widgetContent = renderLayoutTree(widgetRoot, 0, `${nodeKey}/widget`, readOnlyTreePolicies(widgetContext))
  if (!hasLayoutTreeContent(widgetContent)) return result
  const content = renderer({
    node,
    role: 'widget',
    insideWidget: state.insideWidget,
    widget: {reference: widget.reference, accessibleName: widget.accessibleName, content: widgetContent}
  })
  if (hasLayoutTreeContent(content)) result = content
  return result
}

function renderReadOnlyRegion(node: VisualLayoutNode, nodeKey: string, context: ReadOnlyRenderContext): ReactNode {
  let result: ReactNode = null
  const plan = resolveReadOnlyVisualRegionPlan(node.accept)
  if (!plan) return result
  if (plan.kind === 'slot') result = renderReadOnlySlot(node, plan.slot, context)
  else if (plan.kind === 'decoration') result = renderReadOnlyDecoration(node, context)
  else result = renderReadOnlyWidget(node, nodeKey, context)
  if (!hasLayoutTreeContent(result)) return null
  const accept = Array.isArray(node.accept) ? node.accept.join(' ') : node.accept
  const role = plan.kind === 'slot' ? plan.slot : plan.kind
  const {className: selectionClassName, ...selectionProps} = previewRegionSelectionProps(node.id, context.selectedRegion, context.onSelectRegion, context.state.insideWidget)
  return (
    <div
      key={nodeKey}
      className={classNames('visual-layout-node', 'visual-layout-region', node.clip && 'visual-layout-clip', node.safeArea && 'visual-layout-safe', selectionClassName)}
      data-region={node.id}
      data-region-role={role}
      data-accept={accept}
      data-layout-id={node.id}
      data-visual-slot={visualSlotForNodeId(node.id)}
      style={nodeStyle(node)}
      {...selectionProps}
    >
      {result}
    </div>
  )
}

function readOnlyTreePolicies(context: ReadOnlyRenderContext): LayoutTreePolicies {
  return {
    container: ({node, key, className, style, children, hasContent}) => {
      if (!hasContent) return null
      return (
        <div key={key} className={className} data-anchor={node.anchor} data-layout-id={node.id} data-visual-slot={visualSlotForNodeId(node.id)} style={style}>
          {children}
        </div>
      )
    },
    region: (node, nodeKey) => renderReadOnlyRegion(node, nodeKey, context),
    component: () => null
  }
}

/** Shared read-only projection of the unified layout renderer. It consumes the
 * resolved layout document and registered read-only region roles only, so
 * isolated windows never import the playback store, control implementations or
 * widget script runtime. */
export function VisualLayoutViewReadOnly({layout, layoutRef, surface, params = {}, appearance, styleOverrides, override, preview = false, previewWidth, className, readOnlySlots, readOnlyWidgets, readOnlyDecoration, surfaceAttributes, onPointerDown, authorized = true}: VisualLayoutViewReadOnlyProps) {
  const viewportWidth = useViewportWidth()
  const safeArea = useSafeArea()
  const previewContext = useVisualPreviewContext()
  const width = previewWidth ?? viewportWidth
  const optionLayout = useMemo(() => (appearance ? applyVisualOptionRegionsToLayout(layout, `layout:${surface}`, layoutRef, appearance) : layout), [appearance, layout, layoutRef, surface])
  const root = useMemo(() => {
    const base = override && override.layoutRef === layoutRef ? cloneLayoutTree(override.root) : selectLayoutRoot(optionLayout, width)
    return appearance ? applyVisualOptionRegionsToLayout({schema: 1, surface: optionLayout.surface, root: base}, `layout:${surface}`, layoutRef, appearance).root : base
  }, [appearance, layoutRef, optionLayout, override, surface, width])
  const resolvedStyleOverrides = useMemo(() => styleOverrides ?? visualStyleOverridesForLayout(appearance, `layout:${surface}`, layoutRef), [appearance, layoutRef, styleOverrides, surface])
  const effectiveParams = appearance?.params ?? params
  const hasExplicitTokens = useMemo(() => hasExplicitVisualLayoutTokens(effectiveParams), [effectiveParams])
  const tokens = useMemo(() => (layout.presentation || hasExplicitTokens ? visualLayoutTokens(effectiveParams, layout.presentation) : {}), [effectiveParams, hasExplicitTokens, layout.presentation])
  const isBuiltinLayout = layoutRef.startsWith('builtin/')
  const surfaceContract = visualSurfaceContractAttributes({
    surface: layout.surface,
    isBuiltin: isBuiltinLayout,
    surfaceActive: authorized,
    hasLayoutOverride: Boolean(override && override.layoutRef === layoutRef),
    hasUserAdjustments: false,
    hasButtonBindingOverrides: false,
    hasPresentation: Boolean(layout.presentation),
    hasStyleOverrides: resolvedStyleOverrides.length > 0,
    hasExplicitTokens,
    dynamicDock: false
  })
  const widgetMap = useMemo(() => new Map((readOnlyWidgets ?? []).map(widget => [widget.target, widget])), [readOnlyWidgets])
  const primaryRoles = useMemo(() => {
    const roles = new Set<ReadOnlyVisualRegionRole>()
    collectPrimaryRoles(root, roles)
    return roles
  }, [root])
  const context: ReadOnlyRenderContext = {
    ...(readOnlySlots ? {readOnlySlots} : {}),
    readOnlyWidgets: widgetMap,
    ...(readOnlyDecoration !== undefined ? {readOnlyDecoration} : {}),
    ...(previewContext?.selectedRegion !== undefined ? {selectedRegion: previewContext.selectedRegion} : {}),
    ...(previewContext?.onSelectRegion ? {onSelectRegion: previewContext.onSelectRegion} : {}),
    state: {renderedPrimary: new Set(), primaryRoles, decorationPlaced: false, insideWidget: false}
  }
  const surfaceBackground = authorized ? resolvedStyleOverrides.find(rule => rule.part === 'surface' && rule.property === 'background')?.value : undefined
  const surfaceColor = authorized ? resolvedStyleOverrides.find(rule => rule.part === 'surface' && rule.property === 'color')?.value : undefined
  const surfaceStyle = {
    background: surfaceBackground ?? presentationBackdrop(authorized ? layout.presentation : undefined),
    ...(surfaceColor ? {color: surfaceColor} : {}),
    ...(authorized ? tokens : {}),
    '--layout-safe-top': `${safeArea.top}px`,
    '--layout-safe-right': `${safeArea.right}px`,
    '--layout-safe-bottom': `${safeArea.bottom}px`,
    '--layout-safe-left': `${safeArea.left}px`
  } as CSSProperties
  const surfaceClass = classNames('visual-layout-surface', `visual-layout-surface-${surface}`, className)
  return (
    <div className={surfaceClass} data-visual-layout={layout.surface} data-layout-preview={preview || undefined} {...surfaceContract} style={surfaceStyle} onPointerDown={onPointerDown} {...surfaceAttributes}>
      {authorized ? (
        <LayoutPresentationBoundary presentation={layout.presentation} styleOverrides={resolvedStyleOverrides}>
          {renderLayoutTree(root, 0, 'root', readOnlyTreePolicies(context))}
        </LayoutPresentationBoundary>
      ) : null}
    </div>
  )
}
