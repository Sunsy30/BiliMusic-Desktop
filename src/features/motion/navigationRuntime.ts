import {type VisualEffectExecutor, type VisualExecutorStats, type VisualRenderMode} from '../visual/executor'
import {getSharedVisualWriterRegistry, type VisualSchedulerScope, type VisualTargetBinding, type VisualWriterRegistry} from '../visual/motion'
import {type VisualFrameScheduler, type VisualSchedulerStats} from '../visual/sampler'
import {getVisualSelection, isVisualSelectionCurrent, subscribeVisualSelection} from '../visual/host'
import {createVisualPresenter, type VisualPresentationFailure, type VisualPresenter, type VisualRoleMount} from '../visual/presentation'
import {resolveVisualEffect, resolveVisualWidget, sharedVisualScheduler, visualNavigationTarget, type VisualWidgetLookup} from './visualBridge'
import type {CompiledEffect, CompiledTrack, VisualRoleName} from '../visual/compiler'
import type {VisualEffectiveEntry, VisualSelectionSnapshot} from '../visual/rules'
import {captureSharedVisual, createSharedElementFlight, type SharedElementFlight, type SharedVisualCapture} from './sharedElements'
import {enterNavigationVisualPriority, isNavigationVisualBusy, registerVisualThemeTransitionHandler, type VisualThemeTransitionOutcome, type VisualThemeTransitionRequest} from '../../services/visualPriority'
import {cancelLocalVisualGestures, markSystemBackVisualInput, releaseSystemBackVisualInput, registerLocalVisualGesture, resetVisualGestureArbiter, systemBackOwnsVisualInput, visualGestureArbiterStats, type VisualGestureArbiterStats} from './visualGestureArbiter'
import {installNavigationGestureHooks} from '../../shared/navigationGestureHooks'

export {cancelLocalVisualGestures, registerLocalVisualGesture, resetVisualGestureArbiter, systemBackOwnsVisualInput, visualGestureArbiterStats, type VisualGestureArbiterStats}

export type VisualNavigationKind = 'route' | 'portal' | 'overlay' | 'tab' | 'player' | 'theme'
export type VisualNavigationIntent = 'back' | 'forward' | 'push' | 'pop' | 'tab' | 'open' | 'close' | 'enter' | 'exit' | 'theme' | 'select'
export type VisualNavigationRole = 'navigation.stack' | 'navigation.tabs' | 'overlay' | 'player.surface' | 'scene' | 'background'

export type VisualNavigationTargets = Readonly<Record<string, VisualTargetBinding | null | undefined>>

export type VisualNavigationDescriptor = {
  readonly kind: VisualNavigationKind
  readonly intent: VisualNavigationIntent
  readonly role: VisualNavigationRole
  readonly driver?: string
  readonly region?: string
  readonly source?: Element | null
  readonly target?: Element | null
  readonly targetContent?: HTMLElement | null
  readonly sourceContent?: HTMLElement | null
  readonly sourceDecoration?: Element | null
  readonly scrim?: HTMLElement | null
  readonly targets?: VisualNavigationTargets
  readonly sourceRoot?: ParentNode | null
  readonly targetRoot?: ParentNode | (() => ParentNode | undefined) | null
  readonly trigger?: Element | null
  readonly shared?: boolean
  readonly nativeSnapshot?: boolean
  readonly interactive?: boolean
  readonly reducedMotion?: boolean
  readonly durationMs?: number
  readonly minDurationMs?: number
  readonly maxDurationMs?: number
  readonly decorationRate?: number
  readonly mode?: VisualRenderMode
  readonly selection?: VisualSelectionSnapshot
  readonly onCommit?: () => void
  readonly onRelease?: () => void
  readonly onError?: (error: unknown, context?: string) => void
  readonly label?: string
}

export type VisualNavigationSettleOptions = {
  readonly commit?: boolean
  readonly commitAt?: 'start' | 'end'
  readonly durationMs?: number
  readonly easing?: 'linear' | 'ease-out' | 'cubic-out'
  readonly release?: boolean
  readonly restoreFocus?: boolean
  readonly restoreScroll?: boolean
}

export type VisualNavigationSession = {
  readonly id: number
  readonly descriptor: VisualNavigationDescriptor
  readonly snapshot: VisualSelectionSnapshot | undefined
  readonly effectEntry: VisualEffectiveEntry | undefined
  readonly compiled: CompiledEffect | undefined
  readonly flight: SharedElementFlight | undefined
  readonly progress: number
  readonly committed: boolean
  readonly cancelled: boolean
  readonly released: boolean
  readonly commitCount: number
  readonly cancelCount: number
  readonly executor: VisualEffectExecutor | undefined
  readonly decorationExecutor: VisualEffectExecutor | undefined
  seek(progress: number): void
  pushProgress(progress: number): void
  settle(commit: boolean, options?: VisualNavigationSettleOptions): void
  confirm(options?: VisualNavigationSettleOptions): void
  markCommitted(): void
  cancel(options?: VisualNavigationSettleOptions): void
  attachSharedTarget(root: ParentNode | undefined, trigger?: Element | null): SharedElementFlight | undefined
  refreshTargets(patch?: Partial<VisualNavigationDescriptor>): void
  invalidate(reason?: string): void
  release(options?: {readonly restoreFocus?: boolean; readonly restoreScroll?: boolean}): void
  stats(): VisualNavigationSessionStats
}

