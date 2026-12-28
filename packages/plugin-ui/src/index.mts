import {Window} from '@remote-dom/polyfill'
import {bindings, limits, type Models} from './registry.mjs'
import {transfer, type Change} from './transfer.mjs'
import {coverSnapshot, isActive, registerLifecycle, registerRoot, snapshotVersion, unregisterLifecycle, unregisterRoot} from './runtime.mjs'

/** 标准组件模型映射，键为组件名，值为属性与事件处理函数。 */
export type {Models} from './registry.mjs'

/** 标准页动作描述：`action` 为业务动作名，`payload` 原样传给逻辑入口，`navigation: "push"` 请求入栈导航。 */
export type StandardAction<T = unknown> = {action: string; payload?: T; navigation?: 'push'}

type Binding = {
  readonly events: readonly string[]
  readonly children: boolean
  readonly capability?: string
}

const components = new Map<string, {name: keyof Models; schema: Binding}>()
for (const [name, schema] of Object.entries(bindings) as [keyof Models, Binding][]) {
  components.set('bm-' + name.toLowerCase(), {name, schema})
}

let domReady = false

// Importing this module must stay free of DOM side effects: the build tool
// evaluates it in Node to read component metadata without a QuickJS host.
// Create the Remote DOM globals and register the custom elements only when a
// view actually mounts.
function ensureDom() {
  if (domReady) return
  if (typeof document === 'undefined') Window.setGlobalThis(new Window())
  for (const tag of components.keys()) {
    if (!customElements.get(tag)) {
      customElements.define(
        tag,
        class extends HTMLElement {
          model: Record<string, unknown> = {}
        }
      )
    }
  }
  domReady = true
}

/** 标准页视图函数：接收页面标识与初始状态，返回处理宿主消息的异步回调。 */
export type View<T> = (page: string, initial: T) => Promise<(message: unknown) => Promise<unknown>>
type Lifecycle<T> = {update?: (value: T) => unknown; close?: () => unknown; suspend?: () => unknown}

/**
 * 创建一个标准组件对应的 Remote DOM 元素节点。
 *
 * @param component 标准组件名称。
 * @param model 对应组件的属性与事件处理函数。
 * @param children 追加到节点下的子元素。
 * @returns 可直接作为其他组件子节点传入的 Remote DOM 元素。
 */
export function element<K extends keyof Models>(component: K, model: Models[K], ...children: Element[]): HTMLElement {
  ensureDom()
  const el = document.createElement('bm-' + component.toLowerCase()) as HTMLElement & {model: Models[K]}
  el.model = model
  el.append(...children)
  return el
}

type TreeRow = {
  node: number
  parent: number
  value: {component: string; props: Record<string, unknown>}
  listeners: Record<string, string>
  children: number[]
  serialized: string
}
type Tree = {nodes: Map<number, TreeRow>; children: number[]; callbacks: Map<string, (value: unknown) => unknown>}

function readTree(root: Element, identity: (el: Element) => number): Tree {
  const nodes = new Map<number, TreeRow>()
  const callbacks = new Map<string, (value: unknown) => unknown>()
  function visit(el: Element, parent: number, depth: number): number {
    if (depth > limits.depth || nodes.size >= limits.nodes) throw new RangeError('Standard view too large')
    const node = identity(el)
    const tag = components.get(el.localName)
    if (!tag) throw new Error('Unsupported standard component')
    const {name: component, schema} = tag
    const props: Record<string, unknown> = {...((el as HTMLElement & {model?: Record<string, unknown>}).model ?? {})}
    delete props.children
    const listeners: Record<string, string> = {}
    for (const event of schema.events) {
      const key = 'on' + event[0].toUpperCase() + event.slice(1)
      const handler = props[key]
      delete props[key]
      if (handler == null) continue
      if (typeof handler !== 'function') throw new TypeError(key)
      const action = node + '-' + event
      listeners[event] = action
      callbacks.set(action, handler as (value: unknown) => unknown)
    }
    const value = {component, props}
    const row: TreeRow = {node, parent, value, listeners, children: [], serialized: JSON.stringify(value)}
    nodes.set(node, row)
    for (const child of el.children) row.children.push(visit(child, node, depth + 1))
    return node
  }
  const children = Array.from(root.children, el => visit(el, 0, 1))
  return {nodes, children, callbacks}
}

