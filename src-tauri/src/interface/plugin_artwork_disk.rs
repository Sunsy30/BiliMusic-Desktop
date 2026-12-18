//! Public CDN image bytes only. One bounded worker keeps SQLite off the UI
//! thread. Dropping or saturating this cache must not block image delivery.
use super::{CACHE_TTL, ImageKey, Partition, inspect};
use crate::infrastructure::storage_governance::{
    ARTWORK_CACHE_LIMIT_BYTES, StorageReclaimer, StorageState, WriteClass,
    plugin_artwork_cache_path,
};
use rusqlite::{Connection, OptionalExtension, params};
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc, OnceLock,
        mpsc::{self, SyncSender, sync_channel},
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::oneshot;
const DISK_BYTES: usize = ARTWORK_CACHE_LIMIT_BYTES as usize;
const MAX_ENTRIES: usize = 2048;
enum Job {
    Read(ImageKey, oneshot::Sender<Option<Vec<u8>>>),
    Write(ImageKey, Vec<u8>, Arc<Partition>),
    Retire([u8; 32]),
    Reclaim(u64, SyncSender<ReclaimStats>),
}
struct DiskInner {
    queue: SyncSender<Job>,
    dir: PathBuf,
}

impl DiskInner {
    fn reclaim(&self, needed: u64) -> u64 {
        let (response_tx, response_rx) = mpsc::sync_channel(1);
        if self
            .queue
            .try_send(Job::Reclaim(needed, response_tx))
            .is_err()
        {
            return 0;
        }
        response_rx
            .recv()
            .map(|stats| stats.physical_bytes)
            .unwrap_or(0)
    }
}

struct DiskReclaimer {
    inner: Arc<DiskInner>,
}

impl StorageReclaimer for DiskReclaimer {
    fn storage_path(&self) -> Option<PathBuf> {
        Some(self.inner.dir.clone())
    }

    fn reclaim(&self, needed: u64) -> u64 {
        self.inner.reclaim(needed)
    }
}

