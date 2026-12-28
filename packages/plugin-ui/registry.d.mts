export type IconReference = {
    kind: 'host';
    id: 'activity' | 'album' | 'arrow-down' | 'arrow-down-to-line' | 'arrow-down-up' | 'arrow-left' | 'arrow-right' | 'arrow-up' | 'arrow-up-circle' | 'arrow-up-down' | 'arrow-up-from-line' | 'arrow-up-right' | 'audio-lines' | 'bookmark' | 'bookmark-plus' | 'calendar-days' | 'captions' | 'chart-no-axes-column' | 'chart-no-axes-column-increasing' | 'check' | 'chevron-down' | 'chevron-left' | 'chevron-right' | 'chevron-up' | 'circle-alert' | 'circle-check' | 'clipboard-paste' | 'clock' | 'cloud' | 'columns2' | 'copy' | 'disc' | 'download' | 'expand' | 'external-link' | 'eye' | 'eye-off' | 'file-audio' | 'file-text' | 'filter' | 'flame' | 'folder' | 'folder-heart' | 'folder-input' | 'folder-open' | 'folder-output' | 'folder-plus' | 'folder-sync' | 'gauge' | 'globe' | 'grip-horizontal' | 'grip-vertical' | 'hard-drive' | 'headphones' | 'heart' | 'history' | 'home' | 'image' | 'image-plus' | 'info' | 'keyboard' | 'languages' | 'layers' | 'library' | 'link2' | 'list-checks' | 'list-music' | 'list-ordered' | 'list-plus' | 'list-tree' | 'list-video' | 'loader' | 'locate-fixed' | 'lock' | 'log-in' | 'log-out' | 'maximize' | 'menu' | 'message-circle' | 'message-square-plus' | 'message-square-text' | 'minimize' | 'minus' | 'monitor' | 'monitor-play' | 'moon' | 'more-horizontal' | 'more-vertical' | 'move' | 'music' | 'palette' | 'panel-bottom-close' | 'pause' | 'pencil' | 'picture-in-picture' | 'play' | 'plus' | 'power' | 'puzzle' | 'qr-code' | 'radio' | 'refresh' | 'repeat' | 'repeat-1' | 'rotate-ccw' | 'rotate-cw' | 'scan-search' | 'search' | 'search-x' | 'send' | 'settings' | 'settings2' | 'shapes' | 'share' | 'shield-check' | 'shuffle' | 'skip-back' | 'skip-forward' | 'sliders' | 'smartphone' | 'smile' | 'sparkles' | 'square' | 'square-check' | 'star' | 'sun' | 'timer' | 'trash' | 'triangle-alert' | 'tv' | 'tv-minimal-play' | 'type' | 'unlink2' | 'unlock' | 'user' | 'user-minus' | 'user-plus' | 'volume' | 'volume-x' | 'wand-sparkles' | 'waves' | 'x' | 'zap';
} | {
    kind: 'plugin';
    id: string;
};
/**
 * 纵向或横向排列子节点的基础布局容器，负责间距、内边距、对齐与可伸缩空间分配。
 *
 * @remarks
 * 允许任意文本或标准组件子节点；间距与对齐只作用于直接子节点。
 * - `direction` 默认 `column`；`row` 为水平排列并默认换行，`wrap: false` 可禁用换行。
 * - `align` 控制交叉轴对齐，`justify` 控制主轴分布；`grow: true` 占据父布局剩余空间。
 * - 不提供响应式隐藏、自定义样式或横向滚动语义。
 *
 * @example
 * ```tsx
 * h(Stack, {gap: 'small', padding: 'medium', grow: true}, h(Text, {value: '标题'}), h(Button, {label: '刷新', onPress: () => 'refresh'}))
 * ```
 */
export type StackProps = {
    /** 主轴方向；默认 `column`，`row` 时水平排列。 */
    direction?: 'row' | 'column';
    /** 子节点间距；默认 `none`，使用宿主主题间距档位。 */
    gap?: 'none' | 'small' | 'medium' | 'large';
    /** 容器内边距；默认 `none`。 */
    padding?: 'none' | 'small' | 'medium' | 'large';
    /** 交叉轴对齐；`column` 默认 `stretch`，`row` 默认居中。 */
    align?: 'start' | 'center' | 'end' | 'stretch';
    /** 主轴分布；默认 `start`。 */
    justify?: 'start' | 'center' | 'end' | 'between';
    /** 是否换行；仅 `row` 有效，默认换行，设为 `false` 禁用换行。 */
    wrap?: boolean;
    /** 设为 `true` 时占据父布局剩余空间。 */
    grow?: boolean;
};
/**
 * 以固定列数或最小列宽自动换行排列子节点的网格布局容器。
 *
 * @remarks
 * 允许任意文本或标准组件子节点；每项作为网格单元参与列宽计算。
 * - `columns` 与 `minColumnWidth` 二选一：前者固定 1–12 列，后者按 80–600px 最小列宽自动适配。
 * - `gap` 使用宿主间距档位，`align` 控制网格项对齐；未设置 `gap` 时无间距。
 * - 不提供响应式隐藏或自定义样式。
 *
 * @example
 * ```tsx
 * h(Grid, {minColumnWidth: 160, gap: 'small'}, h(Surface, {variant: 'card'}, h(Text, {value: '专辑'})))
 * ```
 */
export type GridProps = {
    /** 固定列数（1–12），与 `minColumnWidth` 二选一。 */
    columns: number;
    /** 网格间距；默认 `none`。 */
    gap?: 'none' | 'small' | 'medium' | 'large';
    /** 网格项交叉轴对齐；默认 `stretch`。 */
    align?: 'start' | 'center' | 'end' | 'stretch';
} | {
    /** 最小列宽（80–600px），与 `columns` 二选一，按可用宽度自动适配列数。 */
    minColumnWidth: number;
    /** 网格间距；默认 `none`。 */
    gap?: 'none' | 'small' | 'medium' | 'large';
    /** 网格项交叉轴对齐；默认 `stretch`。 */
    align?: 'start' | 'center' | 'end' | 'stretch';
};
/**
 * 标准文本显示组件，提供主题排版层级、语义颜色、行数折叠与可访问名称。
 *
 * @remarks
 * 不接收子节点；文本通过 `value` 属性提供。
 * - `value` 必填且最多 4096 字符；`semantic: "time"` 渲染为 `<time>` 并优先于 `headingLevel`。
 * - `lines` 折叠仅在非 `nowrap` 时生效，展开状态在 `value` 变化时重置；`accessibleLabel` 输出为 `aria-label`。
 * - 不提供富文本或自定义排版样式，只使用宿主主题的排版变体与色调。
 *
 * @example
 * ```tsx
 * h(Text, {value: '2026-12-22', variant: 'display', semantic: 'time', accessibleLabel: '2026 年 12 月 22 日'})
 * ```
 */
