import type {ReactNode} from 'react'
import type {LayoutHostCapability} from './layout'

// Central, typed registry for the official host controls and the host-owned
// region semantics. External documents may select these public entries, but
// they can never provide host content, rename a control into another action or
// claim a capability that the mounted host cannot actually perform.

export type VisualPageMenuRenderOptions = {
  readonly includeFavorite?: boolean
  readonly triggerClassName?: string
  readonly triggerAttributes?: Readonly<Record<string, string | undefined>>
  readonly mountId?: string
  readonly label?: string
  readonly triggerFocus?: string
}

export type VisualButtonExtraActionId = 'comments' | 'playlist' | 'download' | 'share' | 'lyricsEdit' | 'lyricsBias' | 'sleepTimer'

export type VisualButtonActionState = {
  readonly available?: boolean
  readonly disabled?: boolean
  readonly active?: boolean
  readonly busy?: boolean
  readonly reason?: string
  readonly label?: string
}

export type VisualHostCallbacks = {
  readonly onBack?: () => void
  readonly onDisplayToggle?: () => void
  readonly onCustomize?: () => void
  readonly onExpand?: () => void
  readonly onQueue?: () => void
  readonly onFavorite?: () => void
  readonly favoritePending?: boolean
  readonly displayMode?: 'lyrics' | 'cover'
  readonly compact?: boolean
  /** Trusted host-owned pageMenu (`more`) renderer preserving anchor, focus return and sheet behavior. */
  readonly renderPageMenu?: (options?: VisualPageMenuRenderOptions) => ReactNode
  /** Trusted host-owned actions wrapper preserving status/floating/mini siblings when `player.actions#menuTrigger` is rebound. */
  readonly renderActions?: (menuNode: ReactNode) => ReactNode
  /** Trusted host-owned handlers for extended standard page actions. */
  readonly actionHandlers?: Readonly<Partial<Record<VisualButtonExtraActionId, () => void>>>
  /** Runtime availability/disabled/active state for standard & extended button actions. */
  readonly actionStates?: Readonly<Record<string, VisualButtonActionState | undefined>>
}

export type HostControlId = 'playPause' | 'play' | 'pause' | 'previous' | 'next' | 'seek' | 'volume' | 'queue' | 'favorite' | 'lyrics' | 'mode' | 'speed' | 'back' | 'close' | 'expand' | 'collapse' | 'cover' | 'title' | 'duration'

export type HostSlotId =
  | 'top'
  | 'back'
  | 'title'
  | 'heading'
  | 'favorite'
  | 'actions'
  | 'toolbar'
  | 'replace_video'
  | 'collection'
  | 'meta_actions'
  | 'cover'
  | 'lyrics'
  | 'progress'
  | 'transport'
  | 'previous'
  | 'next'
  | 'volume'
  | 'lyrics_toggle'
  | 'queue'
  | 'lyrics_queue'
  | 'lyrics_chapter'
  | 'lyrics_progress'
  | 'lyrics_transport'
  | 'lyrics_tools'
  | 'lyrics_error'
  | 'mode'
  | 'primary'
  | 'collapse'
  | 'commands'
  | 'overlay'
  | 'error'

// Host-owned content slots are trusted React content supplied by the host
// wrapper, never by plugin documents or component parameters. Each slot is
// typed and may stand in for selected official controls so mount info,
// capabilities and the safety rail keep reflecting what is really mounted.
export type HostSlotSpec = {
  readonly id: HostSlotId
  readonly purpose: string
  readonly description: string
  readonly controls: readonly HostControlId[]
  readonly regions: readonly string[]
}

function slot(id: HostSlotId, purpose: string, description: string, controls: readonly HostControlId[], regions: readonly string[]): HostSlotSpec {
  return Object.freeze({
    id,
    purpose,
    description,
    controls: Object.freeze([...controls]),
    regions: Object.freeze([...regions])
  })
}

