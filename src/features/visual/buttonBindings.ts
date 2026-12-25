import type {VisualComposition} from './compositionModel'
import {normalizeVisualComposition} from './compositionModel'
import {visualAdjustmentScopeChain, type VisualAdjustmentContext} from './layoutAdjustments'
import type {VisualLayoutNode} from './layout'
import {acceptRoles, explicitRegionChoice, hostControlOf, isContainerType, walkLayoutTree} from './layoutViewHelpers'
import {singleControlAction, resolveVisualRegionPlan, resolveHostSlotSpec, type VisualButtonActionState, type VisualHostCallbacks} from './controlRegistry'
import {
  BUTTON_ACTION_SPECS,
  BUTTON_EXTRA_ACTION_IDS,
  VISUAL_BUTTON_BINDING_MAX_PEERS,
  VISUAL_BUTTON_BINDING_WILDCARD_REF,
  buttonActionLabel,
  buttonActionsOverlap,
  computeButtonPositionFingerprint,
  getButtonActionSpec,
  inspectVisualButtonBindings,
  makeExtensionPositionId,
  makeRegionPositionId,
  normalizeButtonActionId,
  normalizeButtonBindingCompositionRef,
  normalizeButtonBindingLayoutRef,
  normalizeButtonBindingScope,
  normalizeButtonBindingSurface,
  type ButtonActionId,
  type ButtonBindingScopesInspectionReason,
  type ButtonExtraActionId,
  type ButtonPositionGroup,
  type ButtonPositionKind,
  type ButtonSubSlot,
  type VisualButtonBindingEntry,
  type VisualButtonBindingScopes
} from './buttonBindingsModel'
import type {VisualIntents, VisualSelectionSnapshot} from './rules'

export type ButtonSurfaceSupport = 'editable' | 'readonly' | 'not-applicable'

export type ButtonSurfaceSupportInfo = {
  readonly surface: string
  readonly support: ButtonSurfaceSupport
  readonly reason: string
}

/** Platform/surface support matrix derived from actual renderer & editor capabilities. */
export const BUTTON_BINDING_SURFACE_MATRIX: readonly ButtonSurfaceSupportInfo[] = Object.freeze([
  Object.freeze({surface: 'player', support: 'editable', reason: '完整播放页（桌面/平板，内置及插件布局）使用统一布局树渲染。'}),
  Object.freeze({surface: 'compact-player', support: 'editable', reason: '手机紧凑播放页（内置及插件布局）使用统一布局树渲染。'}),
  Object.freeze({surface: 'lyrics', support: 'editable', reason: '歌词播放页（内置及插件布局）使用统一布局树渲染。'}),
  Object.freeze({surface: 'immersive', support: 'editable', reason: '沉浸播放页使用相同布局机制时支持编辑。'}),
  Object.freeze({surface: 'large-screen', support: 'editable', reason: '车机/TV 完整播放页使用统一布局树（无音量按钮位）。'}),
  Object.freeze({surface: 'large-screen-dock', support: 'readonly', reason: '车机底部栏暂无独立按钮配置入口，保持只读。'}),
  Object.freeze({surface: 'player-bar', support: 'readonly', reason: '全局常驻播放栏跨页面共享且暂无独立配置入口，保持只读。'}),
  Object.freeze({surface: 'mini-player', support: 'readonly', reason: '迷你播放器暂无独立按钮配置入口，保持只读。'}),
  Object.freeze({surface: 'mini-player-window', support: 'readonly', reason: '独立迷你窗暂无独立按钮配置入口，保持只读。'}),
  Object.freeze({surface: 'floating-lyrics', support: 'not-applicable', reason: '桌面悬浮歌词为只读显示层，无标准交互按钮。'})
])

const SURFACE_SUPPORT_MAP: ReadonlyMap<string, ButtonSurfaceSupportInfo> = new Map(BUTTON_BINDING_SURFACE_MATRIX.map(item => [item.surface, item]))

export function getButtonBindingSurfaceSupport(surface: string): ButtonSurfaceSupportInfo {
  return SURFACE_SUPPORT_MAP.get(surface) ?? Object.freeze({surface, support: 'readonly', reason: '该表面尚未开放按钮配置。'})
}

export type ButtonCapabilitySnapshot = {
  /** Which actions have real host callbacks on this surface right now. */
  readonly supported: readonly ButtonActionId[]
  /** Temporarily unavailable actions (keep configured slot in disabled state). */
  readonly disabled?: Readonly<Partial<Record<ButtonActionId, string>>>
  /** Whether a real favorite callback exists for pageMenu fallback reachability. */
  readonly favoriteInMenuSupported?: boolean
  /** Whether a real pageMenu (`more`) trigger can be rendered on this surface. */
  readonly pageMenuSupported?: boolean
}

export type ResolvedButtonPosition = {
  readonly id: string
  readonly regionId: string
  readonly instancePath: string
  readonly anonymousAncestors: boolean
  readonly subSlot?: ButtonSubSlot
  readonly kind: ButtonPositionKind
  readonly group: ButtonPositionGroup
  readonly groupLabel: string
  readonly label: string
  readonly defaultAction: ButtonActionId | null
  readonly parentEffectiveAction: ButtonActionId | null
  readonly parentLink?: string
  readonly parentPeers?: readonly string[]
  readonly effectiveAction: ButtonActionId | null
  readonly fixedAction?: ButtonActionId
  readonly symmetric: boolean
  readonly placement?: 'before' | 'after'
  readonly slotIndex?: number
  readonly anchorRegionId?: string
  readonly fingerprint: string
  readonly source: 'default' | 'override' | 'inherited'
  readonly overrideScope?: string
  readonly swapped: boolean
  readonly link?: string
  readonly peers?: readonly string[]
  readonly disabled: boolean
  readonly disabledReason?: string
  readonly spaceCollapsed: boolean
  readonly pendingEmpty: boolean
  readonly order: number
}

export type ButtonBindingInvalidation = {
  readonly positionId: string
  readonly scope: string
  readonly action: ButtonActionId | null
  readonly reason: 'position_missing' | 'position_ambiguous' | 'fingerprint_mismatch' | 'action_unknown' | 'action_unavailable' | 'linked_rollback'
  readonly message: string
  readonly link?: string
}

export type ButtonSkippedRegion = {
  readonly regionId: string
  readonly reason: 'not_single_button' | 'aggregate_region' | 'stateful_widget' | 'ambiguous_region' | 'hidden'
  readonly message: string
}

export type ButtonCatalogEntry = {
  readonly id: ButtonActionId
  readonly group: ButtonActionSpecGroup
  readonly groupLabel: string
  readonly label: string
  readonly shortLabel: string
  readonly description: string
  readonly available: boolean
  readonly disabled: boolean
  readonly disabledReason?: string
  readonly occupiedBy: readonly string[]
  readonly duplicate: boolean
}

type ButtonActionSpecGroup = (typeof BUTTON_ACTION_SPECS)[number]['group']

export type ResolvedButtonBindings = {
  readonly validationContext?: ButtonBindingValidationContext
  readonly surface: string
  readonly support: ButtonSurfaceSupportInfo
  readonly scope: string
  readonly compositionRef: string
  readonly layoutRef: string
  readonly width: number
  readonly version: string
  readonly positions: readonly ResolvedButtonPosition[]
  readonly positionById: ReadonlyMap<string, ResolvedButtonPosition>
  readonly positionsByRegion: ReadonlyMap<string, readonly ResolvedButtonPosition[]>
  readonly pendingEmptySlots: readonly ResolvedButtonPosition[]
  readonly occupiedByAction: ReadonlyMap<ButtonActionId, readonly string[]>
  readonly legacyDuplicates: readonly ButtonActionId[]
  readonly menuReachableActions: readonly ButtonActionId[]
  readonly skippedRegions: readonly ButtonSkippedRegion[]
  readonly invalidated: readonly ButtonBindingInvalidation[]
  readonly actions: readonly ButtonCatalogEntry[]
  readonly hasOverrides: boolean
  readonly editable: boolean
  readonly pageMenuSupported?: boolean
  readonly favoriteInMenuSupported?: boolean
  readonly reason?: string
}

type ButtonHostContext = {
  readonly lyricsToggleOmitted?: boolean
  readonly snapshot?: VisualSelectionSnapshot
}

export type ButtonBindingValidationContext = ButtonHostContext & {
  readonly surface: string
  readonly layoutRoot: VisualLayoutNode
  readonly layoutRef: string
  readonly compositionRef?: string
  readonly scope?: string
  readonly platform?: string
  readonly device?: string
  readonly window?: string
  readonly width?: number
  readonly capabilities: ButtonCapabilitySnapshot
}

export type ResolveButtonBindingsInput = ButtonHostContext & {
  readonly surface: string
  readonly layoutRoot: VisualLayoutNode | undefined
  readonly layoutRef: string
  readonly compositionRef?: string
  readonly composition: VisualComposition
  readonly scope?: string
  readonly platform?: string
  readonly device?: string
  readonly window?: string
  readonly width?: number
  readonly capabilities: ButtonCapabilitySnapshot
  readonly isBuiltinLayout?: boolean
  readonly hostActionsSlotProvided?: boolean
}

export type ButtonBindingDraftState = {
  readonly intents: VisualIntents
  readonly composition: VisualComposition
}

export type AssignButtonActionCode =
  | 'noop'
  | 'assigned'
  | 'moved'
  | 'swapped'
  | 'cleared'
  | 'restored'
  | 'stale_context'
  | 'unsupported_surface'
  | 'position_missing'
  | 'position_unavailable'
  | 'fixed_position'
  | 'action_unknown'
  | 'action_unavailable'
  | 'ambiguous_source'
  | 'required_unreachable'
  | 'favorite_unreachable'
  | 'circular_menu_dependency'

export type AssignButtonActionResult<TState extends ButtonBindingDraftState = ButtonBindingDraftState> =
  | {
      readonly ok: true
      readonly changed: boolean
      readonly code: 'noop' | 'assigned' | 'moved' | 'swapped' | 'cleared' | 'restored'
      readonly state: TState
      readonly affectedPositions: readonly string[]
      readonly highlightPositions: readonly string[]
      readonly link?: string
    }
  | {
      readonly ok: false
      readonly code: Exclude<AssignButtonActionCode, 'noop' | 'assigned' | 'moved' | 'swapped' | 'cleared' | 'restored'>
      readonly reason: string
      readonly conflictPositions?: readonly string[]
    }

export type AssignButtonActionInput = {
  readonly positionId: string
  readonly actionId: ButtonActionId | (string & {}) | null
  readonly model: ResolvedButtonBindings
  /** Optional explicit source position when a legacy package contains duplicate occurrences of `actionId`. */
  readonly sourcePositionId?: string
  /** Stale-edit guards: if provided and mismatched with `model`, the operation is rejected with `stale_context`. */
  readonly expectedVersion?: string
  readonly expectedScope?: string
  readonly expectedCompositionRef?: string
  readonly expectedLayoutRef?: string
}

const POSITION_GROUP_LABELS: Readonly<Record<ButtonPositionGroup, string>> = Object.freeze({
  top: '顶部',
  meta: '曲目信息',
  transport: '播放控制',
  bottom: '底部操作',
  toolbar: '工具栏'
})

const REGION_LABELS: Readonly<Record<string, string>> = Object.freeze({
  'player.back': '左上角返回',
  'lyrics.back': '左上角返回',
  'player.favorite': '喜欢位置',
  'lyrics.favorite': '喜欢位置',
  'player.mode': '左下角模式',
  'lyrics.mode': '左下角模式',
  'player.queue': '右下角队列',
  'lyrics.queue': '右下角队列',
  'player.previous': '上一首',
  'player.primary': '中央主按钮',
  'player.next': '下一首',
  'player.lyrics_toggle': '歌词切换',
  'player.display_toggle': '歌词切换',
  'lyrics.lyrics_toggle': '歌词切换',
  'player.collapse': '收起按钮',
  'player.actions': '右上角更多',
  'lyrics.actions': '右上角更多',
  'player.transport#previous': '播控 · 上一首',
  'player.transport#playPause': '播控 · 播放/暂停',
  'player.transport#next': '播控 · 下一首',
  'player.controls#previous': '播控 · 上一首',
  'player.controls#playPause': '播控 · 播放/暂停',
  'player.controls#next': '播控 · 下一首'
})

const TOP_REGIONS = new Set(['player.back', 'lyrics.back', 'player.actions', 'lyrics.actions', 'player.favorite', 'lyrics.favorite'])
const BOTTOM_REGIONS = new Set(['player.mode', 'lyrics.mode', 'player.queue', 'lyrics.queue', 'player.lyrics_toggle', 'player.display_toggle', 'lyrics.lyrics_toggle', 'player.collapse'])
const TRANSPORT_REGIONS = new Set(['player.previous', 'player.primary', 'player.next', 'player.transport', 'player.controls'])
const AGGREGATE_SKIP_REGIONS = new Set([
  'player.toolbar',
  'lyrics.toolbar',
  'player.meta_actions',
  'player.commands',
  'player.overlay',
  'player.top',
  'lyrics.top',
  'player.lyrics_tools',
  'player.lyrics_chapter',
  'player.collection',
  'player.replace_video',
  'player.error',
  'player.lyrics_error',
  'player.lyrics_queue',
  'player.lyrics_progress',
  'player.lyrics_transport'
])

const TOUCH_TARGET_BUDGET_PX = 50
const TOP_TITLE_MIN_PX = 112
const TRANSPORT_MIN_PX = 156
const HORIZONTAL_PADDING_PX = 24
const MAX_EXTENSION_SLOTS_PER_ANCHOR = 2

const DEFAULT_SUPPORTED_ACTIONS: readonly ButtonActionId[] = Object.freeze(['back', 'more', 'favorite', 'queue', 'mode', 'previous', 'playPause', 'next', 'lyrics'])

export type ButtonHostSurfaceContract = {
  /** Whether the surface is actually mounted inside LyricsView (providing comments/playlist/download/share/lyricsEdit/lyricsBias). */
  readonly lyricsViewActions: boolean
  readonly pageMenu: boolean
  readonly back: boolean
  readonly favorite: boolean
  readonly queue: boolean
  readonly mode: boolean
  readonly transport: boolean
  readonly lyricsToggle: boolean
  readonly extraActions: readonly ButtonExtraActionId[]
}

const EMPTY_EXTRA_ACTIONS: readonly ButtonExtraActionId[] = Object.freeze([])

const LYRICS_VIEW_SURFACE_CONTRACT: ButtonHostSurfaceContract = Object.freeze({
  lyricsViewActions: true,
  pageMenu: true,
  back: true,
  favorite: true,
  queue: true,
  mode: true,
  transport: true,
  lyricsToggle: true,
  extraActions: BUTTON_EXTRA_ACTION_IDS
})

