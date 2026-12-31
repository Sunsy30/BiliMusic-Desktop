# BiliMusic Plugin Tools

1.12.0 使用 SDK 1.14.0，对齐 TS/Rust 清单与视觉节点 ID 校验规则，完善 R57 布局片段展开、交互冲突检测与 Vite 跨文件模块热更构建检查。

1.11.0 使用 SDK 1.13.0，支持通过局域网或 USB 连接客户端进行实机调试。运行 `bilimusic-plugin device --help` 查看配对、安装与诊断命令。构建标准页时会检查异步状态所需的最低客户端版本。

1.10.0 使用 SDK 1.12.0。组件目录、构建和校验支持 `button[tab]` 与 `button[toolbar]`，使用这些变体需要客户端 0.6.5 或更高版本。

1.9.0 使用 SDK 1.11.0，支持[主题部件与受控样式](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/THEME_PARTS.md)的编译与校验。`validate` 和 `build` 会检查新部件需要的最低客户端版本。

1.8.0 使用 SDK 1.10.0 同步 R40 派生布局校验：`validate`、`build`、`budget` 与 Vite 作者插件接受并校验基于公开内置基底的局部派生布局（含以 `hidden: true` 真正隐藏且保留声明的 `hide` 调整），报告展开后的节点预算。

