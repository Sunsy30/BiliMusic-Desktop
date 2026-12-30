# 本机资料归属

本表对应 `src-tauri/src/infrastructure/storage_governance.rs` 的 `LOCAL_DATA_OWNERSHIP`，存储消费者 ID 沿用存储概览（#199）的分类。同步只覆盖协议内字段，本机缓存与用户文件不会因为同步导出或历史变化被带走或删除。

| 数据域 | 存储消费者 | 写入方 | 保留策略 | 同步范围 | 释放条件 |
| --- | --- | --- | --- | --- | --- |
| `play_history` 播放历史 | `main_database` | `LibraryRepository::record_play` / `sync::history_delete` | 最近 200 首不同歌曲、共 1000 行（`trim_recent`） | 可选同步（`config.history`） | 主动删除记录 cutoff/tombstone 并传播；自然淘汰只在本机回收 |
| `personalization` 个性化资料（`metadata_overrides`、`lyrics`、`playback_positions`、`saved_chapters`、`chapter_songs`） | `main_database` | library / lyrics / chapters 仓储 | 仍有收藏、歌单、历史、下载或本地音频引用时保留 | 按资料库、歌词、章节、进度域同步 | 失去最后一处有效引用后由 `collect_unreferenced` 回收 |
| `downloads` 下载记录与用户下载文件 | `downloads` | `DownloadRepository` | 用户拥有，不自动淘汰 | `LocalOnly`，不进入同步 | 仅用户主动移除下载时释放；清理缓存或历史淘汰不删除用户文件 |
| `playback_cache` 播放缓存（`playback-v1`） | `playback_cache` | `PlaybackCache::write` | LRU 大小有界，可回收（`reclaimable`） | `LocalOnly` | LRU 淘汰或用户清理播放缓存；与历史删除、下载解耦 |
| `covers` 封面与来源标题缓存（`plugin_artwork` + `source_title_cache`） | `plugin_artwork` | 插件封面缓存 / `source_titles` | 字节与 TTL 有界缓存，可回收（`reclaimable`） | `LocalOnly` | LRU/过期回收或清理缓存；不修改用户覆盖信息 |
| `plugin_blobs` 插件 Blob（`plugin-blobs`） | `plugin_blobs` | 插件 Blob 存储 | 按插件配额管理，仅缓存可回收 | `LocalOnly` | 卸载插件、显式删除或配额内缓存淘汰 |
| `settings` 设置与偏好（`settings`、`sync_info`、WebView 本地偏好） | `main_database` | 设置 / 同步信息 / WebView 偏好 | 按设备或资料持久保存 | `LocalOnly`，传输、账号会话与外观偏好不进入资料库同步 | 用户重置或移除资料时释放 |

## 边界

- **主动删除历史**：用户明确删除某首歌曲的播放记录时，本地删除历史行并回收失去最后引用的个性化资料；开启历史同步时记录删除 cutoff/tombstone 并随下一次同步传播。不会触发全量同步导出，也不会删除用户下载文件。
- **自然淘汰**：最近播放超过 200 首不同歌曲或 1000 行时，`evict_recent_history` / `trim_recent` 只在本机移除最旧的历史行，并回收失去最后引用的个性化资料；不写入 `history-delete:*` 同步意图或 outbox 墓碑，不会把本机淘汰当成云端删除。
- **清理可再生成的缓存**会影响本机所有账号。插件封面、热搜、同步请求副本和旧安装包分别由各自的写入模块清理。正在同步、更新或等待安装时跳过相应操作。保留同步待提交内容、备份、插件文件与配置。
- **播放缓存**默认不选。`PlaybackCache::clear_except` 只移除索引中可核对的分片，保留当前曲目、读取中的音频和近期使用的缓存。仅靠缓存播放的歌曲可能失去离线播放能力。失去最后一个音频来源的离线视频字幕随之回收，保留下载、歌单、播放历史和用户保存的歌词。
- **诊断记录**在单独的查看页确认清空。占用统计覆盖本机所有账号，清空范围为当前账号和设备公共诊断记录，不受界面筛选条件影响，清空后无法恢复。

### 大库导入的对象生命周期（#394 R105）

桌面目录和移动端载荷都先验证清单、预览摘要和完整内容。8 MiB 及以上的 JSON 在等同步门闩前释放解析结果，安全快照落盘后在同一事务内从本次命令独占的字符串再次解析和校验。账号代次由数据库锁保护，不重开外部文件。较小载荷只解析一次。阈值是对 12.83 MiB 合成库的保守分界，额外 CPU 和持锁时间需要列入移动端放行检查。安全快照始终保留。歌单归属按曲目集合查询，不依赖联合主键的第二列做逐曲扫描。回退时可恢复原解析时序，文件和数据库格式不变。
