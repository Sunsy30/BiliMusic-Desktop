/* eslint-disable sonarjs/cognitive-complexity, sonarjs/no-nested-conditional -- The DOM wiring isolates bounded stage effects, style ownership and cleanup in one adapter module. */
import {useMemo, useSyncExternalStore} from 'react'
import type {CompiledEffect, CompiledPath, CompiledTrack} from '../visual/compiler'
import {composeVisualCssGroup, reducedMotionKeepsProperty, visualPropertyGroup, type VisualElementLike, type VisualSchedulerScope, type VisualTargetAdapter, type VisualTargetBinding} from '../visual/motion'
import {compiledPathCss, getSharedVisualScheduler, sampleCompiledPath, sampleCompiledTrack, type VisualFrameScheduler} from '../visual/sampler'
import type {VisualRenderMode} from '../visual/executor'
import {createVisualPresenter, getVisualSelection, subscribeVisualSelection, type VisualComposition, type VisualPresenter, type VisualRoleMount, type VisualSelectionSnapshot} from '../visual'
import type {VisualEffectiveEntry, VisualExtension} from '../visual/rules'
import {audioInputValues, getSharedAudioFeatures, type AudioFeatureConsumer, type AudioFeatureHub, type AudioFeatureSnapshot} from '../visual/audio'
import {createDrawingTargetAdapter, drawingTargets as drawingLayerTargets, DrawingStageSession, type DrawingBudgetLedger, type DrawingRendererFactory, type DrawingStageStats} from '../visual/drawing'
import {createLyricStageModel, layoutClustersOnPath, sampleLyricBlockProgress, stageDriverProgress, type LyricStageCluster, type LyricStageFrame, type LyricStageLayoutMode, type LyricStageLine, type LyricStageModel} from './lyricStage'

export type LyricStageEffectSlot = {
  readonly target: string
  readonly reference: string
  readonly primary: boolean
}

export type LyricStageResolution = {
  readonly snapshot: VisualSelectionSnapshot
  readonly revision: number
  readonly effects: readonly LyricStageEffectSlot[]
  readonly primary?: LyricStageEffectSlot
  readonly layout: LyricStageLayoutMode
  readonly reducedMotion: boolean
  readonly pathAvailable: boolean
  readonly errors: readonly string[]
}

export function appendLyricPathLayer(document: Document, root: HTMLElement, compiled: CompiledEffect): void {
  if (!compiled.paths.size) return
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('class', 'lyric-stage-paths')
  svg.setAttribute('viewBox', '0 0 100 100')
  svg.setAttribute('preserveAspectRatio', 'none')
  svg.setAttribute('aria-hidden', 'true')
  for (const [id, path] of compiled.paths) {
    const line = document.createElementNS(svg.namespaceURI, 'path')
    line.setAttribute('class', 'lyric-stage-path-line')
    line.setAttribute('d', compiledPathCss(path))
    line.setAttribute('vector-effect', 'non-scaling-stroke')
    line.setAttribute('data-stage-path', id)
    svg.appendChild(line)
  }
  root.appendChild(svg)
}

export function lyricStageState(active: boolean, reducedMotion: boolean): 'active' | 'reduced' | undefined {
  if (!active) return undefined
  return reducedMotion ? 'reduced' : 'active'
}

export function lyricStageTypography(line: LyricStageLine | undefined, active: boolean, layout: string) {
  if (!line) return undefined
  if (layout === 'path' && !active && line.typography === 'path') return 'horizontal'
  return line.typography
}

export type LyricStageControllerStats = {
  readonly frames: number
  readonly lastPaintMs: number
  readonly peakPaintMs: number
  readonly paintP95Ms: number
  readonly activeLeases: number
  readonly waapiAnimations: number
  readonly waapiFallbacks: number
  readonly scheduler: ReturnType<VisualFrameScheduler['getStats']>
  readonly drawing: readonly DrawingStageStats[]
  readonly audio: ReturnType<AudioFeatureHub['stats']>
  readonly errors: readonly string[]
}

const PRIMARY_TARGETS: Readonly<Record<string, {readonly layout: LyricStageLayoutMode; readonly priority: number}>> = Object.freeze({
  'region:lyrics.vertical': {layout: 'vertical', priority: 0},
  'region:lyrics.columns': {layout: 'vertical', priority: 0},
  'region:lyrics.path': {layout: 'path', priority: 0},
  'region:lyrics.curve': {layout: 'path', priority: 0},
  'region:lyrics.bilingual': {layout: 'horizontal', priority: 1},
  'region:player.lyrics': {layout: 'horizontal', priority: 1}
})

const TEXT_PREFIXES = ['text.line', 'text.word', 'text.translation']

function isTextTarget(target: string): boolean {
  return TEXT_PREFIXES.includes(target)
}

function documentHasTextTracks(document: Readonly<Record<string, unknown>> | undefined): boolean {
  const tracks = document?.['tracks']
  if (!Array.isArray(tracks)) return false
  return tracks.some(track => {
    if (!track || typeof track !== 'object') return false
    const target = (track as {readonly target?: unknown}).target
    return typeof target === 'string' && isTextTarget(target)
  })
}