const SLOT_LIST: readonly HostSlotSpec[] = Object.freeze([
  slot('top', '顶部播放栏', '宿主顶部栏内容与操作', [], ['player.top', 'lyrics.top']),
  slot('back', '返回或收起', '关闭当前播放页或返回上一级', ['back'], ['player.back', 'lyrics.back']),
  slot('title', '曲目信息', '显示当前曲目名称、歌手与来源信息', ['title'], ['player.title', 'lyrics.title']),
  slot('heading', '大屏标题', '大屏歌词模式的标题与歌手信息', ['title'], ['player.heading']),
  slot('favorite', '喜欢当前歌曲', '喜欢或取消喜欢当前曲目', ['favorite'], ['player.favorite', 'lyrics.favorite']),
  slot('actions', '页面操作菜单', '打开播放设置、睡眠定时等页面操作', [], ['player.actions', 'lyrics.actions']),
  slot('toolbar', '播放页附加工具', '章节、评论、字幕与附加操作', [], ['player.toolbar', 'lyrics.toolbar']),
  slot('replace_video', '更换视频', '更换大屏当前视频关联', [], ['player.replace_video']),
  slot('collection', '选集', '打开大屏当前视频合集或分 P', [], ['player.collection']),
  slot('meta_actions', '曲目信息附加操作', '紧凑页曲目信息旁的字幕、视频与评论入口', [], ['player.meta_actions']),
  slot('cover', '封面与视频舞台', '显示封面、视频、字幕、弹幕与全屏控件', ['cover'], ['player.cover', 'lyrics.cover']),
  slot('lyrics', '歌词内容', '只渲染歌词内容，不递归装配播放页', [], ['player.lyrics', 'player.display', 'lyrics.content']),
  slot('progress', '播放进度', '预览并提交当前曲目的播放位置', ['seek'], ['player.progress', 'lyrics.progress']),
  slot('transport', '播控组合', '上一首、播放暂停与下一首', ['previous', 'playPause', 'next'], ['player.transport', 'player.controls', 'lyrics.transport', 'lyrics.controls']),
  slot('previous', '上一首', '切换到上一首或回到当前曲目开头', ['previous'], ['player.previous']),
  slot('next', '下一首', '切换到队列中的下一首', ['next'], ['player.next']),
  slot('volume', '音量', '调整当前输出音量', ['volume'], ['player.volume', 'lyrics.volume']),
  slot('lyrics_toggle', '歌词切换', '在歌词与封面显示之间切换', ['lyrics'], ['player.lyrics_toggle', 'player.display_toggle', 'lyrics.lyrics_toggle']),
  slot('queue', '播放队列', '打开或收起播放队列', ['queue'], ['player.queue', 'lyrics.queue']),
  slot('lyrics_queue', '大屏歌词队列', '大屏歌词模式的播放队列入口', ['queue'], ['player.lyrics_queue']),
  slot('lyrics_chapter', '大屏歌词章节', '大屏歌词模式的章节入口', [], ['player.lyrics_chapter']),
  slot('lyrics_progress', '大屏歌词进度', '大屏歌词模式的播放进度', ['seek'], ['player.lyrics_progress']),
  slot('lyrics_transport', '大屏歌词播控', '大屏歌词模式的上一首、播放暂停与下一首', ['previous', 'playPause', 'next'], ['player.lyrics_transport']),
  slot('lyrics_tools', '大屏歌词工具', '大屏歌词的匹配与偏移工具栏', [], ['player.lyrics_tools']),
  slot('lyrics_error', '大屏歌词错误', '大屏歌词模式的播放错误与重试提示', [], ['player.lyrics_error']),
  slot('mode', '播放模式', '循环切换顺序、列表循环、单曲循环与随机播放', ['mode'], ['player.mode', 'lyrics.mode']),
  slot('primary', '主播放按钮', '播放或暂停当前曲目', ['playPause'], ['player.primary', 'lyrics.primary']),
  slot('collapse', '收起播放页', '收起当前完整播放页', ['collapse'], ['player.collapse']),
  slot('commands', '扩展命令', '播放页工具栏中的扩展命令入口', [], ['player.commands']),
  slot('overlay', '歌词舞台装饰', '只承载可替换或移除的舞台装饰；评论、编辑与提示等宿主交互面板独立挂载', [], ['player.overlay']),
  slot('error', '大屏播放错误', '大屏播放页的错误与重试提示', [], ['player.error'])
])

const SLOT_BY_REGION: ReadonlyMap<string, HostSlotSpec> = (() => {
  const map = new Map<string, HostSlotSpec>()
  for (const item of SLOT_LIST) for (const region of item.regions) map.set(region, item)
  return map
})()

export const HOST_SLOT_SPECS: readonly HostSlotSpec[] = SLOT_LIST

export function listHostSlotSpecs(): readonly HostSlotSpec[] {
  return SLOT_LIST
}

export function resolveHostSlotSpec(regionId: string | undefined): HostSlotSpec | undefined {
  return regionId ? SLOT_BY_REGION.get(regionId) : undefined
}

export type HostControlParamSpec = {readonly kind: 'string'; readonly maxLength: number} | {readonly kind: 'boolean'} | {readonly kind: 'number'; readonly min: number; readonly max: number}

type HostControlParamValue = string | number | boolean

export type HostControlParams = Readonly<Record<string, HostControlParamValue>>

export type HostControlKind = 'toggle' | 'play' | 'pause' | 'step' | 'slider' | 'volume' | 'action' | 'mode' | 'display' | 'back' | 'expand'

