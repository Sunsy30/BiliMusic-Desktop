# 页面入口与共享排版清单（R35）

基线为 main `9b47a804`。本清单只登记现有入口和共享入口，不迁移页面；R36–R39 在同一份清单上继续收敛，避免各自复制滚动容器、工具栏或行样式。

## 普通版

| 页面                                       | 滚动容器                                                                                                                                                                | 工具栏                                                                                           | 行组件                                                                                                                                                    | 操作来源                                                                                                                         |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 音乐库：歌单、我喜欢、最近播放、历史、多选 | `App.tsx` 的 `.stage-scroll`（`contentScroll`）→ `LibraryView`                                                                                                          | `LibraryView` 内 `StickyListToolbar` + `TrackSelectionToolbar` + `.library-list-toolbar`         | `WindowedRows` → `.library-track`（封面、标题、时长、尾槽）                                                                                               | 行内喜欢/更多按钮；`TrackActions`、`useTrackSelection` 批量操作、`ListSort`、`ListSearch`                                        |
| 音乐库：歌单卡片、收藏目录、UP 主目录      | `App.tsx` 的 `.stage-scroll` → `PlaylistsView` / `CollectionsView` / `CreatorsView`                                                                                     | `HubToolbar` 或 `.collections-heading`，部分位于侧栏                                             | `.playlist-grid > .library-entry`、`.collection-entries`、`.creator-entry`、收藏/UP 主详情卡片                                                            | 文件夹/歌单操作在标题工具栏或 `ActionMenu`；卡片点击进入详情；收藏目录与当前文件夹使用 `useOrganizer` 手排与 `ListSort` 规则排序 |
| 搜索：视频结果、分 P                       | `App.tsx` 的 `.stage-scroll`（`searchScroll`）→ `SearchView`                                                                                                            | `.search-results-toolbar`（结果数、双列切换）                                                    | `.video-result-list` → `SearchResultCard` + `VideoResultRow`；展开分 P 用 `VideoPartsList` / `.parts-list`                                                | `VideoResultRow` 回调、行内下载/喜欢/更多、`TrackActions`                                                                        |
| 合集详情与分 P                             | `App.tsx` 的 `.stage-scroll`（`contentScroll`）→ `CollectionDetail`                                                                                                     | `VideoPartsList` 的 `StickyListToolbar` → `.collection-detail-toolbar` / `.video-parts-toolbar`  | `VideoPartsList` → `.video-result-card`（视频）或 `.part-entry.video-part-row`（分 P）                                                                    | `CollectionDetail` 传入主播放/刷新/更多；行内选择、隐藏、更多走 `TrackActions`                                                   |
| 下载                                       | `App.tsx` 的 `.stage-scroll`（`contentScroll`）→ `DownloadsView`                                                                                                        | `StickyListToolbar.downloads-toolbar`；目录与歌曲工具栏共用                                      | `.download-list` → `.download-directory` / `.download-row` / `.download-catalog-row`                                                                      | 行内播放、重试、导出、删除、暂停/继续；`DownloadRemoval` 批量选择                                                                |
| 设置                                       | `App.tsx` 的 `.stage-scroll`（`settingsScroll`）→ `MyView` → `SettingsView`                                                                                             | 无独立列表工具栏；分组标题 + 行内操作                                                            | `.settings-group-body > .settings-card`、`SettingsDisclosure`、`.settings-navigation`；存储空间使用 `StorageOverviewContent` 的 `RowGroup` + `CompactRow` | 各设置组件自身按钮/选择器；`PlaybackCacheSettings` 保留缓存清理；`StorageOverviewSettings` 通过 `storage_overview` 读取          |
| 插件标准页                                 | `StandardView` 内部 `standardScroll`（复用 `stage-scroll` 语义，带 `data-virtual-scroll` 与页面可访问名称）；首部常驻工具栏在滚动区外，带可滚动页头时在同一滚动根内吸顶 | `standard-sticky-header`（由标准树首部 Tabs/Input/横向 Stack 组成，支持单个列 Stack 包装的首部） | `ContentList` → `.song`（`data-material-role="row"`）或 `VideoPicker` 行；标准节点 `Tabs` / `Input` / `Button` / `Menu`                                   | 标准树事件经 `page.event(id, ...)` / runtime row actions（`press`、`menu`、`retry`、`refresh`），宿主管理焦点与授权              |

## 大屏版

