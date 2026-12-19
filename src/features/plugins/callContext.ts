import {requireRandomUuid} from '../../shared/randomUuid'

export const DEFAULT_PROVIDER_BUDGET_MS = 8_000
export const MAX_PROVIDER_BUDGET_MS = 8_000

export type PluginCallScope = 'foreground' | 'queueResolution'
export type PluginCallOwner = 'page' | 'queue' | 'host'
/** Internal origin dimension used for local sharing partition and caller attribution. */
export type PluginCallOrigin = 'foregroundContent' | 'queueResolution' | 'extensionCall'
export type WireCallContext = {
  requestId: string
  remainingMs: number
  scope: PluginCallScope
  traceId?: string
  callerInstance?: string
  authVersion?: string
  expectedInstance?: string
  /** Authoritative callback registration identity (or `$initial`) forwarded by the native boundary. */
  registrationId?: string
}
export type PluginCallContext = {
  readonly requestId: string
  readonly traceId?: string
  readonly callerInstance?: string
  readonly callerGeneration?: number
  readonly accountSession?: string
  readonly authScope: PluginCallScope
  readonly authVersion?: string
  readonly expectedInstance?: string
  readonly registrationId?: string
  readonly expectedRegistration?: string
  readonly owner: PluginCallOwner
  readonly origin?: PluginCallOrigin
  readonly callerScope?: string
  readonly deadlineMs: number
  readonly signal?: AbortSignal
}
export type CreateCallContextOptions = {
  requestId?: string
  traceId?: string
  callerInstance?: string
  callerGeneration?: number
  accountSession?: string
  authScope?: PluginCallScope
  authVersion?: string
  expectedInstance?: string
  registrationId?: string
  expectedRegistration?: string
  owner?: PluginCallOwner
  origin?: PluginCallOrigin
  callerScope?: string
  budgetMs?: number
  deadlineMs?: number
  signal?: AbortSignal
  now?: number
}

export type CallContextCallerIdentity = {
  callerScope?: string
  callerInstance?: string
  callerGeneration?: number
  accountSession?: string
  authVersion?: string
}

/**
 * Local sharing partition for the caller. Host calls share `host`; plugin
 * callers are scoped by their available instance/generation/session/grant
 * identity so different callers never share an in-flight result.
 */
export function callerScopeFor(origin: PluginCallOrigin, identity: CallContextCallerIdentity = {}): string {
  if (identity.callerScope !== undefined) return identity.callerScope
  if (origin !== 'extensionCall') return 'host'
  return JSON.stringify([identity.callerInstance ?? 'extension', identity.callerGeneration ?? null, identity.accountSession ?? null, identity.authVersion ?? null])
}

export function createCallContext(options: CreateCallContextOptions = {}): PluginCallContext {
  const authScope = options.authScope ?? 'foreground'
  const owner = options.owner ?? (authScope === 'queueResolution' ? 'queue' : 'host')
  const now = options.now ?? Date.now()
  const deadlineMs = options.deadlineMs !== undefined ? Math.floor(options.deadlineMs) : now + Math.max(0, Math.floor(options.budgetMs ?? DEFAULT_PROVIDER_BUDGET_MS))
  const origin = options.origin ?? (authScope === 'queueResolution' ? 'queueResolution' : 'foregroundContent')
  const callerScope = callerScopeFor(origin, options)
  return Object.freeze({
    requestId: options.requestId ?? requireRandomUuid(),
    ...(options.traceId !== undefined && {traceId: options.traceId}),
    ...(options.callerInstance !== undefined && {callerInstance: options.callerInstance}),
    ...(options.callerGeneration !== undefined && {callerGeneration: options.callerGeneration}),
    ...(options.accountSession !== undefined && {accountSession: options.accountSession}),
    authScope,
    ...(options.authVersion !== undefined && {authVersion: options.authVersion}),
    ...(options.expectedInstance !== undefined && {expectedInstance: options.expectedInstance}),
    ...(options.registrationId !== undefined && {registrationId: options.registrationId}),
    ...(options.expectedRegistration !== undefined && {expectedRegistration: options.expectedRegistration}),
    owner,
    origin,
    callerScope,
    deadlineMs,
    ...(options.signal !== undefined && {signal: options.signal})
  })
}

function callerIdentityChanged(parent: PluginCallContext, overrides: Partial<CreateCallContextOptions>): boolean {
  return (
    (overrides.origin !== undefined && overrides.origin !== parent.origin) ||
    (overrides.callerInstance !== undefined && overrides.callerInstance !== parent.callerInstance) ||
    (overrides.callerGeneration !== undefined && overrides.callerGeneration !== parent.callerGeneration) ||
    (overrides.accountSession !== undefined && overrides.accountSession !== parent.accountSession) ||
    (overrides.authVersion !== undefined && overrides.authVersion !== parent.authVersion)
  )
}