export type HostControlSpec = {
  readonly id: HostControlId
  readonly aliases: readonly string[]
  readonly kind: HostControlKind
  readonly purpose: string
  readonly description: string
  readonly params: Readonly<Record<string, HostControlParamSpec>>
  readonly focus: string
  readonly capability?: LayoutHostCapability
  readonly capabilities: readonly LayoutHostCapability[]
  readonly actions: readonly string[]
  readonly interactive: boolean
}

const LABEL_PARAM: Readonly<Record<string, HostControlParamSpec>> = Object.freeze({
  label: Object.freeze({kind: 'string' as const, maxLength: 40})
})

function spec(id: HostControlId, kind: HostControlKind, purpose: string, description: string, focus: string, capability: LayoutHostCapability | undefined, actions: readonly string[], aliases: readonly string[] = [], interactive = true): HostControlSpec {
  return Object.freeze({
    id,
    aliases: Object.freeze([...aliases]),
    kind,
    purpose,
    description,
    params: interactive ? LABEL_PARAM : Object.freeze({}),
    focus,
    ...(capability ? {capability} : {}),
    capabilities: Object.freeze(capability ? [capability] : []),
    actions: Object.freeze([...actions]),
    interactive
  })
}

const SPEC_LIST: readonly HostControlSpec[] = Object.freeze([
  spec('playPause', 'toggle', '播放或暂停', '切换当前曲目的播放状态', 'visual:play', 'play', ['player.toggle'], ['toggle']),
  spec('play', 'play', '播放', '仅当当前不在播放时开始播放', 'visual:play', 'play', ['player.play']),
  spec('pause', 'pause', '暂停', '仅当当前正在播放时暂停', 'visual:play', 'play', ['player.pause']),
  spec('previous', 'step', '上一首', '切换到上一首或回到当前曲目开头', 'visual:previous', 'previous', ['player.previous']),
  spec('next', 'step', '下一首', '切换到队列中的下一首', 'visual:next', 'next', ['player.next']),
  spec('seek', 'slider', '播放进度', '预览并提交当前曲目的播放位置', 'visual:progress', 'seek', ['player.seek'], ['progress']),
  spec('volume', 'volume', '音量', '调整当前输出音量', 'visual:volume', 'volume', ['player.setVolume']),
  spec('queue', 'action', '播放队列', '打开或收起播放队列', 'visual:queue', 'queue', ['host.openQueue']),
  spec('favorite', 'action', '喜欢当前歌曲', '喜欢或取消喜欢当前曲目', 'visual:favorite', 'favorite', ['player.toggleFavorite'], ['toggleFavorite']),
  spec('lyrics', 'display', '切换歌词与封面', '在歌词与封面显示之间切换', 'visual:lyrics-toggle', 'lyrics', ['display.toggle'], ['display']),
  spec('mode', 'mode', '播放模式', '循环切换顺序、列表循环、单曲循环与随机播放', 'visual:mode', undefined, ['player.setMode']),
  spec('speed', 'mode', '播放速度', '显示当前播放速度', 'visual:speed', undefined, [], [], false),
  spec('back', 'back', '返回完整播放页', '收起当前播放页或返回上一级', 'visual:back', 'back', ['host.back']),
  spec('close', 'back', '关闭播放页', '关闭当前播放页', 'visual:back', 'back', ['host.close']),
  spec('expand', 'expand', '展开播放页', '展开当前播放页', 'visual:expand', 'back', ['host.expand']),
  spec('collapse', 'back', '收起播放页', '收起当前播放页', 'visual:back', 'back', ['host.collapse']),
  spec('cover', 'display', '封面', '显示当前曲目封面', 'visual:cover', undefined, [], [], false),
  spec('title', 'display', '曲目信息', '显示当前曲目名称与歌手', 'visual:title', undefined, [], [], false),
  spec('duration', 'display', '总时长', '显示当前曲目总时长', 'visual:duration', undefined, [], [], false)
])

const SPEC_BY_ID: ReadonlyMap<string, HostControlSpec> = new Map(SPEC_LIST.map(item => [item.id, item]))
const SPEC_BY_INPUT: ReadonlyMap<string, HostControlSpec> = (() => {
  const map = new Map<string, HostControlSpec>()
  for (const item of SPEC_LIST) {
    map.set(item.id, item)
    map.set(`host/controls/${item.id}`, item)
    for (const alias of item.aliases) {
      map.set(alias, item)
      map.set(`host/controls/${alias}`, item)
    }
  }
  return map
})()

export const HOST_CONTROL_SPECS: readonly HostControlSpec[] = SPEC_LIST

export function listHostControlSpecs(): readonly HostControlSpec[] {
  return SPEC_LIST
}

/** Resolve a public host control id, legacy internal alias or trusted host/controls reference. */
export function resolveHostControlId(value: unknown): HostControlId | undefined {
  if (typeof value !== 'string' || !value || value.length > 96) return undefined
  return SPEC_BY_INPUT.get(value)?.id
}

