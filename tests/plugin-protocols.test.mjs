import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {readProjectManifest} from '../packages/plugin-tools/dist/project.mjs'
import test from 'node:test'
import {manifestResources, validateManifest, validateArgs, validateProtocolPayload, permissionsForCall, HOST_ICON_SLOTS, ICON_THEME_SLOTS, PROTOCOL_LIMITS, PROTOCOL_VERSIONS, STANDARD_COMPONENTS, STANDARD_UI_FEATURES} from '../packages/plugin-sdk/contract.mjs'
import {buildPluginArchive, readPluginArchive} from '../packages/plugin-tools/dist/archive.js'

const {protocols, limits, features, examples, manifestCases, resources} = JSON.parse(await readFile(new URL('./fixtures/ui-plugin/protocols.json', import.meta.url), 'utf8'))
const invalid = {code: 'invalid_argument'}
test('generated request, result and UI fixtures reject undeclared fields', () => {
  assert.deepEqual(PROTOCOL_VERSIONS, protocols)
  assert.deepEqual(PROTOCOL_LIMITS, limits)
  for (const [kind, value] of Object.entries(examples)) {
    assert.equal(validateProtocolPayload(kind, value), value)
    assert.throws(() => validateProtocolPayload(kind, {...value, unknown: true}), invalid)
  }
})
test('standard UI v2 advertises only the delivered primitives and feature tokens', () => {
  assert.equal(protocols['standard-ui'], 2)
  assert.deepEqual(features, [...STANDARD_UI_FEATURES])
  assert.deepEqual([...STANDARD_UI_FEATURES], ['standard-ui.layout', 'standard-ui.display', 'standard-ui.icons', 'standard-ui.input', 'standard-ui.overlay', 'standard-ui.controls', 'standard-ui.menu', 'standard-ui.timers', 'standard-ui.async-state'])
  assert.equal(HOST_ICON_SLOTS.length, 143)
  assert.equal(ICON_THEME_SLOTS.length, 152)
  for (const slot of ['calendar-days', 'x', 'chevron-down', 'list-music', 'more-horizontal']) assert.ok(HOST_ICON_SLOTS.includes(slot), slot)
  for (const slot of ['theme-system', ...Array.from({length: 8}, (_, index) => `folder-pattern-${index + 1}`)]) {
    assert.equal(HOST_ICON_SLOTS.includes(slot), false, slot)
    assert.equal(ICON_THEME_SLOTS.includes(slot), true, slot)
  }
  assert.ok(features.every(token => token.startsWith('standard-ui.')))
  for (const name of ['Stack', 'Grid', 'Text', 'Input', 'Divider', 'Surface', 'Notice', 'Badge', 'Icon', 'IconButton', 'Pressable', 'Progress', 'Status', 'Dialog', 'DialogFooter']) {
    assert.equal(Object.hasOwn(STANDARD_COMPONENTS, name), true)
  }
  for (const name of ['Card', 'Sheet', 'Image', 'ListItem', 'MediaTile']) {
    assert.equal(Object.hasOwn(STANDARD_COMPONENTS, name), false)
  }
  assert.equal(STANDARD_COMPONENTS.Surface.children, true)
  assert.equal(STANDARD_COMPONENTS.Notice.children, true)
  assert.equal(STANDARD_COMPONENTS.Divider.children, false)
  assert.equal(STANDARD_COMPONENTS.Badge.children, false)
  assert.equal(STANDARD_COMPONENTS.Icon.children, false)
  assert.equal(STANDARD_COMPONENTS.Input.children, false)
  assert.deepEqual([...STANDARD_COMPONENTS.Input.events], ['input', 'submit', 'clear'])
  assert.equal(STANDARD_COMPONENTS.Dialog.children, true)
  assert.equal(STANDARD_COMPONENTS.DialogFooter.children, true)
  assert.deepEqual([...STANDARD_COMPONENTS.Dialog.events], ['dismiss'])
  assert.deepEqual([...STANDARD_COMPONENTS.DialogFooter.events], [])
})

