import {accountEpoch} from '../../services/accountScope'
import {emptyVisualComposition, normalizeVisualComposition, VISUAL_COMPOSITION_STORAGE_KEY, visualCompositionLayoutKey, type VisualComposition} from './compositionModel'
import {VISUAL_DEVICE_FLOATING_WINDOW, VISUAL_LEGACY_FLOATING_SCOPE_KEY, resolveVisualDeviceContext, type VisualDeviceContext, type VisualDeviceInput} from './device'
import {emptyVisualIntents, normalizeVisualIntents, type VisualIntents} from './rules'

export const VISUAL_STATE_STORAGE_KEY = 'bilimusic.visual.state.v2'
export const VISUAL_STATE_VERSION = 2
export const VISUAL_LEGACY_INTENTS_STORAGE_KEY = 'bilimusic.visual.intents.v1'
export const VISUAL_LEGACY_COMPOSITION_STORAGE_KEY = VISUAL_COMPOSITION_STORAGE_KEY
export const VISUAL_STATE_LOCK_KEY = `${VISUAL_STATE_STORAGE_KEY}.lock`
export const VISUAL_STATE_LOCK_NAME = 'bilimusic.visual.state.v2.lock'

const LOCK_LEASE_MS = 15_000
const LOCK_TIMEOUT_MS = 4_000
const LOCK_POLL_MS = 8

export type VisualStorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export type VisualState = {
  readonly version: 2
  readonly revision: number
  readonly intents: VisualIntents
  readonly composition: VisualComposition
}

export type VisualEditSnapshot = {
  readonly revision: number
  readonly accountEpoch: number
  readonly intents: VisualIntents
  readonly composition: VisualComposition
  readonly device: Pick<VisualDeviceContext, 'platform' | 'device' | 'deviceClass' | 'window' | 'scopeKey'>
}

export type VisualStateChange = {
  readonly intents?: VisualIntents
  readonly composition?: VisualComposition
}

export type VisualStateCommitFailureReason = 'stale_revision' | 'stale_account' | 'stale_context' | 'write_failed' | 'read_only' | 'lock_failed' | 'storage_corrupt' | 'unsupported_version' | 'invalid_state'

export type VisualStateCommitResult = {readonly ok: true; readonly state: VisualState; readonly persisted: boolean} | {readonly ok: false; readonly reason: VisualStateCommitFailureReason; readonly currentRevision?: number}

export type VisualStorageReadStatus = 'v2' | 'legacy' | 'empty' | 'unsupported' | 'corrupt' | 'unavailable'

export type VisualStorageReadResult = {
  readonly status: VisualStorageReadStatus
  readonly state: VisualState
  readonly raw: string | null
  readonly legacyIntentsRaw: string | null
  readonly legacyCompositionRaw: string | null
  readonly legacyValid: boolean
  readonly writable: boolean
}

export type VisualStateCommitInput = VisualStateChange & {
  readonly baseRevision: number
  /** Account capture that must still match when the lock is held. Defaults to
   * the epoch captured when the async commit starts. */
  readonly expectedAccountEpoch?: number
  /** Host session/revision guard re-evaluated inside the storage lock. */
  readonly validate?: () => boolean
}

export type VisualStateLockOptions = {
  readonly timeoutMs?: number
  readonly pollMs?: number
  readonly leaseMs?: number
}

export type VisualStateTransactionOptions = VisualStateLockOptions & {readonly readOnly?: boolean}

export type VisualStateLock = {
  readonly owner: string
  readonly key: string
  readonly verify: () => boolean
  readonly release: () => void
}

class VisualStateLockError extends Error {
  readonly kind: 'lock_timeout' | 'lock_unavailable'

  constructor(kind: 'lock_timeout' | 'lock_unavailable') {
    super(kind)
    this.kind = kind
  }
}

const DANGEROUS = new Set(['__proto__', 'constructor', 'prototype'])
const STATE_KEYS: ReadonlySet<string> = new Set(['version', 'revision', 'intents', 'composition'])
const INTENTS_RECORD_FIELDS = ['regions', 'global', 'devices', 'inheritedDevices'] as const
const COMPOSITION_RECORD_FIELDS = ['params', 'layouts', 'paramsByScope', 'instanceParams', 'legacyParamOwners', 'optionParams', 'buttonBindings', 'adjustments'] as const
const localLockQueues = new Map<string, Promise<void>>()

