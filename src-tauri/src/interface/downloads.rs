use super::error::CommandError;
use crate::infrastructure::database::Database;
use crate::infrastructure::providers::bilibili::{BilibiliProvider, valid_bvid};
use crate::infrastructure::repositories::downloads::{
    DownloadOptions, DownloadRecord, DownloadRepository, RemoveDownloadError,
};
use crate::infrastructure::repositories::library::{LibraryRepository, TrackRecord};
use crate::infrastructure::repositories::loudness::LoudnessRepository;
use crate::infrastructure::storage_governance::{
    ReserveError, StorageErrorKind, StorageState, VolumeReservation, WriteClass, classify_io_error,
};
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{Emitter, Manager, State};
use tokio::io::AsyncWriteExt;
use tokio::sync::watch;

mod publish;
pub mod queue;

pub use queue::{DOWNLOAD_QUEUE_CHANGED_EVENT, DownloadQueueState};

pub(crate) fn emit_queue_changed(app: &tauri::AppHandle) {
    let Some(database) = app.try_state::<Database>() else {
        return;
    };
    let Some(queue) = app.try_state::<DownloadQueueState>() else {
        return;
    };
    let snapshot = {
        let Ok(connection) = database.0.lock() else {
            return;
        };
        queue.snapshot(&connection, Vec::new()).ok()
    };
    if let Some(snapshot) = snapshot {
        let _ = app.emit(DOWNLOAD_QUEUE_CHANGED_EVENT, snapshot);
    }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn downloads_list(
    database: State<'_, Database>,
) -> Result<Vec<DownloadRecord>, CommandError> {
    let mut records = {
        let connection = database.0.lock().map_err(CommandError::database)?;
        DownloadRepository::list_with_tracks(&connection).map_err(CommandError::database)?
    };
    tokio::task::spawn_blocking(move || {
        for record in &mut records {
            record.check_file();
        }
        records
    })
    .await
    .map_err(CommandError::database)
}

#[derive(serde::Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
struct DownloadRemovalFailure {
    id: String,
    message: String,
}

#[derive(serde::Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
pub struct DownloadRemovalResult {
    failed: Vec<DownloadRemovalFailure>,
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn download_remove_many(
    app: tauri::AppHandle,
    proxy: State<'_, crate::infrastructure::media_proxy::MediaProxy>,
    database: State<'_, Database>,
    download_ids: Vec<String>,
    expected_account_session: String,
) -> Result<DownloadRemovalResult, CommandError> {
    let result = {
        let connection = database.0.lock().map_err(CommandError::database)?;
        super::account::check_account_session(&connection, &expected_account_session)?;
        let result = remove_downloads(&connection, download_ids);
        let _ = crate::infrastructure::offline_subtitles::prune(
            &connection,
            proxy.cache().ok().map(|cache| cache.as_ref()),
        );
        result
    };
    emit_queue_changed(&app);
    Ok(result)
}

fn remove_downloads(connection: &rusqlite::Connection, ids: Vec<String>) -> DownloadRemovalResult {
    let mut seen = std::collections::HashSet::new();
    let failed = ids
        .into_iter()
        .filter(|id| seen.insert(id.clone()))
        .filter_map(|id| {
            let message = match DownloadRepository::remove(connection, &id).err()? {
                RemoveDownloadError::Database(error) => error.to_string(),
                RemoveDownloadError::InProgress => "文件正在下载，请完成后再删除".into(),
                RemoveDownloadError::FileUnavailable => {
                    "无法删除下载文件，请确认文件未被占用并重试".into()
                }
            };
            Some(DownloadRemovalFailure { id, message })
        })
        .collect();
    DownloadRemovalResult { failed }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn mobile_download_directory(app: tauri::AppHandle) -> Result<String, CommandError> {
    use tauri::Manager;
    let directory = app
        .path()
        .app_data_dir()
        .map_err(CommandError::database)?
        .join("downloads");
    std::fs::create_dir_all(&directory).map_err(CommandError::database)?;
    Ok(directory.to_string_lossy().into_owned())
}

#[cfg(any(target_os = "android", all(test, desktop)))]
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn android_download_destination(
    app: tauri::AppHandle,
    action: String,
) -> Result<serde_json::Value, CommandError> {
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, action);
        Err(CommandError::validation("UNSUPPORTED_PLATFORM"))
    }
    #[cfg(target_os = "android")]
    {
        tauri_plugin_android_player::download_destination(&app, &action)
            .await
            .map_err(CommandError::provider)
    }
}

// The system supplies this directory to the native host. Never take an export
// destination or a private source path from web content.
#[cfg(target_env = "ohos")]
async fn export_harmony_music(
    app: &tauri::AppHandle,
    database: &Database,
    session: &str,
    paths: Vec<std::path::PathBuf>,
) -> Result<(), CommandError> {
    let directory = tauri_plugin_ohos_player::download_directory(app)
        .await
        .map_err(CommandError::provider)?;
    for source in paths {
        {
            let connection = database.0.lock().map_err(CommandError::database)?;
            super::account::check_account_session(&connection, session)?;
        }
        let root = directory.clone();
        tokio::task::spawn_blocking(move || copy_public_download(&source, &root))
            .await
            .map_err(CommandError::database)?
            .map_err(|_| {
                CommandError::provider("保存到系统下载目录失败，请检查剩余空间后在下载列表重新导出")
            })?;
    }
    Ok(())
}

#[cfg(any(target_env = "ohos", test))]
fn copy_public_download(source: &std::path::Path, root: &std::path::Path) -> std::io::Result<()> {
    use std::fs::File;
    use std::io::{Error, ErrorKind, Read, Seek};
    let mut input = File::open(source)?;
    let name = source.file_name().ok_or(ErrorKind::InvalidInput)?;
    let mut path = root.join(name);
    for index in 1..=1000 {
        match crate::infrastructure::atomic_file::write_new(&path, |output| {
            input.rewind()?;
            let len = input.metadata()?.len();
            if std::io::copy(&mut input, output)? != len {
                return Err(ErrorKind::UnexpectedEof.into());
            }
            Ok(())
        }) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                // A repeated export is a no-op only when the bytes actually match.
                let meta = path.symlink_metadata()?;
                if meta.is_file() && meta.len() == input.metadata()?.len() {
                    input.rewind()?;
                    let mut current = File::open(&path)?;
                    let mut left = vec![0; 65536];
                    let mut right = vec![0; 65536];
                    loop {
                        let n = input.read(&mut left)?;
                        if n == 0 {
                            return Ok(());
                        }
                        if current.read_exact(&mut right[..n]).is_err() || left[..n] != right[..n] {
                            break;
                        }
                    }
                }
                let stem = source.file_stem().unwrap_or(name).to_string_lossy();
                let ext = source
                    .extension()
                    .map(|x| format!(".{}", x.to_string_lossy()))
                    .unwrap_or_default();
                path = root.join(format!("{stem} ({index}){ext}"));
            }
            Err(e) => return Err(e),
        }
    }
    Err(Error::from(ErrorKind::AlreadyExists))
}

#[cfg(any(
    target_os = "android",
    target_os = "ios",
    target_env = "ohos",
    all(test, desktop)
))]
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn mobile_export_download(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    download_ids: Vec<String>,
    expected_account_session: String,
) -> Result<(), CommandError> {
    #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
    {
        let _ = (app, database, download_ids, expected_account_session);
        Err(CommandError::validation("UNSUPPORTED_PLATFORM"))
    }
    #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
    {
        use tauri::Manager;
        let directory = app
            .path()
            .app_data_dir()
            .map_err(CommandError::database)?
            .join("downloads")
            .canonicalize()
            .map_err(CommandError::database)?;
        let paths = {
            let connection = database.0.lock().map_err(CommandError::database)?;
            super::account::check_account_session(&connection, &expected_account_session)?;
            download_export_paths(&connection, &directory, &download_ids)?
        };
        #[cfg(target_env = "ohos")]
        return export_harmony_music(&app, &database, &expected_account_session, paths).await;
        #[cfg(target_os = "ios")]
        return tauri_plugin_ios_player::export_download(&app, &paths)
            .await
            .map_err(CommandError::database);
        #[cfg(target_os = "android")]
        {
            for path in paths {
                {
                    let connection = database.0.lock().map_err(CommandError::database)?;
                    super::account::check_account_session(&connection, &expected_account_session)?;
                }
                tauri_plugin_android_player::save_download(&app, &path)
                    .await
                    .map_err(CommandError::provider)?;
            }
            Ok(())
        }
    }
}

#[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos", test))]
fn download_export_paths(
    connection: &rusqlite::Connection,
    directory: &std::path::Path,
    ids: &[String],
) -> Result<Vec<std::path::PathBuf>, CommandError> {
    use rusqlite::OptionalExtension;
    let mut paths = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut query = connection
        .prepare_cached("SELECT target_path FROM downloads WHERE id=?1 AND status='completed'")
        .map_err(CommandError::database)?;
    for id in ids {
        if !seen.insert(id) {
            continue;
        }
        let target: String = query
            .query_row([id], |row| row.get(0))
            .optional()
            .map_err(CommandError::database)?
            .ok_or_else(|| CommandError::validation("找不到已下载的歌曲"))?;
        let path = std::path::PathBuf::from(target)
            .canonicalize()
            .map_err(CommandError::database)?;
        if !path.starts_with(directory) || !path.is_file() {
            return Err(CommandError::validation("下载文件不可用"));
        }
        paths.push(path);
    }
    if paths.is_empty() {
        return Err(CommandError::validation("请选择要导出的下载"));
    }
    Ok(paths)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DownloadControl {
    Run,
    Pause,
    Cancel,
    AccountSwitch,
}

type DownloadKey = (String, String);

struct ActiveEntry {
    sender: watch::Sender<DownloadControl>,
    token: u64,
}

#[derive(Default)]
pub struct ActiveDownloads {
    inner: Mutex<HashMap<DownloadKey, ActiveEntry>>,
    next_token: std::sync::atomic::AtomicU64,
}

impl ActiveDownloads {
    /// Interrupts every in-flight download when the active account switches or
    /// logs out, without deleting the previous account's persisted download rows.
    pub fn cancel_all(&self) {
        let senders: Vec<_> = self
            .inner
            .lock()
            .unwrap()
            .values()
            .map(|entry| entry.sender.clone())
            .collect();
        for sender in senders {
            sender.send_modify(|signal| {
                *signal = DownloadControl::AccountSwitch;
            });
        }
    }
}

struct ActiveDownload<'a> {
    active: &'a ActiveDownloads,
    key: DownloadKey,
    token: u64,
    signal: watch::Receiver<DownloadControl>,
}

