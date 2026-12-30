# BiliMusic Desktop · 全仓逻辑、架构与跨端交互系统审计报告

2026-12-30 ｜ 审计基准 [`076df274`](https://github.com/licpp/BiliMusic-Desktop/commit/076df274c4076e265e619e29aa1729fce99dcba1)（[#452](https://github.com/licpp/BiliMusic-Desktop/issues/452) 全部 14 个修复 PR 合入后） ｜ 另见 [报错分级引导与诊断反馈闭环专项审计报告](./error-guidance-audit.md)

**审计范围**：在 M17–M23（[m17-m23-audit.md](./m17-m23-audit.md)）与 R25–R59（[r25-r59-audit.md](./r25-r59-audit.md)）历史问题全部修复合入后，对全仓五大业务域（**播放/队列与多端原生音频桥接**、**B 站数据源/云同步/SQLite 存储/离线下载与本地音乐**、**主界面交互/快捷键与桌面窗口生命周期**、**大屏车机版与移动端触控体验**、**插件运行时/视觉编排引擎/MCP 与安全边界**）进行全量源码级深度排查。

本报告共收录 **48 项已逐行核验的存量问题**（**20 项逻辑与功能 Bug**、**13 项架构/性能/安全设计问题**、**15 项交互与体验问题**，含 **High 22 项 / Medium 23 项 / Low 3 项**）及 **1 项远端 macOS `ios` CI 残留测试时序抖动（`CI-RES-1`）**。报错文案、用户自救入口与带诊断反馈体系详见姐妹篇 [error-guidance-audit.md](./error-guidance-audit.md)。

---

## 零、远端 CI 残留测试抖动（`CI-RES-1`）

### CI-RES-1 [Medium]：`ios`（`macos-15`）并行全量测试下 macOS 原生悬浮滚动条淡出动画偶发污染 `metadata-dialog-layout` 截图比对
- **代码定位**：[tests/metadata-dialog-layout.test.mts:80-104](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/tests/metadata-dialog-layout.test.mts#L80-L104)
- **触发条件与根因**：`main` 构建 Run `52689261420` 中 `checks`、`checks-windows`、`car-engine`、`android` 与三端安装包全部通过，仅 `ios` Job 在高 CPU 争用下（单测耗时 7.4s）偶发报 `The player dock obscures the metadata footer`。第 83 行 `.last().click()` 触发滚动后才在第 89 行注入 `.metadata-editor-content::-webkit-scrollbar{display:none}`，此时 macOS Chromium 合成器线程上的原生 `NSScrollerStyleOverlay` 滚动条淡出动画已启动，恰好跨越第 95 行 `withDock` 与第 100 行 `withoutDock` 两次截图之间造成像素差异。
- **验收条件**：在第 80 行样式挂载后（任何滚动发生前）同时对 `.metadata-editor-content, .metadata-match-results` 注入 `scrollbar-width: none` 与 `::-webkit-scrollbar { display: none }`，从源头禁止原生悬浮滚动条绘制；本地高并发连跑 10 次零抖动。

---

## 一、逻辑问题与功能 Bug（`L-01` ~ `L-20`）

### 1.1 曲库、账号、本地备份与下载（`L-01` ~ `L-06`）

#### L-01 [High]：`我喜欢` 与 `已收藏` 在 Rust 仓储层被硬编码截断为 500 首（而云同步与歌单容量支持 5,000–10,000 首）
- **代码定位**：[src-tauri/src/interface/commands.rs:96-111](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/interface/commands.rs#L96-L111)、[src-tauri/src/infrastructure/repositories/library.rs:235-253](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/repositories/library.rs#L235-L253)、[library.rs:270-284](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/repositories/library.rs#L270-L284)、[src/features/library/LibraryView.tsx:112](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/library/LibraryView.tsx#L112)
- **触发条件与根因**：`library_tracks` 对 `saved_only`（`音乐库 → 已收藏`）与 `favorites_only`（`我喜欢`）均固定传入 `500` 且仓储内部 `limit.clamp(1, 500)`；与此同时云同步模型允许 5,000 首收藏与 10,000 条歌单曲目。用户收藏或导入超过 500 首歌后，第 501 首及更早曲目在列表、前端列表搜索、“播放全部”、多选操作以及 MCP/插件 `saved` 查询中静默丢失，且无任何分页或截断提示。
- **验收条件**：解除 `LibraryRepository::list` 与 `saved` 的 500 硬上限（对齐同步/歌单容量上限如 `10,000`），补充 >500 首曲库读取、搜索与全量播放回归测试。

#### L-02 [High]：本地备份导入/导出（`local_data`）漏掉导入歌单手动排序（`import-playlist-order:*`），且恢复后的听歌统计无法进入 WebDAV v2 同步
- **代码定位**：[src-tauri/src/sync/local_data/library.rs:152-162](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/sync/local_data/library.rs#L152-L162)、[local_data/library.rs:516-618](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/sync/local_data/library.rs#L516-L618)、[src-tauri/src/infrastructure/repositories/playlists.rs:203-212](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/repositories/playlists.rs#L203-L212)、[src-tauri/src/sync/statistics_v2.rs:335-348](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/sync/statistics_v2.rs#L335-L348)
- **触发条件与根因**：
  1. 导入歌单（`import:<uuid>`）拖拽排序存储在 `sync_info['import-playlist-order:import:<uuid>']`，`local_data` 未导出该字段，`Overwrite` 模式也未清理旧键，备份恢复后所有导入歌单排序全部回退为初始顺序。
  2. `restore_listening` 在 `Merge` 模式下遇到已存在的 `(source, month)` 直接跳过（未按分量取 `max`），且保存时 `owned = false`；若本地此前已初始化 `statistics-runtime`，`statistics_v2::capture` 仅采集 `b.source == own`，导致恢复的历史听歌统计永远不会上传至 WebDAV。
- **验收条件**：完整导出/覆盖清理/恢复 `import-playlist-order:*`；`restore_listening` 对既有 `(source, month)` 执行分量 `max` 合并并同步折入 `statistics_v2` 运行时文档。

#### L-03 [High]：`BilibiliProvider` 在登出或切换账号时未清空 `reqwest` Cookie `Jar`（`Arc<Jar>`）与 `search_session`
- **代码定位**：[src-tauri/src/infrastructure/providers/bilibili.rs:906-938](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/providers/bilibili.rs#L906-L938)、[bilibili.rs:1239-1263](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/providers/bilibili.rs#L1239-L1263)、[bilibili.rs:2153-2176](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/providers/bilibili.rs#L2153-L2176)
- **触发条件与根因**：`BilibiliProvider` 构建 `Client` 时绑定了 `.cookie_provider(Arc::clone(&cookies))`。`commit_session_cookie` 登出或切号时仅清空了内存缓存，未重置 `self.cookies` 与 `self.search_session`：登出为游客后请求仍自动附带旧会话下发的 `buvid3`/`buvid4`/`b_nut`/`sid`/`bili_ticket`；登录新账号时 `authenticated_get_with` 还会将旧 Jar Cookie 与新账号 Cookie 拼接发送，产生跨账号关联与风控隐患。
- **验收条件**：每次 `commit_session_cookie` 原子替换为全新 `Jar` + `Client` 并复位 `search_session = false`，补齐登出/切号后请求头无残留 Cookie 单测。

#### L-04 [High]：退出登录在 `logoutBilibili()` 获取后端同步锁前提前推进 `accountEpoch`，引发跨会话查询污染与搜索状态泄漏
- **代码定位**：[src/features/account/AccountControl.tsx:107-124](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/account/AccountControl.tsx#L107-L124)、[src-tauri/src/interface/account.rs:168-180](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/interface/account.rs#L168-L180)、[src/app/App.tsx:302-318](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/app/App.tsx#L302-L318)、[src/features/settings/FeedbackSettings.tsx:66-70](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/settings/FeedbackSettings.tsx#L66-L70)
- **触发条件与根因**：`logout()` 无确认提示即销毁播放并调用 `resetPlayerForAccount()`（推进 `accountEpoch` 到 `N+1`），随后 `logoutBilibili()` 在 Rust 侧等待 `sync.gate.lock().await`。等待期间 React 以新 epoch `N+1` 发出的查询实际命中仍处于登录态的旧账号数据库与 Cookie；若 `logoutBilibili()` 抛错，`finally` 仍派发 `'bilimusic-account-changed'`；此外 `App.tsx` 切号清理遗漏 `query` / `submittedQuery` / 新建歌单草稿，`FeedbackSettings.tsx:67` 跳转登录时丢失 `draft.operation`。
- **验收条件**：先完成 `logoutBilibili()` 再推进 `accountEpoch` 与清理播放/查询缓存；仅在成功路径广播 `'bilimusic-account-changed'`；切号清理顶部搜索词与临时弹窗状态，反馈跳登录保留完整 `draft`。

#### L-05 [Medium]：关联 B 站收藏夹刷新在整页失效/重复条目上误判截断，并将 `attr != 0` 的已失效视频当作正常曲目导入
- **代码定位**：[src-tauri/src/interface/linked_folders.rs:392-418](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/interface/linked_folders.rs#L392-L418)、[src-tauri/src/infrastructure/providers/bilibili.rs:308-325](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/providers/bilibili.rs#L308-L325)
- **触发条件与根因**：详见 [error-guidance-audit.md](./error-guidance-audit.md#e-01-high实机截图-1关联-b-站收藏夹因重复条目或-media_count-缓存漂移永久报收藏夹返回不完整请稍后刷新且无自救入口) `E-01`。`pull_video_pages` 对整页无效条目误触发 `stalled`、对重复 `bvid` 或 B 站 `media_count` 缓存偏差误触发 `truncated`，且未过滤 `video.attr != 0` 的 `"已失效视频"`。
- **验收条件**：统计整页原始返回推进避免假 `stalled`，兼容重复 `bvid` 与最后一页 `has_more == false` 时的 B 站 `media_count` 历史偏差，并将 `video.attr != 0` 计入 `unavailable`。

#### L-06 [Medium]：下载失败后点击“重试”在数据库中永久残留重复的 `failed` 行与孤儿 `download_options`
- **代码定位**：[src-tauri/src/infrastructure/repositories/downloads.rs:120-124](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/repositories/downloads.rs#L120-L124)、[downloads.rs:429-435](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/repositories/downloads.rs#L429-L435)、[src/features/downloads/DownloadsView.tsx:244-249](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/downloads/DownloadsView.tsx#L244-L249)
- **触发条件与根因**：失败记录的 `target_path` 保持为 `<dir>/.download-<uuid1>.part` 且 `list_with_tracks` 不向 `'failed'` 行返回 `download_options`；重试会新建 `uuid2`，下载完成后 `complete_row` 按 `(track_id, target_path)` 删除旧 `failed` 行，因新路径已是正式音频文件名，导致旧 `failed` 行与 `download_options` 永远无法被清理。
- **验收条件**：为 `'failed'` 行读取并复用已存 `download_options`，`complete_row` 成功后同步清除同 `track_id`（同输出目录）的历史 `'failed'` 记录及其 `download_options`。

---

### 1.2 播放引擎、多端原生输出与歌词（`L-07` ~ `L-12`）

#### L-07 [High]：macOS 全局音量快捷键（`volumeUp`/`volumeDown`）静默改写 Rust `desktop_output` 音量，导致 UI 滑块/静音状态失步并在切歌时被旧值覆盖
- **代码定位**：[src-tauri/src/global_shortcuts/macos.rs:169-201](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/global_shortcuts/macos.rs#L169-L201)、[src-tauri/src/desktop_output/controls.rs:29-51](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/desktop_output/controls.rs#L29-L51)、[src/features/player/playerStore.ts:1289](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/playerStore.ts#L1289)
- **触发条件与根因**：`desktop_output` 激活时 `controls::translate` 直接拦截 `"volumeUp" | "volumeDown"` 修改 Rust 侧 `Service.volume` 并阻止向主窗口发送 `"global-shortcut"`，而 `"desktop-audio-state"` 并不回传 `volume`。全部 UI 音量条与静音状态停在原值、偏好未持久化，且下一首前端点播时旧 `effectiveVolume` 立刻覆盖回快捷键修改前的音量。
- **验收条件**：从 `desktop_output/controls.rs::translate` 移除 `"volumeUp" | "volumeDown"`，统一走前端 `"global-shortcut"` → `playerStore.setVolume` 闭环同步 UI、静音解除、持久化与原生输出。

#### L-08 [High]：`desktop_output` 停止播放/切号时不清空系统媒体中心（SMTC / MPRIS / NowPlaying）与托盘，且播放中编辑歌曲资料不刷新系统媒体卡
- **代码定位**：[src-tauri/src/desktop_media.rs:107-147](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/desktop_media.rs#L107-L147)、[src-tauri/src/desktop_output/mod.rs:361-385](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/desktop_output/mod.rs#L361-L385)、[src-tauri/src/desktop_output/controls.rs:64-76](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/desktop_output/controls.rs#L64-L76)、[src-tauri/src/tray_player.rs:55](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/tray_player.rs#L55)
- **触发条件与根因**：`resetPlayerForAccount` 先把前端 `current` 置空（此时 `desktop_output::active()` 仍为 `true`，`desktop_media_update` 忽略前端清空请求），随后 `Service::stop()` 关闭 `active` 却不发布空 `MediaSnapshot`，导致登出后系统媒体控件与托盘残留上一账号曲目；播放中修改标题/歌手/封面也不更新 `Service.track` 与 `MediaKey`；空歌手在托盘渲染出 `"歌名 · "` 悬空分隔符。
- **验收条件**：`Service::stop()` 主动清空 `desktop_media` 快照；队列/元数据更新同步刷新 `Service.track` 展示字段并纳入 `MediaKey`；空歌手统一回退为 `"歌手未知"`。

#### L-09 [High]：开启睡眠定时后播放本地 `.ogg`/`.opus` 拒绝回退 Web `<audio>` 直接解码失败，且切回原生输出漏同步响度均衡并存在 HTMLAudio `pause` 事件竞态
- **代码定位**：[src/features/player/playerStore.ts:272-281](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/playerStore.ts#L272-L281)、[playerStore.ts:850-854](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/playerStore.ts#L850-L854)、[playerStore.ts:1146-1150](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/playerStore.ts#L1146-L1150)、[playerStore.ts:1207-1218](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/playerStore.ts#L1207-L1218)
- **触发条件与根因**：`playerStore.ts:1207` 用 `!previous.sleep.deadline && !previous.sleep.afterTrack` 阻断驱动切换，导致睡眠定时开启时 `.ogg`/`.opus` 被强行送入不支持该容器的 `desktop_output` 报错；Web `<audio>` 下改动的响度均衡开关在 `selectDesktopOutput(true)` 时未补发；`audio.pause()` 异步触发的 `'pause'` 回调未检查 `nativeOutput`，可将原生刚起播的状态打回 `'paused'`。
- **验收条件**：跨驱动切换迁移睡眠定时器而非阻断必需的编码回退；`selectDesktopOutput(true)` 同步下发当前响度配置；`bindAudioEvents` 的 `'play'`/`'pause'` 增加 `if (nativeOutput) return` 守卫。

#### L-10 [Medium]：片头片尾跳过（`trackTrim`）变更未触发 `desktop_output` 队列同步，`occurrences` 队列丢失 `bounds`，且片尾裁切 ≥4s 时跳过下一首预热
- **代码定位**：[src/services/trackTrim.ts:146-156](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/services/trackTrim.ts#L146-L156)、[src/features/player/playerStore.ts:2543-2553](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/playerStore.ts#L2543-L2553)、[src/features/player/nativeQueue.ts:20-40](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/nativeQueue.ts#L20-L40)、[src-tauri/src/desktop_output/mod.rs:459-481](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/desktop_output/mod.rs#L459-L481)
- **验收条件**：`playerStore` 订阅 `useTrackTrim` 变更并重发队列镜像；`occurrences` 条目按 `queueEntryId` 携带 `bounds` 与 `checkpointBinding`；Rust 预热剩余时间按 `service.end.unwrap_or(duration) - pos < 4.` 判定。

#### L-11 [Medium]：桌面悬浮歌词在查询异常或空曲目早退后永久锁死 `querying = true`，且 `merge_driver` 丢弃章节曲名与编辑后标题/歌手
- **代码定位**：[src/features/lyrics/floatingLyricsRuntime.ts:132-133](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/lyrics/floatingLyricsRuntime.ts#L132-L133)、[floatingLyricsRuntime.ts:212-240](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/lyrics/floatingLyricsRuntime.ts#L212-L240)、[src-tauri/src/floating_lyrics.rs:704-728](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/floating_lyrics.rs#L704-L728)
- **验收条件**：`floatingLyricsRuntime.ts::load` 在 `!id` 与 `finally` 分支确保复位 `querying = false` 并重新 `publish()`；`floating_lyrics.rs::merge_driver` 在同曲目下同步非空 `title` 与 `artist`。

#### L-12 [Low]：双语 LRC 同时间戳多行合唱译文被折叠到首行，且鸿蒙 `NativeQueue.resolved` 误按 `track.id` 去重删除重复队列项
- **代码定位**：[src/domain/lrc.ts:117-134](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/domain/lrc.ts#L117-L134)、[native/ohos-player/ohos/NativeQueue.ets:214-215](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/native/ohos-player/ohos/NativeQueue.ets#L214-L215)
- **验收条件**：`attachSupplementalLyrics` 在 `120ms` 容差窗口内优先将第 2 条同时间戳译文分配给紧邻未填充行；`NativeQueue.ets` 对齐 Android 按 `this.key(track)`（`queueEntryId`）去重。

---

### 1.3 更新器、视觉引擎、窗口生命周期与 MCP（`L-13` ~ `L-16`, `L-20`）

#### L-13 [High]：自动更新进入 `ready` 后若安装包被清理或校验失败，重检更新、重新下载与缓存清理全部死锁
- **代码定位**：[src-tauri/src/infrastructure/update_install.rs:58-68](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/update_install.rs#L58-L68)、[update_install.rs:359-362](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/update_install.rs#L359-L362)、[update_install.rs:469-470](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/update_install.rs#L469-L470)、[src/services/updates.ts:39-40](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/services/updates.ts#L39-L40)、[updates.ts:107-110](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/services/updates.ts#L107-L110)
- **触发条件与根因**：安装阶段 `verify_file` 失败（如 Android 缓存 APK 被系统清理或校验不通过）时，Rust 未清除 `session.path` / `session.bytes`，前端 `catch` 也退回 `phase: 'ready'` 而非 `'idle'`。此后 `checkUpdates()` 因 `phase !== 'idle'` 拒绝执行、`UpdateState::check` 与 `app_download_update` 因 `session.path.is_some()` 不验 `is_file()` 直接短路、`clear_cache` 也拒绝清理，用户只能强杀应用。
- **验收条件**：校验/读取安装包失败或发现 `session.path` 文件缺失时清空 `session.path`/`bytes` 并回退前端至 `'idle'`，允许立即重新检查与下载。

#### L-14 [High]：视觉布局异常兜底“恢复内置”（`restoreVisualBuiltinPreference`）未清除继承的 `global` 调整、`optionParams` 隐藏规则与 `buttonBindings`
- **代码定位**：[src/features/visual/VisualLayoutView.tsx:1161-1171](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/visual/VisualLayoutView.tsx#L1161-L1171)、[src/features/visual/host.ts:1020-1059](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/visual/host.ts#L1020-L1059)、[src/features/visual/composition.ts:756-772](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/visual/composition.ts#L756-L772)
- **触发条件与根因**：触发 `VisualRecoveryControls` / `VisualLayoutFatalRecovery` 后点击“恢复内置”传入 `target: "layout:<surface>"`，`clearScopedDraftLayoutState` 仅删除 `device` 作用域下的 `layouts` 与 `adjustments`，既未屏蔽 `global` / `platform:deviceClass` 作用域链上继承的 `builtin/<surface>` 损坏调整，也未清理 `optionParams`（可继续隐藏关键区域）与 `buttonBindings`。
- **验收条件**：对目标平面恢复内置时沿 `visualAdjustmentScopeChain` 屏蔽或清除继承调整，并同步清理该平面关联的 `optionParams`、`instanceParams` 与 `buttonBindings`。

#### L-15 [High]：播放搭配编辑器拖动滑块冲毁 50 步撤销历史、“应用”后撤销/重做基线错位、异步预览加载期修改选项被静默丢弃
- **代码定位**：[src/features/settings/useCompositionEditor.ts:516-567](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/settings/useCompositionEditor.ts#L516-L567)、[useCompositionEditor.ts:1367-1368](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/settings/useCompositionEditor.ts#L1367-L1368)、[useCompositionEditor.ts:1498-1502](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/settings/useCompositionEditor.ts#L1498-L1502)、[src/features/settings/PlayerCompositionSettings.tsx:909-946](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/settings/PlayerCompositionSettings.tsx#L909-L946)
- **验收条件**：连续滑块/颜色输入按手势事务合并撤销历史；`applyDraft` 同步重置 `past`/`future` 基线；`!preview.fresh` 期间不静默吞掉用户点击（禁用控件或基于当前草稿目录落盘）。

#### L-16 [High]：迷你播放器窗口生命周期三重缺陷：启动恢复页被困在 `480×72` 窄条、无托盘 Linux 点隐藏变无头孤儿进程、最大化进入迷你模式后丢失还原尺寸
- **代码定位**：[src-tauri/src/mini_player.rs:47-124](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/mini_player.rs#L47-L124)、[src/features/player/MiniPlayer.tsx:246-249](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/MiniPlayer.tsx#L246-L249)、[src/main.tsx:83-93](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/main.tsx#L83-L93)
- **验收条件**：在 Rust `setup()` 中前置执行 `mini-player-restore.json` 恢复（确保 `RecoveryShell` 同样恢复正常窗口大小且无首屏跳变）；`MiniHideButton` 走统一 `close_main` 托盘/关闭策略；`mini_player::restore` 在 `normal.maximized || normal.fullscreen` 时不先把最大化工作区尺寸写入普通窗口大小。

#### L-20 [Medium]：内置 MCP 工具将本地音乐曲目误报为 B 站视频且非法分页游标触发内部错误；`cloud-sync` 服务端并发会话过期误返 HTTP `412` 且漏校验日期键
- **代码定位**：[src/features/mcp/dispatch.ts:32-34](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/mcp/dispatch.ts#L32-L34)、[dispatch.ts:80-89](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/mcp/dispatch.ts#L80-L89)、[src/features/mcp/hostBridge.ts:58-97](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/mcp/hostBridge.ts#L58-L97)、[cloud-sync/store.mjs:43-46](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/cloud-sync/store.mjs#L43-L46)、[cloud-sync/statistics.mjs:25-52](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/cloud-sync/statistics.mjs#L25-L52)
- **验收条件**：`plainTrack` 对 `isLocalTrack` 输出 `source: {provider: 'local'}`，视频搜索 `cursor` 严格校验 `1..=1000` 正整数并透传 `AbortSignal`；`PgStore.write` 在会话失效时抛 `ApiError(401)`，`cloud-sync/statistics.mjs` 对 `day_plays`/`daily_plays` 外层键统一校验 `YYYY-MM-DD`。

---

### 1.4 大屏/车机版与低版本 WebView 兼容（`L-17` ~ `L-19`）

#### L-17 [High]：非移动桌面环境运行大屏版（`LargeSleep`）点击定时暂停必报错失败
- **代码定位**：[src/large-screen/Sleep.tsx:4-26](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/large-screen/Sleep.tsx#L4-L26)、[src/features/player/SleepTimer.tsx:19-24](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/SleepTimer.tsx#L19-L24)
- **触发条件与根因**：`LargeSleep` 硬编码调用 `controlMobileAudio`，在桌面大屏版（`tauri.large-screen.conf.json`）下请求不存在的 `plugin:android-player|control`。
- **验收条件**：对齐 `SleepTimer.tsx` 按 `isMobile ? controlMobileAudio(...) : controlDesktopSleep(...)` 分发。

#### L-18 [High]：大屏/车机版 `EntryList` 播放队列“加入歌单…”与插件 `workspace.open` / `workspace.showActions` 导航事件静默无响应
- **代码定位**：[src/large-screen/LargeScreenApp.tsx:418-425](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/large-screen/LargeScreenApp.tsx#L418-L425)、[LargeScreenApp.tsx:571](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/large-screen/LargeScreenApp.tsx#L571)、[src/features/player/EntryList.tsx:110](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/EntryList.tsx#L110)、[src/features/plugins/workspace.ts:328-353](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/plugins/workspace.ts#L328-L353)
- **验收条件**：`LargeScreenApp` 消费 `useTrackActions.adding` 弹出 `<LargePlaylistPicker>`，并监听 `EXTENSION_NAVIGATION` 映射至大屏账号/搜索/歌单/合集路由。

#### L-19 [High]：车机 Chromium 66 / Safari 13 / iOS 15.0–15.4 缺失 `inert` 属性同步、`String.prototype.replaceAll` 与 `Element.prototype.toggleAttribute` 垫片
- **代码定位**：[src/shared/runtimeCompatibility.ts:1-98](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/shared/runtimeCompatibility.ts#L1-L98)、[src/shared/overlayStack.ts:74-82](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/shared/overlayStack.ts#L74-L82)、[src/shared/MobilePage.tsx:22](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/shared/MobilePage.tsx#L22)、[src/features/settings/ListeningBars.tsx:71](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/settings/ListeningBars.tsx#L71)、[src/features/plugins/Contributions.tsx:331](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/plugins/Contributions.tsx#L331)
- **触发条件与根因**：在不支持原生 `HTMLElement.prototype.inert`（Chrome 102+ / Safari 15.5+）与 `toggleAttribute`（Chrome 69+）的引擎上，`overlayStack.ts` 与 `MobilePage.tsx` 设置 `.inert = true` 不会写入 DOM `[inert]` 属性，导致依赖 `el.closest('[inert]')` 的车机焦点管理与移动端遮罩点击隔离完全失效；`ListeningBars.tsx` 等调用 `.replaceAll`（Chrome 85+ / Safari 13.1+）在目标引擎抛 `TypeError`。
- **验收条件**：在 `runtimeCompatibility.ts` 补齐 `replaceAll`、`toggleAttribute` 及 `HTMLElement.prototype.inert` 属性反射垫片，并在 `verify-frontend-build.mjs` 增加静态守卫。

---

## 二、架构、性能与安全设计问题（`D-01` ~ `D-13`）

| 编号 | 级别 | 模块 | 设计问题与源码定位 | 改进方案与验收边界 |
| --- | --- | --- | --- | --- |
| **D-01** | **High** | `MediaProxy` / 原生输出 | [media_proxy.rs:88,116,373-385](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/media_proxy.rs#L373-L385) 使用单调时钟 `Instant::now() + 6h` 判定路由有效；系统盒盖休眠期间 `Instant` 停走，且 B 站 CDN `?deadline=` 仅约 2 小时挂钟有效期，唤醒或久停续播时 `owns_audio_route` 误判有效导致 `403` 中断。 | 改用 `SystemTime` 并解析上游 URL `deadline`（扣除 120s 安全余量）取较小值作为 `expires_at`。 |
| **D-02** | **High** | 多端队列镜像 | [nativeQueue.ts:14-32](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/nativeQueue.ts#L14-L32) 与 [iosAudio.ts:93](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/iosAudio.ts#L93) 调用 `sourceTrack` 剥离导入歌单目录展示元数据（`importedPresentation`），导致 iOS 锁屏/灵动岛/CarPlay、Android 通知栏及桌面 `occurrences` 队列回退成原始 B 站视频名。 | 保留镜像曲目的目录展示字段与 `importedSourceMetadata`；[advance.rs:241](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/desktop_output/advance.rs#L241) 仅合并队列绑定字段而不整条覆盖 `self.track`。 |
| **D-03** | **High** | 鸿蒙后台播放 | [PlayerPlugin.ets:319-328,1060-1066](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/native/ohos-player/ohos/PlayerPlugin.ets#L1060-L1066) 在 `AVPlayer` 报错或 12s 卡顿时直接置为 `error` 并停止后台长时任务，缺少 Android/iOS/Desktop 均具备的后台音源过期单次重解析续播。 | 对齐 Android `PlaybackService.kt::recover`，熄屏下对在线 B 站曲目执行一次 `refresh: true` 原进度重解析。 |
| **D-04** | **High** | 云同步 / SQLite | [sync/mod.rs:262-334](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/sync/mod.rs#L262-L334) 与 [sync/storage.rs:299-336](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/sync/storage.rs#L299-L336) 在全局库锁内执行 `2N+1` 次逐曲 SQL 查询及双次全量快照 JSON 序列化；[playlists.rs:95-101](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/repositories/playlists.rs#L95-L101) 为取首曲封面物化整张导入歌单。 | 改为批量 `SELECT` tracks/lyrics，`sync_status` 放入 `spawn_blocking` 并消除重复序列化；歌单列表仅查重排首曲封面。 |
| **D-05** | **High** | 插件安全边界 | [plugin_io.rs:341-350,564-634](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/interface/plugin_io.rs#L564-L634) 的 `extension_read_file` / `extension_write_file` / `extension_http` 信任渲染层直传路径与 `scope`，缺少 Rust 侧文件对话框租约与 `pending_owner` 校验（且 `symlink_metadata` 误拒合法软链接文件）；[plugins.rs:107-181](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/interface/plugins.rs#L107-L181) 4 个管理命令漏 `check_main`。 | Rust 侧签发文件对话框租约并在 `extension_http` 校验 `pending_owner` 与注册表授权 `scope`；`plugins.rs` 补齐 `check_main(&window)?`。 |
| **D-06** | **Medium** | 后台同步调度 | [backgroundSync.ts:29-71](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/services/backgroundSync.ts#L29-L71) 每 1 秒无单飞保护调用 `sync_background`，[background.rs:248-291](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/sync/background.rs#L248-L291) 每秒反复加库锁并读盘。 | 前端增加单飞合并，Rust 对 `'tick'` 先检查内存 `scheduler` 到期时间再决定是否加锁读库。 |
| **D-07** | **Medium** | B 站 WBI 签名 | [bilibili_wbi.rs:4-60](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/providers/bilibili_wbi.rs#L4-L60) `wbi_salt` 零缓存、误用 `Stage::Search` 导致搜索限流级联拖垮推荐/UP 主页，且 `wbi::signed_query` 漏剥离 `[!'()*]`。 | 增加会话级 WBI 缓存（切号/签名失败失效），改走 `Stage::Account`，并在 `signed_query` 统一过滤 `[!'()*]`（同时将视频搜索升级至 WBI 签名端点）。 |
| **D-08** | **Medium** | MCP 自动恢复 | [mcp.ts:74-89](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/services/mcp.ts#L74-L89) 开机自动恢复调用 `mcpStart` 生成新随机 Token 后直接丢弃，导致外部 MCP 客户端每次重启均 `401`；切号使 Token 失效后设置页仍仅显示“监听中”。 | 在应用受保护数据区持久化账号绑定 MCP 凭证（不在 `mcp_status` 明文暴露，支持手动轮换），切号失效时显式提示重新生成。 |
| **D-09** | **Medium** | 移动端片头片尾 | [trackTrim.ts:196-237](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/services/trackTrim.ts#L196-L237) 与 [nativeQueue.ts:105-112](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/nativeQueue.ts#L105-L112) 仅向 `desktop-output` 下发 `bounds`，手机熄屏 WebView 挂起后后台切歌无法跳过片头片尾。 | 向 Android / iOS / HarmonyOS 原生队列同步 `bounds` 并在原生播放器内执行起播跳片头与到点切歌。 |
| **D-10** | **Medium** | 60fps 视觉动效 | [executor.ts:349-368,525-537](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/visual/executor.ts#L525-L537) 循环动效禁用合成器直跑而改为每帧主线程改 `waapi.currentTime` + 全轨道采样；[drawingPixi.ts:97-117](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/visual/drawingPixi.ts#L97-L117) 每帧清空重建静态矢量网格。 | `playFrom=0, playTo=1, loop=true` 启用原生 WAAPI `iterations: Infinity` 并跳过已托管属性采样；Pixi 静态几何按样式签名缓存。 |
| **D-11** | **Medium** | 桌面快捷键与托盘 | [global_shortcuts.rs:215-220](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/global_shortcuts.rs#L215-L220) Windows 热键未直通 `desktop_output::command`；[WindowCloseSettings.tsx:19](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/settings/WindowCloseSettings.tsx#L19) 用 `/Windows/` 隐藏了 Linux 已实现的托盘关闭设置。 | Windows `WM_HOTKEY` 对齐 macOS 优先直通 `desktop_output::command`（除音量外）；向桌面 Linux 暴露关闭到托盘选项。 |
| **D-12** | **Medium** | 大屏跨版本一致性 | [large-screen/main.tsx:25-43](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/large-screen/main.tsx#L25-L43) 未引入 `safe-area.css` 导致 `safeAreaPlugins` 空转；[LargeScreenApp.tsx:219-238](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/large-screen/LargeScreenApp.tsx#L219-L238) 暂停态常亮不释放；[large-screen/Settings.tsx:73](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/large-screen/Settings.tsx#L73) 桌面端误渲染状态栏歌词假开关。 | 大屏接入 `--safe-area-*`、复用共享 `useKeepScreenAwake`、用 `isMobile && !isIOS` 门控 `<SystemTitleLyricsSettings />`。 |
| **D-13** | **Low** | 状态解耦与存储统计 | [App.tsx:181-599](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/app/App.tsx#L181-L599) 顶层耦合 40+ 状态且全仓存在 5 套独立列表搜索实现；[storage.rs:33-53](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/interface/storage.rs#L33-L53) 仅统计当前账号下载体积但统计所有账号数据库体积。 | 下沉搜索输入与新建歌单局部状态，统一复用 `<ListSearch>`；`storage_overview` 跨所有账号库汇总离线下载占用。 |

---

## 三、交互、焦点与用户体验问题（`U-01` ~ `U-15`）

1. **`U-01` [High] 搜索框与表单输入框按 `Escape` 穿透触发全局退页/关抽屉，且列表搜索漏判中文输入法 `isComposing`**
   - **定位**：[windowShortcuts.ts:70-77](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/app/windowShortcuts.ts#L70-L77)、[SearchField.tsx:95-101](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/search/SearchField.tsx#L95-L101)、[ScopedSearchField.tsx:33-36](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/search/ScopedSearchField.tsx#L33-L36)、[ListSearch.tsx:78-83](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/shared/ListSearch.tsx#L78-L83)、[CollectionsView.tsx:292-302](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/collections/CollectionsView.tsx#L292-L302)
   - **验收**：所有输入框 `onKeyDown` 先判断 `event.nativeEvent.isComposing`；焦点在非弹窗输入控件内按 `Escape` 优先关闭下拉建议、清空或失焦，而非触发 `bilimusic-back` 退出当前详情页或关闭播放队列抽屉。

2. **`U-02` [High] 曲目“多选模式”与“拖拽排序模式”未注册到返回栈，按 `Escape` 或手机返回键直接退出整个歌单页或队列抽屉**
   - **定位**：[useTrackSelection.tsx:19-47](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/library/useTrackSelection.tsx#L19-L47)、[useOrganizer.tsx:44-74](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/shared/useOrganizer.tsx#L44-L74)、[App.tsx:924-988](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/app/App.tsx#L924-L988)
   - **验收**：可见的多选态（`selecting`）与排序态（`organizer.editing` / `queueSorting`）优先消费 `bilimusic-back` 退出编辑态，不直接退页。

3. **`U-03` [High] 启动恢复页 `RecoveryShell` 在无边框桌面窗口下无拖动区与关闭/退出按钮，缺少“重置播放搭配”入口，且开启安全模式后冷启动仍闪烁故障插件主题色**
   - **定位**：[RecoveryShell.tsx:39-65,135-195](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/runtime/RecoveryShell.tsx#L135-L195)、[recovery.ts:163-192](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/runtime/recovery.ts#L163-L192)、[host.ts:723-729](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/plugins/host.ts#L723-L729)
   - **验收**：`RecoveryShell` 增加桌面顶部 `data-tauri-drag-region`、窗口控制与“退出应用”按钮（并预留 macOS 红绿灯安全区）；提供重置 `bilimusic.visual.state.v2` 与图标主题能力；开启安全模式同步清除 `bilimusic-extension-theme-boot` 并在运行态关闭残留声明式嵌入页。

4. **`U-04` [Medium] `CollectionDialog` 忽略 `dismissible={false}` 与 `closeLocked={true}`，任务提交中仍可被 `Escape` 或点击遮罩强行卸载**
   - **定位**：[CollectionDialog.tsx:148-179,214-256](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/shared/CollectionDialog.tsx#L148-L179)、[LocalMusicDialogs.tsx:174](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/library/LocalMusicDialogs.tsx#L174)、[FeedbackSettings.tsx:78-85](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/settings/FeedbackSettings.tsx#L78-L85)
   - **验收**：`CollectionDialog::requestClose` 对齐 `LargeDialog` 严格校验 `dismissible && !closeLocked`；反馈上传期间锁定误关。

5. **`U-05` [Medium] 曲目右键菜单遮罩吞掉二次右键且允许 `Tab` 焦点落入遮罩后方，`LibraryView` 读取失败态无“重试”按钮**
   - **定位**：[TrackActions.tsx:471-500](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/library/TrackActions.tsx#L471-L500)、[LibraryView.tsx:419](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/library/LibraryView.tsx#L419)
   - **验收**：`.track-menu-scrim` 处理 `onContextMenu` 重新定位目标行菜单，拦截 `Tab` 并补齐 `Home`/`End`；`LibraryView` 失败态提供重试入口。

6. **`U-06` [Medium] `StageScrollPreserver` 恢复后 2 秒内 `ResizeObserver` 强锁旧 `scrollTop`，抢占“回到顶部”与“定位当前播放”**
   - **定位**：[restoreScroll.ts:51-102](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/shared/restoreScroll.ts#L51-L102)、[ListBackToTop.tsx:37-54](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/shared/ListBackToTop.tsx#L37-L54)、[useLocateCurrentRow.ts:18-26](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/shared/useLocateCurrentRow.ts#L18-L26)
   - **验收**：所有程序化滚动入口先调用 `cancelStageScrollRestore`，并在用户拖动滚动条滑块时同步取消恢复循环。

7. **`U-07` [Medium] 文字缩放 `125%–150%` 下迷你播放器与移动端底栏文字溢出压住进度条，且后台虚拟列表行高缓存未失效**
   - **定位**：[mini-player.css:18-36](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/styles/mini-player.css#L18-L36)、[mobile.css:181](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/styles/mobile.css#L181)、[WindowedRows.tsx:273-274](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/shared/WindowedRows.tsx#L273-L274)
   - **验收**：`150%` 字号下迷你播放器与手机底栏不与进度条重叠；`WindowedRows` / `GalleryRows` 监听 `'bilimusic-text-scale'` 重测行高与列数。

8. **`U-08` [Medium] 静音状态下 4 处音量滑块/旋钮仍显示非零百分比，且 `100%` 静音时滚轮上滚无法恢复、`80%` 静音上滚一格直接跳至 `85%`**
   - **定位**：[DockVolume.tsx:8-15](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/DockVolume.tsx#L8-L15)、[CompactVolumeControl.tsx:34-41](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/CompactVolumeControl.tsx#L34-L41)、[MiniPlayer.tsx:194-201](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/MiniPlayer.tsx#L194-L201)、[VisualVolumeControl.tsx:58](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/VisualVolumeControl.tsx#L58)、[useVolumeWheel.ts:10-15](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/useVolumeWheel.ts#L10-L15)
   - **验收**：静音态统一展示 `0%` 与 `<VolumeX />` 切换，滚轮从 `muted ? 0 : volume` 平滑起步调节。

9. **`U-09` [Medium] 歌词页自动滚动与手动浏览在 4 条路径上互抢，且手机端惯性滚动中按停列表会误触发歌曲跳转（Seek）**
   - **定位**：[LyricsView.tsx:902-971,1633-1711](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/lyrics/LyricsView.tsx#L902-L971)
   - **验收**：滚动条拖动与键盘滚动均进入 `browsingLyrics`；`syncSpacers` 在浏览态不强跳当前行；校准歌词偏移（`biasOpen`）期间暂停 6s 自动归位；触屏按停惯性滚动时不触发 `seekLine`。

10. **`U-10` [Medium] 同步冲突界面直接渲染底层字段名（`overrideTitle` / `biasMs` / `bilibili:BV...`），且不可恢复父容器删除时点“全部保留本机”后合并按钮置灰无说明**
    - **定位**：[SyncConflicts.tsx:9-10,46-81](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/sync/SyncConflicts.tsx#L46-L81)
    - **验收**：映射全部同步协议字段中文名与可读对象标题，并对未能自动选中的冲突项给出明确提示。

11. **`U-11` [Medium] 批量下载队列仅存于前端易失内存（重启丢失），且暂停当前单曲会冻结后续所有等待下载曲目**
    - **定位**：[downloadBatch.ts:34-44,83-98](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/downloads/downloadBatch.ts#L34-L44)
    - **验收**：排队任务持久化至 SQLite 跨重启保留；暂停单曲不阻塞后续排队项自动开跑。

12. **`U-12` [High] 车机大屏版打开嵌入插件页时双 `.large-main` 导致方向键/旋钮焦点死锁，Chromium 66 下全局 3px 焦点环失效，且软键盘收起栏遮挡弹窗标题**
    - **定位**：[LargeScreenApp.tsx:311-363](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/large-screen/LargeScreenApp.tsx#L311-L363)、[focus.ts:149](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/large-screen/focus.ts#L149)、[large-screen.css:128-142,466-470](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/large-screen/large-screen.css#L128-L142)
    - **验收**：`focus.ts` 查询 `.large-main:not([hidden])`；补齐 Chromium 66 兼容的 `:focus` 3px 高亮环与 `aria-pressed` 纯色/rgba 回退；软键盘弹出时所有大屏浮层避让顶部 54px `.large-keyboard-bar`。

13. **`U-13` [High] iOS 左边缘侧滑返回兜底分支（`fallbackBack`）漏判横向滚动容器，滑动标签栏/表情栏/合集分栏时误触发退页**
    - **定位**：[mobileGestures.ts:236-245](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/shared/mobileGestures.ts#L236-L245)
    - **验收**：`fallbackBack` 同样校验 `!horizontallyScrollable(target, document.documentElement)`，不劫持横向滚动条。

14. **`U-14` [High] 播放搭配编辑器十六进制颜色输入框无法键盘输入/退格，且按钮绑定预览遮罩阻断键盘 `Tab` 选择且高亮框不随布局参数重测**
    - **定位**：[CompositionPanels.tsx:356-366](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/settings/CompositionPanels.tsx#L356-L366)、[CompositionPreview.tsx:591-684](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/settings/CompositionPreview.tsx#L591-L684)
    - **验收**：颜色文本框维护本地输入草稿态（失焦/回车提交合法值）；按钮绑定预览提供可聚焦无障碍槽位并监听容器 `ResizeObserver` 与参数变化重算高亮框。

15. **`U-15` [Medium] 插件权限展示缺少高风险等级标识、已装插件管理页隐藏权限作用域、无限制权限警示少于受限权限、`views.open` 裸露英文 `renderers`、取消必需权限主按钮误变为“重新安装”**
    - **定位**：[PluginPermissionDialog.tsx:50-82](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/plugins/PluginPermissionDialog.tsx#L50-L82)、[pluginPermissionScope.ts:5-18,64-82](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/plugins/pluginPermissionScope.ts#L64-L82)、[ExtensionsSettings.tsx:413-500](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/settings/ExtensionsSettings.tsx#L413-L500)
    - **验收**：展示 `high` 风险标签与完整已授权作用域、本地化 `renderers`、明确提示无范围限制的权限，并区分“缺少必需权限待授权”与“重新安装”。
