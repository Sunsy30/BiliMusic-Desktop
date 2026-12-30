import {invoke} from '@tauri-apps/api/core'
import {listen as listenEvent} from '../../shared/documentEvents'
import {create} from 'zustand'
import type {StandardAction} from '../../../packages/plugin-ui/index.mjs'
import {PROTOCOL_LIMITS} from '../../../packages/plugin-sdk/contract.mjs'
import type {ViewDeclaration, StandardNode, IconReference} from '../../../packages/plugin-sdk/sdk.mjs'
import type {IconOwner} from '../../shared/icons'
import {memoryAvailable, reserveMemory, serializedMemoryBytes, type MemoryLease} from '../../shared/memoryBudget'
import {randomUuid, requireRandomUuid} from '../../shared/randomUuid'
import {beginEmbeddedView, forgetEmbeddedView, useEmbeddedExtensionView} from './embeddedView'
import {PluginError} from '../../../packages/plugin-sdk/contract.mjs'
import {failure, type PluginSession} from './context'
import type {createContentRegistry} from './contentProviders'
import {StandardSession} from './standardSession'
import {operationTimelineForLocal} from '../../services/operationTimeline'

type Direct = {id: string; title: string; directory: string; ranked: boolean; icon?: IconReference; skeleton?: 'list'; components?: never}
type Declaration = Extract<ViewDeclaration, {renderer: 'standard'}> | Direct
type Registry = ReturnType<typeof createContentRegistry>
type ItemState = {expanded?: string; selected?: string; anchor?: number; input: Map<string, string>}
type Route = {state: unknown; memory: ItemState}
const saved = new WeakMap<PluginSession, Map<string, Route>>()
const savedMemory = new WeakMap<PluginSession, {bytes: number; lease: MemoryLease}>()
function copyMemory(memory: ItemState) {
  const copy: ItemState = {input: new Map(memory.input)}
  if (memory.expanded !== undefined) copy.expanded = memory.expanded
  if (memory.selected !== undefined) copy.selected = memory.selected
  if (memory.anchor !== undefined) copy.anchor = memory.anchor
  return copy
}
function itemMemoryBytes(memory: ItemState) {
  let bytes = (memory.expanded?.length ?? 0) * 2 + (memory.selected?.length ?? 0) * 2
  if ('input' in memory && memory.input instanceof Map) {
    for (const [key, value] of memory.input) bytes += (key.length + value.length) * 2
  }
  return bytes
}
function routeMemoryBytes(route: Route) {
  return serializedMemoryBytes(route.state) + itemMemoryBytes(route.memory)
}
function accountSaved(session: PluginSession, delta: number) {
  const current = savedMemory.get(session)
  const bytes = Math.max(0, (current?.bytes ?? 0) + delta)
  if (!bytes) {
    current?.lease.release()
    savedMemory.delete(session)
    return
  }
  if (current) {
    current.bytes = bytes
    current.lease.set(bytes)
  } else savedMemory.set(session, {bytes, lease: reserveMemory('page', bytes)})
}
function removeSavedRoute(session: PluginSession, id: string) {
  const records = saved.get(session)
  const route = records?.get(id)
  if (!records || !route) return
  records.delete(id)
  accountSaved(session, -routeMemoryBytes(route))
  if (!records.size) saved.delete(session)
}
function saveRoute(session: PluginSession, id: string, route: Route) {
  const records = saved.get(session) ?? new Map<string, Route>()
  const previous = records.get(id)
  if (previous) {
    records.delete(id)
    accountSaved(session, -routeMemoryBytes(previous))
  }
  const bytes = routeMemoryBytes(route)
  while (bytes > memoryAvailable('page') && records.size) {
    const first = records.keys().next().value
    if (first === undefined) break
    const removed = records.get(first)!
    records.delete(first)
    accountSaved(session, -routeMemoryBytes(removed))
  }
  if (bytes > memoryAvailable('page')) return
  records.set(id, route)
  saved.set(session, records)
  accountSaved(session, bytes)
  while (records.size > 12) {
    const first = records.keys().next().value
    if (first === undefined) break
    const removed = records.get(first)!
    records.delete(first)
    accountSaved(session, -routeMemoryBytes(removed))
  }
}
const navigationEvents = new Set(['press', 'doublePress', 'select', 'menu', 'selectVideo', 'submit', 'change'])
type PageState = {loading: boolean; error: boolean; route: number; exited: boolean}
export const useStandardPages = create<{pages: StandardPage[]}>(() => ({pages: []}))
const pages = () => useStandardPages.getState().pages
function store(pages: StandardPage[]) {
  useStandardPages.setState({pages})
}
function validIcon(owner: IconOwner, icon?: IconReference) {
  if (!icon) return true
  // StandardTree validates host IDs against the component's wire contract.
  if (icon.kind === 'host') return true
  return Boolean(owner.iconDocuments?.[icon.id] && owner.manifest.contributes?.icons?.some(it => it.id === icon.id))
}

