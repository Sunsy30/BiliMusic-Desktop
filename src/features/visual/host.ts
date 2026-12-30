import {invoke, isTauri} from '@tauri-apps/api/core'
import {accountEpoch} from '../../services/accountScope'
import {assessCapabilityAccess, executeWithCapabilityGuard} from '../../domain/capabilitySelection'
import {subscribeMediaQuery} from '../../shared/subscribeMediaQuery'
import {
  buildVisualCatalog,
  collectTransitiveVisualReferences,
  emptyVisualIntents,
  emptyVisualSelection,
  normalizeVisualIntents,
  normalizeVisualTarget,
  parseVisualReference,
  resolveVisualSelection,
  visualIntentPluginReferences,
  withVisualPreference,
  type VisualCatalog,
  type VisualCategory,
  type VisualChoice,
  type VisualContributionRecord,
  type VisualDocumentInput,
  type VisualEffectiveEntry,
  type VisualExtension,
  type VisualIntents,
  type VisualResolutionContext,
  type VisualSelectionSnapshot,
  type VisualSource,
  type VisualUnavailableReason
} from './rules'
import {getVisualBuiltinLayout} from './layout'
import {isVisualFloatingWindowName, normalizeVisualWindow, resolveVisualDeviceContext, VISUAL_DEVICE_MAIN_WINDOW, VISUAL_DEVICE_FLOATING_WINDOW} from './device'
import {commitVisualState, commitVisualStateAsync, configureVisualStateStore, getVisualState} from './storage'
import {normalizeVisualComposition, type VisualComposition} from './compositionModel'
import {createBuiltinDefaultDraft, createBuiltinTargetRestoreDraft, lockVisualLegacyParamOwners} from './composition'

export type VisualPreferenceScope = 'region' | 'device' | 'global'
export type VisualPreferenceInput = {readonly target: string; readonly choice: unknown; readonly scope?: VisualPreferenceScope; readonly device?: string; readonly window?: string}
export type VisualPreferenceClearInput = {readonly target: string; readonly scope?: VisualPreferenceScope; readonly device?: string; readonly window?: string}
export type VisualRestoreBuiltinInput = {
  readonly target: string
  readonly device?: string
  readonly window?: string
  /** Optional open-session guards. When provided, a stale selection revision,
   * storage revision or account epoch rejects the restore before writing. */
  readonly expectedSelectionRevision?: number
  readonly expectedStateRevision?: number
  readonly expectedAccountEpoch?: number
  /** When true, also clears extension theme overrides, boot cache and icon theme
   * selection atomically after the built-in composition transaction commits. */
  readonly resetAppearance?: boolean
}
export type VisualRestoreBuiltinResult = {readonly ok: true; readonly snapshot: VisualSelectionSnapshot} | {readonly ok: false; readonly reason: string}
export type VisualHostContextInput = Partial<Pick<VisualResolutionContext, 'platform' | 'device' | 'window' | 'reducedMotion' | 'protectedTargets'>> & {readonly deviceHint?: string}
export type VisualDocumentLoader = (request: {readonly pluginId: string; readonly digest: string; readonly category: VisualCategory; readonly id: string}) => Promise<VisualDocumentInput>
export type VisualHostOptions = {readonly storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>; readonly loadDocument?: VisualDocumentLoader; readonly window?: string; readonly platform?: string; readonly device?: string; readonly readOnly?: boolean}
export type VisualHostChangeKind = 'commit' | 'invalidate' | 'dispose'
export type VisualHostChange = {readonly kind: VisualHostChangeKind; readonly reason: string; readonly previous?: VisualSelectionSnapshot}
export type VisualSelectionListener = (snapshot: VisualSelectionSnapshot, change: VisualHostChange) => void
export type PreparedVisualSelection = ({readonly ok: true; readonly snapshot: VisualSelectionSnapshot} | {readonly ok: false; readonly reason: string}) & {readonly dispose: () => void}
export type VisualPrepareInput = {
  readonly intents?: VisualIntents
  readonly composition?: VisualComposition
  readonly context?: VisualHostContextInput
  /** Open-session baseline. Async preparation and commit stay bound to the
   * selection/storage revision and account the editor opened with instead of
   * silently capturing a newer revision and masking a concurrent change. */
  readonly baseRevision?: number
  readonly baseStateRevision?: number
  readonly expectedAccountEpoch?: number
}

type InternalPrepared = {
  readonly ok: boolean
  readonly snapshot?: VisualSelectionSnapshot
  readonly reason?: string
  readonly generation: number
  readonly session: number
  readonly epoch: number
  readonly baseRevision: number
  readonly baseStateRevision: number
  readonly composition?: VisualComposition
  canceled: boolean
  failureReason?: string
}

type CacheEntry = {
  readonly reference: string
  readonly plugin: string
  readonly digest: string
  readonly auth: string
  readonly category: VisualCategory
  readonly id: string
  readonly document: unknown
}

const state: {
  initialized: boolean
  customLoader: VisualDocumentLoader | undefined
  extensions: readonly VisualExtension[]
  platform: string
  device: string
  configuredDevice: string | undefined
  window: string
  reducedMotionMedia: boolean
  reducedMotionOverride: boolean | undefined
  protectedTargets: readonly string[]
  intents: VisualIntents
  revision: number
  generation: number
  session: number
  sessionEpoch: number
  current: VisualSelectionSnapshot
  cache: Map<string, CacheEntry>
  listeners: Set<VisualSelectionListener>
  prepareEnabled: boolean
  installToken: number
  stopMedia: (() => void) | undefined
  media: MediaQueryList | undefined
} = {
  initialized: false,
  customLoader: undefined,
  extensions: [],
  platform: 'linux',
  device: 'desktop',
  configuredDevice: undefined,
  window: VISUAL_DEVICE_MAIN_WINDOW,
  reducedMotionMedia: false,
  reducedMotionOverride: undefined,
  protectedTargets: [],
  intents: emptyVisualIntents(),
  revision: 0,
  generation: 0,
  session: 0,
  sessionEpoch: 0,
  current: emptyVisualSelection(emptyVisualIntents(), {platform: 'linux', device: 'desktop'}),
  cache: new Map(),
  listeners: new Set(),
  prepareEnabled: true,
  installToken: 0,
  stopMedia: undefined,
  media: undefined
}

const preparedInternals = new WeakMap<object, InternalPrepared>()
let prepareChain: Promise<void> = Promise.resolve()
let installCounter = 0

function mediaPreference() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)')
  } catch {
    return undefined
  }
}

function compareText(left: string, right: string) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function compareExtension(left: VisualExtension, right: VisualExtension) {
  return compareText(left.manifest.id, right.manifest.id) || compareText(left.digest ?? '', right.digest ?? '')
}

function normalizeProtectedTargets(targets: unknown): string[] {
  if (!Array.isArray(targets)) return []
  const result = new Set<string>()
  for (const target of targets) {
    if (typeof target !== 'string') continue
    if (target === '*') {
      result.add('*')
      continue
    }
    const normalized = normalizeVisualTarget(target)
    if (normalized) result.add(normalized)
  }
  return [...result].sort(compareText)
}

