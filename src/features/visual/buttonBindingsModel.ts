import {isValidVisualDeviceKey} from './device'
import {isVisualRegionId} from './layout'
import {normalizeVisualStableReference} from './instanceParamsModel'
import type {LayoutHostCapability} from './layout'
import {getHostControlSpec, resolveHostControlId} from './controlRegistry'

export type ButtonCoreActionId = 'back' | 'more' | 'favorite' | 'queue' | 'mode' | 'previous' | 'playPause' | 'play' | 'pause' | 'next' | 'lyrics'

export type ButtonExtraActionId = 'comments' | 'playlist' | 'download' | 'share' | 'lyricsEdit' | 'lyricsBias' | 'sleepTimer'

export type ButtonActionId = ButtonCoreActionId | ButtonExtraActionId

export type ButtonActionGroup = 'navigation' | 'playback' | 'library' | 'lyrics' | 'tools'

export type ButtonActionSpec = {
  readonly id: ButtonActionId
  readonly group: ButtonActionGroup
  readonly groupLabel: string
  readonly label: string
  readonly shortLabel: string
  readonly description: string
  readonly aliases: readonly string[]
  readonly overlaps: readonly ButtonActionId[]
  readonly capability?: LayoutHostCapability
  readonly requiresTrack: boolean
  readonly menuReachableFallback: boolean
  readonly extra: boolean
}

export type ButtonPositionKind = 'single' | 'composite-item' | 'menu-trigger' | 'embedded' | 'empty-slot'

export type ButtonPositionGroup = 'top' | 'meta' | 'transport' | 'bottom' | 'toolbar'

export type ButtonSubSlot = 'previous' | 'playPause' | 'next' | 'menuTrigger' | 'comments'

export type VisualButtonBindingEntry = {
  /** Canonical action id, or null for an explicit blank slot (distinct from deleting/inheriting). */
  readonly action: ButtonActionId | null
  /** Stable semantic fingerprint of the target position when saved (never package version). */
  readonly fingerprint: string
  /** Optional linked swap/move transaction id so upgrade invalidation rolls back all paired entries together. */
  readonly link?: string
  /** Optional peer position ids participating in the same atomic swap/move. */
  readonly peers?: readonly string[]
}

/** Sparse table: scope -> compositionRef -> surface -> layoutRef -> positionId -> entry. */
export type VisualButtonBindingScopes = Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, VisualButtonBindingEntry>>>>>>>>>>