// A passive, titled introduction before a track list on a pushed route.
// Ordinary rows, square cover art and interactive controls keep their layout.
export function isDetailHeader(tree: StandardSession['tree'], nested: boolean) {
  if (!nested || tree.roots.length !== 2 || tree.model(tree.roots[1])?.component !== 'TrackList') return false
  const row = tree.row(tree.roots[0])
  if (row?.value.component !== 'Stack' || row.value.props.direction !== 'row') return false
  if (row.children.length === 2) {
    const image = tree.model(row.children[0])
    if (image?.component !== 'Artwork' || image.props.shape !== 'avatar') return false
  } else if (row.children.length !== 1) return false
  const copy = tree.row(row.children[row.children.length - 1])
  if (copy?.value.component !== 'Stack' || copy.value.props.direction !== 'column') return false
  if (!copy.children.length || copy.children.length > 2) return false
  return copy.children.every((id, index) => {
    const text = tree.model(id)
    return text?.component === 'Text' && text.props.tone === (index ? 'secondary' : 'primary')
  })
}

export const STANDARD_DIRTY_EVENT = 'bilimusic-standard-page-dirty'
const DEFAULT_CANCEL_LABEL = '取消'
type ActionPhase = 'active' | 'cancelling' | 'settled'
type ActionRecord = {
  token: string
  node: number
  entry?: string
  event: string
  phase: ActionPhase
  treeRevision: string
  currentRequestId?: string
  cancellable: boolean
  cancelLabel?: string
  cancelled: boolean
  terminal: boolean
  cancelDone?: boolean
  cancelTask?: Promise<void>
}
export type StandardActionSnapshot = {
  readonly busy: boolean
  readonly phase?: 'active' | 'cancelling'
  readonly triggerNode?: number
  readonly cancel?: {
    readonly node: number
    readonly token: string
    readonly label: string
    readonly phase: 'active' | 'cancelling'
  }
}
const IDLE_ACTION: StandardActionSnapshot = Object.freeze({busy: false})
type PendingRequest = {cancelled: boolean; reject?: (reason: unknown) => void}
type PendingInput = {node: number; event: string; value: string; entry?: string; lifecycle: number}
type PushRoute = {from: Route; applying: boolean; requestId?: string}
function actionToken(): string {
  const token = randomUuid()
  if (!token) throw new Error('当前环境无法生成安全标识')
  return token
}
function isCancelControl(component: string): boolean {
  return component === 'Button' || component === 'IconButton'
}
function cancelledError() {
  return new PluginError('cancelled', '操作已取消')
}
function asError(reason: unknown): Error {
  if (reason instanceof Error) return reason
  const detail = reason && typeof reason === 'object' ? (reason as {message?: unknown}).message : undefined
  const error = new Error(typeof detail === 'string' ? detail : String(reason))
  return reason && typeof reason === 'object' ? Object.assign(error, reason) : error
}
function sameActionSnapshot(a: StandardActionSnapshot, b: StandardActionSnapshot) {
  return a.busy === b.busy && a.phase === b.phase && a.triggerNode === b.triggerNode && a.cancel?.node === b.cancel?.node && a.cancel?.token === b.cancel?.token && a.cancel?.label === b.cancel?.label && a.cancel?.phase === b.cancel?.phase
}
const PROTOCOL_GENERATION_KINDS = new Set(['open', 'state', 'resume', 'event', 'ack', 'resync', 'render', 'cancel', 'retry', 'close', 'suspend'])
let dirtyListener: Promise<void> | undefined
function ensureDirtyListener(): Promise<void> {
  if (dirtyListener) return dirtyListener
  if (typeof window === 'undefined') return Promise.resolve()
  const pending = Promise.resolve()
    .then(async () => {
      if (typeof listenEvent !== 'function') throw new Error('标准页刷新监听不可用')
      await listenEvent(STANDARD_DIRTY_EVENT, event => dispatchStandardDirty(event.payload))
      return undefined
    })
    .catch(error => {
      if (dirtyListener === pending) dirtyListener = undefined
      throw error
    })
  dirtyListener = pending
  return pending
}
export function dispatchStandardDirty(payload: unknown) {
  for (const page of pages()) page.handleDirty(payload)
}