impl ActiveDownload<'_> {
    async fn interrupt<T>(
        &mut self,
        future: impl std::future::Future<Output = T>,
    ) -> std::io::Result<T> {
        tokio::select! {
            biased;
            _ = self.signal.wait_for(|signal| *signal != DownloadControl::Run) =>
                Err(std::io::Error::from(std::io::ErrorKind::Interrupted)),
            value = future => Ok(value),
        }
    }

    fn state(&self) -> DownloadControl {
        *self.signal.borrow()
    }

    fn is_current(&self) -> bool {
        self.active
            .inner
            .lock()
            .unwrap()
            .get(&self.key)
            .is_some_and(|entry| entry.token == self.token)
    }

    fn retire(&self) {
        let mut active = self.active.inner.lock().unwrap();
        if active
            .get(&self.key)
            .is_some_and(|entry| entry.token == self.token)
        {
            active.remove(&self.key);
        }
    }
}

#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(serde::Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum DownloadOutcome {
    Completed,
    Skipped,
    Paused,
    Cancelled,
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn download_pause(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    active: State<'_, ActiveDownloads>,
    download_id: String,
    expected_account_session: String,
) -> Result<bool, CommandError> {
    let changed = control_download(
        &database,
        &active,
        download_id,
        expected_account_session,
        DownloadControl::Pause,
    )
    .await?;
    if changed {
        emit_queue_changed(&app);
    }
    Ok(changed)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn download_cancel(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    active: State<'_, ActiveDownloads>,
    queue: State<'_, DownloadQueueState>,
    download_id: String,
    expected_account_session: String,
) -> Result<bool, CommandError> {
    let was_inactive = {
        let key = (expected_account_session.clone(), download_id.clone());
        !active.inner.lock().unwrap().contains_key(&key)
    };
    let changed = control_download(
        &database,
        &active,
        download_id,
        expected_account_session.clone(),
        DownloadControl::Cancel,
    )
    .await?;
    if changed {
        if was_inactive {
            queue.note_cancelled(&expected_account_session);
        }
        emit_queue_changed(&app);
    }
    Ok(changed)
}

async fn control_download(
    database: &Database,
    active: &ActiveDownloads,
    id: String,
    session: String,
    control: DownloadControl,
) -> Result<bool, CommandError> {
    let key = (session, id);
    let sender = {
        let connection = database.0.lock().map_err(CommandError::database)?;
        super::account::check_account_session(&connection, &key.0)?;
        let sender = active
            .inner
            .lock()
            .unwrap()
            .get(&key)
            .map(|entry| entry.sender.clone());
        if let Some(sender) = &sender {
            // Once requested, account-switch abort and cancellation take precedence over pausing.
            sender.send_modify(|signal| {
                if !matches!(
                    *signal,
                    DownloadControl::Cancel | DownloadControl::AccountSwitch
                ) {
                    *signal = control;
                }
            });
        } else {
            return match DownloadRepository::status(&connection, &key.1)
                .map_err(CommandError::database)?
                .as_deref()
            {
                Some("queued") if control == DownloadControl::Pause => {
                    DownloadRepository::pause(&connection, &key.1).map_err(CommandError::database)
                }
                Some("paused") if control == DownloadControl::Pause => Ok(true),
                Some("queued" | "paused") => {
                    DownloadRepository::remove(&connection, &key.1)
                        .map_err(|_| CommandError::validation("无法移除下载任务，请重试"))?;
                    Ok(true)
                }
                _ => Ok(false),
            };
        }
        sender
    };
    if let Some(sender) = sender {
        sender.closed().await;
    }
    let connection = database.0.lock().map_err(CommandError::database)?;
    super::account::check_account_session(&connection, &key.0)?;
    let status = DownloadRepository::status(&connection, &key.1).map_err(CommandError::database)?;
    Ok(match control {
        DownloadControl::Pause => status.as_deref() == Some("paused"),
        DownloadControl::Cancel => status.is_none(),
        DownloadControl::Run | DownloadControl::AccountSwitch => false,
    })
}

/// Arguments for [`download_track_v2`].
///
/// Tauri deserializes command arguments one by one, so a parameter object is
/// the only way to keep this command readable without an arity suppression.
#[derive(serde::Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct DownloadTrackRequest {
    pub expected_account_session: String,
    pub track_id: String,
    pub bvid: String,
    pub cid: i64,
    pub title: String,
    pub target_directory: String,
    pub skip_existing: Option<bool>,
    pub audio_id: Option<u32>,
    pub export_format: Option<String>,
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn download_track_v2(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    provider: State<'_, BilibiliProvider>,
    request: DownloadTrackRequest,
) -> Result<bool, CommandError> {
    let active = app.state::<ActiveDownloads>();
    run_download(
        &app,
        &database,
        &provider,
        &active,
        uuid::Uuid::new_v4().to_string(),
        request,
    )
    .await
    .map(|outcome| matches!(outcome, DownloadOutcome::Completed))
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn download_run(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    provider: State<'_, BilibiliProvider>,
    active: State<'_, ActiveDownloads>,
    download_id: String,
    request: DownloadTrackRequest,
) -> Result<DownloadOutcome, CommandError> {
    if !uuid::Uuid::parse_str(&download_id).is_ok_and(|id| id.to_string() == download_id) {
        return Err(CommandError::validation("无效的下载任务标识"));
    }
    run_download(&app, &database, &provider, &active, download_id, request).await
}

async fn run_download(
    app: &tauri::AppHandle,
    database: &Database,
    provider: &BilibiliProvider,
    active: &ActiveDownloads,
    download_id: String,
    request: DownloadTrackRequest,
) -> Result<DownloadOutcome, CommandError> {
    let DownloadTrackRequest {
        expected_account_session,
        track_id,
        bvid,
        cid,
        title,
        target_directory,
        skip_existing,
        audio_id,
        export_format,
    } = request;
    use crate::infrastructure::diagnostics::{Area, Outcome, Step, Trace};
    let expected_profile = {
        let connection = database.0.lock().map_err(CommandError::database)?;
        super::account::check_account_session(&connection, &expected_account_session)?;
        crate::interface::media::profile(database)
    };
    let mut trace = Trace::for_profile(app, expected_profile, Area::Download);
    let governance = app
        .state::<crate::infrastructure::storage_governance::StorageState>()
        .inner()
        .clone();
    trace.event.bvid = Some(bvid.clone());
    trace.event.cid = u64::try_from(cid).ok();
    trace.event.requested_quality = audio_id;
    let mut stage = Step::Destination;
    let mut transfer_code: Option<String> = None;
    trace.emit(stage, Outcome::Started, None);
    let operation = async {
        if !valid_bvid(&bvid) || cid <= 0 || track_id != format!("bilibili:{bvid}:{cid}") {
            return Err(CommandError::validation("无效的下载歌曲标识"));
        }
        let directory = std::path::PathBuf::from(target_directory)
            .canonicalize()
            .map_err(|_| CommandError::validation("下载目录不存在或不可访问"))?;
        if !directory.is_dir() {
            return Err(CommandError::validation("下载位置不是目录"));
        }
        #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
        {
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
        #[cfg(target_os = "android")]
        if !tauri_plugin_android_player::download_destination(&app, "status")
            .await
            .map_err(CommandError::provider)?
            .get("available")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            return Err(CommandError::validation("请先选择或重新授权下载目录"));
        }

        let requested_audio = audio_id.unwrap_or(0);
        if requested_audio > 40000 {
            return Err(CommandError::validation("不支持的下载音质"));
        }
        let export_format = export_format.as_deref().unwrap_or("auto");
        if !["auto", "original", "flac"].contains(&export_format) {
            return Err(CommandError::validation("不支持的下载格式"));
        }

        let (mut job, track, existing) = {
            let connection = database.0.lock().map_err(CommandError::database)?;
            super::account::check_account_session(&connection, &expected_account_session)?;
            let track = LibraryRepository::get(&connection, &track_id)
                .map_err(CommandError::database)?
                .ok_or_else(|| CommandError::validation("请先播放歌曲再下载"))?;
            let key = (expected_account_session.clone(), download_id.clone());
            if active.inner.lock().unwrap().contains_key(&key) {
                return Err(CommandError::validation("这首歌曲已有下载任务"));
            }
            let duplicate: bool = connection
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM downloads WHERE track_id=?1 AND id<>?2
             AND status IN ('queued','downloading','paused'))",
                    [&track_id, &download_id],
                    |row| row.get(0),
                )
                .map_err(CommandError::database)?;
            if duplicate {
                return Err(CommandError::validation("这首歌曲已有下载任务"));
            }
            let existing = if skip_existing.unwrap_or(false) {
                DownloadRepository::existing_file(&connection, &track_id)
                    .map_err(CommandError::database)?
            } else {
                None
            };
            let options = DownloadOptions {
                directory: directory.to_string_lossy().into_owned(),
                audio_id: requested_audio,
                export_format: export_format.to_owned(),
                skip_existing: skip_existing.unwrap_or(false),
            };
            DownloadRepository::start(&connection, &download_id, &track_id, &options)
                .map_err(CommandError::database)?;
            let token = active
                .next_token
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                + 1;
            let (sender, signal) = watch::channel(DownloadControl::Run);
            active
                .inner
                .lock()
                .unwrap()
                .insert(key.clone(), ActiveEntry { sender, token });
            (
                ActiveDownload {
                    active,
                    key,
                    token,
                    signal,
                },
                track,
                existing,
            )
        };
        let mut attempt: Option<publish::AttemptDir> = None;
        let result: Result<Option<PreparedDownload>, CommandError> = async {
            #[cfg(target_env = "ohos")]
            if let Some(path) = existing.as_deref() {
                let source = std::fs::canonicalize(path).map_err(CommandError::database)?;
                if source.parent() != Some(directory.as_path()) || !source.is_file() {
                    return Err(CommandError::validation("下载文件不可用"));
                }
                stage = Step::Export;
                trace.emit(stage, Outcome::Started, None);
                export_harmony_music(app, database, &expected_account_session, vec![source])
                    .await?;
                return Ok(None);
            }
            #[cfg(not(any(target_os = "android", target_env = "ohos")))]
            if existing.is_some() {
                return Ok(None);
            }
            #[cfg(target_os = "android")]
            if let Some(path) = existing
                .as_deref()
                .map(std::path::Path::new)
                .filter(|path| path.parent() == Some(directory.as_path()))
            {
                trace.emit(stage, Outcome::Succeeded, None);
                stage = Step::Export;
                trace.emit(stage, Outcome::Started, None);
                tauri_plugin_android_player::restore_download(app, path)
                    .await
                    .map_err(CommandError::provider)?;
                return Ok(None);
            }
            trace.emit(stage, Outcome::Succeeded, None);
            stage = Step::Source;
            trace.emit(stage, Outcome::Started, None);
            let source = job
                .interrupt(provider.playback_source_with_quality(&bvid, cid, requested_audio))
                .await
                .map_err(CommandError::provider)?
                .map_err(CommandError::bilibili)?;
            let mut format = download_media_format(&source, requested_audio, export_format)?;
            let mut loudness = job
                .interrupt(provider.cached_loudness(&bvid, cid))
                .await
                .map_err(CommandError::provider)?;
            trace.event.actual_quality = Some(source.quality_id);
            trace.event.codec = Some(source.codecs.clone());

            trace.emit(stage, Outcome::Succeeded, None);
            stage = Step::Transfer;
            trace.emit(stage, Outcome::Started, None);
            let transfer: Result<std::path::PathBuf, TransferFailure> = async {
                let client = reqwest::Client::builder()
                    .connect_timeout(std::time::Duration::from_secs(10))
                    .timeout(std::time::Duration::from_secs(600))
                    .user_agent("Mozilla/5.0 Resonance/0.1")
                    .build()
                    .map_err(|_| TransferFailure {
                        diagnostic_code: "connection".into(),
                        http_status: None,
                        message: "无法初始化下载连接，请重试".into(),
                    })?;
                let mut urls = std::iter::once(source.audio_url)
                    .chain(source.backup_urls)
                    .collect::<Vec<_>>();
                let response = match fetch_download_response(&client, &urls, &mut job).await {
                    Ok(response) => response,
                    Err(initial_error) if *job.signal.borrow() == DownloadControl::Run => {
                        provider.invalidate_playback(&bvid, cid).await;
                        let refreshed = job
                            .interrupt(provider.playback_source_with_quality(
                                &bvid,
                                cid,
                                requested_audio,
                            ))
                            .await
                            .ok()
                            .and_then(Result::ok);
                        if let Some(fresh_source) = refreshed {
                            if let Ok(fresh_format) =
                                download_media_format(&fresh_source, requested_audio, export_format)
                            {
                                format = fresh_format;
                                trace.event.actual_quality = Some(fresh_source.quality_id);
                                trace.event.codec = Some(fresh_source.codecs.clone());
                                if let Ok(fresh_loudness) =
                                    job.interrupt(provider.cached_loudness(&bvid, cid)).await
                                {
                                    loudness = fresh_loudness;
                                }
                                urls = std::iter::once(fresh_source.audio_url)
                                    .chain(fresh_source.backup_urls)
                                    .collect::<Vec<_>>();
                                fetch_download_response(&client, &urls, &mut job).await?
                            } else {
                                return Err(initial_error);
                            }
                        } else {
                            return Err(initial_error);
                        }
                    }
                    Err(error) => return Err(error),
                };
                let (created, mut received) = receive_download(
                    &client,
                    &urls,
                    response,
                    &mut job,
                    &governance,
                    &directory,
                    |received, total, status| {
                        trace.event.http = Some(status);
                        let connection = database.0.lock().map_err(|_| TransferFailure {
                            diagnostic_code: "database_error".into(),
                            http_status: None,
                            message: "数据库正忙，请稍后重试".into(),
                        })?;
                        if super::account::check_account_session(
                            &connection,
                            &expected_account_session,
                        )
                        .is_err()
                        {
                            return Err(TransferFailure {
                                diagnostic_code: "account_changed".into(),
                                http_status: None,
                                message: "账号已变更".into(),
                            });
                        }
                        DownloadRepository::progress(&connection, &download_id, received, total)
                            .map_err(|_| TransferFailure {
                                diagnostic_code: "database_error".into(),
                                http_status: None,
                                message: "保存下载进度失败，请重试".into(),
                            })?;
                        Ok(())
                    },
                )
                .await?;
                let attempt_dir = attempt.insert(created);
                let temporary = attempt_dir.source_path();
                let converted = attempt_dir.converted_path();
                trace.event.bytes = Some(received as u64);
                let output = if format.extract_flac {
                    trace.emit(stage, Outcome::Succeeded, None);
                    stage = Step::Convert;
                    trace.emit(stage, Outcome::Started, None);
                    let mut conversion = governance
                        .reserve(&converted, received as u64, WriteClass::UserData)
                        .map_err(|error| TransferFailure::from_reserve(&error))?;
                    let converted_file = attempt_dir.create_converted().map_err(|error| {
                        TransferFailure::from_io_at(&governance, &converted, &error)
                    })?;
                    let input = temporary.clone();
                    let output = converted_file.into_file();
                    let conversion_governance = governance.clone();
                    let converted_path = converted.clone();
                    let export_result = tokio::task::spawn_blocking(move || {
                        let result = crate::infrastructure::flac_export::export(&input, output);
                        if let Err(error) = &result {
                            conversion_governance.record_io_error(&converted_path, error);
                        }
                        result
                    })
                    .await;
                    received = export_result
                        .map_err(|_| TransferFailure {
                            diagnostic_code: "convert_failed".into(),
                            http_status: None,
                            message: "音频格式转换失败，请重试".into(),
                        })?
                        .map_err(|error| {
                            if matches!(
                                classify_io_error(&error),
                                StorageErrorKind::DiskFull
                                    | StorageErrorKind::QuotaExceeded
                                    | StorageErrorKind::PermissionDenied
                                    | StorageErrorKind::PathUnavailable
                            ) {
                                TransferFailure::from_io_at(&governance, &converted, &error)
                            } else {
                                TransferFailure {
                                    diagnostic_code: "convert_failed".into(),
                                    http_status: None,
                                    message: "音频格式转换失败，请重试".into(),
                                }
                            }
                        })? as i64;
                    conversion.consume(received as u64);
                    write_download_tags(
                        &governance,
                        attempt_dir,
                        &converted,
                        &format,
                        &track,
                        &title,
                        (&bvid, cid),
                    )
                    .await
                } else {
                    write_download_tags(
                        &governance,
                        attempt_dir,
                        &temporary,
                        &format,
                        &track,
                        &title,
                        (&bvid, cid),
                    )
                    .await
                };
                Ok(output)
            }
            .await;
            let output = match transfer {
                Ok(output) => output,
                Err(failure) => {
                    if let Some(status) = failure.http_status {
                        trace.event.http = Some(status);
                    }
                    transfer_code = Some(failure.diagnostic_code);
                    return Err(CommandError::provider(failure.message));
                }
            };
            let Some(attempt_dir) = attempt.as_ref() else {
                return Err(CommandError::new(
                    "write_failed",
                    "下载暂存文件已失效，请重试",
                    true,
                ));
            };
            let source = match publish::PreparedSource::open(&governance, attempt_dir, &output) {
                Ok(source) => source,
                Err(error) => {
                    transfer_code = Some(error.code.to_owned());
                    return Err(error);
                }
            };
            Ok::<_, CommandError>(Some(PreparedDownload {
                source,
                quality_tag: format.quality_tag,
                extension: format.extension,
                loudness,
            }))
        }
        .await;
        if matches!(&result, Ok(Some(_))) {
            trace.emit(stage, Outcome::Succeeded, None);
            stage = Step::Database;
            trace.emit(stage, Outcome::Started, None);
        }
        let finalized = {
            let connection = match database.0.lock() {
                Ok(connection) => connection,
                Err(error) => {
                    job.retire();
                    drop(attempt);
                    return Err(CommandError::database(error));
                }
            };
            finish_download_attempt(
                &connection,
                &governance,
                &database.1,
                &job,
                &expected_account_session,
                &download_id,
                &directory,
                &title,
                &bvid,
                cid,
                result,
                &publish::NoHooks,
            )
        };
        drop(attempt);
        drop(job);
        match finalized {
            Ok(done) => Ok::<_, CommandError>(done.outcome),
            Err(error) => Err(error),
        }
    }
    .await;
    if matches!(operation, Ok(DownloadOutcome::Completed)) {
        crate::infrastructure::offline_media::schedule(
            app,
            track_id.clone(),
            bvid,
            cid,
            expected_account_session.clone(),
            None,
        );
        let _ = crate::infrastructure::lyric_sidecar::export_completed(
            app,
            &expected_account_session,
            &download_id,
        )
        .await;
    }
    // Commit the offline copy first so a failed public export can be retried
    // from Downloads without downloading the song again.
    #[cfg(any(target_env = "ohos", target_os = "android"))]
    let operation = if matches!(operation, Ok(DownloadOutcome::Completed)) {
        trace.emit(stage, Outcome::Succeeded, None);
        stage = Step::Export;
        trace.emit(stage, Outcome::Started, None);
        mobile_export_download(
            app.clone(),
            app.state::<Database>(),
            vec![download_id],
            expected_account_session,
        )
        .await
        .map(|()| DownloadOutcome::Completed)
    } else {
        operation
    };
    match &operation {
        Ok(DownloadOutcome::Completed) => trace.emit(stage, Outcome::Succeeded, None),
        Ok(_) => trace.emit(stage, Outcome::Skipped, None),
        Err(error) => trace.emit(
            stage,
            Outcome::Failed,
            Some(match (stage, error.code) {
                (Step::Destination, "invalid_input") => "permission_denied",
                (Step::Convert, _) => "convert_failed",
                (Step::Export, _) => "export_failed",
                (Step::Transfer, _) => transfer_code.as_deref().unwrap_or("transfer_failed"),
                (_, code) => code,
            }),
        ),
    }
    operation
}