export type TextProps = {
    /** 要显示的文本；必填，最多 4096 字符。 */
    value: string;
    /** 语义文字颜色：`primary`、`secondary`、`accent` 或 `danger`。 */
    tone?: 'primary' | 'secondary' | 'accent' | 'danger';
    /** `lines` 为 1 时限制为单行，2–8 时折叠并提供展开/收起按钮；`nowrap` 为 true 时禁用折叠。 */
    lines?: number;
    /** 排版层级；`display`、`heading`、`title`、`body`、`label`、`caption` 或 `eyebrow`，默认 `body`。 */
    variant?: 'display' | 'heading' | 'title' | 'body' | 'label' | 'caption' | 'eyebrow';
    /** 字重；`normal`、`medium`、`semibold` 或 `bold`。 */
    weight?: 'normal' | 'medium' | 'semibold' | 'bold';
    /** 文本对齐；`start`、`center` 或 `end`。 */
    align?: 'start' | 'center' | 'end';
    /** 禁止换行，并关闭行数折叠与展开按钮。 */
    nowrap?: boolean;
    /** 语义标题层级；2、3 或 4 分别渲染为 `h2`、`h3`、`h4`。 */
    headingLevel?: number;
    /** 设为 `time` 时渲染为语义化 `<time>` 元素，并优先于 `headingLevel`。 */
    semantic?: 'time';
    /** 补充可访问名称（通常用于完整日期读法）；输出为 `aria-label`。 */
    accessibleLabel?: string;
};
/**
 * 标准文字按钮，支持图标、样式变体、尺寸、全宽、禁用与忙碌状态。
 *
 * @remarks
 * 不接收子节点；内容由 `label` 与 `icon` 提供。
 * - `label` 必填并作为可访问名称；`accessibleLabel` 仅补充上下文，不替换可见文字。
 * - 同时提供 `variant` 与旧 `tone` 时以 `variant` 为准；`busy` 时阻止重复 `press`，宿主动作进行期间自动呈现 busy。
 * - `size` 为 `compact`/`default`，均保持至少 44px 触控目标；使用扩展属性前检查 `standard-ui.controls`。
 *
 * @example
 * ```tsx
 * h(Button, {label: '保存', variant: 'primary', busy: true})
 * ```
 *
 * @see [标准页运行时：控件与菜单行为](STANDARD_RUNTIME.md#控件与菜单行为)
 */
export type ButtonProps = {
    /** 按钮可见文字，同时作为可访问名称。 */
    label: string;
    /** 兼容旧包的宿主图标 ID；找不到图标时省略。 */
    icon?: IconReference;
    /** 禁用按钮并阻止 `press`。 */
    disabled?: boolean;
    /** 兼容旧包的色调（`primary`、`secondary`、`accent`、`danger`）；同时提供 `variant` 时以 `variant` 为准。 */
    tone?: 'primary' | 'secondary' | 'accent' | 'danger';
    /** 按钮样式变体；`default`、`primary`、`secondary`、`ghost` 或 `danger`。 */
    variant?: 'default' | 'primary' | 'secondary' | 'ghost' | 'danger';
    /** 尺寸档位；`compact` 或 `default`，均保持至少 44px 触控目标。 */
    size?: 'compact' | 'default';
    /** 设为 `true` 时按钮占满容器宽度。 */
    full?: boolean;
    /** 显示忙碌标记、设置 `aria-busy` 并阻止重复 `press`。 */
    busy?: boolean;
    /** 补充可见文字之外的上下文，输出为 `aria-label`，不会替换可见 `label`。 */
    accessibleLabel?: string;
    /** 关联内容条目 ID；传入 `entry` 的动作或取消事件须与其相等，用于取消锚点唯一重绑。 */
    sourceEntryId?: string;
    /** 设为 `true` 时，宿主动作进行中允许取消按钮触发 `cancel`；需要 `standard-ui.async-state`。 */
    cancellable?: boolean;
    /** 取消按钮文案，UTF-16 长度 1–64，需含至少一个可见基础字符；拒绝控制字符、行/段分隔符、未配对代理项与除 ZWJ 外的格式字符；缺省为宿主文案“取消”；需要 `standard-ui.async-state`。 */
    cancelLabel?: string;
};
/**
 * 受控单行文本输入框，支持标签、说明、校验样式、清空、草稿归属与 IME 组合输入。
 *
 * @remarks
 * 不接收子节点；输入框及相关说明由属性生成。
 * - `value` 为插件权威受控值；`draftOwner: "host"`（默认）由宿主跨页面保存草稿，`plugin` 时由插件通过状态与 `resetKey` 维护。
 * - `maxLength` 大于 0 时 SDK 与宿主拒绝超长节点，`0` 仅受 4096 合同上限约束；清空依次派发 `input('')` 与 `clear`。
 * - IME 组合期间不派发 `input`/`submit`；`autofocus` 跳过 `Dialog` 子树，`invalid` 不插入 `role="alert"`。
 *
 * @example
 * ```tsx
 * h(Input, {label: '关键词', value: state.query, clearable: true, onInput: value => ({action: 'search', payload: value})})
 * ```
 *
 * @see [标准页运行时：输入组件行为](STANDARD_RUNTIME.md#输入组件行为)
 */
