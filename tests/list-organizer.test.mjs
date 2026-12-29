import assert from 'node:assert/strict'
import test from 'node:test'
import {build} from 'esbuild'

const bundle = await build({
  stdin: {
    contents: "export * from './src/shared/useOrganizer';export * from './src/shared/listDrag';export * from './src/shared/organizerOrder';export * from './src/services/accountScope'",
    resolveDir: process.cwd()
  },
  bundle: true,
  format: 'cjs',
  jsx: 'automatic',
  write: false,
  loader: {'.css': 'empty'},
  external: ['react', 'react/jsx-runtime', './icons', '../services/listPreferences', '../services/desktopApi']
})
const item = (id, group) => ({id, name: id, group})
const box = (left, top, width, height) => ({left, top, right: left + width, bottom: top + height, width, height})
const ids = items => items.map(row => row.id)

function createFixture(t, count = 400, grid = false) {
  const frames = new Map()
  const timeline = []
  let now = 0,
    nextFrame = 0
  let hitOverride
  class Element extends EventTarget {
    constructor(bounds, parentElement, id) {
      super()
      this.bounds = bounds
      this.parentElement = parentElement
      this.children = []
      this.attributes = new Map()
      this.dataset = {orderRow: id}
      this.isConnected = true
      this.style = {
        setProperty: (name, value) => {
          timeline.push('write')
          this.attributes.set(name, value)
        },
        removeProperty: name => this.attributes.delete(name)
      }
      parentElement?.children.push(this)
    }
    get previousElementSibling() {
      return this.parentElement.children[this.parentElement.children.indexOf(this) - 1]
    }
    get nextElementSibling() {
      return this.parentElement.children[this.parentElement.children.indexOf(this) + 1]
    }
    get firstElementChild() {
      return this.children[0]
    }
    get lastElementChild() {
      return this.children.at(-1)
    }
    getBoundingClientRect() {
      timeline.push('read')
      return this.bounds(this)
    }
    contains(child) {
      return child === this || (child && this.contains(child.parentElement))
    }
    closest(selector) {
      if (selector === '[data-order-row]' && this.dataset.orderRow) return this
      if (selector === '[data-order-list]' && this === list) return this
      if (selector === '[hidden],[inert]' && this.hidden) return this
      return this.parentElement?.closest(selector)
    }
    setAttribute(name, value) {
      timeline.push('write')
      this.attributes.set(name, value)
    }
    removeAttribute(name) {
      this.attributes.delete(name)
    }
    setPointerCapture(pointer) {
      this.capture = pointer
    }
    hasPointerCapture(pointer) {
      return this.capture === pointer
    }
    releasePointerCapture() {
      this.capture = undefined
    }
    focus() {
      document.activeElement = this
    }
    scrollIntoView() {
      this.revealed = true
    }
  }
  let scrollTop = 0
  const page = new EventTarget()
  Object.assign(page, {innerWidth: 400, innerHeight: 240})
  const viewport = new Element(() => box(0, 0, 400, 240))
  Object.assign(viewport, {clientLeft: 0, clientTop: 0, clientWidth: 400, clientHeight: 240, scrollHeight: count * 40, overflow: 'auto'})
  Object.defineProperty(viewport, 'scrollTop', {
    get() {
      timeline.push('read')
      return scrollTop
    },
    set(value) {
      timeline.push('write')
      scrollTop = value
    }
  })
  const list = new Element(() => box(0, -scrollTop, 400, count * 40), viewport)
  const rows = Array.from({length: count}, (_, index) => {
    const left = grid ? (index % 2) * 200 : 0
    const top = (grid ? Math.floor(index / 2) : index) * 40
    const width = grid ? 180 : 400
    return new Element(
      row => {
        const x = parseFloat(row.attributes.get('--order-drag-x') ?? '0')
        const y = parseFloat(row.attributes.get('--order-drag-y') ?? row.attributes.get('--queue-drag-y') ?? '0')
        return box(left + x, top - scrollTop + y, width, 36)
      },
      list,
      String(index)
    )
  })
  const document = {
    scrollingElement: viewport,
    documentElement: viewport,
    elementFromPoint(x, y) {
      timeline.push('read')
      if (hitOverride) return hitOverride(x, y)
      const index = Math.floor((y + scrollTop) / 40) * (grid ? 2 : 1) + (grid && x >= 200 ? 1 : 0)
      const row = rows[index]
      if (!row || row.attributes.has('data-order-dragging') || row.attributes.has('data-queue-dragging')) return list
      const hit = row.bounds(row)
      return x >= hit.left && x < hit.right && y >= hit.top && y < hit.bottom ? row : list
    }
  }
  const mocks = {
    window: page,
    document,
    HTMLElement: Element,
    getComputedStyle: element => ({overflowY: element.overflow ?? 'visible', direction: 'ltr'}),
    requestAnimationFrame: callback => {
      frames.set(++nextFrame, callback)
      return nextFrame
    },
    cancelAnimationFrame: id => frames.delete(id)
  }
  for (const [name, value] of Object.entries(mocks)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, {value, configurable: true, writable: true})
    t.after(() => (original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]))
  }
  return {
    page,
    document,
    rows,
    viewport,
    list,
    timeline,
    frames,
    hit(override) {
      hitOverride = override
    },
    tick() {
      const callbacks = [...frames.values()]
      frames.clear()
      now += 1000 / 60
      callbacks.forEach(callback => callback(now))
    }
  }
}

