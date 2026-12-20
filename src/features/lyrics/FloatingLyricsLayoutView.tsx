import {Fragment, type CSSProperties, type PointerEventHandler, type ReactNode} from 'react'
import {nodeStyle} from '../visual/layoutViewHelpers'
import {visualLayoutTokens, type VisualLayoutNode} from '../visual/layout'
import {useSafeArea, useViewportWidth} from '../visual/layoutViewHooks'
import {floatingLayoutRegionRole, floatingLayoutRendersRole, isFloatingLayoutCompact, selectFloatingLayoutRoot, type FloatingLyricsLayout, type FloatingLayoutRegionRole} from './floatingLyricsLayout'

type RenderContext = {
  readonly title: string
  readonly artist: string
  readonly lyrics: ReactNode
  readonly originalLyrics?: ReactNode
  readonly translation?: string
  readonly decoration?: ReactNode
  readonly widgets: ReadonlyMap<string, FloatingLyricsLayout['widgets'][number]>
  readonly primaryRoles: ReadonlySet<FloatingLayoutRegionRole>
  readonly renderedRoles: Set<FloatingLayoutRegionRole>
  readonly insideWidget: boolean
  readonly useOriginalLyrics: boolean
  decorationPlaced: boolean
}

const PRIMARY_ROLES: ReadonlySet<FloatingLayoutRegionRole> = new Set(['title', 'lyrics', 'translation'])

function classNames(...values: readonly (string | false | undefined)[]): string {
  return values.filter(Boolean).join(' ')
}

function isPrimaryRole(role: FloatingLayoutRegionRole): boolean {
  return PRIMARY_ROLES.has(role)
}

function collectPrimaryRoles(root: VisualLayoutNode, roles: Set<FloatingLayoutRegionRole>) {
  if (root.hidden) return
  if (root.type === 'region') {
    const role = floatingLayoutRegionRole(root)
    if (role === 'widget') return
    if (role && isPrimaryRole(role)) roles.add(role)
  }
  for (const child of root.children ?? []) collectPrimaryRoles(child, roles)
}

function roleAllowed(role: FloatingLayoutRegionRole, context: RenderContext): boolean {
  if (!isPrimaryRole(role)) return true
  if (context.renderedRoles.has(role)) return false
  return !context.insideWidget || !context.primaryRoles.has(role)
}

function renderTitle(context: RenderContext): ReactNode {
  return (
    <span className="visual-host-title floating-layout-title">
      <strong>{context.title || '尚未播放'}</strong>
      {context.artist ? <small>{context.artist}</small> : null}
    </span>
  )
}

function renderLyrics(context: RenderContext): ReactNode {
  const content = context.useOriginalLyrics && context.originalLyrics !== undefined ? context.originalLyrics : context.lyrics
  return <div className="floating-layout-lyrics">{content ?? null}</div>
}

function renderTranslation(node: VisualLayoutNode, context: RenderContext): ReactNode {
  const translation = context.translation?.trim()
  if (translation) return <span className="floating-layout-translation">{translation}</span>
  if (node.optional) return <Fragment />
  return (
    <span className="floating-layout-translation" aria-hidden="true">
      &nbsp;
    </span>
  )
}

function renderDecoration(context: RenderContext): ReactNode {
  const content = context.decorationPlaced ? null : context.decoration
  context.decorationPlaced = true
  return (
    <div className="floating-layout-decoration" aria-hidden="true">
      {content ?? <span className="floating-layout-decoration-mark" />}
    </div>
  )
}

function renderWidget(node: VisualLayoutNode, context: RenderContext): ReactNode {
  const widget = node.id ? context.widgets.get(`region:${node.id}`) : undefined
  let result: ReactNode = null
  if (!widget) {
    if (!node.optional) result = <div className="floating-layout-widget" />
  } else {
    const widgetContext: RenderContext = {...context, insideWidget: true, decoration: undefined, decorationPlaced: false}
    const content = renderNode(widget.root, widgetContext)
    if (content !== null)
      result = (
        <div className="floating-layout-widget" role="group" aria-label={widget.accessibleName} data-widget-ref={widget.reference}>
          {content}
        </div>
      )
  }
  return result
}

function regionIsEmpty(node: VisualLayoutNode, context: RenderContext): boolean {
  const role = floatingLayoutRegionRole(node)
  if (role === 'translation') return !context.translation?.trim()
  if (role === 'widget') return !node.id || !context.widgets.get(`region:${node.id}`)
  return false
}

function renderRegion(node: VisualLayoutNode, context: RenderContext): ReactNode {
  if (node.hidden) return null
  const role = floatingLayoutRegionRole(node)
  if (!role) return null
  if (node.optional && regionIsEmpty(node, context)) return null
  if (!roleAllowed(role, context)) return null
  let content: ReactNode
  if (role === 'title') {
    context.renderedRoles.add(role)
    content = renderTitle(context)
  } else if (role === 'lyrics') {
    context.renderedRoles.add(role)
    content = renderLyrics(context)
  } else if (role === 'translation') {
    context.renderedRoles.add(role)
    content = renderTranslation(node, context)
  } else if (role === 'decoration') {
    content = renderDecoration(context)
  } else if (role === 'widget') {
    content = renderWidget(node, context)
    if (content === null) return null
  } else {
    return null
  }
  const accept = Array.isArray(node.accept) ? node.accept.join(' ') : node.accept
  return (
    <div className={classNames('visual-layout-node', 'visual-layout-region', node.clip && 'visual-layout-clip', node.safeArea && 'visual-layout-safe')} data-region={node.id} data-region-role={role} data-accept={accept} data-layout-id={node.id} style={nodeStyle(node)}>
      {content}
    </div>
  )
}

