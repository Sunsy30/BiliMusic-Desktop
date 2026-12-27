import {docTextIssue} from '../doc-quality.mjs'

// Declarative wire shapes shared by the SDK, host and testkit. References
// must point backwards so construction is bounded even for malformed input.
export const minimumApp = '0.6.0'
export const protocols = {'bilimusic.content.browse': 1, 'bilimusic.content.resolve': 1, 'standard-ui': 2, 'standard-navigation': 1, 'player.queue-entries': 1}
export const limits = {pageEntries: 200, batchBytes: 65536, unacknowledged: 4, nodes: 4096, depth: 32, icons: 64, navigationDepth: 8, navigationBytes: 131072}
export const standardUiFeatures = ['standard-ui.layout', 'standard-ui.display', 'standard-ui.icons', 'standard-ui.input', 'standard-ui.overlay', 'standard-ui.controls', 'standard-ui.menu', 'standard-ui.timers', 'standard-ui.async-state']
// Theme mapping slots stay stable for extension icon themes; the host icon
// reference whitelist excludes slots that only themes resolve.
export const iconThemeSlots = [
  'activity',
  'album',
  'arrow-down',
  'arrow-down-to-line',
  'arrow-down-up',
  'arrow-left',
  'arrow-right',
  'arrow-up',
  'arrow-up-circle',
  'arrow-up-down',
  'arrow-up-from-line',
  'arrow-up-right',
  'audio-lines',
  'bookmark',
  'bookmark-plus',
  'calendar-days',
  'captions',
  'chart-no-axes-column',
  'chart-no-axes-column-increasing',
  'check',
  'chevron-down',
  'chevron-left',
  'chevron-right',
  'chevron-up',
  'circle-alert',
  'circle-check',
  'clipboard-paste',
  'clock',
  'cloud',
  'columns2',
  'copy',
  'disc',
  'download',
  'expand',
  'external-link',
  'eye',
  'eye-off',
  'file-audio',
  'file-text',
  'filter',
  'flame',
  'folder',
  'folder-heart',
  'folder-input',
  'folder-open',
  'folder-pattern-1',
  'folder-pattern-2',
  'folder-pattern-3',
  'folder-pattern-4',
  'folder-pattern-5',
  'folder-pattern-6',
  'folder-pattern-7',
  'folder-pattern-8',
  'folder-output',
  'folder-plus',
  'folder-sync',
  'gauge',
  'globe',
  'grip-horizontal',
  'grip-vertical',
  'hard-drive',
  'headphones',
  'heart',
  'history',
  'home',
  'image',
  'image-plus',
  'info',
  'keyboard',
  'languages',
  'layers',
  'library',
  'link2',
  'list-checks',
  'list-music',
  'list-ordered',
  'list-plus',
  'list-tree',
  'list-video',
  'loader',
  'locate-fixed',
  'lock',
  'log-in',
  'log-out',
  'maximize',
  'menu',
  'message-circle',
  'message-square-plus',
  'message-square-text',
  'minimize',
  'minus',
  'monitor',
  'monitor-play',
  'moon',
  'more-horizontal',
  'more-vertical',
  'move',
  'music',
  'palette',
  'panel-bottom-close',
  'pause',
  'pencil',
  'picture-in-picture',
  'play',
  'plus',
  'power',
  'puzzle',
  'qr-code',
  'radio',
  'refresh',
  'repeat',
  'repeat-1',
  'rotate-ccw',
  'rotate-cw',
  'scan-search',
  'search',
  'search-x',
  'send',
  'settings',
  'settings2',
  'shapes',
  'share',
  'shield-check',
  'shuffle',
  'skip-back',
  'skip-forward',
  'sliders',
  'smartphone',
  'smile',
  'sparkles',
  'square',
  'square-check',
  'star',
  'sun',
  'theme-system',
  'timer',
  'trash',
  'triangle-alert',
  'tv',
  'tv-minimal-play',
  'type',
  'unlink2',
  'unlock',
  'user',
  'user-minus',
  'user-plus',
  'volume',
  'volume-x',
  'wand-sparkles',
  'waves',
  'x',
  'zap'
]
const themeOnlyIconSlots = new Set(['theme-system', ...Array.from({length: 8}, (_, index) => `folder-pattern-${index + 1}`)])
export const hostIconSlots = iconThemeSlots.filter(slot => !themeOnlyIconSlots.has(slot))
const choice = (...values) => ({values})
const list = (items, max, min = 0) => ({items, min, max})
const object = (required, optional = {}) => ({required, optional})
const union = (...variants) => ({variants})
const refine = (shape, rule) => ({...shape, rule})
const text = (max = 512, min = 1) => ({text: max, min})
const cancelLabel = {text: 64, min: 1, rule: 'cancelLabel'}
const count = (max = Number.MAX_SAFE_INTEGER, min = 0) => ({integer: max, min})
const num = (min, max) => ({number: {min, max}})
const windowColor = {color: true}
const signedCount = (min, max) => ({integer: max, min})
const id = 'localId'
const ref = 'handle'
const flag = 'bool'
const cancelProps = {cancellable: flag, cancelLabel}
const revision = ref
const name = text(160)
const skeleton = choice('list', 'detail', 'grid')
const presentation = choice('page', 'panel', 'dialog')
const position = union(choice('next', 'last'), count())
const icon = 'IconReference'
// v1 sent arbitrary local slot names. Current authors still see the strict IconReference type.
const legacyIcon = 'legacyIcon'
const space = choice('none', 'small', 'medium', 'large')
const tone = choice('primary', 'secondary', 'accent', 'danger')
const align = choice('start', 'center', 'end', 'stretch')
const justify = choice('start', 'center', 'end', 'between')
const label = text(512)
const common = {id, title: name, presentation}
const video = object({provider: choice('bilibili'), videoId: 'videoId'}, {partId: 'partId', part: count(1_000_000, 1)})
const entry = {sourceEntryId: ref, title: label}
const display = {artists: list(text(200), 48), album: label, artwork: ref, durationMs: count(), subtitle: label}
const scope = {directory: ref, listRevision: revision}
const candidate = union(object({kind: choice('source'), source: video}), object({kind: choice('track'), track: ref}))
const queue = {queueId: ref, revision}
const pending = choice('pending', 'resolving', 'unavailable')
const queueRow = {queueEntryId: ref, sourceEntryId: ref, title: label, bindingVersion: count()}
const identity = {page: ref, sequence: count(), revision}
const node = count(2147483647, 1)
const parent = count(2147483647)
const op = (kind, fields) => object({kind: choice(kind), ...fields})
const component = (props, {events = [], children = false, capability} = {}) => ({props, events, children, capability})
export const components = {
  Stack: component(object({}, {direction: choice('row', 'column'), gap: space, padding: space, align, justify, wrap: flag, grow: flag}), {children: true}),
  Grid: component(union(object({columns: count(12, 1)}, {gap: space, align}), object({minColumnWidth: count(600, 80)}, {gap: space, align})), {children: true}),
  Text: component(
    object(
      {value: text(4096, 0)},
      {tone, lines: count(8, 1), variant: choice('display', 'heading', 'title', 'body', 'label', 'caption', 'eyebrow'), weight: choice('normal', 'medium', 'semibold', 'bold'), align: choice('start', 'center', 'end'), nowrap: flag, headingLevel: count(4, 2), semantic: choice('time'), accessibleLabel: label}
    )
  ),
  Button: component(object({label}, {icon: legacyIcon, disabled: flag, tone, variant: choice('default', 'primary', 'secondary', 'ghost', 'danger'), size: choice('compact', 'default'), full: flag, busy: flag, accessibleLabel: label, sourceEntryId: ref, ...cancelProps}), {events: ['press', 'cancel']}),
  Input: component(
    refine(
      object(
        {label, value: text(4096, 0)},
        {
          placeholder: label,
          disabled: flag,
          labelPosition: choice('hidden', 'above'),
          draftOwner: choice('host', 'plugin'),
          resetKey: union(text(160, 1), count(2147483647, 0)),
          maxLength: count(4096, 0),
          clearable: flag,
          leadingIcon: icon,
          autofocus: flag,
          description: label,
          invalid: flag,
          inputMode: choice('text', 'search', 'numeric'),
          enterKeyHint: choice('search', 'go', 'send', 'done'),
          autoComplete: choice('off', 'on')
        }
      ),
      'inputLength'
    ),
    {events: ['input', 'submit', 'clear']}
  ),
  Tabs: component(object({items: list(object({id, label}), 32, 1), selected: id}), {events: ['change']}),
  Skeleton: component(object({variant: skeleton}, {rows: count(20, 1)})),
  Artwork: component(object({artwork: ref, label}, {shape: choice('cover', 'avatar')})),
  TrackRow: component(object({snapshot: ref, sourceEntryId: ref}, {rank: count()}), {events: ['press', 'menu', 'selectVideo'], capability: 'bilimusic.content.browse'}),
  TrackList: component(object({snapshot: ref}, {ranked: flag}), {events: ['range', 'press', 'menu', 'selectVideo'], capability: 'bilimusic.content.browse'}),
  VideoPicker: component(object({snapshot: ref, sourceEntryId: ref}), {events: ['select', 'cancel'], capability: 'catalog.search'}),
  Menu: component(object({label, items: list(object({id, label}, {icon: legacyIcon, disabled: flag, description: label, tone: choice('default', 'danger'), checked: flag}), 32, 1)}, {title: label, description: label, trigger: object({}, {icon, label, iconOnly: flag})}), {events: ['select']}),
  Status: component(object({state: choice('loading', 'empty', 'error', 'stale', 'ready')}, {message: label, busy: flag, role: choice('status', 'alert')}), {events: ['retry', 'refresh']}),
  Progress: component(refine(object({}, {state: choice('idle', 'indeterminate', 'determinate'), completed: count(2147483647), total: count(2147483647, 1), label, message: label}), 'progress')),
  Divider: component(object({}, {orientation: choice('horizontal', 'vertical')})),
  Surface: component(object({}, {variant: choice('plain', 'card', 'group', 'featured', 'inset', 'accent'), padding: space}), {children: true}),
  Notice: component(object({tone: choice('info', 'success', 'warning', 'error')}, {title: label, message: label, icon}), {children: true}),
  Badge: component(object({label}, {tone: choice('neutral', 'accent', 'success', 'warning', 'danger', 'info'), icon, variant: choice('soft', 'outline', 'solid')})),
  Icon: component(object({icon}, {label: text(160, 1), size: choice('small', 'medium', 'large'), tone})),
  IconButton: component(object({icon, label}, {tone: choice('default', 'ghost', 'danger'), disabled: flag, busy: flag, size: choice('compact', 'default'), sourceEntryId: ref, ...cancelProps}), {events: ['press', 'cancel']}),
  Pressable: component(object({label}, {disabled: flag, current: flag}), {events: ['press', 'doublePress'], children: true}),
  Dialog: component(
    object(
      {title: text(512, 1)},
      {
        description: label,
        presentation: choice('auto', 'dialog', 'sheet'),
        dismissible: flag,
        scroll: choice('body', 'panel')
      }
    ),
    {events: ['dismiss'], children: true}
  ),
  DialogFooter: component(object({}), {children: true})
}
// Component documentation is kept out of runtime metadata, fixtures and
// generated Rust bindings. The contract generator validates this table against
// the component shapes before emitting JSDoc and PROTOCOLS.md prose.
export const componentDocs = {
  Stack: {
    summary: '纵向或横向排列子节点的基础布局容器，负责间距、内边距、对齐与可伸缩空间分配。',
    children: '允许任意文本或标准组件子节点；间距与对齐只作用于直接子节点。',
    constraints: ['`direction` 默认 `column`；`row` 为水平排列并默认换行，`wrap: false` 可禁用换行。', '`align` 控制交叉轴对齐，`justify` 控制主轴分布；`grow: true` 占据父布局剩余空间。', '不提供响应式隐藏、自定义样式或横向滚动语义。'],
    props: {
      direction: '主轴方向；默认 `column`，`row` 时水平排列。',
      gap: '子节点间距；默认 `none`，使用宿主主题间距档位。',
      padding: '容器内边距；默认 `none`。',
      align: '交叉轴对齐；`column` 默认 `stretch`，`row` 默认居中。',
      justify: '主轴分布；默认 `start`。',
      wrap: '是否换行；仅 `row` 有效，默认换行，设为 `false` 禁用换行。',
      grow: '设为 `true` 时占据父布局剩余空间。'
    },
    events: {},
    example: "h(Stack, {gap: 'small', padding: 'medium', grow: true}, h(Text, {value: '标题'}), h(Button, {label: '刷新', onPress: () => 'refresh'}))"
  },
  Grid: {
    summary: '以固定列数或最小列宽自动换行排列子节点的网格布局容器。',
    children: '允许任意文本或标准组件子节点；每项作为网格单元参与列宽计算。',
    constraints: ['`columns` 与 `minColumnWidth` 二选一：前者固定 1–12 列，后者按 80–600px 最小列宽自动适配。', '`gap` 使用宿主间距档位，`align` 控制网格项对齐；未设置 `gap` 时无间距。', '不提供响应式隐藏或自定义样式。'],
    props: {
      columns: '固定列数（1–12），与 `minColumnWidth` 二选一。',
      minColumnWidth: '最小列宽（80–600px），与 `columns` 二选一，按可用宽度自动适配列数。',
      gap: '网格间距；默认 `none`。',
      align: '网格项交叉轴对齐；默认 `stretch`。'
    },
    events: {},
    example: "h(Grid, {minColumnWidth: 160, gap: 'small'}, h(Surface, {variant: 'card'}, h(Text, {value: '专辑'})))"
  },
  Text: {
    summary: '标准文本显示组件，提供主题排版层级、语义颜色、行数折叠与可访问名称。',
    children: '不接收子节点；文本通过 `value` 属性提供。',
    constraints: ['`value` 必填且最多 4096 字符；`semantic: "time"` 渲染为 `<time>` 并优先于 `headingLevel`。', '`lines` 折叠仅在非 `nowrap` 时生效，展开状态在 `value` 变化时重置；`accessibleLabel` 输出为 `aria-label`。', '不提供富文本或自定义排版样式，只使用宿主主题的排版变体与色调。'],
    props: {
      value: '要显示的文本；必填，最多 4096 字符。',
      tone: '语义文字颜色：`primary`、`secondary`、`accent` 或 `danger`。',
      lines: '`lines` 为 1 时限制为单行，2–8 时折叠并提供展开/收起按钮；`nowrap` 为 true 时禁用折叠。',
      variant: '排版层级；`display`、`heading`、`title`、`body`、`label`、`caption` 或 `eyebrow`，默认 `body`。',
      weight: '字重；`normal`、`medium`、`semibold` 或 `bold`。',
      align: '文本对齐；`start`、`center` 或 `end`。',
      nowrap: '禁止换行，并关闭行数折叠与展开按钮。',
      headingLevel: '语义标题层级；2、3 或 4 分别渲染为 `h2`、`h3`、`h4`。',
      semantic: '设为 `time` 时渲染为语义化 `<time>` 元素，并优先于 `headingLevel`。',
      accessibleLabel: '补充可访问名称（通常用于完整日期读法）；输出为 `aria-label`。'
    },
    events: {},
    example: "h(Text, {value: '2026-12-22', variant: 'display', semantic: 'time', accessibleLabel: '2026 年 12 月 22 日'})"
  },
  Button: {
    summary: '标准文字按钮，支持图标、样式变体、尺寸、全宽、禁用与忙碌状态。',
    children: '不接收子节点；内容由 `label` 与 `icon` 提供。',
    constraints: ['`label` 必填并作为可访问名称；`accessibleLabel` 仅补充上下文，不替换可见文字。', '同时提供 `variant` 与旧 `tone` 时以 `variant` 为准；`busy` 时阻止重复 `press`，宿主动作进行期间自动呈现 busy。', '`size` 为 `compact`/`default`，均保持至少 44px 触控目标；使用扩展属性前检查 `standard-ui.controls`。'],
    props: {
      label: '按钮可见文字，同时作为可访问名称。',
      icon: '兼容旧包的宿主图标 ID；找不到图标时省略。',
      disabled: '禁用按钮并阻止 `press`。',
      tone: '兼容旧包的色调（`primary`、`secondary`、`accent`、`danger`）；同时提供 `variant` 时以 `variant` 为准。',
      variant: '按钮样式变体；`default`、`primary`、`secondary`、`ghost` 或 `danger`。',
      size: '尺寸档位；`compact` 或 `default`，均保持至少 44px 触控目标。',
      full: '设为 `true` 时按钮占满容器宽度。',
      busy: '显示忙碌标记、设置 `aria-busy` 并阻止重复 `press`。',
      accessibleLabel: '补充可见文字之外的上下文，输出为 `aria-label`，不会替换可见 `label`。',
      sourceEntryId: '关联内容条目 ID；传入 `entry` 的动作或取消事件须与其相等，用于取消锚点唯一重绑。',
      cancellable: '设为 `true` 时，宿主动作进行中允许取消按钮触发 `cancel`；需要 `standard-ui.async-state`。',
      cancelLabel: '取消按钮文案，UTF-16 长度 1–64，需含至少一个可见基础字符；拒绝控制字符、行/段分隔符、未配对代理项与除 ZWJ 外的格式字符；缺省为宿主文案“取消”；需要 `standard-ui.async-state`。'
    },
    events: {
      press: '用户激活按钮时派发；`disabled`、`busy` 或宿主动作处理期间不派发；载荷为 `void`。',
      cancel: '用户在宿主动作忙碌态点击取消入口时派发；载荷为 `void`；仅在 `cancellable: true`、节点仍有监听且页面有效时通知，返回值忽略；需要 `standard-ui.async-state`。'
    },
    example: "h(Button, {label: '保存', variant: 'primary', busy: true})",
    reference: '[标准页运行时：控件与菜单行为](STANDARD_RUNTIME.md#控件与菜单行为)'
  },
  Input: {
    summary: '受控单行文本输入框，支持标签、说明、校验样式、清空、草稿归属与 IME 组合输入。',
    children: '不接收子节点；输入框及相关说明由属性生成。',
    constraints: [
      '`value` 为插件权威受控值；`draftOwner: "host"`（默认）由宿主跨页面保存草稿，`plugin` 时由插件通过状态与 `resetKey` 维护。',
      "`maxLength` 大于 0 时 SDK 与宿主拒绝超长节点，`0` 仅受 4096 合同上限约束；清空依次派发 `input('')` 与 `clear`。",
      'IME 组合期间不派发 `input`/`submit`；`autofocus` 跳过 `Dialog` 子树，`invalid` 不插入 `role="alert"`。'
    ],
    props: {
      label: '必填字段标签，同时作为可访问名称与宿主草稿键的一部分。',
      value: '插件权威的受控值；最多 4096 字符。',
      placeholder: '空值时的占位提示文字。',
      disabled: '禁用输入与清空按钮。',
      labelPosition: '标签位置；`hidden`（默认，视觉隐藏但保留可访问名称）或 `above`。',
      draftOwner: '草稿归属；默认 `host` 由宿主跨页面保存草稿，`plugin` 由插件通过状态接管。',
      resetKey: '插件改变该值（或改变 `value`）时重置宿主本地草稿；支持 1–160 字符文本或非负整数。',
      maxLength: '大于 0 时限制输入长度并拒绝超长节点更新；`0` 表示仅受 4096 合同上限约束。',
      clearable: '设为 `true` 且有内容时显示清空按钮。',
      leadingIcon: '输入框前的装饰图标，使用严格 `IconReference` 并输出为 `aria-hidden`。',
      autofocus: '页面可见时聚焦遍历顺序中的首个可聚焦输入框；跳过 `Dialog` 子树。',
      description: '辅助说明文字，通过 `aria-describedby` 关联。',
      invalid: '设为 `true` 时输出 `aria-invalid` 与错误样式，不插入 `role="alert"`。',
      inputMode: '移动端软键盘提示；`text`、`search` 或 `numeric`。',
      enterKeyHint: '移动端回车键提示；`search`、`go`、`send` 或 `done`。',
      autoComplete: '浏览器自动填充提示；`off` 或 `on`。'
    },
    events: {
      input: '宿主输入值变化且通过长度限制时派发，载荷为新的字符串值；IME 组合输入期间不派发，组合结束后净值变化只派发一次。',
      submit: '用户按 Enter 提交且未处于 IME 组合时派发，载荷为当前字符串值。',
      clear: "用户点击清空按钮时依次派发 `input('')` 与 `clear`；`clear` 载荷为 `void`。"
    },
    example: "h(Input, {label: '关键词', value: state.query, clearable: true, onInput: value => ({action: 'search', payload: value})})",
    reference: '[标准页运行时：输入组件行为](STANDARD_RUNTIME.md#输入组件行为)'
  },
  Tabs: {
    summary: '受控标签页切换栏，渲染一组标签按钮并通过 `change` 事件回传所点项。',
    children: '不接收子节点；标签内容由 `items` 定义。',
    constraints: ['`items` 为 1–32 项且每项需提供唯一 `id` 与显示 `label`；宿主不维护选中状态，`selected` 由插件更新。', '点击任意标签项都会派发 `change`，载荷为所点项 `id`；标签数量较多时仅按宿主默认换行布局，不提供横向滚动。'],
    props: {
      items: '标签页列表，1–32 项；每项包含稳定 `id` 与显示 `label`。',
      'items.id': '标签项稳定标识，点击后作为 `change` 载荷返回。',
      'items.label': '标签项显示文字。',
      selected: '当前选中标签的 `id`；由插件维护选中状态。'
    },
    events: {
      change: '用户点击标签页时派发，载荷为所点标签项的 `id`；点击当前项也会派发，由插件更新 `selected`。'
    },
    example: "h(Tabs, {items: [{id: 'all', label: '全部'}, {id: 'local', label: '本地'}], selected: state.tab, onChange: id => ({action: 'tab', payload: id})})"
  },
  Skeleton: {
    summary: '与目标内容布局匹配的稳定加载占位，用于首次加载时保持空间并渐显内容。',
    children: '不接收子节点；占位结构由 `variant` 与 `rows` 决定。',
    constraints: ['`variant` 必填，用于表示与目标布局匹配的稳定占位；不接收事件与子节点。', '`rows` 仅控制列表骨架行数（1–20），不包含真实数据加载逻辑。'],
    props: {
      variant: '骨架屏形态；`list`、`detail` 或 `grid`。',
      rows: '列表骨架的行数，1–20；仅作占位展示。'
    },
    events: {},
    example: "h(Skeleton, {variant: 'list', rows: 6})"
  },
  Artwork: {
    summary: '宿主资源图片组件，用于专辑封面或头像，提供可访问名称与形状裁切。',
    children: '不接收子节点；图片内容由宿主资源系统加载。',
    constraints: ['`artwork` 必须是宿主可解析的资源句柄，`label` 提供图片可访问名称。', '`shape` 默认 `cover`；头像使用 `avatar`，宿主按主题裁切并保持比例。'],
    props: {
      artwork: '封面图片的宿主资源句柄。',
      label: '图片可访问名称，渲染为 `role="img"` 的名称。',
      shape: '图片形状；默认 `cover`，头像使用 `avatar`。'
    },
    events: {},
    example: "h(Artwork, {artwork: state.cover, label: '专辑封面', shape: 'cover'})"
  },
  TrackRow: {
    summary: '内容目录中的单条歌曲行，渲染封面、标题、艺人、可选序号与展开/替换入口。',
    children: '不接收子节点；行内容由快照条目与 `rank` 渲染。',
    constraints: ['需要 `bilimusic.content.browse` 能力，且 `snapshot` 与 `sourceEntryId` 必须指向当前快照中的条目。', '宿主可接管播放而不派发 `press`；否则 `press` 请求播放该条目，载荷按合同为 `void`，条目由节点 `sourceEntryId` 标识。', '条目不存在时显示空状态；`rank` 提供时在行首显示序号。'],
    props: {
      snapshot: '内容目录快照句柄，用于读取条目与封面。',
      sourceEntryId: '当前快照内的条目 ID。',
      rank: '可选序号；提供时在行首显示。'
    },
    events: {
      press: '宿主未接管播放时请求播放该条目；宿主可接管播放而不派发；载荷按合同为 `void`，条目由节点 `sourceEntryId` 标识。',
      menu: '用户展开条目详情时派发，载荷为条目的 `sourceEntryId` 字符串；收起不派发。',
      selectVideo: '用户在替换视频对话框选定视频后派发，载荷为条目的 `sourceEntryId` 字符串。'
    },
    example: "h(TrackRow, {snapshot: state.songs, sourceEntryId: 'row-7', rank: 1, onMenu: id => ({action: 'details', payload: id})})"
  },
  TrackList: {
    summary: '虚拟化的内容目录歌曲列表，支持封面、序号、播放、详情展开与替换视频。',
    children: '不接收子节点；列表行由快照条目渲染。',
    constraints: ['需要 `bilimusic.content.browse` 能力；`snapshot` 指向内容目录快照，列表按虚拟窗口渲染。', '可见范围变化时派发 `range`（`{start, end}`）；宿主接近目录末尾时可能自动加载下一页。', '`ranked: true` 显示序号；宿主可接管播放，否则 `press` 载荷为 `sourceEntryId` 字符串。'],
    props: {
      snapshot: '内容目录快照句柄，用于加载与虚拟化列表。',
      ranked: '设为 `true` 时显示序号；优先条目 `rank`，否则使用列表位置。'
    },
    events: {
      range: '虚拟列表可见范围变化时派发，载荷为 `{start, end}` 范围索引；宿主在接近目录末尾时也可能触发加载下一页。',
      press: '宿主未接管播放时请求播放条目，载荷为 `sourceEntryId` 字符串；宿主接管播放时不派发。',
      menu: '用户展开某行详情时派发，载荷为条目的 `sourceEntryId` 字符串；收起不派发。',
      selectVideo: '用户在替换视频对话框选定视频后派发，载荷为条目的 `sourceEntryId` 字符串。'
    },
    example: "h(TrackList, {snapshot: state.songs, ranked: true, onPress: id => ({action: 'play', payload: id}), onRange: range => ({action: 'range', payload: range})})"
  },
  VideoPicker: {
    summary: '为指定歌曲条目搜索并替换视频的视频选择器，复用宿主替换搜索与选择流程。',
    children: '不接收子节点；选择界面由宿主搜索与替换组件提供。',
    constraints: ['需要 `catalog.search` 能力；`sourceEntryId` 必须存在于 `snapshot` 指向的快照中，否则显示空状态。', '宿主校验选择权限后派发 `select`（载荷为条目 `sourceEntryId` 字符串）；取消时派发 `cancel`（载荷为 `void`）。', '选择视频完成后宿主会更新绑定，插件监听 `select` 并更新页面状态。'],
    props: {
      snapshot: '内容目录快照句柄，用于读取当前条目。',
      sourceEntryId: '要替换视频的条目 ID，必须存在于快照中。'
    },
    events: {
      select: '用户选定替换视频并完成绑定时派发，载荷为条目 `sourceEntryId` 字符串；宿主未授权选择时不会派发。',
      cancel: '用户取消视频选择时派发，载荷为 `void`。'
    },
    example: "h(VideoPicker, {snapshot: state.songs, sourceEntryId: 'row-7', onSelect: id => ({action: 'picked', payload: id}), onCancel: () => 'cancel'})"
  },
  Menu: {
    summary: '宿主共享 ActionMenu 驱动的操作菜单，支持自定义触发器、面板标题与描述、项描述、危险项与勾选状态。',
    children: '不接收子节点；菜单内容由 `items` 与触发器属性定义。',
    constraints: [
      '旧插件保持默认仅图标触发器与列表行为；使用新增 `title`、`description`、`trigger` 与 item 字段前确认 `standard-ui.menu`。',
      '`label` 是必填触发器可访问名称与缺省面板标题；`trigger.label` 仅在非 `iconOnly` 时可见。',
      '`checked` 提供布尔值时 item 使用 `role="menuitemcheckbox"` 与 `aria-checked`；`tone: "danger"` 仅改变语义样式，仍派发 `select`。',
      '复用宿主 ActionMenu：桌面端对齐、移动端底部 sheet、焦点进入/返回、Esc/遮罩关闭与方向键/Home/End 导航；关闭菜单不派发 `select`。'
    ],
    props: {
      label: '必填可访问名称，并作为未设置 `title` 时的面板标题。',
      items: '菜单项列表，1–32 项。',
      'items.id': '菜单项稳定标识，选择后作为 `select` 载荷返回。',
      'items.label': '菜单项可见文字。',
      'items.icon': '兼容旧包的宿主图标 ID；找不到图标时省略。',
      'items.disabled': '禁用菜单项并阻止选择。',
      'items.description': '菜单项辅助说明，通过 `aria-describedby` 关联。',
      'items.tone': '菜单项语义色调；`default` 或 `danger`，危险项仍派发统一 `select`。',
      'items.checked': '提供布尔值时菜单项以 `role="menuitemcheckbox"` 与 `aria-checked` 呈现。',
      title: '面板标题；省略时使用 `label`。',
      description: '面板辅助说明，通过 `aria-describedby` 关联。',
      trigger: '自定义触发器外观；省略时保持旧版仅图标触发器。',
      'trigger.icon': '触发器图标，使用严格 `IconReference`。',
      'trigger.label': '触发器可见文字；`iconOnly` 为 true 时仅作为可访问名称。',
      'trigger.iconOnly': '强制仅图标触发器，不显示触发器文字。'
    },
    events: {
      select: '用户选择未禁用的菜单项时派发，载荷为 item `id` 字符串；关闭菜单、遮罩点击或按 Esc 不派发。'
    },
    example: "h(Menu, {label: '更多操作', title: '歌曲操作', items: [{id: 'play', label: '播放'}, {id: 'remove', label: '删除', tone: 'danger'}], trigger: {icon: {kind: 'host', id: 'more-horizontal'}, label: '更多', iconOnly: true}, onSelect: id => ({action: 'menu', payload: id})})",
    reference: '[标准页运行时：控件与菜单行为](STANDARD_RUNTIME.md#控件与菜单行为)'
  },
  Status: {
    summary: '状态占位与反馈组件，覆盖加载、空、错误、过期与就绪状态，并提供重试/刷新操作。',
    children: '不接收子节点；消息与操作按钮由属性及事件监听生成。',
    constraints: [
      '`state` 必填；`error` 缺省使用 `role="alert"`（assertive），其他状态缺省为 `role="status"`（polite）。',
      '`busy` 或 `loading` 时显示进度标记、设置 `aria-busy` 并禁用 `retry`/`refresh` 按钮；`loading` 且未提供 `message`/`busy`/`role` 时渲染骨架占位。',
      '状态消息区是去重 live region：相同角色与消息只播报一次，空消息不播报；`retry`/`refresh` 按钮位于 live region 之外并保持至少 44px 触控高度。',
      '不新增粗粒度 feature token；使用前确认 `standard-ui: 2` 与宿主 `components` 包含 `Status`。'
    ],
    props: {
      state: '状态类型；`loading`、`empty`、`error`、`stale` 或 `ready`。',
      message: '状态消息；空字符串不渲染也不播报。',
      busy: '进入忙碌态，显示进度标记、设置 `aria-busy` 并禁用 `retry`/`refresh` 按钮。',
      role: 'live region 角色；省略时 `error` 为 `alert`，其他状态为 `status`。'
    },
    events: {
      retry: '用户点击重试按钮时派发，载荷为 `void`；仅在插件监听 `retry` 时渲染按钮，`loading`/`busy` 期间按钮禁用且不派发。',
      refresh: '用户点击刷新按钮时派发，载荷为 `void`；仅在插件监听 `refresh` 时渲染按钮，`loading`/`busy` 期间按钮禁用且不派发。'
    },
    example: "h(Status, {state: 'error', message: '加载失败', onRetry: () => 'retry'})",
    reference: '[标准页运行时：状态与进度组件行为](STANDARD_RUNTIME.md#状态与进度组件行为)'
  },
  Progress: {
    summary: '进度条组件，支持不确定、确定与空闲状态，以及成对完成量/总量和可访问标签。',
    children: '不接收子节点；进度条与文案由属性生成。',
    constraints: [
      '仅接受 `state`、成对 `completed`/`total`、`label` 与 `message`，不产生事件，也不接受 `cancel`/`cancellable`/`cancelLabel`；取消入口由按钮类控件提供。',
      '省略 `state` 时提供计数按 `determinate` 处理，否则按 `indeterminate`；`determinate` 必须提供计数且 `completed <= total`，`indeterminate` 不接受计数，`idle` 可带可选计数。',
      '宿主渲染 `role="progressbar"`：带计数的 `determinate`/`idle` 输出 `aria-valuemin="0"`、`aria-valuemax`、`aria-valuenow` 与 `aria-valuetext`，`indeterminate` 设置 `aria-busy="true"` 且省略数值；`label` 通过 `aria-labelledby` 关联，`message` 通过 `aria-describedby` 关联并可见展示。',
      '不创建额外 live region；减少动效模式下停用不确定进度动画并显示静态标记；使用前确认 `standard-ui: 2` 与宿主 `components` 包含 `Progress`。'
    ],
    props: {
      state: '进度状态；省略时提供成对计数按 `determinate` 处理，否则按 `indeterminate` 处理。',
      completed: '已完成数量；必须与 `total` 成对出现，取值 0–2147483647 且不大于 `total`。',
      total: '总量；必须与 `completed` 成对出现，取值 1–2147483647。',
      label: '进度条可访问名称，通过 `aria-labelledby` 关联；省略时使用宿主通用名称“进度”。',
      message: '可见说明文字，并通过 `aria-describedby` 关联。'
    },
    events: {},
    example: "h(Progress, {state: 'determinate', completed: 3, total: 10, label: '导入进度', message: '正在导入 3 / 10'})",
    reference: '[标准页运行时：状态与进度组件行为](STANDARD_RUNTIME.md#状态与进度组件行为)'
  },
  Divider: {
    summary: '水平或垂直分隔线，使用宿主主题分隔样式并暴露 separator 语义。',
    children: '不接收子节点。',
    constraints: ['`orientation` 默认 `horizontal`；宿主渲染 `role="separator"` 与 `aria-orientation`。', '不接收子节点、不产生事件。'],
    props: {
      orientation: '分隔方向；`horizontal`（默认）或 `vertical`。'
    },
    events: {},
    example: "h(Divider, {orientation: 'vertical'})"
  },
  Surface: {
    summary: '带语义表面变体与内边距的容器，用于卡片、分组、强调区或普通布局表面。',
    children: '允许任意文本或标准组件子节点。',
    constraints: [
      '`variant` 默认 `plain`；`card`、`group` 与 `featured` 使用宿主表面材质，`featured` 映射主题 `--brand-accent` 与 `--panel-raised` 渐变描边。',
      '省略 `padding` 时 `plain` 无内边距，其他变体默认 `medium`；扩展主题可通过 `surface-featured` material paint 覆盖 featured 外观。',
      '插件只声明语义变体，不能附带自定义样式。'
    ],
    props: {
      variant: '表面变体；`plain`（默认）、`card`、`group`、`featured`、`inset` 或 `accent`。',
      padding: '内边距档位；省略时 `plain` 无内边距，其他变体默认 `medium`。'
    },
    events: {},
    example: "h(Surface, {variant: 'featured'}, h(Text, {value: '每日推荐', variant: 'heading'}))"
  },
  Notice: {
    summary: '带语义色调与状态播报的消息容器，可在 live region 外放置交互控件。',
    children: '允许任意标准组件子节点；交互控件位于 live region 之外，不并入状态播报。',
    constraints: ['`role="status"`（polite live region）只包裹图标、`title` 与 `message`；`children` 位于同一视觉容器内但在 live region 之外，可放置 `Button` 等交互控件。', '`tone` 只表达视觉语义与默认图标，不推断 `alert` 或 `note`；高频变化倒计时不要放入消息区。', '图标引用须指向宿主槽位白名单或插件已声明图标。'],
    props: {
      tone: '语义色调；`info`、`success`、`warning` 或 `error`，只影响视觉与默认图标，不推断 `alert`。',
      title: '消息标题；为空时省略。',
      message: '消息正文；显示在 `role="status"` 的 live region 内。',
      icon: '图标引用；省略时按 `tone` 使用宿主默认图标。'
    },
    events: {},
    example: "h(Notice, {tone: 'warning', title: '需要登录', message: '登录后可同步歌单。'}, h(Button, {label: '去登录', onPress: () => 'login'}))"
  },
  Badge: {
    summary: '紧凑的状态或分类徽标，以文字配合语义色调与外观变体展示。',
    children: '不接收子节点；内容由 `label` 与 `icon` 提供。',
    constraints: ['`label` 与 `tone` 共同表达简短状态；`tone` 默认 `neutral`，`variant` 默认 `soft`。', '图标仅作装饰并输出为 `aria-hidden`；不接收子节点与事件。'],
    props: {
      label: '徽标文字。',
      tone: '语义色调；默认 `neutral`。',
      icon: '徽标前的图标引用。',
      variant: '外观变体；`soft`（默认）、`outline` 或 `solid`。'
    },
    events: {},
    example: "h(Badge, {label: '无损', tone: 'accent', variant: 'outline'})"
  },
  Icon: {
    summary: '渲染宿主或插件声明图标的视觉组件，支持尺寸、语义色调与可选可访问名称。',
    children: '不接收子节点。',
    constraints: ['`icon` 必填并遵循 `IconReference` 白名单；`label` 省略时设置 `aria-hidden`，提供时输出 `role="img"` 与 `aria-label`。', '`size` 映射 16/20/24px（默认 `medium`）；不接收子节点与事件。'],
    props: {
      icon: '必填图标引用，使用严格 `IconReference`。',
      label: '提供时输出 `role="img"` 与 `aria-label`；省略时作为装饰图标并设置 `aria-hidden`。',
      size: '图标尺寸；`small`（16px）、`medium`（默认，20px）或 `large`（24px）。',
      tone: '语义颜色；`primary`、`secondary`、`accent` 或 `danger`。'
    },
    events: {},
    example: "h(Icon, {icon: {kind: 'host', id: 'music'}, label: '音乐', size: 'large'})"
  },
  IconButton: {
    summary: '必须提供图标与可访问名称的纯图标按钮，支持色调、尺寸、禁用与忙碌状态。',
    children: '不接收子节点；内容由 `icon` 提供。',
    constraints: [
      '`icon` 与 `label` 均必填；`label` 由插件提供完整业务上下文并作为 `aria-label` 与 `title`。',
      '`icon` 使用严格 `IconReference`；`disabled`/`busy` 阻止 `press`，`busy` 同时设置 `aria-busy`。',
      '`tone` 默认 `default`，`size` 为 `compact`/`default` 且始终保留至少 44px 触控目标；使用取消字段前另需确认 `standard-ui.async-state`。'
    ],
    props: {
      icon: '必填图标引用，使用严格 `IconReference`。',
      label: '必填可访问名称，同时作为 `aria-label` 与 `title`。',
      tone: '按钮色调；`default`（默认）、`ghost` 或 `danger`。',
      disabled: '禁用按钮并阻止 `press`。',
      busy: '显示忙碌标记、设置 `aria-busy` 并阻止重复 `press`。',
      size: '尺寸档位；`compact` 或 `default`，始终保留至少 44px 触控目标。',
      sourceEntryId: '关联内容条目 ID；传入 `entry` 的动作或取消事件须与其相等，用于取消锚点唯一重绑。',
      cancellable: '设为 `true` 时，宿主动作进行中允许取消按钮触发 `cancel`；需要 `standard-ui.async-state`。',
      cancelLabel: '取消按钮文案，UTF-16 长度 1–64，需含至少一个可见基础字符；拒绝控制字符、行/段分隔符、未配对代理项与除 ZWJ 外的格式字符；缺省为宿主文案“取消”；需要 `standard-ui.async-state`。'
    },
    events: {
      press: '用户激活图标按钮时派发；`disabled`、`busy` 时不派发；载荷为 `void`。',
      cancel: '用户在宿主动作忙碌态点击取消入口时派发；载荷为 `void`；仅在 `cancellable: true`、节点仍有监听且页面有效时通知，返回值忽略；需要 `standard-ui.async-state`。'
    },
    example: "h(IconButton, {icon: {kind: 'host', id: 'more-horizontal'}, label: '更多操作', tone: 'ghost'})",
    reference: '[标准页运行时：控件与菜单行为](STANDARD_RUNTIME.md#控件与菜单行为)'
  },
  Pressable: {
    summary: '提供 button 语义的非按钮外观交互容器，适合整行或卡片点击并支持桌面双击。',
    children: '允许布局与装饰子节点；禁止嵌套交互组件。',
    constraints: [
      '`label` 必填并输出为 `aria-label`；渲染 button 语义的非按钮外观容器，子节点只能是布局与装饰内容。',
      '子树内交互组件会被树校验拒绝（`Button`、`IconButton`、`Input`、`Tabs`、`Menu`、`Pressable`、`TrackRow`、`TrackList`、`VideoPicker`、`Status`、`Dialog`、`DialogFooter`）。',
      '`disabled` 时从键盘顺序移除并阻止事件；`current` 输出 `aria-current="true"` 与当前态样式；`doublePress` 仅在桌面指针双击时触发，触屏不触发。'
    ],
    props: {
      label: '必填可访问名称与完整上下文，输出为 `aria-label`。',
      disabled: '禁用交互，设置 `aria-disabled` 并从键盘顺序移除。',
      current: '设为 `true` 时输出 `aria-current="true"` 与当前态样式。'
    },
    events: {
      press: '用户点击或按 Enter/Space 激活时派发，载荷为 `void`；禁用时不派发，重复按键不重复派发。',
      doublePress: '桌面指针双击时派发，载荷为 `void`；触屏与粗指针设备不派发，禁用时不派发。'
    },
    example: "h(Pressable, {label: '打开歌曲', onPress: () => 'open', onDoublePress: () => 'play'}, h(Text, {value: '歌曲'}))",
    reference: '[标准页运行时：控件与菜单行为](STANDARD_RUNTIME.md#控件与菜单行为)'
  },
  Dialog: {
    summary: '标准页覆盖层对话框，由节点存在控制开关，支持自动/对话框/sheet 呈现与内容区滚动。',
    children: '允许内容子节点与最多一个 `DialogFooter`；`DialogFooter` 必须是直接子节点，状态文案放在内容区。',
    constraints: [
      '节点存在即打开对话框；`dismiss` 与 `dismissible` 只表示插件是否允许取消当前操作，不代表宿主页面退出。',
      '`dismissible: false` 时隐藏关闭按钮与把手并拦截关闭按钮、Esc/系统返回、遮罩点击与移动端下滑，不派发 `dismiss`；宿主始终提供独立的“退出页面”控件，不受 `dismissible` 影响且不派发该事件。',
      '每个标准页最多一个 `Dialog` 且只能作为根的直接子节点；`presentation` 默认 `auto`，`scroll` 默认 `body`；背景锁定、不穿透，标准 Dialog 永不标记为宿主信任层。',
      '初始焦点依次为首个可见可聚焦的 `Input.autofocus`、启用的内容/页脚交互控件、关闭按钮、面板容器；页面级 `Input.autofocus` 跳过 `Dialog` 子树。',
      '使用前确认 `standard-ui.overlay` 且清单 `components` 同时声明实际使用的 `Dialog`/`DialogFooter`。'
    ],
    props: {
      title: '必填对话框标题，通过 `aria-labelledby` 关联。',
      description: '可选说明，通过 `aria-describedby` 关联。',
      presentation: '呈现方式；`auto` 在桌面为对话框、紧凑布局为 sheet，`dialog` 强制对话框，`sheet` 在车机/大屏降级为对话框。',
      dismissible: '是否允许取消操作；默认 `true`，`false` 时隐藏关闭按钮与把手并拦截取消路径，但不阻止“退出页面”。',
      scroll: '滚动方式；`body`（默认）固定标题与页脚仅内容区滚动，`panel` 整个面板滚动。'
    },
    events: {
      dismiss: '用户通过关闭按钮、Esc/系统返回、遮罩点击或移动端下滑请求取消时派发，载荷为 `void`；`dismissible: false` 或已有请求在途时不重复派发，宿主独立“退出页面”不派发该事件。'
    },
    example: "h(Dialog, {title: '删除歌单？', description: '此操作无法撤销。', onDismiss: () => 'dismiss'}, h(Text, {value: '确认删除后将从列表移除。'}), h(DialogFooter, {}, h(Button, {label: '取消', onPress: () => 'cancel'}), h(Button, {label: '删除', variant: 'danger', onPress: () => 'delete'})))",
    reference: '[标准页运行时：对话框组件行为](STANDARD_RUNTIME.md#对话框组件行为)'
  },
  DialogFooter: {
    summary: '对话框底部操作区容器，仅承载按钮与布局栈，固定于内容滚动区之外。',
    children: '至少一个子节点；只允许 `Button` 与 `Stack`，且至少包含一个 `Button`。',
    constraints: [
      '无属性、不产生事件，只能作为 `Dialog` 的直接子节点且每个 `Dialog` 最多一个，不能作为页面根节点。',
      '至少包含一个子节点，子树只允许 `Button` 与 `Stack`，且至少包含一个 `Button`；状态文案放在 Dialog 内容区。',
      '`Dialog` 与 `DialogFooter` 都必须在 manifest `components` 中显式声明；只声明 `Dialog` 而使用 `DialogFooter` 会在树校验中被拒绝。'
    ],
    props: {},
    events: {},
    example: "h(DialogFooter, {}, h(Button, {label: '取消', onPress: () => 'cancel'}), h(Button, {label: '确认', variant: 'primary', onPress: () => 'confirm'}))",
    reference: '[标准页运行时：对话框组件行为](STANDARD_RUNTIME.md#对话框组件行为)'
  }
}