export const VISUAL_BUTTON_BINDING_MAX_SCOPES = 32
export const VISUAL_BUTTON_BINDING_MAX_COMPOSITIONS_PER_SCOPE = 32
export const VISUAL_BUTTON_BINDING_MAX_SURFACES_PER_COMPOSITION = 16
export const VISUAL_BUTTON_BINDING_MAX_LAYOUTS_PER_SURFACE = 32
export const VISUAL_BUTTON_BINDING_MAX_POSITIONS_PER_LAYOUT = 64
export const VISUAL_BUTTON_BINDING_MAX_ENTRIES = 512
export const VISUAL_BUTTON_BINDING_MAX_KEY_LENGTH = 160
export const VISUAL_BUTTON_BINDING_MAX_FINGERPRINT_LENGTH = 160
export const VISUAL_BUTTON_BINDING_MAX_LINK_LENGTH = 64
export const VISUAL_BUTTON_BINDING_MAX_PEERS = 8
export const VISUAL_BUTTON_BINDING_WILDCARD_REF = '*'

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const SAFE_SURFACE = /^[a-z][a-z0-9-]{0,63}$/
const SAFE_LINK = /^[a-zA-Z0-9._-]{1,64}$/
const SAFE_FINGERPRINT = /^[a-zA-Z0-9._:#|+~=-]{1,160}$/
const SAFE_SUB_SLOT = new Set<string>(['previous', 'playPause', 'next', 'menuTrigger', 'comments'])

const BUTTON_ACTION_GROUP_LABELS: Readonly<Record<ButtonActionGroup, string>> = Object.freeze({
  navigation: '页面与菜单',
  playback: '播放控制',
  library: '喜欢与队列',
  lyrics: '歌词与显示',
  tools: '歌曲工具'
})

function actionSpec(
  id: ButtonActionId,
  group: ButtonActionGroup,
  label: string,
  shortLabel: string,
  description: string,
  options: {
    readonly aliases?: readonly string[]
    readonly overlaps?: readonly ButtonActionId[]
    readonly capability?: LayoutHostCapability
    readonly requiresTrack?: boolean
    readonly menuReachableFallback?: boolean
    readonly extra?: boolean
  } = {}
): ButtonActionSpec {
  return Object.freeze({
    id,
    group,
    groupLabel: BUTTON_ACTION_GROUP_LABELS[group],
    label,
    shortLabel,
    description,
    aliases: Object.freeze([...(options.aliases ?? [])]),
    overlaps: Object.freeze([...(options.overlaps ?? [])]),
    ...(options.capability ? {capability: options.capability} : {}),
    requiresTrack: options.requiresTrack ?? false,
    menuReachableFallback: options.menuReachableFallback ?? false,
    extra: options.extra ?? false
  })
}

export const BUTTON_ACTION_SPECS: readonly ButtonActionSpec[] = Object.freeze([
  actionSpec('back', 'navigation', '返回或收起', '返回', '收起当前播放页或返回上一级', {
    aliases: ['close', 'collapse', 'expand', 'host.back', 'host.close', 'host.collapse', 'host.expand'],
    capability: 'back'
  }),
  actionSpec('more', 'navigation', '更多', '更多', '打开播放设置与页面操作菜单', {
    aliases: ['pageMenu', 'actions', 'menu', 'settings', 'playbackSettings', 'page_menu']
  }),
  actionSpec('favorite', 'library', '喜欢', '喜欢', '喜欢或取消喜欢当前歌曲', {
    aliases: ['toggleFavorite', 'player.favorite', 'player.toggleFavorite'],
    capability: 'favorite',
    requiresTrack: true,
    menuReachableFallback: true
  }),
  actionSpec('queue', 'library', '播放队列', '队列', '打开或收起播放队列', {
    aliases: ['host.openQueue'],
    capability: 'queue'
  }),
  actionSpec('mode', 'playback', '播放模式', '模式', '循环切换顺序、列表循环、单曲循环与随机播放', {
    aliases: ['player.setMode']
  }),
  actionSpec('previous', 'playback', '上一首', '上一首', '切换到上一首或回到当前曲目开头', {
    aliases: ['player.previous'],
    capability: 'previous',
    requiresTrack: true
  }),
  actionSpec('playPause', 'playback', '播放 / 暂停', '播停', '切换当前曲目的播放与暂停状态', {
    aliases: ['toggle', 'player.toggle', 'player.playPause'],
    overlaps: ['play', 'pause'],
    capability: 'play',
    requiresTrack: true
  }),
  actionSpec('play', 'playback', '播放', '播放', '仅在未播放时开始播放', {
    aliases: ['player.play'],
    overlaps: ['playPause'],
    capability: 'play',
    requiresTrack: true
  }),
  actionSpec('pause', 'playback', '暂停', '暂停', '仅在播放时暂停', {
    aliases: ['player.pause'],
    overlaps: ['playPause'],
    capability: 'play',
    requiresTrack: true
  }),
  actionSpec('next', 'playback', '下一首', '下一首', '切换到队列中的下一首', {
    aliases: ['player.next'],
    capability: 'next',
    requiresTrack: true
  }),
  actionSpec('lyrics', 'lyrics', '歌词切换', '歌词', '在歌词与封面显示之间切换', {
    aliases: ['display', 'display.toggle', 'lyrics_toggle', 'display_toggle'],
    capability: 'lyrics',
    requiresTrack: true
  }),
  actionSpec('sleepTimer', 'playback', '定时暂停', '定时', '设置倒计时或播完暂停', {requiresTrack: true, extra: true}),
  actionSpec('comments', 'tools', '评论', '评论', '查看当前歌曲评论', {
    aliases: ['comment'],
    requiresTrack: true,
    extra: true
  }),
  actionSpec('playlist', 'tools', '加入歌单', '歌单', '将当前歌曲收藏到歌单', {
    aliases: ['addToPlaylist', 'collect'],
    requiresTrack: true,
    extra: true
  }),
  actionSpec('download', 'tools', '下载歌曲', '下载', '下载当前歌曲到本地', {
    aliases: ['saveTrack'],
    requiresTrack: true,
    extra: true
  }),
  actionSpec('share', 'tools', '分享链接', '分享', '复制当前歌曲链接', {
    aliases: ['copyLink'],
    requiresTrack: true,
    extra: true
  }),
  actionSpec('lyricsEdit', 'lyrics', '换歌词', '换歌词', '搜索或编辑当前歌曲歌词', {
    aliases: ['editLyrics', 'changeLyrics'],
    requiresTrack: true,
    extra: true
  }),
  actionSpec('lyricsBias', 'lyrics', '调歌词时间', '调时间', '微调当前歌曲的歌词偏移', {
    aliases: ['bias', 'adjustLyrics', 'lyricBias'],
    requiresTrack: true,
    extra: true
  })
])

const ACTION_BY_ID: ReadonlyMap<ButtonActionId, ButtonActionSpec> = new Map(BUTTON_ACTION_SPECS.map(item => [item.id, item]))

const ACTION_BY_ALIAS: ReadonlyMap<string, ButtonActionId> = (() => {
  const map = new Map<string, ButtonActionId>()
  for (const item of BUTTON_ACTION_SPECS) {
    map.set(item.id, item.id)
    if (!item.extra && item.id !== 'more') map.set(`host/controls/${item.id}`, item.id)
    for (const alias of item.aliases) {
      map.set(alias, item.id)
      if (!item.extra && item.id !== 'more') map.set(`host/controls/${alias}`, item.id)
    }
  }
  return map
})()

export const BUTTON_EXTRA_ACTION_IDS: readonly ButtonExtraActionId[] = Object.freeze(BUTTON_ACTION_SPECS.filter(item => item.extra).map(item => item.id as ButtonExtraActionId))

const EXTRA_ACTION_SET: ReadonlySet<string> = new Set(BUTTON_EXTRA_ACTION_IDS)

export function isButtonExtraAction(value: unknown): value is ButtonExtraActionId {
  return typeof value === 'string' && EXTRA_ACTION_SET.has(value)
}

export function listButtonActionSpecs(): readonly ButtonActionSpec[] {
  return BUTTON_ACTION_SPECS
}

export function getButtonActionSpec(value: unknown): ButtonActionSpec | undefined {
  const id = normalizeButtonActionId(value)
  return id ? ACTION_BY_ID.get(id) : undefined
}

/** Normalize any public button action id, legacy control id or host alias.
 * Rejects arbitrary strings, scripts, URLs, IPC names and dangerous keys. */
export function normalizeButtonActionId(value: unknown): ButtonActionId | undefined {
  if (typeof value !== 'string' || !value || value.length > 96) return undefined
  if (DANGEROUS_KEYS.has(value) || value.includes('://') || value.includes('..') || /\p{Cc}/u.test(value)) return undefined
  const direct = ACTION_BY_ALIAS.get(value)
  if (direct) return direct
  const hostControl = resolveHostControlId(value)
  if (!hostControl) return undefined
  if (hostControl === 'close' || hostControl === 'collapse' || hostControl === 'expand') return 'back'
  return ACTION_BY_ALIAS.get(hostControl)
}

export function buttonActionMatches(left: ButtonActionId | null | undefined, right: ButtonActionId | null | undefined): boolean {
  if (!left || !right) return left === right
  return left === right
}

export function buttonActionsOverlap(left: ButtonActionId | null | undefined, right: ButtonActionId | null | undefined): boolean {
  if (!left || !right) return false
  if (left === right) return true
  const spec = ACTION_BY_ID.get(left)
  return Boolean(spec?.overlaps.includes(right))
}

export function buttonActionLabel(id: ButtonActionId | null | undefined): string {
  if (id === null || id === undefined) return '空白'
  return ACTION_BY_ID.get(id)?.label ?? id
}

export function buttonActionHostControlId(id: ButtonActionId | null | undefined): string | undefined {
  if (!id || id === 'more' || isButtonExtraAction(id)) return undefined
  return getHostControlSpec(id)?.id
}

function isValidRegionPositionId(body: string): boolean {
  const hash = body.indexOf('#')
  if (hash < 0) return isVisualRegionId(body)
  const regionId = body.slice(0, hash)
  const subSlot = body.slice(hash + 1)
  return isVisualRegionId(regionId) && SAFE_SUB_SLOT.has(subSlot)
}

function isValidExtensionPositionId(body: string): boolean {
  const parts = body.split('+')
  if (parts.length !== 3) return false
  const [regionId, placement, indexText] = parts
  return isVisualRegionId(regionId) && (placement === 'before' || placement === 'after') && /^[1-8]$/.test(indexText)
}

export function isValidButtonPositionId(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > VISUAL_BUTTON_BINDING_MAX_KEY_LENGTH) return false
  if (DANGEROUS_KEYS.has(value) || value.includes('\0') || /\p{Cc}/u.test(value)) return false
  if (value.startsWith('region:')) return isValidRegionPositionId(value.slice('region:'.length))
  if (value.startsWith('ext:')) return isValidExtensionPositionId(value.slice('ext:'.length))
  return false
}

