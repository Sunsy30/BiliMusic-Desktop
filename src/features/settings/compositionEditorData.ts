import {useSyncExternalStore} from 'react'
import {
  collectLayoutRegions,
  getVisualComposition,
  getVisualSelection,
  subscribeVisualComposition,
  subscribeVisualSelection,
  visualDeviceLookupKeys,
  type PreparedVisualSelection,
  type VisualCatalogListing,
  type VisualCompositionDraft,
  type VisualCompositionState,
  type VisualLayoutNode,
  type VisualSelectionSnapshot
} from '../visual/index'

export type DeclaredParam = {
  readonly id: string
  readonly type: 'number' | 'color' | 'boolean' | 'enum' | 'string'
  readonly label?: string
  readonly min?: number
  readonly max?: number
  readonly step?: number
  readonly values?: readonly string[]
  readonly default: string | number | boolean
}

export type ImportCandidate = {
  readonly state: VisualCompositionState
  readonly prepared: Extract<PreparedVisualSelection, {ok: true}>
  readonly missing: readonly {readonly target: string; readonly reason: string; readonly reference?: string}[]
  readonly warnings: readonly string[]
  readonly diffs: readonly CompositionDiffItem[]
}

export type Scope = 'region' | 'device' | 'global'

export const DEVICE_CHOICES = [
  {value: 'phone', label: '手机 · 390px'},
  {value: 'tablet', label: '平板 · 768px'},
  {value: 'desktop', label: '桌面 · 1280px'},
  {value: 'car', label: '车机 · 1280×720'},
  {value: 'floating', label: '悬浮窗 · 360×520'}
]

export type CompositionTargetOption = {readonly value: string; readonly label: string}

const DESKTOP_PLATFORMS = new Set(['macos', 'windows', 'linux'])
const MOBILE_PLATFORMS = new Set(['ios', 'android', 'harmony'])

function targetPlatformSupported(platform: string, target: string): boolean {
  if (target === 'layout:compact-player') return MOBILE_PLATFORMS.has(platform)
  if (target === 'layout:large-screen') return platform === 'car'
  if (target === 'layout:floating-lyrics' || target === 'layout:mini-player-window') return DESKTOP_PLATFORMS.has(platform)
  if (target === 'layout:player' || target === 'layout:lyrics') return platform !== 'car'
  return false
}

/** Display positions available on this device/platform only. Phone edits the
 * compact player, tablet/desktop edit the real playback targets, car edits the
 * large-screen player, and desktop auxiliary windows edit their own surfaces. */
function deviceClassFor(platform: string, deviceInput?: string): string {
  const rawDevice = (deviceInput || '').trim().toLowerCase()
  if (platform === 'car' || rawDevice === 'car') return 'car'
  if (rawDevice === 'phone' || rawDevice === 'tablet') return rawDevice
  return 'desktop'
}

export function availableTargetsFor(platformInput: string | undefined, deviceInput?: string): readonly CompositionTargetOption[] {
  const platform = (platformInput || 'linux').trim().toLowerCase()
  const device = deviceClassFor(platform, deviceInput)
  const options: CompositionTargetOption[] = []
  const add = (value: string, label: string) => {
    if (targetPlatformSupported(platform, value)) options.push({value, label})
  }
  if (device === 'car') add('layout:large-screen', '大屏播放页')
  else if (device === 'phone') add('layout:compact-player', '紧凑播放页')
  else if (device === 'tablet') {
    add('layout:compact-player', '紧凑播放页')
    add('layout:player', '播放页')
    add('layout:lyrics', '歌词页')
  } else {
    add('layout:player', '播放页')
    add('layout:lyrics', '歌词页')
    add('layout:floating-lyrics', '独立歌词窗')
    add('layout:mini-player-window', '迷你播放窗')
  }
  if (!options.length) add('layout:player', '播放页')
  return Object.freeze(options)
}

export function defaultTargetFor(platform: string | undefined, device: string | undefined, windowName?: string): string {
  const options = availableTargetsFor(platform, device)
  if (windowName === 'floating') {
    const floating = options.find(option => option.value === 'layout:floating-lyrics')
    if (floating) return floating.value
  }
  const rawDevice = (device || '').trim().toLowerCase()
  let preferred = 'layout:player'
  if (platform === 'car') preferred = 'layout:large-screen'
  else if (rawDevice === 'phone') preferred = 'layout:compact-player'
  if (options.some(option => option.value === preferred)) return preferred
  return options[0]?.value ?? 'layout:player'
}

