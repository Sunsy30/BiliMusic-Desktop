import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {compileFunction} from 'node:vm'
import {build, type Plugin} from 'esbuild'
import {afterAll, afterEach, test} from 'vitest'
import type {ReactNode} from 'react'

type TestWindow = Window & typeof globalThis
type NodeSpec = {id: number; component: string; props: Record<string, unknown>; children: NodeSpec[]}
type Change =
  | {kind: 'create'; node: number; value: {component: string; props: Record<string, unknown>}}
  | {kind: 'insert'; node: number; parent: number; index: number}
  | {kind: 'remove'; node: number}
  | {kind: 'update'; node: number; value: {component: string; props: Record<string, unknown>}}
  | {kind: 'listen'; node: number; action: string; event: string}
type StandardRequest = {kind: string; page?: string; value?: unknown; [key: string]: unknown}
type BatchPacket = {
  full: boolean
  last: boolean
  batch: {page: string; sequence: number; revision: string; baseRevision: string; changes: Change[]}
}
type StandardPage = {
  id: string
  readonly generation: number
  status: {getState(): {loading: boolean; error: boolean; exited: boolean}; subscribe(listener: () => void): () => void}
  runtime: {tree: {model(id: number): {component: string; props: Record<string, unknown>} | undefined}}
  event(node: number, event: string, value?: unknown): Promise<void>
  cancelAction(token: string): boolean
  show(initial: unknown): Promise<void>
}
type PluginSession = {stop(): void; check(): void; readonly instance: string; readonly manifest: Record<string, unknown>}
type Compiled = {
  StandardOutlet: (props: {current?: string}) => ReactNode
  openStandard: (session: PluginSession, declaration: Record<string, unknown>, owner: Record<string, unknown>, registry: Record<string, unknown>, initial: unknown) => string
  discardStandard: (session: PluginSession) => void
  useStandardPages: {getState(): {pages: StandardPage[]}}
  useEmbeddedExtensionView: {getState(): {current?: {view: string}}; setState(state: {current?: undefined}): void}
  dismissEmbeddedView: (focus?: boolean, animate?: boolean) => void
  PluginSession: new (instance: string, manifest: Record<string, unknown>, grants: readonly Record<string, unknown>[]) => PluginSession
  installOverlayBack: () => void
}

