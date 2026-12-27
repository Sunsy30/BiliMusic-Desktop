import assert from 'node:assert/strict'
import {test} from 'node:test'
import {componentHooks, loadComponent} from './helpers/component-fixture.mjs'

const hooks = componentHooks()
const {useLocateCurrentRow} = await loadComponent('src/shared/useLocateCurrentRow.ts', {react: hooks.react})
const {useListRows} = await loadComponent('src/shared/useListRows.ts', {
  react: hooks.react,
  '../services/accountScope': {accountEpoch: () => 1}
})
const {LocateCurrentButton} = await loadComponent('src/shared/LocateCurrentButton.tsx', {'./icons': {LocateFixed: 'svg'}})

test('manual location centers and highlights the same row after scrolling away again', t => {
  const frames = new Map()
  let frame = 0
  const globals = {
    CSS: {escape: value => value},
    window: {matchMedia: () => ({matches: false})},
    requestAnimationFrame: callback => {
      frames.set(++frame, callback)
      return frame
    },
    cancelAnimationFrame: id => frames.delete(id)
  }
  for (const [name, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, {configurable: true, value})
    t.after(() => (descriptor ? Object.defineProperty(globalThis, name, descriptor) : delete globalThis[name]))
  }
  const flush = () => {
    for (const [id, callback] of frames) {
      frames.delete(id)
      callback()
    }
  }
  const scroller = {
    clientHeight: 200,
    scrollTop: 0,
    getBoundingClientRect: () => ({top: 0, bottom: 200}),
    querySelector: () => null,
    scrollTo: t.mock.fn(({top}) => {
      scroller.scrollTop = top
    })
  }
  const row = {
    closest: selector => (selector.startsWith('.queue-list') ? scroller : null),
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({top: 530 - scroller.scrollTop, bottom: 570 - scroller.scrollTop}),
    offsetHeight: 40,
    offsetWidth: 200,
    classList: {remove() {}, add: t.mock.fn()}
  }
  const root = {current: {querySelector: selector => (selector === '[data-current-row="track-75"]' || selector === '[data-locate-group="BV42"] [data-current-row]' ? row : null)}}
  const locate = hooks.render(() => useLocateCurrentRow(root, true, 'track-75'))
  hooks.commit()
  flush()
  assert.equal(scroller.scrollTop, 450)
  for (const away of [200, 0]) {
    scroller.scrollTop = away
    locate()
    flush()
    assert.equal(scroller.scrollTop, 450)
  }
  assert.deepEqual(
    scroller.scrollTo.mock.calls.map(call => call.arguments[0]),
    Array(2).fill({top: 450, behavior: 'smooth'})
  )
  assert.equal(row.classList.add.mock.callCount(), 2)
  scroller.scrollTop = 0
  locate('BV42')
  flush()
  assert.equal(scroller.scrollTop, 450)
  assert.equal(row.classList.add.mock.callCount(), 3)
  hooks.unmount()
})

test('batch rendering includes the playing row even beyond the first page', () => {
  const rows = Array.from({length: 150}, (_, index) => index)
  assert.equal(hooks.render(() => useListRows(rows, 'fixture', {manualFallback: true})).rows.length, 24)
  const {rows: mounted, more} = hooks.render(() => useListRows(rows, 'fixture', {manualFallback: true, through: 100}))
  assert.equal(mounted.at(-1), 100)
  assert.equal(more, true)
  hooks.commit()
  hooks.unmount()
})

test('the locate control is present only for a row in the visible list', t => {
  const onLocate = t.mock.fn()
  assert.equal(LocateCurrentButton({playingIndex: -1, onLocate}), null)
  const button = LocateCurrentButton({playingIndex: 0, onLocate})
  assert.equal(button.props['aria-label'], '定位当前播放')
  assert.equal(button.props.className, 'collection-icon locate-current-button')
  assert.equal(LocateCurrentButton({playingIndex: 0, onLocate, className: 'inline-action'}).props.className, 'collection-icon locate-current-button inline-action')
  button.props.onClick({type: 'click'})
  button.props.onClick({type: 'click'})
  assert.deepEqual(
    onLocate.mock.calls.map(call => call.arguments),
    [[], []]
  )
})