fn storage_failure(kind: StorageErrorKind) -> (&'static str, &'static str) {
    match kind {
        StorageErrorKind::DiskFull => ("storage_full", "设备存储空间不足，请清理后重试"),
        StorageErrorKind::QuotaExceeded => {
            ("storage_quota_exceeded", "设备存储配额不足，请清理后重试")
        }
        StorageErrorKind::PermissionDenied => (
            "permission_denied",
            "没有写入下载目录的权限，请重新选择目录",
        ),
        StorageErrorKind::PathUnavailable => ("path_unavailable", "下载目录不可用，请重新选择目录"),
        StorageErrorKind::Other => ("write_failed", "保存下载文件失败，请检查存储空间后重试"),
    }
}

fn storage_command_error(
    governance: &StorageState,
    path: &std::path::Path,
    error: &std::io::Error,
) -> CommandError {
    let kind = governance.record_io_error(path, error);
    let (code, message) = storage_failure(kind);
    CommandError::new(code, message, true)
}

struct PreparedDownload {
    source: publish::PreparedSource,
    quality_tag: String,
    extension: &'static str,
    loudness: Option<crate::domain::loudness::LoudnessDescriptor>,
}

#[derive(Debug)]
struct FinalizedDownload {
    outcome: DownloadOutcome,
    #[cfg_attr(not(test), allow(dead_code))]
    published: Option<publish::PublishOutcome>,
}