function collectShapeKeys(shape, prefix = '', keys = new Set()) {
  if (!shape || typeof shape !== 'object') return keys
  if (shape.variants) {
    for (const variant of shape.variants) collectShapeKeys(variant, prefix, keys)
    return keys
  }
  if (shape.items) {
    if (prefix) keys.add(prefix)
    collectShapeKeys(shape.items, prefix, keys)
    return keys
  }
  for (const part of [shape.required, shape.optional]) {
    if (!part) continue
    for (const [key, value] of Object.entries(part)) {
      const path = prefix ? prefix + '.' + key : key
      keys.add(path)
      collectShapeKeys(value, path, keys)
    }
  }
  return keys
}

const DOC_FIELDS = new Set(['summary', 'children', 'constraints', 'props', 'events', 'example', 'reference'])
const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const issueText = (issue, subject) => {
  if (issue === 'empty') return subject + ' must not be empty'
  if (issue === 'internal') return subject + ' must not use @internal'
  if (issue === 'placeholder') return subject + ' must not be placeholder text'
  if (issue === 'name') return subject + ' must not repeat its name'
  if (issue === 'short') return subject + ' is too short'
  return subject + ' is invalid'
}

function validateComponentText(errors, prefix, {name, doc}) {
  for (const field of Object.keys(doc)) if (!DOC_FIELDS.has(field)) errors.push(prefix + 'unknown documentation field ' + field)
  const summaryIssue = docTextIssue(doc.summary, {names: [name]})
  if (summaryIssue) errors.push(prefix + issueText(summaryIssue, 'summary'))
  const childrenIssue = docTextIssue(doc.children)
  if (childrenIssue) errors.push(prefix + issueText(childrenIssue, 'children rule'))
  if (!Array.isArray(doc.constraints) || doc.constraints.length === 0) {
    errors.push(prefix + 'constraints must be a non-empty array')
    return
  }
  for (const [index, constraint] of doc.constraints.entries()) {
    const issue = docTextIssue(constraint)
    if (issue) errors.push(prefix + issueText(issue, 'constraint ' + (index + 1)))
  }
}