| 页面                              | 滚动容器                                                                            | 工具栏                                                                                              | 行组件                                                                               | 操作来源                                                                                          |
| --------------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| 音乐库：歌单、收藏、关注          | `large-screen` 布局滚动区 → `Library` 的 `.large-library-tools` / `.large-grid`     | `.large-page-heading`、`.large-tabs`、`.large-library-tools`；目录内为 `.large-sticky-list-toolbar` | `Card`（`.large-card`，目录行加 `.large-catalog-row`）                               | 卡片点击导航；文件夹图标、导入、筛选来自工具栏                                                    |
| 歌单、收藏、合集、分 P 与歌曲列表 | 大屏滚动区 → `Library` 的 `.large-tracks` / `.large-sticky-list-toolbar`            | `.large-page-heading` + `.large-sticky-list-toolbar` + `.large-toolbar` / `.large-creator-toolbar`  | `TrackRows` → `.large-track`；分 P/关联视频复用 `.large-track`，目录用 `.large-card` | 行内喜欢、更多；`BatchTrackActions`、`LinkedSelectionActions`、大屏 `TrackActions`、`LargeDialog` |
| 搜索                              | 大屏滚动区 → `Library` 的 `.large-explore-top` + `.large-grid.large-search-results` | `.large-search` + 搜索类型 `.large-tabs`                                                            | `.large-card` / 搜索结果行                                                           | 行点击、清空搜索、类型切换；结果内操作沿用大屏动作组件                                            |
| 离线音乐                          | 大屏滚动区 → `Offline` 的 `.large-offline-row` 列表                                 | `.large-section-heading`；批量时显示 `.large-sticky-list-toolbar`                                   | `.large-offline-row`（封面、标题、状态、尾槽）                                       | 行内播放、重新下载、删除；`DownloadSelectionControls` 批量删除，`LargeDialog` 确认                |
| 设置、插件与云同步                | 大屏滚动区 → `LargeSettings`                                                        | 无列表工具栏；`.large-page-heading`、`.large-tabs`、`.large-setting-section`                        | `.large-settings-common .settings-card`、`.large-disclosure`、`.large-setting-row`   | 设置组件自身动作；`StorageOverviewSettings` 与普通版共用同一实现，保留缓存清理/多卷错误状态       |

## 插件标准页补充

- 入口：`StandardView.tsx` 维护真实滚动根 `data-virtual-scroll`，复用 `stage-scroll` 滚动语义并以页面标题提供可访问名称；结构替换、路由锚点、动态标题和激活切换时同步状态，外层 `.stage-scroll` 定位与焦点目标保持不变。首部 Tabs/Input/横向 Stack 成为 `.standard-sticky-header`：没有可滚动页头时常驻工具栏位于滚动区外，有封面/头像等页头时留在同一滚动根内吸顶，两种模式共用同一遮挡测量。声明目录在全部标准页壳（含列 Stack 常驻/吸顶）中渲染一次，普通内容行不拆作工具栏。
- 行：`ContentList.tsx` 的 `Song` 使用 `data-material-role="row"`，主按钮 `data-row-primary`，尾槽按钮使用 `data-focus`；`VideoPicker` 复用同一容器与窗口化。
- 操作：标准节点只在宿主渲染；`StandardView` 负责重试/刷新、焦点恢复与虚拟滚动锚点，插件只收到标准事件。

## R39 歌曲与视频上下文菜单