export function makeRegionPositionId(regionId: string, subSlot?: ButtonSubSlot): string {
  return subSlot ? `region:${regionId}#${subSlot}` : `region:${regionId}`
}

export function makeExtensionPositionId(anchorRegionId: string, placement: 'before' | 'after', index: number): string {
  return `ext:${anchorRegionId}+${placement}+${index}`
}

export function parseButtonPositionId(value: string): {readonly kind: 'region'; readonly regionId: string; readonly subSlot?: ButtonSubSlot} | {readonly kind: 'extension'; readonly anchorRegionId: string; readonly placement: 'before' | 'after'; readonly index: number} | undefined {
  if (!isValidButtonPositionId(value)) return undefined
  if (value.startsWith('region:')) {
    const body = value.slice('region:'.length)
    const hash = body.indexOf('#')
    if (hash < 0) return {kind: 'region', regionId: body}
    return {kind: 'region', regionId: body.slice(0, hash), subSlot: body.slice(hash + 1) as ButtonSubSlot}
  }
  const [anchorRegionId, placement, indexText] = value.slice('ext:'.length).split('+')
  return {kind: 'extension', anchorRegionId, placement: placement as 'before' | 'after', index: Number(indexText)}
}

export function computeButtonPositionFingerprint(input: {readonly regionId: string; readonly kind: ButtonPositionKind; readonly defaultAction: ButtonActionId | null; readonly subSlot?: ButtonSubSlot; readonly placement?: 'before' | 'after'; readonly slotIndex?: number}): string {
  const parts = [input.regionId, input.kind, input.defaultAction ?? '_', input.subSlot ?? '_', input.placement ?? '_', input.slotIndex === undefined ? '_' : String(input.slotIndex)]
  return parts.join('|')
}