function documentHasPaths(document: Readonly<Record<string, unknown>> | undefined): boolean {
  const paths = document?.['paths']
  return Array.isArray(paths) && paths.length > 0
}

function targetStage(target: string): {readonly layout: LyricStageLayoutMode; readonly priority: number} | undefined {
  return PRIMARY_TARGETS[target]
}

function isStageEntry(entry: VisualEffectiveEntry): boolean {
  return entry.target === 'region:player.lyrics' || entry.target.startsWith('region:lyrics.')
}

/** Resolve selected visual effects for the lyric stage from the R27 read-only snapshot without compiling or bypassing R28 presentation. */
export function resolveLyricStage(snapshot: VisualSelectionSnapshot): LyricStageResolution {
  if (snapshot.reducedMotion) {
    return Object.freeze({
      snapshot,
      revision: snapshot.revision,
      effects: Object.freeze([]),
      layout: 'horizontal',
      reducedMotion: true,
      pathAvailable: false,
      errors: Object.freeze([])
    })
  }
  const slots: (LyricStageEffectSlot & {readonly layout: LyricStageLayoutMode; readonly priority: number})[] = []
  for (const entry of snapshot.entries) {
    if (entry.kind !== 'plugin' || entry.category !== 'effects' || !entry.document) continue
    if (!isStageEntry(entry)) continue
    const stage = targetStage(entry.target)
    const target = entry.target
    slots.push({
      target,
      reference: entry.reference ?? `${entry.plugin ?? 'unknown'}/${entry.category}/${entry.id ?? 'effect'}`,
      primary: false,
      layout: stage?.layout ?? 'horizontal',
      priority: stage?.priority ?? 1
    })
  }
  const entryByTarget = new Map(snapshot.entries.filter(entry => entry.kind === 'plugin' && entry.category === 'effects').map(entry => [entry.target, entry]))
  const textCandidates = slots.filter(slot => Boolean(targetStage(slot.target)) && documentHasTextTracks(entryByTarget.get(slot.target)?.document))
  textCandidates.sort((left, right) => left.priority - right.priority || (left.target < right.target ? -1 : left.target > right.target ? 1 : 0))
  let primary: LyricStageEffectSlot | undefined
  if (textCandidates.length) {
    const chosen = textCandidates[0]
    primary = {...chosen, primary: true}
  }
  let layout: LyricStageLayoutMode = primary ? textCandidates[0].layout : 'horizontal'
  if (!primary) {
    const stageSlots = slots.filter(slot => Boolean(targetStage(slot.target)))
    stageSlots.sort((left, right) => left.priority - right.priority || (left.target < right.target ? -1 : 1))
    if (stageSlots.length) layout = stageSlots[0].layout
  }
  const primaryDocument = primary ? entryByTarget.get(primary.target)?.document : undefined
  const pathAvailable = Boolean(primary && documentHasPaths(primaryDocument))
  if (layout === 'path' && !pathAvailable) layout = 'horizontal'
  const effects: LyricStageEffectSlot[] = slots.map(slot => {
    const item: LyricStageEffectSlot = {target: slot.target, reference: slot.reference, primary: Boolean(primary && slot.target === primary.target && slot.reference === primary.reference)}
    return Object.freeze(item)
  })
  return Object.freeze({
    snapshot,
    revision: snapshot.revision,
    effects: Object.freeze(effects),
    ...(primary ? {primary} : {}),
    layout,
    reducedMotion: snapshot.reducedMotion,
    pathAvailable,
    errors: Object.freeze([])
  })
}

function subscribeStage(onChange: () => void) {
  return subscribeVisualSelection(() => onChange())
}

function snapshotStage() {
  return getVisualSelection()
}

/** Subscribe the lyric stage to R27 selection commits and invalidation without a per-frame store read. */
export function useLyricStageSelection(): LyricStageResolution {
  const snapshot = useSyncExternalStore(subscribeStage, snapshotStage, snapshotStage)
  return useMemo(() => resolveLyricStage(snapshot), [snapshot])
}

type OriginalStyle = {value: string; priority: string}

class StyleTracker {
  private readonly original = new WeakMap<Element, Map<string, OriginalStyle>>()
  private readonly elements = new Set<Element>()

  set(element: Element, property: string, value: string): void {
    const style = styleOf(element)
    if (!style) return
    const current = typeof style.getPropertyValue === 'function' ? style.getPropertyValue(property) : ''
    if (current === value) return
    let recorded = this.original.get(element)
    if (!recorded) {
      recorded = new Map()
      this.original.set(element, recorded)
    }
    if (!recorded.has(property)) {
      recorded.set(property, {
        value: current,
        priority: typeof style.getPropertyPriority === 'function' ? style.getPropertyPriority(property) : ''
      })
    }
    this.elements.add(element)
    style.setProperty(property, value)
  }

  restoreProperty(element: Element, property: string): void {
    const recorded = this.original.get(element)
    const original = recorded?.get(property)
    if (!original) return
    const style = styleOf(element)
    if (style) {
      if (original.value || original.priority) style.setProperty(property, original.value, original.priority)
      else style.removeProperty(property)
    }
    recorded?.delete(property)
    if (recorded && recorded.size === 0) {
      this.original.delete(element)
      this.elements.delete(element)
    }
  }

