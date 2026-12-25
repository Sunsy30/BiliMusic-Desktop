import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test from 'node:test'
import {installDom, removeDom} from './helpers/jsdom.mjs'
import {loadComponent} from './helpers/component-fixture.mjs'

const dom = installDom()
const require = createRequire(import.meta.url)
const {createElement} = require('react')
const {act, cleanup, fireEvent, render, waitFor, within} = require('@testing-library/react')

const {StandardView} = await loadComponent('src/features/plugins/StandardView.tsx', {
  react: require('react'),
  './standardPages': {useStandardPages: () => [], isDetailHeader: () => false},
  './ContentList': {ContentList: () => null},
  '../../shared/ActionMenu': {ActionMenu: () => null},
  '../../shared/ListBackToTop': {ListBackToTop: () => createElement('button', {'data-back-to-top': 'true'})},
  '../../shared/ListSkeleton': {ListSkeleton: () => null},
  '../../shared/Artwork': {Artwork: () => null},
  '../../shared/icons': {
    ResourceIcon: ({owner, icon, size}) =>
      createElement('span', {
        'data-resource-icon': `${icon.kind}:${icon.id}`,
        'data-icon-owner': owner?.manifest?.id ?? '',
        'data-icon-size': size === undefined ? '' : String(size)
      })
  },
  '../../shared/useStickyState': {useStickyState: () => true},
  './standard.module.css': new Proxy({}, {get: (_, name) => String(name)})
})

test.afterEach(cleanup)
test.after(() => removeDom(dom))

function makePage(config = {}) {
  const models = config.models ?? {1: {component: 'Input', props: config.props ?? {label: '搜索歌曲', value: ''}}}
  const rows = config.rows ?? {1: {children: [], actions: config.actions ?? {}}}
  const roots = config.roots ?? [1]
  const listeners = new Map()
  const calls = []
  const timeline = []
  let visible = config.visible ?? true
  const notify = key => {
    for (const callback of [...(listeners.get(key) ?? [])]) callback()
  }
  const tree = {
    roots,
    subscribe(key, callback) {
      const group = listeners.get(key) ?? new Set()
      group.add(callback)
      listeners.set(key, group)
      return () => group.delete(callback)
    },
    row: id => rows[id],
    model: id => models[id],
    notify
  }
  const page = {
    id: config.pageId ?? 'page-test',
    owner: config.owner ?? {manifest: {id: 'test.ui', contributes: {icons: [{id: 'mark'}]}}, iconDocuments: {mark: {}}},
    declaration: {id: 'input', title: '输入测试', renderer: 'standard', registration: 'view'},
    memory: config.memory ?? {input: new Map()},
    inputKey: (node, label) => JSON.stringify([label, node]),
    get visible() {
      return visible
    },
    status: () => ({loading: false, error: false, route: 0}),
    event: async (node, event, value) => {
      if (!rows[node]?.actions?.[event]) return
      const entry = {node, event, value}
      calls.push(entry)
      timeline.push(event + ':start')
      if (config.eventImpl) await config.eventImpl(entry)
      timeline.push(event + ':end')
    },
    runtime: {tree}
  }
  const setProps = (patch, id = 1) => {
    models[id] = {...models[id], props: {...models[id].props, ...patch}}
    rows[id] = {...rows[id]}
    notify(id)
  }
  return {page, models, rows, roots, tree, calls, timeline, notify, setProps, setVisible: value => (visible = value)}
}

const inputProps = {label: '搜索歌曲', value: ''}

test('labelPosition above renders a visible label tied to the input', () => {
  const {page} = makePage({props: {...inputProps, labelPosition: 'above'}})
  const view = render(createElement(StandardView, {page}))
  const input = view.getByLabelText('搜索歌曲')
  const label = view.container.querySelector('label')
  assert.ok(label, 'above renders a native label element')
  assert.equal(label.textContent, '搜索歌曲')
  assert.equal(label.htmlFor, input.id)
  assert.equal(input.hasAttribute('aria-label'), false, 'the label element provides the accessible name')
  assert.equal(label.nextElementSibling?.className, 'inputRow')
})