export type InputProps = {
    /** 必填字段标签，同时作为可访问名称与宿主草稿键的一部分。 */
    label: string;
    /** 插件权威的受控值；最多 4096 字符。 */
    value: string;
    /** 空值时的占位提示文字。 */
    placeholder?: string;
    /** 禁用输入与清空按钮。 */
    disabled?: boolean;
    /** 标签位置；`hidden`（默认，视觉隐藏但保留可访问名称）或 `above`。 */
    labelPosition?: 'hidden' | 'above';
    /** 草稿归属；默认 `host` 由宿主跨页面保存草稿，`plugin` 由插件通过状态接管。 */
    draftOwner?: 'host' | 'plugin';
    /** 插件改变该值（或改变 `value`）时重置宿主本地草稿；支持 1–160 字符文本或非负整数。 */
    resetKey?: string | number;
    /** 大于 0 时限制输入长度并拒绝超长节点更新；`0` 表示仅受 4096 合同上限约束。 */
    maxLength?: number;
    /** 设为 `true` 且有内容时显示清空按钮。 */
    clearable?: boolean;
    /** 输入框前的装饰图标，使用严格 `IconReference` 并输出为 `aria-hidden`。 */
    leadingIcon?: IconReference;
    /** 页面可见时聚焦遍历顺序中的首个可聚焦输入框；跳过 `Dialog` 子树。 */
    autofocus?: boolean;
    /** 辅助说明文字，通过 `aria-describedby` 关联。 */
    description?: string;
    /** 设为 `true` 时输出 `aria-invalid` 与错误样式，不插入 `role="alert"`。 */
    invalid?: boolean;
    /** 移动端软键盘提示；`text`、`search` 或 `numeric`。 */
    inputMode?: 'text' | 'search' | 'numeric';
    /** 移动端回车键提示；`search`、`go`、`send` 或 `done`。 */
    enterKeyHint?: 'search' | 'go' | 'send' | 'done';
    /** 浏览器自动填充提示；`off` 或 `on`。 */
    autoComplete?: 'off' | 'on';
};
/**
 * 受控标签页切换栏，渲染一组标签按钮并通过 `change` 事件回传所点项。
 *
 * @remarks
 * 不接收子节点；标签内容由 `items` 定义。
 * - `items` 为 1–32 项且每项需提供唯一 `id` 与显示 `label`；宿主不维护选中状态，`selected` 由插件更新。
 * - 点击任意标签项都会派发 `change`，载荷为所点项 `id`；标签数量较多时仅按宿主默认换行布局，不提供横向滚动。
 *
 * @example
 * ```tsx
 * h(Tabs, {items: [{id: 'all', label: '全部'}, {id: 'local', label: '本地'}], selected: state.tab, onChange: id => ({action: 'tab', payload: id})})
 * ```
 */
export type TabsProps = {
    /** 标签页列表，1–32 项；每项包含稳定 `id` 与显示 `label`。 */
    items: Array<{
        /** 标签项稳定标识，点击后作为 `change` 载荷返回。 */
        id: string;
        /** 标签项显示文字。 */
        label: string;
    }>;
    /** 当前选中标签的 `id`；由插件维护选中状态。 */
    selected: string;
};
/**
 * 与目标内容布局匹配的稳定加载占位，用于首次加载时保持空间并渐显内容。
 *
 * @remarks
 * 不接收子节点；占位结构由 `variant` 与 `rows` 决定。
 * - `variant` 必填，用于表示与目标布局匹配的稳定占位；不接收事件与子节点。
 * - `rows` 仅控制列表骨架行数（1–20），不包含真实数据加载逻辑。
 *
 * @example
 * ```tsx
 * h(Skeleton, {variant: 'list', rows: 6})
 * ```
 */
export type SkeletonProps = {
    /** 骨架屏形态；`list`、`detail` 或 `grid`。 */
    variant: 'list' | 'detail' | 'grid';
    /** 列表骨架的行数，1–20；仅作占位展示。 */
    rows?: number;
};
/**
 * 宿主资源图片组件，用于专辑封面或头像，提供可访问名称与形状裁切。
 *
 * @remarks
 * 不接收子节点；图片内容由宿主资源系统加载。
 * - `artwork` 必须是宿主可解析的资源句柄，`label` 提供图片可访问名称。
 * - `shape` 默认 `cover`；头像使用 `avatar`，宿主按主题裁切并保持比例。
 *
 * @example
 * ```tsx
 * h(Artwork, {artwork: state.cover, label: '专辑封面', shape: 'cover'})
 * ```
 */
export type ArtworkProps = {
    /** 封面图片的宿主资源句柄。 */
    artwork: string;
    /** 图片可访问名称，渲染为 `role="img"` 的名称。 */
    label: string;
    /** 图片形状；默认 `cover`，头像使用 `avatar`。 */
    shape?: 'cover' | 'avatar';
};
/**
 * 内容目录中的单条歌曲行，渲染封面、标题、艺人、可选序号与展开/替换入口。
 *
 * @remarks
 * 不接收子节点；行内容由快照条目与 `rank` 渲染。
 * - 需要 `bilimusic.content.browse` 能力，且 `snapshot` 与 `sourceEntryId` 必须指向当前快照中的条目。
 * - 宿主可接管播放而不派发 `press`；否则 `press` 请求播放该条目，载荷按合同为 `void`，条目由节点 `sourceEntryId` 标识。
 * - 条目不存在时显示空状态；`rank` 提供时在行首显示序号。
 *
 * @example
 * ```tsx
 * h(TrackRow, {snapshot: state.songs, sourceEntryId: 'row-7', rank: 1, onMenu: id => ({action: 'details', payload: id})})
 * ```
 */
export type TrackRowProps = {
    /** 内容目录快照句柄，用于读取条目与封面。 */
    snapshot: string;
    /** 当前快照内的条目 ID。 */
    sourceEntryId: string;
    /** 可选序号；提供时在行首显示。 */
    rank?: number;
};
/**
 * 虚拟化的内容目录歌曲列表，支持封面、序号、播放、详情展开与替换视频。
 *
 * @remarks
 * 不接收子节点；列表行由快照条目渲染。
 * - 需要 `bilimusic.content.browse` 能力；`snapshot` 指向内容目录快照，列表按虚拟窗口渲染。
 * - 可见范围变化时派发 `range`（`{start, end}`）；宿主接近目录末尾时可能自动加载下一页。
 * - `ranked: true` 显示序号；宿主可接管播放，否则 `press` 载荷为 `sourceEntryId` 字符串。
 *
 * @example
 * ```tsx
 * h(TrackList, {snapshot: state.songs, ranked: true, onPress: id => ({action: 'play', payload: id}), onRange: range => ({action: 'range', payload: range})})
 * ```
 */