const LARGE_SCREEN_SURFACE_CONTRACT: ButtonHostSurfaceContract = Object.freeze({
  lyricsViewActions: false,
  pageMenu: false,
  back: true,
  favorite: true,
  queue: true,
  mode: true,
  transport: true,
  lyricsToggle: true,
  extraActions: EMPTY_EXTRA_ACTIONS
})

const UNSUPPORTED_HOST_CONTRACT: ButtonHostSurfaceContract = Object.freeze({
  lyricsViewActions: false,
  pageMenu: false,
  back: false,
  favorite: false,
  queue: false,
  mode: false,
  transport: false,
  lyricsToggle: false,
  extraActions: EMPTY_EXTRA_ACTIONS
})

const HOST_SURFACE_CONTRACTS: ReadonlyMap<string, ButtonHostSurfaceContract> = new Map([
  ['player', LYRICS_VIEW_SURFACE_CONTRACT],
  ['compact-player', LYRICS_VIEW_SURFACE_CONTRACT],
  ['lyrics', LYRICS_VIEW_SURFACE_CONTRACT],
  ['large-screen', LARGE_SCREEN_SURFACE_CONTRACT]
])

/** Shared host capability contract derived from actual renderer wiring (only App.tsx's LyricsView mounts extra actions & pageMenu). */
export function getButtonHostSurfaceContract(surface: string): ButtonHostSurfaceContract {
  return HOST_SURFACE_CONTRACTS.get(surface) ?? UNSUPPORTED_HOST_CONTRACT
}

function buildLyricsExtraActionState(runtime: VisualButtonActionState | undefined, hasTrack: boolean): VisualButtonActionState {
  const meta = {
    ...(runtime?.active !== undefined ? {active: runtime.active} : {}),
    ...(runtime?.busy !== undefined ? {busy: runtime.busy} : {}),
    ...(runtime?.label !== undefined ? {label: runtime.label} : {})
  }
  if (!hasTrack) {
    return Object.freeze({
      available: true,
      disabled: true,
      reason: runtime?.reason ?? '当前未播放歌曲',
      ...meta
    })
  }
  if (runtime?.available === false) {
    return Object.freeze({
      available: true,
      disabled: true,
      reason: runtime.reason ?? '当前歌曲暂不可用',
      ...meta
    })
  }
  if (runtime?.disabled) {
    return Object.freeze({
      available: true,
      disabled: true,
      ...(runtime.reason ? {reason: runtime.reason} : {}),
      ...meta
    })
  }
  return Object.freeze({available: true, disabled: false, ...meta})
}

function copyNormalizedRuntimeStates(runtimeStates: Readonly<Record<string, VisualButtonActionState | undefined>> | undefined): Record<string, VisualButtonActionState> {
  const out: Record<string, VisualButtonActionState> = {}
  if (!runtimeStates) return out
  for (const [key, state] of Object.entries(runtimeStates)) {
    const normalized = normalizeButtonActionId(key)
    if (!normalized || !state) continue
    out[normalized] = state
  }
  return out
}

/** Shared pure actionStates catalog for editor, preview and live playback.
 * Opens the six LyricsView extra actions only on surfaces wired to LyricsView,
 * converting temporary track-level unavailability to `disabled` so user bindings are never lost. */
export function buildHostButtonActionStates(
  surface: string,
  options: {
    readonly hasTrack?: boolean
    readonly runtimeStates?: Readonly<Record<string, VisualButtonActionState | undefined>>
  } = {}
): Readonly<Record<string, VisualButtonActionState>> {
  const hasTrack = options.hasTrack ?? true
  const contract = getButtonHostSurfaceContract(surface)
  const runtime = copyNormalizedRuntimeStates(options.runtimeStates)
  const out: Record<string, VisualButtonActionState> = {...runtime}
  if (contract.lyricsViewActions) {
    for (const actionId of contract.extraActions) {
      out[actionId] = buildLyricsExtraActionState(runtime[actionId], hasTrack)
    }
  }
  if (contract.favorite && !hasTrack && !out.favorite) {
    out.favorite = Object.freeze({available: true, disabled: true, reason: '当前未播放歌曲'})
  }
  return Object.freeze(out)
}

function addSupportedAction(supported: Set<ButtonActionId>, disabled: Partial<Record<ButtonActionId, string>>, id: ButtonActionId, ok: boolean, reason?: string) {
  if (!ok) return
  supported.add(id)
  if (reason) disabled[id] = reason
}

function applyCoreCapabilities(supported: Set<ButtonActionId>, disabled: Partial<Record<ButtonActionId, string>>, callbacks: VisualHostCallbacks | undefined, surface: string, hasTrack: boolean, pageMenuSupported: boolean) {
  const noTrackReason = hasTrack ? undefined : '当前未播放歌曲'
  const favoriteSurface = surface === 'player' || surface === 'compact-player' || surface === 'lyrics'
  const lyricsSurface = favoriteSurface || surface === 'large-screen' || surface === 'immersive'
  addSupportedAction(supported, disabled, 'back', Boolean(callbacks?.onBack ?? callbacks?.onExpand))
  addSupportedAction(supported, disabled, 'more', pageMenuSupported && surface !== 'floating-lyrics')
  addSupportedAction(supported, disabled, 'favorite', Boolean(callbacks?.onFavorite) || favoriteSurface, noTrackReason)
  addSupportedAction(supported, disabled, 'queue', true)
  addSupportedAction(supported, disabled, 'mode', true)
  addSupportedAction(supported, disabled, 'previous', true, noTrackReason)
  addSupportedAction(supported, disabled, 'playPause', true, noTrackReason)
  addSupportedAction(supported, disabled, 'next', true, noTrackReason)
  addSupportedAction(supported, disabled, 'lyrics', Boolean(callbacks?.onDisplayToggle) || lyricsSurface)
}

function applyActionHandlers(supported: Set<ButtonActionId>, disabled: Partial<Record<ButtonActionId, string>>, callbacks: VisualHostCallbacks | undefined) {
  if (!callbacks?.actionHandlers) return
  for (const [key, handler] of Object.entries(callbacks.actionHandlers)) {
    if (typeof handler !== 'function') continue
    const normalized = normalizeButtonActionId(key)
    if (!normalized) continue
    supported.add(normalized)
    const state = callbacks.actionStates?.[normalized]
    if (state?.disabled && state.reason) disabled[normalized] = state.reason
  }
}

function applyActionStates(supported: Set<ButtonActionId>, disabled: Partial<Record<ButtonActionId, string>>, actionStates: Readonly<Record<string, VisualButtonActionState | undefined>> | undefined) {
  if (!actionStates) return
  for (const [key, state] of Object.entries(actionStates)) {
    const normalized = normalizeButtonActionId(key)
    if (!normalized || !state) continue
    if (state.available === true) supported.add(normalized)
    if (state.available === false) supported.delete(normalized)
    if (state.disabled && state.reason) disabled[normalized] = state.reason
  }
}

function finalizeCapabilitySnapshot(supported: Set<ButtonActionId>, disabled: Partial<Record<ButtonActionId, string>>, favoriteInMenuSupported: boolean, pageMenuSupported: boolean): ButtonCapabilitySnapshot {
  return {
    supported: Object.freeze([...supported]),
    ...(Object.keys(disabled).length ? {disabled: Object.freeze(disabled)} : {}),
    favoriteInMenuSupported,
    pageMenuSupported
  }
}

export function deriveButtonCapabilitySnapshot(callbacks: VisualHostCallbacks | undefined, surface: string, options: {readonly hasTrack?: boolean; readonly pageMenuSupported?: boolean} = {}): ButtonCapabilitySnapshot {
  return deriveHostButtonCapabilities(surface, callbacks, options)
}

function applyContractCoreCapabilities(supported: Set<ButtonActionId>, disabled: Partial<Record<ButtonActionId, string>>, contract: ButtonHostSurfaceContract, callbacks: VisualHostCallbacks | undefined, hasTrack: boolean, pageMenuSupported: boolean) {
  const noTrackReason = hasTrack ? undefined : '当前未播放歌曲'
  addSupportedAction(supported, disabled, 'back', Boolean(callbacks?.onBack ?? callbacks?.onExpand) || contract.back)
  addSupportedAction(supported, disabled, 'more', pageMenuSupported)
  addSupportedAction(supported, disabled, 'favorite', Boolean(callbacks?.onFavorite) || contract.favorite, noTrackReason)
  addSupportedAction(supported, disabled, 'queue', Boolean(callbacks?.onQueue) || contract.queue)
  addSupportedAction(supported, disabled, 'mode', contract.mode)
  addSupportedAction(supported, disabled, 'previous', contract.transport, noTrackReason)
  addSupportedAction(supported, disabled, 'playPause', contract.transport, noTrackReason)
  addSupportedAction(supported, disabled, 'next', contract.transport, noTrackReason)
  addSupportedAction(supported, disabled, 'lyrics', Boolean(callbacks?.onDisplayToggle) || contract.lyricsToggle)
}

/** Shared capability snapshot builder for editor, preview and real playback backed by the real host contract. */
export function deriveHostButtonCapabilities(surface: string, callbacks: VisualHostCallbacks | undefined, options: {readonly hasTrack?: boolean; readonly pageMenuSupported?: boolean; readonly preview?: boolean} = {}): ButtonCapabilitySnapshot {
  const hasTrack = options.hasTrack ?? true
  const contract = getButtonHostSurfaceContract(surface)
  const pageMenuSupported = options.pageMenuSupported ?? (options.preview ? contract.pageMenu : Boolean(callbacks?.renderPageMenu))
  const supported = new Set<ButtonActionId>()
  const disabled: Partial<Record<ButtonActionId, string>> = {}
  const actionStates = buildHostButtonActionStates(surface, {hasTrack, runtimeStates: callbacks?.actionStates})
  if (options.preview) {
    applyContractCoreCapabilities(supported, disabled, contract, callbacks, hasTrack, pageMenuSupported)
  } else {
    applyCoreCapabilities(supported, disabled, callbacks, surface, hasTrack, pageMenuSupported)
  }
  applyActionHandlers(supported, disabled, callbacks)
  applyActionStates(supported, disabled, actionStates)
  const favoriteAvailable = Boolean(callbacks?.onFavorite) || (options.preview ? contract.favorite : false)
  return finalizeCapabilitySnapshot(supported, disabled, pageMenuSupported && favoriteAvailable, pageMenuSupported)
}

export function defaultButtonCapabilitySnapshot(): ButtonCapabilitySnapshot {
  return {supported: DEFAULT_SUPPORTED_ACTIONS, favoriteInMenuSupported: true, pageMenuSupported: true}
}

