import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {componentHooks, loadComponent} from './helpers/component-fixture.mjs'

const hooks = componentHooks()
const {CollectionDialog} = await loadComponent('src/shared/CollectionDialog.tsx', {
  react: hooks.react,
  './trustedSurface': {TrustedSurface: {Provider: 'provider'}},
  'react-dom': {createPortal: node => node},
  './useCompactLayout': {useCompactLayout: () => false},
  './icons': {X: 'svg'}
})

function fixture(t, {canClose, onClose, reduced = false}) {
  t.mock.timers.enable({apis: ['setTimeout']})
  class Element {
    inert = false
    matches() {
      return false
    }
    contains(node) {
      return this === node
    }
  }
  const root = new Element()
  const window = new EventTarget()
  window.matchMedia = () => ({matches: reduced})
  const layer = Object.assign(new Element(), {style: {}, querySelector: () => null})
  const document = new EventTarget()
  document.getElementById = () => root
  document.body = {children: [root, layer]}
  layer.parentElement = document.body
  const globals = {window, document, HTMLElement: Element, getComputedStyle: element => element.style, requestAnimationFrame: callback => setTimeout(callback, 16), cancelAnimationFrame: clearTimeout}
  t.after(() => hooks.unmount())
  for (const [name, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, {configurable: true, value})
    t.after(() => (descriptor ? Object.defineProperty(globalThis, name, descriptor) : delete globalThis[name]))
  }
  const render = (extra = {}) => {
    const tree = hooks.render(() => CollectionDialog({title: '测试', onClose, canClose, ...extra}))
    tree.props.ref.current = layer
    hooks.commit()
    return tree
  }
  const clickClose = tree => tree.props.children.props.children.props.children[1].props.children[1].props.onClick()
  const clickBackdrop = tree => tree.props.onMouseDown({target: layer, currentTarget: layer})
  return {root, layer, window, render, clickClose, clickBackdrop}
}

test('busy dialog rejects dismissal before starting an animation', t => {
  const onClose = t.mock.fn()
  const {render, root, clickClose} = fixture(t, {canClose: () => false, onClose})
  clickClose(render())
  t.mock.timers.tick(200)
  assert.equal(render().props['data-closing'], undefined)
  assert.equal(root.inert, true)
  assert.equal(onClose.mock.callCount(), 0)
})

test('a parent that keeps the dialog mounted leaves a visible, registered dialog', t => {
  const onClose = t.mock.fn()
  const {render, root, clickClose} = fixture(t, {onClose})
  clickClose(render())
  assert.equal(render().props['data-closing'], true)
  t.mock.timers.tick(155)
  assert.equal(onClose.mock.callCount(), 1)
  t.mock.timers.tick(16)
  assert.equal(render().props['data-closing'], undefined)
  assert.equal(Number(render().props.ref.current.style.zIndex), 400)
  assert.equal(root.inert, true)
  hooks.unmount()
  assert.equal(root.inert, false)
})

test('playlist picker passes its pending guard to the collection dialog', () => {
  const source = readFileSync('src/features/library/PlaylistPicker.tsx', 'utf8')
  assert.match(source, /<CollectionDialog[^>]*canClose=\{\(\) => !pending\}/)
})

test('dismissible=false and closeLocked=true block backdrop click, close button, and mid-animation close', t => {
  const onClose = t.mock.fn()
  const {render, clickClose, clickBackdrop} = fixture(t, {onClose})

  // dismissible=false hides close button and blocks backdrop click
  const nonDismissible = render({dismissible: false})
  clickBackdrop(nonDismissible)
  t.mock.timers.tick(200)
  assert.equal(onClose.mock.callCount(), 0)
  assert.equal(render({dismissible: false}).props['data-closing'], undefined)

  // closeLocked=true blocks both close button and backdrop click
  const locked = render({dismissible: true, closeLocked: true})
  clickClose(locked)
  clickBackdrop(locked)
  t.mock.timers.tick(200)
  assert.equal(onClose.mock.callCount(), 0)
  assert.equal(render({dismissible: true, closeLocked: true}).props['data-closing'], undefined)

  // becoming closeLocked=true during the 155ms closing animation aborts close
  const unlocked = render({dismissible: true, closeLocked: false})
  clickClose(unlocked)
  assert.equal(render({dismissible: true, closeLocked: false}).props['data-closing'], true)
  render({dismissible: true, closeLocked: true})
  t.mock.timers.tick(200)
  assert.equal(onClose.mock.callCount(), 0)
  assert.equal(render({dismissible: true, closeLocked: true}).props['data-closing'], undefined)
})