const SINGLE_CONTROL_ACTIONS = Object.freeze({
  back: 'back',
  close: 'back',
  collapse: 'back',
  expand: 'back',
  favorite: 'favorite',
  queue: 'queue',
  mode: 'mode',
  previous: 'previous',
  playPause: 'playPause',
  play: 'play',
  pause: 'pause',
  next: 'next',
  lyrics: 'lyrics'
} as const)

export function singleControlAction(value: unknown) {
  const id = resolveHostControlId(value)
  return id && Object.hasOwn(SINGLE_CONTROL_ACTIONS, id) ? SINGLE_CONTROL_ACTIONS[id as keyof typeof SINGLE_CONTROL_ACTIONS] : undefined
}

export function getHostControlSpec(value: unknown): HostControlSpec | undefined {
  const id = resolveHostControlId(value)
  return id ? SPEC_BY_ID.get(id) : undefined
}

export function hostControlReference(value: unknown): string | undefined {
  const id = resolveHostControlId(value)
  return id ? `host/controls/${id}` : undefined
}

export function hostControlCapability(value: unknown): LayoutHostCapability | undefined {
  return getHostControlSpec(value)?.capability
}

function normalizeParamEntry(schema: HostControlParamSpec, entry: unknown): HostControlParamValue | undefined {
  let value: HostControlParamValue | undefined
  if (schema.kind === 'string') {
    if (typeof entry === 'string' && entry.length > 0 && entry.length <= schema.maxLength && !/\p{Cc}/u.test(entry)) value = entry
  } else if (schema.kind === 'boolean') {
    if (typeof entry === 'boolean') value = entry
  } else if (typeof entry === 'number' && Number.isFinite(entry) && entry >= schema.min && entry <= schema.max) {
    value = entry
  }
  return value
}

export function normalizeHostControlParams(value: unknown, raw: unknown): HostControlParams {
  const specValue = getHostControlSpec(value)
  if (!specValue || !raw || typeof raw !== 'object' || Array.isArray(raw)) return Object.freeze({})
  const result: Record<string, HostControlParamValue> = {}
  for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
    const schema = Object.hasOwn(specValue.params, key) ? specValue.params[key] : undefined
    if (!schema) continue
    const normalized = normalizeParamEntry(schema, entry)
    if (normalized !== undefined) result[key] = normalized
  }
  return Object.freeze(result)
}

// Typed region plans replace scattered id/accept/requiredAction alias maps.
export type VisualRegionPlan =
  | {readonly kind: 'slot'; readonly slot: HostSlotId}
  | {readonly kind: 'widget'; readonly fallbackControl?: HostControlId}
  | {readonly kind: 'control'; readonly control: HostControlId; readonly allowedRequired?: readonly HostControlId[]; readonly fallback?: HostControlId}
  | {readonly kind: 'transport'; readonly controls: readonly HostControlId[]}

const TRANSPORT_CONTROLS: readonly HostControlId[] = Object.freeze(['previous', 'playPause', 'next'])
const PRIMARY_ALLOWED: readonly HostControlId[] = Object.freeze(SPEC_LIST.map(item => item.id))

