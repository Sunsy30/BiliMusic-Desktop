//! Storage inspection, write budgets and shared cache cleanup checks.

mod cleanup;
#[cfg(any(not(feature = "external-desktop-plugins"), test))]
pub(crate) use cleanup::clear_hot_search_files;
pub(crate) use cleanup::{
    cache_directory_exists, cache_entry_metadata, cache_file_exists, clear_hot_search_cache,
};

use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const MIB: u64 = 1024 * 1024;
const GIB: u64 = 1024 * MIB;
pub const VOLUME_CACHE_TTL: Duration = Duration::from_secs(5);

/// Why a storage operation failed, kept distinct from plugin logical quotas.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "snake_case")]
pub enum StorageErrorKind {
    DiskFull,
    QuotaExceeded,
    PermissionDenied,
    PathUnavailable,
    Other,
}

/// Classify an operating system error without turning unrelated failures into
/// "disk full". Checks the portable `io::ErrorKind` first, then platform codes.
pub fn classify_io_error(error: &io::Error) -> StorageErrorKind {
    use io::ErrorKind;
    match error.kind() {
        ErrorKind::StorageFull => return StorageErrorKind::DiskFull,
        ErrorKind::PermissionDenied => return StorageErrorKind::PermissionDenied,
        ErrorKind::NotFound => return StorageErrorKind::PathUnavailable,
        _ => {}
    }
    if let Some(code) = error.raw_os_error() {
        #[cfg(windows)]
        {
            match code {
                39 | 112 => return StorageErrorKind::DiskFull,
                1295 => return StorageErrorKind::QuotaExceeded,
                5 | 19 => return StorageErrorKind::PermissionDenied,
                2 | 3 | 21 | 123 | 161 | 267 => return StorageErrorKind::PathUnavailable,
                _ => {}
            }
        }
        #[cfg(unix)]
        {
            if code == libc::ENOSPC {
                return StorageErrorKind::DiskFull;
            }
            if code == libc::EDQUOT {
                return StorageErrorKind::QuotaExceeded;
            }
            if matches!(code, libc::EACCES | libc::EPERM | libc::EROFS) {
                return StorageErrorKind::PermissionDenied;
            }
            if matches!(
                code,
                libc::ENOENT | libc::ENOTDIR | libc::ENAMETOOLONG | libc::ELOOP
            ) {
                return StorageErrorKind::PathUnavailable;
            }
        }
    }
    StorageErrorKind::Other
}

/// Build an I/O error that keeps the same classification when it crosses a
/// writer boundary (for example a storage budget denial or a SQLite failure).
pub fn io_error_for(kind: StorageErrorKind) -> io::Error {
    match kind {
        StorageErrorKind::DiskFull => io::Error::new(io::ErrorKind::StorageFull, "disk full"),
        StorageErrorKind::PermissionDenied => {
            io::Error::new(io::ErrorKind::PermissionDenied, "permission denied")
        }
        StorageErrorKind::PathUnavailable => {
            io::Error::new(io::ErrorKind::NotFound, "path unavailable")
        }
        StorageErrorKind::QuotaExceeded => {
            #[cfg(unix)]
            {
                io::Error::from_raw_os_error(libc::EDQUOT)
            }
            #[cfg(windows)]
            {
                io::Error::from_raw_os_error(1295)
            }
            #[cfg(not(any(unix, windows)))]
            {
                io::Error::other("quota exceeded")
            }
        }
        StorageErrorKind::Other => io::Error::other("storage error"),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "snake_case")]
pub enum StorageLevel {
    Ok,
    Warning,
    Danger,
}

/// Thresholds are expressed in bytes and volume percentage, taking the larger
/// value and capping huge volumes. The values follow the issue #162 proposal.
#[derive(Clone, Copy, Debug)]
pub struct StorageThresholds {
    pub warning_min_bytes: u64,
    pub warning_percent: u64,
    pub warning_max_bytes: u64,
    pub danger_min_bytes: u64,
    pub danger_percent: u64,
    pub danger_max_bytes: u64,
}

impl Default for StorageThresholds {
    fn default() -> Self {
        Self {
            warning_min_bytes: GIB,
            warning_percent: 5,
            warning_max_bytes: 8 * GIB,
            danger_min_bytes: 256 * MIB,
            danger_percent: 2,
            danger_max_bytes: 2 * GIB,
        }
    }
}

impl StorageThresholds {
    pub fn warning_bytes(&self, total_bytes: u64) -> u64 {
        let percent =
            u64::try_from(u128::from(total_bytes) * u128::from(self.warning_percent) / 100)
                .unwrap_or(u64::MAX);
        percent
            .max(self.warning_min_bytes)
            .min(self.warning_max_bytes)
    }

    pub fn danger_bytes(&self, total_bytes: u64) -> u64 {
        let percent =
            u64::try_from(u128::from(total_bytes) * u128::from(self.danger_percent) / 100)
                .unwrap_or(u64::MAX);
        percent
            .max(self.danger_min_bytes)
            .min(self.danger_max_bytes)
    }

    pub fn level(&self, total_bytes: u64, available_bytes: u64) -> StorageLevel {
        if available_bytes <= self.danger_bytes(total_bytes) {
            StorageLevel::Danger
        } else if available_bytes <= self.warning_bytes(total_bytes) {
            StorageLevel::Warning
        } else {
            StorageLevel::Ok
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VolumeSpace {
    pub total_bytes: u64,
    pub available_bytes: u64,
    pub volume_id: String,
}

#[cfg(all(unix, test))]
pub(crate) fn test_peak_rss_bytes() -> u64 {
    // SAFETY: rusage is a zero-initializable C output struct, live for the synchronous call.
    let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
    if unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut usage) } == 0 {
        #[cfg(target_os = "macos")]
        {
            return usage.ru_maxrss.max(0) as u64;
        }
        #[cfg(not(target_os = "macos"))]
        {
            return usage.ru_maxrss.max(0) as u64 * 1024;
        }
    }
    0
}

#[cfg(windows)]
pub(crate) fn windows_file_identity(file: &std::fs::File) -> std::io::Result<(u32, u64)> {
    let info = windows_file_info(file)?;
    let file_index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    Ok((info.dwVolumeSerialNumber, file_index))
}

#[cfg(windows)]
fn windows_file_info(
    file: &std::fs::File,
) -> std::io::Result<windows::Win32::Storage::FileSystem::BY_HANDLE_FILE_INFORMATION> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };

    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the caller's file handle stays open for the call and `info` is writable.
    let result = unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) };
    if let Err(error) = result {
        let code = error.code().0 as u32;
        let raw = if code & 0xffff_0000 == 0x8007_0000 {
            (code & 0xffff) as i32
        } else {
            code as i32
        };
        return Err(std::io::Error::from_raw_os_error(raw));
    }
    Ok(info)
}

#[cfg(windows)]
fn volume_identity(path: &Path) -> Result<String, StorageErrorKind> {
    use std::path::{Component, Prefix};
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return Err(StorageErrorKind::PathUnavailable);
    };
    match prefix.kind() {
        Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => {
            Ok(format!("{}:", (letter as char).to_ascii_uppercase()))
        }
        Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share) => Ok(format!(
            "\\\\{}\\{}",
            server.to_string_lossy(),
            share.to_string_lossy()
        )),
        _ => Err(StorageErrorKind::PathUnavailable),
    }
}

#[cfg(unix)]
fn volume_identity(path: &Path) -> Result<String, StorageErrorKind> {
    use std::os::unix::fs::MetadataExt;
    let metadata = fs::metadata(path).map_err(|error| classify_io_error(&error))?;
    Ok(format!("unix:{:x}", metadata.dev()))
}

#[cfg(not(any(windows, unix)))]
fn volume_identity(_path: &Path) -> Result<String, StorageErrorKind> {
    Err(StorageErrorKind::Other)
}

#[cfg(windows)]
fn query_volume(path: &Path) -> Result<VolumeSpace, StorageErrorKind> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    use windows::core::PCWSTR;

    let volume_id = volume_identity(path)?;
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);
    let mut available = 0u64;
    let mut total = 0u64;
    // SAFETY: `wide` is NUL-terminated and the out pointers are valid for the call.
    let result = unsafe {
        GetDiskFreeSpaceExW(
            PCWSTR(wide.as_ptr()),
            Some(&mut available),
            Some(&mut total),
            None,
        )
    };
    if let Err(error) = result {
        let code = error.code().0 as u32;
        let raw = if code & 0xffff_0000 == 0x8007_0000 {
            (code & 0xffff) as i32
        } else {
            code as i32
        };
        return Err(classify_io_error(&io::Error::from_raw_os_error(raw)));
    }
    Ok(VolumeSpace {
        total_bytes: total,
        available_bytes: available,
        volume_id,
    })
}

