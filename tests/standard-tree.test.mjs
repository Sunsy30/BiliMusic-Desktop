import {build} from 'esbuild'
import test from 'node:test'
import assert from 'node:assert/strict'
import {defineView, element} from '@bilimusic/plugin-ui'
import {components, preactView} from '@bilimusic/plugin-ui/preact'
import {h} from 'preact'
import {PluginError} from '../packages/plugin-sdk/contract.mjs'

const {outputFiles} = await build({stdin: {contents: "export * from './standardTree'; export * from './standardSession'", resolveDir: 'src/features/plugins'}, bundle: true, format: 'esm', platform: 'node', write: false})
const {StandardTree, StandardSession} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
const {Button, Stack} = components
const data = Array.from({length: 100}, (_, i) => ({id: String(i + 1), label: 'row ' + (i + 1)}))
const buttons = preactView(({state}) => h(Stack, null, ...state.map(({id, label}) => h(Button, {key: id, label, onPress: () => id}))))
async function pump(tree, send, message) {
  let result = await send(message)
  const packets = []
  while (result.batch) {
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 65536)
    packets.push(result)
    const reply = tree.receive(result)
    assert.equal(reply.kind, 'ack')
    result = await send(reply)
  }
  return packets
}
test('keyed Preact list sends one changed row, moves it and routes one action to its original ID', async () => {
  const ui = await buttons('p', data)
  const tree = new StandardTree('p', () => true)
  await pump(tree, ui, {kind: 'open'})
  assert.equal(tree.size, 101)
  const rows = tree.row(tree.roots[0]).children
  const notifications = []
  for (const node of rows) tree.subscribe(node, () => notifications.push(node))
  const next = data.slice()
  next[49] = {...next[49], label: 'updated'}
  const packets = await pump(tree, ui, {kind: 'state', value: next})
  assert.equal(packets.length, 1)
  const bytes = Buffer.byteLength(JSON.stringify(packets[0]))
  assert.ok(bytes <= 1024)
  assert.deepEqual(notifications, [rows[49]])
  assert.equal(tree.model(rows[49]).props.label, 'updated')
  const expired = tree.action(rows[49], 'press')
  await pump(tree, ui, {kind: 'state', value: next.reverse()})
  assert.throws(expired, {code: 'stale_context'})
  assert.equal(tree.row(tree.roots[0]).children[50], rows[49])
  assert.equal(tree.model(rows[49]).props.label, 'updated')
  const once = tree.action(rows[49], 'press')
  assert.equal((await ui(once())).result, '50')
  assert.throws(once, {code: 'stale_context'})
  const late = tree.action(rows[49], 'press')
  tree.close()
  assert.throws(late, {code: 'stale_context'})
  assert.equal(tree.listeners, 0)
  assert.equal(tree.size, 0)
  await ui({kind: 'close'})
  await assert.rejects(ui({kind: 'event'}))
  console.log({bytes, changed: packets[0].batch.changes.length})
})
test('fragmented snapshot stays invisible until final ack and dropped frames recover a complete tree', async () => {
  const ui = await buttons(
    'p',
    data.map(x => ({...x, label: '晴'.repeat(350)}))
  )
  const tree = new StandardTree('p', () => true)
  const first = await ui({kind: 'open'})
  assert.equal(first.last, false)
  const ack = tree.receive(first)
  assert.equal(ack.kind, 'ack')
  assert.equal(tree.size, 0)
  const missing = await ui(ack)
  const resync = tree.receive({...missing, batch: {...missing.batch, sequence: 4}})
  assert.equal(resync.kind, 'resync')
  assert.equal(tree.size, 0)
  const frames = await pump(tree, ui, resync)
  assert.ok(frames.length > 1)
  assert.equal(tree.size, 101)
  assert.deepEqual(
    tree.row(1).children,
    data.map((_, i) => i + 2)
  )
  assert.equal(tree.receive(first).kind, 'resync')
  assert.equal(tree.size, 101)
  await pump(tree, ui, tree.retry())
  console.log({fragments: frames.length})
})
test('bad patches never write half a tree, two failed recoveries require retry', async () => {
  const ui = await buttons('p', data.slice(0, 1))
  const tree = new StandardTree('p', v => v.component !== 'Artwork')
  await pump(tree, ui, {kind: 'open'})
  const before = tree.model(2)
  const frame = await ui({kind: 'state', value: [{id: '1', label: 'replacement'}]})
  for (const bad of [
    {kind: 'create', node: 3, value: {component: 'Artwork', props: {artwork: 'foreign', label: 'x'}}},
    {kind: 'move', node: 1, parent: 1, index: 0},
    {kind: 'listen', node: 2, action: 'x', event: 'submit'},
    {kind: 'update', node: 2, value: {component: 'Button', props: {label: 'x', style: 'raw'}}},
    {kind: 'text', node: 2, value: 'x'.repeat(100000)}
  ]) {
    const corrupted = {...frame, batch: {...frame.batch, changes: [...frame.batch.changes, bad]}}
    assert.equal(tree.receive(corrupted).kind, 'resync')
    assert.equal(tree.model(2), before)
    tree.retry()
  }
  const invalid = {...frame, full: true, batch: {...frame.batch, page: 'expired'}}
  assert.equal(tree.receive(invalid).kind, 'resync')
  assert.equal(tree.receive(invalid).kind, 'resync')
  assert.equal(tree.failed, true)
  assert.throws(() => tree.receive(frame))
  await pump(tree, ui, tree.retry())
  assert.equal(tree.model(2).props.label, 'replacement')
})
test('native DOM text updates, resource revocation, targeted subscriptions and release', async () => {
  let granted = true
  const ui = await defineView(root => {
    const text = element('Text', {value: 'a'})
    const row = element('TrackRow', {snapshot: 'owned', sourceEntryId: 'row', onPress: () => true})
    root.append(text, row)
    return {
      update(value) {
        text.model = {value}
        if (value === 'end') row.remove()
      }
    }
  })('page')
  const tree = new StandardTree('page', () => granted)
  await pump(tree, ui, {kind: 'open'})
  assert.throws(() => tree.action(2, 'press', 'other'))
  const action = tree.action(2, 'press', 'row')
  granted = false
  assert.throws(action, {code: 'stale_context'})
  granted = true
  const [frame] = await pump(tree, ui, {kind: 'state', value: 'end'})
  assert.equal(frame.batch.changes[0].kind, 'text')
  assert.equal(tree.model(1).props.value, 'end')
  assert.equal(tree.size, 1)
  assert.equal(tree.model(2), undefined)
})
test('close is independent of acknowledgements', async () => {
  const ui = await buttons('page', data)
  await ui({kind: 'open'})
  await assert.rejects(ui({kind: 'state', value: []}))
  await ui({kind: 'close'})
  await assert.rejects(ui({kind: 'ack', sequence: 1, revision: '1'}))
})
test('session requests a new full snapshot on a gap and never publishes a corrupt frame', async () => {
  let faults = 0
  let target
  const session = new StandardSession(
    'page',
    () => true,
    async msg => {
      if (msg.kind === 'open') target = await buttons('page', msg.value)
      const packet = await target(msg)
      if (packet?.batch && faults > 0) {
        packet.batch.sequence++
        faults--
      }
      return packet
    },
    () => {}
  )
  await session.open(data)
  faults = 1
  await session.update(data.slice(1))
  assert.equal(session.tree.size, 100)
  assert.equal(await session.event(3, 'press'), '2')
  faults = 3
  await assert.rejects(session.update(data), {code: 'invalid_argument'})
  assert.equal(session.tree.failed, true)
  assert.equal(session.tree.size, 100)
  await session.retry()
  assert.equal(session.tree.size, 101)
  await session.close()
})
test('closing an in-flight page discards even a valid late reply', async () => {
  let release
  const pending = new Promise(resolve => {
    release = resolve
  })
  const ui = await buttons('page', data)
  const first = await ui({kind: 'open'})
  const session = new StandardSession(
    'page',
    () => true,
    msg => (msg.kind === 'close' ? ui(msg) : pending),
    () => {}
  )
  const open = session.open(data)
  await Promise.resolve()
  await session.close()
  release(first)
  await assert.rejects(open, {code: 'stale_context'})
  assert.equal(session.tree.size, 0)
})
test('invalidating a session drops queued old messages before sending and accepts newer ones', async () => {
  const ui = await buttons('page', data)
  let release
  const held = new Promise(resolve => {
    release = resolve
  })
  const sent = []
  let holdFirst = true
  const session = new StandardSession(
    'page',
    () => true,
    async msg => {
      sent.push(msg.kind)
      if (msg.kind === 'event' && holdFirst) {
        holdFirst = false
        return held
      }
      return ui(msg)
    },
    () => {}
  )
  await session.open(data)
  const first = session.event(3, 'press')
  const second = session.event(3, 'press')
  await Promise.resolve()
  session.invalidate()
  release({result: '2'})
  await assert.rejects(first, {code: 'stale_context'})
  await assert.rejects(second, {code: 'stale_context'})
  assert.deepEqual(sent, ['open', 'ack', 'event'])
  assert.equal(await session.event(3, 'press'), '2')
  assert.deepEqual(sent, ['open', 'ack', 'event', 'event'])
  await session.close()
})
test('late whole-tree violation keeps the previous receiver and its subscriptions', async () => {
  const tree = new StandardTree('p', () => true)
  const ui = await buttons('p', data.slice(0, 1))
  await pump(tree, ui, {kind: 'open'})
  let touched = 0
  const release = tree.subscribe(1, () => touched++)
  const original = tree.model(1)
  const changes = []
  for (let node = 1; node <= 33; node++) {
    changes.push({kind: 'create', node, value: {component: 'Stack', props: {}}}, {kind: 'insert', node, parent: node - 1, index: 0})
  }
  const send = (sequence, last, changes) => tree.receive({full: true, last, batch: {page: 'p', sequence, revision: String(sequence), baseRevision: String(sequence - 1), changes}})
  assert.equal(send(2, false, changes.slice(0, -2)).kind, 'ack')
  assert.equal(send(3, true, changes.slice(-2)).kind, 'resync')
  assert.equal(tree.model(1), original)
  assert.equal(touched, 0)
  release()
  assert.equal(tree.listeners, 0)
})
test('readable tree survives node overflow across many valid batches', () => {
  const tree = new StandardTree('p', () => true)
  let sequence = 0
  for (let start = 0; start <= 4096; start += 128) {
    const changes = []
    for (let i = start; i < Math.min(4097, start + 128); i++) {
      changes.push({kind: 'create', node: i + 1, value: {component: 'Text', props: {value: 'x'}}}, {kind: 'insert', node: i + 1, parent: 0, index: i})
    }
    const last = start === 4096
    const baseRevision = String(sequence++)
    const result = tree.receive({full: true, last, batch: {sequence, revision: String(sequence), page: 'p', baseRevision, changes}})
    assert.equal(result.kind, last ? 'resync' : 'ack')
    assert.equal(tree.size, 0)
  }
})