test('Dialog and DialogFooter validate their reviewed props and expose only the void dismiss event', () => {
  const node = (component, props) => validateProtocolPayload('StandardNode', {component, props})
  const reject = (component, props) => assert.throws(() => node(component, props), invalid)
  for (const props of [
    {title: '编辑队列'},
    {title: '确认删除', description: '删除后无法恢复', presentation: 'auto', dismissible: true, scroll: 'body'},
    {title: '详情', presentation: 'dialog', dismissible: false, scroll: 'panel'},
    {title: '筛选', presentation: 'sheet', description: '选择要显示的歌曲'},
    {title: 'x'.repeat(512), description: 'y'.repeat(512)}
  ])
    node('Dialog', props)
  node('DialogFooter', {})
  reject('Dialog', {})
  reject('Dialog', {title: ''})
  reject('Dialog', {title: 'x'.repeat(513)})
  reject('Dialog', {title: '确认', description: ''})
  reject('Dialog', {title: '确认', description: 'x'.repeat(513)})
  reject('Dialog', {title: '确认', presentation: 'popover'})
  reject('Dialog', {title: '确认', dismissible: 'yes'})
  reject('Dialog', {title: '确认', scroll: 'content'})
  for (const field of ['trusted', 'zIndex', 'portal', 'className', 'style', 'raise', 'width', 'unknown']) {
    reject('Dialog', {title: '确认', [field]: true})
  }
  reject('DialogFooter', {unknown: true})
  reject('DialogFooter', {children: []})
})