function compareText(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function rowHasRegion(row: VisualLayoutNode | undefined, predicate: (node: VisualLayoutNode) => boolean): boolean {
  if (!row || row.type !== 'row' || !row.children?.length) return false
  return row.children.some(child => !child.hidden && child.type === 'region' && predicate(child))
}

function isTitleRegionNode(node: VisualLayoutNode): boolean {
  return node.id === 'player.title' || node.id === 'lyrics.title' || acceptRoles(node.accept).includes('title')
}

function isTopBarRow(row: VisualLayoutNode | undefined): boolean {
  if (!row || row.type !== 'row') return false
  const hasBack = rowHasRegion(row, child => child.id === 'player.back' || child.id === 'lyrics.back')
  const hasTitle = rowHasRegion(row, isTitleRegionNode)
  return hasBack && hasTitle
}

function positionGroupFor(regionId: string, parentIds: readonly string[], parentRow: VisualLayoutNode | undefined): ButtonPositionGroup {
  if (parentIds.includes('player.topbar')) return 'top'
  if (parentIds.includes('player.meta_action_row') || parentIds.includes('player.meta')) return 'meta'
  if (parentIds.includes('player.dock_controls') || parentIds.includes('player.dock_track_group')) return 'bottom'
  if (parentIds.includes('player.dock_tools')) return 'toolbar'
  if (TOP_REGIONS.has(regionId)) {
    if (regionId === 'player.favorite' && !isTopBarRow(parentRow) && rowHasRegion(parentRow, child => child.id === 'player.meta_actions')) {
      return 'meta'
    }
    return 'top'
  }
  if (TRANSPORT_REGIONS.has(regionId)) return 'transport'
  if (BOTTOM_REGIONS.has(regionId)) return 'bottom'
  return 'toolbar'
}

function friendlyLabelFor(regionId: string, subSlot: ButtonSubSlot | undefined, group: ButtonPositionGroup): string {
  const key = subSlot ? `${regionId}#${subSlot}` : regionId
  if (Object.hasOwn(REGION_LABELS, key)) {
    if (regionId === 'player.favorite' && group === 'top') return '右上角按钮'
    return REGION_LABELS[key]
  }
  return `${POSITION_GROUP_LABELS[group]}按钮`
}

function isSymmetricContainer(row: VisualLayoutNode | undefined, regionId: string): boolean {
  if (!row) return false
  if (regionId === 'player.favorite' || regionId === 'player.back' || regionId === 'player.mode' || regionId === 'player.queue') {
    const children = row.children ?? []
    return children.some(child => Boolean(child.grow && child.grow > 0))
  }
  return false
}

type RawPositionCandidate = {
  readonly id: string
  readonly regionId: string
  readonly instancePath: string
  readonly anonymousAncestors: boolean
  readonly subSlot?: ButtonSubSlot
  readonly kind: ButtonPositionKind
  readonly group: ButtonPositionGroup
  readonly label: string
  readonly defaultAction: ButtonActionId | null
  readonly fixedAction?: ButtonActionId
  readonly symmetric: boolean
  readonly placement?: 'before' | 'after'
  readonly slotIndex?: number
  readonly anchorRegionId?: string
  readonly fingerprint: string
  readonly rowNode?: VisualLayoutNode
  readonly order: number
}

function countRegionOccurrences(root: VisualLayoutNode): Map<string, number> {
  const counts = new Map<string, number>()
  walkLayoutTree(
    root,
    node => {
      if (node.type === 'region' && node.id) counts.set(node.id, (counts.get(node.id) ?? 0) + 1)
    },
    {includeHidden: true}
  )
  return counts
}

function collectRowExtensionBudget(row: VisualLayoutNode | undefined, width: number, group: ButtonPositionGroup): number {
  if (!Number.isFinite(width) || width <= 0) return MAX_EXTENSION_SLOTS_PER_ANCHOR
  const children = row?.children ?? []
  const fixedButtons = children.filter(child => child.type === 'region' && !child.hidden && !isTitleRegionNode(child) && child.id !== 'player.transport' && child.id !== 'player.controls').length
  const reserve = group === 'top' ? TOP_TITLE_MIN_PX : TRANSPORT_MIN_PX
  const remaining = width - HORIZONTAL_PADDING_PX - reserve - fixedButtons * TOUCH_TARGET_BUDGET_PX
  return Math.max(0, Math.min(MAX_EXTENSION_SLOTS_PER_ANCHOR, Math.floor(remaining / TOUCH_TARGET_BUDGET_PX)))
}

function pushExtensionSlots(
  out: RawPositionCandidate[],
  anchor: {
    readonly regionId: string
    readonly instancePath: string
    readonly anonymousAncestors: boolean
    readonly group: ButtonPositionGroup
    readonly placement: 'before' | 'after'
    readonly labelBase: string
    readonly rowNode?: VisualLayoutNode
  },
  orderRef: {value: number}
) {
  for (let slotIndex = 1; slotIndex <= MAX_EXTENSION_SLOTS_PER_ANCHOR; slotIndex++) {
    const id = makeExtensionPositionId(anchor.regionId, anchor.placement, slotIndex)
    out.push({
      id,
      regionId: anchor.regionId,
      instancePath: anchor.instancePath,
      anonymousAncestors: anchor.anonymousAncestors,
      kind: 'empty-slot',
      group: anchor.group,
      label: slotIndex === 1 ? anchor.labelBase : `${anchor.labelBase} ${slotIndex}`,
      defaultAction: null,
      symmetric: false,
      placement: anchor.placement,
      slotIndex,
      anchorRegionId: anchor.regionId,
      fingerprint: computeButtonPositionFingerprint({
        regionId: anchor.regionId,
        kind: 'empty-slot',
        defaultAction: null,
        placement: anchor.placement,
        slotIndex
      }),
      ...(anchor.rowNode ? {rowNode: anchor.rowNode} : {}),
      order: orderRef.value++
    })
  }
}

function shouldExpandAnchor(regionId: string, group: ButtonPositionGroup, rowNode: VisualLayoutNode | undefined, surface: string): readonly ('before' | 'after')[] {
  if (!rowNode || rowNode.type !== 'row') return []
  if (surface === 'large-screen-dock' || surface === 'player-bar' || surface === 'mini-player') return []
  if (regionId === 'player.favorite' && (group === 'top' || rowNode.id === 'player.dock_track_group')) return ['after']
  if (regionId === 'player.actions' && group === 'top') return ['before']
  if (regionId === 'player.mode' && group === 'bottom') return ['before']
  if (regionId === 'player.queue' && group === 'bottom') return ['after']
  return []
}

type RegionVisitContext = {
  readonly parentRow: VisualLayoutNode | undefined
  readonly parentIds: readonly string[]
  readonly anonymousAncestors: boolean
  readonly regionCounts: ReadonlyMap<string, number>
  readonly surface: string
  readonly pageMenuSupported: boolean
  readonly out: RawPositionCandidate[]
  readonly skipped: ButtonSkippedRegion[]
  readonly orderRef: {value: number}
}

function pushAnchorExtensions(ctx: RegionVisitContext, regionId: string, instancePath: string, group: ButtonPositionGroup, targetPlacement: 'before' | 'after', labelBase: string) {
  const placements = shouldExpandAnchor(regionId, group, ctx.parentRow, ctx.surface)
  if (!placements.includes(targetPlacement)) return
  pushExtensionSlots(ctx.out, {regionId, instancePath, anonymousAncestors: ctx.anonymousAncestors, group, placement: targetPlacement, labelBase, ...(ctx.parentRow ? {rowNode: ctx.parentRow} : {})}, ctx.orderRef)
}

function appendMenuTriggerCandidate(ctx: RegionVisitContext, regionId: string, instancePath: string, group: ButtonPositionGroup, fixedAction: ButtonActionId | undefined) {
  if (!ctx.pageMenuSupported) {
    ctx.skipped.push(Object.freeze({regionId, reason: 'aggregate_region', message: '当前表面没有可用的更多菜单'}))
    return
  }
  pushAnchorExtensions(ctx, regionId, instancePath, group, 'before', '顶部扩展位')
  ctx.out.push({
    id: makeRegionPositionId(regionId, 'menuTrigger'),
    regionId,
    instancePath,
    anonymousAncestors: ctx.anonymousAncestors,
    subSlot: 'menuTrigger',
    kind: 'menu-trigger',
    group,
    label: friendlyLabelFor(regionId, 'menuTrigger', group),
    defaultAction: 'more',
    ...(fixedAction ? {fixedAction} : {}),
    symmetric: false,
    fingerprint: computeButtonPositionFingerprint({regionId, kind: 'menu-trigger', defaultAction: 'more', subSlot: 'menuTrigger'}),
    ...(ctx.parentRow ? {rowNode: ctx.parentRow} : {}),
    order: ctx.orderRef.value++
  })
}

function appendTransportCandidates(ctx: RegionVisitContext, regionId: string, instancePath: string, controls: readonly string[], fixedAction: ButtonActionId | undefined) {
  for (const control of controls) {
    const subSlot = control === 'previous' || control === 'next' ? control : 'playPause'
    ctx.out.push({
      id: makeRegionPositionId(regionId, subSlot),
      regionId,
      instancePath,
      anonymousAncestors: ctx.anonymousAncestors,
      subSlot,
      kind: 'composite-item',
      group: 'transport',
      label: friendlyLabelFor(regionId, subSlot, 'transport'),
      defaultAction: subSlot,
      ...(subSlot === 'playPause' && fixedAction ? {fixedAction} : {}),
      symmetric: false,
      fingerprint: computeButtonPositionFingerprint({regionId, kind: 'composite-item', defaultAction: subSlot, subSlot}),
      ...(ctx.parentRow ? {rowNode: ctx.parentRow} : {}),
      order: ctx.orderRef.value++
    })
  }
}

function appendSingleButtonCandidate(ctx: RegionVisitContext, regionId: string, instancePath: string, group: ButtonPositionGroup, defaultAction: ButtonActionId, fixedAction: ButtonActionId | undefined, withExtensions: boolean) {
  if (withExtensions) {
    pushAnchorExtensions(ctx, regionId, instancePath, group, 'before', group === 'bottom' ? '左侧扩展位' : '顶部扩展位')
  }
  ctx.out.push({
    id: makeRegionPositionId(regionId),
    regionId,
    instancePath,
    anonymousAncestors: ctx.anonymousAncestors,
    kind: 'single',
    group,
    label: friendlyLabelFor(regionId, undefined, group),
    defaultAction,
    ...(fixedAction ? {fixedAction} : {}),
    symmetric: isSymmetricContainer(ctx.parentRow, regionId),
    fingerprint: computeButtonPositionFingerprint({regionId, kind: 'single', defaultAction}),
    ...(ctx.parentRow ? {rowNode: ctx.parentRow} : {}),
    order: ctx.orderRef.value++
  })
  if (withExtensions) {
    const label = group === 'top' ? '右上扩展位' : '右侧扩展位'
    pushAnchorExtensions(ctx, regionId, instancePath, group, 'after', regionId === 'player.favorite' && group === 'bottom' ? '曲目旁扩展位' : label)
  }
}

function handleRegionNode(node: VisualLayoutNode, ctx: RegionVisitContext) {
  const regionId = node.id
  if (!regionId) return
  if (node.hidden) {
    ctx.skipped.push(Object.freeze({regionId, reason: 'hidden', message: '区域当前已隐藏'}))
    return
  }
  if ((ctx.regionCounts.get(regionId) ?? 0) > 1) {
    ctx.skipped.push(Object.freeze({regionId, reason: 'ambiguous_region', message: '存在多个同名区域，无法唯一定位'}))
    return
  }
  const accept = acceptRoles(node.accept)
  const plan = resolveVisualRegionPlan(regionId, accept, node.requiredAction)
  const instancePath = ctx.parentIds.join('/')
  const group = positionGroupFor(regionId, ctx.parentIds, ctx.parentRow)
  const fixedAction = node.requiredAction ? normalizeButtonActionId(node.requiredAction) : undefined

  if (plan?.kind === 'widget' || accept.includes('widget')) {
    ctx.skipped.push(Object.freeze({regionId, reason: 'stateful_widget', message: '独立小组件不支持替换为单个标准按钮'}))
    return
  }
  if (AGGREGATE_SKIP_REGIONS.has(regionId)) {
    ctx.skipped.push(Object.freeze({regionId, reason: 'aggregate_region', message: '聚合区域包含多项状态或控件'}))
    return
  }
  if (regionId === 'player.actions' || regionId === 'lyrics.actions') {
    appendMenuTriggerCandidate(ctx, regionId, instancePath, group, fixedAction)
    return
  }
  if (plan?.kind === 'transport') {
    appendTransportCandidates(ctx, regionId, instancePath, plan.controls, fixedAction)
    return
  }
  if (plan?.kind === 'control') {
    const defaultAction = singleControlAction(plan.control)
    if (!defaultAction) {
      ctx.skipped.push(Object.freeze({regionId, reason: 'not_single_button', message: '该控件不是单个标准按钮（如进度条或音量滑杆）'}))
      return
    }
    appendSingleButtonCandidate(ctx, regionId, instancePath, group, defaultAction, fixedAction, true)
    return
  }
  const slotSpec = resolveHostSlotSpec(regionId)
  const slotAction = slotSpec?.controls.length === 1 ? singleControlAction(slotSpec.controls[0]) : undefined
  if (slotAction) {
    appendSingleButtonCandidate(ctx, regionId, instancePath, group, slotAction, fixedAction, false)
    return
  }
  ctx.skipped.push(Object.freeze({regionId, reason: 'not_single_button', message: '该区域不是可编辑按钮'}))
}

function collectRawPositions(root: VisualLayoutNode, surface: string, pageMenuSupported: boolean): {readonly candidates: RawPositionCandidate[]; readonly skipped: ButtonSkippedRegion[]} {
  const regionCounts = countRegionOccurrences(root)
  const candidates: RawPositionCandidate[] = []
  const skipped: ButtonSkippedRegion[] = []
  const orderRef = {value: 0}

  const visit = (node: VisualLayoutNode, parentRow: VisualLayoutNode | undefined, parentIds: readonly string[], anonymousAncestors: boolean) => {
    if (node.hidden) {
      if (node.type === 'region' && node.id) skipped.push(Object.freeze({regionId: node.id, reason: 'hidden', message: '区域当前已隐藏'}))
      return
    }
    if (node.type === 'region') {
      handleRegionNode(node, {parentRow, parentIds, anonymousAncestors, regionCounts, surface, pageMenuSupported, out: candidates, skipped, orderRef})
      return
    }
    if (!isContainerType(node.type)) return
    const nodeId = typeof node.id === 'string' && node.id.length > 0 ? node.id : undefined
    const nextIds = nodeId ? [...parentIds, nodeId] : parentIds
    const nextAnonymous = anonymousAncestors || !nodeId
    const nextRow = node.type === 'row' ? node : parentRow
    for (const child of node.children ?? []) visit(child, nextRow, nextIds, nextAnonymous)
  }

  visit(root, undefined, [], false)
  return {candidates, skipped}
}

type ScopedOverrideCandidate = {
  readonly scope: string
  readonly compKey: string
  readonly layoutKey: string
  readonly priority: number
  readonly entry: VisualButtonBindingEntry
}

function buttonScopeChain(scope: string, context: VisualAdjustmentContext): readonly string[] {
  if (scope === 'global') return Object.freeze(['global'])
  const base = visualAdjustmentScopeChain(context)
  if (base.includes(scope)) return base
  return Object.freeze([...base, scope])
}

function mergeBucketOverrides(resolved: Map<string, ScopedOverrideCandidate>, scope: string, compKey: string, layoutKey: string, priority: number, byPosition: Readonly<Record<string, VisualButtonBindingEntry>> | undefined) {
  if (!byPosition) return
  for (const [positionId, entry] of Object.entries(byPosition)) {
    resolved.set(positionId, {scope, compKey, layoutKey, priority, entry})
  }
}

function isExcludedScopeKey(scope: string, compKey: string, layoutKey: string, excludeExact: {readonly scope: string; readonly compositionRef: string; readonly layoutRef: string} | undefined): boolean {
  return Boolean(excludeExact && scope === excludeExact.scope && compKey === excludeExact.compositionRef && layoutKey === excludeExact.layoutRef)
}

function mergeScopeLayoutOverrides(
  resolved: Map<string, ScopedOverrideCandidate>,
  scope: string,
  compKey: string,
  byLayout: Readonly<Record<string, Readonly<Record<string, VisualButtonBindingEntry>>>>,
  layoutRefs: readonly string[],
  excludeExact: {readonly scope: string; readonly compositionRef: string; readonly layoutRef: string} | undefined,
  priorityRef: {value: number}
) {
  for (const layoutKey of layoutRefs) {
    priorityRef.value++
    if (isExcludedScopeKey(scope, compKey, layoutKey, excludeExact)) continue
    mergeBucketOverrides(resolved, scope, compKey, layoutKey, priorityRef.value, byLayout[layoutKey])
  }
}

function effectiveOverrideMap(composition: VisualComposition, scope: string, context: VisualAdjustmentContext, compositionRef: string, surface: string, layoutRef: string, excludeExact?: {readonly scope: string; readonly compositionRef: string; readonly layoutRef: string}): Map<string, ScopedOverrideCandidate> {
  const tables = composition.buttonBindings
  const resolved = new Map<string, ScopedOverrideCandidate>()
  if (!tables) return resolved
  const compRefs = compositionRef === VISUAL_BUTTON_BINDING_WILDCARD_REF ? [VISUAL_BUTTON_BINDING_WILDCARD_REF] : [VISUAL_BUTTON_BINDING_WILDCARD_REF, compositionRef]
  const layoutRefs = layoutRef === VISUAL_BUTTON_BINDING_WILDCARD_REF ? [VISUAL_BUTTON_BINDING_WILDCARD_REF] : [VISUAL_BUTTON_BINDING_WILDCARD_REF, layoutRef]
  const priorityRef = {value: 0}
  for (const chainScope of buttonScopeChain(scope, context)) {
    const byComp = tables[chainScope]
    if (!byComp) continue
    for (const compKey of compRefs) {
      const byLayout = byComp[compKey]?.[surface]
      if (!byLayout) continue
      mergeScopeLayoutOverrides(resolved, chainScope, compKey, byLayout, layoutRefs, excludeExact, priorityRef)
    }
  }
  return resolved
}

function makeInvalidation(positionId: string, item: ScopedOverrideCandidate, reason: ButtonBindingInvalidation['reason'], message: string, link?: string): ButtonBindingInvalidation {
  return Object.freeze({positionId, scope: item.scope, action: item.entry.action, reason, message, ...(link ? {link} : {})})
}

function checkOverrideValidity(positionId: string, item: ScopedOverrideCandidate, candidateById: ReadonlyMap<string, RawPositionCandidate>, skippedByRegion: ReadonlyMap<string, ButtonSkippedRegion>, supportedActions: ReadonlySet<ButtonActionId>): ButtonBindingInvalidation | undefined {
  const link = item.entry.link
  const candidate = candidateById.get(positionId)
  if (!candidate) {
    const regionMatch = /^region:([^#]+)/.exec(positionId) ?? /^ext:([^+]+)/.exec(positionId)
    const skipped = regionMatch ? skippedByRegion.get(regionMatch[1]) : undefined
    const reason = skipped?.reason === 'ambiguous_region' ? 'position_ambiguous' : 'position_missing'
    const message = reason === 'position_ambiguous' ? '升级后位置存在重名歧义，已回退原布局' : '升级后原位置已移除，已回退原布局'
    return makeInvalidation(positionId, item, reason, message, link)
  }
  if (candidate.fingerprint !== item.entry.fingerprint) {
    return makeInvalidation(positionId, item, 'fingerprint_mismatch', '升级后位置语义发生变化，已回退原布局', link)
  }
  if (item.entry.action !== null) {
    const spec = getButtonActionSpec(item.entry.action)
    if (!spec) return makeInvalidation(positionId, item, 'action_unknown', '功能已下线或不受支持，已回退原布局', link)
    if (!supportedActions.has(item.entry.action)) {
      return makeInvalidation(positionId, item, 'action_unavailable', `当前表面暂不支持「${spec.label}」，已回退原布局`, link)
    }
  }
  if (!link && item.entry.peers?.length) {
    return makeInvalidation(positionId, item, 'linked_rollback', '关联的交换/移动配置已整体回退原布局')
  }
  return undefined
}

function hasValidRuntimePeerClique(positionId: string, item: ScopedOverrideCandidate, valid: ReadonlyMap<string, ScopedOverrideCandidate>, members: readonly string[]): boolean {
  const peers = item.entry.peers
  if (!peers || peers.length === 0 || peers.includes(positionId) || peers.length !== members.length - 1) return false
  return peers.every(peer => {
    const peerItem = valid.get(peer)
    return Boolean(peerItem && peerItem.entry.link === item.entry.link && peerItem.scope === item.scope && peerItem.compKey === item.compKey && peerItem.layoutKey === item.layoutKey && peerItem.entry.peers?.includes(positionId))
  })
}

function deleteBrokenLinksFromValid(valid: Map<string, ScopedOverrideCandidate>, brokenLinks: ReadonlySet<string>, invalidated: ButtonBindingInvalidation[]): boolean {
  let deleted = false
  for (const [positionId, item] of [...valid.entries()]) {
    const link = item.entry.link
    if (!link || !brokenLinks.has(link)) continue
    valid.delete(positionId)
    deleted = true
    invalidated.push(makeInvalidation(positionId, item, 'linked_rollback', '关联的交换/移动配置已整体回退原布局', link))
  }
  return deleted
}

function markInvalidRuntimeLinks(valid: ReadonlyMap<string, ScopedOverrideCandidate>, allByLink: ReadonlyMap<string, string[]>, brokenLinks: Set<string>): boolean {
  let marked = false
  for (const [positionId, item] of valid) {
    const link = item.entry.link
    if (!link || brokenLinks.has(link)) continue
    if (!hasValidRuntimePeerClique(positionId, item, valid, allByLink.get(link) ?? [])) {
      brokenLinks.add(link)
      marked = true
    }
  }
  return marked
}

function rollbackBrokenLinkGroups(valid: Map<string, ScopedOverrideCandidate>, allByLink: ReadonlyMap<string, string[]>, brokenLinks: Set<string>, invalidated: ButtonBindingInvalidation[]) {
  let changed = true
  while (changed) {
    changed = markInvalidRuntimeLinks(valid, allByLink, brokenLinks)
    if (!brokenLinks.size) continue
    if (deleteBrokenLinksFromValid(valid, brokenLinks, invalidated)) changed = true
  }
}

function validateOverrides(
  rawOverrides: ReadonlyMap<string, ScopedOverrideCandidate>,
  candidateById: ReadonlyMap<string, RawPositionCandidate>,
  skippedByRegion: ReadonlyMap<string, ButtonSkippedRegion>,
  supportedActions: ReadonlySet<ButtonActionId>
): {readonly valid: Map<string, ScopedOverrideCandidate>; readonly invalidated: ButtonBindingInvalidation[]} {
  const valid = new Map<string, ScopedOverrideCandidate>()
  const invalidated: ButtonBindingInvalidation[] = []
  const brokenLinks = new Set<string>()
  const allByLink = new Map<string, string[]>()

  for (const [positionId, item] of rawOverrides) {
    const link = item.entry.link
    if (link) {
      const list = allByLink.get(link) ?? []
      list.push(positionId)
      allByLink.set(link, list)
    }
    const invalid = checkOverrideValidity(positionId, item, candidateById, skippedByRegion, supportedActions)
    if (invalid) {
      invalidated.push(invalid)
      if (link) brokenLinks.add(link)
      continue
    }
    valid.set(positionId, item)
  }

  // Enforce complete symmetric clique integrity across linked swap/move groups to a fixed point.
  rollbackBrokenLinkGroups(valid, allByLink, brokenLinks, invalidated)
  return {valid, invalidated}
}

function modelVersionString(input: {readonly scope: string; readonly compositionRef: string; readonly surface: string; readonly layoutRef: string; readonly candidates: readonly RawPositionCandidate[]; readonly valid: ReadonlyMap<string, ScopedOverrideCandidate>; readonly supported: readonly ButtonActionId[]}): string {
  const sig = {
    s: input.scope,
    c: input.compositionRef,
    f: input.surface,
    l: input.layoutRef,
    p: input.candidates.map(item => `${item.id}:${item.fingerprint}:${item.defaultAction}`),
    o: [...input.valid.entries()].sort(([a], [b]) => compareText(a, b)).map(([k, v]) => `${k}=${v.entry.action ?? '_'}:${v.entry.link ?? ''}`),
    a: [...input.supported].sort(compareText)
  }
  const text = JSON.stringify(sig)
  let hash = 2166136261
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `m16:${(hash >>> 0).toString(36)}:${text.length.toString(36)}`
}

function resolveInvalidContextReason(normalizedSurface: string | undefined, normalizedScope: string | undefined, normalizedCompositionRef: string | undefined, normalizedLayoutRef: string | undefined): string | undefined {
  if (!normalizedSurface) return '页面标识无效，无法加载或编辑按钮配置。'
  if (!normalizedScope) return '作用域无效，无法加载或编辑按钮配置。'
  if (!normalizedCompositionRef) return '搭配标识无效，无法加载或编辑按钮配置。'
  if (!normalizedLayoutRef) return '布局标识无效，无法加载或编辑按钮配置。'
  return undefined
}

function resolvePositionSource(override: ScopedOverrideCandidate | undefined, scope: string): ResolvedButtonPosition['source'] {
  if (!override) return 'default'
  return override.scope === scope ? 'override' : 'inherited'
}

function resolveEmptyResolvedBindings(input: {
  readonly surface: string
  readonly support: ButtonSurfaceSupportInfo
  readonly scope: string
  readonly compositionRef: string
  readonly layoutRef: string
  readonly width: number
  readonly supported: readonly ButtonActionId[]
  readonly reason: string
}): ResolvedButtonBindings {
  return Object.freeze({
    surface: input.surface,
    support: input.support,
    scope: input.scope,
    compositionRef: input.compositionRef,
    layoutRef: input.layoutRef,
    width: input.width,
    version: modelVersionString({scope: input.scope, compositionRef: input.compositionRef, surface: input.surface, layoutRef: input.layoutRef, candidates: [], valid: new Map(), supported: input.supported}),
    positions: Object.freeze([]),
    positionById: new Map(),
    positionsByRegion: new Map(),
    pendingEmptySlots: Object.freeze([]),
    occupiedByAction: new Map(),
    legacyDuplicates: Object.freeze([]),
    menuReachableActions: Object.freeze([]),
    skippedRegions: Object.freeze([]),
    invalidated: Object.freeze([]),
    actions: Object.freeze([]),
    hasOverrides: false,
    editable: false,
    reason: input.reason
  })
}

function countExtensionUsage(candidates: readonly RawPositionCandidate[], valid: ReadonlyMap<string, ScopedOverrideCandidate>): {readonly byAnchor: Map<string, number>; readonly byRow: Map<VisualLayoutNode | string, number>} {
  const byAnchor = new Map<string, number>()
  const byRow = new Map<VisualLayoutNode | string, number>()
  for (const candidate of candidates) {
    if (candidate.kind !== 'empty-slot' || !candidate.anchorRegionId || !candidate.placement) continue
    const override = valid.get(candidate.id)
    if (!override || override.entry.action === null) continue
    const anchorKey = `${candidate.anchorRegionId}+${candidate.placement}`
    const rowKey = candidate.rowNode ?? candidate.group
    byAnchor.set(anchorKey, (byAnchor.get(anchorKey) ?? 0) + 1)
    byRow.set(rowKey, (byRow.get(rowKey) ?? 0) + 1)
  }
  return {byAnchor, byRow}
}

function evaluateEmptySlotLayout(
  candidate: RawPositionCandidate,
  effectiveAction: ButtonActionId | null,
  width: number,
  usage: {readonly byAnchor: ReadonlyMap<string, number>; readonly byRow: ReadonlyMap<VisualLayoutNode | string, number>},
  rowUsedBudget: Map<VisualLayoutNode | string, number>,
  activePendingByAnchor: Set<string>
): {readonly include: boolean; readonly spaceCollapsed: boolean; readonly pendingEmpty: boolean} {
  if (candidate.kind !== 'empty-slot' || !candidate.anchorRegionId || !candidate.placement) {
    return {include: true, spaceCollapsed: false, pendingEmpty: false}
  }
  const anchorKey = `${candidate.anchorRegionId}+${candidate.placement}`
  const rowKey = candidate.rowNode ?? candidate.group
  const rowBudget = collectRowExtensionBudget(candidate.rowNode, width, candidate.group)
  if (effectiveAction !== null) {
    const rowUsed = rowUsedBudget.get(rowKey) ?? 0
    rowUsedBudget.set(rowKey, rowUsed + 1)
    return {include: true, spaceCollapsed: width > 0 && rowUsed >= rowBudget, pendingEmpty: false}
  }
  const filledCount = usage.byAnchor.get(anchorKey) ?? 0
  const rowTotalFilled = usage.byRow.get(rowKey) ?? 0
  const canAddPending = !activePendingByAnchor.has(anchorKey) && filledCount < MAX_EXTENSION_SLOTS_PER_ANCHOR && (width <= 0 || rowTotalFilled < rowBudget)
  if (!canAddPending) return {include: false, spaceCollapsed: false, pendingEmpty: false}
  activePendingByAnchor.add(anchorKey)
  return {include: true, spaceCollapsed: false, pendingEmpty: true}
}

function buildResolvedPosition(
  candidate: RawPositionCandidate,
  override: ScopedOverrideCandidate | undefined,
  parentOverride: ScopedOverrideCandidate | undefined,
  scope: string,
  effectiveAction: ButtonActionId | null,
  slotState: {readonly spaceCollapsed: boolean; readonly pendingEmpty: boolean},
  supportedSet: ReadonlySet<ButtonActionId>,
  disabledMap: Readonly<Partial<Record<ButtonActionId, string>>>
): ResolvedButtonPosition {
  const parentEffectiveAction = parentOverride ? parentOverride.entry.action : candidate.defaultAction
  const disabledReason = effectiveAction ? disabledMap[effectiveAction] : undefined
  const disabled = Boolean(effectiveAction && (!supportedSet.has(effectiveAction) || disabledReason))
  return Object.freeze({
    id: candidate.id,
    regionId: candidate.regionId,
    instancePath: candidate.instancePath,
    anonymousAncestors: candidate.anonymousAncestors,
    ...(candidate.subSlot ? {subSlot: candidate.subSlot} : {}),
    kind: candidate.kind,
    group: candidate.group,
    groupLabel: POSITION_GROUP_LABELS[candidate.group],
    label: candidate.label,
    defaultAction: candidate.defaultAction,
    parentEffectiveAction,
    ...(parentOverride?.entry.link ? {parentLink: parentOverride.entry.link} : {}),
    ...(parentOverride?.entry.peers ? {parentPeers: parentOverride.entry.peers} : {}),
    effectiveAction,
    ...(candidate.fixedAction ? {fixedAction: candidate.fixedAction} : {}),
    symmetric: candidate.symmetric,
    ...(candidate.placement ? {placement: candidate.placement} : {}),
    ...(candidate.slotIndex !== undefined ? {slotIndex: candidate.slotIndex} : {}),
    ...(candidate.anchorRegionId ? {anchorRegionId: candidate.anchorRegionId} : {}),
    fingerprint: candidate.fingerprint,
    source: resolvePositionSource(override, scope),
    ...(override ? {overrideScope: override.scope} : {}),
    swapped: effectiveAction !== candidate.defaultAction,
    ...(override?.entry.link ? {link: override.entry.link} : {}),
    ...(override?.entry.peers ? {peers: override.entry.peers} : {}),
    disabled,
    ...(disabledReason ? {disabledReason} : {}),
    spaceCollapsed: slotState.spaceCollapsed,
    pendingEmpty: slotState.pendingEmpty,
    order: candidate.order
  })
}

function materializePositions(
  candidates: readonly RawPositionCandidate[],
  valid: ReadonlyMap<string, ScopedOverrideCandidate>,
  parentValid: ReadonlyMap<string, ScopedOverrideCandidate>,
  scope: string,
  width: number,
  supportedSet: ReadonlySet<ButtonActionId>,
  disabledMap: Readonly<Partial<Record<ButtonActionId, string>>>
): ResolvedButtonPosition[] {
  const usage = countExtensionUsage(candidates, valid)
  const rowUsedBudget = new Map<VisualLayoutNode | string, number>()
  const activePendingByAnchor = new Set<string>()
  const positions: ResolvedButtonPosition[] = []

  for (const candidate of candidates) {
    const override = valid.get(candidate.id)
    const effectiveAction = override ? override.entry.action : candidate.defaultAction
    const slotState = evaluateEmptySlotLayout(candidate, effectiveAction, width, usage, rowUsedBudget, activePendingByAnchor)
    if (!slotState.include) continue
    positions.push(buildResolvedPosition(candidate, override, parentValid.get(candidate.id), scope, effectiveAction, slotState, supportedSet, disabledMap))
  }
  return positions
}

function indexResolvedPositions(positions: readonly ResolvedButtonPosition[]) {
  const positionById = new Map<string, ResolvedButtonPosition>()
  const positionsByRegion = new Map<string, ResolvedButtonPosition[]>()
  const pendingEmptySlots: ResolvedButtonPosition[] = []
  const occupiedMutable = new Map<ButtonActionId, string[]>()
  const defaultCounts = new Map<ButtonActionId, number>()

  for (const pos of positions) {
    positionById.set(pos.id, pos)
    const list = positionsByRegion.get(pos.regionId) ?? []
    list.push(pos)
    positionsByRegion.set(pos.regionId, list)
    if (pos.pendingEmpty) pendingEmptySlots.push(pos)
    if (pos.effectiveAction && !pos.spaceCollapsed) {
      const occ = occupiedMutable.get(pos.effectiveAction) ?? []
      occ.push(pos.id)
      occupiedMutable.set(pos.effectiveAction, occ)
    }
    if (pos.defaultAction) defaultCounts.set(pos.defaultAction, (defaultCounts.get(pos.defaultAction) ?? 0) + 1)
  }

  const occupiedByAction = new Map<ButtonActionId, readonly string[]>()
  for (const [action, list] of occupiedMutable) occupiedByAction.set(action, Object.freeze(list))
  const legacyDuplicates = Object.freeze([...defaultCounts.entries()].filter(([, count]) => count > 1).map(([action]) => action))
  return {positionById, positionsByRegion, pendingEmptySlots, occupiedByAction, legacyDuplicates}
}

function buildButtonCatalogEntries(occupiedByAction: ReadonlyMap<ButtonActionId, readonly string[]>, supportedSet: ReadonlySet<ButtonActionId>, disabledMap: Readonly<Partial<Record<ButtonActionId, string>>>): ButtonCatalogEntry[] {
  return BUTTON_ACTION_SPECS.map(spec => {
    const occupied = occupiedByAction.get(spec.id) ?? Object.freeze([])
    const available = supportedSet.has(spec.id)
    const reason = available ? disabledMap[spec.id] : '当前表面无可用回调'
    return Object.freeze({
      id: spec.id,
      group: spec.group,
      groupLabel: spec.groupLabel,
      label: spec.label,
      shortLabel: spec.shortLabel,
      description: spec.description,
      available,
      disabled: !available || Boolean(disabledMap[spec.id]),
      ...(reason ? {disabledReason: reason} : {}),
      occupiedBy: occupied,
      duplicate: occupied.length > 1
    })
  })
}

function normalizeResolveScope(input: {readonly scope?: string; readonly device?: string; readonly platform?: string}): string {
  if (input.scope) return input.scope
  if (input.device) return input.device
  if (input.platform) return input.platform
  return 'global'
}

type ReachabilityMissing = 'back' | 'play' | 'pause' | 'favorite'

type ReachabilityFailure = {
  readonly ok: false
  readonly code: 'required_unreachable' | 'favorite_unreachable' | 'circular_menu_dependency'
  readonly missing: ReachabilityMissing
  readonly reason: string
}

type ReachabilityCheckInput = {
  readonly baselineCounts: ReadonlyMap<ButtonActionId, number>
  readonly visibleCounts: ReadonlyMap<ButtonActionId, number>
  readonly pageMenuSupported: boolean
  readonly favoriteInMenuSupported: boolean
  readonly moreUsable: boolean
  readonly hadFavoriteInMenu: boolean
}

function hasActionCount(counts: ReadonlyMap<ButtonActionId, number>, primary: ButtonActionId, fallback?: ButtonActionId): boolean {
  return (counts.get(primary) ?? 0) > 0 || (fallback ? (counts.get(fallback) ?? 0) > 0 : false)
}

function checkFinalReachability(input: ReachabilityCheckInput): {readonly ok: true} | ReachabilityFailure {
  if ((input.baselineCounts.get('back') ?? 0) > 0 && (input.visibleCounts.get('back') ?? 0) === 0) {
    return {ok: false, code: 'required_unreachable', missing: 'back', reason: '不能移除最后一个返回按钮，否则无法退出播放页。'}
  }
  const hadCanPlay = hasActionCount(input.baselineCounts, 'playPause', 'play')
  if (hadCanPlay && !hasActionCount(input.visibleCounts, 'playPause', 'play')) {
    return {ok: false, code: 'required_unreachable', missing: 'play', reason: '不能移除最后一个播放控制，否则无法开始播放。'}
  }
  const hadCanPause = hasActionCount(input.baselineCounts, 'playPause', 'pause')
  if (hadCanPause && !hasActionCount(input.visibleCounts, 'playPause', 'pause')) {
    return {ok: false, code: 'required_unreachable', missing: 'pause', reason: '不能移除最后一个暂停控制，否则无法暂停播放。'}
  }
  const hadFavorite = (input.baselineCounts.get('favorite') ?? 0) > 0 || input.hadFavoriteInMenu
  if (!hadFavorite || (input.visibleCounts.get('favorite') ?? 0) > 0) return {ok: true}
  if (input.pageMenuSupported === true && input.favoriteInMenuSupported === true && input.moreUsable) return {ok: true}
  if (input.hadFavoriteInMenu && (input.visibleCounts.get('more') ?? 0) === 0) {
    return {ok: false, code: 'circular_menu_dependency', missing: 'favorite', reason: '「喜欢」当前位于「更多」菜单内，请先放回「喜欢」按钮后再移除「更多」。'}
  }
  return {ok: false, code: 'favorite_unreachable', missing: 'favorite', reason: '移走「喜欢」前需要确保页面上有可用的「更多」菜单入口。'}
}

function countBaselineActions(items: readonly {readonly defaultAction: ButtonActionId | null}[], supportedSet: ReadonlySet<ButtonActionId>): Map<ButtonActionId, number> {
  const counts = new Map<ButtonActionId, number>()
  for (const item of items) {
    if (item.defaultAction && supportedSet.has(item.defaultAction)) {
      counts.set(item.defaultAction, (counts.get(item.defaultAction) ?? 0) + 1)
    }
  }
  return counts
}

function countVisibleActions(positions: readonly ResolvedButtonPosition[], getAction: (pos: ResolvedButtonPosition) => ButtonActionId | null, supportedSet: ReadonlySet<ButtonActionId>): Map<ButtonActionId, number> {
  const counts = new Map<ButtonActionId, number>()
  for (const pos of positions) {
    if (pos.spaceCollapsed) continue
    const action = getAction(pos)
    if (action && supportedSet.has(action)) counts.set(action, (counts.get(action) ?? 0) + 1)
  }
  return counts
}

function dropOverrideOrGroup(valid: Map<string, ScopedOverrideCandidate>, positionId: string, reason: ButtonBindingInvalidation['reason'], message: string, invalidated: ButtonBindingInvalidation[]): boolean {
  const item = valid.get(positionId)
  if (!item) return false
  if (!item.entry.link) {
    valid.delete(positionId)
    invalidated.push(makeInvalidation(positionId, item, reason, message))
    return true
  }
  const link = item.entry.link
  const members = [positionId, ...(item.entry.peers ?? [])]
  let dropped = false
  for (const id of members) {
    const member = valid.get(id)
    if (!member || member.entry.link !== link) continue
    valid.delete(id)
    invalidated.push(makeInvalidation(id, member, reason, id === positionId ? message : '关联的交换/移动配置已整体回退原布局', link))
    dropped = true
  }
  return dropped
}

function rollbackSpaceCollapsedLinkedGroups(positions: readonly ResolvedButtonPosition[], valid: Map<string, ScopedOverrideCandidate>, invalidated: ButtonBindingInvalidation[]): boolean {
  for (const pos of positions) {
    if (!pos.spaceCollapsed || pos.effectiveAction === null) continue
    const override = valid.get(pos.id)
    if (!override?.entry.link) continue
    return dropOverrideOrGroup(valid, pos.id, 'linked_rollback', '当前宽度空间不足，关联的交换/移动已临时回退原布局', invalidated)
  }
  return false
}

function compareEvictionCandidate(leftPos: ResolvedButtonPosition, leftOverride: ScopedOverrideCandidate, rightPos: ResolvedButtonPosition, rightOverride: ScopedOverrideCandidate): number {
  if (leftOverride.priority !== rightOverride.priority) return leftOverride.priority - rightOverride.priority
  const leftLinked = leftOverride.entry.link ? 1 : 0
  const rightLinked = rightOverride.entry.link ? 1 : 0
  if (leftLinked !== rightLinked) return leftLinked - rightLinked
  if (leftPos.order !== rightPos.order) return rightPos.order - leftPos.order
  return compareText(rightPos.id, leftPos.id)
}

function pickLowestPriorityOverride(group: readonly ResolvedButtonPosition[], valid: ReadonlyMap<string, ScopedOverrideCandidate>): string | undefined {
  let chosen: {pos: ResolvedButtonPosition; override: ScopedOverrideCandidate} | undefined
  for (const pos of group) {
    const override = valid.get(pos.id)
    if (!override) continue
    if (!chosen || compareEvictionCandidate(pos, override, chosen.pos, chosen.override) < 0) {
      chosen = {pos, override}
    }
  }
  return chosen?.pos.id
}

function groupVisiblePositionsByAction(positions: readonly ResolvedButtonPosition[]): Map<ButtonActionId, ResolvedButtonPosition[]> {
  const byAction = new Map<ButtonActionId, ResolvedButtonPosition[]>()
  for (const pos of positions) {
    if (pos.spaceCollapsed || !pos.effectiveAction) continue
    const list = byAction.get(pos.effectiveAction) ?? []
    list.push(pos)
    byAction.set(pos.effectiveAction, list)
  }
  return byAction
}

function findDuplicateActionConflictId(byAction: ReadonlyMap<ButtonActionId, readonly ResolvedButtonPosition[]>, defaultCounts: ReadonlyMap<ButtonActionId, number>, valid: ReadonlyMap<string, ScopedOverrideCandidate>): string | undefined {
  for (const [action, list] of byAction) {
    const allowed = Math.max(1, defaultCounts.get(action) ?? 0)
    if (list.length <= allowed) continue
    const target = pickLowestPriorityOverride(list, valid)
    if (target) return target
  }
  return undefined
}

function findSplitPlayConflictId(byAction: ReadonlyMap<ButtonActionId, readonly ResolvedButtonPosition[]>, defaultCounts: ReadonlyMap<ButtonActionId, number>, valid: ReadonlyMap<string, ScopedOverrideCandidate>): string | undefined {
  const playPauseList = byAction.get('playPause') ?? []
  if (!playPauseList.length) return undefined
  const defaultPlayPause = defaultCounts.get('playPause') ?? 0
  for (const split of ['play', 'pause'] as const) {
    const splitList = byAction.get(split) ?? []
    if (!splitList.length) continue
    if (defaultPlayPause > 0 && (defaultCounts.get(split) ?? 0) > 0) continue
    const overridden = [...playPauseList, ...splitList].filter(pos => valid.has(pos.id))
    const target = pickLowestPriorityOverride(overridden, valid)
    if (target) return target
  }
  return undefined
}

function findPostMergeConflictId(positions: readonly ResolvedButtonPosition[], defaultCounts: ReadonlyMap<ButtonActionId, number>, valid: ReadonlyMap<string, ScopedOverrideCandidate>): string | undefined {
  const byAction = groupVisiblePositionsByAction(positions)
  return findDuplicateActionConflictId(byAction, defaultCounts, valid) ?? findSplitPlayConflictId(byAction, defaultCounts, valid)
}

function matchesMissingBaseline(defaultAction: ButtonActionId | null, effectiveAction: ButtonActionId | null, missing: ReachabilityMissing): boolean {
  if (missing === 'back') return defaultAction === 'back' || effectiveAction === 'back'
  if (missing === 'play') return defaultAction === 'playPause' || defaultAction === 'play' || effectiveAction === 'playPause' || effectiveAction === 'play'
  if (missing === 'pause') return defaultAction === 'playPause' || defaultAction === 'pause' || effectiveAction === 'playPause' || effectiveAction === 'pause'
  return defaultAction === 'favorite' || defaultAction === 'more' || effectiveAction === 'favorite'
}

function findReachabilityCulpritId(positions: readonly ResolvedButtonPosition[], valid: ReadonlyMap<string, ScopedOverrideCandidate>, missing: ReachabilityMissing): string | undefined {
  const candidates = positions.filter(pos => valid.has(pos.id) && matchesMissingBaseline(pos.defaultAction, valid.get(pos.id)?.entry.action ?? null, missing))
  return pickLowestPriorityOverride(candidates, valid)
}

type NormalizedButtonBindingContext = {
  readonly surface: string
  readonly scope: string
  readonly compositionRef: string
  readonly layoutRef: string
  readonly width: number
  readonly supportedSet: ReadonlySet<ButtonActionId>
  readonly disabledMap: Readonly<Partial<Record<ButtonActionId, string>>>
  readonly pageMenuSupported: boolean
  readonly favoriteInMenuSupported: boolean
  readonly invalidContextReason: string | undefined
}

type StabilizeResolvedPositionsInput = {
  readonly candidates: readonly RawPositionCandidate[]
  readonly baselineCounts: ReadonlyMap<ButtonActionId, number>
  readonly valid: Map<string, ScopedOverrideCandidate>
  readonly parentValid: ReadonlyMap<string, ScopedOverrideCandidate>
  readonly scope: string
  readonly width: number
  readonly supportedSet: ReadonlySet<ButtonActionId>
  readonly disabledMap: Readonly<Partial<Record<ButtonActionId, string>>>
  readonly pageMenuSupported: boolean
  readonly favoriteInMenuSupported: boolean
  readonly invalidated: ButtonBindingInvalidation[]
}

function normalizeBindingContext(input: {
  readonly surface: string
  readonly layoutRef: string
  readonly compositionRef?: string
  readonly scope?: string
  readonly platform?: string
  readonly device?: string
  readonly window?: string
  readonly width?: number
  readonly capabilities: ButtonCapabilitySnapshot
}): NormalizedButtonBindingContext {
  const normalizedSurface = normalizeButtonBindingSurface(input.surface)
  const rawScope = normalizeResolveScope(input)
  const normalizedScope = normalizeButtonBindingScope(rawScope)
  const rawCompositionRef = input.compositionRef ?? VISUAL_BUTTON_BINDING_WILDCARD_REF
  const normalizedCompositionRef = normalizeButtonBindingCompositionRef(rawCompositionRef)
  const normalizedLayoutRef = normalizeButtonBindingLayoutRef(input.layoutRef)
  return {
    surface: normalizedSurface ?? input.surface,
    scope: normalizedScope ?? rawScope,
    compositionRef: normalizedCompositionRef ?? rawCompositionRef,
    layoutRef: normalizedLayoutRef ?? input.layoutRef,
    width: Number.isFinite(input.width) && (input.width ?? 0) > 0 ? Math.round(input.width!) : 0,
    supportedSet: new Set<ButtonActionId>(input.capabilities.supported),
    disabledMap: input.capabilities.disabled ?? {},
    pageMenuSupported: input.capabilities.pageMenuSupported === true,
    favoriteInMenuSupported: input.capabilities.favoriteInMenuSupported === true,
    invalidContextReason: resolveInvalidContextReason(normalizedSurface, normalizedScope, normalizedCompositionRef, normalizedLayoutRef)
  }
}

function buildScopeContext(scope: string, input: {readonly platform?: string; readonly device?: string; readonly window?: string}): VisualAdjustmentContext {
  if (scope === 'global') return {}
  return {
    ...(input.platform ? {platform: input.platform} : {}),
    ...(input.device ? {device: input.device} : {}),
    ...(input.window ? {window: input.window} : {})
  }
}

// Match the host's optional slot and existing region choices before counting
// actions. Keep the layout fingerprint stable for saved swaps and restores.
function visibleButtonCandidates(candidates: RawPositionCandidate[], host: ButtonHostContext, overrides: ReadonlyMap<string, ScopedOverrideCandidate>) {
  return candidates.flatMap(candidate => {
    const entry = host.snapshot?.byTarget[`region:${candidate.regionId}`]
    const choice = explicitRegionChoice(entry)
    if (choice === 'off' && !candidate.fixedAction && !overrides.has(candidate.id)) return []
    if (candidate.kind !== 'single') return [candidate]
    if (choice === 'host') {
      const control = hostControlOf(entry)
      const action = singleControlAction(control)
      if (action) return [{...candidate, defaultAction: action}]
    }
    if (host.lyricsToggleOmitted && candidate.defaultAction === 'lyrics' && !candidate.fixedAction && resolveHostSlotSpec(candidate.regionId)?.id === 'lyrics_toggle' && !overrides.has(candidate.id)) return []
    return [candidate]
  })
}

function collectAndValidateBindingOverrides(composition: VisualComposition, layoutRoot: VisualLayoutNode, ctx: NormalizedButtonBindingContext, scopeContext: VisualAdjustmentContext, host: ButtonHostContext) {
  const {candidates: rawCandidates, skipped} = collectRawPositions(layoutRoot, ctx.surface, ctx.pageMenuSupported)
  const rawOverrides = ctx.invalidContextReason ? new Map<string, ScopedOverrideCandidate>() : effectiveOverrideMap(composition, ctx.scope, scopeContext, ctx.compositionRef, ctx.surface, ctx.layoutRef)
  const candidateById = new Map(rawCandidates.map(item => [item.id, item]))
  const skippedByRegion = new Map(skipped.map(item => [item.regionId, item]))
  const {valid, invalidated} = validateOverrides(rawOverrides, candidateById, skippedByRegion, ctx.supportedSet)
  const candidates = visibleButtonCandidates(rawCandidates, host, valid)
  const baselineCounts = countBaselineActions(candidates, ctx.supportedSet)
  return {candidates, skipped, candidateById, skippedByRegion, valid, invalidated, baselineCounts}
}

function evaluateFinalReachability(input: {
  readonly baselineCounts: ReadonlyMap<ButtonActionId, number>
  readonly positions: readonly ResolvedButtonPosition[]
  readonly supportedSet: ReadonlySet<ButtonActionId>
  readonly disabledMap: Readonly<Partial<Record<ButtonActionId, string>>>
  readonly pageMenuSupported: boolean
  readonly favoriteInMenuSupported: boolean
}): {readonly ok: true} | ReachabilityFailure {
  const visibleCounts = countVisibleActions(input.positions, pos => pos.effectiveAction, input.supportedSet)
  const moreEnabled = input.pageMenuSupported && input.supportedSet.has('more') && !input.disabledMap.more
  const hadFavoriteInMenu = (input.baselineCounts.get('favorite') ?? 0) === 0 && moreEnabled && (input.baselineCounts.get('more') ?? 0) > 0 && input.favoriteInMenuSupported && input.supportedSet.has('favorite')
  return checkFinalReachability({
    baselineCounts: input.baselineCounts,
    visibleCounts,
    pageMenuSupported: input.pageMenuSupported,
    favoriteInMenuSupported: input.favoriteInMenuSupported,
    moreUsable: moreEnabled && (visibleCounts.get('more') ?? 0) > 0,
    hadFavoriteInMenu
  })
}

function countDefaultActions(candidates: readonly RawPositionCandidate[]): Map<ButtonActionId, number> {
  const defaultCounts = new Map<ButtonActionId, number>()
  for (const candidate of candidates) {
    if (candidate.defaultAction) defaultCounts.set(candidate.defaultAction, (defaultCounts.get(candidate.defaultAction) ?? 0) + 1)
  }
  return defaultCounts
}

function tryRollbackStabilizationConflict(positions: readonly ResolvedButtonPosition[], defaultCounts: ReadonlyMap<ButtonActionId, number>, input: StabilizeResolvedPositionsInput): boolean {
  if (rollbackSpaceCollapsedLinkedGroups(positions, input.valid, input.invalidated)) return true
  const conflictId = findPostMergeConflictId(positions, defaultCounts, input.valid)
  if (conflictId && dropOverrideOrGroup(input.valid, conflictId, 'linked_rollback', '与更高作用域的按钮配置冲突，已回退原布局', input.invalidated)) return true
  const reachability = evaluateFinalReachability({
    baselineCounts: input.baselineCounts,
    positions,
    supportedSet: input.supportedSet,
    disabledMap: input.disabledMap,
    pageMenuSupported: input.pageMenuSupported,
    favoriteInMenuSupported: input.favoriteInMenuSupported
  })
  if (reachability.ok) return false
  const culpritId = findReachabilityCulpritId(positions, input.valid, reachability.missing)
  return Boolean(culpritId && dropOverrideOrGroup(input.valid, culpritId, 'linked_rollback', reachability.reason, input.invalidated))
}

function stabilizeResolvedPositions(input: StabilizeResolvedPositionsInput): ResolvedButtonPosition[] {
  const defaultCounts = countDefaultActions(input.candidates)
  const maxSteps = input.valid.size + 1

  for (let step = 0; step < maxSteps; step++) {
    const positions = materializePositions(input.candidates, input.valid, input.parentValid, input.scope, input.width, input.supportedSet, input.disabledMap)
    if (!input.valid.size) return positions
    if (!tryRollbackStabilizationConflict(positions, defaultCounts, input)) return positions
  }
  return materializePositions(input.candidates, input.valid, input.parentValid, input.scope, input.width, input.supportedSet, input.disabledMap)
}

function computeMenuReachableActions(occupiedByAction: ReadonlyMap<ButtonActionId, readonly string[]>, ctx: NormalizedButtonBindingContext): readonly ButtonActionId[] {
  // Menu-reachable fallback: when `favorite` is not directly visible on a primary button
  // and a real enabled `more` trigger IS mounted/configured, expose `favorite` inside `pageMenu`.
  const hasDirectFavorite = (occupiedByAction.get('favorite')?.length ?? 0) > 0
  const hasMoreMounted = ctx.pageMenuSupported && ctx.supportedSet.has('more') && !ctx.disabledMap.more && (occupiedByAction.get('more')?.length ?? 0) > 0
  if (!hasDirectFavorite && hasMoreMounted && ctx.favoriteInMenuSupported && ctx.supportedSet.has('favorite')) {
    return Object.freeze(['favorite'])
  }
  return Object.freeze([])
}

/** Shared pure resolver consumed by the settings panel, preview and real playback. */
export function resolveButtonBindings(input: ResolveButtonBindingsInput): ResolvedButtonBindings {
  const ctx = normalizeBindingContext(input)
  const support = getButtonBindingSurfaceSupport(ctx.surface)
  const editable = !ctx.invalidContextReason && support.support === 'editable' && Boolean(input.layoutRoot)

  if (!input.layoutRoot) {
    return resolveEmptyResolvedBindings({
      surface: ctx.surface,
      support,
      scope: ctx.scope,
      compositionRef: ctx.compositionRef,
      layoutRef: ctx.layoutRef,
      width: ctx.width,
      supported: input.capabilities.supported,
      reason: ctx.invalidContextReason ?? '布局尚未加载'
    })
  }

  const scopeContext = buildScopeContext(ctx.scope, input)
  const {candidates, skipped, candidateById, skippedByRegion, valid, invalidated, baselineCounts} = collectAndValidateBindingOverrides(input.composition, input.layoutRoot, ctx, scopeContext, input)
  const parentRawOverrides = ctx.invalidContextReason ? new Map<string, ScopedOverrideCandidate>() : effectiveOverrideMap(input.composition, ctx.scope, scopeContext, ctx.compositionRef, ctx.surface, ctx.layoutRef, {scope: ctx.scope, compositionRef: ctx.compositionRef, layoutRef: ctx.layoutRef})
  const {valid: parentValid} = validateOverrides(parentRawOverrides, candidateById, skippedByRegion, ctx.supportedSet)

  if (parentValid.size) {
    stabilizeResolvedPositions({
      candidates,
      baselineCounts,
      valid: parentValid,
      parentValid: new Map(),
      scope: ctx.scope,
      width: ctx.width,
      supportedSet: ctx.supportedSet,
      disabledMap: ctx.disabledMap,
      pageMenuSupported: ctx.pageMenuSupported,
      favoriteInMenuSupported: ctx.favoriteInMenuSupported,
      invalidated: []
    })
  }

  const positions = stabilizeResolvedPositions({
    candidates,
    baselineCounts,
    valid,
    parentValid,
    scope: ctx.scope,
    width: ctx.width,
    supportedSet: ctx.supportedSet,
    disabledMap: ctx.disabledMap,
    pageMenuSupported: ctx.pageMenuSupported,
    favoriteInMenuSupported: ctx.favoriteInMenuSupported,
    invalidated
  })
  const {positionById, positionsByRegion, pendingEmptySlots, occupiedByAction, legacyDuplicates} = indexResolvedPositions(positions)
  const menuReachableActions = computeMenuReachableActions(occupiedByAction, ctx)
  const actions = buildButtonCatalogEntries(occupiedByAction, ctx.supportedSet, ctx.disabledMap)
  const version = modelVersionString({scope: ctx.scope, compositionRef: ctx.compositionRef, surface: ctx.surface, layoutRef: ctx.layoutRef, candidates, valid, supported: input.capabilities.supported})

  return Object.freeze({
    surface: ctx.surface,
    support,
    scope: ctx.scope,
    compositionRef: ctx.compositionRef,
    layoutRef: ctx.layoutRef,
    width: ctx.width,
    version,
    validationContext: {snapshot: input.snapshot, lyricsToggleOmitted: input.lyricsToggleOmitted, surface: ctx.surface, layoutRoot: input.layoutRoot, layoutRef: ctx.layoutRef, compositionRef: ctx.compositionRef, scope: ctx.scope, ...scopeContext, width: ctx.width, capabilities: input.capabilities},
    positions: Object.freeze(positions),
    positionById,
    positionsByRegion,
    pendingEmptySlots: Object.freeze(pendingEmptySlots),
    occupiedByAction,
    legacyDuplicates,
    menuReachableActions,
    skippedRegions: Object.freeze(skipped),
    invalidated: Object.freeze(invalidated),
    actions: Object.freeze(actions),
    hasOverrides: valid.size > 0,
    editable,
    pageMenuSupported: ctx.pageMenuSupported,
    favoriteInMenuSupported: ctx.favoriteInMenuSupported,
    ...(editable ? {} : {reason: ctx.invalidContextReason ?? support.reason})
  })
}

/** Shared final-reachability validator for imports when a concrete layout is available. */
export function validateButtonBindingsForImport(composition: VisualComposition, context: ButtonBindingValidationContext): {readonly ok: true} | {readonly ok: false; readonly code: 'required_unreachable' | 'favorite_unreachable' | 'circular_menu_dependency'; readonly reason: string} {
  const ctx = normalizeBindingContext(context)
  if (ctx.invalidContextReason) return {ok: true}
  const scopeContext = buildScopeContext(ctx.scope, context)
  const {candidates, valid, baselineCounts} = collectAndValidateBindingOverrides(composition, context.layoutRoot, ctx, scopeContext, context)
  const positions = materializePositions(candidates, valid, new Map(), ctx.scope, ctx.width, ctx.supportedSet, ctx.disabledMap)
  const reachability = evaluateFinalReachability({
    baselineCounts,
    positions,
    supportedSet: ctx.supportedSet,
    disabledMap: ctx.disabledMap,
    pageMenuSupported: ctx.pageMenuSupported,
    favoriteInMenuSupported: ctx.favoriteInMenuSupported
  })
  return reachability.ok ? {ok: true} : {ok: false, code: reachability.code, reason: reachability.reason}
}

function cloneBindingTable(table: VisualButtonBindingScopes | undefined): Record<string, Record<string, Record<string, Record<string, Record<string, VisualButtonBindingEntry>>>>> {
  const out: Record<string, Record<string, Record<string, Record<string, Record<string, VisualButtonBindingEntry>>>>> = {}
  if (!table) return out
  for (const [scope, byComp] of Object.entries(table)) {
    const cOut: Record<string, Record<string, Record<string, Record<string, VisualButtonBindingEntry>>>> = {}
    for (const [comp, bySurface] of Object.entries(byComp)) {
      const sOut: Record<string, Record<string, Record<string, VisualButtonBindingEntry>>> = {}
      for (const [surface, byLayout] of Object.entries(bySurface)) {
        const lOut: Record<string, Record<string, VisualButtonBindingEntry>> = {}
        for (const [layout, byPos] of Object.entries(byLayout)) {
          lOut[layout] = {...byPos}
        }
        sOut[surface] = lOut
      }
      cOut[comp] = sOut
    }
    out[scope] = cOut
  }
  return out
}

function pruneRecordIfEmpty(record: Record<string, Record<string, unknown>>) {
  for (const [key, child] of Object.entries(record)) {
    if (!Object.keys(child).length) delete record[key]
  }
}

function pruneSurfaceBranches(bySurface: Record<string, Record<string, Record<string, VisualButtonBindingEntry>>>) {
  for (const byLayout of Object.values(bySurface)) pruneRecordIfEmpty(byLayout)
  pruneRecordIfEmpty(bySurface)
}

function pruneEmptyBranches(table: Record<string, Record<string, Record<string, Record<string, Record<string, VisualButtonBindingEntry>>>>>) {
  for (const byComp of Object.values(table)) {
    for (const bySurface of Object.values(byComp)) pruneSurfaceBranches(bySurface)
    pruneRecordIfEmpty(byComp)
  }
  pruneRecordIfEmpty(table)
}

function makeLinkId(model: ResolvedButtonBindings, positions: readonly string[], actions?: ReadonlyMap<string, ButtonActionId | null>): string {
  const sorted = [...positions].sort(compareText)
  const mapping = actions ? sorted.map(id => `${id}=${actions.get(id) ?? '_'}`).join(',') : sorted.join(',')
  const seed = `${model.scope}|${model.compositionRef}|${model.surface}|${model.layoutRef}|${mapping}`
  let hash = 2166136261
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `sw_${(hash >>> 0).toString(36)}`
}

function parentActionOf(position: ResolvedButtonPosition): ButtonActionId | null {
  return position.parentEffectiveAction
}

function ensureBucket(table: Record<string, Record<string, Record<string, Record<string, Record<string, VisualButtonBindingEntry>>>>>, model: ResolvedButtonBindings): Record<string, VisualButtonBindingEntry> {
  table[model.scope] ??= {}
  table[model.scope][model.compositionRef] ??= {}
  table[model.scope][model.compositionRef][model.surface] ??= {}
  table[model.scope][model.compositionRef][model.surface][model.layoutRef] ??= {}
  return table[model.scope][model.compositionRef][model.surface][model.layoutRef]
}

function writePositionEntry(table: Record<string, Record<string, Record<string, Record<string, Record<string, VisualButtonBindingEntry>>>>>, model: ResolvedButtonBindings, position: ResolvedButtonPosition, action: ButtonActionId | null, linkMeta?: {readonly link: string; readonly peers: readonly string[]}) {
  const bucket = ensureBucket(table, model)
  bucket[position.id] = Object.freeze({
    action,
    fingerprint: position.fingerprint,
    ...(linkMeta ? {link: linkMeta.link, peers: Object.freeze([...linkMeta.peers].sort(compareText))} : {})
  })
}

function findOccupiedConflicts(model: ResolvedButtonBindings, targetId: string, actionId: ButtonActionId): readonly ResolvedButtonPosition[] {
  const conflicts: ResolvedButtonPosition[] = []
  for (const pos of model.positions) {
    if (pos.id === targetId || pos.spaceCollapsed || !pos.effectiveAction) continue
    if (buttonActionsOverlap(pos.effectiveAction, actionId)) conflicts.push(pos)
  }
  return conflicts
}

function bindingWriteFailure(reason: ButtonBindingScopesInspectionReason): AssignFailure {
  if (reason === 'unsafe') return {ok: false, code: 'position_unavailable', reason: '按钮配置包含无效字段，未保存修改。'}
  if (reason === 'invalid_action') return {ok: false, code: 'action_unknown', reason: '按钮配置包含未知功能，未保存修改。'}
  if (reason === 'invalid_entry') return {ok: false, code: 'position_unavailable', reason: '按钮配置条目格式无效，未保存修改。'}
  return {ok: false, code: 'position_unavailable', reason: '按钮配置数量超出上限，请先恢复部分配置后再试。'}
}

function tryApplyCompositionBindings<TState extends ButtonBindingDraftState>(
  state: TState,
  table: Record<string, Record<string, Record<string, Record<string, Record<string, VisualButtonBindingEntry>>>>>
): {readonly ok: true; readonly state: TState} | {readonly ok: false; readonly reason: ButtonBindingScopesInspectionReason} {
  pruneEmptyBranches(table)
  const hasEntries = Object.keys(table).length > 0
  if (!hasEntries) {
    const composition = normalizeVisualComposition({...state.composition, buttonBindings: undefined})
    return {ok: true, state: {...state, composition}}
  }
  const inspected = inspectVisualButtonBindings(table)
  if (!inspected.ok) return {ok: false, reason: inspected.reason}
  const composition = normalizeVisualComposition({...state.composition, buttonBindings: inspected.value})
  return {ok: true, state: {...state, composition}}
}

type AssignFailure = {
  readonly ok: false
  readonly code: Exclude<AssignButtonActionCode, 'noop' | 'assigned' | 'moved' | 'swapped' | 'cleared' | 'restored'>
  readonly reason: string
  readonly conflictPositions?: readonly string[]
}

function isStaleAssignContext(input: AssignButtonActionInput): boolean {
  const {model} = input
  return (
    (input.expectedVersion !== undefined && input.expectedVersion !== model.version) ||
    (input.expectedScope !== undefined && input.expectedScope !== model.scope) ||
    (input.expectedCompositionRef !== undefined && input.expectedCompositionRef !== model.compositionRef) ||
    (input.expectedLayoutRef !== undefined && input.expectedLayoutRef !== model.layoutRef)
  )
}

function validateAssignContext(input: AssignButtonActionInput): {readonly ok: true; readonly target: ResolvedButtonPosition} | AssignFailure {
  if (!input.model.editable) {
    return {ok: false, code: 'unsupported_surface', reason: input.model.reason ?? '当前表面不支持编辑按钮。'}
  }
  if (isStaleAssignContext(input)) {
    return {ok: false, code: 'stale_context', reason: '搭配、作用域或草稿已变化，请刷新后再试。'}
  }
  const target = input.model.positionById.get(input.positionId)
  if (!target) return {ok: false, code: 'position_missing', reason: '未找到该按钮位置，请重新选择。'}
  return {ok: true, target}
}

function normalizeRequestedAction(rawAction: AssignButtonActionInput['actionId']): {readonly ok: true; readonly action: ButtonActionId | null} | AssignFailure {
  if (rawAction === null) return {ok: true, action: null}
  const normalized = normalizeButtonActionId(rawAction)
  if (!normalized) return {ok: false, code: 'action_unknown', reason: '不支持的操作类型。'}
  return {ok: true, action: normalized}
}

function validateTargetAndActionAvailability(model: ResolvedButtonBindings, target: ResolvedButtonPosition, nextAction: ButtonActionId | null): AssignFailure | undefined {
  if (target.fixedAction && nextAction !== target.fixedAction) {
    return {ok: false, code: 'fixed_position', reason: `该位置固定为「${buttonActionLabel(target.fixedAction)}」，不能更换。`}
  }
  if (nextAction === null) return undefined
  const catalog = model.actions.find(item => item.id === nextAction)
  if (!catalog?.available) {
    return {ok: false, code: 'action_unavailable', reason: `当前表面不支持「${buttonActionLabel(nextAction)}」。`}
  }
  return undefined
}

function selectSwapPartner(conflicts: readonly ResolvedButtonPosition[], actionId: ButtonActionId, sourcePositionId: string | undefined): {readonly ok: true; readonly partner: ResolvedButtonPosition | undefined} | AssignFailure {
  if (conflicts.length === 0) return {ok: true, partner: undefined}
  if (conflicts.length === 1) return {ok: true, partner: conflicts[0]}
  const conflictPositions = Object.freeze(conflicts.map(item => item.id))
  if (!sourcePositionId) {
    return {
      ok: false,
      code: 'ambiguous_source',
      reason: `当前布局中有多处「${buttonActionLabel(actionId)}」，请先选择要交换的位置。`,
      conflictPositions
    }
  }
  const partner = conflicts.find(item => item.id === sourcePositionId)
  if (!partner) {
    return {
      ok: false,
      code: 'ambiguous_source',
      reason: '所选来源位置不再包含该功能，请重新选择。',
      conflictPositions
    }
  }
  return {ok: true, partner}
}

function computeCandidateAssignments(
  model: ResolvedButtonBindings,
  target: ResolvedButtonPosition,
  nextAction: ButtonActionId | null,
  sourcePositionId: string | undefined
): {readonly ok: true; readonly kind: 'assigned' | 'moved' | 'swapped' | 'cleared'; readonly partner?: ResolvedButtonPosition; readonly nextActions: Map<string, ButtonActionId | null>} | AssignFailure {
  const nextActions = new Map<string, ButtonActionId | null>()
  for (const pos of model.positions) nextActions.set(pos.id, pos.effectiveAction)
  if (nextAction === null) {
    nextActions.set(target.id, null)
    return {ok: true, kind: 'cleared', nextActions}
  }
  const partnerChoice = selectSwapPartner(findOccupiedConflicts(model, target.id, nextAction), nextAction, sourcePositionId)
  if (!partnerChoice.ok) return partnerChoice
  const partner = partnerChoice.partner
  if (!partner) {
    nextActions.set(target.id, nextAction)
    return {ok: true, kind: 'assigned', nextActions}
  }
  if (partner.fixedAction && target.effectiveAction !== partner.fixedAction) {
    return {ok: false, code: 'fixed_position', reason: `「${partner.label}」固定为「${buttonActionLabel(partner.fixedAction)}」，不能交换。`}
  }
  nextActions.set(target.id, nextAction)
  nextActions.set(partner.id, target.effectiveAction)
  return {ok: true, kind: target.effectiveAction === null ? 'moved' : 'swapped', partner, nextActions}
}

function isActionTakenByOther(model: ResolvedButtonBindings, nextActions: ReadonlyMap<string, ButtonActionId | null>, action: ButtonActionId | null, excludeId: string): boolean {
  if (!action) return false
  return model.positions.some(pos => {
    if (pos.id === excludeId) return false
    const other = nextActions.get(pos.id) ?? null
    return Boolean(other && buttonActionsOverlap(other, action))
  })
}

function maybeRevertInheritedPeer(model: ResolvedButtonBindings, existingBucket: Readonly<Record<string, VisualButtonBindingEntry>> | undefined, directlyEdited: ReadonlySet<string>, peerId: string, nextActions: Map<string, ButtonActionId | null>) {
  if (directlyEdited.has(peerId)) return
  if (existingBucket && Object.hasOwn(existingBucket, peerId)) return
  const peerPos = model.positionById.get(peerId)
  if (!peerPos) return
  if (peerPos.fixedAction && peerPos.defaultAction !== peerPos.fixedAction) return
  if (!isActionTakenByOther(model, nextActions, peerPos.defaultAction, peerId)) {
    nextActions.set(peerId, peerPos.defaultAction)
  }
}

function revertUninvolvedInheritedPeers(model: ResolvedButtonBindings, existingBucket: Readonly<Record<string, VisualButtonBindingEntry>> | undefined, directlyEdited: ReadonlySet<string>, nextActions: Map<string, ButtonActionId | null>) {
  for (const editedId of [...directlyEdited]) {
    const parentPeers = model.positionById.get(editedId)?.parentLink ? model.positionById.get(editedId)?.parentPeers : undefined
    if (!parentPeers?.length) continue
    for (const peerId of parentPeers) {
      maybeRevertInheritedPeer(model, existingBucket, directlyEdited, peerId, nextActions)
    }
  }
}

function expandDiffSetByParentLink(model: ResolvedButtonBindings, parentMembersByLink: ReadonlyMap<string, string[]>, diffSet: Set<string>): boolean {
  let expanded = false
  for (const id of [...diffSet]) {
    const link = model.positionById.get(id)?.parentLink
    if (!link) continue
    for (const peerId of parentMembersByLink.get(link) ?? []) {
      if (diffSet.has(peerId)) continue
      diffSet.add(peerId)
      expanded = true
    }
  }
  return expanded
}

function collectDiffSetWithInheritedLinks(model: ResolvedButtonBindings, nextActions: ReadonlyMap<string, ButtonActionId | null>): Set<string> {
  const diffSet = new Set<string>()
  const parentMembersByLink = new Map<string, string[]>()
  for (const pos of model.positions) {
    if ((nextActions.get(pos.id) ?? null) !== parentActionOf(pos)) diffSet.add(pos.id)
    if (!pos.parentLink) continue
    const list = parentMembersByLink.get(pos.parentLink) ?? []
    list.push(pos.id)
    parentMembersByLink.set(pos.parentLink, list)
  }
  while (expandDiffSetByParentLink(model, parentMembersByLink, diffSet)) {
    // Expand until all inherited link peers are included.
  }
  return diffSet
}

function positionsAreLinked(posA: ResolvedButtonPosition, nextA: ButtonActionId | null, posB: ResolvedButtonPosition, nextB: ButtonActionId | null): boolean {
  const baseA = parentActionOf(posA)
  const baseB = parentActionOf(posB)
  return Boolean((posA.parentLink && posA.parentLink === posB.parentLink) || (nextA !== null && baseB !== null && buttonActionsOverlap(nextA, baseB)) || (nextB !== null && baseA !== null && buttonActionsOverlap(nextB, baseA)))
}

function buildAdjacencyMap(model: ResolvedButtonBindings, nextActions: ReadonlyMap<string, ButtonActionId | null>, diffList: readonly string[]): Map<string, Set<string>> {
  const adjacency = new Map<string, Set<string>>()
  const connect = (left: string, right: string) => {
    const lSet = adjacency.get(left) ?? new Set<string>()
    lSet.add(right)
    adjacency.set(left, lSet)
    const rSet = adjacency.get(right) ?? new Set<string>()
    rSet.add(left)
    adjacency.set(right, rSet)
  }
  for (let i = 0; i < diffList.length; i++) {
    const idA = diffList[i]
    const posA = model.positionById.get(idA)!
    const nextA = nextActions.get(idA) ?? null
    for (let j = i + 1; j < diffList.length; j++) {
      const idB = diffList[j]
      const posB = model.positionById.get(idB)!
      const nextB = nextActions.get(idB) ?? null
      if (positionsAreLinked(posA, nextA, posB, nextB)) connect(idA, idB)
    }
  }
  return adjacency
}

function collectLinkedComponents(model: ResolvedButtonBindings, nextActions: ReadonlyMap<string, ButtonActionId | null>, diffSet: ReadonlySet<string>): {readonly ok: true; readonly components: string[][]} | AssignFailure {
  const diffList = [...diffSet].sort(compareText)
  const adjacency = buildAdjacencyMap(model, nextActions, diffList)
  const components: string[][] = []
  const visited = new Set<string>()
  for (const id of diffList) {
    if (visited.has(id)) continue
    const comp: string[] = []
    const queue = [id]
    visited.add(id)
    while (queue.length) {
      const cur = queue.shift()!
      comp.push(cur)
      for (const next of adjacency.get(cur) ?? []) {
        if (visited.has(next)) continue
        visited.add(next)
        queue.push(next)
      }
    }
    comp.sort(compareText)
    if (comp.length - 1 > VISUAL_BUTTON_BINDING_MAX_PEERS) {
      return {ok: false, code: 'position_unavailable', reason: '关联交换位置数量超出限制，请先恢复部分位置后再试。'}
    }
    components.push(comp)
  }
  return {ok: true, components}
}

function writeComponentsToTable(table: Record<string, Record<string, Record<string, Record<string, Record<string, VisualButtonBindingEntry>>>>>, model: ResolvedButtonBindings, targetId: string, components: readonly (readonly string[])[], nextActions: ReadonlyMap<string, ButtonActionId | null>): string | undefined {
  let targetLink: string | undefined
  for (const comp of components) {
    if (comp.length === 1) {
      const id = comp[0]
      writePositionEntry(table, model, model.positionById.get(id)!, nextActions.get(id) ?? null)
      continue
    }
    const compLink = makeLinkId(model, comp, nextActions)
    if (comp.includes(targetId)) targetLink = compLink
    for (const id of comp) {
      writePositionEntry(table, model, model.positionById.get(id)!, nextActions.get(id) ?? null, {link: compLink, peers: comp.filter(peerId => peerId !== id)})
    }
  }
  return targetLink
}

function collectAffectedPositions(model: ResolvedButtonBindings, targetId: string, partner: ResolvedButtonPosition | undefined, nextActions: ReadonlyMap<string, ButtonActionId | null>): readonly string[] {
  const affected: string[] = [targetId]
  if (partner && !affected.includes(partner.id)) affected.push(partner.id)
  for (const pos of model.positions) {
    if (!affected.includes(pos.id) && (nextActions.get(pos.id) ?? null) !== pos.effectiveAction) affected.push(pos.id)
  }
  return Object.freeze(affected)
}

function pruneBrokenEditedLinkEntries(bucket: Record<string, VisualButtonBindingEntry>, brokenEditedLinks: ReadonlySet<string>, diffSet: ReadonlySet<string>, invalidatedIds: ReadonlySet<string>) {
  if (!brokenEditedLinks.size) return
  for (const [id, entry] of Object.entries(bucket)) {
    if (entry.link && brokenEditedLinks.has(entry.link) && !diffSet.has(id) && invalidatedIds.has(id)) {
      delete bucket[id]
    }
  }
}

function pruneResolvedBucketEntries(bucket: Record<string, VisualButtonBindingEntry> | undefined, model: ResolvedButtonBindings, directlyEdited: ReadonlySet<string>, diffSet: ReadonlySet<string>) {
  if (!bucket) return
  const invalidatedIds = new Set(model.invalidated.map(item => item.positionId))
  const brokenEditedLinks = new Set<string>()
  for (const id of Object.keys(bucket)) {
    if (!model.positionById.has(id)) continue
    if (invalidatedIds.has(id) && !directlyEdited.has(id)) continue
    if (diffSet.has(id)) continue
    const link = bucket[id]?.link
    if (link && directlyEdited.has(id)) brokenEditedLinks.add(link)
    delete bucket[id]
  }
  pruneBrokenEditedLinkEntries(bucket, brokenEditedLinks, diffSet, invalidatedIds)
}

// A collapsed extension cannot receive a swap. Retire its old binding only
// when an explicit edit takes that action, preserving unrelated hidden slots.
function releaseCollapsedConflicts(model: ResolvedButtonBindings, edited: Set<string>, nextActions: Map<string, ButtonActionId | null>) {
  const claimed = [...edited].map(id => nextActions.get(id))
  for (const pos of model.positions) {
    const action = pos.effectiveAction
    if (!pos.spaceCollapsed || !action || edited.has(pos.id)) continue
    if (claimed.some(value => value && buttonActionsOverlap(value, action))) {
      nextActions.set(pos.id, null)
      edited.add(pos.id)
    }
  }
}

function assignmentsSurviveResolution(model: ResolvedButtonBindings, composition: VisualComposition, edited: ReadonlySet<string>, nextActions: ReadonlyMap<string, ButtonActionId | null>): boolean {
  if (!model.validationContext) return false
  const resolved = resolveButtonBindings({...model.validationContext, composition})
  for (const id of edited) {
    const pos = resolved.positionById.get(id)
    const expected = nextActions.get(id) ?? null
    if ((pos?.effectiveAction ?? null) !== expected || (expected && pos?.spaceCollapsed)) return false
  }
  return true
}

function buildAssignWriteResult<TState extends ButtonBindingDraftState>(
  state: TState,
  model: ResolvedButtonBindings,
  target: ResolvedButtonPosition,
  partner: ResolvedButtonPosition | undefined,
  kind: 'assigned' | 'moved' | 'swapped' | 'cleared',
  directlyEdited: ReadonlySet<string>,
  nextActions: ReadonlyMap<string, ButtonActionId | null>
): AssignButtonActionResult<TState> {
  const diffSet = collectDiffSetWithInheritedLinks(model, nextActions)
  const compResult = collectLinkedComponents(model, nextActions, diffSet)
  if (!compResult.ok) return compResult

  const table = cloneBindingTable(state.composition.buttonBindings)
  const bucket = table[model.scope]?.[model.compositionRef]?.[model.surface]?.[model.layoutRef]
  pruneResolvedBucketEntries(bucket, model, directlyEdited, diffSet)

  const targetLink = writeComponentsToTable(table, model, target.id, compResult.components, nextActions)
  const applied = tryApplyCompositionBindings(state, table)
  if (!applied.ok) return bindingWriteFailure(applied.reason)
  if (!assignmentsSurviveResolution(model, applied.state.composition, directlyEdited, nextActions)) {
    return {ok: false, code: 'position_unavailable', reason: '当前布局无法保留此次换绑，请调整位置后重试。'}
  }
  const affected = collectAffectedPositions(model, target.id, partner, nextActions)
  return {
    ok: true,
    changed: true,
    code: kind,
    state: applied.state,
    affectedPositions: affected,
    highlightPositions: affected,
    ...(targetLink ? {link: targetLink} : {})
  }
}

/** Shared single entry point for assigning, clearing, moving or swapping a button action. */
export function assignAction<TState extends ButtonBindingDraftState>(state: TState, input: AssignButtonActionInput): AssignButtonActionResult<TState> {
  const ctx = validateAssignContext(input)
  if (!ctx.ok) return ctx
  const {model} = input
  const {target} = ctx
  const actionResult = normalizeRequestedAction(input.actionId)
  if (!actionResult.ok) return actionResult
  const nextAction = actionResult.action

  // Case 6: same value -> complete no-op, do not push history.
  if (nextAction === target.effectiveAction) {
    return {ok: true, changed: false, code: 'noop', state, affectedPositions: Object.freeze([]), highlightPositions: Object.freeze([])}
  }

  const unavailable = validateTargetAndActionAvailability(model, target, nextAction)
  if (unavailable) return unavailable

  const candidate = computeCandidateAssignments(model, target, nextAction, input.sourcePositionId)
  if (!candidate.ok) return candidate
  const {kind, partner, nextActions} = candidate

  // Cleanly return uninvolved inherited peers to default when a narrower scope overrides one side of a linked swap/move.
  const directlyEdited = new Set<string>([target.id, ...(partner ? [partner.id] : [])])
  const existingBucket = state.composition.buttonBindings?.[model.scope]?.[model.compositionRef]?.[model.surface]?.[model.layoutRef]
  releaseCollapsedConflicts(model, directlyEdited, nextActions)
  revertUninvolvedInheritedPeers(model, existingBucket, directlyEdited, nextActions)

  const availableActions = new Set<ButtonActionId>(model.actions.filter(item => item.available).map(item => item.id))
  const baselineCounts = countBaselineActions(model.positions, availableActions)
  const visibleCounts = countVisibleActions(model.positions, pos => nextActions.get(pos.id) ?? null, availableActions)
  const pageMenuSupported = model.pageMenuSupported === true
  const favoriteInMenuSupported = model.favoriteInMenuSupported === true
  const moreSpec = model.actions.find(item => item.id === 'more')
  const moreUsable = Boolean(moreSpec?.available && !moreSpec.disabled && (visibleCounts.get('more') ?? 0) > 0)
  const reachability = checkFinalReachability({
    baselineCounts,
    visibleCounts,
    pageMenuSupported,
    favoriteInMenuSupported,
    moreUsable,
    hadFavoriteInMenu: model.menuReachableActions.includes('favorite')
  })
  if (!reachability.ok) return {ok: false, code: reachability.code, reason: reachability.reason}

  return buildAssignWriteResult(state, model, target, partner, kind, directlyEdited, nextActions)
}

function tryRemoveRedundantLocalOverride<TState extends ButtonBindingDraftState>(state: TState, model: ResolvedButtonBindings, position: ResolvedButtonPosition): AssignButtonActionResult<TState> | undefined {
  if (position.effectiveAction !== position.defaultAction || parentActionOf(position) !== position.defaultAction || position.source !== 'override') {
    return undefined
  }
  const table = cloneBindingTable(state.composition.buttonBindings)
  const bucket = table[model.scope]?.[model.compositionRef]?.[model.surface]?.[model.layoutRef]
  if (!bucket || !Object.hasOwn(bucket, position.id) || bucket[position.id]?.link) {
    return undefined
  }
  delete bucket[position.id]
  const applied = tryApplyCompositionBindings(state, table)
  if (!applied.ok) return bindingWriteFailure(applied.reason)
  return {
    ok: true,
    changed: true,
    code: 'restored',
    state: applied.state,
    affectedPositions: Object.freeze([position.id]),
    highlightPositions: Object.freeze([position.id])
  }
}

/** Restore one position back to its default action using the exact same swap rules.
 * Never leaves stray explicit `null` overrides behind when restoring defaults. */
export function restoreButtonPosition<TState extends ButtonBindingDraftState>(state: TState, model: ResolvedButtonBindings, positionId: string, options: {readonly sourcePositionId?: string; readonly expectedVersion?: string} = {}): AssignButtonActionResult<TState> {
  if (!model.editable) {
    return {ok: false, code: 'unsupported_surface', reason: model.reason ?? '当前表面不支持编辑按钮。'}
  }
  const position = model.positionById.get(positionId)
  if (!position) return {ok: false, code: 'position_missing', reason: '未找到该按钮位置。'}
  if (position.effectiveAction === position.defaultAction && position.source === 'default') {
    return {ok: true, changed: false, code: 'noop', state, affectedPositions: Object.freeze([]), highlightPositions: Object.freeze([])}
  }
  // Remove a redundant local override that already matches both default and parent effective values.
  const removed = tryRemoveRedundantLocalOverride(state, model, position)
  if (removed) return removed
  const assigned = assignAction(state, {
    positionId,
    actionId: position.defaultAction,
    model,
    ...(options.sourcePositionId ? {sourcePositionId: options.sourcePositionId} : {}),
    ...(options.expectedVersion ? {expectedVersion: options.expectedVersion} : {})
  })
  if (!assigned.ok || !assigned.changed) return assigned
  return {
    ok: true,
    changed: true,
    code: 'restored',
    state: assigned.state,
    affectedPositions: assigned.affectedPositions,
    highlightPositions: assigned.highlightPositions,
    ...(assigned.link ? {link: assigned.link} : {})
  }
}

function expandLinkedPeersToDrop(bucket: Readonly<Record<string, VisualButtonBindingEntry>>, toDrop: Set<string>): boolean {
  let expanded = false
  const linksToDrop = new Set<string>()
  for (const id of toDrop) {
    const entry = bucket[id]
    if (entry?.link) linksToDrop.add(entry.link)
    for (const peerId of entry?.peers ?? []) {
      if (Object.hasOwn(bucket, peerId) && !toDrop.has(peerId)) {
        toDrop.add(peerId)
        expanded = true
      }
    }
  }
  if (!linksToDrop.size) return expanded
  for (const [id, entry] of Object.entries(bucket)) {
    if (entry.link && linksToDrop.has(entry.link) && !toDrop.has(id)) {
      toDrop.add(id)
      expanded = true
    }
  }
  return expanded
}

function expandOverlappingEntriesToDrop(model: ResolvedButtonBindings, bucket: Readonly<Record<string, VisualButtonBindingEntry>>, toDrop: Set<string>): boolean {
  let expanded = false
  for (const id of [...toDrop]) {
    const pos = model.positionById.get(id)
    const revertedAction = pos ? parentActionOf(pos) : null
    if (!revertedAction) continue
    for (const [otherId, otherEntry] of Object.entries(bucket)) {
      if (toDrop.has(otherId) || !otherEntry.action) continue
      if (buttonActionsOverlap(otherEntry.action, revertedAction)) {
        toDrop.add(otherId)
        expanded = true
      }
    }
  }
  return expanded
}

/** Remove all overrides for one group on the current surface/scope without affecting other groups. */
export function resetButtonGroup<TState extends ButtonBindingDraftState>(state: TState, model: ResolvedButtonBindings, group: ButtonPositionGroup): TState {
  if (!model.editable) return state
  const table = cloneBindingTable(state.composition.buttonBindings)
  const bucket = table[model.scope]?.[model.compositionRef]?.[model.surface]?.[model.layoutRef]
  if (!bucket) return state
  const toDrop = new Set(model.positions.filter(pos => pos.group === group && Object.hasOwn(bucket, pos.id)).map(pos => pos.id))
  if (!toDrop.size) return state

  // Transitively drop linked peers and any remaining unlinked entry that would collide with a reverted parent value.
  let expanded = true
  while (expanded) {
    const linkedExpanded = expandLinkedPeersToDrop(bucket, toDrop)
    const overlapExpanded = expandOverlappingEntriesToDrop(model, bucket, toDrop)
    expanded = linkedExpanded || overlapExpanded
  }
  for (const id of toDrop) delete bucket[id]
  const applied = tryApplyCompositionBindings(state, table)
  return applied.ok ? applied.state : state
}

/** Remove all button binding overrides for the current surface/layout in the current scope. */
export function resetButtonSurface<TState extends ButtonBindingDraftState>(state: TState, model: ResolvedButtonBindings): TState {
  if (!model.editable) return state
  const table = cloneBindingTable(state.composition.buttonBindings)
  const byLayout = table[model.scope]?.[model.compositionRef]?.[model.surface]
  if (!byLayout || !Object.hasOwn(byLayout, model.layoutRef)) return state
  delete byLayout[model.layoutRef]
  const applied = tryApplyCompositionBindings(state, table)
  return applied.ok ? applied.state : state
}

/** Drop button bindings belonging to the given scope keys (used by restoreVisualScopeDraft). */
export function withoutScopedVisualButtonBindings(composition: VisualComposition, scopeKeys: readonly string[]): {readonly buttonBindings?: VisualButtonBindingScopes} {
  if (!composition.buttonBindings) return {}
  const table = cloneBindingTable(composition.buttonBindings)
  for (const key of scopeKeys) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    if (Object.hasOwn(table, key)) delete table[key]
  }
  pruneEmptyBranches(table)
  return Object.keys(table).length ? {buttonBindings: table} : {}
}