function normalizeExtensions(value: unknown): VisualExtension[] {
  if (!Array.isArray(value)) return []
  const items: VisualExtension[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const candidate = item as VisualExtension
    if (!candidate.manifest || typeof candidate.manifest !== 'object' || typeof candidate.manifest.id !== 'string' || typeof candidate.manifest.version !== 'string') continue
    items.push(candidate)
  }
  return items.sort(compareExtension)
}

function extensionDigest(extension: VisualExtension) {
  return typeof extension.digest === 'string' && extension.digest ? extension.digest : extension.manifest.version
}

function contextFromState(): Required<Pick<VisualResolutionContext, 'platform' | 'device' | 'reducedMotion'>> & {readonly window: string; readonly protectedTargets: readonly string[]} {
  return {
    platform: state.platform,
    device: state.device,
    window: state.window,
    reducedMotion: state.reducedMotionOverride ?? state.reducedMotionMedia,
    protectedTargets: state.protectedTargets
  }
}

function ensureInitialized() {
  if (state.initialized) return
  state.initialized = true
  state.sessionEpoch = accountEpoch()
  state.intents = getVisualState().intents
  state.current = emptyVisualSelection(state.intents, contextFromState(), state.revision)
}

function notify(snapshot: VisualSelectionSnapshot, change: VisualHostChange) {
  for (const listener of [...state.listeners]) {
    try {
      listener(snapshot, change)
    } catch {
      // One listener must not block selection commits or other consumers.
    }
  }
}

function selectionKey(snapshot: VisualSelectionSnapshot) {
  return JSON.stringify({
    platform: snapshot.platform,
    device: snapshot.device,
    window: snapshot.window,
    reducedMotion: snapshot.reducedMotion,
    intents: snapshot.intents,
    preset: snapshot.preset
      ? {
          reference: snapshot.preset.reference,
          digest: snapshot.preset.digest,
          params: snapshot.preset.params,
          ...(snapshot.preset.options ? {options: snapshot.preset.options} : {}),
          layout: snapshot.preset.layout,
          bindings: snapshot.preset.bindings
        }
      : undefined,
    entries: snapshot.entries.map(entry => ({
      target: entry.target,
      kind: entry.kind,
      source: entry.source,
      reason: entry.reason,
      reference: entry.reference,
      plugin: entry.plugin,
      category: entry.category,
      id: entry.id,
      title: entry.title,
      digest: entry.digest,
      base: entry.base,
      builtin: entry.builtin,
      hostControl: entry.hostControl,
      route: entry.route,
      document: entry.document
    })),
    components: snapshot.components
      ? Object.values(snapshot.components).map(entry => ({
          reference: entry.reference,
          source: entry.source,
          plugin: entry.plugin,
          id: entry.id,
          title: entry.title,
          digest: entry.digest,
          document: entry.document
        }))
      : undefined,
    conflicts: snapshot.conflicts
  })
}

function stillCurrent(generation: number, session: number, epoch: number) {
  return state.generation === generation && state.session === session && accountEpoch() === epoch
}

function withRevision(snapshot: VisualSelectionSnapshot, revision: number): VisualSelectionSnapshot {
  if (snapshot.revision === revision) return snapshot
  return Object.freeze({...snapshot, revision})
}

function lockLegacyOwnersForSelection(composition: VisualComposition): VisualComposition {
  const snapshot = state.current
  return lockVisualLegacyParamOwners(snapshot, composition, {
    context: {
      platform: snapshot.platform,
      device: snapshot.device,
      ...(snapshot.window ? {window: snapshot.window} : {})
    }
  })
}

function publish(snapshot: VisualSelectionSnapshot, change: VisualHostChange, force = false) {
  const previous = state.current
  if (!force && selectionKey(previous) === selectionKey(snapshot)) return false
  state.revision += 1
  const next = withRevision(snapshot, state.revision)
  state.current = next
  notify(next, {...change, previous})
  return true
}

function syncSessionEpoch() {
  const epoch = accountEpoch()
  if (state.sessionEpoch === epoch) return false
  state.sessionEpoch = epoch
  state.cache.clear()
  state.generation += 1
  state.session += 1
  state.extensions = []
  const empty = emptyVisualSelection(state.intents, contextFromState(), state.revision + 1)
  publish(empty, {kind: 'invalidate', reason: 'account_changed'}, true)
  return true
}

function extensionAuth(extension: VisualExtension) {
  const grants = (extension.grants ?? []).map(grant => JSON.stringify([grant.name, grant.scope ?? null])).sort(compareText)
  return `${extensionDigest(extension)}|${grants.join(',')}`
}

function cacheKey(plugin: string, auth: string, category: VisualCategory, id: string) {
  return `${plugin}|${auth}|${category}|${id}`
}

function cacheDocuments() {
  const documents = new Map<string, VisualDocumentInput>()
  for (const entry of state.cache.values()) documents.set(entry.reference, {digest: entry.digest, document: entry.document})
  return documents
}

function pruneCache() {
  const active = new Map(state.extensions.map(extension => [extension.manifest.id, extensionAuth(extension)]))
  for (const [key, entry] of [...state.cache]) {
    if (active.get(entry.plugin) !== entry.auth) state.cache.delete(key)
  }
}

async function defaultLoader(request: {pluginId: string; digest: string; category: VisualCategory; id: string}): Promise<VisualDocumentInput> {
  const expectedAccountSession = await invoke<string>('account_session')
  const view = await invoke<{digest?: unknown; document?: unknown}>('extension_visual_document', {
    pluginId: request.pluginId,
    digest: request.digest,
    category: request.category,
    id: request.id,
    expectedAccountSession
  })
  if (!view || typeof view !== 'object' || !('document' in view)) throw Object.assign(new Error('Invalid visual document response'), {code: 'invalid_argument'})
  const digest = typeof view.digest === 'string' ? view.digest : request.digest
  if (digest !== request.digest) throw Object.assign(new Error('Plugin visual document is stale'), {code: 'stale_context'})
  return {digest, document: view.document}
}

async function loadDocumentFor(extension: VisualExtension, category: VisualCategory, id: string, generation: number, session: number, epoch: number): Promise<VisualDocumentInput> {
  const plugin = extension.manifest.id
  const digest = extensionDigest(extension)
  const auth = extensionAuth(extension)
  const key = cacheKey(plugin, auth, category, id)
  const cached = state.cache.get(key)
  if (cached) return {digest: cached.digest, document: cached.document}
  const loader = state.customLoader ?? defaultLoader
  const result = await loader({pluginId: plugin, digest, category, id})
  if (!stillCurrent(generation, session, epoch)) throw Object.assign(new Error('Selection context changed'), {code: 'stale_context'})
  if (!result || typeof result !== 'object' || !('document' in result)) throw Object.assign(new Error('Invalid visual document'), {code: 'invalid_argument'})
  const resultDigest = typeof result.digest === 'string' && result.digest ? result.digest : digest
  if (resultDigest !== digest) throw Object.assign(new Error('Plugin visual document is stale'), {code: 'stale_context'})
  if (state.cache.size < 512) {
    state.cache.set(key, {
      reference: `${plugin}/${category}/${id}`,
      plugin,
      digest: resultDigest,
      auth,
      category,
      id,
      document: result.document
    })
  }
  return {digest: resultDigest, document: result.document}
}

