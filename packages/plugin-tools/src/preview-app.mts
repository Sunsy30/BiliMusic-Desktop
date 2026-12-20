import {previewScenario, type PreviewFallbackReason, type PreviewInspection, type PreviewScenarioState} from '@bilimusic/plugin-sdk/authoring'

type ContributionCategory = 'layouts' | 'widgets' | 'effects' | 'presets'
type TargetAdapter = {
  write?: (property: string, value: number | string, detail: {group: string; cssValue?: string}) => void
  restore?: (group: string) => void
}
type CompiledPath = {id: string; kind: string; points: readonly [number, number][]; closed: boolean; length: number; bounds: {minX: number; minY: number; maxX: number; maxY: number}}
type CompiledMask = {id: string; kind: string; [key: string]: unknown}
type CompiledTrack = {id: string; target: string; property: string; kind: 'number' | 'color'; keys: readonly {time: number; value: number | string}[]}
type CompiledEffect = {
  kind: 'effect'
  match: {role: string; intent?: string; surface?: string; region?: string}
  driver: string
  driverUnit: string
  capabilities: readonly string[]
  nodes: readonly {id: string; op: string; name?: string; inputs: number[]}[]
  tracks: readonly CompiledTrack[]
  paths: ReadonlyMap<string, CompiledPath>
  masks: ReadonlyMap<string, CompiledMask>
  summary: Readonly<Record<string, number>>
  gestures: readonly {id: string; kind: string}[]
  drawing?: unknown
}
type CompiledWidget = {
  kind: 'widget'
  accessibleName: string
  surfaces: readonly string[]
  regions: readonly string[]
  focusable: boolean
  params: ReadonlyMap<string, unknown>
  gestures: readonly {id: string; kind: string}[]
}
type CompiledVisual = CompiledEffect | CompiledWidget
type EffectSample = {
  progress: number
  driverValue: number | string
  values: Readonly<Record<string, Readonly<Record<string, number | string>>>>
  nodes: Readonly<Record<string, number | string>>
  state?: string
}
type ExecutorStats = {
  frames: number
  samples: number
  applications: number
  waapiAnimations: number
  waapiFallbacks: number
  playing: boolean
  paused: boolean
  released: boolean
  progress: number
  reducedMotion: boolean
  mode: string
  lastError?: {code: string; message: string}
}
type Executor = {
  readonly released: boolean
  seek(progress: number, options?: {inputs?: Record<string, number | string | undefined>; itemIndex?: number}): EffectSample
  play(options?: {durationMs?: number; from?: number; to?: number; loop?: boolean; rate?: number}): void
  pause(): void
  resume(): void
  setReducedMotion(value: boolean): void
  release(options?: {restore?: boolean}): void
  stats(): ExecutorStats
  sampleAt(progress: number, options?: {inputs?: Record<string, number | string | undefined>; itemIndex?: number; state?: string}): EffectSample
}
type Scheduler = {
  subscribe(callback: (now: number) => void, options?: {autoFrame?: boolean}): () => void
  dispose(): void
}
type Engine = {
  compileVisualEffect(document: unknown, options?: Record<string, unknown>): CompiledEffect
  compileVisualWidget(document: unknown, options?: Record<string, unknown>): CompiledWidget
  createVisualEffectExecutor(compiled: CompiledEffect, options: Record<string, unknown>): Executor
  VisualFrameScheduler: new (scope: Record<string, unknown>) => Scheduler
  sampleCompiledPath(path: CompiledPath, offset?: number): {x: number; y: number; angle: number; distance: number}
  compiledPathCss(path: CompiledPath): string
  maskCss(mask: CompiledMask, paths: ReadonlyMap<string, CompiledPath>): {clipPath?: string; maskImage?: string}
  visualPropertyGroup(property: string): string
}
type BudgetMeasurement = {used: number; limit: number; ratio: number; remaining: number}
type BudgetHint = {severity: string; code: string; path: string; label: string; message: string; ratio: number}
type BudgetReport = {metrics: Record<string, BudgetMeasurement>; hints: BudgetHint[]}
type Contribution = {category: ContributionCategory; id: string; title: string; entry: string; reference: string}
type ProjectInfo = {
  id: string
  version: string
  platforms: readonly string[]
  hostApiVersion?: number
  minAppVersion: string
  manifest: unknown
  contributions: Contribution[]
  budget?: BudgetReport
}
type LayoutNode = {
  type?: string
  id?: string
  ref?: string
  hidden?: boolean
  optional?: boolean
  accept?: string | readonly string[]
  requiredAction?: string
  gap?: string | number
  padding?: string | number
  grow?: number
  width?: number
  height?: number
  minWidth?: number
  maxWidth?: number
  minHeight?: number
  maxHeight?: number
  align?: string
  justify?: string
  wrap?: boolean
  columns?: number
  clip?: boolean
  safeArea?: boolean
  children?: readonly LayoutNode[]
}
type LayoutBreakpoint = {
  minWidth?: number
  maxWidth?: number
  root?: LayoutNode
}
type LayoutDocument = {
  surface?: string
  root?: LayoutNode
  breakpoints?: readonly LayoutBreakpoint[]
}
type LayoutInfo = {
  kind: 'full' | 'derived'
  base?: string
  adjustments?: readonly string[]
}
type DocumentPayload = Contribution & {
  document?: unknown
  expandedDocument?: unknown
  layout?: LayoutInfo
  error?: {code: string; message: string; field?: string}
  budget?: BudgetReport
}
type FixedClock = {
  scope: Record<string, unknown>
  advance(deltaMs: number): void
  reset(): void
  now(): number
}

const state = {
  engine: undefined as Engine | undefined,
  project: undefined as ProjectInfo | undefined,
  doc: undefined as DocumentPayload | undefined,
  compiled: undefined as CompiledVisual | undefined,
  executor: undefined as Executor | undefined,
  scheduler: undefined as Scheduler | undefined,
  scenario: undefined as PreviewScenarioState | undefined,
  clock: undefined as FixedClock | undefined,
  playing: false,
  replaying: false,
  progress: 0,
  durationMs: 3000,
  fixedClock: true,
  cover: true,
  gpu: true,
  reducedMotion: false,
  longText: false,
  device: 'mobile' as 'mobile' | 'tablet' | 'car' | 'desktop',
  timer: undefined as number | undefined,
  targets: new Map<string, HTMLElement>(),
  extraNodes: [] as Element[],
  log: [] as string[]
}

