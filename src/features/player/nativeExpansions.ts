import type {NativeAudioState} from './contracts'
import type {Track} from '../../domain/track'

type Groups = Record<string, Track[]>
type Pull = (offset: number) => Promise<NativeAudioState>
type Pending = {intent: number; engine: string; version: number; epoch: number; state: NativeAudioState}

function appendPage(entries: Groups, page: Groups) {
  let count = 0
  for (const [id, parts] of Object.entries(page)) {
    if (!Array.isArray(parts)) return -1
    count += Math.max(1, parts.length)
    if (count > 512) return -1
    entries[id] ??= []
    entries[id].push(...parts)
  }
  return count
}

// Ordered snapshots already passed createSnapshotOrder. Only retain one
// pending read. A skipped version always pulls the latest complete structure.
export class NativeExpansions {
  private engine?: string
  private version = -1
  private epoch = -1
  private pending?: Pending
  private task?: Promise<void>
  private blocked?: number
  get restoring() {
    return !!this.pending || this.blocked === this.intent()
  }
  async settled() {
    while (this.pending) await this.task
    if (this.blocked === this.intent()) throw new Error('原生队列尚未恢复')
  }
  constructor(
    private readonly pull: Pull,
    private readonly epochOf: () => number,
    private readonly deliver: (state: NativeAudioState) => void | false,
    private readonly snapshot?: () => Promise<NativeAudioState>,
    private readonly intent: () => number = () => 0
  ) {}
  receive(state: NativeAudioState) {
    if (state.action) {
      this.deliver(state)
      return
    }
    const {engineInstanceId: engine, expansionVersion: version} = state
    const epoch = this.epochOf()
    if (engine !== this.engine || this.epoch !== epoch || version === undefined) {
      this.pending = undefined
      this.blocked = undefined
      this.version = -1
      this.engine = engine
      this.epoch = epoch
    }
    if (!engine || version === undefined) {
      this.deliver(state)
      return
    }
    if (version < this.version || (this.pending && version < this.pending.version)) return
    if (version === this.version) {
      this.deliver(state)
      return
    }
    if (this.pending?.version === version) {
      this.pending.state = state
      return
    }
    this.pending = undefined
    this.blocked = undefined
    if (!state.hasExpansions || state.expandedEntries !== undefined) {
      this.project(state, version)
      return
    }
    const pending = {engine, version, epoch, state, intent: this.intent()}
    this.pending = pending
    this.task = this.read(pending)
  }
  private project(state: NativeAudioState, version: number) {
    const applied = this.deliver(state)
    if (this.engine !== state.engineInstanceId || this.epoch !== this.epochOf() || version < this.version) return
    if (applied === false && state.expandedEntries) {
      this.blocked = this.intent()
      return
    }
    this.version = version
  }
  private live(pending: Pending) {
    return this.pending === pending && pending.epoch === this.epochOf() && pending.intent === this.intent()
  }
  private async reload(pending: Pending) {
    const fresh = await this.snapshot?.()
    if (!fresh || !this.live(pending) || fresh.engineInstanceId !== pending.engine || fresh.expansionVersion === undefined || fresh.expansionVersion < pending.version) return false
    if (fresh.expansionVersion > pending.version || (fresh.sequence ?? 0) >= (pending.state.sequence ?? 0)) pending.state = fresh
    pending.version = fresh.expansionVersion
    return true
  }
  private async pages(pending: Pending): Promise<NativeAudioState | undefined> {
    if (!pending.state.hasExpansions || pending.state.expandedEntries !== undefined) return pending.state
    const entries = Object.create(null) as Groups
    for (let offset = 0; ; offset += 512) {
      const page = await this.pull(offset)
      if (!this.live(pending) || page.engineInstanceId !== pending.engine || page.expansionVersion !== pending.version || page.expansionOffset !== offset || !page.expandedEntries) return
      const count = appendPage(entries, page.expandedEntries)
      if (count < 0 || (!count && !offset)) return
      if (count < 512) return {...pending.state, expandedEntries: entries}
    }
  }
  private async read(pending: Pending) {
    // A stopped clock cannot trigger recovery. Retry at most twice with
    // a new authoritative header, discarding the whole partial result.
    try {
      const limit = this.snapshot ? 3 : 1
      for (let attempt = 0; attempt < limit && this.live(pending); attempt++) {
        let result: NativeAudioState | undefined
        try {
          if (attempt && !(await this.reload(pending))) continue
          result = await this.pages(pending)
        } catch {
          continue
        }
        if (!result || !this.live(pending)) continue
        this.project({...pending.state, expandedEntries: result.expandedEntries}, pending.version)
        return
      }
      if (this.live(pending)) this.blocked = pending.intent
    } finally {
      if (this.pending === pending) this.pending = undefined
    }
  }
}
