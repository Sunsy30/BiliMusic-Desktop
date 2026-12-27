import {ROOT_ID, type RemoteMutationRecord, type RemoteElementSerialization, MUTATION_TYPE_INSERT_CHILD as insert, MUTATION_TYPE_REMOVE_CHILD as remove, MUTATION_TYPE_UPDATE_PROPERTY as update} from '@remote-dom/core'
import {RemoteReceiver, type RemoteReceiverElement} from '@remote-dom/core/receivers'
import {PluginError, STANDARD_COMPONENTS, PROTOCOL_LIMITS, validCancelLabel, validateProtocolPayload} from '../../../packages/plugin-sdk/contract.mjs'
import type {StandardBatch, StandardChange, StandardNode, StandardReply} from '../../../packages/plugin-sdk/sdk.mjs'
import {memoryAvailable, reserveMemory, serializedMemoryBytes, type MemoryLease} from '../../shared/memoryBudget'

export type Permission = (value: StandardNode) => boolean
type Row = {id: number; parent: number; children: number[]; value: StandardNode; actions: Record<string, string>; bytes: number}
type Forest = {rows: Map<number, Row>; roots: number[]; bytes: number}
type Packet = {batch: StandardBatch; full: boolean; last: boolean}
type Subscription = () => void
function empty(): Forest {
  return {rows: new Map(), roots: [], bytes: 0}
}
function reject(message = '标准页面更新无效'): never {
  throw new PluginError('invalid_argument', message)
}
function stopped(): never {
  throw new PluginError('stale_context', '页面已失效')
}
function textUpdate(current: StandardNode, change: Extract<StandardChange, {kind: 'text' | 'update'}>): StandardNode {
  if (change.kind !== 'text') return change.value
  if (current.component !== 'Text') reject()
  return {component: 'Text', props: {...current.props, value: change.value}}
}
const key = (id: number) => (id ? String(id) : ROOT_ID)
function checkCancelProps(value: StandardNode) {
  const props = value.props as Record<string, unknown>
  if ('cancellable' in props && props.cancellable !== undefined && typeof props.cancellable !== 'boolean') reject('cancellable 必须为布尔值')
  if ('cancelLabel' in props && props.cancelLabel !== undefined && !validCancelLabel(props.cancelLabel)) reject('cancelLabel 无效')
  if (value.component !== 'Button' && value.component !== 'IconButton' && ('cancellable' in props || 'cancelLabel' in props)) reject('只有 Button 和 IconButton 支持取消字段')
}

// Pressable renders one button-semantics surface; nested interactive controls
// would create ambiguous focus and activation targets inside it.
const INTERACTIVE_COMPONENTS = new Set<StandardNode['component']>(['Button', 'IconButton', 'Input', 'Tabs', 'Menu', 'Pressable', 'TrackRow', 'TrackList', 'VideoPicker', 'Status', 'Dialog', 'DialogFooter'])