export function normalizeButtonBindingScope(rawScope: string): string | undefined {
  if (!rawScope || rawScope.length > 64 || rawScope.includes('\0') || DANGEROUS_KEYS.has(rawScope)) return undefined
  const scope = rawScope === 'floating' ? 'desktop@floating' : rawScope
  return isValidVisualDeviceKey(scope) ? scope : undefined
}

export function normalizeButtonBindingCompositionRef(value: unknown): string | undefined {
  if (value === VISUAL_BUTTON_BINDING_WILDCARD_REF) return VISUAL_BUTTON_BINDING_WILDCARD_REF
  return normalizeVisualStableReference(value)
}

export function normalizeButtonBindingLayoutRef(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > VISUAL_BUTTON_BINDING_MAX_KEY_LENGTH) return undefined
  if (DANGEROUS_KEYS.has(value) || value.includes('\0') || value.includes('..') || /\p{Cc}/u.test(value)) return undefined
  if (value === VISUAL_BUTTON_BINDING_WILDCARD_REF) return VISUAL_BUTTON_BINDING_WILDCARD_REF
  if (/^builtin\/[a-z][a-z0-9-]*@\d+$/.test(value)) return value
  return normalizeVisualStableReference(value)
}

export function normalizeButtonBindingSurface(value: unknown): string | undefined {
  if (typeof value !== 'string' || !SAFE_SURFACE.test(value) || DANGEROUS_KEYS.has(value)) return undefined
  return value
}