export function deriveCallContext(parent: PluginCallContext, overrides: Partial<CreateCallContextOptions> = {}): PluginCallContext {
  const now = overrides.now ?? Date.now()
  let candidateDeadline = parent.deadlineMs
  if (overrides.deadlineMs !== undefined) candidateDeadline = Math.floor(overrides.deadlineMs)
  else if (overrides.budgetMs !== undefined) candidateDeadline = now + Math.max(0, Math.floor(overrides.budgetMs))
  const deadlineMs = Math.min(parent.deadlineMs, candidateDeadline)
  const traceId = overrides.traceId ?? parent.traceId ?? parent.requestId
  const callerInstance = overrides.callerInstance ?? parent.callerInstance
  const callerGeneration = overrides.callerGeneration ?? parent.callerGeneration
  const accountSession = overrides.accountSession ?? parent.accountSession
  const authScope = overrides.authScope ?? parent.authScope
  const authVersion = overrides.authVersion ?? parent.authVersion
  const expectedInstance = overrides.expectedInstance ?? parent.expectedInstance
  const registrationId = overrides.registrationId ?? parent.registrationId
  const expectedRegistration = overrides.expectedRegistration ?? parent.expectedRegistration
  const owner = overrides.owner ?? parent.owner
  const origin = overrides.origin ?? parent.origin ?? (authScope === 'queueResolution' ? 'queueResolution' : 'foregroundContent')
  const identity = {callerInstance, callerGeneration, accountSession, authVersion}
  const keepParentScope = parent.callerScope !== undefined && !callerIdentityChanged(parent, overrides)
  const callerScope = overrides.callerScope ?? (keepParentScope ? parent.callerScope : callerScopeFor(origin, identity))
  const signal = overrides && 'signal' in overrides ? overrides.signal : parent.signal
  return Object.freeze({
    requestId: overrides.requestId ?? requireRandomUuid(),
    traceId,
    ...(callerInstance !== undefined && {callerInstance}),
    ...(callerGeneration !== undefined && {callerGeneration}),
    ...(accountSession !== undefined && {accountSession}),
    authScope,
    ...(authVersion !== undefined && {authVersion}),
    ...(expectedInstance !== undefined && {expectedInstance}),
    ...(registrationId !== undefined && {registrationId}),
    ...(expectedRegistration !== undefined && {expectedRegistration}),
    owner,
    origin,
    callerScope,
    deadlineMs,
    ...(signal !== undefined && {signal})
  })
}

export function remainingBudgetMs(context: Pick<PluginCallContext, 'deadlineMs'>, now = Date.now()): number {
  return Math.max(0, Math.floor(context.deadlineMs - now))
}

export function isCallContextExpired(context: Pick<PluginCallContext, 'deadlineMs'>, now = Date.now()): boolean {
  return remainingBudgetMs(context, now) <= 0
}

export function toWireCallContext(context: PluginCallContext, now = Date.now()): WireCallContext {
  return {
    requestId: context.requestId,
    remainingMs: remainingBudgetMs(context, now),
    scope: context.authScope,
    ...(context.traceId ? {traceId: context.traceId} : {}),
    ...(context.callerInstance ? {callerInstance: context.callerInstance} : {}),
    ...(context.authVersion ? {authVersion: context.authVersion} : {}),
    ...(context.expectedInstance ? {expectedInstance: context.expectedInstance} : {}),
    ...(context.expectedRegistration ? {registrationId: context.expectedRegistration} : {})
  }
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (Array.isArray(value)) return value.map(item => (item === undefined ? null : canonicalize(item)))
  if (typeof value === 'object') {
    const source = value as Record<string, unknown>
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort((a, b) => a.localeCompare(b))) {
      const entry = source[key]
      if (entry === undefined) continue
      result[key] = canonicalize(entry)
    }
    return result
  }
  return undefined
}

export function canonicalKey(value: unknown): string {
  const canonical = canonicalize(value)
  return canonical === undefined ? 'null' : JSON.stringify(canonical)
}

export function linkAbortSignals(...signals: (AbortSignal | undefined)[]): {signal?: AbortSignal; dispose: () => void} {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined)
  if (active.length === 0) return {dispose: () => {}}
  if (active.length === 1) return {signal: active[0], dispose: () => {}}
  const controller = new AbortController()
  if (active.some(signal => signal.aborted)) {
    controller.abort()
    return {signal: controller.signal, dispose: () => {}}
  }
  const onAbort = () => {
    dispose()
    controller.abort()
  }
  const dispose = () => {
    for (const signal of active) signal.removeEventListener('abort', onAbort)
  }
  for (const signal of active) signal.addEventListener('abort', onAbort, {once: true})
  return {signal: controller.signal, dispose}
}
