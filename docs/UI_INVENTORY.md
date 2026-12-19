# 页面入口与共享排版清单（R35）

基线为 main `9b47a804`。本清单只登记现有入口和共享入口，不迁移页面；R36–R39 在同一份清单上继续收敛，避免各自复制滚动容器、工具栏或行样式。

## 普通版

| 页面 | 滚动容器 | 工具栏 | 行组件 | 操作来源 |
| --- | --- | --- | --- | --- |
| 音乐库：歌单、我喜欢、最近播放、历史、多选 | `App.tsx` 的 `.stage-scroll`（`contentScroll`）→ `LibraryView` | `LibraryView` 内 `StickyListToolbar` + `TrackSelectionToolbar` + `.library-list-toolbar` | `WindowedRows` → `.library-track`（封面、标题、时长、尾槽） | 行内喜欢/更多按钮；`TrackActions`、`useTrackSelection` 批量操作、`ListSort`、`ListSearch` |
| 音乐库：歌单卡片、收藏目录、UP 主目录 | `App.tsx` 的 `.stage-scroll` → `PlaylistsView` / `CollectionsView` / `CreatorsView` | `HubToolbar` 或 `.collections-heading`，部分位于侧栏 | `.playlist-grid > .library-entry`、`.collection-entries`、`.creator-entry`、收藏/UP 主详情卡片 | 文件夹/歌单操作在标题工具栏或 `ActionMenu`；卡片点击进入详情 |
| 搜索：视频结果、分 P | `App.tsx` 的 `.stage-scroll`（`searchScroll`）→ `SearchView` | `.search-results-toolbar`（结果数、双列切换） | `.video-result-list` → `SearchResultCard` + `VideoResultRow`；展开分 P 用 `VideoPartsList` / `.parts-list` | `VideoResultRow` 回调、行内下载/喜欢/更多、`TrackActions` |
| 合集详情与分 P | `App.tsx` 的 `.stage-scroll`（`contentScroll`）→ `CollectionDetail` | `VideoPartsList` 的 `StickyListToolbar` → `.collection-detail-toolbar` / `.video-parts-toolbar` | `VideoPartsList` → `.video-result-card`（视频）或 `.part-entry.video-part-row`（分 P） | `CollectionDetail` 传入主播放/刷新/更多；行内选择、隐藏、更多走 `TrackActions` |
| 下载 | `App.tsx` 的 `.stage-scroll`（`contentScroll`）→ `DownloadsView` | `StickyListToolbar.downloads-toolbar`；目录与歌曲工具栏共用 | `.download-list` → `.download-directory` / `.download-row` / `.download-catalog-row` | 行内播放、重试、导出、删除、暂停/继续；`DownloadRemoval` 批量选择 |
| 设置 | `App.tsx` 的 `.stage-scroll`（`settingsScroll`）→ `MyView` → `SettingsView` | 无独立列表工具栏；分组标题 + 行内操作 | `.settings-group-body > .settings-card`、`SettingsDisclosure`、`.settings-navigation`；存储空间使用 `StorageOverviewContent` 的 `RowGroup` + `CompactRow` | 各设置组件自身按钮/选择器；`PlaybackCacheSettings` 保留缓存清理；`StorageOverviewSettings` 通过 `storage_overview` 读取 |
| 插件标准页 | `StandardView` 根 `.stage-scroll`（`data-virtual-scroll`） | `standard-sticky-header`（由标准树首部 Tabs/Input/横向 Stack 组成） | `ContentList` → `.song`（`data-material-role="row"`）或 `VideoPicker` 行；标准节点 `Tabs` / `Input` / `Button` / `Menu` | 标准树事件经 `page.event(id, ...)` / runtime row actions（`press`、`menu`、`retry`、`refresh`），宿主管理焦点与授权 |

## 大屏版