export type TrackListProps = {
    /** 内容目录快照句柄，用于加载与虚拟化列表。 */
    snapshot: string;
    /** 设为 `true` 时显示序号；优先条目 `rank`，否则使用列表位置。 */
    ranked?: boolean;
};
/**
 * 为指定歌曲条目搜索并替换视频的视频选择器，复用宿主替换搜索与选择流程。
 *
 * @remarks
 * 不接收子节点；选择界面由宿主搜索与替换组件提供。
 * - 需要 `catalog.search` 能力；`sourceEntryId` 必须存在于 `snapshot` 指向的快照中，否则显示空状态。
 * - 宿主校验选择权限后派发 `select`（载荷为条目 `sourceEntryId` 字符串）；取消时派发 `cancel`（载荷为 `void`）。
 * - 选择视频完成后宿主会更新绑定，插件监听 `select` 并更新页面状态。
 *
 * @example
 * ```tsx
 * h(VideoPicker, {snapshot: state.songs, sourceEntryId: 'row-7', onSelect: id => ({action: 'picked', payload: id}), onCancel: () => 'cancel'})
 * ```
 */
export type VideoPickerProps = {
    /** 内容目录快照句柄，用于读取当前条目。 */
    snapshot: string;
    /** 要替换视频的条目 ID，必须存在于快照中。 */
    sourceEntryId: string;
};
/**
 * 宿主共享 ActionMenu 驱动的操作菜单，支持自定义触发器、面板标题与描述、项描述、危险项与勾选状态。
 *
 * @remarks
 * 不接收子节点；菜单内容由 `items` 与触发器属性定义。
 * - 旧插件保持默认仅图标触发器与列表行为；使用新增 `title`、`description`、`trigger` 与 item 字段前确认 `standard-ui.menu`。
 * - `label` 是必填触发器可访问名称与缺省面板标题；`trigger.label` 仅在非 `iconOnly` 时可见。
 * - `checked` 提供布尔值时 item 使用 `role="menuitemcheckbox"` 与 `aria-checked`；`tone: "danger"` 仅改变语义样式，仍派发 `select`。
 * - 复用宿主 ActionMenu：桌面端对齐、移动端底部 sheet、焦点进入/返回、Esc/遮罩关闭与方向键/Home/End 导航；关闭菜单不派发 `select`。
 *
 * @example
 * ```tsx
 * h(Menu, {label: '更多操作', title: '歌曲操作', items: [{id: 'play', label: '播放'}, {id: 'remove', label: '删除', tone: 'danger'}], trigger: {icon: {kind: 'host', id: 'more-horizontal'}, label: '更多', iconOnly: true}, onSelect: id => ({action: 'menu', payload: id})})
 * ```
 *
 * @see [标准页运行时：控件与菜单行为](STANDARD_RUNTIME.md#控件与菜单行为)
 */
export type MenuProps = {
    /** 必填可访问名称，并作为未设置 `title` 时的面板标题。 */
    label: string;
    /** 菜单项列表，1–32 项。 */
    items: Array<{
        /** 菜单项稳定标识，选择后作为 `select` 载荷返回。 */
        id: string;
        /** 菜单项可见文字。 */
        label: string;
        /** 兼容旧包的宿主图标 ID；找不到图标时省略。 */
        icon?: IconReference;
        /** 禁用菜单项并阻止选择。 */
        disabled?: boolean;
        /** 菜单项辅助说明，通过 `aria-describedby` 关联。 */
        description?: string;
        /** 菜单项语义色调；`default` 或 `danger`，危险项仍派发统一 `select`。 */
        tone?: 'default' | 'danger';
        /** 提供布尔值时菜单项以 `role="menuitemcheckbox"` 与 `aria-checked` 呈现。 */
        checked?: boolean;
    }>;
    /** 面板标题；省略时使用 `label`。 */
    title?: string;
    /** 面板辅助说明，通过 `aria-describedby` 关联。 */
    description?: string;
    /** 自定义触发器外观；省略时保持旧版仅图标触发器。 */
    trigger?: {
        /** 触发器图标，使用严格 `IconReference`。 */
        icon?: IconReference;
        /** 触发器可见文字；`iconOnly` 为 true 时仅作为可访问名称。 */
        label?: string;
        /** 强制仅图标触发器，不显示触发器文字。 */
        iconOnly?: boolean;
    };
};
/**
 * 状态占位与反馈组件，覆盖加载、空、错误、过期与就绪状态，并提供重试/刷新操作。
 *
 * @remarks
 * 不接收子节点；消息与操作按钮由属性及事件监听生成。
 * - `state` 必填；`error` 缺省使用 `role="alert"`（assertive），其他状态缺省为 `role="status"`（polite）。
 * - `busy` 或 `loading` 时显示进度标记、设置 `aria-busy` 并禁用 `retry`/`refresh` 按钮；`loading` 且未提供 `message`/`busy`/`role` 时渲染骨架占位。
 * - 状态消息区是去重 live region：相同角色与消息只播报一次，空消息不播报；`retry`/`refresh` 按钮位于 live region 之外并保持至少 44px 触控高度。
 * - 不新增粗粒度 feature token；使用前确认 `standard-ui: 2` 与宿主 `components` 包含 `Status`。
 *
 * @example
 * ```tsx
 * h(Status, {state: 'error', message: '加载失败', onRetry: () => 'retry'})
 * ```
 *
 * @see [标准页运行时：状态与进度组件行为](STANDARD_RUNTIME.md#状态与进度组件行为)
 */
