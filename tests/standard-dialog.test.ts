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
type TestChange = {kind: 'create'; node: number; value: {component: string; props: Record<string, unknown>}} | {kind: 'insert'; node: number; parent: number; index: number} | {kind: 'remove'; node: number} | {kind: 'listen'; node: number; action: string; event: string}
type EventCall = {node: number; event: string; value?: unknown}
type EventHelpers = {
  apply: (changes: TestChange[]) => void
  open: (changes: TestChange[]) => void
  tree: FakeTree
  page: FakePage
}
type EventImpl = (call: EventCall, helpers: EventHelpers) => Promise<void>
type PageStatus = {loading: boolean; error: boolean; route: number; readonly exited: boolean}
type FakeTree = {
  roots: number[]
  rejection?: {message?: string}
  receive(batch: unknown): {kind: string}
}
type FakePage = {
  id: string
  owner: {manifest: {id: string; contributes: {icons: never[]}}; iconDocuments: Record<string, unknown>}
  declaration: {id: string; title: string; renderer: string; registration: string}
  memory: {input: Map<string, string>}
  inputKey: (node: number, label: string) => string
  readonly visible: boolean
  readonly exited: boolean
  exit: () => void
  status: () => PageStatus
  retry: () => Promise<void>
  event: (node: number, event: string, value?: unknown) => Promise<void>
  runtime: {tree: FakeTree}
}
type Compiled = {
  StandardView: (props: {page: FakePage; active?: boolean}) => ReactNode
  StandardTree: new (pageId: string, allow: (node: NodeSpec) => boolean) => FakeTree
  SharedDialogProvider: (props: {renderer: (props: Record<string, unknown>) => ReactNode; children?: ReactNode}) => ReactNode
  renderLargeSharedDialog: (props: Record<string, unknown>) => ReactNode
  installOverlayBack: () => void
  dispatchBack: () => boolean
  hasActiveOverlay: () => boolean
  isTopOverlay: (element: Element | null) => boolean
  registerOverlay: (element: Element, onDismiss: () => void, trusted?: boolean) => () => void
}
type PageFixture = {
  page: FakePage
  tree: FakeTree
  calls: EventCall[]
  exitCalls: boolean[]
  apply: (changes: TestChange[]) => void
  open: (changes: TestChange[]) => void
  setVisible: (value: boolean) => void
  setEventImpl: (impl: EventImpl | null | undefined) => void
}

const require = createRequire(import.meta.url)
type JsdomConstructor = new (html: string, options?: {url?: string; pretendToBeVisual?: boolean}) => {window: TestWindow}
const {JSDOM} = require('jsdom') as {JSDOM: JsdomConstructor}
const {window} = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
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