async function loadSelectionDocuments(intents: VisualIntents, extensions: readonly VisualExtension[], context: VisualResolutionContext, generation: number, session: number, epoch: number) {
  const extensionMap = new Map(extensions.map(extension => [extension.manifest.id, extension]))
  const documents = new Map<string, VisualDocumentInput>()
  const queued = new Set<string>()
  const queue: string[] = []
  const enqueue = (reference: string) => {
    if (queued.has(reference) || queued.size >= 512) return
    queued.add(reference)
    queue.push(reference)
  }
  for (const reference of visualIntentPluginReferences(intents, context)) enqueue(reference)
  while (queue.length) {
    const reference = queue.shift()!
    const parsed = parseVisualReference(reference)
    if (!parsed || parsed.kind !== 'plugin') continue
    const extension = extensionMap.get(parsed.namespace)
    if (!extension || !contributionLoadable(extension, parsed, context.platform)) continue
    const loaded = await loadSelectionDocument(extension, parsed, generation, session, epoch)
    if (!loaded) continue
    documents.set(reference, loaded)
    enqueueTransitiveReferences(extension, parsed.category, loaded.document, context.platform, enqueue)
  }
  return documents
}

type PluginVisualReference = Extract<NonNullable<ReturnType<typeof parseVisualReference>>, {kind: 'plugin'}>

function contributionLoadable(extension: VisualExtension, parsed: PluginVisualReference, platform: string) {
  if (!declaredContribution(extension, parsed.category, parsed.id)) return false
  const platforms = extension.manifest.platforms
  return !Array.isArray(platforms) || platforms.includes(platform)
}

function enqueueTransitiveReferences(extension: VisualExtension, category: VisualCategory, document: unknown, platform: string, enqueue: (reference: string) => void) {
  if (category === 'effects' || !document || typeof document !== 'object' || Array.isArray(document)) return
  for (const child of collectTransitiveVisualReferences(category, document as Record<string, unknown>, platform)) {
    if (transitiveReferenceAllowed(extension, category, child, platform)) enqueue(child)
  }
}

function transitiveReferenceAllowed(extension: VisualExtension, parentCategory: VisualCategory, reference: string, platform: string) {
  const parsed = parseVisualReference(reference)
  if (!parsed || parsed.kind !== 'plugin') return false
  if (parentCategory === 'presets') {
    if (parsed.category !== 'layouts' && parsed.category !== 'effects' && parsed.category !== 'widgets') return false
  } else if (parentCategory === 'layouts' || parentCategory === 'widgets') {
    if (parsed.category !== 'widgets' && parsed.category !== 'effects') return false
  } else return false
  if (parsed.namespace === extension.manifest.id) return true
  const dependency = extension.manifest.dependencies?.find(entry => entry.id === parsed.namespace)
  return Boolean(dependency && (!dependency.platforms || dependency.platforms.includes(platform)))
}

function declaredContribution(extension: VisualExtension, category: VisualCategory, id: string) {
  const contributions = extension.manifest.contributes?.[category]
  if (!Array.isArray(contributions)) return false
  return (contributions as unknown[]).some(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    return (item as {id?: unknown}).id === id
  })
}

function errorCode(error: unknown) {
  if (!error || typeof error !== 'object' || !('code' in error)) return ''
  return String((error as {code?: unknown}).code)
}

async function loadSelectionDocument(extension: VisualExtension, parsed: Extract<ReturnType<typeof parseVisualReference>, {kind: 'plugin'}>, generation: number, session: number, epoch: number): Promise<VisualDocumentInput | undefined> {
  try {
    return await loadDocumentFor(extension, parsed.category, parsed.id, generation, session, epoch)
  } catch (error) {
    const code = errorCode(error)
    if (code === 'stale_context' || code === 'cancelled') throw error
    if (code === 'not_found') return undefined
    throw Object.assign(new Error('Visual document load failed'), {code: 'load_failed'})
  }
}

async function buildPrepared(intents: VisualIntents, extensions: readonly VisualExtension[], context: VisualResolutionContext, baseRevision: number, baseStateRevision: number, generation: number, session: number, epoch: number, composition?: VisualComposition): Promise<InternalPrepared> {
  const base = {generation, session, epoch, baseRevision, baseStateRevision, ...(composition !== undefined ? {composition} : {}), canceled: false}
  try {
    const documents = await loadSelectionDocuments(intents, extensions, context, generation, session, epoch)
    if (!stillCurrent(generation, session, epoch)) return {...base, ok: false, reason: 'stale_context'}
    const snapshot = resolveVisualSelection({intents, extensions, documents, context, revision: baseRevision + 1})
    return {...base, ok: true, snapshot}
  } catch (error) {
    const code = errorCode(error)
    const reason = code === 'stale_context' || code === 'cancelled' ? code : code || 'load_failed'
    return {...base, ok: false, reason}
  }
}

function publicPrepared(internal: InternalPrepared): PreparedVisualSelection {
  const base = internal.ok && internal.snapshot ? {ok: true as const, snapshot: internal.snapshot} : {ok: false as const, reason: internal.reason ?? 'unavailable'}
  const prepared = Object.freeze({
    ...base,
    dispose: () => {
      internal.canceled = true
    }
  }) as PreparedVisualSelection
  preparedInternals.set(prepared, internal)
  return prepared
}

function commitInternal(internal: InternalPrepared, reason: string, kind: VisualHostChangeKind = 'commit'): {readonly ok: boolean; readonly reason?: string} {
  if (!internal.ok || !internal.snapshot || internal.canceled) return {ok: false, reason: internal.reason ?? 'unavailable'}
  if (state.generation !== internal.generation || state.session !== internal.session || accountEpoch() !== internal.epoch || state.revision !== internal.baseRevision) return {ok: false, reason: 'stale_context'}
  const snapshot = internal.snapshot
  const intentsChanged = JSON.stringify(state.intents) !== JSON.stringify(snapshot.intents)
  const currentComposition = getVisualState().composition
  const nextComposition = lockLegacyOwnersForSelection(internal.composition ?? currentComposition)
  const compositionChanged = JSON.stringify(nextComposition) !== JSON.stringify(currentComposition)
  if (intentsChanged || compositionChanged) {
    const nextIntents = normalizeVisualIntents(snapshot.intents)
    const committed = commitVisualState({
      baseRevision: internal.baseStateRevision,
      ...(intentsChanged ? {intents: nextIntents} : {}),
      ...(compositionChanged ? {composition: nextComposition} : {})
    })
    if (!committed.ok) {
      internal.failureReason = committed.reason
      return {ok: false, reason: committed.reason}
    }
    state.intents = committed.state.intents
  }
  const previous = state.current
  state.revision += 1
  const next = snapshot.revision === state.revision ? snapshot : withRevision(snapshot, state.revision)
  state.current = next
  notify(next, {kind, reason, previous})
  return {ok: true}
}

