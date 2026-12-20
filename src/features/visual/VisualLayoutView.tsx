import {Fragment, useMemo, useState, type CSSProperties, type ReactNode} from 'react'
import {Artwork} from '../../shared/Artwork'
import {RotateCcw, SlidersHorizontal} from '../../shared/icons'
import {VisualHostControl, VisualHostProgress, VisualHostVolume, type VisualHostCallbacks} from '../player/VisualHostControl'
import {VisualWidgetRuntime} from './VisualWidgetRuntime'
import {prepareWidgetControls, type WidgetControl, type VisualWidgetActionCallbacks} from './widgetRuntime'
import type {VisualManifestLike} from './compiler'
import {controlCapability, type LayoutHostCapability, cloneLayoutTree, layoutRegionTarget, normalizeVisualLayoutTree, selectLayoutRoot, visualLayoutTokens, type VisualLayoutDocument, type VisualLayoutNode} from './layout'
import {acceptRoles, hasRegionRole, hostControlOf, isContainerType, isWidgetEntry, nodeStyle, regionControlFor, safetyStatus} from './layoutViewHelpers'
import {useSafeArea, useViewportWidth} from './layoutViewHooks'
import {VisualPlaybackProvider} from './VisualPlaybackProvider'
import {useLiveVisualPlayback, usePreviewVisualPlayback, useVisualPlayback, type VisualPlaybackController} from './visualPlayback'
import type {VisualEffectiveEntry, VisualSelectionSnapshot} from './rules'

// Compatibility re-export for existing R33 imports; layout.ts and visual/index.ts remain the primary entry points.
// eslint-disable-next-line react-refresh/only-export-components
export {resolveVisualLayout, type ResolvedVisualLayout} from './layout'

export type VisualLayoutViewProps = {
  readonly snapshot: VisualSelectionSnapshot
  readonly layout: VisualLayoutDocument
  readonly layoutRef: string
  readonly surface: string
  readonly params?: Readonly<Record<string, unknown>>
  readonly override?: import('./layout').VisualLayoutOverride
  readonly lyrics?: ReactNode
  readonly callbacks?: VisualHostCallbacks
  readonly onCustomize?: () => void
  readonly onReset?: () => void
  readonly previewManifestFor?: (entry: VisualEffectiveEntry) => VisualManifestLike | undefined
  readonly preview?: boolean
  readonly previewWidth?: number
  readonly playback?: VisualPlaybackController
  readonly className?: string
}

type RenderResult = {readonly content: ReactNode; readonly empty: boolean}

type LayoutRenderContext = {
  readonly snapshot: VisualSelectionSnapshot
  readonly surface: string
  readonly params: Readonly<Record<string, unknown>>
  readonly mergedCallbacks: VisualHostCallbacks
  readonly widgetCallbacks: VisualWidgetActionCallbacks
  readonly displayContent: ReactNode
  readonly controls: ReadonlyMap<VisualEffectiveEntry, readonly WidgetControl[]>
  readonly capabilities: Set<LayoutHostCapability>
  readonly ancestors: readonly VisualEffectiveEntry[]
}

const EMPTY_RESULT: RenderResult = {content: null, empty: true}

function CompactCoverDisplay({showCover = true, showTitle = true}: Readonly<{showCover?: boolean; showTitle?: boolean}>) {
  const current = useVisualPlayback().state.current
  if (!showCover && !showTitle) return <div className="visual-cover-display" aria-label="封面显示中" />
  return (
    <div className="visual-cover-display">
      {showCover && <Artwork src={current?.coverUrl} className="visual-cover-display-art" variant="progressive" />}
      {showTitle && (
        <div className="visual-cover-display-copy">
          <strong>{current?.title || '尚未播放'}</strong>
          <small>{current ? current.artist || '歌手未知' : '选择歌曲，开始聆听'}</small>
        </div>
      )}
    </div>
  )
}

function controlResult(control: string, context: LayoutRenderContext): RenderResult {
  const capability = controlCapability(control)
  if (capability) context.capabilities.add(capability)
  return {content: <VisualHostControl control={control} callbacks={context.mergedCallbacks} compact />, empty: false}
}