fn mark_download_failed(
    connection: &rusqlite::Connection,
    governance: &StorageState,
    database_path: &std::path::Path,
    directory: &std::path::Path,
    download_id: &str,
    message: &str,
) {
    if let Err(error) = DownloadRepository::fail_unfinished(connection, download_id, message)
        && error.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull)
    {
        governance.invalidate(database_path);
        governance.invalidate(directory);
    }
}

#[allow(clippy::too_many_arguments)]
fn finish_download_attempt<H: publish::PublishHooks>(
    connection: &rusqlite::Connection,
    governance: &StorageState,
    database_path: &std::path::Path,
    job: &ActiveDownload<'_>,
    expected_session: &str,
    download_id: &str,
    directory: &std::path::Path,
    title: &str,
    bvid: &str,
    cid: i64,
    result: Result<Option<PreparedDownload>, CommandError>,
    hooks: &H,
) -> Result<FinalizedDownload, CommandError> {
    if let Err(error) = super::account::check_account_session(connection, expected_session) {
        job.retire();
        return Err(error);
    }
    if !job.is_current() {
        return Err(CommandError::validation("下载任务已失效"));
    }
    let status = match DownloadRepository::status(connection, download_id) {
        Ok(status) => status,
        Err(error) => {
            job.retire();
            return Err(CommandError::database(error));
        }
    };
    if status.as_deref() != Some("downloading") {
        job.retire();
        return Err(CommandError::validation("下载任务已失效"));
    }
    match job.state() {
        DownloadControl::Pause => {
            let paused = match DownloadRepository::pause(connection, download_id) {
                Ok(paused) => paused,
                Err(error) => {
                    job.retire();
                    return Err(CommandError::database(error));
                }
            };
            job.retire();
            if !paused {
                return Err(CommandError::validation("下载任务已失效"));
            }
            return Ok(FinalizedDownload {
                outcome: DownloadOutcome::Paused,
                published: None,
            });
        }
        DownloadControl::Cancel => {
            let result = DownloadRepository::discard_unfinished(connection, download_id);
            job.retire();
            result.map_err(CommandError::database)?;
            return Ok(FinalizedDownload {
                outcome: DownloadOutcome::Cancelled,
                published: None,
            });
        }
        DownloadControl::AccountSwitch => {
            job.retire();
            return Err(CommandError::validation("ACCOUNT_SESSION_EXPIRED"));
        }
        DownloadControl::Run => {}
    }
    match result {
        Err(error) => {
            mark_download_failed(
                connection,
                governance,
                database_path,
                directory,
                download_id,
                &error.message,
            );
            job.retire();
            Err(error)
        }
        Ok(None) => {
            let result = DownloadRepository::discard_unfinished(connection, download_id);
            job.retire();
            result.map_err(CommandError::database)?;
            Ok(FinalizedDownload {
                outcome: DownloadOutcome::Skipped,
                published: None,
            })
        }
        Ok(Some(prepared)) => {
            let name = publish::DownloadName {
                title,
                bvid,
                cid,
                quality_tag: &prepared.quality_tag,
                extension: prepared.extension,
            };
            let published = publish::publish_completed_download(
                connection,
                governance,
                database_path,
                job,
                expected_session,
                download_id,
                directory,
                &prepared.source,
                &name,
                hooks,
            );
            match published {
                Ok(published) => {
                    job.retire();
                    if let Some(descriptor) = prepared.loudness.as_ref() {
                        let _ = LoudnessRepository::save_for_session(
                            connection,
                            expected_session,
                            descriptor,
                        );
                    }
                    Ok(FinalizedDownload {
                        outcome: DownloadOutcome::Completed,
                        published: Some(published),
                    })
                }
                Err(error) => {
                    if super::account::check_account_session(connection, expected_session).is_ok()
                        && job.is_current()
                    {
                        mark_download_failed(
                            connection,
                            governance,
                            database_path,
                            directory,
                            download_id,
                            &error.message,
                        );
                    }
                    job.retire();
                    Err(error)
                }
            }
        }
    }
}

#[derive(Debug)]
struct TransferFailure {
    diagnostic_code: String,
    http_status: Option<u16>,
    message: String,
}

impl TransferFailure {
    fn interrupted() -> Self {
        Self {
            diagnostic_code: "transfer_failed".into(),
            http_status: None,
            message: "下载已中断".into(),
        }
    }

    fn from_upstream(error: &crate::infrastructure::media_proxy::UpstreamError) -> Self {
        if let Some(code) = error.status {
            let message = match code {
                403 | 410 => format!("音频链接已失效或被服务器拒绝（{code}），请重试"),
                404 => "未找到音频资源（404），视频可能已下架".into(),
                412 | 429 => format!("音频请求过于频繁（{code}），请稍后重试"),
                500..=599 => format!("音频服务器暂时不可用（{code}），请稍后重试"),
                _ => format!("音频服务器返回异常（{code}），请重试"),
            };
            return Self {
                diagnostic_code: format!("http:{code}"),
                http_status: Some(code),
                message,
            };
        }
        if error.timed_out {
            Self {
                diagnostic_code: "source_timeout".into(),
                http_status: None,
                message: "下载连接超时，请检查网络后重试".into(),
            }
        } else {
            Self {
                diagnostic_code: "connection".into(),
                http_status: None,
                message: "无法连接音频服务器，请检查网络后重试".into(),
            }
        }
    }

    fn from_reserve(error: &ReserveError) -> Self {
        let (diagnostic_code, message) = match error {
            ReserveError::Skipped { .. } | ReserveError::InsufficientSpace { .. } => {
                storage_failure(StorageErrorKind::DiskFull)
            }
            ReserveError::PermissionDenied => storage_failure(StorageErrorKind::PermissionDenied),
            ReserveError::QuotaExceeded => storage_failure(StorageErrorKind::QuotaExceeded),
            ReserveError::PathUnavailable => storage_failure(StorageErrorKind::PathUnavailable),
        };
        Self {
            diagnostic_code: diagnostic_code.into(),
            http_status: None,
            message: message.into(),
        }
    }

    fn from_io_at(
        governance: &StorageState,
        path: &std::path::Path,
        error: &std::io::Error,
    ) -> Self {
        let kind = governance.record_io_error(path, error);
        let (diagnostic_code, message) = storage_failure(kind);
        Self {
            diagnostic_code: diagnostic_code.into(),
            http_status: None,
            message: message.into(),
        }
    }