// Track DOM identity, including moves within and between keyed lists.
// Detach a subtree only after moving all descendants that survive it.
function diff(previous: Tree, next: Tree): Change[] {
  const changes: Change[] = []
  const groups = new Map<number, number[]>([[0, previous.children.slice()]])
  for (const row of previous.nodes.values()) groups.set(row.node, row.children.slice())
  function updateValue(node: number, row: TreeRow, old?: TreeRow) {
    const {value} = row
    if (!old) {
      changes.push({kind: 'create', node, value})
      groups.set(node, [])
    } else if (old.serialized !== row.serialized) {
      changes.push(value.component === 'Text' && Object.keys(value.props).length === 1 && Object.keys(old.value.props).length === 1 ? {kind: 'text', node, value: value.props.value} : {kind: 'update', node, value})
    }
  }
  function place(node: number, old: TreeRow | undefined, parent: number, group: number[], index: number) {
    if (!old || old.parent !== parent || group[index] !== node) {
      if (old) {
        const siblings = groups.get(old.parent)!
        siblings.splice(siblings.indexOf(node), 1)
      }
      group.splice(index, 0, node)
      changes.push({kind: old ? 'move' : 'insert', node, parent, index})
    }
  }
  function listen(node: number, listeners: Record<string, string>, old?: Record<string, string>) {
    for (const event of Object.keys(old ?? {})) if (!listeners[event]) changes.push({kind: 'unlisten', node, event})
    for (const [event, action] of Object.entries(listeners)) if (!old?.[event]) changes.push({kind: 'listen', node, event, action})
  }
  function walk(parent: number, children: number[]) {
    const group = groups.get(parent)!
    for (const [index, node] of children.entries()) {
      const old = previous.nodes.get(node)
      const row = next.nodes.get(node)!
      updateValue(node, row, old)
      place(node, old, parent, group, index)
      listen(node, row.listeners, old?.listeners)
      walk(node, row.children)
    }
  }
  walk(0, next.children)
  for (const {node, parent} of previous.nodes.values()) if (!next.nodes.has(node) && (!parent || next.nodes.has(parent))) changes.push({kind: 'remove', node})
  return changes
}

type ActionToken = {
  token: string
  node: number
  entry?: string
  event: string
  callback?: (value: unknown) => unknown
  revision?: string
  state: 'active' | 'unbound'
}

function actionTokenValid(token: unknown): token is string {
  return typeof token === 'string' && token.length >= 16 && token.length <= 64 && /^[A-Za-z0-9_-]+$/.test(token)
}

function entryMatches(props: Record<string, unknown>, entry: unknown): boolean {
  if (!Object.prototype.hasOwnProperty.call(props, 'sourceEntryId')) return true
  return props.sourceEntryId === entry
}

function triggerCallback(tree: Tree, node: number, event: string): ((value: unknown) => unknown) | undefined {
  const row = tree.nodes.get(node)
  if (!row) return undefined
  const action = row.listeners[event]
  if (!action) return undefined
  const callback = tree.callbacks.get(action)
  return typeof callback === 'function' ? callback : undefined
}

function cancelCallback(tree: Tree, node: number): ((value: unknown) => unknown) | undefined {
  const callback = tree.callbacks.get(node + '-cancel')
  return typeof callback === 'function' ? callback : undefined
}

function entryTarget(next: Tree, token: ActionToken): {node: number; callback: (value: unknown) => unknown} | undefined {
  if (token.entry === undefined) return undefined
  const matches: {node: number; callback: (value: unknown) => unknown}[] = []
  for (const candidate of next.nodes.values()) {
    const candidateProps = candidate.value.props
    if (candidateProps.sourceEntryId !== token.entry || candidateProps.cancellable !== true) continue
    const callback = triggerCallback(next, candidate.node, token.event)
    if (callback && cancelCallback(next, candidate.node)) matches.push({node: candidate.node, callback})
    if (matches.length > 1) break
  }
  return matches.length === 1 ? matches[0] : undefined
}