const categoryLabels: Record<ContributionCategory, string> = {effects: '效果', widgets: '小组件', layouts: '布局', presets: '预设'}
const fallbackLabels: Record<PreviewFallbackReason, string> = {
  'fixed-clock': '固定时钟 16.7ms/帧',
  'no-cover': '无封面样本',
  'no-audio-bands': '无频段：时间/基础值回退',
  'no-gpu': '无 GPU：基础渲染回退',
  'reduced-motion': '减少动态效果',
  'long-text': '长文本样本'
}
const metricLabels: Record<string, string> = {
  documentBytes: '文档字节',
  tracks: '轨道',
  keyframes: '关键帧',
  nodes: '节点',
  depth: '嵌套深度',
  paths: '路径',
  pathPoints: '路径点数',
  masks: '遮罩',
  gradientStops: '渐变色标',
  states: '状态',
  transitions: '转换',
  gestures: '手势',
  bindings: '动作绑定',
  layoutNodes: '布局节点',
  breakpoints: '断点',
  variants: '变体',
  presetEntries: '预设条目',
  params: '参数',
  archiveBytes: '包体积',
  expandedBytes: '解压总量',
  files: '文件数',
  manifestBytes: '清单大小',
  entrySource: '入口源码'
}

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0
  return value > 1 ? 1 : value
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function byId<T extends Element = HTMLElement>(id: string): T {
  const node = document.getElementById(id)
  if (!node) throw new Error(`Missing preview element: ${id}`)
  return node as unknown as T
}

async function loadEngine(): Promise<Engine> {
  const file = './preview-engine.mjs'
  const module = (await import(/* webpackIgnore: true */ file)) as unknown
  return module as Engine
}

function detectGpu(): boolean {
  try {
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('webgl2')
    if (!context) return false
    const extension = context.getExtension('WEBGL_lose_context') as {loseContext?: () => void} | null
    extension?.loseContext?.()
    return true
  } catch {
    return false
  }
}

function createFixedClock(): FixedClock {
  let now = 0
  let nextId = 1
  const callbacks = new Map<number, (time: number) => void>()
  const scope = {
    now: () => now,
    requestAnimationFrame: (callback: (time: number) => void) => {
      const id = nextId++
      callbacks.set(id, callback)
      return id
    },
    cancelAnimationFrame: (id: number) => {
      callbacks.delete(id)
    }
  }
  return {
    scope,
    now: () => now,
    advance: (deltaMs: number) => {
      now += deltaMs
      const pending = [...callbacks.values()]
      callbacks.clear()
      for (const callback of pending) callback(now)
    },
    reset: () => {
      now = 0
      callbacks.clear()
    }
  }
}

function inspectCompiled(compiled: CompiledVisual | undefined): PreviewInspection {
  if (!compiled) return {}
  if (compiled.kind === 'effect') {
    const inputs = compiled.nodes.filter(node => node.op === 'input').map(node => node.name ?? '')
    return {
      drivers: [compiled.driver],
      inputs: inputs.filter(Boolean),
      capabilities: compiled.capabilities,
      hasDrawing: compiled.drawing !== undefined
    }
  }
  return {}
}

function currentScenario(): PreviewScenarioState {
  return previewScenario({fixedClock: state.fixedClock, cover: state.cover, bands: false, gpu: state.gpu, reducedMotion: state.reducedMotion, longText: state.longText}, inspectCompiled(state.compiled))
}

function errorText(error: unknown): string {
  if (error && typeof error === 'object') {
    const item = error as {code?: unknown; message?: unknown; field?: unknown}
    const code = typeof item.code === 'string' ? item.code : 'invalid_document'
    const message = typeof item.message === 'string' ? item.message : '视觉处理失败'
    const field = typeof item.field === 'string' ? ` @ ${item.field}` : ''
    return `${code}${field}: ${message}`
  }
  return String(error)
}

function setStageTargets(): void {
  const stage = byId('stage')
  state.targets.clear()
  for (const node of stage.querySelectorAll<HTMLElement>('[data-target]')) {
    const target = node.dataset.target
    if (target && !state.targets.has(target)) state.targets.set(target, node)
  }
}

function rememberStyle(map: Map<string, string>, element: HTMLElement, group: string): void {
  if (!map.has(group)) map.set(group, element.style.getPropertyValue(group))
}

function createAdapter(options: {target: string; element: HTMLElement; engine: Engine; compiled: CompiledEffect; path?: CompiledPath; mask?: CompiledMask}): TargetAdapter {
  const {element, engine, compiled, path, mask} = options
  const saved = new Map<string, string>()
  const groups = new Map<string, string>()
  let pathOffset = 0
  let maskLocked = false
  const applyPath = () => {
    if (!path) return
    const sample = engine.sampleCompiledPath(path, pathOffset)
    rememberStyle(saved, element, 'transform')
    const transform = groups.get('transform')
    const suffix = transform ? ` ${transform}` : ''
    element.style.transform = `translate(${sample.x}px, ${sample.y}px)${suffix}`
  }
  if (mask) {
    const styles = engine.maskCss(mask, compiled.paths)
    for (const [property, value] of Object.entries(styles)) {
      if (!value) continue
      rememberStyle(saved, element, property)
      element.style.setProperty(property, value)
    }
  }
  if (path) applyPath()
  const write = (property: string, value: number | string, detail: {group: string; cssValue?: string}) => {
    if (path && (property === 'progress' || property === 'offsetDistance')) {
      pathOffset = clamp01(typeof value === 'number' ? value : Number(value))
      applyPath()
      return
    }
    const group = detail.group || engine.visualPropertyGroup(property)
    if (group.startsWith('semantic:')) {
      element.dataset[`preview${property.replaceAll(/[^a-zA-Z0-9]/g, '')}`] = String(value)
      element.style.setProperty(`--preview-${property}`, String(value))
      return
    }
    if (mask && group === 'clip-path' && maskLocked) return
    if (path && group === 'transform') {
      if (detail.cssValue !== undefined) groups.set('transform', detail.cssValue)
      applyPath()
      return
    }
    rememberStyle(saved, element, group)
    if (detail.cssValue !== undefined) element.style.setProperty(group, detail.cssValue)
    else element.style.setProperty(group, String(value))
    if (mask) maskLocked = true
    if (path) applyPath()
  }
  const restore = (group: string) => {
    const property = group.startsWith('semantic:') ? group.slice('semantic:'.length) : group
    const key = property.replaceAll(/[^a-zA-Z0-9]/g, '')
    delete element.dataset[`preview${key}`]
    element.style.removeProperty(`--preview-${property}`)
    if (group.startsWith('semantic:')) return
    if (group === 'transform' && path) {
      groups.delete('transform')
      applyPath()
      return
    }
    const original = saved.get(group)
    if (original) element.style.setProperty(group, original)
    else element.style.removeProperty(group)
  }
  return {write, restore}
}

