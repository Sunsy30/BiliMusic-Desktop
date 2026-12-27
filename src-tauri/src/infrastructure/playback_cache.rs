//! Bounded, disposable, device-local audio chunks. No signed URLs or library metadata.
use super::repositories::offline_subtitle::SubtitleSources;
use super::storage_governance::{
    ReserveError, StorageErrorKind, StorageReclaimer, StorageState, WriteClass,
    cache_directory_exists, cache_entry_metadata, cache_file_exists, classify_io_error,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
pub const CHUNK_SIZE: u64 = 256 * 1024;
const ACCESS_INTERVAL: Duration = Duration::from_secs(30);
const DEFAULT_LIMIT: u64 = 512 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct Variant {
    pub key: String,
    pub track_id: String,
    pub bvid: String,
    pub cid: i64,
    pub quality: u32,
    pub fingerprint: String,
    pub mime: String,
    pub total: u64,
}
impl Variant {
    pub fn new(
        track_id: &str,
        bvid: &str,
        cid: i64,
        quality: u32,
        source: &super::providers::bilibili::PlaybackSource,
    ) -> Self {
        let path = reqwest::Url::parse(&source.audio_url)
            .ok()
            .map(|u| u.path().to_owned())
            .unwrap_or_default();
        let fingerprint = format!(
            "{path}|{}|{}|{}",
            source.mime_type, source.codecs, source.bandwidth
        );
        let key = format!(
            "{:x}",
            md5::compute(format!("{track_id}|{quality}|{fingerprint}"))
        );
        Self {
            key,
            track_id: track_id.into(),
            bvid: bvid.into(),
            cid,
            quality,
            fingerprint,
            mime: source.mime_type.clone(),
            total: 0,
        }
    }
}
#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct CacheStatus {
    pub limit_bytes: u64,
    pub used_bytes: u64,
    pub tracks: u64,
    pub complete_tracks: u64,
}
#[derive(Serialize, Deserialize)]
struct Config {
    limit_bytes: u64,
}
pub struct PlaybackCache {
    root: PathBuf,
    root_id: (u64, u64),
    config_path: PathBuf,
    connection: Mutex<Connection>,
    activity: Mutex<CacheActivity>,
    file_revision: AtomicU64,
    limit: AtomicU64,
    governance: StorageState,
    pub generation: AtomicU64,
}
#[derive(Default)]
struct CacheActivity {
    validation: HashMap<String, FileValidation>,
    touched: HashMap<String, Instant>,
    recent: HashMap<(String, u64), Instant>,
    readers: HashMap<(String, u64), usize>,
    removal_revision: u64,
}

struct FileValidation {
    revision: u64,
    checked: bool,
}

impl CacheActivity {
    fn removed_chunk(&mut self, key: &str) {
        self.validation.remove(key);
        self.recent.retain(|(variant, _), _| variant != key);
        self.removal_revision += 1;
    }

    fn protected(&self, key: &str, index: u64) -> bool {
        let slot = (key.to_owned(), index);
        self.readers.get(&slot).is_some_and(|count| *count > 0)
            || self
                .recent
                .get(&slot)
                .is_some_and(|last| last.elapsed() < ACCESS_INTERVAL)
    }
}

struct ChunkReadGuard<'a> {
    cache: &'a PlaybackCache,
    key: String,
    index: u64,
}

impl<'a> ChunkReadGuard<'a> {
    fn new(cache: &'a PlaybackCache, key: &str, index: u64) -> Option<Self> {
        let mut activity = cache.activity.lock().ok()?;
        *activity.readers.entry((key.to_owned(), index)).or_default() += 1;
        Some(Self {
            cache,
            key: key.to_owned(),
            index,
        })
    }
}

impl Drop for ChunkReadGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut activity) = self.cache.activity.lock() {
            let slot = (self.key.clone(), self.index);
            if let Some(count) = activity.readers.get_mut(&slot) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    activity.readers.remove(&slot);
                }
            }
        }
    }
}

fn reserve_error_message(error: ReserveError) -> String {
    match error {
        ReserveError::PermissionDenied => "没有写入播放缓存的权限".into(),
        ReserveError::QuotaExceeded => "缓存空间配额不足".into(),
        ReserveError::PathUnavailable => "无法访问播放缓存目录".into(),
        ReserveError::InsufficientSpace { .. } => "缓存空间不足".into(),
        ReserveError::Skipped { .. } => "缓存空间不足".into(),
    }
}

#[derive(Default)]
pub(crate) struct CacheWrite {
    pub stored: bool,
    pub evicted: bool,
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(i64::MAX as u128) as i64
}
fn cache_io_message(error: &std::io::Error, fallback: &str) -> String {
    match classify_io_error(error) {
        StorageErrorKind::DiskFull => "缓存空间不足".into(),
        StorageErrorKind::QuotaExceeded => "缓存空间配额不足".into(),
        StorageErrorKind::PermissionDenied => "没有写入播放缓存的权限".into(),
        StorageErrorKind::PathUnavailable => "无法访问播放缓存目录".into(),
        StorageErrorKind::Other => fallback.into(),
    }
}

// Keep the original directory identity. A replacement directory can contain
// files unrelated to the index on our still-open SQLite connection.
fn cache_root_id(root: &Path) -> Result<(u64, u64), String> {
    let invalid = "播放缓存目录已变更，请重启应用后重试";
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = cache_entry_metadata(root, fs::Metadata::is_dir)
            .map_err(|_| invalid)?
            .ok_or(invalid)?;
        Ok((meta.dev(), meta.ino()))
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;
        if !cache_directory_exists(root).map_err(|_| invalid)? {
            return Err(invalid.into());
        }
        let directory = fs::OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0)
            .open(root)
            .map_err(|_| invalid)?;
        super::storage_governance::windows_file_identity(&directory)
            .map(|(volume, index)| (u64::from(volume), index))
            .map_err(|_| invalid.to_owned())
    }
}

fn check_index_paths(root: &Path) -> Result<(), String> {
    for name in [
        "index.sqlite3",
        "index.sqlite3-wal",
        "index.sqlite3-shm",
        "index.sqlite3-journal",
    ] {
        cache_file_exists(&root.join(name)).map_err(|_| "播放缓存索引路径异常")?;
    }
    Ok(())
}

fn remove_chunk(directory: &Path, index: u64, size: u64) -> Result<(), String> {
    let path = directory.join(format!("{index}.chunk"));
    let Some(meta) = cache_entry_metadata(&path, fs::Metadata::is_file)
        .map_err(|error| cache_io_message(&error, "无法清理播放缓存文件"))?
    else {
        return Ok(());
    };
    if meta.len() != size || !(1..=CHUNK_SIZE).contains(&size) {
        return Err("播放缓存文件已变更，已跳过清理".into());
    }
    fs::remove_file(path).or_else(|error| match error.kind() {
        io::ErrorKind::NotFound => Ok(()),
        _ => Err(cache_io_message(&error, "无法清理播放缓存文件")),
    })
}

impl PlaybackCache {
    #[cfg(test)]
    pub fn open(root: PathBuf, config_path: PathBuf) -> Result<Self, String> {
        use super::storage_governance::{StorageThresholds, VolumeSpace, VolumeSpaceCache};

        // Ordinary cache tests need a writable volume even on low-space CI
        // runners. Governance tests inject their own probe via open_with_storage.
        let storage = StorageState::with_probe(
            VolumeSpaceCache::new(Duration::from_secs(5)),
            StorageThresholds::default(),
            std::sync::Arc::new(|_| {
                Ok(VolumeSpace {
                    total_bytes: 64 << 30,
                    available_bytes: 32 << 30,
                    volume_id: "test-cache".into(),
                })
            }),
        );
        Self::open_with_storage(root, config_path, storage)
    }