    fn from_stream(error: &reqwest::Error) -> Self {
        if error.is_timeout() {
            Self {
                diagnostic_code: "source_timeout".into(),
                http_status: None,
                message: "下载连接超时，请检查网络后重试".into(),
            }
        } else {
            Self {
                diagnostic_code: "transfer_failed".into(),
                http_status: None,
                message: "音频传输中断，请检查网络后重试".into(),
            }
        }
    }
}

async fn receive_download(
    client: &reqwest::Client,
    urls: &[String],
    (mut response, selected): (reqwest::Response, usize),
    job: &mut ActiveDownload<'_>,
    governance: &StorageState,
    directory: &std::path::Path,
    mut progress: impl FnMut(i64, Option<i64>, u16) -> Result<(), TransferFailure>,
) -> Result<(publish::AttemptDir, i64), TransferFailure> {
    let mut restarted = false;
    'attempt: loop {
        let status = response.status().as_u16();
        let total = response.content_length().map(|v| v as i64);
        progress(0, total, status)?;
        let known_total = total.is_some_and(|value| value > 0);
        let created = publish::AttemptDir::create(directory)
            .map_err(|error| TransferFailure::from_io_at(governance, directory, &error))?;
        let temporary = created.source_path();

        let source_file = created
            .create_source()
            .map_err(|error| TransferFailure::from_io_at(governance, &temporary, &error))?;
        let mut reservation: Option<VolumeReservation> = if known_total {
            Some(
                governance
                    .reserve(&temporary, total.unwrap_or(0) as u64, WriteClass::UserData)
                    .map_err(|error| TransferFailure::from_reserve(&error))?,
            )
        } else {
            None
        };
        let mut file = tokio::fs::File::from_std(source_file.into_file());
        let mut received = 0_i64;
        let mut last_reported = 0_i64;
        loop {
            let chunk = match job
                .interrupt(response.chunk())
                .await
                .map_err(|_| TransferFailure::interrupted())?
            {
                Ok(Some(chunk)) => chunk,
                Ok(None) => break,
                Err(error) => {
                    let failure = TransferFailure::from_stream(&error);
                    if restarted
                        || error.is_timeout()
                        || response.status() != reqwest::StatusCode::OK
                    {
                        return Err(failure);
                    }
                    // Only try unvisited mirrors for this rendition. A body failure after
                    // 200 is invisible to the request-level failover in fetch_upstream_detailed.
                    let backups: Vec<_> =
                        crate::infrastructure::media_proxy::playback_candidates(urls)
                            .into_iter()
                            .skip_while(|i| *i != selected)
                            .skip(1)
                            .map(|i| urls[i].clone())
                            .collect();
                    if backups.is_empty() {
                        return Err(failure);
                    }
                    // Surface delayed disk errors before any network retry. Release the
                    // incomplete attempt and its reservation; never splice two responses.
                    file.flush()
                        .await
                        .map_err(|e| TransferFailure::from_io_at(governance, &temporary, &e))?;
                    drop(file);
                    drop(reservation);
                    drop(created);
                    progress(0, total, status)?;
                    let (next, _) = job
                        .interrupt(crate::infrastructure::media_proxy::fetch_upstream_detailed(
                            client, &backups, None,
                        ))
                        .await
                        .map_err(|_| TransferFailure::interrupted())?
                        .map_err(|error| TransferFailure::from_upstream(&error))?;
                    if next.status() != reqwest::StatusCode::OK
                        || next.headers().contains_key(reqwest::header::CONTENT_RANGE)
                        || total.is_some_and(|n| next.content_length() != Some(n as u64))
                    {
                        return Err(failure);
                    }
                    response = next;
                    restarted = true;
                    continue 'attempt;
                }
            };
            if reservation.is_none() {
                reservation = Some(
                    governance
                        .reserve(&temporary, chunk.len() as u64, WriteClass::UserData)
                        .map_err(|error| TransferFailure::from_reserve(&error))?,
                );
            }
            file.write_all(&chunk)
                .await
                .map_err(|error| TransferFailure::from_io_at(governance, &temporary, &error))?;
            if let Some(current) = reservation.as_mut() {
                current.consume(chunk.len() as u64);
            }
            if !known_total {
                reservation = None;
            }
            received += chunk.len() as i64;
            if received - last_reported >= 512 * 1024 {
                progress(received, total, status)?;
                last_reported = received;
            }
        }
        if received == 0 || total.is_some_and(|total| received != total) {
            return Err(TransferFailure {
                diagnostic_code: "invalid_length".into(),
                http_status: None,
                message: "音频下载不完整，请重新下载".into(),
            });
        }
        file.flush()
            .await
            .map_err(|error| TransferFailure::from_io_at(governance, &temporary, &error))?;
        file.sync_all()
            .await
            .map_err(|error| TransferFailure::from_io_at(governance, &temporary, &error))?;
        drop(file);

        return Ok((created, received));
    }
}

async fn fetch_download_response(
    client: &reqwest::Client,
    urls: &[String],
    job: &mut ActiveDownload<'_>,
) -> Result<(reqwest::Response, usize), TransferFailure> {
    let first = job
        .interrupt(crate::infrastructure::media_proxy::fetch_upstream_detailed(
            client, urls, None,
        ))
        .await
        .map_err(|_| TransferFailure::interrupted())?;
    match first {
        Ok(response) => Ok(response),
        Err(error) if matches!(error.status, Some(403 | 416)) => {
            let full_range = reqwest::header::HeaderValue::from_static("bytes=0-");
            let ranged = job
                .interrupt(crate::infrastructure::media_proxy::fetch_upstream_detailed(
                    client,
                    urls,
                    Some(&full_range),
                ))
                .await
                .map_err(|_| TransferFailure::interrupted())?;
            match ranged {
                Ok(response) => Ok(response),
                Err(ranged_error) => Err(TransferFailure::from_upstream(&ranged_error)),
            }
        }
        Err(error) => Err(TransferFailure::from_upstream(&error)),
    }
}

/// Deprecated flat-argument form of [`download_track_v2`], kept for plugin and
/// older frontend builds. New callers must use the `_v2` command.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
#[expect(
    clippy::too_many_arguments,
    reason = "deprecated flat IPC shim; use download_track_v2"
)]
pub async fn download_track(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    provider: State<'_, BilibiliProvider>,
    expected_account_session: String,
    track_id: String,
    bvid: String,
    cid: i64,
    title: String,
    target_directory: String,
    skip_existing: Option<bool>,
    audio_id: Option<u32>,
    export_format: Option<String>,
) -> Result<bool, CommandError> {
    eprintln!(
        "[deprecated] download_track is deprecated; use download_track_v2 with a request object"
    );
    download_track_v2(
        app,
        database,
        provider,
        DownloadTrackRequest {
            expected_account_session,
            track_id,
            bvid,
            cid,
            title,
            target_directory,
            skip_existing,
            audio_id,
            export_format,
        },
    )
    .await
}

/// Writes the embedded tag into a fresh staging file.
///
/// Tagging is best effort: the caller keeps the original staging file when
/// this fails, and containers without a portable tag are skipped by
/// `audio_tags`. A successful tag write returns the independent verified file
/// as the publication source.
async fn write_download_tags(
    governance: &StorageState,
    attempt: &publish::AttemptDir,
    path: &std::path::Path,
    format: &DownloadMediaFormat,
    track: &TrackRecord,
    title: &str,
    (bvid, cid): (&str, i64),
) -> std::path::PathBuf {
    let original = path.to_path_buf();
    if format.embedded_flac || !crate::infrastructure::audio_tags::supported(format.extension) {
        return original;
    }
    let cover = download_cover(track.cover_url.as_deref()).await;
    let tags = crate::infrastructure::audio_tags::TrackTags {
        title: title.to_owned(),
        artist: track.artist.clone(),
        album: track.album.clone(),
        comment: Some(format!("BiliMusic · {bvid} · cid {cid}")),
        cover: cover.map(|data| crate::infrastructure::audio_tags::Cover { data }),
    };
    let Ok(mut source) = attempt.open_registered(&original) else {
        return original;
    };
    let Ok(metadata) = source.metadata() else {
        return original;
    };
    // Tags are optional. Do not evict cache entries or use the warning reserve.
    let Some(mut reservation) =
        reserve_tag_copy(governance, path, metadata.len(), &tags, format.extension)
    else {
        return original;
    };
    let Ok(target) = attempt.create_tagged() else {
        return original;
    };
    let target_path = target.path().to_path_buf();
    let mut target_file = target.into_file();
    let extension = format.extension;
    let outcome = tokio::task::spawn_blocking(move || {
        let result = crate::infrastructure::audio_tags::write(
            &mut source,
            &mut target_file,
            extension,
            &tags,
        );
        // Even a failed encoder can leave bytes until the attempt is cleaned up.
        if let Ok(metadata) = target_file.metadata() {
            reservation.consume(metadata.len());
        }
        result
    })
    .await;
    if matches!(outcome, Ok(Ok(true))) {
        target_path
    } else {
        original
    }
}

