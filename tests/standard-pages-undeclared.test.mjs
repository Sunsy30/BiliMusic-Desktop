import assert from 'node:assert/strict'
import test from 'node:test'
import {h} from 'preact'
import {create} from 'zustand'
import {components, preactView} from '@bilimusic/plugin-ui/preact'
import {loadComponent} from './helpers/component-fixture.mjs'

const {Badge, Button, Dialog, DialogFooter, Divider, Icon, IconButton, Input, Menu, Notice, Pressable, Stack, Surface, Text} = components
const view = preactView(() => h(Stack, null, h(Button, {label: '刷新'})))
const pageId = '11111111-1111-4111-8111-111111111111'

async function open(t, components, options = {}) {
  const ui = options.ui ?? (await view(pageId, undefined))
  const messages = []
  const {openStandard, findStandard} = await loadComponent('src/features/plugins/standardPages.ts', {
    zustand: {create},
    '@tauri-apps/api/event': {listen: async () => () => {}},
    '@tauri-apps/api/core': {
      invoke: async (_, {message}) => {
        messages.push(message.kind)
        return ui(message)
      }
    },
    '../../shared/randomUuid': {requireRandomUuid: () => pageId},
    './embeddedView': {
      beginEmbeddedView: () => () => true,
      forgetEmbeddedView: () => {},
      useEmbeddedExtensionView: {getState: () => ({current: undefined})}
    },
    './context': {
      failure: (code, message) => {
        throw Object.assign(new Error(message), {code})
      }
    },
    './contentProviders': {}
  })
  const manifest = options.manifest ?? {id: 'test.standard', version: '1.0.0'}
  const session = {
    manifest,
    instance: 'instance',
    signal: new AbortController().signal,
    grants: [],
    grant() {},
    check() {},
    closeView() {}
  }
  const declaration = {id: 'daily', title: '每日推荐', renderer: 'standard', registration: 'daily', uiEntry: 'ui.js', components}
  const handle = openStandard(session, declaration, options.owner ?? {manifest}, {}, undefined)
  assert.equal(handle, pageId)
  const page = findStandard(session, handle)
  t.after(() => page.destroy())
  assert.equal(page.status.getState().loading, true)
  await new Promise(resolve => {
    const unsubscribe = page.status.subscribe(state => {
      if (!state.loading) {
        unsubscribe()
        resolve()
      }
    })
  })
  return {page, messages}
}

test('the handle precedes render failure and the host warns only once across resync and retry', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const {page, messages} = await open(t, ['Stack'])
  assert.equal(page.status.getState().error, true)
  assert.ok(messages.includes('resync'))
  assert.equal(page.runtime.tree.size, 0)
  assert.equal(page.runtime.tree.failure.code, 'invalid_argument')
  assert.match(page.runtime.tree.failure.message, /Button 未在 manifest\.components 中声明（视图 daily）/)
  const before = messages.length
  await page.retry()
  assert.ok(messages.length > before)
  assert.equal(page.status.getState().error, true)
  assert.deepEqual(
    warn.mock.calls.map(call => call.arguments),
    [['BiliMusic: plugin.standard.undeclared_component', {plugin: 'test.standard', version: '1.0.0', viewId: 'daily', component: 'Button'}]]
  )
})

for (const components of [['Stack', 'Button'], undefined]) {
  test('standard view renders with the component list ' + (components ? 'complete' : 'omitted'), async t => {
    const {page, messages} = await open(t, components)
    assert.deepEqual(messages, ['open', 'ack'])
    assert.equal(page.status.getState().error, false)
    assert.equal(page.runtime.tree.failure, undefined)
  })
}