test('the default keeps the label accessible without rendering it', () => {
  const {page} = makePage({props: inputProps})
  const view = render(createElement(StandardView, {page}))
  const input = view.getByLabelText('搜索歌曲')
  assert.ok(view.container.querySelector('label') === null)
  assert.ok(within(view.container).queryByText('搜索歌曲') === null)
  assert.equal(input.getAttribute('aria-label'), '搜索歌曲')
  assert.ok(view.container.querySelector('[data-back-to-top="true"]'))
})

test('legacy submit-only pages keep their half-typed draft across navigation', () => {
  const memory = {input: new Map()}
  const first = makePage({props: {label: '重命名', value: '原名'}, actions: {submit: true}, memory})
  const view = render(createElement(StandardView, {page: first.page}))
  const input = view.getByLabelText('重命名')
  fireEvent.change(input, {target: {value: '半截草稿'}})
  assert.deepEqual(first.calls, [], 'a submit-only plugin receives no input action')
  assert.equal(memory.input.get(first.page.inputKey(1, '重命名')), '半截草稿')
  view.unmount()

  const returned = makePage({props: {label: '重命名', value: '原名'}, actions: {submit: true}, memory})
  const returnedView = render(createElement(StandardView, {page: returned.page}))
  const returnedInput = returnedView.getByLabelText('重命名')
  assert.equal(returnedInput.value, '半截草稿', 'returning to the page restores the legacy draft')
  fireEvent.keyDown(returnedInput, {key: 'Enter'})
  assert.deepEqual(returned.calls, [{node: 1, event: 'submit', value: '半截草稿'}])
})

test('a plugin that owns input state clears the field without restoring a legacy draft', () => {
  const memory = {input: new Map()}
  const {page, setProps} = makePage({props: {label: '重命名', value: '', draftOwner: 'plugin'}, actions: {input: true, clear: true}, memory})
  const view = render(createElement(StandardView, {page}))
  const input = view.getByLabelText('重命名')
  fireEvent.change(input, {target: {value: '临时草稿'}})
  assert.equal(memory.input.size, 0, 'the host does not keep a legacy draft for plugin-managed input')
  act(() => setProps({value: '临时草稿'}))
  assert.equal(input.value, '临时草稿')
  act(() => setProps({value: ''}))
  assert.equal(input.value, '', 'the plugin can actively clear the authoritative value')
  view.unmount()

  const returned = makePage({props: {label: '重命名', value: '', draftOwner: 'plugin'}, actions: {input: true, clear: true}, memory})
  const returnedView = render(createElement(StandardView, {page: returned.page}))
  assert.equal(returnedView.getByLabelText('重命名').value, '')
  assert.equal(memory.input.size, 0)
})

test('controlled value updates sync the DOM while preserving selection and local drafts', () => {
  const {page, setProps, calls} = makePage({props: {label: '搜索歌曲', value: '初始'}, actions: {input: true}})
  const view = render(createElement(StandardView, {page}))
  const input = view.getByLabelText('搜索歌曲')
  assert.equal(input.value, '初始')
  input.focus()
  input.setSelectionRange(1, 2)
  act(() => setProps({value: '外部'}))
  assert.equal(input.value, '外部')
  assert.deepEqual([input.selectionStart, input.selectionEnd], [1, 2])

  fireEvent.change(input, {target: {value: '外部稿'}})
  assert.deepEqual(
    calls.map(call => call.value),
    ['外部稿']
  )
  input.setSelectionRange(1, 1)
  act(() => setProps({value: '外部'}))
  assert.equal(input.value, '外部稿', 'an unchanged plugin value does not overwrite the pending local draft')
  assert.deepEqual([input.selectionStart, input.selectionEnd], [1, 1])

  input.setSelectionRange(2, 2)
  act(() => setProps({value: '外部稿'}))
  assert.equal(input.value, '外部稿')
  assert.deepEqual([input.selectionStart, input.selectionEnd], [2, 2], 'syncing the same value keeps the cursor')
})