function compareText(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function plain(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

function hasDangerousKey(value: Record<string, unknown>): boolean {
  return Object.keys(value).some(key => DANGEROUS_KEYS.has(key))
}

function normalizeFingerprint(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > VISUAL_BUTTON_BINDING_MAX_FINGERPRINT_LENGTH) return undefined
  return SAFE_FINGERPRINT.test(value) ? value : undefined
}

function normalizeLink(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0 || value.length > VISUAL_BUTTON_BINDING_MAX_LINK_LENGTH) return undefined
  return SAFE_LINK.test(value) ? value : undefined
}

function normalizePeers(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > VISUAL_BUTTON_BINDING_MAX_PEERS) return undefined
  const peers: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!isValidButtonPositionId(item) || seen.has(item)) return undefined
    seen.add(item)
    peers.push(item)
  }
  if (!peers.length) return undefined
  const sorted = [...peers].sort(compareText)
  return Object.freeze(sorted)
}

export type ButtonBindingEntryInspection = {readonly ok: true; readonly value: VisualButtonBindingEntry} | {readonly ok: false; readonly reason: 'unsafe' | 'invalid_action' | 'invalid_entry'}

const ALLOWED_ENTRY_KEYS = new Set(['action', 'fingerprint', 'link', 'peers'])

function hasOnlyAllowedEntryKeys(raw: Record<string, unknown>): boolean {
  return Object.keys(raw).every(key => ALLOWED_ENTRY_KEYS.has(key))
}

function normalizeEntryAction(rawAction: unknown): {readonly ok: true; readonly action: ButtonActionId | null} | {readonly ok: false} {
  if (rawAction === null) return {ok: true, action: null}
  const normalized = normalizeButtonActionId(rawAction)
  return normalized ? {ok: true, action: normalized} : {ok: false}
}

function inspectEntryLinkMeta(raw: Record<string, unknown>): {readonly ok: true; readonly link?: string; readonly peers?: readonly string[]} | {readonly ok: false} {
  const link = normalizeLink(raw.link)
  if (raw.link !== undefined && !link) return {ok: false}
  const peers = normalizePeers(raw.peers)
  if (raw.peers !== undefined && !peers) return {ok: false}
  if (Boolean(link) !== Boolean(peers)) return {ok: false}
  return {ok: true, ...(link ? {link} : {}), ...(peers ? {peers} : {})}
}

