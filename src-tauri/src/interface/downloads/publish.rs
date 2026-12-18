//! Atomic, no-replace publication of finished download files.
//!
//! Shared download directories do not give persistent ownership identity to
//! files. Existing targets (and paths referenced by old records) are therefore
//! never replaced, renamed, backed up or removed here: a new download publishes
//! an immutable version beside them using an atomic no-replace operation from the
//! attempt's private staging directory.

use super::super::account::check_account_session;
use super::super::error::CommandError;
use super::{ActiveDownload, DownloadControl};
use crate::infrastructure::repositories::downloads::DownloadRepository;
use crate::infrastructure::storage_governance::StorageState;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const STAGING_PREFIX: &str = ".bilimusic-download-";
const MAX_NAME_ATTEMPTS: u32 = 1000;
const SOURCE_FILE: &str = "source.part";
const CONVERTED_FILE: &str = "converted.flac";
const TAGGED_FILE: &str = "tagged.audio";

pub(super) fn is_single_file_name(name: &str) -> bool {
    if name.is_empty()
        || name
            .chars()
            .any(|character| matches!(character, '/' | '\\' | ':'))
        || name.chars().any(char::is_control)
    {
        return false;
    }
    let mut components = Path::new(name).components();
    matches!(
        (components.next(), components.next()),
        (Some(std::path::Component::Normal(part)), None) if part.to_str() == Some(name)
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct StagingFileIdentity {
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
    #[cfg(windows)]
    volume_serial: u32,
    #[cfg(windows)]
    file_index: u64,
    #[cfg(not(any(unix, windows)))]
    len: u64,
    #[cfg(not(any(unix, windows)))]
    modified: Option<std::time::SystemTime>,
}

impl StagingFileIdentity {
    fn from_handle(file: &std::fs::File) -> io::Result<Self> {
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "staging path is not a regular file",
            ));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Ok(Self {
                device: metadata.dev(),
                inode: metadata.ino(),
            })
        }
        #[cfg(windows)]
        {
            let (volume_serial, file_index) =
                crate::infrastructure::storage_governance::windows_file_identity(file)?;
            Ok(Self {
                volume_serial,
                file_index,
            })
        }
        #[cfg(not(any(unix, windows)))]
        Ok(Self {
            len: metadata.len(),
            modified: metadata.modified().ok(),
        })
    }

    fn of_path(path: &Path) -> io::Result<Self> {
        let metadata = std::fs::symlink_metadata(path)?;
        if !metadata.file_type().is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "staging path is not a regular file",
            ));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Ok(Self {
                device: metadata.dev(),
                inode: metadata.ino(),
            })
        }
        #[cfg(windows)]
        {
            let file = std::fs::File::open(path)?;
            let (volume_serial, file_index) =
                crate::infrastructure::storage_governance::windows_file_identity(&file)?;
            Ok(Self {
                volume_serial,
                file_index,
            })
        }
        #[cfg(not(any(unix, windows)))]
        Ok(Self {
            len: metadata.len(),
            modified: metadata.modified().ok(),
        })
    }

    fn matches(self, path: &Path) -> bool {
        Self::of_path(path).is_ok_and(|current| current == self)
    }
}

struct OwnedStagingFile {
    path: PathBuf,
    identity: StagingFileIdentity,
    _handle: std::fs::File,
}

pub(super) struct AttemptFile {
    path: PathBuf,
    file: std::fs::File,
}

impl AttemptFile {
    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    #[cfg(test)]
    pub(super) fn file_mut(&mut self) -> &mut std::fs::File {
        &mut self.file
    }

    pub(super) fn into_file(self) -> std::fs::File {
        self.file
    }
}

/// Private per-attempt staging directory inside the destination volume.
/// Files are created exclusively here and their handles stay open until
/// cleanup so the recorded identity cannot be reused by another file.
pub(super) struct AttemptDir {
    path: PathBuf,
    #[cfg(unix)]
    dir_handle: std::fs::File,
    owned: Mutex<Vec<OwnedStagingFile>>,
}

impl AttemptDir {
    pub(super) fn create(directory: &Path) -> io::Result<Self> {
        for _ in 0..16 {
            let path = directory.join(format!("{STAGING_PREFIX}{}", uuid::Uuid::new_v4()));
            match create_private_dir(&path) {
                Ok(()) => {
                    #[cfg(unix)]
                    let dir_handle = match std::fs::File::open(&path) {
                        Ok(handle) => handle,
                        Err(error) => {
                            let _ = std::fs::remove_dir(&path);
                            return Err(error);
                        }
                    };
                    return Ok(Self {
                        path,
                        #[cfg(unix)]
                        dir_handle,
                        owned: Mutex::new(Vec::new()),
                    });
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            }
        }
        Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "无法创建下载暂存目录",
        ))
    }

    pub(super) fn source_path(&self) -> PathBuf {
        self.path.join(SOURCE_FILE)
    }

    pub(super) fn converted_path(&self) -> PathBuf {
        self.path.join(CONVERTED_FILE)
    }

    #[cfg(test)]
    pub(super) fn tagged_path(&self) -> PathBuf {
        self.path.join(TAGGED_FILE)
    }

    fn dir_intact(&self) -> bool {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let Ok(handle_metadata) = self.dir_handle.metadata() else {
                return false;
            };
            let Ok(path_metadata) = std::fs::symlink_metadata(&self.path) else {
                return false;
            };
            path_metadata.file_type().is_dir()
                && path_metadata.dev() == handle_metadata.dev()
                && path_metadata.ino() == handle_metadata.ino()
        }
        #[cfg(not(unix))]
        {
            std::fs::symlink_metadata(&self.path)
                .is_ok_and(|metadata| metadata.file_type().is_dir())
        }
    }

    fn create_file(&self, name: &str) -> io::Result<AttemptFile> {
        if !is_single_file_name(name) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "staging file name is not a single file name",
            ));
        }
        if !self.dir_intact() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "staging directory is no longer available",
            ));
        }
        let path = self.path.join(name);
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&path)?;
        // A failed identity lookup gives us no right to unlink by name.
        let identity = StagingFileIdentity::from_handle(&file)?;
        let held = file.try_clone()?;
        self.owned
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .push(OwnedStagingFile {
                path: path.clone(),
                identity,
                _handle: held,
            });
        Ok(AttemptFile { path, file })
    }

    pub(super) fn create_source(&self) -> io::Result<AttemptFile> {
        self.create_file(SOURCE_FILE)
    }

    pub(super) fn create_converted(&self) -> io::Result<AttemptFile> {
        self.create_file(CONVERTED_FILE)
    }

    pub(super) fn create_tagged(&self) -> io::Result<AttemptFile> {
        self.create_file(TAGGED_FILE)
    }

    /// Returns a handle to a file this attempt created after confirming the
    /// path still names that same file.
    pub(super) fn open_registered(&self, path: &Path) -> io::Result<std::fs::File> {
        if !self.dir_intact() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "staging directory is no longer available",
            ));
        }
        let owned = self.owned.lock().unwrap_or_else(|error| error.into_inner());
        let entry = owned
            .iter()
            .find(|entry| entry.path == path)
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::NotFound,
                    "staging file is not owned by this attempt",
                )
            })?;
        if !entry.identity.matches(path) {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "staging file was replaced",
            ));
        }
        entry._handle.try_clone()
    }

    fn cleanup(&self) {
        if !self.dir_intact() {
            return;
        }
        let owned = {
            let mut owned = self.owned.lock().unwrap_or_else(|error| error.into_inner());
            std::mem::take(&mut *owned)
        };
        for entry in &owned {
            if !self.dir_intact() {
                return;
            }
            if entry.path.parent() == Some(self.path.as_path())
                && entry.identity.matches(&entry.path)
            {
                let _ = std::fs::remove_file(&entry.path);
            }
        }
        if self.dir_intact() {
            let _ = std::fs::remove_dir(&self.path);
        }
    }
}