test('resetKey keeps the first value as a baseline and forces same-value resets for both key types', () => {
  const baseline = makePage({props: {label: '搜索歌曲', value: '原始'}, actions: {input: true}})
  const baselineView = render(createElement(StandardView, {page: baseline.page}))
  const baselineInput = baselineView.getByLabelText('搜索歌曲')
  fireEvent.change(baselineInput, {target: {value: '草稿'}})
  act(() => baseline.setProps({resetKey: 'r1'}))
  assert.equal(baselineInput.value, '草稿', 'the first resetKey only establishes a baseline')
  baselineView.unmount()

  const {page, setProps, calls} = makePage({props: {label: '搜索歌曲', value: '原始', resetKey: 0}, actions: {input: true}})
  const view = render(createElement(StandardView, {page}))
  const input = view.getByLabelText('搜索歌曲')
  fireEvent.change(input, {target: {value: '草稿'}})
  input.setSelectionRange(1, 2)
  const before = calls.length
  act(() => setProps({resetKey: 1}))
  assert.equal(input.value, '原始')
  assert.deepEqual([input.selectionStart, input.selectionEnd], [1, 2], 'reset restores the cursor inside the authoritative value')
  assert.equal(calls.length, before, 'reset does not emit an input event by itself')

  fireEvent.change(input, {target: {value: '再写'}})
  act(() => setProps({resetKey: '1'}))
  assert.equal(input.value, '原始', 'strict type changes reset even when stringified values match')

  fireEvent.change(input, {target: {value: '字符串'}})
  act(() => setProps({resetKey: '1'}))
  act(() => setProps({resetKey: '2'}))
  assert.equal(input.value, '原始', 'string resetKey increments reset too')
})

test('composition keeps drafts local, defers external changes and emits one net input', () => {
  const {page, setProps, calls} = makePage({props: {label: '搜索歌曲', value: '前'}, actions: {input: true}})
  const view = render(createElement(StandardView, {page}))
  const input = view.getByLabelText('搜索歌曲')
  fireEvent.compositionStart(input)
  fireEvent.change(input, {target: {value: '先'}})
  assert.equal(calls.length, 0, 'composition updates do not emit input')
  act(() => setProps({value: '外部'}))
  assert.equal(input.value, '先', 'external value changes wait until compositionend')
  fireEvent.compositionEnd(input)
  assert.equal(input.value, '外部')
  assert.deepEqual(calls, [{node: 1, event: 'input', value: '外部'}])
  view.unmount()

  const net = makePage({props: {label: '搜索歌曲', value: '前'}, actions: {input: true}})
  const netView = render(createElement(StandardView, {page: net.page}))
  const netInput = netView.getByLabelText('搜索歌曲')
  fireEvent.compositionStart(netInput)
  fireEvent.change(netInput, {target: {value: '先'}})
  fireEvent.change(netInput, {target: {value: '前'}})
  fireEvent.compositionEnd(netInput)
  assert.deepEqual(net.calls, [], 'no net change emits nothing')
  fireEvent.change(netInput, {target: {value: '前'}})
  assert.deepEqual(net.calls, [], 'the trailing native input after compositionend is not duplicated')
  netView.unmount()

  const composed = makePage({props: {label: '搜索歌曲', value: 'a'}, actions: {input: true}})
  const composedView = render(createElement(StandardView, {page: composed.page}))
  const composedInput = composedView.getByLabelText('搜索歌曲')
  fireEvent.compositionStart(composedInput)
  fireEvent.change(composedInput, {target: {value: 'n'}})
  fireEvent.change(composedInput, {target: {value: '你'}})
  assert.equal(composed.calls.length, 0)
  fireEvent.compositionEnd(composedInput)
  assert.deepEqual(composed.calls, [{node: 1, event: 'input', value: '你'}])
  fireEvent.change(composedInput, {target: {value: '你'}})
  assert.equal(composed.calls.length, 1)
})

