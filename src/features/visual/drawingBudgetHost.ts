import {viewGeneration} from '../../shared/memoryBudget'
import * as tauriCore from '@tauri-apps/api/core'

export type DrawingBudgetHostRequest = {
  readonly session: string
  readonly sequence: number
  readonly bytes: number
}

export type DrawingBudgetHostReply = {
  readonly sequence: number
  readonly grantedBytes: number
  readonly limitBytes: number
  readonly totalBytes: number
  readonly peakBytes: number
  readonly applied: boolean
  readonly stale: boolean
  readonly revoked: boolean
}

export type DrawingBudgetHostTransport = (request: DrawingBudgetHostRequest) => Promise<DrawingBudgetHostReply>

export const DRAWING_BUDGET_COMMAND = 'drawing_budget_lease'
export const DRAWING_BUDGET_HOST_TIMEOUT_MS = 250

export type DrawingBudgetHostMember = {
  readonly currentBytes: () => number
  readonly requestedBudget: () => number
}

export type DrawingBudgetHostCallResult = {readonly ok: true; readonly reply: DrawingBudgetHostReply} | {readonly ok: false; readonly transportFailed: true}

type HostAttempt = {readonly kind: 'reply'; readonly reply: DrawingBudgetHostReply} | {readonly kind: 'timeout'; readonly done: Promise<void>} | {readonly kind: 'error'}

let fallbackSessionCounter = 0
let defaultHostTransport: DrawingBudgetHostTransport | undefined

function normalizeTimeout(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return DRAWING_BUDGET_HOST_TIMEOUT_MS
  return Math.max(1, Math.floor(value))
}

function callHostWithTimeout(transport: DrawingBudgetHostTransport, request: DrawingBudgetHostRequest, timeoutMs: number): Promise<HostAttempt> {
  let markDone: () => void = () => {}
  const done = new Promise<void>(resolve => {
    markDone = resolve
  })
  return new Promise(resolve => {
    let settled = false
    const finish = (attempt: HostAttempt) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(attempt)
    }
    const timer = setTimeout(() => finish({kind: 'timeout', done}), timeoutMs)
    void Promise.resolve()
      .then(() => transport(request))
      .then(reply => {
        markDone()
        finish({kind: 'reply', reply})
        return undefined
      })
      .catch(() => {
        markDone()
        finish({kind: 'error'})
        return undefined
      })
  })
}

export class DrawingBudgetHostCoordinator {
  private readonly transport: DrawingBudgetHostTransport
  private readonly session = createDrawingBudgetSessionId()
  private readonly members = new Set<DrawingBudgetHostMember>()
  private queue: Promise<void> = Promise.resolve()
  private sequence = 0
  private observedSequence = 0
  private limit: number | undefined
  private total = 0
  private peak = 0
  private granted = 0
  private reconcileQueued = false
  private retryAt = 0
  private uncertainTimeouts = 0
  private timeoutMs: number

  constructor(transport: DrawingBudgetHostTransport, timeoutMs = DRAWING_BUDGET_HOST_TIMEOUT_MS) {
    this.transport = transport
    this.timeoutMs = normalizeTimeout(timeoutMs)
  }

  useTimeout(timeoutMs: number): void {
    this.timeoutMs = Math.min(this.timeoutMs, normalizeTimeout(timeoutMs))
  }

  register(member: DrawingBudgetHostMember): void {
    this.members.add(member)
  }

  faulted(): boolean {
    return Date.now() < this.retryAt
  }

  hostLimit(): number | undefined {
    return this.limit
  }

  aggregateBytes(): number {
    let total = 0
    for (const member of this.members) total += Math.max(0, member.currentBytes())
    return total
  }

  localMemoryLimit(): number {
    let maxRequested = 0
    for (const member of this.members) maxRequested = Math.max(maxRequested, member.requestedBudget())
    if (this.limit === undefined) return maxRequested
    return Math.min(maxRequested, this.limit)
  }

  nextSequence(): number {
    this.sequence++
    return this.sequence
  }

  enqueue<T>(task: () => Promise<T>): Promise<T> {
    const queued = this.queue.then(task)
    this.queue = queued.then(
      () => undefined,
      () => undefined
    )
    return queued
  }

  async callHost(sequence: number, bytes: number, reconcile = false): Promise<DrawingBudgetHostCallResult> {
    const attempt = await callHostWithTimeout(this.transport, {session: this.session, sequence, bytes}, this.timeoutMs)
    if (attempt.kind === 'timeout') {
      this.uncertainTimeouts++
      void attempt.done.then(() => {
        this.uncertainTimeouts = Math.max(0, this.uncertainTimeouts - 1)
        return undefined
      })
      this.retryAt = Date.now() + this.timeoutMs
      return {ok: false, transportFailed: true}
    }
    if (attempt.kind !== 'reply' || !attempt.reply || typeof attempt.reply !== 'object') {
      this.retryAt = Date.now() + this.timeoutMs
      return {ok: false, transportFailed: true}
    }
    if (!reconcile || this.uncertainTimeouts === 0) this.retryAt = 0
    this.observeHostReply(attempt.reply)
    return {ok: true, reply: attempt.reply}
  }

  scheduleReconcile(): void {
    if (this.reconcileQueued || this.members.size === 0) return
    this.reconcileQueued = true
    const task = this.enqueue(async () => {
      this.reconcileQueued = false
      try {
        const sequence = this.nextSequence()
        await this.callHost(sequence, this.aggregateBytes(), true)
      } catch {
        this.retryAt = Date.now() + this.timeoutMs
      }
    })
    void task.catch(() => undefined)
  }

  stats(fallbackLimit: number): {readonly limit: number; readonly total: number; readonly peak: number; readonly granted: number} {
    return {
      limit: this.limit ?? fallbackLimit,
      total: this.total,
      peak: this.peak,
      granted: this.granted
    }
  }

  private observeHostReply(reply: DrawingBudgetHostReply): void {
    if (reply.revoked) this.granted = 0
    if (!Number.isFinite(reply.sequence) || reply.sequence < this.observedSequence) return
    if (!Number.isFinite(reply.limitBytes) || reply.limitBytes < 0) return
    this.observedSequence = Math.floor(reply.sequence)
    this.limit = Math.floor(reply.limitBytes)
    this.total = Math.max(0, Math.floor(Number.isFinite(reply.totalBytes) ? reply.totalBytes : 0))
    this.peak = Math.max(0, Math.floor(Number.isFinite(reply.peakBytes) ? reply.peakBytes : 0))
    if (!reply.revoked) {
      this.granted = Math.max(0, Math.floor(Number.isFinite(reply.grantedBytes) ? reply.grantedBytes : 0))
    }
  }
}

export function createDrawingBudgetSessionId(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID()
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    const bytes = new Uint8Array(16)
    cryptoApi.getRandomValues(bytes)
    let value = ''
    for (const byte of bytes) value += byte.toString(16).padStart(2, '0')
    return `drawing-budget-${value}`
  }
  return `drawing-budget-${Date.now().toString(36)}-${++fallbackSessionCounter}`
}

export function createDrawingBudgetHostTransport(): DrawingBudgetHostTransport | undefined {
  const available = typeof tauriCore.isTauri === 'function' && tauriCore.isTauri()
  if (!available) return undefined
  if (!defaultHostTransport) {
    defaultHostTransport = request => tauriCore.invoke<DrawingBudgetHostReply>(DRAWING_BUDGET_COMMAND, {...request, session: viewGeneration ? `${viewGeneration}:${request.session}` : request.session})
  }
  return defaultHostTransport
}