    pub fn open_with_storage(
        root: PathBuf,
        config_path: PathBuf,
        governance: StorageState,
    ) -> Result<Self, String> {
        if !root.is_absolute()
            || root.file_name().is_none()
            || root
                .components()
                .any(|part| part == std::path::Component::ParentDir)
        {
            return Err("无效的播放缓存目录".into());
        }
        if let Some(parent) = root.parent() {
            cache_directory_exists(parent).map_err(|_| "无效的播放缓存目录")?;
        }
        std::fs::create_dir_all(&root).map_err(|_| "无法创建播放缓存")?;
        let root_id = cache_root_id(&root)?;
        check_index_paths(&root)?;
        let c = Connection::open(root.join("index.sqlite3")).map_err(|_| "无法打开播放缓存")?;
        c.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS variants(key TEXT PRIMARY KEY,track_id TEXT NOT NULL,bvid TEXT NOT NULL,cid INTEGER NOT NULL,quality INTEGER NOT NULL,fingerprint TEXT NOT NULL,mime TEXT NOT NULL,total INTEGER NOT NULL DEFAULT 0,accessed INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS variant_track ON variants(track_id,quality,accessed);
            CREATE INDEX IF NOT EXISTS variant_source ON variants(bvid,cid);
            CREATE TABLE IF NOT EXISTS chunks(variant TEXT NOT NULL REFERENCES variants(key) ON DELETE CASCADE,idx INTEGER NOT NULL,bytes INTEGER NOT NULL,accessed INTEGER NOT NULL,PRIMARY KEY(variant,idx));
            CREATE INDEX IF NOT EXISTS chunk_lru ON chunks(accessed);") .map_err(|_|"无法初始化播放缓存")?;
        let limit = std::fs::read(&config_path)
            .ok()
            .and_then(|v| serde_json::from_slice::<Config>(&v).ok())
            .map(|c| c.limit_bytes)
            .unwrap_or(DEFAULT_LIMIT)
            .min(10 * 1024 * 1024 * 1024);
        let cache = Self {
            root,
            root_id,
            config_path,
            connection: Mutex::new(c),
            activity: Mutex::new(CacheActivity::default()),
            file_revision: AtomicU64::new(0),
            limit: AtomicU64::new(limit),
            governance,
            generation: AtomicU64::new(0),
        };
        cache.evict()?;
        Ok(cache)
    }

    pub(crate) fn governance(&self) -> &StorageState {
        &self.governance
    }

    pub(crate) fn root_path(&self) -> PathBuf {
        self.root.clone()
    }
    pub fn enabled(&self) -> bool {
        self.limit.load(Ordering::Relaxed) > 0
    }
    pub fn total(&self, key: &str) -> Option<u64> {
        self.connection
            .lock()
            .ok()?
            .query_row("SELECT total FROM variants WHERE key=?1", [key], |r| {
                r.get(0)
            })
            .optional()
            .ok()
            .flatten()
    }
    fn path(&self, key: &str, index: u64) -> PathBuf {
        self.root.join(key).join(format!("{index}.chunk"))
    }
    fn check_root(&self) -> Result<(), String> {
        if cache_root_id(&self.root)? != self.root_id {
            return Err("播放缓存目录已变更，请重启应用后重试".into());
        }
        Ok(())
    }

    // Index keys are generated by Variant::new. Never interpret a damaged
    // index entry as a relative or absolute path when deleting files.
    fn removal_directory(&self, key: &str) -> Result<PathBuf, String> {
        if key.len() != 32 || !key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Err("播放缓存索引异常，已跳过清理".into());
        }
        let path = self.root.join(key);
        cache_directory_exists(&path).map_err(|_| "播放缓存目录异常，已跳过清理")?;
        Ok(path)
    }
    pub fn find(&self, track_id: &str, quality: u32) -> Option<Variant> {
        if !self.enabled() {
            return None;
        }
        let c = self.connection.lock().ok()?;
        c.query_row("SELECT key,bvid,cid,fingerprint,mime,total FROM variants WHERE track_id=?1 AND quality=?2 AND total>0 AND (?2!=0 OR lower(fingerprint) NOT LIKE '%|flac|%') AND EXISTS(SELECT 1 FROM chunks WHERE variant=variants.key) ORDER BY accessed DESC LIMIT 1",params![track_id,quality],|r|Ok(Variant{key:r.get(0)?,track_id:track_id.into(),bvid:r.get(1)?,cid:r.get(2)?,quality,fingerprint:r.get(3)?,mime:r.get(4)?,total:r.get(5)?})).optional().ok().flatten()
    }
    pub fn complete(&self, variant: &Variant) -> bool {
        variant.total > 0 && self.connection.lock().ok().and_then(|c| c.query_row(
            "SELECT COALESCE(SUM(bytes),0)=?2 AND COUNT(*)=?3 FROM chunks WHERE variant=?1",
            params![variant.key, variant.total, variant.total.div_ceil(CHUNK_SIZE)], |r| r.get::<_,bool>(0),
        ).ok()).unwrap_or(false)
    }
    /// Use a complete preferred representation, or another complete AAC
    /// representation. A newer partial variant must not shadow an older full one.
    pub fn find_complete(&self, track_id: &str, quality: u32) -> Option<Variant> {
        if !self.enabled() {
            return None;
        }
        let candidates =
            {
                let c = self.connection.lock().ok()?;
                let mut query = c
                    .prepare_cached(
                        "SELECT key,bvid,cid,quality,fingerprint,mime,total FROM variants
                 WHERE track_id=?1 AND total>0
                   AND (lower(fingerprint) NOT LIKE '%|flac|%' OR (?2!=0 AND quality=?2))
                   AND total=(SELECT COALESCE(SUM(bytes),0) FROM chunks WHERE variant=variants.key)
                   AND (total-1)/?3+1=(SELECT COUNT(*) FROM chunks WHERE variant=variants.key)
                 ORDER BY (quality=?2) DESC,accessed DESC,key",
                    )
                    .ok()?;
                let candidates = query
                    .query_map(params![track_id, quality, CHUNK_SIZE], |r| {
                        Ok(Variant {
                            key: r.get(0)?,
                            track_id: track_id.into(),
                            bvid: r.get(1)?,
                            cid: r.get(2)?,
                            quality: r.get(3)?,
                            fingerprint: r.get(4)?,
                            mime: r.get(5)?,
                            total: r.get(6)?,
                        })
                    })
                    .ok()?
                    .filter_map(Result::ok)
                    .collect::<Vec<_>>();
                let mut activity = self.activity.lock().ok()?;
                let revision = activity.removal_revision;
                candidates
                    .into_iter()
                    .map(|variant| {
                        let validation = activity.validation.entry(variant.key.clone()).or_insert(
                            FileValidation {
                                revision,
                                checked: false,
                            },
                        );
                        (variant, validation.revision, validation.checked)
                    })
                    .collect::<Vec<_>>()
            };
        candidates
            .into_iter()
            .find_map(|(variant, revision, checked)| {
                self.validate_files(&variant, revision, checked)
                    .then_some(variant)
            })
    }