test('a pending reset during composition applies after compositionend without a net input', () => {
  const {page, setProps, calls} = makePage({props: {label: '搜索歌曲', value: '起点', resetKey: 0}, actions: {input: true}})
  const view = render(createElement(StandardView, {page}))
  const input = view.getByLabelText('搜索歌曲')
  fireEvent.compositionStart(input)
  fireEvent.change(input, {target: {value: '候选'}})
  act(() => setProps({resetKey: 1}))
  assert.equal(input.value, '候选', 'reset waits while composition is active')
  fireEvent.compositionEnd(input)
  assert.equal(input.value, '起点')
  assert.deepEqual(calls, [], 'the authoritative value equals the composition baseline')
})

test('Enter submits only outside composition and respects disabled state', () => {
  const {page, calls} = makePage({props: {label: '搜索歌曲', value: '关键词'}, actions: {input: true, submit: true}})
  const view = render(createElement(StandardView, {page}))
  const input = view.getByLabelText('搜索歌曲')
  fireEvent.keyDown(input, {key: 'Enter'})
  assert.deepEqual(calls, [{node: 1, event: 'submit', value: '关键词'}])
  fireEvent.keyDown(input, {key: 'Enter', keyCode: 229})
  assert.equal(calls.length, 1, 'IME keyCode 229 never submits')
  const composingEnter = new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true})
  Object.defineProperty(composingEnter, 'isComposing', {value: true})
  fireEvent(input, composingEnter)
  assert.equal(calls.length, 1, 'isComposing never submits')
  fireEvent.compositionStart(input)
  fireEvent.keyDown(input, {key: 'Enter'})
  assert.equal(calls.length, 1, 'active composition never submits')
  fireEvent.compositionEnd(input)
  view.unmount()

  const disabled = makePage({props: {label: '搜索歌曲', value: '关键词', disabled: true}, actions: {submit: true}})
  const disabledView = render(createElement(StandardView, {page: disabled.page}))
  const disabledInput = disabledView.getByLabelText('搜索歌曲')
  assert.equal(disabledInput.disabled, true)
  fireEvent.keyDown(disabledInput, {key: 'Enter'})
  assert.deepEqual(disabled.calls, [])
})

test('native input attributes map from props and reject over-limit values', () => {
  const {page} = makePage({
    props: {label: '搜索歌曲', value: '', maxLength: 64, inputMode: 'search', enterKeyHint: 'go', autoComplete: 'off', placeholder: '输入歌名'}
  })
  const view = render(createElement(StandardView, {page}))
  const input = view.getByLabelText('搜索歌曲')
  assert.equal(input.getAttribute('maxlength'), '64')
  assert.equal(input.getAttribute('inputmode'), 'search')
  assert.equal(input.getAttribute('enterkeyhint'), 'go')
  assert.equal(input.getAttribute('autocomplete'), 'off')
  assert.equal(input.getAttribute('placeholder'), '输入歌名')
  assert.equal(input.getAttribute('data-material-role'), 'control')
  assert.equal(input.getAttribute('data-focus'), 'standard-1')
  view.unmount()

  const unlimited = makePage({props: {label: '搜索歌曲', value: '', maxLength: 0}, actions: {input: true}})
  const unlimitedView = render(createElement(StandardView, {page: unlimited.page}))
  const unlimitedInput = unlimitedView.getByLabelText('搜索歌曲')
  assert.equal(unlimitedInput.hasAttribute('maxlength'), false, 'maxLength 0 omits the native attribute')
  fireEvent.change(unlimitedInput, {target: {value: '12345'}})
  assert.deepEqual(unlimited.calls, [{node: 1, event: 'input', value: '12345'}])
  unlimitedView.unmount()

  const limited = makePage({props: {label: '搜索歌曲', value: 'ab', maxLength: 4}, actions: {input: true}})
  const limitedView = render(createElement(StandardView, {page: limited.page}))
  const limitedInput = limitedView.getByLabelText('搜索歌曲')
  fireEvent.change(limitedInput, {target: {value: 'abcde'}})
  assert.equal(limitedInput.value, 'ab', 'an over-limit change reverts instead of emitting an invalid payload')
  assert.deepEqual(limited.calls, [])
  fireEvent.change(limitedInput, {target: {value: 'abcd'}})
  assert.equal(limitedInput.value, 'abcd')
  assert.deepEqual(limited.calls, [{node: 1, event: 'input', value: 'abcd'}])
  limitedView.unmount()

  const capped = makePage({props: {label: '搜索歌曲', value: ''}, actions: {input: true}})
  const cappedView = render(createElement(StandardView, {page: capped.page}))
  const cappedInput = cappedView.getByLabelText('搜索歌曲')
  fireEvent.change(cappedInput, {target: {value: 'x'.repeat(4097)}})
  assert.equal(cappedInput.value, '')
  assert.deepEqual(capped.calls, [], 'the 4096 contract bound also applies without maxLength')
})