async function commitInternalAsync(internal: InternalPrepared, reason: string, kind: VisualHostChangeKind = 'commit'): Promise<{readonly ok: boolean; readonly reason?: string}> {
  if (!internal.ok || !internal.snapshot || internal.canceled) {
    const failure = internal.reason ?? 'unavailable'
    internal.failureReason = failure
    return {ok: false, reason: failure}
  }
  if (state.generation !== internal.generation || state.session !== internal.session || accountEpoch() !== internal.epoch || state.revision !== internal.baseRevision) {
    internal.failureReason = 'stale_context'
    return {ok: false, reason: 'stale_context'}
  }
  const snapshot = internal.snapshot
  const intentsChanged = JSON.stringify(state.intents) !== JSON.stringify(snapshot.intents)
  const currentComposition = getVisualState().composition
  const nextComposition = lockLegacyOwnersForSelection(internal.composition ?? currentComposition)
  const compositionChanged = JSON.stringify(nextComposition) !== JSON.stringify(currentComposition)
  if (intentsChanged || compositionChanged) {
    const nextIntents = normalizeVisualIntents(snapshot.intents)
    const committed = await commitVisualStateAsync({
      baseRevision: internal.baseStateRevision,
      ...(intentsChanged ? {intents: nextIntents} : {}),
      ...(compositionChanged ? {composition: nextComposition} : {}),
      expectedAccountEpoch: internal.epoch,
      validate: () => !internal.canceled && state.generation === internal.generation && state.session === internal.session && state.revision === internal.baseRevision && accountEpoch() === internal.epoch
    })
    if (!committed.ok) {
      internal.failureReason = committed.reason
      return {ok: false, reason: committed.reason}
    }
    if (internal.canceled || state.generation !== internal.generation || state.session !== internal.session || accountEpoch() !== internal.epoch || state.revision !== internal.baseRevision) return {ok: false, reason: 'stale_context'}
    state.intents = committed.state.intents
  }
  const previous = state.current
  state.revision += 1
  const next = snapshot.revision === state.revision ? snapshot : withRevision(snapshot, state.revision)
  state.current = next
  notify(next, {kind, reason, previous})
  return {ok: true}
}

function commitPrepared(prepared: PreparedVisualSelection, reason: string, kind: VisualHostChangeKind = 'commit'): {readonly ok: boolean; readonly reason?: string} {
  ensureInitialized()
  if (!prepared || typeof prepared !== 'object') return {ok: false, reason: 'invalid_argument'}
  const internal = preparedInternals.get(prepared)
  if (!internal) return {ok: false, reason: 'invalid_argument'}
  return commitInternal(internal, reason, kind)
}

async function commitPreparedAsync(prepared: PreparedVisualSelection, reason: string, kind: VisualHostChangeKind = 'commit'): Promise<{readonly ok: boolean; readonly reason?: string}> {
  ensureInitialized()
  if (!prepared || typeof prepared !== 'object') return {ok: false, reason: 'invalid_argument'}
  const internal = preparedInternals.get(prepared)
  if (!internal) return {ok: false, reason: 'invalid_argument'}
  return commitInternalAsync(internal, reason, kind)
}

async function applyCurrentSelection(reason: string) {
  if (!state.prepareEnabled) return false
  ensureInitialized()
  const generation = state.generation
  const session = state.session
  const epoch = accountEpoch()
  const baseRevision = state.revision
  const baseStateRevision = getVisualState().revision
  const intents = state.intents
  const context = contextFromState()
  const extensions = state.extensions
  const usable = () => state.generation === generation && state.session === session && accountEpoch() === epoch && state.revision === baseRevision
  try {
    const outcome = await executeWithCapabilityGuard({
      checkBefore: () => assessCapabilityAccess({available: true, authorized: true, executionValid: usable()}),
      checkAfter: () => assessCapabilityAccess({available: true, authorized: true, executionValid: usable()}),
      run: () => buildPrepared(intents, extensions, context, baseRevision, baseStateRevision, generation, session, epoch),
      commit: candidate => {
        if (candidate.ok) commitInternal(candidate, reason, 'commit')
      }
    })
    return outcome.committed
  } catch {
    return false
  }
}

function schedulePrepare(reason: string) {
  if (!state.prepareEnabled) return Promise.resolve(state.current)
  const run = prepareChain.then(
    () => applyCurrentSelection(reason),
    () => applyCurrentSelection(reason)
  )
  prepareChain = run.then(
    () => undefined,
    () => undefined
  )
  return prepareChain.then(() => state.current)
}

function extensionSignature(extensions: readonly VisualExtension[], context: ReturnType<typeof contextFromState>) {
  return JSON.stringify([
    extensions.map(extension => [extension.manifest.id, extensionDigest(extension), extension.manifest.version, extension.grants ?? null, extension.manifest.contributes ?? null, extension.manifest.dependencies ?? null, extension.manifest.platforms ?? null, extension.manifest.permissions ?? null]),
    context.platform,
    context.device,
    context.window,
    context.reducedMotion,
    context.protectedTargets
  ])
}

function collectDocumentRequiredActions(value: unknown, actions: Map<string, string>) {
  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return
    const record = node as Record<string, unknown>
    if (record.type === 'region' && typeof record.id === 'string' && typeof record.requiredAction === 'string') actions.set(record.id, record.requiredAction)
    if (Array.isArray(record.children)) for (const child of record.children) visit(child)
  }
  visit(value)
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- Required-action extraction covers plugin layouts and built-in layout entries in one validation helper.
function collectRequiredActions(entries: readonly VisualEffectiveEntry[]) {
  const actions = new Map<string, string>()
  for (const entry of entries) {
    if (entry.kind === 'plugin' && entry.category === 'layouts' && entry.document) {
      collectDocumentRequiredActions(entry.document.root, actions)
      if (Array.isArray(entry.document.breakpoints)) {
        for (const point of entry.document.breakpoints) if (point && typeof point === 'object') collectDocumentRequiredActions((point as Record<string, unknown>).root, actions)
      }
      continue
    }
    if (entry.kind === 'builtin' && entry.builtin) {
      const record = getVisualBuiltinLayout(entry.builtin.surface, entry.builtin.version)
      for (const region of record?.regions ?? []) if (region.requiredAction) actions.set(region.id, region.requiredAction)
    }
  }
  return actions
}

function hostEntryInvalid(entry: VisualEffectiveEntry, requiredAction: string | undefined) {
  const parsed = entry.reference ? parseVisualReference(entry.reference) : undefined
  if (!parsed || parsed.kind !== 'host') return true
  return Boolean(requiredAction && parsed.id !== requiredAction)
}

function pluginEntryInvalid(entry: VisualEffectiveEntry, catalog: ReturnType<typeof buildVisualCatalog>, requiredAction: string | undefined) {
  const parsed = entry.reference ? parseVisualReference(entry.reference) : undefined
  if (!parsed || parsed.kind !== 'plugin' || requiredAction) return true
  const assessment = catalog.assess(parsed.reference)
  if (!assessment.ok) return true
  const record: VisualContributionRecord = assessment.record
  if (entry.target.startsWith('layout:') && record.document.surface !== entry.target.slice(7)) return true
  return Boolean(catalog.context.reducedMotion && record.category === 'effects')
}

