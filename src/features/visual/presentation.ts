/* eslint-disable sonarjs/cognitive-complexity -- The presenter keeps compile staging, role mount/fallback and lifecycle transitions in one bounded controller. */
import {compileVisualEffect, compileVisualWidget, syncCompiledParamResolutions, type CompiledEffect, type CompiledWidget, type VisualRoleName} from './compiler'
import {getVisualComposition, subscribeVisualComposition} from './composition'
import {resolveVisualEffectiveAppearance, visualEffectiveTargetParams, type VisualEffectiveAppearance} from './optionBindings'
import {emptyVisualComposition, type VisualComposition} from './compositionModel'
import {createVisualEffectExecutor, type VisualEffectExecutor, type VisualExecutorStats, type VisualRenderMode} from './executor'
import {getVisualExtension, getVisualSelection, isVisualSelectionCurrent, subscribeVisualSelection} from './host'
import {getSharedVisualWriterRegistry, type VisualRuntimeError, type VisualSchedulerScope, type VisualTargetBinding, type VisualWriterRegistry} from './motion'
import {getSharedVisualScheduler, type VisualFrameScheduler, type VisualSchedulerStats} from './sampler'
import {normalizeVisualTarget, type VisualEffectiveEntry, type VisualExtension, type VisualSelectionSnapshot, type VisualSource} from './rules'

export type VisualPresentationPhase = 'compile' | 'runtime'

export type VisualPresentationFailure = {
  readonly phase: VisualPresentationPhase
  readonly target: string
  readonly reference?: string
  readonly revision: number
  readonly code: string
  readonly message: string
  readonly detail?: string
  readonly track?: string
  readonly retained: boolean
}

export type VisualMountStatus =
  | {
      readonly kind: 'active'
      readonly target: string
      readonly reference: string
      readonly plugin?: string
      readonly category: 'effects' | 'widgets'
      readonly source: VisualSource
      readonly revision: number
      readonly role?: VisualRoleName
    }
  | {
      readonly kind: 'fallback'
      readonly target: string
      readonly reason: string
      readonly revision: number
      readonly reference?: string
      readonly code?: string
    }

export type VisualRoleMountOptions = {
  readonly target: string
  readonly role?: VisualRoleName
  readonly targets?: Readonly<Record<string, VisualTargetBinding>>
  readonly mode?: VisualRenderMode
  readonly durationMs?: number
  readonly reducedMotion?: boolean | (() => boolean)
  readonly onStatus?: (status: VisualMountStatus) => void
  readonly onError?: (failure: VisualPresentationFailure) => void
}

export interface VisualRoleMount {
  readonly target: string
  readonly status: VisualMountStatus
  readonly entry: VisualEffectiveEntry | undefined
  readonly compiled: CompiledEffect | CompiledWidget | undefined
  readonly executor: VisualEffectExecutor | undefined
  readonly disposed: boolean
  bindTarget(target: string, binding: VisualTargetBinding | undefined): void
  setTargets(targets: Readonly<Record<string, VisualTargetBinding>>): void
  dispose(): void
}

export type VisualPresenterOptions = {
  readonly scope?: VisualSchedulerScope
  readonly scheduler?: VisualFrameScheduler
  readonly writerRegistry?: VisualWriterRegistry
  readonly mode?: VisualRenderMode
  readonly reducedMotion?: boolean | (() => boolean)
  readonly snapshot?: VisualSelectionSnapshot
  readonly composition?: VisualComposition
  readonly extensionResolver?: (pluginId: string, digest?: string) => VisualExtension | undefined
  readonly onStatus?: (status: VisualMountStatus) => void
  readonly onError?: (failure: VisualPresentationFailure) => void
}

export type VisualPresentationBudget = {
  readonly entries: number
  readonly tracks: number
  readonly keyframes: number
  readonly nodes: number
  readonly maxNodeDepth: number
  readonly paths: number
  readonly masks: number
  readonly states: number
  readonly transitions: number
  readonly gestures: number
  readonly bindings: number
}

export type VisualPresentationStats = {
  readonly revision: number
  readonly mounts: number
  readonly active: number
  readonly fallback: number
  readonly compiled: number
  readonly compileCount: number
  readonly compileFailures: number
  readonly compileMs: number
  readonly peakCompileMs: number
  readonly budget: VisualPresentationBudget
  readonly scheduler: VisualSchedulerStats
  readonly executors: readonly VisualExecutorStats[]
  readonly hidden: boolean
  readonly lastFailure?: VisualPresentationFailure
}

