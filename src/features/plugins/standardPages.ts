import {invoke} from '@tauri-apps/api/core'
import {create} from 'zustand'
import type {StandardAction} from '../../../packages/plugin-ui/index.mjs'
import {PROTOCOL_LIMITS} from '../../../packages/plugin-sdk/contract.mjs'
import type {ViewDeclaration, StandardNode, IconReference} from '../../../packages/plugin-sdk/sdk.mjs'
import type {IconOwner} from '../../shared/icons'
import {memoryAvailable, reserveMemory, serializedMemoryBytes, type MemoryLease} from '../../shared/memoryBudget'
import {requireRandomUuid} from '../../shared/randomUuid'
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

export class StandardPage {
  readonly id = requireRandomUuid()
  readonly runtime: StandardSession
  readonly status = create<PageState>(() => ({loading: true, error: false, route: 0, exited: false}))
  memory: ItemState = {input: new Map()}
  private readonly pageAbort = new AbortController()
  private readonly pendingRequests = new Set<string>()
  private readonly history: Route[] = []
  private pushing?: {from: Route; applying: boolean; requestId?: string}
  private restoring?: {revision: number; route: Route}
  private alive = true
  private active = true
  private exited = false
  private notifiedSuspend = false
  private suspending: Promise<void> = Promise.resolve()
  private opened = false
  private initial: unknown
  private version = 0
  private latest: unknown
  private undeclared = new Set<string>()
  private routeMemory?: MemoryLease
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
      message => this.call(message),
      () => this.check()
    )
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
  private call<T>(message: Record<string, unknown>, track?: (requestId: string) => void): Promise<T> {
    const requestId = requireRandomUuid()
    track?.(requestId)
    this.pendingRequests.add(requestId)
    return invoke<T>('extension_standard_view', {
      instance: this.session.instance,
      id: this.declaration.id,
      page: this.id,
      message,
      requestId
    }).finally(() => {
      this.pendingRequests.delete(requestId)
    })
  }
  private cancelRequest(requestId: string) {
    if (!this.pendingRequests.delete(requestId)) return
    void invoke('extension_cancel', {requestId}).catch(() => undefined)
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
    for (const requestId of [...this.pendingRequests]) this.cancelRequest(requestId)
  }
  check() {
    this.session.check()
    if (!this.alive) failure('stale_context', '页面已关闭')
    if (this.exited) failure('stale_context', '页面已退出')
  }
  exit() {
    if (!this.alive || this.exited) return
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
  private showRuntime(initial: unknown, restoring?: Route) {
    if (!this.opened) return this.runtime.open(this.initial)
    if (initial !== undefined) return this.runtime.update(initial)
    return this.runtime.resume(restoring ? restoring.state : this.latest)
  }
  async show(initial: unknown) {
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
      this.suspending = this.suspending
        .catch(() => undefined)
        .then(async () => {
          if (!this.visible || this.exited) return
          try {
            await this.call({kind: 'resume'})
          } catch (error) {
            this.notifiedSuspend = true
            throw error
          }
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
      await this.suspending
      if (!this.alive || revision !== this.version) return
      await this.showRuntime(initial, restoring)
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
    this.pushing = undefined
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
      }
      return true
    }
    const previous = this.history.pop()
    this.accountRoutes()
    if (!previous) return false
    void this.restore(previous)
    return true
  }
  async event(node: number, event: string, value?: unknown, entry?: string) {
    if (!this.visible || this.exited || this.restoring || this.pushing || !this.runtime.tree.row(node)?.actions[event]) return
    const revision = event === 'range' ? this.version : ++this.version
    try {
      const result = await this.runtime.event(node, event, value, entry)
      if (result == null || !this.visible || this.exited || revision !== this.version) return
      await this.dispatch(result, event, revision, entry)
    } catch (error) {
      if (this.visible && revision === this.version && (error as {code?: string})?.code !== 'stale_context') this.fail()
    }
  }
  private async dispatch(result: unknown, event: string, revision: number, entry?: string) {
    const request = typeof result === 'string' ? {action: result} : (result as StandardAction)
    if (typeof request.action !== 'string') return
    this.check()
    const push: {from: Route; applying: boolean; requestId?: string} | undefined = request.navigation === 'push' && navigationEvents.has(event) ? {from: this.parentRoute(), applying: false} : undefined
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