test('layout and display primitives render with declared host icons and children', async t => {
  const primitives = preactView(() =>
    h(
      Stack,
      {gap: 'small'},
      h(Surface, {variant: 'card'}, h(Text, {value: '标题', headingLevel: 2, variant: 'title'}), h(Divider, {orientation: 'vertical'}), h(Notice, {tone: 'info', title: '提示', message: '已同步', icon: {kind: 'host', id: 'info'}}, h(Badge, {label: '新', tone: 'success', icon: {kind: 'host', id: 'play'}}))),
      h(Icon, {icon: {kind: 'host', id: 'play'}, label: '播放', size: 'large'})
    )
  )
  const ui = await primitives(pageId, undefined)
  const {page, messages} = await open(t, ['Stack', 'Surface', 'Text', 'Divider', 'Notice', 'Badge', 'Icon'], {ui})
  assert.deepEqual(messages, ['open', 'ack'])
  assert.equal(page.status.getState().error, false)
  assert.equal(page.runtime.tree.failure, undefined)
})

test('new primitives remain subject to the manifest component whitelist', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const nested = preactView(() => h(Surface, {variant: 'card'}, h(Notice, {tone: 'info', title: '提示'})))
  const ui = await nested(pageId, undefined)
  const {page} = await open(t, ['Surface'], {ui})
  assert.equal(page.status.getState().error, true)
  assert.equal(page.runtime.tree.failure.code, 'invalid_argument')
  assert.match(page.runtime.tree.failure.message, /组件 Notice 未在 manifest\.components 中声明（视图 daily）/)
  assert.equal(warn.mock.calls.length, 1)
  assert.equal(warn.mock.calls[0].arguments[1].component, 'Notice')
})

test('Notice, Badge, Icon, Input, IconButton and Menu trigger accept declared plugin icons', async t => {
  const manifest = {id: 'test.standard', version: '1.0.0', contributes: {icons: [{id: 'mark'}]}}
  const owner = {manifest, iconDocuments: {mark: {}}}
  const declared = preactView(() =>
    h(
      Stack,
      {gap: 'small'},
      h(Notice, {tone: 'info', icon: {kind: 'plugin', id: 'mark'}}),
      h(Badge, {label: '标', icon: {kind: 'plugin', id: 'mark'}}),
      h(Icon, {icon: {kind: 'plugin', id: 'mark'}}),
      h(Input, {label: '搜索', value: '', leadingIcon: {kind: 'plugin', id: 'mark'}}),
      h(IconButton, {icon: {kind: 'plugin', id: 'mark'}, label: '收藏'}),
      h(Menu, {label: '更多', items: [{id: 'mark', label: '操作', icon: {kind: 'plugin', id: 'mark'}}], trigger: {icon: {kind: 'plugin', id: 'mark'}, iconOnly: true}})
    )
  )
  const ui = await declared(pageId, undefined)
  const {page, messages} = await open(t, ['Stack', 'Notice', 'Badge', 'Icon', 'Input', 'IconButton', 'Menu'], {ui, manifest, owner})
  assert.deepEqual(messages, ['open', 'ack'])
  assert.equal(page.status.getState().error, false)
  assert.equal(page.runtime.tree.failure, undefined)
})

test('controlled Input accepts reviewed properties and clear listeners at runtime', async t => {
  const controlled = preactView(() =>
    h(Input, {
      label: '搜索',
      value: '',
      resetKey: 0,
      maxLength: 32,
      clearable: true,
      leadingIcon: {kind: 'host', id: 'search'},
      autofocus: true,
      description: '按歌名搜索',
      invalid: false,
      inputMode: 'search',
      enterKeyHint: 'search',
      autoComplete: 'off',
      onInput: value => value,
      onSubmit: value => value,
      onClear: () => true
    })
  )
  const ui = await controlled(pageId, undefined)
  const {page, messages} = await open(t, ['Input'], {ui})
  assert.deepEqual(messages, ['open', 'ack'])
  assert.equal(page.status.getState().error, false)
  assert.equal(page.runtime.tree.failure, undefined)
  assert.deepEqual(Object.keys(page.runtime.tree.row(1).actions).sort(), ['clear', 'input', 'submit'])
})