function hasOwn(value: object, key: string) {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function isValidRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function plain(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

function sameContent(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function freezeState(input: {readonly revision: number; readonly intents: VisualIntents; readonly composition: VisualComposition}): VisualState {
  return Object.freeze({version: 2 as const, revision: input.revision, intents: input.intents, composition: input.composition})
}

function emptyState(): VisualState {
  return freezeState({revision: 0, intents: emptyVisualIntents(), composition: emptyVisualComposition()})
}

function parseLegacyRecord(raw: string | null): {readonly present: boolean; readonly valid: boolean; readonly value?: Record<string, unknown>} {
  if (raw === null) return {present: false, valid: false}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!plain(parsed) || parsed.version !== 1) return {present: true, valid: false}
    return {present: true, valid: true, value: parsed}
  } catch {
    return {present: true, valid: false}
  }
}

/** Move the legacy `floating` device key to the desktop auxiliary window
 * scope. Legacy device records are kept in the inherited layer, while
 * legacy global/region values stay verbatim so they remain recoverable
 * inheritance sources below the new local device override layer. */
function migrateLegacyIntents(value: Record<string, unknown> | undefined): VisualIntents {
  if (!value) return emptyVisualIntents()
  const rawDevices = plain(value.devices) ? value.devices : {}
  const inheritedDevices: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(rawDevices)) {
    if (DANGEROUS.has(key)) continue
    inheritedDevices[key] = entry
  }
  if (hasOwn(inheritedDevices, VISUAL_DEVICE_FLOATING_WINDOW)) {
    const rawFloating = inheritedDevices[VISUAL_DEVICE_FLOATING_WINDOW]
    const rawExisting = inheritedDevices[VISUAL_LEGACY_FLOATING_SCOPE_KEY]
    const floating = plain(rawFloating) ? rawFloating : undefined
    const existing = plain(rawExisting) ? rawExisting : undefined
    if (floating || existing) inheritedDevices[VISUAL_LEGACY_FLOATING_SCOPE_KEY] = {...(floating ?? {}), ...(existing ?? {})}
    delete inheritedDevices[VISUAL_DEVICE_FLOATING_WINDOW]
  }
  return normalizeVisualIntents({
    version: 1,
    regions: plain(value.regions) ? value.regions : {},
    devices: {},
    global: plain(value.global) ? value.global : {},
    ...(Object.keys(inheritedDevices).length ? {inheritedDevices} : {})
  })
}

/** Carry legacy full layout trees across unchanged. Do not infer semantic
 * region edits from a complete tree: callers continue to render the original
 * override under its migrated device/window scope. */
function migrateLegacyComposition(value: Record<string, unknown> | undefined): VisualComposition {
  if (!value) return emptyVisualComposition()
  const rawLayouts = plain(value.layouts) ? value.layouts : {}
  const layouts: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(rawLayouts)) {
    const separator = key.indexOf('|')
    const device = separator > 0 ? key.slice(0, separator) : ''
    if (device === VISUAL_DEVICE_FLOATING_WINDOW) continue
    layouts[key] = entry
  }
  for (const [key, entry] of Object.entries(rawLayouts)) {
    const separator = key.indexOf('|')
    const device = separator > 0 ? key.slice(0, separator) : ''
    if (device !== VISUAL_DEVICE_FLOATING_WINDOW) continue
    const targetKey = visualCompositionLayoutKey(VISUAL_LEGACY_FLOATING_SCOPE_KEY, key.slice(separator + 1))
    if (!hasOwn(layouts, targetKey)) layouts[targetKey] = entry
  }
  return normalizeVisualComposition({...value, layouts})
}

function nestedVersionState(value: Record<string, unknown>): 'ok' | 'unsupported' | 'corrupt' {
  if (!plain(value)) return 'corrupt'
  if (value.version !== 1) return typeof value.version === 'number' ? 'unsupported' : 'corrupt'
  return 'ok'
}