function createPathMarker(target: string, path: CompiledPath, engine: Engine): HTMLElement {
  const svg = byId<SVGSVGElement>('stage-paths')
  const namespace = 'http://www.w3.org/2000/svg'
  const marker = document.createElementNS(namespace, 'g') as unknown as HTMLElement
  marker.setAttribute('class', 'path-target')
  marker.setAttribute('data-target', target)
  const dot = document.createElementNS(namespace, 'circle')
  dot.setAttribute('r', '2.4')
  marker.append(dot)
  svg.append(marker)
  const outline = document.createElementNS(namespace, 'path')
  outline.setAttribute('class', 'path-outline')
  outline.setAttribute('d', engine.compiledPathCss(path))
  svg.prepend(outline)
  return marker
}

function createMaskLayer(mask: CompiledMask, engine: Engine, compiled: CompiledEffect): HTMLElement {
  const layer = el('div', 'mask-layer')
  const styles = engine.maskCss(mask, compiled.paths)
  for (const [property, value] of Object.entries(styles)) if (value) layer.style.setProperty(property, value)
  byId('stage').querySelector('.stage-card')?.append(layer)
  state.extraNodes.push(layer)
  return layer
}

function appendPathOutlines(svg: SVGSVGElement, compiled: CompiledEffect, engine: Engine): void {
  svg.replaceChildren()
  for (const path of compiled.paths.values()) {
    const outline = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    outline.setAttribute('class', 'path-outline')
    outline.setAttribute('d', engine.compiledPathCss(path))
    svg.append(outline)
  }
}

function targetElement(compiled: CompiledEffect, target: string, engine: Engine): HTMLElement {
  const cached = state.targets.get(target)
  if (cached) return cached
  if (target.startsWith('path.') && compiled.paths.has(target.slice(5))) return createPathMarker(target, compiled.paths.get(target.slice(5)) as CompiledPath, engine)
  if (target.startsWith('mask.') && compiled.masks.has(target.slice(5))) {
    const layer = createMaskLayer(compiled.masks.get(target.slice(5)) as CompiledMask, engine, compiled)
    state.targets.set(target, layer)
    return layer
  }
  const chip = el('div', 'preview-target-chip', target)
  chip.dataset.target = target
  byId('extra-targets').append(chip)
  return chip
}

function buildBindings(compiled: CompiledEffect, engine: Engine): Record<string, TargetAdapter> {
  const bindings: Record<string, TargetAdapter> = {}
  appendPathOutlines(byId<SVGSVGElement>('stage-paths'), compiled, engine)
  for (const track of compiled.tracks) {
    const target = track.target
    if (bindings[target]) continue
    const element = targetElement(compiled, target, engine)
    const path = target.startsWith('path.') ? compiled.paths.get(target.slice(5)) : undefined
    const mask = target.startsWith('mask.') ? compiled.masks.get(target.slice(5)) : undefined
    bindings[target] = createAdapter({target, element, engine, compiled, ...(path ? {path} : {}), ...(mask ? {mask} : {})})
  }
  return bindings
}

function stopTimer(): void {
  if (state.timer !== undefined) {
    window.clearInterval(state.timer)
    state.timer = undefined
  }
}

function releaseExecutor(): void {
  stopTimer()
  state.playing = false
  state.executor?.release()
  state.executor = undefined
  state.scheduler?.dispose()
  state.scheduler = undefined
  for (const node of state.extraNodes) node.remove()
  state.extraNodes = []
  byId<SVGSVGElement>('stage-paths').replaceChildren()
  byId('extra-targets').replaceChildren()
  setStageTargets()
}

function createExecutor(keepPlaying: boolean): void {
  if (state.compiled?.kind !== 'effect' || !state.engine || !state.project) {
    state.playing = false
    updatePlaybackUi()
    return
  }
  releaseExecutor()
  const scenario = currentScenario()
  state.scenario = scenario
  const bindings = buildBindings(state.compiled, state.engine)
  const options: Record<string, unknown> = {
    targets: bindings,
    mode: scenario.mode,
    reducedMotion: scenario.reducedMotion,
    durationMs: state.durationMs,
    onError: (error: unknown) => logEvent(`渲染错误 ${errorText(error)}`),
    onComplete: () => {
      state.playing = false
      stopTimer()
      updatePlaybackUi()
    }
  }
  if (scenario.fixedClock) {
    state.clock ??= createFixedClock()
    const scheduler = new state.engine.VisualFrameScheduler(state.clock.scope)
    state.scheduler = scheduler
    options.scope = state.clock.scope
    options.scheduler = scheduler
  }
  state.executor = state.engine.createVisualEffectExecutor(state.compiled, options)
  state.executor.seek(state.progress, {inputs: scenario.inputs})
  updateProgressUi()
  updateFallbackUi()
  updatePlaybackUi()
  renderSample()
  if (keepPlaying) startPlayback()
}

function finishPlayback(): void {
  state.playing = false
  stopTimer()
  updatePlaybackUi()
}

function fixedTick(): void {
  if (!state.playing || !state.executor || !state.clock) return
  state.clock.advance(1000 / 60)
  const stats = state.executor.stats()
  state.progress = clamp01(stats.progress)
  updateProgressUi()
  renderSample()
  if (!stats.playing || state.progress >= 1) finishPlayback()
}

function liveTick(): void {
  if (!state.playing || !state.executor) return
  const stats = state.executor.stats()
  state.progress = clamp01(stats.progress)
  updateProgressUi()
  renderSample()
  if (!stats.playing || state.progress >= 1) finishPlayback()
}