test('a rejected node keeps the specific plugin error instead of a generic failure', async () => {
  const ui = await buttons('p', data.slice(0, 2))
  const failure = new PluginError('invalid_argument', '组件 Button 未在 manifest.components 中声明（视图 p）')
  let allowed = false
  const session = new StandardSession(
    'p',
    node => {
      if (!allowed && node.component === 'Button') throw failure
      return true
    },
    ui,
    () => {}
  )
  await assert.rejects(session.open(), error => error === failure)
  const {tree} = session
  assert.equal(tree.failed, true)
  assert.equal(tree.failure, failure)
  assert.throws(() => tree.receive({batch: {page: 'p', sequence: 1, revision: '1', baseRevision: '0', changes: []}, full: true, last: true}), {code: 'stale_context'})
  allowed = true
  await session.retry()
  assert.equal(tree.failed, false)
  assert.equal(tree.failure, undefined)
  assert.equal(tree.size, 3)
  await session.close()
})
test('controlled Input accepts reviewed properties and registers the clear event', async () => {
  const ui = await defineView(root => {
    const input = element('Input', {
      label: '搜索',
      value: '',
      draftOwner: 'plugin',
      resetKey: 0,
      maxLength: 4,
      clearable: true,
      leadingIcon: {kind: 'host', id: 'search'},
      autofocus: true,
      description: '按歌名搜索',
      invalid: false,
      inputMode: 'search',
      enterKeyHint: 'search',
      autoComplete: 'off',
      onInput: value => 'input:' + value,
      onSubmit: value => 'submit:' + value,
      onClear: () => 'clear'
    })
    root.append(input)
    return {update() {}}
  })('page')
  const tree = new StandardTree('page', () => true)
  await pump(tree, ui, {kind: 'open'})
  assert.deepEqual(Object.keys(tree.row(1).actions).sort(), ['clear', 'input', 'submit'])
  assert.equal(tree.model(1).props.clearable, true)
  assert.equal(tree.model(1).props.draftOwner, 'plugin')
  assert.deepEqual(tree.model(1).props.leadingIcon, {kind: 'host', id: 'search'})
  assert.equal((await ui(tree.action(1, 'input')('abc'))).result, 'input:abc')
  assert.equal((await ui(tree.action(1, 'submit')('abc'))).result, 'submit:abc')
  assert.equal((await ui(tree.action(1, 'clear')())).result, 'clear')
})