function validateNestedRecord(value: Record<string, unknown>, field: string): boolean {
  const entry = value[field]
  return entry === undefined || plain(entry)
}

type ParsedState = {readonly ok: true; readonly state: VisualState} | {readonly ok: false; readonly reason: 'corrupt' | 'unsupported'}

function hasOnlyStateKeys(parsed: Record<string, unknown>): boolean {
  return Object.keys(parsed).every(key => STATE_KEYS.has(key) && !DANGEROUS.has(key))
}

function nestedStateReason(intents: Record<string, unknown>, composition: Record<string, unknown>): 'ok' | 'corrupt' | 'unsupported' {
  const intentsVersion = nestedVersionState(intents)
  if (intentsVersion !== 'ok') return intentsVersion
  const compositionVersion = nestedVersionState(composition)
  if (compositionVersion !== 'ok') return compositionVersion
  const recordsValid = INTENTS_RECORD_FIELDS.every(field => validateNestedRecord(intents, field)) && COMPOSITION_RECORD_FIELDS.every(field => validateNestedRecord(composition, field))
  return recordsValid ? 'ok' : 'corrupt'
}

function parseStateDocument(raw: string): ParsedState {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {ok: false, reason: 'corrupt'}
  }
  if (!plain(parsed)) return {ok: false, reason: 'corrupt'}
  if (parsed.version !== VISUAL_STATE_VERSION) {
    return {ok: false, reason: typeof parsed.version === 'number' ? 'unsupported' : 'corrupt'}
  }
  const revision = parsed.revision
  const intents = parsed.intents
  const composition = parsed.composition
  if (!hasOnlyStateKeys(parsed) || !isValidRevision(revision) || !plain(intents) || !plain(composition)) return {ok: false, reason: 'corrupt'}
  const nestedReason = nestedStateReason(intents, composition)
  if (nestedReason !== 'ok') return {ok: false, reason: nestedReason}
  return {
    ok: true,
    state: freezeState({
      revision,
      intents: normalizeVisualIntents(intents),
      composition: normalizeVisualComposition(composition)
    })
  }
}

function legacyStateFrom(intentsRaw: string | null, compositionRaw: string | null): {readonly state: VisualState; readonly valid: boolean} {
  const intents = parseLegacyRecord(intentsRaw)
  const composition = parseLegacyRecord(compositionRaw)
  return {
    state: freezeState({
      revision: 0,
      intents: intents.valid ? migrateLegacyIntents(intents.value) : emptyVisualIntents(),
      composition: composition.valid ? migrateLegacyComposition(composition.value) : emptyVisualComposition()
    }),
    valid: intents.valid || composition.valid
  }
}

export function readVisualStateFromStorage(storage: VisualStorageLike | undefined): VisualStorageReadResult {
  if (!storage) {
    return {status: 'unavailable', state: emptyState(), raw: null, legacyIntentsRaw: null, legacyCompositionRaw: null, legacyValid: false, writable: false}
  }
  let raw: string | null
  let legacyIntentsRaw: string | null
  let legacyCompositionRaw: string | null
  try {
    raw = storage.getItem(VISUAL_STATE_STORAGE_KEY)
    legacyIntentsRaw = storage.getItem(VISUAL_LEGACY_INTENTS_STORAGE_KEY)
    legacyCompositionRaw = storage.getItem(VISUAL_COMPOSITION_STORAGE_KEY)
  } catch {
    return {status: 'unavailable', state: emptyState(), raw: null, legacyIntentsRaw: null, legacyCompositionRaw: null, legacyValid: false, writable: false}
  }
  raw = raw ?? null
  legacyIntentsRaw = legacyIntentsRaw ?? null
  legacyCompositionRaw = legacyCompositionRaw ?? null
  const legacy = legacyStateFrom(legacyIntentsRaw, legacyCompositionRaw)
  if (raw !== null) {
    const parsed = parseStateDocument(raw)
    if (parsed.ok) {
      return {status: 'v2', state: parsed.state, raw, legacyIntentsRaw, legacyCompositionRaw, legacyValid: legacy.valid, writable: true}
    }
    return {
      status: parsed.reason === 'unsupported' ? 'unsupported' : 'corrupt',
      state: legacy.state,
      raw,
      legacyIntentsRaw,
      legacyCompositionRaw,
      legacyValid: legacy.valid,
      writable: false
    }
  }
  if (legacyIntentsRaw !== null || legacyCompositionRaw !== null) {
    return {status: 'legacy', state: legacy.state, raw: null, legacyIntentsRaw, legacyCompositionRaw, legacyValid: legacy.valid, writable: true}
  }
  return {status: 'empty', state: emptyState(), raw: null, legacyIntentsRaw: null, legacyCompositionRaw: null, legacyValid: false, writable: true}
}

