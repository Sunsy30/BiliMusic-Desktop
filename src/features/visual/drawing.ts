import type {CompiledDrawing, VisualDrawingBackend} from './compiler'
import type {VisualSchedulerScope} from './motion'
import {
  displayDrawingLayers,
  drawingMemoryBudget,
  DrawingQualityGovernor,
  estimateDrawingBytes,
  getSharedDrawingBudgetLedger,
  qualityProfile,
  type DrawingBackendName,
  type DrawingBudgetLedger,
  type DrawingFrame,
  type DrawingRenderer,
  type DrawingRendererOptions,
  type DrawingStageSessionOptions,
  type DrawingStageStats,
  type DrawingTargetState
} from './drawingModel'

export * from './drawingModel'

let nextDrawingOwner = 1

type AttemptOutcome = 'ok' | 'failed' | 'stale'

function defaultProbeGpu(doc: Document | undefined): boolean {
  try {
    const probe = doc?.createElement('canvas')
    if (!probe) return false
    const gl = probe.getContext('webgl2')
    if (!gl) return false
    const lose = gl.getExtension('WEBGL_lose_context')
    if (lose) lose.loseContext()
    return true
  } catch {
    return false
  }
}

async function loadDefaultRenderer(backend: DrawingBackendName, options: DrawingRendererOptions): Promise<DrawingRenderer> {
  if (backend === 'canvas2d') {
    const module = await import('./drawingCanvas')
    return module.createCanvasDrawingRenderer(options)
  }
  if (backend === 'pixi') {
    const module = await import('./drawingPixi')
    return module.createPixiDrawingRenderer(options)
  }
  const module = await import('./drawingThree')
  return module.createThreeDrawingRenderer(options)
}

function fallbackChain(backend: VisualDrawingBackend): DrawingBackendName[] {
  if (backend === 'three') return ['three', 'pixi', 'canvas2d']
  if (backend === 'pixi') return ['pixi', 'canvas2d']
  return ['canvas2d']
}

function defaultNow(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now()
  return Date.now()
}

function nowOf(provider?: () => number): () => number {
  if (provider) return provider
  return defaultNow
}