fn reserve_tag_copy(
    governance: &StorageState,
    path: &std::path::Path,
    source_len: u64,
    tags: &crate::infrastructure::audio_tags::TrackTags,
    extension: &str,
) -> Option<VolumeReservation> {
    if extension.eq_ignore_ascii_case("m4a") {
        // The new moov includes all artwork, text and padding. The old moov
        // may remain as a free atom, so reserving just the new tags is unsafe.
        let bytes = source_len.checked_add(crate::infrastructure::audio_tags::MAX_MP4_MOVIE)?;
        return governance.reserve(path, bytes, WriteClass::Cache).ok();
    }
    let text = [
        Some(tags.title.as_str()),
        tags.artist.as_deref(),
        tags.album.as_deref(),
        tags.comment.as_deref(),
    ]
    .into_iter()
    .flatten()
    .map(str::len)
    .sum::<usize>();
    let cover = tags.cover.as_ref().map_or(0, |image| image.data.len());
    // Include text encoding, embedded artwork and container padding.
    let bytes = source_len
        .checked_add(cover as u64)?
        .checked_add((text as u64).checked_mul(2)?)?
        .checked_add(64 * 1024)?;
    governance.reserve(path, bytes, WriteClass::Cache).ok()
}

// Covers are optional decoration, so a slow or oversized image must not delay
// the download: both the request and the accepted bytes are capped.
const COVER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);
const COVER_LIMIT: usize = 2 * 1024 * 1024;

async fn download_cover(url: Option<&str>) -> Option<Vec<u8>> {
    let client = reqwest::Client::builder()
        .timeout(COVER_TIMEOUT)
        .build()
        .ok()?;
    let mut response = client
        .get(url?)
        .header(reqwest::header::REFERER, "https://www.bilibili.com")
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let image = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("image/"));
    if !image {
        return None;
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if data.len() + chunk.len() > COVER_LIMIT {
            return None;
        }
        data.extend_from_slice(&chunk);
    }
    (!data.is_empty()).then_some(data)
}

struct DownloadMediaFormat {
    extension: &'static str,
    quality_tag: String,
    extract_flac: bool,
    /// FLAC kept inside an MP4 container. Rewriting that tag is not safe, so the
    /// download is left untagged instead of risking a damaged file.
    embedded_flac: bool,
}

fn download_media_format(
    source: &crate::infrastructure::providers::bilibili::PlaybackSource,
    requested_audio: u32,
    export_format: &str,
) -> Result<DownloadMediaFormat, CommandError> {
    if requested_audio != 0 && source.quality_id != requested_audio {
        return Err(CommandError::validation(
            "当前视频或账号无法获取所选音质，请重新选择",
        ));
    }
    let lossless = source.codecs.eq_ignore_ascii_case("flac");
    if export_format == "flac" && !lossless {
        return Err(CommandError::validation(
            "当前音源没有可用的无损音轨，请选择 AAC 或其他视频",
        ));
    }
    let original_extension = audio_download_extension(&source.mime_type, &source.codecs)
        .ok_or_else(|| CommandError::validation("这个音频格式暂不支持下载"))?;
    let extract_flac = lossless && original_extension == "m4a" && export_format != "original";
    let quality_tag = if original_extension == "mp4" {
        "Original".to_owned()
    } else if lossless {
        "HiRes".to_owned()
    } else {
        format!("AAC-{}k", (source.bandwidth + 500) / 1000)
    };
    Ok(DownloadMediaFormat {
        extension: if extract_flac {
            "flac"
        } else {
            original_extension
        },
        embedded_flac: lossless && original_extension == "m4a" && !extract_flac,
        quality_tag,
        extract_flac,
    })
}

// Preserve the source container. Bilibili Hi-Res is usually FLAC inside MP4:
// renaming those bytes to .flac or .mp3 does not convert the audio.
fn audio_download_extension(mime: &str, codecs: &str) -> Option<&'static str> {
    match mime
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "audio/mp4" | "application/mp4" => Some("m4a"),
        "video/mp4" => Some("mp4"),
        "audio/flac" | "audio/x-flac" => Some("flac"),
        "audio/aac" | "audio/x-aac" => Some("aac"),
        "audio/mpeg" => Some("mp3"),
        "" if codecs.starts_with("mp4a") || codecs.eq_ignore_ascii_case("flac") => Some("m4a"),
        _ => None,
    }
}

// Leave room within the 255-byte limit for Android MediaStore's pending prefix.
const MAX_DOWNLOAD_FILENAME_BYTES: usize = 235;

#[cfg(test)]
fn download_filename(
    title: &str,
    bvid: &str,
    cid: i64,
    quality_tag: &str,
    extension: &str,
) -> String {
    download_filename_version(title, bvid, cid, quality_tag, extension, 0)
}

fn download_filename_version(
    title: &str,
    bvid: &str,
    cid: i64,
    quality_tag: &str,
    extension: &str,
    version: u32,
) -> String {
    let version = if version == 0 {
        String::new()
    } else {
        format!(" ({version})")
    };
    let bvid = safe_component(bvid);
    let quality_tag = safe_component(quality_tag);
    let extension = safe_component(extension);
    let suffix = format!("-{bvid}-{cid}-{quality_tag}{version}.{extension}");
    let title = safe_filename(
        title,
        MAX_DOWNLOAD_FILENAME_BYTES.saturating_sub(suffix.len()),
    );
    format!("{title}{suffix}")
}

fn filename_character_allowed(character: char) -> bool {
    !matches!(
        character,
        '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
    ) && !character.is_control()
}

fn safe_component(value: &str) -> String {
    value
        .chars()
        .filter(|character| filename_character_allowed(*character))
        .collect::<String>()
        .trim_matches('.')
        .to_owned()
}