const REGION_PLAN: Readonly<Record<string, VisualRegionPlan>> = Object.freeze({
  'player.lyrics': Object.freeze({kind: 'slot', slot: 'lyrics'}),
  'player.display': Object.freeze({kind: 'slot', slot: 'lyrics'}),
  'lyrics.content': Object.freeze({kind: 'slot', slot: 'lyrics'}),
  'player.top': Object.freeze({kind: 'slot', slot: 'top'}),
  'lyrics.top': Object.freeze({kind: 'slot', slot: 'top'}),
  'player.actions': Object.freeze({kind: 'slot', slot: 'actions'}),
  'lyrics.actions': Object.freeze({kind: 'slot', slot: 'actions'}),
  'player.toolbar': Object.freeze({kind: 'slot', slot: 'toolbar'}),
  'lyrics.toolbar': Object.freeze({kind: 'slot', slot: 'toolbar'}),
  'player.meta_actions': Object.freeze({kind: 'slot', slot: 'meta_actions'}),
  'player.commands': Object.freeze({kind: 'slot', slot: 'commands'}),
  'player.overlay': Object.freeze({kind: 'slot', slot: 'overlay'}),
  'player.heading': Object.freeze({kind: 'slot', slot: 'heading'}),
  'player.replace_video': Object.freeze({kind: 'slot', slot: 'replace_video'}),
  'player.collection': Object.freeze({kind: 'slot', slot: 'collection'}),
  'player.lyrics_queue': Object.freeze({kind: 'slot', slot: 'lyrics_queue'}),
  'player.lyrics_chapter': Object.freeze({kind: 'slot', slot: 'lyrics_chapter'}),
  'player.lyrics_progress': Object.freeze({kind: 'slot', slot: 'lyrics_progress'}),
  'player.lyrics_transport': Object.freeze({kind: 'slot', slot: 'lyrics_transport'}),
  'player.lyrics_tools': Object.freeze({kind: 'slot', slot: 'lyrics_tools'}),
  'player.lyrics_error': Object.freeze({kind: 'slot', slot: 'lyrics_error'}),
  'player.error': Object.freeze({kind: 'slot', slot: 'error'}),
  'player.collapse': Object.freeze({kind: 'control', control: 'collapse'}),
  'player.accessory': Object.freeze({kind: 'widget'}),
  'lyrics.accessory': Object.freeze({kind: 'widget'}),
  'player.primary': Object.freeze({kind: 'control', control: 'playPause', allowedRequired: PRIMARY_ALLOWED}),
  'player.previous': Object.freeze({kind: 'control', control: 'previous'}),
  'player.next': Object.freeze({kind: 'control', control: 'next'}),
  'player.transport': Object.freeze({kind: 'transport', controls: TRANSPORT_CONTROLS}),
  'player.controls': Object.freeze({kind: 'transport', controls: TRANSPORT_CONTROLS}),
  'player.volume': Object.freeze({kind: 'control', control: 'volume'}),
  'player.progress': Object.freeze({kind: 'control', control: 'seek'}),
  'player.favorite': Object.freeze({kind: 'control', control: 'favorite'}),
  'player.lyrics_toggle': Object.freeze({kind: 'control', control: 'lyrics'}),
  'player.display_toggle': Object.freeze({kind: 'control', control: 'lyrics'}),
  'player.queue': Object.freeze({kind: 'control', control: 'queue'}),
  'player.mode': Object.freeze({kind: 'control', control: 'mode'}),
  'player.back': Object.freeze({kind: 'control', control: 'back'}),
  'player.cover': Object.freeze({kind: 'control', control: 'cover'}),
  'player.title': Object.freeze({kind: 'control', control: 'title'}),
  'lyrics.cover': Object.freeze({kind: 'control', control: 'cover'}),
  'lyrics.title': Object.freeze({kind: 'control', control: 'title'}),
  'lyrics.mode': Object.freeze({kind: 'control', control: 'mode'}),
  'lyrics.back': Object.freeze({kind: 'control', control: 'back'}),
  'lyrics.favorite': Object.freeze({kind: 'control', control: 'favorite'}),
  'lyrics.progress': Object.freeze({kind: 'control', control: 'seek'}),
  'lyrics.volume': Object.freeze({kind: 'control', control: 'volume'}),
  'lyrics.queue': Object.freeze({kind: 'control', control: 'queue'}),
  'lyrics.lyrics_toggle': Object.freeze({kind: 'control', control: 'lyrics'})
})

function resolveRolePlan(accept: readonly string[], requiredAction: string | undefined): VisualRegionPlan | undefined {
  if (accept.includes('text.line') || accept.includes('text.word')) return REGION_PLAN['player.lyrics']
  if (accept.includes('widget')) return REGION_PLAN['player.accessory']
  if (accept.includes('progress')) return REGION_PLAN['player.progress']
  if (accept.includes('artwork')) return REGION_PLAN['player.cover']
  if (!accept.includes('control')) return undefined
  const required = resolveHostControlId(requiredAction)
  return required ? Object.freeze({...REGION_PLAN['player.primary'], control: required} as VisualRegionPlan) : REGION_PLAN['player.primary']
}

export function resolveVisualRegionPlan(id: string | undefined, accept: readonly string[], requiredAction?: string): VisualRegionPlan | undefined {
  if (id && Object.hasOwn(REGION_PLAN, id)) {
    const base = REGION_PLAN[id]
    if (base.kind !== 'control' || !base.allowedRequired || !requiredAction) return base
    const required = resolveHostControlId(requiredAction)
    return required && base.allowedRequired.includes(required) ? Object.freeze({...base, control: required}) : base
  }
  return resolveRolePlan(accept, requiredAction)
}

// Read-only surfaces (independent lyrics window and its editor preview) reuse
// the same registered region semantics but can only project read-only content
// slots and declarative widget trees. The role is derived from the public
// accept contract, never from a host-specific region id or plugin id.
export type ReadOnlyVisualRegionRole = 'title' | 'lyrics' | 'translation' | 'decoration' | 'widget'

export type ReadOnlyVisualRegionPlan = {readonly kind: 'slot'; readonly slot: 'title' | 'lyrics' | 'translation'} | {readonly kind: 'decoration'} | {readonly kind: 'widget'}