function serializeState(state: VisualState): string {
  return JSON.stringify({version: state.version, revision: state.revision, intents: state.intents, composition: state.composition})
}

function writeLockedFailure(status: VisualStorageReadResult['status']): VisualStateCommitFailureReason | undefined {
  if (status === 'unavailable') return 'write_failed'
  if (status === 'corrupt') return 'storage_corrupt'
  if (status === 'unsupported') return 'unsupported_version'
  return undefined
}

function nextState(current: VisualState, input: VisualStateChange): {readonly changed: boolean; readonly state: VisualState} {
  const nextIntents = input.intents !== undefined ? normalizeVisualIntents(input.intents) : current.intents
  const nextComposition = input.composition !== undefined ? normalizeVisualComposition(input.composition) : current.composition
  if (sameContent(nextIntents, current.intents) && sameContent(nextComposition, current.composition)) return {changed: false, state: current}
  return {
    changed: true,
    state: freezeState({
      revision: current.revision + 1,
      intents: sameContent(nextIntents, current.intents) ? current.intents : nextIntents,
      composition: sameContent(nextComposition, current.composition) ? current.composition : nextComposition
    })
  }
}

/** Core transaction. The lock handle is verified immediately before any write
 * so a caller whose lock was lost or whose storage changed cannot overwrite a
 * newer document. No awaits happen between the final read check and setItem. */
type LockedCommitContext = {readonly ok: true; readonly current: VisualStorageReadResult} | {readonly ok: false; readonly result: VisualStateCommitResult}

function validateLockedCommit(storage: VisualStorageLike, input: VisualStateCommitInput, lock: VisualStateLock | undefined): LockedCommitContext {
  if (lock && !lock.verify()) return {ok: false, result: {ok: false, reason: 'lock_failed'}}
  const current = readVisualStateFromStorage(storage)
  const readFailure = writeLockedFailure(current.status)
  if (readFailure) return {ok: false, result: {ok: false, reason: readFailure}}
  if (current.state.revision !== input.baseRevision) {
    return {ok: false, result: {ok: false, reason: 'stale_revision', currentRevision: current.state.revision}}
  }
  if (input.expectedAccountEpoch !== undefined && accountEpoch() !== input.expectedAccountEpoch) return {ok: false, result: {ok: false, reason: 'stale_account'}}
  if (input.validate && !input.validate()) return {ok: false, result: {ok: false, reason: 'stale_context'}}
  return {ok: true, current}
}

function persistSerializedState(storage: VisualStorageLike, serialized: string, lock: VisualStateLock | undefined, current: VisualStorageReadResult): VisualStateCommitResult | undefined {
  if (lock && !lock.verify()) return {ok: false, reason: 'lock_failed'}
  let latestRaw: string | null
  try {
    latestRaw = storage.getItem(VISUAL_STATE_STORAGE_KEY)
  } catch {
    return {ok: false, reason: 'write_failed'}
  }
  if (latestRaw !== current.raw) {
    return {ok: false, reason: 'stale_revision', currentRevision: current.state.revision}
  }
  if (lock && !lock.verify()) return {ok: false, reason: 'lock_failed'}
  try {
    storage.setItem(VISUAL_STATE_STORAGE_KEY, serialized)
  } catch {
    return {ok: false, reason: 'write_failed'}
  }
  try {
    if (storage.getItem(VISUAL_STATE_STORAGE_KEY) !== serialized) return {ok: false, reason: 'write_failed'}
  } catch {
    return {ok: false, reason: 'write_failed'}
  }
  return undefined
}