fn create_private_dir(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = std::fs::DirBuilder::new();
        builder.mode(0o700);
        builder.create(path)
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir(path)
    }
}

impl Drop for AttemptDir {
    fn drop(&mut self) {
        self.cleanup();
    }
}

pub(super) trait PublishHooks {
    /// Deterministic injection point just before the atomic publication attempt.
    fn before_publish(&self, _candidate: &Path) -> Result<(), CommandError> {
        Ok(())
    }

    /// Deterministic injection point after publication and before commit.
    fn after_publish(&self, _target: &Path) -> Result<(), CommandError> {
        Ok(())
    }

    fn commit(&self, transaction: rusqlite::Transaction<'_>) -> rusqlite::Result<()> {
        transaction.commit()
    }
}

pub(super) struct NoHooks;

impl PublishHooks for NoHooks {}

pub(super) struct DownloadName<'a> {
    pub title: &'a str,
    pub bvid: &'a str,
    pub cid: i64,
    pub quality_tag: &'a str,
    pub extension: &'a str,
}

#[derive(Debug)]
#[cfg_attr(not(test), allow(dead_code))]
pub(super) struct PublishOutcome {
    pub target: PathBuf,
}

pub(super) struct PreparedSource {
    path: PathBuf,
    _file: std::fs::File,
    identity: FileIdentity,
}

impl PreparedSource {
    /// Opens and flushes a registered staging file before the database lock is
    /// taken, so a large `sync_all` cannot block unrelated database work.
    pub(super) fn open(
        governance: &StorageState,
        attempt: &AttemptDir,
        path: &Path,
    ) -> Result<Self, CommandError> {
        let file = attempt
            .open_registered(path)
            .map_err(|error| super::storage_command_error(governance, path, &error))?;
        file.sync_all()
            .map_err(|error| super::storage_command_error(governance, path, &error))?;
        let identity = FileIdentity::from_handle(&file)
            .map_err(|error| super::storage_command_error(governance, path, &error))?;
        if !FileIdentity::of_path(path).is_ok_and(|current| current == identity) {
            return Err(CommandError::new(
                "write_failed",
                "下载暂存文件已失效，请重试",
                true,
            ));
        }
        Ok(Self {
            path: path.to_path_buf(),
            _file: file,
            identity,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileIdentity {
    len: u64,
    modified: Option<std::time::SystemTime>,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
    #[cfg(windows)]
    volume_serial: Option<u32>,
    #[cfg(windows)]
    file_index: Option<u64>,
}

impl FileIdentity {
    fn from_metadata(metadata: &std::fs::Metadata) -> Self {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Self {
            len: metadata.len(),
            modified: metadata.modified().ok(),
            #[cfg(unix)]
            device: metadata.dev(),
            #[cfg(unix)]
            inode: metadata.ino(),
            #[cfg(windows)]
            volume_serial: None,
            #[cfg(windows)]
            file_index: None,
        }
    }

    fn from_handle(file: &std::fs::File) -> io::Result<Self> {
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "download staging path is not a regular file",
            ));
        }
        let identity = Self::from_metadata(&metadata);
        #[cfg(windows)]
        let identity = {
            let (volume_serial, file_index) =
                crate::infrastructure::storage_governance::windows_file_identity(file)?;
            Self {
                volume_serial: Some(volume_serial),
                file_index: Some(file_index),
                ..identity
            }
        };
        Ok(identity)
    }

    fn of_path(path: &Path) -> io::Result<Self> {
        let metadata = std::fs::symlink_metadata(path)?;
        if !metadata.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "download path is not a regular file",
            ));
        }
        let identity = Self::from_metadata(&metadata);
        #[cfg(windows)]
        let identity = {
            let file = std::fs::File::open(path)?;
            let (volume_serial, file_index) =
                crate::infrastructure::storage_governance::windows_file_identity(&file)?;
            Self {
                volume_serial: Some(volume_serial),
                file_index: Some(file_index),
                ..identity
            }
        };
        Ok(identity)
    }
}