function widgetContent(entry: VisualEffectiveEntry, regionId: string, context: LayoutRenderContext): RenderResult {
  if (!entry.document || context.ancestors.includes(entry) || context.ancestors.length >= 12) return EMPTY_RESULT
  const controls = context.controls.get(entry)
  if (!controls) return EMPTY_RESULT
  if (controls.length) {
    for (const control of controls) if (control.fullRange) context.capabilities.add(control.capability)
    return {
      content: <VisualWidgetRuntime entry={entry} snapshot={context.snapshot} surface={context.surface} region={regionId} compact controls={controls} params={context.params} callbacks={context.widgetCallbacks} />,
      empty: false
    }
  }
  const widgetRoot = normalizeVisualLayoutTree(entry.document.root, 'widget.root')
  if (!widgetRoot) return EMPTY_RESULT
  return {
    content: <div className="visual-widget-standard">{renderLayoutNode(widgetRoot, 0, {...context, ancestors: [...context.ancestors, entry]})}</div>,
    empty: false
  }
}

function accessoryContent(node: VisualLayoutNode, entry: VisualEffectiveEntry | undefined, isWidget: boolean, context: LayoutRenderContext): RenderResult {
  if (isWidget && entry) return widgetContent(entry, node.id ?? 'player.accessory', context)
  const hostControl = hostControlOf(entry)
  if (hostControl) return controlResult(hostControl, context)
  if (node.requiredAction) return controlResult(node.requiredAction, context)
  return EMPTY_RESULT
}

function primaryContent(node: VisualLayoutNode, entry: VisualEffectiveEntry | undefined, isWidget: boolean, context: LayoutRenderContext): RenderResult {
  if (isWidget && entry) return widgetContent(entry, node.id ?? 'player.primary', context)
  const hostControl = hostControlOf(entry)
  if (hostControl) return controlResult(hostControl, context)
  return controlResult(node.requiredAction ?? 'playPause', context)
}

function transportResult(context: LayoutRenderContext): RenderResult {
  return {
    content: (
      <div className="visual-host-row visual-host-transport">
        {controlResult('previous', context).content}
        {controlResult('playPause', context).content}
        {controlResult('next', context).content}
      </div>
    ),
    empty: false
  }
}

function regionContent(node: VisualLayoutNode, context: LayoutRenderContext): RenderResult {
  const id = node.id
  if (!id) return EMPTY_RESULT
  const entry = context.snapshot.byTarget[layoutRegionTarget(id)]
  const acceptList = acceptRoles(node.accept)
  const isWidget = isWidgetEntry(entry)
  if (id === 'player.lyrics' || id === 'player.display' || id === 'lyrics.content' || (acceptList.includes('text.line') && !isWidget)) {
    return {content: context.displayContent, empty: false}
  }
  if (id === 'player.accessory' || (isWidget && (acceptList.includes('widget') || id.endsWith('.accessory')))) {
    return accessoryContent(node, entry, isWidget, context)
  }
  if (id === 'player.primary') return primaryContent(node, entry, isWidget, context)
  if (isWidget && entry) return widgetContent(entry, id, context)
  const hostControl = hostControlOf(entry)
  if (hostControl) return controlResult(hostControl, context)
  if (id === 'player.transport' || id === 'player.controls') return transportResult(context)
  return fallbackRegionContent(node, id, acceptList, context)
}

function fallbackRegionContent(node: VisualLayoutNode, id: string, acceptList: readonly string[], context: LayoutRenderContext): RenderResult {
  if (id === 'player.volume') return controlResult('volume', context)
  if (id === 'player.progress') return controlResult('seek', context)
  const mapped = regionControlFor(id)
  if (mapped) return controlResult(mapped, context)
  if (node.requiredAction) return controlResult(node.requiredAction, context)
  if (acceptList.includes('progress')) return controlResult('seek', context)
  if (acceptList.includes('control')) return controlResult('playPause', context)
  return EMPTY_RESULT
}

function componentContent(node: VisualLayoutNode, context: LayoutRenderContext): RenderResult {
  if (!node.ref) return EMPTY_RESULT
  if (node.ref.startsWith('host/controls/')) return controlResult(node.ref.slice('host/controls/'.length), context)
  for (const entry of context.snapshot.entries) {
    if (entry.reference === node.ref && isWidgetEntry(entry)) return widgetContent(entry, node.id ?? node.ref, context)
  }
  return EMPTY_RESULT
}

