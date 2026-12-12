# 本机播放队列

主窗口从当前账号的 SQLite 库恢复队列。`local_queue_head` 保存队列实例、修订号和断点。`local_queue_sources` 按来源批次保存版本和顺序摘要，`local_queue_entries` 按出现位置保存展示资料和真实绑定。`local_queue_legacy` 只保存第一次成功迁移的旧快照。四张表均为本地附加表，不提高旧版数据库版本，不进入同步导出。

加载时先查本机队列，缺失时才迁移 `resonance-player-v1`。同一事务提交条目、顺序、头、断点和旧快照，提交成功后才从 WebView 存储移除队列。播放偏好保留在原键。单独更新进度只替换队列头的断点和写入令牌。写操作须匹配本次账号连接的会话及上一笔成功提交的令牌。

## 解析与顺序

构建 Rust 宿主前在工作区根目录运行 `npm ci`。`src-tauri/build.rs` 用锁定的 esbuild 将歌单导入的选曲函数打包到 Cargo 输出目录。宿主在独立的 QuickJS 上下文执行评分，不向它提供网络、模块加载器或插件代码。闲置 30 秒后释放上下文。

`queueSchedule.ts` 预览实际播放顺序，随机预览使用独立牌组副本，跳转时才采纳该步的牌组。队列条目的解析票据携带账号会话、队列实例、条目 ID 和绑定版本。Rust 从本机队列表读取来源，复核授权和插件摘要，最多同时运行两个解析请求。临时失败最多重试两次，分别等待 1 秒和 3 秒，遇到更长的来源冷却则按冷却时间等待。等待重试不占用并发名额。

`node --test tests/queue-schedule.test.mjs tests/entry-playback.test.mjs tests/preload-next-track.test.mjs` 覆盖插播、单曲循环、随机、离线、失效任务和音频预取。`npm run test:rust -- queue_` 复核请求身份、候选选择、只读权限及退避时间。

## 回退演练

1. 在当前代码的临时测试目录执行 `node scripts/queue-rollback.mjs`。默认从最新队列恢复旧版能播放的真实曲目及断点，加 `--original` 恢复迁移开始时的旧快照。
2. 暂停播放，在仍支持 SQLite 队列的测试包主窗口运行生成的 `artifacts/queue-rollback/restore.js`。等待 `await globalThis.biliMusicQueueRecovery` 返回 `true`。会话变化、记录不存在或写入失败时停止切换。
3. 保持暂停并关闭应用。用旧包打开同一份本机资料，核对队列顺序、当前曲目和进度。未绑定项仅留在 SQLite。重新安装新版时仍优先读取 SQLite 队列。

运行 `node --test tests/queue-journal.test.mjs` 和 `cargo test --manifest-path src-tauri/Cargo.toml --lib playback_queue` 可复验重复项、断点、原始快照、同大小队列替换、部分写入回滚和过期会话。