function renderNode(node: VisualLayoutNode, context: RenderContext): ReactNode {
  let result: ReactNode = null
  if (node.hidden) return result
  if (node.type === 'space') {
    result = <div className="visual-layout-space" style={nodeStyle(node)} aria-hidden="true" />
  } else if (node.type === 'region') {
    result = renderRegion(node, context)
  } else if (node.type === 'row' || node.type === 'column' || node.type === 'stack' || node.type === 'grid' || node.type === 'absolute' || node.type === 'canvas') {
    const children: ReactNode[] = []
    for (const [index, child] of (node.children ?? []).entries()) {
      const rendered = renderNode(child, context)
      if (rendered !== null && rendered !== undefined && rendered !== false) children.push(<Fragment key={`${index}`}>{rendered}</Fragment>)
    }
    if (children.length) {
      const className = classNames('visual-layout-node', `visual-layout-${node.type}`, node.clip && 'visual-layout-clip', node.safeArea && 'visual-layout-safe')
      result = (
        <div className={className} data-anchor={node.anchor} data-layout-id={node.id} style={nodeStyle(node)}>
          {children}
        </div>
      )
    }
  }
  return result
}

export type FloatingLyricsLayoutViewProps = {
  readonly layout: FloatingLyricsLayout
  readonly title: string
  readonly artist: string
  readonly lyrics: ReactNode
  readonly originalLyrics?: ReactNode
  readonly translation?: string
  readonly decoration?: ReactNode
  readonly params?: Readonly<Record<string, unknown>>
  readonly preview?: boolean
  readonly width?: number
  readonly className?: string
  readonly onPointerDown?: PointerEventHandler<HTMLDivElement>
}

export function FloatingLyricsLayoutView({layout, title, artist, lyrics, originalLyrics, translation, decoration, params = {}, preview = false, width, className, onPointerDown}: FloatingLyricsLayoutViewProps) {
  const viewportWidth = useViewportWidth()
  const safeArea = useSafeArea()
  const layoutWidth = width ?? viewportWidth
  const compact = isFloatingLayoutCompact(layoutWidth)
  const root = selectFloatingLayoutRoot(layout, layoutWidth)
  const tokens = visualLayoutTokens(params)
  const widgets = new Map(layout.widgets.map(widget => [widget.target, widget]))
  const primaryRoles = new Set<FloatingLayoutRegionRole>()
  collectPrimaryRoles(root, primaryRoles)
  const context: RenderContext = {
    title,
    artist,
    lyrics,
    originalLyrics,
    translation,
    decoration,
    widgets,
    primaryRoles,
    renderedRoles: new Set(),
    insideWidget: false,
    decorationPlaced: false,
    useOriginalLyrics: floatingLayoutRendersRole(layout, 'translation', layoutWidth)
  }
  const style = {
    ...tokens,
    '--layout-safe-top': `${safeArea.top}px`,
    '--layout-safe-right': `${safeArea.right}px`,
    '--layout-safe-bottom': `${safeArea.bottom}px`,
    '--layout-safe-left': `${safeArea.left}px`
  } as CSSProperties
  return (
    <div
      className={classNames('floating-layout-surface', 'visual-layout-surface', 'visual-layout-surface-floating-lyrics', preview && 'composition-preview-surface', className)}
      data-visual-layout="floating-lyrics"
      data-floating-layout={layout.reference}
      data-layout-preview={preview || undefined}
      data-compact={compact || undefined}
      style={style}
      onPointerDown={onPointerDown}
    >
      {renderNode(root, context)}
    </div>
  )
}

function PreviewLyrics() {
  return (
    <div className="floating-lyric-lines">
      <div className="floating-lyric-line current" data-slot="0">
        <span>清梦测试曲 · 第一句</span>
      </div>
      <div className="floating-lyric-line upcoming" data-slot="1">
        <span>让歌词陪着你</span>
      </div>
    </div>
  )
}

export function FloatingLyricsLayoutPreview({layout, params, lyrics, width}: Readonly<{layout: FloatingLyricsLayout; params?: Readonly<Record<string, unknown>>; lyrics?: ReactNode; width?: number}>) {
  const previewLyrics = lyrics ?? <PreviewLyrics />
  return <FloatingLyricsLayoutView layout={layout} title="清梦测试曲" artist="测试歌手" lyrics={previewLyrics} originalLyrics={previewLyrics} translation="测试翻译 · 让歌词陪着你" params={params} preview width={width} className="floating-layout-preview" />
}
