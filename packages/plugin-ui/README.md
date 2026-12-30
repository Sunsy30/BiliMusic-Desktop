# @bilimusic/plugin-ui

1.4.0 支持标准页异步状态、按钮忙碌状态和取消操作。使用异步状态时，请配合 `@bilimusic/plugin-tools` 1.11.0 或更高版本，并将清单的 `minAppVersion` 设为 `0.6.6` 或更高版本。

在插件的标准页入口默认导出一个视图工厂。宿主负责渲染、键盘焦点、列表滚动和安全区。视图在独立的 QuickJS 上下文中运行。

推荐用 Preact。下面的按钮将点击结果交给业务入口。

```tsx
import {Button, preactView} from '@bilimusic/plugin-ui/preact'

export default preactView<{title: string}>(({state}) => <Button label={state.title} onPress={() => 'refresh'} />)
```

也可以继续用 `components` 聚合：`const {Button} = components`。每个组件同时有命名导出、`displayName` 和 `Symbol.for('bilimusic.host-component')` 标记，构建工具据此收集组件清单，不依赖会被压缩改名的 `Function.name`。

导入 `@bilimusic/plugin-ui/preact` 不会创建 DOM 或注册自定义元素。首次调用 `element()`、`defineView()` 或渲染 Preact 视图时才初始化 Remote DOM polyfill。这样构建期在 Node 中 import 组件元数据不会产生全局副作用。

也可以使用原生 JavaScript。其他框架可以把渲染结果挂载到同一棵受限元素树，更新与关闭分别由 `update` 和 `close` 处理。

```js
import {defineView, element} from '@bilimusic/plugin-ui'

export default defineView((root, state) => {
  const render = value => root.replaceChildren(element('Button', {label: value.title, onPress: () => 'refresh'}))
  render(state)
  return {update: render}
})
```

清单中的 `renderer` 设为 `standard`，`uiEntry` 指向编译出的 `code/ui.js`，组件列表包含 `Button`。打包时标准页只保留对宿主提供的裸 `preact` 核心模块的引用；`preact/hooks`、`preact/jsx-runtime` 与 `preact/jsx-dev-runtime` 由 `@bilimusic/plugin-tools` 按其自身依赖的固定 11.3.0 打入视图，其他依赖随视图一起编译。宿主在独立上下文提供 Preact 11.3.0。