#[cfg(unix)]
fn query_volume(path: &Path) -> Result<VolumeSpace, StorageErrorKind> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let volume_id = volume_identity(path)?;
    let encoded =
        CString::new(path.as_os_str().as_bytes()).map_err(|_| StorageErrorKind::PathUnavailable)?;
    let mut stats = std::mem::MaybeUninit::<libc::statvfs>::zeroed();
    // SAFETY: `encoded` is a valid path pointer and `stats` is writable.
    let result = unsafe { libc::statvfs(encoded.as_ptr(), stats.as_mut_ptr()) };
    if result != 0 {
        return Err(classify_io_error(&io::Error::last_os_error()));
    }
    // SAFETY: `statvfs` returned 0 and initialized `stats`.
    let stats = unsafe { stats.assume_init() };
    // statvfs block sizes and counts can be 32 or 64 bits depending on the ABI.
    fn bytes(blocks: impl Into<u64>, size: impl Into<u64>) -> u64 {
        blocks.into().saturating_mul(size.into())
    }
    let fragment = if stats.f_frsize > 0 {
        stats.f_frsize
    } else {
        stats.f_bsize
    };
    Ok(VolumeSpace {
        total_bytes: bytes(stats.f_blocks, fragment),
        available_bytes: bytes(stats.f_bavail, fragment),
        volume_id,
    })
}

#[cfg(not(any(windows, unix)))]
fn query_volume(_path: &Path) -> Result<VolumeSpace, StorageErrorKind> {
    Err(StorageErrorKind::Other)
}

fn nearest_existing_directory(path: &Path) -> Option<&Path> {
    path.ancestors().find(|candidate| {
        !candidate.as_os_str().is_empty()
            && fs::metadata(candidate).is_ok_and(|metadata| metadata.is_dir())
    })
}

struct TtlCache<V> {
    ttl: Duration,
    entries: Mutex<HashMap<String, (Instant, V)>>,
}

impl<V: Clone> TtlCache<V> {
    fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            entries: Mutex::new(HashMap::new()),
        }
    }

    fn get_or_try_compute<E>(
        &self,
        key: &str,
        now: Instant,
        compute: impl FnOnce() -> Result<V, E>,
    ) -> Result<V, E> {
        {
            let entries = self
                .entries
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if let Some((at, value)) = entries.get(key)
                && now.saturating_duration_since(*at) < self.ttl
            {
                return Ok(value.clone());
            }
        }
        let value = compute()?;
        {
            let mut entries = self
                .entries
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            entries.retain(|_, (at, _)| now.saturating_duration_since(*at) < self.ttl);
            entries.insert(key.to_owned(), (now, value.clone()));
        }
        Ok(value)
    }

    fn invalidate_key(&self, key: &str) {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        entries.remove(key);
    }

    fn insert(&self, key: String, now: Instant, value: V) {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        entries.retain(|_, (at, _)| now.saturating_duration_since(*at) < self.ttl);
        entries.insert(key, (now, value));
    }

    #[cfg(test)]
    fn invalidate(&self) {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        entries.clear();
    }
}

/// Probes are cached per volume, not per path, so consumers sharing a disk do
/// not each issue a platform call on every refresh.
#[derive(Clone)]
pub struct VolumeSpaceCache {
    inner: Arc<TtlCache<VolumeSpace>>,
}

impl VolumeSpaceCache {
    pub fn new(ttl: Duration) -> Self {
        Self {
            inner: Arc::new(TtlCache::new(ttl)),
        }
    }

    #[cfg(test)]
    fn probe(&self, path: &Path) -> Result<VolumeSpace, StorageErrorKind> {
        self.probe_tracked(path, |_| 0, |_, _, _| {})
    }

    /// Like `probe`, but brackets a fresh platform query with the caller's
    /// consumption accounting so a stale probe cannot drop concurrent writes.
    pub(crate) fn probe_tracked<B, F>(
        &self,
        path: &Path,
        begin: B,
        finish: F,
    ) -> Result<VolumeSpace, StorageErrorKind>
    where
        B: Fn(&str) -> u64,
        F: Fn(&str, u64, &VolumeSpace),
    {
        let directory =
            nearest_existing_directory(path).ok_or(StorageErrorKind::PathUnavailable)?;
        let key = volume_identity(directory)?;
        self.inner.get_or_try_compute(&key, Instant::now(), || {
            let started = begin(&key);
            let space = query_volume(directory)?;
            finish(&key, started, &space);
            Ok(space)
        })
    }

    /// Drops a cached probe after the filesystem reported a write failure so
    /// the next check observes the current free space.
    pub fn invalidate(&self, path: &Path) {
        let Some(directory) = nearest_existing_directory(path) else {
            return;
        };
        if let Ok(key) = volume_identity(directory) {
            self.inner.invalidate_key(&key);
        }
    }

    /// Fresh platform query with the same consumption bracketing as
    /// `probe_tracked`.
    pub(crate) fn probe_fresh_tracked<B, F>(
        &self,
        path: &Path,
        begin: B,
        finish: F,
    ) -> Result<VolumeSpace, StorageErrorKind>
    where
        B: Fn(&str) -> u64,
        F: Fn(&str, u64, &VolumeSpace),
    {
        let directory =
            nearest_existing_directory(path).ok_or(StorageErrorKind::PathUnavailable)?;
        let key = volume_identity(directory)?;
        let started = begin(&key);
        let space = query_volume(directory)?;
        finish(&key, started, &space);
        self.inner.insert(key, Instant::now(), space.clone());
        Ok(space)
    }
}

/// Sum of regular files below `path`, without following symlinks. Missing
/// paths count as zero so optional consumer directories need not exist.
pub fn path_bytes(path: &Path) -> Result<u64, StorageErrorKind> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(classify_io_error(&error)),
    };
    if cleanup::is_redirect(&metadata) {
        return Ok(0);
    }
    if metadata.is_file() {
        return Ok(metadata.len());
    }
    if !metadata.is_dir() {
        return Ok(0);
    }
    let mut total = 0u64;
    let mut pending = vec![path.to_path_buf()];
    while let Some(directory) = pending.pop() {
        let entries = match fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(classify_io_error(&error)),
        };
        for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(classify_io_error(&error)),
            };
            let child = entry.path();
            let metadata = match fs::symlink_metadata(&child) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(classify_io_error(&error)),
            };
            if cleanup::is_redirect(&metadata) {
                continue;
            }
            if metadata.is_dir() {
                pending.push(child);
            } else if metadata.is_file() {
                total = total.saturating_add(metadata.len());
            }
        }
    }
    Ok(total)
}

/// SQLite keeps WAL and shared-memory sidecars next to the database file.
pub fn sqlite_with_siblings(path: &Path) -> Vec<PathBuf> {
    let mut paths = vec![path.to_path_buf()];
    for suffix in ["-wal", "-shm"] {
        let mut name = path.as_os_str().to_os_string();
        name.push(suffix);
        paths.push(PathBuf::from(name));
    }
    paths
}

/// The bounded plugin artwork cache lives in a SQLite file directly under the
/// application cache directory. The writer and the storage overview share it.
pub const ARTWORK_CACHE_LIMIT_BYTES: u64 = 64 * MIB;

pub fn plugin_artwork_cache_path(cache_dir: &Path) -> PathBuf {
    cache_dir.join("plugin-artwork-v1.sqlite")
}

/// All per-account databases in the application data directory, including
/// their WAL/SHM sidecars. The guest database is always included.
pub fn database_files(data_dir: &Path) -> Vec<PathBuf> {
    let mut databases: Vec<PathBuf> = vec![data_dir.join("resonance.sqlite3")];
    if let Ok(entries) = fs::read_dir(data_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if name.starts_with("profile-") && name.ends_with(".sqlite3") {
                databases.push(entry.path());
            }
        }
    }
    databases.sort();
    let mut paths = Vec::new();
    for database in databases {
        paths.extend(sqlite_with_siblings(&database));
    }
    paths
}

#[derive(Clone, Debug)]
pub struct ConsumerSpec {
    pub id: &'static str,
    pub paths: Vec<PathBuf>,
    pub limit_bytes: Option<u64>,
    pub reclaimable: bool,
}

/// How a local data domain participates in library sync.
#[cfg_attr(not(test), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DataSyncScope {
    /// Follows the user's per-domain sync setting (for example `config.history`).
    OptionalSync,
    /// Syncs through the matching library or progress domain.
    Synced,
    /// Never leaves this device or profile.
    LocalOnly,
}

/// Read-only ownership metadata for one local data domain. `storage_consumer_id`
/// reuses the consumer IDs reported by the storage overview (#199).
#[cfg_attr(not(test), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataOwnershipRecord {
    pub id: &'static str,
    pub storage_consumer_id: &'static str,
    pub writer: &'static str,
    pub retention: &'static str,
    pub sync_scope: DataSyncScope,
    pub release_condition: &'static str,
}