function entryInvalid(entry: VisualEffectiveEntry, catalog: ReturnType<typeof buildVisualCatalog>, requiredActions: ReadonlyMap<string, string>, presetValid: boolean) {
  if (entry.kind === 'off' || entry.kind === 'builtin') return false
  if (catalog.context.protectedTargets.includes(entry.target) || catalog.context.protectedTargets.includes('*')) return true
  if (entry.source === 'preset' && !presetValid) return true
  const requiredAction = entry.target.startsWith('region:') ? requiredActions.get(entry.target.slice(7)) : undefined
  if (entry.kind === 'host') return hostEntryInvalid(entry, requiredAction)
  return pluginEntryInvalid(entry, catalog, requiredAction)
}

function currentEntriesInvalid(extensions: readonly VisualExtension[], context: ReturnType<typeof contextFromState>) {
  const entries = state.current.entries
  if (!entries.some(entry => entry.kind === 'plugin' || entry.kind === 'host')) return false
  const catalog = buildVisualCatalog({extensions, documents: cacheDocuments(), context})
  const requiredActions = collectRequiredActions(entries)
  const presetEntry = state.current.byTarget['preset']
  let presetValid = true
  if (presetEntry?.kind === 'plugin') presetValid = Boolean(presetEntry.reference && catalog.assess(presetEntry.reference).ok)
  return entries.some(entry => entryInvalid(entry, catalog, requiredActions, presetValid))
}

export function installVisualHost(options: VisualHostOptions = {}) {
  const platform = typeof options.platform === 'string' && options.platform.trim() ? options.platform.trim() : 'linux'
  const explicitDevice = typeof options.device === 'string' && options.device.trim() ? options.device.trim() : undefined
  const initialContext = resolveVisualDeviceContext({
    platform,
    ...(explicitDevice ? {device: explicitDevice} : {}),
    window: normalizeVisualWindow(options.window)
  })
  const readOnly = options.readOnly === true || (options.readOnly !== false && isVisualFloatingWindowName(options.window))
  const stopStore = configureVisualStateStore({storage: options.storage, readOnly})
  state.initialized = true
  state.sessionEpoch = accountEpoch()
  state.platform = initialContext.platform
  state.device = initialContext.device
  state.configuredDevice = explicitDevice
  state.window = initialContext.window
  state.intents = getVisualState().intents
  state.customLoader = options.loadDocument
  state.prepareEnabled = true
  const token = ++installCounter
  state.installToken = token
  state.stopMedia?.()
  const media = mediaPreference()
  state.media = media
  state.reducedMotionMedia = media?.matches ?? false
  state.reducedMotionOverride = undefined
  state.protectedTargets = []
  state.extensions = []
  state.cache.clear()
  state.generation += 1
  state.session += 1
  state.current = emptyVisualSelection(state.intents, contextFromState(), state.revision)
  if (media) {
    state.stopMedia = subscribeMediaQuery(media, () => {
      if (state.installToken !== token) return
      const next = media.matches
      if (next === state.reducedMotionMedia) return
      state.reducedMotionMedia = next
      if (state.reducedMotionOverride !== undefined) return
      state.generation += 1
      if (currentEntriesInvalid(state.extensions, contextFromState())) {
        const snapshot = resolveVisualSelection({intents: state.intents, extensions: state.extensions, documents: cacheDocuments(), context: contextFromState(), revision: state.revision + 1})
        publish(snapshot, {kind: 'invalidate', reason: 'reduced_motion'})
      }
      void schedulePrepare('reduced_motion')
    })
  } else {
    state.stopMedia = undefined
  }
  state.current = withRevision(state.current, state.revision)
  return () => {
    if (state.installToken !== token) return
    state.stopMedia?.()
    state.stopMedia = undefined
    state.media = undefined
    state.prepareEnabled = false
    state.generation += 1
    state.session += 1
    state.cache.clear()
    state.extensions = []
    const empty = emptyVisualSelection(state.intents, contextFromState(), 0)
    publish(empty, {kind: 'dispose', reason: 'host_stopped'}, true)
    state.listeners.clear()
    stopStore()
  }
}

export function refreshVisualExtensions(extensionsInput: unknown, contextInput: VisualHostContextInput = {}): Promise<VisualSelectionSnapshot> {
  ensureInitialized()
  syncSessionEpoch()
  const extensions = normalizeExtensions(extensionsInput)
  const previousSignature = extensionSignature(state.extensions, contextFromState())
  const platform = typeof contextInput.platform === 'string' && contextInput.platform ? contextInput.platform : state.platform
  const {device, window} = requestedVisualDevice(contextInput, platform)
  if (typeof contextInput.reducedMotion === 'boolean') state.reducedMotionOverride = contextInput.reducedMotion
  const protectedTargets = contextInput.protectedTargets !== undefined ? normalizeProtectedTargets(contextInput.protectedTargets) : state.protectedTargets
  const nextContext = {
    platform,
    device,
    window,
    reducedMotion: state.reducedMotionOverride ?? state.reducedMotionMedia,
    protectedTargets
  }
  const nextSignature = extensionSignature(extensions, nextContext)
  if (previousSignature === nextSignature) return Promise.resolve(state.current)
  state.extensions = extensions
  state.platform = platform
  state.device = device
  if (typeof contextInput.device === 'string' && contextInput.device.trim()) state.configuredDevice = contextInput.device.trim()
  state.window = window
  state.protectedTargets = protectedTargets
  state.generation += 1
  pruneCache()
  const currentContext = contextFromState()
  if (currentEntriesInvalid(extensions, currentContext)) {
    const snapshot = resolveVisualSelection({intents: state.intents, extensions, documents: cacheDocuments(), context: currentContext, revision: state.revision + 1})
    publish(snapshot, {kind: 'invalidate', reason: 'extensions_invalidated'})
  }
  return schedulePrepare('extensions')
}

function requestedVisualDevice(contextInput: VisualHostContextInput, platform: string) {
  const samePlatform = platform === state.platform
  const explicitDevice = typeof contextInput.device === 'string' && contextInput.device ? contextInput.device : undefined
  const deviceInput = explicitDevice ?? (samePlatform ? state.device : state.configuredDevice)
  const windowInput = typeof contextInput.window === 'string' && contextInput.window ? contextInput.window : state.window
  const requested = resolveVisualDeviceContext({
    platform,
    ...(deviceInput ? {device: deviceInput} : {}),
    ...(windowInput ? {window: windowInput} : {}),
    ...(typeof contextInput.deviceHint === 'string' && contextInput.deviceHint ? {deviceHint: contextInput.deviceHint} : {})
  })
  return {device: requested.device, window: requested.window}
}

function preferenceWindow(explicitDevice: string, explicitWindow: string): string {
  if (!explicitDevice) return explicitWindow || state.window
  if (explicitWindow) return explicitWindow
  return explicitDevice === VISUAL_DEVICE_FLOATING_WINDOW ? VISUAL_DEVICE_FLOATING_WINDOW : VISUAL_DEVICE_MAIN_WINDOW
}

function preferenceDeviceContext(input: {readonly device?: string; readonly window?: string}) {
  const explicitDevice = typeof input.device === 'string' ? input.device.trim() : ''
  const explicitWindow = typeof input.window === 'string' ? input.window.trim() : ''
  const rawDevice = explicitDevice || state.device
  const rawWindow = preferenceWindow(explicitDevice, explicitWindow)
  return resolveVisualDeviceContext({platform: state.platform, device: rawDevice, window: rawWindow})
}