- 共享动作选择：`src/features/library/trackActionModel.ts` 的 `selectTrackActions` / `selectedTrackAction` 为普通版 `TrackActionsHost` 和大屏版 `LargeTrackActions` 生成同一份动作清单。输入包含行主操作（`play` / `detail` / `none`，普通版桌面双击与移动端单击统一折算）、可用回调、分 P/分集、最近播放、歌单、队列、可见性、离线、失效来源、实际下载记录和活动扩展命令；按稳定 ID 去重，危险操作固定置底。
- 行主操作：行点击即可播放时首层省去重复的「播放」，行点击仅进入视频详情时保留「播放」并继续保留「下一首播放」「收藏到歌单…」等常用操作；分 P/分集与更换视频只在对应回调可用时出现。
- 下载状态：按 `bilibili:{bvid}:{cid}` 的真实下载身份匹配（不匹配其他分 P，也不把离线缓存当成已下载），`queued/downloading/paused` 显示进度与取消/移除任务，`completed` 显示下载管理与删除文件，`missing/failed` 显示重新下载，同一文件不再同时出现下载与删除；确认删除后调用 `download_remove_many` 并刷新下载查询。其他音质选择仍在下载入口管理。
- 名称与迁移：最近播放使用「删除播放记录」，歌单使用「移出歌单」，下载使用「删除文件」；危险项带 `action-danger` 并排在扩展命令之后。简介入口移入视频详情（`MobilePartsContent` 与 `CollectionDetail`、大屏 `LargeCollection`），片头片尾保留在播放设置（普通版歌词页播放设置与大屏 `LargePlayer` 设置），自动匹配移入 `MetadataDialog` 歌曲信息并通过普通版、大屏和播放页真实回调接线。
- 执行前校验：菜单渲染与点击执行都会重新构建当前输入，重新读取账号会话、离线/权限（可见性）、下载/扩展状态并再次匹配动作 ID，菜单打开期间订阅这些状态变化；普通版点击还须匹配当前菜单令牌，替换或关闭后旧点击不执行，异步动作不关闭新菜单；大屏在条目或上下文替换时重置旧确认状态。确认删除文件前重新读取下载记录并按账号快照、记录 ID 与身份/状态/音质指纹复核，变化时拒绝并刷新。扩展命令仍经 `executeExtension` 校验活动插件与授权选区。普通版保留菜单 Portal、方向键/Esc、焦点返回和底部安全区，大屏使用 `LargeDialog` 的焦点恢复与方向键路径。
- 回归：`tests/track-actions-r39.test.ts` 覆盖行主操作、分 P/下载身份、文件有效性、离线/失效、动作去重互斥、命名与危险置底、扩展分组；`tests/track-actions-ui-r39.test.tsx` 覆盖普通版与大屏版真实菜单渲染、下载确认、取消/重试和扩展命令执行；`tests/r39-info-entry-points.test.tsx` 覆盖简介与信息入口迁移接线。既有 `tests/row-menu-multiselect.test.mjs`、`tests/confirm-removal.test.mjs`、`tests/account-edit-race.test.mjs`、`tests/multip-selection-batch-match.test.mjs` 同步适配新入口。

## R35 共享入口（R36–R39 直接使用）

- 语义变量：`src/styles/global.css` 新增 `--layout-page-inline`（16）、`--layout-row-inline`（12）、`--layout-row-gap`（4）、`--layout-card-gap`（8）、`--layout-group-gap`（16）、`--layout-row-min-height`、`--layout-compact-row-min-height`、`--layout-tail-size`；字号直接复用现有 `--text-*`（标题 `--text-17`、正文 `--text-14`、辅助 `--text-11-5`），不另设字号别名。
- 共享排版组件：`src/shared/Rows.tsx` → `PageHeader`（标题/副标题 + 尾部动作）、`RowGroup`（连续行，支持分隔线开关）、`CompactRow`（紧凑两列设置行，说明可换行、尾部右对齐不截断）、`MediaRow`（封面/文案/时长/尾槽，行主点击与尾槽分离）、`CardList` + `CardItem`（卡片列表与卡片行）。
- 样式：`src/shared/rows.css`（仅几何、间距、语义色）；存储空间接线在 `src/features/settings/StorageOverviewContent.tsx` 与 `storage-overview-settings.css`。共享行与标题栏使用外边距和网格间距，不依赖旧 WebView 不支持的 flex gap；网格行用 `1fr` 与 `min-width: 0`，卡片列表保留 `minmax(220px, 1fr)` 回退。
- 故事：`tests/ui/Rows.stories.tsx` 覆盖标题与尾部动作、连续行、媒体行、卡片列表、紧凑设置行，以及真实 `StorageOverviewContent` 的常规、低空间、多卷读取失败、长数值、加载和错误状态。
- 守护/清单：新共享控件已登记到 `tests/ui/controls.json`，`surfaces.json` 的 `shared` 与 `settings` 分组登记对应文件和调用方。

## R36 固定栏与滚动根

