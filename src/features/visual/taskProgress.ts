import type {CompiledEffect, CompiledPath, CompiledTrack} from './compiler'
import type {VisualEffectExecutor, VisualRenderMode} from './executor'
import {getVisualSelection} from './host'
import {getSharedVisualWriterRegistry, visualPropertyGroup, type VisualElementLike, type VisualSchedulerScope, type VisualTargetAdapter, type VisualTargetBinding, type VisualWriterRegistry} from './motion'
import {createVisualPresenter, type VisualPresentationFailure, type VisualPresenter, type VisualRoleMount} from './presentation'
import {normalizeVisualTarget, type VisualExtension, type VisualSelectionSnapshot} from './rules'
import {compiledPathCss, getSharedVisualScheduler, sampleCompiledPath, sampleCompiledTrack, type VisualFrameScheduler} from './sampler'

export type VisualTaskProgressControllerOptions = {
  readonly root: HTMLElement
  readonly target?: string
  readonly snapshot?: VisualSelectionSnapshot
  readonly reducedMotion?: boolean
  readonly mode?: VisualRenderMode
  readonly scope?: VisualSchedulerScope
  readonly scheduler?: VisualFrameScheduler
  readonly writerRegistry?: VisualWriterRegistry
  readonly extensionResolver?: (pluginId: string, digest?: string) => VisualExtension | undefined
  readonly onError?: (failure: VisualPresentationFailure) => void
}

export type VisualTaskProgressControllerStats = {
  readonly target: string
  readonly active: boolean
  readonly progress: number
  readonly markers: number
  readonly executor?: ReturnType<VisualEffectExecutor['stats']>
}

export interface VisualTaskProgressController {
  readonly target: string
  readonly snapshot: VisualSelectionSnapshot
  readonly destroyed: boolean
  setProgress(progress: number | undefined): void
  destroy(): void
  stats(): VisualTaskProgressControllerStats
}

export function visualTaskEffectActive(snapshot: VisualSelectionSnapshot, target = 'region:task.download'): boolean {
  const normalized = normalizeVisualTarget(target) ?? 'region:task.download'
  const entry = snapshot.byTarget[normalized]
  return entry?.kind === 'plugin' && entry.category === 'effects'
}

type StyleLike = {
  getPropertyValue?(name: string): string
  getPropertyPriority?(name: string): string
  setProperty(name: string, value: string, priority?: string): void
  removeProperty(name: string): string
}