const require = createRequire(import.meta.url)
type JsdomConstructor = new (html: string, options?: {url?: string; pretendToBeVisual?: boolean}) => {window: TestWindow}
const {JSDOM} = require('jsdom') as {JSDOM: JsdomConstructor}
const {window} = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://tauri.localhost/',
  pretendToBeVisual: true
})
const windowRecord = window as unknown as Record<string, unknown>
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'PointerEvent', 'MutationObserver', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  const value = windowRecord[name]
  if (value === undefined) continue
  Object.defineProperty(globalThis, name, {value, configurable: true})
}
Object.defineProperty(globalThis, 'getComputedStyle', {value: window.getComputedStyle.bind(window), configurable: true})
;(globalThis as {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true
const elementPrototype = window.HTMLElement.prototype as unknown as {
  getClientRects: () => unknown[]
  setPointerCapture?: (pointerId: number) => void
  releasePointerCapture?: (pointerId: number) => void
}
elementPrototype.getClientRects = () => [{}]
elementPrototype.setPointerCapture ??= () => {}
elementPrototype.releasePointerCapture ??= () => {}
window.matchMedia = ((query: string) => ({
  media: query,
  matches: false,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {}
})) as unknown as typeof window.matchMedia
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
;(globalThis as {ResizeObserver?: unknown}).ResizeObserver = ResizeObserverStub

const stubPlugin: Plugin = {
  name: 'standard-ui-busy-cancel-test-stubs',
  setup(builder) {
    builder.onResolve({filter: /ActionMenu|ListBackToTop|ListSkeleton|Artwork|ContentList|icons|^@tauri-apps\/api\/core$|^@tauri-apps\/api\/event$/}, args => ({path: args.path, namespace: 'stub'}))
    builder.onResolve({filter: /\.module\.css$/}, args => ({path: args.path, namespace: 'css-stub'}))
    builder.onLoad({filter: /.*/, namespace: 'stub'}, args => {
      if (args.path === '../../shared/ActionMenu') return {contents: 'export const ActionMenu = () => null', loader: 'js'}
      if (args.path === '../../shared/ListBackToTop') return {contents: 'export const ListBackToTop = () => null', loader: 'js'}
      if (args.path === '../../shared/ListSkeleton') return {contents: 'export const ListSkeleton = () => null', loader: 'js'}
      if (args.path === '../../shared/Artwork') return {contents: 'export const Artwork = () => null', loader: 'js'}
      if (args.path === './ContentList') return {contents: 'export const ContentList = () => null', loader: 'js'}
      if (args.path.includes('icons')) return {contents: 'export const ResourceIcon = () => null\n export const X = () => null', loader: 'js'}
      if (args.path === '@tauri-apps/api/core') {
        return {
          contents: `export const isTauri = () => false
            export const invoke = (command, args) => globalThis.__standardBusyHost.invoke(command, args)
            export class Channel { onmessage = null }
            export const addPluginListener = async () => ({unregister: async () => {}})`,
          loader: 'js'
        }
      }
      if (args.path === '@tauri-apps/api/event') {
        return {
          contents: `export const listen = async (name, handler) => {
            const control = globalThis.__standardBusyEventControl
            if (control && typeof control.listen === 'function') return await control.listen(name, handler)
            return () => {}
          }`,
          loader: 'js'
        }
      }
      return {contents: 'export {}', loader: 'js'}
    })
    builder.onLoad({filter: /.*/, namespace: 'css-stub'}, () => ({contents: 'export default new Proxy({}, {get: (_, name) => String(name)})', loader: 'js'}))
  }
}

const {
  outputFiles: [output]
} = await build({
  stdin: {
    contents: `
      export {StandardOutlet} from './src/features/plugins/StandardView'
      export {openStandard, discardStandard, useStandardPages} from './src/features/plugins/standardPages'
      export {useEmbeddedExtensionView, dismissEmbeddedView} from './src/features/plugins/embeddedView'
      export {PluginSession} from './src/features/plugins/context'
      export {installOverlayBack} from './src/shared/overlayStack'
    `,
    resolveDir: process.cwd(),
    loader: 'tsx'
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  plugins: [stubPlugin],
  define: {'import.meta.env': '{}'},
  external: ['react', 'react-dom', 'react/jsx-runtime']
})
const compiled: {exports: Compiled} = {exports: {} as Compiled}
compileFunction(output.text, ['module', 'exports', 'require'])(compiled, compiled.exports, require)
const {StandardOutlet, openStandard, discardStandard, useStandardPages, dismissEmbeddedView, PluginSession, installOverlayBack} = compiled.exports
installOverlayBack()

const {createElement} = require('react')
const {act, cleanup, fireEvent, render, waitFor} = require('@testing-library/react')

type Held = {promise: Promise<unknown>; release: (value?: unknown) => void}
type HeldEntry = {message: StandardRequest | undefined; promise: Promise<unknown>; resolve: (value: unknown) => void}
type Host = {
  requests: StandardRequest[]
  cancellations: string[]
  resyncRevision?: string
  invoke(command: string, args?: unknown): Promise<unknown>
  hold(kind: string, value?: unknown): Held & {getMessage(): StandardRequest | undefined}
  packetFor(page: string, changes: Change[], full?: boolean): BatchPacket
  setNode(changes: Change[]): void
  nextChanges: Change[]
}
type EventHandler = (event: {payload: unknown}) => void
const dirtyListeners = new Map<string, Set<EventHandler>>()
const eventControl = {
  async listen(name: string, handler: EventHandler) {
    const handlers = dirtyListeners.get(name) ?? new Set<EventHandler>()
    handlers.add(handler)
    dirtyListeners.set(name, handlers)
    return () => {
      handlers.delete(handler)
    }
  }
}
globalThis.__standardBusyEventControl = eventControl
function emitDirty(payload: unknown) {
  for (const handler of dirtyListeners.get('bilimusic-standard-page-dirty') ?? []) handler({payload})
}
declare global {
  var __standardBusyHost: Host | undefined
  var __standardBusyEventControl: typeof eventControl | undefined
}

const STACK = 1
const RUN = 2
const TEXT = 3
const OTHER = 4
const ICON = 5
const PRESSABLE = 6
const INPUT = 7
const TABS = 8
const STATUS = 9
const PROGRESS = 10

function desc(id: number, component: string, props: Record<string, unknown> = {}, children: NodeSpec[] = []): NodeSpec {
  return {id, component, props, children}
}
function changesFor(roots: NodeSpec[]): Change[] {
  const changes: Change[] = []
  const visit = (item: NodeSpec, parent: number, index: number) => {
    changes.push({kind: 'create', node: item.id, value: {component: item.component, props: item.props}})
    changes.push({kind: 'insert', node: item.id, parent, index})
    item.children.forEach((child, childIndex) => visit(child, item.id, childIndex))
  }
  roots.forEach((root, index) => visit(root, 0, index))
  for (const [node, events] of [
    [RUN, ['press', 'cancel']],
    [OTHER, ['press', 'cancel']],
    [ICON, ['press']],
    [PRESSABLE, ['press']],
    [INPUT, ['input', 'submit', 'clear']],
    [TABS, ['change']],
    [STATUS, ['retry', 'refresh']]
  ] as const) {
    for (const event of events) changes.push({kind: 'listen', node, action: `${node}-${event}`, event})
  }
  return changes
}
function initialTree(text = 'idle'): NodeSpec[] {
  return [
    desc(STACK, 'Stack', {direction: 'column'}, [
      desc(RUN, 'Button', {label: 'Run', accessibleLabel: '开始任务', cancellable: true, cancelLabel: '停止', sourceEntryId: 'entry-a'}),
      desc(OTHER, 'Button', {label: 'Other', cancellable: true, cancelLabel: '停止'}),
      desc(ICON, 'IconButton', {label: 'Refresh', icon: {kind: 'host', id: 'refresh'}}),
      desc(PRESSABLE, 'Pressable', {label: 'Row'}, [desc(11, 'Text', {value: 'Pressable row'})]),
      desc(INPUT, 'Input', {label: 'Name', value: '', clearable: true, draftOwner: 'plugin'}),
      desc(TABS, 'Tabs', {
        items: [
          {id: 'a', label: 'A'},
          {id: 'b', label: 'B'}
        ],
        selected: 'a'
      }),
      desc(STATUS, 'Status', {state: 'ready', message: 'Ready'}),
      desc(TEXT, 'Text', {value: text}),
      desc(PROGRESS, 'Progress', {state: 'determinate', completed: 1, total: 4})
    ])
  ]
}

function createHost(
  options: {
    onEvent?: (message: StandardRequest) => Promise<unknown> | unknown
    onResume?: (generation: number, message: StandardRequest) => {remountRequired?: boolean} | undefined
  } = {}
): Host {
  const requests: StandardRequest[] = []
  const cancellations: string[] = []
  const states = new Map<string, {sequence: number; revision: string}>()
  let generation = 1
  let currentChanges = changesFor(initialTree())
  const heldIds = new Map<string, HeldEntry>()
  function heldResponse(kind: string, message: StandardRequest, requestId: string): Promise<unknown> | undefined {
    const entry = heldIds.get(kind)
    if (!entry) return undefined
    entry.message = {...message, requestId}
    return entry.promise
  }
  function stateResponse(page: string, message: StandardRequest, requestId: string): unknown {
    const held = heldResponse('state', message, requestId)
    if (held) return held
    if (currentChanges.length) return host.packetFor(page, currentChanges.splice(0))
    return {}
  }
  function eventResponse(message: StandardRequest, requestId: string): unknown {
    const held = heldResponse('event', message, requestId)
    if (held) return held
    return options.onEvent ? options.onEvent(message) : {result: null}
  }
  const host: Host = {
    requests,
    cancellations,
    nextChanges: [],
    setNode(changes) {
      currentChanges = changes
    },
    packetFor(page, changes, full = false) {
      const state = states.get(page) ?? {sequence: 0, revision: '0'}
      const sequence = state.sequence + 1
      const revision = `r${sequence}-${Math.random().toString(36).slice(2, 7)}`
      states.set(page, {sequence, revision})
      return {full, last: true, batch: {page, sequence, revision, baseRevision: state.revision, changes}}
    },
    hold(kind) {
      let resolveHeld: (value: unknown) => void = () => {}
      const entry: HeldEntry = {
        message: undefined,
        promise: Promise.resolve(),
        resolve: () => {}
      }
      entry.promise = new Promise<unknown>(resolve => {
        resolveHeld = resolve
        entry.resolve = resolve
      })
      heldIds.set(kind, entry)
      return {
        promise: entry.promise,
        getMessage: () => entry.message,
        release: (next?: unknown) => {
          heldIds.delete(kind)
          resolveHeld(next === undefined ? {result: null} : next)
        }
      }
    },
    async invoke(command, args) {
      if (command === 'extension_cancel') {
        cancellations.push((args as {requestId: string}).requestId)
        return {}
      }
      assert.equal(command, 'extension_standard_view')
      const {page, message, requestId} = args as {page: string; message: StandardRequest; requestId: string}
      requests.push({...message, requestId})
      let response: unknown
      if (message.kind === 'open') response = host.packetFor(page, currentChanges, true)
      else if (message.kind === 'close' || message.kind === 'ack') response = {}
      else if (message.kind === 'resync') {
        currentChanges = changesFor(initialTree('recovered'))
        response = host.packetFor(page, currentChanges, true)
        host.resyncRevision = (response as BatchPacket).batch.revision
      } else if (message.kind === 'cancel') response = {}
      else if (message.kind === 'render') response = host.packetFor(page, host.nextChanges.splice(0))
      else if (message.kind === 'state') response = await stateResponse(page, message, requestId)
      else if (message.kind === 'dispatch') return heldResponse('dispatch', message, requestId) ?? {result: null}
      else if (message.kind === 'event') response = await eventResponse(message, requestId)
      else if (message.kind === 'suspend') response = {}
      else if (message.kind === 'resume') {
        generation += 1
        response = await (options.onResume?.(generation, message) ?? {})
      } else response = {}
      if (message.kind === 'resume') return {...(response as Record<string, unknown>), pageGeneration: generation}
      if (response && typeof response === 'object' && !Array.isArray(response) && !('pageGeneration' in response)) {
        return {...(response as Record<string, unknown>), pageGeneration: generation}
      }
      return response
    }
  }
  return host
}

function manifest(declaration: Record<string, unknown>) {
  return {
    id: 'test.standard.busy',
    version: '1.0.0',
    hostApiVersion: 2,
    entry: null,
    platforms: [],
    permissions: [{name: 'views.open', scope: {renderers: ['standard']}}],
    contributes: {views: [declaration]}
  }
}

async function renderPage(host: Host, initial?: unknown) {
  globalThis.__standardBusyHost = host
  const declaration = {
    id: 'busy-view',
    title: 'Busy View',
    renderer: 'standard',
    registration: 'view',
    uiEntry: 'code/ui.js',
    components: ['Stack', 'Text', 'Button', 'IconButton', 'Pressable', 'Input', 'Tabs', 'Status', 'Progress']
  }
  const pluginManifest = manifest(declaration)
  const owner = {manifest: pluginManifest, iconDocuments: {}}
  const session = new PluginSession('instance-1', pluginManifest, pluginManifest.permissions)
  let pageId = ''
  await act(async () => {
    pageId = openStandard(session, declaration, owner, {}, initial)
  })
  const page = useStandardPages.getState().pages.find(item => item.id === pageId)
  assert.ok(page)
  const view = render(createElement(StandardOutlet, {current: pageId}))
  await view.findByText('idle')
  return {
    page,
    view,
    session,
    async reopen(nextInitial?: unknown) {
      await act(async () => {
        openStandard(session, declaration, owner, {}, nextInitial)
      })
    },
    async suspend() {
      await act(async () => {
        dismissEmbeddedView(false, false)
      })
    },
    async close() {
      cleanup()
      view.unmount()
      discardStandard(session)
      session.stop()
      await act(async () => {})
    }
  }
}

afterEach(() => {
  cleanup()
  compiled.exports.useEmbeddedExtensionView.setState({current: undefined})
  delete globalThis.__standardBusyHost
  document.body.innerHTML = ''
})
afterAll(() => window.close())

test('action lock exposes aria-disabled without native disabled, blocks discrete activation, and merges Input edits until release', async () => {
  const host = createHost({
    onEvent: message => (message.event === 'input' ? {result: null} : {result: null})
  })
  const {view, close} = await renderPage(host)
  const held = host.hold('event')
  try {
    const other = view.getByRole('button', {name: 'Other'})
    const run = view.getByRole('button', {name: '开始任务'})
    run.focus()
    fireEvent.click(run)
    await waitFor(() => assert.ok(held.getMessage()))
    assert.equal(held.getMessage()!.event, 'press')
    assert.equal(held.getMessage()!.action, '2-press')

    await waitFor(() => assert.equal(run.getAttribute('data-busy'), 'true'))
    assert.ok(document.activeElement === run, 'trigger keeps focus')
    assert.equal(run.getAttribute('aria-busy'), 'true')
    assert.equal(run.getAttribute('aria-disabled'), 'true')
    assert.equal((run as HTMLButtonElement).disabled, false)

    assert.equal(other.getAttribute('aria-disabled'), 'true')
    assert.equal(other.getAttribute('data-action-locked'), 'true')
    assert.equal((other as HTMLButtonElement).disabled, false)
    const icon = view.getByRole('button', {name: 'Refresh'})
    assert.equal(icon.getAttribute('aria-disabled'), 'true')
    assert.equal((icon as HTMLButtonElement).disabled, false)
    const pressable = view.getByRole('button', {name: 'Row'})
    assert.equal(pressable.getAttribute('aria-disabled'), 'true')
    assert.equal(pressable.getAttribute('tabindex'), '0')
    const tabs = view.getAllByRole('button', {name: /^[AB]$/})
    for (const tab of tabs) {
      assert.equal(tab.getAttribute('aria-disabled'), 'true')
      assert.equal((tab as HTMLButtonElement).disabled, false)
    }
    const status = view.getByText('Ready').parentElement!
    for (const button of status.querySelectorAll('button')) {
      assert.equal(button.getAttribute('aria-disabled'), 'true')
      assert.equal(button.disabled, false)
    }
    const progress = view.container.querySelector('[data-state="determinate"]')
    assert.ok(progress)

    const cancel = await view.findByRole('button', {name: '停止：开始任务'})
    assert.equal(cancel.getAttribute('aria-disabled'), null)
    const issuedEvent = host.requests.find(request => request.kind === 'event')!
    assert.equal(cancel.getAttribute('data-action-cancel'), issuedEvent.actionToken)
    assert.ok(cancel.getAttribute('data-focus')?.endsWith('-cancel'))

    const before = host.requests.length
    fireEvent.click(other)
    fireEvent.click(icon)
    fireEvent.click(pressable)
    fireEvent.click(tabs[1])
    assert.equal(host.requests.length, before, 'locked controls must not emit events')

    const input = view.getByLabelText('Name') as HTMLInputElement
    assert.equal(input.disabled, false)
    assert.equal(input.getAttribute('aria-disabled'), 'true')
    assert.equal(input.getAttribute('data-action-locked'), 'true')
    fireEvent.change(input, {target: {value: 'a'}})
    fireEvent.change(input, {target: {value: 'ab'}})
    assert.equal(input.value, 'ab')
    fireEvent.keyDown(input, {key: 'Enter'})
    assert.equal(host.requests.length, before, 'input and submit wait for the action lock to release')
    const clear = view.getByRole('button', {name: '清空Name'})
    assert.equal(clear.getAttribute('aria-disabled'), 'true')
    fireEvent.click(clear)
    assert.equal(input.value, 'ab')

    await act(async () => {
      held.release({result: null})
      await Promise.resolve()
    })
    await waitFor(() => assert.equal(other.getAttribute('aria-disabled'), null))
    assert.equal(input.getAttribute('aria-disabled'), null)
    assert.equal(input.disabled, false)
    const events = host.requests.filter(request => request.kind === 'event')
    const inputs = events.filter(request => request.event === 'input')
    assert.equal(inputs.length, 1, 'merged input is dispatched once after the lock releases')
    assert.equal(inputs[0].value, 'ab')

    const after = host.requests.length
    fireEvent.click(other)
    await waitFor(() => assert.ok(host.requests.length > after && host.requests.some(request => request.action === '4-press')))
  } finally {
    await close()
  }
})

test('cancel aborting an event request recovers before sending the cancel with the recovered revision', async () => {
  const host = createHost()
  const {view, page, close} = await renderPage(host)
  const held = host.hold('event')
  try {
    const run = view.getByRole('button', {name: '开始任务'})
    fireEvent.click(run)
    await waitFor(() => assert.ok(held.getMessage()))
    const eventRequest = host.requests.find(request => request.kind === 'event')!
    const token = eventRequest.actionToken as string
    assert.equal(typeof token, 'string')
    const cancelButton = await view.findByRole('button', {name: '停止：开始任务'})
    fireEvent.click(cancelButton)
    await waitFor(() => assert.ok(host.cancellations.includes(eventRequest.requestId as string)))
    await waitFor(() => assert.ok(host.requests.some(request => request.kind === 'cancel')))
    const resyncIndex = host.requests.findIndex(request => request.kind === 'resync')
    const cancelIndex = host.requests.findIndex(request => request.kind === 'cancel')
    assert.ok(resyncIndex >= 0 && cancelIndex > resyncIndex)
    const cancel = host.requests[cancelIndex]
    assert.equal(cancel.actionToken, token)
    assert.equal(cancel.node, RUN)
    assert.equal(cancel.entry, 'entry-a')
    assert.equal(cancel.revision, host.resyncRevision)
    await waitFor(() => assert.ok(view.queryByRole('button', {name: '停止：开始任务'}) === null))
    assert.equal(page.status.getState().error, false)
    await waitFor(() => assert.equal(view.getByRole('button', {name: 'Other'}).getAttribute('aria-disabled'), null))
    // Late event resolution must not re-open the action or fail the page.
    await act(async () => {
      held.release({result: 'late'})
      await Promise.resolve()
    })
    assert.equal(page.status.getState().error, false)
    assert.equal(
      host.requests.some(request => request.kind === 'dispatch'),
      false
    )
  } finally {
    await close()
  }
})

test('cancel aborts pending dispatch and update-state requests without failing the page and allows a new press', async () => {
  const host = createHost({
    onEvent: message => (message.action === '4-press' ? {result: 'work'} : {result: null})
  })
  const {view, page, close} = await renderPage(host)
  const heldState = host.hold('state')
  try {
    const other = view.getByRole('button', {name: 'Other'})
    // Hold the dispatch reply, then release it with a state so update-state is held next.
    const dispatchGate = host.hold('dispatch')
    fireEvent.click(other)
    await waitFor(() => assert.ok(dispatchGate.getMessage()))
    const dispatchRequest = host.requests.find(request => request.kind === 'dispatch')!
    assert.equal(dispatchRequest.action, 'work')
    assert.equal(dispatchRequest.event, 'press')
    await act(async () => {
      dispatchGate.release('next-state')
      await Promise.resolve()
    })
    await waitFor(() => assert.ok(heldState.getMessage()))
    assert.equal(heldState.getMessage()!.kind, 'state')
    assert.equal(heldState.getMessage()!.value, 'next-state')
    const stateRequestId = heldState.getMessage()!.requestId as string
    const cancelButton = await view.findByRole('button', {name: '停止：Other'})
    fireEvent.click(cancelButton)
    await waitFor(() => assert.ok(host.cancellations.includes(stateRequestId)))
    await waitFor(() => assert.ok(host.requests.some(request => request.kind === 'cancel')))
    const resyncIndex = host.requests.findIndex(request => request.kind === 'resync')
    const cancelIndex = host.requests.findIndex(request => request.kind === 'cancel')
    assert.ok(resyncIndex >= 0 && cancelIndex > resyncIndex)
    assert.equal(host.requests[cancelIndex].revision, host.resyncRevision)
    assert.equal(host.requests[cancelIndex].node, OTHER)
    await waitFor(() => assert.ok(view.queryByRole('button', {name: '停止：Other'}) === null))
    assert.equal(page.status.getState().error, false)
    assert.equal(page.status.getState().exited, false)
    await waitFor(() => assert.equal(other.getAttribute('aria-disabled'), null))
    assert.equal(other.getAttribute('data-busy'), null)
    await act(async () => {
      heldState.release({})
      await Promise.resolve()
    })
    assert.equal(page.status.getState().error, false)
    const before = host.requests.length
    fireEvent.click(other)
    await waitFor(() => assert.ok(host.requests.slice(before).some(request => request.kind === 'event' && request.action === '4-press')))
  } finally {
    await close()
  }
})

test('resume with remountRequired restores the last confirmed state after suspend and keeps new events usable', async () => {
  const host = createHost({
    onResume: generation => ({remountRequired: generation === 2})
  })
  const initial = {step: 'confirmed', count: 2}
  const {page, view, close, reopen, suspend} = await renderPage(host, initial)
  try {
    await waitFor(() => assert.ok(host.requests.some(request => request.kind === 'open')))
    assert.equal(page.generation, 1)
    await waitFor(() => assert.equal(view.getByRole('button', {name: 'Other'}).getAttribute('data-busy'), null))
    host.setNode([])
    await suspend()
    await waitFor(() => assert.ok(host.requests.some(request => request.kind === 'suspend')))
    await reopen(undefined)
    await waitFor(() => assert.ok(host.requests.some(request => request.kind === 'resume')))
    await waitFor(() => assert.ok(host.requests.some(request => request.kind === 'state')))
    const resumeIndex = host.requests.findIndex(request => request.kind === 'resume')
    const stateIndex = host.requests.findIndex(request => request.kind === 'state')
    assert.ok(resumeIndex >= 0 && stateIndex > resumeIndex)
    assert.deepEqual(host.requests[stateIndex].value, initial)
    assert.equal(page.generation, 2)
    assert.equal(host.requests.filter(request => request.kind === 'open').length, 1)
    // New tree components/events after the remount are usable.
    const before = host.requests.length
    const other = view.getByRole('button', {name: 'Other'})
    await waitFor(() => assert.equal(other.getAttribute('aria-disabled'), null))
    fireEvent.click(other)
    await waitFor(() => assert.ok(host.requests.slice(before).some(request => request.kind === 'event' && request.action === '4-press')))
    assert.equal(page.status.getState().error, false)
  } finally {
    await close()
  }
})

test('resume without remountRequired only resumes and keeps synchronous page state local', async () => {
  const host = createHost({
    onResume: () => ({remountRequired: false})
  })
  const initial = {step: 'sync', count: 3}
  const {page, close, reopen, suspend} = await renderPage(host, initial)
  try {
    await waitFor(() => assert.ok(host.requests.some(request => request.kind === 'open')))
    await suspend()
    await waitFor(() => assert.ok(host.requests.some(request => request.kind === 'suspend')))
    const beforeState = host.requests.filter(request => request.kind === 'state').length
    await reopen(undefined)
    await waitFor(() => assert.ok(host.requests.some(request => request.kind === 'resume')))
    await waitFor(() => assert.equal(page.generation, 2))
    await act(async () => {
      await Promise.resolve()
    })
    assert.equal(host.requests.filter(request => request.kind === 'state').length, beforeState)
    assert.equal(host.requests.filter(request => request.kind === 'open').length, 1)
    assert.equal(page.status.getState().error, false)
  } finally {
    await close()
  }
})

test('dispatch business state keeps a same-named pageGeneration field and does not change host generation', async () => {
  const host = createHost({
    onEvent: message => (message.action === '4-press' ? {result: 'work'} : {result: null})
  })
  const {page, view, close} = await renderPage(host)
  try {
    assert.equal(page.generation, 1)
    const heldState = host.hold('state')
    const dispatchGate = host.hold('dispatch')
    const other = view.getByRole('button', {name: 'Other'})
    fireEvent.click(other)
    await waitFor(() => assert.ok(dispatchGate.getMessage()))
    assert.equal(dispatchGate.getMessage()!.action, 'work')
    const business = {pageGeneration: 500, name: 'A'}
    await act(async () => {
      dispatchGate.release(business)
      await Promise.resolve()
    })
    await waitFor(() => assert.ok(heldState.getMessage()))
    assert.equal(heldState.getMessage()!.kind, 'state')
    assert.deepEqual(heldState.getMessage()!.value, business)
    assert.equal(page.generation, 1)
    await act(async () => {
      heldState.release({})
      await Promise.resolve()
    })
    await waitFor(() => assert.equal(other.getAttribute('aria-disabled'), null))
    // A host refresh event for the real generation still re-renders the page.
    host.nextChanges.push({kind: 'update', node: TEXT, value: {component: 'Text', props: {value: 'refreshed'}}})
    const before = host.requests.length
    emitDirty({instance: 'instance-1', plugin: 'test.standard.busy', viewId: 'busy-view', page: page.id, generation: 1})
    await waitFor(() => assert.ok(host.requests.slice(before).some(request => request.kind === 'render')))
    await view.findByText('refreshed')
    assert.equal(page.generation, 1)
  } finally {
    await close()
  }
})