- 共享入口：`src/shared/scrollLayout.ts` 统一寻找真实滚动根（`[data-virtual-scroll]`、分页 pane、移动页、对话框、大屏等）并测量当前吸顶工具栏的底边；`useStickyState`、`useLocateCurrentRow`、`useListRows`、`WindowedRows`、`ListBackToTop`、`ResourceArtwork` 均使用同一结果。
- 布局模式：`LibraryView` 歌单/我喜欢、`LinkedFolderView` 关联收藏、`CollectionDetail` 合集/分 P 与带可滚动页头的标准页使用同一容器内吸顶；`DownloadsView` 等常驻工具栏在移动全高布局以及标准页无页头时移出滚动区。工具栏/页头高度变化由 `ResizeObserver` 同步到虚拟列表起点，定位当前行按实际遮挡高度居中。
- 布局归属：吸顶滚动偏移、外边距/内边距、操作热区和占位统一写在 `list-toolbar.css` 与 `standard.module.css`，非玻璃和玻璃主题共用同一几何；`material-roles.css` 不覆写吸顶元素的定位，`theme-material.css` 只负责着色、模糊、阴影与边缘，并在 Android、减少透明度及不支持背景滤镜时回退为可读底色。
- 圆角与材质层：普通、下载吸顶栏和标准页吸顶/固定栏保留连续角落衬底（`--panel`），可见圆角前景由 `::after` 绘制；圆角取 `--bm-overlay-radius`，旧主题与默认回退 20px。主题只给前景绘制配色、描边、阴影和模糊，无模糊环境回退可读底色；外边距、内边距和操作热区不变。`useStickyState` 的吸顶判定计入滚动容器顶部内边距。
- 回归：`tests/sticky-scroll-layout.test.tsx` 与 `tests/windowed-rows-sticky.test.tsx` 覆盖真实根、可变遮挡高度、定位当前行、标准页各壳模式与目录、可访问名称及锚点追踪、虚拟列表起点和材质/布局归属约束。
- 搜索锚点：`LibraryView` 的普通列表（歌单、我喜欢等）在过滤开始时保存未筛选滚动位置，清除、取消或关闭搜索后恢复；过滤状态绑定当前歌单与账号，切换列表或切号不沿用旧锚点。回归见 `tests/library-list-search-scroll.test.tsx`。

## R37 音乐库、收藏、下载与合集列表

- 共享行容器与尾槽：`Rows.tsx` 的 `RowGroup` 接受真实列表 `ref` 与 `data-*`/无障碍属性；`MediaRow` 支持 `article` 根节点、`rootRef`/`rootData`、`details` 进度区、`copyClassName` 与 `actionsClassName`。`WindowedRows` 的 `rowGroup` 模式、`DownloadsView`（`MediaRow` + `RowGroup`）、`PlaylistsView`/`CollectionsView`（`RowGroup`）和 `VideoPartsList`（`RowGroup`）共用容器；`TrackSelectionSlot`、`library-track-actions` 与 `VideoResultRow` 使用 `.ui-tail-actions` 统一尾槽。
- 几何：手机与窄窗口页面边距 16（`--layout-page-inline`），行内边距 12（`--layout-row-inline`），卡片间距 8（`--layout-card-gap`）。歌曲、下载、分 P 连续行改为背景透明、无圆角、0 间距、分隔线式行，不再叠成独立卡片；歌单/收藏卡片保留独立卡片间距，菜单动作移到尾列，标题与尾槽不再重叠。下载目录行同样使用连续行几何。
- 触控与长内容：手机/平板的主要行操作、排序、搜索、多选、播放和合集操作热区统一 44×44；长标题、无封面与长时长保持在行内省略，不挤出尾部操作。样式集中在 `global.css`、`components/library.css`、`downloads.css`、`tablet.css`、`mobile.css`、`controls.css` 与 `interaction-motion.css`，并复用 R35 变量。
- 虚拟估算、占位与返回：`LibraryView` 按紧凑/桌面模式传入行高估算（72/68）；`WindowedRows` 忽略保留页面隐藏时的零尺寸 ResizeObserver 报告，保留已测行高与滚动视口；列表骨架行高与行内边距同步到 68/72 与 12，返回列表时恢复原条目和滚动位置。
- 状态反馈：下载列表读取失败时显示错误和重试，重试只重新读取当前账号的下载列表，不触发下载或队列写入；歌单页区分加载骨架、空态提示与读取失败重试，空态提示可新建或导入歌单。
- 回归：新增 `tests/rows-r37.test.tsx` 覆盖共享容器/尾槽、下载行进度与动作分离、隐藏页虚拟测量保持与几何守护，`tests/rows-r37-states.test.tsx` 覆盖下载读取失败重试与歌单加载/空态/失败状态；既有 `tests/library-list-search-scroll.test.tsx`、`tests/windowed-rows-sticky.test.tsx`、`tests/sticky-scroll-layout.test.tsx`、`tests/ui-rows.test.tsx` 与 `tests/rows-layout-compat.test.ts` 继续通过。搜索与 UP 主列表由另一会话负责，本清单不登记其页面改造；大屏版沿用现有大屏行/卡片布局复核。