function startPlayback(): void {
  if (!state.executor || state.playing) return
  const scenario = state.scenario ?? currentScenario()
  const from = state.progress >= 1 ? 0 : state.progress
  if (from === 0) state.clock?.reset()
  state.playing = true
  state.executor.play({durationMs: state.durationMs, from, to: 1})
  if (!state.playing) {
    updatePlaybackUi()
    return
  }
  if (scenario.fixedClock) state.timer = window.setInterval(fixedTick, 16)
  else state.timer = window.setInterval(liveTick, 50)
  updatePlaybackUi()
}

function pausePlayback(): void {
  if (!state.executor) return
  stopTimer()
  state.executor.pause()
  state.playing = false
  const stats = state.executor.stats()
  state.progress = clamp01(stats.progress)
  updateProgressUi()
  renderSample()
  updatePlaybackUi()
}

function togglePlayback(): void {
  if (state.playing) pausePlayback()
  else startPlayback()
}

function seekTo(progress: number): EffectSample | undefined {
  if (!state.executor) return undefined
  stopTimer()
  state.playing = false
  state.progress = clamp01(progress)
  const sample = state.executor.seek(state.progress, {inputs: state.scenario?.inputs})
  updateProgressUi()
  updatePlaybackUi()
  renderSample()
  return sample
}

function briefSample(sample: EffectSample | undefined): string {
  if (!sample) return '无采样'
  const entries = Object.entries(sample.values)
  if (!entries.length) return `driver=${String(sample.driverValue)}`
  return entries
    .map(
      ([target, values]) =>
        `${target}(${Object.entries(values)
          .map(([property, value]) => `${property}=${String(value)}`)
          .join(', ')})`
    )
    .join(' ')
}

async function replayDrag(confirm: boolean): Promise<void> {
  if (!state.executor || state.replaying) return
  state.replaying = true
  const buttons = [byId<HTMLButtonElement>('drag-cancel'), byId<HTMLButtonElement>('drag-confirm')]
  for (const button of buttons) button.disabled = true
  const sequence = confirm ? [0, 0.25, 0.7, 0.25, 0, 1] : [0, 0.25, 0.7, 0.25, 0]
  try {
    for (const value of sequence) {
      const sample = seekTo(value)
      logEvent(`输入 progress=${value.toFixed(2)} → ${briefSample(sample)}`)
      await sleep(90)
    }
    logEvent(confirm ? '释放确认：提交到 1' : '释放取消：回到 0，不提交')
  } finally {
    state.replaying = false
    for (const button of buttons) button.disabled = false
  }
}

function updateProgressUi(): void {
  const percent = Math.round(state.progress * 100)
  byId('time-readout').textContent = `${Math.round(state.progress * state.durationMs)} / ${state.durationMs} ms`
  byId('progress-readout').textContent = `${percent}%`
  byId<HTMLDivElement>('scrub-fill').style.width = `${percent}%`
  byId<HTMLDivElement>('scrub-thumb').style.left = `${percent}%`
  const scrub = byId('scrub')
  scrub.setAttribute('aria-valuenow', String(percent))
  scrub.setAttribute('aria-valuetext', `${percent}%`)
}

function updatePlaybackUi(): void {
  const button = byId<HTMLButtonElement>('play')
  button.textContent = state.playing ? '暂停' : '播放'
  button.disabled = !state.executor
  byId<HTMLButtonElement>('step').disabled = !state.executor || state.playing || !state.fixedClock
  byId<HTMLButtonElement>('reset').disabled = !state.executor
}

function renderSample(): void {
  if (!state.executor || state.compiled?.kind !== 'effect') {
    byId('sample-json').textContent = '—'
    byId('sample-status').textContent = '等待采样'
    return
  }
  const sample = state.executor.sampleAt(state.progress, {inputs: state.scenario?.inputs})
  byId('sample-json').textContent = JSON.stringify({progress: Number(sample.progress.toFixed(4)), driverValue: sample.driverValue, values: sample.values, nodes: sample.nodes, ...(sample.state ? {state: sample.state} : {})}, null, 2)
  const stats = state.executor.stats()
  byId('sample-status').textContent = `${stats.samples} 次采样 · ${stats.mode}`
}

function updateFallbackUi(): void {
  const container = byId('fallback-list')
  container.replaceChildren()
  const scenario = state.scenario
  if (!scenario) return
  const reasons = scenario.fallbackReasons.map(reason => ({reason, label: fallbackLabels[reason]}))
  if (state.compiled?.kind === 'effect' && state.compiled.drawing !== undefined) reasons.push({reason: 'no-gpu', label: state.gpu ? '高级绘制按需加载（基础目标预览）' : fallbackLabels['no-gpu']})
  for (const item of reasons) {
    const pill = el('span', 'pill', item.label)
    if (item.reason === 'no-audio-bands' || item.reason === 'no-gpu' || item.reason === 'no-cover') pill.classList.add('pill-warn')
    container.append(pill)
  }
  if (!reasons.length) container.append(el('span', 'pill pill-ok', '完整能力'))
}

function addMetaRow(list: HTMLElement, label: string, value: string): void {
  list.append(el('dt', undefined, label), el('dd', undefined, value))
}

function matchText(match: CompiledEffect['match']): string {
  const parts = [match.intent ? `${match.role}.${match.intent}` : match.role]
  if (match.surface) parts.push(match.surface)
  if (match.region) parts.push(match.region)
  return parts.join(' · ')
}

function renderEffectMeta(meta: HTMLDListElement, compiled: CompiledEffect): void {
  addMetaRow(meta, '匹配', matchText(compiled.match))
  addMetaRow(meta, '驱动', `${compiled.driver}（${compiled.driverUnit}）`)
  addMetaRow(meta, '能力', compiled.capabilities.length ? compiled.capabilities.join(', ') : '自动推断')
  addMetaRow(meta, '摘要', `轨道 ${compiled.summary.tracks} · 关键帧 ${compiled.summary.keyframes} · 节点 ${compiled.summary.nodes} · 路径 ${compiled.summary.paths}`)
  addMetaRow(meta, '手势', compiled.gestures.length ? `${compiled.gestures.length} 组` : '无')
}

function renderWidgetMeta(meta: HTMLDListElement, compiled: CompiledWidget): void {
  addMetaRow(meta, '无障碍名', compiled.accessibleName)
  addMetaRow(meta, '表面', compiled.surfaces.join(', ') || '未声明')
  addMetaRow(meta, '可聚焦', compiled.focusable ? '是' : '否')
  addMetaRow(meta, '手势', compiled.gestures.length ? `${compiled.gestures.length} 组` : '无')
}

