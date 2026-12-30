//! Persistent SQLite-backed external playlist import matching engine (ARCH-02, E-02 batch).
//!
//! - Job progress and per-song status live in SQLite (`playlist_import_jobs`,
//!   `playlist_import_job_rows`) while canonical playlist slots live in
//!   `imported_entries`.
//! - Spawns at most one on-demand Tokio worker per active account session when a
//!   job is running and exits cleanly when done/paused/cancelled (zero idle loops).
//! - Single-song fault isolation (`E-02 batch`): non-fatal / unexpected per-song
//!   errors attach a sanitized `Diagnostics` operation ID, mark only that song
//!   `failed`, and continue matching remaining songs instead of aborting the batch.
//! - Global / session blockers (`VerificationRequired`, `AuthRequired`,
//!   `RateLimited`, network/gateway outage) pause the batch cleanly at the current
//!   song with structured `CommandError` preserved for `<ActionableErrorBanner />`
//!   self-service actions ("去完成验证" / "去登录" / "跳过此首继续").

use super::matcher::{
    build_uploader_affinity_map, candidate_to_track_input, candidates_from_video_parts,
    choose_import_match, confirmed_import_leader, import_keywords, shortlist_search_items,
};
use super::scope;
use crate::infrastructure::database::{Database, account_session};
use crate::infrastructure::diagnostics::{Area, Diagnostics, Source, Step};
use crate::infrastructure::operation_timeline::{OperationTimeline, TimelineEvent};
use crate::infrastructure::providers::bilibili::{
    BilibiliProvider, SearchPage, VideoParts, valid_bvid,
};
use crate::infrastructure::repositories::imported_entries::{self, Change, Entry, SeedRow, Song};
use crate::infrastructure::repositories::playlist_import_jobs::{
    ImportJobError, ImportJobRowRecord, PlaylistImportJobRepository, StoredImportJob,
};
use crate::infrastructure::repositories::song_recognition::SongRecognitionRepository;
use crate::interface::account::check_account_session;
use crate::interface::diagnostics::active_profile_id;
use crate::interface::error::CommandError;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager, State};
use tokio::sync::watch;

pub const PLAYLIST_IMPORT_JOB_CHANGED_EVENT: &str = "playlist-import-job-changed";
const DEFAULT_SEARCH_PACING: Duration = Duration::from_millis(1200);