function classNames(...values: readonly (string | false | undefined)[]): string {
  return values.filter(Boolean).join(' ')
}

function renderRegion(node: VisualLayoutNode, context: LayoutRenderContext) {
  const result = regionContent(node, context)
  if (node.optional && result.empty) return <></>
  const accept = Array.isArray(node.accept) ? node.accept.join(' ') : node.accept
  return (
    <div className={classNames('visual-layout-node', 'visual-layout-region', node.clip && 'visual-layout-clip', node.safeArea && 'visual-layout-safe')} data-region={node.id} data-accept={accept} data-layout-id={node.id} style={nodeStyle(node)}>
      {result.content}
    </div>
  )
}

function renderComponent(node: VisualLayoutNode, context: LayoutRenderContext) {
  const result = componentContent(node, context)
  if (result.empty) return <></>
  return (
    <div className={classNames('visual-layout-node', 'visual-layout-component', node.clip && 'visual-layout-clip')} data-ref={node.ref} style={nodeStyle(node)}>
      {result.content}
    </div>
  )
}

function renderLayoutNode(node: VisualLayoutNode, depth: number, context: LayoutRenderContext): ReactNode {
  if (depth > 12) return <></>
  if (node.hidden) return <></>
  if (isContainerType(node.type)) {
    const className = classNames('visual-layout-node', `visual-layout-${node.type}`, node.clip && 'visual-layout-clip', node.safeArea && 'visual-layout-safe')
    return (
      <div className={className} data-anchor={node.anchor} data-layout-id={node.id} style={nodeStyle(node)}>
        {(node.children ?? []).map((child, index) => (
          <Fragment key={index}>{renderLayoutNode(child, depth + 1, context)}</Fragment>
        ))}
      </div>
    )
  }
  if (node.type === 'space') return <div className="visual-layout-space" style={nodeStyle(node)} aria-hidden="true" />
  if (node.type === 'region') return renderRegion(node, context)
  if (node.type === 'component' || node.type === 'widget') return renderComponent(node, context)
  return <></>
}

function displayContentFor(displayMode: 'lyrics' | 'cover', lyrics: ReactNode, showCover: boolean, showTitle: boolean): ReactNode {
  let content: ReactNode
  if (displayMode === 'cover') content = <CompactCoverDisplay showCover={showCover} showTitle={showTitle} />
  else if (lyrics !== undefined) content = lyrics
  else {
    content = (
      <div className="visual-layout-lyrics-placeholder">
        <strong>歌词舞台</strong>
        <small>播放歌曲后在此显示歌词与舞台效果</small>
      </div>
    )
  }
  return content
}

const EMPTY_PARAMS = Object.freeze({})