test('clear button visibility, accessible name and DOM order', () => {
  const {page, setProps} = makePage({props: {label: '搜索歌曲', value: '', clearable: true, leadingIcon: {kind: 'host', id: 'search'}}, actions: {input: true, clear: true}})
  const view = render(createElement(StandardView, {page}))
  assert.ok(view.queryByRole('button', {name: '清空搜索歌曲'}) === null, 'an empty field does not show clear')
  const input = view.getByLabelText('搜索歌曲')
  fireEvent.change(input, {target: {value: '歌'}})
  const row = view.container.querySelector('.inputRow')
  const button = view.getByRole('button', {name: '清空搜索歌曲'})
  assert.equal(button.tagName, 'BUTTON')
  assert.equal(button.getAttribute('type'), 'button')
  assert.equal(button.getAttribute('data-focus'), 'standard-1-clear')
  assert.ok(button.parentElement === row)
  assert.deepEqual(
    Array.from(row.children).map(node => node.className),
    ['inputLeading', 'input', 'inputClear']
  )
  assert.equal(row.children[0].getAttribute('aria-hidden'), 'true')
  assert.equal(row.children[0].querySelector('[data-resource-icon="host:search"]').getAttribute('data-icon-owner'), 'test.ui')
  assert.equal(button.querySelector('[data-resource-icon="host:x"]').getAttribute('data-icon-size'), '16')
  act(() => setProps({disabled: true}))
  assert.ok(view.queryByRole('button', {name: '清空搜索歌曲'}) === null, 'disabled hides clear')
  act(() => setProps({disabled: false, clearable: false}))
  assert.ok(view.queryByRole('button', {name: '清空搜索歌曲'}) === null, 'clearable false hides clear')
})

test('clearing sends input then clear serially, focuses the input and only reaches registered actions', async () => {
  let release
  const pending = new Promise(resolve => {
    release = resolve
  })
  const harness = makePage({
    props: {label: '搜索歌曲', value: '旧值', clearable: true},
    actions: {input: true, clear: true},
    eventImpl: async entry => {
      if (entry.event === 'input') await pending
    }
  })
  const view = render(createElement(StandardView, {page: harness.page}))
  const input = view.getByLabelText('搜索歌曲')
  const button = view.getByRole('button', {name: '清空搜索歌曲'})
  fireEvent.click(button)
  assert.equal(input.value, '')
  assert.ok(document.activeElement === input)
  assert.deepEqual(harness.calls, [{node: 1, event: 'input', value: ''}], 'clear waits for input to settle')
  release()
  await waitFor(() =>
    assert.deepEqual(harness.calls, [
      {node: 1, event: 'input', value: ''},
      {node: 1, event: 'clear', value: undefined}
    ])
  )
  assert.deepEqual(harness.timeline, ['input:start', 'input:end', 'clear:start', 'clear:end'])
  view.unmount()

  const clearOnly = makePage({props: {label: '搜索歌曲', value: '旧值', clearable: true}, actions: {clear: true}})
  const clearOnlyView = render(createElement(StandardView, {page: clearOnly.page}))
  fireEvent.click(clearOnlyView.getByRole('button', {name: '清空搜索歌曲'}))
  await waitFor(() => assert.deepEqual(clearOnly.calls, [{node: 1, event: 'clear', value: undefined}]))
  clearOnlyView.unmount()

  const inputOnly = makePage({props: {label: '搜索歌曲', value: '旧值', clearable: true}, actions: {input: true}})
  const inputOnlyView = render(createElement(StandardView, {page: inputOnly.page}))
  fireEvent.click(inputOnlyView.getByRole('button', {name: '清空搜索歌曲'}))
  await waitFor(() => assert.deepEqual(inputOnly.calls, [{node: 1, event: 'input', value: ''}]))
})