| 页面 | 滚动容器 | 工具栏 | 行组件 | 操作来源 |
| --- | --- | --- | --- | --- |
| 音乐库：歌单、收藏、关注 | `large-screen` 布局滚动区 → `Library` 的 `.large-library-tools` / `.large-grid` | `.large-page-heading`、`.large-tabs`、`.large-library-tools`；目录内为 `.large-sticky-list-toolbar` | `Card`（`.large-card`，目录行加 `.large-catalog-row`） | 卡片点击导航；文件夹图标、导入、筛选来自工具栏 |
| 歌单、收藏、合集、分 P 与歌曲列表 | 大屏滚动区 → `Library` 的 `.large-tracks` / `.large-sticky-list-toolbar` | `.large-page-heading` + `.large-sticky-list-toolbar` + `.large-toolbar` / `.large-creator-toolbar` | `TrackRows` → `.large-track`；分 P/关联视频复用 `.large-track`，目录用 `.large-card` | 行内喜欢、更多；`BatchTrackActions`、`LinkedSelectionActions`、大屏 `TrackActions`、`LargeDialog` |
| 搜索 | 大屏滚动区 → `Library` 的 `.large-explore-top` + `.large-grid.large-search-results` | `.large-search` + 搜索类型 `.large-tabs` | `.large-card` / 搜索结果行 | 行点击、清空搜索、类型切换；结果内操作沿用大屏动作组件 |
| 离线音乐 | 大屏滚动区 → `Offline` 的 `.large-offline-row` 列表 | `.large-section-heading`；批量时显示 `.large-sticky-list-toolbar` | `.large-offline-row`（封面、标题、状态、尾槽） | 行内播放、重新下载、删除；`DownloadSelectionControls` 批量删除，`LargeDialog` 确认 |
| 设置、插件与云同步 | 大屏滚动区 → `LargeSettings` | 无列表工具栏；`.large-page-heading`、`.large-tabs`、`.large-setting-section` | `.large-settings-common .settings-card`、`.large-disclosure`、`.large-setting-row` | 设置组件自身动作；`StorageOverviewSettings` 与普通版共用同一实现，保留缓存清理/多卷错误状态 |

## 插件标准页补充

- 入口：`StandardView.tsx` 维护统一滚动根；`stickyLeadCount` 只把首部 Tabs/Input/横向 Stack 放入 `.standard-sticky-header`，其余内容在滚动区内。
- 行：`ContentList.tsx` 的 `Song` 使用 `data-material-role="row"`，主按钮 `data-row-primary`，尾槽按钮使用 `data-focus`；`VideoPicker` 复用同一容器与窗口化。
- 操作：标准节点只在宿主渲染；`StandardView` 负责重试/刷新、焦点恢复与虚拟滚动锚点，插件只收到标准事件。

## R35 共享入口（R36–R39 直接使用）

- 语义变量：`src/styles/global.css` 新增 `--layout-page-inline`（16）、`--layout-row-inline`（12）、`--layout-row-gap`（4）、`--layout-card-gap`（8）、`--layout-group-gap`（16）、`--layout-row-min-height`、`--layout-compact-row-min-height`、`--layout-tail-size`；字号直接复用现有 `--text-*`（标题 `--text-17`、正文 `--text-14`、辅助 `--text-11-5`），不另设字号别名。
- 共享排版组件：`src/shared/Rows.tsx` → `PageHeader`（标题/副标题 + 尾部动作）、`RowGroup`（连续行，支持分隔线开关）、`CompactRow`（紧凑两列设置行，说明可换行、尾部右对齐不截断）、`MediaRow`（封面/文案/时长/尾槽，行主点击与尾槽分离）、`CardList` + `CardItem`（卡片列表与卡片行）。
- 样式：`src/shared/rows.css`（仅几何、间距、语义色）；存储空间接线在 `src/features/settings/StorageOverviewContent.tsx` 与 `storage-overview-settings.css`。共享行与标题栏使用外边距和网格间距，不依赖旧 WebView 不支持的 flex gap；网格行用 `1fr` 与 `min-width: 0`，卡片列表保留 `minmax(220px, 1fr)` 回退。
- 故事：`tests/ui/Rows.stories.tsx` 覆盖标题与尾部动作、连续行、媒体行、卡片列表、紧凑设置行，以及真实 `StorageOverviewContent` 的常规、低空间、多卷读取失败、长数值、加载和错误状态。
- 守护/清单：新共享控件已登记到 `tests/ui/controls.json`，`surfaces.json` 的 `shared` 与 `settings` 分组登记对应文件和调用方。

## 改前问题样本

- 存储空间每项独立大卡，窗口较窄时明细纵向堆叠；基线截图由独立会话记录，本 PR 只负责改后行为与共享入口。
- 其余 R36–R39 问题保持原入口不动，按 282.md 的产品规则后续逐项迁移；清单中的滚动容器、工具栏和行组件即为迁移边界。