test('controls and menu extend legacy props with strict icons, typed variants and checked items', () => {
  const node = (component, props) => validateProtocolPayload('StandardNode', {component, props})
  const accept = (component, props) => assert.deepEqual(node(component, props), {component, props})
  const rejectNode = (component, props) => assert.throws(() => node(component, props), invalid)

  for (const props of [
    {label: '播放'},
    {label: '播放', icon: {kind: 'host', id: 'calendar'}, tone: 'secondary', disabled: true},
    {label: '保存', variant: 'default', size: 'compact', full: true, busy: true, accessibleLabel: '保存到歌单'},
    {label: '保存', variant: 'primary', size: 'default'},
    {label: '取消', variant: 'secondary'},
    {label: '更多', variant: 'ghost'},
    {label: '删除', variant: 'danger', icon: {kind: 'plugin', id: 'trash-mark'}},
    {label: '旧危险', tone: 'danger'},
    {label: '旧强调', tone: 'accent'},
    {label: '旧主操作', tone: 'primary'}
  ])
    accept('Button', props)
  for (const props of [
    {},
    {label: ''},
    {label: 'x'.repeat(513)},
    {label: '保存', variant: 'brand'},
    {label: '保存', tone: 'default'},
    {label: '保存', size: 'large'},
    {label: '保存', full: 'yes'},
    {label: '保存', busy: 1},
    {label: '保存', accessibleLabel: ''},
    {label: '保存', accessibleLabel: 'x'.repeat(513)},
    {label: '保存', unknown: true},
    {label: '保存', icon: {kind: 'host'}}
  ])
    rejectNode('Button', props)

  for (const props of [
    {icon: {kind: 'host', id: 'play'}, label: '播放'},
    {icon: {kind: 'host', id: 'more-horizontal'}, label: '更多操作', tone: 'default', disabled: true},
    {icon: {kind: 'plugin', id: 'mark'}, label: '收藏', tone: 'ghost', size: 'compact', busy: true},
    {icon: {kind: 'host', id: 'trash'}, label: '删除歌曲', tone: 'danger', size: 'default'}
  ])
    accept('IconButton', props)
  for (const props of [
    {},
    {label: '播放'},
    {icon: {kind: 'host', id: 'play'}},
    {icon: {kind: 'host', id: 'play'}, label: ''},
    {icon: {kind: 'host', id: 'play'}, label: 'x'.repeat(513)},
    {icon: {kind: 'host', id: 'play'}, label: '播放', tone: 'primary'},
    {icon: {kind: 'host', id: 'play'}, label: '播放', size: 'large'},
    {icon: {kind: 'host', id: 'play'}, label: '播放', disabled: 'yes'},
    {icon: {kind: 'host', id: 'play'}, label: '播放', busy: 'no'},
    {icon: {kind: 'host', id: 'play'}, label: '播放', unknown: true},
    {icon: {kind: 'host', id: 'calendar'}, label: '播放'},
    {icon: {kind: 'host', id: 'theme-system'}, label: '播放'},
    {icon: {kind: 'plugin'}, label: '播放'},
    {icon: {kind: 'other', id: 'play'}, label: '播放'}
  ])
    rejectNode('IconButton', props)

  for (const props of [{label: '每日推荐'}, {label: '每日推荐', disabled: true}, {label: '每日推荐', current: true, disabled: false}]) accept('Pressable', props)
  for (const props of [{}, {label: ''}, {label: 'x'.repeat(513)}, {label: '每日推荐', disabled: 'true'}, {label: '每日推荐', current: 1}, {label: '每日推荐', className: 'x'}, {label: '每日推荐', ariaLabel: '每日推荐'}, {label: '每日推荐', unknown: true}]) rejectNode('Pressable', props)

  const legacyMenu = {label: '更多操作', items: [{id: 'play', label: '播放', icon: {kind: 'host', id: 'calendar'}, disabled: true}]}
  accept('Menu', legacyMenu)
  accept('Menu', {
    label: '播放选项',
    title: '播放选项',
    description: '选择播放方式',
    trigger: {icon: {kind: 'host', id: 'more-horizontal'}, label: '选项', iconOnly: false},
    items: [
      {id: 'play', label: '立即播放', description: '加入当前队列并播放', tone: 'default', checked: false},
      {id: 'next', label: '下一首播放', icon: {kind: 'plugin', id: 'queue-mark'}, tone: 'danger', checked: true}
    ]
  })
  accept('Menu', {label: '更多操作', trigger: {icon: {kind: 'host', id: 'play'}, iconOnly: true}, items: [{id: 'play', label: '播放'}]})
  for (const props of [
    {},
    {label: '更多操作'},
    {label: '更多操作', items: []},
    {label: '更多操作', items: Array.from({length: 33}, (_, index) => ({id: 'i' + index, label: '项目'}))},
    {label: '更多操作', items: [{id: 'play'}]},
    {label: '更多操作', items: [{label: '播放'}]},
    {label: '更多操作', items: [{id: 'play', label: '播放', description: ''}]},
    {label: '更多操作', items: [{id: 'play', label: '播放', description: 'x'.repeat(513)}]},
    {label: '更多操作', items: [{id: 'play', label: '播放', tone: 'warning'}]},
    {label: '更多操作', items: [{id: 'play', label: '播放', checked: 'yes'}]},
    {label: '更多操作', items: [{id: 'play', label: '播放', unknown: true}]},
    {label: '更多操作', title: ''},
    {label: '更多操作', description: ''},
    {label: '更多操作', items: [{id: 'play', label: '播放'}], trigger: {label: ''}},
    {label: '更多操作', items: [{id: 'play', label: '播放'}], trigger: {iconOnly: 'yes'}},
    {label: '更多操作', items: [{id: 'play', label: '播放'}], trigger: {icon: {kind: 'host', id: 'calendar'}}},
    {label: '更多操作', items: [{id: 'play', label: '播放'}], trigger: {icon: {kind: 'host', id: 'theme-system'}}},
    {label: '更多操作', items: [{id: 'play', label: '播放'}], trigger: {unknown: true}},
    {label: '更多操作', items: [{id: 'play', label: '播放'}], unknown: true}
  ])
    rejectNode('Menu', props)

  assert.deepEqual([...STANDARD_COMPONENTS.Button.events], ['press', 'cancel'])
  assert.equal(STANDARD_COMPONENTS.Button.children, false)
  assert.deepEqual([...STANDARD_COMPONENTS.IconButton.events], ['press', 'cancel'])
  assert.equal(STANDARD_COMPONENTS.IconButton.children, false)
  assert.deepEqual([...STANDARD_COMPONENTS.Pressable.events], ['press', 'doublePress'])
  assert.equal(STANDARD_COMPONENTS.Pressable.children, true)
  assert.deepEqual([...STANDARD_COMPONENTS.Menu.events], ['select'])
  assert.equal(STANDARD_COMPONENTS.Menu.children, false)
})