export function inspectVisualButtonBindingEntry(raw: unknown): ButtonBindingEntryInspection {
  if (!plain(raw) || hasDangerousKey(raw)) return {ok: false, reason: 'unsafe'}
  if (!hasOnlyAllowedEntryKeys(raw)) return {ok: false, reason: 'invalid_entry'}
  const actionResult = normalizeEntryAction(raw.action)
  if (!actionResult.ok) return {ok: false, reason: 'invalid_action'}
  const fingerprint = normalizeFingerprint(raw.fingerprint)
  if (!fingerprint) return {ok: false, reason: 'invalid_entry'}
  const linkMeta = inspectEntryLinkMeta(raw)
  if (!linkMeta.ok) return {ok: false, reason: 'invalid_entry'}
  return {
    ok: true,
    value: Object.freeze({
      action: actionResult.action,
      fingerprint,
      ...(linkMeta.link ? {link: linkMeta.link} : {}),
      ...(linkMeta.peers ? {peers: linkMeta.peers} : {})
    })
  }
}

export type ButtonBindingScopesInspectionReason = 'unsafe' | 'scopes' | 'compositions' | 'surfaces' | 'layouts' | 'positions' | 'entries' | 'invalid_action' | 'invalid_entry'

export type VisualButtonBindingScopesInspection = {readonly ok: true; readonly value: VisualButtonBindingScopes} | {readonly ok: false; readonly reason: ButtonBindingScopesInspectionReason}

type InspectState = {remaining: number; readonly strict: boolean}

function sortObject<T>(record: Record<string, T>): Readonly<Record<string, T>> {
  return Object.freeze(Object.fromEntries(Object.entries(record).sort(([left], [right]) => compareText(left, right))))
}

function dropBrokenLinkedPositions(positions: Record<string, VisualButtonBindingEntry>, brokenLinks: ReadonlySet<string>): Record<string, VisualButtonBindingEntry> {
  if (!brokenLinks.size) return positions
  const cleaned: Record<string, VisualButtonBindingEntry> = {}
  for (const [positionId, entry] of Object.entries(positions)) {
    if (entry.link && brokenLinks.has(entry.link)) continue
    cleaned[positionId] = entry
  }
  return cleaned
}

type ButtonBindingPositionMap = Readonly<Record<string, VisualButtonBindingEntry>>
type ButtonBindingLayoutMap = Readonly<Record<string, ButtonBindingPositionMap>>
type ButtonBindingSurfaceMap = Readonly<Record<string, ButtonBindingLayoutMap>>
type ButtonBindingCompositionMap = Readonly<Record<string, ButtonBindingSurfaceMap>>

function recordBrokenLinkFromRaw(rawEntry: unknown, brokenLinks: Set<string>) {
  if (plain(rawEntry) && typeof rawEntry.link === 'string' && SAFE_LINK.test(rawEntry.link)) {
    brokenLinks.add(rawEntry.link)
  }
}

function collectValidatedPositions(entries: readonly (readonly [string, unknown])[], state: InspectState, brokenLinks: Set<string>): {readonly ok: true; readonly value: Record<string, VisualButtonBindingEntry>} | {readonly ok: false; readonly reason: ButtonBindingScopesInspectionReason} {
  const raw: Record<string, VisualButtonBindingEntry> = {}
  for (const [positionId, rawEntry] of entries) {
    if (!isValidButtonPositionId(positionId)) {
      if (state.strict) return {ok: false, reason: 'invalid_entry'}
      continue
    }
    const inspected = inspectVisualButtonBindingEntry(rawEntry)
    if (!inspected.ok) {
      if (state.strict) return inspected
      recordBrokenLinkFromRaw(rawEntry, brokenLinks)
      continue
    }
    state.remaining--
    if (state.remaining < 0) return {ok: false, reason: 'entries'}
    raw[positionId] = inspected.value
  }
  return {ok: true, value: raw}
}