1.6.0 构建标准页时只外置宿主提供的裸 `preact`，`preact/hooks`、`preact/jsx-runtime` 与 `preact/jsx-dev-runtime` 由工具链按固定 11.3.0 打入 UI 入口。作者项目可以不声明 Preact。若在 `package.json` 中声明，每处都须精确写为 `"preact": "11.3.0"`，已安装副本须为 11.3.0；`preact/compat` 等其他 `preact/*` 子路径在构建期以 `standard_preact_subpath` 拒绝。标准页按清单 `minAppVersion` 选择打包路径：低于 `0.6.6` 的同步入口不注入内部运行时或标记，只外置裸 `preact`，旧宿主可加载；导入 `useEffect` 的入口若声明低于 `0.6.6` 则以 `standard_preact_min_app` 拒绝，声明 `0.6.6` 或更高的入口使用支持异步状态的运行时打包。纯逻辑和自定义 WebView 项目不受影响。详见[标准页运行时](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/STANDARD_RUNTIME.md#标准页运行时版本与导入限制)。

1.7.0 使用 SDK 1.9.0 增加视觉作者工具：`@bilimusic/plugin-tools/vite` 编译 `src/{effects,widgets,layouts,presets}` 源码到包内 JSON；`bilimusic-plugin curve`、`atlas`、`budget` 和 `preview` 分别转换曲线、转换图集、提示预算并启动复用宿主真实编译与采样的本地预览；`init --template visual-vite` 生成离线可构建的 Vite 模板。详见[视觉作者工具](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/AUTHORING.md)。

1.4.0 使用 SDK 1.6.0 校验材质配方、角色绑定和玻璃效果。`bilimusic-plugin validate` 会分别报告浅色、深色在常规、Android 和静态模式下的材质结果。参见[在开发宿主中调试](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/THEME_MATERIALS.md#在开发宿主中调试)。

1.3.0 使用 SDK 1.5.0 校验主题材质配置，可构建带有材质声明的纯主题包。参见[主题材质与迁移示例](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/THEME_MATERIALS.md)。

1.2.0 可分别构建业务入口、标准页和 HTML。标准页的 `uiEntry` 引用输出路径，例如 `code/ui.js`，可从 `code/ui.tsx` 编译。项目安装 `@bilimusic/plugin-ui` 并按框架安装依赖。标准页的 `Dialog` 与 `DialogFooter` 按同样流程编译；使用时须在视图声明的 `components` 白名单同时列出二者，并在运行时检查 `standard-ui.overlay`，详见[入口配置](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/DEVELOPER.md#页面与内容入口)与[对话框组件行为](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/STANDARD_RUNTIME.md#对话框组件行为)。

使用 Node.js 22 或更新版本和 npm。

```sh
npm install --global @bilimusic/plugin-tools
bilimusic-plugin init my-plugin --id myname.chapter-editor
cd my-plugin
npm install
bilimusic-plugin test
bilimusic-plugin validate
bilimusic-plugin build
```

`build` 生成 `.bmplugin` 并打印 SHA-256。esbuild 支持 `.ts`、`.tsx`、`.jsx` 源码以及 npm 依赖。清单填写构建后的包内 `.js` 路径。

将包上传到 GitHub Release 后，通过已登录的 GitHub CLI 投稿。工具执行本机校验、测试和确定性构建，比对远端包，并提交包含新版本条目的元数据 PR。

```sh
npx @bilimusic/plugin-tools publish . --release-url https://github.com/owner/repo/releases/download/v1.0.0/plugin.bmplugin
```

可用 `--repo owner/name` 选择收录仓。省略 `--release-url` 时自动查找 GitHub origin 的版本 Release。加 `--dry-run` 离线预览文件与 PR 摘要，加 `--registry-dir <本机收录仓路径>` 可预览合并后的历史。审核通过后由市场维护者签发目录。

运行 `bilimusic-plugin dev` 启动签名的回环开发目录，文件保存后重新打包。保持工具进程运行，在新终端进入已安装依赖的 BiliMusic 宿主源码根目录，复制 CLI 打印的 macOS/Linux 或 Windows PowerShell 命令。调试宿主使用独立应用标识和临时目录公钥。桌面开发入口适用于 macOS、Windows 和 Linux。

[插件开发者指南](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/DEVELOPER.md) · [SDK 文档](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/SDK.md) · [投稿仓库](https://github.com/licpp/BiliMusic-Plugins)

For the locate-current-playback action, map the `locate-fixed` slot to the source icon (for example, `{"locate-fixed":"lucide:locate-fixed"}`). An identically named SVG is picked up automatically.

## 共享 core

`@bilimusic/plugin-tools/core` 提供构建、校验和发布共用的纯 Node API，不加载 esbuild：

```js
import {buildPluginArchive, readPluginArchive, validateManifestObject} from '@bilimusic/plugin-tools/core'
```

该入口附带 TypeScript 类型声明、声明映射和 source map；实现由 `tsc` 从 `core/*.ts` 与 `src/*.mts` 构建到 `dist/`，CLI 入口为 `dist/cli.mjs`。

市场图片用 `validateMarketplaceAssets(projectDirectory, id)` 发现并校验 `marketplace/icon.*` 与最多 8 张 `marketplace/screenshots/*`（单图 ≤3 MiB），返回可直接加入 registry 提交的二进制文件。把结果传给 `publishArtifact` 的 `options.marketplace` 后，图片与写有 `icon`/`screenshots` 的 `plugin.json` 一起提交；dry-run 只打印图片大小预览。

标准页的 Preact 版本固定规则也由 core 共享给 CLI 与适配器：`STANDARD_PREACT_VERSION`、`STANDARD_PREACT_ERRORS`、`resolveStandardPreactRuntime`、`validateAuthorPreactProject`、`classifyStandardPreactSpecifier`、`standardPreactSubpathMessage` 与 `StandardPreactError`。错误码为 `standard_preact_declaration`（声明不是精确 `"11.3.0"`）、`standard_preact_installed`（已安装版本不是 11.3.0）、`standard_preact_subpath`（导入了未支持的 `preact/*` 子路径）和 `standard_preact_runtime`（工具链无法解析固定版本运行时）。

权限契约由 `core/permissions.ts` 只读转发 SDK 的 `permissions.mjs`：`PERMISSIONS`、`INTRODUCED_IN`、`platformRules` 及 `PermissionName` 等类型从 core 导出，不生成第二份定义。

契约与平台常量同样从 core 只读转发，供 Vite 适配器和作者 lint 读取：

```js
import {HOST_CONTRACTS, METHODS, PACKAGE_FORMAT, PLUGIN_PLATFORMS, PLUGIN_VIEW_TARGETS} from '@bilimusic/plugin-tools/core'
```

`HOST_CONTRACTS` 登记宿主消费的标准 provider 契约及其版本（例如 `catalog.video-search` → `1`）；`ContractName` 类型表示开放的跨插件契约命名空间。值与 SDK 是同一份冻结对象，不复制定义。