pub(super) fn path_exists(path: &Path) -> io::Result<bool> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn database_failure(
    governance: &StorageState,
    database_path: &Path,
    directory: &Path,
    error: rusqlite::Error,
) -> CommandError {
    if error.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull) {
        governance.invalidate(database_path);
        governance.invalidate(directory);
    }
    CommandError::database(error)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn publish_completed_download<H: PublishHooks>(
    connection: &rusqlite::Connection,
    governance: &StorageState,
    database_path: &Path,
    job: &ActiveDownload<'_>,
    expected_session: &str,
    download_id: &str,
    directory: &Path,
    source: &PreparedSource,
    name: &DownloadName<'_>,
    hooks: &H,
) -> Result<PublishOutcome, CommandError> {
    let tx = connection
        .unchecked_transaction()
        .map_err(|error| database_failure(governance, database_path, directory, error))?;
    check_account_session(&tx, expected_session)?;
    if !job.is_current() || job.state() != DownloadControl::Run {
        return Err(CommandError::validation("下载任务已失效"));
    }
    let status = DownloadRepository::status(&tx, download_id)
        .map_err(|error| database_failure(governance, database_path, directory, error))?;
    if status.as_deref() != Some("downloading") {
        return Err(CommandError::validation("下载任务已失效"));
    }

    // Keep the prepared handle open across publication so the inode cannot be
    // reused by another file while the published identity is being verified.
    if !FileIdentity::of_path(&source.path).is_ok_and(|identity| identity == source.identity) {
        return Err(CommandError::new(
            "write_failed",
            "下载暂存文件已失效，请重试",
            true,
        ));
    }
    let received = i64::try_from(source.identity.len)
        .map_err(|_| CommandError::new("write_failed", "下载文件过大", false))?;

    let mut target = None;
    for version in 0..MAX_NAME_ATTEMPTS {
        let filename = super::download_filename_version(
            name.title,
            name.bvid,
            name.cid,
            name.quality_tag,
            name.extension,
            version,
        );
        if !is_single_file_name(&filename) {
            return Err(CommandError::new("write_failed", "下载文件名无效", false));
        }
        let candidate = directory.join(&filename);
        if candidate.parent() != Some(directory) {
            return Err(CommandError::new("write_failed", "下载文件名无效", false));
        }
        let lrc = candidate.with_extension("lrc");
        let occupied_by_path: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM downloads WHERE target_path=?1)",
                [candidate.to_string_lossy().as_ref()],
                |row| row.get(0),
            )
            .map_err(|error| database_failure(governance, database_path, directory, error))?;
        let occupied_on_disk = path_exists(&candidate)
            .map_err(|error| super::storage_command_error(governance, &candidate, &error))?;
        let occupied_by_lrc = path_exists(&lrc)
            .map_err(|error| super::storage_command_error(governance, &lrc, &error))?;
        if occupied_by_path || occupied_on_disk || occupied_by_lrc {
            continue;
        }

        // Finish every SQL statement that can fail with DiskFull before the
        // atomic publish. The whole transaction still commits only afterwards.
        let written = DownloadRepository::write_completed_row(
            &tx,
            download_id,
            &candidate.to_string_lossy(),
            received,
        )
        .map_err(|error| database_failure(governance, database_path, directory, error))?;
        if !written {
            return Err(CommandError::validation("下载任务已失效"));
        }
        hooks.before_publish(&candidate)?;
        match crate::infrastructure::atomic_file::publish(&source.path, &candidate) {
            Ok(()) => {
                target = Some(candidate);
                break;
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                // Some platforms report an existing directory or symlink race
                // with a different error kind than AlreadyExists.
                if path_exists(&candidate).unwrap_or(false) {
                    continue;
                }
                return Err(super::storage_command_error(governance, &candidate, &error));
            }
        }
    }
    let Some(target) = target else {
        return Err(CommandError::new(
            "write_failed",
            "下载目标文件名冲突过多，请重试",
            false,
        ));
    };
    let published_identity = FileIdentity::of_path(&target)
        .map_err(|error| super::storage_command_error(governance, &target, &error))?;
    if published_identity != source.identity {
        return Err(CommandError::new(
            "write_failed",
            "下载目标已被其他操作修改，请重试",
            true,
        ));
    }
    hooks.after_publish(&target)?;
    check_account_session(&tx, expected_session)?;
    if !job.is_current() || job.state() != DownloadControl::Run {
        return Err(CommandError::validation("下载任务已失效"));
    }
    let final_identity = FileIdentity::of_path(&target)
        .map_err(|error| super::storage_command_error(governance, &target, &error))?;
    if final_identity != source.identity {
        return Err(CommandError::new(
            "write_failed",
            "下载目标已被其他操作修改，请重试",
            true,
        ));
    }
    hooks
        .commit(tx)
        .map_err(|error| database_failure(governance, database_path, directory, error))?;
    Ok(PublishOutcome { target })
}

#[cfg(test)]
mod tests {
    use super::super::{
        ActiveDownloads, ActiveEntry, DownloadControl, DownloadOutcome, FinalizedDownload,
        PreparedDownload, download_filename_version, finish_download_attempt,
    };
    use super::*;
    use crate::infrastructure::database::account_session;
    use crate::infrastructure::migrations::migrate;
    use crate::infrastructure::repositories::downloads::{
        DownloadOptions, DownloadRepository, part_path,
    };
    use rusqlite::Connection;
    use std::io::Write;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::sync::watch;

    const TITLE: &str = "Song";
    const BVID: &str = "BVtest";
    const CID: i64 = 1;
    const QUALITY: &str = "AAC-192k";
    const EXTENSION: &str = "m4a";