test('Status extensions and Progress use closed props and cancel stays unpublished', () => {
  const node = (component, props) => validateProtocolPayload('StandardNode', {component, props})
  const accept = (component, props) => assert.deepEqual(node(component, props), {component, props})
  const rejectNode = (component, props) => assert.throws(() => node(component, props), invalid)

  accept('Status', {state: 'loading'})
  accept('Status', {state: 'empty', message: '暂无歌曲'})
  accept('Status', {state: 'error', message: '加载失败', busy: true, role: 'alert'})
  accept('Status', {state: 'stale', message: '等待刷新', busy: false, role: 'status'})
  accept('Status', {state: 'ready', message: '已同步', role: 'status'})
  for (const props of [{}, {state: 'idle'}, {state: 'error', message: ''}, {state: 'error', message: 'x'.repeat(513)}, {state: 'error', busy: 'yes'}, {state: 'error', role: 'note'}, {state: 'error', tone: 'danger'}, {state: 'error', unknown: true}]) {
    rejectNode('Status', props)
  }

  for (const props of [
    {},
    {state: 'idle'},
    {state: 'idle', completed: 0, total: 1},
    {state: 'idle', completed: 2, total: 4, label: '已暂停', message: '等待继续'},
    {state: 'indeterminate'},
    {state: 'indeterminate', label: '匹配进度', message: '正在匹配'},
    {state: 'determinate', completed: 0, total: 1},
    {state: 'determinate', completed: 10, total: 10, label: '保存进度', message: '已完成'},
    {completed: 3, total: 10},
    {state: 'idle', label: '等待', message: '尚未开始'},
    {state: 'determinate', completed: 2147483647, total: 2147483647, label: 'x'.repeat(512), message: 'y'.repeat(512)}
  ]) {
    accept('Progress', props)
  }
  for (const props of [
    {state: 'complete'},
    {state: 'determinate'},
    {state: 'determinate', completed: 3},
    {state: 'determinate', total: 10},
    {state: 'determinate', completed: 11, total: 10},
    {state: 'determinate', completed: 1, total: 0},
    {state: 'indeterminate', completed: 0, total: 1},
    {state: 'idle', completed: 1},
    {completed: 3},
    {total: 3},
    {completed: 4, total: 3},
    {completed: -1, total: 3},
    {completed: 1.5, total: 3},
    {completed: 3, total: 2.5},
    {completed: 3, total: 2147483648},
    {state: 'indeterminate', label: ''},
    {state: 'indeterminate', message: ''},
    {state: 'indeterminate', label: 'x'.repeat(513)},
    {state: 'indeterminate', message: 'x'.repeat(513)},
    {state: 'indeterminate', cancellable: true},
    {state: 'indeterminate', cancelLabel: '取消'},
    {state: 'determinate', completed: 1, total: 2, cancel: true},
    {state: 'indeterminate', role: 'progressbar'},
    {state: 'indeterminate', unknown: true}
  ]) {
    rejectNode('Progress', props)
  }
  assert.deepEqual([...STANDARD_COMPONENTS.Status.events], ['retry', 'refresh'])
  assert.deepEqual([...STANDARD_COMPONENTS.Progress.events], [])
  assert.equal(STANDARD_COMPONENTS.Status.children, false)
  assert.equal(STANDARD_COMPONENTS.Progress.children, false)
})

test('Button and IconButton publish shared cancelLabel validation and Progress rejects cancel fields', () => {
  const node = (component, props) => validateProtocolPayload('StandardNode', {component, props})
  for (const component of ['Button', 'IconButton']) {
    const base = component === 'Button' ? {label: '保存'} : {label: '保存', icon: {kind: 'host', id: 'x'}}
    for (const props of [
      {...base, cancellable: true},
      {...base, cancellable: false},
      {...base, cancellable: true, cancelLabel: '停止'},
      {...base, cancellable: true, cancelLabel: ' 停止 '},
      {...base, cancellable: true, cancelLabel: '取消 😀'},
      {...base, cancelLabel: 'a\u200db'},
      {...base, sourceEntryId: 'entry-a', cancellable: true, cancelLabel: 'x'.repeat(64)}
    ]) {
      assert.deepEqual(node(component, {...props}), {component, props})
    }
    for (const label of ['', ' ', '  ', '\u0000', 'a\nb', '\u2028', '\u2029', '\ud800', 'a\u200bb', 'a\u2060b', 'x'.repeat(65), 'a\tb']) {
      assert.throws(() => node(component, {...base, cancelLabel: label}), invalid, label)
    }
    for (const props of [
      {...base, cancellable: 'yes'},
      {...base, sourceEntryId: ''},
      {...base, sourceEntryId: 'x'.repeat(513)},
      {...base, cancel: true}
    ]) {
      assert.throws(() => node(component, props), invalid)
    }
  }
  assert.throws(() => node('Pressable', {label: '行', cancellable: true}), invalid)
  assert.throws(() => node('Pressable', {label: '行', cancelLabel: '停止'}), invalid)
  assert.throws(() => node('Progress', {state: 'indeterminate', cancelLabel: '停止'}), invalid)
})

