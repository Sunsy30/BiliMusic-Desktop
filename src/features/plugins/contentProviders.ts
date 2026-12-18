import {operationTimelineForId, timelineNow, type TimelineOutcome} from '../../services/operationTimeline'
import {PluginError, HOST_CONTRACTS} from '../../../packages/plugin-sdk/contract.mjs'
import type {ProviderDeclaration} from '../../../packages/plugin-sdk/sdk.mjs'
import type {InstalledExtension} from './host'
import {createCallContext, linkAbortSignals, type PluginCallContext} from './callContext'
import {InflightQueryPool} from './inflightQueries'
import {ContentBindings, ContentDirectory, type DirectoryQuery, type DirectorySource} from './content'
import type {Grant} from './context'
import type {PluginSourceBinding} from '../../domain/playbackQueue'

const browse = 'bilimusic.content.browse'
const resolve = 'bilimusic.content.resolve'
// Explicit per-call context replaces the transitional this.signal handoff.
// Existing three-argument senders remain callable; the host adapter supplies
// dispatchProviderExtension, which forwards the context to real cancellation.
export type Dispatch = (plugin: string, kind: 'extension', payload: Record<string, unknown>, callContext?: PluginCallContext) => Promise<unknown>
function contentCode(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as {code?: unknown}).code) : ''
  if (code === 'cancelled' || code === 'user_cancelled') return 'cancelled'
  if (code === 'timeout') return 'timeout'
  if (code === 'stale_context') return 'stale_context'
  if (code === 'permission_denied') return 'permission_denied'
  if (code === 'limit_exceeded') return 'limit_exceeded'
  if (code === 'busy') return 'busy'
  if (code === 'invalid_argument') return 'invalid_argument'
  return 'failed'
}

function contentOutcome(error: unknown): TimelineOutcome {
  const code = contentCode(error)
  if (code === 'cancelled') return 'cancelled'
  if (code === 'timeout') return 'timeout'
  return 'failed'
}

function contentFailureEvent(outcome: TimelineOutcome): 'content' | 'timeout' | 'cancel' {
  if (outcome === 'timeout') return 'timeout'
  if (outcome === 'cancelled') return 'cancel'
  return 'content'
}

function contentBytes(value: unknown): number | undefined {
  try {
    const encoded: unknown = JSON.stringify(value)
    if (typeof encoded !== 'string') return undefined
    return new TextEncoder().encode(encoded).length
  } catch {
    return undefined
  }
}