test('Input remains subject to the manifest component whitelist', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const undeclared = preactView(() => h(Input, {label: '搜索', value: ''}))
  const ui = await undeclared(pageId, undefined)
  const {page} = await open(t, ['Stack'], {ui})
  assert.equal(page.status.getState().error, true)
  assert.equal(page.runtime.tree.failure.code, 'invalid_argument')
  assert.match(page.runtime.tree.failure.message, /组件 Input 未在 manifest\.components 中声明（视图 daily）/)
  assert.equal(warn.mock.calls.length, 1)
})

for (const id of ['calendar', 'theme-system', 'folder-pattern-1']) {
  test('Input rejects an invalid or theme-only host icon at runtime: ' + id, async t => {
    const invalid = preactView(() => h(Input, {label: '搜索', value: '', leadingIcon: {kind: 'host', id}}))
    const ui = await invalid(pageId, undefined)
    const {page} = await open(t, ['Input'], {ui})
    assert.equal(page.status.getState().error, true)
    assert.equal(page.runtime.tree.failure.code, 'invalid_argument')
  })
}

test('v1 buttons and menus keep working when the host no longer has a slot', async t => {
  const legacy = preactView(() => h(Stack, null, h(Button, {label: '日历', icon: {kind: 'host', id: 'calendar'}}), h(Menu, {label: '更多', items: [{id: 'old', label: '操作', icon: {kind: 'host', id: 'retired-slot'}}]})))
  const {page, messages} = await open(t, ['Stack', 'Button', 'Menu'], {ui: await legacy(pageId, undefined)})
  assert.deepEqual(messages, ['open', 'ack'])
  assert.equal(page.runtime.tree.failure, undefined)
})

for (const id of ['calendar', 'theme-system', 'folder-pattern-1']) {
  test('Notice rejects an invalid host icon at runtime: ' + id, async t => {
    const invalid = preactView(() => h(Notice, {tone: 'info', icon: {kind: 'host', id}}))
    const ui = await invalid(pageId, undefined)
    const {page} = await open(t, ['Notice'], {ui})
    assert.equal(page.status.getState().error, true)
    assert.equal(page.runtime.tree.failure.code, 'invalid_argument')
  })
}

for (const [name, render] of [
  ['Notice', () => h(Notice, {tone: 'warning', icon: {kind: 'plugin', id: 'missing'}})],
  ['Badge', () => h(Badge, {label: '新', icon: {kind: 'plugin', id: 'missing'}})],
  ['Icon', () => h(Icon, {icon: {kind: 'plugin', id: 'missing'}})],
  ['Input', () => h(Input, {label: '搜索', value: '', leadingIcon: {kind: 'plugin', id: 'missing'}})],
  ['IconButton', () => h(IconButton, {icon: {kind: 'plugin', id: 'missing'}, label: '操作'})],
  ['Menu', () => h(Menu, {label: '更多', items: [{id: 'play', label: '播放'}], trigger: {icon: {kind: 'plugin', id: 'missing'}}})]
]) {
  test(name + ' rejects an icon that the plugin did not declare', async t => {
    const manifest = {id: 'test.standard', version: '1.0.0', contributes: {icons: [{id: 'mark'}]}}
    const owner = {manifest, iconDocuments: {mark: {}}}
    const undeclared = preactView(render)
    const ui = await undeclared(pageId, undefined)
    const {page} = await open(t, [name], {ui, manifest, owner})
    assert.equal(page.status.getState().error, true)
    assert.equal(page.runtime.tree.failure.code, 'invalid_argument')
  })
}