function validateNamedDocs(errors, prefix, {kind, expected, docs, names}) {
  if (!isRecord(docs)) {
    errors.push(prefix + kind + ' documentation must be an object')
    return
  }
  for (const key of expected) if (!Object.hasOwn(docs, key)) errors.push(prefix + 'missing ' + kind + ' documentation for ' + key)
  for (const key of Object.keys(docs)) if (!expected.includes(key)) errors.push(prefix + 'stale ' + kind + ' documentation for ' + key)
  for (const key of expected) {
    if (!Object.hasOwn(docs, key)) continue
    const issue = docTextIssue(docs[key], {names: names(key)})
    if (issue) errors.push(prefix + issueText(issue, kind + ' ' + key))
  }
}

function validateComponentExample(errors, prefix, doc) {
  if (doc.example === undefined && doc.reference === undefined) {
    errors.push(prefix + 'example or reference is required')
    return
  }
  for (const field of ['example', 'reference']) {
    if (doc[field] === undefined) continue
    const issue = docTextIssue(doc[field])
    if (issue) errors.push(prefix + issueText(issue, field))
  }
}

function validateComponent(errors, name, {schema, doc}) {
  const prefix = 'Component ' + name + ': '
  if (!isRecord(doc)) {
    errors.push(prefix + 'documentation must be an object')
    return
  }
  validateComponentText(errors, prefix, {name, doc})
  validateNamedDocs(errors, prefix, {kind: 'prop', expected: [...collectShapeKeys(schema.props)].sort(), docs: doc.props, names: key => [key, key.split('.').at(-1)]})
  validateNamedDocs(errors, prefix, {kind: 'event', expected: [...schema.events].sort(), docs: doc.events, names: key => [key]})
  validateComponentExample(errors, prefix, doc)
}

/**
 * Validate componentDocs against the runtime component schemas.
 * @param {Record<string, {props: unknown, events: readonly string[]}>} [schemas]
 * @param {Record<string, unknown>} [docs]
 * @returns {string[]}
 */
export function validateComponentDocs(schemas = components, docs = componentDocs) {
  const errors = []
  if (!isRecord(docs)) return ['componentDocs must be an object']
  if (!isRecord(schemas)) return ['components must be an object']
  for (const name of Object.keys(schemas)) if (!Object.hasOwn(docs, name)) errors.push('Missing component documentation for ' + name)
  for (const name of Object.keys(docs)) if (!Object.hasOwn(schemas, name)) errors.push('Unexpected component documentation for ' + name)
  for (const [name, schema] of Object.entries(schemas)) {
    if (Object.hasOwn(docs, name)) validateComponent(errors, name, {schema, doc: docs[name]})
  }
  return errors
}

export const shapes = {
  IconReference: union(object({kind: choice('host'), id: choice(...hostIconSlots)}), object({kind: choice('plugin'), id})),
  IconDeclaration: object({id, entry: 'vectorPath', name: id}),
  ViewDeclaration: union(
    object({...common, entry: 'htmlPath'}, {renderer: choice('webview'), skeleton, icon: legacyIcon}),
    object({...common, renderer: choice('standard'), registration: id, uiEntry: 'uiPath'}, {skeleton, icon: legacyIcon, fallback: id, components: list(choice(...Object.keys(components)), Object.keys(components).length, 1)})
  ),
  BrowseRequest: object({directory: ref}, {sort: id, filters: list(object({key: id, value: label}), 32), listRevision: revision, cursor: ref, limit: count(limits.pageEntries, 1), orderOffset: count(), entries: list(ref, 32, 1)}),
  ContentPlayback: union(candidate, object({kind: choice('resolve'), resolver: id}), object({kind: choice('match'), title: label, artists: list(text(200), 48)}, {durationMs: count(), album: label})),
  ContentEntry: object(entry, {...display, rank: count(999999, 1), artistCredit: text(8192), artworkUrls: list(text(2048), 3, 1), playback: 'ContentPlayback', directory: ref}),
  BrowseResult: object({...scope, items: list('ContentEntry', limits.pageEntries), reread: flag}, {next: ref, total: count(), continuous: flag, order: object({offset: count(), ids: list(ref, limits.pageEntries), digest: text(64, 64)})}),
  ResolveRequest: object({...scope, sourceEntryId: ref, purpose: choice('play', 'prefetch', 'manual')}),
  ResolveCandidate: candidate,
  ResolveResult: union(op('candidates', {items: list('ResolveCandidate', 50, 1)}), op('unavailable', {}), candidate),
  PlayListRequest: object({snapshot: ref, sourceEntryId: ref}),
  QueuePosition: object(queue, {current: ref}),
  QueueEntry: union(object({...queueRow, status: pending}, display), object({...queueRow, status: choice('ready'), track: ref}, display)),
  QueueEntries: object({...queue, items: list('QueueEntry', limits.pageEntries)}, {current: ref, next: ref}),
  QueueEntryEdit: union(op('addList', {snapshot: ref, where: position}), op('moveEntry', {queueEntryId: ref, where: position}), op('removeEntries', {entryIds: list(ref, 2000, 1)})),
  ...Object.fromEntries(Object.entries(components).map(([key, value]) => [key + 'Props', value.props])),
  StandardNode: union(...Object.keys(components).map(key => object({component: choice(key), props: key + 'Props'}))),
  StandardChange: union(
    op('create', {node, value: 'StandardNode'}),
    op('insert', {parent, node, index: count(limits.nodes)}),
    op('move', {parent, node, index: count(limits.nodes)}),
    op('remove', {node}),
    op('text', {node, value: text(4096, 0)}),
    op('update', {node, value: 'StandardNode'}),
    op('listen', {node, event: 'eventId', action: ref}),
    op('unlisten', {node, event: 'eventId'})
  ),
  StandardBatch: object({...identity, baseRevision: revision, changes: list('StandardChange', limits.nodes, 1)}),
  StandardReply: union(op('ack', identity), op('resync', identity)),
  WindowRect: object({x: signedCount(-100000, 100000), y: signedCount(-100000, 100000)}, {width: signedCount(240, 1600), height: signedCount(120, 900)}),
  WindowLineWord: object({text: text(64, 0), startTimeMs: count(86_400_000), endTimeMs: count(86_400_000)}),
  WindowLine: object({timeMs: count(86_400_000), text: text(2048, 0)}, {endTimeMs: count(86_400_000), translation: text(2048, 0), words: list('WindowLineWord', 256, 0)}),
  WindowFrame: object(
    {lines: list('WindowLine', 400, 0), position: num(0, 86_400)},
    {
      id: text(128, 0),
      title: text(200, 0),
      artist: text(200, 0),
      rate: num(0.25, 4),
      playing: flag,
      biasMs: num(-60_000, 60_000),
      theme: choice('light', 'dark'),
      fontSize: count(48, 18),
      activeColor: windowColor,
      inactiveColor: windowColor,
      alignment: choice('edges', 'center'),
      language: choice('original', 'translation', 'bilingual'),
      subtitles: flag
    }
  ),
  WindowOpenInput: object({area: choice('floating-lyrics')}, {position: 'WindowRect', alwaysOnTop: flag, clickThrough: flag, transparent: flag})
}