function VisualLayoutViewBody({snapshot, layout, layoutRef, surface, params = EMPTY_PARAMS, override, lyrics, callbacks = {}, onCustomize, onReset, previewManifestFor, preview = false, previewWidth, className}: VisualLayoutViewProps) {
  const viewportWidth = useViewportWidth()
  const safeArea = useSafeArea()
  const width = previewWidth ?? viewportWidth
  const [displayMode, setDisplayMode] = useState<'lyrics' | 'cover'>('lyrics')
  const selected = useMemo(() => selectLayoutRoot(layout, width), [layout, width])
  const root = useMemo(() => (override && override.layoutRef === layoutRef ? cloneLayoutTree(override.root) : selected), [override, layoutRef, selected])
  const tokens = useMemo(() => visualLayoutTokens(params), [params])
  const mergedCallbacks: VisualHostCallbacks = useMemo(() => {
    const base = preview ? {...callbacks, onBack: undefined, onExpand: undefined, onQueue: undefined, onFavorite: undefined} : callbacks
    return {
      ...base,
      displayMode,
      onDisplayToggle: () => setDisplayMode(mode => (mode === 'lyrics' ? 'cover' : 'lyrics'))
    }
  }, [callbacks, displayMode, preview])
  const widgetCallbacks: VisualWidgetActionCallbacks = useMemo(
    () => ({
      onDisplayToggle: mergedCallbacks.onDisplayToggle,
      onBack: mergedCallbacks.onBack,
      onExpand: mergedCallbacks.onExpand,
      onQueue: mergedCallbacks.onQueue,
      onFavorite: mergedCallbacks.onFavorite
    }),
    [mergedCallbacks]
  )
  const controls = useMemo(() => {
    const plans = new Map<VisualEffectiveEntry, readonly WidgetControl[]>()
    for (const entry of snapshot.entries) {
      if (!isWidgetEntry(entry)) continue
      const plan = prepareWidgetControls(entry, snapshot, surface, params, previewManifestFor?.(entry))
      if (plan) plans.set(entry, plan)
    }
    return plans
  }, [snapshot, surface, params, previewManifestFor])
  const displayContent = displayContentFor(displayMode, lyrics, !hasRegionRole(root, 'player.cover', 'artwork'), !hasRegionRole(root, 'player.title', 'title'))
  const context: LayoutRenderContext = {
    snapshot,
    surface,
    params,
    mergedCallbacks,
    widgetCallbacks,
    controls,
    ancestors: [],
    capabilities: new Set(),
    displayContent
  }
  // Build the tree and its safety rail in one pass. A declaration alone cannot
  // suppress a fallback when a widget is unavailable or a region is replaced.
  const content = renderLayoutNode(root, 0, context)
  const safety = safetyStatus(context.capabilities)
  const surfaceStyle = {
    ...tokens,
    '--layout-safe-top': `${safeArea.top}px`,
    '--layout-safe-right': `${safeArea.right}px`,
    '--layout-safe-bottom': `${safeArea.bottom}px`,
    '--layout-safe-left': `${safeArea.left}px`
  } as CSSProperties
  const surfaceClass = classNames('visual-layout-surface', `visual-layout-surface-${surface}`, className)
  return (
    <div className={surfaceClass} data-visual-layout={layout.surface} data-layout-preview={preview || undefined} style={surfaceStyle}>
      {content}
      <div className="visual-layout-safety" role="group" aria-label="播放页安全控条">
        {safety.hasSafetyControls && (
          <div className="visual-layout-safety-controls" role="toolbar" aria-label="安全播放控制">
            {safety.missingControls.map(item => (
              <VisualHostControl key={item.capability} control={item.control} callbacks={mergedCallbacks} compact />
            ))}
            {safety.missingSeek && <VisualHostProgress compact />}
            {safety.missingVolume && <VisualHostVolume compact />}
          </div>
        )}
        {(onCustomize || onReset) && (
          <div className="visual-layout-safety-actions">
            {onCustomize && (
              <button type="button" className="ui-btn ui-btn-ghost visual-layout-customize" data-focus="visual:customize" aria-label="自定义播放搭配" title="自定义播放搭配" onClick={onCustomize}>
                <SlidersHorizontal size={16} aria-hidden="true" />
                <span>自定义</span>
              </button>
            )}
            {onReset && (
              <button type="button" className="ui-btn ui-btn-ghost visual-layout-reset" data-focus="visual:reset" aria-label="恢复默认搭配" title="恢复默认搭配" onClick={onReset}>
                <RotateCcw size={15} aria-hidden="true" />
                <span>恢复默认</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function LiveVisualLayoutView(props: VisualLayoutViewProps) {
  const playback = useLiveVisualPlayback(props.callbacks)
  return (
    <VisualPlaybackProvider playback={playback}>
      <VisualLayoutViewBody {...props} />
    </VisualPlaybackProvider>
  )
}

function LocalPreviewVisualLayoutView(props: VisualLayoutViewProps) {
  const playback = usePreviewVisualPlayback()
  return (
    <VisualPlaybackProvider playback={playback}>
      <VisualLayoutViewBody {...props} />
    </VisualPlaybackProvider>
  )
}

export function VisualLayoutView(props: VisualLayoutViewProps) {
  if (props.playback) {
    return (
      <VisualPlaybackProvider playback={props.playback}>
        <VisualLayoutViewBody {...props} />
      </VisualPlaybackProvider>
    )
  }
  if (props.preview) return <LocalPreviewVisualLayoutView {...props} />
  return <LiveVisualLayoutView {...props} />
}