function loadOrganizer() {
  let cursor = 0
  let updates = 0
  const state = []
  const react = {
    useState(initial) {
      const index = cursor++
      if (!(index in state)) state[index] = initial
      return [
        state[index],
        value => {
          if (!Object.is(value, state[index])) updates++
          state[index] = value
        }
      ]
    },
    useRef(initial) {
      const index = cursor++
      state[index] ??= {current: initial}
      return state[index]
    },
    useMemo(buildValue) {
      return buildValue()
    },
    useEffect(effect) {
      const index = cursor++
      if (!(index in state)) {
        state[index] = effect()
      }
    },
    useLayoutEffect(effect) {
      layout.push(effect)
    }
  }
  const layout = []
  const require = dep => {
    if (dep === 'react') return react
    if (dep === 'react/jsx-runtime') return {jsx: (type, props) => ({type, props}), jsxs: (type, props) => ({type, props}), Fragment: 'fragment'}
    if (dep === './icons') return {}
    if (dep.endsWith('listPreferences')) return {useListPreferences: () => ({isPending: false}), useSaveListPreferences: () => async () => {}}
    if (dep.endsWith('desktopApi')) return {commandErrorMessage: String}
    throw new Error(dep)
  }
  const module = {exports: {}}
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(module, module.exports, require)
  return {
    ...module.exports,
    render(items, options) {
      cursor = 0
      const result = module.exports.useOrganizer(items, '整理', options)
      for (const effect of layout.splice(0)) effect()
      return result
    },
    updates: () => updates
  }
}

function grip(target, button) {
  return {currentTarget: {closest: selector => (selector === '[data-order-list]' ? target.list : target.rows[0])}, ...button}
}

test('1D before/after, ends of the list and fixed group slots', () => {
  const {moveOrderItem, dropPlacement} = loadOrganizer()
  const rows = [item('a', 'songs'), item('folder', 'folders'), item('b', 'songs'), item('c', 'songs')]
  assert.deepEqual(ids(moveOrderItem(rows, 'c', 'a', 'before')), ['c', 'folder', 'a', 'b'])
  assert.deepEqual(ids(moveOrderItem(rows, 'a', 'c', 'after')), ['b', 'folder', 'c', 'a'])
  assert.strictEqual(moveOrderItem(rows, 'a', 'b', 'before'), rows)
  assert.strictEqual(moveOrderItem(rows, 'a', 'folder', 'after'), rows)
  assert.equal(dropPlacement({x: 399, y: 21}, box(0, 0, 400, 40), false, false).position, 'after')
})

test('wrapped cards use horizontal placement in the same line and vertical placement in a row gap', t => {
  const fixture = createFixture(t, 8, true)
  const {organizerDrop, dropPlacement} = loadOrganizer()
  const [source, firstNeighbor, third] = fixture.rows
  source.setAttribute('data-order-dragging', '')
  const origin = source.bounds(source)
  const at = (x, y, accept = () => true) => organizerDrop(fixture.list, source, {x, y}, origin, true, false, accept)
  assert.deepEqual(at(207, 18), {row: firstNeighbor, id: '1', position: 'before', axis: 'x'})
  assert.deepEqual(at(350, 18), {row: firstNeighbor, id: '1', position: 'after', axis: 'x'})
  assert.deepEqual(at(20, 38), {row: third, id: '2', position: 'before', axis: undefined})
  assert.equal(
    at(350, 18, id => id !== '1'),
    undefined
  )
  assert.equal(at(25, 18), undefined)
  assert.deepEqual(dropPlacement({x: 350, y: 18}, box(200, 0, 180, 36), true, true), {position: 'before', axis: 'rtl'})
})

test('space immediately outside the list accepts its ends but an overlay blocks the drop', t => {
  const fixture = createFixture(t, 12)
  const {organizerDrop} = loadOrganizer()
  const source = fixture.rows[5]
  const at = y => organizerDrop(fixture.list, source, {x: 50, y}, source.bounds(source), false, false, () => true)
  assert.equal(at(-20).position, 'before')
  assert.equal(at(-20).id, '0')
  assert.equal(at(499).position, 'after')
  assert.equal(at(499).id, '11')
  fixture.hit(() => ({contains: () => false}))
  assert.equal(at(499), undefined)
})