export const examples = {
  BrowseRequest: {directory: 'songs', sort: 'rank', limit: 50},
  BrowseResult: {directory: 'songs', listRevision: 'v1', items: [{sourceEntryId: 'row-7', title: 'Song', rank: 7, artistCredit: 'A / B', artworkUrls: ['https://images.example.com/7.jpg'], playback: {kind: 'resolve', resolver: 'music'}}], reread: true, total: 1},
  ResolveRequest: {directory: 'songs', listRevision: 'v1', sourceEntryId: 'row-7', purpose: 'play'},
  ResolveResult: {kind: 'source', source: {provider: 'bilibili', videoId: 'BV1234567890', part: 1}},
  PlayListRequest: {snapshot: 'snapshot-1', sourceEntryId: 'row-7'},
  QueuePosition: {queueId: 'q', revision: 'r1', current: 'item-1'},
  QueueEntries: {queueId: 'q', revision: 'r1', items: [{queueEntryId: 'item-1', sourceEntryId: 'row-7', title: 'Song', bindingVersion: 0, status: 'pending'}]},
  QueueEntryEdit: {kind: 'addList', snapshot: 'snapshot-1', where: 'next'},
  WindowOpenInput: {area: 'floating-lyrics', position: {x: 120, y: 120, width: 720, height: 176}, alwaysOnTop: true, clickThrough: false, transparent: true},
  WindowFrame: {id: 'track-1', title: 'Song', artist: 'Singer', lines: [{timeMs: 0, endTimeMs: 2000, text: 'Hello'}], position: 0, rate: 1, playing: true, biasMs: 0, theme: 'dark'},
  StandardBatch: {
    page: 'page-1',
    sequence: 1,
    baseRevision: 'v0',
    revision: 'v1',
    changes: [
      {kind: 'create', node: 1, value: {component: 'Button', props: {label: 'Play'}}},
      {kind: 'insert', parent: 0, node: 1, index: 0},
      {
        kind: 'create',
        node: 2,
        value: {
          component: 'Input',
          props: {
            label: '搜索歌曲',
            value: '',
            placeholder: '输入关键词',
            labelPosition: 'hidden',
            resetKey: 0,
            maxLength: 64,
            clearable: true,
            leadingIcon: {kind: 'host', id: 'search'},
            autofocus: true,
            description: '输入关键词后按回车搜索',
            invalid: false,
            inputMode: 'search',
            enterKeyHint: 'search',
            autoComplete: 'off'
          }
        }
      },
      {kind: 'insert', parent: 0, node: 2, index: 1},
      {kind: 'create', node: 3, value: {component: 'Dialog', props: {title: '编辑名称', description: '修改后保存', presentation: 'auto', dismissible: true, scroll: 'body'}}},
      {kind: 'create', node: 4, value: {component: 'Input', props: {label: '名称', value: '', autofocus: true}}},
      {kind: 'create', node: 5, value: {component: 'DialogFooter', props: {}}},
      {kind: 'create', node: 6, value: {component: 'Button', props: {label: '取消', tone: 'secondary'}}},
      {kind: 'insert', parent: 3, node: 4, index: 0},
      {kind: 'insert', parent: 3, node: 5, index: 1},
      {kind: 'insert', parent: 5, node: 6, index: 0},
      {kind: 'insert', parent: 0, node: 3, index: 2},
      {kind: 'create', node: 7, value: {component: 'Progress', props: {state: 'determinate', completed: 3, total: 10, label: '匹配进度', message: '已完成 3 / 10'}}},
      {kind: 'insert', parent: 0, node: 7, index: 3},
      {kind: 'create', node: 8, value: {component: 'Status', props: {state: 'error', message: '匹配失败', busy: false, role: 'alert'}}},
      {kind: 'insert', parent: 0, node: 8, index: 4}
    ]
  },
  StandardReply: {kind: 'ack', page: 'page-1', sequence: 1, revision: 'v1'}
}

// Portable cases consumed by the host, CLI, native installer and external testkit.
const classic = {id: 'classic', title: 'Simple', presentation: 'page', entry: 'views/home.html'}
const standard = {id: 'songs', title: 'Songs', presentation: 'page', renderer: 'standard', registration: 'home', uiEntry: 'code/ui.js', components: ['TrackList', 'Button'], skeleton: 'list'}
const icons = [{id: 'chart', entry: 'icons/list.json', name: 'bars'}]
const slot = {id: 'chart', title: 'Charts', placement: 'explore.cards', template: 'card', icon: {kind: 'plugin', id: 'chart'}}
const permissions = [{name: 'views.open', scope: {renderers: ['standard']}}, {name: 'views.contribute'}]
const manifest = {format: 'bmplugin/1', id: 'fixture.music', version: '1.0.0', hostApiVersion: 2, minAppVersion: minimumApp, entry: 'code/main.js', platforms: ['ios'], permissions}
const invalid = 'invalid_argument'
const mixed = [{...standard, fallback: classic.id}, classic]
const cases = [
  ['legacy', [classic], {minAppVersion: '0.5.2', permissions: [{name: 'views.open'}]}],
  ['standard', [standard]],
  ['standard-primitives', [{...standard, components: ['Stack', 'Grid', 'Text', 'Divider', 'Surface', 'Notice', 'Badge', 'Icon', 'Status', 'Progress']}]],
  ['standard-overlay', [{...standard, components: ['Stack', 'Text', 'Button', 'Input', 'Dialog', 'DialogFooter']}]],
  ['mixed', mixed, {permissions: [{name: 'views.open', scope: {renderers: ['standard', 'webview']}}], minWebView: {ios: '616.1'}}],
  ['content', [standard], {permissions: [...permissions, {name: 'extensions.provide', scope: {contracts: ['bilimusic.content.browse']}}]}, {providers: [{id: 'songs', contract: 'bilimusic.content.browse', title: 'Songs', version: 1}]}],
  ['direct-content', [], {permissions: [...permissions, {name: 'extensions.provide', scope: {contracts: ['bilimusic.content.browse']}}]}, {providers: [{id: 'songs', contract: 'bilimusic.content.browse', title: 'Songs', version: 1}]}],
  ['direct-missing-provider', [], {}, {}, invalid],
  ['content-no-grant', [standard], {}, {providers: [{id: 'songs', contract: 'bilimusic.content.browse', title: 'Songs', version: 1}]}, invalid],
  ['icon-and-slot', [{...standard, icon: {kind: 'host', id: 'play'}}], {}, {icons, slots: [slot]}],
  ['legacy-host-icon', [{...standard, icon: {kind: 'host', id: 'calendar'}}], {}, {}, null, 'calendar'],
  ['legacy-theme-only-icon', [{...standard, icon: {kind: 'host', id: 'theme-system'}}], {}, {}, null, 'theme-system'],
  ['legacy-unknown-slot', [standard], {}, {slots: [{...slot, icon: {kind: 'host', id: 'old-chart'}}]}, null, 'old-chart'],
  ['legacy-command-slot', [standard], {}, {commands: [{id: 'open', title: 'Open', icon: {kind: 'host', id: 'retired-slot'}}]}, null, 'retired-slot'],
  ['invalid-host-icon', [{...standard, icon: {kind: 'host', id: '../calendar'}}], {}, {}, invalid],
  ['unknown-field', [{...standard, style: 'position:fixed'}], {}, {}, invalid],
  ['duplicate-id', [standard, {...classic, id: standard.id}], {}, {}, invalid],
  ['duplicate-registration', [standard, {...standard, id: 'second'}], {}, {}, invalid],
  ['incompatible-app', [standard], {minAppVersion: '0.5.4'}, {}, invalid],
  ['incompatible-host', [standard], {hostApiVersion: 1}, {}, invalid],
  ['bad-path', [{...standard, uiEntry: 'code/../ui.js'}], {}, {}, invalid],
  ['missing-renderers', [standard], {permissions: [{name: 'views.open'}]}, {}, invalid],
  ['inconsistent-renderers', mixed, {}, {}, invalid],
  ['missing-permission', [standard], {permissions: []}, {}, invalid],
  ['missing-fallback', [mixed[0]], {}, {}, invalid],
  ['duplicate-component', [{...standard, components: ['Text', 'Text']}], {}, {}, invalid],
  ['unknown-component', [{...standard, components: ['Script']}], {}, {}, invalid],
  ['wrong-renderer', [{...classic, renderer: 'standard'}], {}, {}, invalid],
  ['no-webview', [standard], {minWebView: {ios: '616'}}, {}, invalid],
  ['command-icon', [standard], {}, {icons, commands: [{id: 'open', title: 'Open', icon: slot.icon}]}],
  ['missing-command-icon', [standard], {}, {commands: [{id: 'open', title: 'Open', icon: slot.icon}]}, invalid],
  ['missing-icon', [standard], {}, {slots: [slot]}, invalid],
  ['foreign-icon', [standard], {}, {icons, slots: [{...slot, icon: {...slot.icon, plugin: 'other.plugin'}}]}, invalid],
  ['duplicate-icon', [standard], {}, {icons: [...icons, ...icons]}, invalid],
  ['oversized-components', [{...standard, components: Array(Object.keys(components).length + 1).fill('Grid')}], {}, {}, invalid],
  ['missing-ui-entry', [{...standard, uiEntry: 'code/missing.js'}], {}, {}, 'missing_resource'],
  ['missing-vector', [standard], {}, {icons: [{...icons[0], name: 'absent'}]}, 'missing_resource']
]
export const manifestCases = cases.map(([id, views, base = {}, rest = {}, error = null, legacyHostIcon]) => ({id, manifest: {...manifest, ...base, contributes: {views, ...rest}}, error, legacyHostIcon}))
export const resources = {'code/main.js': 'export function activate() {}', 'code/ui.js': 'export function render() {}', 'views/home.html': '<main></main>', 'icons/list.json': JSON.stringify({format: 'vector-v1', icons: {bars: ['M0 0L5 5']}})}

// Visual contribution contract (R26 / #205). Every document is closed JSON:
// the catalog below is the single source for the SDK constants, Rust checks,
// CLI archive validation and shared positive/negative fixtures.
const visualPlatforms = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']
const everyPlatform = [...visualPlatforms]
const numericProperty = (unit, min, max) => ({kind: 'number', unit, min, max})
const colorProperty = {kind: 'color', unit: 'color'}
const role = (family, inputs, properties) => ({family, inputs, properties})
const textTransforms = ['opacity', 'color', 'fill', 'stroke', 'strokeWidth', 'scale', 'translateX', 'translateY', 'rotate', 'clipProgress', 'progress']
const action = (permission = null, param = null, capability = null) => ({permission, param, capability})
const numberParam = (min, max, {unit = 'ratio', step} = {}) => ({type: 'number', min, max, unit, ...(step === undefined ? {} : {step})})
const enumParam = (...values) => ({type: 'enum', values})

// Host-shipped built-in layouts (R40). The catalog below is the single source
// for the SDK/Rust metadata, host offline resolution and authoring tools.
const desktopPlatforms = ['macos', 'windows', 'linux']
const mobilePlatforms = ['ios', 'android', 'harmony']
const appPlatforms = [...desktopPlatforms, ...mobilePlatforms]
const floatingPlatforms = [...desktopPlatforms, 'android']
const builtinRegion = (id, accept, extra = {}) => ({type: 'region', id, accept, ...extra})
const builtinDocument = (surface, root, platforms) => ({
  schema: 1,
  surface,
  platforms: [...platforms],
  capabilities: ['visual.layout'],
  root
})

// R42 page structure mirrors the host DOM/CSS that existed before migration:
// the lyric shell keeps its top bar, album pane (cover + metadata), lyric
// scroller and overlays, while the player dock keeps track/favorite, transport,
// progress and tools.  Each public region is a stable, independently
// replaceable node; host containers only supply the existing class names/DOM
// roles so the original styles apply without a redesign.
const fullPlayerLayoutRoot = () => ({
  type: 'column',
  id: 'player.page',
  children: [
    {
      type: 'column',
      id: 'player.view',
      children: [
        {
          type: 'row',
          id: 'player.topbar',
          children: [builtinRegion('player.back', 'control'), builtinRegion('player.actions', 'control', {optional: true})]
        },
        {
          type: 'column',
          id: 'player.album',
          children: [
            builtinRegion('player.cover', 'artwork', {optional: true}),
            {
              type: 'column',
              id: 'player.meta',
              children: [builtinRegion('player.title', 'title')]
            }
          ]
        },
        builtinRegion('player.lyrics', 'text.line'),
        builtinRegion('player.overlay', 'control', {optional: true})
      ]
    },
    {
      type: 'row',
      id: 'player.dock',
      children: [
        {
          type: 'row',
          id: 'player.dock_track_group',
          children: [builtinRegion('player.collapse', 'control', {optional: true}), builtinRegion('player.favorite', 'control')]
        },
        {
          type: 'column',
          id: 'player.dock_center',
          children: [
            {
              type: 'row',
              id: 'player.dock_controls',
              children: [builtinRegion('player.mode', 'control', {optional: true}), builtinRegion('player.transport', 'control'), builtinRegion('player.lyrics_toggle', 'control', {optional: true}), builtinRegion('player.queue', 'control')]
            },
            builtinRegion('player.progress', 'progress')
          ]
        },
        {
          type: 'row',
          id: 'player.dock_tools',
          children: [builtinRegion('player.accessory', 'widget', {optional: true}), builtinRegion('player.toolbar', 'control', {optional: true}), builtinRegion('player.volume', 'control', {optional: true}), builtinRegion('player.commands', 'control', {optional: true})]
        }
      ]
    }
  ]
})

const playerLayoutRoot = fullPlayerLayoutRoot()

const compactPlayerLayoutRoot = {
  type: 'column',
  id: 'player.page',
  children: [
    {
      type: 'column',
      id: 'player.view',
      children: [
        {
          type: 'row',
          id: 'player.topbar',
          children: [builtinRegion('player.back', 'control'), builtinRegion('player.actions', 'control', {optional: true})]
        },
        {
          type: 'column',
          id: 'player.album',
          children: [
            builtinRegion('player.cover', 'artwork', {optional: true}),
            {
              type: 'column',
              id: 'player.meta',
              children: [
                builtinRegion('player.title', 'title'),
                {
                  type: 'row',
                  id: 'player.meta_action_row',
                  children: [builtinRegion('player.favorite', 'control'), builtinRegion('player.meta_actions', 'control', {optional: true})]
                }
              ]
            }
          ]
        },
        builtinRegion('player.lyrics', 'text.line'),
        builtinRegion('player.overlay', 'control', {optional: true})
      ]
    },
    {
      type: 'row',
      id: 'player.dock',
      children: [
        {
          type: 'column',
          id: 'player.dock_center',
          children: [
            {
              type: 'row',
              id: 'player.dock_controls',
              children: [
                builtinRegion('player.mode', 'control', {optional: true}),
                builtinRegion('player.previous', 'control'),
                builtinRegion('player.primary', 'control', {requiredAction: 'playPause'}),
                builtinRegion('player.next', 'control'),
                builtinRegion('player.queue', 'control'),
                builtinRegion('player.lyrics_toggle', 'control', {optional: true})
              ]
            },
            builtinRegion('player.progress', 'progress')
          ]
        },
        builtinRegion('player.toolbar', 'control', {optional: true}),
        builtinRegion('player.volume', 'control', {optional: true}),
        builtinRegion('player.accessory', 'widget', {optional: true})
      ]
    }
  ]
}

const lyricsLayoutRoot = fullPlayerLayoutRoot()

// The legacy mini-player target is the volume/attachment surface only. Whole
// window layouts use the explicit mini-player-window target below.
const miniPlayerAttachmentRoot = {
  type: 'column',
  gap: 'small',
  padding: 'small',
  children: [
    {
      type: 'row',
      gap: 'small',
      align: 'center',
      children: [builtinRegion('player.accessory', 'widget', {optional: true, width: 96}), builtinRegion('player.volume', 'control', {requiredAction: 'volume', grow: 1})]
    }
  ]
}

const miniPlayerWindowRoot = {
  type: 'column',
  id: 'player.mini',
  children: [
    {
      type: 'row',
      id: 'player.window_actions',
      children: [builtinRegion('player.collapse', 'control'), builtinRegion('player.back', 'control')]
    },
    builtinRegion('player.cover', 'artwork', {optional: true}),
    builtinRegion('player.title', 'title'),
    {
      type: 'row',
      id: 'player.window_controls',
      children: [builtinRegion('player.favorite', 'control'), builtinRegion('player.transport', 'control'), builtinRegion('player.queue', 'control'), builtinRegion('player.lyrics_toggle', 'control'), builtinRegion('player.volume', 'control', {optional: true})]
    },
    builtinRegion('player.progress', 'progress')
  ]
}

const playerBarRoot = {
  type: 'column',
  id: 'player.bar',
  children: [
    {
      type: 'row',
      id: 'player.bar_track_group',
      children: [builtinRegion('player.title', 'title'), builtinRegion('player.favorite', 'control')]
    },
    {
      type: 'row',
      id: 'player.bar_track_group_lyrics',
      children: [builtinRegion('player.collapse', 'control', {optional: true})]
    },
    {
      type: 'column',
      id: 'player.bar_center',
      children: [
        {
          type: 'row',
          id: 'player.bar_controls',
          children: [builtinRegion('player.mode', 'control', {optional: true}), builtinRegion('player.transport', 'control'), builtinRegion('player.lyrics_toggle', 'control', {optional: true}), builtinRegion('player.queue', 'control')]
        },
        builtinRegion('player.progress', 'progress')
      ]
    },
    {
      type: 'row',
      id: 'player.bar_tools',
      children: [builtinRegion('player.toolbar', 'control', {optional: true}), builtinRegion('player.volume', 'control', {optional: true}), builtinRegion('player.commands', 'control', {optional: true})]
    }
  ]
}

const floatingLyricsRoot = {
  type: 'column',
  children: [builtinRegion('lyrics.content', ['text.line', 'text.word'], {grow: 1})]
}

const largeScreenRoot = {
  type: 'column',
  id: 'large.player',
  children: [
    {
      type: 'row',
      id: 'large.header',
      children: [
        builtinRegion('player.back', 'control'),
        builtinRegion('player.heading', 'title', {optional: true, grow: 1}),
        {
          type: 'row',
          id: 'large.header_actions',
          children: [builtinRegion('player.toolbar', 'control', {optional: true}), builtinRegion('player.queue', 'control', {optional: true}), builtinRegion('player.replace_video', 'control', {optional: true})]
        },
        builtinRegion('player.lyrics_toggle', 'control')
      ]
    },
    {
      type: 'row',
      id: 'large.body',
      children: [
        {
          type: 'column',
          id: 'large.info',
          children: [builtinRegion('player.cover', 'artwork', {optional: true}), builtinRegion('player.title', 'title'), builtinRegion('player.progress', 'progress'), builtinRegion('player.transport', 'control'), builtinRegion('player.error', 'control', {optional: true})]
        },
        builtinRegion('player.lyrics', 'text.line', {grow: 1})
      ]
    },
    {
      type: 'row',
      id: 'large.footer',
      children: [
        builtinRegion('player.lyrics_progress', 'progress', {optional: true}),
        {
          type: 'row',
          id: 'large.extras',
          children: [
            builtinRegion('player.favorite', 'control'),
            builtinRegion('player.mode', 'control', {optional: true}),
            builtinRegion('player.collection', 'control', {optional: true}),
            builtinRegion('player.lyrics_queue', 'control', {optional: true}),
            builtinRegion('player.lyrics_chapter', 'control', {optional: true}),
            builtinRegion('player.actions', 'control', {optional: true}),
            builtinRegion('player.volume', 'control', {optional: true})
          ]
        },
        builtinRegion('player.lyrics_transport', 'control', {optional: true}),
        builtinRegion('player.lyrics_tools', 'control', {optional: true}),
        builtinRegion('player.lyrics_error', 'control', {optional: true})
      ]
    }
  ]
}