fn safe_filename(title: &str, max_bytes: usize) -> String {
    let mut value = String::new();
    for character in title
        .chars()
        .filter(|character| filename_character_allowed(*character))
        .take(80)
    {
        if value.len() + character.len_utf8() > max_bytes {
            break;
        }
        value.push(character);
    }
    let value = value.trim().trim_matches('.');
    if value.is_empty() {
        "未命名歌曲".into()
    } else {
        value.into()
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn reentered_lost_download_is_failed_and_can_be_removed_or_restarted() {
        use super::{DownloadOptions, DownloadRepository, remove_downloads};
        use crate::infrastructure::database::{Database, INTERRUPTED_DOWNLOAD_MESSAGE};

        let dir = std::env::temp_dir().join(format!("bilimusic-download-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let db = Database::open_at(dir.clone()).unwrap();
        db.switch(Some(42), Some("SESSDATA=a")).unwrap();
        {
            let c = db.0.lock().unwrap();
            c.execute_batch(
                "INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BV42',1);
                 INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','Track');",
            )
            .unwrap();
            DownloadRepository::create(&c, "lost", "track", "/tmp/music.part").unwrap();
            DownloadRepository::progress(&c, "lost", 64, None).unwrap();
        }
        db.switch(Some(43), Some("SESSDATA=b")).unwrap();
        db.switch(Some(42), Some("SESSDATA=a")).unwrap();
        {
            let c = db.0.lock().unwrap();
            assert_eq!(
                DownloadRepository::status(&c, "lost").unwrap().as_deref(),
                Some("failed")
            );
            assert_eq!(
                c.query_row(
                    "SELECT error_message FROM downloads WHERE id='lost'",
                    [],
                    |row| row.get::<_, Option<String>>(0),
                )
                .unwrap()
                .as_deref(),
                Some(INTERRUPTED_DOWNLOAD_MESSAGE)
            );
            let result = remove_downloads(&c, vec!["lost".into()]);
            assert!(result.failed.is_empty());
            assert_eq!(DownloadRepository::status(&c, "lost").unwrap(), None);
            DownloadRepository::start(
                &c,
                "retry",
                "track",
                &DownloadOptions {
                    directory: "/tmp".into(),
                    audio_id: 0,
                    export_format: "auto".into(),
                    skip_existing: false,
                },
            )
            .unwrap();
            assert_eq!(
                DownloadRepository::status(&c, "retry").unwrap().as_deref(),
                Some("downloading")
            );
        }
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn removing_an_inactive_task_is_scoped_and_clears_queued_and_paused_records() {
        use super::{
            ActiveDownloads, Database, DownloadControl, DownloadRepository, control_download,
        };
        use crate::infrastructure::{database::account_session, migrations::migrate};
        use rusqlite::Connection;

        let connection = Connection::open_in_memory().unwrap();
        migrate(&connection).unwrap();
        connection.execute_batch(
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVtest',1);
             INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','Track');",
        ).unwrap();
        for id in ["queued", "paused"] {
            DownloadRepository::create(&connection, id, "track", "/tmp/music.part").unwrap();
        }
        DownloadRepository::pause(&connection, "paused").unwrap();
        let session = account_session(&connection).unwrap();
        let database = Database::from_connection(connection, std::path::PathBuf::new());
        let active = ActiveDownloads::default();
        assert!(
            control_download(
                &database,
                &active,
                "queued".into(),
                "expired".into(),
                DownloadControl::Cancel
            )
            .await
            .is_err()
        );
        for id in ["queued", "paused"] {
            assert!(
                control_download(
                    &database,
                    &active,
                    id.into(),
                    session.clone(),
                    DownloadControl::Cancel
                )
                .await
                .unwrap()
            );
            assert!(
                DownloadRepository::status(&database.0.lock().unwrap(), id)
                    .unwrap()
                    .is_none()
            );
            assert!(
                !control_download(
                    &database,
                    &active,
                    id.into(),
                    session.clone(),
                    DownloadControl::Cancel
                )
                .await
                .unwrap()
            );
        }
    }

    #[test]
    fn removing_all_downloads_leaves_only_active_and_reports_its_id_once() {
        use super::{DownloadRepository, remove_downloads};
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVTEST00001',1); INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','歌曲');").unwrap();
        let path =
            std::env::temp_dir().join(format!("bilimusic-test-{}.m4a", uuid::Uuid::new_v4()));
        let missing = path.with_extension("missing");
        let active = path.with_extension("part");
        std::fs::write(&path, b"fixture").unwrap();
        for (id, target) in [
            ("saved", &path),
            ("failed", &missing),
            ("active", &active),
            ("missing", &missing),
        ] {
            DownloadRepository::create(&connection, id, "track", target.to_str().unwrap()).unwrap();
        }
        DownloadRepository::complete(&connection, "saved", 7).unwrap();
        DownloadRepository::complete(&connection, "missing", 7).unwrap();
        DownloadRepository::fail(&connection, "failed", "fixture").unwrap();
        DownloadRepository::progress(&connection, "active", 0, None).unwrap();

        let result = remove_downloads(
            &connection,
            ["active", "saved", "missing", "failed", "active"]
                .into_iter()
                .map(String::from)
                .collect(),
        );
        assert_eq!(result.failed.len(), 1);
        assert_eq!(result.failed[0].id, "active");
        assert!(!path.exists());
        let records = DownloadRepository::list(&connection).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].id, "active");
    }

    #[test]
    fn download_extension_preserves_the_container_even_for_lossless_audio() {
        assert_eq!(
            super::audio_download_extension("audio/mp4", "fLaC"),
            Some("m4a")
        );
        assert_eq!(
            super::audio_download_extension("audio/mp4; codecs=mp4a.40.2", "mp4a.40.2"),
            Some("m4a")
        );
        assert_eq!(
            super::audio_download_extension("audio/flac", "flac"),
            Some("flac")
        );
        assert_eq!(
            super::audio_download_extension("audio/aac", "mp4a.40.2"),
            Some("aac")
        );
        assert_eq!(
            super::audio_download_extension("text/html", "mp4a.40.2"),
            None
        );
    }
    #[test]
    fn filename_removes_cross_platform_reserved_characters() {
        assert_eq!(super::safe_filename("a/b:c*?\"<>|", 80), "abc");
        assert_eq!(super::safe_filename("...", 80), "未命名歌曲");
    }

    #[test]
    fn downloads_keep_progressive_mp4_and_reject_unavailable_explicit_quality() {
        use super::{download_filename, download_media_format};
        use crate::infrastructure::providers::bilibili::PlaybackSource;
        let source = PlaybackSource {
            quality_id: 0,
            audio_url: "https://cdn.test/sample.mp4".into(),
            backup_urls: vec![],
            mime_type: "video/mp4".into(),
            codecs: String::new(),
            bandwidth: 321_907,
        };
        for export in ["auto", "original"] {
            let format = download_media_format(&source, 0, export).unwrap();
            assert!(!format.extract_flac);
            assert_eq!(format.extension, "mp4");
            assert_eq!(
                download_filename(
                    "Sample",
                    "BV1fs411U7ot",
                    3939226,
                    &format.quality_tag,
                    format.extension
                ),
                "Sample-BV1fs411U7ot-3939226-Original.mp4"
            );
        }
        assert!(download_media_format(&source, 0, "flac").is_err());
        assert!(download_media_format(&source, 30280, "auto").is_err());
    }

    #[test]
    fn download_filename_fits_media_store_without_cutting_multibyte_characters() {
        use super::download_filename;

        let bvid = "BV1v5wyzBESJ";
        let cid = 25_704_793_303;
        let suffix = format!("-{bvid}-{cid}-HiRes.flac");
        for character in ["歌", "🎵"] {
            let title = character.repeat(80);
            let filename = download_filename(&title, bvid, cid, "HiRes", "flac");
            assert!(format!(".pending-1795573281-{filename}").len() <= 255);
            let truncated_title = filename.strip_suffix(&suffix).unwrap();
            assert!(title.starts_with(truncated_title));
            assert!(truncated_title.len() + character.len() + suffix.len() > 235);
        }
        assert_eq!(
            download_filename("歌名", bvid, cid, "AAC-192k", "m4a"),
            format!("歌名-{bvid}-{cid}-AAC-192k.m4a")
        );
    }

    #[test]
    fn versioned_download_filename_keeps_quality_and_byte_limit() {
        use super::{MAX_DOWNLOAD_FILENAME_BYTES, download_filename_version};

        let bvid = "BV1v5wyzBESJ";
        let cid = 25_704_793_303;
        for character in ["歌", "🎵"] {
            let title = character.repeat(80);
            let filename = download_filename_version(&title, bvid, cid, "HiRes", "flac", 123);
            assert!(filename.len() <= MAX_DOWNLOAD_FILENAME_BYTES);
            assert!(filename.contains("-HiRes (123).flac"));
            assert!(format!(".pending-1795573281-{filename}").len() <= 255);
        }
    }

    #[test]
    fn candidate_filename_is_restricted_to_a_single_file_name() {
        use super::{download_filename_version, publish};

        let filename = download_filename_version("歌名", "../evil/BV", 7, "Hi/Res", "flac", 2);
        assert!(publish::is_single_file_name(&filename));
        assert!(!filename.contains('/'));
        assert!(!filename.contains('\\'));
        assert_eq!(filename, "歌名-evilBV-7-HiRes (2).flac");
    }

    #[test]
    fn flac_kept_inside_mp4_is_not_rewritten_for_tags() {
        use super::download_media_format;
        use crate::infrastructure::providers::bilibili::PlaybackSource;
        let source = |quality_id: u32, mime: &str, codecs: &str| PlaybackSource {
            quality_id,
            audio_url: "https://cdn.test/sample.m4a".into(),
            backup_urls: vec![],
            mime_type: mime.into(),
            codecs: codecs.into(),
            bandwidth: 1_000_000,
        };

        // Keeping the original container leaves FLAC inside MP4.
        let kept =
            download_media_format(&source(30251, "audio/mp4", "fLaC"), 30251, "original").unwrap();
        assert_eq!(kept.extension, "m4a");
        assert!(!kept.extract_flac);
        assert!(kept.embedded_flac);

        // The default export extracts a real FLAC file, which is tagged.
        let extracted =
            download_media_format(&source(30251, "audio/mp4", "fLaC"), 30251, "auto").unwrap();
        assert_eq!(extracted.extension, "flac");
        assert!(extracted.extract_flac);
        assert!(!extracted.embedded_flac);

        // AAC in MP4 is a normal `ilst` target.
        let aac =
            download_media_format(&source(30280, "audio/mp4", "mp4a.40.2"), 30280, "auto").unwrap();
        assert_eq!(aac.extension, "m4a");
        assert!(!aac.embedded_flac);
    }

    #[test]
    fn transfer_failures_preserve_http_status_and_readable_messages() {
        use super::TransferFailure;
        use crate::infrastructure::media_proxy::UpstreamError;

        let forbidden = TransferFailure::from_upstream(&UpstreamError {
            status: Some(403),
            timed_out: false,
            message: "媒体服务器返回 403".into(),
        });
        assert_eq!(forbidden.diagnostic_code, "http:403");
        assert_eq!(forbidden.http_status, Some(403));
        assert!(forbidden.message.contains("403"));
        assert!(!forbidden.message.starts_with("下载失败:"));

        let timeout = TransferFailure::from_upstream(&UpstreamError {
            status: None,
            timed_out: true,
            message: "媒体服务器连接超时".into(),
        });
        assert_eq!(timeout.diagnostic_code, "source_timeout");
        assert_eq!(timeout.http_status, None);
        assert!(timeout.message.contains("超时"));

        let connect = TransferFailure::from_upstream(&UpstreamError {
            status: None,
            timed_out: false,
            message: "媒体服务器连接失败".into(),
        });
        assert_eq!(connect.diagnostic_code, "connection");
        assert_eq!(connect.http_status, None);
        assert!(connect.message.contains("无法连接"));
    }

    #[tokio::test]
    async fn interrupted_download_body_uses_available_backup() {
        use super::{DownloadControl, TransferFailure};
        use crate::infrastructure::storage_governance::{
            StorageState, StorageThresholds, VolumeSpace, VolumeSpaceCache,
        };
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::new(AtomicUsize::new(0));
        let hits = requests.clone();
        let server = tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut reader = BufReader::new(&mut socket).lines();
                let request = reader.next_line().await.unwrap().unwrap();
                while reader
                    .next_line()
                    .await
                    .unwrap()
                    .is_some_and(|line| !line.is_empty())
                {}
                hits.fetch_add(1, Ordering::SeqCst);
                let (size, body) = match request.split_whitespace().nth(1) {
                    Some("/backup") => (6, "abcdef"),
                    Some("/wrong-length") => (3, "xyz"),
                    _ => (6, "bad"),
                };
                let reply = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {size}\r\nConnection: close\r\n\r\n{body}"
                );
                socket.write_all(reply.as_bytes()).await.unwrap();
                socket.shutdown().await.unwrap();
            }
        });
        let active = super::ActiveDownloads::default();
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(5))
            .build()
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        for (case, backup, expected_requests, expected_error) in [
            ("normal", "backup", 1, None),
            ("truncated", "backup", 2, None),
            ("duplicate", "primary", 1, Some("transfer_failed")),
            ("both-truncated", "broken", 2, Some("transfer_failed")),
            ("wrong-length", "wrong-length", 2, Some("transfer_failed")),
            ("cancel", "backup", 1, Some("transfer_failed")),
            ("pause", "backup", 1, Some("transfer_failed")),
            ("account", "backup", 1, Some("account_changed")),
            ("disk", "backup", 1, Some("storage_full")),
        ] {
            let low_space = case == "disk";
            let storage = StorageState::with_probe(
                VolumeSpaceCache::new(std::time::Duration::from_secs(1)),
                StorageThresholds::default(),
                Arc::new(move |_| {
                    Ok(VolumeSpace {
                        total_bytes: 4_u64 << 30,
                        available_bytes: if low_space { 0 } else { 3_u64 << 30 },
                        volume_id: "test".into(),
                    })
                }),
            );
            let (sender, signal) = tokio::sync::watch::channel(DownloadControl::Run);
            let mut job = super::ActiveDownload {
                active: &active,
                key: ("test".into(), "1".into()),
                token: 1,
                signal,
            };
            let primary = if case == "normal" {
                "backup"
            } else {
                "primary"
            };
            let mut urls = vec![format!("{base}/{primary}"), format!("{base}/{backup}")];
            if case == "both-truncated" {
                urls.push(format!("{base}/backup"));
            }
            let before = requests.load(Ordering::SeqCst);
            let response = super::fetch_download_response(&client, &urls, &mut job)
                .await
                .unwrap();
            let mut reports = 0;
            let result = super::receive_download(
                &client,
                &urls,
                response,
                &mut job,
                &storage,
                dir.path(),
                |_, _, _| {
                    reports += 1;
                    if reports == 2 {
                        assert_eq!(storage.reserved_bytes_on(dir.path()), 0);
                        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
                        match case {
                            "account" => {
                                return Err(TransferFailure {
                                    diagnostic_code: "account_changed".into(),
                                    http_status: None,
                                    message: String::new(),
                                });
                            }
                            "cancel" => sender.send(DownloadControl::Cancel).unwrap(),
                            "pause" => sender.send(DownloadControl::Pause).unwrap(),
                            _ => {}
                        }
                    }
                    Ok(())
                },
            )
            .await;
            assert_eq!(
                requests.load(Ordering::SeqCst) - before,
                expected_requests,
                "{case}"
            );
            assert_eq!(
                result.as_ref().err().map(|e| e.diagnostic_code.as_str()),
                expected_error,
                "{case}"
            );
            if let Ok((attempt, received)) = result {
                assert_eq!(received, 6);
                assert_eq!(std::fs::read(attempt.source_path()).unwrap(), b"abcdef");
            }
            assert_eq!(storage.reserved_bytes_on(dir.path()), 0);
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
        }
        server.abort();
    }

    #[tokio::test]
    async fn fetch_download_response_falls_back_to_range_and_reports_http_status() {
        use axum::{Router, http::HeaderMap, http::StatusCode, routing::get};
        use tokio::net::TcpListener;

        let app = Router::new()
            .route(
                "/range-only",
                get(|headers: HeaderMap| async move {
                    if headers.contains_key(axum::http::header::RANGE) {
                        (StatusCode::PARTIAL_CONTENT, "audio-bytes")
                    } else {
                        (StatusCode::FORBIDDEN, "")
                    }
                }),
            )
            .route("/forbidden", get(|| async { StatusCode::FORBIDDEN }))
            .route(
                "/cdn-error",
                get(|| async { StatusCode::from_u16(567).unwrap() }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let active = super::ActiveDownloads::default();
        let (_sender, signal) = tokio::sync::watch::channel(super::DownloadControl::Run);
        let mut job = super::ActiveDownload {
            active: &active,
            key: ("test".into(), "1".into()),
            token: 1,
            signal,
        };
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        let (ranged, _) =
            super::fetch_download_response(&client, &[format!("{base}/range-only")], &mut job)
                .await
                .unwrap();
        assert_eq!(ranged.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(ranged.bytes().await.unwrap().as_ref(), b"audio-bytes");

        let err = super::fetch_download_response(&client, &[format!("{base}/forbidden")], &mut job)
            .await
            .unwrap_err();
        assert_eq!(err.http_status, Some(403));
        assert_eq!(err.diagnostic_code, "http:403");
        assert!(err.message.contains("403"));
        let error =
            super::fetch_download_response(&client, &[format!("{base}/cdn-error")], &mut job)
                .await
                .unwrap_err();
        assert_eq!(error.http_status, Some(567));
        assert_eq!(error.diagnostic_code, "http:567");
        server.abort();
    }
}

#[cfg(test)]
mod export_tests {
    use super::*;

    #[test]
    fn download_tags_share_disk_budget_and_skip_when_tight() {
        use crate::infrastructure::audio_tags::{Cover, TrackTags};
        use crate::infrastructure::storage_governance::{
            StorageThresholds, VolumeSpace, VolumeSpaceCache,
        };
        let mib = 1024 * 1024;
        let state = StorageState::with_probe(
            VolumeSpaceCache::new(std::time::Duration::from_secs(5)),
            StorageThresholds::default(),
            std::sync::Arc::new(move |_| {
                Ok(VolumeSpace {
                    total_bytes: 4096 * mib,
                    available_bytes: (1024 + 502) * mib,
                    volume_id: "test".into(),
                })
            }),
        );
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        let mut tags = TrackTags {
            title: "song".into(),
            artist: None,
            album: None,
            comment: None,
            cover: None,
        };
        // The available staging budget here is 502 MiB.
        assert!(reserve_tag_copy(&state, path, 500 * mib, &tags, "M4A").is_none());
        assert!(reserve_tag_copy(&state, path, 485 * mib, &tags, "m4a").is_some());
        assert!(reserve_tag_copy(&state, path, u64::MAX, &tags, "m4a").is_none());
        let first = reserve_tag_copy(&state, path, 500 * mib, &tags, "flac").unwrap();
        assert!(reserve_tag_copy(&state, path, 2 * mib, &tags, "flac").is_none());
        drop(first);
        tags.cover = Some(Cover {
            data: vec![0; (2 * mib) as usize],
        });
        assert!(reserve_tag_copy(&state, path, 500 * mib, &tags, "flac").is_none());
        assert!(reserve_tag_copy(&state, path, 499 * mib, &tags, "flac").is_some());
    }

    #[test]
    fn harmony_export_preserves_files_and_reuses_identical_copies() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let public = root.join("Download");
        std::fs::create_dir_all(&public).unwrap();
        let song = root.join("歌 手.flac");
        std::fs::write(&song, b"song").unwrap();
        std::fs::write(public.join("歌 手.flac"), b"user").unwrap();
        copy_public_download(&song, &public).unwrap();
        copy_public_download(&song, &public).unwrap();
        assert_eq!(std::fs::read(public.join("歌 手.flac")).unwrap(), b"user");
        assert_eq!(
            std::fs::read(public.join("歌 手 (1).flac")).unwrap(),
            b"song"
        );
        assert_eq!(std::fs::read_dir(&public).unwrap().count(), 2);
        assert!(copy_public_download(&song, &root.join("absent")).is_err());
        assert_eq!(std::fs::read(song).unwrap(), b"song");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn selected_exports_validate_every_path_and_deduplicate_ids_before_exporting() {
        let temp = std::env::temp_dir().join(format!("exports-{}", uuid::Uuid::new_v4()));
        let directory = temp.join("downloads");
        std::fs::create_dir_all(&directory).unwrap();
        let directory = directory.canonicalize().unwrap();
        let first = directory.join("first.m4a");
        let second = directory.join("second.m4a");
        let outside = temp.join("outside.m4a");
        for file in [&first, &second, &outside] {
            std::fs::write(file, "").unwrap();
        }
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE downloads(id TEXT, target_path TEXT, status TEXT)")
            .unwrap();
        for (id, path, status) in [
            ("first", &first, "completed"),
            ("second", &second, "completed"),
            ("outside", &outside, "completed"),
            ("failed", &second, "failed"),
        ] {
            db.execute(
                "INSERT INTO downloads VALUES(?1,?2,?3)",
                rusqlite::params![id, path.to_str().unwrap(), status],
            )
            .unwrap();
        }
        let resolve = |ids: &[&str]| {
            download_export_paths(
                &db,
                &directory,
                &ids.iter().map(|id| id.to_string()).collect::<Vec<_>>(),
            )
        };
        assert_eq!(
            resolve(&["second", "first", "second"]).unwrap(),
            vec![second, first]
        );
        for ids in [&[][..], &["first", "outside"], &["failed"], &["missing"]] {
            assert!(resolve(ids).is_err());
        }
        std::fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn reserve_failures_distinguish_disk_quota_permission_and_path() {
        use super::{ReserveError, TransferFailure};
        use crate::infrastructure::media_proxy::UpstreamError;
        let cases = [
            (
                ReserveError::Skipped {
                    required: 1,
                    available: None,
                    volume_id: None,
                },
                "storage_full",
            ),
            (
                ReserveError::InsufficientSpace {
                    required: 1,
                    available: Some(0),
                    volume_id: Some("vol-a".into()),
                },
                "storage_full",
            ),
            (ReserveError::PermissionDenied, "permission_denied"),
            (ReserveError::QuotaExceeded, "storage_quota_exceeded"),
            (ReserveError::PathUnavailable, "path_unavailable"),
        ];
        for (error, code) in cases {
            let failure = TransferFailure::from_reserve(&error);
            assert_eq!(failure.diagnostic_code, code);
            assert!(failure.http_status.is_none());
        }
        let state = StorageState::default();
        let disk_full = TransferFailure::from_io_at(
            &state,
            std::path::Path::new("."),
            &std::io::Error::new(std::io::ErrorKind::StorageFull, "full"),
        );
        assert_eq!(disk_full.diagnostic_code, "storage_full");
        let remote_quota = TransferFailure::from_upstream(&UpstreamError {
            status: Some(429),
            timed_out: false,
            message: "rate limited".into(),
        });
        assert_eq!(remote_quota.diagnostic_code, "http:429");
        assert_eq!(remote_quota.http_status, Some(429));
    }
}
