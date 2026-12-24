import {useSyncExternalStore} from 'react'
import {
  VISUAL_LYRIC_SCALE_PARAM,
  buttonActionLabel,
  collectLayoutRegions,
  collectVisualParamInstances,
  getVisualComposition,
  getScopedDraftOptionParam,
  getVisualSelection,
  isBuiltinCompositionSnapshot,
  isVisualOptionValueCompatible,
  isVisualParamValueCompatible,
  normalizeButtonActionId,
  resolveVisualEffectiveAppearance,
  subscribeVisualComposition,
  subscribeVisualSelection,
  visualActiveCompositionRef,
  visualActivePresetOptions,
  visualOptionDefaultValue,
  visualDeviceLookupKeys,
  type VisualComposition,
  type VisualLayoutValue,
  type VisualOptionDeclaration,
  type PreparedVisualSelection,
  type ResolvedButtonBindings,
  type ResolvedButtonPosition,
  type VisualCatalogListing,
  type VisualCompositionDraft,
  type VisualCompositionState,
  type VisualDeclaredParam,
  type VisualInstanceCollectionOptions,
  type VisualInstanceParamIdentity,
  type VisualLayoutNode,
  type VisualSelectionSnapshot,
  visualInstanceParamIdentityFor
} from '../visual/index'
import {compositionRegionPublicLabel} from './compositionPanelHelpers'

export type DeclaredParam = VisualDeclaredParam & {
  readonly instanceId: string
  readonly inputId: string
  readonly optionId?: string
  readonly option?: VisualOptionDeclaration
  readonly valueLabels?: Readonly<Record<string, string>>
  readonly instanceKey?: string
  readonly compositionRef?: string
  readonly target?: string
  readonly instancePath?: string
  readonly contributionRef?: string
  readonly identity?: VisualInstanceParamIdentity
  readonly stable?: boolean
  readonly ambiguous?: boolean
}

export type EditorOptionState = {
  readonly params: readonly DeclaredParam[]
  readonly values: Readonly<Record<string, VisualLayoutValue>>
  readonly overridden: Readonly<Record<string, boolean>>
}

export type ImportCandidate = {
  readonly state: VisualCompositionState
  readonly prepared: Extract<PreparedVisualSelection, {ok: true}>
  readonly missing: readonly {readonly target: string; readonly reason: string; readonly reference?: string}[]
  readonly warnings: readonly string[]
  readonly diffs: readonly CompositionDiffItem[]
  readonly target: ImportTarget
}

