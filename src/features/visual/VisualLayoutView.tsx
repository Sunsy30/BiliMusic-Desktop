import {Fragment, useEffect, useMemo, useState, type CSSProperties, type PointerEventHandler, type ReactNode, type Ref} from 'react'
import {Artwork} from '../../shared/Artwork'
import {RotateCcw, SlidersHorizontal} from '../../shared/icons'
import {VisualHostControl, type VisualHostCallbacks} from '../player/VisualHostControl'
import {VisualWidgetRuntime} from './VisualWidgetRuntime'
import {prepareWidgetControls, type WidgetControl, type VisualWidgetActionCallbacks} from './widgetRuntime'
import type {VisualManifestLike} from './compiler'
import {type LayoutHostCapability, type VisualLayoutDocument, type VisualLayoutNode, cloneLayoutTree, layoutRegionTarget, normalizeVisualLayoutTree, selectLayoutRoot, visualLayoutTokens} from './layout'
import {acceptRoles, hasRegionRole, hostControlOf, isWidgetEntry, nodeStyle, safetyStatus} from './layoutViewHelpers'
import {renderLayoutTree, type LayoutTreePolicies} from './layoutViewTree'
import {getHostControlSpec, normalizeHostControlParams, resolveHostControlAvailability, resolveHostSlotSpec, resolveVisualRegionPlan, type HostControlId, type HostControlParams, type HostSlotId, type HostSlotSpec, type VisualRegionPlan} from './controlRegistry'
import {useSafeArea, useViewportWidth} from './layoutViewHooks'
import {VisualPlaybackProvider} from './VisualPlaybackProvider'
import {useLiveVisualPlayback, usePreviewVisualPlayback, useVisualPlayback, type VisualPlaybackController} from './visualPlayback'
import {VisualLayoutViewReadOnly, type VisualReadOnlySlots, type VisualReadOnlyWidget} from './VisualLayoutViewReadOnly'
import {isVisualSelectionCurrent} from './host'
import {visualExtensionForEntry} from '../motion/visualBridge'
import {resolveVisualSurfaceLayout} from './layoutSurface'
import type {VisualComposition} from './composition'
import type {VisualEffectiveEntry, VisualSelectionSnapshot} from './rules'
import type {PlaybackChapter} from '../../domain/playbackChapters'

// Compatibility re-export for existing R33 imports; layout.ts and visual/index.ts remain the primary entry points.
// eslint-disable-next-line react-refresh/only-export-components
export {resolveVisualLayout, type ResolvedVisualLayout} from './layout'

export type VisualHostSlots = {
  readonly [K in HostSlotId]?: ReactNode
}

export type VisualMountedRegion = {
  readonly id: string
  readonly key: string
  readonly accept: readonly string[]
  readonly content: VisualRegionPlan['kind'] | 'empty'
  readonly control?: string
  readonly available: boolean
}

export type VisualMountedControl = {
  readonly control: string
  readonly key?: string
  readonly region?: string
  readonly ref?: string
  readonly source: 'layout' | 'widget' | 'safety'
  readonly focus?: string
  readonly params: HostControlParams
  readonly capabilities: readonly LayoutHostCapability[]
  readonly actions: readonly string[]
  readonly available: boolean
  readonly reason?: string
}

export type VisualMountedSlot = {
  readonly slot: string
  readonly region?: string
  readonly key: string
  readonly provided: boolean
}

export type VisualMountedWidget = {
  readonly reference: string
  readonly region?: string
  readonly key: string
  readonly available: boolean
  readonly controls: readonly string[]
}

export type VisualLayoutOrigin = 'selection' | 'builtin-default' | 'builtin-fallback'

export type VisualLayoutMountInfo = {
  readonly layoutRef: string
  readonly surface: string
  readonly preview: boolean
  readonly origin?: VisualLayoutOrigin
  readonly regions: readonly VisualMountedRegion[]
  readonly controls: readonly VisualMountedControl[]
  readonly slots: readonly VisualMountedSlot[]
  readonly widgets: readonly VisualMountedWidget[]
  readonly capabilities: readonly LayoutHostCapability[]
  readonly layoutCapabilities: readonly LayoutHostCapability[]
  readonly actions: readonly string[]
  readonly skippedRegions: readonly string[]
  readonly safety: {
    readonly shown: boolean
    readonly controls: readonly {readonly capability: string; readonly control: string; readonly available: boolean}[]
    readonly seek: boolean
    readonly volume: boolean
  }
}

