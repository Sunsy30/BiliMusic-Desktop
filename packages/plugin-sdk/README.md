# BiliMusic Plugin SDK

1.14.0 支持在清单中声明公开第三方服务路由 `contributes.serviceRoutes`（`DeclarativeServiceRoute` 等类型与契约校验），对齐 TS/Rust 视觉节点 ID 校验规则，并修复车机 Chrome 66 / Safari 13 运行时兼容问题。

1.13.0 支持声明独立壁纸 `contributes.wallpapers` 和日志配置 `console.inspectHooks`，补充标准页按钮的取消操作类型。使用这些新能力时，清单须声明 `minAppVersion` 不低于 `0.6.6`。

1.12.0 新增页签按钮 `button[tab]` 和工具栏按钮 `button[toolbar]`，可分别设置样式。使用任一新变体时，清单须声明 `minAppVersion` 不低于 `0.6.5`。

1.11.0 在 `@bilimusic/plugin-sdk/theme` 中提供[主题部件与受控样式](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/THEME_PARTS.md)的类型和校验函数。使用封面外框、曲目行、当前播放状态、主播放按钮等新增部件和状态时，清单须声明 `minAppVersion` 不低于 `0.6.5`。

1.10.0 在 R40 中导出内置布局目录、派生布局类型与展开校验辅助函数，供授权作者基于公开基底做局部替换；`hide` 以节点 `hidden: true` 保留原声明与绑定并真正隐藏内容，`optional` 继续只表示空内容折叠；宿主、工具与安装器共用同一份生成契约。基于内置布局的派生布局要求清单 `minAppVersion` 不低于 `0.6.3`（`VISUAL.layoutDerivation.minimumApp` / `VISUAL_LAYOUT_DERIVATION_MIN_APP`），旧完整布局、组件、动效与预设继续按 `0.6.0` 校验，既有作者无需迁移；`VISUAL.hostControls` 与 `host/controls/<id>` 是宿主控件的唯一公开白名单。派生布局的 `replace` 子树可保留目标区域、替换为组件或新增不同名合法区域，但不得占用基底其他已登记区域 ID（即使该区域此前已被隐藏或移除）。

1.9.0 增加 `@bilimusic/plugin-sdk/visual` 与 `@bilimusic/plugin-sdk/authoring` 子路径：提供视觉贡献文档类型与恒等定义辅助函数，以及曲线采样、预算估算和预览降级规则。纯视觉和构建工具可以只引入需要的子路径。

1.5.0 包含插件私有 Blob 存储、用量变更订阅和主题材质类型。参见[主题材质与迁移示例](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/THEME_MATERIALS.md)。

1.2.0 增加内容目录、标准页和按列表位置播放的契约。通过 `host.getInfo().protocols` 与 `capabilities` 检查能力与授权。列表中的同一首歌可以有多个 `sourceEntryId`，入队后使用 `queueEntryId` 区分。标准页的 `Dialog`、`DialogFooter` 与 `dismiss` 事件属于 `standard-ui.overlay`，使用前按 `features` 与 `components` 检查并在视图 `components` 白名单声明，见[对话框组件行为](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/STANDARD_RUNTIME.md#对话框组件行为)与[入口配置](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/DEVELOPER.md#页面与内容入口)。

用 `npm install @bilimusic/plugin-sdk` 安装。GitHub Releases 的 SDK tarball 可用 `npm install ./bilimusic-plugin-sdk-<版本>.tgz` 安装。

插件入口导出 `activate(sdk, context)`。各端宿主提供同一份 `sdk` 契约和激活条件。使用 `@bilimusic/plugin-sdk` 导入公开类型及 `PluginError`，自定义页面使用 `@bilimusic/plugin-sdk/view` 中的 `view`。可选能力通过 `host.getInfo()` 查询。

主题包可以不含程序入口。`@bilimusic/plugin-sdk/theme` 提供主题文档类型、公开令牌和资源槽位。

接口定义见 [插件 SDK 契约](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/SDK.md)，Vite 与 CLI 上手见 [插件开发者指南](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/DEVELOPER.md)，签名和迁移见 [插件平台文档](https://github.com/licpp/BiliMusic-Desktop/blob/main/docs/plugin-platform/README.md)。本仓库提供 [作者 CLI](https://github.com/licpp/BiliMusic-Desktop/tree/main/packages/plugin-tools) 和 [独立示例](https://github.com/licpp/BiliMusic-Desktop/tree/main/packages/plugin-tools/examples)。

`createSdk` 和 `createViewClient` 用于宿主或测试环境，接受窄化的消息适配器。调用与事件以 [`contract.mjs`](contract.mjs) 为准，运行时宿主同时检查已签名清单、用户授权、平台和当前会话。
