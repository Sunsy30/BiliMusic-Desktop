import {PluginError} from '../../../packages/plugin-sdk/contract.mjs'
import {StandardTree, type Permission} from './standardTree'

type Message = Record<string, unknown>
type Packet = Parameters<StandardTree['receive']>[0]
type Response = Partial<Packet> & {result?: unknown}
type Transport = (message: Message) => Promise<Response>
function stale(): never {
  throw new PluginError('stale_context', '当前页面已失效')
}

export class StandardSession {
  readonly tree: StandardTree
  private closed = false
  private invalidated = 0
  private interrupted = false
  private tail: Promise<unknown> = Promise.resolve()
  private pending = 0
  constructor(
    page: string,
    allowed: Permission,
    private readonly send: Transport,
    private readonly check: () => void
  ) {
    this.tree = new StandardTree(page, allowed)
  }
  invalidate() {
    this.invalidated++
  }
  private current(generation?: number) {
    if (this.closed) stale()
    this.check()
    if (generation !== undefined && generation !== this.invalidated) stale()
  }
  private async exchange(message: Message, generation: number, tree = this.tree) {
    let result: unknown
    let outgoing = message
    for (;;) {
      this.current(generation)
      let response: Response | undefined
      try {
        response = await this.send(outgoing)
        this.current(generation)
      } finally {
        // A cancelled IPC can lose a batch even if the worker already queued
        // it. A result-only response leaves no acknowledgement outstanding.
        if (!this.closed && generation !== this.invalidated && (!response || response.batch || tree.incomplete)) this.interrupted = true
      }
      if (outgoing === message) result = response?.result
      if (!response?.batch) break
      const reply = tree.receive(response as Packet)
      if (tree.failed) throw tree.failure ?? new PluginError('invalid_argument', '页面更新失败，请重试')
      if (reply.kind === 'resync') result = undefined
      outgoing = reply
    }
    if (tree.incomplete) throw new PluginError('invalid_argument', '页面更新中断，请重试')
    return result
  }
  private async recover(message: Message, generation: number) {
    const {tree, publish} = this.tree.stageRecovery()
    try {
      await this.exchange(tree.retry(), generation, tree)
      const result = await this.exchange(message, generation, tree)
      this.current(generation)
      publish()
      this.interrupted = false
      return result
    } finally {
      tree.close()
    }
  }
  private queue(build: () => Message | undefined) {
    if (this.pending >= 4) return Promise.reject(new PluginError('busy', '页面仍在更新'))
    this.pending++
    const generation = this.invalidated
    const next = this.tail
      .then(() => {
        this.current(generation)
        const message = build()
        if (!message) return
        if (this.interrupted && message.kind === 'state') return this.recover(message, generation)
        return this.exchange(message, generation)
      })
      .finally(() => {
        this.pending--
      })
    this.tail = next.catch(() => undefined)
    return next
  }
  open(value: unknown) {
    return this.queue(() => ({kind: 'open', value}))
  }
  update(value: unknown) {
    return this.queue(() => ({kind: 'state', value}))
  }
  resume(value: unknown) {
    return this.queue(() => (this.interrupted ? {kind: 'state', value} : undefined))
  }
  event(node: number, event: string, value?: unknown, entry?: string) {
    this.current()
    const consume = this.tree.action(node, event, entry)
    return this.queue(() => consume(value))
  }
  retry(value?: unknown) {
    return this.queue(() => (this.interrupted ? {kind: 'state', value} : this.tree.retry()))
  }
  async close() {
    if (this.closed) return
    this.closed = true
    this.tree.close()
    await this.send({kind: 'close'})
  }
}