#[derive(Default)]
pub(super) struct MediaDisk {
    inner: OnceLock<Arc<DiskInner>>,
    reclaimer: OnceLock<Arc<DiskReclaimer>>,
}
impl MediaDisk {
    pub(super) fn configure(&self, dir: PathBuf, governance: StorageState) {
        let inner = self.inner.get_or_init(|| {
            let (tx, rx) = sync_channel(12);
            let worker_dir = dir.clone();
            let worker_governance = governance.clone();
            let _ = std::thread::Builder::new()
                .name("artwork-cache".into())
                .spawn(move || {
                    if std::fs::create_dir_all(&worker_dir).is_err() {
                        return;
                    }
                    let db_path = plugin_artwork_cache_path(&worker_dir);
                    let Ok(mut connection) = Connection::open(&db_path) else {
                        return;
                    };
                    if init(&connection).is_err() {
                        return;
                    }
                    for job in rx {
                        match job {
                            Job::Read(key, response) => {
                                if !response.is_closed() {
                                    let bytes = get(&connection, key, now()).ok().flatten();
                                    let _ = response.send(bytes);
                                }
                            }
                            Job::Write(key, bytes, owner) => {
                                if owner.fetching.is_closed() {
                                    continue;
                                }
                                let Ok(mut reservation) = worker_governance.reserve(
                                    &db_path,
                                    bytes.len() as u64,
                                    WriteClass::Cache,
                                ) else {
                                    continue;
                                };
                                match put(&mut connection, key, &bytes, now(), DISK_BYTES) {
                                    Ok(()) => {
                                        reservation.consume(bytes.len() as u64);
                                    }
                                    Err(error)
                                        if error.sqlite_error_code()
                                            == Some(rusqlite::ErrorCode::DiskFull) =>
                                    {
                                        worker_governance.invalidate(&worker_dir);
                                    }
                                    Err(_) => {}
                                }
                            }
                            Job::Retire(owner) => {
                                let _ =
                                    connection.execute("DELETE FROM media WHERE owner=?1", [owner]);
                            }
                            Job::Reclaim(needed, response) => {
                                let stats =
                                    reclaim(&mut connection, &db_path, needed).unwrap_or_default();
                                let _ = response.send(stats);
                            }
                        }
                    }
                });
            Arc::new(DiskInner { queue: tx, dir })
        });
        if self.reclaimer.get().is_none() {
            let reclaimer = Arc::new(DiskReclaimer {
                inner: inner.clone(),
            });
            if self.reclaimer.set(reclaimer.clone()).is_ok() {
                governance.register_reclaimer(reclaimer);
            }
        }
    }
    pub(super) async fn get(&self, key: ImageKey) -> Option<Vec<u8>> {
        let (tx, rx) = oneshot::channel();
        self.inner.get()?.queue.try_send(Job::Read(key, tx)).ok()?;
        rx.await.ok().flatten()
    }
    pub(super) fn put(&self, key: ImageKey, bytes: &[u8], partition: Arc<Partition>) {
        let Some(inner) = self.inner.get() else {
            return;
        };
        if partition.fetching.is_closed() {
            return;
        }
        // Budget probing and SQLite writes stay on the worker so image
        // delivery never waits on disk checks or a busy cache database.
        let _ = inner
            .queue
            .try_send(Job::Write(key, bytes.to_vec(), partition));
    }
    pub(super) fn retire(&self, owner: [u8; 32]) {
        if let Some(inner) = self.inner.get() {
            let _ = inner.queue.try_send(Job::Retire(owner));
        }
    }
}
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as i64
}
fn init(db: &Connection) -> rusqlite::Result<()> {
    let tables: i64 = db.query_row("SELECT COUNT(*) FROM sqlite_master", [], |row| row.get(0))?;
    if tables == 0 {
        // New databases only: incremental auto-vacuum lets bounded reclaims
        // shrink the physical file. Existing databases are never migrated.
        db.execute_batch("PRAGMA auto_vacuum = INCREMENTAL;")?;
    }
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS media(
 owner BLOB NOT NULL, hash BLOB NOT NULL, variant TEXT NOT NULL,
 created INTEGER NOT NULL, touched INTEGER NOT NULL, body BLOB NOT NULL,
 PRIMARY KEY(owner,hash,variant));
 CREATE INDEX IF NOT EXISTS media_touched ON media(touched);",
    )
}
fn get(db: &Connection, key: ImageKey, time: i64) -> rusqlite::Result<Option<Vec<u8>>> {
    let floor = time - CACHE_TTL.as_micros() as i64;
    let bytes:Option<Vec<u8>>=db.query_row("UPDATE media SET touched=?4 WHERE owner=?1 AND hash=?2 AND variant=?3 AND created>?5 AND created<=?4 AND length(body)<=?6 RETURNING body",
 params![key.owner,key.hash,key.size.name(),time,floor,super::super::super::plugin_io::ARTWORK_BODY_LIMIT],|r|r.get(0)).optional()?;
    Ok(bytes.filter(|data| inspect(data, None, key.size).is_some()))
}
fn put(
    db: &mut Connection,
    key: ImageKey,
    bytes: &[u8],
    time: i64,
    budget: usize,
) -> rusqlite::Result<()> {
    let transaction = db.transaction()?;
    transaction.execute(
        "DELETE FROM media WHERE created<=?1 OR created>?2",
        params![time - CACHE_TTL.as_micros() as i64, time],
    )?;
    transaction.execute("INSERT OR REPLACE INTO media(owner,hash,variant,created,touched,body) VALUES(?1,?2,?3,?4,?4,?5)",params![key.owner,key.hash,key.size.name(),time,bytes])?;
    transaction.execute(
        "DELETE FROM media WHERE rowid IN (
 SELECT id FROM (SELECT rowid AS id,
 SUM(length(body)) OVER (ORDER BY touched DESC,rowid DESC) AS cost,
 ROW_NUMBER() OVER (ORDER BY touched DESC,rowid DESC) AS n FROM media)
 WHERE cost>?1 OR n>?2)",
        params![budget, MAX_ENTRIES],
    )?;
    transaction.commit()
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct ReclaimStats {
    logical_bytes: u64,
    physical_bytes: u64,
}