export type VisualNavigationSessionStats = {
  readonly id: number
  readonly kind: VisualNavigationKind
  readonly intent: VisualNavigationIntent
  readonly role: VisualNavigationRole
  readonly progress: number
  readonly committed: boolean
  readonly cancelled: boolean
  readonly released: boolean
  readonly commitCount: number
  readonly cancelCount: number
  readonly sharedPairs: number
  readonly hasExecutor: boolean
  readonly hasDecorationExecutor: boolean
  readonly executor?: VisualExecutorStats
  readonly decorationExecutor?: VisualExecutorStats
}

export type VisualNavigationMetrics = {
  readonly sessions: number
  readonly commits: number
  readonly cancels: number
  readonly interrupts: number
  readonly aborts: number
  readonly activeSessions: number
  readonly inputToVisualMs: readonly number[]
  readonly inputToVisualFrames: readonly number[]
  readonly frameCostMs: readonly number[]
  readonly settleDurationsMs: readonly number[]
  readonly sharedFlightCount: number
  readonly nativeTransitions: number
  readonly themeTransitions: number
  readonly maxSettleMs: number
  readonly scheduler: VisualSchedulerStats
}

export type VisualNavigationController = {
  begin(descriptor: VisualNavigationDescriptor): VisualNavigationSession
  active(): VisualNavigationSession | undefined
  sessions(): readonly VisualNavigationSession[]
  subscribe(listener: (session: VisualNavigationSession, event: string) => void): () => void
  stats(): VisualNavigationMetrics
  resetMetrics(): void
  dispose(): void
}