test('standard UI layout, display and icon primitives validate their typed props', () => {
  const node = (component, props) => validateProtocolPayload('StandardNode', {component, props})
  for (const [component, props] of [
    ['Stack', {}],
    ['Stack', {direction: 'row', gap: 'large', padding: 'small', align: 'stretch', justify: 'between', wrap: true, grow: false}],
    ['Grid', {columns: 3, gap: 'small', align: 'center'}],
    ['Grid', {minColumnWidth: 180, gap: 'none', align: 'end'}],
    ['Text', {value: ''}],
    ['Text', {value: '正文', tone: 'secondary', lines: 8, variant: 'caption', weight: 'semibold', align: 'center', nowrap: true, headingLevel: 2}],
    ['Text', {value: '标题', variant: 'heading', weight: 'bold', headingLevel: 4}],
    ['Text', {value: '12月17日', variant: 'display', semantic: 'time', accessibleLabel: '2026年12月17日 星期四'}],
    ['Text', {value: '每日推荐', variant: 'eyebrow', tone: 'accent'}],
    ['Divider', {}],
    ['Divider', {orientation: 'vertical'}],
    ['Surface', {}],
    ['Surface', {variant: 'plain'}],
    ['Surface', {variant: 'card', padding: 'large'}],
    ['Surface', {variant: 'group', padding: 'none'}],
    ['Surface', {variant: 'featured', padding: 'medium'}],
    ['Surface', {variant: 'inset'}],
    ['Surface', {variant: 'accent', padding: 'small'}],
    ['Notice', {tone: 'info'}],
    ['Notice', {tone: 'success', title: '完成', message: '已同步'}],
    ['Notice', {tone: 'warning', icon: {kind: 'host', id: 'triangle-alert'}}],
    ['Notice', {tone: 'error', icon: {kind: 'plugin', id: 'mark'}}],
    ['Badge', {label: '默认'}],
    ['Badge', {label: '精选', tone: 'neutral', variant: 'outline'}],
    ['Badge', {label: '成功', tone: 'success', icon: {kind: 'host', id: 'circle-check'}, variant: 'solid'}],
    ['Badge', {label: '提示', tone: 'accent', variant: 'soft'}],
    ['Badge', {label: '信息', tone: 'info'}],
    ['Badge', {label: '警告', tone: 'warning'}],
    ['Badge', {label: '危险', tone: 'danger'}],
    ['Icon', {icon: {kind: 'host', id: 'play'}}],
    ['Icon', {icon: {kind: 'plugin', id: 'mark'}, label: '收藏', size: 'small', tone: 'secondary'}],
    ['Icon', {icon: {kind: 'host', id: 'info'}, label: '说明', size: 'medium', tone: 'primary'}],
    ['Icon', {icon: {kind: 'host', id: 'triangle-alert'}, label: '警告', size: 'large', tone: 'danger'}],
    ['Icon', {icon: {kind: 'host', id: 'circle-check'}, tone: 'accent'}],
    ['Icon', {icon: {kind: 'host', id: 'calendar-days'}, size: 'medium'}],
    ['Icon', {icon: {kind: 'plugin', id: 'custom-slot'}, label: '自定义'}]
  ]) {
    node(component, props)
  }

  const rejectNode = (component, props) => assert.throws(() => node(component, props), invalid)
  rejectNode('Stack', {align: 'middle'})
  rejectNode('Stack', {justify: 'around'})
  rejectNode('Stack', {wrap: 'yes'})
  rejectNode('Stack', {grow: 1})
  rejectNode('Stack', {gap: 'huge'})
  rejectNode('Stack', {padding: 'compact'})
  rejectNode('Stack', {direction: 'row', unknown: true})
  rejectNode('Grid', {columns: 0})
  rejectNode('Grid', {columns: 13})
  rejectNode('Grid', {columns: 3, align: 'top'})
  rejectNode('Grid', {minColumnWidth: 79})
  rejectNode('Grid', {minColumnWidth: 601})
  rejectNode('Grid', {minColumnWidth: 180, align: 'middle'})
  rejectNode('Text', {value: 'x', tone: 'muted'})
  rejectNode('Text', {value: 'x', lines: 0})
  rejectNode('Text', {value: 'x', lines: 9})
  rejectNode('Text', {value: 'x', variant: 'secondary'})
  rejectNode('Text', {value: 'x', weight: 'heavy'})
  rejectNode('Text', {value: 'x', align: 'justify'})
  rejectNode('Text', {value: 'x', nowrap: 'true'})
  rejectNode('Text', {value: 'x', headingLevel: 1})
  rejectNode('Text', {value: 'x', headingLevel: 5})
  rejectNode('Text', {value: 'x', semantic: 'date'})
  rejectNode('Text', {value: 'x', accessibleLabel: ''})
  rejectNode('Text', {value: 'x', accessibleLabel: '说'.repeat(513)})
  rejectNode('Text', {value: 'x', unknown: true})
  rejectNode('Divider', {orientation: 'diagonal'})
  rejectNode('Divider', {unknown: true})
  rejectNode('Surface', {variant: 'glass'})
  rejectNode('Surface', {padding: 'huge'})
  rejectNode('Surface', {variant: 'card', unknown: true})
  rejectNode('Notice', {})
  rejectNode('Notice', {tone: 'neutral'})
  rejectNode('Notice', {tone: 'info', title: ''})
  rejectNode('Notice', {tone: 'info', message: ''})
  rejectNode('Notice', {tone: 'info', icon: {kind: 'plugin'}})
  rejectNode('Notice', {tone: 'info', icon: {kind: 'other', id: 'x'}})
  rejectNode('Notice', {tone: 'info', unknown: true})
  rejectNode('Badge', {})
  rejectNode('Badge', {label: ''})
  rejectNode('Badge', {label: '新', tone: 'brand'})
  rejectNode('Badge', {label: '新', variant: 'ghost'})
  rejectNode('Badge', {label: '新', icon: {kind: 'host'}})
  rejectNode('Badge', {label: '新', unknown: true})
  rejectNode('Icon', {})
  rejectNode('Icon', {icon: {kind: 'host', id: 'play'}, label: ''})
  rejectNode('Icon', {icon: {kind: 'host', id: 'play'}, label: '标'.repeat(161)})
  rejectNode('Icon', {icon: {kind: 'host', id: 'play'}, size: 'xlarge'})
  rejectNode('Icon', {icon: {kind: 'host', id: 'play'}, tone: 'neutral'})
  rejectNode('Icon', {icon: {kind: 'host', id: 'play'}, unknown: true})
  rejectNode('Icon', {icon: {kind: 'host', id: 'calendar'}})
  rejectNode('Icon', {icon: {kind: 'host', id: 'more'}})
  rejectNode('Badge', {label: '新', icon: {kind: 'host', id: 'list'}})
  rejectNode('Notice', {tone: 'info', icon: {kind: 'host', id: 'close'}})
  rejectNode('Icon', {icon: {kind: 'host', id: 'theme-system'}})
  rejectNode('Icon', {icon: {kind: 'host', id: 'folder-pattern-1'}})
})