const deviceWidths: Readonly<Record<string, number>> = {mobile: 360, tablet: 768, car: 960, desktop: 1280}
const controlLabels: Readonly<Record<string, string>> = {
  playPause: '播放 / 暂停',
  play: '播放',
  pause: '暂停',
  previous: '上一首',
  next: '下一首',
  seek: '进度',
  volume: '音量',
  queue: '队列',
  favorite: '收藏',
  lyrics: '歌词',
  mode: '模式',
  speed: '倍速',
  back: '返回',
  close: '关闭',
  expand: '展开',
  collapse: '收起',
  cover: '封面',
  title: '标题',
  duration: '时长'
}
const regionControlLabels: Readonly<Record<string, string>> = {
  'player.back': '返回',
  'player.actions': '更多',
  'player.favorite': '收藏',
  'player.mode': '模式',
  'player.transport': '播放 / 暂停',
  'player.lyrics_toggle': '歌词',
  'player.queue': '队列',
  'player.collapse': '收起',
  'player.toolbar': '工具',
  'player.volume': '音量',
  'player.commands': '命令',
  'player.overlay': '弹层',
  'player.accessory': '小组件',
  'player.progress': '进度',
  'player.cover': '封面',
  'player.title': '标题',
  'player.lyrics': '歌词'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function controlLabel(value: string | undefined, fallback: string): string {
  if (!value) return fallback
  return controlLabels[value] ?? fallback
}

function layoutSpacing(value: string | number | undefined): string | undefined {
  if (typeof value === 'number') return `${value}px`
  if (value === 'none') return '0px'
  if (value === 'small') return '8px'
  if (value === 'medium') return '12px'
  if (value === 'large') return '16px'
  return undefined
}

function applyNodeSize(target: HTMLElement, node: LayoutNode): void {
  if (typeof node.grow === 'number') target.style.flexGrow = String(node.grow)
  if (typeof node.width === 'number') target.style.width = `${node.width}px`
  if (typeof node.height === 'number') target.style.height = `${node.height}px`
  if (typeof node.minWidth === 'number') target.style.minWidth = `${node.minWidth}px`
  if (typeof node.maxWidth === 'number') target.style.maxWidth = `${node.maxWidth}px`
  if (typeof node.minHeight === 'number') target.style.minHeight = `${node.minHeight}px`
  if (typeof node.maxHeight === 'number') target.style.maxHeight = `${node.maxHeight}px`
}

function applyContainerLayout(target: HTMLElement, type: string, node: LayoutNode): void {
  if (type === 'row' || type === 'column') {
    target.style.display = 'flex'
    target.style.flexDirection = type === 'row' ? 'row' : 'column'
    if (node.wrap) target.style.flexWrap = 'wrap'
  } else if (type === 'grid') {
    target.style.display = 'grid'
    target.style.gridTemplateColumns = `repeat(${Math.max(1, node.columns ?? 2)}, minmax(0, 1fr))`
  } else if (type === 'stack' || type === 'absolute') {
    target.style.display = 'grid'
    target.style.gridTemplateColumns = 'minmax(0, 1fr)'
  }
  const gap = layoutSpacing(node.gap)
  if (gap) target.style.gap = gap
  const padding = layoutSpacing(node.padding)
  if (padding) target.style.padding = padding
  if (node.align) target.style.alignItems = node.align
  if (node.justify) target.style.justifyContent = node.justify === 'between' ? 'space-between' : node.justify
}

function regionAcceptValues(node: LayoutNode): string[] {
  if (Array.isArray(node.accept)) return [...node.accept]
  if (typeof node.accept === 'string') return [node.accept]
  return []
}

function regionPlaceholder(node: LayoutNode): HTMLElement {
  const accepts = regionAcceptValues(node)
  const id = node.id ?? 'region'
  if (accepts.includes('text.line') || accepts.includes('text.word') || id === 'player.lyrics' || id === 'lyrics.content') {
    const box = el('div', 'layout-preview-lyrics')
    box.append(el('p', 'layout-lyric-line previous', '城市把灯光放得很低'), el('p', 'layout-lyric-line active', '夜班列车 还没有到站'), el('p', 'layout-lyric-line next', '我在站台数着回声'))
    return box
  }
  if (accepts.includes('artwork') || id.includes('cover') || id.includes('artwork')) {
    const cover = el('div', 'layout-preview-cover', '封面')
    cover.dataset.role = 'artwork'
    return cover
  }
  if (accepts.includes('title') || id.includes('title')) {
    const title = el('div', 'layout-preview-title')
    title.append(el('strong', undefined, '午夜过站'), el('span', undefined, '示例歌手 · 现场版'))
    return title
  }
  if (accepts.includes('progress') || id === 'player.progress') {
    const progress = el('div', 'layout-preview-progress')
    progress.append(el('span', 'layout-preview-progress-fill'))
    return progress
  }
  if (accepts.includes('control') || node.requiredAction) {
    const control = el('div', 'layout-preview-control', regionControlLabels[id] ?? controlLabel(node.requiredAction, id))
    control.dataset.control = node.requiredAction ?? id
    return control
  }
  if (accepts.includes('widget') || id === 'player.accessory') {
    return el('div', 'layout-preview-widget-placeholder', '小组件区域')
  }
  const label = accepts.length ? `${id} · ${accepts.join(' / ')}` : id
  return el('div', 'layout-preview-placeholder', label)
}

function renderLayoutComponent(node: LayoutNode, kind: 'component' | 'widget', replaced: ReadonlySet<string>): HTMLElement {
  const element = el('div', `layout-preview-node layout-preview-${kind}`)
  const ref = typeof node.ref === 'string' ? node.ref : ''
  if (ref) element.dataset.ref = ref
  if (node.id) element.dataset.layoutId = node.id
  applyNodeSize(element, node)
  if (ref.startsWith('host/controls/')) {
    const control = ref.slice('host/controls/'.length)
    const button = el('div', 'ui-btn ui-btn-small layout-preview-control', controlLabel(control, control))
    button.dataset.control = control
    element.append(button)
  } else {
    element.append(el('span', 'layout-component-kind', kind === 'widget' ? '小组件' : '组件'), el('strong', 'layout-component-ref', ref || '未命名引用'))
  }
  const children = Array.isArray(node.children) ? node.children : []
  for (const child of children) {
    const rendered = renderLayoutChild(child, replaced)
    if (rendered) element.append(rendered)
  }
  return element
}

function renderLayoutRegion(node: LayoutNode, replaced: ReadonlySet<string>): HTMLElement {
  const element = el('div', 'layout-preview-node layout-preview-region')
  const id = typeof node.id === 'string' ? node.id : undefined
  if (id) {
    element.dataset.region = id
    element.dataset.layoutId = id
    element.append(el('span', 'layout-region-label', id))
  }
  const accepts = regionAcceptValues(node)
  if (accepts.length) element.dataset.accept = accepts.join(' ')
  if (node.optional) element.dataset.optional = 'true'
  if (node.requiredAction) element.dataset.requiredAction = node.requiredAction
  applyNodeSize(element, node)
  if (id && replaced.has(id)) {
    element.classList.add('is-replaced')
    element.dataset.replaced = 'true'
    element.append(el('span', 'layout-replace-badge', '局部替换'))
  }
  const children = Array.isArray(node.children) ? node.children : []
  const renderedChildren: HTMLElement[] = []
  for (const child of children) {
    const rendered = renderLayoutChild(child, replaced)
    if (rendered) renderedChildren.push(rendered)
  }
  if (renderedChildren.length) element.append(...renderedChildren)
  else element.append(regionPlaceholder(node))
  return element
}

function renderLayoutChild(node: LayoutNode, replaced: ReadonlySet<string>): HTMLElement | undefined {
  if (!node || typeof node !== 'object' || node.hidden === true) return undefined
  const type = typeof node.type === 'string' ? node.type : 'column'
  if (type === 'region') return renderLayoutRegion(node, replaced)
  if (type === 'component' || type === 'widget') return renderLayoutComponent(node, type, replaced)
  if (type === 'space') {
    const spacer = el('div', 'layout-preview-node layout-preview-space')
    applyNodeSize(spacer, node)
    return spacer
  }
  if (type === 'canvas') {
    const canvas = el('div', 'layout-preview-node layout-preview-canvas', 'Canvas 画布')
    applyNodeSize(canvas, node)
    return canvas
  }
  const container = el('div', `layout-preview-node layout-preview-${type}`)
  if (node.id) container.dataset.layoutId = node.id
  applyNodeSize(container, node)
  applyContainerLayout(container, type, node)
  const children = Array.isArray(node.children) ? node.children : []
  for (const child of children) {
    const rendered = renderLayoutChild(child, replaced)
    if (rendered) container.append(rendered)
  }
  return container
}

function isLayoutBreakpoint(value: unknown): value is LayoutBreakpoint & {minWidth: number} {
  if (!value || typeof value !== 'object') return false
  return typeof (value as {minWidth?: unknown}).minWidth === 'number'
}

function breakpointMatches(point: LayoutBreakpoint & {minWidth: number}, width: number): boolean {
  if (point.minWidth > width) return false
  if (typeof point.maxWidth === 'number' && width > point.maxWidth) return false
  return true
}

function selectPreviewLayoutRoot(layout: LayoutDocument, width: number): LayoutNode | undefined {
  let selected: LayoutBreakpoint | undefined
  if (Array.isArray(layout.breakpoints)) {
    for (const point of layout.breakpoints) {
      if (!isLayoutBreakpoint(point)) continue
      if (!breakpointMatches(point, width)) continue
      if (!selected || point.minWidth > (selected.minWidth ?? 0)) selected = point
    }
  }
  return selected?.root ?? layout.root
}

function replacedRegionIds(document: unknown): Set<string> {
  const ids = new Set<string>()
  if (!isRecord(document) || !Array.isArray(document.adjustments)) return ids
  for (const item of document.adjustments) {
    if (isRecord(item) && item.op === 'replace' && typeof item.region === 'string') ids.add(item.region)
  }
  return ids
}

function renderLayoutPreview(): void {
  const shell = byId('layout-preview-shell')
  const container = byId('layout-preview')
  const stageShell = byId('stage-shell')
  const status = byId('layout-preview-status')
  const doc = state.doc
  container.replaceChildren()
  container.removeAttribute('data-surface')
  container.removeAttribute('data-derived')
  if (!doc || doc.category !== 'layouts' || doc.error || !isRecord(doc.expandedDocument)) {
    shell.hidden = true
    stageShell.hidden = false
    status.textContent = '未选择'
    return
  }
  shell.hidden = false
  stageShell.hidden = true
  const layout = doc.expandedDocument as LayoutDocument
  const width = deviceWidths[state.device] ?? 360
  const root = selectPreviewLayoutRoot(layout, width)
  const replaced = replacedRegionIds(doc.document)
  const adjustments = doc.layout?.adjustments ?? []
  status.textContent = doc.layout?.kind === 'derived' ? `派生 · ${doc.layout.base ?? '内置基底'} · ${adjustments.length} 项调整` : `完整布局 · ${layout.surface ?? doc.id}`
  container.dataset.surface = layout.surface ?? ''
  container.dataset.device = state.device
  if (doc.layout?.kind === 'derived') container.dataset.derived = 'true'
  const rendered = root ? renderLayoutChild(root, replaced) : undefined
  if (rendered) container.append(rendered)
  else container.append(el('p', 'hint', '布局没有可显示的节点'))
}

function renderCompileError(alert: HTMLDivElement, error: DocumentPayload['error']): void {
  alert.hidden = !error
  alert.textContent = ''
  if (!error) return
  const field = error.field ? ` @ ${error.field}` : ''
  alert.textContent = `宿主校验拒绝 ${error.code}${field}：${error.message}`
}

function renderLayoutSelectionMeta(meta: HTMLDListElement, doc: DocumentPayload): void {
  const layout = doc.layout
  if (doc.error || doc.category !== 'layouts' || !layout) return
  addMetaRow(meta, '布局来源', layout.kind === 'derived' ? '派生内置布局' : '完整布局')
  if (layout.base) addMetaRow(meta, '内置基底', layout.base)
  if (layout.adjustments?.length) addMetaRow(meta, '局部调整', `${layout.adjustments.length} 项 · ${layout.adjustments.join(' / ')}`)
  if (doc.expandedDocument) addMetaRow(meta, '展开结果', '按宿主共享规则展开，预览显示真实替换')
}

function renderValidationMeta(meta: HTMLDListElement, doc: DocumentPayload): void {
  const compiled = state.compiled
  if (compiled?.kind === 'effect') {
    renderEffectMeta(meta, compiled)
    return
  }
  if (compiled?.kind === 'widget') {
    renderWidgetMeta(meta, compiled)
    return
  }
  if (doc.error) return
  if (doc.category === 'layouts' && doc.expandedDocument) {
    addMetaRow(meta, '校验', '宿主契约校验通过；已展开布局')
    return
  }
  addMetaRow(meta, '校验', doc.category === 'presets' ? '宿主契约校验通过；采样按效果或小组件使用' : '未编译')
}

function renderSelection(): void {
  const meta = byId<HTMLDListElement>('selection-meta')
  meta.replaceChildren()
  const doc = state.doc
  byId('selection-reference').textContent = doc?.reference ?? '未选择'
  renderCompileError(byId<HTMLDivElement>('compile-error'), doc?.error)
  if (!doc) return
  addMetaRow(meta, '类别', `${categoryLabels[doc.category]} · ${doc.id}`)
  addMetaRow(meta, '标题', doc.title)
  addMetaRow(meta, '入口', doc.entry)
  renderLayoutSelectionMeta(meta, doc)
  renderValidationMeta(meta, doc)
}

function renderBudgetRow(container: HTMLElement, name: string, value: BudgetMeasurement): void {
  const row = el('div', 'budget-row')
  const label = el('div', 'budget-label')
  label.append(el('span', undefined, metricLabels[name] ?? name), el('span', undefined, `${value.used}/${value.limit}`))
  const bar = el('div', 'budget-bar')
  const fill = el('div', 'budget-fill')
  const ratio = Math.min(1, Math.max(0, value.ratio))
  fill.style.width = `${Math.round(ratio * 100)}%`
  if (value.ratio > 1) fill.classList.add('over')
  else if (value.ratio >= 0.8) fill.classList.add('near')
  bar.append(fill)
  row.append(label, bar)
  container.append(row)
}

function renderBudget(): void {
  const list = byId('budget-list')
  const hintsList = byId('budget-hints')
  const status = byId('budget-status')
  list.replaceChildren()
  hintsList.replaceChildren()
  const docBudget = state.doc?.budget
  const projectBudget = state.project?.budget
  const metrics: Record<string, BudgetMeasurement> = {...(projectBudget?.metrics ?? {}), ...(docBudget?.metrics ?? {})}
  const names = docBudget ? Object.keys(docBudget.metrics) : Object.keys(projectBudget?.metrics ?? {})
  for (const name of names.slice(0, 12)) renderBudgetRow(list, name, metrics[name])
  const seen = new Set<string>()
  const hints: BudgetHint[] = []
  for (const hint of [...(docBudget?.hints ?? []), ...(projectBudget?.hints ?? [])]) {
    const key = `${hint.path}:${hint.message}`
    if (seen.has(key)) continue
    seen.add(key)
    hints.push(hint)
  }
  for (const hint of hints.slice(0, 8)) hintsList.append(el('li', undefined, `${hint.path}：${hint.message}`))
  if (hints.some(hint => hint.severity === 'error')) {
    status.textContent = '预算超限'
    status.className = 'pill pill-danger'
    list.classList.add('has-errors')
  } else if (hints.length) {
    status.textContent = `${hints.length} 项接近预算`
    status.className = 'pill pill-warn'
    list.classList.remove('has-errors')
  } else {
    status.textContent = '预算充足'
    status.className = 'pill pill-ok'
    list.classList.remove('has-errors')
  }
}

function logEvent(text: string): void {
  state.log.push(text)
  if (state.log.length > 60) state.log.splice(0, state.log.length - 60)
  const log = byId('event-log')
  log.replaceChildren(...state.log.map(item => el('li', undefined, item)))
  log.scrollTop = log.scrollHeight
}

function applyStageScenario(): void {
  const stage = byId('stage')
  stage.dataset.cover = String(state.cover)
  stage.dataset.long = String(state.longText)
  const lines = document.querySelectorAll<HTMLElement>('.line')
  for (const line of lines) {
    if (state.longText && line.dataset.line) {
      line.dataset.short = line.textContent ?? ''
      line.textContent = line.dataset.line === 'previous' ? '城市把灯光放得很低，我把耳机调小了一格，听见站台尽头的回声和远处慢慢靠近的车轮声' : '我在站台数着回声，扶梯停运的夜里，广告牌还亮着明天清晨的那班车'
    } else if (line.dataset.short) {
      line.textContent = line.dataset.short
      delete line.dataset.short
    }
  }
}

function hasEffect(): boolean {
  return state.compiled?.kind === 'effect'
}

function compileCurrent(): void {
  state.compiled = undefined
  if (!state.doc?.document || !state.engine || !state.project || state.doc.error) {
    byId<HTMLDivElement>('compile-error').hidden = true
    return
  }
  try {
    if (state.doc.category === 'effects') state.compiled = state.engine.compileVisualEffect(state.doc.document, {manifest: state.project.manifest, pluginId: state.project.id})
    else if (state.doc.category === 'widgets') state.compiled = state.engine.compileVisualWidget(state.doc.document, {manifest: state.project.manifest, pluginId: state.project.id})
  } catch (error) {
    state.compiled = undefined
    const alert = byId<HTMLDivElement>('compile-error')
    alert.hidden = false
    alert.textContent = `宿主编译拒绝：${errorText(error)}`
  }
}

async function selectContribution(reference: string): Promise<void> {
  if (!state.project) return
  releaseExecutor()
  state.compiled = undefined
  state.doc = undefined
  state.log = []
  byId('event-log').replaceChildren()
  const response = await fetch(`/api/document?reference=${encodeURIComponent(reference)}`, {cache: 'no-store'})
  if (!response.ok) {
    logEvent(`无法读取贡献：HTTP ${response.status}`)
    return
  }
  state.doc = (await response.json()) as DocumentPayload
  state.progress = 0
  state.clock?.reset()
  setStageTargets()
  compileCurrent()
  renderSelection()
  renderLayoutPreview()
  renderBudget()
  updateFallbackUi()
  updateProgressUi()
  if (hasEffect()) {
    createExecutor(false)
  } else {
    updatePlaybackUi()
    renderSample()
  }
  applyStageScenario()
}

function renderProject(project: ProjectInfo): void {
  byId('project-meta').textContent = `${project.id} v${project.version} · API v${project.hostApiVersion ?? '?'} · ${project.platforms.join(', ')}`
  const badges = byId('project-badges')
  badges.replaceChildren(el('span', 'pill', `${project.contributions.length} 个贡献`), el('span', 'pill', `minApp ${project.minAppVersion}`))
  const select = byId<HTMLSelectElement>('contribution')
  select.replaceChildren()
  for (const category of ['effects', 'widgets', 'layouts', 'presets'] as const) {
    const items = project.contributions.filter(item => item.category === category)
    if (!items.length) continue
    const group = document.createElement('optgroup')
    group.label = categoryLabels[category]
    for (const item of items) {
      const option = document.createElement('option')
      option.value = item.reference
      option.textContent = `${item.id} · ${item.title}`
      group.append(option)
    }
    select.append(group)
  }
  byId('contribution-hint').textContent = project.contributions.length ? `共 ${project.contributions.length} 个贡献，切换时重新编译并采样。` : '当前工程没有视觉贡献，可用 bilimusic-plugin init --template visual-vite 创建示例工程。'
}

function bindScrubber(): void {
  const scrub = byId('scrub')
  let dragging = false
  let startProgress = 0
  const updateFromPointer = (event: PointerEvent) => {
    const rect = scrub.getBoundingClientRect()
    const value = clamp01((event.clientX - rect.left) / Math.max(1, rect.width))
    seekTo(value)
  }
  scrub.addEventListener('pointerdown', event => {
    if (!state.executor || event.button !== 0) return
    dragging = true
    startProgress = state.progress
    scrub.setPointerCapture(event.pointerId)
    updateFromPointer(event)
  })
  scrub.addEventListener('pointermove', event => {
    if (!dragging) return
    updateFromPointer(event)
  })
  const finish = (event: PointerEvent, cancelled: boolean) => {
    if (!dragging) return
    dragging = false
    if (scrub.hasPointerCapture(event.pointerId)) scrub.releasePointerCapture(event.pointerId)
    const end = state.progress
    let action = '调整'
    if (cancelled) action = '取消'
    else if (end < startProgress) action = '回拖'
    logEvent(`手势${action}：${startProgress.toFixed(2)} → ${end.toFixed(2)}`)
  }
  scrub.addEventListener('pointerup', event => finish(event, false))
  scrub.addEventListener('pointercancel', event => finish(event, true))
  scrub.addEventListener('keydown', event => {
    if (!state.executor) return
    const step = event.shiftKey ? 0.1 : 0.02
    const map: Record<string, number> = {ArrowLeft: -step, ArrowDown: -step, ArrowRight: step, ArrowUp: step, PageDown: -0.1, PageUp: 0.1, Home: -1, End: 1}
    if (!(event.key in map)) return
    event.preventDefault()
    const delta = map[event.key]
    let next = clamp01(state.progress + delta)
    if (delta === -1) next = 0
    else if (delta === 1) next = 1
    seekTo(next)
    logEvent(`键盘 seek：${next.toFixed(2)}`)
  })
}

function bindControls(): void {
  const select = byId<HTMLSelectElement>('contribution')
  select.addEventListener('change', () => void selectContribution(select.value))
  byId<HTMLSelectElement>('device').addEventListener('change', event => {
    const value = (event.target as HTMLSelectElement).value
    state.device = value === 'tablet' || value === 'car' || value === 'desktop' ? value : 'mobile'
    byId('stage-shell').dataset.device = state.device
    renderLayoutPreview()
  })
  byId<HTMLSelectElement>('theme').addEventListener('change', event => {
    document.documentElement.dataset.theme = (event.target as HTMLSelectElement).value
  })
  const toggle = (id: string, apply: (checked: boolean) => void) => {
    const input = byId<HTMLInputElement>(id)
    input.addEventListener('change', () => {
      apply(input.checked)
      applyStageScenario()
      if (hasEffect()) createExecutor(state.playing)
      else {
        renderLayoutPreview()
        updateFallbackUi()
      }
    })
  }
  toggle('fixed-clock', checked => {
    state.fixedClock = checked
    state.clock?.reset()
  })
  toggle('show-cover', checked => {
    state.cover = checked
  })
  toggle('disable-gpu', checked => {
    state.gpu = !checked
  })
  toggle('reduced-motion', checked => {
    state.reducedMotion = checked
  })
  toggle('long-text', checked => {
    state.longText = checked
  })
  byId('play').addEventListener('click', togglePlayback)
  byId('step').addEventListener('click', () => {
    if (!state.executor) return
    if (state.playing) pausePlayback()
    seekTo(clamp01(state.progress + 1 / 60))
  })
  byId('reset').addEventListener('click', () => {
    if (!state.executor) return
    state.clock?.reset()
    seekTo(0)
    logEvent('回到起点 0')
  })
  byId('drag-cancel').addEventListener('click', () => void replayDrag(false))
  byId('drag-confirm').addEventListener('click', () => void replayDrag(true))
  byId('clear-log').addEventListener('click', () => {
    state.log = []
    byId('event-log').replaceChildren()
  })
  bindScrubber()
}

async function main(): Promise<void> {
  state.engine = await loadEngine()
  state.clock = createFixedClock()
  const gpu = detectGpu()
  state.gpu = gpu
  const gpuInput = byId<HTMLInputElement>('disable-gpu')
  gpuInput.checked = !gpu
  gpuInput.closest('label')?.setAttribute('title', gpu ? '检测到 WebGL2；勾选后模拟无 GPU 回退' : '当前环境未检测到 WebGL2，已启用无 GPU 回退')
  bindControls()
  setStageTargets()
  const response = await fetch('/api/project', {cache: 'no-store'})
  if (!response.ok) {
    logEvent(`无法读取工程：HTTP ${response.status}`)
    return
  }
  state.project = (await response.json()) as ProjectInfo
  renderProject(state.project)
  byId('project-badges').append(el('span', gpu ? 'pill pill-ok' : 'pill pill-warn', gpu ? 'WebGL2 可用' : '无 WebGL2'))
  updatePlaybackUi()
  const first = state.project.contributions.find(item => item.category === 'effects') ?? state.project.contributions[0]
  if (first) {
    byId<HTMLSelectElement>('contribution').value = first.reference
    await selectContribution(first.reference)
  }
}

void main().catch(error => {
  logEvent(`预览启动失败：${error instanceof Error ? error.message : String(error)}`)
})