/// Single source of truth for where local data lives, who writes it, how long
/// it is retained, whether it syncs, and what may release it.
#[cfg_attr(not(test), allow(dead_code))]
pub const LOCAL_DATA_OWNERSHIP: &[DataOwnershipRecord] = &[
    DataOwnershipRecord {
        id: "play_history",
        storage_consumer_id: "main_database",
        writer: "LibraryRepository::record_play / sync::history_delete",
        retention: "最多保留最近 200 首不同歌曲、共 1000 行（trim_recent）",
        sync_scope: DataSyncScope::OptionalSync,
        release_condition: "主动删除时记录 cutoff/tombstone 并传播；自然淘汰仅在本机回收，不产生同步删除",
    },
    DataOwnershipRecord {
        id: "personalization",
        storage_consumer_id: "main_database",
        writer: "library / lyrics / chapters repositories",
        retention: "只要仍被收藏、歌单、历史、下载或本地音频引用就保留",
        sync_scope: DataSyncScope::Synced,
        release_condition: "失去最后一处有效引用后由 collect_unreferenced 回收",
    },
    DataOwnershipRecord {
        id: "downloads",
        storage_consumer_id: "downloads",
        writer: "DownloadRepository",
        retention: "用户拥有的下载记录与目标文件，不自动淘汰",
        sync_scope: DataSyncScope::LocalOnly,
        release_condition: "仅在用户主动移除下载时释放；清理缓存或历史淘汰不会删除用户文件",
    },
    DataOwnershipRecord {
        id: "playback_cache",
        storage_consumer_id: "playback_cache",
        writer: "PlaybackCache::write",
        retention: "LRU 大小有界，可回收（reclaimable）",
        sync_scope: DataSyncScope::LocalOnly,
        release_condition: "按 LRU 淘汰或用户清理播放缓存释放，与历史删除和下载解耦",
    },
    DataOwnershipRecord {
        id: "covers",
        storage_consumer_id: "plugin_artwork",
        writer: "plugin artwork cache / source_titles（source_title_cache 位于 main_database）",
        retention: "插件封面按字节与 TTL 有界缓存，来源标题按需缓存（reclaimable）",
        sync_scope: DataSyncScope::LocalOnly,
        release_condition: "LRU/过期回收或清理缓存释放，不修改用户覆盖信息",
    },
    DataOwnershipRecord {
        id: "plugin_blobs",
        storage_consumer_id: "plugin_blobs",
        writer: "plugin Blob store",
        retention: "按插件配额管理，仅缓存可回收",
        sync_scope: DataSyncScope::LocalOnly,
        release_condition: "卸载插件、显式删除或配额内缓存淘汰时释放",
    },
    DataOwnershipRecord {
        id: "settings",
        storage_consumer_id: "main_database",
        writer: "settings / sync_info / 窗口本地偏好",
        retention: "按设备或资料持久保存",
        sync_scope: DataSyncScope::LocalOnly,
        release_condition: "用户重置设置或移除资料时释放",
    },
];

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct StorageVolume {
    pub id: String,
    pub total_bytes: Option<u64>,
    pub available_bytes: Option<u64>,
    pub state: StorageLevel,
    pub error_kind: Option<StorageErrorKind>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct StorageConsumer {
    pub id: String,
    pub bytes: u64,
    pub limit_bytes: Option<u64>,
    pub reclaimable: bool,
    pub volume_ids: Vec<String>,
    pub error_kind: Option<StorageErrorKind>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct StorageOverview {
    pub volumes: Vec<StorageVolume>,
    pub consumers: Vec<StorageConsumer>,
    pub total_bytes: u64,
}

/// How urgently a writer needs volume space. Disposable work (prefetch and
/// rebuildable caches) stops at the warning threshold; user data and plugin
/// persistent data may use the warning band but never the danger reserve.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WriteClass {
    Cache,
    UserData,
}

impl WriteClass {
    fn disposable(self) -> bool {
        matches!(self, Self::Cache)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReserveError {
    /// Disposable work was skipped because the volume is below its warning
    /// threshold or the requested bytes do not fit.
    Skipped {
        required: u64,
        available: Option<u64>,
        volume_id: Option<String>,
    },
    /// User data or persistent plugin data cannot be written safely.
    InsufficientSpace {
        required: u64,
        available: Option<u64>,
        volume_id: Option<String>,
    },
    PermissionDenied,
    QuotaExceeded,
    PathUnavailable,
}

impl ReserveError {
    pub fn kind(&self) -> StorageErrorKind {
        match self {
            Self::Skipped { .. } | Self::InsufficientSpace { .. } => StorageErrorKind::DiskFull,
            Self::PermissionDenied => StorageErrorKind::PermissionDenied,
            Self::QuotaExceeded => StorageErrorKind::QuotaExceeded,
            Self::PathUnavailable => StorageErrorKind::PathUnavailable,
        }
    }
}

/// A cache that can give back rebuildable bytes for one volume. Implementors
/// must only remove content that is rebuildable and has no active reader or
/// lease; they must never touch user files or persistent plugin data.
pub trait StorageReclaimer: Send + Sync {
    fn storage_path(&self) -> Option<PathBuf>;
    fn reclaim(&self, needed: u64) -> u64;
}

#[derive(Clone, Copy)]
struct VolumeSnapshot {
    total_bytes: u64,
    available_bytes: u64,
}

struct SpaceCheck {
    allowed: bool,
    available: u64,
    reserved: u64,
    consumed: u64,
    raw_available: u64,
    total: u64,
}

struct VolumeLedger {
    next_id: u64,
    entries: HashMap<u64, u64>,
    consumed_total: u64,
    consumed_since_probe: u64,
    snapshot: Option<VolumeSnapshot>,
}

impl Default for VolumeLedger {
    fn default() -> Self {
        Self {
            next_id: 1,
            entries: HashMap::new(),
            consumed_total: 0,
            consumed_since_probe: 0,
            snapshot: None,
        }
    }
}

struct BudgetState {
    volumes: HashMap<String, VolumeLedger>,
}

struct BudgetInner {
    state: Mutex<BudgetState>,
    reclaimers: Mutex<Vec<std::sync::Weak<dyn StorageReclaimer>>>,
}

impl Default for BudgetInner {
    fn default() -> Self {
        Self {
            state: Mutex::new(BudgetState {
                volumes: HashMap::new(),
            }),
            reclaimers: Mutex::new(Vec::new()),
        }
    }
}

impl BudgetInner {
    fn lock(&self) -> std::sync::MutexGuard<'_, BudgetState> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn begin_probe(&self, volume_id: &str) -> u64 {
        self.lock()
            .volumes
            .get(volume_id)
            .map_or(0, |ledger| ledger.consumed_total)
    }

    fn consumed_totals(&self) -> HashMap<String, u64> {
        self.lock()
            .volumes
            .iter()
            .map(|(id, ledger)| (id.clone(), ledger.consumed_total))
            .collect()
    }

    fn finish_probe(&self, volume_id: &str, started_total: u64, space: &VolumeSpace) {
        let mut state = self.lock();
        let ledger = state.volumes.entry(volume_id.to_owned()).or_default();
        // Bytes consumed after this probe started may not be reflected in the
        // probed free space, so keep them deducted even when a stale probe
        // completes after newer consumption.
        ledger.consumed_since_probe = ledger.consumed_total.saturating_sub(started_total);
        ledger.snapshot = Some(VolumeSnapshot {
            total_bytes: space.total_bytes,
            available_bytes: space.available_bytes,
        });
    }
}

/// RAII reservation for bytes that are about to be written on one volume.
/// Dropping it (including on cancellation, account change, rollback or error)
/// releases every unconsumed byte. `consume` transfers bytes from the pending
/// reservation into the volume's consumed ledger so a cached probe keeps
/// deducting what was already written.
pub struct VolumeReservation {
    inner: Arc<BudgetInner>,
    volume_id: String,
    id: u64,
    bytes: u64,
}

impl VolumeReservation {
    pub fn consume(&mut self, written: u64) {
        let written = written.min(self.bytes);
        if written == 0 {
            return;
        }
        self.bytes -= written;
        let mut state = self.inner.lock();
        if let Some(ledger) = state.volumes.get_mut(&self.volume_id) {
            if let Some(entry) = ledger.entries.get_mut(&self.id) {
                *entry = entry.saturating_sub(written);
            }
            ledger.consumed_total = ledger.consumed_total.saturating_add(written);
            ledger.consumed_since_probe = ledger.consumed_since_probe.saturating_add(written);
        }
    }
}

impl Drop for VolumeReservation {
    fn drop(&mut self) {
        let mut state = self.inner.lock();
        let remove_volume = if let Some(ledger) = state.volumes.get_mut(&self.volume_id) {
            ledger.entries.remove(&self.id);
            ledger.entries.is_empty() && ledger.consumed_total == 0
        } else {
            false
        };
        if remove_volume {
            state.volumes.remove(&self.volume_id);
        }
    }
}

pub(crate) type ProbeFn = dyn Fn(&Path) -> Result<VolumeSpace, StorageErrorKind> + Send + Sync;

#[derive(Clone)]
pub struct StorageState {
    pub cache: VolumeSpaceCache,
    pub thresholds: StorageThresholds,
    inner: Arc<BudgetInner>,
    probe_override: Option<Arc<ProbeFn>>,
}

impl std::fmt::Debug for StorageState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StorageState")
            .field("thresholds", &self.thresholds)
            .finish_non_exhaustive()
    }
}