export class StandardPage {
  readonly id = requireRandomUuid()
  readonly runtime: StandardSession
  readonly status = create<PageState>(() => ({loading: true, error: false, route: 0, exited: false}))
  memory: ItemState = {input: new Map()}
  private readonly pageAbort = new AbortController()
  private readonly pendingRequests = new Map<string, PendingRequest>()
  private readonly history: Route[] = []
  private pushing?: PushRoute
  private restoring?: {revision: number; route: Route}
  private alive = true
  private active = true
  private exited = false
  private notifiedSuspend = false
  private resumeRemountRequired = false
  private suspending: Promise<void> = Promise.resolve()
  private opened = false
  private initial: unknown
  private version = 0
  private latest: unknown
  private undeclared = new Set<string>()
  private routeMemory?: MemoryLease
  private currentGeneration = 0
  private pendingGenerations: number[] = []
  private action?: ActionRecord
  private readonly actionRecords = new Map<string, ActionRecord>()
  private actionSnapshot: StandardActionSnapshot = IDLE_ACTION
  private readonly actionListeners = new Set<() => void>()
  private pendingInput?: PendingInput
  private cancelFocusToken?: string
  constructor(
    readonly session: PluginSession,
    readonly declaration: Declaration,
    readonly owner: IconOwner,
    private registry: Registry
  ) {
    const prior = saved.get(session)?.get(declaration.id)
    if (prior) {
      this.memory = prior.memory
      this.latest = prior.state
      removeSavedRoute(session, declaration.id)
    }
    session.signal.addEventListener('abort', this.dispose, {once: true})
    this.runtime = new StandardSession(
      this.id,
      node => this.allowed(node),
      (message, track) => this.call(message, track),
      () => this.check(),
      () => this.onConfirmedTree()
    )
    this.runtime.setCancelResolver(token => this.resolveCancelAnchor(token))
    this.accountRoutes()
  }
  private accountRoutes() {
    const bytes = serializedMemoryBytes(this.latest) + this.history.reduce((total, route) => total + routeMemoryBytes(route), 0) + (this.pushing ? routeMemoryBytes(this.pushing.from) : 0) + itemMemoryBytes(this.memory)
    if (!bytes) {
      this.routeMemory?.release()
      this.routeMemory = undefined
      return
    }
    if (this.routeMemory) this.routeMemory.set(bytes)
    else this.routeMemory = reserveMemory('page', bytes)
  }
  private dispose = () => this.destroy()
  get signal() {
    return this.pageAbort.signal
  }
  get source() {
    return this.registry.forPlugin(this.session.manifest.id)
  }
  get generation() {
    return this.currentGeneration
  }
  get activeAction() {
    return this.action
  }
  subscribeAction = (callback: () => void) => {
    this.actionListeners.add(callback)
    return () => {
      this.actionListeners.delete(callback)
    }
  }
  getActionSnapshot = () => this.actionSnapshot
  private notifyAction() {
    for (const callback of [...this.actionListeners]) callback()
  }
  private refreshActionSnapshot() {
    const record = this.action
    if (!record || record.terminal) {
      if (!sameActionSnapshot(this.actionSnapshot, IDLE_ACTION)) {
        this.actionSnapshot = IDLE_ACTION
        this.notifyAction()
      }
      return
    }
    const anchor = this.resolveAnchor(record)
    const node = anchor?.node ?? record.node
    const phase = record.phase === 'cancelling' ? 'cancelling' : 'active'
    let cancel: StandardActionSnapshot['cancel']
    if (anchor && record.cancellable) {
      const row = this.runtime.tree.row(anchor.node)
      const props = row?.value.props
      if (row && props && 'cancellable' in props && props.cancellable === true && row.actions.cancel) {
        const label = 'cancelLabel' in props && typeof props.cancelLabel === 'string' ? props.cancelLabel : DEFAULT_CANCEL_LABEL
        cancel = {node: anchor.node, token: record.token, label, phase}
      }
    }
    const next: StandardActionSnapshot = {busy: true, phase, triggerNode: node, cancel}
    if (!sameActionSnapshot(this.actionSnapshot, next)) {
      this.actionSnapshot = next
      this.notifyAction()
    }
  }
  private acceptResponse(raw: unknown, kind: unknown) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
    // Action dispatch replies are plugin business state. Only explicit protocol
    // replies carry the host page generation, even if business data happens to
    // contain a field with the same name.
    if (typeof kind !== 'string' || !PROTOCOL_GENERATION_KINDS.has(kind)) return raw
    if (!Object.prototype.hasOwnProperty.call(raw, 'pageGeneration')) return raw
    const {pageGeneration, ...rest} = raw as Record<string, unknown>
    if (typeof pageGeneration === 'number' && Number.isSafeInteger(pageGeneration) && pageGeneration >= 0) {
      this.confirmGeneration(pageGeneration)
    }
    return rest
  }
  private confirmGeneration(generation: number) {
    if (!this.alive || generation < this.currentGeneration) return
    const matched = this.pendingGenerations.includes(generation)
    if (generation > this.currentGeneration) this.currentGeneration = generation
    this.pendingGenerations = this.pendingGenerations.filter(item => item > this.currentGeneration)
    if (matched) this.scheduleRender()
  }
  handleDirty(payload: unknown) {
    if (!this.alive || this.exited) return
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return
    let size = 0
    try {
      size = new TextEncoder().encode(JSON.stringify(payload)).length
    } catch {
      return
    }
    if (size > 1024) return
    const record = payload as Record<string, unknown>
    const keys = Object.keys(record)
    if (keys.length !== 5 || !keys.every(key => ['instance', 'plugin', 'viewId', 'page', 'generation'].includes(key))) return
    const {instance, plugin, viewId, page, generation} = record
    if (typeof instance !== 'string' || instance.length > 128 || typeof plugin !== 'string' || plugin.length > 128 || typeof viewId !== 'string' || viewId.length > 128 || typeof page !== 'string' || page.length > 128) return
    if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) return
    if (instance !== this.session.instance || plugin !== this.session.manifest.id || viewId !== this.declaration.id || page !== this.id) return
    if (generation < this.currentGeneration) return
    if (generation === this.currentGeneration) {
      if (this.active && this.visible && !this.exited) this.scheduleRender()
      return
    }
    const merged = [...this.pendingGenerations.filter(item => item !== generation), generation].sort((a, b) => a - b)
    this.pendingGenerations = merged.slice(-2)
  }
  private scheduleRender() {
    if (!this.alive || !this.active || this.exited) return
    void this.runtime.render().catch(error => {
      const code = (error as {code?: string})?.code
      if (code !== 'cancelled' && code !== 'stale_context') {
        console.warn('BiliMusic: plugin.standard.render_failed', {plugin: this.session.manifest.id, viewId: this.declaration.id, page: this.id, code})
      }
    })
  }
  private call<T>(message: Record<string, unknown>, track?: (requestId: string) => void): Promise<T> {
    const requestId = requireRandomUuid()
    return new Promise<T>((resolve, reject) => {
      const entry: PendingRequest = {cancelled: false, reject}
      this.pendingRequests.set(requestId, entry)
      try {
        track?.(requestId)
      } catch (error) {
        this.pendingRequests.delete(requestId)
        reject(asError(error))
        return
      }
      if (entry.cancelled) return
      invoke<unknown>('extension_standard_view', {
        instance: this.session.instance,
        id: this.declaration.id,
        page: this.id,
        message,
        requestId
      })
        .then(
          raw => {
            if (entry.cancelled) return undefined
            this.pendingRequests.delete(requestId)
            try {
              resolve(this.acceptResponse(raw, message.kind) as T)
            } catch (error) {
              reject(asError(error))
            }
            return undefined
          },
          error => {
            if (entry.cancelled) return undefined
            this.pendingRequests.delete(requestId)
            reject(asError(error))
            return undefined
          }
        )
        .catch(error => reject(asError(error)))
    })
  }
  private cancelRequest(requestId: string) {
    const entry = this.pendingRequests.get(requestId)
    if (!entry) return
    entry.cancelled = true
    this.pendingRequests.delete(requestId)
    void invoke('extension_cancel', {requestId}).catch(() => undefined)
    entry.reject?.(cancelledError())
  }
  private noticeSuspend() {
    if ('directory' in this.declaration || !this.alive || this.notifiedSuspend) return
    this.notifiedSuspend = true
    const notice = () =>
      invoke('extension_standard_view', {
        instance: this.session.instance,
        id: this.declaration.id,
        page: this.id,
        message: {kind: 'suspend'}
      }).then(
        () => undefined,
        () => undefined
      )
    this.suspending = this.suspending.then(notice, notice)
  }
  private cancelPending() {
    for (const requestId of [...this.pendingRequests.keys()]) this.cancelRequest(requestId)
  }
  check() {
    this.session.check()
    if (!this.alive) failure('stale_context', '页面已关闭')
    if (this.exited) failure('stale_context', '页面已退出')
  }
  private finishAction(record: ActionRecord, cancelled: boolean, flush = true) {
    if (record.terminal) return
    record.terminal = true
    record.phase = 'settled'
    if (this.action === record) this.action = undefined
    if (!cancelled || record.cancelDone) {
      if (this.actionRecords.get(record.token) === record) this.actionRecords.delete(record.token)
    }
    this.refreshActionSnapshot()
    if (flush) this.flushPendingInput()
  }
  private dropPendingInput(reason: string) {
    const pending = this.pendingInput
    if (!pending) return
    this.pendingInput = undefined
    console.warn('BiliMusic: plugin.standard.input_dropped', {plugin: this.session.manifest.id, viewId: this.declaration.id, page: this.id, reason})
  }
  private abortAction(flush = false) {
    const record = this.action
    if (!record || record.terminal) return
    record.cancelled = true
    const requestId = record.currentRequestId
    this.finishAction(record, true, flush)
    if (this.actionRecords.get(record.token) === record) this.actionRecords.delete(record.token)
    if (requestId) this.cancelRequest(requestId)
  }
  private cancelForLifecycle() {
    this.cancelFocusToken = undefined
    this.dropPendingInput('lifecycle')
    const record = this.action
    if (!record || record.terminal) return
    record.cancelled = true
    this.finishAction(record, true, false)
    if (this.actionRecords.get(record.token) === record) this.actionRecords.delete(record.token)
  }
  private flushPendingInput() {
    const pending = this.pendingInput
    if (!pending || this.action || !this.alive || this.exited || !this.active) return
    this.pendingInput = undefined
    if (pending.lifecycle !== this.version) {
      console.warn('BiliMusic: plugin.standard.input_dropped', {plugin: this.session.manifest.id, viewId: this.declaration.id, page: this.id, reason: 'revision'})
      return
    }
    const row = this.runtime.tree.row(pending.node)
    if (!row || row.value.component !== 'Input' || !row.actions[pending.event] || ('disabled' in row.value.props && row.value.props.disabled)) {
      console.warn('BiliMusic: plugin.standard.input_dropped', {plugin: this.session.manifest.id, viewId: this.declaration.id, page: this.id, reason: 'node'})
      return
    }
    void this.event(pending.node, pending.event, pending.value, pending.entry)
  }
  input(node: number, value: string, event = 'input', entry?: string) {
    if (!this.alive || this.exited) return Promise.resolve()
    if (this.action) {
      this.pendingInput = {node, event, value, entry, lifecycle: this.version}
      return Promise.resolve()
    }
    return this.event(node, event, value, entry)
  }
  private resolveAnchor(record: ActionRecord) {
    const tree = this.runtime.tree
    record.treeRevision = tree.currentRevision
    const anchor = tree.resolveCancelAnchor(record.node, record.event, record.entry)
    if (!anchor) return undefined
    record.node = anchor.node
    const row = tree.row(anchor.node)
    const props = row?.value.props
    record.cancellable = Boolean(props && 'cancellable' in props && props.cancellable === true)
    record.cancelLabel = props && 'cancelLabel' in props && typeof props.cancelLabel === 'string' ? props.cancelLabel : undefined
    return anchor
  }
  private resolveCancelAnchor(token: string): {node: number; entry?: string} | undefined {
    const record = this.actionRecords.get(token) ?? (this.action?.token === token ? this.action : undefined)
    if (!record) return undefined
    if (!this.alive || this.exited || !this.active || !this.visible) return undefined
    if (record.terminal && !record.cancelled) return undefined
    const anchor = this.resolveAnchor(record)
    if (!anchor) {
      console.warn('BiliMusic: plugin.standard.cancel_anchor_missing', {plugin: this.session.manifest.id, viewId: this.declaration.id, page: this.id, token})
      return undefined
    }
    const row = this.runtime.tree.row(anchor.node)
    if (!row || !row.actions[record.event] || !row.actions.cancel) {
      console.warn('BiliMusic: plugin.standard.cancel_anchor_missing', {plugin: this.session.manifest.id, viewId: this.declaration.id, page: this.id, token})
      return undefined
    }
    const props = row.value.props as Record<string, unknown>
    if (props.cancellable !== true) {
      console.warn('BiliMusic: plugin.standard.cancel_anchor_missing', {plugin: this.session.manifest.id, viewId: this.declaration.id, page: this.id, token})
      return undefined
    }
    return record.entry === undefined ? {node: anchor.node} : {node: anchor.node, entry: record.entry}
  }
  onConfirmedTree() {
    if (!this.alive) return
    const record = this.action
    if (record && !record.terminal) {
      this.resolveAnchor(record)
      this.refreshActionSnapshot()
    }
  }
  cancelAction(token: string) {
    const record = this.action
    if (!record || record.token !== token || record.terminal) return false
    if (record.phase === 'cancelling') return true
    if (!this.alive || this.exited || !this.visible) {
      this.cancelForLifecycle()
      this.cancelPending()
      return true
    }
    record.phase = 'cancelling'
    record.cancelled = true
    this.refreshActionSnapshot()
    if (record.currentRequestId) this.cancelRequest(record.currentRequestId)
    if (record.cancellable) {
      const task = this.runtime
        .cancel(token)
        .then(
          () => undefined,
          error => {
            const code = (error as {code?: string})?.code
            if (code !== 'stale_context' && code !== 'cancelled') {
              console.warn('BiliMusic: plugin.standard.cancel_failed', {plugin: this.session.manifest.id, viewId: this.declaration.id, page: this.id, token, code})
            }
          }
        )
        .finally(() => {
          record.cancelDone = true
          if (record.terminal && this.actionRecords.get(token) === record) this.actionRecords.delete(token)
        })
      record.cancelTask = task
      void task
    } else {
      record.cancelDone = true
    }
    return true
  }
  noteCancelFocus(token: string) {
    this.cancelFocusToken = token
  }
  clearCancelFocus(token: string) {
    if (this.cancelFocusToken === token) this.cancelFocusToken = undefined
  }
  consumeCancelFocus(token: string) {
    if (this.cancelFocusToken !== token) return false
    this.cancelFocusToken = undefined
    return true
  }
  exit() {
    if (!this.alive || this.exited) return
    this.cancelForLifecycle()
    this.exited = true
    ++this.version
    this.runtime.invalidate()
    this.noticeSuspend()
    this.cancelPending()
    this.status.setState({exited: true})
  }
  // Plain-JS renderers may allocate fresh node IDs when the parent is rebuilt.
  // Legacy submit-only plugins keep using this structural key for route drafts.
  inputKey(node: number, label: string) {
    const tree = this.runtime.tree
    const path: number[] = []
    for (let row = tree.row(node); row; row = tree.row(row.parent)) {
      const siblings = tree.row(row.parent)?.children ?? tree.roots
      path.push(siblings.indexOf(row.id))
    }
    return JSON.stringify([label, path])
  }
  remember(key: 'expanded' | 'selected', value?: string) {
    this.memory[key] = value
    this.accountRoutes()
  }
  get hasParent() {
    return this.history.length > 0
  }
  get visible() {
    return this.alive && this.active
  }
  get canPlay() {
    return Boolean(this.registry.actions?.play) && this.session.grants.some(grant => grant.name === 'player.control')
  }
  play(snapshot: import('./content').Snapshot, id: string) {
    if (!this.visible || !this.registry.actions?.play) return false
    if (!this.canPlay) return false
    void this.registry.actions.play(this.session, snapshot, id, this.declaration.title).catch(() => {
      if (this.visible) this.fail()
    })
    return true
  }
  bind(snapshot: import('./content').Snapshot, id: string, track: import('../../domain/track').Track) {
    this.registry.actions?.select?.(this.session, snapshot, id, track)
  }
  get canSelect() {
    return this.session.grants.some(grant => grant.name === 'catalog.search')
  }
  private reportUndeclared(component: string) {
    if (this.undeclared.has(component)) return
    this.undeclared.add(component)
    console.warn('BiliMusic: plugin.standard.undeclared_component', {
      plugin: this.session.manifest.id,
      version: this.session.manifest.version,
      viewId: this.declaration.id,
      component
    })
  }
  private allowed(node: StandardNode) {
    this.check()
    const {components} = this.declaration
    if (components && !components.includes(node.component)) {
      this.reportUndeclared(node.component)
      throw new PluginError('invalid_argument', `组件 ${node.component} 未在 manifest.components 中声明（视图 ${this.declaration.id}）`)
    }
    switch (node.component) {
      case 'VideoPicker':
        return this.canSelect && !this.source.signal.aborted
      case 'TrackList':
      case 'TrackRow':
        return !this.source.signal.aborted
      case 'Artwork':
        this.session.artworkSource(node.props.artwork, this.id)
        return true
      case 'Input':
        return validIcon(this.owner, node.props.leadingIcon)
      case 'Button':
      case 'IconButton':
        return validIcon(this.owner, node.props.icon)
      case 'Menu':
        return node.props.items.every(item => validIcon(this.owner, item.icon)) && validIcon(this.owner, node.props.trigger?.icon)
      case 'Notice':
      case 'Badge':
        return !node.props.icon || validIcon(this.owner, node.props.icon)
      case 'Icon':
        return validIcon(this.owner, node.props.icon)
      default:
        return true
    }
  }
  private showRuntime(initial: unknown, restoring: Route | undefined, remountRequired: boolean) {
    if (!this.opened) return this.runtime.open(this.initial)
    if (initial !== undefined) return this.runtime.update(initial)
    const value = restoring ? restoring.state : this.latest
    if (remountRequired) return this.runtime.update(value)
    return this.runtime.resume(value)
  }
  async show(initial: unknown) {
    if (this.action) {
      this.dropPendingInput('show')
      this.abortAction(false)
    }
    this.active = true
    this.exited = false
    if (this.status.getState().exited) this.status.setState({exited: false})
    if ('directory' in this.declaration) {
      this.status.setState({loading: false, error: false})
      return
    }
    if (this.opened && this.notifiedSuspend) {
      // A hidden page can exchange resync/state messages to restore a parent.
      // Only a real show may re-enable timers, including when the tree is idle.
      this.resumeRemountRequired = false
      this.suspending = this.suspending
        .catch(() => undefined)
        .then(async () => {
          if (!this.visible || this.exited) return undefined
          try {
            const resumed = await this.call<{remountRequired?: unknown}>({kind: 'resume'})
            this.resumeRemountRequired = resumed?.remountRequired === true
          } catch (error) {
            this.notifiedSuspend = true
            throw error
          }
          return undefined
        })
    }
    this.notifiedSuspend = false
    const revision = ++this.version
    const restoring = this.restoring?.route
    const reset = initial !== undefined && (this.history.length || this.pushing || this.restoring)
    this.pushing = undefined
    this.restoring = undefined
    if (initial !== undefined) this.latest = initial
    this.initial = this.latest
    this.accountRoutes()
    try {
      await ensureDirtyListener()
      await this.suspending
      if (!this.alive || revision !== this.version) return
      const remountRequired = this.resumeRemountRequired
      this.resumeRemountRequired = false
      await this.showRuntime(initial, restoring, remountRequired)
      this.opened = true
      this.check()
      if (revision !== this.version) return
      if (reset) {
        this.history.length = 0
        this.commitRoute({state: initial, memory: {input: new Map()}})
      } else if (restoring) this.commitRoute(restoring)
      else this.status.setState({loading: false, error: false})
    } catch {
      if (revision === this.version) this.fail()
    }
  }
  private fail() {
    if (this.alive) this.status.setState({loading: false, error: true})
  }
  async retry() {
    if (this.visible && this.notifiedSuspend) return this.show(this.latest)
    if (!this.opened && !this.runtime.tree.incomplete) return this.show(this.initial)
    try {
      await this.runtime.retry(this.latest)
      this.opened = true
      this.check()
      this.status.setState({loading: false, error: false})
    } catch {
      this.fail()
    }
  }
  private parentRoute(): Route {
    const memory = copyMemory(this.memory)
    const data = JSON.stringify([this.latest, {...memory, input: [...memory.input]}])
    if (this.history.length >= PROTOCOL_LIMITS.navigationDepth || new TextEncoder().encode(data).length > PROTOCOL_LIMITS.navigationBytes) {
      failure('limit_exceeded', '无法保存更多页面')
    }
    return {state: this.latest, memory}
  }
  private commitRoute(route: Route) {
    this.latest = route.state
    this.memory = route.memory
    this.accountRoutes()
    this.status.setState(previous => ({route: previous.route + 1, loading: false, error: false}))
  }
  private async restore(route: Route) {
    const revision = ++this.version
    this.restoring = {revision, route}
    try {
      this.check()
      await this.runtime.update(route.state)
      if (this.alive && this.version === revision) this.commitRoute(route)
    } catch {
      if (this.alive && this.version === revision) {
        this.history.push(route)
        this.accountRoutes()
        this.fail()
      }
    } finally {
      if (this.restoring?.revision === revision) this.restoring = undefined
    }
  }
  back = () => {
    if (!this.visible || this.exited) return false
    const pending = this.pushing
    const record = this.action
    this.dropPendingInput('back')
    this.pushing = undefined
    this.abortAction(false)
    this.runtime.invalidate()
    this.accountRoutes()
    if (pending) {
      // A cancelled dispatch must not enter the child later. If the UI update
      // already began, the session serializes restoration after its final ack.
      // While the dispatch request is still pending, cancel just that request
      // so the parent restore and other pages are unaffected.
      if (pending.applying) void this.restore(pending.from)
      else {
        ++this.version
        if (pending.requestId) this.cancelRequest(pending.requestId)
        if (record?.currentRequestId) this.cancelRequest(record.currentRequestId)
      }
      return true
    }
    const previous = this.history.pop()
    this.accountRoutes()
    if (!previous) return false
    void this.restore(previous)
    return true
  }
  private actionStillCurrent(record: ActionRecord, lifecycle: number) {
    return this.alive && !this.exited && this.visible && !record.cancelled && this.action === record && lifecycle === this.version
  }
  private trackActionRequest(record: ActionRecord, id: string, push?: PushRoute) {
    record.currentRequestId = id
    if (push) push.requestId = id
    if (record.cancelled) this.cancelRequest(id)
  }
  private releasePush(push: PushRoute | undefined) {
    if (this.pushing !== push) return
    this.pushing = undefined
    if (this.alive) this.accountRoutes()
  }
  private commitPush(push: PushRoute | undefined, state: unknown) {
    if (!push) {
      this.latest = state
      return
    }
    this.pushing = undefined
    this.history.push(push.from)
    this.commitRoute({state, memory: {input: new Map()}})
  }
  private shouldFailAction(record: ActionRecord, lifecycle: number, error: unknown) {
    const code = (error as {code?: string})?.code
    if (record.cancelled || code === 'cancelled' || code === 'stale_context') return false
    return this.actionStillCurrent(record, lifecycle) || (this.visible && lifecycle === this.version)
  }
  private async runAction(record: ActionRecord, value: unknown, lifecycle: number) {
    let push: PushRoute | undefined
    try {
      const result = await this.runtime.event(record.node, record.event, value, record.entry, record.token, id => this.trackActionRequest(record, id))
      if (!this.actionStillCurrent(record, lifecycle)) return
      this.onConfirmedTree()
      if (result == null) return
      const request = typeof result === 'string' ? {action: result} : (result as StandardAction)
      if (!request || typeof request.action !== 'string') return
      if (request.navigation === 'push' && navigationEvents.has(record.event)) {
        push = {from: this.parentRoute(), applying: false}
        this.pushing = push
        this.accountRoutes()
      }
      const state = await this.call({kind: 'dispatch', action: request.action, payload: 'payload' in request ? request.payload : null, event: record.event, entry: record.entry}, id => this.trackActionRequest(record, id, push))
      if (!this.actionStillCurrent(record, lifecycle)) return
      if (state == null) return
      if (push) push.applying = true
      await this.runtime.update(state, id => this.trackActionRequest(record, id))
      if (!this.actionStillCurrent(record, lifecycle)) return
      this.commitPush(push, state)
    } catch (error) {
      if (this.shouldFailAction(record, lifecycle, error)) this.fail()
    } finally {
      this.releasePush(push)
      if (!record.terminal) this.finishAction(record, record.cancelled)
    }
  }
  private async rangeEvent(node: number, event: string, value?: unknown, entry?: string) {
    const tree = this.runtime.tree
    if (!tree.row(node)?.actions.range) return
    const revision = this.version
    try {
      const result = await this.runtime.event(node, event, value, entry)
      if (result == null || !this.visible || this.exited || revision !== this.version) return
      await this.dispatchRange(result, event, revision, entry)
    } catch (error) {
      if (this.visible && revision === this.version && (error as {code?: string})?.code !== 'stale_context') this.fail()
    }
  }
  async event(node: number, event: string, value?: unknown, entry?: string) {
    if (!this.visible || this.exited || this.restoring || this.pushing) return
    if (event === 'range') return this.rangeEvent(node, event, value, entry)
    if (this.action) return
    const tree = this.runtime.tree
    const row = tree.row(node)
    if (!row) return
    const props = row.value.props as Record<string, unknown>
    const source = props.sourceEntryId
    const effectiveEntry = entry ?? (typeof source === 'string' ? source : undefined)
    if (!tree.canAction(node, event, effectiveEntry)) return
    if (event === 'cancel' && isCancelControl(row.value.component)) return
    const token = actionToken()
    const record: ActionRecord = {
      token,
      node,
      entry: effectiveEntry,
      event,
      phase: 'active',
      treeRevision: tree.currentRevision,
      cancellable: props.cancellable === true,
      cancelLabel: typeof props.cancelLabel === 'string' ? props.cancelLabel : undefined,
      cancelled: false,
      terminal: false
    }
    this.action = record
    this.actionRecords.set(token, record)
    this.refreshActionSnapshot()
    await this.runAction(record, value, this.version)
  }
  private async dispatchRange(result: unknown, event: string, revision: number, entry?: string) {
    const request = typeof result === 'string' ? {action: result} : (result as StandardAction)
    if (!request || typeof request.action !== 'string') return
    this.check()
    const push: PushRoute | undefined = request.navigation === 'push' && navigationEvents.has(event) ? {from: this.parentRoute(), applying: false} : undefined
    if (push) this.pushing = push
    this.accountRoutes()
    try {
      const state = await this.call({kind: 'dispatch', action: request.action, payload: 'payload' in request ? request.payload : null, event, entry}, requestId => {
        if (push) push.requestId = requestId
      })
      if (state == null || !this.visible || this.exited || revision !== this.version) return
      if (push) push.applying = true
      await this.runtime.update(state)
      if (!this.visible || this.exited || revision !== this.version) return
      if (push) {
        this.pushing = undefined
        this.history.push(push.from)
        this.commitRoute({state, memory: {input: new Map()}})
      } else this.latest = state
    } finally {
      if (this.pushing === push) {
        this.pushing = undefined
        if (this.alive) this.accountRoutes()
      }
    }
  }
  suspend = () => {
    this.cancelForLifecycle()
    this.active = false
    this.runtime.invalidate()
    this.noticeSuspend()
    this.cancelPending()
    if (this.pushing?.applying) void this.restore(this.pushing.from)
    else if (this.restoring) void this.restore(this.restoring.route)
    else ++this.version
    this.pushing = undefined
    this.accountRoutes()
    const hidden = pages().filter(page => !page.active)
    for (const old of hidden.slice(2)) old.destroy(true)
  }
  destroy(retain = false) {
    if (!this.alive) return
    this.cancelForLifecycle()
    this.alive = false
    this.cancelPending()
    this.pageAbort.abort()
    this.session.signal.removeEventListener('abort', this.dispose)
    const timeline = operationTimelineForLocal(`view:${this.id}`)
    timeline?.recordLocal({event: 'page-destroy', subject: 'page', outcome: 'succeeded', pluginId: this.session.manifest.id})
    timeline?.finish('succeeded')
    // If a suspended view is evicted, retain a restorable root, never an orphan child.
    const retained = retain && this.opened ? (this.history[0] ?? {memory: copyMemory(this.memory), state: this.latest}) : undefined
    store(pages().filter(item => item !== this))
    forgetEmbeddedView(this.session.instance, this.id)
    this.session.closeView(this.id)
    this.memory.input.clear()
    this.history.length = 0
    this.pushing = undefined
    this.latest = undefined
    this.routeMemory?.release()
    this.routeMemory = undefined
    if ('directory' in this.declaration) this.runtime.tree.close()
    else void this.runtime.close().catch(() => undefined)
    if (retained) saveRoute(this.session, this.declaration.id, retained)
  }
}

