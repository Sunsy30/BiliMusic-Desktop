//! Persistent SQLite-backed download batch queue scheduler (ARCH-02, U-11, L-06).
//!
//! - Queued tasks and their `download_options` live in SQLite so they survive
//!   window close, tray hide, and app restart.
//! - Spawns at most one on-demand Tokio worker per active account session when
//!   queued items exist, and exits completely once drained (zero idle polling).
//! - Pausing a single item transitions only that item to `paused` and never
//!   blocks subsequent `queued` items from advancing automatically (`U-11`).
//! - Failed downloads retain their `download_options` for retry, and completing
//!   a retry cleans up historical `failed` rows and orphan `download_options`
//!   for the same track/directory (`L-06`).

use super::{
    ActiveDownloads, DownloadOutcome, DownloadTrackRequest, emit_queue_changed, run_download,
};
use crate::infrastructure::database::{Database, account_session};
use crate::infrastructure::providers::bilibili::{BilibiliProvider, valid_bvid};
use crate::infrastructure::repositories::downloads::{
    DownloadOptions, DownloadRepository, QueuedDownloadRow,
};
use crate::infrastructure::repositories::library::{LibraryRepository, TrackInput};
use crate::interface::account::check_account_session;
use crate::interface::error::CommandError;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::future::Future;
use std::sync::Mutex;
use tauri::{Manager, State};

pub const DOWNLOAD_QUEUE_CHANGED_EVENT: &str = "download-queue-changed";
const MAX_BATCH_FAILURES: usize = 50;