function stale(): never {
  throw new PluginError('stale_context', '内容授权已更新')
}
function permitted(extension: InstalledExtension, contract: string) {
  return extension.grants.some(grant => {
    if (grant.name !== 'extensions.provide') return false
    const scope = grant.scope as {contracts?: unknown}
    return Array.isArray(scope?.contracts) && scope.contracts.includes(contract)
  })
}
function declaration(extension: InstalledExtension, contract: string) {
  if (!permitted(extension, contract)) return
  return extension.manifest.contributes?.providers?.find(p => p.contract === contract && p.version === HOST_CONTRACTS[contract])
}
function denied(): never {
  throw new PluginError('permission_denied', '此来源未授权')
}
export type ContentSource = {
  key: string
  plugin: string
  digest: string
  readonly binding: PluginSourceBinding
  readonly accountSession: string
  readonly grants: Grant[]
  signal: AbortSignal
  directories: Map<string, ContentDirectory>
  bindings: ContentBindings
  open: (query: DirectoryQuery) => ContentDirectory
  close: () => void
}
function makeSource(extension: InstalledExtension, provider: ProviderDeclaration, key: string, send: Dispatch, valid: () => boolean, account: number, digest: string): ContentSource {
  const controller = new AbortController()
  const {signal} = controller
  const plugin = extension.manifest.id
  const directories = new Map<string, ContentDirectory>()
  const bindings = new ContentBindings()
  const resolver = declaration(extension, resolve)
  // One read-sharing pool per authorization/source; ContentDirectory owns
  // per-consumer cancellation and snapshot isolation using the shared pool.
  const pool = new InflightQueryPool()
  const accountSession = String(account)
  const binding: PluginSourceBinding = Object.freeze({plugin, digest})
  function check() {
    if (signal.aborted || !valid()) stale()
  }
  async function call(target: ProviderDeclaration, method: string, input: unknown, cancel: AbortSignal, context?: PluginCallContext) {
    check()
    const callContext =
      context ??
      createCallContext({
        signal: cancel,
        accountSession,
        authScope: 'foreground',
        authVersion: digest,
        owner: 'host'
      })
    if (cancel.aborted || callContext.signal?.aborted) throw new PluginError('cancelled', '请求已取消')
    const linked = callContext.signal === cancel ? {signal: callContext.signal, dispose: () => {}} : linkAbortSignals(callContext.signal, cancel)
    const dispatchContext = linked.signal && linked.signal !== callContext.signal ? {...callContext, signal: linked.signal} : callContext
    const {contract, id, version} = target
    const timeline = callContext.traceId ? operationTimelineForId(callContext.traceId) : undefined
    const started = timeline ? timelineNow() : 0
    const requestId = dispatchContext.requestId
    if (timeline) timeline.record({event: 'content', subject: 'content', outcome: 'started', pluginId: plugin, link: requestId, hit: 'network'})
    try {
      const result = await send(plugin, 'extension', {contract, id, version, digest, method, input}, dispatchContext)
      if (timeline) {
        timeline.record({event: 'content', subject: 'content', outcome: 'succeeded', pluginId: plugin, link: requestId, hit: 'network', durationMs: Math.max(0, timelineNow() - started), bytes: contentBytes(result), roundTrips: 1})
      }
      return result
    } catch (error) {
      if (timeline) {
        const outcome = contentOutcome(error)
        timeline.record({event: contentFailureEvent(outcome), subject: 'content', outcome, pluginId: plugin, link: requestId, hit: 'network', code: contentCode(error), cancelled: outcome === 'cancelled', durationMs: Math.max(0, timelineNow() - started), roundTrips: 1})
      }
      throw error
    } finally {
      linked.dispose()
    }
  }
  const source: DirectorySource = {
    key,
    signal,
    accountSession,
    authScope: 'foreground',
    authVersion: digest,
    owner: 'host',
    check,
    browse: (input, cancel, context) => call(provider, 'browse', input, cancel, context),
    metadata: (kind, input, cancel, context) => call(provider, kind, input, cancel, context),
    resolve: resolver ? (id, input, cancel, context) => (id === resolver.id ? call(resolver, 'resolve', input, cancel, context) : denied()) : undefined
  }
  function open(query: DirectoryQuery) {
    check()
    const {key: cacheKey} = ContentDirectory.identify(source, query)
    const cached = directories.get(cacheKey)
    const directory = cached ?? new ContentDirectory(source, query, {pool})
    if (cached) directories.delete(cacheKey)
    directories.set(cacheKey, directory)
    if (directories.size > 24) {
      const oldest = directories.keys().next().value
      if (oldest !== undefined) directories.delete(oldest)
    }
    return directory
  }
  function close() {
    controller.abort()
    for (const directory of directories.values()) directory.close()
    directories.clear()
    bindings.clear()
  }
  return {key, plugin, digest, binding, accountSession, grants: extension.grants, signal, directories, bindings, open, close}
}

export function createContentRegistry(send: Dispatch, epoch: () => number) {
  const installed = new Map<string, {fingerprint: string; source: ContentSource}>()
  type Session = import('./context').PluginSession
  type Snapshot = import('./content').Snapshot
  const actions: {
    play?: (session: Session, snapshot: Snapshot, id: string, title: string) => Promise<void>
    select?: (session: Session, snapshot: Snapshot, id: string, track: import('../../domain/track').Track) => void
    onSourceReady?: (source: ContentSource) => void
  } = {}
  let generation = 0
  function reconcile(extensions: InstalledExtension[]) {
    const remaining = new Set(installed.keys())
    const ready: ContentSource[] = []
    const account = epoch()
    for (const extension of extensions) {
      const {manifest, digest, grants} = extension
      const provider = declaration(extension, browse)
      if (!provider || !digest || manifest.hostApiVersion !== 2) continue
      const plugin = manifest.id
      remaining.delete(plugin)
      const fingerprint = JSON.stringify([account, digest, grants])
      const previous = installed.get(plugin)
      if (previous?.fingerprint === fingerprint) continue
      previous?.source.close()
      const key = JSON.stringify([plugin, provider.id, digest, account, ++generation])
      const source = makeSource(extension, provider, key, send, () => epoch() === account, account, digest)
      installed.set(plugin, {fingerprint, source})
      ready.push(source)
    }
    for (const id of remaining) {
      installed.get(id)?.source.close()
      installed.delete(id)
    }
    // Revocation is authoritative even if one optional recovery callback fails.
    for (const source of ready) {
      if (installed.get(source.plugin)?.source !== source) continue
      try {
        actions.onSourceReady?.(source)
      } catch {
        // Other sources can still recover independently.
      }
    }
  }
  function forPlugin(owner: string) {
    return installed.get(owner)?.source ?? denied()
  }
  return {reconcile, forPlugin, actions, clear: () => reconcile([])}
}