const READ_ONLY_REGION_ACCEPT: Readonly<Record<string, ReadOnlyVisualRegionRole>> = Object.freeze({
  title: 'title',
  'text.line': 'lyrics',
  'text.word': 'lyrics',
  'text.translation': 'translation',
  background: 'decoration',
  scene: 'decoration',
  visualizer: 'decoration',
  widget: 'widget'
})

export function resolveReadOnlyVisualRegionPlan(accept: string | readonly string[] | undefined): ReadOnlyVisualRegionPlan | undefined {
  const roles = typeof accept === 'string' ? [accept] : (accept ?? [])
  if (!roles.length) return undefined
  let selected: ReadOnlyVisualRegionRole | undefined
  for (const role of roles) {
    const category = READ_ONLY_REGION_ACCEPT[role]
    if (!category) return undefined
    if (selected && selected !== category) return undefined
    selected = category
  }
  if (!selected) return undefined
  if (selected === 'decoration' || selected === 'widget') return {kind: selected}
  return {kind: 'slot', slot: selected}
}

export function resolveReadOnlyVisualRegionRole(accept: string | readonly string[] | undefined): ReadOnlyVisualRegionRole | undefined {
  const plan = resolveReadOnlyVisualRegionPlan(accept)
  if (!plan) return undefined
  return plan.kind === 'slot' ? plan.slot : plan.kind
}

export function regionControlFor(id: string): HostControlId | undefined {
  const plan = Object.hasOwn(REGION_PLAN, id) ? REGION_PLAN[id] : undefined
  return plan?.kind === 'control' ? plan.control : undefined
}

export const SAFETY_ORDER: readonly {readonly capability: LayoutHostCapability; readonly control: HostControlId; readonly label: string}[] = Object.freeze([
  {capability: 'back', control: 'back', label: '返回完整播放页'},
  {capability: 'previous', control: 'previous', label: '上一首'},
  {capability: 'play', control: 'playPause', label: '播放或暂停'},
  {capability: 'next', control: 'next', label: '下一首'},
  {capability: 'favorite', control: 'favorite', label: '喜欢当前歌曲'},
  {capability: 'lyrics', control: 'lyrics', label: '切换歌词与封面'},
  {capability: 'queue', control: 'queue', label: '播放队列'}
])

const ALL_REQUIRED_CAPABILITIES: readonly LayoutHostCapability[] = Object.freeze(['back', 'previous', 'play', 'next', 'favorite', 'lyrics', 'queue', 'seek', 'volume'])

// A surface may intentionally omit a platform capability (for example the car
// large-screen surface has no host volume slot). That is tracked separately
// from capabilities that were actually verified as mounted and usable.
const REQUIRED_CAPABILITIES_BY_SURFACE: Readonly<Record<string, readonly LayoutHostCapability[]>> = Object.freeze({
  'large-screen': Object.freeze(['back', 'previous', 'play', 'next', 'favorite', 'lyrics', 'queue', 'seek'] as const),
  'large-screen-dock': Object.freeze(['previous', 'play', 'next', 'queue'] as const),
  'player-bar': Object.freeze(['previous', 'play', 'next', 'favorite', 'queue', 'seek', 'volume'] as const),
  'mini-player': Object.freeze(['volume'] as const)
})

export function requiredCapabilitiesForSurface(surface: string): readonly LayoutHostCapability[] {
  return Object.hasOwn(REQUIRED_CAPABILITIES_BY_SURFACE, surface) ? REQUIRED_CAPABILITIES_BY_SURFACE[surface] : ALL_REQUIRED_CAPABILITIES
}

export type PlayerBarHostProfile = {
  readonly mobile: boolean
  readonly width: number
}

/** The persistent bar mirrors the host's existing responsive presentation.
 * Narrow phone docks intentionally omit transport/volume, tablet portrait
 * docks restore transport but keep tools hidden, and narrow desktop docks
 * hide volume (plus the heart on very narrow windows). Required capabilities
 * follow those real host controls instead of treating CSS-hidden desktop
 * controls as missing. Mounted capabilities are still audited separately. */
export function requiredCapabilitiesForPlayerBarHost(profile: PlayerBarHostProfile): readonly LayoutHostCapability[] {
  const required = REQUIRED_CAPABILITIES_BY_SURFACE['player-bar']
  if (!Number.isFinite(profile.width) || profile.width <= 0) return required
  const hidden = new Set<LayoutHostCapability>()
  if (profile.width <= 960) hidden.add('volume')
  if (profile.mobile) {
    if (profile.width < 640) {
      hidden.add('previous')
      hidden.add('next')
    }
  } else if (profile.width <= 600) {
    hidden.add('favorite')
  }
  return required.filter(capability => !hidden.has(capability))
}