test('an overlong Input update rejects the whole batch and keeps the confirmed tree', () => {
  const tree = new StandardTree('page', () => true)
  const open = tree.receive({
    full: true,
    last: true,
    batch: {
      sequence: 1,
      revision: '1',
      page: 'page',
      baseRevision: '0',
      changes: [
        {kind: 'create', node: 1, value: {component: 'Input', props: {label: '搜索', value: 'abc', maxLength: 4}}},
        {kind: 'insert', node: 1, parent: 0, index: 0}
      ]
    }
  })
  assert.equal(open.kind, 'ack')
  const previous = tree.model(1)
  const rejected = tree.receive({
    full: false,
    last: true,
    batch: {
      sequence: 2,
      revision: '2',
      page: 'page',
      baseRevision: '1',
      changes: [{kind: 'update', node: 1, value: {component: 'Input', props: {label: '搜索', value: 'abcde', maxLength: 4}}}]
    }
  })
  assert.equal(rejected.kind, 'resync')
  assert.equal(tree.model(1), previous)
  assert.equal(tree.model(1).props.value, 'abc')
})

const dialogNode = (component, props = {}) => ({component, props})
const create = (node, value) => ({kind: 'create', node, value})
const insert = (node, parent, index) => ({kind: 'insert', node, parent, index})
const move = (node, parent, index) => ({kind: 'move', node, parent, index})
const packet = (changes, options = {}) => ({
  full: options.full ?? true,
  last: options.last ?? true,
  batch: {
    page: 'page',
    sequence: options.sequence ?? 1,
    revision: options.revision ?? '1',
    baseRevision: options.baseRevision ?? '0',
    changes
  }
})
function validDialogChanges() {
  return [
    create(1, dialogNode('Dialog', {title: '确认操作', description: '此操作无法撤销', presentation: 'auto', dismissible: true, scroll: 'body'})),
    insert(1, 0, 0),
    create(2, dialogNode('Stack', {direction: 'row', gap: 'small'})),
    insert(2, 1, 0),
    create(3, dialogNode('DialogFooter')),
    insert(3, 1, 1),
    create(4, dialogNode('Stack', {direction: 'row', gap: 'small'})),
    insert(4, 3, 0),
    create(5, dialogNode('Button', {label: '取消'})),
    insert(5, 4, 0),
    create(6, dialogNode('Button', {label: '删除', tone: 'danger'})),
    insert(6, 4, 1)
  ]
}