fn is_account_session_error(error: &CommandError) -> bool {
    error.code == "account_changed"
        || error.message == "ACCOUNT_SESSION_EXPIRED"
        || error.message == "账号已变更"
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct DownloadBatchSummary {
    pub total: usize,
    pub completed: usize,
    pub skipped: usize,
    pub failures: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct DownloadQueueSnapshot {
    pub busy: bool,
    pub active_id: Option<String>,
    pub queued_count: usize,
    pub paused_count: usize,
    pub batch: Option<DownloadBatchSummary>,
    pub enqueued_ids: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct DownloadQueueItemInput {
    #[serde(default)]
    pub download_id: Option<String>,
    pub track: TrackInput,
    pub options: DownloadOptions,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct DownloadBatchEnqueueRequest {
    pub expected_account_session: String,
    pub items: Vec<DownloadQueueItemInput>,
}

#[derive(Default)]
struct QueueInner {
    running_session: Option<String>,
    active_id: Option<String>,
    batch_session: Option<String>,
    batch: Option<DownloadBatchSummary>,
}

#[derive(Default)]
pub struct DownloadQueueState {
    inner: Mutex<QueueInner>,
}

impl DownloadQueueState {
    pub fn snapshot(
        &self,
        connection: &rusqlite::Connection,
        enqueued_ids: Vec<String>,
    ) -> Result<DownloadQueueSnapshot, CommandError> {
        let session = account_session(connection).map_err(CommandError::database)?;
        let counts =
            DownloadRepository::queue_counts(connection).map_err(CommandError::database)?;
        let inner = self.inner.lock().unwrap();
        let active_id = if inner.running_session.as_deref() == Some(session.as_str()) {
            inner.active_id.clone().or(counts.downloading_id)
        } else {
            counts.downloading_id
        };
        let batch = if inner.batch_session.as_deref() == Some(session.as_str()) {
            inner.batch.clone()
        } else {
            None
        };
        let busy = inner.running_session.as_deref() == Some(session.as_str())
            || counts.queued > 0
            || active_id.is_some();
        Ok(DownloadQueueSnapshot {
            busy,
            active_id,
            queued_count: counts.queued,
            paused_count: counts.paused,
            batch,
            enqueued_ids,
        })
    }

    pub fn add_batch_items(&self, session: &str, added: usize, had_pending_in_db: bool) {
        if added == 0 {
            return;
        }
        let mut inner = self.inner.lock().unwrap();
        let same_session = inner.batch_session.as_deref() == Some(session);
        let active = inner.running_session.as_deref() == Some(session) || had_pending_in_db;
        if !same_session || !active || inner.batch.is_none() {
            inner.batch_session = Some(session.to_owned());
            inner.batch = Some(DownloadBatchSummary {
                total: added,
                ..Default::default()
            });
        } else if let Some(batch) = inner.batch.as_mut() {
            batch.total += added;
        }
    }

    pub fn note_cancelled(&self, session: &str) {
        let mut inner = self.inner.lock().unwrap();
        if inner.batch_session.as_deref() == Some(session)
            && let Some(batch) = inner.batch.as_mut()
        {
            batch.total = batch.total.saturating_sub(1);
        }
    }

    /// Clears volatile session/batch tracking when the active account switches
    /// or logs out so the incoming profile starts with a clean queue snapshot.
    pub fn clear_session(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner.running_session = None;
        inner.active_id = None;
        inner.batch_session = None;
        inner.batch = None;
    }

    fn try_claim_worker(&self, session: &str) -> bool {
        let mut inner = self.inner.lock().unwrap();
        if inner.running_session.as_deref() == Some(session) {
            return false;
        }
        inner.running_session = Some(session.to_owned());
        true
    }

    /// Atomically verifies the session & presence of queued work while the
    /// caller holds `database.0`, then claims the worker under `queue.inner`
    /// (`database.0 -> queue.inner` lock order, matching `snapshot()` and
    /// `drain_queue_with()`). Prevents lost-wakeup races on worker exit.
    fn try_claim_if_queued(&self, connection: &rusqlite::Connection, session: &str) -> bool {
        if check_account_session(connection, session).is_err() {
            return false;
        }
        let has_queued = DownloadRepository::next_queued(connection)
            .ok()
            .flatten()
            .is_some();
        if !has_queued {
            return false;
        }
        self.try_claim_worker(session)
    }

    fn set_active_id(&self, session: &str, active_id: Option<String>) {
        let mut inner = self.inner.lock().unwrap();
        if inner.running_session.as_deref() == Some(session) {
            inner.active_id = active_id;
        }
    }

    fn record_outcome(
        &self,
        session: &str,
        title: &str,
        outcome: &Result<DownloadOutcome, CommandError>,
    ) {
        let mut inner = self.inner.lock().unwrap();
        if inner.batch_session.as_deref() != Some(session) {
            inner.batch_session = Some(session.to_owned());
            inner.batch = Some(DownloadBatchSummary {
                total: 1,
                ..Default::default()
            });
        }
        let Some(batch) = inner.batch.as_mut() else {
            return;
        };
        match outcome {
            Ok(DownloadOutcome::Completed) => batch.completed += 1,
            Ok(DownloadOutcome::Skipped) => batch.skipped += 1,
            Ok(DownloadOutcome::Cancelled) => batch.total = batch.total.saturating_sub(1),
            Ok(DownloadOutcome::Paused) => {}
            Err(error) if !is_account_session_error(error) => {
                if batch.failures.len() < MAX_BATCH_FAILURES {
                    batch.failures.push(format!("{title}：{}", error.message));
                }
            }
            Err(_) => {}
        }
    }

    fn release_worker(&self, session: &str) {
        let mut inner = self.inner.lock().unwrap();
        if inner.running_session.as_deref() == Some(session) {
            inner.running_session = None;
            inner.active_id = None;
        }
    }

    #[cfg(test)]
    pub(crate) fn is_running(&self) -> bool {
        self.inner.lock().unwrap().running_session.is_some()
    }
}

fn validate_queue_item(
    app: Option<&tauri::AppHandle>,
    item: &DownloadQueueItemInput,
) -> Result<(String, DownloadOptions), CommandError> {
    let track = &item.track;
    if !valid_bvid(&track.bvid)
        || track.cid <= 0
        || track.id != format!("bilibili:{}:{}", track.bvid, track.cid)
    {
        return Err(CommandError::validation("无效的下载歌曲标识"));
    }
    if item.options.audio_id > 40000 {
        return Err(CommandError::validation("不支持的下载音质"));
    }
    if !matches!(
        item.options.export_format.as_str(),
        "auto" | "original" | "flac"
    ) {
        return Err(CommandError::validation("不支持的下载格式"));
    }
    let directory = std::path::PathBuf::from(&item.options.directory)
        .canonicalize()
        .map_err(|_| CommandError::download_dir_unavailable("下载目录不存在或不可访问"))?;
    if !directory.is_dir() {
        return Err(CommandError::download_dir_unavailable("下载位置不是目录"));
    }
    #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
    if let Some(app) = app {
        let allowed = app
            .path()
            .app_data_dir()
            .map_err(CommandError::database)?
            .join("downloads")
            .canonicalize()
            .map_err(CommandError::database)?;
        if directory != allowed {
            return Err(CommandError::validation("移动端下载仅写入应用私有目录"));
        }
    }
    #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
    let _ = app;
    let id = match item.download_id.as_deref() {
        Some(raw) => {
            if !uuid::Uuid::parse_str(raw).is_ok_and(|parsed| parsed.to_string() == raw) {
                return Err(CommandError::validation("无效的下载任务标识"));
            }
            raw.to_owned()
        }
        None => uuid::Uuid::new_v4().to_string(),
    };
    Ok((
        id,
        DownloadOptions {
            directory: directory.to_string_lossy().into_owned(),
            audio_id: item.options.audio_id,
            export_format: item.options.export_format.clone(),
            skip_existing: item.options.skip_existing,
        },
    ))
}

fn ensure_worker_running(app: &tauri::AppHandle, session: &str) {
    let queue = app.state::<DownloadQueueState>();
    let claimed = {
        let database = app.state::<Database>();
        let Ok(connection) = database.0.lock() else {
            return;
        };
        queue.try_claim_if_queued(&connection, session)
    };
    if !claimed {
        return;
    }
    let app_handle = app.clone();
    let owned_session = session.to_owned();
    tauri::async_runtime::spawn(async move {
        let database = app_handle.state::<Database>();
        let provider = app_handle.state::<BilibiliProvider>();
        let active = app_handle.state::<ActiveDownloads>();
        let queue = app_handle.state::<DownloadQueueState>();
        drain_queue_with(
            &database,
            &queue,
            &owned_session,
            || emit_queue_changed(&app_handle),
            |item| {
                let request = DownloadTrackRequest {
                    expected_account_session: owned_session.clone(),
                    track_id: item.track_id.clone(),
                    bvid: item.track.bvid.clone(),
                    cid: item.track.cid,
                    title: item.track.title.clone(),
                    target_directory: item.options.directory.clone(),
                    skip_existing: Some(item.options.skip_existing),
                    audio_id: Some(item.options.audio_id),
                    export_format: Some(item.options.export_format.clone()),
                };
                run_download(&app_handle, &database, &provider, &active, item.id, request)
            },
        )
        .await;
    });
}

/// Drains all `queued` downloads for `session` sequentially.
///
/// Pausing an item returns `Ok(DownloadOutcome::Paused)` and immediately
/// advances to the next `queued` item (`U-11`). Checking for empty queue and
/// releasing the worker happen atomically under `database.0 -> queue.inner` so
/// concurrent enqueues can never suffer a lost wakeup, and pre-start errors
/// transition still-`queued` rows to `failed` so tight loops are impossible.
pub(crate) async fn drain_queue_with<Notify, Run, Fut>(
    database: &Database,
    queue: &DownloadQueueState,
    session: &str,
    mut on_change: Notify,
    mut run_item: Run,
) where
    Notify: FnMut(),
    Run: FnMut(QueuedDownloadRow) -> Fut,
    Fut: Future<Output = Result<DownloadOutcome, CommandError>>,
{
    loop {
        let next = {
            let Ok(connection) = database.0.lock() else {
                queue.release_worker(session);
                break;
            };
            let item = if check_account_session(&connection, session).is_err() {
                None
            } else {
                DownloadRepository::next_queued(&connection).ok().flatten()
            };
            if item.is_none() {
                queue.release_worker(session);
            }
            item
        };
        let Some(item) = next else {
            break;
        };
        let item_id = item.id.clone();
        let title = item.track.title.clone();
        queue.set_active_id(session, Some(item_id.clone()));
        on_change();
        let outcome = run_item(item).await;
        if matches!(&outcome, Err(error) if is_account_session_error(error)) {
            queue.release_worker(session);
            break;
        }
        let session_still_valid = {
            let Ok(connection) = database.0.lock() else {
                queue.release_worker(session);
                break;
            };
            if check_account_session(&connection, session).is_err() {
                false
            } else {
                if let Err(error) = &outcome
                    && DownloadRepository::status(&connection, &item_id)
                        .ok()
                        .flatten()
                        .as_deref()
                        == Some("queued")
                {
                    let _ =
                        DownloadRepository::fail_unfinished(&connection, &item_id, &error.message);
                }
                true
            }
        };
        if !session_still_valid {
            queue.release_worker(session);
            break;
        }
        queue.set_active_id(session, None);
        queue.record_outcome(session, &title, &outcome);
        on_change();
    }
    on_change();
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn download_batch_enqueue(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    queue: State<'_, DownloadQueueState>,
    request: DownloadBatchEnqueueRequest,
) -> Result<DownloadQueueSnapshot, CommandError> {
    if request.items.is_empty() {
        let connection = database.0.lock().map_err(CommandError::database)?;
        check_account_session(&connection, &request.expected_account_session)?;
        return queue.snapshot(&connection, Vec::new());
    }
    let mut validated = Vec::with_capacity(request.items.len());
    let mut seen_tracks = HashSet::new();
    for item in &request.items {
        if !seen_tracks.insert(item.track.id.clone()) {
            continue;
        }
        let (id, options) = validate_queue_item(Some(&app), item)?;
        validated.push((id, item.track.clone(), options));
    }
    let (enqueued_ids, had_pending, snapshot) = {
        let mut connection = database.0.lock().map_err(CommandError::database)?;
        check_account_session(&connection, &request.expected_account_session)?;
        let before =
            DownloadRepository::queue_counts(&connection).map_err(CommandError::database)?;
        let had_pending = before.queued > 0 || before.downloading_id.is_some();
        let mut enqueued_ids = Vec::new();
        for (id, track, options) in validated {
            LibraryRepository::upsert(&mut connection, &track).map_err(CommandError::database)?;
            if DownloadRepository::enqueue(&connection, &id, &track.id, &options)
                .map_err(CommandError::database)?
            {
                enqueued_ids.push(id);
            }
        }
        queue.add_batch_items(
            &request.expected_account_session,
            enqueued_ids.len(),
            had_pending,
        );
        let snapshot = queue.snapshot(&connection, enqueued_ids.clone())?;
        (enqueued_ids, had_pending, snapshot)
    };
    if !enqueued_ids.is_empty() || had_pending {
        ensure_worker_running(&app, &request.expected_account_session);
        emit_queue_changed(&app);
    }
    Ok(snapshot)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn download_resume(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    queue: State<'_, DownloadQueueState>,
    download_id: String,
    expected_account_session: String,
) -> Result<bool, CommandError> {
    let resumed = {
        let connection = database.0.lock().map_err(CommandError::database)?;
        check_account_session(&connection, &expected_account_session)?;
        DownloadRepository::resume(&connection, &download_id).map_err(CommandError::database)?
    };
    if resumed {
        ensure_worker_running(&app, &expected_account_session);
        emit_queue_changed(&app);
    }
    let _ = queue;
    Ok(resumed)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn download_retry(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    queue: State<'_, DownloadQueueState>,
    download_id: String,
    expected_account_session: String,
) -> Result<bool, CommandError> {
    let retried = {
        let connection = database.0.lock().map_err(CommandError::database)?;
        check_account_session(&connection, &expected_account_session)?;
        let before =
            DownloadRepository::queue_counts(&connection).map_err(CommandError::database)?;
        let had_pending = before.queued > 0 || before.downloading_id.is_some();
        let new_id = uuid::Uuid::new_v4().to_string();
        let inserted = DownloadRepository::retry_failed(&connection, &download_id, &new_id)
            .map_err(CommandError::database)?
            .is_some();
        if inserted {
            queue.add_batch_items(&expected_account_session, 1, had_pending);
        }
        inserted
    };
    if retried {
        ensure_worker_running(&app, &expected_account_session);
        emit_queue_changed(&app);
    }
    Ok(retried)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn download_queue_status(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    queue: State<'_, DownloadQueueState>,
    auto_resume: Option<bool>,
) -> Result<DownloadQueueSnapshot, CommandError> {
    let (session, has_queued, snapshot) = {
        let connection = database.0.lock().map_err(CommandError::database)?;
        let session = account_session(&connection).map_err(CommandError::database)?;
        let snapshot = queue.snapshot(&connection, Vec::new())?;
        (session, snapshot.queued_count > 0, snapshot)
    };
    if auto_resume.unwrap_or(false) && has_queued {
        ensure_worker_running(&app, &session);
        emit_queue_changed(&app);
        let connection = database.0.lock().map_err(CommandError::database)?;
        return queue.snapshot(&connection, Vec::new());
    }
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::database::INTERRUPTED_DOWNLOAD_MESSAGE;
    use std::sync::Mutex as StdMutex;

    fn sample_track(cid: i64, title: &str) -> TrackInput {
        TrackInput {
            id: format!("bilibili:BV1GJ411x7h7:{cid}"),
            bvid: "BV1GJ411x7h7".into(),
            aid: Some(1),
            cid,
            page: cid as i32,
            source_title: format!("视频 {title}"),
            source_title_context: None,
            title: title.into(),
            artist: Some("歌手".into()),
            album: None,
            cover_url: None,
            duration_seconds: 180,
            uploader_id: Some(42),
            uploader_name: Some("UP".into()),
        }
    }

    #[tokio::test]
    async fn persistent_queue_survives_restart_and_drains_without_idle_worker() {
        let dir =
            std::env::temp_dir().join(format!("bilimusic-dl-restart-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let output_dir = dir.join("out");
        std::fs::create_dir(&output_dir).unwrap();
        let options = DownloadOptions {
            directory: output_dir.to_string_lossy().into_owned(),
            audio_id: 30280,
            export_format: "original".into(),
            skip_existing: false,
        };
        {
            let db = Database::open_at(dir.clone()).unwrap();
            let mut conn = db.0.lock().unwrap();
            for (cid, title) in [(1, "第一首"), (2, "第二首"), (3, "第三首"), (4, "暂停曲")]
            {
                LibraryRepository::upsert(&mut conn, &sample_track(cid, title)).unwrap();
            }
            DownloadRepository::start(&conn, "d1", "bilibili:BV1GJ411x7h7:1", &options).unwrap();
            DownloadRepository::enqueue(&conn, "d2", "bilibili:BV1GJ411x7h7:2", &options).unwrap();
            DownloadRepository::enqueue(&conn, "d3", "bilibili:BV1GJ411x7h7:3", &options).unwrap();
            DownloadRepository::enqueue(&conn, "d4", "bilibili:BV1GJ411x7h7:4", &options).unwrap();
            DownloadRepository::pause(&conn, "d4").unwrap();
        }

        // Simulate app restart by reopening Database::open_at.
        let reopened = Database::open_at(dir.clone()).unwrap();
        let session = {
            let conn = reopened.0.lock().unwrap();
            assert_eq!(
                DownloadRepository::status(&conn, "d1").unwrap().as_deref(),
                Some("queued"),
                "interrupted downloading row with download_options must requeue on restart"
            );
            assert_eq!(
                DownloadRepository::status(&conn, "d2").unwrap().as_deref(),
                Some("queued")
            );
            assert_eq!(
                DownloadRepository::status(&conn, "d3").unwrap().as_deref(),
                Some("queued")
            );
            assert_eq!(
                DownloadRepository::status(&conn, "d4").unwrap().as_deref(),
                Some("paused"),
                "paused row must remain paused across restart"
            );
            account_session(&conn).unwrap()
        };

        let queue = DownloadQueueState::default();
        assert!(!queue.is_running());
        assert!(queue.try_claim_worker(&session));
        let executed = StdMutex::new(Vec::<String>::new());
        drain_queue_with(
            &reopened,
            &queue,
            &session,
            || {},
            |item| {
                executed.lock().unwrap().push(item.id.clone());
                let conn = reopened.0.lock().unwrap();
                DownloadRepository::start(&conn, &item.id, &item.track_id, &item.options).unwrap();
                let target = output_dir.join(format!("{}.m4a", item.id));
                std::fs::write(&target, b"audio-bytes").unwrap();
                DownloadRepository::write_completed_row(
                    &conn,
                    &item.id,
                    &target.to_string_lossy(),
                    11,
                    "fp",
                )
                .unwrap();
                async { Ok(DownloadOutcome::Completed) }
            },
        )
        .await;
        assert_eq!(*executed.lock().unwrap(), vec!["d1", "d2", "d3"]);
        assert!(
            !queue.is_running(),
            "worker must exit completely once queue drains (zero idle task)"
        );
        let conn = reopened.0.lock().unwrap();
        assert_eq!(
            DownloadRepository::status(&conn, "d4").unwrap().as_deref(),
            Some("paused")
        );
        drop(conn);
        drop(reopened);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn pausing_single_item_does_not_block_subsequent_queued_items_u11() {
        let dir = std::env::temp_dir().join(format!("bilimusic-dl-u11-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let db = Database::open_at(dir.clone()).unwrap();
        let options = DownloadOptions {
            directory: dir.to_string_lossy().into_owned(),
            audio_id: 30280,
            export_format: "auto".into(),
            skip_existing: false,
        };
        let session = {
            let mut conn = db.0.lock().unwrap();
            for (cid, title) in [(1, "暂停目标"), (2, "后续曲A"), (3, "后续曲B")] {
                LibraryRepository::upsert(&mut conn, &sample_track(cid, title)).unwrap();
                DownloadRepository::enqueue(
                    &conn,
                    &format!("d{cid}"),
                    &format!("bilibili:BV1GJ411x7h7:{cid}"),
                    &options,
                )
                .unwrap();
            }
            account_session(&conn).unwrap()
        };

        let queue = DownloadQueueState::default();
        assert!(queue.try_claim_worker(&session));
        let order = StdMutex::new(Vec::<String>::new());
        drain_queue_with(
            &db,
            &queue,
            &session,
            || {},
            |item| {
                order.lock().unwrap().push(item.id.clone());
                let conn = db.0.lock().unwrap();
                DownloadRepository::start(&conn, &item.id, &item.track_id, &item.options).unwrap();
                if item.id == "d1" {
                    DownloadRepository::pause(&conn, &item.id).unwrap();
                    return std::future::ready(Ok(DownloadOutcome::Paused));
                }
                let target = dir.join(format!("{}.m4a", item.id));
                std::fs::write(&target, b"ok").unwrap();
                DownloadRepository::write_completed_row(
                    &conn,
                    &item.id,
                    &target.to_string_lossy(),
                    2,
                    "fp",
                )
                .unwrap();
                std::future::ready(Ok(DownloadOutcome::Completed))
            },
        )
        .await;

        assert_eq!(*order.lock().unwrap(), vec!["d1", "d2", "d3"]);
        {
            let conn = db.0.lock().unwrap();
            assert_eq!(
                DownloadRepository::status(&conn, "d1").unwrap().as_deref(),
                Some("paused")
            );
            assert_eq!(
                DownloadRepository::status(&conn, "d2").unwrap().as_deref(),
                Some("completed")
            );
            assert_eq!(
                DownloadRepository::status(&conn, "d3").unwrap().as_deref(),
                Some("completed")
            );
            // Resuming d1 later should move it back to queued with its saved options.
            assert!(DownloadRepository::resume(&conn, "d1").unwrap());
            assert_eq!(
                DownloadRepository::status(&conn, "d1").unwrap().as_deref(),
                Some("queued")
            );
        }
        assert!(!queue.is_running());
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_download_reuses_saved_options_and_cleans_up_historical_failed_rows_l06() {
        let dir = std::env::temp_dir().join(format!("bilimusic-dl-l06-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let other_dir = dir.join("other");
        std::fs::create_dir(&other_dir).unwrap();
        let db = Database::open_at(dir.clone()).unwrap();
        let saved_options = DownloadOptions {
            directory: dir.to_string_lossy().into_owned(),
            audio_id: 30251,
            export_format: "flac".into(),
            skip_existing: true,
        };
        let other_options = DownloadOptions {
            directory: other_dir.to_string_lossy().into_owned(),
            audio_id: 30280,
            export_format: "original".into(),
            skip_existing: false,
        };
        {
            let conn = &mut *db.0.lock().unwrap();
            LibraryRepository::upsert(conn, &sample_track(1, "重试测试曲")).unwrap();
            // Start & fail in primary dir, plus a separate failed row in another dir.
            DownloadRepository::start(
                conn,
                "failed-primary",
                "bilibili:BV1GJ411x7h7:1",
                &saved_options,
            )
            .unwrap();
            DownloadRepository::fail_unfinished(conn, "failed-primary", "网络中断").unwrap();
            DownloadRepository::start(
                conn,
                "failed-other",
                "bilibili:BV1GJ411x7h7:1",
                &other_options,
            )
            .unwrap();
            DownloadRepository::fail_unfinished(conn, "failed-other", INTERRUPTED_DOWNLOAD_MESSAGE)
                .unwrap();

            // L-06: list_with_tracks MUST expose saved download_options on failed rows.
            let records = DownloadRepository::list_with_tracks(conn).unwrap();
            let failed = records
                .iter()
                .find(|record| record.id == "failed-primary")
                .unwrap();
            assert_eq!(failed.options.as_ref(), Some(&saved_options));

            // Retry reuses saved_options into a new queued download row.
            let (track_id, reused) =
                DownloadRepository::retry_failed(conn, "failed-primary", "retry-id")
                    .unwrap()
                    .expect("retry_failed should enqueue using saved options");
            assert_eq!(track_id, "bilibili:BV1GJ411x7h7:1");
            assert_eq!(reused, saved_options);

            // Completing the retry into a final audio filename must delete the old
            // `.part` failed row AND its download_options row in the same directory,
            // without touching the unrelated directory's failed row.
            DownloadRepository::start(conn, "retry-id", &track_id, &reused).unwrap();
            let final_file = dir.join("重试测试曲.flac");
            std::fs::write(&final_file, b"flac-data").unwrap();
            DownloadRepository::write_completed_row(
                conn,
                "retry-id",
                &final_file.to_string_lossy(),
                9,
                "fp",
            )
            .unwrap();

            assert_eq!(
                DownloadRepository::status(conn, "failed-primary").unwrap(),
                None
            );
            assert_eq!(
                DownloadRepository::status(conn, "retry-id")
                    .unwrap()
                    .as_deref(),
                Some("completed")
            );
            assert_eq!(
                DownloadRepository::status(conn, "failed-other")
                    .unwrap()
                    .as_deref(),
                Some("failed")
            );
            let orphan_options: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM download_options WHERE download_id IN ('failed-primary','retry-id')",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(orphan_options, 0, "no orphan download_options may remain");
        }
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn pre_start_error_marks_queued_row_failed_and_exits_without_looping() {
        let dir = std::env::temp_dir().join(format!(
            "bilimusic-dl-prestart-err-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir(&dir).unwrap();
        let db = Database::open_at(dir.clone()).unwrap();
        let missing_dir = dir.join("removed-directory");
        let options = DownloadOptions {
            directory: missing_dir.to_string_lossy().into_owned(),
            audio_id: 30280,
            export_format: "original".into(),
            skip_existing: false,
        };
        let session = {
            let mut conn = db.0.lock().unwrap();
            LibraryRepository::upsert(&mut conn, &sample_track(1, "失效目录曲")).unwrap();
            DownloadRepository::enqueue(&conn, "d-bad", "bilibili:BV1GJ411x7h7:1", &options)
                .unwrap();
            account_session(&conn).unwrap()
        };

        let queue = DownloadQueueState::default();
        assert!(queue.try_claim_worker(&session));
        let attempts = StdMutex::new(0usize);
        drain_queue_with(
            &db,
            &queue,
            &session,
            || {},
            |_item| {
                *attempts.lock().unwrap() += 1;
                // Simulate run_download failing before DownloadRepository::start
                // (e.g. canonicalize() fails on a deleted directory).
                std::future::ready(Err(CommandError::validation("下载目录不存在或不可访问")))
            },
        )
        .await;

        assert_eq!(
            *attempts.lock().unwrap(),
            1,
            "worker must fail a pre-start error once and never spin in a tight loop"
        );
        assert!(!queue.is_running());
        let conn = db.0.lock().unwrap();
        assert_eq!(
            DownloadRepository::status(&conn, "d-bad")
                .unwrap()
                .as_deref(),
            Some("failed")
        );
        let snapshot = queue.snapshot(&conn, Vec::new()).unwrap();
        let failures = snapshot.batch.unwrap().failures;
        assert_eq!(failures.len(), 1);
        assert!(failures[0].contains("下载目录不存在或不可访问"));
        drop(conn);
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn concurrent_enqueue_during_worker_exit_never_strands_queued_item() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let dir =
            std::env::temp_dir().join(format!("bilimusic-dl-wakeup-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let db = Arc::new(Database::open_at(dir.clone()).unwrap());
        let queue = Arc::new(DownloadQueueState::default());
        let options = DownloadOptions {
            directory: dir.to_string_lossy().into_owned(),
            audio_id: 30280,
            export_format: "original".into(),
            skip_existing: false,
        };
        let session = {
            let mut conn = db.0.lock().unwrap();
            for cid in 1..=20 {
                LibraryRepository::upsert(&mut conn, &sample_track(cid, &format!("并发曲{cid}")))
                    .unwrap();
            }
            account_session(&conn).unwrap()
        };

        let processed = Arc::new(AtomicUsize::new(0));
        // Repeatedly enqueue items concurrently while an active drain worker is
        // finishing and exiting; atomic database.0 -> queue.inner claim/release
        // guarantees every enqueued item is picked up with zero stranded rows.
        for cid in 1..=20 {
            let id = format!("d-{cid}");
            let track_id = format!("bilibili:BV1GJ411x7h7:{cid}");
            let should_spawn = {
                let conn = db.0.lock().unwrap();
                DownloadRepository::enqueue(&conn, &id, &track_id, &options).unwrap();
                queue.try_claim_if_queued(&conn, &session)
            };
            if should_spawn {
                let db_clone = Arc::clone(&db);
                let queue_clone = Arc::clone(&queue);
                let session_clone = session.clone();
                let dir_clone = dir.clone();
                let processed_clone = Arc::clone(&processed);
                tokio::spawn(async move {
                    drain_queue_with(
                        &db_clone,
                        &queue_clone,
                        &session_clone,
                        || {},
                        |item| {
                            let db_inner = Arc::clone(&db_clone);
                            let dir_inner = dir_clone.clone();
                            let processed_inner = Arc::clone(&processed_clone);
                            async move {
                                tokio::task::yield_now().await;
                                let conn = db_inner.0.lock().unwrap();
                                DownloadRepository::start(
                                    &conn,
                                    &item.id,
                                    &item.track_id,
                                    &item.options,
                                )
                                .unwrap();
                                let target = dir_inner.join(format!("{}.m4a", item.id));
                                std::fs::write(&target, b"ok").unwrap();
                                DownloadRepository::write_completed_row(
                                    &conn,
                                    &item.id,
                                    &target.to_string_lossy(),
                                    2,
                                    "fp",
                                )
                                .unwrap();
                                processed_inner.fetch_add(1, Ordering::SeqCst);
                                Ok(DownloadOutcome::Completed)
                            }
                        },
                    )
                    .await;
                });
            }
            tokio::task::yield_now().await;
        }

        // Wait briefly for spawned workers to finish draining all 20 items.
        for _ in 0..200 {
            if !queue.is_running() && processed.load(Ordering::SeqCst) == 20 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }

        assert_eq!(processed.load(Ordering::SeqCst), 20);
        assert!(!queue.is_running());
        let conn = db.0.lock().unwrap();
        assert_eq!(DownloadRepository::queue_counts(&conn).unwrap().queued, 0);
        drop(conn);
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn account_switch_stops_active_downloads_and_exits_worker_without_recording_failure() {
        let dir = std::env::temp_dir().join(format!("bilimusic-dl-acct-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let db = Database::open_at(dir.clone()).unwrap();
        let options = DownloadOptions {
            directory: dir.to_string_lossy().into_owned(),
            audio_id: 30280,
            export_format: "original".into(),
            skip_existing: false,
        };
        let session = {
            let mut conn = db.0.lock().unwrap();
            LibraryRepository::upsert(&mut conn, &sample_track(1, "切号前下载")).unwrap();
            DownloadRepository::enqueue(&conn, "d-acct", "bilibili:BV1GJ411x7h7:1", &options)
                .unwrap();
            account_session(&conn).unwrap()
        };

        // ActiveDownloads::cancel_all() immediately signals in-flight receivers.
        let active = ActiveDownloads::default();
        let (tx, rx) = tokio::sync::watch::channel(super::super::DownloadControl::Run);
        active.inner.lock().unwrap().insert(
            (session.clone(), "d-acct".into()),
            super::super::ActiveEntry {
                sender: tx,
                token: 1,
            },
        );
        active.cancel_all();
        assert!(*rx.borrow() == super::super::DownloadControl::AccountSwitch);

        // When run_item fails with ACCOUNT_SESSION_EXPIRED or "账号已变更",
        // drain_queue_with exits cleanly without marking the row failed or
        // appending to batch.failures.
        let queue = DownloadQueueState::default();
        assert!(queue.try_claim_worker(&session));
        drain_queue_with(
            &db,
            &queue,
            &session,
            || {},
            |_item| std::future::ready(Err(CommandError::validation("ACCOUNT_SESSION_EXPIRED"))),
        )
        .await;

        assert!(!queue.is_running());
        let conn = db.0.lock().unwrap();
        assert_eq!(
            DownloadRepository::status(&conn, "d-acct")
                .unwrap()
                .as_deref(),
            Some("queued"),
            "account expiry must leave the previous account's queued row untouched"
        );
        let snapshot = queue.snapshot(&conn, Vec::new()).unwrap();
        assert!(
            snapshot.batch.is_none(),
            "account expiry must not pollute batch.failures"
        );
        drop(conn);
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