export interface VisualPresenter {
  readonly disposed: boolean
  readonly revision: number
  readonly snapshot: VisualSelectionSnapshot
  mount(options: VisualRoleMountOptions): VisualRoleMount
  refresh(): void
  destroy(): void
  stats(): VisualPresentationStats
  getMounts(): readonly VisualRoleMount[]
}

type Precompiled =
  | {readonly ok: true; readonly reference: string; readonly signature: string; readonly sourceKey: string; readonly compiled: CompiledEffect | CompiledWidget}
  | {readonly ok: false; readonly reference: string; readonly signature: string; readonly code: string; readonly message: string; readonly detail?: string}

type MountPlan =
  | {readonly kind: 'retain'}
  | {readonly kind: 'fallback'; readonly reason: string; readonly code?: string; readonly entry?: VisualEffectiveEntry}
  | {readonly kind: 'effect'; readonly entry: VisualEffectiveEntry; readonly compiled: CompiledEffect; readonly signature: string; readonly sourceKey: string; readonly active: boolean}
  | {readonly kind: 'widget'; readonly entry: VisualEffectiveEntry; readonly compiled: CompiledWidget; readonly signature: string; readonly sourceKey: string}

type MountInternal = {
  readonly target: string
  readonly role?: VisualRoleName
  readonly mode?: VisualRenderMode
  readonly durationMs?: number
  readonly reducedMotion?: boolean | (() => boolean)
  readonly onStatus?: (status: VisualMountStatus) => void
  readonly onError?: (failure: VisualPresentationFailure) => void
  readonly bindings: Map<string, VisualTargetBinding>
  entry?: VisualEffectiveEntry
  compiled?: CompiledEffect | CompiledWidget
  signature?: string
  sourceKey?: string
  executor?: VisualEffectExecutor
  status: VisualMountStatus
  disposed: boolean
}

type SelectionChangeKind = 'commit' | 'invalidate' | 'dispose'

const EMPTY_BUDGET: VisualPresentationBudget = Object.freeze({
  entries: 0,
  tracks: 0,
  keyframes: 0,
  nodes: 0,
  maxNodeDepth: 0,
  paths: 0,
  masks: 0,
  states: 0,
  transitions: 0,
  gestures: 0,
  bindings: 0
})

function nowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now()
  return Date.now()
}

function compareText(left: string, right: string) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function failureOf(error: unknown, fallbackCode: string) {
  if (error && typeof error === 'object') {
    const candidate = error as {code?: unknown; message?: unknown; detail?: unknown}
    return {
      code: typeof candidate.code === 'string' && candidate.code ? candidate.code : fallbackCode,
      message: typeof candidate.message === 'string' && candidate.message ? candidate.message : 'Visual presentation failed',
      ...(typeof candidate.detail === 'string' && candidate.detail ? {detail: candidate.detail} : {})
    }
  }
  return {code: fallbackCode, message: typeof error === 'string' && error ? error : 'Visual presentation failed'}
}

function statusKey(status: VisualMountStatus) {
  if (status.kind === 'active') return `${status.kind}|${status.target}|${status.reference}|${status.plugin ?? ''}|${status.category}|${status.source}|${status.role ?? ''}`
  return `${status.kind}|${status.target}|${status.reason}|${status.reference ?? ''}|${status.code ?? ''}`
}

function effectHasBoundTarget(compiled: CompiledEffect, bindings: ReadonlyMap<string, VisualTargetBinding>) {
  if (compiled.tracks.length === 0) return false
  for (const track of compiled.tracks) if (bindings.has(track.target)) return true
  return false
}

function visualSourceKey(extension: VisualExtension, platform: string) {
  const grants = (extension.grants ?? []).map(grant => JSON.stringify([grant.name, grant.scope ?? null])).sort(compareText)
  return JSON.stringify([extension.manifest.id, extension.digest || extension.manifest.version, extension.manifest.version, grants, extension.manifest.contributes ?? null, extension.manifest.dependencies ?? null, extension.manifest.platforms ?? null, extension.manifest.permissions ?? null, platform])
}

function retainedSourceValid(mount: MountInternal, snapshot: VisualSelectionSnapshot, resolveExtension: (pluginId: string, digest?: string) => VisualExtension | undefined) {
  const entry = mount.entry
  if (!entry || entry.kind !== 'plugin' || !entry.plugin || !entry.reference || !entry.category || !entry.document || !mount.sourceKey) return false
  const extension = resolveExtension(entry.plugin, entry.digest)
  return Boolean(extension && visualSourceKey(extension, snapshot.platform) === mount.sourceKey)
}