test('the native clear button keeps keyboard Enter and Space activation', async () => {
  const {page, calls} = makePage({props: {label: '搜索歌曲', value: '旧值', clearable: true}, actions: {input: true, clear: true}})
  const view = render(createElement(StandardView, {page}))
  const activate = (button, key) => {
    button.focus()
    assert.ok(document.activeElement === button)
    const event = new KeyboardEvent('keydown', {key, bubbles: true, cancelable: true})
    assert.equal(button.dispatchEvent(event), true, 'keydown must not be cancelled before native activation')
    // jsdom does not synthesize the browser's default button activation from keydown.
    assert.equal(button.tagName, 'BUTTON')
    assert.equal(button.getAttribute('type'), 'button')
    assert.equal(button.disabled, false)
    button.click()
  }
  const button = view.getByRole('button', {name: '清空搜索歌曲'})
  activate(button, 'Enter')
  await waitFor(() =>
    assert.deepEqual(
      calls.map(call => call.event),
      ['input', 'clear']
    )
  )
  const input = view.getByLabelText('搜索歌曲')
  fireEvent.change(input, {target: {value: '再输入'}})
  const second = view.getByRole('button', {name: '清空搜索歌曲'})
  activate(second, ' ')
  await waitFor(() =>
    assert.deepEqual(
      calls.map(call => call.event),
      ['input', 'clear', 'input', 'input', 'clear']
    )
  )
})

test('description, invalid state and leadingIcon map to accessible structure without alerts', () => {
  const {page, setProps, calls} = makePage({
    props: {label: '搜索歌曲', value: '', description: '按歌名搜索', invalid: true, leadingIcon: {kind: 'host', id: 'search'}},
    actions: {input: true, submit: true}
  })
  const view = render(createElement(StandardView, {page}))
  const input = view.getByRole('textbox', {name: '搜索歌曲'})
  assert.equal(input.getAttribute('aria-invalid'), 'true')
  assert.equal(input.id, 'page-test-input-1')
  assert.equal(input.getAttribute('aria-describedby'), 'page-test-input-1-desc')
  const description = view.container.querySelector('#page-test-input-1-desc')
  assert.equal(description.textContent, '按歌名搜索')
  assert.equal(description.className, 'fieldDescription')
  assert.equal(view.container.querySelector('.field').hasAttribute('data-invalid'), true)
  assert.ok(within(view.container).queryByRole('alert') === null, 'invalid never inserts a live alert')
  fireEvent.change(input, {target: {value: '晴天'}})
  fireEvent.keyDown(input, {key: 'Enter'})
  assert.deepEqual(calls, [
    {node: 1, event: 'input', value: '晴天'},
    {node: 1, event: 'submit', value: '晴天'}
  ])

  act(() => setProps({invalid: false, description: undefined}))
  assert.equal(input.hasAttribute('aria-invalid'), false)
  assert.equal(input.hasAttribute('aria-describedby'), false)
  assert.ok(view.container.querySelector('.fieldDescription') === null)
  assert.equal(view.container.querySelector('.field').hasAttribute('data-invalid'), false)
})

