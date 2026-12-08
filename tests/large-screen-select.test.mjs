import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'
import {createElement as h} from 'react'
import {act, fireEvent, render} from '@testing-library/react'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const {outputFiles} = await build({
  stdin: {
    contents: "export {Select} from './src/shared/Select'; export {installDirectionalFocus} from './src/large-screen/focus'; export {installOverlayBack, dispatchBack} from './src/shared/overlayStack'",
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  packages: 'external',
  loader: {'.css': 'empty'}
})
const module = {exports: {}}
new Function('require', 'module', 'exports', outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
const {Select, installDirectionalFocus, installOverlayBack, dispatchBack} = module.exports

const options = [
  {value: 'first', label: 'First'},
  {value: 'disabled', label: 'Disabled', disabled: true},
  {value: 'last', label: 'Last'}
]

function fixture(run, layout = 'large', value = 'first') {
  const dom = installDom()
  document.documentElement.dataset.layout = layout
  installOverlayBack()
  const uninstall = installDirectionalFocus()
  const changes = []
  const view = render(h('div', {className: 'large-shell'}, h('button', null, 'Above'), h(Select, {label: 'Sort', value, options, onChange: next => changes.push(next)}), h('button', null, 'Below')))
  const trigger = view.getByRole('combobox')
  const above = view.getByRole('button', {name: 'Above'})
  const below = view.getByRole('button', {name: 'Below'})
  // jsdom has no layout. Supply visible, vertically aligned rows to the focus engine.
  for (const [index, element] of [above, trigger, below].entries()) {
    const rect = new window.DOMRect(20, 20 + 60 * index, 180, 44)
    element.getBoundingClientRect = () => rect
    element.getClientRects = () => [rect]
  }
  const press = key => fireEvent.keyDown(document.activeElement, {key})
  const assertClosed = () => {
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    assert.equal(view.queryByRole('listbox'), null)
  }
  const assertActive = name => {
    assert.equal(trigger.getAttribute('aria-expanded'), 'true')
    assert.equal(trigger.getAttribute('aria-activedescendant'), view.getByRole('option', {name}).id)
    assert.equal(document.activeElement, trigger)
  }
  try {
    run({trigger, above, below, press, assertClosed, assertActive, changes})
  } finally {
    view.unmount()
    uninstall()
    removeDom(dom)
  }
}

test('closed large-screen select lets both vertical arrows move focus across rows', () => {
  fixture(({trigger, above, below, press, assertClosed}) => {
    for (const [key, destination] of [
      ['ArrowDown', below],
      ['ArrowUp', above]
    ]) {
      trigger.focus()
      press(key)
      assertClosed()
      assert.equal(document.activeElement, destination)
    }
  })
})

for (const confirm of ['Enter', ' ']) {
  test(`large-screen select opens via button activation and confirms with ${JSON.stringify(confirm)}`, () => {
    fixture(({trigger, press, assertActive, assertClosed, changes}) => {
      trigger.focus()
      assert.equal(press(confirm), true)
      assertClosed()
      // jsdom does not synthesize a native button click from keyboard activation.
      fireEvent.click(trigger)
      assertActive('First')
      assert.equal(press('ArrowDown'), false)
      assertActive('Last')
      assert.equal(press('ArrowUp'), false)
      assertActive('First')
      press('ArrowDown')
      assert.equal(press(confirm), false)
      assertClosed()
      assert.deepEqual(changes, ['last'])
      assert.equal(document.activeElement, trigger)
    })
  })
}

for (const key of ['ArrowLeft', 'ArrowRight', 'Escape']) {
  test(`large-screen select dismisses on ${key} and keeps trigger focus`, () => {
    fixture(({trigger, above, press, assertActive, assertClosed, changes}) => {
      above.focus()
      fireEvent.click(trigger)
      assertActive('First')
      assert.equal(press(key), false)
      assertClosed()
      assert.equal(document.activeElement, trigger)
      assert.deepEqual(changes, [])
    })
  })
}

for (const focusMoved of [false, true]) {
  test(`overlay back dismisses the large-screen select and ${focusMoved ? 'restores' : 'keeps'} trigger focus`, () => {
    fixture(({trigger, below, assertActive, assertClosed, changes}) => {
      fireEvent.click(trigger)
      assertActive('First')
      act(() => {
        if (focusMoved) {
          // Deliver back before React commits the close scheduled by blur.
          below.focus()
          assert.equal(document.activeElement, below)
        }
        assert.equal(dispatchBack(), true)
      })
      assertClosed()
      assert.equal(document.activeElement, trigger)
      assert.deepEqual(changes, [])
      assert.equal(dispatchBack(), false)
    })
  })
}

test('non-large layout still opens a closed select with either vertical arrow', () => {
  fixture(
    ({trigger, press, assertActive, assertClosed}) => {
      trigger.focus()
      assert.equal(press('ArrowDown'), false)
      assertActive('First')
      press('Escape')
      assertClosed()
      assert.equal(press('ArrowUp'), false)
      assertActive('Last')
    },
    'desktop',
    'missing'
  )
})