test('400 rows batch pointer input into one frame and keep auto-scrolling while the pointer stays still', t => {
  const fixture = createFixture(t)
  const {startListDrag, dragScrollDelta} = loadOrganizer()
  const {list, viewport, rows, frames, timeline} = fixture
  const controller = startListDrag({
    list,
    scroller: viewport,
    row: rows[0],
    pointer: 1,
    start: {x: 100, y: 15},
    kind: 'queue',
    valid: () => true,
    hitTest: ({y}) => ({row: rows[2], position: y > 120 ? 'after' : 'before'}),
    onEnd() {}
  })
  timeline.length = 0
  for (let i = 0; i < 150; i++) controller.move({x: 100, y: 220 + (i % 5)})
  assert.equal(frames.size, 1)
  assert.equal(timeline.length, 0, 'raw pointer events do not query layout or mutate the DOM')
  fixture.tick()
  const write = timeline.indexOf('write')
  assert.ok(write > 0)
  assert.ok(timeline.slice(write).every(operation => operation === 'write'))
  assert.equal(frames.size, 1)
  const scrolled = viewport.scrollTop
  for (let i = 0; i < 10; i++) fixture.tick()
  assert.ok(viewport.scrollTop > scrolled)
  assert.equal(rows[2].attributes.get('data-queue-drop'), 'after')
  assert.ok(dragScrollDelta(239, 0, 240, 16) > dragScrollDelta(215, 0, 240, 16))
  assert.ok(dragScrollDelta(1, 0, 240, 16) < 0)
  controller.move({x: 100, y: 4})
  fixture.tick()
  assert.equal(rows[2].attributes.get('data-queue-drop'), 'before')
  assert.equal(controller.finish({x: 100, y: 4}).position, 'before')
  assert.equal(frames.size, 0)
  assert.equal(list.capture, undefined)
  assert.equal(rows[2].attributes.size, 0)
})

test('organizer commits one draft on pointer-up, saves once, and retains focus for keyboard moves', async t => {
  const fixture = createFixture(t)
  const model = loadOrganizer()
  const items = fixture.rows.map((_, index) => item(String(index)))
  const saves = []
  const options = {saveOrder: async (expected, ordered) => saves.push({expected, ordered})}
  const render = () => model.render(items, options)
  render().controls.props.children.props.onClick()
  let organizer = render()
  const gripHandler = organizer.handle('0').props
  gripHandler.onPointerDown(grip(fixture, {pointerId: 1, isPrimary: true, button: 0, clientX: 200, clientY: 15}))
  assert.equal(render().pinnedKey, '0')
  const initial = model.updates()
  for (let i = 0; i < 125; i++) organizer.listProps.onPointerMove({pointerId: 1, clientX: 200, clientY: 102})
  fixture.tick()
  assert.equal(model.updates(), initial)
  assert.ok(fixture.rows[2].attributes.has('data-order-drop'))
  organizer.listProps.onPointerUp({pointerId: 1, clientX: 200, clientY: 102})
  organizer.listProps.onLostPointerCapture({pointerId: 1})
  assert.equal(model.updates(), initial + 2) // release the pin and commit one draft
  assert.equal(render().pinnedKey, undefined)
  organizer = render()
  assert.deepEqual(ids(organizer.order(items, row => row.id)).slice(0, 4), ['1', '2', '0', '3'])
  const button = {
    closest: () => fixture.list,
    isConnected: true,
    focus: () => {
      fixture.document.activeElement = button
    },
    scrollIntoView() {}
  }
  const key = {currentTarget: button, key: 'ArrowDown', preventDefault() {}, stopPropagation() {}}
  organizer.handle('0').props.onKeyDown(key)
  organizer = render()
  assert.ok(fixture.document.activeElement === button)
  assert.deepEqual(ids(organizer.order(items, row => row.id)).slice(0, 4), ['1', '2', '3', '0'])
  const buttons = organizer.controls.props.children.props.children
  buttons[1].props.onClick()
  await Promise.resolve()
  assert.equal(saves.length, 1)
  assert.equal(saves[0].expected[0], '0')
  assert.deepEqual(saves[0].ordered, ['1', '2', '3', '0', ...ids(items).slice(4)])
  assert.equal(render().editing, false)
})

test('cancel, pointer cancel, and account changes release capture and discard provisional moves', t => {
  const fixture = createFixture(t)
  const model = loadOrganizer()
  const items = fixture.rows.map((_, index) => item(String(index)))
  const options = {saveOrder: () => assert.fail('cancelled drag must never save')}
  const render = () => model.render(items, options)
  for (const stop of ['pointercancel', 'cancel', 'account']) {
    render().controls.props.children.props.onClick()
    const organizer = render()
    organizer.handle('0').props.onPointerDown(grip(fixture, {pointerId: 1, isPrimary: true, button: 0, clientX: 200, clientY: 15}))
    const pointer = {pointerId: 1, clientX: 200, clientY: 225}
    organizer.listProps.onPointerMove(pointer)
    fixture.tick()
    assert.equal(fixture.frames.size, 1)
    if (stop === 'pointercancel') {
      organizer.listProps.onPointerCancel(pointer)
      assert.equal(render().editing, true)
      organizer.controls.props.children.props.children[0].props.onClick()
    } else if (stop === 'account') model.advanceAccountEpoch()
    else organizer.controls.props.children.props.children[0].props.onClick()
    organizer.listProps.onPointerUp(pointer)
    assert.equal(fixture.frames.size, 0)
    assert.equal(fixture.list.capture, undefined)
    assert.strictEqual(
      render().order(items, row => row.id),
      items
    )
  }
})