function writeVisualStateTransactionLocked(storage: VisualStorageLike, input: VisualStateCommitInput, lock: VisualStateLock | undefined, options: {readonly readOnly?: boolean} = {}): VisualStateCommitResult {
  if (!storage) return {ok: false, reason: 'write_failed'}
  if (options.readOnly) return {ok: false, reason: 'read_only'}
  if (!isValidRevision(input.baseRevision)) return {ok: false, reason: 'invalid_state'}
  const validated = validateLockedCommit(storage, input, lock)
  if (!validated.ok) return validated.result
  const current = validated.current
  const next = nextState(current.state, input)
  if (!next.changed) return {ok: true, state: current.state, persisted: false}
  let serialized: string
  try {
    serialized = serializeState(next.state)
  } catch {
    return {ok: false, reason: 'invalid_state'}
  }
  const failure = persistSerializedState(storage, serialized, lock, current)
  if (failure) return failure
  return {ok: true, state: next.state, persisted: true}
}

/** Synchronous compatibility transaction. New async host/preference paths use
 * `writeVisualStateTransactionAsync`/`commitVisualStateAsync`, which hold a
 * cross-window lock for the full read-compare-write section. */
export function writeVisualStateTransaction(storage: VisualStorageLike | undefined, input: VisualStateChange & {readonly baseRevision: number}): VisualStateCommitResult {
  if (!storage) return {ok: false, reason: 'write_failed'}
  return writeVisualStateTransactionLocked(storage, input, undefined)
}

function delay(ms: number) {
  return new Promise<void>(resolve => {
    setTimeout(resolve, ms)
  })
}