export type StatusProps = {
    /** 状态类型；`loading`、`empty`、`error`、`stale` 或 `ready`。 */
    state: 'loading' | 'empty' | 'error' | 'stale' | 'ready';
    /** 状态消息；空字符串不渲染也不播报。 */
    message?: string;
    /** 进入忙碌态，显示进度标记、设置 `aria-busy` 并禁用 `retry`/`refresh` 按钮。 */
    busy?: boolean;
    /** live region 角色；省略时 `error` 为 `alert`，其他状态为 `status`。 */
    role?: 'status' | 'alert';
};
/**
 * 进度条组件，支持不确定、确定与空闲状态，以及成对完成量/总量和可访问标签。
 *
 * @remarks
 * 不接收子节点；进度条与文案由属性生成。
 * - 仅接受 `state`、成对 `completed`/`total`、`label` 与 `message`，不产生事件，也不接受 `cancel`/`cancellable`/`cancelLabel`；取消入口由按钮类控件提供。
 * - 省略 `state` 时提供计数按 `determinate` 处理，否则按 `indeterminate`；`determinate` 必须提供计数且 `completed <= total`，`indeterminate` 不接受计数，`idle` 可带可选计数。
 * - 宿主渲染 `role="progressbar"`：带计数的 `determinate`/`idle` 输出 `aria-valuemin="0"`、`aria-valuemax`、`aria-valuenow` 与 `aria-valuetext`，`indeterminate` 设置 `aria-busy="true"` 且省略数值；`label` 通过 `aria-labelledby` 关联，`message` 通过 `aria-describedby` 关联并可见展示。
 * - 不创建额外 live region；减少动效模式下停用不确定进度动画并显示静态标记；使用前确认 `standard-ui: 2` 与宿主 `components` 包含 `Progress`。
 *
 * @example
 * ```tsx
 * h(Progress, {state: 'determinate', completed: 3, total: 10, label: '导入进度', message: '正在导入 3 / 10'})
 * ```
 *
 * @see [标准页运行时：状态与进度组件行为](STANDARD_RUNTIME.md#状态与进度组件行为)
 */
export type ProgressProps = {
    /** 进度状态；省略时提供成对计数按 `determinate` 处理，否则按 `indeterminate` 处理。 */
    state?: 'idle' | 'indeterminate' | 'determinate';
    /** 已完成数量；必须与 `total` 成对出现，取值 0–2147483647 且不大于 `total`。 */
    completed?: number;
    /** 总量；必须与 `completed` 成对出现，取值 1–2147483647。 */
    total?: number;
    /** 进度条可访问名称，通过 `aria-labelledby` 关联；省略时使用宿主通用名称“进度”。 */
    label?: string;
    /** 可见说明文字，并通过 `aria-describedby` 关联。 */
    message?: string;
};
/**
 * 水平或垂直分隔线，使用宿主主题分隔样式并暴露 separator 语义。
 *
 * @remarks
 * 不接收子节点。
 * - `orientation` 默认 `horizontal`；宿主渲染 `role="separator"` 与 `aria-orientation`。
 * - 不接收子节点、不产生事件。
 *
 * @example
 * ```tsx
 * h(Divider, {orientation: 'vertical'})
 * ```
 */
export type DividerProps = {
    /** 分隔方向；`horizontal`（默认）或 `vertical`。 */
    orientation?: 'horizontal' | 'vertical';
};
/**
 * 带语义表面变体与内边距的容器，用于卡片、分组、强调区或普通布局表面。
 *
 * @remarks
 * 允许任意文本或标准组件子节点。
 * - `variant` 默认 `plain`；`card`、`group` 与 `featured` 使用宿主表面材质，`featured` 映射主题 `--brand-accent` 与 `--panel-raised` 渐变描边。
 * - 省略 `padding` 时 `plain` 无内边距，其他变体默认 `medium`；扩展主题可通过 `surface-featured` material paint 覆盖 featured 外观。
 * - 插件只声明语义变体，不能附带自定义样式。
 *
 * @example
 * ```tsx
 * h(Surface, {variant: 'featured'}, h(Text, {value: '每日推荐', variant: 'heading'}))
 * ```
 */
export type SurfaceProps = {
    /** 表面变体；`plain`（默认）、`card`、`group`、`featured`、`inset` 或 `accent`。 */
    variant?: 'plain' | 'card' | 'group' | 'featured' | 'inset' | 'accent';
    /** 内边距档位；省略时 `plain` 无内边距，其他变体默认 `medium`。 */
    padding?: 'none' | 'small' | 'medium' | 'large';
};
/**
 * 带语义色调与状态播报的消息容器，可在 live region 外放置交互控件。
 *
 * @remarks
 * 允许任意标准组件子节点；交互控件位于 live region 之外，不并入状态播报。
 * - `role="status"`（polite live region）只包裹图标、`title` 与 `message`；`children` 位于同一视觉容器内但在 live region 之外，可放置 `Button` 等交互控件。
 * - `tone` 只表达视觉语义与默认图标，不推断 `alert` 或 `note`；高频变化倒计时不要放入消息区。
 * - 图标引用须指向宿主槽位白名单或插件已声明图标。
 *
 * @example
 * ```tsx
 * h(Notice, {tone: 'warning', title: '需要登录', message: '登录后可同步歌单。'}, h(Button, {label: '去登录', onPress: () => 'login'}))
 * ```
 */
export type NoticeProps = {
    /** 语义色调；`info`、`success`、`warning` 或 `error`，只影响视觉与默认图标，不推断 `alert`。 */
    tone: 'info' | 'success' | 'warning' | 'error';
    /** 消息标题；为空时省略。 */
    title?: string;
    /** 消息正文；显示在 `role="status"` 的 live region 内。 */
    message?: string;
    /** 图标引用；省略时按 `tone` 使用宿主默认图标。 */
    icon?: IconReference;
};
/**
 * 紧凑的状态或分类徽标，以文字配合语义色调与外观变体展示。
 *
 * @remarks
 * 不接收子节点；内容由 `label` 与 `icon` 提供。
 * - `label` 与 `tone` 共同表达简短状态；`tone` 默认 `neutral`，`variant` 默认 `soft`。
 * - 图标仅作装饰并输出为 `aria-hidden`；不接收子节点与事件。
 *
 * @example
 * ```tsx
 * h(Badge, {label: '无损', tone: 'accent', variant: 'outline'})
 * ```
 */
export type BadgeProps = {
    /** 徽标文字。 */
    label: string;
    /** 语义色调；默认 `neutral`。 */
    tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';
    /** 徽标前的图标引用。 */
    icon?: IconReference;
    /** 外观变体；`soft`（默认）、`outline` 或 `solid`。 */
    variant?: 'soft' | 'outline' | 'solid';
};
/**
 * 渲染宿主或插件声明图标的视觉组件，支持尺寸、语义色调与可选可访问名称。
 *
 * @remarks
 * 不接收子节点。
 * - `icon` 必填并遵循 `IconReference` 白名单；`label` 省略时设置 `aria-hidden`，提供时输出 `role="img"` 与 `aria-label`。
 * - `size` 映射 16/20/24px（默认 `medium`）；不接收子节点与事件。
 *
 * @example
 * ```tsx
 * h(Icon, {icon: {kind: 'host', id: 'music'}, label: '音乐', size: 'large'})
 * ```
 */