// Plan every mutation privately. No listener, receiver or host capability is
// touched until the final fragment has passed validation.
class Transaction {
  readonly graph: Forest
  readonly changes: RemoteMutationRecord[] = []
  readonly dirty = new Set<number>()
  private operations = 0
  private serialized = 0
  private bytes = 0
  account(batch: StandardBatch) {
    this.bytes += new TextEncoder().encode(JSON.stringify(batch)).length
    if (this.bytes > 8 * 1024 * 1024) reject()
  }
  constructor(
    readonly full: boolean,
    base: Forest,
    private readonly allowed: Permission
  ) {
    this.graph = full ? empty() : {rows: new Map(base.rows), roots: base.roots, bytes: base.bytes}
  }
  private get(id: number) {
    return this.graph.rows.get(id) ?? reject()
  }
  private edit(id: number) {
    if (!this.dirty.has(id)) {
      const row = this.get(id)
      this.graph.rows.set(id, {...row, children: row.children.slice(), actions: {...row.actions}})
      this.dirty.add(id)
    }
    return this.get(id)
  }
  private children(parent: number) {
    if (parent) {
      const target = this.edit(parent)
      if (!STANDARD_COMPONENTS[target.value.component].children) reject()
      return target.children
    }
    if (!this.dirty.has(0)) {
      this.graph.roots = this.graph.roots.slice()
      this.dirty.add(0)
    }
    return this.graph.roots
  }
  private serialize(id: number, depth = 1): RemoteElementSerialization {
    if (++this.serialized > PROTOCOL_LIMITS.nodes * 8 || depth > PROTOCOL_LIMITS.depth) reject()
    const row = this.get(id)
    return {type: 1, id: key(id), element: 'bm-' + row.value.component.toLowerCase(), properties: {model: row.value}, children: row.children.map(child => this.serialize(child, depth + 1))}
  }
  private detach(row: Row) {
    const siblings = this.children(row.parent)
    const index = siblings.indexOf(row.id)
    if (index < 0) reject()
    siblings.splice(index, 1)
    this.changes.push([remove, key(row.parent), index])
  }
  private drop(id: number) {
    const pending = [id]
    while (pending.length) {
      const current = pending.pop()!
      const row = this.get(current)
      pending.push(...row.children)
      this.graph.bytes -= row.bytes
      this.graph.rows.delete(current)
      this.dirty.add(current)
    }
  }
  private place(row: Row, parent: number, index: number) {
    let depth = 1
    for (let id = parent; id; id = this.get(id).parent) {
      if (id === row.id || ++depth > PROTOCOL_LIMITS.depth) reject()
    }
    const children = this.children(parent)
    if (index > children.length) reject()
    row.parent = parent
    children.splice(index, 0, row.id)
    this.changes.push([insert, key(parent), this.serialize(row.id, depth), index])
  }
  apply(change: StandardChange) {
    if (++this.operations > PROTOCOL_LIMITS.nodes * 8) reject()
    const {kind, node} = change
    if (kind === 'create') {
      checkCancelProps(change.value)
      if (!this.allowed(change.value) || this.graph.rows.size >= PROTOCOL_LIMITS.nodes || this.graph.rows.has(node)) reject()
      const bytes = serializedMemoryBytes(change.value)
      this.graph.rows.set(node, {id: node, parent: -1, children: [], value: change.value, actions: {}, bytes})
      this.graph.bytes += bytes
      this.dirty.add(node)
      return
    }
    const row = this.edit(node)
    if (kind === 'insert') {
      if (row.parent !== -1) reject()
      this.place(row, change.parent, change.index)
      return
    }
    if (row.parent === -1) reject()
    this.mutate(row, change)
  }
  private mutate(row: Row, change: Exclude<StandardChange, {kind: 'create' | 'insert'}>) {
    const {kind, node} = change
    switch (kind) {
      case 'move':
        this.detach(row)
        this.place(row, change.parent, change.index)
        break
      case 'remove':
        this.detach(row)
        this.drop(node)
        break
      case 'text':
      case 'update': {
        const value = textUpdate(row.value, change)

        checkCancelProps(value)
        if (value.component !== row.value.component || !this.allowed(value)) reject()
        const bytes = serializedMemoryBytes(value)
        this.graph.bytes += bytes - row.bytes
        row.value = value
        row.bytes = bytes
        this.changes.push([update, key(node), 'model', value])
        break
      }
      case 'listen':
      case 'unlisten': {
        const events: readonly string[] = STANDARD_COMPONENTS[row.value.component].events
        if (!events.includes(change.event)) reject()
        if (kind === 'listen') row.actions[change.event] = change.action
        else delete row.actions[change.event]
        break
      }
    }
  }
  private validateDialogFooter(footer: Row) {
    if (!footer.children.length) reject('DialogFooter 不能为空')
    const pending = footer.children.slice()
    let buttons = 0
    while (pending.length) {
      const row = this.get(pending.pop()!)
      if (row.value.component === 'Button') buttons++
      else if (row.value.component === 'Stack') pending.push(...row.children)
      else reject('DialogFooter 只允许包含 Button 或 Stack')
    }
    if (!buttons) reject('DialogFooter 必须包含至少一个 Button')
  }
  private validateFooterParent(row: Row) {
    if (row.value.component !== 'DialogFooter') return
    const parent = row.parent ? this.graph.rows.get(row.parent) : undefined
    if (parent?.value.component !== 'Dialog') reject('DialogFooter 只能作为 Dialog 的直接子节点')
  }
  private validateDialogFooters(row: Row) {
    let footers = 0
    for (const id of row.children) {
      const child = this.get(id)
      if (child.value.component !== 'DialogFooter') continue
      if (++footers > 1) reject('每个 Dialog 最多包含一个 DialogFooter')
      this.validateDialogFooter(child)
    }
  }
  private validateDialogs() {
    let dialog: Row | undefined
    for (const row of this.graph.rows.values()) {
      if (row.value.component === 'Dialog') {
        if (row.parent !== 0) reject('Dialog 必须是根的直接子节点')
        if (dialog) reject('标准页面最多包含一个 Dialog')
        dialog = row
      } else {
        this.validateFooterParent(row)
      }
    }
    if (dialog) this.validateDialogFooters(dialog)
  }
  private validatePressables() {
    for (const row of this.graph.rows.values()) {
      if (row.value.component !== 'Pressable') continue
      const pending = row.children.slice()
      while (pending.length) {
        const child = this.get(pending.pop()!)
        if (INTERACTIVE_COMPONENTS.has(child.value.component)) reject('Pressable 不能包含交互子组件')
        pending.push(...child.children)
      }
    }
  }
  check() {
    const used = new Set<string>()
    for (const row of this.graph.rows.values()) {
      if (row.parent < 0 || !this.allowed(row.value)) reject()
      for (const action of Object.values(row.actions)) {
        if (used.has(action)) reject()
        used.add(action)
      }
    }
    this.validateDialogs()
    this.validatePressables()
  }
}

