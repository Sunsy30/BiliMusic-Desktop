import {presentationBackdrop} from './layoutPartRules'
import {LayoutPresentationBoundary} from './LayoutPresentationBoundary'
import {useNestedPresentationIsolation} from './presentationBoundaryContext'
import {LayoutNavigator, NavigationSlot, NavigationInput} from './LayoutNavigator'
import {Component, Fragment, isValidElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEventHandler, type ReactNode, type Ref} from 'react'
import {Artwork} from '../../shared/Artwork'
import {RotateCcw, SlidersHorizontal} from '../../shared/icons'
import {VisualHostControl, type VisualHostCallbacks} from '../player/VisualHostControl'
import {VisualWidgetRuntime} from './VisualWidgetRuntime'
import {prepareWidgetControls, type WidgetControl, type VisualWidgetActionCallbacks} from './widgetRuntime'
import type {VisualManifestLike} from './compiler'
import {type LayoutHostCapability, type VisualLayoutDocument, type VisualLayoutNode, cloneLayoutTree, getVisualBuiltinLayout, layoutRegionTarget, normalizeVisualLayoutTree, parseVisualBuiltinLayoutReference, resolveVisualBuiltinLayout, selectLayoutRoot, visualLayoutExplicitPalette, visualLayoutTokens} from './layout'
import {walkLayoutTree, acceptRoles, hasRegionRole, hasDedicatedCoverAndLyrics, explicitRegionChoice, hostControlOf, isWidgetEntry, layoutHasLyricsToggle, nodeStyle, requiredCapabilitiesForLayout, safetyStatus} from './layoutViewHelpers'
import {renderLayoutTree, type LayoutTreePolicies} from './layoutViewTree'
import {getHostControlSpec, normalizeHostControlParams, resolveHostControlAvailability, resolveHostSlotSpec, resolveVisualRegionPlan, type HostControlId, type HostControlParams, type HostSlotId, type HostSlotSpec, type VisualRegionPlan} from './controlRegistry'
import {useSafeArea, useViewportWidth} from './layoutViewHooks'
import {VisualPlaybackProvider} from './VisualPlaybackProvider'
import {useLiveVisualPlayback, usePreviewVisualPlayback, useVisualPlayback, useVisualPlaybackSelector, type VisualPlaybackController} from './visualPlayback'
import {VisualLayoutViewReadOnly, type VisualReadOnlySlots, type VisualReadOnlyWidget} from './VisualLayoutViewReadOnly'
import {getVisualSelection, isVisualSelectionCurrent, restoreVisualBuiltinPreference} from './host'
import type {VisualComposition} from './composition'
import {emptyVisualComposition} from './compositionModel'
import {applyVisualOptionRegionsToLayout, resolveVisualEffectiveAppearance, visualActiveCompositionRef, visualResolvedInstanceParams, visualStyleOverridesForLayout, type VisualEffectiveAppearance} from './optionBindings'
import {visualExtensionForEntry} from '../motion/visualBridge'
import {resolveVisualSurfaceLayout} from './layoutSurface'
import {findVisualComponentEntry, type VisualEffectiveEntry, type VisualSelectionSnapshot} from './rules'
import type {PlaybackChapter} from '../../domain/playbackChapters'
import {auditLayoutMounts, layoutMountCheckSignature, layoutSurfaceInert, type LayoutMountAudit, type LayoutMountCheck} from './layoutMountAudit'
import {observeLayoutMounts} from './layoutMountObserver'
import {previewRegionSelectionProps, useVisualPreviewContext} from './visualPreviewContext'
import {deriveHostButtonCapabilities, getButtonBindingSurfaceSupport, resolveButtonBindings, type ButtonCapabilitySnapshot, type ResolvedButtonBindings, type ResolvedButtonPosition} from './buttonBindings'
import {VISUAL_BUTTON_BINDING_WILDCARD_REF, buttonActionHostControlId, makeRegionPositionId, normalizeButtonBindingCompositionRef, normalizeButtonBindingLayoutRef, normalizeButtonBindingSurface, type ButtonActionId, type VisualButtonBindingScopes} from './buttonBindingsModel'
import {hasVisualLayoutAdjustmentLayers, visualAdjustmentScopeChain, type VisualAdjustmentContext} from './layoutAdjustments'
import {resolveVisualDeviceContext} from './device'
import {VisualButtonBoundAction, VisualButtonEmptySlot, VisualButtonPreviewSlot} from './buttonControlRender'
import {hasExplicitVisualLayoutTokens, visualSlotForNodeId, visualSurfaceContractAttributes} from './slotContract'

// Compatibility re-export for existing R33 imports; layout.ts and visual/index.ts remain the primary entry points.
// eslint-disable-next-line react-refresh/only-export-components
export {resolveVisualLayout, type ResolvedVisualLayout} from './layout'

export type VisualHostSlots = {
  readonly [K in HostSlotId]?: ReactNode
} & {readonly playbackStatus?: ReactNode; readonly previewTopbarStatus?: ReactNode}

function statusRegion(root: VisualLayoutNode | undefined) {
  if (!root) return undefined
  let target: string | undefined
  let priority = 0
  walkLayoutTree(root, node => {
    if (node.type !== 'region' || !node.id) return
    const slot = resolveHostSlotSpec(node.id)?.id
    const rank = slot === 'top' ? 3 : slot === 'title' ? 2 : slot === 'progress' ? 1 : 0
    if (rank > priority) {
      priority = rank
      target = node.id
    }
  })
  return target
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
  readonly checkKey?: string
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
  readonly requiredCapabilities: readonly LayoutHostCapability[]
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
  readonly appearance?: VisualEffectiveAppearance
  readonly composition?: VisualComposition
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
  /** Restore the trusted built-in layout after a whole-tree failure. */
  readonly onRestoreBuiltin?: () => void
  readonly previewManifestFor?: (entry: VisualEffectiveEntry) => VisualManifestLike | undefined
  readonly preview?: boolean
  readonly previewWidth?: number
  readonly playback?: VisualPlaybackController
  readonly className?: string
  readonly layoutEntry?: VisualEffectiveEntry
  readonly origin?: VisualLayoutOrigin
  /** Host platform layout used by the persistent bar to derive required
   * capabilities from the controls its responsive presentation really shows.
   * It never marks a capability as mounted. */
  readonly hostLayout?: 'mobile' | 'desktop'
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
  /** Preview-only region selection. The real player leaves these unset and
   * keeps its global layout rendering untouched. */
  readonly selectedRegion?: string
  readonly onSelectRegion?: (id: string) => void
  /** Optional editor button-binding preview state. Production playback leaves these unset. */
  readonly selectedButtonPosition?: string
  readonly onSelectButtonPosition?: (positionId: string) => void
  readonly buttonBindingEditing?: boolean
  /** Optional explicit button-binding scope (for example `'global'` when previewing global edits). */
  readonly buttonScope?: 'device' | 'global'
  /** Host-owned resident surface is intentionally covered or hidden (for
   * example the persistent player bar behind an open player surface). It
   * stays mounted for transitions but must not add a safety rail or recovery
   * controls while inactive. */
  readonly inactive?: boolean
  /** Optional region ids whose option-driven hide rules should stay disabled
   * for this render (for example keeping `player.cover` mounted while a video
   * stage is active). Explicit layout adjustments still apply. */
  readonly preserveOptionRegions?: readonly string[]
  /** Internal marker used when the trusted built-in tree is already a recovery
   * fallback for an invalid, unauthorized or render-failed layout. */
  readonly recovery?: 'invalid' | 'unauthorized' | 'render'
}

export type {VisualReadOnlySlotContext, VisualReadOnlySlotRenderer, VisualReadOnlySlots, VisualReadOnlyWidget} from './VisualLayoutViewReadOnly'

type RenderResult = {readonly content: ReactNode; readonly empty: boolean; readonly contentKind?: VisualMountedRegion['content']; readonly control?: string}

type RenderContext = {
  readonly snapshot: VisualSelectionSnapshot
  readonly snapshotProvided: boolean
  readonly surface: string
  readonly layoutRef: string
  readonly layoutTarget: string
  readonly params: Readonly<Record<string, unknown>>
  readonly appearance?: VisualEffectiveAppearance
  readonly mergedCallbacks: VisualHostCallbacks
  readonly widgetCallbacks: VisualWidgetActionCallbacks
  readonly displayContent: ReactNode
  readonly hostSlots: VisualHostSlots
  readonly nodeClasses?: Readonly<Record<string, string>>
  readonly nodeAttributes?: Readonly<Record<string, Readonly<Record<string, string | number | boolean | undefined>>>>
  readonly nodeRefs?: Readonly<Record<string, Ref<HTMLElement | null>>>
  readonly widgetControlsFor: (entry: VisualEffectiveEntry, path: string) => readonly WidgetControl[] | undefined
  readonly capabilities: Set<LayoutHostCapability>
  readonly checks: LayoutMountCheck[]
  readonly mountSequence: {value: number}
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
  readonly statusRegion?: string
  readonly skipImplicitVolumeRegion: boolean
  readonly scopeRegion?: string
  readonly scopeSource: 'layout' | 'widget'
  readonly selectedRegion?: string
  readonly onSelectRegion?: (id: string) => void
  readonly buttonBindings?: ResolvedButtonBindings
  readonly buttonEditing: boolean
  readonly selectedButtonPosition?: string
  readonly onSelectButtonPosition?: (positionId: string) => void
  readonly menuFavoriteCheckKeys: Set<string>
}

const EMPTY_RESULT: RenderResult = {content: null, empty: true, contentKind: 'empty'}
const EMPTY_PARAMS = Object.freeze({})
const EMPTY_COMPOSITION = emptyVisualComposition()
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
      {showCover && (
        <span className="visual-cover-display-art" data-theme-part="cover-frame">
          <Artwork src={current?.coverUrl} variant="progressive" />
        </span>
      )}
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