export function findStandard(session: PluginSession, id: unknown) {
  return pages().find(page => page.session === session && page.id === id)
}
export function discardStandard(session: PluginSession) {
  const records = saved.get(session)
  if (records) {
    for (const route of records.values()) accountSaved(session, -routeMemoryBytes(route))
    saved.delete(session)
  }
  const total = savedMemory.get(session)
  total?.lease.release()
  savedMemory.delete(session)
  for (const page of pages()) if (page.session === session) page.destroy()
}

export function discardAllStandard() {
  const sessions = new Set(pages().map(page => page.session))
  for (const session of sessions) discardStandard(session)
}

function sameTarget(a: Declaration, b: Declaration) {
  if ('directory' in a) return 'directory' in b && a.directory === b.directory && a.ranked === b.ranked
  return !('directory' in b)
}

export function openStandard(session: PluginSession, declaration: Declaration, owner: IconOwner, registry: Registry, initial: unknown) {
  session.grant('views.open')
  if ('directory' in declaration) {
    registry.forPlugin(session.manifest.id)
    const scope = session.grant('views.open').scope as {renderers?: unknown}
    if (!Array.isArray(scope?.renderers) || !scope.renderers.includes('standard')) failure('permission_denied', '未授权标准页面')
  }
  const existing = pages().find(page => page.session === session && page.declaration.id === declaration.id && sameTarget(page.declaration, declaration))
  const page = existing ?? new StandardPage(session, declaration, owner, registry)
  store([page, ...pages().filter(it => it !== page)])
  const active = useEmbeddedExtensionView.getState().current
  if (active?.view !== page.id) {
    const decoration = declaration.icon ? {plugin: owner.manifest.id, icon: declaration.icon} : undefined
    const attach = beginEmbeddedView({instance: session.instance, title: declaration.title, decoration})
    if (!attach({instance: session.instance, view: page.id, title: declaration.title, standard: page.suspend, back: page.back})) {
      page.destroy()
      failure('cancelled', '页面已切换')
    }
  }
  // Return the handle before the worker finishes the command that opened it.
  void page.show(initial)
  return page.id
}
