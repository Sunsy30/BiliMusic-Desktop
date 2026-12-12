# 本机播放队列

主窗口从当前账号的 SQLite 库恢复队列。`local_queue_head` 保存队列实例、修订号和断点。`local_queue_sources` 按来源批次保存版本和顺序摘要，`local_queue_entries` 按出现位置保存展示资料和真实绑定。`local_queue_legacy` 只保存第一次成功迁移的旧快照。四张表均为本地附加表，不提高旧版数据库版本，不进入同步导出。

加载时先查本机队列，缺失时才迁移 `resonance-player-v1`。同一事务提交条目、顺序、头、断点和旧快照，提交成功后才从 WebView 存储移除队列。播放偏好保留在原键。单独更新进度只替换队列头的断点和写入令牌。写操作须匹配本次账号连接的会话及上一笔成功提交的令牌。

## 回退演练

1. 在当前代码的临时测试目录执行 `node scripts/queue-rollback.mjs`。默认从最新队列恢复旧版能播放的真实曲目及断点，加 `--original` 恢复迁移开始时的旧快照。
2. 暂停播放，在仍支持 SQLite 队列的测试包主窗口运行生成的 `artifacts/queue-rollback/restore.js`。等待 `await globalThis.biliMusicQueueRecovery` 返回 `true`。会话变化、记录不存在或写入失败时停止切换。
3. 保持暂停并关闭应用。用旧包打开同一份本机资料，核对队列顺序、当前曲目和进度。未绑定项仅留在 SQLite。重新安装新版时仍优先读取 SQLite 队列。

运行 `node --test tests/queue-journal.test.mjs` 和 `cargo test --manifest-path src-tauri/Cargo.toml --lib playback_queue` 可复验重复项、断点、原始快照、同大小队列替换、部分写入回滚和过期会话。