export type IconProps = {
    /** 必填图标引用，使用严格 `IconReference`。 */
    icon: IconReference;
    /** 提供时输出 `role="img"` 与 `aria-label`；省略时作为装饰图标并设置 `aria-hidden`。 */
    label?: string;
    /** 图标尺寸；`small`（16px）、`medium`（默认，20px）或 `large`（24px）。 */
    size?: 'small' | 'medium' | 'large';
    /** 语义颜色；`primary`、`secondary`、`accent` 或 `danger`。 */
    tone?: 'primary' | 'secondary' | 'accent' | 'danger';
};
/**
 * 必须提供图标与可访问名称的纯图标按钮，支持色调、尺寸、禁用与忙碌状态。
 *
 * @remarks
 * 不接收子节点；内容由 `icon` 提供。
 * - `icon` 与 `label` 均必填；`label` 由插件提供完整业务上下文并作为 `aria-label` 与 `title`。
 * - `icon` 使用严格 `IconReference`；`disabled`/`busy` 阻止 `press`，`busy` 同时设置 `aria-busy`。
 * - `tone` 默认 `default`，`size` 为 `compact`/`default` 且始终保留至少 44px 触控目标；使用取消字段前另需确认 `standard-ui.async-state`。
 *
 * @example
 * ```tsx
 * h(IconButton, {icon: {kind: 'host', id: 'more-horizontal'}, label: '更多操作', tone: 'ghost'})
 * ```
 *
 * @see [标准页运行时：控件与菜单行为](STANDARD_RUNTIME.md#控件与菜单行为)
 */
export type IconButtonProps = {
    /** 必填图标引用，使用严格 `IconReference`。 */
    icon: IconReference;
    /** 必填可访问名称，同时作为 `aria-label` 与 `title`。 */
    label: string;
    /** 按钮色调；`default`（默认）、`ghost` 或 `danger`。 */
    tone?: 'default' | 'ghost' | 'danger';
    /** 禁用按钮并阻止 `press`。 */
    disabled?: boolean;
    /** 显示忙碌标记、设置 `aria-busy` 并阻止重复 `press`。 */
    busy?: boolean;
    /** 尺寸档位；`compact` 或 `default`，始终保留至少 44px 触控目标。 */
    size?: 'compact' | 'default';
    /** 关联内容条目 ID；传入 `entry` 的动作或取消事件须与其相等，用于取消锚点唯一重绑。 */
    sourceEntryId?: string;
    /** 设为 `true` 时，宿主动作进行中允许取消按钮触发 `cancel`；需要 `standard-ui.async-state`。 */
    cancellable?: boolean;
    /** 取消按钮文案，UTF-16 长度 1–64，需含至少一个可见基础字符；拒绝控制字符、行/段分隔符、未配对代理项与除 ZWJ 外的格式字符；缺省为宿主文案“取消”；需要 `standard-ui.async-state`。 */
    cancelLabel?: string;
};
/**
 * 提供 button 语义的非按钮外观交互容器，适合整行或卡片点击并支持桌面双击。
 *
 * @remarks
 * 允许布局与装饰子节点；禁止嵌套交互组件。
 * - `label` 必填并输出为 `aria-label`；渲染 button 语义的非按钮外观容器，子节点只能是布局与装饰内容。
 * - 子树内交互组件会被树校验拒绝（`Button`、`IconButton`、`Input`、`Tabs`、`Menu`、`Pressable`、`TrackRow`、`TrackList`、`VideoPicker`、`Status`、`Dialog`、`DialogFooter`）。
 * - `disabled` 时从键盘顺序移除并阻止事件；`current` 输出 `aria-current="true"` 与当前态样式；`doublePress` 仅在桌面指针双击时触发，触屏不触发。
 *
 * @example
 * ```tsx
 * h(Pressable, {label: '打开歌曲', onPress: () => 'open', onDoublePress: () => 'play'}, h(Text, {value: '歌曲'}))
 * ```
 *
 * @see [标准页运行时：控件与菜单行为](STANDARD_RUNTIME.md#控件与菜单行为)
 */
export type PressableProps = {
    /** 必填可访问名称与完整上下文，输出为 `aria-label`。 */
    label: string;
    /** 禁用交互，设置 `aria-disabled` 并从键盘顺序移除。 */
    disabled?: boolean;
    /** 设为 `true` 时输出 `aria-current="true"` 与当前态样式。 */
    current?: boolean;
};
/**
 * 标准页覆盖层对话框，由节点存在控制开关，支持自动/对话框/sheet 呈现与内容区滚动。
 *
 * @remarks
 * 允许内容子节点与最多一个 `DialogFooter`；`DialogFooter` 必须是直接子节点，状态文案放在内容区。
 * - 节点存在即打开对话框；`dismiss` 与 `dismissible` 只表示插件是否允许取消当前操作，不代表宿主页面退出。
 * - `dismissible: false` 时隐藏关闭按钮与把手并拦截关闭按钮、Esc/系统返回、遮罩点击与移动端下滑，不派发 `dismiss`；宿主始终提供独立的“退出页面”控件，不受 `dismissible` 影响且不派发该事件。
 * - 每个标准页最多一个 `Dialog` 且只能作为根的直接子节点；`presentation` 默认 `auto`，`scroll` 默认 `body`；背景锁定、不穿透，标准 Dialog 永不标记为宿主信任层。
 * - 初始焦点依次为首个可见可聚焦的 `Input.autofocus`、启用的内容/页脚交互控件、关闭按钮、面板容器；页面级 `Input.autofocus` 跳过 `Dialog` 子树。
 * - 使用前确认 `standard-ui.overlay` 且清单 `components` 同时声明实际使用的 `Dialog`/`DialogFooter`。
 *
 * @example
 * ```tsx
 * h(Dialog, {title: '删除歌单？', description: '此操作无法撤销。', onDismiss: () => 'dismiss'}, h(Text, {value: '确认删除后将从列表移除。'}), h(DialogFooter, {}, h(Button, {label: '取消', onPress: () => 'cancel'}), h(Button, {label: '删除', variant: 'danger', onPress: () => 'delete'})))
 * ```
 *
 * @see [标准页运行时：对话框组件行为](STANDARD_RUNTIME.md#对话框组件行为)
 */