    fn validate_files(&self, variant: &Variant, revision: u64, checked: bool) -> bool {
        let last = (variant.total - 1) / CHUNK_SIZE;
        let check = |idx| {
            let bytes = CHUNK_SIZE.min(variant.total - idx * CHUNK_SIZE);
            std::fs::metadata(self.path(&variant.key, idx))
                .is_ok_and(|m| m.is_file() && m.len() == bytes)
        };
        let valid = check(0) && (last == 0 || check(last)) && (checked || (1..last).all(check));
        let mut activity = self.activity.lock().unwrap();
        let Some(validation) = activity.validation.get_mut(&variant.key) else {
            return false;
        };
        // An eviction, clear or read miss invalidates only the affected scans.
        if validation.revision != revision {
            return false;
        }
        validation.checked = valid;
        valid
    }

    pub fn complete_track_ids(&self, quality: u32) -> Vec<String> {
        if !self.enabled() {
            return Vec::new();
        }
        let ids = (|| {
            let connection = self.connection.lock().ok()?;
            let mut query = connection
                .prepare("SELECT DISTINCT track_id FROM variants WHERE total>0")
                .ok()?;
            Some(
                query
                    .query_map([], |row| row.get::<_, String>(0))
                    .ok()?
                    .filter_map(Result::ok)
                    .collect::<Vec<_>>(),
            )
        })()
        .unwrap_or_default();
        ids.into_iter()
            .filter(|id| self.find_complete(id, quality).is_some())
            .collect()
    }
    pub fn read(&self, key: &str, index: u64) -> Option<Vec<u8>> {
        let (expected, revision, reader) = {
            let c = self.connection.lock().ok()?;
            let expected: u64 = c
                .prepare_cached("SELECT bytes FROM chunks WHERE variant=?1 AND idx=?2")
                .ok()?
                .query_row(params![key, index], |r| r.get(0))
                .optional()
                .ok()??;
            // Pin the file before releasing the index lock. A concurrent
            // clear must see either the reader or its recent playback mark.
            (
                expected,
                self.file_revision.load(Ordering::Relaxed),
                ChunkReadGuard::new(self, key, index)?,
            )
        };
        let bytes = std::fs::read(self.path(key, index))
            .ok()
            .filter(|v| v.len() as u64 == expected);
        if bytes.is_some()
            && let Ok(mut activity) = self.activity.lock()
        {
            activity
                .recent
                .insert((key.to_owned(), index), Instant::now());
        }
        drop(reader);
        if bytes.is_some()
            && self
                .activity
                .lock()
                .ok()?
                .touched
                .get(key)
                .is_some_and(|last| last.elapsed() < ACCESS_INTERVAL)
        {
            return bytes;
        }
        let mut c = self.connection.lock().ok()?;
        let mut activity = self.activity.lock().ok()?;
        if bytes.is_none() {
            activity.removed_chunk(key);
        }
        if revision != self.file_revision.load(Ordering::Relaxed) {
            // A concurrent writer may already have repaired this chunk.
            return bytes;
        }
        if bytes.is_some() {
            if !activity
                .touched
                .get(key)
                .is_some_and(|last| last.elapsed() < ACCESS_INTERVAL)
            {
                let updated = (|| -> rusqlite::Result<()> {
                    let tx = c.transaction()?;
                    let timestamp = now();
                    tx.execute(
                        "UPDATE variants SET accessed=?2 WHERE key=?1",
                        params![key, timestamp],
                    )?;
                    tx.execute(
                        "UPDATE chunks SET accessed=?3 WHERE variant=?1 AND idx=?2",
                        params![key, index, timestamp],
                    )?;
                    tx.commit()
                })();
                if updated.is_ok() {
                    activity.touched.insert(key.to_owned(), Instant::now());
                }
            }
        } else {
            let _ = c.execute(
                "DELETE FROM chunks WHERE variant=?1 AND idx=?2",
                params![key, index],
            );
        }
        bytes
    }
    pub(crate) fn write(
        &self,
        variant: &Variant,
        total: u64,
        index: u64,
        bytes: &[u8],
        generation: u64,
    ) -> Result<CacheWrite, String> {
        if !self.enabled() || generation != self.generation.load(Ordering::Acquire) {
            return Ok(CacheWrite::default());
        }
        if total == 0
            || index.saturating_mul(CHUNK_SIZE) >= total
            || bytes.len() as u64 != CHUNK_SIZE.min(total - index * CHUNK_SIZE)
        {
            return Err("缓存片段不完整".into());
        }
        let mut reservation =
            match self
                .governance
                .reserve(&self.root, bytes.len() as u64, WriteClass::Cache)
            {
                Ok(reservation) => reservation,
                Err(ReserveError::Skipped { .. }) => return Ok(CacheWrite::default()),
                Err(error) => return Err(reserve_error_message(error)),
            };
        let c = self.connection.lock().map_err(|_| "缓存正忙")?;
        if generation != self.generation.load(Ordering::Acquire) {
            return Ok(CacheWrite::default());
        }
        let old: Option<u64> = c
            .query_row(
                "SELECT total FROM variants WHERE key=?1",
                [&variant.key],
                |r| r.get(0),
            )
            .optional()
            .map_err(|_| "无法读取缓存索引")?;
        if old.is_some_and(|old| old != total) {
            return Err("缓存音源已变化，请重新播放".into());
        }
        let directory = self.root.join(&variant.key);
        std::fs::create_dir_all(&directory).map_err(|error| {
            self.governance.record_io_error(&self.root, &error);
            cache_io_message(&error, "无法创建播放缓存")
        })?;
        let path = self.path(&variant.key, index);
        let temporary = directory.join(format!("{index}.tmp"));
        if let Err(error) = std::fs::write(&temporary, bytes) {
            let _ = std::fs::remove_file(&temporary);
            self.governance.record_io_error(&self.root, &error);
            return Err(cache_io_message(&error, "无法保存播放缓存"));
        }
        reservation.consume(bytes.len() as u64);
        if let Err(error) = std::fs::rename(&temporary, &path) {
            let _ = std::fs::remove_file(&temporary);
            self.governance.record_io_error(&self.root, &error);
            return Err(cache_io_message(&error, "无法保存播放缓存"));
        }
        self.file_revision.fetch_add(1, Ordering::Relaxed);
        c.execute("INSERT INTO variants(key,track_id,bvid,cid,quality,fingerprint,mime,total,accessed) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9) ON CONFLICT(key) DO UPDATE SET accessed=excluded.accessed",params![variant.key,variant.track_id,variant.bvid,variant.cid,variant.quality,variant.fingerprint,variant.mime,total,now()]).map_err(|_|"无法保存缓存索引")?;
        c.execute("INSERT INTO chunks(variant,idx,bytes,accessed) VALUES(?1,?2,?3,?4) ON CONFLICT(variant,idx) DO UPDATE SET bytes=excluded.bytes,accessed=excluded.accessed",params![variant.key,index,bytes.len(),now()]).map_err(|_|"无法保存缓存索引")?;
        let evicted = self.evict_locked(&c)?;
        Ok(CacheWrite {
            stored: true,
            evicted,
        })
    }
    fn evict(&self) -> Result<(), String> {
        let c = self.connection.lock().map_err(|_| "缓存正忙")?;
        self.evict_locked(&c).map(|_| ())
    }
    fn evict_locked(&self, c: &Connection) -> Result<bool, String> {
        let used: u64 = c
            .query_row("SELECT COALESCE(SUM(bytes),0) FROM chunks", [], |r| {
                r.get(0)
            })
            .map_err(|_| "无法读取缓存大小")?;
        let limit = self.limit.load(Ordering::Relaxed);
        self.reclaim_locked(c, used.saturating_sub(limit))
            .map(|(_, evicted)| evicted)
    }