for (const id of ['calendar', 'theme-system', 'folder-pattern-1']) {
  test('IconButton rejects an invalid or theme-only host icon at runtime: ' + id, async t => {
    const invalid = preactView(() => h(IconButton, {icon: {kind: 'host', id}, label: '播放'}))
    const ui = await invalid(pageId, undefined)
    const {page} = await open(t, ['IconButton'], {ui})
    assert.equal(page.status.getState().error, true)
    assert.equal(page.runtime.tree.failure.code, 'invalid_argument')
  })
  test('Menu trigger rejects an invalid or theme-only host icon at runtime: ' + id, async t => {
    const invalid = preactView(() => h(Menu, {label: '更多', items: [{id: 'play', label: '播放'}], trigger: {icon: {kind: 'host', id}}}))
    const ui = await invalid(pageId, undefined)
    const {page} = await open(t, ['Menu'], {ui})
    assert.equal(page.status.getState().error, true)
    assert.equal(page.runtime.tree.failure.code, 'invalid_argument')
  })
}

test('IconButton, Pressable and Menu register their reviewed events at runtime', async t => {
  const controls = preactView(() =>
    h(
      Stack,
      {gap: 'small'},
      h(IconButton, {icon: {kind: 'host', id: 'play'}, label: '播放', onPress: () => 'play'}),
      h(Pressable, {label: '每日推荐', current: true, onPress: () => 'open', onDoublePress: () => 'play'}, h(Text, {value: '每日推荐'})),
      h(Menu, {label: '更多', title: '播放选项', description: '选择播放方式', items: [{id: 'play', label: '播放', description: '立即播放', checked: true}], trigger: {label: '选项'}, onSelect: value => value})
    )
  )
  const ui = await controls(pageId, undefined)
  const {page, messages} = await open(t, ['Stack', 'IconButton', 'Pressable', 'Text', 'Menu'], {ui})
  assert.deepEqual(messages, ['open', 'ack'])
  assert.equal(page.status.getState().error, false)
  assert.equal(page.runtime.tree.failure, undefined)
  assert.deepEqual(Object.keys(page.runtime.tree.row(2).actions), ['press'])
  assert.deepEqual(Object.keys(page.runtime.tree.row(3).actions).sort(), ['doublePress', 'press'])
  assert.deepEqual(Object.keys(page.runtime.tree.row(5).actions), ['select'])
})

test('Pressable and IconButton stay subject to the manifest component whitelist', async t => {
  for (const [name, render] of [
    ['IconButton', () => h(IconButton, {icon: {kind: 'host', id: 'play'}, label: '播放'})],
    ['Pressable', () => h(Pressable, {label: '推荐'})]
  ]) {
    const warn = t.mock.method(console, 'warn', () => {})
    const view = preactView(render)
    const {page} = await open(t, ['Stack'], {ui: await view(pageId, undefined)})
    assert.equal(page.status.getState().error, true, name)
    assert.equal(page.runtime.tree.failure.message.includes(`组件 ${name} 未在 manifest.components 中声明`), true)
    assert.equal(warn.mock.calls.length, 1, name)
    warn.mock.restore()
  }
})

test('Dialog can be declared without DialogFooter and renders through the whitelist', async t => {
  const content = preactView(() => h(Dialog, {title: '确认'}, h(Button, {label: '确定'})))
  const ui = await content(pageId, undefined)
  const {page, messages} = await open(t, ['Dialog', 'Button'], {ui})
  assert.deepEqual(messages, ['open', 'ack'])
  assert.equal(page.status.getState().error, false)
  assert.equal(page.runtime.tree.failure, undefined)
})

test('using DialogFooter without declaring it rejects with the component whitelist error', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const content = preactView(() => h(Dialog, {title: '确认'}, h(DialogFooter, null, h(Button, {label: '确定'}))))
  const ui = await content(pageId, undefined)
  const {page} = await open(t, ['Dialog', 'Button'], {ui})
  assert.equal(page.status.getState().error, true)
  assert.equal(page.runtime.tree.failure.code, 'invalid_argument')
  assert.match(page.runtime.tree.failure.message, /组件 DialogFooter 未在 manifest\.components 中声明（视图 daily）/)
  assert.equal(warn.mock.calls.length, 1)
})