export type DialogProps = {
    /** 必填对话框标题，通过 `aria-labelledby` 关联。 */
    title: string;
    /** 可选说明，通过 `aria-describedby` 关联。 */
    description?: string;
    /** 呈现方式；`auto` 在桌面为对话框、紧凑布局为 sheet，`dialog` 强制对话框，`sheet` 在车机/大屏降级为对话框。 */
    presentation?: 'auto' | 'dialog' | 'sheet';
    /** 是否允许取消操作；默认 `true`，`false` 时隐藏关闭按钮与把手并拦截取消路径，但不阻止“退出页面”。 */
    dismissible?: boolean;
    /** 滚动方式；`body`（默认）固定标题与页脚仅内容区滚动，`panel` 整个面板滚动。 */
    scroll?: 'body' | 'panel';
};
/**
 * 对话框底部操作区容器，仅承载按钮与布局栈，固定于内容滚动区之外。
 *
 * @remarks
 * 至少一个子节点；只允许 `Button` 与 `Stack`，且至少包含一个 `Button`。
 * - 无属性、不产生事件，只能作为 `Dialog` 的直接子节点且每个 `Dialog` 最多一个，不能作为页面根节点。
 * - 至少包含一个子节点，子树只允许 `Button` 与 `Stack`，且至少包含一个 `Button`；状态文案放在 Dialog 内容区。
 * - `Dialog` 与 `DialogFooter` 都必须在 manifest `components` 中显式声明；只声明 `Dialog` 而使用 `DialogFooter` 会在树校验中被拒绝。
 *
 * @example
 * ```tsx
 * h(DialogFooter, {}, h(Button, {label: '取消', onPress: () => 'cancel'}), h(Button, {label: '确认', variant: 'primary', onPress: () => 'confirm'}))
 * ```
 *
 * @see [标准页运行时：对话框组件行为](STANDARD_RUNTIME.md#对话框组件行为)
 */