const largeScreenDockRoot = {
  type: 'row',
  id: 'large.dock',
  children: [
    builtinRegion('player.title', 'title'),
    builtinRegion('player.transport', 'control'),
    {
      type: 'row',
      id: 'large.dock_actions',
      children: [builtinRegion('player.actions', 'control', {optional: true}), builtinRegion('player.queue', 'control')]
    }
  ]
}

const immersiveRoot = {
  type: 'column',
  gap: 'medium',
  padding: 'medium',
  children: [
    {
      type: 'row',
      gap: 'small',
      align: 'center',
      children: [builtinRegion('player.back', 'control'), builtinRegion('player.title', 'title', {grow: 1}), builtinRegion('player.favorite', 'control')]
    },
    {
      type: 'row',
      gap: 'medium',
      grow: 1,
      children: [builtinRegion('player.cover', 'artwork', {optional: true, grow: 1}), builtinRegion('player.lyrics', 'text.line', {grow: 1, minHeight: 120})]
    },
    builtinRegion('player.progress', 'progress'),
    {
      type: 'row',
      gap: 'small',
      align: 'center',
      children: [builtinRegion('player.accessory', 'widget', {optional: true, width: 104}), builtinRegion('player.transport', 'control', {grow: 1}), builtinRegion('player.volume', 'control', {optional: true}), builtinRegion('player.lyrics_toggle', 'control'), builtinRegion('player.queue', 'control')]
    }
  ]
}

function collectBuiltinRegions(document) {
  const regions = []
  const visit = node => {
    if (!node || typeof node !== 'object') return
    if (node.type === 'region' && typeof node.id === 'string') {
      regions.push({
        id: node.id,
        accept: Array.isArray(node.accept) ? [...node.accept] : node.accept,
        optional: node.optional === true,
        ...(typeof node.requiredAction === 'string' ? {requiredAction: node.requiredAction} : {})
      })
    }
    if (Array.isArray(node.children)) for (const child of node.children) visit(child)
  }
  visit(document.root)
  if (Array.isArray(document.breakpoints)) for (const point of document.breakpoints) if (point && typeof point === 'object') visit(point.root)
  return regions
}

const builtinLayoutDefinitions = [
  {surface: 'player', title: '内置播放页', platforms: appPlatforms, root: playerLayoutRoot},
  {surface: 'lyrics', title: '内置歌词页', platforms: appPlatforms, root: lyricsLayoutRoot},
  {surface: 'immersive', title: '内置沉浸播放页', platforms: appPlatforms, root: immersiveRoot},
  {surface: 'mini-player', title: '内置迷你播放器附件', platforms: desktopPlatforms, root: miniPlayerAttachmentRoot},
  {surface: 'mini-player-window', title: '内置迷你播放窗口', platforms: desktopPlatforms, root: miniPlayerWindowRoot},
  {surface: 'player-bar', title: '内置常驻播放栏', platforms: appPlatforms, root: playerBarRoot},
  {surface: 'compact-player', title: '内置紧凑播放页', platforms: mobilePlatforms, root: compactPlayerLayoutRoot},
  {surface: 'floating-lyrics', title: '内置悬浮歌词页', platforms: floatingPlatforms, root: floatingLyricsRoot},
  {surface: 'large-screen', title: '内置大屏播放页', platforms: ['car'], root: largeScreenRoot},
  {surface: 'large-screen-dock', title: '内置大屏常驻播放栏', platforms: ['car'], root: largeScreenDockRoot}
]
const builtinLayoutDefaults = new Map()
for (const definition of builtinLayoutDefinitions) builtinLayoutDefaults.set(definition.surface, Math.max(builtinLayoutDefaults.get(definition.surface) ?? 0, 1))
function compareBuiltinLayouts(left, right) {
  if (left.surface < right.surface) return -1
  if (left.surface > right.surface) return 1
  return left.version - right.version
}
const visualBuiltinLayouts = builtinLayoutDefinitions
  .map(definition => {
    const document = builtinDocument(definition.surface, definition.root, definition.platforms)
    return {
      kind: 'builtin',
      schema: 1,
      reference: `builtin/${definition.surface}@1`,
      surface: definition.surface,
      version: 1,
      title: definition.title,
      default: builtinLayoutDefaults.get(definition.surface) === 1,
      platforms: [...definition.platforms],
      capabilities: ['visual.layout'],
      regions: collectBuiltinRegions(document),
      document
    }
  })
  .sort(compareBuiltinLayouts)