fn file_len(path: &Path) -> u64 {
    std::fs::metadata(path).map_or(0, |metadata| metadata.len())
}

fn page_count(db: &Connection) -> rusqlite::Result<u64> {
    db.query_row("PRAGMA page_count", [], |row| row.get::<_, i64>(0))
        .map(|value| value.max(0) as u64)
}

fn incremental_vacuum(db: &Connection) -> rusqlite::Result<()> {
    let mut statement = db.prepare("PRAGMA incremental_vacuum")?;
    let mut rows = statement.query([])?;
    while rows.next()?.is_some() {}
    Ok(())
}

/// Rebuildable artwork rows only. Logical row bytes are tracked separately
/// from the physical file shrink that the storage budget can actually reuse.
fn reclaim(db: &mut Connection, path: &Path, needed: u64) -> rusqlite::Result<ReclaimStats> {
    if needed == 0 {
        return Ok(ReclaimStats::default());
    }
    let mode: i64 = db.query_row("PRAGMA auto_vacuum", [], |row| row.get(0))?;
    if mode == 0 {
        // Without auto-vacuum, deleting rows only grows the freelist. Skip the
        // deletion because it cannot return any space to the filesystem.
        return Ok(ReclaimStats::default());
    }
    let rows: Vec<(i64, u64)> = {
        let mut statement =
            db.prepare("SELECT rowid, length(body) FROM media ORDER BY touched ASC,rowid ASC")?;
        statement
            .query_map([], |row| {
                Ok((row.get(0)?, row.get::<_, i64>(1)?.max(0) as u64))
            })?
            .collect::<rusqlite::Result<_>>()?
    };
    if rows.is_empty() {
        return Ok(ReclaimStats::default());
    }
    let page_size: u64 = db
        .query_row("PRAGMA page_size", [], |row| row.get::<_, i64>(0))?
        .max(1) as u64;
    let before = file_len(path);
    let pages_before = page_count(db)?;
    let transaction = db.transaction()?;
    let mut next = 0usize;
    let mut logical = 0u64;
    let mut pages_shrunk = 0u64;
    while next < rows.len() {
        let mut target = needed
            .saturating_sub(pages_shrunk.saturating_mul(page_size))
            .max(1);
        if mode == 2 && pages_shrunk == 0 && logical > 0 {
            target = target.max(page_size);
        }
        let mut batch = 0u64;
        let mut deleted = 0usize;
        while next < rows.len() && (deleted == 0 || batch < target) {
            let (rowid, size) = rows[next];
            next += 1;
            transaction.execute("DELETE FROM media WHERE rowid=?1", [rowid])?;
            logical = logical.saturating_add(size);
            batch = batch.saturating_add(size);
            deleted += 1;
        }
        if deleted == 0 {
            break;
        }
        if mode == 2 {
            incremental_vacuum(&transaction)?;
            pages_shrunk = pages_before.saturating_sub(page_count(&transaction)?);
        }
        if pages_shrunk.saturating_mul(page_size) >= needed {
            break;
        }
        if mode == 1 && logical >= needed {
            break;
        }
    }
    if mode == 2 && pages_shrunk == 0 {
        // Deleting the rows freed no pages, so the file would not shrink.
        // Roll back instead of evicting cache entries for zero space gain.
        transaction.rollback()?;
        return Ok(ReclaimStats::default());
    }
    transaction.commit()?;
    Ok(ReclaimStats {
        logical_bytes: logical,
        physical_bytes: before.saturating_sub(file_len(path)),
    })
}
#[cfg(test)]
mod tests {
    use super::super::{Size, image_key};
    use super::*;
    use crate::infrastructure::storage_governance::{
        StorageThresholds, VolumeSpace, VolumeSpaceCache,
    };
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;