export type NavigationVisualRuntimeOptions = {
  readonly scope?: VisualSchedulerScope
  readonly scheduler?: VisualFrameScheduler
  readonly writerRegistry?: VisualWriterRegistry
  readonly now?: () => number
  readonly selection?: () => VisualSelectionSnapshot
  readonly document?: Document
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

export function decorativeProgress(progress: number, rate = 1): number {
  const p = clamp01(progress)
  const safeRate = Number.isFinite(rate) ? Math.max(0.1, Math.min(4, rate)) : 1
  if (p === 0 || p === 1 || safeRate === 1) return p
  return Math.pow(p, safeRate)
}

function isDecorationTrack(track: CompiledTrack): boolean {
  return /(?:^|\.)decoration(?:\.|$)/.test(track.target)
}

function decorationSplit(compiled: CompiledEffect, decorationRate: number | undefined): {readonly primary: readonly CompiledTrack[]; readonly decoration: readonly CompiledTrack[]} | undefined {
  if (decorationRate === undefined || !Number.isFinite(decorationRate) || decorationRate === 1) return undefined
  const decoration = compiled.tracks.filter(isDecorationTrack)
  if (decoration.length === 0) return undefined
  return {primary: compiled.tracks.filter(track => !isDecorationTrack(track)), decoration}
}

function queryElement(root: ParentNode | undefined | null, selector: string): HTMLElement | undefined {
  if (!root || typeof (root as Element).querySelector !== 'function') return undefined
  try {
    const found = (root as Element).querySelector<HTMLElement>(selector)
    return found ?? undefined
  } catch {
    return undefined
  }
}

function asElement(node: ParentNode | undefined | null): HTMLElement | undefined {
  if (!node) return undefined
  if (typeof (node as Element).getBoundingClientRect === 'function') return node as HTMLElement
  return undefined
}

function targetRootOf(descriptor: VisualNavigationDescriptor): ParentNode | undefined {
  if (typeof descriptor.targetRoot === 'function') {
    try {
      return descriptor.targetRoot()
    } catch {
      return undefined
    }
  }
  return descriptor.targetRoot ?? undefined
}

function automaticTargetElement(name: string, descriptor: VisualNavigationDescriptor): HTMLElement | undefined {
  const sourceRoot = descriptor.sourceRoot ?? descriptor.source
  const targetRoot = targetRootOf(descriptor)
  if (name === 'destination.scrim') return descriptor.scrim ?? undefined
  if (name.startsWith('source.')) {
    if (name.endsWith('.decoration') || name === 'source.decoration') {
      return (descriptor.sourceDecoration as HTMLElement | null | undefined) ?? queryElement(sourceRoot, '.mobile-page-content,.stage-scroll:not([hidden]),.lyrics-view') ?? asElement(sourceRoot)
    }
    return descriptor.sourceContent ?? queryElement(sourceRoot, '.mobile-page-content,.stage-scroll:not([hidden]),.lyrics-view') ?? asElement(sourceRoot)
  }
  if (name.startsWith('destination.') || name.startsWith('target.')) {
    const explicit = name === 'destination.content' ? descriptor.targetContent : undefined
    if (explicit) return explicit
    return (
      queryElement(targetRoot, '[data-visual-target="destination.content"],[data-visual-target="target.content"]') ??
      queryElement(targetRoot, '.mobile-page-content,.stage-scroll:not([hidden]),.lyrics-view,.swipe-pane[data-swipe-position="0"] .swipe-pane-content') ??
      asElement(descriptor.target) ??
      asElement(targetRoot)
    )
  }
  if (name === 'self') return asElement(descriptor.source) ?? asElement(descriptor.target)
  if (name.startsWith('region.')) {
    const query = `[data-visual-target="${name}"]`
    return queryElement(targetRoot, query) ?? queryElement(sourceRoot, query)
  }
  return undefined
}

function ensureDocumentLayer(doc: Document): HTMLElement {
  const layer = doc.createElement('div')
  layer.className = 'action-menu-portal visual-motion-navigation-layer'
  layer.style.pointerEvents = 'none'
  layer.setAttribute('aria-hidden', 'true')
  layer.setAttribute('inert', '')
  layer.dataset.visualNavigationLayer = ''
  doc.body.append(layer)
  return layer
}

function ensureScrim(doc: Document, layer: HTMLElement): HTMLElement {
  const existing = queryElement(layer, '.visual-navigation-scrim')
  if (existing) return existing
  const scrim = doc.createElement('div')
  scrim.className = 'visual-navigation-scrim'
  scrim.setAttribute('aria-hidden', 'true')
  layer.append(scrim)
  return scrim
}

function easingProgress(easing: VisualNavigationSettleOptions['easing'], value: number): number {
  const t = clamp01(value)
  if (easing === 'linear' || easing === undefined) return t
  if (easing === 'ease-out') return 1 - Math.pow(1 - t, 3)
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
}

function createDefaultMetrics(): {
  sessions: number
  commits: number
  cancels: number
  interrupts: number
  aborts: number
  inputToVisualMs: number[]
  inputToVisualFrames: number[]
  frameCostMs: number[]
  settleDurationsMs: number[]
  sharedFlightCount: number
  nativeTransitions: number
  themeTransitions: number
  maxSettleMs: number
} {
  return {
    sessions: 0,
    commits: 0,
    cancels: 0,
    interrupts: 0,
    aborts: 0,
    inputToVisualMs: [],
    inputToVisualFrames: [],
    frameCostMs: [],
    settleDurationsMs: [],
    sharedFlightCount: 0,
    nativeTransitions: 0,
    themeTransitions: 0,
    maxSettleMs: 0
  }
}

const SAMPLE_LIMIT = 512
function pushSample(list: number[], value: number) {
  if (!Number.isFinite(value)) return
  list.push(value)
  if (list.length > SAMPLE_LIMIT) list.splice(0, list.length - SAMPLE_LIMIT)
}

export function createNavigationVisualController(options: NavigationVisualRuntimeOptions = {}): VisualNavigationController {
  const doc = options.document ?? (typeof document !== 'undefined' ? document : undefined)
  const scope = options.scope ?? (typeof window !== 'undefined' ? (window as unknown as VisualSchedulerScope) : (globalThis as unknown as VisualSchedulerScope))
  const scheduler = options.scheduler ?? sharedVisualScheduler(scope)
  const writerRegistry = options.writerRegistry ?? getSharedVisualWriterRegistry()
  const now = options.now ?? (() => scheduler.now())
  const presenter: VisualPresenter = createVisualPresenter({
    scope,
    scheduler,
    writerRegistry,
    mode: 'auto'
  })
  const metrics = createDefaultMetrics()
  const listeners = new Set<(session: VisualNavigationSession, event: string) => void>()
  const allSessions: VisualNavigationSession[] = []
  let current: VisualNavigationSession | undefined
  let nextSessionId = 1
  let disposed = false
  const unsubscribeSelection = subscribeVisualSelection((snapshot, change) => {
    const active = current && !current.released ? current : undefined
    if (!active) return
    if (change.kind !== 'commit') {
      active.invalidate(change.reason)
      return
    }
    if (active.snapshot && active.snapshot !== snapshot) active.invalidate('selection_commit')
  })

  const emit = (session: VisualNavigationSession, event: string) => {
    for (const listener of [...listeners]) {
      try {
        listener(session, event)
      } catch {
        // Diagnostics cannot break a transition.
      }
    }
  }

  const begin = (descriptor: VisualNavigationDescriptor): VisualNavigationSession => {
    if (disposed) throw new Error('Navigation visual controller is disposed')
    if (current && !current.released) {
      metrics.interrupts++
      current.cancel({durationMs: 0, release: true})
    }
    const id = nextSessionId++
    metrics.sessions++
    if (descriptor.kind === 'theme') metrics.themeTransitions++
    const snapshot = presenter.snapshot
    let active = true
    const reducePriority = enterNavigationVisualPriority()
    const startedAt = now()
    let progress = 0
    let committed = false
    let cancelled = false
    let released = false
    let commitCount = 0
    let cancelCount = 0
    let commitCallbackCalled = false
    let commitPending = false
    let executor: VisualEffectExecutor | undefined
    let decorationExecutor: VisualEffectExecutor | undefined
    let artworkMount: VisualRoleMount | undefined
    let artworkExecutor: VisualEffectExecutor | undefined
    let compiled: CompiledEffect | undefined
    let effectEntry: VisualEffectiveEntry | undefined
    let primaryMount: VisualRoleMount | undefined
    let decorationMount: VisualRoleMount | undefined
    let mountsInitialized = false
    let primaryTargets = new Set<string>()
    let decorationTargets = new Set<string>()
    let flight: SharedElementFlight | undefined
    let sourceCapture: SharedVisualCapture | undefined
    let navigationLayer: HTMLElement | undefined
    let scrimElement: HTMLElement | undefined
    let coalesceKey: string | undefined
    let pendingProgress: number | undefined
    let pendingInputAt: number | undefined
    let pendingStartFrame: number | undefined
    let settleUnsubscribe: (() => void) | undefined
    let settleTimer: ReturnType<typeof setTimeout> | undefined
    let settleStartedAt: number | undefined
    let settleTarget: number | undefined
    let settleStartProgress = 0
    let settleDuration = 0
    let settleEasing: VisualNavigationSettleOptions['easing'] = 'cubic-out'
    let settleRelease = true
    let settleCommit = false
    let settleRestoreFocus = false
    let settleRestoreScroll = false
    let sharedAborted = false
    let currentDescriptor = {...descriptor}
    let selectionCurrent = true

    const reportError = (error: unknown, context?: string) => {
      try {
        currentDescriptor.onError?.(error, context)
      } catch {
        // Error reporters are diagnostic only.
      }
    }

    const applyMountBindings = (bindings: Map<string, VisualTargetBinding>) => {
      if (primaryMount) {
        const primary: Record<string, VisualTargetBinding> = {}
        for (const [target, binding] of bindings) if (primaryTargets.has(target)) primary[target] = binding
        primaryMount.setTargets(primary)
      }
      if (decorationMount) {
        const decoration: Record<string, VisualTargetBinding> = {}
        for (const [target, binding] of bindings) if (decorationTargets.has(target)) decoration[target] = binding
        decorationMount.setTargets(decoration)
      }
      applyMountReducedMotion()
    }

    const applyMountReducedMotion = () => {
      const value = reducedMotion()
      primaryMount?.executor?.setReducedMotion(value)
      decorationMount?.executor?.setReducedMotion(value)
      artworkExecutor?.setReducedMotion(value)
    }

    const resolveBindings = (descriptorValue: VisualNavigationDescriptor, tracks: readonly CompiledTrack[]): Map<string, VisualTargetBinding> => {
      const bindings = new Map<string, VisualTargetBinding>()
      const seen = new Set<string>()
      for (const track of tracks) {
        const target = track.target
        if (seen.has(target)) continue
        seen.add(target)
        const explicit = descriptorValue.targets?.[target]
        if (explicit) {
          bindings.set(target, explicit)
          continue
        }
        if (explicit === null) continue
        if (target === 'destination.scrim') {
          if (descriptorValue.scrim) {
            bindings.set(target, descriptorValue.scrim as VisualTargetBinding)
          } else if (doc) {
            navigationLayer ??= ensureDocumentLayer(doc)
            scrimElement = descriptorValue.scrim ?? ensureScrim(doc, navigationLayer)
            bindings.set(target, scrimElement as VisualTargetBinding)
          }
          continue
        }
        const element = automaticTargetElement(target, descriptorValue)
        if (element) bindings.set(target, element as VisualTargetBinding)
      }
      return bindings
    }

    const reportPresentationFailure = (failure: VisualPresentationFailure) => {
      reportError(new Error(failure.message), failure.track ?? failure.target)
    }

    const createMounts = () => {
      if (mountsInitialized) return
      mountsInitialized = true
      const target = visualNavigationTarget({region: descriptor.region, role: descriptor.role, intent: descriptor.intent})
      if (!target) return
      const mountOptions = {
        target,
        role: descriptor.role as VisualRoleName,
        durationMs: normalizedDuration(descriptor),
        mode: descriptor.mode ?? 'auto',
        onError: reportPresentationFailure
      }
      const primary = presenter.mount(mountOptions)
      const candidate = primary.compiled
      if (!candidate || candidate.kind !== 'effect') {
        primary.dispose()
        return
      }
      if (descriptor.driver && candidate.driver !== descriptor.driver) {
        primary.dispose()
        return
      }
      if (candidate.match.intent && candidate.match.intent !== descriptor.intent) {
        primary.dispose()
        return
      }
      primaryMount = primary
      compiled = candidate
      effectEntry = primary.entry?.kind === 'plugin' ? primary.entry : undefined
      const split = decorationSplit(candidate, descriptor.decorationRate)
      if (split) {
        primaryTargets = new Set(split.primary.map(track => track.target))
        decorationTargets = new Set(split.decoration.map(track => track.target))
        const decoration = presenter.mount(mountOptions)
        if (decoration.compiled?.kind === 'effect') decorationMount = decoration
        else decoration.dispose()
      } else {
        primaryTargets = new Set(candidate.tracks.map(track => track.target))
        decorationTargets = new Set()
      }
      const bindings = resolveBindings(currentDescriptor, candidate.tracks)
      applyMountBindings(bindings)
      refreshExecutorRefs()
    }

    const refreshExecutorRefs = () => {
      executor = primaryMount?.executor
      decorationExecutor = decorationMount?.executor
      if (!executor && decorationExecutor) {
        // A decoration-only effect still needs a primary report handle.
        executor = decorationExecutor
      }
    }

    const reducedMotion = (): boolean => {
      if (typeof descriptor.reducedMotion === 'boolean') return descriptor.reducedMotion
      if (snapshot?.reducedMotion) return true
      try {
        return typeof scope.matchMedia === 'function' && Boolean(scope.matchMedia('(prefers-reduced-motion: reduce)').matches)
      } catch {
        return false
      }
    }

    const normalizedDuration = (value: VisualNavigationDescriptor = currentDescriptor): number => {
      const max = Math.max(1, Math.min(450, value.maxDurationMs ?? 450))
      const min = Math.max(0, Math.min(max, value.minDurationMs ?? 0))
      const requested = value.durationMs ?? 300
      if (!Number.isFinite(requested)) return Math.max(min, 300)
      return Math.max(min, Math.min(max, requested))
    }

    const ensureSharedCapture = () => {
      if (sourceCapture || !currentDescriptor.shared || !doc || sharedAborted) return
      const root = currentDescriptor.sourceRoot ?? currentDescriptor.source
      if (!root) return
      try {
        sourceCapture = captureSharedVisual(root, {trigger: currentDescriptor.trigger ?? null, document: doc})
      } catch (error) {
        reportError(error, 'shared-capture')
      }
    }

    const ensureArtworkMount = () => {
      if (released || artworkMount || !flight || flight.pairs.length === 0) return
      const target = visualNavigationTarget({role: 'artwork', intent: currentDescriptor.intent})
      if (!target) return
      const mount = presenter.mount({
        target,
        role: 'artwork',
        durationMs: normalizedDuration(),
        mode: currentDescriptor.mode ?? 'auto',
        onError: reportPresentationFailure
      })
      const candidate = mount.compiled?.kind === 'effect' ? mount.compiled : undefined
      if (!candidate) {
        mount.dispose()
        return
      }
      const bindings = flight.bindEffect(candidate)
      if (Object.keys(bindings).length === 0) {
        mount.dispose()
        return
      }
      artworkMount = mount
      mount.setTargets(bindings)
      artworkExecutor = mount.executor
      artworkExecutor?.seek(progress)
      applyMountReducedMotion()
    }

    const attachSharedTarget = (root: ParentNode | undefined, trigger?: Element | null): SharedElementFlight | undefined => {
      if (released || sharedAborted || !doc || !currentDescriptor.shared) return undefined
      ensureSharedCapture()
      if (!sourceCapture || !root) return flight
      try {
        const next = createSharedElementFlight({
          source: sourceCapture,
          targetRoot: root,
          targetTrigger: trigger ?? null,
          maxPairs: 4,
          document: doc,
          host: doc.body,
          isTrusted: () => !released && selectionCurrent && (!currentDescriptor.selection || isVisualSelectionCurrent(currentDescriptor.selection)),
          onAbort: reason => {
            sharedAborted = true
            metrics.aborts++
            reportError(new Error(`Shared flight aborted: ${reason}`), 'shared-abort')
            emit(session, 'shared-abort')
          },
          onReleased: () => {
            metrics.sharedFlightCount = Math.max(0, metrics.sharedFlightCount - 1)
          }
        })
        if (flight) flight.release()
        flight = next
        if (next.pairs.length > 0) {
          metrics.sharedFlightCount++
          next.seek(progress)
          ensureArtworkMount()
        }
        emit(session, 'shared-attached')
      } catch (error) {
        reportError(error, 'shared')
      }
      return flight
    }

    const applyProgress = (value: number, reason: 'seek' | 'input' | 'settle' | 'direct') => {
      if (released) return
      const started = now()
      progress = clamp01(value)
      if (active) {
        try {
          executor?.seek(progress)
          if (decorationExecutor && decorationExecutor !== executor) decorationExecutor.seek(decorativeProgress(progress, currentDescriptor.decorationRate))
          artworkExecutor?.seek(progress)
          flight?.seek(progress)
        } catch (error) {
          reportError(error, 'seek')
        }
      }
      const elapsed = Math.max(0, now() - started)
      if (reason === 'input') pushSample(metrics.frameCostMs, elapsed)
      if (reason === 'input' && pendingInputAt !== undefined) {
        pushSample(metrics.inputToVisualMs, Math.max(0, now() - pendingInputAt))
        const frames = scheduler.getStats().frames - (pendingStartFrame ?? scheduler.getStats().frames)
        pushSample(metrics.inputToVisualFrames, Math.max(1, frames))
        pendingInputAt = undefined
        pendingStartFrame = undefined
      }
    }

    const cancelSettle = () => {
      if (settleUnsubscribe) {
        const unsubscribe = settleUnsubscribe
        settleUnsubscribe = undefined
        unsubscribe()
      }
      if (settleTimer !== undefined) {
        clearTimeout(settleTimer)
        settleTimer = undefined
      }
      settleTarget = undefined
      settleStartedAt = undefined
    }

    const cancelPending = () => {
      pendingProgress = undefined
      if (coalesceKey) {
        scheduler.cancelCoalesced(coalesceKey)
        coalesceKey = undefined
      }
      pendingInputAt = undefined
      pendingStartFrame = undefined
    }

    const release = (releaseOptions: {readonly restoreFocus?: boolean; readonly restoreScroll?: boolean} = {}) => {
      if (released) return
      released = true
      active = false
      cancelSettle()
      cancelPending()
      try {
        flight?.release({restoreFocus: releaseOptions.restoreFocus === true, restoreScroll: releaseOptions.restoreScroll === true})
      } catch (error) {
        reportError(error, 'release-flight')
      }
      flight = undefined
      try {
        primaryMount?.dispose()
        decorationMount?.dispose()
        artworkMount?.dispose()
      } catch (error) {
        reportError(error, 'release-executor')
      }
      primaryMount = undefined
      decorationMount = undefined
      artworkMount = undefined
      executor = undefined
      decorationExecutor = undefined
      artworkExecutor = undefined
      scrimElement?.remove()
      scrimElement = undefined
      navigationLayer?.remove()
      navigationLayer = undefined
      if (current === session) current = undefined
      reducePriority()
      commitPending = false
      if (currentDescriptor.onRelease) {
        try {
          currentDescriptor.onRelease()
        } catch (error) {
          reportError(error, 'release')
        }
      }
      let outcome = 'released'
      if (cancelled) outcome = 'cancelled'
      else if (committed) outcome = 'committed'
      emit(session, outcome)
    }

    const markCommitted = () => {
      if (released || cancelled || committed) return
      committed = true
      commitCount++
      metrics.commits++
      if (currentDescriptor.onCommit && !commitCallbackCalled) {
        commitCallbackCalled = true
        try {
          currentDescriptor.onCommit()
        } catch (error) {
          reportError(error, 'commit')
        }
      }
      emit(session, 'commit')
    }

    const completeSettle = () => {
      const target = settleTarget ?? progress
      const duration = settleDuration
      const settleStart = settleStartedAt ?? startedAt
      const releaseOnSettle = settleRelease
      const restoreFocusOnSettle = settleRestoreFocus
      const restoreScrollOnSettle = settleRestoreScroll
      const commitOnSettle = settleCommit
      cancelSettle()
      applyProgress(target, duration > 0 ? 'settle' : 'direct')
      if (commitPending && commitOnSettle && !cancelled) {
        commitPending = false
        markCommitted()
      }
      if (duration > 0) {
        const elapsed = Math.max(0, now() - settleStart)
        pushSample(metrics.settleDurationsMs, elapsed)
        metrics.maxSettleMs = Math.max(metrics.maxSettleMs, elapsed)
      }
      if (releaseOnSettle) {
        release({
          restoreFocus: restoreFocusOnSettle || (!commitOnSettle && !committed),
          restoreScroll: restoreScrollOnSettle || (!commitOnSettle && !committed)
        })
      }
    }

    const settle = (commit: boolean, settleOptions: VisualNavigationSettleOptions = {}) => {
      if (released) return
      if (!commit && !cancelled) {
        cancelled = true
        cancelCount++
        metrics.cancels++
      }
      cancelSettle()
      cancelPending()
      const target = commit ? 1 : 0
      const requestedDuration = settleOptions.durationMs ?? normalizedDuration()
      const duration = Math.max(0, Math.min(450, Number.isFinite(requestedDuration) ? requestedDuration : normalizedDuration()))
      settleTarget = target
      settleStartProgress = progress
      settleDuration = duration
      settleEasing = settleOptions.easing ?? 'cubic-out'
      settleRelease = settleOptions.release !== false
      settleCommit = commit
      settleRestoreFocus = settleOptions.restoreFocus === true
      settleRestoreScroll = settleOptions.restoreScroll === true
      settleStartedAt = now()
      if (reducedMotion() || duration <= 0) {
        settleDuration = 0
        completeSettle()
        return
      }
      const hasVisuals = Boolean(executor || decorationExecutor || (flight && flight.pairs.length > 0))
      if (!hasVisuals) {
        settleTimer = setTimeout(() => {
          settleTimer = undefined
          completeSettle()
        }, duration)
        return
      }
      const start = now()
      settleUnsubscribe = scheduler.subscribe(
        frameNow => {
          if (released) return
          const elapsed = Math.max(0, (frameNow || now()) - start)
          const ratio = duration > 0 ? Math.min(1, elapsed / duration) : 1
          const eased = easingProgress(settleEasing, ratio)
          const next = settleStartProgress + (target - settleStartProgress) * eased
          applyProgress(next, 'settle')
          if (ratio >= 1) completeSettle()
        },
        {autoFrame: true}
      )
    }

    const invalidate = (reason = 'selection') => {
      selectionCurrent = false
      if (released) return
      cancelPending()
      if (!cancelled) {
        cancelled = true
        cancelCount++
        metrics.cancels++
      }
      cancelSettle()
      reportError(new Error(`Navigation session invalidated: ${reason}`), 'selection')
      release({restoreFocus: true, restoreScroll: true})
    }

    const refreshTargets = (patch?: Partial<VisualNavigationDescriptor>) => {
      if (patch) currentDescriptor = {...currentDescriptor, ...patch}
      if (released) return
      if (currentDescriptor.targetRoot) {
        const root = targetRootOf(currentDescriptor)
        if (root && currentDescriptor.shared && !flight) attachSharedTarget(root, currentDescriptor.trigger)
      }
      if (!mountsInitialized || (primaryMount && !compiled)) createMounts()
      if (compiled) {
        const bindings = resolveBindings(currentDescriptor, compiled.tracks)
        applyMountBindings(bindings)
        refreshExecutorRefs()
      }
      ensureArtworkMount()
      applyProgress(progress, 'direct')
    }

    const session: VisualNavigationSession = {
      id,
      get descriptor() {
        return currentDescriptor
      },
      snapshot,
      get effectEntry() {
        return effectEntry
      },
      get compiled() {
        return compiled
      },
      get flight() {
        return flight
      },
      get executor() {
        return executor
      },
      get decorationExecutor() {
        return decorationExecutor
      },
      get progress() {
        return progress
      },
      get committed() {
        return committed
      },
      get cancelled() {
        return cancelled
      },
      get released() {
        return released
      },
      get commitCount() {
        return commitCount
      },
      get cancelCount() {
        return cancelCount
      },
      seek(value) {
        if (released) return
        cancelSettle()
        cancelPending()
        ensureSharedCapture()
        if (!mountsInitialized) createMounts()
        applyProgress(value, 'seek')
        emit(session, 'progress')
      },
      pushProgress(value) {
        if (released || cancelled) return
        const next = clamp01(value)
        if (!mountsInitialized) createMounts()
        if (pendingProgress === undefined) {
          pendingInputAt = now()
          pendingStartFrame = scheduler.getStats().frames
        }
        pendingProgress = next
        if (!coalesceKey) coalesceKey = `visual-nav:${id}:progress`
        scheduler.coalesce(coalesceKey, () => {
          coalesceKey = undefined
          const pending = pendingProgress
          pendingProgress = undefined
          if (pending === undefined || released || cancelled) return
          applyProgress(pending, 'input')
          emit(session, 'progress')
        })
      },
      settle,
      confirm(confirmOptions = {}) {
        if (released || cancelled) return
        if (confirmOptions.commitAt === 'end') {
          commitPending = true
          settle(true, confirmOptions)
          return
        }
        markCommitted()
        settle(true, confirmOptions)
      },
      markCommitted,
      cancel(cancelOptions = {}) {
        if (released) return
        if (!cancelled) {
          cancelled = true
          cancelCount++
          metrics.cancels++
        }
        cancelPending()
        settle(false, {durationMs: 0, restoreFocus: true, restoreScroll: true, ...cancelOptions})
      },
      attachSharedTarget,
      refreshTargets,
      invalidate,
      release,
      stats() {
        return Object.freeze({
          id,
          kind: currentDescriptor.kind,
          intent: currentDescriptor.intent,
          role: currentDescriptor.role,
          progress,
          committed,
          cancelled,
          released,
          commitCount,
          cancelCount,
          sharedPairs: flight?.pairs.length ?? 0,
          hasExecutor: Boolean(executor),
          hasDecorationExecutor: Boolean(decorationExecutor),
          ...(executor ? {executor: executor.stats()} : {}),
          ...(decorationExecutor ? {decorationExecutor: decorationExecutor.stats()} : {})
        })
      }
    }

    ensureSharedCapture()
    createMounts()
    if (currentDescriptor.targetRoot) {
      const root = targetRootOf(currentDescriptor)
      if (root && currentDescriptor.shared) attachSharedTarget(root, currentDescriptor.trigger)
    }
    current = session
    allSessions.push(session)
    if (allSessions.length > 64) allSessions.splice(0, allSessions.length - 64)
    emit(session, 'begin')
    return session
  }

  const dispose = () => {
    disposed = true
    if (current && !current.released) current.cancel({durationMs: 0, release: true})
    current = undefined
    unsubscribeSelection()
    presenter.destroy()
    listeners.clear()
  }

  return {
    begin,
    active: () => (current && !current.released ? current : undefined),
    sessions: () => [...allSessions],
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    stats(): VisualNavigationMetrics {
      return Object.freeze({
        ...metrics,
        inputToVisualMs: Object.freeze([...metrics.inputToVisualMs]),
        inputToVisualFrames: Object.freeze([...metrics.inputToVisualFrames]),
        frameCostMs: Object.freeze([...metrics.frameCostMs]),
        settleDurationsMs: Object.freeze([...metrics.settleDurationsMs]),
        activeSessions: current && !current.released ? 1 : 0,
        scheduler: scheduler.getStats()
      })
    },
    resetMetrics() {
      Object.assign(metrics, createDefaultMetrics())
    },
    dispose
  }
}

let sharedController: VisualNavigationController | undefined

export function getNavigationVisualController(): VisualNavigationController {
  sharedController ??= createNavigationVisualController()
  return sharedController
}

export function beginVisualNavigation(descriptor: VisualNavigationDescriptor): VisualNavigationSession {
  return getNavigationVisualController().begin(descriptor)
}

export function navigationVisualMetrics(): VisualNavigationMetrics {
  return getNavigationVisualController().stats()
}

export function disposeNavigationVisualController() {
  sharedController?.dispose()
  sharedController = undefined
}

export type NavigationVisualRuntime = {
  readonly controller: VisualNavigationController
  readonly stop: () => void
  readonly stats: () => VisualNavigationMetrics
}

let installedRuntime: NavigationVisualRuntime | undefined
let lastPointerTarget: Element | null = null

export function lastNavigationPointerTarget(): Element | null {
  return lastPointerTarget
}

function themeTargets(doc: Document): VisualNavigationTargets {
  const shell = doc.querySelector<HTMLElement>('.app-shell') ?? doc.body
  const targets: Record<string, VisualTargetBinding> = {}
  const binding = shell as unknown as VisualTargetBinding
  targets['destination.content'] = binding
  targets['source.content'] = binding
  targets['source.decoration'] = binding
  targets['background'] = binding
  targets['scene'] = binding
  targets['self'] = binding
  return targets
}

export function installNavigationVisualRuntime(options: NavigationVisualRuntimeOptions = {}): NavigationVisualRuntime {
  if (installedRuntime) return installedRuntime
  const controller = createNavigationVisualController(options)
  sharedController = controller
  const win = typeof window !== 'undefined' ? window : undefined
  const doc = options.document ?? (typeof document !== 'undefined' ? document : undefined)
  const cleanups: (() => void)[] = []

  const onPointerDown = (event: Event) => {
    const target = event.target
    lastPointerTarget = target instanceof Element ? target : null
    releaseSystemBackVisualInput()
  }
  const onBack = () => {
    markSystemBackVisualInput()
    cancelLocalVisualGestures('system-back')
  }
  if (doc) {
    doc.addEventListener('pointerdown', onPointerDown, true)
    cleanups.push(() => doc.removeEventListener('pointerdown', onPointerDown, true))
  }
  if (win) {
    win.addEventListener('bilimusic-back', onBack, true)
    cleanups.push(() => win.removeEventListener('bilimusic-back', onBack, true))
  }

  const onViewportChange = () => {
    cancelLocalVisualGestures('viewport')
    const active = controller.active()
    const currentFlight = active?.flight
    if (currentFlight) currentFlight.abort('viewport')
  }
  if (win) {
    win.addEventListener('resize', onViewportChange)
    win.addEventListener('orientationchange', onViewportChange)
    cleanups.push(() => {
      win.removeEventListener('resize', onViewportChange)
      win.removeEventListener('orientationchange', onViewportChange)
    })
  }
  if (doc) {
    const onVisibility = () => {
      if (doc.visibilityState === 'hidden') cancelLocalVisualGestures('hidden')
    }
    doc.addEventListener('visibilitychange', onVisibility)
    cleanups.push(() => doc.removeEventListener('visibilitychange', onVisibility))
  }
  if (win) {
    const onAccountChanging = () => {
      cancelLocalVisualGestures('account')
      controller.active()?.invalidate('account')
    }
    win.addEventListener('bilimusic-account-changing', onAccountChanging)
    cleanups.push(() => win.removeEventListener('bilimusic-account-changing', onAccountChanging))
  }

  const themeHandler = (request: VisualThemeTransitionRequest): VisualThemeTransitionOutcome => {
    if (isNavigationVisualBusy()) return 'busy'
    if (!request.animate) return 'busy'
    const snapshot = getVisualSelection()
    if (!snapshot || snapshot.reducedMotion) return 'busy'
    const found = resolveVisualEffect(snapshot, {role: 'background', intent: 'theme', driver: 'theme.mode'}) ?? resolveVisualEffect(snapshot, {role: 'scene', intent: 'theme', driver: 'theme.mode'})
    if (!found || !doc) return 'unhandled'
    const probe = currentThemeEffectHasTargets(found.compiled, doc)
    if (!probe) return 'unhandled'
    let session: VisualNavigationSession | undefined
    try {
      session = controller.begin({
        kind: 'theme',
        intent: 'theme',
        role: found.compiled.match.role as VisualNavigationRole,
        driver: 'theme.mode',
        reducedMotion: snapshot.reducedMotion,
        durationMs: 320,
        mode: 'auto',
        selection: snapshot,
        targets: themeTargets(doc),
        onError: () => undefined
      })
      request.apply()
      session.markCommitted()
      session.settle(true, {durationMs: 320, easing: 'ease-out'})
      return 'handled'
    } catch {
      if (session && !session.released) session.cancel({durationMs: 0})
      return 'unhandled'
    }
  }
  const unregisterTheme = registerVisualThemeTransitionHandler(themeHandler)
  cleanups.push(unregisterTheme)

  const stop = () => {
    if (installedRuntime?.controller !== controller) return
    for (const cleanup of cleanups.splice(0)) {
      try {
        cleanup()
      } catch {
        // Teardown continues through every listener.
      }
    }
    controller.dispose()
    if (sharedController === controller) sharedController = undefined
    installedRuntime = undefined
  }
  const runtime: NavigationVisualRuntime = {
    controller,
    stop,
    stats: () => controller.stats()
  }
  const uninstallGestureHooks = installNavigationGestureHooks({
    begin: descriptor => controller.begin(descriptor),
    cancelLocal: cancelLocalVisualGestures,
    pointerTarget: () => lastPointerTarget,
    active: () => controller.active()
  })
  cleanups.push(uninstallGestureHooks)
  installedRuntime = runtime
  return runtime
}

function currentThemeEffectHasTargets(compiled: CompiledEffect, doc: Document): boolean {
  for (const track of compiled.tracks) {
    if (track.target === 'region.background' || track.target === 'background' || track.target === 'scene' || track.target === 'self' || track.target.startsWith('source.') || track.target.startsWith('destination.') || track.target.startsWith('target.')) {
      if (track.target === 'background' || track.target === 'scene' || track.target === 'self' || track.target.startsWith('source.') || track.target.startsWith('destination.')) return true
      if (doc.querySelector(`[data-visual-target="${track.target}"]`)) return true
    }
  }
  return false
}

export function selectedVisualWidget(lookup: VisualWidgetLookup, selection?: VisualSelectionSnapshot) {
  const snapshot = selection ?? getVisualSelection()
  const widget = resolveVisualWidget(snapshot, lookup)
  return widget ? {...widget, snapshot} : undefined
}