  restoreElement(element: Element): void {
    const recorded = this.original.get(element)
    if (!recorded) return
    for (const property of [...recorded.keys()]) this.restoreProperty(element, property)
    this.elements.delete(element)
  }

  restoreAll(): void {
    for (const element of [...this.elements]) this.restoreElement(element)
    this.elements.clear()
  }
}

type StyleLike = {
  getPropertyValue?(name: string): string
  getPropertyPriority?(name: string): string
  setProperty(name: string, value: string, priority?: string): void
  removeProperty(name: string): string
}

function styleOf(element: Element): StyleLike | undefined {
  return (element as unknown as {style?: StyleLike})['style']
}

function toElementLike(element: Element): VisualElementLike {
  return element as unknown as VisualElementLike
}

function bindingFor(element: Element, tracks: readonly CompiledTrack[], tracker?: StyleTracker): VisualTargetBinding {
  const needsAdapter = tracks.some(track => visualPropertyGroup(track.property).startsWith('semantic:'))
  if (!needsAdapter) return toElementLike(element)
  const propertyFor = (group: string) => (group.startsWith('semantic:') ? `--stage-${group.slice('semantic:'.length)}` : group)
  const adapter: VisualTargetAdapter = {
    element: toElementLike(element),
    write(_property, value, detail) {
      const property = propertyFor(detail.group)
      const next = detail.cssValue === undefined ? String(value) : detail.cssValue
      if (tracker) tracker.set(element, property, next)
      else styleOf(element)?.setProperty(property, next)
    },
    restore(group) {
      const property = propertyFor(group)
      if (tracker) tracker.restoreProperty(element, property)
      else styleOf(element)?.removeProperty(property)
    }
  }
  return adapter
}

function tracksForTarget(compiled: CompiledEffect, target: string): readonly CompiledTrack[] {
  return compiled.tracks.filter(track => track.target === target)
}

function uniqueTargets(compiled: CompiledEffect): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const track of compiled.tracks) {
    if (seen.has(track.target) || isTextTarget(track.target)) continue
    seen.add(track.target)
    result.push(track.target)
  }
  return result
}

type PathMarker = {
  readonly outer: HTMLElement
  readonly path: CompiledPath
}

type EffectExecution = {
  readonly slot: LyricStageEffectSlot
  readonly mount: VisualRoleMount
  readonly compiled: CompiledEffect
  readonly markers: PathMarker[]
  domReady: boolean
  bridge?: DrawingStageSession
}

type AudioNeeds = {
  readonly needed: boolean
  readonly bands: boolean
  readonly energy: boolean
  readonly peak: boolean
}

type StageDrawingOptions = {
  readonly width?: number
  readonly height?: number
  readonly dpr?: number
  readonly ledger?: DrawingBudgetLedger
  readonly probeGpu?: () => boolean
  readonly loadRenderer?: DrawingRendererFactory
  readonly memoryBudgetBytes?: number
  readonly frameBudgetMs?: number
  readonly qualityWindowMs?: number
  readonly now?: () => number
}

export type LyricStageControllerOptions = {
  readonly root: HTMLElement
  readonly selection: LyricStageResolution
  readonly model: LyricStageModel
  readonly composition?: VisualComposition
  readonly extensionResolver?: (pluginId: string, digest?: string) => VisualExtension | undefined
  readonly reducedMotion?: boolean
  readonly scheduler?: VisualFrameScheduler
  readonly scope?: VisualSchedulerScope
  readonly mode?: VisualRenderMode
  readonly now?: () => number
  readonly decorationRoot?: HTMLElement | null
  readonly audioHub?: AudioFeatureHub
  readonly drawing?: StageDrawingOptions
  readonly onError?: (error: unknown) => void
  readonly onFrame?: (frame: LyricStageFrame, sampleMs: number) => void
}

function effectAudioNeeds(compiled: CompiledEffect): AudioNeeds {
  let bands = compiled.drawing?.hasBars === true
  let energy = false
  let peak = false
  if (compiled.driver === 'audio.bands') bands = true
  else if (compiled.driver === 'audio.energy') energy = true
  else if (compiled.driver === 'audio.peak') peak = true
  for (const node of compiled.nodes) {
    if (node.op !== 'input') continue
    if (node.name === 'audio.bands') bands = true
    else if (node.name === 'audio.energy') energy = true
    else if (node.name === 'audio.peak') peak = true
  }
  return {needed: bands || energy || peak, bands, energy, peak}
}

function percentile(samples: readonly number[], ratio: number): number {
  if (!samples.length) return 0
  const sorted = [...samples].sort((left, right) => left - right)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))]
}