    fn temp_dir(label: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("download-publish-{label}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        dir
    }

    fn database() -> Connection {
        let connection = Connection::open_in_memory().unwrap();
        migrate(&connection).unwrap();
        connection
            .execute_batch(
                "INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVtest',1);
                 INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','Track');",
            )
            .unwrap();
        connection
    }

    fn start_download(connection: &Connection, id: &str, directory: &Path) {
        let options = DownloadOptions {
            directory: directory.to_string_lossy().into_owned(),
            audio_id: 0,
            export_format: "auto".into(),
            skip_existing: false,
        };
        DownloadRepository::start(connection, id, "track", &options).unwrap();
    }

    fn active_job<'a>(
        active: &'a ActiveDownloads,
        session: &str,
        id: &str,
    ) -> (ActiveDownload<'a>, watch::Sender<DownloadControl>) {
        let key = (session.to_owned(), id.to_owned());
        let token = active.next_token.fetch_add(1, Ordering::Relaxed) + 1;
        let (sender, signal) = watch::channel(DownloadControl::Run);
        active.inner.lock().unwrap().insert(
            key.clone(),
            ActiveEntry {
                sender: sender.clone(),
                token,
            },
        );
        (
            ActiveDownload {
                active,
                key,
                token,
                signal,
            },
            sender,
        )
    }

    fn write_attempt_source(directory: &Path, bytes: &[u8]) -> (AttemptDir, PathBuf) {
        let attempt = AttemptDir::create(directory).unwrap();
        let mut file = attempt.create_source().unwrap();
        file.file_mut().write_all(bytes).unwrap();
        file.file_mut().sync_all().unwrap();
        let path = file.path().to_path_buf();
        (attempt, path)
    }

    fn prepared(attempt: &AttemptDir, path: PathBuf) -> PreparedDownload {
        let source = PreparedSource::open(&StorageState::default(), attempt, &path).unwrap();
        PreparedDownload {
            source,
            quality_tag: QUALITY.into(),
            extension: EXTENSION,
            loudness: None,
        }
    }

    fn name(version: u32) -> String {
        download_filename_version(TITLE, BVID, CID, QUALITY, EXTENSION, version)
    }

    fn database_path(directory: &Path) -> PathBuf {
        directory.join("database.sqlite3")
    }

    fn complete(
        connection: &Connection,
        active: &ActiveDownloads,
        session: &str,
        id: &str,
        directory: &Path,
        prepared: PreparedDownload,
        hooks: &impl PublishHooks,
    ) -> Result<FinalizedDownload, CommandError> {
        let (job, _sender) = active_job(active, session, id);
        finish_download_attempt(
            connection,
            &StorageState::default(),
            &database_path(directory),
            &job,
            session,
            id,
            directory,
            TITLE,
            BVID,
            CID,
            Ok(Some(prepared)),
            hooks,
        )
    }

