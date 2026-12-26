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
  private async exchange(message: Message, generation: number) {
    this.current(generation)
    let response = await this.send(message)
    this.current(generation)
    let result = response?.result
    while (response?.batch) {
      const reply = this.tree.receive(response as Packet)
      if (this.tree.failed) throw this.tree.failure ?? new PluginError('invalid_argument', '页面更新失败，请重试')
      if (reply.kind === 'resync') result = undefined
      this.current(generation)
      response = await this.send(reply)
      this.current(generation)
    }
    if (this.tree.incomplete) throw new PluginError('invalid_argument', '页面更新中断，请重试')
    return result
  }
  private queue(build: () => Message) {
    if (this.pending >= 4) return Promise.reject(new PluginError('busy', '页面仍在更新'))
    this.pending++
    const generation = this.invalidated
    const next = this.tail
      .then(() => {
        this.current(generation)
        return this.exchange(build(), generation)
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
  event(node: number, event: string, value?: unknown, entry?: string) {
    this.current()
    const consume = this.tree.action(node, event, entry)
    return this.queue(() => consume(value))
  }
  retry() {
    return this.queue(() => this.tree.retry())
  }
  async close() {
    if (this.closed) return
    this.closed = true
    this.tree.close()
    await this.send({kind: 'close'})
  }
}