test('Dialog and DialogFooter accept the reviewed root and footer structure', () => {
  const tree = new StandardTree('page', () => true)
  assert.equal(tree.receive(packet(validDialogChanges())).kind, 'ack')
  assert.equal(tree.size, 6)
  assert.equal(tree.model(1).component, 'Dialog')
  assert.equal(tree.model(3).component, 'DialogFooter')
  assert.deepEqual(tree.row(1).children, [2, 3])
})

test('fragmented snapshots defer Dialog structure validation until the final commit', () => {
  const tree = new StandardTree('page', () => true)
  const first = packet([create(1, dialogNode('Dialog', {title: '确认'})), insert(1, 0, 0), create(2, dialogNode('DialogFooter')), insert(2, 1, 0)], {last: false, sequence: 1, revision: 'final'})
  assert.equal(tree.receive(first).kind, 'ack')
  assert.equal(tree.size, 0)
  const second = packet([create(3, dialogNode('Button', {label: '完成'})), insert(3, 2, 0)], {last: true, sequence: 2, revision: '2', baseRevision: 'final'})
  assert.equal(tree.receive(second).kind, 'ack')
  assert.equal(tree.size, 3)
  assert.deepEqual(tree.row(2).children, [3])
})

test('invalid Dialog trees reject the whole batch and keep the confirmed tree', () => {
  const invalid = [
    {
      label: 'two dialogs',
      changes: [create(1, dialogNode('Dialog', {title: '一'})), insert(1, 0, 0), create(2, dialogNode('Dialog', {title: '二'})), insert(2, 0, 1)],
      size: 2
    },
    {
      label: 'nested dialog',
      changes: [create(1, dialogNode('Stack')), insert(1, 0, 0), create(2, dialogNode('Dialog', {title: '嵌套'})), insert(2, 1, 0)],
      size: 2
    },
    {
      label: 'root footer',
      changes: [create(1, dialogNode('DialogFooter')), insert(1, 0, 0), create(2, dialogNode('Button', {label: '确定'})), insert(2, 1, 0)],
      size: 2
    },
    {
      label: 'footer nested under content stack',
      changes: [create(1, dialogNode('Dialog', {title: '确认'})), insert(1, 0, 0), create(2, dialogNode('Stack')), insert(2, 1, 0), create(3, dialogNode('DialogFooter')), insert(3, 2, 0), create(4, dialogNode('Button', {label: '确定'})), insert(4, 3, 0)],
      size: 4
    },
    {
      label: 'duplicate footers',
      changes: [
        create(1, dialogNode('Dialog', {title: '确认'})),
        insert(1, 0, 0),
        create(2, dialogNode('DialogFooter')),
        insert(2, 1, 0),
        create(3, dialogNode('Button', {label: '一'})),
        insert(3, 2, 0),
        create(4, dialogNode('DialogFooter')),
        insert(4, 1, 1),
        create(5, dialogNode('Button', {label: '二'})),
        insert(5, 4, 0)
      ],
      size: 5
    },
    {
      label: 'empty footer',
      changes: [create(1, dialogNode('Dialog', {title: '确认'})), insert(1, 0, 0), create(2, dialogNode('DialogFooter')), insert(2, 1, 0)],
      size: 2
    },
    {
      label: 'footer with text',
      changes: [create(1, dialogNode('Dialog', {title: '确认'})), insert(1, 0, 0), create(2, dialogNode('DialogFooter')), insert(2, 1, 0), create(3, dialogNode('Button', {label: '确定'})), insert(3, 2, 0), create(4, dialogNode('Text', {value: '说明'})), insert(4, 2, 1)],
      size: 4
    },
    {
      label: 'footer stack with text only',
      changes: [create(1, dialogNode('Dialog', {title: '确认'})), insert(1, 0, 0), create(2, dialogNode('DialogFooter')), insert(2, 1, 0), create(3, dialogNode('Stack')), insert(3, 2, 0), create(4, dialogNode('Text', {value: '说明'})), insert(4, 3, 0)],
      size: 4
    },
    {
      label: 'footer stack without button',
      changes: [create(1, dialogNode('Dialog', {title: '确认'})), insert(1, 0, 0), create(2, dialogNode('DialogFooter')), insert(2, 1, 0), create(3, dialogNode('Stack')), insert(3, 2, 0)],
      size: 3
    }
  ]
  for (const {label, changes} of invalid) {
    const tree = new StandardTree('page', () => true)
    assert.equal(tree.receive(packet(changes)).kind, 'resync', label)
    assert.equal(tree.size, 0, label)
    assert.ok(tree.rejection, label)
  }
})