function mountCheckSource(source: RenderContext['scopeSource'] | 'safety', scopeSource: RenderContext['scopeSource']): LayoutMountCheck['source'] {
  if (source === 'safety') return 'safety'
  if (scopeSource === 'widget') return 'widget'
  return 'layout'
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- Host control registration binds typed params, availability, mount checks and audit metadata in one place.
function registerControl(
  control: unknown,
  context: RenderContext,
  source: RenderContext['scopeSource'] | 'safety',
  nodeKey: string,
  options: {
    readonly region?: string
    readonly ref?: string
    readonly params?: unknown
    readonly focus?: string
    readonly key?: string
    readonly mountId?: string
    readonly slot?: HostSlotId
    readonly expectedControls?: readonly HostControlId[]
    readonly expectedIndex?: number
    readonly binding?: string
    readonly kind?: LayoutMountCheck['kind']
    readonly capabilityActive?: boolean
    readonly interactive?: boolean
    readonly authorize?: () => boolean
  } = {}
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
  const kind = options.kind ?? 'control'
  const key = options.key ?? options.mountId ?? `${nodeKey}:${spec.id}:${++context.mountSequence.value}`
  const capabilityActive = options.capabilityActive ?? availability.available
  if (spec.capability || options.slot) {
    context.checks.push({
      key,
      control: spec.id,
      ...(spec.capability ? {capability: spec.capability} : {}),
      actions: availability.actions,
      source: mountCheckSource(source, context.scopeSource),
      ...(options.region ? {region: options.region} : {}),
      ...(options.ref ? {ref: options.ref} : {}),
      ...(availability.focus ? {focus: availability.focus} : {}),
      ...(options.focus ? {focus: options.focus} : {}),
      params,
      nodeKey,
      kind,
      ...(options.mountId ? {mountId: options.mountId} : {}),
      ...(options.slot ? {slot: options.slot} : {}),
      ...(options.expectedControls ? {expectedControls: options.expectedControls} : {}),
      ...(options.expectedIndex !== undefined ? {expectedIndex: options.expectedIndex} : {}),
      ...(options.binding ? {binding: options.binding} : {}),
      interactive: options.interactive ?? spec.interactive,
      capabilityActive,
      declaredAvailable: availability.available,
      ...(availability.reason ? {declaredReason: availability.reason} : {}),
      authorize: options.authorize ?? context.guard
    })
  }
  context.mountedControls.push(
    Object.freeze({
      control: spec.id,
      key: nodeKey,
      checkKey: key,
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
  const mountId = `${nodeKey}:${spec.id}:${++context.mountSequence.value}`
  registerControl(spec.id, context, source, nodeKey, {...options, mountId, key: mountId, kind: 'control'})
  return {
    content: (
      <VisualHostControl
        control={spec.id}
        callbacks={context.mergedCallbacks}
        compact
        params={options.params}
        guard={context.guard}
        authorized={context.authorized}
        chapters={context.chapters}
        progressEndControl={context.progressEndControl}
        statusPrefix={source === 'layout' && context.statusRegion && options.region === context.statusRegion ? context.hostSlots.playbackStatus : undefined}
        mountId={mountId}
      />
    ),
    empty: false,
    contentKind: 'control',
    control: spec.id
  }
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- One widget exposes only its verified full-range ratio controls.
function recordWidgetControls(entry: VisualEffectiveEntry, regionId: string, nodeKey: string, controls: readonly WidgetControl[], available: boolean, context: RenderContext) {
  const durationReady = context.playback.state.durationSeconds > 0
  for (const control of controls) {
    const capability = control.capability
    const usable = available && (capability !== 'seek' || durationReady)
    const capabilityAvailable = usable && control.fullRange
    if (capabilityAvailable) context.capabilities.add(capability)
    const key = `${nodeKey}:widget:${control.action}:${regionId}`
    const controlId: HostControlId = capability === 'volume' ? 'volume' : 'seek'
    context.checks.push({
      key,
      control: controlId,
      capability,
      actions: usable ? [control.action] : [],
      source: 'widget',
      region: regionId,
      ref: entry.reference,
      focus: capability === 'volume' ? 'volume-dial' : `${control.action}-dial`,
      params: Object.freeze({}),
      nodeKey,
      kind: 'widget',
      expectedControls: [controlId],
      expectedIndex: 0,
      binding: control.action,
      interactive: true,
      capabilityActive: capabilityAvailable,
      declaredAvailable: usable,
      ...(available ? {} : {declaredReason: 'unauthorized_or_missing'}),
      authorize: () => context.guard() && widgetTrustedForMount(entry, context, controls)
    })
    context.mountedControls.push(
      Object.freeze({
        control: control.action,
        key: `${nodeKey}:${control.action}`,
        checkKey: key,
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

function widgetContent(entry: VisualEffectiveEntry, regionId: string, nodeKey: string, context: RenderContext, path: string): RenderResult {
  if (!entry.document || context.ancestors.includes(entry) || context.ancestors.length >= 12) return EMPTY_RESULT
  const controls = context.widgetControlsFor(entry, path)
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
  const instanceParams = visualResolvedInstanceParams(context.appearance, {target: context.layoutTarget, instancePath: path, contributionRef: entry.reference ?? '', category: 'widgets'})
  if (controls.length) {
    recordWidgetControls(entry, regionId, nodeKey, controls, available, context)
    if (!available) return EMPTY_RESULT
    return {
      content: <VisualWidgetRuntime entry={entry} snapshot={context.snapshot} surface={context.surface} region={regionId} compact controls={controls} params={instanceParams ?? context.params} callbacks={context.widgetCallbacks} guard={context.guard} />,
      empty: false,
      contentKind: 'widget'
    }
  }
  if (!available) return EMPTY_RESULT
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

function registerBoundMoreControl(position: ResolvedButtonPosition, context: RenderContext, nodeKey: string, mountId: string, includeFavorite: boolean) {
  const authorized = context.authorized
  const available = authorized && (context.preview || typeof context.mergedCallbacks.renderPageMenu === 'function')
  context.checks.push({
    key: mountId,
    control: 'back',
    actions: [],
    source: mountCheckSource(context.scopeSource, context.scopeSource),
    region: position.regionId,
    focus: 'visual:more',
    params: Object.freeze({}),
    nodeKey,
    kind: 'control',
    mountId,
    expectedBinding: 'more',
    interactive: !context.preview,
    capabilityActive: false,
    declaredAvailable: available,
    ...(available ? {} : {declaredReason: authorized ? 'missing_callback' : 'unauthorized'}),
    authorize: context.guard
  })
  if (includeFavorite) context.menuFavoriteCheckKeys.add(mountId)
  context.mountedControls.push(
    Object.freeze({
      control: 'more',
      key: nodeKey,
      checkKey: mountId,
      region: position.regionId,
      source: context.scopeSource,
      focus: 'visual:more',
      params: Object.freeze({}),
      capabilities: Object.freeze([]),
      actions: Object.freeze(available ? ['host.openMenu'] : []),
      available,
      ...(available ? {} : {reason: authorized ? 'missing_callback' : 'unauthorized'})
    })
  )
}

function renderBoundPositionContent(position: ResolvedButtonPosition, context: RenderContext, nodeKey: string, options: {readonly region?: string; readonly params?: unknown} = {}): RenderResult {
  if (position.spaceCollapsed) return EMPTY_RESULT
  const selected = context.selectedButtonPosition === position.id
  if (position.effectiveAction === null) {
    if (context.buttonEditing && (position.pendingEmpty || position.kind !== 'empty-slot')) {
      return {
        content: <VisualButtonEmptySlot position={position} selected={selected} onSelect={context.onSelectButtonPosition} />,
        empty: false,
        contentKind: 'control'
      }
    }
    if (position.kind !== 'empty-slot' && position.symmetric) {
      return {content: <span className="visual-button-spacer" aria-hidden="true" />, empty: false, contentKind: 'control'}
    }
    return EMPTY_RESULT
  }
  const action = position.effectiveAction
  const mountId = `${nodeKey}:btn:${action}:${++context.mountSequence.value}`
  const includeFavoriteInMenu = action === 'more' && Boolean(context.buttonBindings?.menuReachableActions.includes('favorite'))
  let controlName: string = action
  if (action === 'more') {
    registerBoundMoreControl(position, context, nodeKey, mountId, includeFavoriteInMenu)
  } else {
    const hostControlId = buttonActionHostControlId(action)
    if (hostControlId) {
      registerControl(hostControlId, context, context.scopeSource, nodeKey, {
        ...options,
        mountId,
        key: mountId,
        kind: 'control',
        interactive: !context.buttonEditing
      })
      controlName = hostControlId
    }
  }
  const inner = (
    <VisualButtonBoundAction
      action={action}
      position={position}
      callbacks={context.mergedCallbacks}
      compact
      mountId={mountId}
      guard={context.guard}
      authorized={context.authorized}
      preview={context.preview}
      inertPreview={context.buttonEditing}
      includeFavoriteInMenu={includeFavoriteInMenu}
      selected={selected}
      params={options.params}
    />
  )
  const content =
    context.buttonEditing && context.onSelectButtonPosition ? (
      <VisualButtonPreviewSlot position={position} selected={selected} onSelect={context.onSelectButtonPosition}>
        {inner}
      </VisualButtonPreviewSlot>
    ) : (
      inner
    )
  return {content, empty: false, contentKind: 'control', control: controlName}
}

function boundTransportResult(context: RenderContext, nodeKey: string, regionId: string): RenderResult | undefined {
  const bindings = context.buttonBindings
  if (context.scopeSource !== 'layout' || !bindings?.editable) return undefined
  // The built-in page provides three sibling controls. Other supplied slots
  // (e.g. TV controls with their own focus handling) own their entire subtree.
  const dock = context.nodeClasses?.['player.dock_controls'] === 'dock-controls'
  if (context.hostSlots.transport !== undefined && !dock) return undefined
  const positions = bindings.positionsByRegion.get(regionId)
  if (positions?.some(position => position.kind === 'composite-item' && (context.buttonEditing || position.swapped))) {
    const renderSub = (sub: 'previous' | 'playPause' | 'next') => {
      const pos = bindings.positionById.get(makeRegionPositionId(regionId, sub))
      if (!pos) return controlResult(sub, context, context.scopeSource, `${nodeKey}:${sub}`, {region: regionId}).content
      return renderBoundPositionContent(pos, context, `${nodeKey}:${sub}`, {region: regionId}).content
    }
    const controls = (
      <>
        {renderSub('previous')}
        {renderSub('playPause')}
        {renderSub('next')}
      </>
    )
    const content = dock ? controls : <div className="visual-host-row visual-host-transport">{controls}</div>
    return {content, empty: false, contentKind: 'transport'}
  }
  return undefined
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
  const provided = raw !== null && raw !== undefined
  context.mountedSlots.push(Object.freeze({slot: spec.id, region: regionId, key: nodeKey, provided}))
  if (!provided) {
    return spec.id === 'lyrics' && context.authorized ? {content: slotContent('lyrics', context), empty: false, contentKind: 'slot'} : EMPTY_RESULT
  }
  let singleControl: HostControlId | undefined
  for (const [index, control] of spec.controls.entries()) {
    const registered = registerControl(control, context, context.scopeSource, nodeKey, {
      region: regionId,
      key: `${nodeKey}:slot:${spec.id}:${control}`,
      slot: spec.id,
      kind: 'slot',
      expectedControls: spec.controls,
      expectedIndex: index,
      interactive: getHostControlSpec(control)?.interactive ?? true
    })
    if (spec.controls.length === 1) singleControl = registered.canonical
  }
  return {
    content: slotContent(spec.id, context),
    empty: false,
    contentKind: 'slot',
    ...(singleControl ? {control: singleControl} : {})
  }
}

function widgetRegionResult(entry: VisualEffectiveEntry | undefined, id: string, nodeKey: string, context: RenderContext, path: string): RenderResult | undefined {
  if (!isWidgetEntry(entry)) return undefined
  const controls = context.widgetControlsFor(entry, path)
  if (controls && context.authorized && widgetTrustedForMount(entry, context, controls)) return widgetContent(entry, id, nodeKey, context, path)
  if (controls) context.widgets.push(Object.freeze({reference: entry.reference ?? '', region: id, key: nodeKey, available: false, controls: Object.freeze(controls.map(control => control.action))}))
  return undefined
}

function regionControlResult(node: VisualLayoutNode, plan: VisualRegionPlan | undefined, id: string, nodeKey: string, context: RenderContext): RenderResult {
  if (plan?.kind === 'transport') return transportResult(context, nodeKey, id)
  if (plan?.kind === 'control') return controlResult(plan.control, context, context.scopeSource, `${nodeKey}:${plan.control}`, {region: id, params: node.params})
  if (plan?.kind === 'slot' && plan.slot === 'lyrics') return context.authorized ? slotResult(nodeKey, context, id, 'lyrics') : EMPTY_RESULT
  if (node.requiredAction) {
    const required = getHostControlSpec(node.requiredAction)
    if (required) return controlResult(required.id, context, context.scopeSource, `${nodeKey}:${required.id}`, {region: id, params: node.params})
  }
  return EMPTY_RESULT
}

function defaultSlotRegionResult(plan: Extract<VisualRegionPlan, {readonly kind: 'slot'}>, slotSpec: HostSlotSpec | undefined, id: string, nodeKey: string, context: RenderContext): RenderResult {
  if (!context.authorized) return EMPTY_RESULT
  if (slotSpec && context.hostSlots[slotSpec.id] !== undefined) return hostSlotResult(slotSpec, nodeKey, context, id)
  return plan.slot === 'lyrics' ? slotResult(nodeKey, context, id, 'lyrics') : EMPTY_RESULT
}

function replacementSlotResult(plan: VisualRegionPlan | undefined, slotSpec: HostSlotSpec | undefined, id: string, nodeKey: string, context: RenderContext): RenderResult | undefined {
  if (plan?.kind === 'transport' && context.hostSlots.transport !== null) {
    const bound = boundTransportResult(context, nodeKey, id)
    if (bound) return bound
  }
  if (slotSpec && context.scopeSource === 'layout' && context.authorized && context.hostSlots[slotSpec.id] !== undefined) return hostSlotResult(slotSpec, nodeKey, context, id)
  return undefined
}

function boundMenuTriggerResult(id: string, node: VisualLayoutNode, nodeKey: string, context: RenderContext): RenderResult | undefined {
  const bindings = context.buttonBindings
  if (!bindings || context.scopeSource !== 'layout') return undefined
  if (id !== 'player.actions' && id !== 'lyrics.actions') return undefined
  const menuPos = bindings.positionById.get(makeRegionPositionId(id, 'menuTrigger'))
  if (!menuPos) return undefined
  const needsFavoriteInMenu = bindings.menuReachableActions.includes('favorite')
  if (!menuPos.swapped && !context.buttonEditing && !needsFavoriteInMenu) return undefined
  const menuResult = renderBoundPositionContent(menuPos, context, `${nodeKey}:menu`, {region: id, params: node.params})
  const previewStatus = context.preview && isBuiltinTopbarActions(id, context) && context.hostSlots.previewTopbarStatus
  const wrapped = previewStatus ? (
    <>
      {previewStatus}
      {menuResult.content}
    </>
  ) : (
    (context.mergedCallbacks.renderActions?.(menuResult.content) ?? menuResult.content)
  )
  return {content: wrapped, empty: false, contentKind: 'slot', ...(menuResult.control ? {control: menuResult.control} : {})}
}

function boundSingleControlResult(plan: VisualRegionPlan | undefined, id: string, node: VisualLayoutNode, nodeKey: string, context: RenderContext): RenderResult | undefined {
  const bindings = context.buttonBindings
  if (!bindings || context.scopeSource !== 'layout' || plan?.kind !== 'control') return undefined
  const singlePos = bindings.positionById.get(makeRegionPositionId(id))
  if (!singlePos || singlePos.kind !== 'single') return undefined
  if (!singlePos.swapped && !context.buttonEditing) return undefined
  return renderBoundPositionContent(singlePos, context, nodeKey, {region: id, params: node.params})
}

function regionContent(node: VisualLayoutNode, nodeKey: string, context: RenderContext, path: string): RenderResult {
  const id = node.id
  if (!id) return EMPTY_RESULT
  const acceptList = acceptRoles(node.accept)
  const entry = context.snapshot.byTarget[layoutRegionTarget(id)] as VisualEffectiveEntry | undefined
  const entryReference = entry?.reference
  const plan = resolveVisualRegionPlan(id, acceptList, node.requiredAction)
  const slotSpec = resolveHostSlotSpec(id)
  if (plan?.kind === 'slot' && context.scopeSource !== 'layout') return EMPTY_RESULT
  const boundMenu = boundMenuTriggerResult(id, node, nodeKey, context)
  if (boundMenu) return boundMenu
  const boundSingle = boundSingleControlResult(plan, id, node, nodeKey, context)
  if (boundSingle) return boundSingle
  const widget = widgetRegionResult(entry, id, nodeKey, context, path)
  if (widget) return widget
  if (plan?.kind === 'slot' && !context.authorized) return EMPTY_RESULT
  const choice = explicitRegionChoice(entry)
  if (choice === 'off' && !node.requiredAction) return EMPTY_RESULT
  const hostControl = hostControlOf(entry)
  if (choice === 'host' && hostControl) return controlResult(hostControl, context, context.scopeSource, `${nodeKey}:${hostControl}`, {region: id, ref: entryReference, params: node.params})
  if (plan?.kind === 'slot') return defaultSlotRegionResult(plan, slotSpec, id, nodeKey, context)
  const replacementSlot = replacementSlotResult(plan, slotSpec, id, nodeKey, context)
  if (replacementSlot) return replacementSlot
  if (hostControl) return controlResult(hostControl, context, context.scopeSource, `${nodeKey}:${hostControl}`, {region: id, ref: entryReference, params: node.params})
  return regionControlResult(node, plan, id, nodeKey, context)
}

function componentContent(node: VisualLayoutNode, nodeKey: string, context: RenderContext, path: string): RenderResult {
  if (!node.ref) return EMPTY_RESULT
  if (node.ref.startsWith('host/')) {
    // Only registered host/controls references are public. host/slots/* and
    // any unknown host reference cannot be forged by a plugin document.
    if (!node.ref.startsWith('host/controls/')) return EMPTY_RESULT
    const spec = getHostControlSpec(node.ref)
    if (!spec) return EMPTY_RESULT
    return controlResult(spec.id, context, context.scopeSource, `${nodeKey}:${spec.id}`, {ref: node.ref, params: node.params})
  }
  const entry = findVisualComponentEntry(context.snapshot, node.ref)
  if (entry && isWidgetEntry(entry)) return widgetContent(entry, node.id ?? node.ref, nodeKey, context, path)
  return EMPTY_RESULT
}

class LayoutRegionBoundary extends Component<{readonly resetKey: string; readonly children?: ReactNode}, {failed: boolean}> {
  state = {failed: false}

  static getDerivedStateFromError() {
    return {failed: true}
  }

  componentDidUpdate(previous: {readonly resetKey: string}) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({failed: false})
  }

  render() {
    if (this.state.failed) return <div className="visual-layout-region-fallback" data-layout-fallback="region" role="status" aria-label="区域暂不可用" />
    return <>{this.props.children}</>
  }
}

function adjacentExtensionSlots(nodeId: string | undefined, context: RenderContext): readonly ResolvedButtonPosition[] {
  if (context.scopeSource !== 'layout' || !nodeId || !context.buttonBindings) return []
  const positions = context.buttonBindings.positionsByRegion.get(nodeId) ?? []
  return positions.filter(pos => pos.kind === 'empty-slot' && !pos.spaceCollapsed && (pos.effectiveAction !== null || (context.buttonEditing && pos.pendingEmpty)))
}

function recordRenderedRegion(node: VisualLayoutNode, nodeKey: string, result: RenderResult, context: RenderContext) {
  if (context.scopeSource !== 'layout') return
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

function renderButtonExtensionSlot(pos: ResolvedButtonPosition, nodeKey: string, nodeId: string | undefined, context: RenderContext) {
  const extKey = `${nodeKey}:ext:${pos.id}`
  const extResult = renderBoundPositionContent(pos, context, extKey, {region: nodeId})
  if (extResult.empty) return null
  return (
    <div key={extKey} className={classNames('visual-layout-node', 'visual-layout-region', 'visual-button-extension-region', pos.effectiveAction === null && 'visual-button-extension-empty')} data-region={pos.id} data-visual-slot="button.extension" data-button-extension="true" data-mount-key={extKey}>
      {extResult.content}
    </div>
  )
}

function shouldSkipImplicitVolumeRegion(node: VisualLayoutNode, context: RenderContext): boolean {
  return context.scopeSource === 'layout' && Boolean(context.skipImplicitVolumeRegion) && node.id === 'player.volume' && !node.requiredAction
}

function maybeRecordRegion(node: VisualLayoutNode, nodeKey: string, result: RenderResult, skipRegion: boolean, context: RenderContext) {
  if (skipRegion) {
    if (context.scopeSource === 'layout') context.skippedRegions.push(node.id ?? nodeKey)
    return
  }
  recordRenderedRegion(node, nodeKey, result, context)
}

function renderRegionElement(node: VisualLayoutNode, nodeKey: string, result: RenderResult, context: RenderContext) {
  const accept = Array.isArray(node.accept) ? node.accept.join(' ') : node.accept
  const extraClass = node.id ? context.nodeClasses?.[node.id] : undefined
  const attributes = node.id ? context.nodeAttributes?.[node.id] : undefined
  const hostRef = node.id ? (context.nodeRefs?.[node.id] as Ref<HTMLDivElement> | undefined) : undefined
  const resetKey = `${context.layoutRef}:${nodeKey}:${context.snapshot.revision}`
  const {className: selectionClassName, ...selectionProps} = previewRegionSelectionProps(node.id, context.selectedRegion, context.onSelectRegion, context.scopeSource !== 'layout')
  return (
    <div
      key={nodeKey}
      ref={hostRef}
      className={classNames('visual-layout-node', 'visual-layout-region', node.clip && 'visual-layout-clip', node.safeArea && 'visual-layout-safe', selectionClassName, extraClass)}
      data-region={node.id}
      data-accept={accept}
      data-layout-id={node.id}
      data-visual-slot={visualSlotForNodeId(node.id)}
      data-mount-key={nodeKey}
      style={nodeStyle(node)}
      {...attributes}
      {...selectionProps}
    >
      <LayoutRegionBoundary resetKey={resetKey}>
        <NavigationSlot id={node.id}>{result.content}</NavigationSlot>
      </LayoutRegionBoundary>
    </div>
  )
}

function isBuiltinTopbarActions(nodeId: string | undefined, context: RenderContext): boolean {
  return nodeId === 'player.actions' && context.nodeClasses?.['player.topbar'] === 'lyrics-topbar'
}

function wrapBuiltinActionsContent(content: ReactNode, beforeNodes: readonly ReactNode[], afterNodes: readonly ReactNode[]): ReactNode {
  let leading: readonly ReactNode[] = []
  let trailing: ReactNode = content
  if (isValidElement<{readonly children?: ReactNode}>(content) && content.type === Fragment) {
    const raw = content.props.children
    const items: readonly ReactNode[] = Array.isArray(raw) ? (raw as readonly ReactNode[]) : [raw]
    if (items.length > 1) {
      leading = items.slice(0, -1)
      trailing = items[items.length - 1]
    }
  }
  return (
    <>
      {leading.map((item, index) => (
        <Fragment key={index}>{item}</Fragment>
      ))}
      <div className="visual-button-actions-group" data-visual-slot="topbar.actions-group">
        {beforeNodes}
        {trailing}
        {afterNodes}
      </div>
    </>
  )
}

function renderRegionWithExtensions(nodeKey: string, nodeId: string | undefined, adjacent: readonly ResolvedButtonPosition[], regionElement: ReactNode, context: RenderContext) {
  const beforeSlots = adjacent.filter(pos => pos.placement === 'before')
  const afterSlots = adjacent.filter(pos => pos.placement === 'after')
  return (
    <Fragment key={nodeKey}>
      {beforeSlots.map(pos => renderButtonExtensionSlot(pos, nodeKey, nodeId, context))}
      {regionElement}
      {afterSlots.map(pos => renderButtonExtensionSlot(pos, nodeKey, nodeId, context))}
    </Fragment>
  )
}

function renderBuiltinTopbarActions(node: VisualLayoutNode, nodeKey: string, result: RenderResult, adjacent: readonly ResolvedButtonPosition[], skipRegion: boolean, context: RenderContext) {
  const beforeNodes = adjacent.filter(pos => pos.placement === 'before').map(pos => renderButtonExtensionSlot(pos, nodeKey, node.id, context))
  const afterNodes = adjacent.filter(pos => pos.placement === 'after').map(pos => renderButtonExtensionSlot(pos, nodeKey, node.id, context))
  if (!beforeNodes.some(Boolean) && !afterNodes.some(Boolean)) {
    return skipRegion ? <Fragment key={nodeKey} /> : renderRegionElement(node, nodeKey, result, context)
  }
  const wrappedResult: RenderResult = {
    ...result,
    content: wrapBuiltinActionsContent(result.empty ? null : result.content, beforeNodes, afterNodes),
    empty: false
  }
  return renderRegionElement(node, nodeKey, wrappedResult, context)
}

type ButtonBindingByComposition = VisualButtonBindingScopes[string]
type ButtonBindingByLayout = ButtonBindingByComposition[string][string]

function hasBucketEntries(byLayout: ButtonBindingByLayout | undefined, layoutRefs: readonly string[]): boolean {
  if (!byLayout) return false
  for (const layoutKey of layoutRefs) {
    if (!Object.hasOwn(byLayout, layoutKey)) continue
    const bucket = byLayout[layoutKey]
    if (bucket && Object.keys(bucket).length > 0) return true
  }
  return false
}

function hasCompSurfaceOverrides(byComp: ButtonBindingByComposition | undefined, compRefs: readonly string[], surface: string, layoutRefs: readonly string[]): boolean {
  if (!byComp) return false
  for (const compKey of compRefs) {
    if (!Object.hasOwn(byComp, compKey)) continue
    const bySurface = byComp[compKey]
    if (bySurface && Object.hasOwn(bySurface, surface) && hasBucketEntries(bySurface[surface], layoutRefs)) return true
  }
  return false
}

function refCandidates(ref: string): readonly string[] {
  return ref === VISUAL_BUTTON_BINDING_WILDCARD_REF ? [VISUAL_BUTTON_BINDING_WILDCARD_REF] : [VISUAL_BUTTON_BINDING_WILDCARD_REF, ref]
}

function hasRelevantButtonBindingOverrides(composition: VisualComposition, scopeContext: VisualAdjustmentContext, compositionRef: string, surface: string, layoutRef: string): boolean {
  const tables = composition.buttonBindings
  if (!tables) return false
  if (getButtonBindingSurfaceSupport(surface).support !== 'editable') return false
  const normalizedSurface = normalizeButtonBindingSurface(surface)
  const normalizedCompRef = normalizeButtonBindingCompositionRef(compositionRef)
  const normalizedLayoutRef = normalizeButtonBindingLayoutRef(layoutRef)
  if (!normalizedSurface || !normalizedCompRef || !normalizedLayoutRef) return false
  const compRefs = refCandidates(normalizedCompRef)
  const layoutRefs = refCandidates(normalizedLayoutRef)
  for (const scope of visualAdjustmentScopeChain(scopeContext)) {
    if (Object.hasOwn(tables, scope) && hasCompSurfaceOverrides(tables[scope], compRefs, normalizedSurface, layoutRefs)) return true
  }
  return false
}

function resolveButtonScopeKey(isGlobal: boolean, platform: string | undefined, device: string | undefined, windowName: string | undefined): string {
  if (isGlobal) return 'global'
  if (device) {
    return resolveVisualDeviceContext({
      ...(platform ? {platform} : {}),
      device,
      ...(windowName ? {window: windowName} : {})
    }).scopeKey
  }
  return platform || 'global'
}

function areDisabledActionsEqual(left: ButtonCapabilitySnapshot['disabled'], right: ButtonCapabilitySnapshot['disabled']): boolean {
  if (left === right) return true
  const leftKeys = left ? Object.keys(left) : []
  const rightKeys = right ? Object.keys(right) : []
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every(key => left?.[key as ButtonActionId] === right?.[key as ButtonActionId])
}

function areButtonCapabilitiesEqual(left: ButtonCapabilitySnapshot | undefined, right: ButtonCapabilitySnapshot | undefined): boolean {
  if (left === right) return true
  if (!left || !right) return false
  if (Boolean(left.favoriteInMenuSupported) !== Boolean(right.favoriteInMenuSupported) || Boolean(left.pageMenuSupported) !== Boolean(right.pageMenuSupported)) return false
  if (left.supported.length !== right.supported.length) return false
  if (!left.supported.every((id, index) => id === right.supported[index])) {
    const rightSupported = new Set(right.supported)
    if (!left.supported.every(id => rightSupported.has(id))) return false
  }
  return areDisabledActionsEqual(left.disabled, right.disabled)
}

function renderRegion(node: VisualLayoutNode, nodeKey: string, context: RenderContext, path: string) {
  if (shouldSkipImplicitVolumeRegion(node, context)) {
    context.skippedRegions.push('player.volume')
    return <Fragment key={nodeKey} />
  }
  const result = regionContent(node, nodeKey, context, path)
  const adjacent = adjacentExtensionSlots(node.id, context)
  const skipRegion = Boolean(node.optional && result.empty)
  maybeRecordRegion(node, nodeKey, result, skipRegion, context)
  if (skipRegion && !adjacent.length) return <Fragment key={nodeKey} />
  if (adjacent.length && isBuiltinTopbarActions(node.id, context)) {
    return renderBuiltinTopbarActions(node, nodeKey, result, adjacent, skipRegion, context)
  }
  const regionElement = skipRegion ? null : renderRegionElement(node, nodeKey, result, context)
  if (!adjacent.length) return regionElement
  return renderRegionWithExtensions(nodeKey, node.id, adjacent, result.empty ? null : regionElement, context)
}

function renderComponent(node: VisualLayoutNode, nodeKey: string, context: RenderContext, path: string) {
  const result = componentContent(node, nodeKey, context, path)
  if (result.empty) return <Fragment key={nodeKey} />
  const extraClass = node.id ? context.nodeClasses?.[node.id] : undefined
  const attributes = node.id ? context.nodeAttributes?.[node.id] : undefined
  const hostRef = node.id ? (context.nodeRefs?.[node.id] as Ref<HTMLDivElement> | undefined) : undefined
  const resetKey = `${context.layoutRef}:${nodeKey}:${context.snapshot.revision}`
  return (
    <div key={nodeKey} ref={hostRef} className={classNames('visual-layout-node', 'visual-layout-component', node.clip && 'visual-layout-clip', extraClass)} data-ref={node.ref} data-layout-id={node.id} data-visual-slot={visualSlotForNodeId(node.id)} data-mount-key={nodeKey} style={nodeStyle(node)} {...attributes}>
      <LayoutRegionBoundary resetKey={resetKey}>{result.content}</LayoutRegionBoundary>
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
        <div key={key} ref={hostRef} className={classNames(className, extraClass)} data-anchor={node.anchor} data-layout-id={node.id} data-visual-slot={visualSlotForNodeId(node.id)} style={style} {...attributes}>
          <NavigationInput id={node.id}>{children}</NavigationInput>
        </div>
      )
    },
    region: (node, nodeKey, path) => renderRegion(node, nodeKey, context, path),
    component: (node, nodeKey, path) => renderComponent(node, nodeKey, context, path)
  }
}

function displayContentFor(displayMode: 'lyrics' | 'cover', lyrics: ReactNode, showCover: boolean, showTitle: boolean): ReactNode {
  if (displayMode === 'cover') return <CompactCoverDisplay showCover={showCover} showTitle={showTitle} />
  if (lyrics !== undefined && lyrics !== null) return <Fragment>{lyrics}</Fragment>
  return (
    <div className="visual-layout-lyrics-placeholder">
      <strong>歌词舞台</strong>
      <small>播放歌曲后在此显示歌词与舞台效果</small>
    </div>
  )
}

function evaluateAuditCycle(guard: LayoutAuditCycleGuard, runtime: LayoutAuditRuntime, surface: HTMLDivElement | null, source: LayoutAuditSource): {readonly resultSignature: string; readonly results: ReadonlyMap<string, LayoutMountAudit>} | null {
  const rawResults = auditLayoutMounts(surface, runtime.checks, runtime.localPreview ? {ignoreViewport: true, ignoreOuterOpacity: true} : undefined)
  const rawResultSignature = serializeAuditResults(rawResults)
  if (guard.baseKey !== runtime.baseAuditKey) resetAuditCycle(guard, runtime.baseAuditKey)
  if (source === 'observer') {
    if (guard.latched && guard.echoSignature === auditEchoSignature(surface, rawResultSignature)) return null
    resetAuditCycle(guard, runtime.baseAuditKey)
  }
  const stabilized = stabilizeAuditResults(rawResults, runtime, guard, source)
  if (stabilized.latchedNow) {
    guard.latched = true
    guard.echoSignature = auditEchoSignature(surface, rawResultSignature)
  } else if (runtime.checksSignature === runtime.layoutChecksSignature) {
    recordFailedLayoutResults(guard, runtime, stabilized.results)
  }
  const results = stabilized.results
  const resultSignature = stabilized.latchedNow ? serializeAuditResults(results) : rawResultSignature
  return {resultSignature, results}
}

function recordFailedLayoutResults(guard: LayoutAuditCycleGuard, runtime: LayoutAuditRuntime, results: ReadonlyMap<string, LayoutMountAudit>): void {
  guard.failedLayoutResults.clear()
  for (const [key, value] of results) {
    if (runtime.layoutCheckKeys.has(key) && !value.effective) guard.failedLayoutResults.set(key, value)
  }
}

function nextAuditState(previous: LayoutAuditState | null, runtime: LayoutAuditRuntime, resultSignature: string, surfaceInert: boolean, results: ReadonlyMap<string, LayoutMountAudit>): LayoutAuditState {
  if (previous && previous.layoutKey === runtime.layoutKey && previous.checksSignature === runtime.checksSignature && previous.resultSignature === resultSignature && previous.surfaceInert === surfaceInert) {
    return previous
  }
  return {layoutKey: runtime.layoutKey, checksSignature: runtime.checksSignature, resultSignature, surfaceInert, results}
}

function isValidLayoutDocument(layout: VisualLayoutDocument | undefined): boolean {
  try {
    if (!layout || typeof layout !== 'object' || layout.schema !== 1) return false
    if (!normalizeVisualLayoutTree(layout.root)) return false
    if (layout.breakpoints !== undefined) {
      if (!Array.isArray(layout.breakpoints)) return false
      for (const point of layout.breakpoints) {
        if (!point || typeof point !== 'object' || !normalizeVisualLayoutTree((point as {readonly root?: unknown}).root)) return false
      }
    }
    return true
  } catch {
    return false
  }
}

const IMPLICIT_VOLUME_OMITTED_SURFACES: ReadonlySet<string> = new Set(['player', 'lyrics', 'compact-player'])

function matchesPublishedBuiltinLayout(layoutRef: string, layout: VisualLayoutDocument): boolean {
  const reference = parseVisualBuiltinLayoutReference(layoutRef)
  if (!reference || reference.reference !== layoutRef || reference.surface !== layout.surface) return false
  const record = getVisualBuiltinLayout(reference.surface, reference.version)
  if (!record || record.reference !== layoutRef || record.surface !== layout.surface) return false
  const actualRoot = normalizeVisualLayoutTree(layout.root, 'layout.root')
  const expectedRoot = normalizeVisualLayoutTree(record.document.root, 'layout.root')
  return Boolean(actualRoot && expectedRoot && JSON.stringify(actualRoot) === JSON.stringify(expectedRoot))
}

function resolveTrustedBuiltinLayout(surface: string, layoutSurface: unknown, excludeReference?: string) {
  const candidates = new Set<string>()
  if (typeof surface === 'string' && surface) candidates.add(surface)
  if (typeof layoutSurface === 'string' && layoutSurface) candidates.add(layoutSurface)
  for (const candidate of candidates) {
    const resolved = resolveVisualBuiltinLayout(candidate)
    if (!resolved.ok) continue
    if (excludeReference && resolved.reference === excludeReference) continue
    return {layout: resolved.layout, layoutRef: resolved.reference, entry: resolved.entry}
  }
  return undefined
}

function restoreVisualBuiltin(props: VisualLayoutViewProps) {
  if (props.onRestoreBuiltin) {
    props.onRestoreBuiltin()
    return
  }
  const localPreview = Boolean(props.preview || props.playback?.preview)
  if (localPreview) return
  if (props.snapshot && !isVisualSelectionCurrent(props.snapshot)) return
  const current = getVisualSelection()
  const target = props.layoutEntry?.target ?? `layout:${props.layout?.surface || props.surface}`
  const device = props.snapshot?.device ?? current.device
  const windowName = props.snapshot?.window ?? current.window
  void (async () => {
    await restoreVisualBuiltinPreference({
      target,
      device,
      ...(windowName ? {window: windowName} : {}),
      ...(props.snapshot ? {expectedSelectionRevision: props.snapshot.revision} : {})
    })
  })().catch(() => undefined)
}

function recoveryActiveStatus(status: string): boolean {
  return status === 'playing' || status === 'buffering' || status === 'resolving'
}

function resolveActiveRecovery(recovery: VisualLayoutViewProps['recovery'], needsFallback: boolean, hasFallback: boolean, unauthorized: boolean): VisualLayoutViewProps['recovery'] {
  if (recovery) return recovery
  if (!needsFallback || !hasFallback) return undefined
  return unauthorized ? 'unauthorized' : 'invalid'
}

function VisualRecoveryControls({surface, callbacks, onRestore, showPlay, showBack, showRestore}: {readonly surface: string; readonly callbacks?: VisualHostCallbacks; readonly onRestore: () => void; readonly showPlay: boolean; readonly showBack: boolean; readonly showRestore: boolean}) {
  const playback = useVisualPlayback()
  const current = useVisualPlaybackSelector(state => state.current)
  const status = useVisualPlaybackSelector(state => state.status)
  const active = recoveryActiveStatus(status)
  const back = callbacks?.onBack ?? callbacks?.onExpand
  return (
    <div className="visual-layout-recovery visual-layout-safety-controls" data-visual-slot="recovery.controls" role="group" aria-label="播放恢复控制" data-recovery-surface={surface}>
      {showPlay && (
        <button type="button" className="ui-btn ui-btn-ghost visual-host-control visual-host-play visual-layout-recovery-play" data-focus="visual:recovery-play" data-primary-focus aria-label={active ? '暂停' : '播放'} title={active ? '暂停' : '播放'} disabled={!current} onClick={() => playback.actions.toggle()}>
          {active ? '暂停' : '播放'}
        </button>
      )}
      {showBack && (
        <button type="button" className="ui-btn ui-btn-ghost visual-host-control visual-layout-recovery-back" data-focus="visual:recovery-back" aria-label="返回" title="返回" disabled={!back} onClick={() => back?.()}>
          返回
        </button>
      )}
      {showRestore && (
        <button type="button" className="ui-btn ui-btn-ghost visual-host-control visual-layout-recovery-restore" data-focus="visual:recovery-restore" aria-label="恢复内置" title="恢复内置" onClick={onRestore}>
          恢复内置
        </button>
      )}
    </div>
  )
}

type LayoutAuditState = {
  readonly layoutKey: string
  readonly checksSignature: string
  readonly resultSignature: string
  readonly surfaceInert: boolean
  readonly results: ReadonlyMap<string, LayoutMountAudit>
}

type LayoutAuditRuntime = {
  checks: readonly LayoutMountCheck[]
  checksSignature: string
  layoutChecksSignature: string
  layoutCheckKeys: ReadonlySet<string>
  layoutKey: string
  baseAuditKey: string
  localPreview: boolean
  fatal: boolean
}

type LayoutAuditCycleGuard = {
  baseKey: string
  seenTriggers: Set<string>
  failedLayoutResults: Map<string, LayoutMountAudit>
  latched: boolean
  echoSignature: string
}

type LayoutAuditSource = 'effect' | 'observer'

function serializeAuditResults(results: ReadonlyMap<string, LayoutMountAudit>): string {
  return JSON.stringify([...results.entries()].map(([key, value]) => [key, value.effective, value.reason ?? '', value.binding ?? '']))
}

function auditEchoSignature(surface: HTMLElement | null, rawResultSignature: string): string {
  let surfaceSize = '0x0'
  if (surface && typeof surface.getBoundingClientRect === 'function') {
    try {
      const rect = surface.getBoundingClientRect()
      surfaceSize = `${Math.round(rect.width)}x${Math.round(rect.height)}`
    } catch {
      surfaceSize = '0x0'
    }
  }
  const viewportSize = typeof window === 'undefined' ? '0x0' : `${window.innerWidth}x${window.innerHeight}`
  return `${surfaceSize}|${viewportSize}|${rawResultSignature}`
}

function resetAuditCycle(guard: LayoutAuditCycleGuard, baseKey: string) {
  guard.baseKey = baseKey
  guard.seenTriggers.clear()
  guard.failedLayoutResults.clear()
  guard.latched = false
  guard.echoSignature = ''
}

function stabilizeAuditResults(results: Map<string, LayoutMountAudit>, runtime: LayoutAuditRuntime, guard: LayoutAuditCycleGuard, source: LayoutAuditSource): {readonly results: Map<string, LayoutMountAudit>; readonly latchedNow: boolean} {
  if (source !== 'effect' || runtime.checksSignature === runtime.layoutChecksSignature || guard.failedLayoutResults.size === 0) {
    return {results, latchedNow: false}
  }
  let latchedNow = false
  const stabilized = new Map(results)
  for (const [key, failed] of guard.failedLayoutResults) {
    if (!runtime.layoutCheckKeys.has(key)) continue
    if (stabilized.get(key)?.effective) {
      stabilized.set(key, failed)
      latchedNow = true
    }
  }
  return {results: latchedNow ? stabilized : results, latchedNow}
}

function VisualLayoutFatalRecovery({surface, callbacks, preview, className, onRestore}: Readonly<{surface: string; callbacks?: VisualHostCallbacks; preview?: boolean; className?: string; onRestore: () => void}>) {
  return (
    <div className={classNames('visual-layout-surface', `visual-layout-surface-${surface}`, 'visual-layout-recovery-surface', className)} data-visual-layout={surface} data-layout-preview={preview || undefined} data-layout-recovery="fatal">
      <div className="visual-layout-recovery-message" role="status">
        <strong>播放布局暂不可用</strong>
        <small>仍可使用最小播放控制</small>
      </div>
      <VisualRecoveryControls surface={surface} callbacks={callbacks} onRestore={onRestore} showPlay showBack showRestore={!preview} />
    </div>
  )
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- The shared view body coordinates mount auditing, recovery fallback and safety rails in one render pass.
function VisualLayoutViewBody({
  snapshot,
  layout,
  layoutRef,
  surface,
  params = EMPTY_PARAMS,
  appearance,
  composition,
  override,
  lyrics,
  slots,
  nodeClasses,
  nodeAttributes,
  nodeRefs,
  callbacks = {},
  onCustomize,
  onReset,
  onRestoreBuiltin,
  previewManifestFor,
  preview = false,
  previewWidth,
  className,
  layoutEntry,
  origin,
  hostLayout,
  chapters,
  progressEndControl,
  onMountInfo,
  selectedRegion: selectedRegionProp,
  onSelectRegion: onSelectRegionProp,
  selectedButtonPosition: selectedButtonPositionProp,
  onSelectButtonPosition: onSelectButtonPositionProp,
  buttonBindingEditing: buttonBindingEditingProp,
  buttonScope,
  inactive = false,
  preserveOptionRegions,
  recovery
}: VisualLayoutViewProps) {
  const playback = useVisualPlayback()
  const localPreview = preview || playback.preview
  const previewContext = useVisualPreviewContext()
  const selectedRegion = selectedRegionProp ?? previewContext?.selectedRegion
  const onSelectRegion = onSelectRegionProp ?? previewContext?.onSelectRegion
  const selectedButtonPosition = selectedButtonPositionProp ?? previewContext?.selectedButtonPosition
  const onSelectButtonPosition = onSelectButtonPositionProp ?? previewContext?.onSelectButtonPosition
  const buttonEditing = localPreview && Boolean(buttonBindingEditingProp ?? previewContext?.buttonBindingEditing ?? onSelectButtonPosition)
  const viewportWidth = useViewportWidth()
  const safeArea = useSafeArea()
  const width = previewWidth ?? viewportWidth
  const layoutValid = useMemo(() => isValidLayoutDocument(layout), [layout])
  const originalPluginEntry = layoutEntry ?? findLayoutEntry(snapshot, layoutRef)
  const originalPluginManaged = Boolean(originalPluginEntry && originalPluginEntry.kind === 'plugin' && originalPluginEntry.category === 'layouts')
  const originalGuard = () => {
    if (localPreview) return true
    if (!originalPluginManaged || !originalPluginEntry) return true
    if (!snapshot) return true
    if (isVisualSelectionCurrent(snapshot)) return visualExtensionForEntry(originalPluginEntry, snapshot) !== undefined
    // Host-provided preview manifests remain the explicit fixture path for
    // editor/test previews that are not installed in the visual host.
    return Boolean(previewManifestFor)
  }
  const originalAuthorized = localPreview || !originalPluginManaged || originalGuard()
  const unauthorized = !originalAuthorized
  const needsFallback = !layoutValid || unauthorized
  const fallbackBuiltin = useMemo(() => {
    if (!needsFallback) return undefined
    const resolved = resolveTrustedBuiltinLayout(surface, layout?.surface)
    if (!resolved) return undefined
    return {...resolved, origin: 'builtin-fallback' as const}
  }, [needsFallback, layout?.surface, surface])
  const fatal = needsFallback && !fallbackBuiltin
  const activeLayout = needsFallback && fallbackBuiltin ? fallbackBuiltin.layout : layout
  const activeLayoutRef = needsFallback && fallbackBuiltin ? fallbackBuiltin.layoutRef : layoutRef
  const activeLayoutEntry = needsFallback && fallbackBuiltin ? fallbackBuiltin.entry : layoutEntry
  const activeOrigin = needsFallback && fallbackBuiltin ? fallbackBuiltin.origin : origin
  const activeRecovery = resolveActiveRecovery(recovery, needsFallback, Boolean(fallbackBuiltin), unauthorized)
  const layoutTarget = activeLayoutEntry?.target ?? `layout:${activeLayout.surface}`
  const fallbackAppearance = useMemo(() => (!appearance && snapshot ? resolveVisualEffectiveAppearance(snapshot, EMPTY_COMPOSITION) : undefined), [appearance, snapshot])
  const activeAppearance = appearance ?? fallbackAppearance
  const effectiveParams = activeAppearance?.params ?? params
  const styleOverrides = useMemo(() => visualStyleOverridesForLayout(activeAppearance, layoutTarget, activeLayoutRef), [activeAppearance, layoutTarget, activeLayoutRef])
  const preserveRegionOptions = useMemo(() => (preserveOptionRegions?.length ? {preserveRegions: preserveOptionRegions} : undefined), [preserveOptionRegions])
  const optionLayout = useMemo(() => (activeAppearance ? applyVisualOptionRegionsToLayout(activeLayout, layoutTarget, activeLayoutRef, activeAppearance, preserveRegionOptions) : activeLayout), [activeAppearance, activeLayout, layoutTarget, activeLayoutRef, preserveRegionOptions])
  const selected = useMemo(() => {
    if (fatal) return undefined
    try {
      return selectLayoutRoot(optionLayout, width)
    } catch {
      return undefined
    }
  }, [optionLayout, fatal, width])
  const root = useMemo(() => {
    if (!selected) return undefined
    try {
      const base = override && override.layoutRef === activeLayoutRef ? cloneLayoutTree(override.root) : selected
      if (!activeAppearance) return base
      return applyVisualOptionRegionsToLayout({schema: 1, surface: activeLayout.surface, root: base}, layoutTarget, activeLayoutRef, activeAppearance, preserveRegionOptions).root
    } catch {
      return undefined
    }
  }, [override, activeLayoutRef, activeLayout.surface, selected, activeAppearance, layoutTarget, preserveRegionOptions])
  const hasExplicitTokens = useMemo(() => hasExplicitVisualLayoutTokens(effectiveParams), [effectiveParams])
  const tokens = useMemo(() => (activeLayout.presentation || hasExplicitTokens ? visualLayoutTokens(effectiveParams, activeLayout.presentation) : {}), [effectiveParams, hasExplicitTokens, activeLayout.presentation])
  const explicitPalette = useMemo(() => visualLayoutExplicitPalette(effectiveParams), [effectiveParams])
  const effectiveSnapshot = snapshot ?? EMPTY_SNAPSHOT
  const snapshotProvided = snapshot !== undefined
  const activePluginEntry = activeLayoutEntry ?? findLayoutEntry(snapshot, activeLayoutRef)
  const activePluginManaged = Boolean(activePluginEntry && activePluginEntry.kind === 'plugin' && activePluginEntry.category === 'layouts')
  const layoutGuard = () => {
    if (localPreview) return true
    if (!activePluginManaged || !activePluginEntry) return true
    if (!snapshot) return true
    if (isVisualSelectionCurrent(snapshot)) return visualExtensionForEntry(activePluginEntry, snapshot) !== undefined
    return Boolean(previewManifestFor)
  }
  const layoutAuthorized = localPreview || !activePluginManaged || layoutGuard()
  // Built-in and derived player/lyrics/compact templates expose an optional
  // volume region only for explicit bindings. Omit its implicit control in
  // host, preview and recovery paths while keeping explicit host/built-in
  // volume bindings and widget controls (e.g. turntable) untouched.
  const volumeTemplate = IMPLICIT_VOLUME_OMITTED_SURFACES.has(surface) && (activeLayoutEntry?.kind === 'builtin' || Boolean(activeLayoutEntry?.base) || (!activeLayoutEntry && matchesPublishedBuiltinLayout(activeLayoutRef, activeLayout)))
  const volumeEntry = effectiveSnapshot.byTarget['region:player.volume']
  const explicitHostOrBuiltinVolume = hostControlOf(volumeEntry) === 'volume' || Boolean(volumeEntry && volumeEntry.kind === 'builtin' && !volumeEntry.reason)
  const explicitWidgetVolume = Boolean(volumeEntry && volumeEntry.kind === 'plugin' && volumeEntry.category === 'widgets')
  const suppressImplicitVolume = volumeTemplate && !explicitHostOrBuiltinVolume
  const skipImplicitVolumeRegion = volumeTemplate && !explicitHostOrBuiltinVolume && !explicitWidgetVolume
  const activeSlots = useMemo<VisualHostSlots | undefined>(() => {
    if (activeRecovery === 'unauthorized') {
      if (surface === 'large-screen') return {volume: null}
      if (volumeTemplate) return suppressImplicitVolume ? {volume: null} : undefined
      return undefined
    }
    if (suppressImplicitVolume) return {...slots, volume: null}
    return slots
  }, [activeRecovery, surface, slots, suppressImplicitVolume, volumeTemplate])
  const hostSlots = useMemo<VisualHostSlots>(() => ({...(activeRecovery === 'unauthorized' || lyrics === undefined ? {} : {lyrics}), ...activeSlots}), [activeRecovery, activeSlots, lyrics])
  const layoutIdentity = `${activeLayoutRef}:${activeLayoutEntry?.reference ?? ''}:${activeLayoutEntry?.digest ?? ''}:${override?.layoutRef ?? ''}`
  const [displayState, setDisplayState] = useState<{readonly layout: string; readonly mode: 'lyrics' | 'cover'}>(() => ({layout: layoutIdentity, mode: 'lyrics'}))
  const displayMode = displayState.layout === layoutIdentity ? displayState.mode : 'lyrics'
  const hostDisplayToggle = typeof callbacks.onDisplayToggle === 'function' || (hostSlots.lyrics_toggle !== undefined && hostSlots.lyrics_toggle !== null)
  const canDisplayToggle = hostDisplayToggle || Boolean(root && layoutHasLyricsToggle(root, {hostSlotProvided: hostSlots.lyrics_toggle !== undefined && hostSlots.lyrics_toggle !== null, hostSlotOmitted: hostSlots.lyrics_toggle === null}))
  const effectiveDisplayMode = root && displayMode === 'cover' && hasDedicatedCoverAndLyrics(root) && !canDisplayToggle ? 'lyrics' : displayMode
  const mergedCallbacks: VisualHostCallbacks = useMemo(() => {
    // Preview navigation stays local: keep back/expand affordances available
    // for mount auditing, but never forward editor preview clicks to the real
    // host navigation or plugin callbacks.
    const previewNoop = () => undefined
    const base = localPreview ? {...callbacks, onBack: previewNoop, onExpand: previewNoop, onQueue: undefined, onFavorite: undefined, renderPageMenu: undefined, renderActions: undefined, actionHandlers: undefined} : callbacks
    return {
      ...base,
      displayMode: effectiveDisplayMode,
      onDisplayToggle: () =>
        setDisplayState(previous => {
          const current = previous.layout === layoutIdentity ? previous.mode : 'lyrics'
          return {layout: layoutIdentity, mode: current === 'lyrics' ? 'cover' : 'lyrics'}
        })
    }
  }, [callbacks, effectiveDisplayMode, layoutIdentity, localPreview])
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
  const widgetControls = useMemo(() => {
    const plans = new Map<VisualEffectiveEntry, readonly WidgetControl[]>()
    for (const entry of effectiveSnapshot.entries) {
      if (!isWidgetEntry(entry)) continue
      const plan = prepareWidgetControls(entry, effectiveSnapshot, surface, EMPTY_PARAMS, previewManifestFor?.(entry))
      if (plan) plans.set(entry, plan)
    }
    for (const entry of Object.values(effectiveSnapshot.components ?? {})) {
      if (!isWidgetEntry(entry) || plans.has(entry)) continue
      const plan = prepareWidgetControls(entry, effectiveSnapshot, surface, EMPTY_PARAMS, previewManifestFor?.(entry))
      if (plan) plans.set(entry, plan)
    }
    return plans
  }, [effectiveSnapshot, surface, previewManifestFor])
  const widgetControlsFor = (entry: VisualEffectiveEntry, _path: string): readonly WidgetControl[] | undefined => widgetControls.get(entry)
  // Hidden regions are intentionally absent from the rendered tree and role
  // scans. Suppress the compact fallback cover/title when a declaration is
  // hidden so mirroring the old page cannot bring back content the layout hid.
  const displayContent = root ? displayContentFor(effectiveDisplayMode, hostSlots.lyrics, !hasRegionRole(root, 'player.cover', 'artwork', {includeHidden: true}), !hasRegionRole(root, 'player.title', 'title', {includeHidden: true})) : null
  const effectiveComposition = composition ?? EMPTY_COMPOSITION
  const effectivePlatform = effectiveSnapshot.platform
  const effectiveDevice = effectiveSnapshot.device
  const effectiveWindow = effectiveSnapshot.window
  const isGlobalButtonScope = buttonScope === 'global'
  const buttonScopeContext = useMemo<VisualAdjustmentContext>(
    () =>
      isGlobalButtonScope
        ? {}
        : {
            ...(effectivePlatform ? {platform: effectivePlatform} : {}),
            ...(effectiveDevice ? {device: effectiveDevice} : {}),
            ...(effectiveWindow ? {window: effectiveWindow} : {})
          },
    [isGlobalButtonScope, effectivePlatform, effectiveDevice, effectiveWindow]
  )
  const resolvedButtonScope = useMemo(() => resolveButtonScopeKey(isGlobalButtonScope, effectivePlatform, effectiveDevice, effectiveWindow), [isGlobalButtonScope, effectivePlatform, effectiveDevice, effectiveWindow])
  const activeCompositionRef = useMemo(() => {
    if (!effectiveComposition.buttonBindings && !buttonEditing) return VISUAL_BUTTON_BINDING_WILDCARD_REF
    return snapshotProvided ? (visualActiveCompositionRef(effectiveSnapshot) ?? VISUAL_BUTTON_BINDING_WILDCARD_REF) : VISUAL_BUTTON_BINDING_WILDCARD_REF
  }, [effectiveComposition.buttonBindings, buttonEditing, snapshotProvided, effectiveSnapshot])
  const hasButtonBindingOverrides = useMemo(() => hasRelevantButtonBindingOverrides(effectiveComposition, buttonScopeContext, activeCompositionRef, surface, activeLayoutRef), [effectiveComposition, buttonScopeContext, activeCompositionRef, surface, activeLayoutRef])
  const needsButtonBindings = Boolean(root && !fatal && layoutAuthorized && (hasButtonBindingOverrides || buttonEditing))
  const capabilityCallbacks = localPreview ? callbacks : mergedCallbacks
  const hasTrack = needsButtonBindings && Boolean(playback.state.current)
  const hasRenderPageMenu = needsButtonBindings && typeof mergedCallbacks.renderPageMenu === 'function'
  const capabilityOptions = localPreview ? {hasTrack, preview: true} : {hasTrack, preview: false, pageMenuSupported: hasRenderPageMenu}
  const rawButtonCapabilities = needsButtonBindings ? deriveHostButtonCapabilities(surface, capabilityCallbacks, capabilityOptions) : undefined
  const [buttonCapabilities, setButtonCapabilities] = useState<ButtonCapabilitySnapshot | undefined>(() => rawButtonCapabilities)
  if (!areButtonCapabilitiesEqual(buttonCapabilities, rawButtonCapabilities)) {
    setButtonCapabilities(rawButtonCapabilities)
  }
  const lyricsToggleOmitted = hostSlots.lyrics_toggle === null
  const buttonBindings = useMemo(() => {
    if (!needsButtonBindings || !root || !buttonCapabilities) return undefined
    return resolveButtonBindings({
      surface,
      layoutRoot: root,
      layoutRef: activeLayoutRef,
      compositionRef: activeCompositionRef,
      composition: effectiveComposition,
      scope: resolvedButtonScope,
      ...buttonScopeContext,
      width,
      capabilities: buttonCapabilities,
      snapshot: effectiveSnapshot,
      lyricsToggleOmitted,
      isBuiltinLayout: activeLayoutEntry?.kind === 'builtin',
      hostActionsSlotProvided: Boolean(buttonCapabilities.pageMenuSupported)
    })
  }, [needsButtonBindings, root, buttonCapabilities, surface, activeLayoutRef, activeCompositionRef, effectiveComposition, resolvedButtonScope, buttonScopeContext, width, effectiveSnapshot, activeLayoutEntry?.kind, lyricsToggleOmitted])
  const statusTarget = useMemo(() => (hostSlots.playbackStatus ? statusRegion(root) : undefined), [root, hostSlots.playbackStatus])
  const context: RenderContext = {
    statusRegion: statusTarget,
    snapshot: effectiveSnapshot,
    snapshotProvided,
    surface,
    layoutRef: activeLayoutRef,
    layoutTarget,
    params: effectiveParams,
    ...(activeAppearance ? {appearance: activeAppearance} : {}),
    mergedCallbacks,
    widgetCallbacks,
    displayContent,
    hostSlots: statusTarget && resolveHostSlotSpec(statusTarget)?.id === 'top' ? {...hostSlots, top: hostSlots.playbackStatus} : hostSlots,
    ...(nodeClasses ? {nodeClasses} : {}),
    ...(nodeAttributes ? {nodeAttributes} : {}),
    ...(nodeRefs ? {nodeRefs} : {}),
    widgetControlsFor,
    capabilities: new Set(),
    checks: [],
    mountSequence: {value: 0},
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
    skipImplicitVolumeRegion,
    scopeSource: 'layout',
    ...(selectedRegion !== undefined ? {selectedRegion} : {}),
    ...(onSelectRegion ? {onSelectRegion} : {}),
    ...(buttonBindings ? {buttonBindings} : {}),
    buttonEditing,
    ...(selectedButtonPosition !== undefined ? {selectedButtonPosition} : {}),
    ...(onSelectButtonPosition ? {onSelectButtonPosition} : {}),
    menuFavoriteCheckKeys: new Set()
  }
  const content = root && !fatal ? renderLayoutTree(root, 0, 'root', layoutTreePolicies(context)) : null
  const layoutChecks = [...context.checks]
  const layoutChecksSignature = layoutChecks.map(layoutMountCheckSignature).join('|')
  const layoutAuditIdentity = `${activeLayoutRef}|${surface}|${activePluginEntry?.reference ?? ''}|${activePluginEntry?.digest ?? ''}`
  const [auditState, setAuditState] = useState<LayoutAuditState | null>(null)
  const activeAuditState = auditState?.layoutKey === layoutAuditIdentity ? auditState : null
  const surfaceRef = useRef<HTMLDivElement>(null)
  useNestedPresentationIsolation(surfaceRef)
  const observerSyncRef = useRef<(() => void) | null>(null)
  const isMountedCheck = (check: LayoutMountCheck): boolean => {
    const audited = activeAuditState?.results.get(check.key)
    return audited ? audited.effective : check.declaredAvailable
  }
  const layoutCapabilitySet = new Set<LayoutHostCapability>()
  for (const check of layoutChecks) {
    if (check.capability && check.capabilityActive && isMountedCheck(check)) layoutCapabilitySet.add(check.capability)
    // Favorite is honestly counted as menu-reachable ONLY when the real `more`
    // trigger passed DOM mount auditing and carries the real favorite item.
    if (context.menuFavoriteCheckKeys.has(check.key) && isMountedCheck(check)) layoutCapabilitySet.add('favorite')
  }
  const layoutCapabilities = [...layoutCapabilitySet].sort(compareText)
  const playerBarHost = surface === 'player-bar' && hostLayout && width > 0 ? {mobile: hostLayout === 'mobile', width} : undefined
  const surfaceCapabilities = requiredCapabilitiesForLayout(root, surface, {hostDisplayToggle, ...(playerBarHost ? {playerBarHost} : {})})
  const activeDerivedLayout = Boolean(activePluginEntry?.base)
  const hasLayoutOverride = Boolean(override && override.layoutRef === activeLayoutRef)
  const hasUserAdjustments = Boolean(
    composition?.adjustments &&
    hasVisualLayoutAdjustmentLayers(composition.adjustments, {
      target: layoutTarget,
      layoutRef: activeLayoutRef,
      ...(effectivePlatform ? {platform: effectivePlatform} : {}),
      ...(effectiveDevice ? {device: effectiveDevice} : {}),
      ...(effectiveWindow ? {window: effectiveWindow} : {})
    })
  )
  // A healthy standalone plugin page owns its optional controls while still
  // keeping essential back/play escape hatches reachable. Derived layouts and
  // user-customized/hidden layouts keep the full safety rail and reset entry.
  const standalonePluginPage = activePluginManaged && !activeDerivedLayout && !hasLayoutOverride && !hasUserAdjustments && layoutAuthorized && !activeRecovery && (surface === 'player' || surface === 'compact-player' || surface === 'lyrics')
  const essentialPluginCapabilities = surfaceCapabilities.filter(capability => {
    if (capability === 'back') return Boolean(mergedCallbacks.onBack ?? mergedCallbacks.onExpand)
    if (capability === 'play') return Boolean(playback.state.current)
    return false
  })
  const requestedCapabilities = standalonePluginPage ? essentialPluginCapabilities : surfaceCapabilities
  const requiredCapabilities = volumeTemplate ? requestedCapabilities.filter(capability => capability !== 'volume') : requestedCapabilities
  const stateUnavailableCapabilities = new Set<LayoutHostCapability>()
  for (const check of layoutChecks) {
    if (check.capability && !check.declaredAvailable && check.declaredReason && ['no_track', 'no_duration', 'not_applicable', 'missing_callback'].includes(check.declaredReason)) stateUnavailableCapabilities.add(check.capability)
  }
  // When a host intentionally withholds the favorite callback (for example
  // local tracks that cannot be favorited on Bilibili), never materialize a
  // disabled safety-rail favorite button even if the host slot is also null.
  if (!localPreview && !mergedCallbacks.onFavorite) stateUnavailableCapabilities.add('favorite')
  const rawSafetyStatus = safetyStatus(layoutCapabilitySet, requiredCapabilities)
  const missingSafetyControls = rawSafetyStatus.missingControls.filter(item => !stateUnavailableCapabilities.has(item.capability))
  const missingSafetySeek = rawSafetyStatus.missingSeek && !stateUnavailableCapabilities.has('seek')
  const missingSafetyVolume = rawSafetyStatus.missingVolume && !stateUnavailableCapabilities.has('volume')
  // A host modal can inert the whole surface root or one of its ancestors.
  // While blocked, the audit still reports the real DOM state (no capability
  // is faked), but the safety rail must not duplicate controls behind the
  // modal. Partial inert nodes inside the surface are not blocked.
  const surfaceInert = activeAuditState?.surfaceInert === true
  const showSafetyControls = !inactive && !surfaceInert && (missingSafetyControls.length > 0 || missingSafetySeek || missingSafetyVolume)
  const safetyContent = showSafetyControls ? (
    <div className="visual-layout-safety-controls" data-visual-slot="safety.controls" role="toolbar" aria-label="安全播放控制">
      {missingSafetyControls.map(item => (
        <Fragment key={item.capability}>{controlResult(item.control, context, 'safety', `safety:${item.capability}`, {region: 'safety'}).content}</Fragment>
      ))}
      {missingSafetySeek && controlResult('seek', context, 'safety', 'safety:seek', {region: 'safety'}).content}
      {missingSafetyVolume && controlResult('volume', context, 'safety', 'safety:volume', {region: 'safety'}).content}
    </div>
  ) : null
  const allChecks = context.checks
  const allChecksSignature = allChecks.map(layoutMountCheckSignature).join('|')
  const checkByKey = new Map(allChecks.map(check => [check.key, check]))
  const auditedControls = context.mountedControls.map(item => {
    const check = item.checkKey ? checkByKey.get(item.checkKey) : undefined
    const mounted = check ? isMountedCheck(check) : item.available
    const auditedReason = check ? activeAuditState?.results.get(check.key)?.reason : undefined
    const available = Boolean(item.available && mounted)
    const reason = available ? undefined : (item.reason ?? auditedReason ?? 'not_mounted')
    return Object.freeze({
      ...item,
      available,
      ...(reason ? {reason} : {})
    })
  })
  const finalCapabilitySet = new Set(layoutCapabilitySet)
  for (const check of allChecks) {
    if (check.source === 'safety' && check.capability && check.capabilityActive && isMountedCheck(check)) finalCapabilitySet.add(check.capability)
  }
  const capabilities = [...finalCapabilitySet].sort(compareText)
  const mountInfo: VisualLayoutMountInfo = {
    layoutRef: activeLayoutRef,
    surface,
    preview: localPreview,
    ...(activeOrigin ? {origin: activeOrigin} : {}),
    regions: context.regions,
    controls: auditedControls,
    slots: context.mountedSlots,
    widgets: context.widgets,
    capabilities,
    layoutCapabilities,
    requiredCapabilities,
    actions: [...new Set(auditedControls.flatMap(item => (item.available ? item.actions : [])))].sort(compareText),
    skippedRegions: context.skippedRegions,
    safety: {
      shown: Boolean(safetyContent),
      controls: auditedControls.filter(item => item.source === 'safety').map(item => ({capability: item.capabilities[0] ?? item.control, control: item.control, available: item.available})),
      seek: auditedControls.some(item => item.source === 'safety' && item.control === 'seek'),
      volume: auditedControls.some(item => item.source === 'safety' && item.control === 'volume')
    }
  }
  const mountInfoKey = JSON.stringify(mountInfo)
  const auditCurrent = activeAuditState?.checksSignature === allChecksSignature
  const runtimeRef = useRef<LayoutAuditRuntime>({checks: [], checksSignature: '', layoutChecksSignature: '', layoutCheckKeys: new Set(), layoutKey: '', baseAuditKey: '', localPreview: false, fatal: false})
  const committedAuditRef = useRef<{trigger: string; audited: boolean}>({trigger: '', audited: false})
  const auditCycleRef = useRef<LayoutAuditCycleGuard>({baseKey: '', seenTriggers: new Set(), failedLayoutResults: new Map(), latched: false, echoSignature: ''})
  const baseAuditKey = `${layoutChecksSignature}|${fatal ? '1' : '0'}|${layoutAuthorized ? '1' : '0'}|${localPreview ? '1' : '0'}|${inactive ? '1' : '0'}|${activeRecovery ?? ''}|${layoutAuditIdentity}|${effectiveSnapshot.revision}|${width}|${safeArea.top}:${safeArea.right}:${safeArea.bottom}:${safeArea.left}`
  const auditTrigger = `${allChecksSignature}|${baseAuditKey}`
  const runAudit = useCallback(
    (source: LayoutAuditSource = 'observer') => {
      const runtime = runtimeRef.current
      if (runtime.fatal) return
      const surface = surfaceRef.current
      // A moving player or swiping dock track can be clipped or transiently at
      // opacity 0. Keep declared fallbacks until the mount observer sees the
      // host clear its motion flag or return to dock-swipe-idle.
      if (surface?.closest('.mobile-player-surface[data-player-moving]')) return
      if (surface?.querySelector('.dock-swipe-dragging, .dock-swipe-enter-left, .dock-swipe-enter-right')) return
      const surfaceInert = layoutSurfaceInert(surface)
      const next = evaluateAuditCycle(auditCycleRef.current, runtime, surface, source)
      if (!next) return
      setAuditState(previous => nextAuditState(previous, runtime, next.resultSignature, surfaceInert, next.results))
    },
    [setAuditState]
  )
  // Recheck real DOM state only when the audited declarations/authority change
  // or a targeted geometry/DOM invalidation arrives; unrelated renders do not
  // traverse or measure the tree.
  useLayoutEffect(() => {
    runtimeRef.current = {
      checks: allChecks,
      checksSignature: allChecksSignature,
      layoutChecksSignature,
      layoutCheckKeys: new Set(layoutChecks.map(check => check.key)),
      layoutKey: layoutAuditIdentity,
      baseAuditKey,
      localPreview,
      fatal
    }
    const previous = committedAuditRef.current
    const needsAudit = !fatal && (!previous.audited || previous.trigger !== auditTrigger)
    committedAuditRef.current = {trigger: auditTrigger, audited: !fatal}
    if (!needsAudit) return
    const guard = auditCycleRef.current
    if (guard.baseKey !== baseAuditKey) resetAuditCycle(guard, baseAuditKey)
    if (guard.seenTriggers.has(auditTrigger)) return
    guard.seenTriggers.add(auditTrigger)
    observerSyncRef.current?.()
    runAudit('effect')
  })
  useLayoutEffect(() => {
    if (fatal || typeof window === 'undefined' || typeof document === 'undefined') return
    const rootElement = surfaceRef.current
    if (!rootElement) return
    const observer = observeLayoutMounts({root: rootElement, getChecks: () => runtimeRef.current.checks, onInvalidate: () => runAudit('observer')})
    observerSyncRef.current = observer.sync
    observer.sync()
    return () => {
      if (observerSyncRef.current === observer.sync) observerSyncRef.current = null
      observer.dispose()
    }
  }, [fatal, runAudit])
  useEffect(() => {
    if (fatal || !onMountInfo || !auditCurrent) return
    onMountInfo(mountInfo)
    // The serialized snapshot is the stable identity for mount callbacks; the
    // object itself is rebuilt on every render together with the tree.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mountInfo is represented by mountInfoKey
  }, [onMountInfo, mountInfoKey, fatal, auditCurrent])
  const restoreBuiltin = () => restoreVisualBuiltin({layout, layoutRef, surface, layoutEntry, snapshot, preview, playback, onReset, onRestoreBuiltin})
  const surfaceActive = layoutAuthorized && !inactive
  const surfaceBackground = surfaceActive ? styleOverrides.find(rule => rule.part === 'surface' && rule.property === 'background')?.value : undefined
  const surfaceColor = surfaceActive ? styleOverrides.find(rule => rule.part === 'surface' && rule.property === 'color')?.value : undefined
  const surfaceStyle = {
    background: surfaceBackground ?? presentationBackdrop(surfaceActive ? activeLayout.presentation : undefined),
    ...(surfaceColor ? {color: surfaceColor} : {}),
    ...(surfaceActive ? tokens : {}),
    '--layout-safe-top': `${safeArea.top}px`,
    '--layout-safe-right': `${safeArea.right}px`,
    '--layout-safe-bottom': `${safeArea.bottom}px`,
    '--layout-safe-left': `${safeArea.left}px`
  } as CSSProperties
  const dynamicDock = buttonEditing || buttonBindings?.positions.some(pos => pos.swapped && pos.instancePath.split('/').includes('player.dock_controls'))
  const isBuiltinOrigin = activeLayoutEntry?.kind === 'builtin' || activeOrigin === 'builtin-fallback' || activeLayoutRef.startsWith('builtin/')
  const surfaceContract = visualSurfaceContractAttributes({
    surface: activeLayout.surface,
    isBuiltin: isBuiltinOrigin,
    surfaceActive,
    hasLayoutOverride,
    hasUserAdjustments,
    hasButtonBindingOverrides,
    hasPresentation: Boolean(activeLayout.presentation),
    hasStyleOverrides: styleOverrides.length > 0,
    hasExplicitTokens,
    ...(explicitPalette ? {explicitPalette} : {}),
    dynamicDock: Boolean(dynamicDock)
  })
  const surfaceClass = classNames('visual-layout-surface', `visual-layout-surface-${surface}`, className)
  if (fatal || !root) {
    if (inactive) return null
    return <VisualLayoutFatalRecovery surface={surface} callbacks={mergedCallbacks} preview={localPreview} className={className} onRestore={restoreBuiltin} />
  }
  return (
    <div
      ref={surfaceRef}
      className={surfaceClass}
      data-dynamic-dock={dynamicDock || undefined}
      data-visual-layout={activeLayout.surface}
      data-layout-preview={localPreview || undefined}
      data-layout-recovery={activeRecovery || undefined}
      data-layout-palette={surfaceActive ? explicitPalette : undefined}
      {...surfaceContract}
      style={surfaceStyle}
    >
      {layoutAuthorized && !inactive && (activeLayout.presentation || styleOverrides.length > 0) ? (
        <LayoutPresentationBoundary key={layoutIdentity} presentation={activeLayout.presentation} styleOverrides={styleOverrides}>
          {activeLayout.presentation?.navigation ? (
            <LayoutNavigator config={activeLayout.presentation.navigation} guard={layoutGuard} preview={localPreview}>
              {content}
            </LayoutNavigator>
          ) : (
            content
          )}
        </LayoutPresentationBoundary>
      ) : (
        content
      )}
      {!inactive && !(standalonePluginPage && !showSafetyControls) && (
        <div className="visual-layout-safety" data-visual-slot="safety.rail" role="group" aria-label="播放页安全控条">
          {safetyContent}
          {activeRecovery && !localPreview && <VisualRecoveryControls surface={surface} callbacks={mergedCallbacks} onRestore={restoreBuiltin} showPlay={false} showBack={false} showRestore />}
          {(onCustomize || onReset) && !activeRecovery && (
            <div className="visual-layout-safety-actions" data-visual-slot="safety.actions">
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
      )}
    </div>
  )
}

class SingleTreeBoundary extends Component<{readonly resetKey: string; readonly fallback: ReactNode; readonly children?: ReactNode}, {failed: boolean}> {
  state = {failed: false}

  static getDerivedStateFromError() {
    return {failed: true}
  }

  componentDidUpdate(previous: {readonly resetKey: string}) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({failed: false})
  }

  render() {
    return this.state.failed ? <>{this.props.fallback}</> : <>{this.props.children}</>
  }
}

class LayoutTreeBoundary extends Component<{readonly resetKey: string; readonly fallback: ReactNode | null; readonly fatalFallback: ReactNode; readonly children?: ReactNode}, {failed: boolean}> {
  state = {failed: false}

  static getDerivedStateFromError() {
    return {failed: true}
  }

  componentDidUpdate(previous: {readonly resetKey: string}) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({failed: false})
  }

  render() {
    if (!this.state.failed) return <>{this.props.children}</>
    if (!this.props.fallback) return <>{this.props.fatalFallback}</>
    return (
      <SingleTreeBoundary resetKey={this.props.resetKey} fallback={this.props.fatalFallback}>
        {this.props.fallback}
      </SingleTreeBoundary>
    )
  }
}

function VisualLayoutTreeHost(props: VisualLayoutViewProps) {
  const fallbackBuiltin = useMemo(() => {
    if (!isValidLayoutDocument(props.layout)) return undefined
    return resolveTrustedBuiltinLayout(props.surface, props.layout?.surface, props.layoutRef)
  }, [props.layout, props.layoutRef, props.surface])
  const resetKey = `${props.layoutRef}:${props.snapshot?.revision ?? 0}:${props.layoutEntry?.reference ?? ''}:${props.layoutEntry?.digest ?? ''}`
  const fatalFallback = <VisualLayoutFatalRecovery surface={props.surface} callbacks={props.callbacks} preview={Boolean(props.preview || props.playback?.preview)} className={props.className} onRestore={() => restoreVisualBuiltin(props)} />
  const fallback = fallbackBuiltin ? <VisualLayoutViewBody {...props} layout={fallbackBuiltin.layout} layoutRef={fallbackBuiltin.layoutRef} layoutEntry={fallbackBuiltin.entry} origin="builtin-fallback" recovery="render" onRestoreBuiltin={() => restoreVisualBuiltin(props)} /> : null
  return (
    <LayoutTreeBoundary resetKey={resetKey} fallback={fallback} fatalFallback={fatalFallback}>
      <VisualLayoutViewBody {...props} />
    </LayoutTreeBoundary>
  )
}

function LiveVisualLayoutView(props: VisualLayoutViewProps) {
  const playback = useLiveVisualPlayback(props.callbacks)
  return (
    <VisualPlaybackProvider playback={playback}>
      <VisualLayoutTreeHost {...props} />
    </VisualPlaybackProvider>
  )
}

function LocalPreviewVisualLayoutView(props: VisualLayoutViewProps) {
  const playback = usePreviewVisualPlayback()
  return (
    <VisualPlaybackProvider playback={playback}>
      <VisualLayoutTreeHost {...props} />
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
        {...(props.appearance ? {appearance: props.appearance} : {})}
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
          <VisualLayoutTreeHost {...props} />
        </VisualPlaybackProvider>
      )
    }
    return <LocalPreviewVisualLayoutView {...props} />
  }
  if (props.playback) {
    return (
      <VisualPlaybackProvider playback={props.playback}>
        <VisualLayoutTreeHost {...props} />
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
  if (!resolved) {
    return <VisualLayoutView {...rest} layout={{schema: 1, surface, root: null as never}} layoutRef="builtin/unresolved" surface={surface} params={{}} recovery="invalid" onRestoreBuiltin={rest.onRestoreBuiltin} />
  }
  return <VisualLayoutView {...rest} snapshot={resolved.snapshot} layout={resolved.layout} layoutRef={resolved.layoutRef} surface={resolved.surface} params={resolved.params} appearance={resolved.appearance} composition={composition} override={resolved.override} layoutEntry={resolved.entry} origin={resolved.origin} />
}