## R38 收藏目录内排序与标题工具栏

- 排序模型：新增 `src/features/collections/collectionOrdering.ts`，复用 `listOrdering` 的 `rankList`/`sortList` 与 `useListSort`/`useOrganizer`。根目录和每个文件夹分别用 `collectionFolder:` / `collectionFolder:<id>` 的 `sortRule`，条目手排复用 `collection:<bvid>` 的 `displayRank`；名称、日期、播放量规则不写入手排，缺日期/播放量的条目顺序稳定，切回默认规则继续展示已保存手排顺序。
- 真实接线：`CollectionsView` 将当前完整目录（根目录文件夹和根收藏，或当前文件夹的全部条目）交给 `useOrganizer`；根目录与文件夹工具栏都接入真实整理与排序控件，保留根目录新建收藏夹和每项文件夹菜单，键盘方向键调整并保留手柄焦点，触屏沿用共享拖动手势。文件夹内手排、规则切换、根目录手排各自读写实体，不修改无关目录；拖入/移出条目保持各目录已有相对顺序。
- 标题与工具栏：桌面/平板横屏文件夹标题、整理、搜索、排序、文件夹操作放入同一个 `StickyListToolbar` 行，使用当前文件夹名替代通用标题和独立标题行；长名称单行省略并保留完整提示。根目录补齐 `collectionFolder:` 排序入口，根新建收藏夹与文件夹更多菜单继续可用。搜索在原区域展开，支持清空与取消，Esc/取消恢复搜索触发按钮焦点。
- 手机页框：`App.tsx` 顶栏 `.mobile-page-heading` 提供标题插槽，`CollectionsView` 在窄屏通过 React portal 将当前文件夹名与搜索、排序、更多挂入同一行，并在该页不再渲染页内标题/工具栏；列表仍使用原 `.stage-scroll` 滚动根。更多菜单提供整理收藏与搜索全部歌曲，整理中切换为取消/完成，搜索展开后占用当前工具栏（输入、清空、取消，Esc 取消），长名称单行省略并保留完整 `title`，返回按钮与操作热区 44px。`App.tsx` 不再单独查询 `collections` 解析文件夹标题，避免重复请求与重复标题；桌面/平板横屏只保留目录工具栏内的一份标题与操作。
- 过滤与会话校验：搜索或筛选期间禁用整理且不产生偏好写入，搜索/筛选状态绑定目录与账号会话；`useOrganizer` 以目录范围、操作令牌和账号会话校验异步保存，切目录或切号取消草稿并忽略迟到结果；保存失败保留草稿与错误，取消恢复持久化顺序。`useSaveListPreferences` 与 `list_preferences_save` 增加账号会话校验；根目录规则 `collectionFolder:` 仅本机保存并在同步应用后保留，未扩同步字段或记录类型。
- 边界：后续多选/批量仍未做，未改 R39；`collection:<bvid>` 的 `displayRank` 由条目实体持有，移入其他目录后沿用已有 rank 作为该目录的稳定位置依据，不额外清理或重写其他目录。大屏版继续复用现有 `rankList` 排序入口，不在本次会话改动。
- 回归：`tests/collections-order-model.test.ts` 覆盖实体隔离、规则纯排序、缺数据稳定、文件夹名称解析与同步形态往返；`tests/collections-folder-order.test.tsx` 覆盖 A/B/根目录切换、重启持久化、键盘调整与焦点、规则切回手排、筛选防护、写失败回退、切号与目录切换的迟到提交隔离、移入移出、标题工具栏同排结构、长名称、搜索清空/取消、窄屏顶部标题插槽唯一标题与更多菜单整理/全局搜索入口、根目录排序/新建/更多入口。

## 改前问题样本

- 存储空间每项独立大卡，窗口较窄时明细纵向堆叠；基线截图由独立会话记录，本 PR 只负责改后行为与共享入口。
- R37 改前样本：音乐库歌曲/下载/分 P 行使用叠卡或不同内边距与间距，手机热区不足 44；歌单与收藏卡片间距不一致，桌面卡片标题与更多操作重叠。改后由上面的共享行几何与回归守护。
- R38 改前样本：根目录缺少排序入口，A/B 文件夹标题独占一行、工具栏另起一行，手机页面标题对所有文件夹显示通用「收藏夹」；改后由上面的标题工具栏、根目录排序入口、手机页框名称和回归守护覆盖。