test('controlled Input validates every reviewed property and the shared maxLength bound', () => {
  const input = props => validateProtocolPayload('StandardNode', {component: 'Input', props})
  const rejectInput = props => assert.throws(() => input(props), invalid)
  for (const props of [
    {label: '搜索', value: ''},
    {label: '搜索', value: '关键词', placeholder: '输入歌名', disabled: false, labelPosition: 'hidden'},
    {
      label: '搜索',
      value: '关键词',
      placeholder: '输入歌名',
      disabled: false,
      labelPosition: 'above',
      resetKey: 'r1',
      maxLength: 4096,
      clearable: true,
      leadingIcon: {kind: 'host', id: 'search'},
      autofocus: true,
      description: '按歌名搜索',
      invalid: true,
      inputMode: 'search',
      enterKeyHint: 'search',
      autoComplete: 'off',
      draftOwner: 'plugin'
    },
    {label: '数量', value: '12', resetKey: 0, maxLength: 0, inputMode: 'numeric', enterKeyHint: 'go', autoComplete: 'on'},
    {label: '关键词', value: 'abcd', resetKey: 2147483647, maxLength: 4, inputMode: 'text', enterKeyHint: 'send', clearable: false, invalid: false, autofocus: false},
    {label: '搜索', value: '', resetKey: 'k'.repeat(160), leadingIcon: {kind: 'plugin', id: 'mark'}, enterKeyHint: 'done'},
    {label: '搜索', value: 'x'.repeat(4096), maxLength: 4096},
    {label: '搜索', value: 'x'.repeat(4096), maxLength: 0}
  ]) {
    assert.deepEqual(input(props), {component: 'Input', props})
  }
  for (const props of [
    {label: '搜索', value: '', style: 'color:red'},
    {label: '搜索', value: '', ariaLabel: '搜索'},
    {label: '搜索', value: '', labelPosition: 'inline'},
    {label: '搜索', value: '', draftOwner: 'browser'},
    {label: '搜索', value: '', draftOwner: true},
    {label: '搜索', value: '', resetKey: ''},
    {label: '搜索', value: '', resetKey: 'k'.repeat(161)},
    {label: '搜索', value: '', resetKey: -1},
    {label: '搜索', value: '', resetKey: 1.5},
    {label: '搜索', value: '', resetKey: 2147483648},
    {label: '搜索', value: '', resetKey: true},
    {label: '搜索', value: '', maxLength: -1},
    {label: '搜索', value: '', maxLength: 4097},
    {label: '搜索', value: '', maxLength: 2.5},
    {label: '搜索', value: '', maxLength: '4'},
    {label: '搜索', value: '', inputMode: 'decimal'},
    {label: '搜索', value: '', enterKeyHint: 'next'},
    {label: '搜索', value: '', autoComplete: 'email'},
    {label: '搜索', value: '', description: ''},
    {label: '搜索', value: '', description: '说'.repeat(513)},
    {label: '搜索', value: '', leadingIcon: {kind: 'host'}},
    {label: '搜索', value: '', leadingIcon: {kind: 'host', id: 'theme-system'}},
    {label: '搜索', value: '', leadingIcon: {kind: 'host', id: 'not-a-slot'}},
    {label: '搜索', value: '', leadingIcon: {kind: 'other', id: 'search'}},
    {label: '搜索', value: 'x'.repeat(4097)},
    {label: '搜索', value: '12345', maxLength: 4},
    {label: '搜索', value: '关键词', maxLength: 2}
  ]) {
    rejectInput(props)
  }
})