function preferenceDeviceKey(input: {readonly device?: string; readonly window?: string}) {
  return preferenceDeviceContext(input).scopeKey
}

function deviceForPreference(input: {readonly device?: string; readonly window?: string}, scope: VisualPreferenceScope) {
  return scope === 'device' ? preferenceDeviceKey(input) : ''
}

type PreferenceGuard = {readonly epoch: number; readonly token: number; readonly generation: number; readonly session: number}

function preferenceGuard(): PreferenceGuard {
  return {epoch: accountEpoch(), token: state.installToken, generation: state.generation, session: state.session}
}

function preferenceGuardCurrent(guard: PreferenceGuard) {
  return guard.token === state.installToken && guard.generation === state.generation && guard.session === state.session && guard.epoch === accountEpoch()
}

async function persistPreference(nextIntents: VisualIntents, guard: PreferenceGuard): Promise<boolean> {
  const current = getVisualState()
  const nextComposition = lockLegacyOwnersForSelection(current.composition)
  const compositionChanged = JSON.stringify(nextComposition) !== JSON.stringify(current.composition)
  const committed = await commitVisualStateAsync({
    baseRevision: current.revision,
    intents: nextIntents,
    ...(compositionChanged ? {composition: nextComposition} : {}),
    expectedAccountEpoch: guard.epoch,
    validate: () => preferenceGuardCurrent(guard)
  })
  if (!committed.ok) return false
  if (!preferenceGuardCurrent(guard)) return false
  state.intents = committed.state.intents
  return true
}

export function invalidateVisualExtensions(ids: ReadonlySet<string>) {
  if (!ids.size) return
  const remaining = state.extensions.filter(extension => !ids.has(extension.manifest.id))
  if (remaining.length !== state.extensions.length) void refreshVisualExtensions(remaining)
}

export function invalidateVisualSession(reason: string) {
  ensureInitialized()
  state.sessionEpoch = accountEpoch()
  state.generation += 1
  state.session += 1
  state.cache.clear()
  state.extensions = []
  const empty = emptyVisualSelection(state.intents, contextFromState(), state.revision + 1)
  publish(empty, {kind: 'invalidate', reason}, true)
}

export function disposeVisualSelection(reason = 'disposed') {
  ensureInitialized()
  state.sessionEpoch = accountEpoch()
  state.generation += 1
  state.session += 1
  state.cache.clear()
  state.extensions = []
  const empty = emptyVisualSelection(state.intents, contextFromState(), state.revision + 1)
  publish(empty, {kind: 'dispose', reason}, true)
}

export function getVisualSelection(): VisualSelectionSnapshot {
  ensureInitialized()
  syncSessionEpoch()
  return state.current
}

export function getVisualExtension(pluginId: string, digest?: string): VisualExtension | undefined {
  ensureInitialized()
  if (!pluginId) return undefined
  return state.extensions.find(extension => extension.manifest.id === pluginId && (digest === undefined || extensionDigest(extension) === digest))
}

export function isVisualSelectionCurrent(snapshot: VisualSelectionSnapshot | undefined) {
  ensureInitialized()
  syncSessionEpoch()
  return Boolean(snapshot && snapshot === state.current)
}

export function subscribeVisualSelection(listener: VisualSelectionListener) {
  ensureInitialized()
  state.listeners.add(listener)
  return () => {
    state.listeners.delete(listener)
  }
}

export function getVisualIntents(): VisualIntents {
  ensureInitialized()
  return state.intents
}

export async function prepareVisualSelection(input: VisualPrepareInput = {}): Promise<PreparedVisualSelection> {
  ensureInitialized()
  syncSessionEpoch()
  const intents = input.intents ? normalizeVisualIntents(input.intents) : state.intents
  const baseContext = contextFromState()
  const platform = input.context?.platform ?? baseContext.platform
  const deviceContext = resolveVisualDeviceContext({
    platform,
    device: input.context?.device ?? baseContext.device,
    window: input.context?.window ?? baseContext.window
  })
  const context = {
    platform,
    device: deviceContext.device,
    window: deviceContext.window,
    reducedMotion: input.context?.reducedMotion ?? baseContext.reducedMotion,
    protectedTargets: input.context?.protectedTargets !== undefined ? normalizeProtectedTargets(input.context.protectedTargets) : baseContext.protectedTargets
  }
  const generation = state.generation
  const session = state.session
  const currentEpoch = accountEpoch()
  const epoch = input.expectedAccountEpoch ?? currentEpoch
  const baseRevision = input.baseRevision ?? state.revision
  const currentStateRevision = getVisualState().revision
  const baseStateRevision = input.baseStateRevision ?? currentStateRevision
  const reject = (reason: string): PreparedVisualSelection => {
    const internal: InternalPrepared = {
      ok: false,
      reason,
      generation,
      session,
      epoch,
      baseRevision,
      baseStateRevision,
      ...(input.composition !== undefined ? {composition: normalizeVisualComposition(input.composition)} : {}),
      canceled: false
    }
    return publicPrepared(internal)
  }
  if (currentEpoch !== epoch) return reject('stale_context')
  if (baseRevision !== state.revision) return reject('stale_context')
  if (baseStateRevision !== currentStateRevision) return reject('stale_revision')
  const composition = input.composition !== undefined ? normalizeVisualComposition(input.composition) : undefined
  const internal = await buildPrepared(intents, state.extensions, context, baseRevision, baseStateRevision, generation, session, epoch, composition)
  return publicPrepared(internal)
}

export function commitVisualSelection(prepared: PreparedVisualSelection) {
  return commitPrepared(prepared, 'prepared', 'commit').ok
}

export async function commitVisualSelectionAsync(prepared: PreparedVisualSelection) {
  return (await commitPreparedAsync(prepared, 'prepared', 'commit')).ok
}

/** Failure reason for the latest commit attempt on a prepared selection, or the
 * preparation failure reason when the selection could not be prepared. */
export function getVisualPreparedFailureReason(prepared: PreparedVisualSelection): string | undefined {
  if (!prepared || typeof prepared !== 'object') return 'invalid_argument'
  const internal = preparedInternals.get(prepared)
  if (!internal) return 'invalid_argument'
  if (!internal.ok) return internal.reason ?? 'unavailable'
  return internal.failureReason
}

export function whenVisualSelectionSettled() {
  return prepareChain
}

export async function setVisualPreference(input: VisualPreferenceInput): Promise<VisualSelectionSnapshot> {
  ensureInitialized()
  syncSessionEpoch()
  const normalizedTarget = normalizeVisualTarget(input.target)
  if (!normalizedTarget) return state.current
  const guard = preferenceGuard()
  const scope = input.scope ?? 'device'
  const device = deviceForPreference(input, scope)
  const nextIntents = withVisualPreference(state.intents, scope, normalizedTarget, input.choice, device)
  if (JSON.stringify(nextIntents) === JSON.stringify(state.intents)) return state.current
  if (!(await persistPreference(nextIntents, guard))) return state.current
  if (!preferenceGuardCurrent(guard)) return state.current
  state.generation += 1
  return schedulePrepare('preference')
}