export type VisualLayoutViewProps = {
  readonly snapshot?: VisualSelectionSnapshot
  readonly layout: VisualLayoutDocument
  readonly layoutRef: string
  readonly surface: string
  readonly params?: Readonly<Record<string, unknown>>
  readonly override?: import('./layout').VisualLayoutOverride
  readonly lyrics?: ReactNode
  readonly slots?: VisualHostSlots
  /** Host-owned presentation hooks for built-in page trees. External plugin
   * layouts never receive these, so their DOM/CSS contract stays unchanged. */
  readonly nodeClasses?: Readonly<Record<string, string>>
  readonly nodeAttributes?: Readonly<Record<string, Readonly<Record<string, string | number | boolean | undefined>>>>
  readonly nodeRefs?: Readonly<Record<string, Ref<HTMLElement | null>>>
  readonly callbacks?: VisualHostCallbacks
  readonly onCustomize?: () => void
  readonly onReset?: () => void
  readonly previewManifestFor?: (entry: VisualEffectiveEntry) => VisualManifestLike | undefined
  readonly preview?: boolean
  readonly previewWidth?: number
  readonly playback?: VisualPlaybackController
  readonly className?: string
  readonly layoutEntry?: VisualEffectiveEntry
  readonly origin?: VisualLayoutOrigin
  readonly chapters?: readonly PlaybackChapter[]
  readonly progressEndControl?: ReactNode
  readonly onMountInfo?: (info: VisualLayoutMountInfo) => void
  /** Read-only projection used by isolated surfaces such as the standalone
   * lyrics window and its editor preview: no playback store, host controls,
   * command dispatch, safety rail or plugin script runtime is mounted. */
  readonly readOnly?: boolean
  readonly readOnlySlots?: VisualReadOnlySlots
  readonly readOnlyWidgets?: readonly VisualReadOnlyWidget[]
  readonly readOnlyDecoration?: ReactNode
  readonly surfaceAttributes?: Readonly<Record<string, string | number | boolean | undefined>>
  readonly onPointerDown?: PointerEventHandler<HTMLDivElement>
}

export type {VisualReadOnlySlotContext, VisualReadOnlySlotRenderer, VisualReadOnlySlots, VisualReadOnlyWidget} from './VisualLayoutViewReadOnly'

type RenderResult = {readonly content: ReactNode; readonly empty: boolean; readonly contentKind?: VisualMountedRegion['content']; readonly control?: string}

type RenderContext = {
  readonly snapshot: VisualSelectionSnapshot
  readonly snapshotProvided: boolean
  readonly surface: string
  readonly params: Readonly<Record<string, unknown>>
  readonly mergedCallbacks: VisualHostCallbacks
  readonly widgetCallbacks: VisualWidgetActionCallbacks
  readonly displayContent: ReactNode
  readonly hostSlots: VisualHostSlots
  readonly nodeClasses?: Readonly<Record<string, string>>
  readonly nodeAttributes?: Readonly<Record<string, Readonly<Record<string, string | number | boolean | undefined>>>>
  readonly nodeRefs?: Readonly<Record<string, Ref<HTMLElement | null>>>
  readonly controls: ReadonlyMap<VisualEffectiveEntry, readonly WidgetControl[]>
  readonly capabilities: Set<LayoutHostCapability>
  readonly regions: VisualMountedRegion[]
  readonly mountedControls: VisualMountedControl[]
  readonly mountedSlots: VisualMountedSlot[]
  readonly widgets: VisualMountedWidget[]
  readonly skippedRegions: string[]
  readonly ancestors: readonly VisualEffectiveEntry[]
  readonly preview: boolean
  readonly authorized: boolean
  readonly guard: () => boolean
  readonly playback: VisualPlaybackController
  readonly chapters?: readonly PlaybackChapter[]
  readonly progressEndControl?: ReactNode
  readonly scopeRegion?: string
  readonly scopeSource: 'layout' | 'widget'
}

const EMPTY_RESULT: RenderResult = {content: null, empty: true, contentKind: 'empty'}
const EMPTY_PARAMS = Object.freeze({})
const EMPTY_INTENTS = Object.freeze({version: 1 as const, regions: Object.freeze({}), devices: Object.freeze({}), global: Object.freeze({})})
const EMPTY_SNAPSHOT: VisualSelectionSnapshot = Object.freeze({
  revision: 0,
  platform: '',
  device: '',
  reducedMotion: false,
  intents: EMPTY_INTENTS,
  entries: Object.freeze([]),
  byTarget: Object.freeze({}),
  conflicts: Object.freeze([])
})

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