function copyBindings(input: Readonly<Record<string, VisualTargetBinding>> | undefined) {
  const map = new Map<string, VisualTargetBinding>()
  if (!input) return map
  for (const [name, binding] of Object.entries(input)) if (binding) map.set(name, binding)
  return map
}

function entryBudget(compiled: CompiledEffect | CompiledWidget): VisualPresentationBudget {
  if (compiled.kind === 'effect') {
    const summary = compiled.summary
    return {
      entries: 1,
      tracks: summary.tracks,
      keyframes: summary.keyframes,
      nodes: summary.nodes,
      maxNodeDepth: summary.maxNodeDepth,
      paths: summary.paths,
      masks: summary.masks,
      states: summary.states,
      transitions: summary.transitions,
      gestures: summary.gestures,
      bindings: summary.bindings
    }
  }
  let bindings = 0
  for (const gesture of compiled.gestures) bindings += gesture.bindings.length
  return {...EMPTY_BUDGET, entries: 1, gestures: compiled.gestures.length, bindings}
}

function addBudget(total: VisualPresentationBudget, item: VisualPresentationBudget): VisualPresentationBudget {
  return {
    entries: total.entries + item.entries,
    tracks: total.tracks + item.tracks,
    keyframes: total.keyframes + item.keyframes,
    nodes: total.nodes + item.nodes,
    maxNodeDepth: Math.max(total.maxNodeDepth, item.maxNodeDepth),
    paths: total.paths + item.paths,
    masks: total.masks + item.masks,
    states: total.states + item.states,
    transitions: total.transitions + item.transitions,
    gestures: total.gestures + item.gestures,
    bindings: total.bindings + item.bindings
  }
}