/** Cross-device previews are read-only and must never write to the local scope. */
export function readOnlyPreviewFor(hostDevice: string | undefined, previewDevice: string): boolean {
  const host = deviceClassFor('', hostDevice || 'desktop')
  const preview = deviceClassFor('', previewDevice)
  return preview !== host
}

const DEVICE_WIDTH: Readonly<Record<string, number>> = {phone: 390, tablet: 768, desktop: 1280, car: 1280, floating: 360}

export const LAYOUT_TARGETS = [
  {value: 'layout:player', label: '播放页'},
  {value: 'layout:compact-player', label: '紧凑播放页'},
  {value: 'layout:mini-player', label: '迷你播放器'},
  {value: 'layout:lyrics', label: '歌词页'},
  {value: 'layout:floating-lyrics', label: '独立歌词窗'}
]

export const FLOATING_LAYOUT_SURFACE = 'floating-lyrics'

export const SCOPE_OPTIONS = [
  {value: 'region', label: '当前区域'},
  {value: 'device', label: '此设备覆盖'},
  {value: 'global', label: '所有设备'}
]

const HOST_CONTROLS_BY_ACCEPT: Readonly<Record<string, readonly string[]>> = {
  control: ['playPause', 'play', 'pause', 'previous', 'next', 'queue', 'favorite', 'lyrics', 'mode', 'volume', 'back', 'close', 'expand', 'collapse'],
  progress: ['seek'],
  artwork: ['cover'],
  title: ['title'],
  widget: ['volume', 'queue', 'favorite', 'lyrics']
}

export const REASON_LABELS: Readonly<Record<string, string>> = {
  inactive: '插件未启用或未安装',
  platform_excluded: '当前平台不支持',
  capability_unavailable: '缺少所需能力',
  permission_denied: '权限未授予',
  invalid_document: '贡献文档无效',
  not_found: '找不到贡献',
  reference_denied: '引用未授权',
  reference_missing: '依赖未安装',
  reference_inactive: '依赖已停用',
  reference_cycle: '引用循环',
  reference_depth: '引用嵌套过深',
  surface_mismatch: '布局表面不匹配',
  unavailable: '暂不可用',
  fallback: '使用内置回退',
  load_failed: '读取失败',
  stale_revision: '搭配已在本机其他窗口更新，请重新打开编辑器',
  stale_account: '账号已切换，请重新打开编辑器',
  stale_context: '搭配状态已变化，请重新打开编辑器',
  write_failed: '写入本机搭配失败',
  read_only: '当前窗口为只读，无法保存',
  lock_failed: '无法取得保存锁，请稍后重试',
  storage_corrupt: '本机搭配数据损坏，未写入',
  unsupported_version: '本机搭配数据版本不受支持',
  invalid_state: '本机搭配状态无效'
}