export async function clearVisualPreference(input: VisualPreferenceClearInput): Promise<VisualSelectionSnapshot> {
  ensureInitialized()
  syncSessionEpoch()
  const normalizedTarget = normalizeVisualTarget(input.target)
  if (!normalizedTarget) return state.current
  const guard = preferenceGuard()
  const scope = input.scope ?? 'device'
  const device = deviceForPreference(input, scope)
  const nextIntents = withVisualPreference(state.intents, scope, normalizedTarget, null, device)
  if (JSON.stringify(nextIntents) === JSON.stringify(state.intents)) return state.current
  if (!(await persistPreference(nextIntents, guard))) return state.current
  if (!preferenceGuardCurrent(guard)) return state.current
  state.generation += 1
  return schedulePrepare('preference')
}

export async function resetVisualPreferences(): Promise<VisualSelectionSnapshot> {
  ensureInitialized()
  syncSessionEpoch()
  const guard = preferenceGuard()
  const nextIntents = emptyVisualIntents()
  if (JSON.stringify(nextIntents) === JSON.stringify(state.intents)) return state.current
  if (!(await persistPreference(nextIntents, guard))) return state.current
  if (!preferenceGuardCurrent(guard)) return state.current
  state.generation += 1
  return schedulePrepare('preference')
}

const RESERVED_DEVICE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const EXTENSION_THEME_PREFERENCE_KEY = 'bilimusic-extension-theme'
const EXTENSION_THEME_BOOT_CACHE_KEY = 'bilimusic-extension-theme-boot'
const EXTENSION_THEME_SELECTION_EVENT = 'bilimusic-extension-theme-selected'
const EXTENSION_THEME_DATA_ATTRS = ['extensionTheme', 'extensionThemeBackgrounds', 'extensionThemeIcons', 'extensionThemeFonts', 'themePaint', 'themeMaterial', 'themeTabFill', 'wallpaper'] as const
const EXTENSION_THEME_TOKENS = [
  '--base',
  '--panel',
  '--panel-raised',
  '--line',
  '--ink',
  '--muted',
  '--cyan',
  '--extension-theme-accent-text',
  '--brand',
  '--brand-foreground',
  '--shadow-color',
  '--extension-theme-selection',
  '--extension-theme-focus',
  '--extension-theme-danger',
  '--extension-theme-warning',
  '--extension-theme-success',
  '--extension-theme-app-shade',
  '--extension-theme-player-shade',
  '--extension-theme-lyrics-shade',
  '--extension-theme-app-backdrop',
  '--extension-theme-app-color'
] as const

function clearAppearanceThemeDom(): void {
  if (typeof document === 'undefined' || !document.documentElement) return
  const root = document.documentElement
  if (root.dataset) {
    for (const attr of EXTENSION_THEME_DATA_ATTRS) delete root.dataset[attr]
  }
  if (root.style && typeof root.style.removeProperty === 'function') {
    for (const token of EXTENSION_THEME_TOKENS) root.style.removeProperty(token)
  }
  if (typeof document.querySelectorAll === 'function') {
    for (const node of Array.from(document.querySelectorAll('style[data-extension-theme-styles]'))) {
      node.remove()
    }
  }
}

async function resetAppearanceOverrides(): Promise<void> {
  try {
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(EXTENSION_THEME_PREFERENCE_KEY, 'default')
      } catch {
        // Ignore quota/security storage failures and still clear the boot cache.
      }
      try {
        localStorage.removeItem(EXTENSION_THEME_BOOT_CACHE_KEY)
      } catch {
        // Ignore blocked storage removal.
      }
    }
  } catch {
    // Restricted WebViews can throw when reading global localStorage.
  }
  clearAppearanceThemeDom()
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(EXTENSION_THEME_SELECTION_EVENT, {detail: {plugin: 'default', themeId: ''}}))
  }
  if (isTauri()) {
    await invoke('plugin_select_icon_theme', {selection: null}).catch(() => undefined)
  }
}

function buildBuiltinRestoreDraft(intents: VisualIntents, current: VisualComposition, target: string, deviceContext: ReturnType<typeof preferenceDeviceContext>): {readonly intents: VisualIntents; readonly composition: VisualComposition} {
  if (target === 'preset') {
    return createBuiltinDefaultDraft({intents, composition: current}, deviceContext, {clearInheritedRules: true})
  }
  if (target.startsWith('layout:')) {
    return createBuiltinTargetRestoreDraft({intents, composition: current}, deviceContext, target, state.current)
  }
  return {
    intents: withVisualPreference(intents, 'device', target, {kind: 'builtin'}, deviceContext.scopeKey),
    composition: current
  }
}

function restoreContextIsStale(input: VisualRestoreBuiltinInput): boolean {
  if (typeof input.expectedAccountEpoch === 'number' && accountEpoch() !== input.expectedAccountEpoch) return true
  return typeof input.expectedSelectionRevision === 'number' && state.revision !== input.expectedSelectionRevision
}

function resolveBuiltinRestoreRequest(input: VisualRestoreBuiltinInput): {readonly target: string; readonly deviceContext: ReturnType<typeof preferenceDeviceContext>} | undefined {
  const target = normalizeVisualTarget(input.target)
  if (!target) return undefined
  const requestedDevice = typeof input.device === 'string' ? input.device.trim() : ''
  if (RESERVED_DEVICE_KEYS.has(requestedDevice)) return undefined
  const deviceContext = preferenceDeviceContext({device: requestedDevice || undefined, window: input.window})
  if (!deviceContext.scopeKey) return undefined
  return {target, deviceContext}
}

function restoreExpectedGuards(input: VisualRestoreBuiltinInput) {
  return {
    ...(typeof input.expectedSelectionRevision === 'number' ? {baseRevision: input.expectedSelectionRevision} : {}),
    ...(typeof input.expectedStateRevision === 'number' ? {baseStateRevision: input.expectedStateRevision} : {}),
    ...(typeof input.expectedAccountEpoch === 'number' ? {expectedAccountEpoch: input.expectedAccountEpoch} : {})
  }
}

/** Restoring the preset or a layout target executes one cross-scope atomic
 * reset transaction: active scope and inherited scope-chain adjustments,
 * optionParams (including hide rules), instanceParams and buttonBindings are
 * cleared/masked so broken global rules never leak back, while preserving
 * unrelated surfaces, global intents and other devices. Prepare/commit keeps
 * persistence atomic with the account session and selection revision. */