    fn hidden_dirs(directory: &Path) -> Vec<PathBuf> {
        std::fs::read_dir(directory)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with(STAGING_PREFIX))
            })
            .collect()
    }

    #[test]
    fn repeated_download_keeps_old_file_and_latest_record_is_default() {
        let dir = temp_dir("repeat");
        let connection = database();
        let session = account_session(&connection).unwrap();
        let active = ActiveDownloads::default();

        start_download(&connection, "first", &dir);
        let (attempt, source) = write_attempt_source(&dir, b"old-audio");
        let first = complete(
            &connection,
            &active,
            &session,
            "first",
            &dir,
            prepared(&attempt, source),
            &NoHooks,
        )
        .unwrap();
        let old_target = first.published.unwrap().target;
        drop(attempt);

        start_download(&connection, "second", &dir);
        let (attempt, source) = write_attempt_source(&dir, b"new-audio");
        let second = complete(
            &connection,
            &active,
            &session,
            "second",
            &dir,
            prepared(&attempt, source),
            &NoHooks,
        )
        .unwrap();
        let new_target = second.published.unwrap().target;
        drop(attempt);

        assert_eq!(old_target.file_name().unwrap().to_string_lossy(), name(0));
        assert_eq!(new_target.file_name().unwrap().to_string_lossy(), name(1));
        assert_eq!(std::fs::read(&old_target).unwrap(), b"old-audio");
        assert_eq!(std::fs::read(&new_target).unwrap(), b"new-audio");
        assert!(hidden_dirs(&dir).is_empty());

        let records = DownloadRepository::list(&connection).unwrap();
        assert_eq!(records.len(), 2);
        assert!(records.iter().all(|record| record.status == "completed"));
        let first_record = records.iter().find(|record| record.id == "first").unwrap();
        let second_record = records.iter().find(|record| record.id == "second").unwrap();
        assert_eq!(PathBuf::from(&first_record.target_path), old_target);
        assert_eq!(PathBuf::from(&second_record.target_path), new_target);
        assert_eq!(
            DownloadRepository::existing_file(&connection, "track")
                .unwrap()
                .as_deref(),
            Some(new_target.to_str().unwrap())
        );
        let playback_first: String = connection
            .query_row(
                "SELECT target_path FROM downloads WHERE track_id='track' AND status='completed' ORDER BY updated_at DESC",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(PathBuf::from(playback_first), new_target);
        assert_eq!(
            connection
                .query_row("SELECT COUNT(*) FROM download_options", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn existing_file_prefers_latest_successful_completion() {
        let dir = temp_dir("latest");
        let connection = database();
        let older = dir.join("older.m4a");
        let newer = dir.join("newer.m4a");
        std::fs::write(&older, b"older").unwrap();
        std::fs::write(&newer, b"newer").unwrap();
        DownloadRepository::create(&connection, "older", "track", &older.to_string_lossy())
            .unwrap();
        DownloadRepository::create(&connection, "newer", "track", &newer.to_string_lossy())
            .unwrap();
        DownloadRepository::complete(&connection, "newer", 5).unwrap();
        DownloadRepository::complete(&connection, "older", 5).unwrap();
        assert_eq!(
            DownloadRepository::existing_file(&connection, "track").unwrap(),
            Some(older.to_string_lossy().into_owned())
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn existing_target_and_old_record_paths_are_never_rebound_or_replaced() {
        let dir = temp_dir("forged");
        let connection = database();
        let session = account_session(&connection).unwrap();
        let active = ActiveDownloads::default();
        let external = dir.join(name(0));
        std::fs::write(&external, b"user-file").unwrap();
        let ghost = dir.join(name(1));
        DownloadRepository::create(&connection, "forged", "track", &external.to_string_lossy())
            .unwrap();
        DownloadRepository::complete(&connection, "forged", 9).unwrap();
        DownloadRepository::create(&connection, "ghost", "track", &ghost.to_string_lossy())
            .unwrap();
        DownloadRepository::complete(&connection, "ghost", 9).unwrap();

        start_download(&connection, "new", &dir);
        let (attempt, source) = write_attempt_source(&dir, b"downloaded");
        let done = complete(
            &connection,
            &active,
            &session,
            "new",
            &dir,
            prepared(&attempt, source),
            &NoHooks,
        )
        .unwrap();
        let target = done.published.unwrap().target;
        drop(attempt);

        assert_eq!(target.file_name().unwrap().to_string_lossy(), name(2));
        assert_eq!(std::fs::read(&external).unwrap(), b"user-file");
        assert!(!ghost.exists());
        let records = DownloadRepository::list(&connection).unwrap();
        assert_eq!(records.len(), 3);
        assert_eq!(
            records
                .iter()
                .find(|record| record.id == "forged")
                .unwrap()
                .target_path,
            external.to_string_lossy()
        );
        assert_eq!(
            records
                .iter()
                .find(|record| record.id == "ghost")
                .unwrap()
                .target_path,
            ghost.to_string_lossy()
        );
        assert_eq!(std::fs::read(&target).unwrap(), b"downloaded");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn symlink_directory_lrc_and_legacy_files_are_preserved() {
        let dir = temp_dir("conflicts");
        let connection = database();
        let session = account_session(&connection).unwrap();
        let active = ActiveDownloads::default();
        let directory_target = dir.join(name(0));
        std::fs::create_dir(&directory_target).unwrap();
        std::fs::write(directory_target.join("keep.txt"), b"keep").unwrap();
        let external = dir.join("user-audio.m4a");
        std::fs::write(&external, b"user-audio").unwrap();
        let link = dir.join(name(1));
        #[cfg(unix)]
        std::os::unix::fs::symlink(&external, &link).unwrap();
        #[cfg(not(unix))]
        std::fs::write(&link, b"occupied").unwrap();
        let lrc = dir.join(name(2)).with_extension("lrc");
        std::fs::write(&lrc, b"user-lyrics").unwrap();
        let legacy_part = part_path(&dir, "legacy", false);
        let legacy_converted = part_path(&dir, "legacy", true);
        let legacy_backup = dir.join(".download-legacy.backup");
        for (path, bytes) in [
            (&legacy_part, b"legacy-part".as_slice()),
            (&legacy_converted, b"legacy-converted".as_slice()),
            (&legacy_backup, b"legacy-backup".as_slice()),
        ] {
            std::fs::write(path, bytes).unwrap();
        }

        start_download(&connection, "new", &dir);
        let (attempt, source) = write_attempt_source(&dir, b"downloaded");
        let done = complete(
            &connection,
            &active,
            &session,
            "new",
            &dir,
            prepared(&attempt, source),
            &NoHooks,
        )
        .unwrap();
        let target = done.published.unwrap().target;
        drop(attempt);

        assert_eq!(target.file_name().unwrap().to_string_lossy(), name(3));
        assert!(directory_target.is_dir());
        assert_eq!(
            std::fs::read(directory_target.join("keep.txt")).unwrap(),
            b"keep"
        );
        assert_eq!(std::fs::read(&external).unwrap(), b"user-audio");
        assert!(std::fs::symlink_metadata(&link).is_ok());
        #[cfg(unix)]
        assert!(
            std::fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert_eq!(std::fs::read(&lrc).unwrap(), b"user-lyrics");
        assert_eq!(std::fs::read(&legacy_part).unwrap(), b"legacy-part");
        assert_eq!(
            std::fs::read(&legacy_converted).unwrap(),
            b"legacy-converted"
        );
        assert_eq!(std::fs::read(&legacy_backup).unwrap(), b"legacy-backup");
        assert_eq!(std::fs::read(&target).unwrap(), b"downloaded");
        assert!(hidden_dirs(&dir).is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    struct CreateBeforePublish {
        candidate: PathBuf,
        created: AtomicBool,
    }

    impl PublishHooks for CreateBeforePublish {
        fn before_publish(&self, candidate: &Path) -> Result<(), CommandError> {
            if candidate == self.candidate && !self.created.swap(true, Ordering::SeqCst) {
                let mut file = std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(candidate)
                    .unwrap();
                file.write_all(b"concurrent").unwrap();
            }
            Ok(())
        }
    }

    #[test]
    fn concurrent_target_creation_moves_to_the_next_version() {
        let dir = temp_dir("concurrent");
        let connection = database();
        let session = account_session(&connection).unwrap();
        let active = ActiveDownloads::default();
        start_download(&connection, "new", &dir);
        let (attempt, source) = write_attempt_source(&dir, b"downloaded");
        let hooks = CreateBeforePublish {
            candidate: dir.join(name(0)),
            created: AtomicBool::new(false),
        };
        let done = complete(
            &connection,
            &active,
            &session,
            "new",
            &dir,
            prepared(&attempt, source),
            &hooks,
        )
        .unwrap();
        let target = done.published.unwrap().target;
        drop(attempt);

        assert_eq!(target.file_name().unwrap().to_string_lossy(), name(1));
        assert_eq!(std::fs::read(dir.join(name(0))).unwrap(), b"concurrent");
        assert_eq!(std::fs::read(&target).unwrap(), b"downloaded");
        let stored: String = connection
            .query_row(
                "SELECT target_path FROM downloads WHERE id='new'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(PathBuf::from(stored), target);
        std::fs::remove_dir_all(dir).unwrap();
    }

    struct ReplaceAfterPublish {
        target: PathBuf,
        replaced: AtomicBool,
    }

    impl PublishHooks for ReplaceAfterPublish {
        fn after_publish(&self, target: &Path) -> Result<(), CommandError> {
            if target == self.target {
                std::fs::remove_file(target).unwrap();
                std::fs::write(target, b"external").unwrap();
                self.replaced.store(true, Ordering::SeqCst);
            }
            Ok(())
        }
    }

    #[test]
    fn replacement_after_publish_is_not_deleted_or_marked_completed() {
        let dir = temp_dir("replace");
        let connection = database();
        let session = account_session(&connection).unwrap();
        let active = ActiveDownloads::default();
        start_download(&connection, "new", &dir);
        let placeholder = part_path(&dir, "new", false);
        let (attempt, source) = write_attempt_source(&dir, b"downloaded");
        let hooks = ReplaceAfterPublish {
            target: dir.join(name(0)),
            replaced: AtomicBool::new(false),
        };
        let error = complete(
            &connection,
            &active,
            &session,
            "new",
            &dir,
            prepared(&attempt, source),
            &hooks,
        )
        .unwrap_err();
        drop(attempt);

        assert_eq!(error.code, "write_failed");
        assert!(hooks.replaced.load(Ordering::SeqCst));
        assert_eq!(std::fs::read(dir.join(name(0))).unwrap(), b"external");
        assert_eq!(
            DownloadRepository::status(&connection, "new")
                .unwrap()
                .as_deref(),
            Some("failed")
        );
        let stored: String = connection
            .query_row(
                "SELECT target_path FROM downloads WHERE id='new'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(PathBuf::from(stored), placeholder);
        assert!(hidden_dirs(&dir).is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    struct CommitFailure {
        target: Option<PathBuf>,
        replace_target: bool,
    }

    impl PublishHooks for CommitFailure {
        fn commit(&self, transaction: rusqlite::Transaction<'_>) -> rusqlite::Result<()> {
            if let Some(target) = &self.target
                && self.replace_target
            {
                std::fs::remove_file(target).unwrap();
                std::fs::write(target, b"external-during-commit").unwrap();
            }
            drop(transaction);
            Err(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_FULL),
                Some("database or disk is full".into()),
            ))
        }
    }

    #[test]
    fn commit_failure_keeps_the_published_copy_and_rolls_back_the_record() {
        let dir = temp_dir("commit-failure");
        let connection = database();
        let session = account_session(&connection).unwrap();
        let active = ActiveDownloads::default();
        start_download(&connection, "first", &dir);
        let placeholder = part_path(&dir, "first", false);
        let (attempt, source) = write_attempt_source(&dir, b"complete-bytes");
        let error = complete(
            &connection,
            &active,
            &session,
            "first",
            &dir,
            prepared(&attempt, source),
            &CommitFailure {
                target: None,
                replace_target: false,
            },
        )
        .unwrap_err();
        drop(attempt);

        assert_eq!(error.code, "database_error");
        let orphan = dir.join(name(0));
        assert_eq!(std::fs::read(&orphan).unwrap(), b"complete-bytes");
        assert_eq!(
            DownloadRepository::status(&connection, "first")
                .unwrap()
                .as_deref(),
            Some("failed")
        );
        let stored: String = connection
            .query_row(
                "SELECT target_path FROM downloads WHERE id='first'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(PathBuf::from(stored), placeholder);
        assert_eq!(
            connection
                .query_row(
                    "SELECT COUNT(*) FROM download_options WHERE download_id='first'",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            1
        );

        start_download(&connection, "second", &dir);
        let (attempt, source) = write_attempt_source(&dir, b"retry-bytes");
        let done = complete(
            &connection,
            &active,
            &session,
            "second",
            &dir,
            prepared(&attempt, source),
            &NoHooks,
        )
        .unwrap();
        let retried = done.published.unwrap().target;
        drop(attempt);
        assert_eq!(retried.file_name().unwrap().to_string_lossy(), name(1));
        assert_eq!(std::fs::read(&orphan).unwrap(), b"complete-bytes");
        assert_eq!(std::fs::read(&retried).unwrap(), b"retry-bytes");
        assert_eq!(
            DownloadRepository::status(&connection, "first")
                .unwrap()
                .as_deref(),
            Some("failed")
        );
        assert_eq!(
            DownloadRepository::status(&connection, "second")
                .unwrap()
                .as_deref(),
            Some("completed")
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn commit_failure_after_external_replacement_preserves_the_replacement() {
        let dir = temp_dir("commit-replace");
        let connection = database();
        let session = account_session(&connection).unwrap();
        let active = ActiveDownloads::default();
        start_download(&connection, "new", &dir);
        let target = dir.join(name(0));
        let (attempt, source) = write_attempt_source(&dir, b"downloaded");
        let error = complete(
            &connection,
            &active,
            &session,
            "new",
            &dir,
            prepared(&attempt, source),
            &CommitFailure {
                target: Some(target.clone()),
                replace_target: true,
            },
        )
        .unwrap_err();
        drop(attempt);
        assert_eq!(error.code, "database_error");
        assert_eq!(std::fs::read(&target).unwrap(), b"external-during-commit");
        assert_eq!(
            DownloadRepository::status(&connection, "new")
                .unwrap()
                .as_deref(),
            Some("failed")
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn real_sqlite_full_during_write_does_not_publish_and_allows_retry() {
        let dir = temp_dir("sqlite-full");
        let connection = Connection::open(database_path(&dir)).unwrap();
        migrate(&connection).unwrap();
        connection
            .execute_batch(
                "INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVtest',1);
                 INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','Track');
                 CREATE TABLE filler(data BLOB);
                 CREATE TRIGGER download_full BEFORE UPDATE OF status ON downloads
                 WHEN NEW.status='completed'
                 BEGIN INSERT INTO filler(data) VALUES(zeroblob(1000000)); END;",
            )
            .unwrap();
        let page_count: i64 = connection
            .query_row("PRAGMA page_count", [], |row| row.get(0))
            .unwrap();
        connection
            .execute_batch(&format!("PRAGMA max_page_count={page_count};"))
            .unwrap();
        let session = account_session(&connection).unwrap();
        let active = ActiveDownloads::default();
        start_download(&connection, "first", &dir);
        let (attempt, source) = write_attempt_source(&dir, b"full-bytes");
        let error = complete(
            &connection,
            &active,
            &session,
            "first",
            &dir,
            prepared(&attempt, source),
            &NoHooks,
        )
        .unwrap_err();
        drop(attempt);
        assert_eq!(error.code, "database_error");
        assert!(!dir.join(name(0)).exists());
        assert_eq!(
            DownloadRepository::status(&connection, "first")
                .unwrap()
                .as_deref(),
            Some("failed")
        );
        assert!(hidden_dirs(&dir).is_empty());

        connection
            .execute_batch("DROP TRIGGER download_full; PRAGMA max_page_count=100000;")
            .unwrap();
        start_download(&connection, "retry", &dir);
        let (attempt, source) = write_attempt_source(&dir, b"recovered-bytes");
        let done = complete(
            &connection,
            &active,
            &session,
            "retry",
            &dir,
            prepared(&attempt, source),
            &NoHooks,
        )
        .unwrap();
        let target = done.published.unwrap().target;
        drop(attempt);
        assert_eq!(target.file_name().unwrap().to_string_lossy(), name(0));
        assert_eq!(std::fs::read(&target).unwrap(), b"recovered-bytes");
        assert_eq!(
            DownloadRepository::status(&connection, "first")
                .unwrap()
                .as_deref(),
            Some("failed")
        );
        assert_eq!(
            DownloadRepository::status(&connection, "retry")
                .unwrap()
                .as_deref(),
            Some("completed")
        );
        drop(connection);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn pause_cancel_account_change_and_late_jobs_do_not_publish_or_overwrite() {
        let dir = temp_dir("terminal");
        let connection = database();
        let session = account_session(&connection).unwrap();
        let active = ActiveDownloads::default();

        start_download(&connection, "paused", &dir);
        let (job, sender) = active_job(&active, &session, "paused");
        sender.send_replace(DownloadControl::Pause);
        let (attempt, source) = write_attempt_source(&dir, b"paused-bytes");
        let done = finish_download_attempt(
            &connection,
            &StorageState::default(),
            &database_path(&dir),
            &job,
            &session,
            "paused",
            &dir,
            TITLE,
            BVID,
            CID,
            Ok(Some(prepared(&attempt, source))),
            &NoHooks,
        )
        .unwrap();
        drop(attempt);
        assert_eq!(done.outcome, DownloadOutcome::Paused);
        assert_eq!(
            DownloadRepository::status(&connection, "paused")
                .unwrap()
                .as_deref(),
            Some("paused")
        );
        assert_eq!(
            connection
                .query_row(
                    "SELECT COUNT(*) FROM download_options WHERE download_id='paused'",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            1
        );
        assert!(!dir.join(name(0)).exists());
        assert!(active.inner.lock().unwrap().is_empty());

        start_download(&connection, "cancelled", &dir);
        let orphan = part_path(&dir, "cancelled", false);
        std::fs::write(&orphan, b"old-part").unwrap();
        let (job, sender) = active_job(&active, &session, "cancelled");
        sender.send_replace(DownloadControl::Cancel);
        let (attempt, source) = write_attempt_source(&dir, b"cancelled-bytes");
        let done = finish_download_attempt(
            &connection,
            &StorageState::default(),
            &database_path(&dir),
            &job,
            &session,
            "cancelled",
            &dir,
            TITLE,
            BVID,
            CID,
            Ok(Some(prepared(&attempt, source))),
            &NoHooks,
        )
        .unwrap();
        drop(attempt);
        assert_eq!(done.outcome, DownloadOutcome::Cancelled);
        assert!(
            DownloadRepository::status(&connection, "cancelled")
                .unwrap()
                .is_none()
        );
        assert_eq!(std::fs::read(&orphan).unwrap(), b"old-part");
        assert!(!dir.join(name(0)).exists());
        assert!(active.inner.lock().unwrap().is_empty());

        start_download(&connection, "switched", &dir);
        let (job, _sender) = active_job(&active, &session, "switched");
        connection
            .execute("UPDATE account_session SET token='different-session'", [])
            .unwrap();
        let (attempt, source) = write_attempt_source(&dir, b"switched-bytes");
        let error = finish_download_attempt(
            &connection,
            &StorageState::default(),
            &database_path(&dir),
            &job,
            &session,
            "switched",
            &dir,
            TITLE,
            BVID,
            CID,
            Ok(Some(prepared(&attempt, source))),
            &NoHooks,
        )
        .unwrap_err();
        drop(attempt);
        assert_eq!(error.message, "ACCOUNT_SESSION_EXPIRED");
        assert_eq!(
            DownloadRepository::status(&connection, "switched")
                .unwrap()
                .as_deref(),
            Some("downloading")
        );
        assert!(!dir.join(name(0)).exists());
        assert!(active.inner.lock().unwrap().is_empty());
        connection
            .execute("UPDATE account_session SET token=?1", [session.as_str()])
            .unwrap();

        start_download(&connection, "late", &dir);
        let (late_job, _late_sender) = active_job(&active, &session, "late");
        let (replacement, _replacement_sender) = active_job(&active, &session, "late");
        let (attempt, source) = write_attempt_source(&dir, b"late-bytes");
        let error = finish_download_attempt(
            &connection,
            &StorageState::default(),
            &database_path(&dir),
            &late_job,
            &session,
            "late",
            &dir,
            TITLE,
            BVID,
            CID,
            Ok(Some(prepared(&attempt, source))),
            &NoHooks,
        )
        .unwrap_err();
        drop(attempt);
        assert_eq!(error.code, "invalid_input");
        assert_eq!(
            DownloadRepository::status(&connection, "late")
                .unwrap()
                .as_deref(),
            Some("downloading")
        );
        assert!(!dir.join(name(0)).exists());
        {
            let entry = active.inner.lock().unwrap();
            assert_eq!(
                entry.get(&replacement.key).unwrap().token,
                replacement.token
            );
        }
        drop(replacement);
        assert!(hidden_dirs(&dir).is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn control_download_signals_the_active_job_and_reports_the_paused_state() {
        use super::super::{Database, control_download};
        use std::sync::{Arc, Mutex};

        let dir = temp_dir("control");
        let connection = database();
        let session = account_session(&connection).unwrap();
        start_download(&connection, "job", &dir);
        let database = Arc::new(Database(Mutex::new(connection), dir.clone()));
        let active = Arc::new(ActiveDownloads::default());
        let (mut job, _sender) = active_job(&active, &session, "job");
        let paused = async {
            job.signal
                .wait_for(|state| *state != DownloadControl::Run)
                .await
                .unwrap();
            let connection = database.0.lock().unwrap();
            let result = finish_download_attempt(
                &connection,
                &StorageState::default(),
                &database_path(&dir),
                &job,
                &session,
                "job",
                &dir,
                TITLE,
                BVID,
                CID,
                Ok(None),
                &NoHooks,
            );
            drop(connection);
            drop(job);
            result
        };
        let (controlled, done) = tokio::join!(
            control_download(
                &database,
                &active,
                "job".into(),
                session.clone(),
                DownloadControl::Pause,
            ),
            paused
        );
        assert!(controlled.unwrap());
        let done = done.unwrap();
        assert_eq!(done.outcome, DownloadOutcome::Paused);
        let connection = database.0.lock().unwrap();
        assert_eq!(
            DownloadRepository::status(&connection, "job")
                .unwrap()
                .as_deref(),
            Some("paused")
        );
        drop(connection);
        assert!(hidden_dirs(&dir).is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn attempt_cleanup_removes_only_its_own_files_without_recursing() {
        let dir = temp_dir("cleanup");
        let user_file = dir.join("user.part");
        std::fs::write(&user_file, b"user").unwrap();
        let attempt = AttemptDir::create(&dir).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::symlink_metadata(&attempt.path)
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o700);
        }
        let private_dir = attempt.path.clone();
        let source = attempt.create_source().unwrap();
        let source_path = source.path().to_path_buf();
        drop(source);
        let converted = attempt.create_converted().unwrap();
        let converted_path = converted.path().to_path_buf();
        drop(converted);
        drop(attempt);
        assert!(!private_dir.exists());
        assert!(!source_path.exists());
        assert!(!converted_path.exists());
        assert_eq!(std::fs::read(&user_file).unwrap(), b"user");

        let attempt = AttemptDir::create(&dir).unwrap();
        let private_dir = attempt.path.clone();
        let source = attempt.create_source().unwrap();
        let source_path = source.path().to_path_buf();
        drop(source);
        let unknown = private_dir.join("user-note.txt");
        std::fs::write(&unknown, b"keep").unwrap();
        drop(attempt);
        assert!(!source_path.exists());
        assert_eq!(std::fs::read(&unknown).unwrap(), b"keep");
        assert!(private_dir.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn attempt_cleanup_never_removes_preempted_staging_files() {
        let dir = temp_dir("preempted");
        let attempt = AttemptDir::create(&dir).unwrap();
        let private_dir = attempt.path.clone();
        let source = attempt.source_path();
        let converted = attempt.converted_path();
        let tagged = attempt.tagged_path();
        for path in [&source, &converted, &tagged] {
            std::fs::write(path, b"preempted").unwrap();
        }
        assert!(attempt.create_source().is_err());
        assert!(attempt.create_converted().is_err());
        assert!(attempt.create_tagged().is_err());
        drop(attempt);
        for path in [&source, &converted, &tagged] {
            assert_eq!(std::fs::read(path).unwrap(), b"preempted");
        }
        assert!(private_dir.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn attempt_cleanup_skips_a_replaced_staging_file() {
        let dir = temp_dir("replaced-file");
        let attempt = AttemptDir::create(&dir).unwrap();
        let private_dir = attempt.path.clone();
        let file = attempt.create_source().unwrap();
        let source = file.path().to_path_buf();
        drop(file);
        std::fs::remove_file(&source).unwrap();
        std::fs::write(&source, b"replacement").unwrap();
        drop(attempt);
        assert_eq!(std::fs::read(&source).unwrap(), b"replacement");
        assert!(private_dir.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn registered_handle_rejects_a_replaced_source_path() {
        let dir = temp_dir("registered-source");
        let (attempt, source) = write_attempt_source(&dir, b"ours");
        std::fs::remove_file(&source).unwrap();
        std::fs::write(&source, b"replacement").unwrap();
        assert!(PreparedSource::open(&StorageState::default(), &attempt, &source).is_err());
        assert_eq!(std::fs::read(&source).unwrap(), b"replacement");
        drop(attempt);
        assert_eq!(std::fs::read(&source).unwrap(), b"replacement");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn attempt_cleanup_skips_a_replaced_staging_directory() {
        let dir = temp_dir("replaced");
        let attempt = AttemptDir::create(&dir).unwrap();
        let original = attempt.path.clone();
        let mut source = attempt.create_source().unwrap();
        let source_path = source.path().to_path_buf();
        source.file_mut().write_all(b"ours").unwrap();
        drop(source);
        let moved = dir.join("moved-attempt");
        std::fs::rename(&original, &moved).unwrap();
        std::fs::create_dir(&original).unwrap();
        std::fs::write(original.join("source.part"), b"replacement").unwrap();
        drop(attempt);
        assert_eq!(
            std::fs::read(original.join("source.part")).unwrap(),
            b"replacement"
        );
        assert_eq!(std::fs::read(moved.join("source.part")).unwrap(), b"ours");
        assert_eq!(source_path.file_name().unwrap(), "source.part");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn tagged_staging_file_is_owned_and_removed() {
        let dir = temp_dir("tagged-owned");
        let attempt = AttemptDir::create(&dir).unwrap();
        let mut source = attempt.create_source().unwrap();
        source.file_mut().write_all(b"audio").unwrap();
        let mut tagged = attempt.create_tagged().unwrap();
        tagged.file_mut().write_all(b"tagged").unwrap();
        let source_path = source.path().to_path_buf();
        let tagged_path = tagged.path().to_path_buf();
        drop(source);
        drop(tagged);
        drop(attempt);
        assert!(!source_path.exists());
        assert!(!tagged_path.exists());
        assert!(hidden_dirs(&dir).is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