type StyledLike = {
  setProperty(name: string, value: string, priority?: string): void
  removeProperty(name: string): string
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

function styleOf(element: HTMLElement): StyleLike | undefined {
  return (element as unknown as {style?: StyleLike}).style
}

function styledLayer(node: HTMLElement): StyledLike {
  return node.style
}

class TaskStyleTracker {
  private readonly original = new WeakMap<HTMLElement, Map<string, {value: string; priority: string}>>()
  private readonly elements = new Set<HTMLElement>()

  set(element: HTMLElement, property: string, value: string): void {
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

  restoreAll(): void {
    for (const element of [...this.elements]) {
      const recorded = this.original.get(element)
      const style = styleOf(element)
      if (recorded && style) {
        for (const [property, original] of recorded) {
          if (original.value || original.priority) style.setProperty(property, original.value, original.priority)
          else style.removeProperty(property)
        }
      }
      this.original.delete(element)
      this.elements.delete(element)
    }
  }
}

function tracksForTarget(compiled: CompiledEffect, target: string): readonly CompiledTrack[] {
  return compiled.tracks.filter(track => track.target === target)
}

function uniqueTrackTargets(compiled: CompiledEffect): string[] {
  const targets: string[] = []
  const seen = new Set<string>()
  for (const track of compiled.tracks) {
    if (seen.has(track.target)) continue
    seen.add(track.target)
    targets.push(track.target)
  }
  return targets
}

function taskSemanticValue(property: string, value: number | string): string {
  if (property === 'progress') return `${(clamp01(Number(value)) * 100).toFixed(3)}%`
  return String(value)
}

function taskBinding(element: HTMLElement, tracks: readonly CompiledTrack[], tracker: TaskStyleTracker): VisualTargetBinding {
  const needsAdapter = tracks.some(track => visualPropertyGroup(track.property).startsWith('semantic:'))
  if (!needsAdapter) return element as unknown as VisualElementLike
  const adapter: VisualTargetAdapter = {
    element: element as unknown as VisualElementLike,
    write(property, value, detail) {
      if (detail.group.startsWith('semantic:')) {
        tracker.set(element, `--task-${property}`, taskSemanticValue(property, value))
      } else {
        tracker.set(element, detail.group, detail.cssValue ?? String(value))
      }
    },
    restore(group) {
      const property = group.startsWith('semantic:') ? `--task-${group.slice('semantic:'.length)}` : group
      const style = styleOf(element)
      style?.removeProperty(property)
    }
  }
  return adapter
}

type TaskPathMarker = {
  readonly outer: HTMLElement
  readonly path: CompiledPath
  readonly target: string
}

function createPathLayer(document: Document, decoration: HTMLElement, compiled: CompiledEffect): void {
  if (!compiled.paths.size) return
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('class', 'visual-task-paths')
  svg.setAttribute('viewBox', '0 0 100 100')
  svg.setAttribute('preserveAspectRatio', 'none')
  svg.setAttribute('aria-hidden', 'true')
  for (const [id, path] of compiled.paths) {
    const line = document.createElementNS(svg.namespaceURI, 'path')
    line.setAttribute('class', 'visual-task-path-line')
    line.setAttribute('d', compiledPathCss(path))
    line.setAttribute('vector-effect', 'non-scaling-stroke')
    line.setAttribute('data-task-path', id)
    svg.appendChild(line)
  }
  decoration.appendChild(svg)
}

function createPathMarkers(document: Document, decoration: HTMLElement, compiled: CompiledEffect): TaskPathMarker[] {
  const markers: TaskPathMarker[] = []
  const seen = new Set<string>()
  for (const track of compiled.tracks) {
    if (!track.target.startsWith('path.') || seen.has(track.target)) continue
    const id = track.target.slice('path.'.length)
    const path = compiled.paths.get(id)
    if (!path) continue
    seen.add(track.target)
    const outer = document.createElement('div')
    outer.className = 'visual-task-path-marker'
    outer.setAttribute('data-task-target', track.target)
    decoration.appendChild(outer)
    markers.push({outer, path, target: track.target})
  }
  return markers
}

function createTargetElement(document: Document, target: string): HTMLElement {
  const element = document.createElement('div')
  element.className = 'visual-task-deco'
  element.setAttribute('data-task-target', target)
  return element
}

function createRuntime(options: VisualTaskProgressControllerOptions, target: string, snapshot: VisualSelectionSnapshot) {
  const scope = options.scope ?? (typeof window !== 'undefined' ? (window as unknown as VisualSchedulerScope) : (globalThis as unknown as VisualSchedulerScope))
  const scheduler = options.scheduler ?? getSharedVisualScheduler(scope)
  const writerRegistry = options.writerRegistry ?? getSharedVisualWriterRegistry()
  const presenter: VisualPresenter = createVisualPresenter({
    snapshot,
    scheduler,
    writerRegistry,
    scope,
    ...(options.reducedMotion === undefined ? {} : {reducedMotion: options.reducedMotion}),
    ...(options.extensionResolver ? {extensionResolver: options.extensionResolver} : {}),
    ...(options.onError ? {onError: options.onError} : {})
  })
  const mount: VisualRoleMount = presenter.mount({
    target,
    ...(options.mode ? {mode: options.mode} : {}),
    ...(options.reducedMotion === undefined ? {} : {reducedMotion: options.reducedMotion})
  })
  return {presenter, mount, scheduler, writerRegistry}
}

export function createVisualTaskProgressController(options: VisualTaskProgressControllerOptions): VisualTaskProgressController {
  const normalized = normalizeVisualTarget(options.target ?? 'task.download') ?? 'region:task.download'
  const snapshot = options.snapshot ?? getVisualSelection()
  const {presenter, mount, scheduler} = createRuntime(options, normalized, snapshot)
  const compiled = mount.compiled?.kind === 'effect' ? mount.compiled : undefined
  const tracker = new TaskStyleTracker()
  let decoration: HTMLElement | undefined
  let executor: VisualEffectExecutor | undefined
  let markers: TaskPathMarker[] = []
  let loopUnsubscribe: (() => void) | undefined
  let progress = 0
  let destroyed = false

  const applyMarkers = (value: number) => {
    if (!compiled || !markers.length) return
    for (const marker of markers) {
      const track = compiled.tracks.find(candidate => candidate.target === marker.target && candidate.property === 'offsetDistance')
      const offset = track ? clamp01(Number(sampleCompiledTrack(track, clamp01(value)))) : clamp01(value)
      const point = sampleCompiledPath(marker.path, offset)
      const style = styledLayer(marker.outer)
      style.setProperty('left', `${point.x.toFixed(3)}%`)
      style.setProperty('top', `${point.y.toFixed(3)}%`)
    }
  }

  const setupDom = () => {
    if (!compiled) return
    const document = options.root.ownerDocument
    decoration = document.createElement('div')
    decoration.className = 'visual-task-decoration'
    decoration.setAttribute('aria-hidden', 'true')
    options.root.appendChild(decoration)
    createPathLayer(document, decoration, compiled)
    markers = createPathMarkers(document, decoration, compiled)
    const targets: Record<string, VisualTargetBinding> = {}
    for (const target of uniqueTrackTargets(compiled)) {
      if (target.startsWith('path.')) continue
      const element = createTargetElement(document, target)
      decoration.appendChild(element)
      targets[target] = taskBinding(element, tracksForTarget(compiled, target), tracker)
    }
    if (Object.keys(targets).length > 0) mount.setTargets(targets)
    executor = mount.executor
    if (executor) executor.seek(progress, {inputs: {'task.progress': progress}})
    applyMarkers(progress)
  }

  const stopLoop = () => {
    loopUnsubscribe?.()
    loopUnsubscribe = undefined
  }

  const startLoop = () => {
    if (destroyed || !executor) return
    if (!executor.stats().playing) executor.play({durationMs: 1400, loop: true})
    if (loopUnsubscribe) return
    loopUnsubscribe = scheduler.subscribe(
      () => {
        if (destroyed || !executor) return
        applyMarkers(executor.stats().progress)
      },
      {autoFrame: true}
    )
  }

  const controller: VisualTaskProgressController = {
    target: normalized,
    snapshot,
    get destroyed() {
      return destroyed
    },
    setProgress(value) {
      if (destroyed) return
      if (value === undefined) {
        startLoop()
        return
      }
      stopLoop()
      progress = clamp01(value)
      if (!executor) return
      executor.seek(progress, {inputs: {'task.progress': progress}})
      applyMarkers(progress)
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      stopLoop()
      mount.dispose()
      presenter.destroy()
      tracker.restoreAll()
      decoration?.remove()
      decoration = undefined
      markers = []
      executor = undefined
    },
    stats() {
      return Object.freeze({
        target: normalized,
        active: Boolean(compiled),
        progress,
        markers: markers.length,
        ...(executor ? {executor: executor.stats()} : {})
      })
    }
  }
  setupDom()
  return controller
}
