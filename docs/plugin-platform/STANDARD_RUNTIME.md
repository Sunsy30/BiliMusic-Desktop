# 标准页运行时

插件把逻辑入口与 UI 入口分别打包成单文件 ES 模块。逻辑入口仍使用 `@bilimusic/plugin-sdk`，UI 入口将 `@bilimusic/plugin-ui` 和所选框架打入同一文件。`uiEntry` 必须指向签名包内声明的 `code/*.js`。标准页由主窗口驱动，界面代码不会加载进主窗口。

```js
import {h} from 'preact'
import {Button, preactView, Stack, Text} from '@bilimusic/plugin-ui/preact'

export default preactView(({state}) => h(Stack, {gap: 'small'}, h(Text, {value: state.title}), h(Button, {label: '刷新', onPress: () => 'refresh'})))
```

组件也可从 `components` 聚合读取。命名导出带有规范名 `displayName` 和 `Symbol.for('bilimusic.host-component')` 标记，构建期收集清单时不要依赖 `Function.name`。导入模块本身不创建 DOM，首次 `element()`/`defineView()` 时才注册 Remote DOM 自定义元素。

## 标准页运行时版本与导入限制

- 宿主只提供裸 `preact` 核心（11.3.0）。工具链 `@bilimusic/plugin-tools` 从自身依赖锚点解析固定 11.3.0，并把 `preact/hooks`、`preact/jsx-runtime`、`preact/jsx-dev-runtime` 的运行时代码打入 UI 入口；这两个 JSX 子路径在 11.3.0 指向同一个实现文件。它们不会从作者项目安装的 Preact 读取。标准页产物只保留对裸 `preact` 的宿主外置导入，其他依赖继续随视图打包。
- 构建含标准 `uiEntry` 的页面时，可以不声明 Preact。若 `package.json` 的 `dependencies`、`devDependencies`、`peerDependencies` 或 `optionalDependencies` 中声明了 `preact`，每处版本都须精确写成 `"11.3.0"`。`^`、`~`、`*`、`latest`、`workspace:*`、`catalog:`、组合范围和其他版本都会以 `standard_preact_declaration` 在构建期被拒绝；声明了精确版本但未安装允许构建。
- 若从作者项目根可以解析到已安装的 `preact`，其 `package.json` 版本必须是 `11.3.0`，否则构建以 `standard_preact_installed` 拒绝并提示安装 `preact@11.3.0`。未声明且未安装、未声明但已安装精确 11.3.0 均允许。声明检查先于已安装检查，因此声明错误时优先报告 `standard_preact_declaration`。
- 标准页只允许从 `preact`（由宿主提供）以及 `preact/hooks`、`preact/jsx-runtime`、`preact/jsx-dev-runtime`（由工具链打入）导入。`preact/compat`、`preact/debug`、`preact/devtools`、`preact/test-utils`、`preact/compat/client` 等其他 `preact/*` 子路径一律在构建期以 `standard_preact_subpath` 拒绝，不会被打进产物。工具链自身无法解析固定版本的运行时或文件布局不一致时报告 `standard_preact_runtime`。
- 这些检查只应用于存在标准 `uiEntry` 的构建；纯逻辑项目、自定义 WebView 页面以及纯声明主题/图标包保持原有依赖规则。已经发布并签名的旧插件包加载行为不变。`@bilimusic/plugin-ui` 的 `peerDependencies.preact` 精确为 `"11.3.0"` 且保持可选（`peerDependenciesMeta.preact.optional: true`），未使用标准页的消费者无需安装。

其他框架通过 `defineView((root, initial) => ({update, close}))` 挂载。`element('Text', {value: '标题'})` 创建节点，更新 `element.model` 修改数据。组合组件在插件侧展开，每次调用结束后只发送最终属性和结构变化。节点与事件定义由 `pnpm run plugins:contracts` 从组件表生成。

视图声明里的 `components` 是组件白名单。省略该字段时，宿主跳过这项检查。使用未声明的组件会导致整次更新被拒绝，页面显示“页面更新失败”。

打开标准页时，`views.open` 先返回页面句柄。之后的渲染错误由宿主处理，调用方无法通过捕获 `views.open` 的异常获知漏报的组件。排查时可在宿主控制台搜索 `plugin.standard.undeclared_component`，记录包含插件 ID、版本、视图 ID 和组件名。同一页面实例对同一组件只记录一次，重新同步和手动重试不会重复打印。

## 打开页面和读取目录