export type DialogFooterProps = Record<string, never>;
export type Models = {
    /** 纵向或横向排列子节点的基础布局容器，负责间距、内边距、对齐与可伸缩空间分配。 */
    Stack: StackProps;
    /** 以固定列数或最小列宽自动换行排列子节点的网格布局容器。 */
    Grid: GridProps;
    /** 标准文本显示组件，提供主题排版层级、语义颜色、行数折叠与可访问名称。 */
    Text: TextProps;
    /** 标准文字按钮，支持图标、样式变体、尺寸、全宽、禁用与忙碌状态。 */
    Button: ButtonProps & {
        /** 用户激活按钮时派发；`disabled`、`busy` 或宿主动作处理期间不派发；载荷为 `void`。 */
        onPress?: (value: void) => unknown;
        /** 用户在宿主动作忙碌态点击取消入口时派发；载荷为 `void`；仅在 `cancellable: true`、节点仍有监听且页面有效时通知，返回值忽略；需要 `standard-ui.async-state`。 */
        onCancel?: (value: void) => unknown;
    };
    /** 受控单行文本输入框，支持标签、说明、校验样式、清空、草稿归属与 IME 组合输入。 */
    Input: InputProps & {
        /** 宿主输入值变化且通过长度限制时派发，载荷为新的字符串值；IME 组合输入期间不派发，组合结束后净值变化只派发一次。 */
        onInput?: (value: string) => unknown;
        /** 用户按 Enter 提交且未处于 IME 组合时派发，载荷为当前字符串值。 */
        onSubmit?: (value: string) => unknown;
        /** 用户点击清空按钮时依次派发 `input('')` 与 `clear`；`clear` 载荷为 `void`。 */
        onClear?: (value: void) => unknown;
    };
    /** 受控标签页切换栏，渲染一组标签按钮并通过 `change` 事件回传所点项。 */
    Tabs: TabsProps & {
        /** 用户点击标签页时派发，载荷为所点标签项的 `id`；点击当前项也会派发，由插件更新 `selected`。 */
        onChange?: (value: string) => unknown;
    };
    /** 与目标内容布局匹配的稳定加载占位，用于首次加载时保持空间并渐显内容。 */
    Skeleton: SkeletonProps;
    /** 宿主资源图片组件，用于专辑封面或头像，提供可访问名称与形状裁切。 */
    Artwork: ArtworkProps;
    /** 内容目录中的单条歌曲行，渲染封面、标题、艺人、可选序号与展开/替换入口。 */
    TrackRow: TrackRowProps & {
        /** 宿主未接管播放时请求播放该条目；宿主可接管播放而不派发；载荷按合同为 `void`，条目由节点 `sourceEntryId` 标识。 */
        onPress?: (value: void) => unknown;
        /** 用户展开条目详情时派发，载荷为条目的 `sourceEntryId` 字符串；收起不派发。 */
        onMenu?: (value: string) => unknown;
        /** 用户在替换视频对话框选定视频后派发，载荷为条目的 `sourceEntryId` 字符串。 */
        onSelectVideo?: (value: string) => unknown;
    };
    /** 虚拟化的内容目录歌曲列表，支持封面、序号、播放、详情展开与替换视频。 */
    TrackList: TrackListProps & {
        /** 虚拟列表可见范围变化时派发，载荷为 `{start, end}` 范围索引；宿主在接近目录末尾时也可能触发加载下一页。 */
        onRange?: (value: {
            start: number;
            end: number;
        }) => unknown;
        /** 宿主未接管播放时请求播放条目，载荷为 `sourceEntryId` 字符串；宿主接管播放时不派发。 */
        onPress?: (value: string) => unknown;
        /** 用户展开某行详情时派发，载荷为条目的 `sourceEntryId` 字符串；收起不派发。 */
        onMenu?: (value: string) => unknown;
        /** 用户在替换视频对话框选定视频后派发，载荷为条目的 `sourceEntryId` 字符串。 */
        onSelectVideo?: (value: string) => unknown;
    };
    /** 为指定歌曲条目搜索并替换视频的视频选择器，复用宿主替换搜索与选择流程。 */
    VideoPicker: VideoPickerProps & {
        /** 用户选定替换视频并完成绑定时派发，载荷为条目 `sourceEntryId` 字符串；宿主未授权选择时不会派发。 */
        onSelect?: (value: string) => unknown;
        /** 用户取消视频选择时派发，载荷为 `void`。 */
        onCancel?: (value: void) => unknown;
    };
    /** 宿主共享 ActionMenu 驱动的操作菜单，支持自定义触发器、面板标题与描述、项描述、危险项与勾选状态。 */
    Menu: MenuProps & {
        /** 用户选择未禁用的菜单项时派发，载荷为 item `id` 字符串；关闭菜单、遮罩点击或按 Esc 不派发。 */
        onSelect?: (value: string) => unknown;
    };
    /** 状态占位与反馈组件，覆盖加载、空、错误、过期与就绪状态，并提供重试/刷新操作。 */
    Status: StatusProps & {
        /** 用户点击重试按钮时派发，载荷为 `void`；仅在插件监听 `retry` 时渲染按钮，`loading`/`busy` 期间按钮禁用且不派发。 */
        onRetry?: (value: void) => unknown;
        /** 用户点击刷新按钮时派发，载荷为 `void`；仅在插件监听 `refresh` 时渲染按钮，`loading`/`busy` 期间按钮禁用且不派发。 */
        onRefresh?: (value: void) => unknown;
    };
    /** 进度条组件，支持不确定、确定与空闲状态，以及成对完成量/总量和可访问标签。 */
    Progress: ProgressProps;
    /** 水平或垂直分隔线，使用宿主主题分隔样式并暴露 separator 语义。 */
    Divider: DividerProps;
    /** 带语义表面变体与内边距的容器，用于卡片、分组、强调区或普通布局表面。 */
    Surface: SurfaceProps;
    /** 带语义色调与状态播报的消息容器，可在 live region 外放置交互控件。 */
    Notice: NoticeProps;
    /** 紧凑的状态或分类徽标，以文字配合语义色调与外观变体展示。 */
    Badge: BadgeProps;
    /** 渲染宿主或插件声明图标的视觉组件，支持尺寸、语义色调与可选可访问名称。 */
    Icon: IconProps;
    /** 必须提供图标与可访问名称的纯图标按钮，支持色调、尺寸、禁用与忙碌状态。 */
    IconButton: IconButtonProps & {
        /** 用户激活图标按钮时派发；`disabled`、`busy` 时不派发；载荷为 `void`。 */
        onPress?: (value: void) => unknown;
        /** 用户在宿主动作忙碌态点击取消入口时派发；载荷为 `void`；仅在 `cancellable: true`、节点仍有监听且页面有效时通知，返回值忽略；需要 `standard-ui.async-state`。 */
        onCancel?: (value: void) => unknown;
    };
    /** 提供 button 语义的非按钮外观交互容器，适合整行或卡片点击并支持桌面双击。 */
    Pressable: PressableProps & {
        /** 用户点击或按 Enter/Space 激活时派发，载荷为 `void`；禁用时不派发，重复按键不重复派发。 */
        onPress?: (value: void) => unknown;
        /** 桌面指针双击时派发，载荷为 `void`；触屏与粗指针设备不派发，禁用时不派发。 */
        onDoublePress?: (value: void) => unknown;
    };
    /** 标准页覆盖层对话框，由节点存在控制开关，支持自动/对话框/sheet 呈现与内容区滚动。 */
    Dialog: DialogProps & {
        /** 用户通过关闭按钮、Esc/系统返回、遮罩点击或移动端下滑请求取消时派发，载荷为 `void`；`dismissible: false` 或已有请求在途时不重复派发，宿主独立“退出页面”不派发该事件。 */
        onDismiss?: (value: void) => unknown;
    };
    /** 对话框底部操作区容器，仅承载按钮与布局栈，固定于内容滚动区之外。 */
    DialogFooter: DialogFooterProps;
};
export declare const bindings: {
    readonly Stack: {
        readonly events: readonly [];
        readonly children: true;
    };
    readonly Grid: {
        readonly events: readonly [];
        readonly children: true;
    };
    readonly Text: {
        readonly events: readonly [];
        readonly children: false;
    };
    readonly Button: {
        readonly events: readonly ['press', 'cancel'];
        readonly children: false;
    };
    readonly Input: {
        readonly events: readonly ['input', 'submit', 'clear'];
        readonly children: false;
    };
    readonly Tabs: {
        readonly events: readonly ['change'];
        readonly children: false;
    };
    readonly Skeleton: {
        readonly events: readonly [];
        readonly children: false;
    };
    readonly Artwork: {
        readonly events: readonly [];
        readonly children: false;
    };
    readonly TrackRow: {
        readonly events: readonly ['press', 'menu', 'selectVideo'];
        readonly children: false;
        readonly capability: 'bilimusic.content.browse';
    };
    readonly TrackList: {
        readonly events: readonly ['range', 'press', 'menu', 'selectVideo'];
        readonly children: false;
        readonly capability: 'bilimusic.content.browse';
    };
    readonly VideoPicker: {
        readonly events: readonly ['select', 'cancel'];
        readonly children: false;
        readonly capability: 'catalog.search';
    };
    readonly Menu: {
        readonly events: readonly ['select'];
        readonly children: false;
    };
    readonly Status: {
        readonly events: readonly ['retry', 'refresh'];
        readonly children: false;
    };
    readonly Progress: {
        readonly events: readonly [];
        readonly children: false;
    };
    readonly Divider: {
        readonly events: readonly [];
        readonly children: false;
    };
    readonly Surface: {
        readonly events: readonly [];
        readonly children: true;
    };
    readonly Notice: {
        readonly events: readonly [];
        readonly children: true;
    };
    readonly Badge: {
        readonly events: readonly [];
        readonly children: false;
    };
    readonly Icon: {
        readonly events: readonly [];
        readonly children: false;
    };
    readonly IconButton: {
        readonly events: readonly ['press', 'cancel'];
        readonly children: false;
    };
    readonly Pressable: {
        readonly events: readonly ['press', 'doublePress'];
        readonly children: true;
    };
    readonly Dialog: {
        readonly events: readonly ['dismiss'];
        readonly children: true;
    };
    readonly DialogFooter: {
        readonly events: readonly [];
        readonly children: true;
    };
};
export declare const limits: {
    readonly pageEntries: 200;
    readonly batchBytes: 65536;
    readonly unacknowledged: 4;
    readonly nodes: 4096;
    readonly depth: 32;
    readonly icons: 64;
    readonly navigationDepth: 8;
    readonly navigationBytes: 131072;
};