test('a valid open Dialog rejects move and update repairs without publishing partial state', () => {
  const tree = new StandardTree('page', () => true)
  assert.equal(tree.receive(packet(validDialogChanges())).kind, 'ack')
  const before = tree.model(1)
  const beforeSize = tree.size
  const badMove = tree.receive(packet([create(7, dialogNode('Stack')), insert(7, 0, 1), move(1, 7, 0)], {full: false, sequence: 2, revision: '2', baseRevision: '1'}))
  assert.equal(badMove.kind, 'resync')
  assert.equal(tree.model(1), before)
  assert.equal(tree.size, beforeSize)
  tree.retry()
  const badUpdate = tree.receive(packet([create(8, dialogNode('Stack')), insert(8, 0, 1), create(9, dialogNode('DialogFooter')), insert(9, 0, 2), create(10, dialogNode('Button', {label: '孤立'})), insert(10, 9, 0)], {full: true, sequence: 2, revision: '2', baseRevision: '1'}))
  assert.equal(badUpdate.kind, 'resync')
  assert.equal(tree.model(1), before)
  assert.equal(tree.size, beforeSize)
})

test('Dialog dismiss can be listened as a legal event', () => {
  const tree = new StandardTree('page', () => true)
  assert.equal(tree.receive(packet(validDialogChanges())).kind, 'ack')
  const listened = tree.receive(packet([{kind: 'listen', node: 1, action: 'dismiss', event: 'dismiss'}], {full: false, sequence: 2, revision: '2', baseRevision: '1'}))
  assert.equal(listened.kind, 'ack')
  assert.equal(tree.row(1).actions.dismiss, 'dismiss')
})