export function createVisualPresenter(options: VisualPresenterOptions = {}): VisualPresenter {
  const scheduler = options.scheduler ?? getSharedVisualScheduler(options.scope)
  const writerRegistry = options.writerRegistry ?? getSharedVisualWriterRegistry()
  const defaultMode: VisualRenderMode = options.mode ?? 'auto'
  const fixedSnapshot = options.snapshot
  const resolveExtension = options.extensionResolver ?? getVisualExtension
  const mounts = new Set<MountInternal>()
  const handles = new Map<MountInternal, VisualRoleMount>()
  const visibilityPaused = new Set<VisualEffectExecutor>()
  const visibilityTarget = typeof document !== 'undefined' ? document : undefined
  type WindowEventTargetLike = {
    addEventListener?: (type: string, listener: EventListener) => void
    removeEventListener?: (type: string, listener: EventListener) => void
  }
  const scopeTarget = options.scope as unknown as WindowEventTargetLike | undefined
  let windowTarget: WindowEventTargetLike | undefined
  if (scopeTarget && typeof scopeTarget.addEventListener === 'function' && typeof scopeTarget.removeEventListener === 'function') {
    windowTarget = scopeTarget
  } else if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    windowTarget = window
  }
  const emptyComposition = emptyVisualComposition()
  let currentSnapshot = fixedSnapshot ?? getVisualSelection()
  const fixedComposition = options.composition
  const liveComposition = fixedComposition === undefined && (fixedSnapshot === undefined || isVisualSelectionCurrent(fixedSnapshot))
  let currentComposition = liveComposition ? getVisualComposition() : (fixedComposition ?? emptyComposition)
  let currentAppearance: VisualEffectiveAppearance = resolveVisualEffectiveAppearance(currentSnapshot, currentComposition)
  let precompiled = new Map<string, Precompiled>()
  let unsubscribeSelection: (() => void) | undefined
  let unsubscribeComposition: (() => void) | undefined
  let disposed = false
  let trayHidden = false
  let hidden = false
  let compileCount = 0
  let compileFailures = 0
  let compileMs = 0
  let peakCompileMs = 0
  let lastFailure: VisualPresentationFailure | undefined

  function isReducedMotion(mount: MountInternal, snapshot: VisualSelectionSnapshot) {
    if (snapshot.reducedMotion) return true
    const local = mount.reducedMotion ?? options.reducedMotion
    if (typeof local === 'boolean') return local
    if (typeof local === 'function') {
      try {
        return Boolean(local())
      } catch {
        return false
      }
    }
    return false
  }

  function notifyFailure(failure: VisualPresentationFailure, mount?: MountInternal) {
    lastFailure = failure
    try {
      options.onError?.(failure)
    } catch {
      // Diagnostic consumers must not block presentation updates.
    }
    if (!mount) return
    try {
      mount.onError?.(failure)
    } catch {
      // Keep other mounts and selection commits alive.
    }
  }

  function setStatus(mount: MountInternal, next: VisualMountStatus) {
    if (statusKey(mount.status) !== statusKey(next)) {
      try {
        mount.onStatus?.(next)
      } catch {
        // Status observers are isolated from rendering.
      }
      try {
        options.onStatus?.(next)
      } catch {
        // Presenter-level observers are isolated too.
      }
    }
    mount.status = next
  }

  function activeStatus(entry: VisualEffectiveEntry, compiled: CompiledEffect | CompiledWidget, snapshot: VisualSelectionSnapshot, role?: VisualRoleName): VisualMountStatus {
    return Object.freeze({
      kind: 'active' as const,
      target: entry.target,
      reference: entry.reference ?? entry.target,
      ...(entry.plugin ? {plugin: entry.plugin} : {}),
      category: compiled.kind === 'effect' ? ('effects' as const) : ('widgets' as const),
      source: entry.source,
      revision: snapshot.revision,
      ...(role ? {role} : {})
    })
  }

  function fallbackStatus(target: string, reason: string, snapshot: VisualSelectionSnapshot, entry?: VisualEffectiveEntry, code?: string): VisualMountStatus {
    return Object.freeze({
      kind: 'fallback' as const,
      target,
      reason,
      revision: snapshot.revision,
      ...(entry?.reference ? {reference: entry.reference} : {}),
      ...(code ? {code} : {})
    })
  }

  function releaseExecutor(mount: MountInternal) {
    const executor = mount.executor
    if (!executor) return
    mount.executor = undefined
    visibilityPaused.delete(executor)
    try {
      executor.release()
    } catch {
      // A detached target may already have dropped its styles; its leases still release.
    }
  }

  function executorFailure(mount: MountInternal, error: VisualRuntimeError, context: {track?: string; target?: string; group?: string}) {
    const failure: VisualPresentationFailure = Object.freeze({
      phase: 'runtime',
      target: mount.target,
      ...(mount.entry?.reference ? {reference: mount.entry.reference} : {}),
      revision: currentSnapshot.revision,
      code: error.code,
      message: error.message,
      ...(error.detail ? {detail: error.detail} : {}),
      ...(context.track ? {track: context.track} : {}),
      retained: false
    })
    notifyFailure(failure, mount)
  }

  function createExecutor(mount: MountInternal, compiled: CompiledEffect, snapshot: VisualSelectionSnapshot) {
    const targets: Record<string, VisualTargetBinding> = {}
    for (const [name, binding] of mount.bindings) targets[name] = binding
    return createVisualEffectExecutor(compiled, {
      targets,
      mode: mount.mode ?? defaultMode,
      reducedMotion: isReducedMotion(mount, snapshot),
      scheduler,
      writerRegistry,
      ...(options.scope ? {scope: options.scope} : {}),
      ...(mount.durationMs === undefined ? {} : {durationMs: mount.durationMs}),
      onError: (error, context) => executorFailure(mount, error, context)
    })
  }

  function entryCompileParams(snapshot: VisualSelectionSnapshot, entry: VisualEffectiveEntry, appearance: VisualEffectiveAppearance): Readonly<Record<string, unknown>> | undefined {
    if (snapshot.resolvedParams && Object.hasOwn(snapshot.resolvedParams, entry.target)) return snapshot.resolvedParams[entry.target]
    return visualEffectiveTargetParams(appearance, entry.target) ?? appearance.params
  }

  function entrySignature(snapshot: VisualSelectionSnapshot, entry: VisualEffectiveEntry, params: Readonly<Record<string, unknown>> | undefined): string {
    const reference = entry.reference ?? entry.target
    return JSON.stringify([reference, entry.digest ?? '', entry.category, entry.plugin ?? '', params ?? null, snapshot.platform])
  }

  function compileSnapshot(snapshot: VisualSelectionSnapshot) {
    const result = new Map<string, Precompiled>()
    for (const entry of snapshot.entries) {
      if (entry.kind !== 'plugin' || (entry.category !== 'effects' && entry.category !== 'widgets')) continue
      const reference = entry.reference ?? entry.target
      const params = entryCompileParams(snapshot, entry, currentAppearance)
      const signature = entrySignature(snapshot, entry, params)
      const started = nowMs()
      compileCount++
      let item: Precompiled
      try {
        const extension = entry.plugin ? resolveExtension(entry.plugin, entry.digest) : undefined
        if (!extension) {
          item = {ok: false, reference, signature, code: 'manifest_unavailable', message: `Visual extension is not active: ${entry.plugin ?? 'unknown'}`}
        } else if (!entry.document) {
          item = {ok: false, reference, signature, code: 'invalid_document', message: 'Visual document is missing'}
        } else if (entry.category === 'effects') {
          item = {ok: true, reference, signature, sourceKey: visualSourceKey(extension, snapshot.platform), compiled: compileVisualEffect(entry.document, {manifest: extension.manifest, params})}
        } else {
          item = {ok: true, reference, signature, sourceKey: visualSourceKey(extension, snapshot.platform), compiled: compileVisualWidget(entry.document, {manifest: extension.manifest, params})}
        }
      } catch (error) {
        item = {ok: false, reference, signature, ...failureOf(error, 'compile_failed')}
      }
      const elapsed = Math.max(0, nowMs() - started)
      compileMs += elapsed
      if (elapsed > peakCompileMs) peakCompileMs = elapsed
      if (!item.ok) compileFailures++
      result.set(entry.target, item)
    }
    precompiled = result
    return result
  }

  function planFor(mount: MountInternal, snapshot: VisualSelectionSnapshot, changeKind: SelectionChangeKind): MountPlan {
    const entry = snapshot.byTarget[mount.target]
    if (!entry) return {kind: 'fallback', reason: 'not_selected'}
    if (entry.kind === 'off') return {kind: 'fallback', reason: 'off', entry}
    if (entry.kind === 'builtin') return {kind: 'fallback', reason: entry.reason ?? 'builtin', entry}
    if (entry.kind === 'host') return {kind: 'fallback', reason: entry.hostControl ? 'host_control' : 'host', entry}
    if (entry.category !== 'effects' && entry.category !== 'widgets') return {kind: 'fallback', reason: 'unsupported_entry', entry}
    if (entry.category === 'effects' && isReducedMotion(mount, snapshot)) return {kind: 'fallback', reason: 'reduced_motion', entry}
    const compiled = precompiled.get(entry.target)
    if (!compiled || !compiled.ok) {
      if (changeKind === 'commit' && mount.status.kind === 'active' && retainedSourceValid(mount, snapshot, resolveExtension)) return {kind: 'retain'}
      return {kind: 'fallback', reason: 'compile_failed', ...(compiled && !compiled.ok ? {code: compiled.code} : {}), entry}
    }
    if (compiled.compiled.kind === 'widget') return {kind: 'widget', entry, compiled: compiled.compiled, signature: compiled.signature, sourceKey: compiled.sourceKey}
    if (mount.role && compiled.compiled.match.role !== mount.role) return {kind: 'fallback', reason: 'role_mismatch', entry}
    const active = effectHasBoundTarget(compiled.compiled, mount.bindings)
    return {kind: 'effect', entry, compiled: compiled.compiled, signature: compiled.signature, sourceKey: compiled.sourceKey, active}
  }

  function reportCompileFailures(snapshot: VisualSelectionSnapshot, retained: ReadonlySet<string>) {
    for (const [target, result] of precompiled) {
      if (result.ok) continue
      const isRetained = retained.has(target)
      notifyFailure(
        Object.freeze({
          phase: 'compile' as const,
          target,
          reference: result.reference,
          revision: snapshot.revision,
          code: result.code,
          message: result.message,
          ...(result.detail ? {detail: result.detail} : {}),
          retained: isRetained
        })
      )
    }
  }

  function updateKeptMount(mount: MountInternal, plan: MountPlan, snapshot: VisualSelectionSnapshot) {
    if (plan.kind === 'effect') {
      mount.entry = plan.entry
      mount.compiled = plan.compiled
      mount.signature = plan.signature
      mount.sourceKey = plan.sourceKey
      if (plan.active) {
        mount.executor?.setReducedMotion(isReducedMotion(mount, snapshot))
        setStatus(mount, activeStatus(plan.entry, plan.compiled, snapshot, mount.role))
      } else {
        setStatus(mount, fallbackStatus(mount.target, 'no_targets', snapshot, plan.entry))
      }
      return
    }
    if (plan.kind === 'widget') {
      mount.entry = plan.entry
      mount.compiled = plan.compiled
      mount.signature = plan.signature
      mount.sourceKey = plan.sourceKey
      setStatus(mount, activeStatus(plan.entry, plan.compiled, snapshot, mount.role))
    }
  }

  function reportMountFailure(mount: MountInternal, error: unknown, entry: VisualEffectiveEntry, snapshot: VisualSelectionSnapshot) {
    const failure = failureOf(error, 'mount_failed')
    setStatus(mount, fallbackStatus(mount.target, 'mount_failed', snapshot, entry, failure.code))
    notifyFailure(
      Object.freeze({
        phase: 'runtime' as const,
        target: mount.target,
        reference: entry.reference,
        revision: snapshot.revision,
        code: failure.code,
        message: failure.message,
        ...(failure.detail ? {detail: failure.detail} : {}),
        retained: false
      }),
      mount
    )
  }

  function applyMountPlan(mount: MountInternal, plan: MountPlan, snapshot: VisualSelectionSnapshot) {
    if (plan.kind === 'fallback') {
      mount.entry = plan.entry
      mount.compiled = undefined
      mount.signature = undefined
      mount.sourceKey = undefined
      setStatus(mount, fallbackStatus(mount.target, plan.reason, snapshot, plan.entry, plan.code))
      return
    }
    if (plan.kind === 'widget') {
      mount.entry = plan.entry
      mount.compiled = plan.compiled
      mount.signature = plan.signature
      mount.sourceKey = plan.sourceKey
      setStatus(mount, activeStatus(plan.entry, plan.compiled, snapshot, mount.role))
      return
    }
    if (plan.kind !== 'effect') return
    mount.entry = plan.entry
    mount.compiled = plan.compiled
    mount.signature = plan.signature
    mount.sourceKey = plan.sourceKey
    if (!plan.active) {
      setStatus(mount, fallbackStatus(mount.target, 'no_targets', snapshot, plan.entry))
      return
    }
    try {
      mount.executor = createExecutor(mount, plan.compiled, snapshot)
      setStatus(mount, activeStatus(plan.entry, plan.compiled, snapshot, mount.role))
    } catch (error) {
      mount.executor = undefined
      reportMountFailure(mount, error, plan.entry, snapshot)
    }
  }

  function applySnapshot(snapshot: VisualSelectionSnapshot, changeKind: SelectionChangeKind) {
    currentAppearance = resolveVisualEffectiveAppearance(snapshot, currentComposition)
    compileSnapshot(snapshot)
    const plans = new Map<MountInternal, MountPlan>()
    const retained = new Set<string>()
    for (const mount of mounts) {
      const plan = planFor(mount, snapshot, changeKind)
      plans.set(mount, plan)
      if (plan.kind === 'retain') retained.add(mount.target)
    }
    reportCompileFailures(snapshot, retained)

    const keepExisting = new Map<MountInternal, boolean>()
    for (const mount of mounts) {
      const plan = plans.get(mount)!
      const keepEffect = plan.kind === 'effect' && mount.compiled?.kind === 'effect' && mount.signature === plan.signature && (plan.active ? Boolean(mount.executor) : !mount.executor && mount.status.kind === 'fallback' && mount.status.reason === 'no_targets')
      const keepWidget = plan.kind === 'widget' && mount.compiled?.kind === 'widget' && mount.signature === plan.signature && mount.status.kind === 'active'
      keepExisting.set(mount, keepEffect || keepWidget)
    }

    for (const mount of mounts) {
      const plan = plans.get(mount)!
      if (plan.kind === 'retain' || keepExisting.get(mount)) continue
      if (mount.executor) releaseExecutor(mount)
    }

    for (const mount of mounts) {
      const plan = plans.get(mount)!
      if (plan.kind === 'retain') continue
      if (keepExisting.get(mount)) updateKeptMount(mount, plan, snapshot)
      else applyMountPlan(mount, plan, snapshot)
    }
  }

  function updateBindings(mount: MountInternal, next: Map<string, VisualTargetBinding>) {
    if (mount.disposed) return
    const removed: string[] = []
    const changed: [string, VisualTargetBinding][] = []
    for (const name of mount.bindings.keys()) if (!next.has(name)) removed.push(name)
    for (const [name, binding] of next) if (mount.bindings.get(name) !== binding) changed.push([name, binding])
    if (removed.length === 0 && changed.length === 0) return
    mount.bindings.clear()
    for (const [name, binding] of next) mount.bindings.set(name, binding)
    if (mount.executor) {
      for (const name of removed) mount.executor.bindTarget(name, undefined)
      for (const [name, binding] of changed) mount.executor.bindTarget(name, binding)
    }
    if (mount.compiled?.kind !== 'effect') return
    const bound = effectHasBoundTarget(mount.compiled, mount.bindings)
    if (bound && !mount.executor && mount.status.kind === 'fallback' && mount.status.reason === 'no_targets') {
      try {
        mount.executor = createExecutor(mount, mount.compiled, currentSnapshot)
        setStatus(mount, activeStatus(mount.entry!, mount.compiled, currentSnapshot, mount.role))
      } catch (error) {
        reportMountFailure(mount, error, mount.entry!, currentSnapshot)
      }
      return
    }
    if (!bound && mount.executor) {
      releaseExecutor(mount)
      setStatus(mount, fallbackStatus(mount.target, 'no_targets', currentSnapshot, mount.entry))
    }
  }

  function createMount(input: VisualRoleMountOptions): VisualRoleMount {
    if (disposed) throw new Error('Visual presenter has been destroyed')
    const target = normalizeVisualTarget(input.target)
    if (!target) throw new TypeError(`Invalid visual presentation target: ${String(input.target)}`)
    const internal: MountInternal = {
      target,
      ...(input.role ? {role: input.role} : {}),
      ...(input.mode ? {mode: input.mode} : {}),
      ...(input.durationMs === undefined ? {} : {durationMs: input.durationMs}),
      ...(input.reducedMotion === undefined ? {} : {reducedMotion: input.reducedMotion}),
      ...(input.onStatus ? {onStatus: input.onStatus} : {}),
      ...(input.onError ? {onError: input.onError} : {}),
      bindings: copyBindings(input.targets),
      status: fallbackStatus(target, 'not_selected', currentSnapshot),
      disposed: false
    }
    const handle: VisualRoleMount = {
      target,
      get status() {
        return internal.status
      },
      get entry() {
        return internal.entry
      },
      get compiled() {
        return internal.compiled
      },
      get executor() {
        return internal.executor
      },
      get disposed() {
        return internal.disposed
      },
      bindTarget(name, binding) {
        if (internal.disposed) return
        const next = new Map(internal.bindings)
        if (binding) next.set(name, binding)
        else next.delete(name)
        updateBindings(internal, next)
      },
      setTargets(nextTargets) {
        if (internal.disposed) return
        updateBindings(internal, copyBindings(nextTargets))
      },
      dispose() {
        if (internal.disposed) return
        internal.disposed = true
        releaseExecutor(internal)
        mounts.delete(internal)
        handles.delete(internal)
        setStatus(internal, fallbackStatus(internal.target, 'disposed', currentSnapshot))
      }
    }
    mounts.add(internal)
    handles.set(internal, handle)
    const plan = planFor(internal, currentSnapshot, 'commit')
    if (plan.kind !== 'retain') applyMountPlan(internal, plan, currentSnapshot)
    reportMountPlanFailure(internal, plan, currentSnapshot)
    return handle
  }

  function reportMountPlanFailure(mount: MountInternal, plan: MountPlan, snapshot: VisualSelectionSnapshot) {
    if (plan.kind !== 'fallback' || plan.reason !== 'compile_failed' || !plan.entry) return
    const result = precompiled.get(mount.target)
    if (!result || result.ok) return
    try {
      mount.onError?.(
        Object.freeze({
          phase: 'compile' as const,
          target: mount.target,
          reference: result.reference,
          revision: snapshot.revision,
          code: result.code,
          message: result.message,
          ...(result.detail ? {detail: result.detail} : {}),
          retained: false
        })
      )
    } catch {
      // Mount diagnostics stay isolated from the mount lifecycle.
    }
  }

  function syncHidden(nextHidden: boolean) {
    if (disposed || nextHidden === hidden) return
    hidden = nextHidden
    if (hidden) {
      for (const mount of mounts) {
        const executor = mount.executor
        if (!executor || executor.released) continue
        if (!executor.stats().playing) continue
        try {
          executor.pause()
          visibilityPaused.add(executor)
        } catch {
          // A target disposed during hide must not block the rest.
        }
      }
      return
    }
    for (const executor of [...visibilityPaused]) {
      visibilityPaused.delete(executor)
      if (executor.released || !executor.stats().paused) continue
      try {
        executor.resume()
      } catch {
        // Ignore executors whose target went away while hidden.
      }
    }
  }

  function onVisibilityChange() {
    if (disposed) return
    const documentHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
    if (!documentHidden) trayHidden = false
    syncHidden(documentHidden || trayHidden)
  }

  const onTrayHide: EventListener = () => {
    trayHidden = true
    syncHidden(true)
  }

  const onTrayWake: EventListener = () => {
    trayHidden = false
    syncHidden(typeof document !== 'undefined' && document.visibilityState === 'hidden')
  }

  function onSelection(snapshot: VisualSelectionSnapshot, change: {readonly kind: SelectionChangeKind}) {
    if (disposed) return
    currentSnapshot = snapshot
    applySnapshot(snapshot, change.kind)
  }

  function refreshAppearanceParams() {
    if (disposed) return
    currentAppearance = resolveVisualEffectiveAppearance(currentSnapshot, currentComposition)
    for (const mount of mounts) {
      if (!mount.entry || !mount.compiled) continue
      const params = entryCompileParams(currentSnapshot, mount.entry, currentAppearance)
      syncCompiledParamResolutions(mount.compiled, params)
      const nextSignature = entrySignature(currentSnapshot, mount.entry, params)
      const changed = mount.signature !== nextSignature
      mount.signature = nextSignature
      if (changed && mount.executor && !mount.executor.released) {
        const stats = mount.executor.stats()
        if (!stats.playing && (stats.paused || stats.samples > 0)) {
          try {
            mount.executor.repaint()
          } catch {
            // Ignore repaint failures on detached targets.
          }
        }
      }
    }
    for (const [target, result] of precompiled) {
      if (!result.ok) continue
      const entry = currentSnapshot.byTarget[target]
      if (!entry) continue
      const params = entryCompileParams(currentSnapshot, entry, currentAppearance)
      syncCompiledParamResolutions(result.compiled, params)
      precompiled.set(target, {...result, signature: entrySignature(currentSnapshot, entry, params)})
    }
  }

  // A host-provided snapshot is immutable for a window-scoped presenter; the
  // application presenters subscribe before compiling the initial snapshot so
  // an update cannot slip between reading the selection and listening.
  if (!fixedSnapshot) {
    unsubscribeSelection = subscribeVisualSelection(onSelection)
    currentSnapshot = getVisualSelection()
  }
  if (liveComposition) {
    unsubscribeComposition = subscribeVisualComposition(() => {
      if (disposed) return
      const next = getVisualComposition()
      if (next === currentComposition) return
      currentComposition = next
      refreshAppearanceParams()
    })
    currentComposition = getVisualComposition()
    currentAppearance = resolveVisualEffectiveAppearance(currentSnapshot, currentComposition)
  }
  visibilityTarget?.addEventListener?.('visibilitychange', onVisibilityChange)
  windowTarget?.addEventListener?.('bm-main-tray', onTrayHide)
  windowTarget?.addEventListener?.('pagehide', onTrayHide)
  windowTarget?.addEventListener?.('bm-main-recall', onTrayWake)
  windowTarget?.addEventListener?.('pageshow', onTrayWake)
  applySnapshot(currentSnapshot, 'commit')

  const presenter: VisualPresenter = {
    get disposed() {
      return disposed
    },
    get revision() {
      return currentSnapshot.revision
    },
    get snapshot() {
      return currentSnapshot
    },
    mount: createMount,
    refresh() {
      if (disposed) return
      currentSnapshot = fixedSnapshot ?? getVisualSelection()
      currentComposition = liveComposition ? getVisualComposition() : (fixedComposition ?? emptyComposition)
      applySnapshot(currentSnapshot, 'commit')
    },
    destroy() {
      if (disposed) return
      disposed = true
      unsubscribeSelection?.()
      unsubscribeSelection = undefined
      unsubscribeComposition?.()
      unsubscribeComposition = undefined
      visibilityTarget?.removeEventListener?.('visibilitychange', onVisibilityChange)
      windowTarget?.removeEventListener?.('bm-main-tray', onTrayHide)
      windowTarget?.removeEventListener?.('pagehide', onTrayHide)
      windowTarget?.removeEventListener?.('bm-main-recall', onTrayWake)
      windowTarget?.removeEventListener?.('pageshow', onTrayWake)
      for (const mount of [...mounts]) {
        mount.disposed = true
        releaseExecutor(mount)
        setStatus(mount, fallbackStatus(mount.target, 'disposed', currentSnapshot))
      }
      mounts.clear()
      handles.clear()
      visibilityPaused.clear()
    },
    stats() {
      let active = 0
      let fallback = 0
      let compiled = 0
      let budget = EMPTY_BUDGET
      const executors: VisualExecutorStats[] = []
      for (const mount of mounts) {
        if (mount.disposed) continue
        if (mount.status.kind === 'active') active++
        else fallback++
        if (mount.compiled && mount.status.kind === 'active') {
          compiled++
          budget = addBudget(budget, entryBudget(mount.compiled))
        }
        if (mount.executor) executors.push(mount.executor.stats())
      }
      return Object.freeze({
        revision: currentSnapshot.revision,
        mounts: mounts.size,
        active,
        fallback,
        compiled,
        compileCount,
        compileFailures,
        compileMs,
        peakCompileMs,
        budget,
        scheduler: scheduler.getStats(),
        executors: Object.freeze(executors),
        hidden,
        ...(lastFailure ? {lastFailure} : {})
      })
    },
    getMounts() {
      return [...mounts].map(mount => handles.get(mount)!).filter(Boolean)
    }
  }

  return presenter
}