const PARAM_TYPES = new Set(['number', 'color', 'boolean', 'enum', 'string'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isParamType(value: unknown): value is DeclaredParam['type'] {
  return typeof value === 'string' && PARAM_TYPES.has(value)
}

export function deviceWidthFor(device: string) {
  return DEVICE_WIDTH[device] ?? 390
}

export function previewWidthFor(device: string, surface: string) {
  return surface === 'mini-player' ? 400 : deviceWidthFor(device)
}

export function acceptRoles(node: VisualLayoutNode): string[] {
  if (!node.accept) return []
  return typeof node.accept === 'string' ? [node.accept] : [...node.accept]
}

function declaredParamDefault(raw: Record<string, unknown>, type: DeclaredParam['type']): string | number | boolean {
  let value: string | number | boolean = ''
  if (type === 'number') value = typeof raw.default === 'number' ? raw.default : 0
  else if (type === 'boolean') value = typeof raw.default === 'boolean' ? raw.default : false
  else if (typeof raw.default === 'string') value = raw.default
  else if (type === 'enum' && Array.isArray(raw.values) && typeof raw.values[0] === 'string') value = raw.values[0]
  return value
}

function parseDeclaredParam(raw: unknown): DeclaredParam | undefined {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !isParamType(raw.type)) return undefined
  const type = raw.type
  return {
    id: raw.id,
    type,
    ...(typeof raw.label === 'string' ? {label: raw.label} : {}),
    ...(type === 'number' && typeof raw.min === 'number' ? {min: raw.min} : {}),
    ...(type === 'number' && typeof raw.max === 'number' ? {max: raw.max} : {}),
    ...(type === 'number' && typeof raw.step === 'number' ? {step: raw.step} : {}),
    ...(type === 'enum' && Array.isArray(raw.values) ? {values: raw.values.filter((value): value is string => typeof value === 'string')} : {}),
    default: declaredParamDefault(raw, type)
  }
}

export function collectDeclaredParams(snapshot: VisualSelectionSnapshot | undefined): DeclaredParam[] {
  if (!snapshot) return []
  const found = new Map<string, DeclaredParam>()
  for (const entry of snapshot.entries) {
    if (entry.kind !== 'plugin' || !entry.document) continue
    const defs = entry.document.params
    if (!Array.isArray(defs)) continue
    for (const item of defs) {
      const param = parseDeclaredParam(item)
      if (param && !found.has(param.id)) found.set(param.id, param)
    }
  }
  return [...found.values()]
}

export function choiceValueFromDraft(intents: VisualCompositionState['intents'], target: string, scope: Scope, device: string, windowName?: string): string {
  let choice
  if (scope === 'region') choice = intents.regions[target]
  else if (scope === 'device') {
    for (const key of visualDeviceLookupKeys(device, windowName)) {
      choice = intents.devices[key]?.[target]
      if (choice) break
    }
  } else choice = intents.global[target]
  if (!choice) return '__inherit'
  if (choice.kind === 'builtin') return 'builtin'
  if (choice.kind === 'off') return 'off'
  return choice.ref
}

export function hexColorValue(value: unknown): string {
  if (typeof value === 'string' && /^#[\da-fA-F]{6}$/.test(value)) return value
  if (typeof value === 'string' && /^#[\da-fA-F]{3}$/.test(value)) return `#${value[1]}${value[1]}${value[2]}${value[2]}${value[3]}${value[3]}`
  if (typeof value === 'string' && /^#[\da-fA-F]{8}$/.test(value)) return value.slice(0, 7)
  return '#000000'
}

export function downloadJson(filename: string, text: string) {
  if (typeof document === 'undefined') return false
  try {
    const blob = new Blob([text], {type: 'application/json'})
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    link.rel = 'noopener'
    document.body.appendChild(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
    return true
  } catch {
    return false
  }
}

function compareText(left: string, right: string) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function sortedHostIds(roles: readonly string[]): string[] {
  const ids = new Set<string>()
  for (const role of roles) for (const id of HOST_CONTROLS_BY_ACCEPT[role] ?? []) ids.add(id)
  return [...ids].sort(compareText)
}

function recordSupportsSurface(record: VisualCatalogListing['available'][number], surface: string | undefined) {
  if (!surface || surface !== FLOATING_LAYOUT_SURFACE || record.category !== 'widgets') return true
  const document = record.document as Record<string, unknown>
  if (document.surface === surface) return true
  return Array.isArray(document.surfaces) && document.surfaces.some(item => item === surface)
}

function catalogBindingOptions(region: ReturnType<typeof collectLayoutRegions>[number], catalog: VisualCatalogListing | undefined, surface?: string) {
  const roles = acceptRoles(region.node)
  const allowWidgets = roles.some(role => role === 'widget' || role === 'control') || region.id.endsWith('.accessory')
  const allowEffects = roles.some(role => ['text.line', 'text.word', 'text.translation', 'background', 'scene', 'visualizer'].includes(role)) || region.id.includes('lyrics')
  const options: {value: string; label: string}[] = []
  for (const record of catalog?.available ?? []) {
    if (record.category === 'widgets' && !allowWidgets) continue
    if (record.category === 'effects' && !allowEffects) continue
    if (record.category !== 'widgets' && record.category !== 'effects') continue
    if (!recordSupportsSurface(record, surface)) continue
    options.push({value: record.reference, label: `${record.title} · ${record.plugin}`})
  }
  return options
}

export function bindingOptions(region: ReturnType<typeof collectLayoutRegions>[number], catalog: VisualCatalogListing | undefined, surface?: string): {value: string; label: string}[] {
  if (region.requiredAction) return [{value: `host/controls/${region.requiredAction}`, label: `宿主必需：${region.requiredAction}`}]
  const options = [
    {value: '__inherit', label: '跟随上层 / 预设'},
    {value: 'builtin', label: '宿主内置'},
    {value: 'off', label: '隐藏'}
  ]
  if (surface !== FLOATING_LAYOUT_SURFACE) {
    for (const id of sortedHostIds(acceptRoles(region.node))) options.push({value: `host/controls/${id}`, label: `宿主控件 · ${id}`})
  }
  options.push(...catalogBindingOptions(region, catalog, surface))
  return options
}

export function layoutOptions(catalog: VisualCatalogListing | undefined, surface: string) {
  const options = [
    {value: '__inherit', label: '跟随上层 / 预设'},
    {value: 'builtin', label: '宿主内置布局'}
  ]
  for (const record of catalog?.available ?? []) {
    if (record.category !== 'layouts') continue
    if (typeof record.document.surface === 'string' && record.document.surface !== surface) continue
    options.push({value: record.reference, label: `${record.title} · ${record.plugin}`})
  }
  return options
}

export function previewExtensionManifest(entry: {readonly reference?: string}, catalog: VisualCatalogListing | undefined) {
  if (!entry.reference) return undefined
  return catalog?.available.find(record => record.reference === entry.reference)?.extension.manifest
}

export function recordTitle(reference: string | undefined, catalog: VisualCatalogListing | undefined): string | undefined {
  if (!reference) return undefined
  return catalog?.available.find(record => record.reference === reference)?.title
}

export function activePresetLabel(snapshot: VisualSelectionSnapshot, catalog?: VisualCatalogListing) {
  const entry = snapshot.byTarget.preset
  if (!entry || entry.kind === 'off') return '内置播放器'
  if (entry.kind === 'plugin') return recordTitle(entry.reference, catalog) ?? entry.title ?? entry.reference ?? entry.id ?? '外部搭配'
  if (entry.reason) return `内置播放器（${REASON_LABELS[entry.reason] ?? entry.reason}）`
  return '内置播放器'
}

export function bindingLabel(choice: string, effective: string | undefined): string {
  if (choice === '__inherit') return effective ? `跟随预设 · ${effective}` : '跟随预设'
  if (choice === 'builtin') return '内置'
  if (choice === 'off') return '隐藏'
  return choice
}

export function scopeOptionsFor(device: string) {
  return SCOPE_OPTIONS.map(option => {
    if (option.value !== 'device') return option
    const label = DEVICE_CHOICES.find(item => item.value === device)?.label.split(' · ')[0] ?? device
    return {value: option.value, label: `此设备覆盖 · ${label}`}
  })
}

export function presetSelectValueFor(draft: VisualCompositionState) {
  const scoped = draft as Partial<VisualCompositionDraft>
  const scope: Scope = scoped.scope === 'global' ? 'global' : 'device'
  const device = typeof scoped.device === 'string' ? scoped.device : ''
  const windowName = typeof scoped.window === 'string' ? scoped.window : undefined
  const raw = choiceValueFromDraft(draft.intents, 'preset', scope, device, windowName)
  if (raw === 'builtin') return '__builtin'
  if (raw === '__inherit') return '__inherit'
  return raw
}

export function presetSelectOptionsFor(catalog: VisualCatalogListing | undefined, value: string) {
  const options: {value: string; label: string}[] = [
    {value: '__builtin', label: '内置播放器'},
    {value: '__inherit', label: '跟随上层 / 预设'}
  ]
  for (const record of catalog?.available ?? []) {
    if (record.category === 'presets') options.push({value: record.reference, label: `${record.title} · ${record.plugin}`})
  }
  if (!options.some(option => option.value === value)) options.push({value, label: `当前：${value}`})
  return options
}

export function useVisualSelection(): VisualSelectionSnapshot {
  return useSyncExternalStore(subscribeVisualSelection, getVisualSelection, getVisualSelection)
}

export function useCompositionSnapshot() {
  return useSyncExternalStore(subscribeVisualComposition, getVisualComposition, getVisualComposition)
}

export function stageStatusText(preparing: boolean, previewError: string): string {
  if (preparing) return '正在准备…'
  if (previewError) return `回退到上次有效预览：${previewError}`
  return '与宿主播放页使用同一套布局和控件'
}

export type CompositionDiffItem = ReturnType<typeof import('../visual/index').diffVisualComposition>[number]

export function diffKindLabel(kind: CompositionDiffItem['kind']): string {
  if (kind === 'binding') return '绑定'
  if (kind === 'layout') return '布局树'
  if (kind === 'adjustment') return '区域调整'
  return '参数'
}

export function diffTargetLabel(item: CompositionDiffItem): string {
  if (item.kind === 'params') return item.key
  if (item.kind === 'adjustment') return `${item.target} · ${item.region}`
  return item.target
}

export function diffItemKey(item: CompositionDiffItem): string {
  if (item.kind === 'params') return `params:${item.scope ?? 'global'}:${item.key}`
  if (item.kind === 'layout') return `layout:${item.device}:${item.target}`
  if (item.kind === 'adjustment') return `adjustment:${item.device}:${item.target}:${item.region}`
  return `binding:${item.scope}:${item.target}`
}

export function footerStatusText(applying: boolean, notice: string, catalogError: string): string {
  if (applying) return '正在原子应用…'
  if (notice) return notice
  if (catalogError) return catalogError
  return '更改只在点击应用后生效'
}