function randomLockOwner() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`
}

function parseLease(raw: string | null): {readonly owner: string; readonly expires: number} | undefined {
  if (!raw) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!plain(parsed) || typeof parsed.owner !== 'string' || !parsed.owner || typeof parsed.expires !== 'number' || !Number.isFinite(parsed.expires)) return undefined
    return {owner: parsed.owner, expires: parsed.expires}
  } catch {
    return undefined
  }
}

type WebLockManagerLike = {
  readonly request?: (name: string, options: {readonly mode?: string}, callback: () => unknown) => Promise<unknown>
}

function webLockManager(): WebLockManagerLike | undefined {
  if (typeof navigator === 'undefined') return undefined
  const locks = (navigator as Navigator & {readonly locks?: WebLockManagerLike}).locks
  return locks && typeof locks.request === 'function' ? locks : undefined
}

function readLeaseRaw(storage: VisualStorageLike): string | null {
  try {
    return storage.getItem(VISUAL_STATE_LOCK_KEY)
  } catch {
    throw new VisualStateLockError('lock_unavailable')
  }
}

function writeLease(storage: VisualStorageLike, owner: string, expires: number) {
  try {
    storage.setItem(VISUAL_STATE_LOCK_KEY, JSON.stringify({owner, expires}))
  } catch {
    throw new VisualStateLockError('lock_unavailable')
  }
}

function createLeaseLock(storage: VisualStorageLike, owner: string): VisualStateLock {
  return {
    owner,
    key: VISUAL_STATE_LOCK_KEY,
    verify: () => {
      try {
        const held = parseLease(readLeaseRaw(storage))
        return held !== undefined && held.owner === owner && held.expires > Date.now()
      } catch {
        return false
      }
    },
    release: () => {
      try {
        const held = parseLease(readLeaseRaw(storage))
        if (held && held.owner === owner) storage.removeItem(VISUAL_STATE_LOCK_KEY)
      } catch {
        // The lease expires on its own if cleanup is unavailable.
      }
    }
  }
}

async function acquireStorageLeaseLock(storage: VisualStorageLike, options: VisualStateLockOptions): Promise<VisualStateLock> {
  const timeoutMs = Math.max(0, options.timeoutMs ?? LOCK_TIMEOUT_MS)
  const pollMs = Math.max(1, options.pollMs ?? LOCK_POLL_MS)
  const leaseMs = Math.max(1, options.leaseMs ?? LOCK_LEASE_MS)
  const owner = randomLockOwner()
  const deadline = Date.now() + timeoutMs
  while (true) {
    const now = Date.now()
    const current = parseLease(readLeaseRaw(storage))
    const expiredOrUnheld = !current || current.expires <= now || current.owner === owner
    if (expiredOrUnheld) {
      writeLease(storage, owner, now + leaseMs)
      // Let another WebView that wrote at the same time settle, then verify we
      // are still the owner before running the critical section.
      await delay(0)
      const verify = parseLease(readLeaseRaw(storage))
      if (verify && verify.owner === owner && verify.expires > Date.now()) return createLeaseLock(storage, owner)
    }
    if (Date.now() >= deadline) throw new VisualStateLockError('lock_timeout')
    await delay(pollMs)
  }
}

/** Serialize an async critical section across WebViews. Modern WebViews use
 * the Web Locks API. Older WebViews fall back to an in-process queue plus a
 * localStorage lease with owner verification. */
export async function withVisualStateLock<T>(storage: VisualStorageLike | undefined, task: (lock: VisualStateLock) => Promise<T> | T, options: VisualStateLockOptions = {}): Promise<T> {
  const previous = localLockQueues.get(VISUAL_STATE_LOCK_NAME) ?? Promise.resolve()
  let releaseQueue: () => void = () => undefined
  const gate = new Promise<void>(resolve => {
    releaseQueue = resolve
  })
  const queued = previous.then(() => gate)
  localLockQueues.set(VISUAL_STATE_LOCK_NAME, queued)
  await previous.catch(() => undefined)
  try {
    const locks = webLockManager()
    if (locks && typeof locks.request === 'function') {
      let entered = false
      try {
        const result = await locks.request(VISUAL_STATE_LOCK_NAME, {mode: 'exclusive'}, async () => {
          entered = true
          let active = true
          const owner = randomLockOwner()
          const handle: VisualStateLock = {
            owner,
            key: '',
            verify: () => active,
            release: () => {
              active = false
            }
          }
          try {
            return await task(handle)
          } finally {
            active = false
          }
        })
        return result as T
      } catch (error) {
        // Only fall back when the Web Locks API itself rejected before
        // entering the critical section. Task errors must not run twice.
        if (entered) throw error
      }
    }
    if (!storage) {
      let active = true
      const handle: VisualStateLock = {
        owner: 'memory',
        key: '',
        verify: () => active,
        release: () => {
          active = false
        }
      }
      try {
        return await task(handle)
      } finally {
        active = false
      }
    }
    const lock = await acquireStorageLeaseLock(storage, options)
    try {
      return await task(lock)
    } finally {
      lock.release()
    }
  } finally {
    releaseQueue()
    if (localLockQueues.get(VISUAL_STATE_LOCK_NAME) === queued) localLockQueues.delete(VISUAL_STATE_LOCK_NAME)
  }
}

export async function writeVisualStateTransactionAsync(storage: VisualStorageLike | undefined, input: VisualStateCommitInput, options: VisualStateTransactionOptions = {}): Promise<VisualStateCommitResult> {
  if (!storage) return {ok: false, reason: 'write_failed'}
  if (options.readOnly) return {ok: false, reason: 'read_only'}
  if (!isValidRevision(input.baseRevision)) return {ok: false, reason: 'invalid_state'}
  const expectedAccountEpoch = input.expectedAccountEpoch ?? accountEpoch()
  if (accountEpoch() !== expectedAccountEpoch) return {ok: false, reason: 'stale_account'}
  const read = readVisualStateFromStorage(storage)
  const readFailure = writeLockedFailure(read.status)
  if (readFailure) return {ok: false, reason: readFailure}
  try {
    return await withVisualStateLock(storage, lock => writeVisualStateTransactionLocked(storage, {...input, expectedAccountEpoch}, lock, {readOnly: options.readOnly === true}), options)
  } catch (error) {
    if (error instanceof VisualStateLockError) return {ok: false, reason: error.kind === 'lock_timeout' ? 'lock_failed' : 'write_failed'}
    return {ok: false, reason: 'write_failed'}
  }
}

function defaultStorage(): VisualStorageLike | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined
  } catch {
    return undefined
  }
}

type StoreMemory = {
  loaded: boolean
  storage: VisualStorageLike | undefined
  state: VisualState
  status: VisualStorageReadStatus
  writable: boolean
  readOnly: boolean
  raw: string | null
  listeners: Set<() => void>
  installToken: number
}

const store: StoreMemory = {
  loaded: false,
  storage: undefined,
  state: emptyState(),
  status: 'empty',
  writable: true,
  readOnly: false,
  raw: null,
  listeners: new Set(),
  installToken: 0
}

function loadStoreFromStorage(storage: VisualStorageLike | undefined) {
  store.storage = storage
  const read = readVisualStateFromStorage(storage)
  // Reading is always non-destructive: legacy v1 data stays untouched until a
  // real write transaction commits the unified v2 document.
  store.state = read.state
  store.status = read.status
  store.writable = read.writable && !store.readOnly
  store.raw = read.raw
}

function ensureLoaded() {
  if (store.loaded) return
  store.loaded = true
  loadStoreFromStorage(store.storage ?? defaultStorage())
}

function notifyStore() {
  for (const listener of [...store.listeners]) {
    try {
      listener()
    } catch {
      // A single consumer must not block the transaction result.
    }
  }
}

export function configureVisualStateStore(options: {readonly storage?: VisualStorageLike; readonly readOnly?: boolean} = {}) {
  const token = ++store.installToken
  store.loaded = true
  store.readOnly = options.readOnly === true
  loadStoreFromStorage(options.storage ?? defaultStorage())
  return () => {
    if (store.installToken !== token) return
    store.installToken += 1
    store.loaded = false
    store.storage = undefined
    store.state = emptyState()
    store.status = 'empty'
    store.writable = true
    store.readOnly = false
    store.raw = null
  }
}

export function getVisualState(): VisualState {
  ensureLoaded()
  return store.state
}

export function getVisualStorageDiagnostics(): {readonly status: VisualStorageReadStatus; readonly writable: boolean; readonly readOnly: boolean; readonly revision: number; readonly raw: string | null} {
  ensureLoaded()
  return {status: store.status, writable: store.writable, readOnly: store.readOnly, revision: store.state.revision, raw: store.raw}
}

export function getVisualEditSnapshot(deviceInput: VisualDeviceInput = {}): VisualEditSnapshot {
  const state = getVisualState()
  const device = resolveVisualDeviceContext(deviceInput)
  return Object.freeze({
    revision: state.revision,
    accountEpoch: accountEpoch(),
    intents: state.intents,
    composition: state.composition,
    device: Object.freeze({platform: device.platform, device: device.device, deviceClass: device.deviceClass, window: device.window, scopeKey: device.scopeKey})
  })
}

export function subscribeVisualState(listener: () => void) {
  store.listeners.add(listener)
  return () => {
    store.listeners.delete(listener)
  }
}

function commitFailureForStore(): VisualStateCommitFailureReason {
  if (store.readOnly) return 'read_only'
  if (store.status === 'unsupported') return 'unsupported_version'
  if (store.status === 'corrupt') return 'storage_corrupt'
  return 'write_failed'
}

function commitInMemory(input: VisualStateCommitInput, expectedAccountEpoch: number | undefined): VisualStateCommitResult {
  if (expectedAccountEpoch !== undefined && accountEpoch() !== expectedAccountEpoch) return {ok: false, reason: 'stale_account'}
  if (input.validate && !input.validate()) return {ok: false, reason: 'stale_context'}
  if (input.baseRevision !== store.state.revision) return {ok: false, reason: 'stale_revision', currentRevision: store.state.revision}
  const next = nextState(store.state, input)
  if (!next.changed) return {ok: true, state: store.state, persisted: false}
  if (next.state !== store.state) {
    store.state = next.state
    notifyStore()
  }
  return {ok: true, state: next.state, persisted: false}
}

export function commitVisualState(input: VisualStateCommitInput): VisualStateCommitResult {
  ensureLoaded()
  if (!isValidRevision(input.baseRevision)) return {ok: false, reason: 'invalid_state'}
  if (!store.writable || store.readOnly) return {ok: false, reason: commitFailureForStore()}
  if (input.baseRevision !== store.state.revision) {
    return {ok: false, reason: 'stale_revision', currentRevision: store.state.revision}
  }
  if (input.validate && !input.validate()) return {ok: false, reason: 'stale_context'}
  if (input.expectedAccountEpoch !== undefined && accountEpoch() !== input.expectedAccountEpoch) return {ok: false, reason: 'stale_account'}
  const storage = store.storage
  if (!storage) return commitInMemory(input, input.expectedAccountEpoch)
  const result = writeVisualStateTransactionLocked(storage, input, undefined, {readOnly: false})
  if (!result.ok) return result
  if (result.persisted) {
    store.state = result.state
    store.status = 'v2'
    store.writable = true
    store.raw = serializeState(result.state)
    notifyStore()
  } else if (result.state !== store.state) {
    store.state = result.state
  }
  return result
}

/** Real cross-window write path: takes the Web Locks/lease critical section,
 * revalidates account epoch, host guard and storage revision inside it, then
 * publishes the new state to memory only after persistence succeeds. */
export async function commitVisualStateAsync(input: VisualStateCommitInput): Promise<VisualStateCommitResult> {
  ensureLoaded()
  if (!isValidRevision(input.baseRevision)) return {ok: false, reason: 'invalid_state'}
  const expectedAccountEpoch = input.expectedAccountEpoch ?? accountEpoch()
  if (!store.writable || store.readOnly) return {ok: false, reason: commitFailureForStore()}
  if (accountEpoch() !== expectedAccountEpoch) return {ok: false, reason: 'stale_account'}
  const storage = store.storage
  const token = store.installToken
  const execute = (lock: VisualStateLock | undefined): VisualStateCommitResult => {
    if (store.installToken !== token) return {ok: false, reason: 'stale_context'}
    if (store.readOnly) return {ok: false, reason: 'read_only'}
    if (accountEpoch() !== expectedAccountEpoch) return {ok: false, reason: 'stale_account'}
    if (input.validate && !input.validate()) return {ok: false, reason: 'stale_context'}
    if (!storage) return commitInMemory(input, expectedAccountEpoch)
    const result = writeVisualStateTransactionLocked(storage, {...input, expectedAccountEpoch}, lock, {readOnly: false})
    if (!result.ok) return result
    if (result.persisted) {
      store.state = result.state
      store.status = 'v2'
      store.writable = true
      store.raw = serializeState(result.state)
      notifyStore()
    } else if (result.state !== store.state) {
      store.state = result.state
    }
    return result
  }
  try {
    if (storage) return await withVisualStateLock(storage, lock => execute(lock))
    return await withVisualStateLock(undefined, lock => execute(lock))
  } catch (error) {
    if (error instanceof VisualStateLockError) return {ok: false, reason: error.kind === 'lock_timeout' ? 'lock_failed' : 'write_failed'}
    return {ok: false, reason: 'write_failed'}
  }
}

export function commitVisualEditSnapshot(snapshot: VisualEditSnapshot, change: VisualStateChange): VisualStateCommitResult {
  if (!snapshot || typeof snapshot !== 'object' || typeof snapshot.revision !== 'number') return {ok: false, reason: 'invalid_state'}
  return commitVisualState({baseRevision: snapshot.revision, ...(change.intents !== undefined ? {intents: change.intents} : {}), ...(change.composition !== undefined ? {composition: change.composition} : {})})
}

export async function commitVisualEditSnapshotAsync(snapshot: VisualEditSnapshot, change: VisualStateChange): Promise<VisualStateCommitResult> {
  if (!snapshot || typeof snapshot !== 'object' || !isValidRevision(snapshot.revision)) return {ok: false, reason: 'invalid_state'}
  return commitVisualStateAsync({
    baseRevision: snapshot.revision,
    ...(typeof snapshot.accountEpoch === 'number' ? {expectedAccountEpoch: snapshot.accountEpoch} : {}),
    ...(change.intents !== undefined ? {intents: change.intents} : {}),
    ...(change.composition !== undefined ? {composition: change.composition} : {})
  })
}