test('autofocus focuses the first focusable Input in tree order once per active page', () => {
  const models = {
    1: {component: 'Stack', props: {}},
    2: {component: 'Input', props: {label: '禁用', value: '', autofocus: true, disabled: true}},
    3: {component: 'Input', props: {label: '第一个', value: '', autofocus: true}},
    4: {component: 'Input', props: {label: '第二个', value: '', autofocus: true}}
  }
  const rows = {
    1: {children: [2, 3, 4], actions: {}},
    2: {children: [], actions: {}},
    3: {children: [], actions: {}},
    4: {children: [], actions: {}}
  }
  const {page, tree} = makePage({models, rows, roots: [1]})
  const view = render(createElement(StandardView, {page}))
  const first = view.getByLabelText('第一个')
  const second = view.getByLabelText('第二个')
  assert.ok(document.activeElement === first)
  assert.equal(first.getAttribute('data-dialog-autofocus'), '')
  assert.equal(view.getByLabelText('禁用').hasAttribute('data-dialog-autofocus'), false)
  second.focus()
  act(() => tree.notify('commit'))
  assert.ok(document.activeElement === second, 'later tree commits do not steal focus again')
})

test('inactive or hidden pages do not autofocus until visible', () => {
  const models = {
    1: {component: 'Stack', props: {}},
    2: {component: 'Input', props: {label: '搜索', value: '', autofocus: true}}
  }
  const rows = {1: {children: [2], actions: {}}, 2: {children: [], actions: {}}}
  const inactive = makePage({models, rows, roots: [1]})
  const view = render(createElement(StandardView, {page: inactive.page, active: false}))
  const input = view.getByLabelText('搜索')
  assert.ok(document.activeElement !== input)
  view.rerender(createElement(StandardView, {page: inactive.page, active: true}))
  assert.ok(document.activeElement === input)
  view.unmount()

  const hidden = makePage({models: {1: models[1], 2: models[2]}, rows: {1: {children: [2], actions: {}}, 2: {children: [], actions: {}}}, roots: [1], visible: false})
  const hiddenView = render(createElement(StandardView, {page: hidden.page}))
  const hiddenInput = hiddenView.getByLabelText('搜索')
  assert.ok(document.activeElement !== hiddenInput)
  act(() => hidden.setVisible(true))
  hiddenView.rerender(createElement(StandardView, {page: hidden.page}))
  assert.ok(document.activeElement === hiddenInput)
})

test('page autofocus skips Dialog subtrees and suppresses background focus when a Dialog exists', () => {
  const models = {
    1: {component: 'Stack', props: {}},
    2: {component: 'Input', props: {label: '背景', value: '', autofocus: true}},
    3: {component: 'Dialog', props: {}}
  }
  const rows = {1: {children: [2, 3], actions: {}}, 2: {children: [], actions: {}}, 3: {children: [], actions: {}}}
  const {page} = makePage({models, rows, roots: [1]})
  const view = render(createElement(StandardView, {page}))
  assert.ok(document.activeElement !== view.getByLabelText('背景'))
})