export async function restoreVisualBuiltinPreference(input: VisualRestoreBuiltinInput): Promise<VisualRestoreBuiltinResult> {
  ensureInitialized()
  syncSessionEpoch()
  const request = resolveBuiltinRestoreRequest(input)
  if (!request) return {ok: false, reason: 'invalid_argument'}
  const currentComposition = getVisualState().composition
  const next = buildBuiltinRestoreDraft(state.intents, currentComposition, request.target, request.deviceContext)
  if (JSON.stringify(next.intents) === JSON.stringify(state.intents) && JSON.stringify(next.composition) === JSON.stringify(currentComposition)) {
    if (!input.resetAppearance) return {ok: true, snapshot: state.current}
    if (restoreContextIsStale(input)) return {ok: false, reason: 'stale_context'}
    await resetAppearanceOverrides()
    return {ok: true, snapshot: state.current}
  }
  if (restoreContextIsStale(input)) return {ok: false, reason: 'stale_context'}
  const prepared = await prepareVisualSelection({
    intents: next.intents,
    composition: next.composition,
    context: {platform: request.deviceContext.platform, device: request.deviceContext.device, window: request.deviceContext.window},
    ...restoreExpectedGuards(input)
  })
  if (!prepared.ok) {
    prepared.dispose()
    return {ok: false, reason: prepared.reason}
  }
  const committed = await commitPreparedAsync(prepared, 'preference', 'commit')
  if (!committed.ok) return {ok: false, reason: committed.reason ?? 'stale_context'}
  if (input.resetAppearance) await resetAppearanceOverrides()
  return {ok: true, snapshot: state.current}
}

export type VisualUnavailableContribution = {
  readonly reference: string
  readonly plugin: string
  readonly category: VisualCategory
  readonly id: string
  readonly title: string
  readonly reason: VisualUnavailableReason
}

export type VisualCatalogListing = {
  readonly available: readonly VisualContributionRecord[]
  readonly unavailable: readonly VisualUnavailableContribution[]
}

type DeclaredCatalogItem = {
  readonly reference: string
  readonly plugin: string
  readonly category: VisualCategory
  readonly id: string
  readonly title: string
  readonly extension: VisualExtension
  readonly parsed: Extract<ReturnType<typeof parseVisualReference>, {readonly kind: 'plugin'}>
  reason?: VisualUnavailableReason
}

const CATALOG_CATEGORIES: readonly VisualCategory[] = ['layouts', 'widgets', 'effects', 'presets']
const CATALOG_CATEGORY_RANK: Record<VisualCategory, number> = {layouts: 0, widgets: 1, effects: 2, presets: 3}

function declaredCatalogItem(extension: VisualExtension, category: VisualCategory, rawItem: unknown, platform: string): DeclaredCatalogItem | undefined {
  const item = rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem) ? (rawItem as Readonly<Record<string, unknown>>) : undefined
  if (!item || typeof item.id !== 'string') return undefined
  const id = item.id
  const reference = `${extension.manifest.id}/${category}/${id}`
  const parsed = parseVisualReference(reference)
  if (!parsed || parsed.kind !== 'plugin') return undefined
  const title = typeof item.title === 'string' ? item.title : id
  const platforms = extension.manifest.platforms
  const excluded = Array.isArray(platforms) && !platforms.includes(platform)
  return {
    reference,
    plugin: extension.manifest.id,
    category,
    id,
    title,
    extension,
    parsed,
    ...(excluded ? {reason: 'platform_excluded' as const} : {})
  }
}

function declaredCatalogItems(extensions: readonly VisualExtension[], platform: string): DeclaredCatalogItem[] {
  const result: DeclaredCatalogItem[] = []
  for (const extension of extensions) {
    for (const category of CATALOG_CATEGORIES) {
      const rawItems: readonly unknown[] = Array.isArray(extension.manifest.contributes?.[category]) ? (extension.manifest.contributes?.[category] as readonly unknown[]) : []
      for (const rawItem of rawItems) {
        const declared = declaredCatalogItem(extension, category, rawItem, platform)
        if (declared) result.push(declared)
      }
    }
  }
  return result
}

function catalogLoadReason(error: unknown): VisualUnavailableReason {
  const code = errorCode(error)
  if (code === 'stale_context') return 'load_failed'
  return (code as VisualUnavailableReason) || 'load_failed'
}

async function loadDeclaredDocuments(items: readonly DeclaredCatalogItem[], generation: number, session: number, epoch: number, documents: Map<string, VisualDocumentInput>) {
  for (const item of items) {
    if (item.reason) continue
    try {
      const loaded = await loadSelectionDocument(item.extension, item.parsed, generation, session, epoch)
      if (loaded) documents.set(item.reference, loaded)
      else item.reason = 'not_found'
    } catch (error) {
      if (!stillCurrent(generation, session, epoch)) throw error
      item.reason = catalogLoadReason(error)
    }
  }
}

function catalogResult(item: DeclaredCatalogItem, catalog: VisualCatalog, documents: Map<string, VisualDocumentInput>): {readonly record?: VisualContributionRecord; readonly unavailable?: VisualUnavailableContribution} {
  if (!documents.has(item.reference)) {
    return {unavailable: {reference: item.reference, plugin: item.plugin, category: item.category, id: item.id, title: item.title, reason: item.reason ?? 'not_found'}}
  }
  const assessment = catalog.assess(item.reference)
  if (assessment.ok) return {record: assessment.record}
  return {unavailable: {reference: item.reference, plugin: item.plugin, category: item.category, id: item.id, title: item.title, reason: assessment.reason}}
}

function sortCatalogItems<T extends {readonly category: VisualCategory; readonly title: string; readonly reference: string}>(items: T[]): T[] {
  return items.sort((left, right) => {
    const rank = CATALOG_CATEGORY_RANK[left.category] - CATALOG_CATEGORY_RANK[right.category]
    if (rank) return rank
    const title = compareText(left.title, right.title)
    return title || compareText(left.reference, right.reference)
  })
}

/** Read-only catalog for the composition editor. Documents are still fetched through
 * the same digest/account-session loader as selection; this never changes intents,
 * grants or the current selection snapshot. */
export async function listVisualContributions(contextInput: VisualHostContextInput = {}): Promise<VisualCatalogListing> {
  ensureInitialized()
  syncSessionEpoch()
  const platform = typeof contextInput.platform === 'string' && contextInput.platform ? contextInput.platform : state.platform
  const {device, window} = requestedVisualDevice(contextInput, platform)
  const reducedMotion = typeof contextInput.reducedMotion === 'boolean' ? contextInput.reducedMotion : (state.reducedMotionOverride ?? state.reducedMotionMedia)
  const protectedTargets = contextInput.protectedTargets !== undefined ? normalizeProtectedTargets(contextInput.protectedTargets) : state.protectedTargets
  const generation = state.generation
  const session = state.session
  const epoch = accountEpoch()
  const extensions = state.extensions
  const items = declaredCatalogItems(extensions, platform)
  const documents = new Map<string, VisualDocumentInput>()
  await loadDeclaredDocuments(items, generation, session, epoch, documents)
  if (!stillCurrent(generation, session, epoch)) throw Object.assign(new Error('Visual catalog context changed'), {code: 'stale_context'})
  const catalog = buildVisualCatalog({extensions, documents, context: {platform, device, window, reducedMotion, protectedTargets}})
  const available: VisualContributionRecord[] = []
  const unavailable: VisualUnavailableContribution[] = []
  for (const item of items) {
    const result = catalogResult(item, catalog, documents)
    if (result.record) available.push(result.record)
    else if (result.unavailable) unavailable.push(result.unavailable)
  }
  return {available: sortCatalogItems(available), unavailable: sortCatalogItems(unavailable)}
}

export function getVisualExtensions(): readonly VisualExtension[] {
  ensureInitialized()
  return state.extensions
}

export type {VisualChoice, VisualEffectiveEntry, VisualSelectionSnapshot, VisualSource, VisualUnavailableReason}