function keepToken(token: ActionToken, next: Tree, revision: string): boolean {
  const row = next.nodes.get(token.node)
  const props = row?.value.props
  const current = triggerCallback(next, token.node, token.event)
  if (!row || !props || !current || props.cancellable !== true || !entryMatches(props, token.entry) || !cancelCallback(next, token.node)) return false
  token.callback = current
  token.revision = revision
  token.state = 'active'
  return true
}

function reportCancelFailure(event: string, failure: unknown): void {
  try {
    const reason = failure instanceof Error ? failure.message : String(failure)
    console.warn('BiliMusic: plugin.standard.cancel_callback_failed', {event, reason})
  } catch (ignored) {
    console.warn('BiliMusic: plugin.standard.cancel_log_failed', String(ignored))
  }
}

/**
 * 将自定义挂载函数包装为标准页视图，并维护 Remote DOM 树差异与传输批次。
 *
 * @param mount 接收根容器与初始状态、可返回更新与关闭生命周期的挂载函数。
 * @returns 可由宿主打开并接收状态更新的标准页视图函数。
 */
export function defineView<T>(mount: (root: HTMLElement, initial: T) => void | Lifecycle<T> | Promise<void | Lifecycle<T>>): View<T> {
  return async function open(page: string, initial: T) {
    ensureDom()
    const root = document.createElement('div')
    if (!registerRoot(page, root)) throw new Error('Standard page runtime unavailable')
    let lifecycle: Lifecycle<T> | undefined
    const tokens = new Map<string, ActionToken>()
    registerLifecycle(page, {
      suspend: () => {
        tokens.clear()
        lifecycle?.suspend?.()
      },
      clear: () => tokens.clear()
    })
    try {
      const mounted = await mount(root, initial)
      if (mounted && typeof mounted === 'object') lifecycle = mounted
    } catch (failure) {
      tokens.clear()
      unregisterLifecycle(page)
      unregisterRoot(page)
      throw failure
    }
    const empty: Tree = {children: [], nodes: new Map(), callbacks: new Map()}
    let tree = empty
    let nextId = 0
    const ids = new WeakMap<Element, number>()
    const identity = (el: Element) => {
      if (!ids.has(el)) ids.set(el, ++nextId)
      return ids.get(el)!
    }
    const channel = transfer(page)
    let closed = false

    function refreshTokens(next: Tree, revision: string): void {
      for (const token of [...tokens.values()]) {
        if (keepToken(token, next, revision)) continue
        const rebound = entryTarget(next, token)
        if (rebound) {
          token.node = rebound.node
          token.callback = rebound.callback
          token.revision = revision
          token.state = 'active'
        } else {
          token.callback = undefined
          token.state = 'unbound'
          token.revision = revision
        }
      }
    }

    function rememberToken(message: {action?: unknown; event?: unknown; entry?: unknown; actionToken?: unknown}): void {
      if (!('actionToken' in message) || message.actionToken === undefined) return
      if (!actionTokenValid(message.actionToken)) throw Object.assign(new Error('Invalid action token'), {code: 'invalid_argument'})
      if (typeof message.event !== 'string') return
      let node: number | undefined
      for (const row of tree.nodes.values()) {
        if (row.listeners[message.event] === message.action) {
          node = row.node
          break
        }
      }
      if (node === undefined) return
      const callback = tree.callbacks.get(message.action as string)
      if (typeof callback !== 'function') return
      tokens.clear()
      tokens.set(message.actionToken, {
        token: message.actionToken,
        node,
        entry: typeof message.entry === 'string' ? message.entry : undefined,
        event: message.event,
        callback,
        revision: channel.revision,
        state: 'active'
      })
    }

    function respond(full: boolean) {
      const snapshot = snapshotVersion(page)
      const next = readTree(root, identity)
      const changes = diff(full ? empty : tree, next)
      tree = next
      const packet = channel.send(changes, full) as {batch?: {revision?: string}} | Record<string, never>
      const revision = packet && 'batch' in packet && packet.batch && typeof packet.batch.revision === 'string' ? packet.batch.revision : channel.revision
      coverSnapshot(page, snapshot)
      refreshTokens(next, revision)
      return packet
    }

    function acknowledge(message: {sequence?: number; revision?: string}) {
      const next = channel.ack({sequence: message.sequence as number, revision: message.revision as string})
      refreshTokens(tree, channel.revision)
      return next
    }

    function closePage(): void {
      closed = true
      tree = empty
      tokens.clear()
      channel.clear()
      lifecycle?.close?.()
      root.replaceChildren()
      unregisterLifecycle(page)
      unregisterRoot(page)
    }

    function findCancelToken(message: {revision?: string; actionToken?: string; node?: number; entry?: string}): ActionToken | undefined {
      if (!isActive(page)) return undefined
      if (channel.pending) return undefined
      if (message.revision !== channel.revision) return undefined
      if (!actionTokenValid(message.actionToken)) return undefined
      const token = tokens.get(message.actionToken)
      if (!token || token.state !== 'active') return undefined
      if (token.node !== message.node || token.entry !== message.entry) return undefined
      if (token.revision !== undefined && token.revision !== message.revision) return undefined
      const row = tree.nodes.get(message.node as number)
      if (!row) return undefined
      const props = row.value.props
      if (props.cancellable !== true || !entryMatches(props, token.entry)) return undefined
      const currentTrigger = triggerCallback(tree, token.node, token.event)
      if (!currentTrigger || currentTrigger !== token.callback) return undefined
      return token
    }

    async function handleCancel(message: {revision?: string; actionToken?: string; node?: number; entry?: string}): Promise<void> {
      const token = findCancelToken(message)
      if (!token) return
      const cancel = cancelCallback(tree, token.node)
      if (!cancel) return
      tokens.delete(token.token)
      const event = token.event
      try {
        const outcome = cancel(undefined)
        if (outcome && (typeof outcome === 'object' || typeof outcome === 'function') && typeof (outcome as {then?: unknown}).then === 'function') {
          Promise.resolve(outcome).catch((failure: unknown) => reportCancelFailure(event, failure))
        }
      } catch (failure) {
        reportCancelFailure(event, failure)
      }
      await Promise.resolve()
    }

    async function dispatchEvent(message: {action?: string; event?: string; entry?: string; actionToken?: string; revision?: string; value?: unknown}): Promise<unknown> {
      const callback = tree.callbacks.get(message.action as string)
      if (!callback || message.revision !== channel.revision) throw new Error('Stale action')
      if (actionTokenValid(message.actionToken)) tokens.clear()
      rememberToken(message)
      try {
        const result = await callback(message.value)
        if (actionTokenValid(message.actionToken) && result == null) {
          const token = tokens.get(message.actionToken)
          if (token && token.callback === callback) tokens.delete(message.actionToken)
        }
        return result
      } catch (error) {
        if (actionTokenValid(message.actionToken)) tokens.delete(message.actionToken)
        throw error
      }
    }

    return async (raw: unknown) => {
      const message = raw as {kind?: string; action?: string; event?: string; entry?: string; actionToken?: string; revision?: string; node?: number; sequence?: number; value?: unknown}
      if (closed) throw new Error('Closed page')
      const {kind} = message
      if (kind === 'close') {
        closePage()
        return null
      }
      if (kind === 'ack') return acknowledge(message)
      if (kind === 'cancel') {
        await handleCancel(message)
        return null
      }
      const full = kind === 'resync'
      if (full) channel.reset({sequence: message.sequence as number, revision: message.revision as string})
      if (channel.pending) throw new Error('Unacknowledged batch')
      if (kind === 'render') {
        if (!isActive(page)) throw new Error('Stale page')
        return respond(false)
      }
      let result: unknown
      if (kind === 'event') result = await dispatchEvent(message)
      else if (kind === 'state') await lifecycle?.update?.(message.value as T)
      else if (kind !== 'open' && !full) throw new Error('Unknown view message')
      await Promise.resolve()
      if (!isActive(page)) throw new Error('Stale page')
      return {...respond(full), result}
    }
  }
}