包在 `peerDependencies` 中把 `preact` 精确声明为 `"11.3.0"`，并保留 `peerDependenciesMeta.preact.optional: true`：未使用标准页的消费者不会被强制安装 Preact；使用标准页的作者项目可以不声明 Preact。若在 `package.json` 中声明，每处都须精确写为 `"preact": "11.3.0"`，已安装副本也须为 11.3.0，否则构建会以 `standard_preact_declaration` 或 `standard_preact_installed` 拒绝，其他 `preact/*` 子路径以 `standard_preact_subpath` 拒绝。详见[标准页运行时](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/STANDARD_RUNTIME.md#标准页运行时版本与导入限制)。

当前标准页上下文提供受限元素树、微任务队列、受控 Preact hooks 运行时和单次计时器。`useState`、`useLayoutEffect` 与 `useEffect` 可用；使用 `useEffect`、页面消息外的异步状态、`cancellable`/`cancelLabel`/`cancel` 或宿主管理的在途动作忙碌与取消入口前，须检查 `host.getInfo().features` 包含 `standard-ui.async-state`，旧宿主缺少该标识时保留同步状态与 `useLayoutEffect` 降级路径。`useEffect` 由受控 frame tick 驱动，每次 tick 最多执行 8 轮 Preact `process()`；不要在 layout effect 或 commit 中无条件 `setState`，layout 同步 `setState` 循环不在 8 轮与配额范围内，仅受 worker 60 秒强制超时、取消与停止约束。frame tick 与 `render` 共用每页每秒 60 次、每插件每秒 120 次配额；被配额跳过的 effect 不补跑，持续 JS 驱动更新约 30Hz，动画优先使用 CSS 或主题动效。使用过 `useEffect` 或发生过消息外异步提交的页面在挂起时卸载并重置组件 hook 本地状态，恢复时以新 generation 全新挂载，重要草稿应存入页面状态或逻辑入口。详见[标准页运行时 Hooks](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/STANDARD_RUNTIME.md#hooks异步状态计时器与功能标识)。宿主 `host.getInfo().features` 包含 `standard-ui.timers` 时可使用 `setTimeout`/`clearTimeout`（不提供 `setInterval`；`millis` 截断并限制在 0–15000 ms，回调必须为函数，否则抛出 `TypeError`；每页最多 16 个、每插件最多 32 个活动计时器，超出抛出 `limit_exceeded`；失效页面调用抛出 `stale_context`；页面关闭、退出或挂起会撤销待执行计时器，恢复后需重新注册，详见[标准页计时器](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/STANDARD_RUNTIME.md#标准页计时器)）。视图可以通过宿主注入的 `__bilimusicStandardRuntime.request` 发起公开宿主能力请求，但不带用户手势上下文，也不能调用 `$` 内部方法；网络、存储、播放请求中需要业务编排或手势的部分放到业务入口，通过已授权的 SDK 能力完成，再把结果作为页面状态更新交给视图，详见[标准页宿主能力调用](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/STANDARD_RUNTIME.md#标准页宿主能力调用)。宿主内部以独立的页面任务队列调度标准页消息，并在页面退出、挂起或关闭时合作式取消在途请求、丢弃迟到更新；到期计时器作为普通页面任务等待容量；异步状态提交经 `Dirty` 与 `render` 配额写回。

运行前读取 `host.getInfo()` 的 `protocols`、`components` 与 `features`。当前已交付的粗粒度 feature 是 `standard-ui.layout`、`standard-ui.display`、`standard-ui.icons`、`standard-ui.input`、`standard-ui.overlay`、`standard-ui.controls`、`standard-ui.menu` 、`standard-ui.timers` 和 `standard-ui.async-state`；组件只有列在 `components` 中且清单白名单已声明时才可用，缺少所需项时提供回退。`minAppVersion` 是最低声明版本，不代表所有 0.6.0 客户端都支持 `standard-ui: 2` 的全部组件和 feature；插件应按 `host.getInfo()` 检查能力并提供降级路径，不要为未使用的功能预先提高 `minAppVersion`。标准页入口导入 `useEffect` 时须声明 `minAppVersion` 不低于 `0.6.6`（否则构建以 `standard_preact_min_app` 拒绝），工具链据此采用支持异步状态的运行时打包；不含 `useEffect` 的同步入口继续按旧宿主可加载的同步路径打包并可保留较低声明。扩展 `Status` 属性（`busy`/`role`）与新增 `Progress` 不单独占用粗粒度 feature，随 `standard-ui: 2` 同批交付；使用前须确认 `protocols['standard-ui']` 支持 2 且宿主 `components` 与视图清单白名单包含对应组件。

`Text` 支持 `display`、`heading`、`title`、`body`、`label`、`caption`、`eyebrow` 语义变体；日期可设置 `semantic: 'time'` 渲染为 `<time>`，并用 `accessibleLabel` 提供完整读法。`Surface` 的 `featured` 变体由宿主主题绘制强调渐变，扩展主题可由 material paint 覆盖，插件不能附加自定义样式。

`Notice` 的非交互消息区（图标、`title`、`message`）使用 `role="status"`（polite live region），`tone` 只表达视觉语义；`children` 仍渲染在同一个 Notice 视觉容器中，但位于 `role="status"` 之外，可放置 `Button` 等交互控件而不会被并入状态播报。当前没有 `aria-live` 或 role 控制属性，每秒倒计时等高频变化不要放进 live region，静态说明或按业务阈值更新的文案才应放进 Notice 消息区，live 控制留待后续批次。`IconReference` 的宿主图标必须是 [PROTOCOLS.md](../../docs/plugin-platform/PROTOCOLS.md) 列出的 143 个可渲染槽位名（如 `calendar` 使用 `calendar-days`、`close` 使用 `x`、`down` 使用 `chevron-down`、`list` 使用 `list-music`、`more` 使用 `more-horizontal`），插件自定义图标使用 `kind: 'plugin'`；仅供主题映射的 9 个槽位（`folder-pattern-1`…`folder-pattern-8`、`theme-system`）保留在 `ICON_SLOTS` 中，但不属于宿主图标引用白名单。当前批次不提供 `Stack`/`Grid` 响应式隐藏或横向滚动语义，`Tabs` 也不提供横向滚动；这些布局语义以及 `ListItem`、`MediaTile` 不在本批范围，插件不能以自定义样式绕过。

`Input` 是受控组件：`value` 由插件提供，本地草稿仅在编辑与输入法组合期间保留；外部 `value` 或 `resetKey`（1–160 字符字符串或 0–2147483647 整数，首次值只作基线）严格变化时同步，输入法组合期间延迟到 `compositionend` 并只发一次净值变化的 `input`。`maxLength` 为 0 时不设原生上限（仍受 4096 合同上限约束），正数由 SDK 与宿主共同校验，超限批次整体拒绝。`clearable` 由宿主渲染清空按钮并依次触发 `input('')` 与 `clear`；`leadingIcon` 为 `aria-hidden` 装饰；`description`、`invalid`、`labelPosition` 与 `autofocus` 由宿主处理可访问性与页面级首个可聚焦输入框（跳过 `Dialog` 子树并在存在标准 `Dialog` 时不聚焦背景）。`draftOwner` 缺省为 `host`，仅作为旧版只处理 `submit` 插件的兼容路径：宿主按结构路径在页面路由往返恢复草稿。需要接管输入状态的插件请设置 `draftOwner: 'plugin'`，此时宿主不保存或恢复跨页面草稿，离开后返回显示插件当前 `value`；需要保留输入内容时请把状态放在业务状态中通过 `value`/`resetKey` 回传。使用 `draftOwner`、其他新属性或 `clear` 事件前检查 `standard-ui.input`。页面动作锁期间 `Input` 仍可本地编辑、选择、粘贴与输入法组合，`input` 在本地合并并在动作终态后按仍有效的节点、generation 与 revision 派发一次；`submit`/`clear` 与原生 Enter 提交按离散动作阻断。

## 对话框与页脚

`Dialog` 与 `DialogFooter` 是标准页覆盖层组件。使用前检查 `host.getInfo().features` 包含 `standard-ui.overlay`，并在清单 `components` 中同时声明实际使用的组件；只声明 `Dialog` 而使用 `DialogFooter` 会在树校验中被拒绝。`Dialog` 接受必填 `title` 以及可选的 `description`、`presentation: 'auto' | 'dialog' | 'sheet'`、`dismissible`（默认 `true`）和 `scroll: 'body' | 'panel'`，只派发 `dismiss` 事件（Preact 使用 `onDismiss`）；`DialogFooter` 无属性、不产生事件。每个标准页最多一个 `Dialog`，且只能作为根的直接子节点；`DialogFooter` 只能作为 `Dialog` 的直接子节点且最多一个，至少包含一个子节点，子树只允许 `Button` 与 `Stack` 且至少包含一个 `Button`。保存中等状态文案放在 `Dialog` 内容区，插件不能设置 `trusted`、`zIndex`、`portal`、独立 sheet、样式或任意 ARIA 属性。

对话框由树中 `Dialog` 节点的存在控制开闭：宿主不会自行删除插件节点，`dismiss` 与 `dismissible` 只表示插件是否允许取消当前操作，不代表退出页面。允许取消时，关闭按钮、遮罩点击、Esc/系统返回和移动端下滑/把手统一请求 `dismiss`，请求在途时合并重复请求，插件动作返回新树移除节点后才关闭；`dismissible: false` 时隐藏关闭按钮与把手、拦截上述取消路径且不派发 `dismiss`。无论 `dismissible` 取值，宿主都提供独立的“退出页面”按钮：它不依赖插件再次发送消息或 `dismiss` 回执，也不被 `dismissible: false` 禁用，触发后立即关闭对话框并退出页面、解除背景锁定、恢复焦点与背景交互，同时锁定已退出的页面和对话框，迟到或重复的插件回调、节点更新不会重新打开或保留节点。

对话框打开期间背景保持锁定、不穿透。`presentation: 'auto'` 在桌面呈现对话框、紧凑布局呈现 sheet；`'dialog'` 强制对话框；`'sheet'` 在移动端为 sheet，在车机/大屏确定性降级为对话框。`scroll: 'body'` 固定标题与页脚、仅内容区滚动，`'panel'` 让整个面板滚动。标题与可选 `description` 分别关联 `aria-labelledby`/`aria-describedby`。初始焦点依次为对话框内首个可见且可聚焦的 `Input.autofocus`、首个启用的内容或页脚交互控件、关闭按钮、面板；关闭后恢复触发器，页面隐藏或卸载时不恢复。页面级 `Input.autofocus` 跳过 `Dialog` 子树，树中存在标准 `Dialog` 时不会自动聚焦背景控件。标准对话框永不标记为宿主信任层。详见[标准页运行时](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/STANDARD_RUNTIME.md#对话框组件行为)。

`Button` 保留旧 `tone`/`icon`，新增 `variant`（`default`、`primary`、`secondary`、`ghost`、`danger`，显式 `variant` 优先）、`size`（`compact`、`default`）、`full`、`busy` 与 `accessibleLabel`。`IconButton` 的 `label` 必填并映射为 `aria-label` 与 `title`，支持 `tone`（`default`、`ghost`、`danger`）、`size`、`busy` 与 `disabled`；`Button`/`IconButton` 的图标字段使用严格 `IconReference`。`busy` 期间宿主阻止本地重复 `press` 并设置 `aria-busy`；插件 `busy` 与宿主在途动作忙碌共同决定有效忙碌状态，宿主忙碌不写回树 props。确认 `standard-ui.async-state` 后两者还支持 `cancellable`（默认 `false`）、`cancelLabel` 与 `sourceEntryId`，并派发 `cancel` 事件（Preact `onCancel`）：`cancelLabel` 为 1–64 个 UTF-16 码元且至少含一个可见基础字符、拒绝控制/行段分隔/未配对代理项及除 `U+200D` ZWJ 外的格式字符，提供即校验，非法值使整批树以 `invalid_argument` 失败并保留上一确认树，省略时使用“取消”。

宿主管理的在途动作每页同一时刻只接受一个前台动作：`press` 被接受后进入宿主忙碌（`data-busy`、`aria-busy`、spinner，保持节点、焦点与滚动位置），重复与竞争入口被阻断。动作锁期间其他离散控件（`Button`/`IconButton`/`Pressable`/`Menu` 触发器及菜单项/`Tabs`/`VideoPicker`/`TrackRow`/`TrackList`/`Status` 的 `retry`/`refresh` 与 Input 清除、提交按钮）呈现 `aria-disabled="true"` 与禁用视觉，不设置原生 `disabled`/`inert`，仍可聚焦、Tab 移动与滚动但激活被阻断；`Input` 保留原生本地编辑并在锁期间合并，终态后最多派发一次 `input`。`cancellable: true` 的 `Button`/`IconButton` 触发记录存在且锚点唯一有效时，宿主在触发按钮旁显示同级取消按钮（至少 44px，不抢焦点），文本为 `cancelLabel ?? '取消'`，可访问名称为 `<取消文案>：<触发按钮可访问名称>`。取消是合作式 abort，不回滚已完成逻辑副作用，被取消的返回、状态推送与导航 push 不提交，迟到结果被忽略；只有 token、节点、entry、revision 与 generation 仍匹配时调用 `cancel` 事件，只用于本地或异步状态更新，不触发业务动作；取消终态移除入口并把焦点还给仍可聚焦的触发按钮，不重开已关闭对话框。`sourceEntryId` 用于树更新后按唯一匹配重绑取消锚点，无匹配或多匹配时隐藏入口。详见[控件与菜单行为](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/STANDARD_RUNTIME.md#控件与菜单行为)。`Pressable` 提供整行 button 语义：点击与 Enter/Space 派发 `press`，桌面指针双击派发 `doublePress`，触摸与粗指针忽略双击；支持 `disabled`、`current`，且不能包含交互子组件（构建期和运行期均拒绝）。`Menu` 复用共享 ActionMenu，支持 `title`、`description`、触发器图标与仅图标触发器，以及菜单项的 `description`、`tone: 'danger'` 和 `checked` 勾选状态；危险项保留错误色与可访问描述，方向键/Home/End 跳过禁用项，关闭后焦点回到触发器。所有可点击控件与菜单项的触控目标不小于 44px。使用这些能力前检查 `standard-ui.controls`、`standard-ui.menu` 或 `standard-ui.overlay`。

## 状态与进度

`Status` 保留 `state`（`loading`、`empty`、`error`、`stale`、`ready`）、`message` 与 `retry`/`refresh` 事件，新增可选 `busy` 与 `role`（`status` 或 `alert`）。未指定 `role` 时 `error` 使用 `alert`（assertive），其他状态使用 `status`（polite）；消息区是带 `aria-atomic` 的持续 live region，相同角色与消息的重渲染或 `busy` 切换不会重复播报，消息变化在原位更新。`busy` 或 `loading` 时显示 spinner、设置 `aria-busy` 并禁用 `retry`/`refresh` 按钮，页面动作锁期间 `retry`/`refresh` 也按控件行为呈现 `aria-disabled` 并阻断激活；`loading` 且未提供 `message`、`busy`、`role` 时继续显示旧版骨架占位。重试与刷新按钮位于 live region 之外，保持至少 44px 触控高度。

`Progress` 接受 `state`（`idle`、`indeterminate`、`determinate`）、成对 `completed`/`total`（`completed <= total`、`total >= 1`）、`label` 与 `message`，不产生事件；省略 `state` 时提供计数按 `determinate` 处理，否则按 `indeterminate` 处理。宿主渲染 `role="progressbar"`，带计数的 `determinate`/`idle` 暴露 `aria-valuemin`、`aria-valuemax`、`aria-valuenow` 与 `aria-valuetext`（`completed / total`），`indeterminate` 省略数值并设置 `aria-busy="true"`；`label` 通过 `aria-labelledby` 提供可访问名称（缺省为宿主通用名称“进度”），`message` 通过 `aria-describedby` 关联并可见展示。`Progress` 不创建额外 live region，避免高频进度更新打扰读屏；减少动效时停用不确定动画与过渡并显示静态标记。`Progress` 不产生事件，不接受 `cancel`、`cancellable`、`cancelLabel`，也不能作为取消触发入口。异步状态与受控取消由 `standard-ui.async-state` 提供，计时器 API 由 `standard-ui.timers` 提供。

## 在标准页中打开子页

在业务入口读取 `(await sdk.host.getInfo()).protocols?.['standard-navigation'] === 1`，把结果作为 `canPush` 放进页面状态。需要打开详情时，可从标准组件的用户操作返回以下对象。

```ts
onPress: id => ({action: 'detail', payload: {id}, ...(state.canPush && {navigation: 'push'})})
```

业务处理函数返回新的页面状态后，宿主才记录上一级。顶部返回、系统返回和侧滑返回会恢复之前的页面状态及列表位置，回到根页面再次返回才退出。视图的 `update` 要能根据收到的完整状态重绘。普通动作仍在当前页更新，返回空值或动作失败不会新建层级。未声明导航协议的旧宿主可沿用页面内的返回按钮。

每个标准页最多保留 8 层历史，每层的状态和页面记忆（展开项、选中项、滚动位置）合计不超过 128 KiB；只有未设置 `draftOwner: 'plugin'` 的旧版插件输入草稿进入页面记忆。歌曲列表等大数据使用目录引用即可。