export type ImportTarget = {
  readonly device: string
  readonly window: string
  readonly platform: string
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

export function defaultTargetFor(platform: string | undefined, device: string | undefined, windowName?: string, compactViewport = false): string {
  const options = availableTargetsFor(platform, device)
  if (windowName === 'floating') {
    const floating = options.find(option => option.value === 'layout:floating-lyrics')
    if (floating) return floating.value
  }
  const rawDevice = (device || '').trim().toLowerCase()
  let preferred = 'layout:player'
  if (platform === 'car') preferred = 'layout:large-screen'
  else if (rawDevice === 'phone' || (rawDevice === 'tablet' && compactViewport)) preferred = 'layout:compact-player'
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

/** Enumerate declared parameters by real contribution instance. Same-name
 * parameters from different plugins or instances are retained instead of being
 * deduplicated by their bare id. */
export function collectDeclaredParams(snapshot: VisualSelectionSnapshot | undefined, options?: VisualInstanceCollectionOptions): DeclaredParam[] {
  if (!snapshot) return []
  const instances = collectVisualParamInstances(snapshot, options)
  const counts = new Map<string, number>()
  for (const instance of instances) for (const param of instance.params) counts.set(param.id, (counts.get(param.id) ?? 0) + 1)
  const result: DeclaredParam[] = []
  instances.forEach((instance, instanceIndex) => {
    for (const param of instance.params) {
      const identity = instance.stable && instance.key ? visualInstanceParamIdentityFor(instance, param.id) : undefined
      const instanceId = instance.stable && instance.key ? `${instance.key}:${param.id}` : `unstable:${instanceIndex}:${param.id}`
      result.push({
        ...param,
        instanceId,
        inputId: counts.get(param.id) === 1 ? `composition-param-${param.id}` : `composition-param-${instanceIndex}-${param.id}`,
        ...(instance.key ? {instanceKey: instance.key} : {}),
        ...(identity ? {identity} : {}),
        compositionRef: instance.compositionRef,
        target: instance.target,
        ...(instance.instancePath ? {instancePath: instance.instancePath} : {}),
        contributionRef: instance.contributionRef,
        stable: instance.stable,
        ambiguous: instance.ambiguous
      })
    }
  })
  return result
}

export function isEditorParamValueCompatible(param: DeclaredParam, value: unknown): value is VisualLayoutValue {
  return param.option ? isVisualOptionValueCompatible(param.option, value) : isVisualParamValueCompatible(param, value)
}

/** Map the active preset's author-declared options to the existing editor
 * controls. Technical component/effect parameters are not mixed in here; a
 * preset without `options` keeps using `collectDeclaredParams` unchanged. */
type CollectEditorOptionsInput = {
  readonly snapshot: VisualSelectionSnapshot | undefined
  readonly composition: VisualComposition
  readonly context: {readonly platform: string; readonly device: string; readonly window?: string}
  readonly scope: 'device' | 'global'
  readonly window?: string
  readonly platform: string
}

function editorOptionParam(option: VisualOptionDeclaration): DeclaredParam {
  const instanceId = `option:${option.id}`
  return {
    id: option.id,
    optionId: option.id,
    option,
    instanceId,
    inputId: `composition-option-${option.id}`,
    type: option.type,
    label: option.label,
    default: visualOptionDefaultValue(option),
    ...(option.min !== undefined ? {min: option.min} : {}),
    ...(option.max !== undefined ? {max: option.max} : {}),
    ...(option.step !== undefined ? {step: option.step} : {}),
    ...(option.unit !== undefined ? {unit: option.unit} : {}),
    ...(option.values ? {values: option.values} : {}),
    ...(option.valueLabels ? {valueLabels: option.valueLabels} : {}),
    ...(option.maxLength !== undefined ? {maxLength: option.maxLength} : {})
  }
}

function editorOptionDraft(input: CollectEditorOptionsInput) {
  return {
    composition: input.composition,
    scope: input.scope,
    device: input.context.device,
    ...(input.window ? {window: input.window} : {}),
    platform: input.platform
  }
}

function editorOptionIsOverridden(draft: ReturnType<typeof editorOptionDraft>, option: VisualOptionDeclaration, compositionRef: string | undefined): boolean {
  return (
    getScopedDraftOptionParam(draft, option.id, {
      ...(compositionRef ? {compositionRef} : {}),
      scope: draft.scope,
      device: draft.device,
      ...(draft.window ? {window: draft.window} : {}),
      platform: draft.platform,
      declaration: option
    }) !== undefined
  )
}

export function collectEditorOptions(input: CollectEditorOptionsInput): EditorOptionState {
  const snapshot = input.snapshot
  const declarations = visualActivePresetOptions(snapshot)
  if (!snapshot || !declarations.length) return {params: [], values: {}, overridden: {}}
  const compositionRef = visualActiveCompositionRef(snapshot)
  const appearance = resolveVisualEffectiveAppearance(snapshot, input.composition, {context: input.context})
  const draft = editorOptionDraft(input)
  const params: DeclaredParam[] = []
  const values: Record<string, VisualLayoutValue> = {}
  const overridden: Record<string, boolean> = {}
  for (const option of declarations) {
    const effective = appearance.options[option.id]
    if (!effective?.active) continue
    const param = editorOptionParam(option)
    const legacyValue = isBuiltinCompositionSnapshot(snapshot) && effective.source === 'default' && option.default === undefined && Object.prototype.hasOwnProperty.call(appearance.params, option.id) ? appearance.params[option.id] : undefined
    params.push(param)
    values[param.instanceId] = legacyValue !== undefined && isVisualOptionValueCompatible(option, legacyValue) ? legacyValue : option.type === 'enum' && effective.source === 'default' && option.default === undefined ? '' : effective.value
    overridden[param.instanceId] = editorOptionIsOverridden(draft, option, compositionRef)
  }
  return {params, values, overridden}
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

export type CompositionPresetChoice = {
  readonly value: string
  readonly title: string
  readonly plugin: string
  readonly label: string
  readonly optionCount: number
}

export type CompositionWorkSummary = {
  readonly hasCustomWork: boolean
  readonly hasLegacyWork: boolean
  readonly hasLayoutEdits: boolean
  readonly hasRegionBindings: boolean
  readonly hasButtonBindings: boolean
  readonly hasLyricScale: boolean
  readonly hasParamOverrides: boolean
  readonly hasOptionOverrides: boolean
  readonly tags: readonly string[]
  readonly suggestedPanel: 'layout' | 'lyrics' | 'advanced'
}

export function availablePresetChoicesFor(catalog: VisualCatalogListing | undefined): CompositionPresetChoice[] {
  const choices: CompositionPresetChoice[] = []
  for (const record of catalog?.available ?? []) {
    if (record.category !== 'presets') continue
    const optionCount = Array.isArray(record.document.options) ? record.document.options.length : 0
    choices.push({
      value: record.reference,
      title: record.title,
      plugin: record.plugin,
      label: record.title,
      optionCount
    })
  }
  return choices
}

export function unavailablePresetReasonFor(catalog: VisualCatalogListing | undefined, value: string): string | undefined {
  if (!value || value === '__builtin' || value === '__inherit') return undefined
  if (catalog?.available.some(record => record.category === 'presets' && record.reference === value)) return undefined
  const unavailable = catalog?.unavailable.find(item => item.category === 'presets' && item.reference === value)
  if (unavailable) return REASON_LABELS[unavailable.reason] ?? unavailable.reason
  if (!catalog) return undefined
  return '暂不可用，可能已停用或卸载'
}

export function inheritedPresetChoiceFor(draft: VisualCompositionState, catalog?: VisualCatalogListing): {readonly value: string; readonly label: string} | undefined {
  const globalPreset = draft.intents.global.preset
  if (!globalPreset) return undefined
  if (globalPreset.kind === 'plugin') {
    const title = recordTitle(globalPreset.ref, catalog) ?? '暂不可用'
    return {value: '__inherit', label: `跟随全局 · ${title}`}
  }
  return {value: '__inherit', label: '跟随全局 · 内置播放器'}
}

function hasScopedKeyedEntry(table: Readonly<Record<string, unknown>> | undefined, scopeKeys: ReadonlySet<string>): boolean {
  if (!table) return false
  for (const key of Object.keys(table)) {
    const separator = key.indexOf('|')
    if (separator > 0 && scopeKeys.has(key.slice(0, separator))) return true
  }
  return false
}

function hasNonEmptyScopedRecord(table: Readonly<Record<string, object>> | undefined, scopeKeys: ReadonlySet<string>): boolean {
  if (!table) return false
  for (const key of scopeKeys) {
    const entry = table[key]
    if (entry && Object.keys(entry).length > 0) return true
  }
  return false
}

function hasNonPresetTarget(entry: Readonly<Record<string, unknown>> | undefined): boolean {
  if (!entry) return false
  return Object.keys(entry).some(target => target !== 'preset')
}

function inspectLegacyParamKeys(state: VisualCompositionState, deviceKeys: readonly string[], includeGlobal: boolean) {
  let hasLyricScale = false
  let hasLegacyParams = false
  const visit = (record: Readonly<Record<string, unknown>> | undefined) => {
    if (!record) return
    for (const key of Object.keys(record)) {
      if (key === VISUAL_LYRIC_SCALE_PARAM) hasLyricScale = true
      else hasLegacyParams = true
    }
  }
  if (includeGlobal) {
    visit(state.composition.params)
    visit(state.composition.paramsByScope?.global)
  }
  for (const key of deviceKeys) visit(state.composition.paramsByScope?.[key])
  return {hasLyricScale, hasLegacyParams}
}

export function summarizeCompositionWork(state: VisualCompositionState, scope: {readonly device: string; readonly window?: string}): CompositionWorkSummary {
  const deviceKeys = visualDeviceLookupKeys(scope.device, scope.window)
  const localPresetBuiltin = deviceKeys.some(key => state.intents.devices[key]?.preset?.kind === 'builtin')
  const includeGlobal = !localPresetBuiltin
  const scopeKeys = new Set(includeGlobal ? [...deviceKeys, 'global'] : deviceKeys)
  const hasLayoutEdits = hasScopedKeyedEntry(state.composition.layouts, scopeKeys) || hasScopedKeyedEntry(state.composition.adjustments, scopeKeys)
  const hasDeviceRegionBindings = deviceKeys.some(key => hasNonPresetTarget(state.intents.devices[key]))
  const hasGlobalRegionBindings = includeGlobal && (Object.keys(state.intents.regions).length > 0 || hasNonPresetTarget(state.intents.global))
  const hasRegionBindings = hasDeviceRegionBindings || hasGlobalRegionBindings
  const hasButtonBindings = hasNonEmptyScopedRecord(state.composition.buttonBindings, scopeKeys)
  const {hasLyricScale, hasLegacyParams} = inspectLegacyParamKeys(state, deviceKeys, includeGlobal)
  const hasInstanceOverrides = hasNonEmptyScopedRecord(state.composition.instanceParams, scopeKeys)
  const hasOptionOverrides = hasNonEmptyScopedRecord(state.composition.optionParams, scopeKeys)
  const hasParamOverrides = hasLegacyParams || hasInstanceOverrides
  const tags: string[] = []
  if (hasButtonBindings) tags.push('按钮配置')
  if (hasLayoutEdits) tags.push('布局与顺序')
  if (hasRegionBindings) tags.push('控件绑定')
  if (hasLyricScale) tags.push('歌词字号')
  if (hasOptionOverrides) tags.push('选项微调')
  if (hasLegacyParams) tags.push('旧版参数')
  else if (hasInstanceOverrides) tags.push('外观参数')
  let suggestedPanel: CompositionWorkSummary['suggestedPanel'] = 'layout'
  if (!hasLayoutEdits && !hasRegionBindings && !hasButtonBindings) {
    if (hasOptionOverrides || hasParamOverrides) suggestedPanel = 'advanced'
    else if (hasLyricScale) suggestedPanel = 'lyrics'
  }
  return {
    hasCustomWork: hasLayoutEdits || hasRegionBindings || hasButtonBindings || hasLyricScale || hasParamOverrides || hasOptionOverrides,
    hasLegacyWork: hasLegacyParams,
    hasLayoutEdits,
    hasRegionBindings,
    hasButtonBindings,
    hasLyricScale,
    hasParamOverrides,
    hasOptionOverrides,
    tags,
    suggestedPanel
  }
}

export function presetSelectOptionsFor(catalog: VisualCatalogListing | undefined, value: string) {
  const options: {value: string; label: string}[] = [
    {value: '__builtin', label: '内置播放器'},
    {value: '__inherit', label: '跟随上层 / 预设'}
  ]
  for (const record of catalog?.available ?? []) {
    if (record.category === 'presets') options.push({value: record.reference, label: record.title})
  }
  if (!options.some(option => option.value === value)) options.push({value, label: '当前搭配暂不可用'})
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
  if (kind === 'button-bindings') return '按钮'
  if (kind === 'layout') return '布局树'
  if (kind === 'adjustment') return '区域调整'
  if (kind === 'instance-params') return '实例参数'
  if (kind === 'option-params') return '选项参数'
  return '参数'
}

export function diffTargetLabel(item: CompositionDiffItem): string {
  if (item.kind === 'params') return item.key
  if (item.kind === 'instance-params') return `${item.instancePath} · ${item.param}`
  if (item.kind === 'option-params') return item.key
  if (item.kind === 'button-bindings') {
    const surfaceTarget = `layout:${item.surface}`
    return `${importLayoutTargetLabel(surfaceTarget)} · 按钮位置`
  }
  if (item.kind === 'adjustment') return `${item.target} · ${item.region}`
  return item.target
}

export function diffItemKey(item: CompositionDiffItem): string {
  if (item.kind === 'params') return `params:${item.scope ?? 'global'}:${item.key}`
  if (item.kind === 'instance-params') return `instance-params:${item.scope}:${item.key}:${item.param}`
  if (item.kind === 'option-params') return `option-params:${item.scope}:${item.compositionRef ?? ''}:${item.key}`
  if (item.kind === 'button-bindings') return `button-bindings:${item.scope}:${item.compositionRef}:${item.surface}:${item.layoutRef}:${item.positionId}`
  if (item.kind === 'layout') return `layout:${item.device}:${item.target}`
  if (item.kind === 'adjustment') return `adjustment:${item.device}:${item.target}:${item.region}`
  return `binding:${item.scope}:${item.target}`
}

const IMPORT_DEVICE_LABELS: Readonly<Record<string, string>> = {
  phone: '手机',
  tablet: '平板',
  desktop: '桌面',
  car: '车机',
  floating: '悬浮窗'
}

const IMPORT_LAYOUT_TARGET_LABELS: Readonly<Record<string, string>> = {
  'layout:player': '播放页',
  'layout:compact-player': '紧凑播放页',
  'layout:lyrics': '歌词页',
  'layout:floating-lyrics': '独立歌词窗',
  'layout:mini-player': '迷你播放器',
  'layout:mini-player-window': '迷你播放窗',
  'layout:player-bar': '常驻播放栏',
  'layout:large-screen': '大屏播放页',
  'layout:large-screen-dock': '大屏播放栏'
}

const IMPORT_HOST_CONTROL_LABELS: Readonly<Record<string, string>> = {
  playPause: '播放/暂停',
  play: '播放',
  pause: '暂停',
  previous: '上一首',
  next: '下一首',
  seek: '播放进度',
  volume: '音量',
  queue: '播放队列',
  favorite: '喜欢',
  lyrics: '歌词',
  mode: '播放模式',
  speed: '播放速度',
  back: '返回',
  close: '关闭',
  expand: '展开',
  collapse: '收起',
  cover: '封面',
  title: '歌曲信息',
  duration: '时长'
}

const IMPORT_PARAM_LABELS: Readonly<Record<string, string>> = {
  accent: '高亮颜色',
  accent_alt: '辅助强调色',
  face: '盘面色',
  face_alpha: '盘面透明度',
  face_alt: '盘面渐变色',
  glow: '光晕强度',
  grooves: '纹路密度',
  ink: '文字与刻度颜色',
  rim: '外圈颜色',
  rim_width: '外圈宽度',
  show_cover: '中心显示封面',
  sparkle: '星点数量',
  ticks: '刻度数量',
  blur: '背景模糊',
  caption: '中心短句',
  lyric_scale: '歌词字号',
  lyric_align: '歌词对齐',
  lyric_opacity: '非当前歌词透明度',
  show_mode: '显示播放模式',
  surface_alpha: '表面透明度'
}

/** User-facing device label for the import confirmation. Internal device and
 * window keys never reach the dialog text. */
export function importDeviceLabel(device: string, windowName?: string): string {
  const raw = (device || '').trim().toLowerCase()
  if (!raw) return '当前设备'
  if (raw === 'global' || raw === '所有设备') return '所有设备'
  if (raw === 'region' || raw === '当前区域') return '当前区域'
  if (raw.startsWith('设备覆盖:')) return `此设备覆盖 · ${importDeviceLabel(raw.slice('设备覆盖:'.length))}`
  const separator = raw.indexOf('@')
  const baseKey = separator > 0 ? raw.slice(0, separator) : raw
  const win = (windowName ?? (separator > 0 ? raw.slice(separator + 1) : '')).trim().toLowerCase()
  if (baseKey === 'floating') return '悬浮窗'
  const base = IMPORT_DEVICE_LABELS[baseKey] ?? '当前设备'
  if (win === 'floating') return `${base} · 悬浮窗`
  if (win && win !== 'main') return `${base} · 独立窗口`
  return base
}

export function importDiffScopeLabel(item: CompositionDiffItem): string {
  if (item.kind === 'binding') return importDeviceLabel(item.scope)
  if (item.kind === 'button-bindings') return importDeviceLabel(item.scope)
  if (item.kind === 'params' || item.kind === 'instance-params' || item.kind === 'option-params') return importDeviceLabel(item.scope ?? 'global')
  return importDeviceLabel(item.device)
}

function importLayoutTargetLabel(target: string): string {
  return IMPORT_LAYOUT_TARGET_LABELS[target] ?? '播放界面'
}

function importBindingTargetLabel(target: string): string {
  if (target === 'preset') return '搭配预设'
  if (target.startsWith('region:')) return compositionRegionPublicLabel(target.slice('region:'.length))
  if (target.startsWith('layout:')) return importLayoutTargetLabel(target)
  return '界面选项'
}

export function importParamLabel(key: string, declared?: Readonly<Record<string, string>>, index?: number): string {
  const declaredLabel = declared?.[key]
  if (declaredLabel) return declaredLabel
  const known = IMPORT_PARAM_LABELS[key]
  if (known) return known
  return index ? `外观参数 ${index}` : '外观参数'
}

/** Reuse the actual candidate diff entries while replacing internal targets,
 * region ids, parameter keys and host control refs with readable copy. */
export function importDiffTargetLabel(item: CompositionDiffItem, declaredParams?: Readonly<Record<string, string>>, paramIndex?: number): string {
  if (item.kind === 'params') return importParamLabel(item.key, declaredParams, paramIndex)
  if (item.kind === 'instance-params') return importParamLabel(item.param, declaredParams, paramIndex)
  if (item.kind === 'option-params') return importParamLabel(item.key, declaredParams, paramIndex)
  if (item.kind === 'button-bindings') {
    const surfaceTarget = `layout:${item.surface}`
    return `${importLayoutTargetLabel(surfaceTarget)} · 按钮功能`
  }
  if (item.kind === 'adjustment') return `${importLayoutTargetLabel(item.target)} · ${compositionRegionPublicLabel(item.region)}`
  if (item.kind === 'layout') return `${importLayoutTargetLabel(item.target)}布局`
  return importBindingTargetLabel(item.target)
}

function importChoiceValueLabel(value: string): string {
  if (value.startsWith('host/controls/')) {
    const id = value.slice('host/controls/'.length)
    return `宿主控件 · ${IMPORT_HOST_CONTROL_LABELS[id] ?? '播放控件'}`
  }
  if (/^内置 v\d+$/.test(value)) return '内置'
  return value
}

function importLayoutValueLabel(value: string): string {
  if (value === '默认布局') return value
  const match = /^([^ ]+) \/ (\d+) 项$/.exec(value)
  if (!match) return value
  const [, reference, count] = match
  if (reference.startsWith('builtin/')) {
    const surface = reference.slice('builtin/'.length).replace(/@\d+$/, '')
    const targetLabel = importLayoutTargetLabel(`layout:${surface}`)
    return `内置${targetLabel}布局（${count} 项）`
  }
  return `${reference}（${count} 项）`
}

function sanitizeImportRegionNames(value: string): string {
  return value.replace(/\b(?:player|lyrics)\.[a-z0-9_]+\b/g, id => compositionRegionPublicLabel(id))
}

function importButtonBindingValueLabel(value: string): string {
  if (value === '默认' || value === '空白') return value
  const id = normalizeButtonActionId(value)
  return id ? buttonActionLabel(id) : value
}

export function importDiffValueLabel(item: CompositionDiffItem, value: string): string {
  if (item.kind === 'params' || item.kind === 'instance-params' || item.kind === 'option-params') return value
  if (item.kind === 'button-bindings') return importButtonBindingValueLabel(value)
  if (item.kind === 'layout') return importLayoutValueLabel(value)
  if (item.kind === 'adjustment') return sanitizeImportRegionNames(value)
  return importChoiceValueLabel(value)
}

export function footerStatusText(applying: boolean, notice: string, catalogError: string): string {
  if (applying) return '正在原子应用…'
  if (notice) return notice
  if (catalogError) return catalogError
  return '更改只在点击应用后生效'
}

const TOP_BAR_CONTAINER_IDS = new Set(['player.topbar', 'lyrics.topbar'])
const META_CONTAINER_IDS = new Set(['player.meta_action_row', 'player.meta'])
const TOP_ACTION_REGION_IDS = new Set(['player.back', 'lyrics.back', 'player.actions', 'lyrics.actions'])
const TITLE_REGION_IDS = new Set(['player.title', 'player.top', 'lyrics.title', 'lyrics.top'])
const FAVORITE_REGION_IDS = new Set(['player.favorite', 'lyrics.favorite'])
const CONTAINER_NODE_TYPES = new Set(['column', 'row', 'stack', 'scroll', 'grid', 'panel'])

type RegionPlacementInfo = {
  readonly inTopBar: boolean
  readonly inMetaRow: boolean
  readonly isFirstVisibleRow: boolean
  readonly sharesRowWithTopAction: boolean
  readonly isAfterFlex: boolean
  readonly indexInRow: number
  readonly rowLength: number
}

function isRowSpacerOrTitle(node: VisualLayoutNode): boolean {
  if (node.grow && node.grow > 0) return true
  return node.type === 'region' && Boolean(node.id && TITLE_REGION_IDS.has(node.id))
}

function isVisibleContainerNode(node: VisualLayoutNode): boolean {
  return !node.hidden && CONTAINER_NODE_TYPES.has(node.type)
}

function recordRowRegionPlacement(placements: Map<string, RegionPlacementInfo>, children: readonly VisualLayoutNode[], parentIds: readonly string[], isFirstVisibleRow: boolean) {
  const visible = children.filter(child => !child.hidden)
  const inTopBar = parentIds.some(id => TOP_BAR_CONTAINER_IDS.has(id))
  const inMetaRow = parentIds.some(id => META_CONTAINER_IDS.has(id))
  const sharesRowWithTopAction = visible.some(child => child.type === 'region' && Boolean(child.id && TOP_ACTION_REGION_IDS.has(child.id)))
  let seenFlexOrTitle = false
  for (let index = 0; index < visible.length; index++) {
    const child = visible[index]
    if (child.type === 'region' && child.id && !placements.has(child.id)) {
      placements.set(child.id, {
        inTopBar,
        inMetaRow,
        isFirstVisibleRow,
        sharesRowWithTopAction,
        isAfterFlex: seenFlexOrTitle,
        indexInRow: index,
        rowLength: visible.length
      })
    }
    if (isRowSpacerOrTitle(child)) seenFlexOrTitle = true
  }
}

function collectRegionPlacements(root: VisualLayoutNode | undefined): Map<string, RegionPlacementInfo> {
  const placements = new Map<string, RegionPlacementInfo>()
  if (!root) return placements
  let firstRowClaimed = false

  const visit = (node: VisualLayoutNode, parentIds: readonly string[]) => {
    if (node.hidden) return
    const nextIds = typeof node.id === 'string' && node.id.length > 0 ? [...parentIds, node.id] : parentIds
    const children = node.children ?? []
    if (node.type === 'row') {
      const hasVisibleRegion = children.some(child => !child.hidden && child.type === 'region' && Boolean(child.id))
      const isFirstVisibleRow = hasVisibleRegion && !firstRowClaimed
      if (isFirstVisibleRow) firstRowClaimed = true
      recordRowRegionPlacement(placements, children, nextIds, isFirstVisibleRow)
    }
    for (const child of children) {
      if (isVisibleContainerNode(child)) visit(child, nextIds)
    }
  }

  visit(root, [])
  return placements
}

function isTopBarFavoritePlacement(regionId: string, info: RegionPlacementInfo | undefined): boolean {
  if (!info || !FAVORITE_REGION_IDS.has(regionId) || info.inMetaRow) return false
  return info.inTopBar || info.sharesRowWithTopAction || info.isFirstVisibleRow
}

function topPositionLabel(info: RegionPlacementInfo): string {
  const onRight = info.isAfterFlex || (info.rowLength > 1 && info.indexInRow === info.rowLength - 1)
  return onRight ? '右上角按钮' : '左上角按钮'
}

function normalizeSinglePosition(position: ResolvedButtonPosition, info: RegionPlacementInfo | undefined): ResolvedButtonPosition {
  if (position.kind === 'empty-slot') {
    if (position.group !== 'top' && isTopBarFavoritePlacement(position.regionId, info)) {
      return {...position, group: 'top', groupLabel: '顶部'}
    }
    return position
  }
  if (isTopBarFavoritePlacement(position.regionId, info)) {
    const nextLabel = info ? topPositionLabel(info) : '右上角按钮'
    if (position.group === 'top' && position.label === nextLabel) return position
    return {...position, group: 'top', groupLabel: '顶部', label: nextLabel}
  }
  if (position.group === 'top' && position.label === '右上角按钮' && info && !info.isAfterFlex && info.indexInRow === 0) {
    return {...position, label: '左上角按钮'}
  }
  if (position.label === '喜欢位置') {
    const nextLabel = info?.isAfterFlex ? '曲目右侧按钮' : '曲目旁按钮'
    return {...position, label: nextLabel}
  }
  return position
}

/** Reclassify and rename resolver positions purely from their rendered layout placement
 * (never by package name) so top-row favorite buttons live under「顶部」with positional labels. */
export function normalizeButtonBindingsPresentation(model: ResolvedButtonBindings, layoutRoot: VisualLayoutNode | undefined): ResolvedButtonBindings {
  if (!model.positions.length) return model
  const placements = collectRegionPlacements(layoutRoot)
  let changed = false
  const positions = model.positions.map(position => {
    const next = normalizeSinglePosition(position, placements.get(position.regionId))
    if (next !== position) changed = true
    return next
  })
  if (!changed) return model
  const positionById = new Map<string, ResolvedButtonPosition>()
  const byRegion = new Map<string, ResolvedButtonPosition[]>()
  const pendingEmptySlots: ResolvedButtonPosition[] = []
  for (const position of positions) {
    positionById.set(position.id, position)
    const bucket = byRegion.get(position.regionId)
    if (bucket) bucket.push(position)
    else byRegion.set(position.regionId, [position])
    if (position.pendingEmpty) pendingEmptySlots.push(position)
  }
  const positionsByRegion = new Map<string, readonly ResolvedButtonPosition[]>()
  for (const [regionId, list] of byRegion) positionsByRegion.set(regionId, Object.freeze(list))
  return {
    ...model,
    positions: Object.freeze(positions),
    positionById,
    positionsByRegion,
    pendingEmptySlots: Object.freeze(pendingEmptySlots)
  }
}