function groupPositionsByLink(raw: Readonly<Record<string, VisualButtonBindingEntry>>): Map<string, string[]> {
  const membersByLink = new Map<string, string[]>()
  for (const [positionId, entry] of Object.entries(raw)) {
    if (!entry.link) continue
    const list = membersByLink.get(entry.link) ?? []
    list.push(positionId)
    membersByLink.set(entry.link, list)
  }
  return membersByLink
}

function isLinkEntryConsistent(positionId: string, entry: VisualButtonBindingEntry, raw: Readonly<Record<string, VisualButtonBindingEntry>>, members: readonly string[]): boolean {
  const peers = entry.peers
  if (!peers || peers.length === 0 || peers.includes(positionId) || peers.length !== members.length - 1) return false
  return peers.every(peer => Object.hasOwn(raw, peer) && raw[peer]?.link === entry.link && Boolean(raw[peer]?.peers?.includes(positionId)))
}

function markBrokenLinksInLayout(raw: Readonly<Record<string, VisualButtonBindingEntry>>, brokenLinks: Set<string>) {
  const membersByLink = groupPositionsByLink(raw)
  for (const [positionId, entry] of Object.entries(raw)) {
    if (!entry.link) continue
    const members = membersByLink.get(entry.link) ?? []
    if (!isLinkEntryConsistent(positionId, entry, raw, members)) brokenLinks.add(entry.link)
  }
}

function inspectPositions(rawPositions: unknown, state: InspectState): {readonly ok: true; readonly value: ButtonBindingPositionMap} | {readonly ok: false; readonly reason: ButtonBindingScopesInspectionReason} {
  if (!plain(rawPositions) || hasDangerousKey(rawPositions)) {
    return state.strict ? {ok: false, reason: 'unsafe'} : {ok: true, value: Object.freeze({})}
  }
  const entries = Object.entries(rawPositions)
  if (entries.length > VISUAL_BUTTON_BINDING_MAX_POSITIONS_PER_LAYOUT) return {ok: false, reason: 'positions'}
  const brokenLinks = new Set<string>()
  const collected = collectValidatedPositions(entries, state, brokenLinks)
  if (!collected.ok) return collected
  markBrokenLinksInLayout(collected.value, brokenLinks)
  if (brokenLinks.size && state.strict) return {ok: false, reason: 'invalid_entry'}
  return {ok: true, value: sortObject(dropBrokenLinkedPositions(collected.value, brokenLinks))}
}

type ValueInspectionResult<T> = {readonly ok: true; readonly value: T} | {readonly ok: false; readonly reason: ButtonBindingScopesInspectionReason}
type LevelInspectionResult<T> = ValueInspectionResult<Readonly<Record<string, T>>>

type RecordLevelSpec<TChild> = {
  readonly maxKeys: number
  readonly limitReason: ButtonBindingScopesInspectionReason
  readonly invalidKeyReason: ButtonBindingScopesInspectionReason
  readonly normalizeKey: (rawKey: string) => string | undefined
  readonly inspectChild: (rawChild: unknown, state: InspectState) => ValueInspectionResult<TChild>
}

function inspectRecordEntries<TChild extends Record<string, unknown>>(entries: readonly (readonly [string, unknown])[], state: InspectState, spec: RecordLevelSpec<TChild>): LevelInspectionResult<TChild> {
  const result: Record<string, TChild> = {}
  for (const [rawKey, rawChild] of entries) {
    const key = spec.normalizeKey(rawKey)
    if (!key) {
      if (state.strict) return {ok: false, reason: spec.invalidKeyReason}
      continue
    }
    if (state.strict && Object.hasOwn(result, key)) return {ok: false, reason: 'invalid_entry'}
    const inspected = spec.inspectChild(rawChild, state)
    if (!inspected.ok) return inspected
    const value = inspected.value
    if (Object.keys(value).length) result[key] = value
  }
  return {ok: true, value: sortObject(result)}
}

