# BiliMusic Desktop · 报错分级引导、用户自救入口与诊断反馈闭环专项审计报告

2026-12-30 ｜ 审计基准 [`076df274`](https://github.com/licpp/BiliMusic-Desktop/commit/076df274c4076e265e619e29aa1729fce99dcba1) ｜ 另见 [全仓逻辑、架构与跨端交互系统审计报告](./full-system-audit.md)

**审计背景与设计准则**：从用户实机高频受阻的两个典型场景——**关联 B 站收藏夹报「收藏夹返回不完整，请稍后刷新」** 与 **千首歌单导入中断报「B 站返回了无法读取的响应」**——出发，系统排查全仓所有面向用户的错误分类、容错降级、交互引导与诊断反馈链路。

本专项确立全软件统一的 **三层报错处理准则**：
1. **用户能自己解决的问题（Self-Service）** → 明确告知原因，并在报错位置**直接提供一键解决入口**（如去完成安全验证、去登录、跳过异常单曲继续、仅保存可读取视频、查找替代音源、打开同步/离线设置）。
2. **用户不能一键解决、但有明确处理路径的问题（Guided）** → 明确告知**发生了什么、接下来该怎么做**（如高频保护预计几点几分恢复且可后台等待、检查网络或系统代理、付费/充电专享跳转 B 站原视频查看条件），杜绝“请稍后刷新”式无效兜圈。
3. **意料之外的程序或上游协议异常（Unexpected → 开发者接手）** → 后端自动采集**脱敏诊断记录（`Diagnostics`）**并在 `CommandError` 中关联 `operation` ID，报错位置统一提供 **「反馈此问题（附带诊断）」** 与 **「复制诊断信息」** 入口。

---

## 一、实机典型阻断报错的底层根因与引导缺陷（`E-01` ~ `E-02`）

### E-01 [High]（实机截图 1）：关联 B 站收藏夹因重复条目或 `media_count` 缓存漂移永久报「收藏夹返回不完整，请稍后刷新」，且无自救入口
- **代码定位**：[src-tauri/src/interface/linked_folders.rs:392-418](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/interface/linked_folders.rs#L392-L418)、[src/features/library/FavoriteFolderImport.tsx:248-329](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/library/FavoriteFolderImport.tsx#L248-L329)、[src/services/biliFavoriteImport.ts:44-100](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/services/biliFavoriteImport.ts#L44-L100)
- **底层 Bug 与交互问题**：
  1. **确定性数据偏差被误判为传输截断**：`pull_video_pages` 在最后一页（`!result.has_more`）强制要求 `videos.len() + unavailable >= expected`（`expected` 为收藏夹列表返回的 `media_count`，如 92）。但在真实 B 站收藏夹中：① 存在重复 `bvid` 时 `seen.insert` 返回 `false`，既不计入 `videos` 也不计入 `unavailable`；② B 站 `media_count` 缓存常包含已彻底清理或非视频资源，`/x/v3/fav/resource/list` 正常翻完最后一页仅返回 90~91 条；③ 若某一页 20 条全为失效资源，`videos.len() == before` 还会误触发 `stalled`。一旦命中上述任一情形，该收藏夹**每次重试均 100% 报错**。
  2. **错误引导把用户锁死在无效重试循环**：界面仅显示红字 `收藏夹返回不完整，请稍后刷新` 与 `重试所选` 按钮，既未说明实际读到了多少个可用视频、有多少失效条目，也未提供切换为「复制可读取视频为本地歌单」或「提交反馈（附带诊断）」入口。
- **验收条件**：
  - 修复 `pull_video_pages`：按每页原始返回条目数与游标变化判定真实 `stalled`（仅在 `has_more == true` 且返回空页或整页重复游标时判为分页异常），统计重复条目与 `video.attr != 0` 失效视频，允许正常翻完 `!result.has_more` 的收藏夹成功关联并记录 `unavailable_count`。
  - 若确实发生上游空页截断或鉴权/风控错误，在 `FavoriteFolderImport` 中按三层准则分别提供「前往 B 站验证 / 重新登录」、「改为复制可读取视频」或「反馈此问题（附带诊断）」。

### E-02 [High]（实机截图 2）：外部大歌单导入匹配因单曲零结果/字段异构或 HTML 验证页抛「B 站返回了无法读取的响应」，整批任务中断死循环且缺失验证/跳过/反馈入口
- **代码定位**：[src-tauri/src/infrastructure/providers/bilibili.rs:424-461](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/providers/bilibili.rs#L424-L461)、[bilibili.rs:1180-1188](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/providers/bilibili.rs#L1180-L1188)、[bilibili.rs:2269-2327](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/providers/bilibili.rs#L2269-L2327)、[src/services/playlistImport.ts:690-745](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/services/playlistImport.ts#L690-L745)、[src/features/library/ImportFavorites.tsx:461-613](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/library/ImportFavorites.tsx#L461-L613)
- **底层 Bug 与交互问题**：
  1. **`SearchData` / `SearchVideo` 反序列化脆弱性导致单曲拖垮整张千首歌单**：`SearchData.result: Vec<SearchVideo>` 仅标注 `#[serde(default)]`（不兼容 B 站零结果或过滤词返回的 `"result": null` / `"result": {}`），且 `SearchVideo` 的 `play`、`mid`、`num_results` 等字段未做宽容解析（单条脏记录即令整页 `Vec<SearchVideo>` 失败）。导入 1,149 首歌时只要第 46 首命中 `"result": null`，Rust 即抛 `ProviderError::UnexpectedResponse`（`B 站返回了无法读取的响应`），前端 `playlistImport.ts:692` 立即 `abort.abort()` 中断全批任务；用户点「继续导入」又重撞第 46 首形成死锁。
  2. **未签名旧搜索接口易触发 HTTP 200 HTML 风控页，且被误归为 `UnexpectedResponse`**：`bilibili.rs:1180` 调用未带 WBI 签名的 `/x/web-interface/search/type`，连续搜索数十次后若 B 站边缘网关返回 HTTP `200` 的 `text/html` 安全验证页，`response_json`（第 2293 行）因 JSON 解析失败直接报 `B 站返回了无法读取的响应`，丢失了风控验证语义。
  3. **`ImportFavorites` 进度页缺少自救与反馈按钮**：即使后端返回了 `bili_verification_required`（`job.biliPause`）或 `bili_auth_required`，`ImportFavorites.tsx` 也未渲染「前往 B 站完成验证」（`openBiliVerification`）或「去登录」按钮；遇到意外协议错误时也无「跳过异常曲目继续」与「反馈此问题（附带诊断）」按钮。
- **验收条件**：
  - `SearchData.result` 兼容 `null` / `{}` / 缺失，逐条宽容解析 `SearchVideo`（跳过单条损坏候选而非整页报错），并将搜索接口升级为带缓存 WBI 签名的 `/x/web-interface/wbi/search/type`。
  - `response_json` 检测 `Content-Type: text/html` 或风控拦截特征时归类为 `VerificationRequired`（触发可自救的验证入口），对真正的 JSON 结构不匹配记录脱敏诊断摘要（阶段、HTTP 状态码、顶层 `code`）。
  - `playlistImport.ts` 对单曲非全局限流/非鉴权异常支持隔离记录或一键「跳过当前异常歌曲继续导入」；`ImportFavorites.tsx` 完整接入三层报错操作按钮（去验证、去登录、跳过继续、带诊断反馈）。

---

## 二、全仓报错链路系统性短板（`E-03` ~ `E-06`）

### E-03 [High]：`commandErrorMessage()` 过早将结构化 `CommandError` 拍扁为纯文本，丢失错误码、恢复动作与诊断句柄
- **代码定位**：[src/services/userErrors.ts:15-27](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/services/userErrors.ts#L15-L27)、[src-tauri/src/interface/error.rs:6-73](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/interface/error.rs#L6-L73)
- **根因**：Rust 端 `CommandError` 已序列化 `code`、`retryable`、`retryAt`、`httpStatus`、`upstreamCode`、`stage`，但：① `ProviderError::UnexpectedResponse` 与未知 `Api { code, message }` 在 `CommandError::bilibili`（`error.rs:71`）中被笼统归为 `code = "provider_error"`；② `CommandError` 尚未携带 `operation: Option<String>` 诊断关联 ID；③ 前端各页面 `catch (e)` 立即调 `setError(commandErrorMessage(e))` 只存字符串（第 25 行还把 `^Bilibili 接口返回错误`、`数据解码失败` 等直接抹成 `'请求失败，请稍后重试'`），导致 UI 层彻底丧失渲染自救按钮或挂载诊断附件的能力。
- **验收条件**：在 `CommandError` 中区分稳定错误码（如 `bili_unexpected_response`、`bili_api_error`、`folder_incomplete` 等）并支持可选 `operation` 诊断 ID；前端新增结构化 `resolveUserError(error, context)` 模型保留错误分级、文案、推荐操作与诊断句柄，兼容既有 `commandErrorMessage` 纯文本调用点。

### E-04 [High]：`FeedbackProvider` 与 `Diagnostics` 基建已全局就绪，但除播放器 `PlaybackError` 外 95% 的业务报错面未打通“带诊断反馈”
- **代码定位**：[src/features/player/PlaybackError.tsx:21-79](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/player/PlaybackError.tsx#L21-L79)、[src/features/settings/FeedbackSettings.tsx:34-88](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/settings/FeedbackSettings.tsx#L34-L88)、[src-tauri/src/infrastructure/diagnostics.rs:22-82](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/infrastructure/diagnostics.rs#L22-L82)、[src-tauri/src/interface/feedback.rs:105-118](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src-tauri/src/interface/feedback.rs#L105-L118)
- **根因**：`App.tsx` 与 `LargeScreenApp.tsx` 根节点均已包裹 `<FeedbackProvider>`，且支持 `openFeedback({title, operation})` 自动拉取 `preview_feedback_diagnostic` 附件；但目前全仓仅 `PlaybackError.tsx` 与设置页自身使用了 `useOpenFeedback()`，且 `Diagnostics::Area` 尚缺 `Import` / `Catalog`（B 站目录与歌单导入）领域的异常落盘。
- **验收条件**：扩展 `Diagnostics` 覆盖导入/目录/同步/下载/更新的非预期错误（严格脱敏，不含 Cookie、搜索词明文或私有路径），并在触发第三层（意料之外）错误时生成 `operation` ID，点击报错横幅上的「反馈此问题」即可自动预填标题与该次失败的诊断记录。

### E-05 [Medium]：全仓主要业务视图缺少统一的三层可操作错误组件（`<ActionableErrorBanner />`）
- **涉及视图与当前断头提示**：
  1. **外部歌单导入 & B 站收藏夹导入/关联**（[ImportFavorites.tsx](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/library/ImportFavorites.tsx#L473)、[FavoriteFolderImport.tsx](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/library/FavoriteFolderImport.tsx#L300)、[SubscribedSeasonImport.tsx](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/library/SubscribedSeasonImport.tsx)）：缺去 B 站验证、重新登录、跳过单曲、带诊断反馈按钮。
  2. **搜索、UP 主/合集详情与评论**（[SearchView.tsx](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/search/SearchView.tsx#L273)、[CollectionDetail.tsx](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/collections/CollectionDetail.tsx)、[CommentsPanel.tsx](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/comments/CommentsPanel.tsx)）：触发风控验证（`bili_verification_required`）时仅显示文字「请前往 B 站完成验证」，未提供一键打开验证页按钮；非预期 `UnexpectedResponse` 无反馈入口。
  3. **资料库与歌单页**（[LibraryView.tsx:419](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/library/LibraryView.tsx#L419)、[PlaylistsView.tsx](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/library/PlaylistsView.tsx)）：`LibraryView` 数据库读取失败连「重试」按钮都没有，也无反馈/进入恢复指引。
  4. **离线下载、云同步与自动更新**（[DownloadsView.tsx](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/downloads/DownloadsView.tsx#L364)、[SyncSettings.tsx](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/settings/SyncSettings.tsx)、[UpdateSettings.tsx](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/settings/UpdateSettings.tsx)）：下载因「仅离线模式」开启、目标目录失效/无权限、音源下架失败时未提供对应自救按钮（关闭仅离线、重选下载目录、查找替代音源）；同步 `409`/非预期状态码提示“请反馈此状态码”却没有反馈按钮；更新校验失败无重新下载与反馈按钮。
  5. **大屏/车机版全局错误条与反馈入口**（[LargeScreenApp.tsx](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/large-screen/LargeScreenApp.tsx)、[LibraryImport.tsx](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/large-screen/LibraryImport.tsx)）：虽然根节点挂了 `<FeedbackProvider>`，但大屏报错与设置页缺少适配遥控器/触控的直达自救与诊断反馈按钮。
- **验收条件**：抽离共享 `<ActionableErrorBanner />`（支持 `role="alert"`、主自救动作按钮、次级重试/指引说明、第三层「反馈此问题」+「复制诊断」按钮，兼容桌面/移动/车机 `chrome66` 样式），并在上述全部核心错误面完成接入。

### E-06 [Medium]：游客态遇到意料之外错误点击“反馈此问题”时的离线/免登录兜底引导不连贯
- **代码定位**：[src/features/settings/FeedbackSettings.tsx:66-70,126-143](https://github.com/licpp/BiliMusic-Desktop/blob/076df274c4076e265e619e29aa1729fce99dcba1/src/features/settings/FeedbackSettings.tsx#L66-L70)
- **根因**：在线提交反馈需要 B 站登录会话以防滥用；当游客或恰逢 B 站登录失效/风控锁死的用户点击「反馈此问题」时：① `FeedbackSettings.tsx:67` 跳转登录后重建草稿时丢掉了 `draft.operation` 诊断附件；② 若用户因风控暂时无法登录 B 站，弹窗缺少显著的一键「复制完整诊断摘要（用于 QQ 群 / GitHub 反馈）」兜底路径。
- **验收条件**：登录回跳完整保留 `{...draft}`（含 `operation` 诊断附件），并在未登录状态下允许直接预览与一键复制脱敏环境+操作诊断摘要，确保极端故障下诊断信息依然可送达开发者。

---

## 三、三层报错分级映射规范（供实现与验收对照）

| 层级 | 错误类型 / 错误码 | 用户看到的说明（发生了什么 + 怎么做） | 现场提供的操作按钮 |
| --- | --- | --- | --- |
| **L1 可自救** | `bili_verification_required` / HTML 验证拦截 | B 站触发了安全验证，完成网页验证后即可继续当前操作。 | `[前往 B 站完成验证]` · `[已完成验证，继续]` |
| **L1 可自救** | `bili_auth_required` / `netease_auth_required` | 当前账号未登录或登录状态已过期，重新登录后可继续。 | `[立即登录]` · `[重试]` |
| **L1 可自救** | `offline_only_blocked`（仅离线模式拦截在线操作） | 当前已开启「仅播放离线内容」，关闭后可恢复在线请求。 | `[关闭仅离线模式]` |
| **L1 可自救** | `download_dir_unavailable` / 权限或磁盘空间不足 | 下载保存目录不可写或磁盘空间不足，请更换目录或清理空间后重试。 | `[更换下载目录]` · `[前往存储管理]` |
| **L1 可自救** | `source_expired`（单曲视频已失效/下架） | 原 B 站视频已下架或失效，可为该歌曲查找其他可用音源。 | `[查找替代音源]` |
| **L1 可自救** | 批量导入单曲非全局异常 | 当前歌曲匹配遇到异常，已保存进度不受影响，可跳过此曲继续导入并在未匹配列表中手动查找。 | `[跳过此曲继续]` · `[重试当前]` · `[反馈问题]` |
| **L2 指引型** | `bili_rate_limited` / `netease_rate_limited`（带 `retryAt`） | 请求较为频繁，服务暂时开启保护；预计 `HH:mm` 后可恢复（进度已自动保留，可先收起窗口）。 | `[冷却后重试 / 自动继续]` |
| **L2 指引型** | 网络断连 / 超时 / TLS 或系统代理异常 | 无法连接到服务器，请检查当前网络连接、防火墙或系统代理/VPN 设置。 | `[重试]` |
| **L2 指引型** | 付费 / 充电专属 / 仅试看（`AccessRestricted` / `PreviewOnly`） | 该内容受 UP 主充电或付费观看条件限制，当前账号无法直接播放完整版。 | `[在 B 站打开视频页]` · `[查找替代音源]` |
| **L2 指引型** | 上游网关临时故障（HTTP `502` / `503` / `504`） | 上游服务暂时繁忙或维护中，本机数据未受影响，建议等待片刻后再试。 | `[重试]` |
| **L3 意料之外** | `bili_unexpected_response` / `netease_protocol_error` / 未知 `bili_api_error` / `database_error` / 未知内部异常 | 遇到了意料之外的响应或本机处理异常（已自动生成脱敏诊断记录），建议提交反馈由开发者排查修复。 | `[反馈此问题（附带诊断）]` · `[复制诊断信息]` · `[重试]` |
