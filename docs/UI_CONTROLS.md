# 公共控件与列表

[页面清单](../tests/ui/surfaces.json) 的每个分组记录窗口、输入方式、主题、直接使用的控件、特殊行为和回归文件。`local` 表示该组没有直接引用注册表中的 JSX 控件。`regression` 是代码定位索引，运行测试仍使用各自的命令。新增公共控件在[注册表](../tests/ui/controls.json)中填写实现和示例路径，再补上调用页面和浏览器用例。`check:ui` 会找出未登记或已删除的直接引用及失效的文件路径。

## 选择控件

|用途|接入方法|核对内容|
|---|---|---|
|列表操作|在滚动容器内用 `.playlist-sticky-toolbar` 包住操作行。需要独立页头时提供 `--playlist-toolbar-top`。多 P 和创作者共用 `VideoPartsList` 的 `stickyToolbar`；常驻工具栏放在滚动区外，带页头的内容在同一滚动根内吸顶|多选只放在顶部，选择中改为完成。弹框内的子列表不要重复吸顶|
|搜索|`ListSearch` 与 `.library-select-action` 放在同一个 `.library-list-toolbar`。搜索字段用 flex 分配图标、文字和清除按钮|窄屏展开保留多选。Esc 清空并恢复触发按钮焦点|
|普通操作与表单|复用 `.ui-btn` 系列、原生文本框和 `Select`。图标按钮设置可访问名称。分段导航使用 `SegmentedTabs`|文本框可选择、粘贴和调整光标。方向键、Home 和 End 切换标签|
|菜单和弹层|`ActionMenu` 接收锚点或右键坐标。弹层容器按[视口约定](UI_VIEWPORT.md)接入|键盘关闭后回到触发按钮。独立歌词、解锁、迷你和托盘窗口使用各自容器|
|加载与错误|首屏用 `ListSkeleton`，返回时保留原列表。失败使用有明确动作的按钮和关联提示|[Storybook](../tests/ui/Tools.stories.tsx) 覆盖空、长文本、禁用、加载、已选、错误及重试|

普通版通过 `uiStandard.ts` 接入 React Aria 和 Floating UI。车机版使用 `uiAdapter.ts` 的原生按钮与方向键焦点，在页面保留稳定的 `data-focus`。从同级模块导入 `./uiAdapter`，由 Vite 切换实现。构建时核对打包模块图，输出的 `frontend-build.json` 记录适配器和依赖。

## 主题与验证

公共颜色、字号、间距、圆角、触控尺寸、层级和动效在 `src/styles/global.css` 定义。业务组件使用局部选择器或 CSS Modules。插件通过 `workspace.getAppearance()` 和 `appearanceChanged` 读取公开变量，包括 `--font-body`、`--font-control`、`--text-scale`、`--space-xs` 至 `--space-lg`、`--radius-control`、`--radius-panel`、`--control-height` 及 `--motion-feedback`、`--motion-panel`。减少动效模式下两个时长都为 `0ms`。

### 共享页面与行排版（R35）

页面入口、滚动容器、工具栏、行组件和操作来源登记在[页面入口清单](UI_INVENTORY.md)。R36–R39 优先复用以下共享入口，不在页面里重复定义标题栏、行距或尾槽规则：

| 共享入口 | 位置 | 用途 |
| --- | --- | --- |
| `PageHeader` | `src/shared/Rows.tsx` | 标题、副标题与右侧尾部动作；窄屏可按空间换行，标题单行省略 |
| `RowGroup` / `CompactRow` | `src/shared/Rows.tsx` | 连续行容器与紧凑两列设置行；说明和尾部数值可换行，容量不截断、右对齐 |
| `MediaRow` | `src/shared/Rows.tsx` | 封面/媒体、标题、辅助信息、时长与独立尾槽；行主点击和子操作分离 |
| `CardList` / `CardItem` | `src/shared/Rows.tsx` | 独立卡片列表与卡片行，保留卡片间距 |
| 布局变量 | `src/styles/global.css` | `--layout-page-inline`、`--layout-row-inline`、`--layout-row-gap`、`--layout-card-gap`、`--layout-group-gap`、行高与尾槽变量；字号直接复用现有 `--text-*` 变量 |

`tests/ui/Rows.stories.tsx` 覆盖全部行型和 `StorageOverviewContent` 的常规、低空间、多卷错误、加载与错误状态。存储空间使用紧凑行展示占用，缓存按项选择，播放缓存默认不选。两个清理入口共用播放缓存命令，诊断记录经独立查看和确认后才能清空。

### 固定栏与滚动根（R36）

滚动根、工具栏遮挡高度和偏移统一由 `src/shared/scrollLayout.ts` 取得。`StickyListToolbar` 负责 `.playlist-sticky-toolbar` 与 `data-stuck`；`StandardView` 使用同一组测量决定常驻工具栏与滚动区边界。不要在页面或主题里另写滚动根选择器或固定工具栏高度：`WindowedRows` 的 `scrollMargin`、`useLocateCurrentRow` 的居中范围及阴影/材质覆盖均按真实根和当前高度计算。吸顶滚动偏移、间距、操作热区和占位由布局样式持有，非玻璃和玻璃主题共用；外框保留角落衬底，可见圆角前景由 `::after` 绘制，圆角取 `--bm-overlay-radius` 并以 20px 回退旧主题。主题材质只负责前景配色、描边、阴影与模糊，不修改 `position`、圆角变量或其他几何，并在无模糊环境保留可读底色。

执行 `pnpm run check:ui --surface library`。浏览器用 80 条记录驱动真实列表，等待末项挂载后测量中点和末尾。查看 `artifacts/ui-plugin/check/library.json` 和同目录截图。工具栏偏移上限为 1 CSS 像素。执行 `pnpm run check:ui --all` 核对所有入口，再用 `pnpm test` 覆盖菜单去重、元数据编辑和快捷键。Chromium 66 的车机检查由 Linux 工作流执行。

## 材质归属

公共控件在注册表的 `materialRole` 声明绘制角色。复用共享组件时沿用其角色，手绘区域只给负责绘制的容器标记 `data-material-role`。无独立底板的组件使用 `host`。不要在子组件重复绘制或自定义 `--bm-*`。材质不设置布局、文字透明度、触摸区域或焦点轮廓。角色与状态见[材质文档](plugin-platform/THEME_MATERIALS.md)。

普通弹层使用共享 Frame。涉及授权、登录、安装和删除的对话框通过 `CollectionDialog trusted` 保留系统字体和图标。自定义 Portal 需要同时使用 `TrustedSurface.Provider` 和 `data-host-trusted`。Storybook 的 Tools 提供 Glass、Flat 和默认主题。新增组件检查普通、窄屏、触屏与键盘状态。