function inspectRecordLevel<TChild extends Record<string, unknown>>(rawRecord: unknown, state: InspectState, spec: RecordLevelSpec<TChild>, topLevel: boolean): LevelInspectionResult<TChild> {
  if (!plain(rawRecord) || hasDangerousKey(rawRecord)) {
    return topLevel || state.strict ? {ok: false, reason: 'unsafe'} : {ok: true, value: Object.freeze({})}
  }
  const entries = Object.entries(rawRecord)
  if (entries.length > spec.maxKeys) return {ok: false, reason: spec.limitReason}
  return inspectRecordEntries(entries, state, spec)
}

const LAYOUT_LEVEL_SPEC: RecordLevelSpec<ButtonBindingPositionMap> = {
  maxKeys: VISUAL_BUTTON_BINDING_MAX_LAYOUTS_PER_SURFACE,
  limitReason: 'layouts',
  invalidKeyReason: 'invalid_entry',
  normalizeKey: normalizeButtonBindingLayoutRef,
  inspectChild: inspectPositions
}

const SURFACE_LEVEL_SPEC: RecordLevelSpec<ButtonBindingLayoutMap> = {
  maxKeys: VISUAL_BUTTON_BINDING_MAX_SURFACES_PER_COMPOSITION,
  limitReason: 'surfaces',
  invalidKeyReason: 'invalid_entry',
  normalizeKey: normalizeButtonBindingSurface,
  inspectChild: (raw, state) => inspectRecordLevel(raw, state, LAYOUT_LEVEL_SPEC, false)
}

const COMPOSITION_LEVEL_SPEC: RecordLevelSpec<ButtonBindingSurfaceMap> = {
  maxKeys: VISUAL_BUTTON_BINDING_MAX_COMPOSITIONS_PER_SCOPE,
  limitReason: 'compositions',
  invalidKeyReason: 'invalid_entry',
  normalizeKey: normalizeButtonBindingCompositionRef,
  inspectChild: (raw, state) => inspectRecordLevel(raw, state, SURFACE_LEVEL_SPEC, false)
}

const SCOPE_LEVEL_SPEC: RecordLevelSpec<ButtonBindingCompositionMap> = {
  maxKeys: VISUAL_BUTTON_BINDING_MAX_SCOPES,
  limitReason: 'scopes',
  invalidKeyReason: 'unsafe',
  normalizeKey: normalizeButtonBindingScope,
  inspectChild: (raw, state) => inspectRecordLevel(raw, state, COMPOSITION_LEVEL_SPEC, false)
}

function parseVisualButtonBindings(value: unknown, strict: boolean): VisualButtonBindingScopesInspection {
  if (value === undefined) return {ok: true, value: Object.freeze({})}
  const state: InspectState = {remaining: VISUAL_BUTTON_BINDING_MAX_ENTRIES, strict}
  return inspectRecordLevel(value, state, SCOPE_LEVEL_SPEC, true)
}

/** Strict validation for imports and atomic merges: rejects prototype keys,
 * budget overflows, unknown actions, malformed entries and dangling references. */
export function inspectVisualButtonBindings(value: unknown): VisualButtonBindingScopesInspection {
  return parseVisualButtonBindings(value, true)
}

/** Safe runtime normalization for persisted compositions. Drops corrupt entries
 * (and their linked swap peers) without discarding unrelated valid bindings. */
export function normalizeVisualButtonBindings(value: unknown): VisualButtonBindingScopes {
  const inspected = parseVisualButtonBindings(value, false)
  return inspected.ok ? inspected.value : Object.freeze({})
}

function countNestedBindingKeys(value: unknown, depth: number): number {
  if (!plain(value)) return 0
  if (depth === 0) return Object.keys(value).length
  let total = 0
  for (const child of Object.values(value)) total += countNestedBindingKeys(child, depth - 1)
  return total
}

export function countVisualButtonBindingValues(value: unknown): number {
  return countNestedBindingKeys(value, 4)
}