    // Scan the LRU once. A damaged entry must not prevent other tracks from
    // playing or make the cache unavailable on the next application start.
    fn reclaim_locked(&self, c: &Connection, needed: u64) -> Result<(u64, bool), String> {
        let freed = if needed > 0 {
            self.remove_old_chunks(c, needed)?
        } else {
            0
        };
        let empty:Vec<String>=c.prepare("SELECT key FROM variants WHERE NOT EXISTS(SELECT 1 FROM chunks WHERE variant=variants.key)").and_then(|mut s|s.query_map([],|r|r.get(0))?.collect()).map_err(|_|"无法清理缓存索引")?;
        let evicted = !empty.is_empty();
        if evicted {
            self.check_root()?;
        }
        for key in empty {
            let mut activity = self.activity.lock().unwrap();
            activity.touched.remove(&key);
            activity.recent.retain(|(variant, _), _| variant != &key);
            drop(activity);
            if let Ok(directory) = self.removal_directory(&key) {
                let _ = fs::remove_dir(directory);
            }
            c.execute("DELETE FROM variants WHERE key=?1", [key])
                .map_err(|_| "无法清理缓存索引")?;
        }
        Ok((freed, evicted))
    }

    /// Reclaims only rebuildable chunks that have no active reader and are
    /// not part of a recently touched variant. Returns bytes actually removed.
    fn remove_old_chunks(&self, c: &Connection, needed: u64) -> Result<u64, String> {
        self.check_root()?;
        let candidates: Vec<(String, u64, u64)> = c
            .prepare(
                "SELECT variant,idx,bytes FROM chunks
                 JOIN variants ON variants.key=chunks.variant
                 ORDER BY variants.accessed,
                          CASE WHEN idx=0 OR idx=(total-1)/?1 THEN 1 ELSE 0 END,
                          chunks.accessed",
            )
            .and_then(|mut statement| {
                statement
                    .query_map([CHUNK_SIZE], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                    .collect()
            })
            .map_err(|_| "无法清理旧缓存")?;
        let mut freed = 0u64;
        for (key, index, size) in candidates {
            if freed >= needed {
                break;
            }
            if self.activity.lock().unwrap().protected(&key, index) {
                continue;
            }
            let Ok(directory) = self.removal_directory(&key) else {
                continue;
            };
            if remove_chunk(&directory, index, size).is_err() {
                continue;
            }
            self.activity.lock().unwrap().removed_chunk(&key);
            self.file_revision.fetch_add(1, Ordering::Relaxed);
            c.execute(
                "DELETE FROM chunks WHERE variant=?1 AND idx=?2",
                params![key, index],
            )
            .map_err(|_| "无法清理缓存索引")?;
            freed = freed.saturating_add(size);
        }
        Ok(freed)
    }
    pub fn invalidate(&self, key: &str, generation: u64) -> bool {
        self.connection.lock().is_ok_and(|c| {
            if generation != self.generation.load(Ordering::Acquire) || self.check_root().is_err() {
                return false;
            }
            {
                let mut activity = self.activity.lock().unwrap();
                activity.removed_chunk(key);
                activity.touched.remove(key);
            }
            self.file_revision.fetch_add(1, Ordering::Relaxed);
            self.remove_variant(&c, key).is_ok_and(|removed| removed)
        })
    }

    // Only remove indexed chunks. A cache directory may also contain an
    // unrelated file, a foreign subtree, or a changed file at a known name.
    fn remove_variant(&self, c: &Connection, key: &str) -> Result<bool, String> {
        let directory = self.removal_directory(key)?;
        let index_error = "无法清理缓存索引";
        let chunks: Vec<(u64, u64)> = c
            .prepare_cached("SELECT idx,bytes FROM chunks WHERE variant=?1")
            .and_then(|mut query| {
                query
                    .query_map([key], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect()
            })
            .map_err(|_| index_error)?;
        let mut error = None;
        let mut removed = Vec::new();
        for (index, size) in chunks {
            match remove_chunk(&directory, index, size) {
                Ok(()) => removed.push(index),
                Err(message) => error = Some(message),
            }
        }
        if let Some(error) = error {
            // A partial failure must not leave successfully deleted files
            // counted as present, or a failed removal silently untracked.
            let mut delete = c
                .prepare_cached("DELETE FROM chunks WHERE variant=?1 AND idx=?2")
                .map_err(|_| index_error)?;
            for index in removed {
                delete
                    .execute(params![key, index])
                    .map_err(|_| index_error)?;
            }
            return Err(error);
        }
        let _ = fs::remove_dir(directory);
        c.prepare_cached("DELETE FROM variants WHERE key=?1")
            .and_then(|mut delete| delete.execute([key]))
            .map(|deleted| deleted == 1)
            .map_err(|_| index_error.into())
    }
    // Callers already hold the profile database lock. Keep the cache index
    // stable until subtitle pruning has committed.
    pub(crate) fn with_subtitle_sources<T>(
        &self,
        use_sources: impl FnOnce(SubtitleSources) -> T,
    ) -> Result<T, String> {
        let c = self.connection.lock().map_err(|_| "缓存正忙")?;
        let sources = (|| -> rusqlite::Result<_> {
            let mut q = c.prepare("SELECT key,bvid,cid FROM variants")?;
            let mut sources = SubtitleSources::new();
            for variant in
                q.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get(1)?, r.get(2)?)))?
            {
                let (key, bvid, cid) = variant?;
                if self.has_chunk_file(&c, &key)? {
                    sources.insert((bvid, cid));
                }
            }
            Ok(sources)
        })()
        .map_err(|_| "无法读取缓存索引")?;
        Ok(use_sources(sources))
    }

    pub(crate) fn has_subtitle_source(&self, bvid: &str, cid: i64) -> bool {
        let found = || -> Option<bool> {
            let c = self.connection.lock().ok()?;
            let mut query = c
                .prepare_cached("SELECT key FROM variants WHERE bvid=?1 AND cid=?2")
                .ok()?;
            for key in query
                .query_map(params![bvid, cid], |row| row.get::<_, String>(0))
                .ok()?
            {
                if self.has_chunk_file(&c, &key.ok()?).ok()? {
                    return Some(true);
                }
            }
            Some(false)
        };
        found().unwrap_or(false)
    }

    fn has_chunk_file(&self, c: &Connection, key: &str) -> rusqlite::Result<bool> {
        let mut chunks = c.prepare_cached("SELECT idx,bytes FROM chunks WHERE variant=?1")?;
        for chunk in chunks.query_map([key], |r| Ok((r.get::<_, u64>(0)?, r.get::<_, u64>(1)?)))? {
            let (index, bytes) = chunk?;
            if std::fs::metadata(self.path(key, index))
                .is_ok_and(|file| file.is_file() && file.len() == bytes)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub fn status(&self) -> Result<CacheStatus, String> {
        let c = self.connection.lock().map_err(|_| "缓存正忙")?;
        let used = c
            .query_row("SELECT COALESCE(SUM(bytes),0) FROM chunks", [], |r| {
                r.get(0)
            })
            .map_err(|_| "无法读取缓存大小")?;
        let tracks = c
            .query_row("SELECT COUNT(DISTINCT track_id) FROM variants", [], |r| {
                r.get(0)
            })
            .map_err(|_| "无法读取缓存索引")?;
        let complete=c.query_row("SELECT COUNT(DISTINCT track_id) FROM variants WHERE total>0 AND total=(SELECT COALESCE(SUM(bytes),0) FROM chunks WHERE variant=variants.key) AND (total-1)/?1+1=(SELECT COUNT(*) FROM chunks WHERE variant=variants.key)",[CHUNK_SIZE],|r|r.get(0)).map_err(|_|"无法读取缓存索引")?;
        Ok(CacheStatus {
            limit_bytes: self.limit.load(Ordering::Relaxed),
            used_bytes: used,
            tracks,
            complete_tracks: complete,
        })
    }
    pub fn set_limit(&self, megabytes: u64) -> Result<CacheStatus, String> {
        if megabytes > 10240 {
            return Err("缓存上限不能超过 10 GB".into());
        }
        let bytes = megabytes * 1024 * 1024;
        if let Some(parent) = self.config_path.parent() {
            std::fs::create_dir_all(parent).map_err(|_| "无法保存缓存设置")?
        }
        let temporary = self.config_path.with_extension("tmp");
        std::fs::write(
            &temporary,
            serde_json::to_vec(&Config { limit_bytes: bytes }).unwrap(),
        )
        .map_err(|_| "无法保存缓存设置")?;
        std::fs::rename(&temporary, &self.config_path).map_err(|_| "无法保存缓存设置")?;
        self.limit.store(bytes, Ordering::Relaxed);
        self.evict()?;
        self.status()
    }
    #[cfg(test)]
    pub fn clear(&self) -> Result<CacheStatus, String> {
        self.clear_except(None)
    }

    pub fn clear_except(&self, playing_track_id: Option<&str>) -> Result<CacheStatus, String> {
        {
            let mut c = self.connection.lock().map_err(|_| "缓存正忙")?;
            self.check_root()?;
            check_index_paths(&self.root)?;
            let tx = c
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(|_| "无法锁定播放缓存")?;
            let keys: Vec<String> = tx
                .prepare("SELECT key FROM variants WHERE ?1 IS NULL OR track_id <> ?1")
                .and_then(|mut s| s.query_map([playing_track_id], |r| r.get(0))?.collect())
                .map_err(|_| "无法读取播放缓存索引")?;
            self.generation.fetch_add(1, Ordering::AcqRel);
            self.file_revision.fetch_add(1, Ordering::Relaxed);
            let protected: HashSet<String> = {
                let mut activity = self.activity.lock().unwrap();
                // Keep the entire representation, including any upcoming
                // offline blocks. The track may change during the command.
                activity
                    .recent
                    .retain(|_, at| at.elapsed() < ACCESS_INTERVAL);
                let protected = activity
                    .readers
                    .keys()
                    .chain(activity.recent.keys())
                    .map(|(key, _)| key.clone())
                    .collect();
                activity.validation.clear();
                activity.touched.clear();
                activity.removal_revision += 1;
                protected
            };
            let mut error = None;
            for key in keys {
                if !protected.contains(&key)
                    && let Err(message) = self.remove_variant(&tx, &key)
                {
                    error = Some(message);
                }
            }
            tx.commit().map_err(|_| "无法清理缓存索引")?;
            c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
                .map_err(|_| "无法清理缓存索引")?;
            if let Some(error) = error {
                return Err(error);
            }
        }
        self.status()
    }
}

impl StorageReclaimer for PlaybackCache {
    fn storage_path(&self) -> Option<PathBuf> {
        Some(self.root.clone())
    }

    fn reclaim(&self, needed: u64) -> u64 {
        let Ok(connection) = self.connection.lock() else {
            return 0;
        };
        self.reclaim_locked(&connection, needed)
            .map_or(0, |(freed, _)| freed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    pub(super) fn fixture() -> (PathBuf, PlaybackCache, Variant) {
        let root = std::env::temp_dir().join(format!("bilimusic-cache-{}", uuid::Uuid::new_v4()));
        let cache = PlaybackCache::open(root.join("media"), root.join("config.json")).unwrap();
        let variant = Variant::new(
            "bilibili:BVtest:42",
            "BVtest",
            42,
            0,
            &super::super::providers::bilibili::PlaybackSource {
                quality_id: 30280,
                audio_url: "https://cdn.example/audio.m4s?token=secret".into(),
                backup_urls: vec![],
                mime_type: "audio/mp4".into(),
                codecs: "mp4a.40.2".into(),
                bandwidth: 128000,
            },
        );
        (root, cache, variant)
    }
    #[test]
    fn clearing_playback_cache_preserves_library_history_and_user_downloads() {
        let (root, cache, variant) = fixture();
        let database = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&database).unwrap();
        let download_root = std::env::temp_dir().join(format!(
            "bilimusic-r13-cache-clear-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&download_root).unwrap();
        let download_file = download_root.join("song.m4a");
        std::fs::write(&download_file, b"user audio").unwrap();
        let download_path = download_file.to_string_lossy().into_owned();
        let track = &variant.track_id;
        database
            .execute(
                "INSERT INTO source_items(id,provider,bvid,cid) VALUES(?1,'bilibili',?2,?3)",
                params![track, variant.bvid, variant.cid],
            )
            .unwrap();
        database
            .execute(
                "INSERT INTO tracks(id,source_item_id,title) VALUES(?1,?1,'Track')",
                [track],
            )
            .unwrap();
        database
            .execute("INSERT INTO play_history(track_id) VALUES(?1)", [track])
            .unwrap();
        database
            .execute(
                "INSERT INTO metadata_overrides(track_id,title) VALUES(?1,'Edit')",
                [track],
            )
            .unwrap();
        database
            .execute(
                "INSERT INTO lyrics(track_id,provider,raw_text,parsed_json) VALUES(?1,'netease','Words','[]')",
                [track],
            )
            .unwrap();
        database
            .execute(
                "INSERT INTO downloads(id,track_id,target_path,status) VALUES('download',?1,?2,'completed')",
                params![track, download_path],
            )
            .unwrap();
        cache.write(&variant, 8, 0, &[7; 8], 0).unwrap();
        assert_eq!(cache.clear().unwrap().used_bytes, 0);
        let count = |sql: &str| {
            database
                .query_row(sql, [], |row| row.get::<_, i64>(0))
                .unwrap()
        };
        assert_eq!(count("SELECT COUNT(*) FROM play_history"), 1);
        assert_eq!(count("SELECT COUNT(*) FROM metadata_overrides"), 1);
        assert_eq!(count("SELECT COUNT(*) FROM lyrics"), 1);
        assert_eq!(count("SELECT COUNT(*) FROM downloads"), 1);
        assert_eq!(
            std::fs::read(&download_file).unwrap(),
            b"user audio".to_vec()
        );
        std::fs::remove_dir_all(&download_root).unwrap();
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn clear_protects_the_whole_playing_recent_and_in_flight_audio() {
        let (root, cache, playing) = fixture();
        let another = |name: &str| Variant {
            track_id: name.into(),
            key: format!("{:x}", md5::compute(name)),
            ..playing.clone()
        };
        let recent = another("recent");
        let reading = another("reading");
        let idle = another("idle");
        let bytes = vec![1; CHUNK_SIZE as usize];
        for variant in [&playing, &recent, &reading, &idle] {
            cache.write(variant, CHUNK_SIZE + 1, 0, &bytes, 0).unwrap();
            cache.write(variant, CHUNK_SIZE + 1, 1, &[9], 0).unwrap();
        }
        let reader = ChunkReadGuard::new(&cache, &reading.key, 0).unwrap();
        assert_eq!(cache.read(&recent.key, 0).unwrap(), bytes);
        let status = cache.clear_except(Some(&playing.track_id)).unwrap();
        assert_eq!(status.complete_tracks, 3);
        assert_eq!(status.used_bytes, (CHUNK_SIZE + 1) * 3);
        assert!(!cache.root.join(&idle.key).exists());
        for protected in [&playing, &recent, &reading] {
            assert!(cache.find_complete(&protected.track_id, 0).is_some());
            assert_eq!(cache.read(&protected.key, 1).unwrap(), [9]);
        }
        drop(reader);
        cache.activity.lock().unwrap().recent.clear();
        assert_eq!(cache.clear().unwrap().used_bytes, 0);
        drop(cache);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn clear_only_unlinks_indexed_regular_chunks_and_accounts_for_partial_failure() {
        let (root, cache, variant) = fixture();
        let bytes = vec![1; CHUNK_SIZE as usize];
        cache.write(&variant, CHUNK_SIZE + 1, 0, &bytes, 0).unwrap();
        cache.write(&variant, CHUNK_SIZE + 1, 1, &[1], 0).unwrap();
        let directory = cache.root.join(&variant.key);
        let replaced = cache.path(&variant.key, 1);
        fs::write(&replaced, b"replacement").unwrap();
        let unrelated = directory.join("music/notes.txt");
        fs::create_dir(directory.join("music")).unwrap();
        fs::write(&unrelated, b"notes").unwrap();
        let orphan = cache.path(&variant.key, 7);
        fs::write(&orphan, b"unindexed").unwrap();

        assert!(cache.clear().is_err());
        assert_eq!(cache.status().unwrap().used_bytes, 1);
        assert!(!cache.path(&variant.key, 0).exists());
        assert_eq!(fs::read(&replaced).unwrap(), b"replacement");
        fs::remove_file(replaced).unwrap();
        assert_eq!(cache.clear().unwrap().used_bytes, 0);
        assert_eq!(fs::read(unrelated).unwrap(), b"notes");
        assert_eq!(fs::read(orphan).unwrap(), b"unindexed");
        drop(cache);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn startup_eviction_skips_a_replaced_chunk_and_continues_with_valid_files() {
        let (root, cache, variant) = fixture();
        let bytes = vec![1; CHUNK_SIZE as usize];
        for index in 0..3 {
            cache
                .write(&variant, 3 * CHUNK_SIZE, index, &bytes, 0)
                .unwrap();
        }
        // The middle chunk is first in eviction order.
        let replaced = cache.path(&variant.key, 1);
        fs::write(&replaced, b"keep").unwrap();
        fs::write(
            &cache.config_path,
            serde_json::to_vec(&Config {
                limit_bytes: CHUNK_SIZE,
            })
            .unwrap(),
        )
        .unwrap();
        drop(cache);
        let reopened = PlaybackCache::open(root.join("media"), root.join("config.json")).unwrap();
        assert_eq!(fs::read(replaced).unwrap(), b"keep");
        assert_eq!(reopened.status().unwrap().used_bytes, CHUNK_SIZE);
        for index in [0, 2] {
            assert!(!reopened.path(&variant.key, index).exists());
        }
        drop(reopened);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn damaged_index_keys_never_select_foreign_files() {
        let (root, cache, _) = fixture();
        let foreign = root.join("downloads");
        fs::create_dir(&foreign).unwrap();
        fs::write(foreign.join("0.chunk"), b"song").unwrap();
        for key in ["../downloads", foreign.to_str().unwrap(), "invalid"] {
            let c = cache.connection.lock().unwrap();
            c.execute(
                "INSERT INTO variants VALUES (?1, 't', 'BV', 1, 0, 'fp', 'm', 4, 0)",
                [key],
            )
            .unwrap();
            c.execute("INSERT INTO chunks VALUES (?1, 0, 4, 0)", [key])
                .unwrap();
        }
        assert!(cache.clear().is_err());
        assert_eq!(cache.status().unwrap().used_bytes, 12);
        assert!(!cache.invalidate("../downloads", cache.generation.load(Ordering::Acquire)));
        assert_eq!(fs::read(foreign.join("0.chunk")).unwrap(), b"song");
        drop(cache);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn cache_does_not_open_an_index_in_a_redirected_location() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let foreign = tmp.path().join("downloads");
        let root = tmp.path().join("media");
        let config = tmp.path().join("config.json");
        fs::create_dir(&foreign).unwrap();
        symlink(&foreign, &root).unwrap();
        assert!(PlaybackCache::open(root.clone(), config.clone()).is_err());
        assert!(PlaybackCache::open(root.join("cache"), config.clone()).is_err());
        assert_eq!(fs::read_dir(&foreign).unwrap().count(), 0);
        fs::remove_file(&root).unwrap();
        fs::create_dir(&root).unwrap();
        let original = foreign.join("database");
        fs::write(&original, b"original").unwrap();
        symlink(&original, root.join("index.sqlite3")).unwrap();
        assert!(PlaybackCache::open(root, config).is_err());
        assert_eq!(fs::read(original).unwrap(), b"original");
    }

    #[cfg(unix)]
    #[test]
    fn clear_rejects_replaced_root_and_redirected_variant_or_file() {
        use std::os::unix::fs::symlink;
        let (root, cache, variant) = fixture();
        cache.write(&variant, 4, 0, b"data", 0).unwrap();
        let directory = cache.root.join(&variant.key);
        let chunk = cache.path(&variant.key, 0);
        let original = root.join("original");
        fs::rename(&cache.root, &original).unwrap();
        fs::create_dir_all(&directory).unwrap();
        fs::write(&chunk, b"song").unwrap();
        assert!(cache.clear().is_err());
        assert_eq!(fs::read(&chunk).unwrap(), b"song");
        let external = root.join("other");
        fs::rename(&cache.root, &external).unwrap();
        symlink(&external, &cache.root).unwrap();
        assert!(cache.clear().is_err());
        fs::remove_file(&cache.root).unwrap();
        fs::rename(original, &cache.root).unwrap();

        let song = external.join(&variant.key).join("0.chunk");
        fs::remove_file(&chunk).unwrap();
        fs::remove_dir(&directory).unwrap();
        symlink(external.join(&variant.key), &directory).unwrap();
        assert!(cache.clear().is_err());
        assert!(directory.is_symlink());
        fs::remove_file(&directory).unwrap();
        fs::create_dir(&directory).unwrap();
        symlink(&song, &chunk).unwrap();
        assert!(cache.clear().is_err());
        assert!(chunk.is_symlink());
        fs::remove_file(&chunk).unwrap();
        fs::hard_link(&song, &chunk).unwrap();
        assert!(cache.clear().is_err());
        assert_eq!(fs::read(&chunk).unwrap(), b"song");
        assert_eq!(fs::read(song).unwrap(), b"song");
        drop(cache);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn automatic_playback_does_not_reuse_legacy_hires_chunks() {
        let (root, cache, aac) = fixture();
        let source = super::super::providers::bilibili::PlaybackSource {
            quality_id: 30251,
            audio_url: "https://cdn.example/hires.m4s".into(),
            backup_urls: vec![],
            mime_type: "audio/mp4".into(),
            codecs: "fLaC".into(),
            bandwidth: 1500000,
        };
        let automatic = Variant::new(&aac.track_id, &aac.bvid, aac.cid, 0, &source);
        cache.write(&automatic, 8, 0, &[7; 8], 0).unwrap();
        assert!(cache.find(&aac.track_id, 0).is_none());
        let explicit = Variant::new(&aac.track_id, &aac.bvid, aac.cid, 30251, &source);
        cache.write(&explicit, 8, 0, &[7; 8], 0).unwrap();
        assert_eq!(cache.find(&aac.track_id, 30251).unwrap().key, explicit.key);
        cache.write(&aac, 8, 0, &[7; 8], 0).unwrap();
        assert_eq!(cache.find(&aac.track_id, 0).unwrap().key, aac.key);
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn offline_ignores_newer_partial_representations_and_missing_files_after_restart() {
        let (root, cache, full) = fixture();
        let partial = Variant {
            key: "partial".into(),
            quality: 30280,
            ..full.clone()
        };
        cache.write(&full, 9, 0, &[9; 9], 0).unwrap();
        cache
            .write(
                &partial,
                CHUNK_SIZE + 1,
                0,
                &vec![1; CHUNK_SIZE as usize],
                0,
            )
            .unwrap();
        drop(cache);
        let cache = PlaybackCache::open(root.join("media"), root.join("config.json")).unwrap();
        assert_eq!(
            cache.find_complete(&full.track_id, 30280).unwrap().key,
            full.key
        );
        assert_eq!(cache.complete_track_ids(30280), vec![full.track_id.clone()]);
        std::fs::remove_file(cache.path(&full.key, 0)).unwrap();
        assert!(cache.complete_track_ids(30280).is_empty());
        assert!(cache.find_complete(&full.track_id, 30280).is_none());
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn survives_restart_and_rejects_incomplete_or_changed_chunks() {
        let (root, cache, variant) = fixture();
        let bytes = vec![7; CHUNK_SIZE as usize];
        assert!(
            cache
                .write(&variant, CHUNK_SIZE + 8, 0, &bytes[..17], 0)
                .is_err()
        );
        assert_eq!(cache.status().unwrap().used_bytes, 0);
        cache.write(&variant, CHUNK_SIZE + 8, 0, &bytes, 0).unwrap();
        assert!(!cache.complete(&cache.find(&variant.track_id, variant.quality).unwrap()));
        cache
            .write(&variant, CHUNK_SIZE + 8, 1, &[9; 8], 0)
            .unwrap();
        assert!(cache.complete(&cache.find(&variant.track_id, variant.quality).unwrap()));
        assert!(
            cache
                .write(&variant, CHUNK_SIZE + 9, 1, &[9; 9], 0)
                .is_err()
        );
        assert_eq!(cache.status().unwrap().complete_tracks, 1);
        cache.set_limit(1).unwrap();
        drop(cache);
        let cache = PlaybackCache::open(root.join("media"), root.join("config.json")).unwrap();
        assert_eq!(cache.status().unwrap().limit_bytes, 1024 * 1024);
        assert_eq!(
            cache.find(&variant.track_id, 0).unwrap().total,
            CHUNK_SIZE + 8
        );
        assert_eq!(cache.read(&variant.key, 0).unwrap(), bytes);
        assert!(cache.find(&variant.track_id, 30280).is_none());
        std::fs::remove_file(cache.path(&variant.key, 1)).unwrap();
        assert!(cache.read(&variant.key, 1).is_none());
        assert_eq!(cache.status().unwrap().used_bytes, CHUNK_SIZE);
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn eviction_protects_headers_and_recent_chunks_and_clear_blocks_old_writes() {
        let (root, cache, variant) = fixture();
        cache.set_limit(1).unwrap();
        let bytes = vec![7; CHUNK_SIZE as usize];
        for index in 0..4 {
            cache
                .write(&variant, CHUNK_SIZE * 8, index, &bytes, 0)
                .unwrap();
        }
        {
            // Make the eviction order deterministic without timing-dependent sleeps.
            let c = cache.connection.lock().unwrap();
            c.execute("UPDATE chunks SET accessed=idx+1", []).unwrap();
        }
        cache.read(&variant.key, 1).unwrap();
        cache.write(&variant, CHUNK_SIZE * 8, 4, &bytes, 0).unwrap();
        assert!(cache.read(&variant.key, 0).is_some());
        assert!(cache.read(&variant.key, 1).is_some());
        assert!(cache.read(&variant.key, 2).is_none());
        assert_eq!(cache.status().unwrap().used_bytes, 1024 * 1024);
        cache.activity.lock().unwrap().recent.clear();
        assert_eq!(cache.clear().unwrap().used_bytes, 0);
        cache.write(&variant, CHUNK_SIZE * 8, 0, &bytes, 0).unwrap();
        assert_eq!(cache.status().unwrap().used_bytes, 0);
        cache.write(&variant, CHUNK_SIZE * 8, 0, &bytes, 1).unwrap();
        assert_eq!(cache.status().unwrap().used_bytes, CHUNK_SIZE);
        assert_eq!(cache.set_limit(0).unwrap().used_bytes, 0);
        assert!(cache.find(&variant.track_id, 0).is_none());
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn hot_reads_throttle_access_writes_per_variant() {
        let (root, cache, variant) = fixture();
        let bytes = vec![7; CHUNK_SIZE as usize];
        cache.write(&variant, CHUNK_SIZE + 8, 0, &bytes, 0).unwrap();
        cache
            .write(&variant, CHUNK_SIZE + 8, 1, &[9; 8], 0)
            .unwrap();
        let changes = || cache.connection.lock().unwrap().total_changes();
        let initial = changes();
        assert_eq!(cache.read(&variant.key, 0).unwrap(), bytes);
        assert_eq!(changes(), initial + 2);
        for _ in 0..20 {
            assert_eq!(cache.read(&variant.key, 1).unwrap(), [9; 8]);
        }
        assert_eq!(changes(), initial + 2);

        cache
            .activity
            .lock()
            .unwrap()
            .touched
            .insert(variant.key.clone(), Instant::now() - ACCESS_INTERVAL);
        assert!(cache.read(&variant.key, 1).is_some());
        assert_eq!(changes(), initial + 4);
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn complete_file_validation_is_reused_and_a_missed_read_invalidates_it() {
        let (root, cache, variant) = fixture();
        let total = 2 * CHUNK_SIZE + 1;
        let block = vec![7; CHUNK_SIZE as usize];
        cache.write(&variant, total, 0, &block, 0).unwrap();
        cache.write(&variant, total, 1, &block, 0).unwrap();
        cache.write(&variant, total, 2, &[9], 0).unwrap();
        let middle = cache.path(&variant.key, 1);
        std::fs::remove_file(&middle).unwrap();
        let find = || cache.find_complete(&variant.track_id, variant.quality);
        assert!(find().is_none(), "cold validation checks interior chunks");
        std::fs::write(&middle, &block).unwrap();
        assert!(find().is_some());

        std::fs::remove_file(&middle).unwrap();
        assert!(find().is_some(), "warm validation reuses the interior scan");
        assert_eq!(
            cache.complete_track_ids(variant.quality),
            std::slice::from_ref(&variant.track_id)
        );
        assert!(cache.read(&variant.key, 1).is_none());
        assert!(
            !cache
                .activity
                .lock()
                .unwrap()
                .validation
                .contains_key(&variant.key)
        );
        assert!(find().is_none());

        cache.write(&variant, total, 1, &block, 0).unwrap();
        assert!(find().is_some());
        assert!(cache.invalidate(&variant.key, 0));
        assert!(find().is_none());
        assert!(cache.activity.lock().unwrap().validation.is_empty());
        assert!(cache.activity.lock().unwrap().touched.is_empty());
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn signed_url_refresh_keeps_identity_but_quality_and_representation_do_not() {
        let (root, cache, variant) = fixture();
        let source = super::super::providers::bilibili::PlaybackSource {
            quality_id: 30280,
            audio_url: "https://backup.example/audio.m4s?token=different".into(),
            backup_urls: vec![],
            mime_type: "audio/mp4".into(),
            codecs: "mp4a.40.2".into(),
            bandwidth: 128000,
        };
        assert_eq!(
            Variant::new(&variant.track_id, "BVtest", 42, 0, &source).key,
            variant.key
        );
        assert_ne!(
            Variant::new(&variant.track_id, "BVtest", 42, 30280, &source).key,
            variant.key
        );
        assert_ne!(
            Variant::new(
                &variant.track_id,
                "BVtest",
                42,
                0,
                &super::super::providers::bilibili::PlaybackSource {
                    bandwidth: 256000,
                    ..source
                }
            )
            .key,
            variant.key
        );
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }

    fn test_variant() -> Variant {
        Variant::new(
            "bilibili:BVtest:42",
            "BVtest",
            42,
            0,
            &super::super::providers::bilibili::PlaybackSource {
                quality_id: 30280,
                audio_url: "https://cdn.example/audio.m4s?token=secret".into(),
                backup_urls: vec![],
                mime_type: "audio/mp4".into(),
                codecs: "mp4a.40.2".into(),
                bandwidth: 128000,
            },
        )
    }

    fn governed_cache(
        available: Arc<std::sync::atomic::AtomicU64>,
        thresholds: crate::infrastructure::storage_governance::StorageThresholds,
    ) -> (PathBuf, Arc<PlaybackCache>, StorageState) {
        let root = std::env::temp_dir().join(format!(
            "bilimusic-cache-governance-{}",
            uuid::Uuid::new_v4()
        ));
        let probe_available = available.clone();
        let state = StorageState::with_probe(
            crate::infrastructure::storage_governance::VolumeSpaceCache::new(Duration::from_secs(
                5,
            )),
            thresholds,
            Arc::new(move |_: &std::path::Path| {
                Ok(crate::infrastructure::storage_governance::VolumeSpace {
                    total_bytes: 10_000_000,
                    available_bytes: probe_available.load(std::sync::atomic::Ordering::Relaxed),
                    volume_id: "vol-a".into(),
                })
            }),
        );
        let cache = Arc::new(
            PlaybackCache::open_with_storage(
                root.join("media"),
                root.join("config.json"),
                state.clone(),
            )
            .unwrap(),
        );
        state.register_reclaimer(cache.clone());
        (root, cache, state)
    }

    fn small_cache_thresholds() -> crate::infrastructure::storage_governance::StorageThresholds {
        crate::infrastructure::storage_governance::StorageThresholds {
            warning_min_bytes: 10_000,
            warning_percent: 0,
            warning_max_bytes: 10_000,
            danger_min_bytes: 2_000,
            danger_percent: 0,
            danger_max_bytes: 2_000,
        }
    }

    #[test]
    fn low_space_skips_cache_writes_and_prefetch_but_keeps_manual_user_writes() {
        let available = Arc::new(std::sync::atomic::AtomicU64::new(9_000));
        let (root, cache, state) = governed_cache(available, small_cache_thresholds());
        let variant = test_variant();
        let result = cache.write(&variant, 8, 0, &[7; 8], 0).unwrap();
        assert!(!result.stored);
        assert_eq!(cache.status().unwrap().used_bytes, 0);
        assert!(!cache.path(&variant.key, 0).exists());
        assert!(!state.prefetch_allowed(&cache.root_path()));
        let manual = state
            .reserve(
                &root.join("downloads/song.m4a"),
                1_000,
                WriteClass::UserData,
            )
            .expect("manual download may use the warning band");
        assert_eq!(state.reserved_bytes_on(&cache.root_path()), 1_000);
        assert_eq!(
            state.reserved_bytes_on(&root.join("downloads/song.m4a")),
            1_000
        );
        drop(manual);
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reclaim_skips_active_readers_and_recent_chunks_then_removes_them() {
        let available = Arc::new(std::sync::atomic::AtomicU64::new(9_000_000));
        let (root, cache, _state) = governed_cache(available, small_cache_thresholds());
        let variant = test_variant();
        let total = CHUNK_SIZE * 2 + 1;
        let block = vec![7; CHUNK_SIZE as usize];
        cache.write(&variant, total, 0, &block, 0).unwrap();
        cache.write(&variant, total, 1, &block, 0).unwrap();
        cache.write(&variant, total, 2, &[9], 0).unwrap();
        assert_eq!(cache.read(&variant.key, 1).unwrap(), block);
        cache.activity.lock().unwrap().recent.clear();
        let reader = ChunkReadGuard::new(&cache, &variant.key, 1).unwrap();
        let freed = StorageReclaimer::reclaim(&*cache, CHUNK_SIZE);
        assert!(freed >= CHUNK_SIZE);
        assert!(cache.path(&variant.key, 1).exists());
        assert_eq!(cache.read(&variant.key, 1).unwrap(), block);
        drop(reader);
        cache.activity.lock().unwrap().recent.clear();
        let freed = StorageReclaimer::reclaim(&*cache, CHUNK_SIZE);
        assert!(freed >= CHUNK_SIZE);
        assert!(!cache.path(&variant.key, 1).exists());
        assert!(cache.status().unwrap().used_bytes < CHUNK_SIZE * 2 + 1);
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_cache_write_releases_its_reservation_and_keeps_no_record() {
        let available = Arc::new(std::sync::atomic::AtomicU64::new(9_000_000));
        let (root, cache, state) = governed_cache(available, small_cache_thresholds());
        let variant = test_variant();
        let blocked = cache.root.join(&variant.key).join("0.tmp");
        std::fs::create_dir_all(&blocked).unwrap();
        assert!(cache.write(&variant, 8, 0, &[7; 8], 0).is_err());
        assert_eq!(cache.status().unwrap().used_bytes, 0);
        assert_eq!(state.reserved_bytes_on(&cache.root_path()), 0);
        assert!(!cache.path(&variant.key, 0).exists());
        std::fs::remove_dir_all(&blocked).unwrap();
        assert!(cache.write(&variant, 8, 0, &[7; 8], 0).unwrap().stored);
        assert_eq!(cache.status().unwrap().used_bytes, 8);
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod storage_error_tests {
    use super::*;

    #[test]
    fn playback_cache_reports_permission_and_path_errors_separately() {
        let full = std::io::Error::new(std::io::ErrorKind::StorageFull, "full");
        assert_eq!(cache_io_message(&full, "fallback"), "缓存空间不足");
        let denied = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied");
        let denied = cache_io_message(&denied, "fallback");
        assert!(denied.contains("权限"));
        assert!(!denied.contains("空间不足"));
        let missing = std::io::Error::new(std::io::ErrorKind::NotFound, "missing");
        let missing = cache_io_message(&missing, "fallback");
        assert!(missing.contains("目录"));
        assert!(!missing.contains("空间不足"));
        let other = std::io::Error::other("other");
        assert_eq!(cache_io_message(&other, "fallback"), "fallback");
    }
}