impl Default for StorageState {
    fn default() -> Self {
        Self::new(
            VolumeSpaceCache::new(VOLUME_CACHE_TTL),
            StorageThresholds::default(),
        )
    }
}

impl StorageState {
    pub fn new(cache: VolumeSpaceCache, thresholds: StorageThresholds) -> Self {
        Self {
            cache,
            thresholds,
            inner: Arc::new(BudgetInner::default()),
            probe_override: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_probe(
        cache: VolumeSpaceCache,
        thresholds: StorageThresholds,
        probe: Arc<ProbeFn>,
    ) -> Self {
        Self {
            cache,
            thresholds,
            inner: Arc::new(BudgetInner::default()),
            probe_override: Some(probe),
        }
    }

    fn probe_override_tracked(
        &self,
        probe: &ProbeFn,
        path: &Path,
    ) -> Result<VolumeSpace, StorageErrorKind> {
        let started = self.inner.consumed_totals();
        let space = probe(path)?;
        let start = started.get(&space.volume_id).copied().unwrap_or(0);
        self.inner.finish_probe(&space.volume_id, start, &space);
        Ok(space)
    }

    fn probe_path(&self, path: &Path) -> Result<VolumeSpace, StorageErrorKind> {
        if let Some(probe) = &self.probe_override {
            self.probe_override_tracked(probe.as_ref(), path)
        } else {
            self.cache.probe_tracked(
                path,
                |volume| self.inner.begin_probe(volume),
                |volume, started, space| self.inner.finish_probe(volume, started, space),
            )
        }
    }

    fn probe_fresh_path(&self, path: &Path) -> Result<VolumeSpace, StorageErrorKind> {
        if let Some(probe) = &self.probe_override {
            self.probe_override_tracked(probe.as_ref(), path)
        } else {
            self.cache.probe_fresh_tracked(
                path,
                |volume| self.inner.begin_probe(volume),
                |volume, started, space| self.inner.finish_probe(volume, started, space),
            )
        }
    }

    fn fallback_volume_id(path: &Path) -> String {
        nearest_existing_directory(path)
            .and_then(|directory| volume_identity(directory).ok())
            .unwrap_or_else(|| format!("path:{}", path.display()))
    }

    #[cfg(test)]
    fn reserved_bytes(&self, volume_id: &str) -> u64 {
        self.inner
            .lock()
            .volumes
            .get(volume_id)
            .map_or(0, |ledger| ledger.entries.values().copied().sum())
    }

    #[cfg(test)]
    pub(crate) fn reserved_bytes_on(&self, path: &Path) -> u64 {
        let volume_id = self
            .probe_path(path)
            .map(|space| space.volume_id)
            .unwrap_or_else(|_| Self::fallback_volume_id(path));
        self.reserved_bytes(&volume_id)
    }

    /// A system picker copies an unknown number of documents. Native code
    /// rechecks current free space for each file against this minimum, which
    /// includes in-flight reservations plus the normal user-data margin.
    #[cfg(any(test, target_os = "android", target_os = "ios", target_env = "ohos"))]
    pub(crate) fn import_margin(&self, path: &Path) -> u64 {
        let Ok(space) = self.probe_fresh_path(path) else {
            return self.thresholds.danger_bytes(0);
        };
        let check = self.check_space(&space.volume_id, &space, 0, WriteClass::UserData);
        self.thresholds
            .danger_bytes(space.total_bytes)
            .saturating_add(check.reserved)
    }

    pub fn register_reclaimer(&self, reclaimer: Arc<dyn StorageReclaimer>) {
        let mut reclaimers = self
            .inner
            .reclaimers
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        reclaimers.retain(|entry| entry.strong_count() > 0);
        reclaimers.push(Arc::downgrade(&reclaimer));
    }

    /// Invalidate the cached probe for the volume containing `path`.
    pub fn invalidate(&self, path: &Path) {
        self.cache.invalidate(path);
    }

    /// Classify an I/O error and invalidate a stale probe when the filesystem
    /// reports that the volume is full, so a later retry re-probes it.
    pub fn record_io_error(&self, path: &Path, error: &io::Error) -> StorageErrorKind {
        let kind = classify_io_error(error);
        self.record_storage_error(path, kind);
        kind
    }

    pub fn record_storage_error(&self, path: &Path, kind: StorageErrorKind) {
        if kind == StorageErrorKind::DiskFull {
            self.invalidate(path);
        }
    }

    fn snapshot_allows(
        thresholds: &StorageThresholds,
        snapshot: VolumeSnapshot,
        reserved: u64,
        consumed: u64,
        bytes: u64,
        class: WriteClass,
    ) -> bool {
        // A zero total is an unknown capacity, not a zero-byte disk.
        if snapshot.total_bytes == 0 {
            return true;
        }
        let remaining = snapshot
            .available_bytes
            .saturating_sub(consumed)
            .saturating_sub(reserved)
            .saturating_sub(bytes);
        let level = thresholds.level(snapshot.total_bytes, remaining);
        if class.disposable() {
            level == StorageLevel::Ok
        } else {
            level != StorageLevel::Danger
        }
    }

    fn check_space(
        &self,
        volume_id: &str,
        fallback: &VolumeSpace,
        bytes: u64,
        class: WriteClass,
    ) -> SpaceCheck {
        let state = self.inner.lock();
        let ledger = state.volumes.get(volume_id);
        let reserved = ledger.map_or(0, |ledger| ledger.entries.values().copied().sum());
        let consumed = ledger.map_or(0, |ledger| ledger.consumed_since_probe);
        let snapshot = ledger
            .and_then(|ledger| ledger.snapshot)
            .unwrap_or(VolumeSnapshot {
                total_bytes: fallback.total_bytes,
                available_bytes: fallback.available_bytes,
            });
        let available = snapshot
            .available_bytes
            .saturating_sub(consumed)
            .saturating_sub(reserved);
        SpaceCheck {
            allowed: Self::snapshot_allows(
                &self.thresholds,
                snapshot,
                reserved,
                consumed,
                bytes,
                class,
            ),
            available,
            reserved,
            consumed,
            raw_available: snapshot.available_bytes,
            total: snapshot.total_bytes,
        }
    }

    fn margin_for(&self, total_bytes: u64, class: WriteClass) -> u64 {
        if class.disposable() {
            self.thresholds.warning_bytes(total_bytes)
        } else {
            self.thresholds.danger_bytes(total_bytes)
        }
    }

    fn reclaim_volume(&self, volume_id: &str, needed: u64) -> u64 {
        if needed == 0 {
            return 0;
        }
        let reclaimers: Vec<Arc<dyn StorageReclaimer>> = {
            let mut registered = self
                .inner
                .reclaimers
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            let mut active = Vec::new();
            registered.retain(|entry| {
                if let Some(reclaimer) = entry.upgrade() {
                    active.push(reclaimer);
                    true
                } else {
                    false
                }
            });
            active
        };
        let mut freed = 0u64;
        for reclaimer in reclaimers {
            if freed >= needed {
                break;
            }
            let Some(path) = reclaimer.storage_path() else {
                continue;
            };
            // Only ask a reclaimer that belongs to the same target volume.
            let Some(space) = self.probe_path(&path).ok() else {
                continue;
            };
            if space.volume_id != volume_id {
                continue;
            }
            freed = freed.saturating_add(reclaimer.reclaim(needed - freed));
        }
        freed
    }

    /// Whether an ordinary prefetch may fetch and cache data now. Prefetch is
    /// stopped at the warning threshold; manual playback still runs online.
    pub fn prefetch_allowed(&self, path: &Path) -> bool {
        match self.probe_path(path) {
            Ok(space) => {
                self.check_space(&space.volume_id, &space, 0, WriteClass::Cache)
                    .allowed
            }
            // Unknown capacity is not treated as a zero-byte disk. Known
            // failures still stop optional prefetch conservatively.
            Err(StorageErrorKind::Other) => true,
            Err(_) => false,
        }
    }

    pub fn reserve(
        &self,
        path: &Path,
        bytes: u64,
        class: WriteClass,
    ) -> Result<VolumeReservation, ReserveError> {
        let space = self.probe_path(path);
        let (volume_id, had_space) = match &space {
            Ok(space) => (space.volume_id.clone(), true),
            Err(StorageErrorKind::PermissionDenied) => {
                return Err(ReserveError::PermissionDenied);
            }
            Err(StorageErrorKind::QuotaExceeded) => return Err(ReserveError::QuotaExceeded),
            Err(StorageErrorKind::PathUnavailable) => return Err(ReserveError::PathUnavailable),
            Err(StorageErrorKind::DiskFull) => {
                return Err(self.denied(Self::fallback_volume_id(path), bytes, None, class));
            }
            Err(StorageErrorKind::Other) => (Self::fallback_volume_id(path), false),
        };
        if had_space {
            let probed = space.as_ref().expect("checked ok");
            let check = self.check_space(&volume_id, probed, bytes, class);
            if !check.allowed {
                // Rebuildable cache requests stop at the warning line and do
                // not evict other caches for a prefetch.
                if class.disposable() {
                    return Err(self.denied(volume_id, bytes, Some(check.available), class));
                }
                let margin = self.margin_for(check.total, class);
                let required_available = bytes
                    .saturating_add(check.reserved)
                    .saturating_add(check.consumed)
                    .saturating_add(margin)
                    .saturating_add(1);
                let deficit = required_available.saturating_sub(check.raw_available);
                self.reclaim_volume(&volume_id, deficit);
                self.invalidate(path);
                match self.probe_fresh_path(path) {
                    Ok(fresh) if fresh.volume_id == volume_id => {
                        let fresh_check = self.check_space(&volume_id, &fresh, bytes, class);
                        if !fresh_check.allowed {
                            return Err(self.denied(
                                volume_id,
                                bytes,
                                Some(fresh_check.available),
                                class,
                            ));
                        }
                    }
                    Ok(_) => {
                        // The path moved to another volume after reclaim;
                        // re-evaluate conservatively on the new volume.
                        return Err(self.denied(volume_id, bytes, Some(check.available), class));
                    }
                    Err(_) => {
                        // We knew this volume was below the safe threshold and
                        // could not verify the result of reclaiming it.
                        return Err(self.denied(volume_id, bytes, None, class));
                    }
                }
            }
        }
        // Re-check and insert under the same lock so concurrent reservations
        // and consumption cannot oversell the volume between probe and insert.
        let mut state = self.inner.lock();
        if had_space {
            let probed = space.as_ref().expect("checked ok");
            let ledger = state.volumes.get(&volume_id);
            let reserved = ledger.map_or(0, |ledger| ledger.entries.values().copied().sum());
            let consumed = ledger.map_or(0, |ledger| ledger.consumed_since_probe);
            let snapshot = ledger
                .and_then(|ledger| ledger.snapshot)
                .unwrap_or(VolumeSnapshot {
                    total_bytes: probed.total_bytes,
                    available_bytes: probed.available_bytes,
                });
            if !Self::snapshot_allows(&self.thresholds, snapshot, reserved, consumed, bytes, class)
            {
                let available = snapshot
                    .available_bytes
                    .saturating_sub(consumed)
                    .saturating_sub(reserved);
                drop(state);
                return Err(self.denied(volume_id, bytes, Some(available), class));
            }
        }
        let ledger = state.volumes.entry(volume_id.clone()).or_default();
        let id = ledger.next_id;
        ledger.next_id = ledger.next_id.saturating_add(1);
        ledger.entries.insert(id, bytes);
        Ok(VolumeReservation {
            inner: self.inner.clone(),
            volume_id,
            id,
            bytes,
        })
    }

    fn denied(
        &self,
        volume_id: String,
        required: u64,
        available: Option<u64>,
        class: WriteClass,
    ) -> ReserveError {
        if class.disposable() {
            ReserveError::Skipped {
                required,
                available,
                volume_id: Some(volume_id),
            }
        } else {
            ReserveError::InsufficientSpace {
                required,
                available,
                volume_id: Some(volume_id),
            }
        }
    }
}

fn consumer_paths(paths: &[PathBuf]) -> Vec<&Path> {
    let mut seen = HashSet::with_capacity(paths.len());
    let mut unique = Vec::with_capacity(paths.len());
    for path in paths {
        let path = path.as_path();
        if !path.as_os_str().is_empty() && seen.insert(path) {
            unique.push(path);
        }
    }
    // Keep first-seen volume order. A covering directory may be listed last.
    unique.retain(|path| !path.ancestors().skip(1).any(|parent| seen.contains(parent)));
    unique
}

impl StorageState {
    pub fn overview(&self, specs: Vec<ConsumerSpec>) -> StorageOverview {
        self.overview_with(specs, |path| self.probe_path(path))
    }

    fn overview_with<P>(&self, specs: Vec<ConsumerSpec>, mut probe: P) -> StorageOverview
    where
        P: FnMut(&Path) -> Result<VolumeSpace, StorageErrorKind>,
    {
        let mut consumers = Vec::with_capacity(specs.len());
        let mut volumes: Vec<StorageVolume> = Vec::new();
        let mut total_bytes = 0u64;
        for spec in specs {
            let paths = consumer_paths(&spec.paths);
            let mut bytes = 0u64;
            let mut error_kind = None;
            let mut volume_ids: Vec<String> = Vec::new();
            for path in paths {
                match path_bytes(path) {
                    Ok(size) => bytes = bytes.saturating_add(size),
                    Err(error) => {
                        error_kind.get_or_insert(error);
                    }
                }
                match probe(path) {
                    Ok(space) => {
                        if !volume_ids.contains(&space.volume_id) {
                            volume_ids.push(space.volume_id.clone());
                        }
                        let state = self
                            .thresholds
                            .level(space.total_bytes, space.available_bytes);
                        if let Some(volume) =
                            volumes.iter_mut().find(|item| item.id == space.volume_id)
                        {
                            volume.total_bytes = Some(space.total_bytes);
                            volume.available_bytes = Some(space.available_bytes);
                            volume.state = state;
                            volume.error_kind = None;
                        } else {
                            volumes.push(StorageVolume {
                                id: space.volume_id,
                                total_bytes: Some(space.total_bytes),
                                available_bytes: Some(space.available_bytes),
                                state,
                                error_kind: None,
                            });
                        }
                    }
                    Err(error) => {
                        error_kind.get_or_insert(error);
                    }
                }
            }
            total_bytes = total_bytes.saturating_add(bytes);
            consumers.push(StorageConsumer {
                id: spec.id.to_owned(),
                bytes,
                limit_bytes: spec.limit_bytes,
                reclaimable: spec.reclaimable,
                volume_ids,
                error_kind,
            });
        }
        StorageOverview {
            volumes,
            consumers,
            total_bytes,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "bilimusic-storage-governance-{}",
                uuid::Uuid::new_v4()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn io_errors_keep_permission_path_and_disk_full_separate() {
        assert_eq!(
            classify_io_error(&io::Error::new(io::ErrorKind::StorageFull, "full")),
            StorageErrorKind::DiskFull
        );
        assert_eq!(
            classify_io_error(&io::Error::new(io::ErrorKind::PermissionDenied, "denied")),
            StorageErrorKind::PermissionDenied
        );
        assert_eq!(
            classify_io_error(&io::Error::new(io::ErrorKind::NotFound, "missing")),
            StorageErrorKind::PathUnavailable
        );
        assert_eq!(
            classify_io_error(&io::Error::other("other")),
            StorageErrorKind::Other
        );
        #[cfg(windows)]
        {
            assert_eq!(
                classify_io_error(&io::Error::from_raw_os_error(112)),
                StorageErrorKind::DiskFull
            );
            assert_eq!(
                classify_io_error(&io::Error::from_raw_os_error(1295)),
                StorageErrorKind::QuotaExceeded
            );
            assert_eq!(
                classify_io_error(&io::Error::from_raw_os_error(5)),
                StorageErrorKind::PermissionDenied
            );
            assert_eq!(
                classify_io_error(&io::Error::from_raw_os_error(3)),
                StorageErrorKind::PathUnavailable
            );
        }
        #[cfg(unix)]
        {
            assert_eq!(
                classify_io_error(&io::Error::from_raw_os_error(libc::ENOSPC)),
                StorageErrorKind::DiskFull
            );
            assert_eq!(
                classify_io_error(&io::Error::from_raw_os_error(libc::EDQUOT)),
                StorageErrorKind::QuotaExceeded
            );
            assert_eq!(
                classify_io_error(&io::Error::from_raw_os_error(libc::EACCES)),
                StorageErrorKind::PermissionDenied
            );
        }
    }

    #[test]
    fn thresholds_take_the_larger_value_and_cap_large_volumes() {
        let policy = StorageThresholds::default();
        assert_eq!(policy.danger_bytes(10 * GIB), 256 * MIB);
        assert_eq!(policy.warning_bytes(10 * GIB), GIB);
        assert_eq!(policy.danger_bytes(100 * GIB), 2 * GIB);
        assert_eq!(policy.warning_bytes(100 * GIB), 5 * GIB);
        assert_eq!(policy.danger_bytes(1024 * GIB), 2 * GIB);
        assert_eq!(policy.warning_bytes(1024 * GIB), 8 * GIB);
    }

    #[test]
    fn threshold_boundaries_map_to_danger_warning_and_ok() {
        let policy = StorageThresholds::default();
        let total = 100 * GIB;
        let danger = policy.danger_bytes(total);
        let warning = policy.warning_bytes(total);
        assert_eq!(policy.level(total, danger), StorageLevel::Danger);
        assert_eq!(policy.level(total, danger + 1), StorageLevel::Warning);
        assert_eq!(policy.level(total, warning), StorageLevel::Warning);
        assert_eq!(policy.level(total, warning + 1), StorageLevel::Ok);
    }

    #[test]
    fn volume_cache_reuses_a_fresh_result_and_reprobes_after_expiry() {
        let ttl = Duration::from_secs(5);
        let cache = TtlCache::new(ttl);
        let start = Instant::now();
        let calls = std::cell::Cell::new(0);
        let probe = |now: Instant| {
            cache
                .get_or_try_compute::<()>("C:", now, || {
                    calls.set(calls.get() + 1);
                    Ok(42u64)
                })
                .unwrap()
        };
        assert_eq!(probe(start), 42);
        assert_eq!(probe(start + Duration::from_secs(4)), 42);
        assert_eq!(calls.get(), 1);
        assert_eq!(probe(start + ttl), 42);
        assert_eq!(calls.get(), 2);
        cache.invalidate();
        assert_eq!(probe(start + ttl + Duration::from_secs(1)), 42);
        assert_eq!(calls.get(), 3);
    }

    #[test]
    fn probing_a_temp_directory_reports_space_and_its_volume() {
        let directory = TempDir::new();
        let cache = VolumeSpaceCache::new(Duration::from_secs(5));
        let space = cache.probe(&directory.0).unwrap();
        assert!(space.total_bytes > 0);
        assert!(space.available_bytes <= space.total_bytes);
        assert!(!space.volume_id.is_empty());
        let nested = directory.0.join("missing").join("child");
        assert_eq!(cache.probe(&nested).unwrap().volume_id, space.volume_id);
        let file = directory.0.join("download.bin");
        fs::write(&file, [0u8; 1]).unwrap();
        assert_eq!(cache.probe(&file).unwrap().volume_id, space.volume_id);
    }

    #[test]
    fn path_bytes_sums_nested_files_and_ignores_missing_paths() {
        let directory = TempDir::new();
        let nested = directory.0.join("a").join("b");
        fs::create_dir_all(&nested).unwrap();
        fs::write(directory.0.join("top.bin"), [0u8; 7]).unwrap();
        fs::write(nested.join("leaf.bin"), [0u8; 11]).unwrap();
        assert_eq!(path_bytes(&directory.0).unwrap(), 18);
        assert_eq!(path_bytes(&nested.join("leaf.bin")).unwrap(), 11);
        assert_eq!(path_bytes(&directory.0.join("absent")).unwrap(), 0);
    }

    #[test]
    fn overview_collects_consumers_limits_and_volumes() {
        let directory = TempDir::new();
        let cache_dir = directory.0.join("cache");
        fs::create_dir_all(&cache_dir).unwrap();
        fs::write(cache_dir.join("chunk"), [0u8; 64]).unwrap();
        let database = directory.0.join("resonance.sqlite3");
        fs::write(&database, [0u8; 32]).unwrap();
        fs::write(directory.0.join("resonance.sqlite3-wal"), [0u8; 8]).unwrap();
        let state = StorageState::default();
        let overview = state.overview(vec![
            ConsumerSpec {
                id: "playback_cache",
                paths: vec![cache_dir.clone()],
                limit_bytes: Some(512 * MIB),
                reclaimable: true,
            },
            ConsumerSpec {
                id: "main_database",
                paths: sqlite_with_siblings(&database),
                limit_bytes: None,
                reclaimable: false,
            },
        ]);
        assert_eq!(overview.consumers.len(), 2);
        assert_eq!(overview.total_bytes, 104);
        assert_eq!(overview.consumers[0].bytes, 64);
        assert_eq!(overview.consumers[0].limit_bytes, Some(512 * MIB));
        assert!(overview.consumers[0].reclaimable);
        assert_eq!(overview.consumers[1].bytes, 40);
        assert_eq!(overview.volumes.len(), 1);
        let volume = &overview.volumes[0];
        assert_eq!(overview.consumers[0].volume_ids, vec![volume.id.clone()]);
        assert!(volume.available_bytes.is_some());
    }

    #[test]
    fn large_download_list_keeps_siblings_and_drops_late_parent_duplicates() {
        let mut paths: Vec<_> = (0..4000)
            .flat_map(|n| ["m4a", "lrc"].map(|ext| PathBuf::from(format!("downloads/{n}.{ext}"))))
            .collect();
        paths.extend([
            PathBuf::new(),
            PathBuf::from("downloads/1.lrc"),
            PathBuf::from("archive/disc/track.m4a"),
            PathBuf::from("archive/disc"),
            PathBuf::from("archive"),
            PathBuf::from("archive-2"),
        ]);
        let result = consumer_paths(&paths);
        assert_eq!(result.len(), 8002);
        assert!(
            result[..8000]
                .iter()
                .copied()
                .eq(paths[..8000].iter().map(PathBuf::as_path))
        );
        assert_eq!(
            result[8000..],
            [Path::new("archive"), Path::new("archive-2")]
        );
    }

    #[test]
    fn overview_tracks_every_volume_and_does_not_double_count_paths() {
        let directory = TempDir::new();
        let first = directory.0.join("first");
        let nested = first.join("nested");
        fs::create_dir_all(&nested).unwrap();
        fs::write(first.join("a.bin"), [0u8; 10]).unwrap();
        fs::write(nested.join("b.bin"), [0u8; 5]).unwrap();
        let other = directory.0.join("other");
        fs::create_dir_all(&other).unwrap();
        fs::write(other.join("c.bin"), [0u8; 7]).unwrap();
        let state = StorageState::default();
        let probe = |path: &Path| {
            if path.starts_with(&other) {
                Ok(VolumeSpace {
                    total_bytes: 100,
                    available_bytes: 20,
                    volume_id: "D:".to_owned(),
                })
            } else {
                Ok(VolumeSpace {
                    total_bytes: 200,
                    available_bytes: 100,
                    volume_id: "C:".to_owned(),
                })
            }
        };
        let overview = state.overview_with(
            vec![
                ConsumerSpec {
                    id: "first",
                    paths: vec![first.clone(), first.clone(), nested.clone()],
                    limit_bytes: None,
                    reclaimable: true,
                },
                ConsumerSpec {
                    id: "second",
                    paths: vec![other.clone(), directory.0.join("missing")],
                    limit_bytes: None,
                    reclaimable: false,
                },
            ],
            probe,
        );
        assert_eq!(overview.consumers[0].bytes, 15);
        assert_eq!(overview.consumers[0].volume_ids, vec!["C:".to_owned()]);
        assert_eq!(overview.consumers[1].bytes, 7);
        assert_eq!(
            overview.consumers[1].volume_ids,
            vec!["D:".to_owned(), "C:".to_owned()]
        );
        assert_eq!(
            overview
                .volumes
                .iter()
                .map(|volume| volume.id.as_str())
                .collect::<Vec<_>>(),
            vec!["C:", "D:"]
        );
        assert_eq!(overview.total_bytes, 22);
    }

    #[test]
    fn database_files_include_profiles_and_sidecars() {
        let directory = TempDir::new();
        fs::write(directory.0.join("profile-42.sqlite3"), b"").unwrap();
        fs::write(directory.0.join("recommendations.sqlite3"), b"").unwrap();
        let files = database_files(&directory.0);
        assert!(files.contains(&directory.0.join("resonance.sqlite3")));
        assert!(files.contains(&directory.0.join("resonance.sqlite3-wal")));
        assert!(files.contains(&directory.0.join("profile-42.sqlite3")));
        assert!(files.contains(&directory.0.join("profile-42.sqlite3-shm")));
        assert!(!files.contains(&directory.0.join("recommendations.sqlite3")));
    }

    #[test]
    fn local_data_ownership_covers_required_domains_and_local_only_boundaries() {
        let ids: Vec<_> = LOCAL_DATA_OWNERSHIP
            .iter()
            .map(|record| record.id)
            .collect();
        for required in [
            "play_history",
            "personalization",
            "downloads",
            "playback_cache",
            "covers",
            "plugin_blobs",
            "settings",
        ] {
            assert!(
                ids.contains(&required),
                "missing local data ownership domain: {required}"
            );
        }
        assert_eq!(LOCAL_DATA_OWNERSHIP.len(), 7);

        for local_only in [
            "downloads",
            "playback_cache",
            "covers",
            "plugin_blobs",
            "settings",
        ] {
            let record = LOCAL_DATA_OWNERSHIP
                .iter()
                .find(|record| record.id == local_only)
                .unwrap();
            assert_eq!(
                record.sync_scope,
                DataSyncScope::LocalOnly,
                "{local_only} must stay LocalOnly"
            );
        }
        let history = LOCAL_DATA_OWNERSHIP
            .iter()
            .find(|record| record.id == "play_history")
            .unwrap();
        assert_eq!(history.sync_scope, DataSyncScope::OptionalSync);
        let personalization = LOCAL_DATA_OWNERSHIP
            .iter()
            .find(|record| record.id == "personalization")
            .unwrap();
        assert_eq!(personalization.sync_scope, DataSyncScope::Synced);

        let consumers = [
            "playback_cache",
            "plugin_artwork",
            "hot_search",
            "sync_cache",
            "updates",
            "music_lexicon",
            "diagnostics",
            "plugin_data",
            "plugin_blobs",
            "main_database",
            "recommendations",
            "downloads",
        ];
        for record in LOCAL_DATA_OWNERSHIP {
            assert!(
                consumers.contains(&record.storage_consumer_id),
                "{} references unknown storage consumer {}",
                record.id,
                record.storage_consumer_id
            );
            assert!(!record.writer.is_empty());
            assert!(!record.retention.is_empty());
            assert!(!record.release_condition.is_empty());
        }
    }

    fn small_thresholds() -> StorageThresholds {
        StorageThresholds {
            warning_min_bytes: 1_000,
            warning_percent: 0,
            warning_max_bytes: 1_000,
            danger_min_bytes: 200,
            danger_percent: 0,
            danger_max_bytes: 200,
        }
    }

    fn state_with_space(space: VolumeSpace) -> StorageState {
        StorageState::with_probe(
            VolumeSpaceCache::new(VOLUME_SPACE_TTL_FOR_TEST),
            small_thresholds(),
            Arc::new(move |_: &Path| Ok(space.clone())),
        )
    }

    const VOLUME_SPACE_TTL_FOR_TEST: Duration = Duration::from_secs(5);

    #[test]
    fn local_music_native_copy_margin_includes_other_reservations() {
        let state = state_with_space(VolumeSpace {
            total_bytes: 10_000,
            available_bytes: 4_000,
            volume_id: "vol-a".into(),
        });
        let path = Path::new("/vol-a/staging");
        let initial = state.thresholds.danger_bytes(10_000);
        let reservation = state.reserve(path, 250, WriteClass::UserData).unwrap();
        assert_eq!(state.import_margin(path), initial + 250);
        drop(reservation);
        assert_eq!(state.import_margin(path), initial);
    }

    #[test]
    fn reservations_gate_disposable_and_user_data_at_distinct_thresholds() {
        let total = 10_000;
        let cache_edge = state_with_space(VolumeSpace {
            total_bytes: total,
            available_bytes: 1_100,
            volume_id: "vol-a".into(),
        });
        assert!(matches!(
            cache_edge.reserve(Path::new("/vol-a/cache"), 100, WriteClass::Cache),
            Err(ReserveError::Skipped { .. })
        ));
        let cache_allowed = state_with_space(VolumeSpace {
            total_bytes: total,
            available_bytes: 1_101,
            volume_id: "vol-a".into(),
        });
        assert!(
            cache_allowed
                .reserve(Path::new("/vol-a/cache"), 100, WriteClass::Cache)
                .is_ok()
        );

        let data_edge = state_with_space(VolumeSpace {
            total_bytes: total,
            available_bytes: 300,
            volume_id: "vol-a".into(),
        });
        assert!(matches!(
            data_edge.reserve(Path::new("/vol-a/download"), 100, WriteClass::UserData),
            Err(ReserveError::InsufficientSpace { .. })
        ));
        let data_allowed = state_with_space(VolumeSpace {
            total_bytes: total,
            available_bytes: 301,
            volume_id: "vol-a".into(),
        });
        assert!(
            data_allowed
                .reserve(Path::new("/vol-a/download"), 100, WriteClass::UserData)
                .is_ok()
        );
    }

    #[test]
    fn unknown_capacity_is_not_a_zero_byte_disk() {
        let state = state_with_space(VolumeSpace {
            total_bytes: 0,
            available_bytes: 0,
            volume_id: "unknown".into(),
        });
        assert!(state.prefetch_allowed(Path::new("/unknown/cache")));
        assert!(
            state
                .reserve(Path::new("/unknown/cache"), 512, WriteClass::Cache)
                .is_ok()
        );
        assert!(
            state
                .reserve(Path::new("/unknown/download"), 512, WriteClass::UserData)
                .is_ok()
        );
    }

    #[test]
    fn concurrent_reservations_share_one_volume_and_release_on_drop() {
        let state = state_with_space(VolumeSpace {
            total_bytes: 10_000,
            available_bytes: 500,
            volume_id: "vol-a".into(),
        });
        let path = Path::new("/vol-a/download.part");
        let mut first = state
            .reserve(path, 250, WriteClass::UserData)
            .expect("first reservation fits");
        assert_eq!(state.reserved_bytes_on(path), 250);
        assert!(matches!(
            state.reserve(path, 250, WriteClass::UserData),
            Err(ReserveError::InsufficientSpace { .. })
        ));
        first.consume(100);
        assert_eq!(state.reserved_bytes_on(path), 150);
        drop(first);
        assert_eq!(state.reserved_bytes_on(path), 0);
        assert!(state.reserve(path, 250, WriteClass::UserData).is_ok());
    }

    #[test]
    fn different_volumes_do_not_share_reservations() {
        let state = StorageState::with_probe(
            VolumeSpaceCache::new(VOLUME_SPACE_TTL_FOR_TEST),
            small_thresholds(),
            Arc::new(|path: &Path| {
                let volume_id = if path.to_string_lossy().contains("vol-b") {
                    "vol-b"
                } else {
                    "vol-a"
                };
                Ok(VolumeSpace {
                    total_bytes: 10_000,
                    available_bytes: 500,
                    volume_id: volume_id.into(),
                })
            }),
        );
        let a = state
            .reserve(Path::new("/vol-a/download"), 250, WriteClass::UserData)
            .unwrap();
        let b = state
            .reserve(Path::new("/vol-b/download"), 250, WriteClass::UserData)
            .unwrap();
        assert_eq!(state.reserved_bytes_on(Path::new("/vol-a/x")), 250);
        assert_eq!(state.reserved_bytes_on(Path::new("/vol-b/x")), 250);
        assert!(matches!(
            state.reserve(Path::new("/vol-a/other"), 250, WriteClass::UserData),
            Err(ReserveError::InsufficientSpace { .. })
        ));
        drop((a, b));
        assert_eq!(state.reserved_bytes_on(Path::new("/vol-a/x")), 0);
    }

    #[test]
    fn probe_errors_are_classified_and_other_errors_allow_unknown_capacity() {
        for (kind, expected) in [
            (
                StorageErrorKind::PermissionDenied,
                ReserveError::PermissionDenied,
            ),
            (StorageErrorKind::QuotaExceeded, ReserveError::QuotaExceeded),
            (
                StorageErrorKind::PathUnavailable,
                ReserveError::PathUnavailable,
            ),
        ] {
            let state = StorageState::with_probe(
                VolumeSpaceCache::new(VOLUME_SPACE_TTL_FOR_TEST),
                small_thresholds(),
                Arc::new(move |_: &Path| Err(kind)),
            );
            assert_eq!(
                state
                    .reserve(Path::new("/any/path"), 10, WriteClass::UserData)
                    .err(),
                Some(expected)
            );
            assert!(!state.prefetch_allowed(Path::new("/any/path")));
        }
        let other = StorageState::with_probe(
            VolumeSpaceCache::new(VOLUME_SPACE_TTL_FOR_TEST),
            small_thresholds(),
            Arc::new(|_: &Path| Err(StorageErrorKind::Other)),
        );
        assert!(
            other
                .reserve(Path::new("/unknown/path"), 10, WriteClass::UserData)
                .is_ok()
        );
        assert!(other.prefetch_allowed(Path::new("/unknown/path")));
    }

    struct FakeReclaimer {
        path: PathBuf,
        calls: Arc<Mutex<Vec<u64>>>,
        available: Arc<std::sync::atomic::AtomicU64>,
        freed: u64,
    }

    impl StorageReclaimer for FakeReclaimer {
        fn storage_path(&self) -> Option<PathBuf> {
            Some(self.path.clone())
        }

        fn reclaim(&self, needed: u64) -> u64 {
            self.calls
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(needed);
            self.available
                .fetch_add(self.freed, std::sync::atomic::Ordering::Relaxed);
            self.freed
        }
    }

    #[test]
    fn insufficient_space_reclaims_only_reclaimers_on_the_same_volume_then_reprobes() {
        let available = Arc::new(std::sync::atomic::AtomicU64::new(300));
        let probe_available = available.clone();
        let state = StorageState::with_probe(
            VolumeSpaceCache::new(VOLUME_SPACE_TTL_FOR_TEST),
            small_thresholds(),
            Arc::new(move |path: &Path| {
                Ok(VolumeSpace {
                    total_bytes: 10_000,
                    available_bytes: probe_available.load(std::sync::atomic::Ordering::Relaxed),
                    volume_id: if path.to_string_lossy().contains("vol-b") {
                        "vol-b".into()
                    } else {
                        "vol-a".into()
                    },
                })
            }),
        );
        let same_calls = Arc::new(Mutex::new(Vec::new()));
        let same_reclaimer = Arc::new(FakeReclaimer {
            path: PathBuf::from("/vol-a/cache"),
            calls: same_calls.clone(),
            available: available.clone(),
            freed: 1_000,
        });
        state.register_reclaimer(same_reclaimer.clone());
        let other_calls = Arc::new(Mutex::new(Vec::new()));
        let other_reclaimer = Arc::new(FakeReclaimer {
            path: PathBuf::from("/vol-b/cache"),
            calls: other_calls.clone(),
            available: available.clone(),
            freed: 5_000,
        });
        state.register_reclaimer(other_reclaimer.clone());
        let reservation = state
            .reserve(Path::new("/vol-a/download"), 500, WriteClass::UserData)
            .expect("reclaiming same-volume cache makes room");
        assert_eq!(reservation.bytes, 500);
        assert_eq!(*same_calls.lock().unwrap(), vec![401]);
        assert!(other_calls.lock().unwrap().is_empty());
        assert_eq!(state.reserved_bytes_on(Path::new("/vol-a/download")), 500);
    }

    #[test]
    fn io_error_recording_invalidates_the_volume_probe_for_disk_full() {
        let directory = TempDir::new();
        let cache = VolumeSpaceCache::new(Duration::from_secs(5));
        let state = StorageState::new(cache.clone(), StorageThresholds::default());
        cache.probe(&directory.0).unwrap();
        assert!(!cache.inner.entries.lock().unwrap().is_empty());
        let kind = state.record_io_error(
            &directory.0,
            &io::Error::new(io::ErrorKind::StorageFull, "full"),
        );
        assert_eq!(kind, StorageErrorKind::DiskFull);
        assert!(cache.inner.entries.lock().unwrap().is_empty());
        let denied = state.record_io_error(
            &directory.0,
            &io::Error::new(io::ErrorKind::PermissionDenied, "denied"),
        );
        assert_eq!(denied, StorageErrorKind::PermissionDenied);
    }

    #[test]
    fn concurrent_reservations_cannot_oversell_the_volume() {
        let state = state_with_space(VolumeSpace {
            total_bytes: 10_000,
            available_bytes: 500,
            volume_id: "vol-a".into(),
        });
        let barrier = Arc::new(std::sync::Barrier::new(8));
        let mut handles = Vec::new();
        for _ in 0..8 {
            let state = state.clone();
            let barrier = barrier.clone();
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                state
                    .reserve(Path::new("/vol-a/chunk.part"), 250, WriteClass::UserData)
                    .ok()
            }));
        }
        let reservations: Vec<_> = handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect();
        assert_eq!(
            reservations.iter().filter(|entry| entry.is_some()).count(),
            1
        );
        assert_eq!(state.reserved_bytes_on(Path::new("/vol-a/x")), 250);
        drop(reservations);
        assert_eq!(state.reserved_bytes_on(Path::new("/vol-a/x")), 0);
    }

    #[test]
    fn cache_requests_skip_at_warning_without_reclaiming_other_caches() {
        let available = Arc::new(std::sync::atomic::AtomicU64::new(1_000));
        let probe_available = available.clone();
        let state = StorageState::with_probe(
            VolumeSpaceCache::new(VOLUME_SPACE_TTL_FOR_TEST),
            small_thresholds(),
            Arc::new(move |_: &Path| {
                Ok(VolumeSpace {
                    total_bytes: 10_000,
                    available_bytes: probe_available.load(std::sync::atomic::Ordering::Relaxed),
                    volume_id: "vol-a".into(),
                })
            }),
        );
        let calls = Arc::new(Mutex::new(Vec::new()));
        state.register_reclaimer(Arc::new(FakeReclaimer {
            path: PathBuf::from("/vol-a/cache"),
            calls: calls.clone(),
            available: available.clone(),
            freed: 5_000,
        }));
        assert!(matches!(
            state.reserve(Path::new("/vol-a/cache"), 100, WriteClass::Cache),
            Err(ReserveError::Skipped { .. })
        ));
        assert!(calls.lock().unwrap().is_empty());
        assert_eq!(state.reserved_bytes_on(Path::new("/vol-a/cache")), 0);
    }

    #[test]
    fn consumed_bytes_keep_reducing_cached_available_until_fresh_probe() {
        let directory = TempDir::new();
        let cache = VolumeSpaceCache::new(VOLUME_SPACE_TTL_FOR_TEST);
        let space = cache.probe(&directory.0).unwrap();
        assert!(space.total_bytes > 0);
        let available = space.available_bytes;
        let window = (available / 100).max(1);
        let first = (window * 9 / 10).max(1);
        let second = (window / 5).max(1);
        let thresholds = StorageThresholds {
            warning_min_bytes: available.saturating_sub(window),
            warning_percent: 0,
            warning_max_bytes: u64::MAX,
            danger_min_bytes: 0,
            danger_percent: 0,
            danger_max_bytes: 0,
        };
        let state = StorageState::new(cache.clone(), thresholds);
        let path = directory.0.join("chunks");
        let mut first_reservation = state
            .reserve(&path, first, WriteClass::Cache)
            .expect("first write fits above the warning reserve");
        first_reservation.consume(first);
        drop(first_reservation);
        // The cached probe is still fresh, yet the consumed bytes must keep
        // reducing the effective available space after the reservation drops.
        assert!(matches!(
            state.reserve(&path, second, WriteClass::Cache),
            Err(ReserveError::Skipped { .. })
        ));
        // Disk-full invalidates the cached probe; the fresh probe re-baselines
        // the consumed total and recovery succeeds without waiting for the TTL.
        state.record_io_error(&path, &io::Error::new(io::ErrorKind::StorageFull, "full"));
        let recovered = state
            .reserve(&path, second, WriteClass::Cache)
            .expect("fresh probe after invalidation restores the budget");
        drop(recovered);
        assert_eq!(state.reserved_bytes_on(&path), 0);
    }

    #[test]
    fn stale_probe_completion_keeps_consumption_after_probe_start() {
        let state = state_with_space(VolumeSpace {
            total_bytes: 10_000,
            available_bytes: 5_000,
            volume_id: "vol-a".into(),
        });
        let path = Path::new("/vol-a/download");
        let started = state.inner.begin_probe("vol-a");
        let mut reservation = state.reserve(path, 1_000, WriteClass::UserData).unwrap();
        reservation.consume(400);
        drop(reservation);
        let stale = VolumeSpace {
            total_bytes: 10_000,
            available_bytes: 5_000,
            volume_id: "vol-a".into(),
        };
        state.inner.finish_probe("vol-a", started, &stale);
        let consumed = state
            .inner
            .lock()
            .volumes
            .get("vol-a")
            .unwrap()
            .consumed_since_probe;
        assert_eq!(consumed, 400);
    }

    #[test]
    fn consumption_is_isolated_between_volumes() {
        let state = StorageState::with_probe(
            VolumeSpaceCache::new(VOLUME_SPACE_TTL_FOR_TEST),
            small_thresholds(),
            Arc::new(|path: &Path| {
                let volume_id = if path.to_string_lossy().contains("vol-b") {
                    "vol-b"
                } else {
                    "vol-a"
                };
                Ok(VolumeSpace {
                    total_bytes: 10_000,
                    available_bytes: 5_000,
                    volume_id: volume_id.into(),
                })
            }),
        );
        let mut reservation = state
            .reserve(Path::new("/vol-a/download"), 1_000, WriteClass::UserData)
            .unwrap();
        reservation.consume(400);
        drop(reservation);
        let b = state
            .reserve(Path::new("/vol-b/download"), 1_000, WriteClass::UserData)
            .unwrap();
        assert_eq!(state.reserved_bytes_on(Path::new("/vol-b/download")), 1_000);
        drop(b);
    }

    #[cfg(windows)]
    #[test]
    fn windows_volume_identity_handles_drive_and_verbatim_paths() {
        assert_eq!(volume_identity(Path::new(r"C:\Users\demo")).unwrap(), "C:");
        assert_eq!(volume_identity(Path::new(r"\\?\D:\music")).unwrap(), "D:");
        assert_eq!(
            volume_identity(Path::new(r"\\server\share\folder")).unwrap(),
            r"\\server\share"
        );
    }
}