test('Pressable accepts layout and decorative descendants and validates the complete subtree', () => {
  const valid = [
    create(1, dialogNode('Pressable', {label: '每日推荐', current: true})),
    insert(1, 0, 0),
    create(2, dialogNode('Stack', {direction: 'row', gap: 'small'})),
    insert(2, 1, 0),
    create(3, dialogNode('Artwork', {artwork: 'art', label: '封面'})),
    insert(3, 2, 0),
    create(4, dialogNode('Text', {value: '每日推荐'})),
    insert(4, 2, 1),
    create(5, dialogNode('Icon', {icon: {kind: 'host', id: 'play'}})),
    insert(5, 2, 2),
    create(6, dialogNode('Divider')),
    insert(6, 2, 3),
    create(7, dialogNode('Notice', {tone: 'info', message: '装饰提示'})),
    insert(7, 2, 4),
    create(8, dialogNode('Progress', {state: 'indeterminate', label: '加载进度'})),
    insert(8, 2, 5)
  ]
  const tree = new StandardTree('page', () => true)
  assert.equal(tree.receive(packet(valid)).kind, 'ack')
  assert.equal(tree.size, 8)
  assert.equal(tree.model(1).component, 'Pressable')
  assert.equal(tree.model(1).props.current, true)

  const fragmented = new StandardTree('page', () => true)
  assert.equal(fragmented.receive(packet(valid.slice(0, 5), {full: true, last: false, sequence: 1, revision: 'final'})).kind, 'ack')
  assert.equal(fragmented.size, 0)
  assert.equal(fragmented.receive(packet(valid.slice(5), {full: true, last: true, sequence: 2, revision: '2', baseRevision: 'final'})).kind, 'ack')
  assert.equal(fragmented.size, 8)
})

for (const [name, value, nested = false] of [
  ['Button', {component: 'Button', props: {label: '播放'}}],
  ['IconButton', {component: 'IconButton', props: {icon: {kind: 'host', id: 'play'}, label: '播放'}}],
  ['Input', {component: 'Input', props: {label: '搜索', value: ''}}],
  ['Tabs', {component: 'Tabs', props: {items: [{id: 'a', label: 'A'}], selected: 'a'}}],
  ['Menu', {component: 'Menu', props: {label: '更多', items: [{id: 'a', label: 'A'}]}}],
  ['Pressable', {component: 'Pressable', props: {label: '内层'}}],
  ['Status', {component: 'Status', props: {state: 'loading'}}],
  ['Button under Stack', {component: 'Button', props: {label: '嵌套'}}, true]
]) {
  test(`Pressable rejects nested interactive component: ${name}`, () => {
    const changes = [create(1, dialogNode('Pressable', {label: '卡片'})), insert(1, 0, 0)]
    if (nested) {
      changes.push(create(2, dialogNode('Stack')), insert(2, 1, 0), create(3, value), insert(3, 2, 0))
    } else {
      changes.push(create(2, value), insert(2, 1, 0))
    }
    const tree = new StandardTree('page', () => true)
    assert.equal(tree.receive(packet(changes)).kind, 'resync')
    assert.equal(tree.size, 0)
    assert.equal(tree.rejection?.code, 'invalid_argument')
    assert.equal(tree.rejection?.message, 'Pressable 不能包含交互子组件')
  })
}

test('Pressable rejects inserting or moving an interactive descendant into an existing Pressable', () => {
  const tree = new StandardTree('page', () => true)
  assert.equal(tree.receive(packet(validPressableChanges())).kind, 'ack')
  const prior = tree.model(1)
  const inserted = tree.receive(packet([create(4, dialogNode('Button', {label: '播放'})), insert(4, 2, 1)], {full: false, sequence: 2, revision: '2', baseRevision: '1'}))
  assert.equal(inserted.kind, 'resync')
  assert.equal(tree.model(1), prior)
  assert.equal(tree.size, 3)
})