function finiteSize(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.max(1, value)
  return Math.max(1, fallback)
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function createStageCanvas(doc: Document): HTMLCanvasElement {
  const canvas = doc.createElement('canvas')
  canvas.className = 'lyric-stage-drawing-canvas'
  canvas.setAttribute('aria-hidden', 'true')
  canvas.style.position = 'absolute'
  canvas.style.inset = '0'
  canvas.style.width = '100%'
  canvas.style.height = '100%'
  canvas.style.display = 'block'
  return canvas
}

export class DrawingStageSession {
  private readonly options: DrawingStageSessionOptions
  private readonly ownerId: string
  private readonly drawing: CompiledDrawing
  private readonly now: () => number
  private readonly ledger: DrawingBudgetLedger
  private readonly governor: DrawingQualityGovernor
  private readonly scope: VisualSchedulerScope | undefined
  private readonly container: HTMLElement
  private canvas: HTMLCanvasElement | undefined
  private renderer: DrawingRenderer | undefined
  private states: DrawingTargetState = new Map()
  private loadedBackends: string[] = []
  private fallbacks = 0
  private frames = 0
  private renderMs = 0
  private peakRenderMs = 0
  private bytes = 0
  private disposed = false
  private suspended = false
  private autoSuspended = false
  private startedOnce = false
  private trayHidden = false
  private fallbackSent = false
  private starting = false
  private token = 0
  private reservedToken: number | undefined
  private currentBackend: DrawingBackendName | undefined
  private lastFailure: string | undefined
  private hostResizeActive = false
  private hostResizeGeneration = 0
  private hostQualitySerial = 0
  private lifecycleUnsubscribe: (() => void) | undefined

  constructor(options: DrawingStageSessionOptions) {
    this.options = options
    this.drawing = options.drawing
    this.ownerId = options.ownerId ?? `drawing-${nextDrawingOwner++}`
    this.now = nowOf(options.now)
    this.scope = options.scope
    const requestedBudget = options.memoryBudgetBytes ?? drawingMemoryBudget(options.device, options.platform)
    this.ledger = options.ledger ?? getSharedDrawingBudgetLedger(requestedBudget)
    const effectiveBudget = Math.min(Math.max(0, requestedBudget), this.ledger.budgetBytes)
    this.governor = new DrawingQualityGovernor({
      windowMs: options.qualityWindowMs ?? 1000,
      frameBudgetMs: options.frameBudgetMs ?? 16.7,
      memoryBudgetBytes: effectiveBudget,
      now: this.now
    })
    const doc = options.root.ownerDocument
    this.container = doc.createElement('div')
    this.container.className = 'lyric-stage-drawing'
    this.container.setAttribute('aria-hidden', 'true')
    this.container.style.position = 'absolute'
    this.container.style.inset = '0'
    this.container.style.pointerEvents = 'none'
    this.container.style.overflow = 'hidden'
    options.root.appendChild(this.container)
    this.attachLifecycleListeners(doc)
  }

  private attachLifecycleListeners(doc: Document | null | undefined): void {
    const win = doc?.defaultView ?? (typeof window !== 'undefined' ? window : undefined)
    const cleanups: (() => void)[] = []
    const suspendForHide = () => {
      if (this.disposed || !this.startedOnce || this.suspended) return
      this.autoSuspended = true
      this.suspendInternal(true)
    }
    const resumeFromHide = () => {
      if (this.disposed || !this.autoSuspended || this.trayHidden || doc?.visibilityState === 'hidden') return
      this.autoSuspended = false
      this.resume()
    }
    if (doc && typeof doc.addEventListener === 'function') {
      const onVisibility = () => {
        if (doc.visibilityState === 'hidden') suspendForHide()
        else {
          this.trayHidden = false
          resumeFromHide()
        }
      }
      doc.addEventListener('visibilitychange', onVisibility)
      cleanups.push(() => doc.removeEventListener('visibilitychange', onVisibility))
    }
    if (win && typeof win.addEventListener === 'function') {
      const onTrayHide = () => {
        this.trayHidden = true
        suspendForHide()
      }
      const onTrayWake = () => {
        this.trayHidden = false
        resumeFromHide()
      }
      const onMemoryPressure = () => {
        if (this.disposed) return
        try {
          this.renderer?.trimCache?.()
        } catch {
          // Ignore cache trim errors on a lost or disposed renderer.
        }
      }
      win.addEventListener('bm-main-tray', onTrayHide)
      win.addEventListener('pagehide', onTrayHide)
      win.addEventListener('bm-main-recall', onTrayWake)
      win.addEventListener('pageshow', onTrayWake)
      win.addEventListener('memorypressure', onMemoryPressure)
      cleanups.push(() => {
        win.removeEventListener('bm-main-tray', onTrayHide)
        win.removeEventListener('pagehide', onTrayHide)
        win.removeEventListener('bm-main-recall', onTrayWake)
        win.removeEventListener('pageshow', onTrayWake)
        win.removeEventListener('memorypressure', onMemoryPressure)
      })
    }
    if (cleanups.length > 0) {
      this.lifecycleUnsubscribe = () => {
        for (const cleanup of cleanups) cleanup()
      }
    }
  }

  get backend(): DrawingBackendName | undefined {
    return this.currentBackend
  }

  get isActive(): boolean {
    return Boolean(this.renderer) && !this.disposed && !this.suspended
  }

  get isFallback(): boolean {
    return this.fallbackSent
  }

  get targetStates(): DrawingTargetState {
    return this.states
  }

  private measure(): {width: number; height: number; dpr: number} {
    const root = this.options.root
    let rootWidth = root.clientWidth || root.getBoundingClientRect?.().width || 0
    if (!rootWidth) rootWidth = 640
    let rootHeight = root.clientHeight || root.getBoundingClientRect?.().height || 0
    if (!rootHeight) rootHeight = 360
    const width = finiteSize(this.options.width, rootWidth)
    const height = finiteSize(this.options.height, rootHeight)
    let dpr = 1
    if (typeof this.options.dpr === 'number' && Number.isFinite(this.options.dpr) && this.options.dpr > 0) dpr = this.options.dpr
    else {
      const view = root.ownerDocument?.defaultView
      if (view?.devicePixelRatio && Number.isFinite(view.devicePixelRatio)) dpr = view.devicePixelRatio
    }
    return {width, height, dpr: Math.max(1, Math.min(2, dpr))}
  }

  private pixelSize(): {width: number; height: number} {
    const measured = this.measure()
    const profile = qualityProfile(this.governor.qualityLevel)
    const ratio = measured.dpr * profile.resolution
    return {width: Math.max(1, Math.ceil(measured.width * ratio)), height: Math.max(1, Math.ceil(measured.height * ratio))}
  }

  private estimate(backend: DrawingBackendName, level = this.governor.qualityLevel): number {
    const measured = this.measure()
    return estimateDrawingBytes(measured.width, measured.height, measured.dpr, backend, level, this.drawing.layers.length)
  }

  private canContinue(token: number): boolean {
    return !this.disposed && token === this.token && !this.suspended
  }

  async start(): Promise<void> {
    if (this.disposed || this.starting || this.renderer || this.suspended) return
    this.startedOnce = true
    this.starting = true
    const token = ++this.token
    try {
      const doc = this.options.root.ownerDocument
      if (this.trayHidden || doc?.visibilityState === 'hidden') {
        this.suspended = true
        this.autoSuspended = true
        this.container.style.display = 'none'
        return
      }
      await this.activate(token, fallbackChain(this.drawing.backend), 0)
    } finally {
      if (token === this.token) this.starting = false
    }
  }

  private gpuReady(backend: DrawingBackendName): boolean {
    if (backend === 'canvas2d') return true
    try {
      if (this.options.probeGpu) return this.options.probeGpu()
      return defaultProbeGpu(this.options.root.ownerDocument)
    } catch {
      return false
    }
  }

  private notifyBackend(backend: DrawingBackendName, reason?: string): void {
    try {
      if (reason === undefined) this.options.onBackend?.(backend)
      else this.options.onBackend?.(backend, reason)
    } catch {
      // Backend diagnostics must not interrupt adapter cleanup or fallback.
    }
  }

  private reserveBackend(backend: DrawingBackendName, token: number): boolean {
    const bytes = this.estimate(backend)
    if (this.ledger.reserve(this.ownerId, bytes)) {
      this.reservedToken = token
      return true
    }
    if (!this.fitBudget(backend)) return false
    this.reservedToken = token
    return true
  }

  private async reserveBackendHosted(backend: DrawingBackendName, token: number): Promise<boolean> {
    if (await this.ledger.reserveHosted(this.ownerId, this.estimate(backend))) {
      if (!this.canContinue(token)) {
        this.ledger.release(this.ownerId)
        return false
      }
      this.reservedToken = token
      return true
    }
    if (!this.canContinue(token)) return false
    return this.fitBudgetHosted(backend, token)
  }

  private async reserveActivationHosted(backend: DrawingBackendName, token: number): Promise<boolean> {
    const reserved = await this.reserveBackendHosted(backend, token)
    if (!reserved) return false
    if (this.canContinue(token)) return true
    if (this.reservedToken === token) this.releaseAttempt(token)
    return false
  }

  private reserveActivationLocal(backend: DrawingBackendName, token: number): boolean {
    const reserved = this.reserveBackend(backend, token)
    if (reserved && !this.canContinue(token)) {
      if (this.reservedToken === token) this.releaseAttempt(token)
      return false
    }
    return reserved
  }

  private async fitBudgetHosted(backend: DrawingBackendName, token: number): Promise<boolean> {
    let level = this.governor.qualityLevel
    while (level < 3) {
      if (!this.canContinue(token)) return false
      this.governor.degrade()
      level = this.governor.qualityLevel
      if (!(await this.ledger.reserveHosted(this.ownerId, this.estimate(backend, level)))) continue
      if (!this.canContinue(token)) {
        this.ledger.release(this.ownerId)
        return false
      }
      this.reservedToken = token
      return true
    }
    return false
  }

  private releaseAttempt(token: number): void {
    if (this.reservedToken !== token) return
    this.reservedToken = undefined
    this.ledger.release(this.ownerId)
    this.bytes = 0
  }

  private disposeLateRenderer(renderer: DrawingRenderer, canvas: HTMLCanvasElement, token: number): void {
    try {
      renderer.dispose()
    } catch {
      // A late renderer may already have released its adapter resources.
    }
    if (this.canvas === canvas) this.releaseCanvas(canvas)
    this.releaseAttempt(token)
  }

  private async loadBackend(backend: DrawingBackendName, token: number): Promise<AttemptOutcome> {
    const {width, height} = this.pixelSize()
    const canvas = createStageCanvas(this.options.root.ownerDocument)
    this.container.replaceChildren(canvas)
    this.canvas = canvas
    if (!this.loadedBackends.includes(backend)) this.loadedBackends.push(backend)
    const load = this.options.loadRenderer ?? loadDefaultRenderer
    try {
      const renderer = await load(backend, {
        canvas,
        width,
        height,
        qualityLevel: this.governor.qualityLevel,
        onContextLost: () => this.handleContextLost(backend, token)
      })
      if (!this.canContinue(token)) {
        this.disposeLateRenderer(renderer, canvas, token)
        return 'stale'
      }
      this.renderer = renderer
      this.currentBackend = backend
      this.bytes = this.ledger.ownerBytes(this.ownerId)
      this.lastFailure = undefined
      this.notifyBackend(backend)
      return 'ok'
    } catch (error) {
      if (this.canvas === canvas) this.releaseCanvas(canvas)
      this.releaseAttempt(token)
      if (!this.canContinue(token)) return 'stale'
      this.lastFailure = errorMessage(error)
      this.recordFallback(backend, 'init_failed')
      return 'failed'
    }
  }

  private async activate(token: number, chain: DrawingBackendName[], startIndex: number): Promise<void> {
    for (let index = startIndex; index < chain.length; index++) {
      if (!this.canContinue(token)) return
      const backend = chain[index]
      if (!this.gpuReady(backend)) {
        this.recordFallback(backend, 'no_gpu')
        continue
      }
      let reserved: boolean
      if (this.ledger.hosted) reserved = await this.reserveActivationHosted(backend, token)
      else reserved = this.reserveActivationLocal(backend, token)
      if (!this.canContinue(token)) return
      if (!reserved) {
        this.recordFallback(backend, 'memory_budget')
        break
      }
      const outcome = await this.loadBackend(backend, token)
      if (outcome === 'stale' || outcome === 'ok') return
    }
    if (this.canContinue(token)) this.fallbackToDom('drawing_unavailable')
  }

  private fitBudget(backend: DrawingBackendName): boolean {
    let level = this.governor.qualityLevel
    while (level < 3) {
      this.governor.degrade()
      level = this.governor.qualityLevel
      if (this.ledger.reserve(this.ownerId, this.estimate(backend, level))) return true
    }
    return false
  }

  private handleContextLost(backend: DrawingBackendName, token: number): void {
    if (this.disposed || token !== this.token) return
    this.lastFailure = 'context_lost'
    this.recordFallback(backend, 'context_lost')
    this.disposeRenderer()
    this.currentBackend = undefined
    const chain = fallbackChain(backend)
    const nextIndex = chain.indexOf(backend) + 1
    if (nextIndex >= chain.length) {
      this.fallbackToDom('context_lost')
      return
    }
    const nextToken = ++this.token
    void this.activate(nextToken, chain, nextIndex).catch(() => {
      if (nextToken === this.token) this.fallbackToDom('context_lost')
    })
  }

  private recordFallback(backend: string, reason: string): void {
    this.fallbacks++
    this.lastFailure = `${backend}:${reason}`
    this.notifyBackend(backend as DrawingBackendName, reason)
  }

  private fallbackToDom(reason: string): void {
    if (this.disposed || this.fallbackSent) return
    this.disposeRenderer()
    this.fallbackSent = true
    this.currentBackend = undefined
    this.lastFailure = reason
    this.container.style.display = 'none'
    try {
      this.options.onFallback(reason)
    } catch {
      // Stage DOM fallback is guarded by the caller.
    }
  }

  private disposeRenderer(): void {
    this.hostResizeGeneration++
    this.hostResizeActive = false
    this.hostQualitySerial++
    const renderer = this.renderer
    this.renderer = undefined
    if (renderer) {
      try {
        renderer.dispose()
      } catch {
        // A lost context can reject cleanup calls.
      }
    }
    if (this.reservedToken !== undefined) {
      this.reservedToken = undefined
      this.ledger.release(this.ownerId)
    }
    this.bytes = 0
    this.releaseCanvas()
  }

  private releaseCanvas(expected?: HTMLCanvasElement): void {
    if (expected && this.canvas !== expected) return
    this.canvas = undefined
    if (this.container.childNodes.length) this.container.replaceChildren()
  }

  private ensureSize(renderer: DrawingRenderer): boolean {
    if (!this.canvas) return true
    const {width, height} = this.pixelSize()
    if (this.canvas.width === width && this.canvas.height === height) return true
    const bytes = this.estimate(renderer.backend)
    if (this.ledger.hosted) {
      if (this.hostResizeActive) return false
      this.hostResizeActive = true
      const generation = ++this.hostResizeGeneration
      const token = this.token
      void this.updateHostedSize(renderer, bytes, width, height, token, generation)
      return false
    }
    if (!this.ledger.update(this.ownerId, bytes)) {
      this.degrade()
      return true
    }
    this.bytes = this.ledger.ownerBytes(this.ownerId)
    renderer.resize({width, height, qualityLevel: this.governor.qualityLevel})
    return true
  }

  private async updateHostedSize(renderer: DrawingRenderer, bytes: number, width: number, height: number, token: number, generation: number): Promise<void> {
    try {
      const ok = await this.ledger.updateHosted(this.ownerId, bytes)
      if (generation !== this.hostResizeGeneration) return
      this.hostResizeActive = false
      if (!this.canContinue(token) || this.renderer !== renderer || !this.canvas) {
        if (ok && this.reservedToken === token) this.releaseAttempt(token)
        return
      }
      if (!ok) {
        this.degrade()
        return
      }
      this.bytes = this.ledger.ownerBytes(this.ownerId)
      renderer.resize({width, height, qualityLevel: this.governor.qualityLevel})
    } catch {
      if (generation !== this.hostResizeGeneration) return
      this.hostResizeActive = false
      if (this.canContinue(token) && this.renderer === renderer) this.degrade()
    }
  }

  private canRenderWith(renderer: DrawingRenderer): boolean {
    if (this.disposed || this.suspended || this.fallbackSent) return false
    if (this.renderer !== renderer || !this.canvas) return false
    return true
  }

  private buildDrawingFrame(frame: Parameters<DrawingStageSession['render']>[0], canvas: HTMLCanvasElement): DrawingFrame {
    const measured = this.measure()
    return {
      ...frame,
      width: canvas.width,
      height: canvas.height,
      cssWidth: measured.width,
      cssHeight: measured.height,
      qualityLevel: this.governor.qualityLevel,
      states: this.states,
      paths: this.options.paths
    }
  }

  private recordRender(elapsed: number): void {
    this.frames++
    this.renderMs += elapsed
    if (elapsed > this.peakRenderMs) this.peakRenderMs = elapsed
    const before = this.governor.qualityLevel
    this.governor.record(elapsed, this.bytes, this.now())
    if (this.governor.qualityLevel !== before) this.applyQuality()
  }

  render(frame: Omit<DrawingFrame, 'width' | 'height' | 'cssWidth' | 'cssHeight' | 'qualityLevel' | 'states' | 'paths'>): void {
    if (this.disposed || this.suspended || this.fallbackSent) return
    const renderer = this.renderer
    if (!renderer || !this.canvas) return
    const started = this.now()
    try {
      if (!this.ensureSize(renderer)) return
      if (!this.canRenderWith(renderer)) return
      const canvas = this.canvas
      if (!canvas) return
      const drawingFrame = this.buildDrawingFrame(frame, canvas)
      renderer.render(drawingFrame, displayDrawingLayers(this.drawing, drawingFrame))
    } catch (error) {
      this.lastFailure = errorMessage(error)
      this.handleRendererFailure()
      return
    }
    this.recordRender(Math.max(0, this.now() - started))
  }

  private handleRendererFailure(): void {
    this.recordFallback(this.currentBackend ?? 'renderer', 'render_failed')
    const chain = fallbackChain(this.currentBackend ?? this.drawing.backend)
    const current = this.currentBackend
    const nextIndex = current ? chain.indexOf(current) + 1 : 0
    this.disposeRenderer()
    this.currentBackend = undefined
    if (nextIndex >= chain.length) {
      this.fallbackToDom('render_failed')
      return
    }
    const token = ++this.token
    void this.activate(token, chain, nextIndex).catch(() => {
      if (token === this.token) this.fallbackToDom('render_failed')
    })
  }

  private applyQuality(): void {
    if (this.ledger.hosted) {
      void this.applyQualityHosted(this.token)
      return
    }
    const renderer = this.renderer
    if (this.governor.qualityLevel >= 4 || !renderer || !this.canvas) {
      this.fallbackToDom('frame_budget')
      return
    }
    const backend = renderer.backend
    if (!this.reserveBackend(backend, this.token)) {
      this.fallbackToDom('memory_budget')
      return
    }
    const level = this.governor.qualityLevel
    if (level >= 4) {
      this.fallbackToDom('frame_budget')
      return
    }
    this.bytes = this.ledger.ownerBytes(this.ownerId)
    const {width, height} = this.pixelSize()
    renderer.resize({width, height, qualityLevel: level})
  }

  private async applyQualityHosted(token: number): Promise<void> {
    const renderer = this.renderer
    if (!this.canContinue(token) || this.governor.qualityLevel >= 4 || !renderer || !this.canvas) {
      if (this.canContinue(token)) this.fallbackToDom('frame_budget')
      return
    }
    const serial = ++this.hostQualitySerial
    const ok = await this.reserveBackendHosted(renderer.backend, token)
    if (serial !== this.hostQualitySerial) return
    if (!this.canContinue(token) || this.renderer !== renderer) {
      if (ok && this.reservedToken === token) this.releaseAttempt(token)
      return
    }
    if (!ok) {
      this.fallbackToDom('memory_budget')
      return
    }
    const level = this.governor.qualityLevel
    if (level >= 4) {
      this.fallbackToDom('frame_budget')
      return
    }
    this.bytes = this.ledger.ownerBytes(this.ownerId)
    const {width, height} = this.pixelSize()
    renderer.resize({width, height, qualityLevel: level})
  }

  private degrade(): void {
    this.governor.degrade()
    this.applyQuality()
  }

  private suspendInternal(automatic: boolean): void {
    if (this.disposed) return
    if (!automatic) this.autoSuspended = false
    if (this.suspended) return
    this.suspended = true
    this.starting = false
    this.token++
    this.disposeRenderer()
    this.container.style.display = 'none'
  }

  suspend(): void {
    this.suspendInternal(false)
  }

  resume(): void {
    if (this.disposed || !this.suspended) return
    this.suspended = false
    this.autoSuspended = false
    this.fallbackSent = false
    this.container.style.display = ''
    void this.start()
  }

  destroy(): void {
    if (this.disposed) return
    this.disposed = true
    this.autoSuspended = false
    this.starting = false
    this.token++
    this.lifecycleUnsubscribe?.()
    this.lifecycleUnsubscribe = undefined
    this.disposeRenderer()
    this.container.parentNode?.removeChild(this.container)
  }

  stats(): DrawingStageStats {
    return Object.freeze({
      requestedBackend: this.drawing.backend,
      ...(this.currentBackend ? {activeBackend: this.currentBackend} : {}),
      ...(this.lastFailure ? {fallbackReason: this.lastFailure} : {}),
      quality: this.governor.stats(),
      frames: this.frames,
      renderMs: this.renderMs,
      peakRenderMs: this.peakRenderMs,
      bytes: this.bytes,
      loadedBackends: Object.freeze([...this.loadedBackends]),
      fallbacks: this.fallbacks,
      suspended: this.suspended,
      disposed: this.disposed,
      ledger: this.ledger.stats()
    })
  }
}