impl From<&CommandError> for ImportJobError {
    fn from(error: &CommandError) -> Self {
        Self {
            code: error.code.to_owned(),
            message: error.message.clone(),
            retryable: error.retryable,
            retry_at: error.retry_at,
            http_status: error.http_status,
            upstream_code: error.upstream_code,
            stage: error.stage.map(str::to_owned),
            operation: error.operation.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ImportJobSnapshot {
    pub id: String,
    pub scope: String,
    pub session: String,
    pub playlist_id: String,
    pub name: String,
    pub source: String,
    pub state: String,
    pub message: String,
    pub retries: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ImportJobError>,
    pub rows: Vec<ImportJobRowRecord>,
    pub entries: Vec<Entry>,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct PlaylistImportCreateRequest {
    pub expected_account_session: String,
    pub name: String,
    pub source: String,
    pub songs: Vec<Song>,
    #[serde(default)]
    pub auto_start: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct PlaylistImportStartRequest {
    pub expected_account_session: String,
    #[serde(default)]
    pub retry_missing: bool,
    #[serde(default)]
    pub retry_failed: bool,
    #[serde(default)]
    pub skip_current: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct PlaylistImportRetryPlaylistRequest {
    pub expected_account_session: String,
    pub playlist_id: String,
    pub name: String,
    #[serde(default)]
    pub entry_id: Option<String>,
}

struct ActiveWorker {
    job_id: String,
    session: String,
    cancel: watch::Sender<bool>,
}

#[derive(Default)]
pub struct PlaylistImportJobs {
    active: Mutex<Option<ActiveWorker>>,
}

impl PlaylistImportJobs {
    fn is_live(&self, job_id: &str, session: &str) -> bool {
        self.active
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|worker| worker.job_id == job_id && worker.session == session)
    }

    fn claim(&self, job_id: &str, session: &str) -> Option<watch::Receiver<bool>> {
        let mut active = self.active.lock().unwrap();
        if active
            .as_ref()
            .is_some_and(|worker| worker.job_id == job_id && worker.session == session)
        {
            return None;
        }
        if let Some(previous) = active.take() {
            let _ = previous.cancel.send(true);
        }
        let (tx, rx) = watch::channel(false);
        *active = Some(ActiveWorker {
            job_id: job_id.to_owned(),
            session: session.to_owned(),
            cancel: tx,
        });
        Some(rx)
    }

    pub fn stop_active(&self) {
        if let Some(worker) = self.active.lock().unwrap().take() {
            let _ = worker.cancel.send(true);
        }
    }

    fn release(&self, job_id: &str, session: &str) {
        let mut active = self.active.lock().unwrap();
        if active
            .as_ref()
            .is_some_and(|worker| worker.job_id == job_id && worker.session == session)
        {
            *active = None;
        }
    }

    pub(crate) fn stop_active_for_session(
        &self,
        connection: &rusqlite::Connection,
        expected_session: &str,
    ) -> Result<(), CommandError> {
        check_account_session(connection, expected_session)?;
        self.stop_active();
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn has_live_worker(&self) -> bool {
        self.active.lock().unwrap().is_some()
    }
}

pub(crate) trait ImportSearchBackend: Send + Sync {
    fn search<'a>(
        &'a self,
        keyword: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<SearchPage, CommandError>> + Send + 'a>>;

    fn video_parts<'a>(
        &'a self,
        bvid: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<VideoParts, CommandError>> + Send + 'a>>;
}

struct BilibiliImportBackend<'a> {
    provider: &'a BilibiliProvider,
}

impl ImportSearchBackend for BilibiliImportBackend<'_> {
    fn search<'a>(
        &'a self,
        keyword: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<SearchPage, CommandError>> + Send + 'a>> {
        Box::pin(async move {
            self.provider
                .search(keyword, 1, 20)
                .await
                .map_err(CommandError::bilibili)
        })
    }

    fn video_parts<'a>(
        &'a self,
        bvid: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<VideoParts, CommandError>> + Send + 'a>> {
        Box::pin(async move {
            self.provider
                .video_parts(bvid)
                .await
                .map_err(CommandError::bilibili)
        })
    }
}

fn is_batch_pause_error(error: &CommandError) -> bool {
    matches!(
        error.code,
        "bili_verification_required"
            | "bili_auth_required"
            | "bili_rate_limited"
            | "network_unavailable"
            | "upstream_unavailable"
            | "account_changed"
    )
}

fn is_unavailable_candidate_error(error: &CommandError) -> bool {
    matches!(
        error.code,
        "source_expired" | "source_unavailable" | "invalid_input"
    )
}

fn build_snapshot(
    connection: &rusqlite::Connection,
    jobs: &PlaylistImportJobs,
    mut stored: StoredImportJob,
) -> Result<ImportJobSnapshot, CommandError> {
    let session = account_session(connection).map_err(CommandError::database)?;
    let db_scope = scope(connection);
    let entries = imported_entries::list(connection, &stored.playlist_id).unwrap_or_default();
    if matches!(stored.state.as_str(), "matching" | "waiting" | "saving")
        && !jobs.is_live(&stored.id, &session)
    {
        stored.state = "paused".into();
        if stored.error.is_none() {
            stored.message = "上次进度已保留，可以继续导入".into();
        }
        let _ = PlaylistImportJobRepository::update_job(
            connection,
            &stored.id,
            &stored.state,
            &stored.message,
            stored.retries,
            stored.retry_at,
            stored.error.as_ref(),
        );
    }
    Ok(ImportJobSnapshot {
        id: stored.id,
        scope: db_scope,
        session,
        playlist_id: stored.playlist_id,
        name: stored.name,
        source: stored.source,
        state: stored.state,
        message: stored.message,
        retries: stored.retries,
        retry_at: stored.retry_at,
        error: stored.error,
        rows: stored.rows,
        entries,
    })
}

fn emit_job_changed(app: &tauri::AppHandle) {
    let Some(database) = app.try_state::<Database>() else {
        return;
    };
    let Some(jobs) = app.try_state::<PlaylistImportJobs>() else {
        return;
    };
    let snapshot = {
        let Ok(connection) = database.0.lock() else {
            return;
        };
        match PlaylistImportJobRepository::load_active(&connection) {
            Ok(Some(stored)) => build_snapshot(&connection, &jobs, stored).ok(),
            Ok(None) => None,
            Err(_) => return,
        }
    };
    let _ = app.emit(PLAYLIST_IMPORT_JOB_CHANGED_EVENT, snapshot);
}

async fn wait_cancelled_or(cancel: &mut watch::Receiver<bool>, duration: Duration) -> bool {
    if *cancel.borrow() {
        return true;
    }
    if duration.is_zero() {
        return false;
    }
    tokio::select! {
        biased;
        _ = cancel.wait_for(|stopped| *stopped) => true,
        _ = tokio::time::sleep(duration) => false,
    }
}

enum SingleSongOutcome {
    Matched(Box<crate::infrastructure::repositories::library::TrackInput>),
    Missing,
    Failed(CommandError),
    PauseBatch(CommandError),
    Cancelled,
}

async fn match_single_song<B: ImportSearchBackend>(
    backend: &B,
    song: &Song,
    affinities: &HashMap<String, u64>,
    cancel: &mut watch::Receiver<bool>,
    pacing: Duration,
    last_search: &mut Option<Instant>,
) -> SingleSongOutcome {
    let keywords = import_keywords(song);
    if keywords.is_empty() {
        return SingleSongOutcome::Missing;
    }
    let mut all_candidates = Vec::new();
    let mut seen_bvids = HashSet::new();
    let mut song_error: Option<CommandError> = None;

    for keyword in keywords {
        if *cancel.borrow() {
            return SingleSongOutcome::Cancelled;
        }
        if let Some(prev) = *last_search {
            let elapsed = prev.elapsed();
            if elapsed < pacing && wait_cancelled_or(cancel, pacing - elapsed).await {
                return SingleSongOutcome::Cancelled;
            }
        }
        *last_search = Some(Instant::now());

        let page = tokio::select! {
            biased;
            _ = cancel.wait_for(|stopped| *stopped) => return SingleSongOutcome::Cancelled,
            res = backend.search(&keyword) => res,
        };
        let page = match page {
            Ok(page) => page,
            Err(error) => {
                if is_batch_pause_error(&error) {
                    return SingleSongOutcome::PauseBatch(error);
                }
                song_error.get_or_insert(error);
                continue;
            }
        };

        let shortlist = shortlist_search_items(song, &page.items, affinities);
        let mut inspected = 0usize;
        for candidate in shortlist {
            if *cancel.borrow() {
                return SingleSongOutcome::Cancelled;
            }
            if !valid_bvid(&candidate.item.bvid) || !seen_bvids.insert(candidate.item.bvid.clone())
            {
                continue;
            }
            inspected += 1;
            let detail = tokio::select! {
                biased;
                _ = cancel.wait_for(|stopped| *stopped) => return SingleSongOutcome::Cancelled,
                res = backend.video_parts(&candidate.item.bvid) => res,
            };
            match detail {
                Ok(detail) => {
                    if detail.bvid != candidate.item.bvid {
                        continue;
                    }
                    let resolved = candidates_from_video_parts(&detail, &candidate.item);
                    let only_one = resolved.len() == 1 && all_candidates.is_empty();
                    all_candidates.extend(resolved);
                    if candidate.decisive
                        && only_one
                        && confirmed_import_leader(song, &all_candidates[0], affinities)
                        && let Some(track) = candidate_to_track_input(&all_candidates[0])
                    {
                        return SingleSongOutcome::Matched(Box::new(track));
                    }
                }
                Err(error) => {
                    if is_batch_pause_error(&error) {
                        return SingleSongOutcome::PauseBatch(error);
                    }
                    if !is_unavailable_candidate_error(&error) {
                        song_error.get_or_insert(error);
                    }
                }
            }
            if inspected >= 3 && choose_import_match(song, &all_candidates, affinities).is_some() {
                break;
            }
        }
        if let Some(best) = choose_import_match(song, &all_candidates, affinities)
            && best.play_count.unwrap_or(0) >= 10_000
            && let Some(track) = candidate_to_track_input(&best)
        {
            return SingleSongOutcome::Matched(Box::new(track));
        }
    }

    if let Some(best) = choose_import_match(song, &all_candidates, affinities)
        && let Some(track) = candidate_to_track_input(&best)
    {
        return SingleSongOutcome::Matched(Box::new(track));
    }
    if let Some(error) = song_error {
        return SingleSongOutcome::Failed(error);
    }
    SingleSongOutcome::Missing
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn execute_import_job<B, Notify>(
    database: &Database,
    backend: &B,
    diagnostics: &Diagnostics,
    timeline: Option<&OperationTimeline>,
    jobs: &PlaylistImportJobs,
    job_id: &str,
    session: &str,
    mut cancel: watch::Receiver<bool>,
    pacing: Duration,
    mut on_change: Notify,
) where
    B: ImportSearchBackend,
    Notify: FnMut(),
{
    let started_at = Instant::now();
    let timeline_key = format!("playlist-import:{job_id}");
    if let Some(tl) = timeline {
        let mut event = TimelineEvent::native(
            timeline_key.clone(),
            format!("import-start-{job_id}"),
            "execute",
            tl.now_ms(),
            None,
        );
        event.subject = Some("content".into());
        event.outcome = Some("started".into());
        tl.record_native(&timeline_key, event);
    }

    // Step 1: Ensure canonical `imported_entries` are seeded & synchronized, and
    // load uploader affinities + already-used track IDs.
    let (playlist_id, affinities) = {
        let Ok(connection) = database.0.lock() else {
            jobs.release(job_id, session);
            return;
        };
        if check_account_session(&connection, session).is_err() {
            jobs.release(job_id, session);
            return;
        }
        let Ok(Some(job)) = PlaylistImportJobRepository::load_by_id(&connection, job_id) else {
            jobs.release(job_id, session);
            return;
        };
        let existing_entries =
            imported_entries::list(&connection, &job.playlist_id).unwrap_or_default();
        let entries = if existing_entries.is_empty() {
            let seed_rows: Vec<SeedRow> = job
                .rows
                .iter()
                .map(|row| SeedRow {
                    order: row.order,
                    song: row.song.clone().normalized_for_import(),
                })
                .collect();
            if let Err(reason) = imported_entries::seed(
                &connection,
                &job.playlist_id,
                &job.name,
                &job.source,
                &seed_rows,
            ) {
                let err = CommandError::validation(reason);
                let job_err = ImportJobError::from(&err);
                let _ = PlaylistImportJobRepository::update_job(
                    &connection,
                    job_id,
                    "paused",
                    &job_err.message,
                    job.retries,
                    None,
                    Some(&job_err),
                );
                jobs.release(job_id, session);
                on_change();
                return;
            }
            imported_entries::list(&connection, &job.playlist_id).unwrap_or_default()
        } else {
            existing_entries
        };
        let _ = PlaylistImportJobRepository::sync_entries(&connection, job_id, &entries);
        let affinities = SongRecognitionRepository::uploader_affinities(&connection)
            .map(|items| build_uploader_affinity_map(&items))
            .unwrap_or_default();
        (job.playlist_id, affinities)
    };
    on_change();

    let mut last_search: Option<Instant> = None;
    let mut final_outcome = "succeeded";

    loop {
        if *cancel.borrow() {
            final_outcome = "cancelled";
            break;
        }
        let next_row = {
            let Ok(connection) = database.0.lock() else {
                final_outcome = "failed";
                break;
            };
            if check_account_session(&connection, session).is_err() {
                final_outcome = "cancelled";
                break;
            }
            match PlaylistImportJobRepository::next_pending_row(&connection, job_id) {
                Ok(Some(row)) => {
                    let message = format!("正在匹配「{}」", row.song.title);
                    let _ = PlaylistImportJobRepository::update_job(
                        &connection,
                        job_id,
                        "matching",
                        &message,
                        0,
                        None,
                        None,
                    );
                    Some(row)
                }
                Ok(None) => None,
                Err(_) => {
                    final_outcome = "failed";
                    break;
                }
            }
        };

        let Some(row) = next_row else {
            // All rows processed! Finalize as done.
            if let Ok(connection) = database.0.lock()
                && check_account_session(&connection, session).is_ok()
            {
                let has_failed = PlaylistImportJobRepository::load_by_id(&connection, job_id)
                    .ok()
                    .flatten()
                    .is_some_and(|job| job.rows.iter().any(|r| r.status == "failed"));
                let done_message = if has_failed {
                    "导入完成，部分歌曲匹配异常，可跳过或重试"
                } else {
                    "导入完成"
                };
                let _ = PlaylistImportJobRepository::update_job(
                    &connection,
                    job_id,
                    "done",
                    done_message,
                    0,
                    None,
                    None,
                );
            }
            on_change();
            break;
        };

        on_change();
        let outcome = match_single_song(
            backend,
            &row.song,
            &affinities,
            &mut cancel,
            pacing,
            &mut last_search,
        )
        .await;

        match outcome {
            SingleSongOutcome::Cancelled => {
                final_outcome = "cancelled";
                break;
            }
            SingleSongOutcome::PauseBatch(error) => {
                if error.code == "account_changed" || error.message == "ACCOUNT_SESSION_EXPIRED" {
                    final_outcome = "cancelled";
                    break;
                }
                let Ok(connection) = database.0.lock() else {
                    final_outcome = "failed";
                    break;
                };
                if check_account_session(&connection, session).is_err() {
                    final_outcome = "cancelled";
                    break;
                }
                let profile = active_profile_id(database);
                let attached = error.attach_diagnostic(
                    diagnostics,
                    profile,
                    Area::Import,
                    Step::ImportMatch,
                    Some(Source::Imported),
                    None,
                );
                let job_err = ImportJobError::from(&attached);
                let retries = PlaylistImportJobRepository::load_by_id(&connection, job_id)
                    .ok()
                    .flatten()
                    .map_or(0, |j| j.retries.saturating_add(1));
                let _ = PlaylistImportJobRepository::update_job(
                    &connection,
                    job_id,
                    "paused",
                    &job_err.message,
                    retries,
                    job_err.retry_at,
                    Some(&job_err),
                );
                drop(connection);
                final_outcome = "failed";
                on_change();
                break;
            }
            SingleSongOutcome::Failed(error) => {
                // E-02 batch single-song fault isolation: mark ONLY this song as
                // `failed` with its structured diagnostic error and keep advancing!
                database.yield_if_high_priority_waiting();
                let Ok(connection) = database.lock_background() else {
                    final_outcome = "failed";
                    break;
                };
                if check_account_session(&connection, session).is_err() {
                    final_outcome = "cancelled";
                    break;
                }
                let profile = active_profile_id(database);
                let attached = error.attach_diagnostic(
                    diagnostics,
                    profile,
                    Area::Import,
                    Step::ImportMatch,
                    Some(Source::Imported),
                    None,
                );
                let row_err = ImportJobError::from(&attached);
                let _ = PlaylistImportJobRepository::update_row(
                    &connection,
                    job_id,
                    row.order,
                    "failed",
                    None,
                    Some(&row_err.message),
                    Some(&row_err),
                );
                drop(connection);
                on_change();
            }
            SingleSongOutcome::Missing => {
                database.yield_if_high_priority_waiting();
                let Ok(connection) = database.lock_background() else {
                    final_outcome = "failed";
                    break;
                };
                if check_account_session(&connection, session).is_err() {
                    final_outcome = "cancelled";
                    break;
                }
                let _ = PlaylistImportJobRepository::update_row(
                    &connection,
                    job_id,
                    row.order,
                    "missing",
                    None,
                    Some("暂未找到合适版本"),
                    None,
                );
                drop(connection);
                on_change();
            }
            SingleSongOutcome::Matched(track) => {
                database.yield_if_high_priority_waiting();
                let Ok(connection) = database.lock_background() else {
                    final_outcome = "failed";
                    break;
                };
                if check_account_session(&connection, session).is_err() {
                    final_outcome = "cancelled";
                    break;
                }
                let entries = imported_entries::list(&connection, &playlist_id).unwrap_or_default();
                let duplicate = entries
                    .iter()
                    .any(|entry| entry.track_id.as_deref() == Some(track.id.as_str()));
                if duplicate {
                    let _ = PlaylistImportJobRepository::update_row(
                        &connection,
                        job_id,
                        row.order,
                        "missing",
                        None,
                        Some("该视频已被歌单中另一首歌曲使用"),
                        None,
                    );
                    drop(connection);
                    on_change();
                    continue;
                }
                let target_entry = row
                    .entry_id
                    .as_deref()
                    .and_then(|id| entries.iter().find(|e| e.entry_id == id))
                    .or_else(|| entries.iter().find(|e| e.order == row.order));
                let Some(entry) = target_entry else {
                    let _ = PlaylistImportJobRepository::update_row(
                        &connection,
                        job_id,
                        row.order,
                        "missing",
                        None,
                        Some("导入条目已变更"),
                        None,
                    );
                    drop(connection);
                    on_change();
                    continue;
                };
                if let Some(existing_track_id) = entry.track_id.as_deref() {
                    // Already bound manually or by cloud sync — keep canonical binding!
                    let _ = PlaylistImportJobRepository::update_row(
                        &connection,
                        job_id,
                        row.order,
                        "saved",
                        Some(existing_track_id),
                        None,
                        None,
                    );
                    drop(connection);
                    on_change();
                    continue;
                }
                let change = Change {
                    entry_id: entry.entry_id.clone(),
                    expected_revision: entry.revision.clone(),
                    track: (*track).clone(),
                    mode: "automatic".into(),
                };
                match imported_entries::bind(&connection, &playlist_id, &[change]) {
                    Ok(()) => {
                        let _ = PlaylistImportJobRepository::update_row(
                            &connection,
                            job_id,
                            row.order,
                            "saved",
                            Some(&track.id),
                            None,
                            None,
                        );
                    }
                    Err(reason) => {
                        let err = CommandError::validation(reason);
                        let row_err = ImportJobError::from(&err);
                        let _ = PlaylistImportJobRepository::update_row(
                            &connection,
                            job_id,
                            row.order,
                            "missing",
                            None,
                            Some(&row_err.message),
                            None,
                        );
                    }
                }
                drop(connection);
                on_change();
            }
        }
    }

    jobs.release(job_id, session);
    on_change();

    if let Some(tl) = timeline {
        let mut event = TimelineEvent::native(
            timeline_key.clone(),
            format!("import-finish-{job_id}"),
            "state",
            tl.now_ms(),
            Some(started_at.elapsed()),
        );
        event.subject = Some("content".into());
        event.outcome = Some(final_outcome.into());
        tl.record_native(&timeline_key, event);
    }
}

fn spawn_import_worker(app: &tauri::AppHandle, job_id: String, session: String) {
    let jobs = app.state::<PlaylistImportJobs>();
    let Some(cancel) = jobs.claim(&job_id, &session) else {
        return;
    };
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let database = app_handle.state::<Database>();
        let provider = app_handle.state::<BilibiliProvider>();
        let diagnostics = app_handle.state::<Diagnostics>();
        let timeline = app_handle.state::<OperationTimeline>();
        let jobs = app_handle.state::<PlaylistImportJobs>();
        let backend = BilibiliImportBackend {
            provider: &provider,
        };
        execute_import_job(
            &database,
            &backend,
            &diagnostics,
            Some(&timeline),
            &jobs,
            &job_id,
            &session,
            cancel,
            DEFAULT_SEARCH_PACING,
            || emit_job_changed(&app_handle),
        )
        .await;
    });
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn playlist_import_job_status(
    database: State<'_, Database>,
    jobs: State<'_, PlaylistImportJobs>,
) -> Result<Option<ImportJobSnapshot>, CommandError> {
    let connection = database.0.lock().map_err(CommandError::database)?;
    let Some(stored) =
        PlaylistImportJobRepository::load_active(&connection).map_err(CommandError::database)?
    else {
        return Ok(None);
    };
    build_snapshot(&connection, &jobs, stored).map(Some)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn playlist_import_job_create(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    jobs: State<'_, PlaylistImportJobs>,
    request: PlaylistImportCreateRequest,
) -> Result<ImportJobSnapshot, CommandError> {
    if request.songs.is_empty() {
        return Err(CommandError::validation("这份歌单没有可导入的歌曲"));
    }
    let trimmed_name: String = request.name.trim().chars().take(80).collect();
    let name = if trimmed_name.is_empty() {
        "导入的歌单".to_owned()
    } else {
        trimmed_name
    };
    let source = match request.source.as_str() {
        "text" | "netease" | "qq" | "kugou" | "kuwo" | "migu" | "spotify" | "apple" => {
            request.source.clone()
        }
        _ => "text".to_owned(),
    };
    let job_id = uuid::Uuid::new_v4().to_string();
    let playlist_id = format!("import:{job_id}");
    let normalized_rows: Vec<(usize, Song)> = request
        .songs
        .into_iter()
        .enumerate()
        .map(|(order, song)| (order, song.normalized_for_import()))
        .collect();

    let snapshot = {
        let connection = database.0.lock().map_err(CommandError::database)?;
        jobs.stop_active_for_session(&connection, &request.expected_account_session)?;
        PlaylistImportJobRepository::create_job(
            &connection,
            &job_id,
            &playlist_id,
            &name,
            &source,
            &normalized_rows,
        )
        .map_err(CommandError::database)?;
        let seed_rows: Vec<SeedRow> = normalized_rows
            .iter()
            .map(|(order, song)| SeedRow {
                order: *order,
                song: song.clone(),
            })
            .collect();
        imported_entries::seed(&connection, &playlist_id, &name, &source, &seed_rows)
            .map_err(CommandError::validation)?;
        let entries =
            imported_entries::list(&connection, &playlist_id).map_err(CommandError::validation)?;
        PlaylistImportJobRepository::sync_entries(&connection, &job_id, &entries)
            .map_err(CommandError::database)?;
        if request.auto_start {
            PlaylistImportJobRepository::update_job(
                &connection,
                &job_id,
                "matching",
                "正在匹配歌曲",
                0,
                None,
                None,
            )
            .map_err(CommandError::database)?;
        }
        let stored = PlaylistImportJobRepository::load_by_id(&connection, &job_id)
            .map_err(CommandError::database)?
            .ok_or_else(|| CommandError::database("创建导入任务失败"))?;
        if request.auto_start {
            // Return snapshot in matching state before worker spawns.
            ImportJobSnapshot {
                id: stored.id,
                scope: scope(&connection),
                session: request.expected_account_session.clone(),
                playlist_id: stored.playlist_id,
                name: stored.name,
                source: stored.source,
                state: "matching".into(),
                message: "正在匹配歌曲".into(),
                retries: 0,
                retry_at: None,
                error: None,
                rows: stored.rows,
                entries,
            }
        } else {
            build_snapshot(&connection, &jobs, stored)?
        }
    };

    if request.auto_start {
        spawn_import_worker(&app, job_id, request.expected_account_session);
    }
    emit_job_changed(&app);
    Ok(snapshot)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn playlist_import_job_start(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    jobs: State<'_, PlaylistImportJobs>,
    request: PlaylistImportStartRequest,
) -> Result<ImportJobSnapshot, CommandError> {
    let (job_id, snapshot, should_spawn) = {
        let connection = database.0.lock().map_err(CommandError::database)?;
        check_account_session(&connection, &request.expected_account_session)?;
        let stored = PlaylistImportJobRepository::load_active(&connection)
            .map_err(CommandError::database)?
            .ok_or_else(|| CommandError::validation("没有可继续的导入任务"))?;
        let job_id = stored.id.clone();
        if jobs.is_live(&job_id, &request.expected_account_session) {
            return build_snapshot(&connection, &jobs, stored);
        }
        if request.skip_current {
            PlaylistImportJobRepository::skip_first_pending(&connection, &job_id)
                .map_err(CommandError::database)?;
        }
        if request.retry_missing || request.retry_failed {
            PlaylistImportJobRepository::reset_rows_to_pending(
                &connection,
                &job_id,
                request.retry_missing,
                request.retry_failed,
            )
            .map_err(CommandError::database)?;
        }
        let has_pending = PlaylistImportJobRepository::next_pending_row(&connection, &job_id)
            .map_err(CommandError::database)?
            .is_some();
        if has_pending {
            PlaylistImportJobRepository::update_job(
                &connection,
                &job_id,
                "matching",
                "正在匹配歌曲",
                0,
                None,
                None,
            )
            .map_err(CommandError::database)?;
        } else {
            PlaylistImportJobRepository::update_job(
                &connection,
                &job_id,
                "done",
                "导入完成",
                0,
                None,
                None,
            )
            .map_err(CommandError::database)?;
        }
        let updated = PlaylistImportJobRepository::load_by_id(&connection, &job_id)
            .map_err(CommandError::database)?
            .ok_or_else(|| CommandError::validation("导入任务已不存在"))?;
        let entries = imported_entries::list(&connection, &updated.playlist_id).unwrap_or_default();
        let snapshot = ImportJobSnapshot {
            id: updated.id,
            scope: scope(&connection),
            session: request.expected_account_session.clone(),
            playlist_id: updated.playlist_id,
            name: updated.name,
            source: updated.source,
            state: updated.state,
            message: updated.message,
            retries: updated.retries,
            retry_at: updated.retry_at,
            error: updated.error,
            rows: updated.rows,
            entries,
        };
        (job_id, snapshot, has_pending)
    };
    if should_spawn {
        spawn_import_worker(&app, job_id, request.expected_account_session);
    }
    emit_job_changed(&app);
    Ok(snapshot)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn playlist_import_job_retry_playlist(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    jobs: State<'_, PlaylistImportJobs>,
    request: PlaylistImportRetryPlaylistRequest,
) -> Result<Option<ImportJobSnapshot>, CommandError> {
    let job_id = format!("retry:{}:{}", request.playlist_id, uuid::Uuid::new_v4());
    let (snapshot, should_spawn) = {
        let connection = database.0.lock().map_err(CommandError::database)?;
        jobs.stop_active_for_session(&connection, &request.expected_account_session)?;
        let entries = imported_entries::list(&connection, &request.playlist_id)
            .map_err(CommandError::validation)?;
        let pending = PlaylistImportJobRepository::create_retry_job(
            &connection,
            &job_id,
            &request.playlist_id,
            &request.name,
            "text",
            &entries,
            request.entry_id.as_deref(),
        )
        .map_err(CommandError::database)?;
        if pending == 0 {
            PlaylistImportJobRepository::clear_active(&connection)
                .map_err(CommandError::database)?;
            return Ok(None);
        }
        PlaylistImportJobRepository::update_job(
            &connection,
            &job_id,
            "matching",
            "正在匹配歌曲",
            0,
            None,
            None,
        )
        .map_err(CommandError::database)?;
        let stored = PlaylistImportJobRepository::load_by_id(&connection, &job_id)
            .map_err(CommandError::database)?
            .ok_or_else(|| CommandError::database("创建重试任务失败"))?;
        let snapshot = ImportJobSnapshot {
            id: stored.id,
            scope: scope(&connection),
            session: request.expected_account_session.clone(),
            playlist_id: stored.playlist_id,
            name: stored.name,
            source: stored.source,
            state: "matching".into(),
            message: "正在匹配歌曲".into(),
            retries: 0,
            retry_at: None,
            error: None,
            rows: stored.rows,
            entries,
        };
        (snapshot, true)
    };
    if should_spawn {
        spawn_import_worker(&app, job_id, request.expected_account_session);
    }
    emit_job_changed(&app);
    Ok(Some(snapshot))
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn playlist_import_job_pause(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    jobs: State<'_, PlaylistImportJobs>,
    expected_account_session: String,
) -> Result<Option<ImportJobSnapshot>, CommandError> {
    let snapshot = {
        let connection = database.0.lock().map_err(CommandError::database)?;
        jobs.stop_active_for_session(&connection, &expected_account_session)?;
        let Some(stored) = PlaylistImportJobRepository::load_active(&connection)
            .map_err(CommandError::database)?
        else {
            return Ok(None);
        };
        if matches!(stored.state.as_str(), "matching" | "waiting" | "saving") {
            PlaylistImportJobRepository::update_job(
                &connection,
                &stored.id,
                "paused",
                "已暂停，进度已保留",
                stored.retries,
                stored.retry_at,
                stored.error.as_ref(),
            )
            .map_err(CommandError::database)?;
        }
        let refreshed = PlaylistImportJobRepository::load_by_id(&connection, &stored.id)
            .map_err(CommandError::database)?;
        refreshed
            .map(|item| build_snapshot(&connection, &jobs, item))
            .transpose()?
    };
    emit_job_changed(&app);
    Ok(snapshot)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn playlist_import_job_clear(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    jobs: State<'_, PlaylistImportJobs>,
    expected_account_session: String,
) -> Result<(), CommandError> {
    {
        let connection = database.0.lock().map_err(CommandError::database)?;
        jobs.stop_active_for_session(&connection, &expected_account_session)?;
        PlaylistImportJobRepository::clear_active(&connection).map_err(CommandError::database)?;
    }
    emit_job_changed(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::providers::bilibili::{SearchItem, VideoPart};
    use std::sync::atomic::{AtomicUsize, Ordering};

    type SearchHandler = Box<dyn Fn(&str) -> Result<SearchPage, CommandError> + Send + Sync>;
    type DetailHandler = Box<dyn Fn(&str) -> Result<VideoParts, CommandError> + Send + Sync>;

    struct MockBackend {
        search_fn: SearchHandler,
        detail_fn: DetailHandler,
    }

    impl ImportSearchBackend for MockBackend {
        fn search<'a>(
            &'a self,
            keyword: &'a str,
        ) -> Pin<Box<dyn Future<Output = Result<SearchPage, CommandError>> + Send + 'a>> {
            let result = (self.search_fn)(keyword);
            Box::pin(async move { result })
        }

        fn video_parts<'a>(
            &'a self,
            bvid: &'a str,
        ) -> Pin<Box<dyn Future<Output = Result<VideoParts, CommandError>> + Send + 'a>> {
            let result = (self.detail_fn)(bvid);
            Box::pin(async move { result })
        }
    }

    fn test_song(id: &str, title: &str, artist: &str) -> Song {
        Song {
            source_id: id.into(),
            title: title.into(),
            artists: vec![artist.into()],
            aliases: Vec::new(),
            duration_seconds: Some(240.0),
            album: None,
            cover_url: None,
        }
    }

    fn ok_search_item(bvid: &str, title: &str) -> SearchItem {
        SearchItem {
            published_at: None,
            bvid: bvid.into(),
            title: title.into(),
            uploader_name: "音乐UP".into(),
            uploader_id: 7,
            cover_url: "https://example.test/cover.jpg".into(),
            duration_seconds: 240,
            play_count: 100_000,
            comment_count: Some(500),
            description: String::new(),
        }
    }

    fn ok_video_parts(bvid: &str, cid: i64, title: &str) -> VideoParts {
        VideoParts {
            access: None,
            play_count: Some(100_000),
            comment_count: Some(500),
            published_at: None,
            bvid: bvid.into(),
            aid: cid,
            title: title.into(),
            cover_url: "https://example.test/cover.jpg".into(),
            uploader_name: "音乐UP".into(),
            uploader_id: 7,
            parts: vec![VideoPart {
                cid,
                page: 1,
                title: title.into(),
                duration_seconds: 240,
                cover_url: "https://example.test/cover.jpg".into(),
                first_frame_url: String::new(),
            }],
            season: None,
        }
    }

    #[tokio::test]
    async fn single_song_unexpected_error_is_isolated_and_batch_continues_e02() {
        let dir =
            std::env::temp_dir().join(format!("bilimusic-import-e02-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let db = Database::open_at(dir.clone()).unwrap();
        let diagnostics = Diagnostics::open(dir.join("diag"));
        let jobs = PlaylistImportJobs::default();
        let job_id = "job-e02";
        let playlist_id = "import:job-e02";
        let songs = vec![
            (0, test_song("1", "晴天", "周杰伦")),
            (1, test_song("2", "异常单曲", "测试歌手")),
            (2, test_song("3", "红豆", "王菲")),
        ];
        let session = {
            let conn = db.0.lock().unwrap();
            PlaylistImportJobRepository::create_job(
                &conn,
                job_id,
                playlist_id,
                "测试歌单",
                "text",
                &songs,
            )
            .unwrap();
            account_session(&conn).unwrap()
        };

        let backend = MockBackend {
            search_fn: Box::new(|keyword| {
                if keyword.contains("异常单曲") {
                    return Err(CommandError::new(
                        "bili_unexpected_response",
                        "B 站返回了无法读取的响应",
                        true,
                    ));
                }
                if keyword.contains("晴天") {
                    return Ok(SearchPage {
                        items: vec![ok_search_item("BV1GJ411x7h7", "周杰伦《晴天》")],
                        page: 1,
                        page_size: 20,
                        total: 1,
                    });
                }
                Ok(SearchPage {
                    items: vec![ok_search_item("BV1Wr4218772", "王菲《红豆》")],
                    page: 1,
                    page_size: 20,
                    total: 1,
                })
            }),
            detail_fn: Box::new(|bvid| {
                if bvid == "BV1GJ411x7h7" {
                    Ok(ok_video_parts(bvid, 101, "周杰伦《晴天》"))
                } else {
                    Ok(ok_video_parts(bvid, 202, "王菲《红豆》"))
                }
            }),
        };

        let cancel = jobs.claim(job_id, &session).unwrap();
        execute_import_job(
            &db,
            &backend,
            &diagnostics,
            None,
            &jobs,
            job_id,
            &session,
            cancel,
            Duration::ZERO,
            || {},
        )
        .await;

        assert!(
            !jobs.has_live_worker(),
            "worker must exit when batch finishes (zero idle task)"
        );
        let conn = db.0.lock().unwrap();
        let stored = PlaylistImportJobRepository::load_by_id(&conn, job_id)
            .unwrap()
            .unwrap();
        assert_eq!(stored.state, "done");
        assert_eq!(stored.rows[0].status, "saved");
        assert_eq!(stored.rows[1].status, "failed");
        let row_error = stored.rows[1]
            .error
            .as_ref()
            .expect("failed row keeps structured error");
        assert_eq!(row_error.code, "bili_unexpected_response");
        assert!(
            row_error.operation.is_some(),
            "unexpected single-song error must attach sanitized diagnostic operation ID"
        );
        assert_eq!(stored.rows[2].status, "saved");
        drop(conn);
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn verification_required_pauses_cleanly_survives_restart_and_resumes_or_skips() {
        let dir =
            std::env::temp_dir().join(format!("bilimusic-import-verify-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let diagnostics = Diagnostics::open(dir.join("diag"));
        let job_id = "job-verify";
        let playlist_id = "import:job-verify";
        let songs = vec![
            (0, test_song("1", "晴天", "周杰伦")),
            (1, test_song("2", "夜曲", "周杰伦")),
            (2, test_song("3", "红豆", "王菲")),
        ];

        // Phase 1: Song 0 succeeds, song 1 hits VerificationRequired -> pauses cleanly.
        {
            let db = Database::open_at(dir.clone()).unwrap();
            let jobs = PlaylistImportJobs::default();
            let session = {
                let conn = db.0.lock().unwrap();
                PlaylistImportJobRepository::create_job(
                    &conn,
                    job_id,
                    playlist_id,
                    "验证测试歌单",
                    "netease",
                    &songs,
                )
                .unwrap();
                account_session(&conn).unwrap()
            };
            let backend = MockBackend {
                search_fn: Box::new(|keyword| {
                    if keyword.contains("晴天") {
                        return Ok(SearchPage {
                            items: vec![ok_search_item("BV1GJ411x7h7", "周杰伦《晴天》")],
                            page: 1,
                            page_size: 20,
                            total: 1,
                        });
                    }
                    Err(CommandError::new(
                        "bili_verification_required",
                        "B 站要求安全验证，完成网页验证后即可继续",
                        false,
                    )
                    .with_stage("search")
                    .with_http_status(412))
                }),
                detail_fn: Box::new(|bvid| Ok(ok_video_parts(bvid, 101, "周杰伦《晴天》"))),
            };
            let cancel = jobs.claim(job_id, &session).unwrap();
            execute_import_job(
                &db,
                &backend,
                &diagnostics,
                None,
                &jobs,
                job_id,
                &session,
                cancel,
                Duration::ZERO,
                || {},
            )
            .await;
            assert!(!jobs.has_live_worker());
        }

        // Phase 2: Simulate full app restart by reopening Database::open_at!
        let reopened = Database::open_at(dir.clone()).unwrap();
        let jobs = PlaylistImportJobs::default();
        let session = {
            let conn = reopened.0.lock().unwrap();
            let stored = PlaylistImportJobRepository::load_active(&conn)
                .unwrap()
                .expect("persisted job must survive restart");
            let snapshot = build_snapshot(&conn, &jobs, stored).unwrap();
            assert_eq!(snapshot.state, "paused");
            assert_eq!(
                snapshot.error.as_ref().map(|e| e.code.as_str()),
                Some("bili_verification_required")
            );
            assert_eq!(snapshot.rows[0].status, "saved");
            assert_eq!(snapshot.rows[1].status, "pending");
            assert_eq!(snapshot.rows[2].status, "pending");
            // Simulate user clicking "跳过此首继续" on song 1, then resuming from song 2!
            let skipped = PlaylistImportJobRepository::skip_first_pending(&conn, job_id)
                .unwrap()
                .expect("should skip song 1");
            assert_eq!(skipped.order, 1);
            account_session(&conn).unwrap()
        };

        let search_calls = std::sync::Arc::new(AtomicUsize::new(0));
        let calls_ref = std::sync::Arc::clone(&search_calls);
        let backend = MockBackend {
            search_fn: Box::new(move |keyword| {
                calls_ref.fetch_add(1, Ordering::SeqCst);
                assert!(
                    keyword.contains("红豆"),
                    "resumed job must NOT re-search already saved song 0 or skipped song 1: got {keyword}"
                );
                Ok(SearchPage {
                    items: vec![ok_search_item("BV1Wr4218772", "王菲《红豆》")],
                    page: 1,
                    page_size: 20,
                    total: 1,
                })
            }),
            detail_fn: Box::new(|bvid| Ok(ok_video_parts(bvid, 303, "王菲《红豆》"))),
        };
        let cancel = jobs.claim(job_id, &session).unwrap();
        execute_import_job(
            &reopened,
            &backend,
            &diagnostics,
            None,
            &jobs,
            job_id,
            &session,
            cancel,
            Duration::ZERO,
            || {},
        )
        .await;

        assert_eq!(search_calls.load(Ordering::SeqCst), 1);
        assert!(!jobs.has_live_worker());
        let conn = reopened.0.lock().unwrap();
        let finished = PlaylistImportJobRepository::load_by_id(&conn, job_id)
            .unwrap()
            .unwrap();
        assert_eq!(finished.state, "done");
        assert_eq!(finished.rows[0].status, "saved");
        assert_eq!(finished.rows[1].status, "missing");
        assert_eq!(finished.rows[2].status, "saved");
        drop(conn);
        drop(reopened);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn stale_session_cannot_stop_live_import_job_and_switch_does_not_leak_diagnostics() {
        let dir = std::env::temp_dir().join(format!(
            "bilimusic-import-acct-iso-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir(&dir).unwrap();
        let db = std::sync::Arc::new(Database::open_at(dir.clone()).unwrap());
        let diagnostics = Diagnostics::open(dir.join("diag"));
        let jobs = PlaylistImportJobs::default();

        // 1. Stale session MUST NOT kill a live job belonging to the current session.
        let current_session = {
            let conn = db.0.lock().unwrap();
            account_session(&conn).unwrap()
        };
        let mut live_cancel = jobs.claim("job-live", &current_session).unwrap();
        {
            let conn = db.0.lock().unwrap();
            let err = jobs
                .stop_active_for_session(&conn, "stale-previous-session")
                .unwrap_err();
            assert_eq!(err.message, "ACCOUNT_SESSION_EXPIRED");
        }
        assert!(
            jobs.is_live("job-live", &current_session),
            "stale session must leave live job untouched"
        );
        assert!(!*live_cancel.borrow_and_update());
        jobs.release("job-live", &current_session);

        // 2. Account switch mid-request (both Failed and PauseBatch) must write
        //    ZERO DB rows and ZERO diagnostics into the newly switched profile.
        let job_id = "job-before-switch";
        let playlist_id = "import:job-before-switch";
        let rows = vec![(0, test_song("1", "晴天", "周杰伦"))];
        let old_session = {
            let conn = db.0.lock().unwrap();
            PlaylistImportJobRepository::create_job(
                &conn,
                job_id,
                playlist_id,
                "切号前歌单",
                "netease",
                &rows,
            )
            .unwrap();
            let seed_rows: Vec<SeedRow> = rows
                .iter()
                .map(|(order, song)| SeedRow {
                    order: *order,
                    song: song.clone(),
                })
                .collect();
            imported_entries::seed(&conn, playlist_id, "切号前歌单", "netease", &seed_rows)
                .unwrap();
            account_session(&conn).unwrap()
        };

        for err_kind in ["unexpected_fail", "pause_batch"] {
            // Re-enter guest profile for each case before switching to uid 99999.
            db.switch(None, None).unwrap();
            let session_a = {
                let conn = db.0.lock().unwrap();
                let _ =
                    PlaylistImportJobRepository::reset_rows_to_pending(&conn, job_id, true, true);
                PlaylistImportJobRepository::update_job(
                    &conn,
                    job_id,
                    "matching",
                    "正在匹配歌曲",
                    0,
                    None,
                    None,
                )
                .unwrap();
                account_session(&conn).unwrap()
            };
            assert_ne!(session_a, "");
            let _ = &old_session;

            let db_for_search = std::sync::Arc::clone(&db);
            let kind = err_kind.to_owned();
            let backend = MockBackend {
                search_fn: Box::new(move |_| {
                    // Simulate user logging into account 99999 while search is in flight.
                    db_for_search
                        .switch(Some(99999), Some("SESSDATA=new"))
                        .unwrap();
                    if kind == "pause_batch" {
                        Err(CommandError::new(
                            "bili_verification_required",
                            "需要完成验证",
                            true,
                        ))
                    } else {
                        Err(CommandError::provider("malformed search payload"))
                    }
                }),
                detail_fn: Box::new(|_| unreachable!("detail should not be called")),
            };

            let cancel = jobs.claim(job_id, &session_a).unwrap();
            execute_import_job(
                &db,
                &backend,
                &diagnostics,
                None,
                &jobs,
                job_id,
                &session_a,
                cancel,
                Duration::ZERO,
                || {},
            )
            .await;

            assert!(!jobs.has_live_worker());
            // New profile (99999) must have ZERO import jobs and ZERO leaked diagnostics!
            let new_profile_job = {
                let conn = db.0.lock().unwrap();
                PlaylistImportJobRepository::load_active(&conn).unwrap()
            };
            assert!(
                new_profile_job.is_none(),
                "old account worker must never write into new account's database ({err_kind})"
            );
            let leaked = diagnostics
                .snapshot_filtered("99999".to_owned(), None, Some(Area::Import))
                .await
                .unwrap();
            assert!(
                leaked.is_empty(),
                "old account error must never leak diagnostics into new account profile 99999 ({err_kind}), got {} records",
                leaked.len()
            );
        }

        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