test('Input CSS keeps flex layout, touch targets and native text selection', async () => {
  const styles = await readFile(new URL('../src/features/plugins/standard.module.css', import.meta.url), 'utf8')
  const block = selector => {
    const start = styles.indexOf(selector)
    assert.ok(start >= 0, 'missing ' + selector)
    return styles.slice(start, styles.indexOf('}', start) + 1)
  }
  const field = block('.field {')
  assert.match(field, /display:\s*flex/)
  assert.match(field, /min-width:\s*0/)
  const row = block('.inputRow {')
  assert.match(row, /display:\s*flex/)
  assert.match(row, /min-height:\s*var\(--control-touch,\s*44px\)/)
  const leading = block('.inputLeading {')
  assert.match(leading, /flex:\s*none/)
  assert.match(leading, /pointer-events:\s*none/)
  assert.doesNotMatch(leading, /position:\s*absolute/)
  const input = block('.input {')
  assert.match(input, /flex:\s*1 1 auto/)
  assert.match(input, /min-width:\s*0/)
  assert.match(input, /user-select:\s*text/)
  const inputFocus = block('.page .input:focus-visible')
  assert.match(inputFocus, /\.dialogScope \.input:focus-visible \{/)
  assert.match(inputFocus, /outline:\s*none/)
  const clear = block('.inputClear {')
  assert.match(clear, /min-width:\s*44px/)
  assert.match(clear, /min-height:\s*44px/)
  assert.match(clear, /user-select:\s*none/)
  assert.doesNotMatch(clear, /position:\s*absolute/)
  assert.match(block(".stack[data-direction='row'] > .field {"), /flex:\s*1 1 160px/)
  assert.equal(styles.includes(".stack[data-direction='row'] > .input"), false)
  assert.match(block('.fieldDescription {'), /color:\s*var\(--muted\)/)
  assert.match(block('.field[data-invalid] .fieldDescription {'), /color:\s*var\(--danger,\s*var\(--coral\)\)/)
})

test('leading search row and tabs group into a sticky header before the list', () => {
  const models = {
    1: {component: 'Stack', props: {direction: 'row', gap: 'small'}},
    2: {component: 'Input', props: {label: '搜索榜单', value: '', clearable: true, leadingIcon: {kind: 'host', id: 'search'}}},
    3: {component: 'Tabs', props: {items: [{id: 'artists', label: '歌手'}], selected: 'artists'}},
    4: {component: 'TrackList', props: {snapshot: 'issue:chart:artists'}}
  }
  const rows = {
    1: {children: [2], actions: {}},
    2: {children: [], actions: {}},
    3: {children: [], actions: {}},
    4: {children: [], actions: {}}
  }
  const {page} = makePage({models, rows, roots: [1, 3, 4]})
  const view = render(createElement(StandardView, {page}))
  const sticky = view.container.querySelector('.standard-sticky-header')
  assert.ok(sticky, 'tabs and leading search bar are wrapped in standard-sticky-header')
  assert.ok(sticky.querySelector('input'))
  assert.ok(sticky.querySelector('.inputRow'))
  assert.ok(sticky.querySelector('[role="group"]'))
})

test('submit-only search shares the header and does not dispatch edits or deletions', async () => {
  const {page, calls} = makePage({
    roots: [1, 2],
    models: {1: {component: 'Input', props: {...inputProps, enterKeyHint: 'search'}}, 2: {component: 'Text', props: {value: '榜单'}}},
    rows: {1: {children: [], actions: {submit: 'search'}}, 2: {children: [], actions: {}}}
  })
  const slot = document.createElement('div')
  document.body.append(slot)
  const view = render(createElement(StandardView, {page, searchSlot: slot}))
  const trigger = within(slot).getByRole('button', {name: '搜索歌曲'})
  assert.equal(slot.hasAttribute('data-search-open'), false)
  fireEvent.click(trigger)
  assert.equal(slot.hasAttribute('data-search-open'), true)
  const field = within(slot).getByRole('searchbox')
  assert.ok(document.activeElement === field)
  fireEvent.change(field, {target: {value: '星河'}})
  fireEvent.change(field, {target: {value: '星'}})
  assert.equal(calls.length, 0)
  fireEvent.submit(field.form)
  assert.deepEqual(calls, [{node: 1, event: 'submit', value: '星'}])
  fireEvent.keyDown(field, {key: 'Escape'})
  assert.equal(slot.hasAttribute('data-search-open'), false)
  assert.ok(document.activeElement === trigger)
  fireEvent.click(trigger)
  assert.equal(slot.hasAttribute('data-search-open'), true)
  view.unmount()
  assert.equal(slot.hasAttribute('data-search-open'), false)
  slot.remove()
})