标准页需要 `views.open` 的 `scope.renderers` 包含 `standard`。清单中的 `registration` 对应逻辑入口 `sdk.views.handle` 的注册名。用户点击后，UI 函数可以返回动作名，或者返回 `{action, payload}`。宿主把动作交给这个注册名下的业务处理函数，将其非空结果作为新的 UI 状态。滚动范围通知不能触发要求用户手势的调用。

只需显示歌曲目录时，声明并授权 `bilimusic.content.browse`，再通过 `sdk.views.open('songs', {directory: 'weekly', ranked: true})` 打开。这里 `songs` 是 Provider 的 ID，`weekly` 是目录键。没有同名视图时宿主直接渲染目录，整个过程无需 UI 入口。目录契约见 [SDK 文档](SDK.md#内容目录与按需解析)。

标准页可以使用 `TrackList`，把当前插件的目录键传给 `snapshot`。宿主按来源、账号、权限和修订号固定实际快照。`onRange` 收到左闭右开的范围，`onPress` 收到条目的 `sourceEntryId`。取得 `catalog.search` 后可用行尾常驻按钮或嵌入式 `VideoPicker` 选择视频。手动绑定保留来源和分 P，浏览时不会执行匹配。

展开歌曲时，`ContentEntry.subtitle` 支持普通多行文本与三列明细。每行用两个制表符分隔名称、值和备注。以 `# ` 开头的表头行开启一组，紧跟至少一行数据。例如 `"# 来源\t名次\t榜期\n周榜\t第 3 名\t2026-12-11\n# 个人热门\t名次\t\n平台甲\t第 1 名\t"`。表头和数据的备注均为空时，最多三项短值可并排显示。保留行尾制表符，清理单元格内部的制表符和换行，按完整行控制在 512 个 UTF-16 码元以内。

分组内每行备注相同时，备注统一显示在标题右侧。备注不同时，各自显示在对应名称下。可通过 `contributes.icons` 为名称前缀声明图标。图标 ID 为 `field-` 加上用连字符分隔的 Unicode 码点，使用小写十六进制且不补零。例如前缀「来源」对应 `field-6765-6e90`。多个前缀匹配时选最长的一个。图标从插件自身的矢量资源加载，不影响旧版显示文字。

## 标准页宿主能力调用

标准页运行时可使用宿主注入的稳定入口 `globalThis.__bilimusicStandardRuntime.request(method, args)` 请求宿主公共能力；该入口只暴露 `request`，调用归属、回执与取消控制保留在宿主侧。它是页面作用域的窄能力通道，不是逻辑入口 SDK：`method` 必须是不以 `$` 开头的公开 SDK 方法，`args` 为参数数组（省略视为空数组），返回宿主结果的 Promise。`$` 前缀的内部宿主方法在发送前以 `permission_denied` 拒绝；每个调用最多保留 16 个待回执请求，超出返回 `busy`。

能力调用沿用插件清单授权和 SDK 合同校验：请求从 worker 的 `$standard` 调用上下文发出，不属于普通逻辑上下文，因此宿主跳过原生 direct adapter，统一交给前端能力层执行 `validateRequest`、`permissionsForCall` 与授权检查。这是预期边界，不新增权限。该上下文只包含页面运行信息，不携带逻辑入口动作的 `userInitiated`、选择或视图上下文：依赖用户手势的方法会以 `permission_denied` 拒绝；需要交互提示、业务编排或写入的流程仍放在逻辑入口，通过页面动作或状态回传。

待回执请求按页面任务隔离；`extension_cancel`、页面关闭、导航退出、挂起或插件停止会取消当前页面任务的待回执能力、向宿主发送取消并以取消错误拒绝 Promise，迟到回执被忽略，不影响其他页面。此通道不提供异步状态或 `useEffect`；标准页计时器见下方“标准页计时器”，并按 `standard-ui.timers` 功能标识检查。

## Hooks、计时器与功能标识

当前标准页视图运行在只提供受限元素树、同步渲染和微任务队列的独立上下文中。`useState` 与 `useLayoutEffect` 当前可用；`useEffect`、异步状态和按页面调度的用户异步任务仍依赖尚未发布的 `standard-ui.async-state`，当前视图内不可用。标准页计时器在确认宿主支持 `standard-ui.timers` 后可用，见下文。不要在视图代码中调用 `useEffect` 或依赖异步状态等原型协议预留行为；需要业务编排或用户手势的异步逻辑放在业务入口，通过已授权的 SDK 能力处理，再把结果作为页面状态经 `update` 或 `state` 传回；页面作用域的公共宿主能力请求见上节。宿主内部会把标准页的打开、关闭、回执、状态和事件/动作处理作为页面任务调度，并在页面退出、挂起或关闭时合作式取消在途请求。

### 标准页计时器

- 使用前检查 `host.getInfo().features` 包含 `standard-ui.timers`；旧宿主或未提供该标识时不要调用。标准页上下文只提供 `setTimeout(callback, millis, ...args)` 与 `clearTimeout(id)` 两个单次计时器全局函数，不提供 `setInterval`。
- `callback` 不是函数时 `setTimeout` 抛出 `TypeError`；`millis` 按数值截断并限制在 0–15000 ms；`args` 原样传给回调。`clearTimeout(id)` 对未知、已触发或正在执行的计时器静默忽略，且只能清除当前页面待执行的计时器。
- 每页最多 16 个、每插件最多 32 个活动计时器。活动状态从注册成功保持到回调执行完成或被撤销，包括已到期等待调度和执行中的计时器；超出上限时 `setTimeout` 抛出 `code: 'limit_exceeded'` 且不登记部分状态；页面已关闭、挂起或不在当前调用上下文时调用计时器 API 抛出 `code: 'stale_context'`。
- 到期回调作为普通页面任务调度，不进入逻辑入口串行队列，不占用控制任务或能力回执保留槽位；普通页面任务容量已满时，到期计时器保持等待并继续计入配额，容量释放后再执行。
- 页面关闭、导航退出、挂起、后台淘汰、插件停用或卸载、账号失效时撤销该页面的计时器。后台同步父页状态不会恢复计时器，页面重新可见后需重新注册。单个任务被取消时，只撤销它注册的计时器。回调内的宿主能力请求按当前页面任务隔离和取消。
- 回调等待嵌套计时器时会让出普通页面任务槽位，仍受原任务的截止时间和计时器配额约束。
- 逻辑入口的 `setTimeout`/`clearTimeout` 仍由宿主 bootstrap 通过 SDK 操作队列提供，语义与上限不变；`useEffect`、异步状态与 `standard-ui.async-state` 依赖仍未发布。

页面不应假定未列出的能力存在。打开页面前检查 `host.getInfo()` 的 `protocols['standard-ui']`、`components` 与 `features`；当前交付的粗粒度 feature 为 `standard-ui.layout`、`standard-ui.display`、`standard-ui.icons`、`standard-ui.input`、`standard-ui.overlay`、`standard-ui.controls`、`standard-ui.menu` 与 `standard-ui.timers`：使用新 Input 属性或 `clear` 事件前须确认 `standard-ui.input`，使用 Dialog 前须确认 `standard-ui.overlay`，使用扩展 Button/IconButton 属性或新增 Pressable 前须确认 `standard-ui.controls`，使用扩展 Menu 属性前须确认 `standard-ui.menu`，使用 `setTimeout`/`clearTimeout` 前须确认 `standard-ui.timers`。使用扩展 `Status` 属性（`busy`/`role`）或 `Progress` 前不新增粗粒度 feature token，须确认 `protocols['standard-ui']` 支持 2、宿主 `components` 包含对应组件并在清单 `components` 白名单声明；`Status` 扩展与 `Progress` 随 `standard-ui: 2` 同批交付。使用 `Dialog` 或 `DialogFooter` 前须确认 `standard-ui.overlay` 且同时在清单 `components` 白名单声明所需组件。清单 `minAppVersion` 是最低声明版本，不代表所有 0.6.0 客户端都支持 `standard-ui: 2` 的全部 feature 或组件：运行前必须按 `protocols['standard-ui']`、`components` 与 `features` 检查所需能力，缺少所需项时提供降级页面或自定义页，或把所需能力对应的首个应用版本写入 `minAppVersion`；插件不应预先提高 `minAppVersion` 到尚未发布的版本号，而应保留 feature 检查与降级路径。清单 `components` 白名单只能声明实际使用、且本次宿主 `components` 中包含的组件；旧宿主保留 `standard-ui: 1` 兼容，缺少新组件或 feature 时提供降级页面或自定义页。

## 输入组件行为

`Input` 使用插件权威的 `value`。宿主在编辑与输入法组合期间维护本地草稿，以保持输入流畅：

- `value` 变化时同步到输入框并尽量保留光标与选区；相同值不移动选区，也不覆盖尚未确认的本地草稿。`resetKey` 支持 1–160 字符字符串或 0–2147483647 的整数，首次提供的值只作为基线；之后严格变化（含字符串与数字类型切换）会强制同步到当前 `value`，即使值相同也会把光标收回有效范围。
- `draftOwner` 缺省为 `"host"`，作为旧版只处理 `submit` 的插件兼容路径：宿主按 `label` 与结构路径在页面路由往返中保存并恢复未提交草稿。显式设置 `draftOwner: "plugin"` 表示插件接管输入状态，宿主不保存或恢复跨页面草稿，由插件通过页面状态与 `value`/`resetKey` 回传；编辑期间的本地草稿与输入法保护在两种模式下都生效。
- 输入法组合期间不派发 `input` 或 `submit`，也不把外部 `value`/`resetKey` 变化写入输入框；`compositionend` 后应用期间最新的外部值或重置，并在组合前后净值变化时只派发一次最终 `input`。Enter 在组合中、`isComposing` 或 keyCode 229 时不触发 `submit`。
- `maxLength` 为 0 时不设置原生 `maxlength`，仍受 4096 字符合同上限约束；正数同时映射原生属性并作为 `value.length` 上限。SDK 与宿主共享同一校验，超限批次整体拒绝并保留上一确认树，渲染层不静默截断。
- `clearable` 时，非禁用且草稿非空的输入框显示宿主清空按钮；触发后立即清空并聚焦输入框，依次派发 `input('')` 与 `clear`，只送达已注册的动作。`leadingIcon` 是 `aria-hidden` 装饰图标，不响应点击。
- `description` 由宿主生成稳定 id 并通过 `aria-describedby` 关联；`invalid` 映射 `aria-invalid="true"` 与错误样式，不插入 `role="alert"`。`labelPosition: "above"` 使用关联的 `<label>`，隐藏标签时使用 `aria-label`。
- `autofocus` 不暴露任意聚焦方法：页面可见且激活时，宿主按树遍历顺序聚焦首个可聚焦输入框；隐藏或未激活页面不抢焦点。扫描会跳过 `Dialog` 子树，且树中存在标准 `Dialog` 时不会自动聚焦背景控件。
- 页面历史只为未声明 `draftOwner: "plugin"` 的旧插件保留输入草稿。接管输入状态的插件离开再返回页面时，输入框显示插件当前 `value`；需要保留输入内容时，应把业务状态写入页面状态并通过 `value`/`resetKey` 回传。

## 控件与菜单行为

- `Button` 保留旧 `tone`/`icon`，新增 `variant`（`default`、`primary`、`secondary`、`ghost`、`danger`，显式提供时优先于旧 `tone`）、`size`（`compact`、`default`）、`full`、`busy` 与可访问名称 `accessibleLabel`。`IconButton` 必填 `label` 并映射 `aria-label` 与 `title`，支持 `tone`（`default`、`ghost`、`danger`）、`size`、`busy` 与 `disabled`；两者的图标字段使用严格 `IconReference`。`busy` 期间宿主阻止本地重复 `press` 并暴露 `aria-busy`；由宿主管理的在途异步忙碌状态留待异步状态阶段（Phase 4）接入，本批只预留合同字段。可点击控件和菜单项的触控目标不小于 44px。
- `Pressable` 是带 button 语义的整行容器：点击以及 Enter/Space 派发 `press`，桌面指针双击派发 `doublePress`，触摸与粗指针设备忽略双击；`disabled` 与 `current` 映射到可访问状态。`Pressable` 不能包含交互子组件，校验在构建期和运行期都会拒绝嵌套。
- `Menu` 复用共享 ActionMenu 的焦点、遮罩与键盘行为：桌面锚定弹出，窄屏或触控布局使用底部 sheet。支持 `title`/`description`、触发器图标与仅图标触发器，以及菜单项的 `description`、`tone: "danger"` 和 `checked` 勾选状态；项使用 `menuitem`/`menuitemcheckbox` 语义，标签与描述分别关联，危险项保留错误色和可访问描述。方向键、Home/End 跳过禁用项并循环，关闭后焦点回到触发器。
- `listen`/`unlisten` 的 `event` 接受 camelCase 组件事件名（如 `doublePress`、`selectVideo`），与组件事件声明保持一致。

## 状态与进度组件行为

- `Status` 保留必填 `state`（`loading`、`empty`、`error`、`stale`、`ready`）、`message` 与 `retry`/`refresh` 事件，新增可选 `busy` 与 `role`（`status` 或 `alert`）。未显式提供 `role` 时，`state: "error"` 使用 `role="alert"` 与 `aria-live="assertive"`，其他状态使用 `role="status"` 与 `aria-live="polite"`；消息区带 `aria-atomic="true"`。`busy` 或 `state: "loading"` 时显示装饰性 spinner、设置 `aria-busy="true"` 并禁用 `retry`/`refresh` 按钮，本地点击不会派发事件；清除 `busy` 后恢复已注册的按钮。`state: "loading"` 且未提供 `message`、`busy`、`role` 时继续渲染现有骨架占位，保持旧插件兼容；提供 `message` 时在消息区显示文案，未提供 `message` 但处于 loading 时以 `aria-label` 提供宿主通用名称“加载中”。`retry`/`refresh` 按钮位于 live region 之外，不参与状态播报。每个 `Status` 节点只保留一个持续的 live region 与消息节点：相同 `role` 与消息的重渲染或 `busy` 切换不重写文本节点，不重复播报；消息变化在同一区域更新，空消息不播报。
- `Progress` 仅接受 `state`（`idle`、`indeterminate`、`determinate`）、成对的 `completed`/`total`（`total >= 1`、`completed <= total`，均为 0–2147483647 的整数）、`label` 与 `message`，不产生事件，也不接受 `cancel`、`cancellable`、`cancelLabel`。省略 `state` 时提供计数按 `determinate` 处理，否则按 `indeterminate` 处理；`determinate` 必须提供计数，`indeterminate` 不接受计数。宿主渲染 `role="progressbar"`：`label` 通过 `aria-labelledby` 提供可访问名称，缺省使用宿主通用名称“进度”；`message` 通过 `aria-describedby` 关联并可见展示。带计数的 `determinate` 与 `idle` 输出 `aria-valuemin="0"`、`aria-valuemax`、`aria-valuenow` 与 `aria-valuetext`（`completed / total`）；`idle` 未提供计数时不输出数值；`indeterminate` 省略数值并设置 `aria-busy="true"`。填充比例按 `completed / total` 映射，`idle` 使用弱化填充，`indeterminate` 使用循环动画；减少动效时停用过渡与循环动画并显示静态标记。`Progress` 不创建额外的 polite/assertive live region，避免高频进度更新打扰读屏。`cancel` 事件在 Phase 4 控制通道前不发布，合同不包含这些字段，也不得作为普通并发 action 派发；计时器 API 由 `standard-ui.timers` 提供，异步状态与控制通道尚未发布。
- 两者共用语义主题变量与宿主排版：`Status` 的按钮保持至少 44px 触控高度，`Progress` 的标签、轨道与消息随文字缩放和明暗主题调整，不接收插件自定义样式。使用前确认 `protocols['standard-ui']` 支持 2 且宿主 `components` 包含 `Status`/`Progress`，并在清单白名单中声明实际使用的组件。

## 对话框组件行为

`Dialog` 与 `DialogFooter` 提供标准页内覆盖层。使用前检查 `host.getInfo()` 的 `features` 包含 `standard-ui.overlay`、`components` 包含对应组件，并在视图声明的 `components` 白名单中显式列出实际使用的组件；只声明 `Dialog` 而使用 `DialogFooter` 会在树校验中被拒绝。`Dialog` 的 `title` 必填，可选 `description`、`presentation`（`auto`/`dialog`/`sheet`）、`dismissible`（默认 `true`）与 `scroll`（`body`/`panel`），只派发 `dismiss` 事件，Preact 中使用 `onDismiss`；`DialogFooter` 无属性、不产生事件。每个标准页最多一个 `Dialog` 且只能作为根的直接子节点；`DialogFooter` 只能作为 `Dialog` 的直接子节点且最多一个，要求至少一个子节点，子树只允许 `Button` 与 `Stack` 并至少包含一个 `Button`；状态文案放在对话框内容区。插件不能设置 `trusted`、`zIndex`、`portal`、独立 sheet、样式或任意 ARIA 属性，标准对话框永不标记为宿主信任层。

- 开关由树中的 `Dialog` 节点存在控制：宿主不自行删除节点，`dismiss` 与 `dismissible` 只表示插件是否允许取消当前操作，不代表退出页面。允许取消时，关闭按钮、遮罩点击、Esc/系统返回和移动端下滑/把手统一请求 `dismiss`，请求在途时合并重复请求；插件动作返回新树移除节点后才关闭。`dismissible: false` 时隐藏关闭按钮与把手，拦截上述取消路径且不派发 `dismiss`。
- 宿主始终提供独立的“退出页面”控件，不依赖插件再次发送消息或 `dismiss` 回执，也不被 `dismissible: false` 禁用：触发后立即关闭并退出页面，解除背景锁定、恢复焦点与背景交互，并锁定已退出的页面和对话框状态，迟到或重复的插件回调、节点更新不得重新打开对话框或保留节点。普通版、大屏与车机版遵循同一约束。
- 对话框打开期间背景保持锁定、不穿透。`presentation: 'auto'` 在桌面呈现对话框、紧凑布局呈现 sheet；`'dialog'` 强制对话框；`'sheet'` 在移动端为 sheet，在车机/大屏确定性降级为对话框。紧凑 sheet 以顶部把手提供下滑取消，不显示右上角关闭按钮；“退出页面”按钮位于标题操作区，在窄屏保留可点击高度与不换行文案。
- `scroll: 'body'` 固定标题与页脚、仅内容区滚动；`'panel'` 让整个面板滚动。标题与可选 `description` 分别关联 `aria-labelledby`/`aria-describedby`。
- 初始焦点依次为对话框内首个可见且可聚焦的 `Input.autofocus`、首个启用的内容或页脚交互控件、关闭按钮、面板容器；关闭后恢复触发器，页面隐藏或卸载时不恢复。页面级 `Input.autofocus` 跳过 `Dialog` 子树，树中存在标准 `Dialog` 时不会自动聚焦背景控件。

## 传输与回收

- 同一运行时的两个 QuickJS Context 共用 48 MiB 堆和执行时间限制。逻辑入口没有 DOM。只有 UI 包引入 Remote DOM polyfill，标准页不获得逻辑入口 SDK 传输函数，只通过上节窄宿主能力入口请求公开宿主能力。两个上下文共用一条单调递增的宿主调用 ID 序列，宿主继续按连接校验递增并拒绝重复帧；逻辑入口命令返回前仍等待本次调用发起的宿主调用与计时器全部收尾，取消或超时同样释放配额。
- 每个页面独立维护序号、基准修订和回调表。`open` 提交首棵树，`state` 推送业务数据，`event` 分发已校验的动作。每个分块携带 `batch`、`full`、`last`，最多 64 KiB。收到 `ack` 后再发下一块。单页最多 4,096 个节点，深度最多 32。
- 宿主在私有副本上验证结构、权限和动作归属，只有最后一块通过才提交给 `RemoteReceiver`。`resync` 使用宿主最后确认的序号重建，连续两次失败后允许手动重试。`close` 直接使订阅、动作和迟到的响应失效。
- 打开中的页面在工厂完成前占用页面名额并拒绝同页并发打开；失败、取消或关闭会释放名额，关闭后迟到的处理函数不会重新注册页面。
- 同一插件的标准页任务与普通插件调用共用 worker，但页面任务进入独立公平队列，不占用普通调用的 FIFO 顺序。每页预留 6 个普通任务与 2 个控制任务槽（合计 8），插件范围预留 24 个普通任务与 8 个控制任务槽（合计 32）；队列按页面轮转，控制任务按突发上限让普通任务取得进展。普通队列满时返回 `busy`，控制任务和在途主机能力回执仍有独立空间，释放或丢弃等待任务后配额恢复。
- 页面任务携带宿主生成的页面、请求和操作标识，并使用宿主侧取消令牌与单次终态：`extension_cancel`、页面关闭、导航退出、挂起、插件停止和账号切换会取消对应页面或请求的在途任务。取消先通知 worker 合作式收尾，页面迟到的 Return、状态更新或能力回执会被丢弃，不会回滚版本、重新打开对话框或写回页面；合作式取消完成后 worker 保持可用。同步阻塞 JavaScript 不承诺单页硬隔离，需要强制中断时仍沿用现有 worker 结束与重启语义。
- 页面挂起、退出或返回时，已排队但尚未发送的旧消息在发出前失效；返回在途 push 只取消该 dispatch 请求，迟到结果仍被丢弃。若返回或挂起时有未确认的页面批次，宿主在独立的树上重同步并恢复目标状态，全部确认后一次性显示，避免短暂展示已取消的子页。能力请求完成、失败或取消后会清理对应调用的空桶，不影响同一调用的其他待回执请求。
- `node --test tests/standard-tree.test.mjs` 回放单行更新、倒序、丢批、重试和回收。`pnpm run test:rust plugin_runtime::worker` 通过 esbuild 打包实际 Preact 入口，再交给 QuickJS 执行。