test('listener changes accept camelCase component events used by Pressable and track rows', () => {
  const batch = event => ({page: 'p', sequence: 1, revision: '1', baseRevision: '0', changes: [{kind: 'listen', node: 1, event, action: 'a1'}]})
  for (const event of ['press', 'doublePress', 'selectVideo']) validateProtocolPayload('StandardBatch', batch(event))
  validateProtocolPayload('StandardBatch', {page: 'p', sequence: 1, revision: '1', baseRevision: '0', changes: [{kind: 'unlisten', node: 1, event: 'doublePress'}]})
  for (const event of ['DoublePress', 'double.press', '', 'x'.repeat(65)]) assert.throws(() => validateProtocolPayload('StandardBatch', batch(event)), invalid)
})

test('only host controlled sources, component properties and events cross the bridge', () => {
  const reject = (type, value) => assert.throws(() => validateProtocolPayload(type, value), invalid)
  reject('ResolveResult', {kind: 'source', source: {provider: 'bilibili', url: 'https://example.test/track'}})
  reject('ResolveResult', {kind: 'candidates', items: [{kind: 'track', track: 'ref', url: 'https://example.test/track'}]})
  reject('BrowseResult', {...examples.BrowseResult, items: Array(limits.pageEntries + 1).fill(examples.BrowseResult.items[0])})
  reject('StandardNode', {component: 'Text', props: {value: 'abc', style: 'color:red'}})
  reject('StandardNode', {component: 'Button', props: {label: 'abc', onClick: 'run()'}})
  validateProtocolPayload('StandardNode', {component: 'Input', props: {label: '搜索', value: '', labelPosition: 'above'}})
  validateProtocolPayload('StandardNode', {component: 'Input', props: {label: '搜索', value: 'abc', maxLength: 3, clearable: true}})
  reject('StandardNode', {component: 'Input', props: {label: '搜索', value: '', explicit: undefined}})
  reject('StandardNode', {component: 'Input', props: {label: '搜索', value: '', labelPosition: 'inline'}})
  reject('StandardNode', {component: 'Input', props: {label: '搜索', value: 'abcd', maxLength: 3}})
  validateProtocolPayload('StandardNode', {component: 'Grid', props: {columns: 3}})
  validateProtocolPayload('StandardNode', {component: 'Grid', props: {minColumnWidth: 180}})
  reject('StandardNode', {component: 'Grid', props: {columns: 3, minColumnWidth: 180}})
  reject('StandardNode', {component: 'Grid', props: {}})
  reject('StandardNode', {component: 'Grid', props: {minColumnWidth: 79}})
  reject('StandardNode', {component: 'Grid', props: {minColumnWidth: 601}})
  reject('StandardNode', {component: 'iframe', props: {}})
  reject('StandardBatch', {...examples.StandardBatch, changes: [{kind: 'remove', node: 0}]})
  reject('QueueEntry', {...examples.QueueEntries.items[0], status: 'ready'})
  reject('QueueEntry', {...examples.QueueEntries.items[0], track: 'ref'})
  reject('constructor', {})
})
test('list playback, read and queue editing use independent permissions and revisions', () => {
  const play = examples.PlayListRequest
  const edit = {revision: 'r1', edit: examples.QueueEntryEdit}
  for (const [method, args, name] of [
    ['player.playList', [play], 'player.control'],
    ['player.getQueueEntries', [], 'player.read'],
    ['player.editQueue', [edit], 'player.queue.write']
  ]) {
    validateArgs(method, args)
    assert.deepEqual(permissionsForCall(method, args), [name])
  }
  assert.throws(() => validateArgs('player.playList', [{snapshot: 's'}]), invalid)
  assert.throws(() => validateArgs('player.editQueue', [{edit: edit.edit}]), invalid)
  assert.throws(() => validateArgs('player.editQueue', [{...edit, edit: {kind: 'addList', snapshot: 's'}}]), invalid)
})
test('new projects must use supported slots even when old archives are readable', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bm-icon-'))
  t.after(() => rm(dir, {recursive: true, force: true}))
  const legacy = manifestCases.filter(item => item.legacyHostIcon)
  assert.ok(legacy.length >= 4)
  for (const {manifest, legacyHostIcon} of legacy) {
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
    await assert.rejects(readProjectManifest(dir), {...invalid, message: 'Unknown host icon slot: ' + legacyHostIcon})
  }
})
for (const {id, manifest, error} of manifestCases) {
  test('shared manifest and archive case ' + id, () => {
    if (error === 'invalid_argument') assert.throws(() => validateManifest(manifest), invalid)
    else assert.equal(validateManifest(manifest), manifest)
    const files = Object.entries({'manifest.json': JSON.stringify(manifest), ...resources}).map(([key, content]) => [key, Buffer.from(content)])
    if (error) {
      assert.throws(() => buildPluginArchive(files), error === 'invalid_argument' ? invalid : /Missing plugin package resource|Unknown vector icon/)
      return
    }
    assert.deepEqual(readPluginArchive(buildPluginArchive(files)).manifest, manifest)
    if (id === 'standard') assert.deepEqual(manifestResources(manifest), ['code/main.js', 'code/ui.js'])
    if (id === 'mixed') assert.deepEqual(manifestResources(manifest), ['code/main.js', 'code/ui.js', 'views/home.html'])
  })
}

test('batch bytes include UTF-8 expansion, and list identity follows occurrences', () => {
  const change = {kind: 'text', node: 1, value: '歌'.repeat(4000)}
  assert.throws(() => validateProtocolPayload('StandardBatch', {...examples.StandardBatch, changes: Array(6).fill(change)}), {code: 'limit_exceeded'})
  validateProtocolPayload('StandardBatch', {...examples.StandardBatch, changes: Array(5).fill(change)})
  const item = examples.BrowseResult.items[0]
  const page = {...examples.BrowseResult, items: [item, {...item, sourceEntryId: 'row-8'}]}
  assert.throws(() => validateProtocolPayload('BrowseResult', page), invalid)
  validateProtocolPayload('BrowseResult', {...page, total: 2})
  assert.throws(() => validateProtocolPayload('BrowseResult', {...page, total: 2, items: [item, item]}), invalid)
})