function classNames(...values: readonly (string | false | undefined)[]): string {
  return values.filter(Boolean).join(' ')
}

function compareText(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function findLayoutEntry(snapshot: VisualSelectionSnapshot | undefined, layoutRef: string): VisualEffectiveEntry | undefined {
  if (!snapshot) return undefined
  for (const entry of snapshot.entries) {
    if (entry.kind === 'plugin' && entry.category === 'layouts' && entry.reference === layoutRef) return entry
  }
  for (const entry of Object.values(snapshot.byTarget)) {
    if (entry.kind === 'plugin' && entry.category === 'layouts' && entry.reference === layoutRef) return entry
  }
  return undefined
}

function widgetTrustedForMount(entry: VisualEffectiveEntry, context: RenderContext, controls: readonly WidgetControl[] | undefined): boolean {
  if (context.preview || controls?.[0]?.preview) return true
  if (!context.snapshotProvided) return false
  if (!isVisualSelectionCurrent(context.snapshot)) return false
  return visualExtensionForEntry(entry, context.snapshot) !== undefined
}

function registerControl(
  control: unknown,
  context: RenderContext,
  source: RenderContext['scopeSource'] | 'safety',
  nodeKey: string,
  options: {readonly region?: string; readonly ref?: string; readonly params?: unknown; readonly focus?: string} = {}
): {readonly canonical?: HostControlId; readonly availability?: ReturnType<typeof resolveHostControlAvailability>} {
  const spec = getHostControlSpec(control)
  if (!spec) return {}
  const params = normalizeHostControlParams(spec.id, options.params)
  const availability = resolveHostControlAvailability(spec, {
    preview: context.preview,
    state: {current: context.playback.state.current, status: context.playback.state.status, durationSeconds: context.playback.state.durationSeconds},
    callbacks: context.mergedCallbacks,
    authorized: context.authorized,
    params
  })
  if (availability.available) for (const capability of availability.capabilities) context.capabilities.add(capability)
  context.mountedControls.push(
    Object.freeze({
      control: spec.id,
      key: nodeKey,
      ...(options.region ? {region: options.region} : {}),
      ...(options.ref ? {ref: options.ref} : {}),
      source: source === 'safety' ? 'safety' : context.scopeSource,
      ...(availability.focus ? {focus: availability.focus} : {}),
      ...(options.focus ? {focus: options.focus} : {}),
      params,
      capabilities: availability.capabilities,
      actions: availability.actions,
      available: availability.available,
      ...(availability.reason ? {reason: availability.reason} : {})
    })
  )
  return {canonical: spec.id, availability}
}

function controlResult(control: unknown, context: RenderContext, source: RenderContext['scopeSource'] | 'safety', nodeKey: string, options: {readonly region?: string; readonly ref?: string; readonly params?: unknown} = {}): RenderResult {
  const spec = getHostControlSpec(control)
  if (!spec) return EMPTY_RESULT
  registerControl(spec.id, context, source, nodeKey, options)
  return {
    content: <VisualHostControl control={spec.id} callbacks={context.mergedCallbacks} compact params={options.params} guard={context.guard} authorized={context.authorized} chapters={context.chapters} progressEndControl={context.progressEndControl} />,
    empty: false,
    contentKind: 'control',
    control: spec.id
  }
}

function recordWidgetControls(entry: VisualEffectiveEntry, regionId: string, nodeKey: string, controls: readonly WidgetControl[], available: boolean, context: RenderContext) {
  const durationReady = context.playback.state.durationSeconds > 0
  for (const control of controls) {
    const capability = control.capability
    const usable = available && (capability !== 'seek' || durationReady)
    const capabilityAvailable = usable && control.fullRange
    if (capabilityAvailable) context.capabilities.add(capability)
    context.mountedControls.push(
      Object.freeze({
        control: control.action,
        key: `${nodeKey}:${control.action}`,
        region: regionId,
        ref: entry.reference,
        source: 'widget',
        focus: capability === 'volume' ? 'volume-dial' : `${control.action}-dial`,
        params: Object.freeze({}),
        capabilities: capabilityAvailable ? Object.freeze([capability]) : Object.freeze([]),
        actions: usable ? Object.freeze([control.action]) : Object.freeze([]),
        available: usable
      })
    )
  }
}

function widgetContent(entry: VisualEffectiveEntry, regionId: string, nodeKey: string, context: RenderContext): RenderResult {
  if (!entry.document || context.ancestors.includes(entry) || context.ancestors.length >= 12) return EMPTY_RESULT
  const controls = context.controls.get(entry)
  if (!controls) return EMPTY_RESULT
  const available = context.authorized && widgetTrustedForMount(entry, context, controls)
  context.widgets.push(
    Object.freeze({
      reference: entry.reference ?? '',
      region: regionId,
      key: nodeKey,
      available,
      controls: Object.freeze(controls.map(control => control.action))
    })
  )
  if (controls.length) {
    recordWidgetControls(entry, regionId, nodeKey, controls, available, context)
    return {
      content: <VisualWidgetRuntime entry={entry} snapshot={context.snapshot} surface={context.surface} region={regionId} compact controls={controls} params={context.params} callbacks={context.widgetCallbacks} guard={context.guard} />,
      empty: false,
      contentKind: 'widget'
    }
  }
  const widgetRoot = normalizeVisualLayoutTree(entry.document.root, 'widget.root')
  if (!widgetRoot) return EMPTY_RESULT
  const childContext: RenderContext = {
    ...context,
    ancestors: [...context.ancestors, entry],
    authorized: available,
    guard: () => context.guard() && (context.preview || (isVisualSelectionCurrent(context.snapshot) && visualExtensionForEntry(entry, context.snapshot) !== undefined)),
    scopeRegion: regionId,
    scopeSource: 'widget'
  }
  return {
    content: <div className="visual-widget-standard">{renderLayoutTree(widgetRoot, 0, `${nodeKey}/widget`, layoutTreePolicies(childContext))}</div>,
    empty: false,
    contentKind: 'widget'
  }
}

function transportResult(context: RenderContext, nodeKey: string, regionId: string): RenderResult {
  return {
    content: (
      <div className="visual-host-row visual-host-transport">
        {controlResult('previous', context, context.scopeSource, `${nodeKey}:previous`, {region: regionId}).content}
        {controlResult('playPause', context, context.scopeSource, `${nodeKey}:playPause`, {region: regionId}).content}
        {controlResult('next', context, context.scopeSource, `${nodeKey}:next`, {region: regionId}).content}
      </div>
    ),
    empty: false,
    contentKind: 'transport'
  }
}

function slotContent(slot: HostSlotId, context: RenderContext): ReactNode {
  const content = context.hostSlots[slot]
  return slot === 'lyrics' ? context.displayContent : content
}

function slotResult(nodeKey: string, context: RenderContext, regionId: string, slot: HostSlotId = 'lyrics'): RenderResult {
  const provided = context.hostSlots[slot] !== undefined
  context.mountedSlots.push(Object.freeze({slot, region: regionId, key: nodeKey, provided}))
  if (!context.authorized) return EMPTY_RESULT
  return {content: slotContent(slot, context), empty: false, contentKind: 'slot'}
}

function hostSlotResult(spec: HostSlotSpec, nodeKey: string, context: RenderContext, regionId: string): RenderResult {
  // Host slots carry trusted React content. A plugin layout (including a
  // derived built-in layout) only receives them while its own authorization
  // is still valid; revoked or stale plugin layouts cannot mount host actions.
  const raw = context.authorized ? context.hostSlots[spec.id] : undefined
  let singleControl: HostControlId | undefined
  for (const control of spec.controls) {
    const registered = registerControl(control, context, context.scopeSource, `${nodeKey}:${control}`, {region: regionId})
    if (spec.controls.length === 1) singleControl = registered.canonical
  }
  const provided = raw !== null && raw !== undefined
  context.mountedSlots.push(Object.freeze({slot: spec.id, region: regionId, key: nodeKey, provided}))
  if (!provided) return {...EMPTY_RESULT, ...(singleControl ? {control: singleControl} : {})}
  return {
    content: slotContent(spec.id, context),
    empty: false,
    contentKind: 'slot',
    ...(singleControl ? {control: singleControl} : {})
  }
}

function namedSlotRegionResult(plan: VisualRegionPlan, slotSpec: HostSlotSpec | undefined, entry: VisualEffectiveEntry | undefined, id: string, nodeKey: string, context: RenderContext): RenderResult | undefined {
  if (plan.kind !== 'slot') return undefined
  if (context.scopeSource !== 'layout') return EMPTY_RESULT
  // A legal widget binding for the region replaces the host content. It is
  // checked before the named host slot so a widget never gets swallowed by
  // the default lyrics placeholder.
  if (isWidgetEntry(entry)) return widgetContent(entry, id, nodeKey, context)
  if (!context.authorized) return EMPTY_RESULT
  if (slotSpec && context.hostSlots[slotSpec.id] !== undefined) return hostSlotResult(slotSpec, nodeKey, context, id)
  return plan.slot === 'lyrics' ? slotResult(nodeKey, context, id, 'lyrics') : EMPTY_RESULT
}

function replacementRegionResult(entry: VisualEffectiveEntry | undefined, slotSpec: HostSlotSpec | undefined, id: string, nodeKey: string, context: RenderContext): RenderResult | undefined {
  if (isWidgetEntry(entry)) return widgetContent(entry, id, nodeKey, context)
  if (slotSpec && context.scopeSource === 'layout' && context.authorized && context.hostSlots[slotSpec.id] !== undefined) return hostSlotResult(slotSpec, nodeKey, context, id)
  return undefined
}

function regionContent(node: VisualLayoutNode, nodeKey: string, context: RenderContext): RenderResult {
  const id = node.id
  if (!id) return EMPTY_RESULT
  const acceptList = acceptRoles(node.accept)
  const entry = context.snapshot.byTarget[layoutRegionTarget(id)] as VisualEffectiveEntry | undefined
  const entryReference = entry?.reference
  const plan = resolveVisualRegionPlan(id, acceptList, node.requiredAction)
  const slotSpec = resolveHostSlotSpec(id)
  const named = plan ? namedSlotRegionResult(plan, slotSpec, entry, id, nodeKey, context) : undefined
  if (named) return named
  const replacement = replacementRegionResult(entry, slotSpec, id, nodeKey, context)
  if (replacement) return replacement
  const hostControl = hostControlOf(entry)
  if (hostControl) return controlResult(hostControl, context, context.scopeSource, `${nodeKey}:${hostControl}`, {region: id, ref: entryReference, params: node.params})
  if (plan?.kind === 'transport') return transportResult(context, nodeKey, id)
  if (plan?.kind === 'control') return controlResult(plan.control, context, context.scopeSource, `${nodeKey}:${plan.control}`, {region: id, params: node.params})
  if (node.requiredAction) {
    const required = getHostControlSpec(node.requiredAction)
    if (required) return controlResult(required.id, context, context.scopeSource, `${nodeKey}:${required.id}`, {region: id, params: node.params})
  }
  return EMPTY_RESULT
}

function componentContent(node: VisualLayoutNode, nodeKey: string, context: RenderContext): RenderResult {
  if (!node.ref) return EMPTY_RESULT
  if (node.ref.startsWith('host/')) {
    // Only registered host/controls references are public. host/slots/* and
    // any unknown host reference cannot be forged by a plugin document.
    if (!node.ref.startsWith('host/controls/')) return EMPTY_RESULT
    const spec = getHostControlSpec(node.ref)
    if (!spec) return EMPTY_RESULT
    return controlResult(spec.id, context, context.scopeSource, `${nodeKey}:${spec.id}`, {ref: node.ref, params: node.params})
  }
  for (const entry of context.snapshot.entries) {
    if (entry.reference === node.ref && isWidgetEntry(entry)) return widgetContent(entry, node.id ?? node.ref, nodeKey, context)
  }
  return EMPTY_RESULT
}

function renderRegion(node: VisualLayoutNode, nodeKey: string, context: RenderContext) {
  const result = regionContent(node, nodeKey, context)
  if (node.optional && result.empty) {
    if (context.scopeSource === 'layout') context.skippedRegions.push(node.id ?? nodeKey)
    return <Fragment key={nodeKey} />
  }
  if (context.scopeSource === 'layout') {
    context.regions.push(
      Object.freeze({
        id: node.id ?? nodeKey,
        key: nodeKey,
        accept: acceptRoles(node.accept),
        content: result.contentKind ?? 'empty',
        ...(result.control ? {control: result.control} : {}),
        available: !result.empty
      })
    )
  }
  const accept = Array.isArray(node.accept) ? node.accept.join(' ') : node.accept
  const extraClass = node.id ? context.nodeClasses?.[node.id] : undefined
  const attributes = node.id ? context.nodeAttributes?.[node.id] : undefined
  const hostRef = node.id ? (context.nodeRefs?.[node.id] as Ref<HTMLDivElement> | undefined) : undefined
  return (
    <div key={nodeKey} ref={hostRef} className={classNames('visual-layout-node', 'visual-layout-region', node.clip && 'visual-layout-clip', node.safeArea && 'visual-layout-safe', extraClass)} data-region={node.id} data-accept={accept} data-layout-id={node.id} style={nodeStyle(node)} {...attributes}>
      {result.content}
    </div>
  )
}

function renderComponent(node: VisualLayoutNode, nodeKey: string, context: RenderContext) {
  const result = componentContent(node, nodeKey, context)
  if (result.empty) return <Fragment key={nodeKey} />
  const extraClass = node.id ? context.nodeClasses?.[node.id] : undefined
  const attributes = node.id ? context.nodeAttributes?.[node.id] : undefined
  const hostRef = node.id ? (context.nodeRefs?.[node.id] as Ref<HTMLDivElement> | undefined) : undefined
  return (
    <div key={nodeKey} ref={hostRef} className={classNames('visual-layout-node', 'visual-layout-component', node.clip && 'visual-layout-clip', extraClass)} data-ref={node.ref} style={nodeStyle(node)} {...attributes}>
      {result.content}
    </div>
  )
}

function layoutTreePolicies(context: RenderContext): LayoutTreePolicies {
  return {
    container: ({node, key, className, style, children}) => {
      const extraClass = node.id ? context.nodeClasses?.[node.id] : undefined
      const attributes = node.id ? context.nodeAttributes?.[node.id] : undefined
      const hostRef = node.id ? (context.nodeRefs?.[node.id] as Ref<HTMLDivElement> | undefined) : undefined
      return (
        <div key={key} ref={hostRef} className={classNames(className, extraClass)} data-anchor={node.anchor} data-layout-id={node.id} style={style} {...attributes}>
          {children}
        </div>
      )
    },
    region: (node, nodeKey) => renderRegion(node, nodeKey, context),
    component: (node, nodeKey) => renderComponent(node, nodeKey, context)
  }
}

function displayContentFor(displayMode: 'lyrics' | 'cover', lyrics: ReactNode, showCover: boolean, showTitle: boolean): ReactNode {
  if (displayMode === 'cover') return <CompactCoverDisplay showCover={showCover} showTitle={showTitle} />
  if (lyrics !== undefined) return <Fragment>{lyrics}</Fragment>
  return (
    <div className="visual-layout-lyrics-placeholder">
      <strong>歌词舞台</strong>
      <small>播放歌曲后在此显示歌词与舞台效果</small>
    </div>
  )
}

function VisualLayoutViewBody({
  snapshot,
  layout,
  layoutRef,
  surface,
  params = EMPTY_PARAMS,
  override,
  lyrics,
  slots,
  nodeClasses,
  nodeAttributes,
  nodeRefs,
  callbacks = {},
  onCustomize,
  onReset,
  previewManifestFor,
  preview = false,
  previewWidth,
  className,
  layoutEntry,
  origin,
  chapters,
  progressEndControl,
  onMountInfo
}: VisualLayoutViewProps) {
  const playback = useVisualPlayback()
  const localPreview = preview || playback.preview
  const viewportWidth = useViewportWidth()
  const safeArea = useSafeArea()
  const width = previewWidth ?? viewportWidth
  const [displayMode, setDisplayMode] = useState<'lyrics' | 'cover'>('lyrics')
  const selected = useMemo(() => selectLayoutRoot(layout, width), [layout, width])
  const root = useMemo(() => (override && override.layoutRef === layoutRef ? cloneLayoutTree(override.root) : selected), [override, layoutRef, selected])
  const tokens = useMemo(() => visualLayoutTokens(params), [params])
  const effectiveSnapshot = snapshot ?? EMPTY_SNAPSHOT
  const snapshotProvided = snapshot !== undefined
  const pluginLayoutEntry = layoutEntry ?? findLayoutEntry(snapshot, layoutRef)
  const pluginManaged = Boolean(pluginLayoutEntry && pluginLayoutEntry.kind === 'plugin' && pluginLayoutEntry.category === 'layouts')
  const layoutGuard = () => {
    if (localPreview) return true
    if (!pluginManaged || !pluginLayoutEntry) return true
    if (!snapshot) return true
    if (isVisualSelectionCurrent(snapshot)) return visualExtensionForEntry(pluginLayoutEntry, snapshot) !== undefined
    // Host-provided preview manifests remain the explicit fixture path for
    // editor/test previews that are not installed in the visual host.
    return Boolean(previewManifestFor)
  }
  const layoutAuthorized = localPreview || !pluginManaged || layoutGuard()
  const hostSlots = useMemo<VisualHostSlots>(() => ({...(lyrics !== undefined ? {lyrics} : {}), ...slots}), [slots, lyrics])
  const mergedCallbacks: VisualHostCallbacks = useMemo(() => {
    const base = localPreview ? {...callbacks, onBack: undefined, onExpand: undefined, onQueue: undefined, onFavorite: undefined} : callbacks
    return {
      ...base,
      displayMode,
      onDisplayToggle: () => setDisplayMode(mode => (mode === 'lyrics' ? 'cover' : 'lyrics'))
    }
  }, [callbacks, displayMode, localPreview])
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
    for (const entry of effectiveSnapshot.entries) {
      if (!isWidgetEntry(entry)) continue
      const plan = prepareWidgetControls(entry, effectiveSnapshot, surface, params, previewManifestFor?.(entry))
      if (plan) plans.set(entry, plan)
    }
    return plans
  }, [effectiveSnapshot, surface, params, previewManifestFor])
  const coverRole = hasRegionRole(root, 'player.cover', 'artwork')
  const titleRole = hasRegionRole(root, 'player.title', 'title')
  // Hidden regions are intentionally absent. Keep fallback cover/title
  // suppressed for hidden declarations so mirroring the old page cannot bring
  // back a title or cover the layout explicitly hid.
  const coverHidden = !coverRole && hasRegionRole(root, 'player.cover', 'artwork', {includeHidden: true})
  const titleHidden = !titleRole && hasRegionRole(root, 'player.title', 'title', {includeHidden: true})
  const displayContent = displayContentFor(displayMode, hostSlots.lyrics, !coverRole && !coverHidden, !titleRole && !titleHidden)
  const context: RenderContext = {
    snapshot: effectiveSnapshot,
    snapshotProvided,
    surface,
    params,
    mergedCallbacks,
    widgetCallbacks,
    displayContent,
    hostSlots,
    ...(nodeClasses ? {nodeClasses} : {}),
    ...(nodeAttributes ? {nodeAttributes} : {}),
    ...(nodeRefs ? {nodeRefs} : {}),
    controls,
    capabilities: new Set(),
    regions: [],
    mountedControls: [],
    mountedSlots: [],
    widgets: [],
    skippedRegions: [],
    ancestors: [],
    preview: localPreview,
    authorized: layoutAuthorized,
    guard: layoutGuard,
    playback,
    ...(chapters ? {chapters} : {}),
    ...(progressEndControl !== undefined ? {progressEndControl} : {}),
    scopeSource: 'layout'
  }
  // Build the tree and its safety rail in one pass. A declaration alone cannot
  // suppress a fallback when a widget is unavailable, unauthorized or a
  // callback/permission is missing.
  // The root key stays stable across layout replacement so host slots (video,
  // lyrics scroller, clocks) keep their React identity when only the layout
  // document changes.
  const content = renderLayoutTree(root, 0, 'root', layoutTreePolicies(context))
  const layoutCapabilities = [...context.capabilities].sort(compareText)
  const safetyStatusState = safetyStatus(context.capabilities)
  const mountedMainControls = new Set(context.mountedControls.filter(item => item.source !== 'safety').map(item => item.control))
  const missingSafetyControls = safetyStatusState.missingControls.filter(item => !mountedMainControls.has(item.control))
  const missingSafetySeek = safetyStatusState.missingSeek && !mountedMainControls.has('seek')
  const missingSafetyVolume = safetyStatusState.missingVolume && !mountedMainControls.has('volume')
  const showSafetyControls = missingSafetyControls.length > 0 || missingSafetySeek || missingSafetyVolume
  const safetyContent = showSafetyControls ? (
    <div className="visual-layout-safety-controls" role="toolbar" aria-label="安全播放控制">
      {missingSafetyControls.map(item => (
        <Fragment key={item.capability}>{controlResult(item.control, context, 'safety', `safety:${item.capability}`, {region: 'safety'}).content}</Fragment>
      ))}
      {missingSafetySeek && controlResult('seek', context, 'safety', 'safety:seek', {region: 'safety'}).content}
      {missingSafetyVolume && controlResult('volume', context, 'safety', 'safety:volume', {region: 'safety'}).content}
    </div>
  ) : null
  const mountInfo: VisualLayoutMountInfo = {
    layoutRef,
    surface,
    preview: localPreview,
    ...(origin ? {origin} : {}),
    regions: context.regions,
    controls: context.mountedControls,
    slots: context.mountedSlots,
    widgets: context.widgets,
    capabilities: [...context.capabilities].sort(compareText),
    layoutCapabilities,
    actions: [...new Set(context.mountedControls.flatMap(item => (item.available ? item.actions : [])))].sort(compareText),
    skippedRegions: context.skippedRegions,
    safety: {
      shown: Boolean(safetyContent),
      controls: context.mountedControls.filter(item => item.source === 'safety').map(item => ({capability: item.capabilities[0] ?? item.control, control: item.control, available: item.available})),
      seek: context.mountedControls.some(item => item.source === 'safety' && item.control === 'seek'),
      volume: context.mountedControls.some(item => item.source === 'safety' && item.control === 'volume')
    }
  }
  const mountInfoKey = JSON.stringify(mountInfo)
  useEffect(() => {
    onMountInfo?.(mountInfo)
    // The serialized snapshot is the stable identity for mount callbacks; the
    // object itself is rebuilt on every render together with the tree.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mountInfo is represented by mountInfoKey
  }, [onMountInfo, mountInfoKey])
  const surfaceStyle = {
    ...tokens,
    '--layout-safe-top': `${safeArea.top}px`,
    '--layout-safe-right': `${safeArea.right}px`,
    '--layout-safe-bottom': `${safeArea.bottom}px`,
    '--layout-safe-left': `${safeArea.left}px`
  } as CSSProperties
  const surfaceClass = classNames('visual-layout-surface', `visual-layout-surface-${surface}`, className)
  return (
    <div className={surfaceClass} data-visual-layout={layout.surface} data-layout-preview={localPreview || undefined} style={surfaceStyle}>
      {content}
      <div className="visual-layout-safety" role="group" aria-label="播放页安全控条">
        {safetyContent}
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
  if (props.readOnly) {
    const localPreview = Boolean(props.preview || props.playback?.preview)
    const pluginLayoutEntry = props.layoutEntry ?? findLayoutEntry(props.snapshot, props.layoutRef)
    const pluginManaged = Boolean(pluginLayoutEntry && pluginLayoutEntry.kind === 'plugin' && pluginLayoutEntry.category === 'layouts')
    let authorized = true
    if (!localPreview && pluginManaged && pluginLayoutEntry && props.snapshot) {
      authorized = isVisualSelectionCurrent(props.snapshot) ? visualExtensionForEntry(pluginLayoutEntry, props.snapshot) !== undefined : Boolean(props.previewManifestFor)
    }
    return (
      <VisualLayoutViewReadOnly
        layout={props.layout}
        layoutRef={props.layoutRef}
        surface={props.surface}
        params={props.params}
        override={props.override}
        preview={localPreview}
        previewWidth={props.previewWidth}
        className={props.className}
        readOnlySlots={props.readOnlySlots}
        readOnlyWidgets={props.readOnlyWidgets}
        readOnlyDecoration={props.readOnlyDecoration}
        surfaceAttributes={props.surfaceAttributes}
        onPointerDown={props.onPointerDown}
        authorized={authorized}
      />
    )
  }
  if (props.preview) {
    if (props.playback?.preview) {
      return (
        <VisualPlaybackProvider playback={props.playback}>
          <VisualLayoutViewBody {...props} />
        </VisualPlaybackProvider>
      )
    }
    return <LocalPreviewVisualLayoutView {...props} />
  }
  if (props.playback) {
    return (
      <VisualPlaybackProvider playback={props.playback}>
        <VisualLayoutViewBody {...props} />
      </VisualPlaybackProvider>
    )
  }
  return <LiveVisualLayoutView {...props} />
}

export type VisualSurfaceLayoutProps = Omit<VisualLayoutViewProps, 'snapshot' | 'layout' | 'layoutRef' | 'surface' | 'params' | 'override' | 'layoutEntry' | 'origin'> & {
  readonly surface: string
  readonly snapshot?: VisualSelectionSnapshot
  readonly composition?: VisualComposition
  readonly targets?: readonly string[]
}

/** Resolve any layout surface through the R40 candidate/built-in rules and
 * render it with the same VisualLayoutView, including snapshot-free cold starts. */
export function VisualSurfaceLayout({surface, snapshot, composition, targets, ...rest}: VisualSurfaceLayoutProps) {
  const resolved = useMemo(() => (targets ? resolveVisualSurfaceLayout(snapshot, composition, targets, surface) : resolveVisualSurfaceLayout(snapshot, composition, surface)), [snapshot, composition, targets, surface])
  if (!resolved) return null
  return <VisualLayoutView {...rest} snapshot={resolved.snapshot} layout={resolved.layout} layoutRef={resolved.layoutRef} surface={resolved.surface} params={resolved.params} override={resolved.override} layoutEntry={resolved.entry} origin={resolved.origin} />
}
