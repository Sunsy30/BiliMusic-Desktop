# 插件开发者指南

[返回设计目录](README.md) · [SDK 接口契约](SDK.md) · [包格式与分发](PACKAGE.md)

本指南适用于 BiliMusic 0.5.0 起的可执行插件。使用本机开发宿主和测试目录验证安装与运行。另见[插件开发者模式（实机调试）](#插件开发者模式)。

## 选择插件形态

| 要做的功能               | 作者提供的内容                                                                     |
| ------------------------ | ---------------------------------------------------------------------------------- |
| 成套主题                 | 配色、字体、图标和背景声明，以及包内资源。仅含主题贡献的包可以使用 `entry: null`。 |
| 查看器、编辑器或计算工具 | 清单入口、JS 处理程序和自定义页面。自己的算法、组件和界面依赖随包提供。            |
| 内容来源或定期查询       | 插件定义刷新规则、上游响应解析、缓存和页面。宿主提供任务、网络、账号和入库操作。   |
| 文件或音频处理           | 插件调用经用户授权的选取、导出、解码和短时采样能力，自己处理数据、展示或保存结果。 |

作者通过公开的 `@bilimusic/plugin-sdk` 与宿主交互。Vite 适配器和官方 CLI 均支持 TypeScript、TSX、JSX 和 npm 依赖。代码入口和页面入口分别编译，包内清单引用生成的 JavaScript，页面使用 `@bilimusic/plugin-sdk/view` 的视图消息连接本插件的逻辑进程。 [SDK 接口契约](SDK.md)

`manifest.platforms` 由作者填写。可用平台标识是 `macos`、`windows`、`linux`、`ios`、`android`、`car` 和 `harmony`。只做桌面工具时可以仅列桌面平台。支持手机、平板或车机的插件沿用同一个包格式和 SDK，并按实际使用的原生能力声明必需或可选权限。可选能力的可用性和授权状态通过 `host.getInfo()` 查询。

共用能力在各端采用相同的接口名、参数、返回值及错误码，文件选择、系统权限、容器、布局和导航的差异由宿主实现。平台专有能力可按平台列入清单，其可用状态由宿主报告。插件含自定义页面并依赖新版引擎时，可以按需填写 `minWebView`。 [页面兼容性](PACKAGE.md#页面兼容性)

## 插件入口位置

先决定用户会在哪里找这个功能。经常打开的独立页面可以放在发现页，并在插件详情保留入口。处理单首歌曲或整个歌单的工具适合放在对应的「更多」菜单。只需调整选项时，直接声明配置字段即可。

### 可选位置

下表中的字段均位于 `manifest.json` 的 `contributes` 下。一个命令的 `placements` 可以包含多个位置。每个发现页插槽用单数 `placement` 指定一个位置，通过 `command` 引用同包命令。

| 用户在哪里操作 | 清单写法 | 显示条件与行为 |
| --- | --- | --- |
| 发现页（搜索首页）卡片 | `slots[].placement: "explore.cards"`，`template: "card"` | 普通版和车机／TV 均支持。点击执行卡片的 `action`，未提供时使用声明的 `command`。两者都没有时卡片不可点击。 |
| 发现页榜单 | `slots[].placement: "explore.rankings"`，`template: "rankedList"` | 榜单标签取 `tabLabel`，省略时取 `title`。通过 `sdk.views.publishSlot` 发布榜单内容，需要 `views.contribute` 权限。 |
| 设置 → 插件 → 插件详情 | `commands[].placements` 含 `plugin.tools` | 在已安装并启用的插件详情中显示命令按钮。 |
| 歌曲「更多」 | `commands[].placements` 含 `track.context` | 普通版和车机／TV 的歌曲菜单支持，操作对象为所选歌曲。 |
| 歌单「更多」 | `commands[].placements` 含 `playlist.context` | 普通版歌单条目菜单提供歌单及其歌曲。车机／TV 的独立歌单菜单未接入。 |
| 播放页工具栏 | `commands[].placements` 含 `player.toolbar` | 桌面端有当前曲目且播放布局渲染扩展命令槽时可见。手机、平板和车机／TV 请另提供可点击入口。 |
| 插件命令面板 | `commands[].placements` 含 `commandPalette` | 用 Ctrl+Shift+P 或 macOS 的 ⌘+Shift+P 打开。单个命令还可声明 `shortcut`，触屏设备建议同时提供可点击入口。 |

### 插件设置与专用入口

- **设置 → 插件设置 → 已启用的插件** 和 **插件详情** 共用同一份配置。宿主根据 API v2 的 `configuration.settingsVersion` 和非空的 `configuration.fields` 自动生成表单，不能在「插件设置」里挂任意页面或命令。自定义编辑页可用 `plugin.tools` 打开。字段类型见 [SDK 设置接口](SDK.md#3-生命周期界面和开发工具)。
- 安全区编辑器由 `deviceLayout.safeArea` 在支持的设备上提供。独立壁纸使用 `wallpapers`，由宿主在「插件设置 → 通用」提供壁纸选项。主题、图标和播放搭配使用各自的外观或搭配选择器，无需为选择器注册命令。

### 示例：从发现页和插件详情打开同一页面

以下片段放在 `contributes` 内。卡片和详情按钮共用 `open` 命令，用户在任一位置点击都进入同一页面。

```json
{
  "commands": [
    {"id": "open", "title": "打开推荐", "placements": ["plugin.tools"]}
  ],
  "slots": [
    {"id": "recommend", "title": "每日推荐", "placement": "explore.cards", "template": "card", "command": "open"}
  ]
}
```

在业务入口用 `sdk.commands.bind('open', async () => { await sdk.views.open('home') })` 绑定命令。还需按[页面与内容入口](#页面与内容入口)声明 `home` 和对应的 `views.open` 权限。单独声明 `views` 不会自动生成按钮，`presentation` 只决定页面打开后的呈现方式。完整清单可参考[每日推荐](../../plugins/desktop/bilimusic.daily/manifest.json)。

## 页面与内容入口

查找卡片、菜单、命令和设置的显示位置，请看[插件入口位置](#插件入口位置)。

下列入口面向 0.6.0 开发版，使用宿主 API v2、SDK 和 CLI 1.2.0、标准页 UI 包 1.0.0。开发时可用本地构建的 tarball。发布前保留旧版本，市场按客户端版本、平台和 WebView 能力选择兼容包。应用和工具包分别发布。

| 需求           | 清单和入口                                                                                                                                                                                                                               | 运行方式                                                                                                                                                           |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 展示目录和歌曲 | 在 `contributes.providers` 注册 `{"id":"songs","title":"歌曲","contract":"bilimusic.content.browse","version":1}`，声明 `extensions.provide` 的 `scope.contracts` 包含该契约，并声明 `views.open` 的 `scope.renderers` 为 `["standard"]` | 在命令中调用 `sdk.views.open('songs')`。宿主提供列表，可省去页面文件。                                                                                             |
| 标准页         | 在 `contributes.views` 注册下文的 home，声明 `views.open` 的 `scope.renderers` 为 `["standard"]`                                                                                                                                         | 业务入口调用 `sdk.views.open('home', {title: '刷新'})`。标准页用宿主控件，业务入口通过 `sdk.views.handle('home', {refresh: () => ({title: '已刷新'})})` 回传数据。 |
| 自定义网页     | 视图使用 `entry: "views/home.html"`，页面引入 `@bilimusic/plugin-sdk/view`                                                                                                                                                               | 自行处理 DOM，页面从 `view.getContext()` 读取状态。仅用旧网页时可保留原清单。                                                                                      |
| 混合入口       | 同时声明上述两种视图，ID 不同，`scope.renderers` 填 `["standard","webview"]`                                                                                                                                                             | 标准页的 `fallback` 指向同包的自定义页 ID。用 `minWebView` 描述网页的引擎要求。                                                                                    |

标准页清单片段与[官网的六个示例](https://bilimusic.cn/plugins#examples)一起由独立工程测试。

```json
{"id": "home", "title": "首页", "presentation": "page", "renderer": "standard", "registration": "home", "uiEntry": "code/ui.js", "components": ["Button"]}
```

标准页优先选 Preact，`create-bmplugin` 默认的 `standard-preact` 模板即生成标准页；Svelte、React、Vue 模板使用各自的自定义页（WebView），可直接在浏览器预览。标准页只访问受限元素树。需要完整浏览器 API 时选择自定义页。标准页仅把 `preact` 核心交给宿主加载；`preact/hooks`、`preact/jsx-runtime` 与 `preact/jsx-dev-runtime` 由工具链固定 11.3.0 提供并打入 UI 入口，其他依赖跟随 UI 入口打包。作者项目可以不声明 Preact。若在 `package.json` 中声明，每处都须精确写为 `"preact": "11.3.0"`，已安装副本须为 11.3.0，其他 `preact/*` 子路径会在构建期拒绝；详见[标准页运行时版本与导入限制](STANDARD_RUNTIME.md#标准页运行时版本与导入限制)。当前上下文可用 `useState`、`useLayoutEffect` 与 `useEffect`；使用 `useEffect`、消息外异步状态或受控取消前须确认 `standard-ui.async-state`，否则保留同步状态与 `useLayoutEffect` 降级路径；`useEffect` 由受控 frame tick 驱动（每 tick 最多 8 轮 `process()`，layout/commit 同步 `setState` 循环仅受 60 秒强制超时、取消与停止约束），frame tick 与 render 共用每页 60 次/秒、每插件 120 次/秒配额，被配额跳过的 effect 不补跑，持续 JS 驱动更新约 30Hz，详见[标准页运行时](STANDARD_RUNTIME.md#hooks异步状态计时器与功能标识)；使用过 `useEffect` 或消息外异步提交的页面挂起时卸载并重置 hook 本地状态，恢复为全新挂载，重要草稿应存入页面状态或逻辑入口；宿主 `features` 包含 `standard-ui.timers` 时可用标准页计时器 `setTimeout`/`clearTimeout`（单次、最长 15 秒、每页 16 个/每插件 32 个活动上限、页面挂起/关闭自动撤销，不提供 `setInterval`，详见[标准页计时器](STANDARD_RUNTIME.md#标准页计时器)）；页面可用 `__bilimusicStandardRuntime.request` 发起受清单权限与 SDK 参数校验约束的公共宿主能力请求，但该入口没有用户手势上下文，交互、写入与业务编排仍应放在业务入口并通过 SDK 授权调用后回传页面状态，边界见[标准页宿主能力调用](STANDARD_RUNTIME.md#标准页宿主能力调用)。运行前按 `host.getInfo()` 的 `protocols`、`components` 与 `features` 检查可用能力，当前交付 `standard-ui.layout`、`standard-ui.display`、`standard-ui.icons`、`standard-ui.input`、`standard-ui.overlay`、`standard-ui.controls`、`standard-ui.menu`、`standard-ui.timers` 和 `standard-ui.async-state`。`minAppVersion` 是最低声明版本，不代表所有 0.6.0 客户端都支持 `standard-ui: 2` 的全部组件和 feature，缺少所需项时应提供降级页面或自定义页；不要为未使用的功能预先提高 `minAppVersion`。标准页入口导入 `useEffect` 时必须声明 `minAppVersion` 不低于 `0.6.6`（否则构建以 `standard_preact_min_app` 拒绝），工具链据此采用支持异步状态的运行时打包；不含 `useEffect` 的同步入口继续按旧宿主可加载的同步路径打包并可保留较低声明，运行时仍按 `host.getInfo().features` 检查动态使用的异步能力。`Input` 使用插件权威的 `value` 与 `resetKey`；需要接管输入状态时设置 `draftOwner: 'plugin'`，宿主不再跨页面保存输入草稿，需要保留输入内容时将其放入页面状态回传；缺省 `draftOwner: 'host'` 仅兼容旧版只处理提交的插件。标准页对话框使用 `Dialog` 与 `DialogFooter`：二者须同时列入视图声明的 `components` 白名单并在运行前确认 `standard-ui.overlay`；对话框由节点存在控制开关，`dismiss`/`dismissible` 只控制插件侧取消，宿主始终另提供不受 `dismissible` 影响的“退出页面”控件；呈现、滚动、大屏降级与焦点顺序见[对话框组件行为](STANDARD_RUNTIME.md#对话框组件行为)。`Button` 与 `IconButton` 支持 `variant`/`tone`、`size`、`full`、`busy`（宿主阻止本地重复点击，并显示插件与宿主在途动作忙碌状态）；确认 `standard-ui.async-state` 后还支持 `cancellable`/`cancelLabel`/`cancel` 与 `sourceEntryId`，动作锁期间其他离散控件以 `aria-disabled` 和禁用视觉阻断激活但不设置原生 `disabled`，`Input` 保留本地编辑并在终态合并派发一次，取消锚点唯一有效时在触发按钮旁提供独立取消入口，取消是合作式 abort、不回滚已完成逻辑的副作用；`IconButton` 的 `label` 必填并作为 `aria-label`。`Pressable` 提供整行 button 语义与桌面 `doublePress`，不能嵌套交互控件；`Menu` 复用共享 ActionMenu，支持标题、描述、触发器图标、项描述、危险项与勾选状态。`Status` 扩展支持 `busy` 与 `role`（`error` 默认 `alert`，其他状态默认 `status`），`Progress` 以 `state` 与成对 `completed`/`total` 渲染进度条；二者不新增粗粒度 feature token，须确认 `protocols['standard-ui']` 支持 2、宿主 `components` 包含对应组件并在清单白名单声明。`cancel` 只用于本地状态或异步状态更新，不触发业务动作派发；`Progress` 不接受取消字段。新增能力前按 `features` 中的 `standard-ui.controls`、`standard-ui.menu`、`standard-ui.timers`、`standard-ui.async-state` 进行检查。业务入口单独打包，负责通过 SDK 发起需要用户手势、交互或业务编排的授权调用；标准页仅使用公开宿主能力的窄入口。宿主以独立公平队列调度标准页任务，页面退出、挂起或关闭时合作式取消在途请求并丢弃迟到响应，到期计时器作为普通页面任务等待容量，异步状态提交经 `Dirty` 与 `render` 配额写回，使用异步状态或 `useEffect` 的页面挂起时卸载并重置 hook 本地状态；不承诺对同步 JavaScript 的单页硬隔离。

目录中的每次出现都有稳定的 `sourceEntryId`。顺序、过滤条件或成员变化时更新 `listRevision`。整列播放前检查 `player.queue-entries` 和 `player.control`，按实际播放来源声明搜索或解析权限。权限不足时仍可浏览。发现页入口和命令均可使用 `{"kind":"plugin","id":"chart"}`，对应的 `icons/list.json` 可以写成 `{"format":"vector-v1","icons":{"bars":["M4 20V12H7V20Z","M10 20V4H13V20Z","M16 20V8H19V20Z"]}}`。资源解析限定在所属插件及安装版本中。详见[协议与上限](PROTOCOLS.md)和[列表播放](SDK.md)。

## 视觉作者工具

效果、小组件、布局和预设的作者可使用 `@bilimusic/plugin-sdk/visual`、`@bilimusic/plugin-sdk/authoring`、Vite 模板以及 `bilimusic-plugin curve` / `atlas` / `budget` / `preview`。这些工具复用宿主契约与编译采样实现，不改变现有清单格式和校验器。完整说明与示例见[视觉作者工具](AUTHORING.md)。

## 选择开发工具

BiliMusic 官方推荐常规和复杂插件优先使用 Vite 适配器 `@bilimusic/vite-bmplugin`，尤其是 TypeScript 项目和带自定义页面的插件；脚手架 `create-bmplugin` 与适配器同步发布。纯声明主题、图标包和轻量脚本可用官方零配置 CLI `bilimusic-plugin`。

### 用 Vite 预览和构建

`@bilimusic/vite-bmplugin` 与 `create-bmplugin` 已发布到 npm，直接使用最新版本即可。工具链要求 Node.js 22.18 或更高、pnpm 12.26.0；`create-bmplugin` 生成的项目已经按验证过的版本固定依赖。

在已有的 Vite 插件项目中添加适配器（`vite` 按项目自己的版本安装；使用标准页模板时建议同时安装 `preact@11.3.0` 与 `@bilimusic/plugin-ui`）：

```sh
pnpm add -D @bilimusic/vite-bmplugin@latest
# 或
npm install --save-dev @bilimusic/vite-bmplugin@latest
```

标准页允许不声明也不安装 Preact。若声明或安装，版本须精确为 `11.3.0`。构建校验按 `standard_preact_declaration` / `standard_preact_installed` / `standard_preact_subpath` 报告错误；自定义页、纯逻辑项目与纯声明主题/图标包不受这项标准页校验影响。

适配器按约定自动发现 `src/views`、`src/commands`、`src/themes`、`src/icons`、`src/activation.ts` 与 `src/configuration.ts`，并把结果与 `bmplugin.config.ts` 的显式声明合并。配置字段、默认值与合并优先级见 [vite-bmplugin README](https://github.com/Sunsy30/bilimusic-plugin/blob/main/packages/vite-bmplugin/README.md)。

运行 `pnpm run dev` 预览：自定义页在浏览器打开 Vite 地址下的 `/src/views/home/`（或视图对应的路径）；标准页由宿主渲染，Vite dev server 单独打开看不到页面，需要先构建 `.bmplugin` 后在 BiliMusic 中打开。Vite 生产构建默认输出到 `dist/plugin/production/<id>-<version>.bmplugin`。从本机临时签名目录安装包，在实际宿主验证授权、页面和原生能力。 [本机目录回归](#本机目录回归)

个人插件「音乐榜」是最早使用 Vite 适配器的实装例子，可作为完整插件参考：[音乐榜源码](https://github.com/licpp/music-charts) · [实装记录](https://github.com/Sunsy30/bilimusic-plugin/pull/44)

### 用 create-bmplugin 创建新项目

在独立目录执行：

```sh
pnpm create bmplugin@latest my-plugin
# 或
npx create-bmplugin@latest my-plugin
```

默认模板 `standard-preact` 生成标准页项目；自定义页模板有 `svelte`、`react`、`vue`、`vanilla-ts` 与 `view-only`，workspace 使用 `--template monorepo`。常用参数：`--id author.my-plugin`、`--platforms windows,macos,linux`、`--minimal`（只保留骨架）、`--no-install`、`--no-git`、`--package-manager <pnpm|npm|yarn|bun>`；`monorepo` 模板要求 pnpm。除 `view-only` 与 `--minimal` 外，生成项目都带有可构建的命令、主题、图标主题、激活事件与设置示例。

脚手架结束时会按模板提示下一步、查看 demo 的顺序与常用命令。单插件项目通常为：

```sh
cd my-plugin
pnpm install
pnpm run dev        # 自定义页：打开 Vite 打印地址下的 /src/views/home/
pnpm run test
pnpm run typecheck
pnpm run build      # 生成 dist/plugin/production/<id>-<version>.bmplugin
```

标准页（默认 `standard-preact`）由宿主渲染，改为先 `pnpm run build` 安装 `.bmplugin` 查看；`view-only` 与 `--minimal` 保持最小骨架。标准页模板的清单 `components` 白名单只包含模板页面实际使用的组件；添加 `Dialog` 或 `DialogFooter` 时须一并写入白名单并先检查 `standard-ui.overlay`，行为见[对话框组件行为](STANDARD_RUNTIME.md#对话框组件行为)。使用扩展 `Status` 属性或 `Progress` 时同样须写入 `components` 白名单并确认宿主支持 `standard-ui: 2`，行为见[状态与进度组件行为](STANDARD_RUNTIME.md#状态与进度组件行为)。在生成的 `bmplugin.config.ts` 中填写稳定 ID、用途、支持平台与所需权限，并在 `package.json` 补上 `repository`、`bugs`、`homepage` 等发布所需信息。模板与参数详情见 [create-bmplugin README](https://github.com/Sunsy30/bilimusic-plugin/blob/main/packages/create-bmplugin/README.md)。 [清单格式](PACKAGE.md#包格式) · [权限与平台](PERMISSIONS.md)

需要未发布的工具链版本或参与工具链开发时，从 [Sunsy30/bilimusic-plugin](https://github.com/Sunsy30/bilimusic-plugin) 源码构建：先 `pnpm install --frozen-lockfile`，再分别执行 `pnpm --filter @bilimusic/vite-bmplugin build` 与 `pnpm --filter create-bmplugin build`；本地 CLI 位于 `packages/create-bmplugin/dist/cli.js`。仓库内运行 `pnpm test`、`pnpm typecheck` 与 `pnpm lint` 做本地验证。

### 用官方 CLI 开发和调试

```sh
npm install @bilimusic/plugin-sdk @bilimusic/plugin-tools
npx bilimusic-plugin init my-plugin --id author.my-plugin --min-app-version 0.5.0
npx bilimusic-plugin validate my-plugin
npx bilimusic-plugin build my-plugin
```

构建成功后，用 `npx bilimusic-plugin dev my-plugin` 启动开发目录。

1. 使用 Node.js 22 或更新版本，在 BiliMusic 源码目录之外运行示例中的 `init` 命令。将 `author.my-plugin` 改为自己的稳定 ID，填写用途、主要入口和支持平台，逐项标记必需与可选权限。只随某个平台生效的权限在清单中标明平台。 [清单格式](PACKAGE.md#包格式) · [权限与平台](PERMISSIONS.md)
2. 运行 `bilimusic-plugin dev my-plugin`，在已安装依赖的宿主源码根目录复制 CLI 打印的 macOS/Linux 或 PowerShell 启动命令。回环地址、临时公钥和独立应用标识由工具生成。运行中的宿主显示插件使用的权限，可查看该插件自己的日志。保存代码或页面资源后，本地重载产生新实例，便于检查关闭前实例和恢复草稿。
3. 用 `bilimusic-plugin validate` 校验命令、菜单和页面引用、SDK 版本及权限申请。先在 `bilimusic-plugin test` 的模拟环境跑纯逻辑和边界，再在实际桌面宿主里走授权、页面和原生能力。
4. 用 `bilimusic-plugin build` 生成 `.bmplugin` 和内容摘要。从本机临时签名目录安装，重新验证表现，核对关闭开发模式之后仍可通过正常安装路径运行。

## 如何选择调试环境

| 目标 | 入口 | 数据和权限 |
| --- | --- | --- |
| 检查纯逻辑与模拟响应 | `bilimusic-plugin test` | 使用模拟数据，无需启动应用 |
| 快速体验自己的插件，排查设备上的登录、网络、页面和原生行为 | [实机开发者模式](#插件开发者模式) | 用户主动开启，使用当前账号。一次调试一个开发包，电脑连接须另行确认 |
| 验证多个包的依赖、目录过期和撤销，准备可重复的自动化回归 | [plugin-testbed 隔离宿主](https://github.com/licpp/BiliMusic-Desktop/issues/311) | 当前面向 Windows 调试构建，使用独立测试目录。自动化驱动及完整场景仍在建设中 |

> Windows 上构建可见界面的 testbed 宿主时，默认内嵌前端：先运行 `pnpm run build`，再运行 `cargo build --locked --manifest-path src-tauri/Cargo.toml --features plugin-testbed-embedded`。调试前端时可改用 `--features plugin-testbed` 走 `devUrl`，但需要保持 `pnpm run dev` 运行。`--prepare` 在创建窗口前会检查前端来源，不可用时直接失败并提示修复方式。

实机上发现的问题，可将最小输入和预期结果整理成隔离回归用例。不要把真实账号凭据和设备数据复制到测试目录。iOS 上用已安装且支持开发者模式的客户端即可试包，省去为另一份测试客户端重新签名和安装的步骤。

### 共享实现和扩展边界

- 两个入口共用 `verify_local_package`、`local_catalog`、权限校验、安装暂存与提交、插件运行时。包结构、清单、权限、兼容性及资源限制有变化时，修改共享实现，并在两个入口用同一个包回归。
- 宿主创建注册表时确定 `LocalSource`。实机为本地包分配独立身份，依赖需已就绪。签名市场目录单独读取，开发包不会写回市场目录。隔离宿主保留原 ID，在内存中组合多版本和依赖，复用安装计划。空目录、缺包或校验失败时不回退到正式市场。
- 命令与传输按场景分开。实机 CLI 负责用户配对后的单插件调试。测试驱动负责隔离启动和可重复的场景编排。测试身份、目录模拟和会话重置只属于隔离环境。`plugin-testbed` 仍受编译和运行时双重限制，正式构建不能启用该 feature。

## 插件开发者模式

需要包含此功能的原生客户端和配套 CLI。在仓库根目录运行 `pnpm run build:plugin-tools` 后，可用 `node packages/plugin-tools/dist/cli.mjs` 代替下文的 `bilimusic-plugin`。实机调试使用设备上的真实账号和权限，适合复现系统、网络和原生能力相关的问题。纯逻辑测试、模拟数据和可重复的回归继续使用测试环境。

### 在设备上试用自己的插件

1. 打开「设置 → 应用更新」，连续点击 **「当前版本」文字 7 次**。前 6 次没有提示。相邻两次间隔不超过 2 秒，键盘或遥控器可聚焦后逐次按确认键。
2. 阅读风险提示并确认，进入「设置 → 插件设置 → 开发」。如果只想试用，保持「电脑调试」关闭。
3. 点「导入插件包」，选择由 `bilimusic-plugin build` 构建的可执行插件 `.bmplugin`，核对来源和申请的权限后安装，从插件声明的[入口](#插件入口位置)打开。可以反复导入同一版本，无需上架或递增版本号。

本机同时保留一个开发插件。有同 ID 的市场版时，开发包临时替代它，单独存储数据和申请权限，需要时重新登录。同 ID 重新导入沿用开发包数据。改为其他 ID 或关闭开发者模式会移除原开发包和它的私有数据，恢复原市场版。**通过插件对真实账号进行的修改不会撤销。** 包格式、权限、依赖、平台和宿主版本要求仍然有效。依赖账号服务的插件需要设备上已有可用的服务目录。

### 连接电脑

1. 选择[USB 数据线](#通过-usb-数据线连接)或可信局域网。使用局域网时，电脑和设备接入同一网络，运行 `bilimusic-plugin dev ./my-plugin --device` 并保留此终端，CLI 会构建项目并监听改动。只想排查已导入的插件时，改用 `bilimusic-plugin device pair`。也可以用 `device pair --plugin author.name` 指定要推送的插件。
2. 在「开发」下主动开启 **「电脑调试」**，粘贴终端显示的完整配对码，两分钟内有效。局域网模式下，多网卡时可在命令末尾指定 `--host 192.168.1.2`，换成电脑的局域网 IPv4 地址。连接同一台电脑上的客户端可用 `--host 127.0.0.1`。
3. 在设备上核对电脑名和插件 ID，再允许本次连接。首次推包和新增权限需要确认。保存文件会重新构建并替换本地插件，重新打开插件入口检查效果。

**调试数据可能包含隐私。** 获准的电脑可以控制目标插件、查看异常和堆栈、SDK 调用参数和结果、网络状态、控制台输出及本地插件存储。常见登录凭据会遮盖，返回内容仍可能包含个人资料。事件只在会话内有限缓存，过大时会截断或丢弃。终端、Agent 和重定向文件可能保存输出，分享前请检查内容。不要分享配对码。

### 通过 USB 数据线连接

用支持数据传输的线连接设备并解锁。电脑与设备无需在同一网络，调试通道不依赖 Wi-Fi。插件本身访问在线服务仍需联网。

| 设备 | 准备工作 | 启动源码监听 |
| --- | --- | --- |
| Android 手机、平板、车机或 TV | 安装 Android SDK Platform Tools，在系统开发者选项开启 USB 调试并授权电脑 | `bilimusic-plugin dev ./my-plugin --device --usb android` |
| iPhone、iPad | 设备选择信任此电脑，确保 `idevice_id` 和 `iproxy` 可用。macOS 可运行 `brew install libimobiledevice libusbmuxd` | `bilimusic-plugin dev ./my-plugin --device --usb ios` |
| 鸿蒙 | 安装 DevEco Studio 或 HDC，启用 USB 调试并完成授权 | `bilimusic-plugin dev ./my-plugin --device --usb harmony` |

只联调已导入的插件时，使用 `bilimusic-plugin device pair --usb ios`，按设备替换最后一个参数。连接多台设备时，加 `--serial ID` 指定 USB 设备，分别用 `adb devices -l`、`idevice_id -l`、`hdc list targets -v` 查找。安卓模拟器需显式指定，例如 `--serial emulator-5554`。

在应用中打开「电脑调试」，输入以 `usb:` 开头的完整配对码并确认。后续命令和局域网模式相同。USB 模式不能与 `--host`、`--port` 混用，失败时不会自动切换到局域网。拔线后重新启动配对命令，使用新码连接。

### 命令行与 Agent

在另一个终端操作，以下命令均支持 `--json`。用 `inspect` 查看清单和授权，将示例的命令 ID 换成插件实际声明的 ID。多台设备可分别启动配对进程，配对及后续命令使用同一个 `--session NAME` 指向对应进程。

```sh
bilimusic-plugin device list --json
bilimusic-plugin device status --json
bilimusic-plugin device inspect --json
bilimusic-plugin device install ./my-plugin.bmplugin --watch
bilimusic-plugin device open --entry example.open
bilimusic-plugin device action --id example.refresh
bilimusic-plugin device wait --event page-presented --timeout 10s --json
bilimusic-plugin device logs --follow --json
bilimusic-plugin device trace --operation OPERATION_ID --json
bilimusic-plugin device network --json
bilimusic-plugin device network inspect 12 --json
bilimusic-plugin device storage list --json
bilimusic-plugin device reload
bilimusic-plugin device rollback
bilimusic-plugin device disconnect
```

- `install` 用于已打包的文件，`--watch` 持续监听它，不必和源码监听一起运行。`reload` 停止当前实例，下次调用重新加载。`rollback` 重新安装上一个本地包，无法恢复写入前的数据。
- `open` 和 `action` 仅能调用目标插件声明的命令。需要用户手势或额外授权的操作仍在设备上确认。
- `logs` 和 `wait` 支持 `--after N` 跳过已读的事件游标。用日志的 `operation` 追踪一次调用，用 `network` 输出的 `id` 查看具体记录。网络记录来自插件调用宿主的接口，不覆盖设备上的其他网络流量。
- 关闭「电脑调试」或结束配对进程会断开连接，本地插件仍可使用。切换账号、重启或连接中断后需重新配对。关闭「插件开发者模式」会同时断开连接并隐藏开发选项。

## 本机目录回归

使用 CLI 热重载时，用 `bilimusic-plugin dev` 输出的回环目录和宿主启动命令。验证构建后的包在实际宿主里的签名安装，以及更新、回退或目录失联时的行为，可使用 [平台验收矩阵](ACCEPTANCE.md) 和 [本机验证办法](LOCAL_VERIFICATION.md) 中的签名夹具。测试使用独立应用资料和临时密钥。

## 示例 · 章节编辑器

清单注册一个编辑命令和一个页面。权限申请使用 `views.open`、`chapters.read` 和 `chapters.write`。编辑器的时间输入、排序和错误提示由作者的 HTML、CSS 和 JS 实现。

插件逻辑绑定命令和页面操作。

```js
export function activate(sdk) {
  sdk.commands.bind('edit', async () => {
    await sdk.views.open('chapter-editor')
    return null
  })

  sdk.views.handle('chapter-editor', {
    load: () => sdk.chapters.readCurrent(),
    save: ({editToken, entries}) => sdk.chapters.commit({editToken, entries})
  })
}
```

页面打开后调用 `view.request('load', null)` 取得当前分 P、章节和编辑令牌。保存请求由页面发送给插件逻辑，最终通过 `chapters.commit` 交给宿主。收到版本冲突或上下文失效时，页面保留草稿并提示重新读取。宿主的编辑授权、同步及写入规则见 [章节接口](SDK.md#4-播放和音乐数据)。

在固定宿主上出两个插件版本。第一个版本手动编辑章节，第二个版本增加一种时间轴粘贴格式。通过市场测试接口更新包，观察实际输入解析变化，然后回退和卸载。插件停用后，已经保存到歌曲上的章节仍属于音乐库。

## 测试记录

- 为每个所用能力测试成功、用户取消、缺少授权和宿主上下文切换。页面同时检查浅色、深色、窄窗口和键盘操作。重载、关闭和停用要清理订阅、任务及临时资源。
- 用 SDK 模拟器复现网络返回和确定性数据。账号或设备依赖用实际宿主验证。提交截图时使用示例资料，日志中保留错误码和阶段。

## 投稿流程

递增插件版本，先构建并测试，再在源码仓库发布 GitHub Release，显式上传公开的 `.bmplugin` 资产。使用已登录的 GitHub CLI，按所用构建工具发起收录 PR。

- **Vite 项目**在 `bmplugin.config.ts` 的 `marketplace` 中填写 `category`；`name`、`description`、`keywords`、`repository`、`supportUrl` 未写时会从 `package.json` 推断，缺失时发布会报错。先执行 `pnpm run build`，并创建标签 `plugin-<id>-v<version>` 的 GitHub Release 上传 `<id>-<version>.bmplugin`，再进入插件项目目录运行 `pnpm run plugin:publish`（即 `vite-bmplugin publish`，可加 `--repo licpp/BiliMusic-Plugins`）。命令使用现成产物，不隐式构建或上传 Release；默认根据 GitHub `origin`、标签和文件名定位 Release 资产，地址不同时用 `--release-url <资产HTTPS地址>` 指定；可先用 `--dry-run` 在本地预览。
- **CLI 项目**运行 `npx @bilimusic/plugin-tools publish ./my-plugin --release-url <资产HTTPS地址>`。CLI 校验项目、运行测试、重新构建两次并比对摘要和远端包。也可通过 GitHub `origin` 自动查找同版本 Release 资产。项目根目录可放投稿用的 `plugin.json`，填写名称、描述、分类、关键词和该版本的 `changelog`。用 `--author-name`、`--repository`、`--support-url` 补充归属。
- 两种命令都支持 `--dry-run` 离线查看文件和 PR 摘要。加 `--registry-dir <本机收录仓路径>` 可预览与既有记录合并后的结果。
- 在 PR 补充源码提交号、依赖锁、实际构建和测试步骤、权限用途与已验证的平台。收录仓 CI 比对权限和归属变化，将首次上架或扩权提交交给维护者复核。通过审核的插件由维护者签入 v4，并同步官网和 Gitee。紧急撤回由维护者运行 `pnpm run plugins:revoke --id <插件ID> --version <版本>`。 [投稿仓库](https://github.com/licpp/BiliMusic-Plugins) · [签发与撤回](../PLUGINS.md#维护与发布)
