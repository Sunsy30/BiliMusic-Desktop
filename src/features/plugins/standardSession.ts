import {PluginError} from '../../../packages/plugin-sdk/contract.mjs'
import {StandardTree, type Permission} from './standardTree'

type Message = Record<string, unknown>
type Packet = Parameters<StandardTree['receive']>[0]
type Response = Partial<Packet> & {result?: unknown}
type Track = (requestId: string) => void
type Transport = (message: Message, track?: Track) => Promise<Response>
type CancelAnchor = {node: number; entry?: string}

type Intent =
  | {kind: 'open-intent'; value: unknown; track?: Track}
  | {kind: 'state-intent'; value: unknown; track?: Track}
  | {kind: 'resume-intent'; value: unknown; track?: Track}
  | {kind: 'retry-intent'; value?: unknown; track?: Track}
  | {kind: 'event-intent'; node: number; event: string; value?: unknown; entry?: string; actionToken?: string; track?: Track}
  | {kind: 'cancel-intent'; actionToken: string; track?: Track}
  | {kind: 'render-intent'}

function stale(): never {
  throw new PluginError('stale_context', '当前页面已失效')
}

export class StandardSession {
  readonly tree: StandardTree
  private closed = false
  private invalidated = 0
  private interrupted = false
  private tail: Promise<unknown> = Promise.resolve()
  private userPending = 0
  private renderQueued = false
  private renderTail: Promise<unknown> = Promise.resolve()
  onConfirmed?: () => void
  private cancelResolver?: (actionToken: string) => CancelAnchor | undefined
  constructor(
    page: string,
    allowed: Permission,
    private readonly send: Transport,
    private readonly check: () => void,
    onConfirmed?: () => void
  ) {
    this.tree = new StandardTree(page, allowed)
    this.onConfirmed = onConfirmed
  }
  setCancelResolver(resolver: (actionToken: string) => CancelAnchor | undefined) {
    this.cancelResolver = resolver
  }
  invalidate() {
    this.invalidated++
    this.renderQueued = false
  }
  private current(generation?: number) {
    if (this.closed) stale()
    this.check()
    if (generation !== undefined && generation !== this.invalidated) stale()
  }
  private async sendStep(outgoing: Message, generation: number, tree: StandardTree, track?: Track): Promise<Response> {
    let response: Response | undefined
    try {
      response = await this.send(outgoing, track)
      this.current(generation)
      return response
    } catch (error) {
      if (this.lostResponse(generation, tree, response)) this.interrupted = true
      throw error
    }
  }
  private lostResponse(generation: number, tree: StandardTree, response: Response | undefined) {
    if (this.closed) return false
    if (generation === this.invalidated) return !response
    // An old generation can lose a reply or an acknowledgement while a new one starts.
    return !response || Boolean(response.batch) || tree.incomplete
  }
  private applyBatch(response: Packet, main: boolean, tree: StandardTree): Message {
    const reply = tree.receive(response)
    if (main && !tree.incomplete) this.onConfirmed?.()
    if (tree.failed) throw tree.failure ?? new PluginError('invalid_argument', '页面更新失败，请重试')
    return reply
  }
  private async exchange(message: Message, generation: number, tree = this.tree, track?: Track) {
    const main = tree === this.tree
    let result: unknown
    let outgoing = message
    for (;;) {
      this.current(generation)
      const response = await this.sendStep(outgoing, generation, tree, track)
      if (outgoing === message) result = response?.result
      if (!response?.batch) break
      const reply = this.applyBatch(response as Packet, main, tree)
      if (reply.kind === 'resync') result = undefined
      outgoing = reply
    }
    if (tree.incomplete) {
      if (!this.closed) this.interrupted = true
      throw new PluginError('invalid_argument', '页面更新中断，请重试')
    }
    return result
  }
  private async recover(generation: number, track?: Track, followup?: Message) {
    const {tree, publish} = this.tree.stageRecovery()
    try {
      await this.exchange(this.tree.retry(), generation, tree, track)
      if (followup) await this.exchange(followup, generation, tree, track)
      this.current(generation)
      publish()
      this.interrupted = false
      this.onConfirmed?.()
    } finally {
      tree.close()
    }
  }
  private enqueue<T>(intent: Intent, user: boolean): Promise<T> {
    if (this.closed) return Promise.reject(new PluginError('stale_context', '当前页面已失效'))
    if (user && this.userPending >= 4) return Promise.reject(new PluginError('busy', '页面仍在更新'))
    if (user) this.userPending++
    const generation = this.invalidated
    const next = this.tail.then(async () => {
      this.current(generation)
      if (intent.kind === 'render-intent') this.renderQueued = false
      return this.execute(intent, generation)
    })
    const settled = next.finally(() => {
      if (user) this.userPending--
    })
    this.tail = settled.catch(() => undefined)
    return settled as Promise<T>
  }
  private async openAfterRecover(intent: Extract<Intent, {kind: 'open-intent'}>, generation: number) {
    await this.recover(generation, intent.track)
    this.current(generation)
    return this.exchange({kind: 'open', value: intent.value}, generation, this.tree, intent.track)
  }
  private openIntent(intent: Extract<Intent, {kind: 'open-intent'}>, generation: number) {
    if (this.interrupted) return this.openAfterRecover(intent, generation)
    return this.exchange({kind: 'open', value: intent.value}, generation, this.tree, intent.track)
  }
  private stateIntent(intent: Extract<Intent, {kind: 'state-intent'}>, generation: number) {
    const message: Message = {kind: 'state', value: intent.value}
    return this.interrupted ? this.recover(generation, intent.track, message) : this.exchange(message, generation, this.tree, intent.track)
  }
  private resumeIntent(intent: Extract<Intent, {kind: 'resume-intent'}>, generation: number) {
    if (!this.interrupted) return Promise.resolve(undefined)
    return this.recover(generation, intent.track, {kind: 'state', value: intent.value})
  }
  private retryIntent(intent: Extract<Intent, {kind: 'retry-intent'}>, generation: number) {
    const message: Message = {kind: 'state', value: intent.value}
    if (this.interrupted) return this.recover(generation, intent.track, message)
    return this.exchange(this.tree.retry(), generation, this.tree, intent.track)
  }
  private eventMessage(intent: Extract<Intent, {kind: 'event-intent'}>) {
    const consume = this.tree.action(intent.node, intent.event, intent.entry)
    const message = consume(intent.value) as Record<string, unknown>
    if (intent.actionToken !== undefined) message.actionToken = intent.actionToken
    return message
  }
  private async eventAfterRecover(intent: Extract<Intent, {kind: 'event-intent'}>, generation: number) {
    await this.recover(generation, intent.track)
    this.current(generation)
    return this.exchange(this.eventMessage(intent), generation, this.tree, intent.track)
  }
  private eventIntent(intent: Extract<Intent, {kind: 'event-intent'}>, generation: number) {
    if (this.interrupted) return this.eventAfterRecover(intent, generation)
    return this.exchange(this.eventMessage(intent), generation, this.tree, intent.track)
  }
  private cancelMessage(intent: Extract<Intent, {kind: 'cancel-intent'}>) {
    const anchor = this.cancelResolver?.(intent.actionToken)
    if (!anchor) {
      console.warn('BiliMusic: plugin.standard.cancel_anchor_missing', {token: intent.actionToken})
      return undefined
    }
    const message: Message = {
      kind: 'cancel',
      revision: this.tree.currentRevision,
      node: anchor.node,
      actionToken: intent.actionToken
    }
    if (anchor.entry !== undefined) message.entry = anchor.entry
    return message
  }
  private async cancelAfterRecover(intent: Extract<Intent, {kind: 'cancel-intent'}>, generation: number) {
    await this.recover(generation, intent.track)
    this.current(generation)
    const message = this.cancelMessage(intent)
    return message ? this.exchange(message, generation, this.tree, intent.track) : undefined
  }
  private cancelIntent(intent: Extract<Intent, {kind: 'cancel-intent'}>, generation: number) {
    if (this.interrupted) return this.cancelAfterRecover(intent, generation)
    const message = this.cancelMessage(intent)
    return message ? this.exchange(message, generation, this.tree, intent.track) : Promise.resolve(undefined)
  }
  private async renderAfterRecover(generation: number) {
    await this.recover(generation)
    this.current(generation)
    return this.exchange({kind: 'render'}, generation, this.tree)
  }
  private renderIntent(generation: number) {
    if (this.interrupted) return this.renderAfterRecover(generation)
    return this.exchange({kind: 'render'}, generation, this.tree)
  }
  private async execute(intent: Intent, generation: number): Promise<unknown> {
    switch (intent.kind) {
      case 'open-intent':
        return this.openIntent(intent, generation)
      case 'state-intent':
        return this.stateIntent(intent, generation)
      case 'resume-intent':
        return this.resumeIntent(intent, generation)
      case 'retry-intent':
        return this.retryIntent(intent, generation)
      case 'event-intent':
        return this.eventIntent(intent, generation)
      case 'cancel-intent':
        return this.cancelIntent(intent, generation)
      case 'render-intent':
        return this.renderIntent(generation)
    }
  }
  open(value: unknown) {
    return this.enqueue<unknown>({kind: 'open-intent', value}, true)
  }
  update(value: unknown, track?: Track) {
    return this.enqueue<unknown>({kind: 'state-intent', value, track}, true)
  }
  resume(value: unknown) {
    return this.enqueue<unknown>({kind: 'resume-intent', value}, true)
  }
  event(node: number, event: string, value?: unknown, entry?: string, actionToken?: string, track?: Track) {
    this.current()
    return this.enqueue<unknown>({kind: 'event-intent', node, event, value, entry, actionToken, track}, true)
  }
  cancel(actionToken: string, track?: Track) {
    return this.enqueue<unknown>({kind: 'cancel-intent', actionToken, track}, false)
  }
  render() {
    if (this.closed) return Promise.reject(new PluginError('stale_context', '当前页面已失效'))
    if (this.renderQueued) return this.renderTail
    this.renderQueued = true
    const pending = this.enqueue<unknown>({kind: 'render-intent'}, false)
    pending.catch(() => undefined)
    this.renderTail = pending
    return pending
  }
  retry(value?: unknown, track?: Track) {
    return this.enqueue<unknown>({kind: 'retry-intent', value, track}, true)
  }
  async close() {
    if (this.closed) return
    this.closed = true
    this.tree.close()
    await this.send({kind: 'close'})
  }
}