    fn governed(available: Arc<AtomicU64>) -> StorageState {
        StorageState::with_probe(
            VolumeSpaceCache::new(Duration::from_secs(5)),
            StorageThresholds {
                warning_min_bytes: 1_000,
                warning_percent: 0,
                warning_max_bytes: 1_000,
                danger_min_bytes: 200,
                danger_percent: 0,
                danger_max_bytes: 200,
            },
            Arc::new(move |_| {
                Ok(VolumeSpace {
                    total_bytes: 10_000_000,
                    available_bytes: available.load(Ordering::SeqCst),
                    volume_id: "vol-a".into(),
                })
            }),
        )
    }

    fn temp_dir(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!("bilimusic-{label}-{}", uuid::Uuid::new_v4()))
    }

    fn row_count(db: &Connection) -> i64 {
        db.query_row("SELECT COUNT(*) FROM media", [], |row| row.get(0))
            .unwrap()
    }

    fn has_row(db: &Connection, key: ImageKey) -> bool {
        db.query_row(
            "SELECT COUNT(*) FROM media WHERE owner=?1 AND hash=?2 AND variant=?3",
            params![key.owner, key.hash, key.size.name()],
            |row| row.get::<_, i64>(0),
        )
        .unwrap()
            > 0
    }

    #[test]
    fn recency_ttl_and_owner_isolation() {
        let mut db = Connection::open_in_memory().unwrap();
        init(&db).unwrap();
        let [a, b, c] = ["a", "b", "c"].map(|url| image_key([1; 32], url, None, Size::Thumbnail));
        let bytes = super::super::tests::png(3, 3);
        for (key, t) in [(a, 1), (b, 2)] {
            put(&mut db, key, &bytes, t, bytes.len() * 2).unwrap();
        }
        assert_eq!(get(&db, a, 3).unwrap().unwrap(), bytes);
        put(&mut db, c, &bytes, 4, bytes.len() * 2).unwrap();
        for key in [
            b,
            ImageKey {
                owner: [2; 32],
                ..a
            },
            ImageKey {
                size: Size::Preview,
                ..a
            },
        ] {
            assert!(get(&db, key, 5).unwrap().is_none());
        }
        assert!(get(&db, a, 6).unwrap().is_some());
        assert!(
            get(&db, a, 1 + CACHE_TTL.as_micros() as i64)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn reclaim_reports_physical_shrink_and_separates_logical_bytes() {
        let dir = temp_dir("artwork-reclaim-physical");
        std::fs::create_dir_all(&dir).unwrap();
        let path = plugin_artwork_cache_path(&dir);
        let mut db = Connection::open(&path).unwrap();
        init(&db).unwrap();
        let mode: i64 = db
            .query_row("PRAGMA auto_vacuum", [], |row| row.get(0))
            .unwrap();
        assert_eq!(mode, 2);
        let keys = ["a", "b", "c"].map(|url| image_key([1; 32], url, None, Size::Thumbnail));
        let body = vec![7u8; 16 * 1024];
        let size = body.len() as u64;
        for (index, key) in keys.into_iter().enumerate() {
            put(&mut db, key, &body, index as i64 + 1, body.len() * 8).unwrap();
        }
        let before = std::fs::metadata(&path).unwrap().len();
        let first = reclaim(&mut db, &path, 1).unwrap();
        let after = std::fs::metadata(&path).unwrap().len();
        assert_eq!(first.logical_bytes, size);
        assert!(first.physical_bytes > 0);
        assert_eq!(first.physical_bytes, before.saturating_sub(after));
        assert_eq!(row_count(&db), 2);
        assert!(!has_row(&db, keys[0]));
        assert!(has_row(&db, keys[1]));
        assert!(has_row(&db, keys[2]));

        let before = std::fs::metadata(&path).unwrap().len();
        let second = reclaim(&mut db, &path, size).unwrap();
        let after = std::fs::metadata(&path).unwrap().len();
        assert!(second.logical_bytes >= size);
        assert!(second.physical_bytes >= size);
        assert_eq!(second.physical_bytes, before.saturating_sub(after));
        assert!(row_count(&db) <= 1);
        assert!(!has_row(&db, keys[1]));
        assert!(has_row(&db, keys[2]) || row_count(&db) == 0);

        let before = std::fs::metadata(&path).unwrap().len();
        let third = reclaim(&mut db, &path, u64::MAX).unwrap();
        let after = std::fs::metadata(&path).unwrap().len();
        assert_eq!(third.physical_bytes, before.saturating_sub(after));
        assert_eq!(row_count(&db), 0);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reclaim_skips_legacy_database_without_auto_vacuum() {
        let dir = temp_dir("artwork-reclaim-legacy");
        std::fs::create_dir_all(&dir).unwrap();
        let path = plugin_artwork_cache_path(&dir);
        {
            let db = Connection::open(&path).unwrap();
            db.execute_batch(
                "CREATE TABLE media(
 owner BLOB NOT NULL, hash BLOB NOT NULL, variant TEXT NOT NULL,
 created INTEGER NOT NULL, touched INTEGER NOT NULL, body BLOB NOT NULL,
 PRIMARY KEY(owner,hash,variant));
 CREATE INDEX media_touched ON media(touched);",
            )
            .unwrap();
        }
        let mut db = Connection::open(&path).unwrap();
        init(&db).unwrap();
        let mode: i64 = db
            .query_row("PRAGMA auto_vacuum", [], |row| row.get(0))
            .unwrap();
        assert_eq!(mode, 0);
        let key = image_key([1; 32], "legacy", None, Size::Thumbnail);
        let body = vec![9u8; 16 * 1024];
        put(&mut db, key, &body, 1, body.len() * 4).unwrap();
        let before = std::fs::metadata(&path).unwrap().len();
        let stats = reclaim(&mut db, &path, 1).unwrap();
        assert_eq!(stats, ReclaimStats::default());
        assert_eq!(std::fs::metadata(&path).unwrap().len(), before);
        assert_eq!(row_count(&db), 1);
        assert!(has_row(&db, key));
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reclaim_rolls_back_when_no_page_can_be_freed() {
        let dir = temp_dir("artwork-reclaim-nogain");
        std::fs::create_dir_all(&dir).unwrap();
        let path = plugin_artwork_cache_path(&dir);
        let mut db = Connection::open(&path).unwrap();
        init(&db).unwrap();
        let key = image_key([1; 32], "small", None, Size::Thumbnail);
        let body = vec![3u8; 32];
        put(&mut db, key, &body, 1, body.len() * 4).unwrap();
        let before = std::fs::metadata(&path).unwrap().len();
        let stats = reclaim(&mut db, &path, 1).unwrap();
        assert_eq!(stats, ReclaimStats::default());
        assert_eq!(std::fs::metadata(&path).unwrap().len(), before);
        assert_eq!(row_count(&db), 1);
        assert!(has_row(&db, key));
        let stored: Vec<u8> = db
            .query_row("SELECT body FROM media", [], |row| row.get(0))
            .unwrap();
        assert_eq!(stored, body);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn disk_cache_skips_writes_at_low_space_and_persists_when_recovered() {
        let dir = temp_dir("artwork-budget");
        let available = Arc::new(AtomicU64::new(900));
        let state = governed(available.clone());
        let disk = MediaDisk::default();
        disk.configure(dir.clone(), state.clone());
        let bytes = super::super::tests::png(3, 3);
        let partition = Arc::new(Partition::new("instance"));
        let key = image_key(
            partition.owner,
            "https://example/a.png",
            None,
            Size::Thumbnail,
        );
        let db_path = plugin_artwork_cache_path(&dir);
        disk.put(key, &bytes, partition.clone());
        assert!(disk.get(key).await.is_none());
        assert_eq!(state.reserved_bytes_on(&db_path), 0);
        assert_eq!(
            Connection::open(&db_path)
                .unwrap()
                .query_row("SELECT COUNT(*) FROM media", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert!(!state.prefetch_allowed(&db_path));

        available.store(9_000_000, Ordering::SeqCst);
        disk.put(key, &bytes, partition.clone());
        assert_eq!(disk.get(key).await.unwrap(), bytes);
        assert_eq!(state.reserved_bytes_on(&db_path), 0);
        assert!(state.prefetch_allowed(&db_path));
        let stored: Vec<u8> = Connection::open(&db_path)
            .unwrap()
            .query_row("SELECT body FROM media", [], |row| row.get(0))
            .unwrap();
        assert_eq!(stored, bytes);

        disk.retire(partition.owner);
        assert!(disk.get(key).await.is_none());
        assert_eq!(
            Connection::open(&db_path)
                .unwrap()
                .query_row("SELECT COUNT(*) FROM media", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            0
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn put_does_not_wait_for_worker_budget_probe() {
        let dir = temp_dir("artwork-nonblocking");
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let release = Arc::new(std::sync::Mutex::new(release_rx));
        let worker_release = release.clone();
        let state = StorageState::with_probe(
            VolumeSpaceCache::new(Duration::from_secs(5)),
            StorageThresholds {
                warning_min_bytes: 1_000,
                warning_percent: 0,
                warning_max_bytes: 1_000,
                danger_min_bytes: 200,
                danger_percent: 0,
                danger_max_bytes: 200,
            },
            Arc::new(move |_| {
                let _ = started_tx.send(());
                if let Ok(receiver) = worker_release.lock() {
                    let _ = receiver.recv();
                }
                Ok(VolumeSpace {
                    total_bytes: 10_000_000,
                    available_bytes: 9_000_000,
                    volume_id: "vol-a".into(),
                })
            }),
        );
        let disk = Arc::new(MediaDisk::default());
        disk.configure(dir.clone(), state);
        let bytes = super::super::tests::png(3, 3);
        let partition = Arc::new(Partition::new("instance"));
        let key = image_key(
            partition.owner,
            "https://example/nonblocking.png",
            None,
            Size::Thumbnail,
        );
        let put_disk = disk.clone();
        let put_partition = partition.clone();
        let put_bytes = bytes.clone();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            put_disk.put(key, &put_bytes, put_partition);
            let _ = done_tx.send(());
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let returned = done_rx.recv_timeout(Duration::from_millis(500)).is_ok();
        let _ = release_tx.send(());
        assert!(returned, "put blocked on the worker's storage probe");
        assert_eq!(disk.get(key).await.unwrap(), bytes);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn disk_reclaimer_returns_physical_shrink_from_the_worker_database() {
        let dir = temp_dir("artwork-reclaim");
        let available = Arc::new(AtomicU64::new(9_000_000));
        let state = governed(available);
        let disk = MediaDisk::default();
        disk.configure(dir.clone(), state);
        let db_path = plugin_artwork_cache_path(&dir);
        let body = vec![5u8; 16 * 1024];
        let keys = ["a", "b", "c"].map(|url| image_key([1; 32], url, None, Size::Thumbnail));
        let partition = Arc::new(Partition::new("instance"));
        for key in keys {
            disk.put(key, &body, partition.clone());
        }
        assert!(
            disk.get(image_key([2; 32], "drain", None, Size::Thumbnail))
                .await
                .is_none()
        );
        Connection::open(&db_path)
            .unwrap()
            .execute("UPDATE media SET touched=rowid", [])
            .unwrap();
        let before = std::fs::metadata(&db_path).unwrap().len();
        let reclaimer = DiskReclaimer {
            inner: disk.inner.get().unwrap().clone(),
        };
        assert_eq!(reclaimer.storage_path(), Some(dir.clone()));
        let freed = StorageReclaimer::reclaim(&reclaimer, 1);
        let after = std::fs::metadata(&db_path).unwrap().len();
        assert!(freed > 0);
        assert_eq!(freed, before.saturating_sub(after));
        let db = Connection::open(&db_path).unwrap();
        assert_eq!(row_count(&db), 2);
        assert!(!has_row(&db, keys[0]));
        assert!(has_row(&db, keys[1]));
        assert!(has_row(&db, keys[2]));
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