export const visual = {
  presentation: {
    'parts': [
      'heading',
      'heading.primary',
      'heading.secondary',
      'control',
      'control.pressed',
      'track',
      'track.art',
      'track.meta',
      'track.field',
      'track.title',
      'queue',
      'queue.row',
      'queue.selected',
      'lyrics',
      'lyrics.line',
      'lyrics.current',
      'lyrics.currentText',
      'lyrics.inactive',
      'lyrics.text',
      'lyrics.translation',
      'lyrics.body',
      'lyrics.following',
      'lyrics.context',
      'decoration',
      'paths',
      'shape',
      'dial',
      'dial.body',
      'dial.input',
      'dial.heading',
      'dial.center',
      'dial.ring',
      'dial.rim',
      'transport',
      'playPause',
      'queue.icon',
      'queue.label',
      'select',
      'status',
      'progress',
      'progress.track',
      'progress.time',
      'progress.duration',
      'progress.input',
      'control.region',
      'previous',
      'next',
      'favorite',
      'art',
      'node',
      'surface',
      'background'
    ],
    'properties': [
      '--cyan',
      '--layout-accent',
      '--layout-ink',
      '--part-size',
      'align-items',
      'align-self',
      'aspect-ratio',
      'background',
      'border',
      'border-bottom',
      'border-radius',
      'bottom',
      'box-shadow',
      'color',
      'display',
      'fill',
      'filter',
      'flex',
      'flex-direction',
      'flex-wrap',
      'font-family',
      'font-size',
      'font-weight',
      'gap',
      'grid-column',
      'grid-row',
      'grid-template-columns',
      'height',
      'inset',
      'isolation',
      'justify-content',
      'left',
      'letter-spacing',
      'line-height',
      'margin',
      'margin-block',
      'margin-top',
      'mask-image',
      'max-height',
      'max-width',
      'min-height',
      'min-width',
      'object-fit',
      'opacity',
      'overflow',
      'padding',
      'padding-inline',
      'padding-right',
      'place-items',
      'pointer-events',
      'position',
      'right',
      'stroke',
      'text-align',
      'text-overflow',
      'text-shadow',
      'text-wrap',
      'top',
      'transform',
      'visibility',
      'white-space',
      'width',
      'z-index'
    ],
    'pages': ['track', 'lyrics', 'queue'],
    'events': ['select', 'menu', 'seek', 'after'],
    'functions': ['linear-gradient', 'radial-gradient', 'var', 'min', 'max', 'clamp', 'calc', 'scale'],
    'tokens': ['--layout-ink', '--layout-accent', '--layout-face', '--layout-face-alt', '--layout-accent-soft', '--text-12', '--text-14', '--text-15', '--part-size']
  },
  schema: 1,
  minimumApp: '0.6.0',
  limits: {
    manifestEntries: 50,
    documentBytes: 65536,
    tracks: 64,
    keyframes: 128,
    nodes: 256,
    depth: 12,
    params: 64,
    paths: 64,
    pathPoints: 64,
    masks: 32,
    gradientStops: 8,
    states: 32,
    transitions: 128,
    gestures: 16,
    bindings: 16,
    layoutNodes: 256,
    breakpoints: 6,
    variants: 12,
    presetEntries: 64
  },
  categories: ['layouts', 'widgets', 'effects', 'presets'],
  platforms: everyPlatform,
  roles: {
    'navigation.stack': role('navigation', ['progress', 'intent', 'axis', 'direction', 'settle'], ['opacity', 'scale', 'translateX', 'translateY', 'translateZ', 'clipProgress', 'radiusPx', 'blurPx']),
    'navigation.tabs': role('navigation', ['progress', 'intent', 'direction', 'settle'], ['opacity', 'scale', 'translateX', 'translateY', 'clipProgress', 'color']),
    overlay: role('overlay', ['progress', 'intent', 'settle'], ['opacity', 'scale', 'translateY', 'blurPx', 'clipProgress', 'color']),
    'player.surface': role('surface', ['progress', 'intent', 'axis', 'settle'], ['opacity', 'scale', 'translateY', 'translateZ', 'radiusPx', 'clipProgress', 'blurPx']),
    artwork: role('shared', ['progress', 'fromRect', 'toRect', 'clip', 'radius'], ['opacity', 'scale', 'translateX', 'translateY', 'radiusPx', 'clipProgress']),
    avatar: role('shared', ['progress', 'fromRect', 'toRect', 'clip', 'radius'], ['opacity', 'scale', 'translateX', 'translateY', 'radiusPx', 'clipProgress']),
    title: role('shared', ['progress', 'fromRect', 'toRect', 'measure'], ['opacity', 'scale', 'translateX', 'translateY', 'color']),
    container: role('shared', ['progress', 'fromRect', 'toRect', 'clip', 'radius'], ['opacity', 'scale', 'translateX', 'translateY', 'radiusPx', 'clipProgress', 'backgroundColor']),
    'text.line': role('text', ['line.progress', 'index', 'measure', 'visibility'], textTransforms),
    'text.word': role('text', ['word.progress', 'line.progress', 'index', 'measure'], textTransforms),
    'text.translation': role('text', ['line.progress', 'index', 'measure', 'visibility'], textTransforms),
    background: role('scene', ['clock', 'theme', 'artwork', 'bands', 'energy', 'peak'], ['opacity', 'scale', 'rotate', 'blurPx', 'color', 'brightness', 'saturation']),
    scene: role('scene', ['clock', 'theme', 'artwork', 'bands', 'energy', 'peak'], ['opacity', 'scale', 'translateX', 'translateY', 'rotate', 'blurPx', 'brightness', 'saturation']),
    visualizer: role('scene', ['clock', 'bands', 'energy', 'peak'], ['opacity', 'scale', 'translateY', 'rotate', 'value', 'color', 'brightness']),
    control: role('control', ['pressed', 'focused', 'selected', 'visible'], ['opacity', 'scale', 'radiusPx', 'translateY', 'color', 'backgroundColor']),
    indicator: role('control', ['pressed', 'focused', 'selected', 'task.progress', 'visible'], ['opacity', 'scale', 'translateX', 'progress', 'color', 'backgroundColor']),
    progress: role('control', ['task.progress', 'value', 'visible'], ['opacity', 'scale', 'clipProgress', 'progress', 'color', 'backgroundColor']),
    'list.item': role('list', ['visibility', 'selected', 'pressed', 'index'], ['opacity', 'scale', 'translateX', 'translateY', 'clipProgress', 'radiusPx', 'backgroundColor']),
    widget: role('widget', ['state', 'param', 'signal', 'press', 'focus'], ['opacity', 'scale', 'rotate', 'translateX', 'translateY', 'radiusPx', 'color', 'backgroundColor']),
    'plugin.surface': role('plugin', ['state', 'param', 'signal', 'visibility'], ['opacity', 'scale', 'translateX', 'translateY', 'radiusPx', 'color'])
  },
  intents: ['back', 'forward', 'push', 'pop', 'tab', 'open', 'close', 'enter', 'exit', 'highlight', 'reveal', 'select', 'press', 'hover', 'focus', 'progress', 'theme', 'visibility'],
  surfaces: ['player', 'lyrics', 'immersive', 'mini-player', 'mini-player-window', 'player-bar', 'compact-player', 'floating-lyrics', 'large-screen', 'large-screen-dock', 'queue', 'navigation', 'overlay', 'plugin-page'],
  builtinLayouts: visualBuiltinLayouts,
  layoutDerivation: {
    schema: 1,
    minimumApp: '0.6.3',
    maxVersion: 10000,
    strictSurfacePlatforms: ['mini-player-window', 'player-bar'],
    documentKeys: ['schema', 'surface', 'base', 'adjustments', 'platforms', 'capabilities'],
    baseKeys: ['kind', 'surface', 'version', 'reference'],
    adjustments: {
      replace: {required: ['op', 'region', 'node'], optional: []},
      hide: {required: ['op', 'region'], optional: []},
      remove: {required: ['op', 'region'], optional: []},
      move: {required: ['op', 'region'], optional: ['before', 'after']}
    }
  },
  inputs: [
    {id: 'navigation.progress', unit: 'ratio', capability: 'navigation.progress'},
    {id: 'navigation.tabs', unit: 'ratio', capability: 'navigation.tabs'},
    {id: 'overlay.progress', unit: 'ratio', capability: 'overlay.progress'},
    {id: 'artwork.snapshot', unit: 'ratio', capability: 'artwork.snapshot'},
    {id: 'text.measure', unit: 'ratio', capability: 'text.measure'},
    {id: 'player.surface', unit: 'ratio', capability: 'player.progress'},
    {id: 'player.progress', unit: 'ratio', capability: 'player.progress'},
    {id: 'player.clock', unit: 'ms', capability: 'player.progress'},
    {id: 'lyrics.clock', unit: 'ms', capability: 'lyrics.clock'},
    {id: 'lyrics.line', unit: 'ratio', capability: 'text.measure'},
    {id: 'lyrics.word', unit: 'ratio', capability: 'lyrics.word'},
    {id: 'lyrics.translation', unit: 'ratio', capability: 'lyrics.translation'},
    {id: 'task.progress', unit: 'ratio', capability: 'visual.keyframes'},
    {id: 'list.visibility', unit: 'ratio', capability: 'visual.keyframes'},
    {id: 'control.press', unit: 'ratio', capability: 'input.pointer'},
    {id: 'control.value', unit: 'ratio', capability: 'input.pointer'},
    {id: 'theme.mode', unit: 'ratio', capability: 'theme.materials'},
    {id: 'gesture.angle', unit: 'deg', capability: 'input.gesture'},
    {id: 'gesture.distance', unit: 'px', capability: 'input.gesture'},
    {id: 'gesture.value', unit: 'ratio', capability: 'input.gesture'},
    {id: 'host.clock', unit: 'ms', capability: 'visual.keyframes'},
    {id: 'audio.bands', unit: 'ratio', capability: 'audio.bands'},
    {id: 'audio.energy', unit: 'ratio', capability: 'audio.energy'},
    {id: 'audio.peak', unit: 'ratio', capability: 'audio.peak'}
  ],
  drivers: [
    'navigation.progress',
    'navigation.tabs',
    'overlay.progress',
    'artwork.snapshot',
    'text.measure',
    'player.surface',
    'player.progress',
    'player.clock',
    'lyrics.clock',
    'lyrics.line',
    'lyrics.word',
    'lyrics.translation',
    'task.progress',
    'list.visibility',
    'control.press',
    'control.value',
    'theme.mode',
    'gesture.angle',
    'gesture.distance',
    'gesture.value',
    'host.clock',
    'audio.bands',
    'audio.energy',
    'audio.peak'
  ],
  properties: {
    opacity: numericProperty('ratio', 0, 1),
    scale: numericProperty('ratio', 0, 10),
    radiusPx: numericProperty('px', 0, 4096),
    blurPx: numericProperty('px', 0, 256),
    translateX: numericProperty('px', -10000, 10000),
    translateY: numericProperty('px', -10000, 10000),
    translateZ: numericProperty('px', -10000, 10000),
    rotate: numericProperty('deg', -3600, 3600),
    rotateX: numericProperty('deg', -3600, 3600),
    rotateY: numericProperty('deg', -3600, 3600),
    strokeWidth: numericProperty('px', 0, 256),
    clipProgress: numericProperty('ratio', 0, 1),
    progress: numericProperty('ratio', 0, 1),
    offsetDistance: numericProperty('ratio', 0, 1),
    brightness: numericProperty('ratio', 0, 4),
    saturation: numericProperty('ratio', 0, 4),
    value: numericProperty('ratio', -1000000, 1000000),
    color: colorProperty,
    fill: colorProperty,
    stroke: colorProperty,
    backgroundColor: colorProperty,
    borderColor: colorProperty
  },
  easings: ['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end', 'cubic-out', 'cubic-in-out', 'back-out', 'bounce-out', 'elastic-out'],
  nodeOps: ['const', 'param', 'input', 'add', 'sub', 'mul', 'div', 'min', 'max', 'sin', 'cos', 'abs', 'floor', 'round', 'clamp', 'range', 'lerp', 'mixColor', 'seededRandom'],
  capabilities: {
    'navigation.progress': everyPlatform,
    'navigation.tabs': everyPlatform,
    'overlay.progress': everyPlatform,
    'player.progress': everyPlatform,
    'artwork.snapshot': everyPlatform,
    'text.measure': everyPlatform,
    'lyrics.clock': everyPlatform,
    'lyrics.word': everyPlatform,
    'lyrics.translation': everyPlatform,
    'theme.materials': everyPlatform,
    'visual.keyframes': everyPlatform,
    'visual.paths': everyPlatform,
    'visual.masks': everyPlatform,
    'visual.states': everyPlatform,
    'visual.gestures': everyPlatform,
    'visual.layout': everyPlatform,
    'visual.widgets': everyPlatform,
    'visual.presets': everyPlatform,
    'input.pointer': everyPlatform,
    'input.gesture': everyPlatform,
    'input.keyboard': everyPlatform,
    'input.wheel': ['macos', 'windows', 'linux', 'ios', 'android', 'harmony'],
    'audio.bands': everyPlatform,
    'audio.energy': everyPlatform,
    'audio.peak': everyPlatform,
    'render.waapi': everyPlatform,
    'render.canvas2d': everyPlatform,
    'render.webgl2': everyPlatform
  },
  unsupportedCapabilities: ['render.worker', 'platform.snapshot', 'platform.native-window', 'window.floating', 'render.shader'],
  drawing: {
    backends: ['auto', 'canvas2d', 'pixi', 'three'],
    layerKinds: ['rect', 'ellipse', 'path', 'bars', 'particles'],
    limits: {layers: 32, instances: 256, bars: 64}
  },
  actions: {
    'display.next': action(),
    'display.previous': action(),
    'display.toggle': action(),
    'display.set': action(null, enumParam('lyrics', 'cover', 'stage')),
    'player.toggle': action('player.control'),
    'player.playPause': action('player.control'),
    'player.play': action('player.control'),
    'player.pause': action('player.control'),
    'player.next': action('player.control'),
    'player.previous': action('player.control'),
    'player.seek': action('player.control', numberParam(0, 1, {step: 0.001})),
    'player.setVolume': action('player.control', numberParam(0, 1, {step: 0.01})),
    'player.setSpeed': action('player.control', numberParam(0.25, 4, {step: 0.05})),
    'player.setMode': action('player.control', enumParam('ordered', 'repeat', 'single', 'shuffle')),
    'player.favorite': action('library.write', {type: 'boolean'}),
    'player.toggleFavorite': action('library.write', {type: 'boolean'}),
    'host.back': action(),
    'host.close': action(),
    'host.expand': action(),
    'host.collapse': action(),
    'host.openQueue': action(),
    'window.toggleFloating': action(null, {type: 'boolean'}, 'window.floating')
  },
  hostControls: ['playPause', 'play', 'pause', 'previous', 'next', 'seek', 'volume', 'queue', 'favorite', 'lyrics', 'mode', 'speed', 'back', 'close', 'expand', 'collapse', 'cover', 'title', 'duration'],
  hostRefCategories: ['controls'],
  gestureKinds: ['rotation', 'drag', 'tap', 'press', 'wheel', 'key'],
  gestureAxes: ['x', 'y', 'angle', 'radial'],
  gestureEvents: ['start', 'update', 'end', 'cancel', 'tap', 'press'],
  gestureInputs: ['value', 'delta', 'progress', 'angle', 'distance', 'velocity', 'step'],
  stateEvents: ['pointer.down', 'pointer.move', 'pointer.up', 'pointer.cancel', 'key.down', 'key.up', 'focus', 'blur', 'gesture.start', 'gesture.update', 'gesture.end', 'gesture.cancel', 'gesture.tap', 'timeout', 'enter', 'leave', 'disabled', 'enabled', 'release'],
  layoutNodeTypes: ['row', 'column', 'stack', 'grid', 'absolute', 'region', 'component', 'widget', 'space', 'canvas'],
  pathKinds: ['line', 'polyline', 'arc', 'circle', 'ellipse', 'rect', 'cubic', 'quadratic'],
  maskKinds: ['rect', 'ellipse', 'linear-gradient', 'radial-gradient', 'path'],
  paramTypes: ['number', 'color', 'boolean', 'enum', 'string'],
  paramUnits: ['ratio', 'px', 'deg', 'ms', 'none'],
  options: {
    schema: 1,
    minimumApp: '0.6.4',
    stepTolerance: 1e-9,
    limits: {options: 64, bindings: 16, pathLength: 384, pathSegments: 12, labelLength: 160, groupLength: 64, valueLabels: 32},
    targetTypes: ['component', 'effect', 'style', 'region'],
    tiers: ['basic', 'advanced'],
    styleKinds: {
      '--cyan': 'color',
      '--layout-accent': 'color',
      '--layout-ink': 'color',
      '--part-size': 'number',
      'align-items': 'enum',
      'align-self': 'enum',
      'aspect-ratio': 'number',
      'background': 'color',
      'border': 'color',
      'border-bottom': 'color',
      'border-radius': 'number',
      'bottom': 'number',
      'box-shadow': 'color',
      'color': 'color',
      'display': 'enum',
      'fill': 'color',
      'filter': 'enum',
      'flex': 'number',
      'flex-direction': 'enum',
      'flex-wrap': 'enum',
      'font-family': 'enum',
      'font-size': 'number',
      'font-weight': 'number',
      'gap': 'number',
      'grid-column': 'enum',
      'grid-row': 'enum',
      'grid-template-columns': 'enum',
      'height': 'number',
      'inset': 'number',
      'isolation': 'enum',
      'justify-content': 'enum',
      'left': 'number',
      'letter-spacing': 'number',
      'line-height': 'number',
      'margin': 'number',
      'margin-block': 'number',
      'margin-top': 'number',
      'mask-image': 'enum',
      'max-height': 'number',
      'max-width': 'number',
      'min-height': 'number',
      'min-width': 'number',
      'object-fit': 'enum',
      'opacity': 'number',
      'overflow': 'enum',
      'padding': 'number',
      'padding-inline': 'number',
      'padding-right': 'number',
      'place-items': 'enum',
      'pointer-events': 'enum',
      'position': 'enum',
      'right': 'number',
      'stroke': 'color',
      'text-align': 'enum',
      'text-overflow': 'enum',
      'text-shadow': 'color',
      'text-wrap': 'enum',
      'top': 'number',
      'transform': 'enum',
      'visibility': 'enum',
      'white-space': 'enum',
      'width': 'number',
      'z-index': 'number'
    },
    styleNumberRules: {
      '--part-size': {'min': 0, 'units': ['px']},
      'aspect-ratio': {'min': 0, 'units': ['none', 'ratio']},
      'border-radius': {'min': 0, 'units': ['px']},
      'bottom': {'units': ['px']},
      'flex': {'min': 0, 'units': ['none', 'ratio']},
      'font-size': {'min': 0, 'units': ['px']},
      'font-weight': {'max': 1000, 'min': 1, 'units': ['none']},
      'gap': {'min': 0, 'units': ['px']},
      'height': {'min': 0, 'units': ['px']},
      'inset': {'units': ['px']},
      'left': {'units': ['px']},
      'letter-spacing': {'units': ['px']},
      'line-height': {'min': 0, 'units': ['none', 'ratio', 'px']},
      'margin': {'units': ['px']},
      'margin-block': {'units': ['px']},
      'margin-top': {'units': ['px']},
      'max-height': {'min': 0, 'units': ['px']},
      'max-width': {'min': 0, 'units': ['px']},
      'min-height': {'min': 0, 'units': ['px']},
      'min-width': {'min': 0, 'units': ['px']},
      'opacity': {'max': 1, 'min': 0, 'units': ['none', 'ratio']},
      'padding': {'min': 0, 'units': ['px']},
      'padding-inline': {'min': 0, 'units': ['px']},
      'padding-right': {'min': 0, 'units': ['px']},
      'right': {'units': ['px']},
      'top': {'units': ['px']},
      'width': {'min': 0, 'units': ['px']},
      'z-index': {'integer': true, 'units': ['none']}
    },
    styleEnumRules: {
      'align-items': {
        kind: 'values',
        values: [
          'normal',
          'stretch',
          'center',
          'start',
          'end',
          'flex-start',
          'flex-end',
          'baseline',
          'self-start',
          'self-end',
          'safe center',
          'unsafe center',
          'safe start',
          'unsafe start',
          'safe end',
          'unsafe end',
          'safe flex-start',
          'unsafe flex-start',
          'safe flex-end',
          'unsafe flex-end',
          'safe self-start',
          'unsafe self-start',
          'safe self-end',
          'unsafe self-end'
        ]
      },
      'align-self': {
        kind: 'values',
        values: [
          'auto',
          'normal',
          'stretch',
          'center',
          'start',
          'end',
          'flex-start',
          'flex-end',
          'baseline',
          'self-start',
          'self-end',
          'safe center',
          'unsafe center',
          'safe start',
          'unsafe start',
          'safe end',
          'unsafe end',
          'safe flex-start',
          'unsafe flex-start',
          'safe flex-end',
          'unsafe flex-end',
          'safe self-start',
          'unsafe self-start',
          'safe self-end',
          'unsafe self-end'
        ]
      },
      'display': {
        kind: 'values',
        values: ['none', 'block', 'inline', 'inline-block', 'flex', 'inline-flex', 'grid', 'inline-grid', 'contents', 'flow-root', 'list-item', 'table', 'inline-table', 'table-row', 'table-cell', 'table-column', 'table-row-group', 'table-header-group', 'table-footer-group', 'table-caption']
      },
      'filter': {kind: 'values', values: ['none']},
      'flex-direction': {kind: 'values', values: ['row', 'row-reverse', 'column', 'column-reverse']},
      'flex-wrap': {kind: 'values', values: ['nowrap', 'wrap', 'wrap-reverse']},
      'font-family': {kind: 'values', values: ['system-ui', 'sans-serif', 'serif', 'monospace', 'cursive', 'fantasy', 'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded']},
      'grid-column': {kind: 'values', values: ['auto']},
      'grid-row': {kind: 'values', values: ['auto']},
      'grid-template-columns': {kind: 'values', values: ['none']},
      'isolation': {kind: 'values', values: ['auto', 'isolate']},
      'justify-content': {
        kind: 'values',
        values: ['normal', 'flex-start', 'flex-end', 'center', 'space-between', 'space-around', 'space-evenly', 'start', 'end', 'stretch', 'left', 'right', 'safe center', 'unsafe center', 'safe start', 'unsafe start', 'safe end', 'unsafe end', 'safe flex-start', 'unsafe flex-start', 'safe flex-end', 'unsafe flex-end']
      },
      'mask-image': {kind: 'values', values: ['none']},
      'object-fit': {kind: 'values', values: ['contain', 'cover', 'fill', 'none', 'scale-down']},
      'overflow': {kind: 'values', values: ['visible', 'hidden', 'clip', 'scroll', 'auto']},
      'place-items': {
        kind: 'values',
        values: [
          'normal',
          'stretch',
          'center',
          'start',
          'end',
          'flex-start',
          'flex-end',
          'baseline',
          'self-start',
          'self-end',
          'safe center',
          'unsafe center',
          'safe start',
          'unsafe start',
          'safe end',
          'unsafe end',
          'safe flex-start',
          'unsafe flex-start',
          'safe flex-end',
          'unsafe flex-end',
          'safe self-start',
          'unsafe self-start',
          'safe self-end',
          'unsafe self-end'
        ]
      },
      'pointer-events': {kind: 'values', values: ['auto', 'none']},
      'position': {kind: 'values', values: ['static', 'relative', 'absolute']},
      'text-align': {kind: 'values', values: ['start', 'end', 'left', 'right', 'center', 'justify']},
      'text-overflow': {kind: 'values', values: ['clip', 'ellipsis']},
      'text-wrap': {kind: 'values', values: ['wrap', 'nowrap', 'balance', 'pretty', 'stable']},
      'transform': {kind: 'values', values: ['none']},
      'visibility': {kind: 'values', values: ['visible', 'hidden', 'collapse']},
      'white-space': {kind: 'values', values: ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line', 'break-spaces']}
    }
  },
  sensitiveTokens: ['account', 'uid', 'token', 'secret', 'password', 'cookie', 'credential', 'authorization', 'session', 'file', 'path', 'url', 'origin', 'query', 'permission', 'grant', 'html', 'script', 'css', 'selector']
}

const fullPlatforms = [...visualPlatforms]

const riverManifest = {
  format: 'bmplugin/1',
  id: 'river.motion',
  version: '1.0.0',
  hostApiVersion: 2,
  minAppVersion: '0.6.0',
  platforms: fullPlatforms,
  entry: null,
  permissions: [],
  contributes: {
    effects: [{id: 'depth', title: '景深返回', entry: 'effects/depth.json'}]
  }
}

const riverDepth = {
  schema: 1,
  match: {role: 'navigation.stack', intent: 'back'},
  driver: 'navigation.progress',
  capabilities: ['navigation.progress', 'visual.keyframes'],
  platforms: fullPlatforms,
  tracks: [
    {
      target: 'destination.content',
      property: 'scale',
      keys: [
        [0, 0.96],
        [1, 1]
      ],
      easing: 'ease-out'
    },
    {
      target: 'destination.scrim',
      property: 'opacity',
      keys: [
        [0, 0.14],
        [1, 0]
      ]
    },
    {
      target: 'source.decoration',
      property: 'radiusPx',
      keys: [
        [0, 0],
        [0.3, 18],
        [1, 18]
      ]
    }
  ],
  fallback: 'host'
}

const lunaManifest = {
  format: 'bmplugin/1',
  id: 'luna.type',
  version: '1.0.0',
  hostApiVersion: 2,
  minAppVersion: '0.6.0',
  platforms: fullPlatforms,
  entry: null,
  permissions: [],
  contributes: {
    effects: [{id: 'word-highlight', title: '逐字高亮', entry: 'effects/word-highlight.json'}]
  }
}

const lunaHighlight = {
  schema: 1,
  match: {role: 'text.word', intent: 'highlight'},
  driver: 'lyrics.word',
  capabilities: ['lyrics.word', 'lyrics.clock', 'visual.keyframes'],
  platforms: fullPlatforms,
  params: [{id: 'accent', type: 'color', default: '#51dbea', label: '高亮颜色'}],
  tracks: [
    {
      target: 'text.word',
      property: 'color',
      keys: [
        [0, '#82909e'],
        [1, '#51dbea']
      ],
      easing: 'ease-out'
    },
    {
      target: 'text.word',
      property: 'scale',
      keys: [
        [0, 1],
        [1, 1.06]
      ],
      easing: 'ease-out'
    },
    {
      target: 'text.translation',
      property: 'opacity',
      keys: [
        [0, 0],
        [1, 1]
      ]
    }
  ],
  fallback: 'host'
}

const studioManifest = {
  format: 'bmplugin/1',
  id: 'studio.split',
  version: '1.0.0',
  hostApiVersion: 2,
  minAppVersion: '0.6.0',
  platforms: fullPlatforms,
  entry: null,
  permissions: [{name: 'player.control'}],
  dependencies: [
    {id: 'river.motion', range: '>=1.0.0'},
    {id: 'luna.type', range: '>=1.0.0'}
  ],
  contributes: {
    layouts: [{id: 'compact', title: '紧凑播放页', entry: 'layouts/compact.json'}],
    widgets: [{id: 'dial', title: '音量转盘', entry: 'widgets/dial.json'}],
    presets: [{id: 'clear-dream', title: '满船清梦', entry: 'presets/clear-dream.json'}]
  }
}

const studioLayout = {
  schema: 1,
  surface: 'player',
  capabilities: ['visual.layout'],
  platforms: fullPlatforms,
  root: {
    type: 'column',
    gap: 'small',
    padding: 'medium',
    children: [
      {type: 'region', id: 'player.lyrics', accept: 'text.line', grow: 1},
      {type: 'region', id: 'player.accessory', accept: 'widget', optional: true},
      {type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'playPause'}
    ]
  }
}

const studioWidget = {
  schema: 1,
  surfaces: ['compact-player', 'mini-player'],
  regions: ['compact.controls', 'mini-player.expanded'],
  minSize: {width: 72, height: 72},
  idealSize: {width: 96, height: 96},
  focusable: true,
  accessibleName: '音量转盘',
  capabilities: ['visual.widgets', 'visual.layout', 'visual.gestures', 'input.gesture', 'input.pointer'],
  platforms: fullPlatforms,
  root: {
    type: 'column',
    gap: 'small',
    children: [
      {type: 'component', ref: 'host/controls/playPause'},
      {type: 'space', grow: 1}
    ]
  },
  gestures: [
    {
      id: 'dial',
      kind: 'rotation',
      axis: 'angle',
      deadzone: 0.04,
      thresholdPx: 6,
      continuous: true,
      bindings: [
        {event: 'update', action: 'player.setVolume', mapping: {input: 'angle', inMin: -180, inMax: 180, outMin: 0, outMax: 1, clamp: true, step: 0.01}},
        {event: 'tap', action: 'display.next'}
      ]
    },
    {
      id: 'volume-bar',
      kind: 'drag',
      axis: 'x',
      thresholdPx: 8,
      bindings: [{event: 'end', action: 'player.setVolume', mapping: {input: 'progress', inMin: 0, inMax: 1, outMin: 0, outMax: 1, clamp: true, step: 0.01}}]
    }
  ]
}

const studioPreset = {
  schema: 1,
  layout: 'studio.split/layouts/compact',
  bindings: {
    'player.lyrics': 'luna.type/effects/word-highlight',
    'player.primary': 'host/controls/playPause',
    'player.accessory': 'studio.split/widgets/dial',
    'navigation.stack.back': 'river.motion/effects/depth'
  },
  params: {accent: '#51dbea', density: 0.6},
  capabilities: ['visual.presets'],
  platforms: fullPlatforms
}

const waveManifest = {
  format: 'bmplugin/1',
  id: 'wave.stage',
  version: '1.0.0',
  hostApiVersion: 2,
  minAppVersion: '0.6.0',
  platforms: fullPlatforms,
  entry: null,
  permissions: [],
  contributes: {
    effects: [{id: 'spectrum-backdrop', title: '频段背景', entry: 'effects/spectrum-backdrop.json'}]
  }
}

const waveDrawing = {
  schema: 1,
  match: {role: 'background', intent: 'highlight', region: 'lyrics.background'},
  driver: 'audio.bands',
  capabilities: ['audio.bands', 'audio.energy', 'audio.peak', 'visual.keyframes', 'visual.paths', 'render.webgl2'],
  platforms: fullPlatforms,
  paths: [
    {
      id: 'wave',
      kind: 'polyline',
      points: [
        [0, 80],
        [25, 55],
        [50, 85],
        [75, 45],
        [100, 70]
      ]
    }
  ],
  drawing: {
    backend: 'pixi',
    layers: [
      {id: 'backdrop', kind: 'rect', target: 'background', x: 0, y: 0, width: 100, height: 100, color: '#0f1c2e', opacity: 0.6},
      {id: 'bars', kind: 'bars', target: 'visualizer', x: 12, y: 62, width: 76, height: 26, count: 16, color: '#51dbea', gap: 0.18},
      {id: 'wave', kind: 'path', target: 'path.wave', path: 'wave', color: '#9fe8f2', strokeWidth: 1.5},
      {id: 'dust', kind: 'particles', target: 'self.dust', x: 0, y: 0, width: 100, height: 100, count: 24, seed: 7, color: '#b8f4ff', size: 1.2}
    ]
  },
  tracks: [
    {
      target: 'background',
      property: 'opacity',
      keys: [
        [0, 0.5],
        [1, 0.8]
      ],
      easing: 'ease-in-out'
    },
    {
      target: 'visualizer',
      property: 'value',
      keys: [
        [0, 0.8],
        [1, 1]
      ]
    },
    {
      target: 'path.wave',
      property: 'opacity',
      keys: [
        [0, 0.5],
        [0.5, 1],
        [1, 0.5]
      ],
      easing: 'ease-in-out'
    },
    {
      target: 'self.dust',
      property: 'opacity',
      keys: [
        [0, 0.4],
        [0.5, 0.9],
        [1, 0.4]
      ],
      easing: 'ease-in-out'
    }
  ],
  fallback: 'host'
}

const derivedManifest = {
  format: 'bmplugin/1',
  id: 'thirdparty.derived',
  version: '1.0.0',
  hostApiVersion: 2,
  minAppVersion: '0.6.3',
  platforms: fullPlatforms,
  entry: null,
  permissions: [],
  dependencies: [{id: 'studio.split', range: '>=1.0.0'}],
  contributes: {
    layouts: [{id: 'derived', title: '第三方局部派生', entry: 'layouts/derived.json'}]
  }
}

const derivedLayout = {
  schema: 1,
  surface: 'player',
  base: 'builtin/player@1',
  adjustments: [
    {op: 'replace', region: 'player.volume', node: {type: 'region', id: 'player.volume', accept: 'widget', optional: true}},
    {op: 'hide', region: 'player.lyrics_toggle'},
    {op: 'move', region: 'player.favorite', before: 'player.back'},
    {op: 'remove', region: 'player.queue'}
  ],
  platforms: appPlatforms,
  capabilities: ['visual.layout']
}

const derivedCrossReference = {
  schema: 1,
  surface: 'player',
  base: {kind: 'builtin', surface: 'player', version: 1},
  adjustments: [
    {
      op: 'replace',
      region: 'player.accessory',
      node: {type: 'region', id: 'player.accessory', accept: 'widget', optional: true, children: [{type: 'component', ref: 'studio.split/widgets/dial'}]}
    }
  ],
  platforms: appPlatforms,
  capabilities: ['visual.layout']
}

export const visualSamples = {
  river: {manifest: riverManifest, files: {'effects/depth.json': riverDepth}},
  luna: {manifest: lunaManifest, files: {'effects/word-highlight.json': lunaHighlight}},
  studio: {manifest: studioManifest, files: {'layouts/compact.json': studioLayout, 'widgets/dial.json': studioWidget, 'presets/clear-dream.json': studioPreset}},
  wave: {manifest: waveManifest, files: {'effects/spectrum-backdrop.json': waveDrawing}},
  derived: {manifest: derivedManifest, files: {'layouts/derived.json': derivedLayout}}
}

function visualArchiveCase({id, sample, category, document, ...options}) {
  const source = visualSamples[sample]
  const manifest = structuredClone(options.manifest ?? source.manifest)
  const files = Object.fromEntries(Object.entries(source.files).map(([path, value]) => [path, structuredClone(value)]))
  const declaration = manifest.contributes[category].find(item => item.id === options.contribution)
  const path = options.path ?? declaration.entry
  files[path] = structuredClone(document)
  if (options.dropFile) delete files[options.dropFile]
  if (options.patch) options.patch(manifest, files)
  return {id, category, manifest, files, error: options.error ?? null}
}

const clone = value => structuredClone(value)
const baseDepth = clone(riverDepth)
delete baseDepth.capabilities
const baseHighlight = clone(lunaHighlight)
delete baseHighlight.capabilities
const baseWidget = clone(studioWidget)
delete baseWidget.capabilities
const baseLayout = clone(studioLayout)
delete baseLayout.capabilities
const basePreset = clone(studioPreset)
delete basePreset.capabilities

const roleDriver = name => {
  if (name === 'text.word' || name === 'text.line' || name === 'text.translation') return 'lyrics.line'
  if (name.startsWith('navigation')) return 'navigation.progress'
  if (name.startsWith('overlay')) return 'overlay.progress'
  if (name.startsWith('player.')) return 'player.surface'
  if (name === 'artwork' || name === 'avatar') return 'artwork.snapshot'
  if (name === 'list.item') return 'list.visibility'
  if (name === 'control' || name === 'indicator' || name === 'progress') return 'control.value'
  if (name === 'widget' || name === 'plugin.surface') return 'gesture.value'
  if (name === 'background' || name === 'scene' || name === 'visualizer') return 'host.clock'
  if (name === 'title' || name === 'container') return 'host.clock'
  return 'host.clock'
}
const cleanRoleSamples = Object.keys(visual.roles).map((name, index) => {
  const driver = roleDriver(name)
  const inputCapability = visual.inputs.find(input => input.id === driver).capability
  const property = visual.roles[name].properties.find(item => visual.properties[item].kind === 'number' && visual.properties[item].unit !== 'px' && visual.properties[item].unit !== 'deg') ?? visual.roles[name].properties.find(item => visual.properties[item].kind === 'color') ?? 'opacity'
  const spec = visual.properties[property]
  const value = spec.kind === 'color' ? '#51dbea' : Math.max(spec.min, Math.min(spec.max, 0.5))
  let end = '#ffffff'
  if (spec.kind !== 'color') {
    const step = spec.max > value ? 0.1 : 0
    end = Math.max(spec.min, Math.min(spec.max, value + step))
  }
  return visualArchiveCase({
    id: 'role-' + name,
    sample: 'river',
    category: 'effects',
    document: {
      schema: 1,
      match: {role: name},
      driver,
      capabilities: [...new Set([inputCapability, 'visual.keyframes'])],
      platforms: fullPlatforms,
      tracks: [
        {
          target: name,
          property,
          keys: [
            [0, value],
            [1, end]
          ]
        }
      ],
      fallback: 'host'
    },
    contribution: 'depth',
    path: `effects/role-${index}.json`,
    patch(manifest) {
      manifest.contributes.effects = [{id: 'role-' + index, title: '角色样本', entry: `effects/role-${index}.json`}]
    }
  })
})

const featureSample = visualArchiveCase({
  id: 'features-nodes-paths-masks-states',
  sample: 'river',
  category: 'effects',
  document: {
    schema: 1,
    match: {role: 'navigation.stack', intent: 'back'},
    driver: 'navigation.progress',
    capabilities: ['navigation.progress', 'visual.keyframes', 'visual.paths', 'visual.masks', 'visual.states'],
    platforms: fullPlatforms,
    params: [
      {id: 'strength', type: 'number', default: 0.5, min: 0, max: 1, step: 0.01, unit: 'ratio', label: '强度'},
      {id: 'ink', type: 'color', default: '#51dbea'},
      {id: 'enabled', type: 'boolean', default: true},
      {id: 'mode', type: 'enum', default: 'soft', values: ['soft', 'sharp']},
      {id: 'label', type: 'string', default: '返回', maxLength: 32}
    ],
    nodes: [
      {id: 'progress', op: 'input', name: 'navigation.progress'},
      {id: 'clamped', op: 'clamp', inputs: ['progress'], min: 0, max: 1},
      {id: 'eased', op: 'mul', inputs: ['clamped', 'clamped']},
      {id: 'offset', op: 'range', inputs: ['eased'], min: 0, max: 1, outMin: 0, outMax: 24},
      {id: 'wave', op: 'sin', inputs: ['eased']},
      {id: 'amount', op: 'param', name: 'strength'},
      {id: 'mixed', op: 'add', inputs: ['offset', 'amount']},
      {id: 'tone', op: 'mixColor', inputs: ['mixed', 'wave', 'amount']},
      {id: 'seed', op: 'seededRandom', seed: 7}
    ],
    paths: [
      {id: 'line', kind: 'line', from: [0, 0], to: [1, 1]},
      {id: 'curve', kind: 'cubic', from: [0, 1], control1: [0.25, 0], control2: [0.75, 0], to: [1, 1]},
      {id: 'arc', kind: 'arc', center: [0.5, 0.5], radius: 0.4, startAngle: -90, endAngle: 90}
    ],
    masks: [
      {
        id: 'wipe',
        kind: 'linear-gradient',
        from: [0, 0],
        to: [1, 0],
        stops: [
          {at: 0, color: '#000000ff'},
          {at: 1, color: '#00000000'}
        ]
      },
      {id: 'shape', kind: 'path', path: 'curve', fillRule: 'nonzero'}
    ],
    states: {
      initial: 'idle',
      states: ['idle', 'pressed', 'released'],
      transitions: [
        {from: 'idle', to: 'pressed', on: 'pointer.down'},
        {from: 'pressed', to: 'released', on: 'pointer.up'},
        {from: 'released', to: 'idle', on: 'release'}
      ]
    },
    tracks: [
      {
        target: 'destination.content',
        property: 'scale',
        keys: [
          [0, 0.96],
          [1, 1]
        ],
        easing: 'ease-out'
      },
      {
        target: 'node.clamped',
        property: 'value',
        keys: [
          [0, 0],
          [1, 1]
        ]
      },
      {
        target: 'path.curve',
        property: 'offsetDistance',
        keys: [
          [0, 0],
          [1, 1]
        ]
      },
      {
        target: 'mask.wipe',
        property: 'progress',
        keys: [
          [0, 0],
          [1, 1]
        ]
      }
    ],
    fallback: 'host'
  },
  contribution: 'depth'
})

export const visualCases = [
  ...cleanRoleSamples,
  featureSample,
  visualArchiveCase({id: 'layout-derived-sample', sample: 'derived', category: 'layouts', document: clone(derivedLayout), contribution: 'derived'}),
  visualArchiveCase({
    id: 'layout-derived-version-too-low',
    sample: 'derived',
    category: 'layouts',
    document: clone(derivedLayout),
    contribution: 'derived',
    manifest: {...clone(derivedManifest), minAppVersion: '0.6.2'},
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-hide-title',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'player', base: 'builtin/player@1', adjustments: [{op: 'hide', region: 'player.title'}], capabilities: ['visual.layout']},
    contribution: 'derived'
  }),
  visualArchiveCase({
    id: 'layout-hidden-region',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'player', capabilities: ['visual.layout'], root: {type: 'column', children: [{type: 'region', id: 'player.title', accept: 'title', hidden: true}]}},
    contribution: 'derived'
  }),
  visualArchiveCase({
    id: 'layout-hidden-required-action',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'player', capabilities: ['visual.layout'], root: {type: 'region', id: 'player.primary', accept: 'control', requiredAction: 'playPause', hidden: true}},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-hidden-invalid-type',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'player', capabilities: ['visual.layout'], root: {type: 'region', id: 'player.title', accept: 'title', hidden: 'yes'}},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-base-object',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), base: {kind: 'builtin', surface: 'player', version: 1}},
    contribution: 'derived'
  }),
  visualArchiveCase({
    id: 'layout-derived-mini-player-window',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'mini-player-window', base: 'builtin/mini-player-window@1', adjustments: [{op: 'hide', region: 'player.lyrics_toggle'}], capabilities: ['visual.layout']},
    contribution: 'derived'
  }),
  visualArchiveCase({
    id: 'layout-derived-player-bar',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'player-bar', base: {kind: 'builtin', surface: 'player-bar', version: 1}, adjustments: [{op: 'remove', region: 'player.queue'}], capabilities: ['visual.layout']},
    contribution: 'derived'
  }),
  visualArchiveCase({
    id: 'layout-derived-cross-package-authorized',
    sample: 'derived',
    category: 'layouts',
    document: clone(derivedCrossReference),
    contribution: 'derived'
  }),
  visualArchiveCase({
    id: 'layout-derived-sequential-replace',
    sample: 'derived',
    category: 'layouts',
    document: {
      schema: 1,
      surface: 'player',
      base: 'builtin/player@1',
      adjustments: [
        {op: 'replace', region: 'player.volume', node: {type: 'region', id: 'player.volume', accept: 'control', optional: true}},
        {op: 'replace', region: 'player.volume', node: {type: 'region', id: 'player.volume', accept: 'widget', optional: true}}
      ],
      capabilities: ['visual.layout']
    },
    contribution: 'derived'
  }),
  visualArchiveCase({
    id: 'layout-derived-removed-unauthorized-ref',
    sample: 'derived',
    category: 'layouts',
    document: {
      schema: 1,
      surface: 'player',
      base: 'builtin/player@1',
      adjustments: [
        {op: 'replace', region: 'player.volume', node: {type: 'region', id: 'player.volume', accept: 'widget', optional: true, children: [{type: 'component', ref: 'studio.split/widgets/dial'}]}},
        {op: 'replace', region: 'player.volume', node: {type: 'region', id: 'player.volume', accept: 'control', optional: true}}
      ],
      capabilities: ['visual.layout']
    },
    contribution: 'derived',
    manifest: {...clone(derivedManifest), dependencies: []},
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-unknown-base',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), base: 'builtin/player@9'},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-plugin-base',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), base: 'studio.split/layouts/compact'},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-surface-mismatch',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), surface: 'lyrics'},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-mixed-root',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), root: {type: 'space'}},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-unknown-field',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), extra: true},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-missing-adjustments',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'player', base: 'builtin/player@1', capabilities: ['visual.layout']},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-unknown-region',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), adjustments: [{op: 'hide', region: 'player.missing'}]},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-unknown-anchor',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), adjustments: [{op: 'move', region: 'player.favorite', after: 'player.missing'}]},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-move-both-anchors',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), adjustments: [{op: 'move', region: 'player.favorite', before: 'player.back', after: 'player.title'}]},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-move-self',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), adjustments: [{op: 'move', region: 'player.favorite', before: 'player.favorite'}]},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-protected-hide',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'compact-player', base: 'builtin/compact-player@1', adjustments: [{op: 'hide', region: 'player.primary'}], capabilities: ['visual.layout']},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-protected-remove',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'compact-player', base: 'builtin/compact-player@1', adjustments: [{op: 'remove', region: 'player.primary'}], capabilities: ['visual.layout']},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-protected-replace',
    sample: 'derived',
    category: 'layouts',
    document: {
      schema: 1,
      surface: 'compact-player',
      base: 'builtin/compact-player@1',
      adjustments: [{op: 'replace', region: 'player.primary', node: {type: 'region', id: 'player.primary', accept: 'control'}}],
      capabilities: ['visual.layout']
    },
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-replace-region-id',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), adjustments: [{op: 'replace', region: 'player.volume', node: {type: 'region', id: 'player.title', accept: 'title'}}]},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-replace-nested-region',
    sample: 'derived',
    category: 'layouts',
    document: {
      schema: 1,
      surface: 'player',
      base: 'builtin/player@1',
      adjustments: [
        {op: 'remove', region: 'player.queue'},
        {op: 'replace', region: 'player.accessory', node: {type: 'column', children: [{type: 'region', id: 'player.queue', accept: 'control'}]}}
      ],
      capabilities: ['visual.layout']
    },
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-replace-hidden-base-region',
    sample: 'derived',
    category: 'layouts',
    document: {
      schema: 1,
      surface: 'player',
      base: 'builtin/player@1',
      adjustments: [
        {op: 'hide', region: 'player.commands'},
        {op: 'replace', region: 'player.volume', node: {type: 'region', id: 'player.commands', accept: 'control', optional: true}}
      ],
      capabilities: ['visual.layout']
    },
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-replace-added-regions',
    sample: 'derived',
    category: 'layouts',
    document: {
      schema: 1,
      surface: 'floating-lyrics',
      base: 'builtin/floating-lyrics@1',
      adjustments: [
        {
          op: 'replace',
          region: 'lyrics.content',
          node: {
            type: 'column',
            gap: 'small',
            padding: 'small',
            children: [
              {
                type: 'row',
                gap: 'small',
                align: 'center',
                children: [
                  {type: 'region', id: 'lyrics.title', accept: 'title', grow: 1},
                  {type: 'region', id: 'lyrics.accessory', accept: 'widget', optional: true, width: 148}
                ]
              },
              {
                type: 'row',
                gap: 'small',
                align: 'center',
                grow: 1,
                children: [
                  {type: 'region', id: 'lyrics.content', accept: ['text.line', 'text.word'], grow: 1, minHeight: 48},
                  {type: 'region', id: 'lyrics.background', accept: ['background', 'scene', 'visualizer'], optional: true, width: 64}
                ]
              },
              {type: 'region', id: 'lyrics.translation', accept: 'text.translation', optional: true}
            ]
          }
        }
      ],
      platforms: ['macos', 'windows', 'linux', 'android'],
      capabilities: ['visual.layout']
    },
    contribution: 'derived'
  }),
  visualArchiveCase({
    id: 'layout-derived-platform-not-in-manifest',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), platforms: ['windows']},
    contribution: 'derived',
    manifest: {...clone(derivedManifest), platforms: ['macos']},
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-platform-unsupported-by-surface',
    sample: 'derived',
    category: 'layouts',
    document: {schema: 1, surface: 'mini-player-window', base: 'builtin/mini-player-window@1', adjustments: [], platforms: ['android'], capabilities: ['visual.layout']},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-cross-package-unauthorized',
    sample: 'derived',
    category: 'layouts',
    document: clone(derivedCrossReference),
    contribution: 'derived',
    manifest: {...clone(derivedManifest), dependencies: []},
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-depth-limit',
    sample: 'derived',
    category: 'layouts',
    document: {
      schema: 1,
      surface: 'player',
      base: 'builtin/player@1',
      adjustments: [
        {
          op: 'replace',
          region: 'player.lyrics',
          node: Array.from({length: 12}).reduce(inner => ({type: 'row', children: [inner]}), {type: 'space'})
        }
      ],
      capabilities: ['visual.layout']
    },
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-node-limit',
    sample: 'derived',
    category: 'layouts',
    document: {
      schema: 1,
      surface: 'compact-player',
      base: 'builtin/compact-player@1',
      adjustments: [{op: 'replace', region: 'player.lyrics', node: {type: 'row', children: Array.from({length: 250}, () => ({type: 'space'}))}}],
      capabilities: ['visual.layout']
    },
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-unsupported-capability',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), capabilities: ['visual.layout', 'render.worker']},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-missing-required-capability',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), capabilities: []},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-sensitive-param',
    sample: 'derived',
    category: 'layouts',
    document: {
      schema: 1,
      surface: 'player',
      base: 'builtin/player@1',
      adjustments: [{op: 'replace', region: 'player.accessory', node: {type: 'component', ref: 'studio.split/widgets/dial', params: {accountToken: 'x'}}}],
      capabilities: ['visual.layout']
    },
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-derived-unknown-node-type',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(derivedLayout), adjustments: [{op: 'replace', region: 'player.volume', node: {type: 'iframe'}}]},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-mini-window-full',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(studioLayout), surface: 'mini-player-window', platforms: ['macos'], capabilities: ['visual.layout']},
    contribution: 'derived'
  }),
  visualArchiveCase({
    id: 'layout-mini-window-platform-unsupported',
    sample: 'derived',
    category: 'layouts',
    document: {...clone(studioLayout), surface: 'mini-player-window', platforms: ['android'], capabilities: ['visual.layout']},
    contribution: 'derived',
    error: 'invalid_argument'
  }),
  visualArchiveCase({id: 'depth-derived-capabilities', sample: 'river', category: 'effects', document: baseDepth, contribution: 'depth'}),
  visualArchiveCase({id: 'highlight-derived-capabilities', sample: 'luna', category: 'effects', document: baseHighlight, contribution: 'word-highlight'}),
  visualArchiveCase({id: 'layout-derived-capabilities', sample: 'studio', category: 'layouts', document: baseLayout, contribution: 'compact'}),
  visualArchiveCase({id: 'widget-derived-capabilities', sample: 'studio', category: 'widgets', document: baseWidget, contribution: 'dial'}),
  visualArchiveCase({id: 'preset-derived-capabilities', sample: 'studio', category: 'presets', document: basePreset, contribution: 'clear-dream'}),
  visualArchiveCase({id: 'audio-time-fallback', sample: 'wave', category: 'effects', document: clone(waveDrawing), contribution: 'spectrum-backdrop'}),
  visualArchiveCase({id: 'drawing-canvas2d', sample: 'wave', category: 'effects', document: {...clone(waveDrawing), capabilities: ['audio.bands', 'visual.keyframes', 'visual.paths', 'render.canvas2d'], drawing: {...clone(waveDrawing.drawing), backend: 'canvas2d'}}, contribution: 'spectrum-backdrop'}),
  visualArchiveCase({id: 'drawing-three', sample: 'wave', category: 'effects', document: {...clone(waveDrawing), drawing: {...clone(waveDrawing.drawing), backend: 'three'}}, contribution: 'spectrum-backdrop'}),
  visualArchiveCase({id: 'drawing-missing-webgl-capability', sample: 'wave', category: 'effects', document: {...clone(waveDrawing), capabilities: ['audio.bands', 'visual.keyframes', 'visual.paths', 'render.canvas2d']}, contribution: 'spectrum-backdrop', error: 'invalid_argument'}),
  visualArchiveCase({id: 'drawing-unknown-backend', sample: 'wave', category: 'effects', document: {...clone(waveDrawing), drawing: {...clone(waveDrawing.drawing), backend: 'webgpu'}}, contribution: 'spectrum-backdrop', error: 'invalid_argument'}),
  visualArchiveCase({id: 'drawing-oversized-instances', sample: 'wave', category: 'effects', document: {...clone(waveDrawing), drawing: {...clone(waveDrawing.drawing), layers: [{...clone(waveDrawing.drawing.layers[3]), count: 257}]}}, contribution: 'spectrum-backdrop', error: 'invalid_argument'}),
  visualArchiveCase({id: 'drawing-unknown-path', sample: 'wave', category: 'effects', document: {...clone(waveDrawing), drawing: {...clone(waveDrawing.drawing), layers: [{...clone(waveDrawing.drawing.layers[2]), path: 'missing'}]}}, contribution: 'spectrum-backdrop', error: 'invalid_argument'}),
  visualArchiveCase({id: 'drawing-duplicate-layer', sample: 'wave', category: 'effects', document: {...clone(waveDrawing), drawing: {...clone(waveDrawing.drawing), layers: [clone(waveDrawing.drawing.layers[0]), clone(waveDrawing.drawing.layers[0])]}}, contribution: 'spectrum-backdrop', error: 'invalid_argument'}),
  visualArchiveCase({id: 'drawing-bars-without-audio', sample: 'wave', category: 'effects', document: {...clone(waveDrawing), capabilities: ['visual.keyframes', 'visual.paths', 'render.webgl2']}, contribution: 'spectrum-backdrop', error: 'invalid_argument'}),
  visualArchiveCase({id: 'depth-duplicate-sample', sample: 'river', category: 'effects', document: clone(riverDepth), contribution: 'depth'}),
  visualArchiveCase({id: 'highlight-duplicate-sample', sample: 'luna', category: 'effects', document: clone(lunaHighlight), contribution: 'word-highlight'}),
  visualArchiveCase({id: 'layout-sample', sample: 'studio', category: 'layouts', document: clone(studioLayout), contribution: 'compact'}),
  visualArchiveCase({id: 'widget-sample', sample: 'studio', category: 'widgets', document: clone(studioWidget), contribution: 'dial'}),
  visualArchiveCase({id: 'preset-sample', sample: 'studio', category: 'presets', document: clone(studioPreset), contribution: 'clear-dream'}),
  visualArchiveCase({id: 'unknown-field', sample: 'river', category: 'effects', document: {...baseDepth, style: 'opacity:0'}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'wrong-schema', sample: 'river', category: 'effects', document: {...baseDepth, schema: 2}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'unknown-role', sample: 'river', category: 'effects', document: {...baseDepth, match: {role: 'cassette'}}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'unknown-intent', sample: 'river', category: 'effects', document: {...baseDepth, match: {role: 'navigation.stack', intent: 'teleport'}}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'unknown-driver', sample: 'river', category: 'effects', document: {...baseDepth, driver: 'page.timeline'}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'missing-capability', sample: 'river', category: 'effects', document: {...baseDepth, capabilities: ['navigation.progress']}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'unknown-capability', sample: 'river', category: 'effects', document: {...baseDepth, capabilities: ['navigation.progress', 'visual.keyframes', 'render.shader']}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'unsupported-capability', sample: 'river', category: 'effects', document: {...baseDepth, capabilities: ['navigation.progress', 'visual.keyframes', 'render.worker']}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'platform-capability', sample: 'river', category: 'effects', document: {...baseDepth, capabilities: ['visual.keyframes', 'input.wheel']}, contribution: 'depth', error: 'invalid_argument', platforms: ['car'], manifest: {...clone(riverManifest), platforms: ['car']}}),
  visualArchiveCase({id: 'document-platform-outside-manifest', sample: 'river', category: 'effects', document: {...baseDepth, platforms: ['windows']}, contribution: 'depth', error: 'invalid_argument', manifest: {...clone(riverManifest), platforms: ['ios']}}),
  visualArchiveCase({
    id: 'unknown-property',
    sample: 'river',
    category: 'effects',
    document: {
      ...baseDepth,
      tracks: [
        {
          target: 'destination.content',
          property: 'zIndex',
          keys: [
            [0, 0],
            [1, 1]
          ]
        }
      ]
    },
    contribution: 'depth',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'unknown-target',
    sample: 'river',
    category: 'effects',
    document: {
      ...baseDepth,
      tracks: [
        {
          target: '../../style',
          property: 'opacity',
          keys: [
            [0, 0],
            [1, 1]
          ]
        }
      ]
    },
    contribution: 'depth',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'over-tracks',
    sample: 'river',
    category: 'effects',
    document: {
      ...baseDepth,
      tracks: Array.from({length: 65}, () => ({
        target: 'destination.content',
        property: 'opacity',
        keys: [
          [0, 0],
          [1, 1]
        ]
      }))
    },
    contribution: 'depth',
    error: 'invalid_argument'
  }),
  visualArchiveCase({id: 'over-keyframes', sample: 'river', category: 'effects', document: {...baseDepth, tracks: [{target: 'destination.content', property: 'opacity', keys: Array.from({length: 129}, (_, i) => [i / 128, 0.5])}]}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({
    id: 'keyframe-order',
    sample: 'river',
    category: 'effects',
    document: {
      ...baseDepth,
      tracks: [
        {
          target: 'destination.content',
          property: 'opacity',
          keys: [
            [0.5, 0],
            [0.2, 1]
          ]
        }
      ]
    },
    contribution: 'depth',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'keyframe-range',
    sample: 'river',
    category: 'effects',
    document: {
      ...baseDepth,
      tracks: [
        {
          target: 'destination.content',
          property: 'opacity',
          keys: [
            [0, 0],
            [1, 2]
          ]
        }
      ]
    },
    contribution: 'depth',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'non-finite-number',
    sample: 'river',
    category: 'effects',
    document: {
      ...baseDepth,
      tracks: [
        {
          target: 'destination.content',
          property: 'opacity',
          keys: [
            [0, 0],
            [1, 1e308 * 1e308]
          ]
        }
      ]
    },
    contribution: 'depth',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'node-cycle',
    sample: 'river',
    category: 'effects',
    document: {
      ...baseDepth,
      capabilities: ['navigation.progress', 'visual.keyframes'],
      nodes: [
        {id: 'a', op: 'add', inputs: ['b', 'b']},
        {id: 'b', op: 'add', inputs: ['a', 'a']}
      ]
    },
    contribution: 'depth',
    error: 'invalid_argument'
  }),
  visualArchiveCase({id: 'node-unknown-ref', sample: 'river', category: 'effects', document: {...baseDepth, nodes: [{id: 'a', op: 'sin', inputs: ['missing']}]}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'node-over-limit', sample: 'river', category: 'effects', document: {...baseDepth, nodes: Array.from({length: 257}, (_, index) => ({id: `n${index}`, op: 'const', value: 0}))}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'node-depth-limit', sample: 'river', category: 'effects', document: {...baseDepth, nodes: Array.from({length: 13}, (_, index) => (index === 0 ? {id: 'n0', op: 'const', value: 0} : {id: `n${index}`, op: 'sin', inputs: [`n${index - 1}`]}))}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'node-unknown-op', sample: 'river', category: 'effects', document: {...baseDepth, nodes: [{id: 'a', op: 'eval', value: 'alert(1)'}]}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'node-unknown-param', sample: 'river', category: 'effects', document: {...baseDepth, nodes: [{id: 'a', op: 'param', name: 'missing'}]}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'path-bad-kind', sample: 'river', category: 'effects', document: {...baseDepth, paths: [{id: 'p', kind: 'bezier', from: [0, 0], to: [1, 1]}]}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'path-bad-points', sample: 'river', category: 'effects', document: {...baseDepth, paths: [{id: 'p', kind: 'polyline', points: [[0, 0]]}]}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'mask-unknown-path', sample: 'river', category: 'effects', document: {...baseDepth, masks: [{id: 'm', kind: 'path', path: 'missing'}]}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'mask-bad-stop', sample: 'river', category: 'effects', document: {...baseDepth, masks: [{id: 'm', kind: 'linear-gradient', from: [0, 0], to: [1, 0], stops: [{at: 0, color: '#000'}]}]}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'state-unknown-target', sample: 'river', category: 'effects', document: {...baseDepth, states: {initial: 'idle', states: ['idle'], transitions: [{from: 'idle', to: 'pressed', on: 'pointer.down'}]}}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'state-unknown-event', sample: 'river', category: 'effects', document: {...baseDepth, states: {initial: 'idle', states: ['idle', 'pressed'], transitions: [{from: 'idle', to: 'pressed', on: 'command.execute'}]}}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'state-command-action', sample: 'river', category: 'effects', document: {...baseDepth, states: {initial: 'idle', states: ['idle', 'pressed'], transitions: [{from: 'idle', to: 'pressed', on: 'pointer.down', action: 'player.play'}]}}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({id: 'param-bad-default', sample: 'river', category: 'effects', document: {...baseDepth, params: [{id: 'strength', type: 'number', default: 2, min: 0, max: 1}]}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({
    id: 'param-duplicate',
    sample: 'river',
    category: 'effects',
    document: {
      ...baseDepth,
      params: [
        {id: 'x', type: 'number', default: 0},
        {id: 'x', type: 'number', default: 1}
      ]
    },
    contribution: 'depth',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'widget-unknown-action',
    sample: 'studio',
    category: 'widgets',
    document: {...baseWidget, capabilities: ['visual.widgets', 'visual.layout', 'visual.gestures', 'input.gesture', 'input.pointer'], gestures: [{id: 'g', kind: 'tap', bindings: [{event: 'tap', action: 'player.destroy'}]}]},
    contribution: 'dial',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'widget-missing-permission',
    sample: 'studio',
    category: 'widgets',
    document: {...clone(studioWidget), gestures: [{id: 'g', kind: 'rotation', axis: 'angle', bindings: [{event: 'update', action: 'player.setVolume', mapping: {input: 'angle', inMin: -180, inMax: 180, outMin: 0, outMax: 1}}]}]},
    contribution: 'dial',
    error: 'invalid_argument',
    manifest: {...clone(studioManifest), permissions: []}
  }),
  visualArchiveCase({
    id: 'widget-out-of-range-action',
    sample: 'studio',
    category: 'widgets',
    document: {...clone(studioWidget), gestures: [{id: 'g', kind: 'drag', axis: 'x', bindings: [{event: 'update', action: 'player.setVolume', mapping: {input: 'progress', inMin: 0, inMax: 1, outMin: 0, outMax: 2}}]}]},
    contribution: 'dial',
    error: 'invalid_argument'
  }),
  visualArchiveCase({id: 'widget-unknown-surface', sample: 'studio', category: 'widgets', document: {...baseWidget, capabilities: ['visual.widgets', 'visual.layout', 'visual.gestures', 'input.gesture', 'input.pointer'], surfaces: ['hologram']}, contribution: 'dial', error: 'invalid_argument'}),
  visualArchiveCase({
    id: 'widget-bad-gesture',
    sample: 'studio',
    category: 'widgets',
    document: {...baseWidget, capabilities: ['visual.widgets', 'visual.layout', 'visual.gestures', 'input.gesture', 'input.pointer'], gestures: [{id: 'g', kind: 'rotate-forever', bindings: [{event: 'tap', action: 'display.next'}]}]},
    contribution: 'dial',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'widget-bad-binding-event',
    sample: 'studio',
    category: 'widgets',
    document: {...baseWidget, capabilities: ['visual.widgets', 'visual.layout', 'visual.gestures', 'input.gesture', 'input.pointer'], gestures: [{id: 'g', kind: 'tap', bindings: [{event: 'explode', action: 'display.next'}]}]},
    contribution: 'dial',
    error: 'invalid_argument'
  }),
  visualArchiveCase({id: 'widget-missing-gesture-capability', sample: 'studio', category: 'widgets', document: {...baseWidget, capabilities: ['visual.widgets', 'visual.layout', 'input.gesture', 'input.pointer']}, contribution: 'dial', error: 'invalid_argument'}),
  visualArchiveCase({id: 'layout-unknown-surface', sample: 'studio', category: 'layouts', document: {...baseLayout, capabilities: ['visual.layout'], surface: 'shader'}, contribution: 'compact', error: 'invalid_argument'}),
  visualArchiveCase({
    id: 'layout-depth-limit',
    sample: 'studio',
    category: 'layouts',
    document: {
      ...baseLayout,
      capabilities: ['visual.layout'],
      root: (() => {
        let node = {type: 'space'}
        for (let i = 0; i < 13; i++) node = {type: 'column', children: [node]}
        return node
      })()
    },
    contribution: 'compact',
    error: 'invalid_argument'
  }),
  visualArchiveCase({
    id: 'layout-duplicate-region',
    sample: 'studio',
    category: 'layouts',
    document: {
      ...baseLayout,
      capabilities: ['visual.layout'],
      root: {
        type: 'column',
        children: [
          {type: 'region', id: 'same', accept: 'text.line'},
          {type: 'region', id: 'same', accept: 'control'}
        ]
      }
    },
    contribution: 'compact',
    error: 'invalid_argument'
  }),
  visualArchiveCase({id: 'layout-unknown-action', sample: 'studio', category: 'layouts', document: {...baseLayout, capabilities: ['visual.layout'], root: {type: 'region', id: 'p', accept: 'control', requiredAction: 'destroyAll'}}, contribution: 'compact', error: 'invalid_argument'}),
  visualArchiveCase({id: 'layout-unknown-ref', sample: 'studio', category: 'layouts', document: {...baseLayout, capabilities: ['visual.layout'], root: {type: 'component', ref: 'other.author/widgets/unknown'}}, contribution: 'compact', error: 'invalid_argument'}),
  visualArchiveCase({id: 'preset-unauthorized-ref', sample: 'studio', category: 'presets', document: {...basePreset, capabilities: ['visual.presets'], bindings: {'player.lyrics': 'other.author/effects/arc'}}, contribution: 'clear-dream', error: 'invalid_argument'}),
  visualArchiveCase({id: 'preset-private-host-ref', sample: 'studio', category: 'presets', document: {...basePreset, capabilities: ['visual.presets'], bindings: {'player.primary': 'host/private/internal'}}, contribution: 'clear-dream', error: 'invalid_argument'}),
  visualArchiveCase({id: 'preset-unknown-host-control', sample: 'studio', category: 'presets', document: {...basePreset, capabilities: ['visual.presets'], bindings: {'player.primary': 'host/controls/secret'}}, contribution: 'clear-dream', error: 'invalid_argument'}),
  visualArchiveCase({id: 'preset-dangling-own-ref', sample: 'studio', category: 'presets', document: {...basePreset, capabilities: ['visual.presets'], bindings: {'player.lyrics': 'studio.split/effects/missing'}}, contribution: 'clear-dream', error: 'invalid_argument'}),
  visualArchiveCase({id: 'preset-sensitive-param-key', sample: 'studio', category: 'presets', document: {...basePreset, capabilities: ['visual.presets'], params: {accountToken: 'x'}}, contribution: 'clear-dream', error: 'invalid_argument'}),
  visualArchiveCase({id: 'preset-url-param', sample: 'studio', category: 'presets', document: {...basePreset, capabilities: ['visual.presets'], params: {accent: 'https://example.com/a'}}, contribution: 'clear-dream', error: 'invalid_argument'}),
  visualArchiveCase({id: 'preset-bad-layout-category', sample: 'studio', category: 'presets', document: {...basePreset, capabilities: ['visual.presets'], layout: 'luna.type/effects/word-highlight'}, contribution: 'clear-dream', error: 'invalid_argument'}),
  visualArchiveCase({id: 'preset-host-control-layout', sample: 'studio', category: 'presets', document: {...basePreset, capabilities: ['visual.presets'], layout: 'host/controls/playPause'}, contribution: 'clear-dream', error: 'invalid_argument'}),
  visualArchiveCase({id: 'manifest-entry-missing', sample: 'river', category: 'effects', document: baseDepth, contribution: 'depth', error: 'invalid_argument', dropFile: 'effects/depth.json'}),
  visualArchiveCase({id: 'manifest-entry-too-large', sample: 'river', category: 'effects', document: {...baseDepth, padding: 'x'.repeat(70000)}, contribution: 'depth', error: 'invalid_argument'}),
  visualArchiveCase({
    id: 'manifest-path-traversal',
    sample: 'river',
    category: 'effects',
    document: baseDepth,
    contribution: 'depth',
    error: 'invalid_argument',
    patch(manifest, files) {
      const doc = files['effects/depth.json']
      delete files['effects/depth.json']
      manifest.contributes.effects[0].entry = 'effects/../depth.json'
      files['depth.json'] = doc
    }
  }),
  visualArchiveCase({
    id: 'manifest-wrong-root',
    sample: 'river',
    category: 'effects',
    document: baseDepth,
    contribution: 'depth',
    error: 'invalid_argument',
    patch(manifest, files) {
      const doc = files['effects/depth.json']
      delete files['effects/depth.json']
      manifest.contributes.effects[0].entry = 'layouts/depth.json'
      files['layouts/depth.json'] = doc
    }
  }),
  visualArchiveCase({
    id: 'manifest-non-json-entry',
    sample: 'river',
    category: 'effects',
    document: baseDepth,
    contribution: 'depth',
    error: 'invalid_argument',
    patch(manifest, files) {
      const doc = files['effects/depth.json']
      delete files['effects/depth.json']
      manifest.contributes.effects[0].entry = 'effects/depth.txt'
      files['effects/depth.txt'] = doc
    }
  })
]

export const visualMetadata = visual