export class LyricStageController {
  private readonly root: HTMLElement
  private readonly selection: LyricStageResolution
  private readonly model: LyricStageModel
  private readonly presenter: VisualPresenter
  private readonly reducedMotion: boolean
  private readonly scheduler: VisualFrameScheduler
  private readonly mode: VisualRenderMode
  private readonly now: () => number
  private readonly tracker = new StyleTracker()
  private readonly executions: EffectExecution[] = []
  private primaryCompiled?: CompiledEffect
  private primaryWordTracks: readonly CompiledTrack[] = []
  private primaryPath?: CompiledPath
  private primaryHasLine = false
  private primaryHasTranslation = false
  private readonly onError?: (error: unknown) => void
  private readonly onFrame?: (frame: LyricStageFrame, sampleMs: number) => void
  private decorationRoot: HTMLElement | undefined
  private ownsDecorationRoot = false
  private unsubscribe: (() => void) | undefined
  private primaryExecution: EffectExecution | undefined
  private lastActiveIndex = -1
  private lastLineElement: HTMLElement | undefined
  private wordElements: HTMLElement[] = []
  private pathClustersKey = ''
  private readonly activeLineElements = new Set<Element>()
  private destroyed = false
  private started = false
  private frames = 0
  private lastPaintMs = 0
  private peakPaintMs = 0
  private readonly paintSamples: number[] = []
  private readonly errors: string[] = []
  private available = false
  private readonly audioHub: AudioFeatureHub
  private audioConsumer?: AudioFeatureConsumer
  private audioNeeds: AudioNeeds = {needed: false, bands: false, energy: false, peak: false}
  private readonly drawingOptions: StageDrawingOptions
  private readonly visibilityDocument: Document
  private readonly visibilityWindow: (Window & typeof globalThis) | null | undefined
  private readonly onVisibilityChange: () => void
  private readonly onTrayHide: () => void
  private readonly onTrayWake: () => void
  private trayHidden = false
  private hidden = false
  private painting = false
  private repaintAfterFallback = false
  private paintSerial = 0
  private lastFrame?: LyricStageFrame

  constructor(options: LyricStageControllerOptions) {
    this.root = options.root
    this.selection = options.selection
    this.model = options.model
    this.reducedMotion = options.reducedMotion ?? options.selection.reducedMotion
    this.scheduler = options.scheduler ?? getSharedVisualScheduler(options.scope)
    this.mode = options.mode ?? 'auto'
    this.now = options.now ?? (() => this.scheduler.now())
    this.onError = options.onError
    this.onFrame = options.onFrame
    this.audioHub = options.audioHub ?? getSharedAudioFeatures()
    this.drawingOptions = options.drawing ?? {}
    this.visibilityDocument = this.root.ownerDocument
    this.visibilityWindow = this.visibilityDocument?.defaultView ?? (typeof window !== 'undefined' ? window : undefined)
    this.hidden = this.visibilityDocument?.visibilityState === 'hidden'
    this.onVisibilityChange = () => {
      const docHidden = this.visibilityDocument?.visibilityState === 'hidden'
      if (!docHidden) this.trayHidden = false
      this.setHidden(docHidden || this.trayHidden)
    }
    this.onTrayHide = () => {
      this.trayHidden = true
      this.setHidden(true)
    }
    this.onTrayWake = () => {
      this.trayHidden = false
      this.setHidden(this.visibilityDocument?.visibilityState === 'hidden')
    }
    this.visibilityDocument?.addEventListener?.('visibilitychange', this.onVisibilityChange)
    this.visibilityWindow?.addEventListener?.('bm-main-tray', this.onTrayHide)
    this.visibilityWindow?.addEventListener?.('pagehide', this.onTrayHide)
    this.visibilityWindow?.addEventListener?.('bm-main-recall', this.onTrayWake)
    this.visibilityWindow?.addEventListener?.('pageshow', this.onTrayWake)
    this.presenter = createVisualPresenter({
      snapshot: options.selection.snapshot,
      ...(options.composition ? {composition: options.composition} : {}),
      ...(options.extensionResolver ? {extensionResolver: options.extensionResolver} : {}),
      ...(options.scope ? {scope: options.scope} : {}),
      ...(options.scheduler ? {scheduler: options.scheduler} : {}),
      mode: this.mode,
      reducedMotion: this.reducedMotion,
      onError: failure => {
        this.recordError(new Error(`${failure.phase}:${failure.code}: ${failure.message}`))
      }
    })
    this.setupExecutions(options)
  }

  get isAvailable(): boolean {
    return this.available
  }