## R41 官方控件注册与播放上下文

- 类型化注册表：`src/features/visual/controlRegistry.ts` 集中登记 `VISUAL.hostControls` 对应官方原子控件及旧别名，公开用途、受限参数（仅允许有长度限制的 `label`）、稳定 `data-focus`、能力与真实可用动作；`layout.ts`、`VisualHostControl`、`layoutViewHelpers`、`VisualWidgetRuntime`、`widgetRuntime` 不再各自维护动作/能力别名表。`resolveHostControlAvailability` 按当前曲目、时长、回调与授权计算可执行动作，回调或授权不足时不虚报能力。
- 真实接线：`VisualLayoutView` 用受信区域计划解析旧外部布局、内置布局、区域回退和安全控条；宿主绑定只接受 `host`/`builtin` 来源且引用须经注册表校验，组件引用 `host/controls/*` 校验后渲染，未知引用忽略。宿主专有歌词内容只由 `lyrics` 或类型化 `slots` 提供，插件布局/小组件声明无法伪造宿主来源或截获宿主插槽。无插件冷启动可用 `VisualSurfaceLayout` 经 `resolveVisualSurfaceLayout` 装配内置默认，复用 `VisualLayoutView`。
- 播放上下文与进度：`visualPlayback` 顶层只订阅结构状态，进度和音量由组件局部订阅；播放命令为树外模块命令，实时与预览隔离，预览不调用真实 store、不触发订阅或回调。`PlayerProgress` 与 `VisualHostControl` 共用 `PlaybackProgressBar`/`ChapterSeekRange`，共享章节预览、拖动预览、取消与单次提交；手势按真实播放会话标识与当前队列出现项在按下时捕获，提交时直接读取最新宿主会话，同曲重播、A-B-A、取消、丢捕获、卸载、新拖动与旧松手不会写入新会话，指针、触摸与键盘共用同一规则，大屏/歌词视频全屏进度和布局小组件沿用同一会话身份；节点使用稳定 key，无关控件替换/进度更新不重建宿主插槽、焦点或时钟。
- 挂载信息与回归：`VisualLayoutView` 的 `onMountInfo` 输出实际挂载区域、控件、插槽、小组件、能力、动作、安全控条与跳过的可选区域，供 R44 故障恢复与挂载检查消费。新增 `tests/r41-visual-control-registry.test.tsx` 覆盖冷启动内置默认、旧外部布局与兼容引用、预览隔离、回调/权限不足、权限撤销与切号、无关控件替换下的聚焦/时钟/局部订阅、共享章节与取消手势、同曲重播/A-B-A/实时会话提交隔离、触摸/取消/丢捕获/卸载/键盘/旧松手回归、挂载信息和安全回退；既有 R33/R29 视觉控件回归继续通过。

## R42 完整/紧凑/歌词播放页区域迁移

