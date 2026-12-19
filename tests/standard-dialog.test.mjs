import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {JSDOM} from 'jsdom'

const require = createRequire(import.meta.url)
const {window} = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'https://tauri.localhost/',
  pretendToBeVisual: true
})
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'PointerEvent', 'MutationObserver', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  if (window[name] === undefined) continue
  Object.defineProperty(globalThis, name, {value: window[name], configurable: true})
}
Object.defineProperty(globalThis, 'getComputedStyle', {value: window.getComputedStyle.bind(window), configurable: true})
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.HTMLElement.prototype.getClientRects = () => [{}]
window.HTMLElement.prototype.setPointerCapture ??= () => {}
window.HTMLElement.prototype.releasePointerCapture ??= () => {}

let compactLayout = true
const mediaListeners = new Set()
function mediaMatches(query) {
  return query.includes('max-width: 960px') ? compactLayout : false
}
window.matchMedia = query => ({
  media: query,
  get matches() {
    return mediaMatches(query)
  },
  addEventListener(type, listener) {
    if (type === 'change') mediaListeners.add(listener)
  },
  removeEventListener(type, listener) {
    if (type === 'change') mediaListeners.delete(listener)
  },
  addListener(listener) {
    mediaListeners.add(listener)
  },
  removeListener(listener) {
    mediaListeners.delete(listener)
  }
})
function setCompactLayout(value) {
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
const stubPlugin = {
  name: 'standard-dialog-test-stubs',
  setup(builder) {
    builder.onResolve({filter: /ActionMenu|ListBackToTop|ListSkeleton|Artwork|ContentList|icons/}, args => ({path: args.path, namespace: 'stub'}))
    builder.onResolve({filter: /\.module\.css$/}, args => ({path: args.path, namespace: 'css-stub'}))
    builder.onLoad({filter: /.*/, namespace: 'stub'}, args => {
      const iconStub = args.path.includes('icons') ? stubs.get('./icons') : 'export {}'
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
const compiled = {exports: {}}
new Function('module', 'exports', 'require', output.text)(compiled, compiled.exports, require)
const {StandardView, StandardTree, SharedDialogProvider, renderLargeSharedDialog, installOverlayBack, dispatchBack, hasActiveOverlay, isTopOverlay, registerOverlay} = compiled.exports
installOverlayBack()

const {createElement} = require('react')
const {act, cleanup, fireEvent, render} = require('@testing-library/react')

function same(actual, expected, message = 'DOM elements should match') {
  assert.ok(actual === expected, message + ': got ' + (actual?.outerHTML ?? actual) + ' expected ' + (expected?.outerHTML ?? expected))
}

test.afterEach(() => {
  cleanup()
  compactLayout = true
})
test.after(() => window.close())

const create = (node, value) => ({kind: 'create', node, value})
const insert = (node, parent, index) => ({kind: 'insert', node, parent, index})
const remove = node => ({kind: 'remove', node})
const listen = (node, action, event) => ({kind: 'listen', node, action, event})

function desc(id, component, props = {}, children = []) {
  return {id, component, props, children}
}
function changesFor(roots) {
  const changes = []
  const visit = (item, parent, index) => {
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

function triggerRoot() {
  return desc(1, 'Stack', {direction: 'column'}, [desc(TRIGGER, 'Button', {label: '打开设置'})])
}
function dialogSpec(options = {}) {
  const dialogProps = {
    title: '账户设置',
    description: '修改后立即生效',
    ...options.dialogProps
  }
  for (const key of Object.keys(dialogProps)) if (dialogProps[key] === undefined) delete dialogProps[key]
  const content = options.content ?? [desc(INPUT, 'Input', {label: '显示名称', value: '', draftOwner: 'plugin', ...options.inputProps})]
  const children = [desc(11, 'Stack', {direction: 'column'}, content)]
  if (options.footer !== null) {
    children.push(options.footer ?? desc(FOOTER, 'DialogFooter', {}, [desc(15, 'Stack', {direction: 'row'}, [desc(CANCEL, 'Button', {label: '取消'}), desc(CONFIRM, 'Button', {label: '保存'})])]))
  }
  return desc(DIALOG, 'Dialog', dialogProps, children)
}

function makePage(options = {}) {
  const pageId = options.pageId ?? 'dialog-page'
  const tree = new StandardTree(pageId, () => true)
  let sequence = 0
  let revision = '0'
  const calls = []
  const exitCalls = []
  let visible = options.visible ?? true
  let exited = options.exited ?? false
  const status = {
    loading: false,
    error: false,
    route: 0,
    get exited() {
      return exited
    }
  }
  let eventImpl = options.eventImpl
  function receive(changes, full) {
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
  function open(changes) {
    receive(changes, true)
  }
  function apply(changes) {
    receive(changes, false)
  }
  const dialogRoot = dialogSpec(options.dialog ?? {})
  const initial = options.initial ?? [...changesFor([triggerRoot(), dialogRoot]), listen(DIALOG, 'dismiss', 'dismiss')]
  open(initial)

  const page = {
    id: pageId,
    owner: {manifest: {id: 'test.ui', contributes: {icons: []}}, iconDocuments: {}},
    declaration: {id: 'dialog-view', title: '对话框测试', renderer: 'standard', registration: 'view'},
    memory: {input: new Map()},
    inputKey: (node, label) => JSON.stringify([label, node]),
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
    event(node, event, value) {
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
    setVisible: value => (visible = value),
    setEventImpl: impl => (eventImpl = impl)
  }
}

function renderView(page, options = {}) {
  const element = options.large ? createElement(SharedDialogProvider, {renderer: renderLargeSharedDialog}, createElement(StandardView, {page, active: options.active ?? true})) : createElement(StandardView, {page, active: options.active ?? true})
  return render(element, options.container ? {container: options.container, baseElement: document.body} : undefined)
}

function addDialogChanges(spec = dialogSpec(), listenDismiss = true) {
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
  const layer = dialog.closest('.dialog-backdrop')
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
  const sheetLayer = sheet.closest('.dialog-backdrop')
  assert.equal(sheetLayer.getAttribute('data-ui-layer'), 'sheet')
  assert.ok(sheet.classList.contains('collection-dialog-mobile-sheet'))
  assert.equal(mobileView.queryByRole('button', {name: '关闭'}), null)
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
  const layer = dialog.closest('.dialog-backdrop')
  assert.equal(layer.getAttribute('data-ui-layer'), 'dialog')
  assert.ok(layer.classList.contains('standard-dialog-force-dialog'))
  assert.equal(dialog.classList.contains('collection-dialog-mobile-sheet'), false)
  assert.equal(compactView.queryByRole('button', {name: '关闭'}), null)
  assert.equal(compactView.queryByRole('button', {name: '收起账户设置'}), null)
  compactView.unmount()

  setCompactLayout(false)
  const wide = makePage({dialog: {dialogProps: {presentation: 'sheet'}}})
  const wideView = renderView(wide.page)
  const sheet = wideView.getByRole('dialog', {name: '账户设置'})
  assert.equal(sheet.closest('.dialog-backdrop').getAttribute('data-ui-layer'), 'sheet')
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
  const items = Array.from(dialog.querySelectorAll('button:not(:disabled),input:not(:disabled)')).filter(el => el.tabIndex >= 0)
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
  assert.equal(view.queryByRole('dialog'), null)
  same(document.activeElement, trigger)
  assert.equal(hasActiveOverlay(), false)
})

test('close button, backdrop, back dispatch and sheet handle share one in-flight dismiss event until it settles', async () => {
  setCompactLayout(false)
  let release
  const page = makePage()
  let pending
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
  const layer = dialog.closest('.dialog-backdrop')
  assert.equal(view.queryByRole('button', {name: '关闭'}), null)
  assert.equal(dispatchBack(), true)
  fireEvent.mouseDown(layer)
  assert.equal(page.calls.length, 0)
  assert.ok(view.getByRole('dialog', {name: '账户设置'}))
  view.unmount()

  setCompactLayout(true)
  const sheetPage = makePage({dialog: {dialogProps: {dismissible: false}}})
  const sheetView = renderView(sheetPage.page)
  const sheet = sheetView.getByRole('dialog', {name: '账户设置'})
  assert.equal(sheetView.queryByRole('button', {name: '收起账户设置'}), null)
  assert.equal(dispatchBack(), true)
  fireEvent.mouseDown(sheet.closest('.dialog-backdrop'))
  assert.equal(sheetPage.calls.length, 0)
  sheetView.unmount()
})

function pureTextDialogSpec(dismissible) {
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
  assert.equal(view.queryByRole('button', {name: '关闭'}), null)
  assert.equal(hasActiveOverlay(), true)
  assert.ok(document.querySelector('[inert]'))

  fireEvent.click(exitButton)
  assert.equal(view.queryByRole('dialog'), null)
  assert.equal(page.calls.length, 0)
  assert.deepEqual(page.exitCalls, [true])
  assert.equal(hasActiveOverlay(), false)
  assert.equal(document.querySelector('[inert]'), null)
  same(document.activeElement, trigger)

  act(() => page.apply([remove(DIALOG)]))
  act(() => page.apply(addDialogChanges(pureTextDialogSpec(false))))
  assert.equal(view.queryByRole('dialog'), null, 'late node updates must not reopen an exited page')
  view.unmount()

  const largePage = makePage({initial: changesFor([triggerRoot()])})
  const largeView = renderView(largePage.page, {large: true})
  const largeTrigger = largeView.getByRole('button', {name: '打开设置'})
  largeTrigger.focus()
  act(() => largePage.apply(addDialogChanges(pureTextDialogSpec(false))))
  const largeDialog = largeView.getByRole('dialog', {name: '账户设置'})
  const largeExit = largeView.getByRole('button', {name: '退出页面'})
  assert.equal(largeDialog.contains(largeExit), true)
  assert.equal(largeView.queryByRole('button', {name: '关闭账户设置'}), null)
  assert.equal(document.getElementById('root').hasAttribute('inert'), true)

  fireEvent.click(largeExit)
  assert.equal(largeView.queryByRole('dialog'), null)
  assert.equal(largePage.calls.length, 0)
  assert.deepEqual(largePage.exitCalls, [true])
  assert.equal(hasActiveOverlay(), false)
  assert.equal(document.getElementById('root').hasAttribute('inert'), false)
  same(document.activeElement, largeTrigger)

  act(() => largePage.apply([remove(DIALOG)]))
  act(() => largePage.apply(addDialogChanges(pureTextDialogSpec(false))))
  assert.equal(largeView.queryByRole('dialog'), null, 'large screens share the exited-page lock')
  largeView.unmount()
})

test('host exit works while the plugin dismiss callback is pending and ignores its late result', async () => {
  setCompactLayout(false)
  let resolveDismiss
  const page = makePage({initial: changesFor([triggerRoot()])})
  const view = renderView(page.page)
  const trigger = view.getByRole('button', {name: '打开设置'})
  trigger.focus()
  act(() => page.apply(addDialogChanges()))

  page.setEventImpl(({node, event}, {apply}) => {
    if (node !== DIALOG || event !== 'dismiss') return Promise.resolve()
    return new Promise(resolve => {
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
  assert.equal(view.queryByRole('dialog'), null)
  assert.equal(page.calls.length, 1, 'host exit must not dispatch another plugin event')
  assert.deepEqual(page.exitCalls, [true])
  assert.equal(hasActiveOverlay(), false)
  assert.equal(document.querySelector('[inert]'), null)
  same(document.activeElement, trigger)

  await act(async () => {
    resolveDismiss()
    await Promise.resolve()
  })
  assert.equal(view.queryByRole('dialog'), null, 'late dismiss callbacks must not reopen or retain the exited dialog')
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
  assert.equal(view.queryByRole('dialog'), null)
  assert.ok(document.activeElement !== document.body, 'focus should not stay on previous target')
  assert.ok(document.activeElement?.closest('.stage-scroll'))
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
  const layer = dialog.closest('.dialog-backdrop')
  assert.equal(hasActiveOverlay(), true)
  same(document.activeElement, view.getByLabelText('显示名称'))

  const other = document.createElement('div')
  other.tabIndex = -1
  document.body.appendChild(other)
  page.setVisible(false)
  act(() => view.rerender(createElement(StandardView, {page: page.page, active: true})))
  assert.equal(view.queryByRole('dialog'), null)
  assert.equal(hasActiveOverlay(), false)
  assert.equal(layer.isConnected, false)
  assert.ok(document.activeElement !== trigger)
  assert.equal(document.activeElement?.closest('[data-standard-page]'), null)
  other.focus()

  page.setVisible(true)
  act(() => view.rerender(createElement(StandardView, {page: page.page, active: true})))
  assert.ok(view.getByRole('dialog', {name: '账户设置'}))
  same(document.activeElement, view.getByLabelText('显示名称'))
  assert.equal(hasActiveOverlay(), true)

  other.focus()
  act(() => view.rerender(createElement(StandardView, {page: page.page, active: false})))
  assert.equal(view.queryByRole('dialog'), null)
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
  const layer = document.querySelector('.standard-dialog-layer')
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
  const container = document.getElementById('root')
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
  const buttons = Array.from(dialog.querySelectorAll('button'))
  assert.ok(buttons.some(button => button.getAttribute('data-focus') === 'standard-' + CONFIRM))
  assert.ok(dialog.querySelector('[data-focus="standard-' + INPUT + '"]'))

  page.setEventImpl(({node, event}, {apply}) => {
    if (node === DIALOG && event === 'dismiss') apply([remove(DIALOG)])
    return Promise.resolve()
  })
  fireEvent.click(view.getByRole('button', {name: '关闭账户设置'}))
  assert.equal(view.queryByRole('dialog'), null)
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
  assert.equal(view.queryByRole('region', {name: '账户设置内容'}), null)
  assert.ok(dialog.querySelector('[data-standard-dialog-content]'))
  assert.ok(dialog.querySelector('[data-standard-dialog-footer]'))
  assert.equal(view.queryByRole('button', {name: '关闭账户设置'}), null)
  assert.equal(dispatchBack(), true)
  fireEvent.click(dialog.closest('.large-scrim'))
  assert.equal(page.calls.length, 0)
  assert.ok(view.getByRole('dialog', {name: '账户设置'}))
  view.unmount()
})