let compactLayout = true
const mediaListeners = new Set<MediaListener>()
function mediaMatches(query: string) {
  return query.includes('max-width: 960px') ? compactLayout : false
}
window.matchMedia = ((query: string) => ({
  media: query,
  get matches() {
    return mediaMatches(query)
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
  [
    '../../shared/icons',
    `export const ResourceIcon = ({icon}) => null
     export const X = () => null`
  ],
  [
    './icons',
    `export const ResourceIcon = ({icon}) => null
     export const X = () => null`
  ]
])
const stubPlugin: Plugin = {
  name: 'standard-dialog-test-stubs',
  setup(builder) {
    builder.onResolve({filter: /ActionMenu|ListBackToTop|ListSkeleton|Artwork|ContentList|icons/}, args => ({path: args.path, namespace: 'stub'}))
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
      export {StandardView} from './src/features/plugins/StandardView'
      export {StandardTree} from './src/features/plugins/standardTree'
      export {CollectionDialog} from './src/shared/CollectionDialog'
      export {SharedDialogProvider} from './src/shared/SharedDialog'
      export {renderLargeSharedDialog} from './src/large-screen/largeSharedDialog'
      export {installOverlayBack, dispatchBack, hasActiveOverlay, isTopOverlay, registerOverlay} from './src/shared/overlayStack'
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
const {StandardView, StandardTree, SharedDialogProvider, renderLargeSharedDialog, installOverlayBack, dispatchBack, hasActiveOverlay, isTopOverlay, registerOverlay} = compiled.exports
installOverlayBack()

const {createElement} = require('react')
const {act, cleanup, fireEvent, render} = require('@testing-library/react')

function same(actual: Element | null, expected: Element | null, message = 'DOM elements should match') {
  assert.ok(actual === expected, message + ': got ' + (actual?.outerHTML ?? actual) + ' expected ' + (expected?.outerHTML ?? expected))
}

afterEach(() => {
  cleanup()
  compactLayout = true
})
afterAll(() => window.close())

const create = (node: number, value: {component: string; props: Record<string, unknown>}): TestChange => ({kind: 'create', node, value})
const insert = (node: number, parent: number, index: number): TestChange => ({kind: 'insert', node, parent, index})
const remove = (node: number): TestChange => ({kind: 'remove', node})
const listen = (node: number, action: string, event: string): TestChange => ({kind: 'listen', node, action, event})

function desc(id: number, component: string, props: Record<string, unknown> = {}, children: NodeSpec[] = []): NodeSpec {
  return {id, component, props, children}
}
function changesFor(roots: NodeSpec[]): TestChange[] {
  const changes: TestChange[] = []
  const visit = (item: NodeSpec, parent: number, index: number) => {
    changes.push(create(item.id, {component: item.component, props: item.props}))
    changes.push(insert(item.id, parent, index))
    item.children.forEach((child, childIndex) => visit(child, item.id, childIndex))
  }
  roots.forEach((root, index) => visit(root, 0, index))
  return changes
}

const DIALOG = 10
const INPUT = 12
const CONTENT_BUTTON = 13
const FOOTER = 14
const CANCEL = 16
const CONFIRM = 17
const TRIGGER = 2

function triggerRoot(): NodeSpec {
  return desc(1, 'Stack', {direction: 'column'}, [desc(TRIGGER, 'Button', {label: '打开设置'})])
}
type DialogOptions = {dialogProps?: Record<string, unknown>; content?: NodeSpec[]; footer?: NodeSpec | null; inputProps?: Record<string, unknown>}
function dialogSpec(options: DialogOptions = {}): NodeSpec {
  const dialogProps: Record<string, unknown> = {
    title: '账户设置',
    description: '修改后立即生效',
    ...options.dialogProps
  }
  for (const key of Object.keys(dialogProps)) if (dialogProps[key] === undefined) delete dialogProps[key]
  const content: NodeSpec[] = options.content ?? [desc(INPUT, 'Input', {label: '显示名称', value: '', draftOwner: 'plugin', ...options.inputProps})]
  const children: NodeSpec[] = [desc(11, 'Stack', {direction: 'column'}, content)]
  if (options.footer !== null) {
    children.push(options.footer ?? desc(FOOTER, 'DialogFooter', {}, [desc(15, 'Stack', {direction: 'row'}, [desc(CANCEL, 'Button', {label: '取消'}), desc(CONFIRM, 'Button', {label: '保存'})])]))
  }
  return desc(DIALOG, 'Dialog', dialogProps, children)
}

type PageOptions = {pageId?: string; visible?: boolean; exited?: boolean; eventImpl?: EventImpl | null; dialog?: DialogOptions; initial?: TestChange[]}
function makePage(options: PageOptions = {}): PageFixture {
  const pageId = options.pageId ?? 'dialog-page'
  const tree = new StandardTree(pageId, () => true)
  let sequence = 0
  let revision = '0'
  const calls: EventCall[] = []
  const exitCalls: boolean[] = []
  let visible = options.visible ?? true
  let exited = options.exited ?? false
  const status: PageStatus = {
    loading: false,
    error: false,
    route: 0,
    get exited() {
      return exited
    }
  }
  let eventImpl: EventImpl | null | undefined = options.eventImpl
  function receive(changes: TestChange[], full: boolean) {
    const nextSequence = sequence + 1
    const nextRevision = String(nextSequence)
    const reply = tree.receive({
      full,
      last: true,
      batch: {page: pageId, sequence: nextSequence, revision: nextRevision, baseRevision: revision, changes}
    })
    if (reply.kind !== 'ack') throw new Error('tree rejected: ' + (tree.rejection?.message ?? reply.kind))
    sequence = nextSequence
    revision = nextRevision
  }
  function open(changes: TestChange[]) {
    receive(changes, true)
  }
  function apply(changes: TestChange[]) {
    receive(changes, false)
  }
  const dialogRoot = dialogSpec(options.dialog ?? {})
  const initial: TestChange[] = options.initial ?? [...changesFor([triggerRoot(), dialogRoot]), listen(DIALOG, 'dismiss', 'dismiss')]
  open(initial)

  const page: FakePage = {
    id: pageId,
    owner: {manifest: {id: 'test.ui', contributes: {icons: []}}, iconDocuments: {}},
    declaration: {id: 'dialog-view', title: '对话框测试', renderer: 'standard', registration: 'view'},
    memory: {input: new Map()},
    inputKey: (node: number, label: string) => JSON.stringify([label, node]),
    get visible() {
      return visible
    },
    get exited() {
      return exited
    },
    exit() {
      if (exited) return
      exited = true
      exitCalls.push(true)
    },
    status: () => status,
    retry: async () => {},
    event(node: number, event: string, value?: unknown) {
      calls.push({node, event, value})
      if (eventImpl) return eventImpl({node, event, value}, {apply, open, tree, page})
      return Promise.resolve()
    },
    runtime: {tree}
  }
  return {
    page,
    tree,
    calls,
    exitCalls,
    apply,
    open,
    setVisible: value => {
      visible = value
    },
    setEventImpl: impl => {
      eventImpl = impl
    }
  }
}

type RenderOptions = {large?: boolean; active?: boolean; container?: HTMLElement}
function renderView(page: FakePage, options: RenderOptions = {}) {
  const element = options.large ? createElement(SharedDialogProvider, {renderer: renderLargeSharedDialog}, createElement(StandardView, {page, active: options.active ?? true})) : createElement(StandardView, {page, active: options.active ?? true})
  return render(element, options.container ? {container: options.container, baseElement: document.body} : undefined)
}

function addDialogChanges(spec: NodeSpec = dialogSpec(), listenDismiss = true): TestChange[] {
  return [...changesFor([spec]), ...(listenDismiss ? [listen(DIALOG, 'dismiss', 'dismiss')] : [])]
}

test('standard dialog renders ARIA-linked desktop dialog and compact sheet with host labels', () => {
  setCompactLayout(false)
  const desktop = makePage()
  const desktopView = renderView(desktop.page)
  const dialog = desktopView.getByRole('dialog', {name: '账户设置'})
  assert.equal(dialog.getAttribute('aria-modal'), 'true')
  assert.equal(dialog.getAttribute('aria-label'), null)
  const titleId = dialog.getAttribute('aria-labelledby')
  const descriptionId = dialog.getAttribute('aria-describedby')
  assert.ok(titleId && descriptionId)
  assert.equal(desktopView.getByText('账户设置').id, titleId)
  assert.equal(desktopView.getByText('修改后立即生效').id, descriptionId)
  const layer = dialog.closest('.dialog-backdrop')!
  assert.equal(layer.getAttribute('data-ui-layer'), 'dialog')
  assert.ok(layer.classList.contains('standard-dialog-layer'))
  assert.ok(!layer.classList.contains('standard-dialog-force-dialog'))
  assert.equal(dialog.classList.contains('collection-dialog-mobile-sheet'), false)
  const close = desktopView.getByRole('button', {name: '关闭'})
  assert.equal(close.getAttribute('data-standard-dialog-close'), '')
  assert.equal(dialog.hasAttribute('data-host-trusted'), false)
  assert.equal(dialog.getAttribute('data-scroll'), 'body')
  const region = desktopView.getByRole('region', {name: '账户设置内容'})
  assert.ok(region.classList.contains('dialog-scroll-body'))
  const footer = dialog.querySelector('[data-standard-dialog-footer]')
  assert.ok(footer.classList.contains('dialog-scroll-footer'))
  assert.equal(footer.contains(desktopView.getByRole('button', {name: '保存'})), true)
  assert.equal(dialog.querySelector('[data-standard-dialog-content]').contains(desktopView.getByLabelText('显示名称')), true)
  desktopView.unmount()

  setCompactLayout(true)
  const mobile = makePage()
  const mobileView = renderView(mobile.page)
  const sheet = mobileView.getByRole('dialog', {name: '账户设置'})
  const sheetLayer = sheet.closest('.dialog-backdrop')!
  assert.equal(sheetLayer.getAttribute('data-ui-layer'), 'sheet')
  assert.ok(sheet.classList.contains('collection-dialog-mobile-sheet'))
  assert.ok(mobileView.queryByRole('button', {name: '关闭'}) === null)
  const handle = mobileView.getByRole('button', {name: '收起账户设置'})
  assert.ok(handle.classList.contains('collection-sheet-handle'))
  assert.equal(handle.getAttribute('data-standard-dialog-close'), '')
  mobileView.unmount()
})

test('forced presentation dialog stays a dialog on compact layouts and forced sheet stays a sheet on wide layouts', () => {
  setCompactLayout(true)
  const compact = makePage({dialog: {dialogProps: {presentation: 'dialog', dismissible: false}}})
  const compactView = renderView(compact.page)
  const dialog = compactView.getByRole('dialog', {name: '账户设置'})
  const layer = dialog.closest('.dialog-backdrop')!
  assert.equal(layer.getAttribute('data-ui-layer'), 'dialog')
  assert.ok(layer.classList.contains('standard-dialog-force-dialog'))
  assert.equal(dialog.classList.contains('collection-dialog-mobile-sheet'), false)
  assert.ok(compactView.queryByRole('button', {name: '关闭'}) === null)
  assert.ok(compactView.queryByRole('button', {name: '收起账户设置'}) === null)
  compactView.unmount()

  setCompactLayout(false)
  const wide = makePage({dialog: {dialogProps: {presentation: 'sheet'}}})
  const wideView = renderView(wide.page)
  const sheet = wideView.getByRole('dialog', {name: '账户设置'})
  assert.equal(sheet.closest('.dialog-backdrop')!.getAttribute('data-ui-layer'), 'sheet')
  assert.ok(sheet.classList.contains('collection-dialog-mobile-sheet'))
  wideView.unmount()
})

test('initial focus follows the B-5 order: autofocus input, enabled content/footer control, close button, panel', () => {
  setCompactLayout(false)
  const autofocusPage = makePage({
    dialog: {
      content: [
        desc(30, 'Stack', {direction: 'row'}, [
          desc(31, 'Input', {label: '禁用优先', value: '', draftOwner: 'plugin', autofocus: true, disabled: true}),
          desc(32, 'Input', {label: '首个自动', value: '', draftOwner: 'plugin', autofocus: true}),
          desc(33, 'Input', {label: '第二个自动', value: '', draftOwner: 'plugin', autofocus: true})
        ])
      ]
    }
  })
  const autofocusView = renderView(autofocusPage.page)
  same(document.activeElement, autofocusView.getByLabelText('首个自动'))
  assert.equal(document.activeElement?.getAttribute('data-dialog-autofocus'), '')
  autofocusView.unmount()

  const contentPage = makePage({
    dialog: {
      content: [desc(34, 'Button', {label: '禁用按钮', disabled: true}), desc(CONTENT_BUTTON, 'Button', {label: '内容按钮'})]
    }
  })
  const contentView = renderView(contentPage.page)
  same(document.activeElement, contentView.getByRole('button', {name: '内容按钮'}))
  assert.ok(document.activeElement !== contentView.getByRole('region', {name: '账户设置内容'}))
  contentView.unmount()

  const footerPage = makePage({dialog: {content: [desc(35, 'Text', {value: '说明文字'})]}})
  const footerView = renderView(footerPage.page)
  same(document.activeElement, footerView.getByRole('button', {name: '取消'}))
  footerView.unmount()

  const closePage = makePage({dialog: {content: [desc(35, 'Text', {value: '说明文字'})], footer: null}})
  const closeView = renderView(closePage.page)
  same(document.activeElement, closeView.getByRole('button', {name: '关闭'}))
  closeView.unmount()

  const panelPage = makePage({dialog: {dialogProps: {dismissible: false}, content: [desc(35, 'Text', {value: '说明文字'})], footer: null}})
  const panelView = renderView(panelPage.page)
  const panel = panelView.getByRole('dialog', {name: '账户设置'})
  same(document.activeElement, panel)
  assert.equal(panel.tabIndex, -1)
  panelView.unmount()
})

test('Tab trap stays inside the top overlay and restores the trigger when the node is removed', () => {
  setCompactLayout(false)
  const page = makePage({initial: changesFor([triggerRoot()])})
  const view = renderView(page.page)
  const trigger = view.getByRole('button', {name: '打开设置'})
  trigger.focus()
  same(document.activeElement, trigger)

  act(() => page.apply(addDialogChanges()))
  const dialog = view.getByRole('dialog', {name: '账户设置'})
  const closeButton = view.getByRole('button', {name: '关闭'})
  const input = view.getByLabelText('显示名称')
  same(document.activeElement, input)
  const items = Array.from((dialog as HTMLElement).querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled)')).filter(el => el.tabIndex >= 0)
  assert.ok(items.length >= 4)

  const confirmButton = view.getByRole('button', {name: '保存'})
  closeButton.focus()
  fireEvent.keyDown(document, {key: 'Tab', shiftKey: true})
  same(document.activeElement, confirmButton, 'Shift+Tab wraps from the first control to the last')
  confirmButton.focus()
  fireEvent.keyDown(document, {key: 'Tab'})
  same(document.activeElement, closeButton, 'Tab wraps from the last control to the first')

  page.setEventImpl(({node, event}, {apply}) => {
    if (node === DIALOG && event === 'dismiss') apply([remove(DIALOG)])
    return Promise.resolve()
  })
  fireEvent.click(closeButton)
  assert.ok(view.queryByRole('dialog') === null)
  same(document.activeElement, trigger)
  assert.equal(hasActiveOverlay(), false)
})

test('close button, backdrop, back dispatch and sheet handle share one in-flight dismiss event until it settles', async () => {
  setCompactLayout(false)
  let release: () => void = () => {}
  const page = makePage()
  let pending: Promise<void> | undefined
  page.setEventImpl(() => {
    pending = new Promise(resolve => {
      release = resolve
    })
    return pending
  })
  const view = renderView(page.page)
  const layer = document.querySelector('.standard-dialog-layer')
  const close = view.getByRole('button', {name: '关闭'})

  fireEvent.click(close)
  assert.equal(page.calls.length, 1)
  assert.deepEqual(page.calls[0], {node: DIALOG, event: 'dismiss', value: undefined})
  fireEvent.click(close)
  fireEvent.mouseDown(layer)
  assert.equal(dispatchBack(), true)
  assert.equal(page.calls.length, 1)
  assert.ok(view.getByRole('dialog', {name: '账户设置'}))

  await act(async () => {
    release()
    await pending
  })
  assert.ok(view.getByRole('dialog', {name: '账户设置'}))
  fireEvent.click(close)
  assert.equal(page.calls.length, 2)
  page.setEventImpl(null)
  release()
  await act(async () => {})
  view.unmount()

  setCompactLayout(true)
  const sheetPage = makePage()
  const sheetView = renderView(sheetPage.page)
  const handle = sheetView.getByRole('button', {name: '收起账户设置'})
  fireEvent.click(handle)
  assert.equal(sheetPage.calls.length, 1)
  sheetView.unmount()
})

test('a rejected dismiss settles the in-flight guard and allows another request', async () => {
  setCompactLayout(false)
  const page = makePage()
  let mode = 'reject'
  page.setEventImpl(() => (mode === 'reject' ? Promise.reject(new Error('保存失败')) : Promise.resolve()))
  const view = renderView(page.page)
  const close = view.getByRole('button', {name: '关闭'})
  fireEvent.click(close)
  assert.equal(page.calls.length, 1)
  await act(async () => {
    await Promise.resolve()
  })
  mode = 'ok'
  fireEvent.click(close)
  assert.equal(page.calls.length, 2)
  await act(async () => {
    await Promise.resolve()
  })
  view.unmount()
})

test('dismissible=false hides close controls and blocks every host dismiss path without dispatching or falling through', () => {
  setCompactLayout(false)
  const page = makePage({dialog: {dialogProps: {dismissible: false}}})
  const view = renderView(page.page)
  const dialog = view.getByRole('dialog', {name: '账户设置'})
  const layer = dialog.closest('.dialog-backdrop')!
  assert.ok(view.queryByRole('button', {name: '关闭'}) === null)
  assert.equal(dispatchBack(), true)
  fireEvent.mouseDown(layer)
  assert.equal(page.calls.length, 0)
  assert.ok(view.getByRole('dialog', {name: '账户设置'}))
  view.unmount()

  setCompactLayout(true)
  const sheetPage = makePage({dialog: {dialogProps: {dismissible: false}}})
  const sheetView = renderView(sheetPage.page)
  const sheet = sheetView.getByRole('dialog', {name: '账户设置'})
  assert.ok(sheetView.queryByRole('button', {name: '收起账户设置'}) === null)
  assert.equal(dispatchBack(), true)
  fireEvent.mouseDown(sheet.closest('.dialog-backdrop')!)
  assert.equal(sheetPage.calls.length, 0)
  sheetView.unmount()
})

function pureTextDialogSpec(dismissible: boolean): NodeSpec {
  return dialogSpec({dialogProps: {dismissible}, content: [desc(35, 'Text', {value: '只有说明文字'})], footer: null})
}

test('host exit exits pure-text non-dismissible dialogs without plugin events in desktop and large layouts', () => {
  setCompactLayout(false)
  const page = makePage({initial: changesFor([triggerRoot()])})
  const view = renderView(page.page)
  const trigger = view.getByRole('button', {name: '打开设置'})
  trigger.focus()
  act(() => page.apply(addDialogChanges(pureTextDialogSpec(false))))
  const dialog = view.getByRole('dialog', {name: '账户设置'})
  const exitButton = view.getByRole('button', {name: '退出页面'})
  assert.equal(exitButton.getAttribute('data-standard-dialog-exit'), '')
  assert.equal(dialog.contains(exitButton), true)
  assert.ok(view.queryByRole('button', {name: '关闭'}) === null)
  assert.equal(hasActiveOverlay(), true)
  assert.ok(document.querySelector('[inert]'))

  fireEvent.click(exitButton)
  assert.ok(view.queryByRole('dialog') === null)
  assert.equal(page.calls.length, 0)
  assert.deepEqual(page.exitCalls, [true])
  assert.equal(hasActiveOverlay(), false)
  assert.ok(document.querySelector('[inert]') === null)
  same(document.activeElement, trigger)

  act(() => page.apply([remove(DIALOG)]))
  act(() => page.apply(addDialogChanges(pureTextDialogSpec(false))))
  assert.ok(view.queryByRole('dialog') === null, 'late node updates must not reopen an exited page')
  view.unmount()

  const largePage = makePage({initial: changesFor([triggerRoot()])})
  const largeView = renderView(largePage.page, {large: true})
  const largeTrigger = largeView.getByRole('button', {name: '打开设置'})
  largeTrigger.focus()
  act(() => largePage.apply(addDialogChanges(pureTextDialogSpec(false))))
  const largeDialog = largeView.getByRole('dialog', {name: '账户设置'})
  const largeExit = largeView.getByRole('button', {name: '退出页面'})
  assert.equal(largeDialog.contains(largeExit), true)
  assert.ok(largeView.queryByRole('button', {name: '关闭账户设置'}) === null)
  assert.equal(document.getElementById('root')!.hasAttribute('inert'), true)

  fireEvent.click(largeExit)
  assert.ok(largeView.queryByRole('dialog') === null)
  assert.equal(largePage.calls.length, 0)
  assert.deepEqual(largePage.exitCalls, [true])
  assert.equal(hasActiveOverlay(), false)
  assert.equal(document.getElementById('root')!.hasAttribute('inert'), false)
  same(document.activeElement, largeTrigger)

  act(() => largePage.apply([remove(DIALOG)]))
  act(() => largePage.apply(addDialogChanges(pureTextDialogSpec(false))))
  assert.ok(largeView.queryByRole('dialog') === null, 'large screens share the exited-page lock')
  largeView.unmount()
})

test('host exit works while the plugin dismiss callback is pending and ignores its late result', async () => {
  setCompactLayout(false)
  let resolveDismiss: () => void = () => {}
  const page = makePage({initial: changesFor([triggerRoot()])})
  const view = renderView(page.page)
  const trigger = view.getByRole('button', {name: '打开设置'})
  trigger.focus()
  act(() => page.apply(addDialogChanges()))

  page.setEventImpl(({node, event}, {apply}) => {
    if (node !== DIALOG || event !== 'dismiss') return Promise.resolve()
    return new Promise<void>(resolve => {
      resolveDismiss = () => {
        apply([remove(DIALOG)])
        apply(addDialogChanges())
        resolve()
      }
    })
  })
  fireEvent.click(view.getByRole('button', {name: '关闭'}))
  assert.equal(page.calls.length, 1)
  assert.equal(page.calls[0].event, 'dismiss')

  fireEvent.click(view.getByRole('button', {name: '退出页面'}))
  assert.ok(view.queryByRole('dialog') === null)
  assert.equal(page.calls.length, 1, 'host exit must not dispatch another plugin event')
  assert.deepEqual(page.exitCalls, [true])
  assert.equal(hasActiveOverlay(), false)
  assert.ok(document.querySelector('[inert]') === null)
  same(document.activeElement, trigger)

  await act(async () => {
    resolveDismiss()
    await Promise.resolve()
  })
  assert.ok(view.queryByRole('dialog') === null, 'late dismiss callbacks must not reopen or retain the exited dialog')
  view.unmount()
})

test('normal close falls back inside the page without focusing body when the trigger was removed', () => {
  setCompactLayout(false)
  const page = makePage({initial: changesFor([triggerRoot()])})
  const view = renderView(page.page)
  const trigger = view.getByRole('button', {name: '打开设置'})
  trigger.focus()
  act(() => page.apply(addDialogChanges()))
  assert.ok(view.getByRole('dialog'))
  page.setEventImpl((_, {apply}) => {
    apply([remove(DIALOG), remove(TRIGGER)])
    return Promise.resolve()
  })
  fireEvent.click(view.getByRole('button', {name: '关闭'}))
  assert.ok(view.queryByRole('dialog') === null)
  assert.ok(document.activeElement !== document.body, 'focus should not stay on previous target')
  assert.ok((document.activeElement as Element | null)?.closest('.stage-scroll'))
  assert.equal(trigger.isConnected, false)
})

test('hidden or inactive pages unmount the portal without restoring focus and remount cleanly on return', () => {
  setCompactLayout(false)
  const page = makePage({initial: changesFor([triggerRoot()])})
  const view = renderView(page.page)
  const trigger = view.getByRole('button', {name: '打开设置'})
  trigger.focus()
  act(() => page.apply(addDialogChanges()))
  const dialog = view.getByRole('dialog', {name: '账户设置'})
  const layer = dialog.closest('.dialog-backdrop')!
  assert.equal(hasActiveOverlay(), true)
  same(document.activeElement, view.getByLabelText('显示名称'))

  const other = document.createElement('div')
  other.tabIndex = -1
  document.body.appendChild(other)
  page.setVisible(false)
  act(() => view.rerender(createElement(StandardView, {page: page.page, active: true})))
  assert.ok(view.queryByRole('dialog') === null)
  assert.equal(hasActiveOverlay(), false)
  assert.equal(layer.isConnected, false)
  assert.ok(document.activeElement !== trigger)
  assert.ok(document.activeElement?.closest('[data-standard-page]') === null)
  other.focus()

  page.setVisible(true)
  act(() => view.rerender(createElement(StandardView, {page: page.page, active: true})))
  assert.ok(view.getByRole('dialog', {name: '账户设置'}))
  same(document.activeElement, view.getByLabelText('显示名称'))
  assert.equal(hasActiveOverlay(), true)

  other.focus()
  act(() => view.rerender(createElement(StandardView, {page: page.page, active: false})))
  assert.ok(view.queryByRole('dialog') === null)
  assert.equal(hasActiveOverlay(), false)
  assert.ok(document.activeElement !== trigger, 'focus should not stay on previous target')

  act(() => view.rerender(createElement(StandardView, {page: page.page, active: true})))
  assert.ok(view.getByRole('dialog', {name: '账户设置'}))
  same(document.activeElement, view.getByLabelText('显示名称'))
  view.unmount()
  assert.equal(hasActiveOverlay(), false)
  other.remove()
})

test('unmounting the page while active tears down without restoring focus to the removed page', () => {
  setCompactLayout(false)
  const page = makePage({initial: changesFor([triggerRoot()])})
  const view = renderView(page.page)
  const trigger = view.getByRole('button', {name: '打开设置'})
  trigger.focus()
  act(() => page.apply(addDialogChanges()))
  const outside = document.createElement('button')
  document.body.appendChild(outside)
  outside.focus()
  view.unmount()
  assert.equal(hasActiveOverlay(), false)
  assert.ok(document.activeElement !== trigger, 'focus should not stay on previous target')
  assert.ok(document.activeElement !== document.querySelector('.standard-dialog-layer'))
  outside.remove()
})

test('standard dialog never marks trusted and stays below a raised host trusted layer in the overlay stack', () => {
  setCompactLayout(false)
  const page = makePage()
  const view = renderView(page.page)
  const layer = document.querySelector<HTMLElement>('.standard-dialog-layer')!
  const dialog = view.getByRole('dialog', {name: '账户设置'})
  assert.equal(dialog.hasAttribute('data-host-trusted'), false)
  assert.equal(layer.style.zIndex, '')
  assert.equal(isTopOverlay(layer), true)

  let trustedDismissed = 0
  const trusted = document.createElement('div')
  document.body.appendChild(trusted)
  const unregister = registerOverlay(trusted, () => trustedDismissed++, true)
  assert.equal(Number(trusted.style.zIndex) >= 400, true)
  assert.equal(isTopOverlay(layer), false)
  assert.equal(isTopOverlay(trusted), true)
  dispatchBack()
  assert.equal(trustedDismissed, 1)
  assert.equal(page.calls.length, 0)
  assert.ok(view.getByRole('dialog', {name: '账户设置'}))

  unregister()
  trusted.remove()
  assert.equal(isTopOverlay(layer), true)
  dispatchBack()
  assert.equal(page.calls.length, 1)
  view.unmount()
  assert.equal(hasActiveOverlay(), false)
})

test('standard dialog CSS uses semantic layer variables and no inline trusted/raise styling', async () => {
  const globalCss = await readFile('src/styles/global.css', 'utf8')
  const collectionsCss = await readFile('src/styles/collections.css', 'utf8')
  const standardLayer = Number(/--layer-standard-dialog:\s*(\d+)/.exec(globalCss)?.[1])
  const collectionLayer = Number(/--layer-collection-dialog:\s*(\d+)/.exec(globalCss)?.[1])
  const trustedLayer = Number(/--layer-trusted-dialog:\s*(\d+)/.exec(globalCss)?.[1])
  assert.ok(collectionLayer < standardLayer && standardLayer < trustedLayer)
  assert.match(collectionsCss, /\.standard-dialog-layer\{z-index:var\(--layer-standard-dialog/)
  const source = await readFile('src/features/plugins/StandardDialog.tsx', 'utf8')
  assert.doesNotMatch(source, /trusted\s*[:=]\s*true/)
  assert.doesNotMatch(source, /raise\s*[:=]\s*true/)
  assert.match(source, /raise:\s*false/)
})

test('large-screen provider renders standard dialogs through LargeDialog with sheet degradation, ARIA, footer and focus', () => {
  setCompactLayout(false)
  const container = document.getElementById('root')!
  const page = makePage({initial: changesFor([triggerRoot()])})
  const view = renderView(page.page, {large: true, container})
  const trigger = view.getByRole('button', {name: '打开设置'})
  trigger.focus()
  act(() => page.apply(addDialogChanges(dialogSpec({dialogProps: {presentation: 'sheet', scroll: 'body', description: '车机上的说明'}}))))

  const dialog = view.getByRole('dialog', {name: '账户设置'})
  assert.ok(dialog.classList.contains('large-dialog'))
  assert.equal(dialog.classList.contains('collection-dialog'), false)
  assert.equal(dialog.getAttribute('aria-label'), null)
  assert.equal(view.getByText('账户设置').id, dialog.getAttribute('aria-labelledby'))
  assert.equal(view.getByText('车机上的说明').id, dialog.getAttribute('aria-describedby'))
  assert.equal(dialog.getAttribute('data-scroll'), 'body')
  const region = view.getByRole('region', {name: '账户设置内容'})
  assert.ok(region.classList.contains('dialog-scroll-body'))
  const footer = dialog.querySelector('[data-standard-dialog-footer]')
  assert.ok(footer.classList.contains('dialog-scroll-footer'))
  assert.equal(footer.contains(view.getByRole('button', {name: '保存'})), true)
  same(document.activeElement, view.getByLabelText('显示名称'))
  const buttons = Array.from((dialog as HTMLElement).querySelectorAll<HTMLElement>('button'))
  assert.ok(buttons.some(button => button.getAttribute('data-focus') === 'standard-' + CONFIRM))
  assert.ok(dialog.querySelector('[data-focus="standard-' + INPUT + '"]'))

  page.setEventImpl(({node, event}, {apply}) => {
    if (node === DIALOG && event === 'dismiss') apply([remove(DIALOG)])
    return Promise.resolve()
  })
  fireEvent.click(view.getByRole('button', {name: '关闭账户设置'}))
  assert.ok(view.queryByRole('dialog') === null)
  same(document.activeElement, trigger)
  assert.equal(hasActiveOverlay(), false)
  view.unmount()
})

test('large-screen standard dialog supports panel scrolling, dismissible=false and back blocking', () => {
  setCompactLayout(false)
  const page = makePage({dialog: {dialogProps: {presentation: 'auto', dismissible: false, scroll: 'panel'}}})
  const view = renderView(page.page, {large: true})
  const dialog = view.getByRole('dialog', {name: '账户设置'})
  assert.ok(dialog.classList.contains('large-dialog'))
  assert.equal(dialog.getAttribute('data-scroll'), 'panel')
  assert.ok(view.queryByRole('region', {name: '账户设置内容'}) === null)
  assert.ok(dialog.querySelector('[data-standard-dialog-content]'))
  assert.ok(dialog.querySelector('[data-standard-dialog-footer]'))
  assert.ok(view.queryByRole('button', {name: '关闭账户设置'}) === null)
  assert.equal(dispatchBack(), true)
  fireEvent.click(dialog.closest('.large-scrim')!)
  assert.equal(page.calls.length, 0)
  assert.ok(view.getByRole('dialog', {name: '账户设置'}))
  view.unmount()
})