function validPressableChanges() {
  return [create(1, dialogNode('Pressable', {label: '歌单'})), insert(1, 0, 0), create(2, dialogNode('Stack', {direction: 'column'})), insert(2, 1, 0), create(3, dialogNode('Text', {value: '歌单标题'})), insert(3, 2, 0)]
}

test('disabled and busy controls do not start actions while the lost replaceable baselines remain registered', () => {
  const changes = [
    create(1, dialogNode('Stack')),
    insert(1, 0, 0),
    create(2, dialogNode('Button', {label: '保存', busy: true})),
    insert(2, 1, 0),
    create(3, dialogNode('IconButton', {icon: {kind: 'host', id: 'play'}, label: '播放', busy: true})),
    insert(3, 1, 1),
    create(4, dialogNode('Pressable', {label: '推荐', disabled: true})),
    insert(4, 1, 2),
    create(5, dialogNode('Status', {state: 'error', message: '加载失败', busy: true, role: 'alert'})),
    insert(5, 1, 3),
    {kind: 'listen', node: 2, action: 'save', event: 'press'},
    {kind: 'listen', node: 3, action: 'play', event: 'press'},
    {kind: 'listen', node: 4, action: 'open', event: 'press'},
    {kind: 'listen', node: 4, action: 'open-twice', event: 'doublePress'},
    {kind: 'listen', node: 5, action: 'retry', event: 'retry'}
  ]
  const tree = new StandardTree('page', () => true)
  assert.equal(tree.receive(packet(changes)).kind, 'ack')
  assert.deepEqual(Object.keys(tree.row(2).actions), ['press'])
  assert.deepEqual(Object.keys(tree.row(3).actions), ['press'])
  assert.deepEqual(Object.keys(tree.row(5).actions), ['retry'])
  for (const [id, event] of [
    [2, 'press'],
    [3, 'press'],
    [4, 'press'],
    [4, 'doublePress'],
    [5, 'retry']
  ]) {
    assert.throws(() => tree.action(id, event), {code: 'stale_context'})
  }
  assert.equal(tree.receive(packet([{kind: 'unlisten', node: 4, event: 'doublePress'}], {full: false, sequence: 2, revision: '2', baseRevision: '1'})).kind, 'ack')
  assert.throws(() => tree.action(4, 'doublePress'), {code: 'stale_context'})
})

test('Progress validates counts in the tree and never registers a cancel action', () => {
  const validChanges = [create(1, dialogNode('Stack')), insert(1, 0, 0), create(2, dialogNode('Progress', {state: 'determinate', completed: 2, total: 5, label: '保存进度'})), insert(2, 1, 0)]
  const tree = new StandardTree('page', () => true)
  assert.equal(tree.receive(packet(validChanges)).kind, 'ack')
  assert.deepEqual(tree.row(2).actions, {})
  assert.throws(() => tree.action(2, 'cancel'), {code: 'stale_context'})
  const rejectedUpdate = tree.receive(packet([{kind: 'update', node: 2, value: dialogNode('Progress', {state: 'determinate', completed: 3, total: 2})}], {full: false, sequence: 2, revision: '2', baseRevision: '1'}))
  assert.equal(rejectedUpdate.kind, 'resync')
  assert.equal(tree.model(2).props.completed, 2)
  tree.retry()
  const listened = tree.receive(packet([{kind: 'listen', node: 2, action: 'cancel', event: 'cancel'}], {full: false, sequence: 2, revision: '2', baseRevision: '1'}))
  assert.equal(listened.kind, 'resync')
  assert.equal(tree.row(2).actions.cancel, undefined)
  tree.retry()
  for (const props of [
    {state: 'indeterminate', completed: 1, total: 2},
    {state: 'determinate', completed: 1},
    {state: 'indeterminate', cancellable: true},
    {state: 'indeterminate', cancelLabel: '取消'}
  ]) {
    const invalidTree = new StandardTree('page', () => true)
    const outcome = invalidTree.receive(packet([create(1, dialogNode('Stack')), insert(1, 0, 0), create(2, dialogNode('Progress', props)), insert(2, 1, 0)]))
    assert.equal(outcome.kind, 'resync')
    assert.equal(invalidTree.rejection?.code, 'invalid_argument')
    assert.equal(invalidTree.size, 0)
  }
})