- 真实内置布局树：`scripts/plugins/contracts.mjs` 的 `player`/`lyrics` 内置文档按旧页真实结构登记顶部（`player.back`、`player.actions`）、专辑区（`player.cover`、`player.title`）、歌词内容（`player.lyrics`）、歌词舞台装饰（`player.overlay`）与底部播放栏（`player.collapse`、`player.favorite`、`player.mode`、`player.transport`、`player.lyrics_toggle`、`player.queue`、`player.progress`、`player.accessory`、`player.toolbar`、`player.volume`、`player.commands`）；`compact-player` 保留 `player.previous`/`player.primary`（受保护 `playPause`）/`player.next`，并在曲目信息区提供 `player.favorite`、`player.meta_actions`。`controlRegistry.ts` 登记对应类型化宿主插槽，仅接受宿主传入的受信节点；空插槽仍登记官方能力，避免安全控条重复挂载。
- 旧页等价排版：`App.tsx` 通过同一 `resolveVisualSurfaceLayout` 解析内置默认、显式默认、派生布局与旧完整外部布局，并保持 `compact-player → player`、桌面 `lyrics → player` 候选顺序与 `off` 安全回退内置；同一稳定 `LyricsView` 宿主向同一 `VisualLayoutView` 提供拆分槽（顶部、返回、曲目信息、喜欢、操作、工具栏、封面、歌词、歌词舞台装饰），内置与经真实契约验证基底的派生布局共用原 DOM 类名/属性/引用映射（`.lyrics-view`、`.lyrics-topbar`、`.lyrics-album-pane`、`.lyrics-track-meta`、`.player-dock`、`.dock-center`、`.dock-controls`、`.dock-tools` 等），区域包装使用 `display:contents` 保留原盒树、栅格区域与交互选择器；复用旧顶部、封面/视频舞台、曲目信息、歌词滚动、底部播控、进度、音量、`lyrics-dock-actions` 与 `ExtensionCommands` 组件和样式，不新增默认外观按钮或重复控件。桌面沉浸页、宽屏平板 `app-shell` 沉浸页与紧凑页分别维持原外部容器、安全区和 dock 定位；桌面窄窗、深色、玻璃与无模糊沿用现有主题规则。所有布局传递章节，布局替换不重建视频与时钟。
- 旧插件与选择链：不存在旧整页回退分支；旧完整外部布局走同一 `VisualLayoutView` 与 `LyricsView` 宿主，但只接收歌词内容槽，不注入内置页面节点类名/材质与底部插槽，其布局区域继续渲染通用宿主控件、安全控条补齐缺失能力，保持旧完整布局能力。内置与派生基底的呈现/材质由真实契约验证的基底身份判定，不依赖引用字符串前缀；派生布局仍按插件会话与授权校验，授权失效时不挂载宿主插槽和命令。内置默认页不再显示设计给插件布局的「自定义/恢复默认」安全操作按钮；歌词区被合法 widget 绑定时优先渲染该 widget，`host/slots/*` 及小组件内部宿主插槽调用被拒绝。
- 样式与兼容：新增内置页作用域样式仅恢复旧页几何（桌面网格、移动安全区、紧凑页底部控件与音量、窄窗桌面 dock、宽屏平板 dock、全屏视频与歌词舞台叠层）；独立歌词窗、常驻播放栏、迷你窗和大屏入口未改。生成契约、共享夹具、Rust `VISUAL_JSON`、`PROTOCOLS.md` 与 `m5-compat-lock.json` 同步更新；回归见 `tests/r42-player-layout-migration.test.tsx` 与 `tests/r42-lyrics-layout-slots.test.tsx`。
- 紧凑页外露、触控与手势：`.mobile-player-surface` 将 `.immersive-backdrop` 置底到布局内容之下（`z-index:-1`、保留 `pointer-events:none`），外部完整布局与内置默认不再被背景遮挡，桌面歌词面/宽屏移动外层/大屏背景维持原层级。紧凑移动播放面的通用宿主控件、内置返回/音量/顶栏操作/喜欢与插件布局自定义/恢复按钮统一至少 44×44 CSS px，保留图标外观、主题、安全区、排版与原生控件；内置紧凑主播放按钮同步 44×44。`prepareWidgetControls` 按值域保留同 widget 对同一动作声明的旋转与横向拖动手势，由现有 `RatioGestureControl` 同一实例渲染，避免重复控件与重复命令；值域不同的动作仍分离，不引入插件 ID 分支，旧迷你附件与授权/会话校验不变。回归补充在 `tests/r42-player-layout-migration.test.tsx`。
- 宿主交互面板提取：`LyricsView` 的评论、章节、歌词/歌曲信息编辑、倍速、提示等宿主交互面板不再放入可移除的 `player.overlay` 槽，也不依赖布局树中任何 `player.view` 节点的位置或裁切；它们由 `LyricsView` 渲染在布局面之外的宿主交互层（`.lyrics-view.lyrics-host-layer`，与布局面同级、`inert`/显隐跟随页面、面板接收指针事件），复用既有 `.lyrics-view` 定位、安全区、层级与手势上下文，外部布局伪造或裁切 `player.view` 也不影响面板。`player.overlay` 只保留可替换或移除的歌词舞台装饰。真实继承 `builtin/player@1` 并 `remove`/`hide` `player.overlay` 时，入口仍能打开、关闭并返回评论与编辑面板，面板始终保持单实例；空布局同样只挂载一个宿主交互层。角色扫描跳过隐藏区域并用声明检查阻止封面模式的回退显示重新补回隐藏标题或封面。回归补充在 `tests/r42-lyrics-layout-slots.test.tsx`。
