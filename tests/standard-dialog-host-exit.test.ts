import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {compileFunction} from 'node:vm'
import {build, type Plugin} from 'esbuild'
import {afterAll, afterEach, test} from 'vitest'
import type {ReactNode} from 'react'

type TestWindow = Window & typeof globalThis
type MediaListener = () => void
type NodeSpec = {id: number; component: string; props: Record<string, unknown>; children: NodeSpec[]}
type Change =
  | {kind: 'create'; node: number; value: {component: string; props: Record<string, unknown>}}
  | {kind: 'insert'; node: number; parent: number; index: number}
  | {kind: 'remove'; node: number}
  | {kind: 'update'; node: number; value: {component: string; props: Record<string, unknown>}}
  | {kind: 'listen'; node: number; action: string; event: string}
type StandardRequest = {kind: string; page?: string; value?: unknown; [key: string]: unknown}
type ViewInvoke = {instance: string; id: string; page: string; message: StandardRequest}
type BatchPacket = {
  full: boolean
  last: boolean
  batch: {page: string; sequence: number; revision: string; baseRevision: string; changes: Change[]}
}
type StandardPage = {
  id: string
  status: {
    getState(): {loading: boolean; error: boolean; exited: boolean}
    subscribe(listener: () => void): () => void
  }
  runtime: {tree: {model(id: number): {component: string; props: Record<string, unknown>} | undefined}}
  show(initial: unknown): Promise<void>
  exit(): void
}
type PluginSession = {
  stop(): void
}
type Compiled = {
  StandardOutlet: (props: {current?: string}) => ReactNode
  openStandard: (session: PluginSession, declaration: Record<string, unknown>, owner: Record<string, unknown>, registry: Record<string, unknown>, initial: unknown) => string
  discardStandard: (session: PluginSession) => void
  useStandardPages: {getState(): {pages: StandardPage[]}}
  useEmbeddedExtensionView: {getState(): {current?: {view: string}}; setState(state: {current?: undefined}): void}
  PluginSession: new (instance: string, manifest: Record<string, unknown>, grants: readonly Record<string, unknown>[]) => PluginSession
  hasActiveOverlay: () => boolean
  installOverlayBack: () => void
  dispatchBack: () => boolean
}
type DialogOptions = {
  dialogProps?: Record<string, unknown>
  content?: NodeSpec[]
  footer?: NodeSpec[] | null
  listenDismiss?: boolean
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

let compactLayout = false
const mediaListeners = new Set<MediaListener>()
window.matchMedia = ((query: string) => ({
  media: query,
  get matches() {
    return query.includes('max-width: 960px') ? compactLayout : false
  },
  addEventListener(type: string, listener: MediaListener) {
    if (type === 'change') mediaListeners.add(listener)
  },
  removeEventListener(type: string, listener: MediaListener) {
    if (type === 'change') mediaListeners.delete(listener)
  },
  addListener(listener: MediaListener) {
    mediaListeners.add(listener)
  },
  removeListener(listener: MediaListener) {
    mediaListeners.delete(listener)
  }
})) as unknown as typeof window.matchMedia
function setCompactLayout(value: boolean) {
  compactLayout = value
  for (const listener of [...mediaListeners]) listener()
}

const stubs = new Map([
  ['../../shared/ActionMenu', 'export const ActionMenu = () => null'],
  ['../../shared/ListBackToTop', 'export const ListBackToTop = () => null'],
  ['../../shared/ListSkeleton', 'export const ListSkeleton = () => null'],
  ['../../shared/Artwork', 'export const Artwork = () => null'],
  ['./ContentList', 'export const ContentList = () => null'],
  ['../../shared/icons', `export const ResourceIcon = () => null\n export const X = () => null`],
  ['./icons', `export const ResourceIcon = () => null\n export const X = () => null`],
  [
    '@tauri-apps/api/core',
    `export const isTauri = () => false
     export const invoke = (command, args) => globalThis.__standardDialogHost.invoke(command, args)
     export class Channel { onmessage = null }
     export const addPluginListener = async () => ({unregister: async () => {}})`
  ],
  [
    '@tauri-apps/api/event',
    `export const listen = async (name, handler) => {
      const control = globalThis.__standardDialogEventControl
      if (control && typeof control.listen === 'function') return await control.listen(name, handler)
      return () => {}
    }`
  ]
])
const stubPlugin: Plugin = {
  name: 'standard-dialog-host-exit-test-stubs',
  setup(builder) {
    builder.onResolve({filter: /ActionMenu|ListBackToTop|ListSkeleton|Artwork|ContentList|icons|^@tauri-apps\/api\/core$|^@tauri-apps\/api\/event$/}, args => ({path: args.path, namespace: 'stub'}))
    builder.onResolve({filter: /\.module\.css$/}, args => ({path: args.path, namespace: 'css-stub'}))
    builder.onLoad({filter: /.*/, namespace: 'stub'}, args => {
      const iconStub = args.path.includes('icons') ? (stubs.get('./icons') ?? '') : 'export {}'
      return {contents: stubs.get(args.path) ?? iconStub, loader: 'js'}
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
      export {useEmbeddedExtensionView} from './src/features/plugins/embeddedView'
      export {PluginSession} from './src/features/plugins/context'
      export {installOverlayBack, dispatchBack, hasActiveOverlay} from './src/shared/overlayStack'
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
const {StandardOutlet, openStandard, discardStandard, useStandardPages, useEmbeddedExtensionView, PluginSession, installOverlayBack, hasActiveOverlay} = compiled.exports
installOverlayBack()

const {createElement} = require('react')
const {act, cleanup, fireEvent, render, waitFor} = require('@testing-library/react')

type Host = {
  requests: StandardRequest[]
  invoke(command: string, args?: unknown): Promise<unknown>
  hold(kind: string, build: (page: string) => unknown): {promise: Promise<unknown>; release: () => void}
  packet(page: string, changes: Change[], full?: boolean): BatchPacket
  lastPage(): string
}
declare global {
  var __standardDialogHost: Host | undefined
}

const BODY = 1
const TRIGGER = 2
const DIALOG = 10
const CONTENT = 11
const INPUT = 12
const FOOTER = 13
const CANCEL = 14
const CONFIRM = 15
const TITLE = '账户设置'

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
  return changes
}

function initialChanges(options: DialogOptions): Change[] {
  const props: Record<string, unknown> = {title: TITLE, description: '修改后立即生效', ...options.dialogProps}
  for (const key of Object.keys(props)) if (props[key] === undefined) delete props[key]
  const content = options.content ?? [desc(INPUT, 'Input', {label: '显示名称', value: '', draftOwner: 'plugin', autofocus: true})]
  const children: NodeSpec[] = [desc(CONTENT, 'Stack', {direction: 'column'}, content)]
  if (options.footer !== null) {
    children.push(options.footer ? desc(FOOTER, 'DialogFooter', {}, options.footer) : desc(FOOTER, 'DialogFooter', {}, [desc(CANCEL, 'Button', {label: '取消'}), desc(CONFIRM, 'Button', {label: '保存'})]))
  }
  const changes = changesFor([desc(BODY, 'Stack', {direction: 'column'}, [desc(TRIGGER, 'Button', {label: '打开设置'})]), desc(DIALOG, 'Dialog', props, children)])
  if (options.listenDismiss !== false) changes.push({kind: 'listen', node: DIALOG, action: 'dismiss', event: 'dismiss'})
  return changes
}

function createHost(options: DialogOptions = {}): Host {
  const requests: StandardRequest[] = []
  const states = new Map<string, {sequence: number; revision: string}>()
  const heldReplies = new Map<string, {promise: Promise<unknown>; build: (page: string) => unknown; resolve: (value: unknown) => void}>()
  let lastPage = ''
  const host: Host = {
    requests,
    lastPage: () => lastPage,
    packet(page, changes, full = false) {
      const state = states.get(page) ?? {sequence: 0, revision: '0'}
      const sequence = state.sequence + 1
      const revision = String(sequence)
      states.set(page, {sequence, revision})
      return {
        full,
        last: true,
        batch: {page, sequence, revision, baseRevision: state.revision, changes}
      }
    },
    hold(kind, build) {
      assert.equal(heldReplies.has(kind), false, 'one held reply per kind')
      let settle: (value: unknown) => void = () => {}
      const promise = new Promise<unknown>(resolve => {
        settle = resolve
      })
      heldReplies.set(kind, {promise, build, resolve: settle})
      return {
        promise,
        release: () => {
          const held = heldReplies.get(kind)
          if (!held) return
          heldReplies.delete(kind)
          held.resolve(held.build(lastPage))
        }
      }
    },
    async invoke(command, args) {
      assert.equal(command, 'extension_standard_view')
      const {page, message} = args as ViewInvoke
      requests.push(message)
      lastPage = page
      if (message.kind === 'open') return host.packet(page, initialChanges(options), true)
      if (message.kind === 'close' || message.kind === 'ack') return {}
      const held = heldReplies.get(message.kind)
      if (held) return held.promise
      if (message.kind === 'event') return {result: null}
      if (message.kind === 'dispatch') return {result: null}
      if (message.kind === 'state') return {}
      return {}
    }
  }
  return host
}

function manifest(declaration: Record<string, unknown>) {
  return {
    id: 'test.standard',
    version: '1.0.0',
    hostApiVersion: 2,
    entry: null,
    platforms: [],
    permissions: [{name: 'views.open', scope: {renderers: ['standard']}}],
    contributes: {views: [declaration]}
  }
}

async function renderDialog(host: Host) {
  globalThis.__standardDialogHost = host
  const declaration = {id: 'dialog-view', title: TITLE, renderer: 'standard', registration: 'view', uiEntry: 'code/ui.js', components: ['Stack', 'Button', 'Dialog', 'DialogFooter', 'Input', 'Text']}
  const pluginManifest = manifest(declaration)
  const owner = {manifest: pluginManifest, iconDocuments: {}}
  const session = new PluginSession('instance-1', pluginManifest, pluginManifest.permissions)
  const origin = document.createElement('button')
  origin.textContent = '打开标准页'
  document.body.appendChild(origin)
  origin.focus()
  assert.ok(document.activeElement === origin)
  let pageId = ''
  await act(async () => {
    pageId = openStandard(session, declaration, owner, {}, undefined)
  })
  const page = useStandardPages.getState().pages.find(item => item.id === pageId)
  assert.ok(page)
  const view = render(createElement(StandardOutlet, {current: pageId}))
  const dialogEl = await view.findByRole('dialog', {name: TITLE})
  return {
    page,
    view,
    origin,
    session,
    dialog: dialogEl as HTMLElement,
    async close() {
      cleanup()
      view.unmount()
      discardStandard(session)
      session.stop()
      origin.remove()
      await act(async () => {})
    }
  }
}

afterEach(() => {
  cleanup()
  compactLayout = false
  useEmbeddedExtensionView.setState({current: undefined})
  delete globalThis.__standardDialogHost
  document.body.innerHTML = ''
})
afterAll(() => window.close())

test('real StandardOutlet host exit dismisses the embedded view, restores origin focus, and rejects a late node update', async () => {
  setCompactLayout(false)
  const host = createHost()
  const {page, view, origin, dialog, close} = await renderDialog(host)
  try {
    assert.equal(useEmbeddedExtensionView.getState().current?.view, page.id)
    assert.equal(dialog.closest('.dialog-backdrop')!.getAttribute('data-ui-layer'), 'dialog')
    assert.ok(document.activeElement === view.getByLabelText('显示名称'))
    assert.equal(hasActiveOverlay(), true)
    assert.ok(document.querySelector('[inert]'))

    const lateBatch = {
      kind: 'update' as const,
      node: DIALOG,
      value: {component: 'Dialog', props: {title: '迟到标题', description: '迟到说明', dismissible: true}}
    }
    const heldState = host.hold('state', pageId => host.packet(pageId, [lateBatch]))
    let pendingShow: Promise<void> | undefined
    await act(async () => {
      pendingShow = page.show({title: '迟到状态'})
      await Promise.resolve()
    })
    await waitFor(() => assert.ok(host.requests.some(request => request.kind === 'state')))
    const beforeExit = host.requests.length

    fireEvent.click(view.getByRole('button', {name: '退出页面'}))
    assert.equal(page.status.getState().exited, true)
    assert.equal(page.status.getState().error, false)
    assert.equal(useEmbeddedExtensionView.getState().current, undefined)
    assert.ok(view.queryByRole('dialog') === null)
    assert.equal(hasActiveOverlay(), false)
    assert.ok(document.querySelector('[inert]') === null)
    assert.equal(
      host.requests.slice(beforeExit).some(request => request.kind === 'event' || request.kind === 'dispatch'),
      false
    )
    await waitFor(() => assert.ok(document.activeElement === origin))

    await act(async () => {
      heldState.release()
      await pendingShow
    })
    assert.equal(page.runtime.tree.model(DIALOG)?.props.title, TITLE, 'a late state update after host exit must not reach the tree')
    assert.equal(page.status.getState().exited, true)
    assert.equal(page.status.getState().error, false)
    assert.ok(view.queryByRole('dialog') === null)
    assert.equal(useEmbeddedExtensionView.getState().current, undefined)
  } finally {
    await close()
  }
})

test('real StandardOutlet host exit wins over a pending plugin dismiss callback and ignores its late result', async () => {
  setCompactLayout(false)
  const host = createHost()
  const {page, view, dialog, close} = await renderDialog(host)
  try {
    const heldEvent = host.hold('event', () => ({result: {action: 'dismiss'}}))
    const closeButton = view.getByRole('button', {name: '关闭'})
    const layer = dialog.closest('.dialog-backdrop')!
    fireEvent.click(closeButton)
    await waitFor(() => assert.ok(host.requests.some(request => request.kind === 'event')))
    fireEvent.click(closeButton)
    fireEvent.mouseDown(layer)
    assert.equal(host.requests.filter(request => request.kind === 'event').length, 1, 'pending dismiss coalesces host cancel requests')
    assert.ok(view.getByRole('dialog', {name: TITLE}))

    const beforeExit = host.requests.length
    fireEvent.click(view.getByRole('button', {name: '退出页面'}))
    assert.equal(page.status.getState().exited, true)
    assert.ok(view.queryByRole('dialog') === null)
    assert.equal(useEmbeddedExtensionView.getState().current, undefined)

    await act(async () => {
      heldEvent.release()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    assert.equal(
      host.requests.slice(beforeExit).some(request => request.kind === 'dispatch'),
      false,
      'late dismiss results must not dispatch after host exit'
    )
    assert.equal(page.status.getState().exited, true)
    assert.ok(view.queryByRole('dialog') === null)
    assert.equal(page.runtime.tree.model(DIALOG)?.props.title, TITLE)
  } finally {
    await close()
  }
})

test('compact sheet host exit stays enabled and focusable for a non-dismissible dialog', async () => {
  setCompactLayout(true)
  const host = createHost({dialogProps: {dismissible: false}, content: [desc(20, 'Text', {value: '只有说明文字'})], footer: null, listenDismiss: false})
  const {page, view, origin, dialog, close} = await renderDialog(host)
  try {
    assert.equal(dialog.closest('.dialog-backdrop')!.getAttribute('data-ui-layer'), 'sheet')
    assert.ok(dialog.classList.contains('collection-dialog-mobile-sheet'))
    assert.ok(view.queryByRole('button', {name: '关闭'}) === null)
    assert.ok(view.queryByRole('button', {name: '收起账户设置'}) === null)
    const exitButton = dialog.querySelector<HTMLButtonElement>('[data-standard-dialog-exit]')
    assert.ok(exitButton)
    assert.equal(exitButton.textContent, '退出页面')
    assert.ok(exitButton.closest('.standard-dialog-actions'))
    assert.equal(exitButton.disabled, false)
    assert.equal(exitButton.getAttribute('aria-disabled'), null)
    assert.ok(document.activeElement === dialog)
    exitButton.focus()
    assert.ok(document.activeElement === exitButton)

    fireEvent.click(exitButton)
    assert.equal(page.status.getState().exited, true)
    assert.ok(view.queryByRole('dialog') === null)
    assert.equal(useEmbeddedExtensionView.getState().current, undefined)
    assert.equal(hasActiveOverlay(), false)
    await waitFor(() => assert.ok(document.activeElement === origin))
    assert.equal(
      host.requests.some(request => request.kind === 'event' || request.kind === 'dispatch'),
      false
    )
  } finally {
    await close()
  }
})

test('compact sheet exit action keeps a non-wrapping label and touch-height rule', async () => {
  const css = await readFile('src/styles/collections.css', 'utf8')
  assert.match(css, /\.standard-dialog-actions \.standard-dialog-exit\{white-space:nowrap\}/)
  assert.match(css, /@media\(max-width:960px\)\{\.standard-dialog-actions \.standard-dialog-exit\{min-height:44px\}\}/)
})

test('compact sheet keeps the handle and initial focus while the host exit action remains reachable', async () => {
  setCompactLayout(true)
  const host = createHost({dialogProps: {dismissible: true}})
  const {page, view, dialog, close} = await renderDialog(host)
  try {
    assert.equal(dialog.closest('.dialog-backdrop')!.getAttribute('data-ui-layer'), 'sheet')
    assert.ok(view.queryByRole('button', {name: '关闭'}) === null)
    const handle = view.getByRole('button', {name: '收起账户设置'})
    assert.ok(handle.classList.contains('collection-sheet-handle'))
    assert.equal(handle.getAttribute('data-standard-dialog-close'), '')
    const exitButton = view.getByRole('button', {name: '退出页面'})
    assert.ok(dialog.contains(exitButton))
    assert.ok(document.activeElement === view.getByLabelText('显示名称'), 'initial focus stays on the autofocus input, not the exit action')
    exitButton.focus()
    assert.ok(document.activeElement === exitButton)
    fireEvent.click(exitButton)
    assert.equal(page.status.getState().exited, true)
    assert.ok(view.queryByRole('dialog') === null)
    assert.equal(useEmbeddedExtensionView.getState().current, undefined)
  } finally {
    await close()
  }
})