  private recordError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    if (this.errors.length < 16) this.errors.push(message)
    try {
      this.onError?.(error)
    } catch {
      // Diagnostics must never break the render loop.
    }
  }

  private ensureDecorationRoot(provided?: HTMLElement | null): HTMLElement | undefined {
    if (this.reducedMotion) return undefined
    if (provided) {
      this.decorationRoot = provided
      this.ownsDecorationRoot = false
      return provided
    }
    const existing = this.root.querySelector<HTMLElement>('.lyric-stage-decoration')
    if (existing) {
      this.decorationRoot = existing
      this.ownsDecorationRoot = false
      return existing
    }
    const created = this.root.ownerDocument.createElement('div')
    created.className = 'lyric-stage-decoration'
    created.setAttribute('aria-hidden', 'true')
    // A custom layout can mount just the lyric scroller. Keep the scene
    // fixed to its viewport when the highlighted line follows playback.
    const viewport = this.root.classList.contains('lyrics-scroll') && this.root.parentElement?.dataset.region === 'player.lyrics' ? this.root.parentElement : this.root
    viewport.appendChild(created)
    this.decorationRoot = created
    this.ownsDecorationRoot = true
    return created
  }

  private createTargetElement(document: Document, target: string): HTMLElement {
    const element = document.createElement('div')
    let className = 'lyric-stage-deco'
    if (target === 'background') className += ' lyric-stage-background'
    else if (target === 'scene') className += ' lyric-stage-scene'
    else if (target.startsWith('self.')) className += ' lyric-stage-particle'
    else if (target === 'progress' || target === 'indicator') className += ' lyric-stage-meter'
    else if (target === 'visualizer') className += ' lyric-stage-visualizer'
    else if (target === 'widget' || target === 'control') className += ' lyric-stage-widget'
    element.className = className
    element.setAttribute('data-stage-target', target)
    return element
  }

  private setupDomExecution(execution: EffectExecution): void {
    if (execution.domReady) return
    execution.domReady = true
    const document = this.root.ownerDocument
    const decorationRoot = this.decorationRoot
    if (!decorationRoot) return
    const {compiled} = execution
    appendLyricPathLayer(document, decorationRoot, compiled)
    const targets: Record<string, VisualTargetBinding> = {}
    for (const target of uniqueTargets(compiled)) {
      const tracks = tracksForTarget(compiled, target)
      if (target.startsWith('path.')) {
        const id = target.slice('path.'.length)
        const path = compiled.paths.get(id)
        if (!path) continue
        const outer = document.createElement('div')
        outer.className = 'lyric-stage-path-marker'
        outer.setAttribute('data-stage-path', id)
        const body = document.createElement('div')
        body.className = 'lyric-stage-path-marker-body'
        body.setAttribute('data-stage-target', target)
        outer.appendChild(body)
        decorationRoot.appendChild(outer)
        const marker: PathMarker = {outer, path}
        execution.markers.push(marker)
        targets[target] = bindingFor(body, tracks, this.tracker)
        continue
      }
      const element = this.createTargetElement(document, target)
      decorationRoot.appendChild(element)
      targets[target] = bindingFor(element, tracks, this.tracker)
    }
    if (Object.keys(targets).length) execution.mount.setTargets(targets)
  }

  private onDrawingFallback(execution: EffectExecution, reason: string): void {
    if (this.destroyed) return
    this.setupDomExecution(execution)
    if (this.errors.length < 16) this.errors.push(`drawing:${reason}`)
    if (this.started && !this.hidden) {
      if (this.painting) this.repaintAfterFallback = true
      else this.paint()
    }
  }

  private setupExecutions(options: LyricStageControllerOptions): void {
    const decorationRoot = this.ensureDecorationRoot(options.decorationRoot)
    let audioNeeds: AudioNeeds = {needed: false, bands: false, energy: false, peak: false}
    for (const slot of this.selection.effects) {
      const isPrimary = slot.primary
      if (!isPrimary && this.reducedMotion) continue
      const mount = this.presenter.mount({target: slot.target})
      const compiled = mount.compiled?.kind === 'effect' ? mount.compiled : undefined
      if (!compiled) continue
      const execution: EffectExecution = {slot, mount, compiled, markers: [], domReady: false}
      const needs = effectAudioNeeds(compiled)
      audioNeeds = {
        needed: audioNeeds.needed || needs.needed,
        bands: audioNeeds.bands || needs.bands,
        energy: audioNeeds.energy || needs.energy,
        peak: audioNeeds.peak || needs.peak
      }
      if (compiled.drawing && decorationRoot) {
        const drawing = this.drawingOptions
        const bridge = new DrawingStageSession({
          root: decorationRoot,
          drawing: compiled.drawing,
          paths: compiled.paths,
          device: this.selection.snapshot.device,
          platform: this.selection.snapshot.platform,
          ...(options.scope ? {scope: options.scope} : {}),
          ...(drawing.width === undefined ? {} : {width: drawing.width}),
          ...(drawing.height === undefined ? {} : {height: drawing.height}),
          ...(drawing.dpr === undefined ? {} : {dpr: drawing.dpr}),
          ...(drawing.ledger === undefined ? {} : {ledger: drawing.ledger}),
          ...(drawing.probeGpu === undefined ? {} : {probeGpu: drawing.probeGpu}),
          ...(drawing.loadRenderer === undefined ? {} : {loadRenderer: drawing.loadRenderer}),
          ...(drawing.memoryBudgetBytes === undefined ? {} : {memoryBudgetBytes: drawing.memoryBudgetBytes}),
          ...(drawing.frameBudgetMs === undefined ? {} : {frameBudgetMs: drawing.frameBudgetMs}),
          ...(drawing.qualityWindowMs === undefined ? {} : {qualityWindowMs: drawing.qualityWindowMs}),
          ...(drawing.now === undefined ? {} : {now: drawing.now}),
          onFallback: reason => this.onDrawingFallback(execution, reason),
          onBackend: (backend, reason) => {
            if (!reason && !this.destroyed && !this.hidden) this.paint()
            if (reason && this.errors.length < 16) this.errors.push(`drawing:${backend}:${reason}`)
          }
        })
        execution.bridge = bridge
        const targets: Record<string, VisualTargetBinding> = {}
        const targetNames = new Set<string>([...drawingLayerTargets(compiled.drawing), ...uniqueTargets(compiled)])
        for (const target of targetNames) {
          if (isTextTarget(target)) continue
          targets[target] = createDrawingTargetAdapter(target, bridge.targetStates)
        }
        if (Object.keys(targets).length) mount.setTargets(targets)
        void bridge.start().catch(() => this.onDrawingFallback(execution, 'start_failed'))
      } else {
        this.setupDomExecution(execution)
      }
      this.executions.push(execution)
      if (isPrimary) {
        this.primaryExecution = execution
        this.primaryCompiled = compiled
        this.primaryWordTracks = tracksForTarget(compiled, 'text.word')
        this.primaryPath = compiled.paths.values().next().value
        this.primaryHasLine = Boolean(tracksForTarget(compiled, 'text.line').length)
        this.primaryHasTranslation = Boolean(tracksForTarget(compiled, 'text.translation').length)
      }
    }
    this.audioNeeds = audioNeeds
    if (audioNeeds.needed) this.audioConsumer = this.audioHub.createConsumer()
    this.available = this.selection.primary ? Boolean(this.primaryExecution?.compiled) : this.executions.length > 0
  }

  private restoreActiveLine(): void {
    if (this.primaryExecution) {
      this.primaryExecution.mount.bindTarget('text.line', undefined)
      this.primaryExecution.mount.bindTarget('text.translation', undefined)
    }
    for (const element of [...this.activeLineElements]) this.tracker.restoreElement(element)
    this.activeLineElements.clear()
    this.wordElements = []
    this.pathClustersKey = ''
  }

  private activeLineClusters(line: LyricStageModel['lines'][number] | undefined): LyricStageCluster[] {
    if (!line) return []
    if (line.words?.length) return line.words.flatMap(word => word.clusters)
    return [...line.clusters]
  }

  private positionPathClusters(lineElement: HTMLElement, activeIndex: number): void {
    if (this.model.layout !== 'path' || !this.primaryPath) return
    const line = this.model.lines[activeIndex]
    if (!line || line.typography !== 'path' || lineElement.getAttribute('data-stage-typography') !== 'path') {
      this.pathClustersKey = ''
      return
    }
    const clusters = this.activeLineClusters(line)
    if (!clusters.length) return
    const elements = Array.from(lineElement.querySelectorAll<HTMLElement>('[data-stage-cluster]'))
    if (elements.length !== clusters.length) return
    const key = `${activeIndex}:${clusters.map(cluster => cluster.text).join('\u0001')}`
    if (this.pathClustersKey !== key) this.pathClustersKey = key
    const path = this.primaryPath
    const glyphs = layoutClustersOnPath(clusters, offset => sampleCompiledPath(path, offset))
    for (let index = 0; index < elements.length; index++) {
      const element = elements[index]
      const glyph = glyphs[index]
      this.activeLineElements.add(element)
      this.tracker.set(element, 'left', `${glyph.x}%`)
      this.tracker.set(element, 'top', `${glyph.y}%`)
      this.tracker.set(element, '--stage-cluster-angle', `${glyph.angle}deg`)
    }
  }

  private updateActiveLine(frame: LyricStageFrame): void {
    if (!this.primaryExecution) return
    const previous = this.lastLineElement
    // A seek can precede the virtual list commit. Don't cache a lookup miss
    // as a bound line, and don't keep nodes recycled into another window.
    const sameLine = frame.activeIndex === this.lastActiveIndex
    const bound = previous && this.root.contains(previous) && previous.dataset.stageLine === String(frame.activeIndex)
    if (!sameLine || (frame.activeIndex >= 0 && (!bound || (this.wordElements[0] && !previous.contains(this.wordElements[0]))))) {
      const next = frame.activeIndex >= 0 ? this.root.querySelector<HTMLElement>(`[data-stage-line="${frame.activeIndex}"]`) : null
      if (!previous && !next) return
      this.restoreActiveLine()
      this.lastActiveIndex = frame.activeIndex
      this.lastLineElement = next ?? undefined
      if (next) {
        if (this.primaryExecution && this.primaryCompiled && this.primaryHasLine) {
          const lineTracks = tracksForTarget(this.primaryCompiled, 'text.line')
          this.primaryExecution.mount.bindTarget('text.line', bindingFor(next, lineTracks, this.tracker))
        }
        if (this.primaryExecution && this.primaryCompiled && this.primaryHasTranslation) {
          const translation = next.parentElement?.querySelector<HTMLElement>('[data-stage-translation]') ?? next.querySelector<HTMLElement>('[data-stage-translation]')
          if (translation) {
            const translationTracks = tracksForTarget(this.primaryCompiled, 'text.translation')
            this.primaryExecution.mount.bindTarget('text.translation', bindingFor(translation, translationTracks, this.tracker))
          }
        }
        this.wordElements = Array.from(next.querySelectorAll<HTMLElement>('[data-stage-word]'))
        // A line-only LRC has a single synthetic word. A staggered effect
        // can use its existing grapheme spans without inventing word times.
        if (frame.wordTiming === 'line' && this.wordElements.length === 1 && this.primaryWordTracks.some(track => track.stagger !== 0) && !this.reducedMotion) {
          const clusters = Array.from(this.wordElements[0].querySelectorAll<HTMLElement>('[data-stage-cluster]'))
          if (clusters.length > 1 && clusters.length <= 48) {
            this.wordElements = clusters
            for (const cluster of clusters) {
              this.activeLineElements.add(cluster)
              this.tracker.set(cluster, 'display', 'inline-block')
            }
          }
        }
        this.positionPathClusters(next, frame.activeIndex)
      }
    }
  }

  private paintWords(frame: LyricStageFrame): void {
    if (!this.wordElements.length) return
    const hasTracks = this.primaryWordTracks.length > 0
    for (const [index, element] of this.wordElements.entries()) {
      const rawIndex = Number(element.dataset.stageWord ?? '0')
      const wordIndex = Number.isFinite(rawIndex) && rawIndex >= 0 ? Math.floor(rawIndex) : 0
      const progress = frame.wordTiming === 'line' ? frame.lineProgress : (frame.words[wordIndex]?.progress ?? frame.lineProgress)
      this.activeLineElements.add(element)
      this.tracker.set(element, '--word-progress', `${(progress * 100).toFixed(2)}%`)
      if (!hasTracks) continue
      const properties = new Map<string, number | string>()
      for (const track of this.primaryWordTracks) {
        if (this.reducedMotion && !reducedMotionKeepsProperty(track.property)) continue
        // Line-only units share a clock. The author's stagger spans the
        // full run regardless of text length. Timed words have their own clock.
        const phase = frame.wordTiming === 'line' && this.wordElements.length > 1 ? index / (this.wordElements.length - 1) : 0
        properties.set(track.property, sampleCompiledTrack(track, progress, phase))
      }
      if (!properties.size) continue
      const groups = new Map<string, Map<string, number | string>>()
      for (const [property, value] of properties) {
        const group = visualPropertyGroup(property)
        let map = groups.get(group)
        if (!map) {
          map = new Map()
          groups.set(group, map)
        }
        map.set(property, value)
      }
      for (const [group, map] of groups) {
        if (group.startsWith('semantic:')) {
          for (const [property, value] of map) this.tracker.set(element, `--stage-${property}`, String(value))
          continue
        }
        const css = composeVisualCssGroup(group as Parameters<typeof composeVisualCssGroup>[0], map)
        if (css !== undefined) this.tracker.set(element, group, css)
      }
    }
  }

  private updateMarkers(frame: LyricStageFrame): void {
    const angleProperty = '--stage-path-angle'
    for (const execution of this.executions) {
      if (!execution.markers.length) continue
      const progress = stageDriverProgress(execution.compiled.driver, frame)
      for (const marker of execution.markers) {
        const point = sampleCompiledPath(marker.path, progress)
        const style = styleOf(marker.outer)
        if (!style) continue
        style.setProperty('left', `${point.x.toFixed(3)}%`)
        style.setProperty('top', `${point.y.toFixed(3)}%`)
        style.setProperty(angleProperty, `${point.angle.toFixed(3)}deg`)
      }
    }
  }

  paint(timeMs?: number): LyricStageFrame {
    return this.paintWithClock(timeMs, this.now(), `paint:${++this.paintSerial}`)
  }

  private paintScheduled(frameMs: number): void {
    if (this.destroyed || this.hidden) return
    this.paintWithClock(undefined, frameMs, `frame:${frameMs}`)
  }

  private paintWithClock(timeMs: number | undefined, frameMs: number, frameKey: string): LyricStageFrame {
    if (this.hidden) return this.lastFrame ?? sampleLyricBlockProgress(this.model, timeMs)
    this.painting = true
    try {
      return this.paintFrame(timeMs, frameMs, frameKey)
    } finally {
      this.painting = false
      if (this.repaintAfterFallback && !this.destroyed && !this.hidden) {
        this.repaintAfterFallback = false
        this.paint()
      }
    }
  }

  private paintFrame(timeMs: number | undefined, frameMs: number, frameKey: string): LyricStageFrame {
    const started = this.now()
    let frame = sampleLyricBlockProgress(this.model, timeMs)
    let snapshot: AudioFeatureSnapshot | null = null
    if (this.audioNeeds.needed && this.audioConsumer) {
      snapshot = this.audioConsumer.sample(
        {
          visible: true,
          playing: frame.playing,
          positionMs: frame.positionMs,
          rate: frame.rate,
          needsBands: this.audioNeeds.bands,
          needsEnergy: this.audioNeeds.energy,
          needsPeak: this.audioNeeds.peak,
          allowAnalysis: true
        },
        frameMs,
        frameKey
      )
      const inputs = {...frame.inputs, ...audioInputValues(snapshot)}
      frame = {...frame, inputs}
    }
    this.lastFrame = frame
    this.updateActiveLine(frame)
    const renderDrawing = (execution: EffectExecution) => {
      const bridge = execution.bridge
      if (!bridge || execution.domReady || !bridge.isActive) return
      bridge.render({
        timeMs: frame.timeMs,
        positionMs: frame.positionMs,
        playing: frame.playing,
        progress: frame.songProgress,
        audio: snapshot
      })
    }
    if (this.primaryExecution && this.primaryCompiled) {
      const driver = this.primaryCompiled.driver
      const progress = driver === 'lyrics.line' || driver === 'lyrics.word' || driver === 'lyrics.translation' || driver === 'lyrics.clock' ? frame.lineProgress : stageDriverProgress(driver, frame)
      this.primaryExecution.mount.executor?.seek(progress, {inputs: frame.inputs})
      renderDrawing(this.primaryExecution)
      this.paintWords(frame)
    }
    for (const execution of this.executions) {
      if (execution === this.primaryExecution) continue
      const progress = stageDriverProgress(execution.compiled.driver, frame)
      execution.mount.executor?.seek(progress, {inputs: frame.inputs})
      renderDrawing(execution)
    }
    this.updateMarkers(frame)
    const elapsed = Math.max(0, this.now() - started)
    this.lastPaintMs = elapsed
    if (elapsed > this.peakPaintMs) this.peakPaintMs = elapsed
    this.paintSamples.push(elapsed)
    if (this.paintSamples.length > 240) this.paintSamples.shift()
    this.frames++
    try {
      this.onFrame?.(frame, elapsed)
    } catch (error) {
      this.recordError(error)
    }
    return frame
  }

  private subscribeLoop(): void {
    if (this.unsubscribe || this.hidden || !this.playing()) return
    this.unsubscribe = this.scheduler.subscribe(frameMs => this.paintScheduled(frameMs), {autoFrame: true})
  }

  start(): void {
    if (this.destroyed || this.started) return
    this.started = true
    if (this.hidden) return
    this.paint()
    this.subscribeLoop()
  }

  private playing(): boolean {
    const playback = this.model.timeline.playback
    return playback.status === 'playing' && playback.playing
  }

  setPlaying(playing: boolean): void {
    if (this.destroyed || !this.started || this.hidden) return
    if (playing && !this.unsubscribe) {
      this.paint()
      this.subscribeLoop()
    } else if (!playing && this.unsubscribe) {
      this.unsubscribe()
      this.unsubscribe = undefined
      this.paint()
    }
  }

  private setHidden(hidden: boolean): void {
    if (this.destroyed || hidden === this.hidden) return
    this.hidden = hidden
    if (hidden) {
      this.unsubscribe?.()
      this.unsubscribe = undefined
      for (const execution of this.executions) execution.bridge?.suspend()
      if (this.audioConsumer && this.audioNeeds.needed) this.audioConsumer.sample({visible: false, playing: false, positionMs: 0, rate: 1, allowAnalysis: false})
      return
    }
    for (const execution of this.executions) execution.bridge?.resume()
    if (!this.started) return
    this.paint()
    this.subscribeLoop()
  }

  stop(): void {
    this.unsubscribe?.()
    this.unsubscribe = undefined
    this.started = false
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.stop()
    this.visibilityDocument?.removeEventListener?.('visibilitychange', this.onVisibilityChange)
    this.visibilityWindow?.removeEventListener?.('bm-main-tray', this.onTrayHide)
    this.visibilityWindow?.removeEventListener?.('pagehide', this.onTrayHide)
    this.visibilityWindow?.removeEventListener?.('bm-main-recall', this.onTrayWake)
    this.visibilityWindow?.removeEventListener?.('pageshow', this.onTrayWake)
    this.audioConsumer?.dispose()
    this.audioConsumer = undefined
    for (const execution of this.executions) execution.bridge?.destroy()
    this.restoreActiveLine()
    this.lastLineElement = undefined
    this.presenter.destroy()
    this.tracker.restoreAll()
    this.available = false
    if (this.decorationRoot) {
      while (this.decorationRoot.firstChild) this.decorationRoot.removeChild(this.decorationRoot.firstChild)
      if (this.ownsDecorationRoot) this.decorationRoot.parentNode?.removeChild(this.decorationRoot)
      this.decorationRoot = undefined
    }
  }

  stats(): LyricStageControllerStats {
    let activeLeases = 0
    let waapiAnimations = 0
    let waapiFallbacks = 0
    for (const execution of this.executions) {
      const stats = execution.mount.executor?.stats()
      if (!stats) continue
      activeLeases += stats.activeLeases
      waapiAnimations += stats.waapiAnimations
      waapiFallbacks += stats.waapiFallbacks
    }
    return Object.freeze({
      frames: this.frames,
      lastPaintMs: this.lastPaintMs,
      peakPaintMs: this.peakPaintMs,
      paintP95Ms: percentile(this.paintSamples, 0.95),
      activeLeases,
      waapiAnimations,
      waapiFallbacks,
      scheduler: this.scheduler.getStats(),
      drawing: Object.freeze(this.executions.flatMap(execution => (execution.bridge ? [execution.bridge.stats()] : []))),
      audio: this.audioHub.stats(),
      errors: Object.freeze([...this.errors])
    })
  }
}

export function createLyricStageController(options: LyricStageControllerOptions): LyricStageController {
  return new LyricStageController(options)
}

export function createLyricStageModelFor(selection: LyricStageResolution, timeline: LyricStageModel['timeline'], supplementMode: LyricStageModel['supplementMode']): LyricStageModel {
  return createLyricStageModel(timeline, supplementMode, {layout: selection.layout})
}