export function safetyStatus(capabilities: ReadonlySet<LayoutHostCapability>, required: readonly LayoutHostCapability[] = ALL_REQUIRED_CAPABILITIES) {
  const requiredSet = new Set(required)
  const missingControls = SAFETY_ORDER.filter(item => requiredSet.has(item.capability) && !capabilities.has(item.capability))
  const missingSeek = requiredSet.has('seek') && !capabilities.has('seek')
  const missingVolume = requiredSet.has('volume') && !capabilities.has('volume')
  return {missingControls, missingSeek, missingVolume, hasSafetyControls: missingControls.length > 0 || missingSeek || missingVolume}
}

export type HostControlStateView = {
  readonly current: {readonly id: string} | null
  readonly status: string
  readonly durationSeconds: number
}

export type HostControlAvailabilityReason = 'unknown_control' | 'unauthorized' | 'missing_callback' | 'no_track' | 'no_duration' | 'not_applicable'

export type HostControlAvailability = {
  readonly control: HostControlId | undefined
  readonly available: boolean
  readonly disabled: boolean
  readonly reason?: HostControlAvailabilityReason
  readonly capabilities: readonly LayoutHostCapability[]
  readonly actions: readonly string[]
  readonly focus?: string
  readonly params: HostControlParams
}

export type HostControlRuntime = {
  readonly preview: boolean
  readonly state: HostControlStateView
  readonly callbacks: VisualHostCallbacks
  readonly authorized: boolean
  readonly params?: unknown
}

function isActiveStatus(status: string): boolean {
  return status === 'playing' || status === 'buffering' || status === 'resolving'
}

function unavailable(spec: HostControlSpec, reason: HostControlAvailabilityReason, params: HostControlParams): HostControlAvailability {
  return Object.freeze({control: spec.id, available: false, disabled: true, reason, capabilities: Object.freeze([]), actions: Object.freeze([]), focus: spec.focus, params})
}

function available(spec: HostControlSpec, params: HostControlParams): HostControlAvailability {
  return Object.freeze({
    control: spec.id,
    available: true,
    disabled: false,
    capabilities: spec.capabilities,
    actions: spec.actions,
    focus: spec.focus,
    params
  })
}

type AvailabilityDecision = {readonly ok: true} | {readonly ok: false; readonly reason: HostControlAvailabilityReason}

const AVAILABLE_DECISION: AvailabilityDecision = Object.freeze({ok: true})
const decision = (ok: boolean, reason: HostControlAvailabilityReason): AvailabilityDecision => (ok ? AVAILABLE_DECISION : {ok: false, reason})

function playbackDecision(spec: HostControlSpec, runtime: HostControlRuntime): AvailabilityDecision | undefined {
  const current = Boolean(runtime.state.current)
  if (!['play', 'pause', 'playPause', 'previous', 'next'].includes(spec.id)) return undefined
  if (!current) return decision(false, 'no_track')
  if (spec.id === 'play') return decision(!isActiveStatus(runtime.state.status), 'not_applicable')
  if (spec.id === 'pause') return decision(isActiveStatus(runtime.state.status), 'not_applicable')
  return AVAILABLE_DECISION
}

function callbackDecision(spec: HostControlSpec, runtime: HostControlRuntime): AvailabilityDecision | undefined {
  const callbacks = runtime.callbacks
  if (spec.id === 'seek') return decision(runtime.state.durationSeconds > 0, 'no_duration')
  if (spec.id === 'favorite' || spec.id === 'lyrics') {
    if (!runtime.state.current) return decision(false, 'no_track')
    const callback = spec.id === 'favorite' ? callbacks.onFavorite : callbacks.onDisplayToggle
    return decision(runtime.preview || Boolean(callback), 'missing_callback')
  }
  if (spec.id === 'back' || spec.id === 'close' || spec.id === 'collapse' || spec.id === 'expand') {
    const callback = spec.id === 'expand' ? (callbacks.onExpand ?? callbacks.onBack) : (callbacks.onBack ?? callbacks.onExpand)
    return decision(Boolean(callback), 'missing_callback')
  }
  return undefined
}

function displayDecision(spec: HostControlSpec, runtime: HostControlRuntime): AvailabilityDecision {
  if (spec.id === 'title' || spec.id === 'cover') return decision(Boolean(runtime.state.current), 'no_track')
  return AVAILABLE_DECISION
}

/** Availability is computed from the real callbacks, authorization and current
 * playback state so a disabled or unauthorized control never claims a capability. */