export class StandardTree {
  private receiver = new RemoteReceiver()
  private graph = empty()
  private pending?: Transaction
  private subscriptions = new Map<number | 'commit', Set<Subscription>>()
  private sequence = 0
  private revision = '0'
  private closed = false
  private failures = 0
  private recovery = false
  private generation = 0
  private rejection?: PluginError
  private bytes = 0
  private memory?: MemoryLease
  constructor(
    readonly page: string,
    private readonly allowed: Permission
  ) {}
  get roots() {
    return this.graph.roots as readonly number[]
  }
  get size() {
    return this.graph.rows.size
  }
  get memoryBytes() {
    return this.bytes
  }
  private accountMemory() {
    if (!this.bytes) {
      this.memory?.release()
      this.memory = undefined
      return
    }
    if (this.memory) this.memory.set(this.bytes)
    else this.memory = reserveMemory('page', this.bytes)
  }
  get listeners() {
    return this.subscriptions.size
  }
  get currentRevision() {
    return this.revision
  }
  get incomplete() {
    return this.recovery || Boolean(this.pending)
  }
  get failed() {
    return this.failures >= 2
  }
  get failure() {
    return this.rejection
  }
  row(id: number) {
    return this.graph.rows.get(id)
  }
  model(id: number) {
    return this.receiver.get<RemoteReceiverElement>({id: key(id)})?.properties.model as StandardNode | undefined
  }
  subscribe(id: number | 'commit', callback: Subscription) {
    if (this.closed) stopped()
    const group = this.subscriptions.get(id) ?? new Set()
    group.add(callback)
    this.subscriptions.set(id, group)
    return () => {
      group.delete(callback)
      if (!group.size && this.subscriptions.get(id) === group) this.subscriptions.delete(id)
    }
  }
  private reply(kind: StandardReply['kind']): StandardReply {
    return {kind, page: this.page, sequence: this.sequence, revision: this.revision}
  }
  private commit(transaction: Transaction) {
    transaction.check()
    const nextBytes = transaction.graph.bytes
    const delta = nextBytes - this.bytes
    if (delta > 0 && memoryAvailable('page') < delta) throw new PluginError('limit_exceeded', '页面内存超出预算')
    const next = transaction.full ? new RemoteReceiver() : this.receiver
    next.connection.mutate(transaction.changes)
    this.graph = transaction.graph
    this.bytes = nextBytes
    this.accountMemory()
    this.receiver = next
    this.publish(transaction.full ? undefined : transaction.dirty)
  }
  private publish(dirty?: Set<number>) {
    this.pending = undefined
    this.failures = 0
    this.recovery = false
    this.rejection = undefined
    this.generation++
    for (const [id, callbacks] of this.subscriptions) if (id === 'commit' || !dirty || dirty.has(id)) for (const notify of callbacks) notify()
  }
  // A resync can contain an abandoned route. Validate it in isolation and
  // only publish after the intended state and its acknowledgements settle.
  stageRecovery() {
    if (this.closed) stopped()
    const tree = new StandardTree(this.page, this.allowed)
    tree.sequence = this.sequence
    tree.revision = this.revision
    const publish = () => {
      if (this.closed || tree.closed || tree.incomplete || tree.failed) stopped()
      this.sequence = tree.sequence
      this.revision = tree.revision
      this.graph = tree.graph
      this.receiver = tree.receiver
      this.bytes = tree.bytes
      this.memory?.release()
      this.memory = tree.memory
      tree.memory = undefined
      this.publish()
    }
    return {tree, publish}
  }
  receive(packet: Packet): StandardReply {
    if (this.closed || this.failed) stopped()
    try {
      const {batch, full, last} = packet
      validateProtocolPayload('StandardBatch', batch)
      if (typeof full !== 'boolean' || typeof last !== 'boolean' || batch.page !== this.page || batch.sequence !== this.sequence + 1 || batch.baseRevision !== this.revision || batch.revision === this.revision) reject()
      if ((this.pending && full !== this.pending.full) || (this.recovery && !full)) reject()
      const transaction = (this.pending ??= new Transaction(full, this.graph, this.allowed))
      transaction.account(batch)
      for (const change of batch.changes) transaction.apply(change)
      if (last) this.commit(transaction)
      this.sequence = batch.sequence
      this.revision = batch.revision
      return this.reply('ack')
    } catch (error) {
      this.pending = undefined
      this.rejection = error instanceof Error && typeof (error as PluginError).code === 'string' ? (error as PluginError) : undefined
      if (this.recovery) this.failures++
      this.recovery = true
      return this.reply('resync')
    }
  }
  retry() {
    if (this.closed) stopped()
    this.failures = 0
    this.pending = undefined
    this.recovery = true
    this.rejection = undefined
    return this.reply('resync')
  }
  resolveCancelAnchor(node: number, event: string, entry?: string): {node: number; entry?: string} | null {
    if (this.closed) return null
    const entryMatches = (row: Row) => {
      const props = row.value.props as Record<string, unknown>
      return !('sourceEntryId' in props) || props.sourceEntryId === entry
    }
    const usable = (row: Row) => {
      const props = row.value.props as Record<string, unknown>
      return props.cancellable === true && Boolean(row.actions[event]) && Boolean(row.actions.cancel) && entryMatches(row)
    }
    const original = this.graph.rows.get(node)
    if (original && usable(original)) return entry === undefined ? {node} : {node, entry}
    if (entry === undefined) return null
    const matches: Row[] = []
    for (const row of this.graph.rows.values()) {
      const props = row.value.props as Record<string, unknown>
      if (props.sourceEntryId === entry && props.cancellable === true && row.actions[event] && row.actions.cancel) matches.push(row)
    }
    if (matches.length !== 1) return null
    return {node: matches[0].id, entry}
  }
  canAction(id: number, event: string, entry?: string) {
    if (this.closed || this.pending || this.recovery || this.failed) return false
    const row = this.graph.rows.get(id)
    if (!row || !row.actions[event]) return false
    if (event === 'cancel' && (row.value.component === 'Button' || row.value.component === 'IconButton')) return false
    const props = row.value.props
    if (('disabled' in props && props.disabled) || ('busy' in props && props.busy) || ('sourceEntryId' in props && props.sourceEntryId !== entry)) return false
    return true
  }
  action(id: number, event: string, entry?: string) {
    const row = this.row(id) ?? stopped()
    if (event === 'cancel' && (row.value.component === 'Button' || row.value.component === 'IconButton')) stopped()
    const action = row.actions[event] ?? stopped()
    const generation = this.generation
    let consumed = false
    const props = row.value.props
    if (('disabled' in props && props.disabled) || ('busy' in props && props.busy) || ('sourceEntryId' in props && props.sourceEntryId !== entry)) stopped()
    return (value?: unknown) => {
      if (consumed || this.closed || this.pending || this.recovery || this.generation !== generation || !this.allowed(row.value)) stopped()
      consumed = true
      return {kind: 'event', page: this.page, revision: this.revision, action, event, entry, value}
    }
  }
  close() {
    this.closed = true
    this.pending = undefined
    this.subscriptions.clear()
    this.receiver = new RemoteReceiver()
    this.graph = empty()
    this.bytes = 0
    this.memory?.release()
    this.memory = undefined
  }
}