export function resolveHostControlAvailability(control: string | HostControlSpec | undefined, runtime: HostControlRuntime): HostControlAvailability {
  const spec = typeof control === 'string' ? getHostControlSpec(control) : control
  if (!spec) return Object.freeze({control: undefined, available: false, disabled: true, reason: 'unknown_control', capabilities: Object.freeze([]), actions: Object.freeze([]), params: Object.freeze({})})
  const params = normalizeHostControlParams(spec.id, runtime.params)
  if (!runtime.authorized) return unavailable(spec, 'unauthorized', params)
  const result = playbackDecision(spec, runtime) ?? callbackDecision(spec, runtime) ?? displayDecision(spec, runtime)
  return result.ok ? available(spec, params) : unavailable(spec, result.reason, params)
}

/** Single source for widget gesture command mapping; host controls use the
 * same registry action names, while the actual player commands stay owned by
 * the store outside the layout tree. */
export type VisualWidgetCommand =
  | {readonly type: 'display-toggle'; readonly value?: string}
  | {readonly type: 'player-toggle'}
  | {readonly type: 'player-play'}
  | {readonly type: 'player-pause'}
  | {readonly type: 'player-next'}
  | {readonly type: 'player-previous'}
  | {readonly type: 'player-seek'; readonly ratio: number}
  | {readonly type: 'player-set-volume'; readonly value: number}
  | {readonly type: 'player-set-mode'; readonly mode: 'ordered' | 'repeat' | 'single' | 'shuffle'}
  | {readonly type: 'player-favorite'}
  | {readonly type: 'host-back'}
  | {readonly type: 'host-expand'}
  | {readonly type: 'host-queue'}

const DISPLAY_ACTIONS = new Set(['display.next', 'display.previous', 'display.toggle'])
const DISPLAY_MODES = new Set(['lyrics', 'stage', 'cover'])
const PLAYBACK_MODES = new Set(['ordered', 'repeat', 'single', 'shuffle'])
const SIMPLE_WIDGET_COMMANDS: Readonly<Record<string, VisualWidgetCommand>> = Object.freeze({
  'player.toggle': Object.freeze({type: 'player-toggle' as const}),
  'player.playPause': Object.freeze({type: 'player-toggle' as const}),
  'player.play': Object.freeze({type: 'player-play' as const}),
  'player.pause': Object.freeze({type: 'player-pause' as const}),
  'player.next': Object.freeze({type: 'player-next' as const}),
  'player.previous': Object.freeze({type: 'player-previous' as const}),
  'player.favorite': Object.freeze({type: 'player-favorite' as const}),
  'player.toggleFavorite': Object.freeze({type: 'player-favorite' as const}),
  'host.back': Object.freeze({type: 'host-back' as const}),
  'host.close': Object.freeze({type: 'host-back' as const}),
  'host.collapse': Object.freeze({type: 'host-back' as const}),
  'host.expand': Object.freeze({type: 'host-expand' as const}),
  'host.openQueue': Object.freeze({type: 'host-queue' as const})
})

type VisualWidgetParameterValue = string | number | boolean

type ParameterCommand = (value?: VisualWidgetParameterValue) => VisualWidgetCommand | undefined

function seekWidgetCommand(value?: VisualWidgetParameterValue): VisualWidgetCommand | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? {type: 'player-seek', ratio: Math.max(0, Math.min(1, value))} : undefined
}

function volumeWidgetCommand(value?: VisualWidgetParameterValue): VisualWidgetCommand | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? {type: 'player-set-volume', value: Math.max(0, Math.min(1, value))} : undefined
}

function modeWidgetCommand(value?: VisualWidgetParameterValue): VisualWidgetCommand | undefined {
  return typeof value === 'string' && PLAYBACK_MODES.has(value) ? {type: 'player-set-mode', mode: value as 'ordered' | 'repeat' | 'single' | 'shuffle'} : undefined
}

function displaySetWidgetCommand(value?: VisualWidgetParameterValue): VisualWidgetCommand | undefined {
  return typeof value === 'string' && DISPLAY_MODES.has(value) ? {type: 'display-toggle', value} : undefined
}

const PARAMETER_WIDGET_COMMANDS: Readonly<Record<string, ParameterCommand>> = Object.freeze({
  'player.seek': seekWidgetCommand,
  'player.setVolume': volumeWidgetCommand,
  'player.setMode': modeWidgetCommand,
  'display.set': displaySetWidgetCommand
})

function widgetCommandFor(action: string, value?: VisualWidgetParameterValue): VisualWidgetCommand | undefined {
  if (DISPLAY_ACTIONS.has(action)) return {type: 'display-toggle'}
  if (Object.hasOwn(PARAMETER_WIDGET_COMMANDS, action)) return PARAMETER_WIDGET_COMMANDS[action](value)
  return Object.hasOwn(SIMPLE_WIDGET_COMMANDS, action) ? SIMPLE_WIDGET_COMMANDS[action] : undefined
}

export function resolveVisualWidgetCommand(action: string, value?: VisualWidgetParameterValue): VisualWidgetCommand | undefined {
  return widgetCommandFor(action, value)
}
