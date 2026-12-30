use super::repositories::auth::AuthRepository;
use super::repositories::downloads::DownloadRepository;
use rusqlite::{Connection, OpenFlags};
use std::io::ErrorKind;
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Condvar, Mutex, MutexGuard};
use std::time::Duration;

/// Bounded SQLite WAL read-only connection pool cap.
/// Each reader is capped to 1 MiB page cache (`PRAGMA cache_size = -1024`) with
/// `PRAGMA mmap_size = 0`, keeping total extra SQLite RAM <= 2–3 MiB (#394 R105).
#[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
pub const MAX_READ_CONNS: usize = 2;
#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
pub const MAX_READ_CONNS: usize = 3;

/// Per-reader SQLite page cache ceiling in KiB (negative value = KiB in SQLite).
pub const READ_CACHE_SIZE_KIB: i64 = -1024;
/// Busy timeout applied to every pooled read-only connection.
pub const READ_BUSY_TIMEOUT_MS: u64 = 5000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DatabaseError {
    Poisoned,
    OpenReader(String),
}

impl std::fmt::Display for DatabaseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Poisoned => write!(f, "数据库正忙"),
            Self::OpenReader(error) => write!(f, "数据库只读连接不可用：{error}"),
        }
    }
}

impl std::error::Error for DatabaseError {}

/// Write priority for single-writer QoS coordination.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WritePriority {
    /// Playback checkpoints, queue commits, interactive user writes, profile switches.
    High,
    /// Heavy cloud sync, local backup/restore, bulk playlist imports, cache writes.
    Background,
}

/// Observable snapshot of the bounded read-only pool state (for diagnostics & tests).
#[cfg_attr(not(test), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReadPoolSnapshot {
    pub generation: u64,
    pub idle: usize,
    pub checked_out: usize,
    pub max_conns: usize,
    pub file_backed: bool,
}

struct GateState {
    active: bool,
    high_waiters: usize,
    background_waiters: usize,
}

struct WriteGate {
    state: Mutex<GateState>,
    high_cv: Condvar,
    bg_cv: Condvar,
    high_waiters_atomic: AtomicUsize,
}

impl WriteGate {
    fn new() -> Self {
        Self {
            state: Mutex::new(GateState {
                active: false,
                high_waiters: 0,
                background_waiters: 0,
            }),
            high_cv: Condvar::new(),
            bg_cv: Condvar::new(),
            high_waiters_atomic: AtomicUsize::new(0),
        }
    }

    fn acquire(&self, priority: WritePriority) -> Result<GateLease<'_>, DatabaseError> {
        let mut state = self.state.lock().map_err(|_| DatabaseError::Poisoned)?;
        match priority {
            WritePriority::High => {
                state.high_waiters += 1;
                self.high_waiters_atomic
                    .store(state.high_waiters, Ordering::Release);
                while state.active {
                    state = match self.high_cv.wait(state) {
                        Ok(guard) => guard,
                        Err(poisoned) => {
                            let mut guard = poisoned.into_inner();
                            guard.high_waiters = guard.high_waiters.saturating_sub(1);
                            self.high_waiters_atomic
                                .store(guard.high_waiters, Ordering::Release);
                            return Err(DatabaseError::Poisoned);
                        }
                    };
                }
                state.high_waiters -= 1;
                self.high_waiters_atomic
                    .store(state.high_waiters, Ordering::Release);
                state.active = true;
            }
            WritePriority::Background => {
                state.background_waiters += 1;
                while state.active || state.high_waiters > 0 {
                    state = match self.bg_cv.wait(state) {
                        Ok(guard) => guard,
                        Err(poisoned) => {
                            let mut guard = poisoned.into_inner();
                            guard.background_waiters = guard.background_waiters.saturating_sub(1);
                            return Err(DatabaseError::Poisoned);
                        }
                    };
                }
                state.background_waiters -= 1;
                state.active = true;
            }
        }
        Ok(GateLease(self))
    }

    fn has_high_waiters(&self) -> bool {
        self.high_waiters_atomic.load(Ordering::Acquire) > 0
    }

    fn release(&self) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.active = false;
        if state.high_waiters > 0 {
            self.high_cv.notify_one();
        } else if state.background_waiters > 0 {
            self.bg_cv.notify_one();
        }
    }
}

struct GateLease<'a>(&'a WriteGate);

impl Drop for GateLease<'_> {
    fn drop(&mut self) {
        self.0.release();
    }
}

struct ReadPoolState {
    db_path: Option<PathBuf>,
    generation: u64,
    account_session: String,
    idle: Vec<Connection>,
    checked_out: usize,
    max_conns: usize,
}

struct ReadPool {
    state: Mutex<ReadPoolState>,
    cv: Condvar,
}

enum ReadCheckout<'a> {
    Pooled(PooledReader<'a>),
    FallbackToPrimary,
}

struct PooledReader<'a> {
    pool: &'a ReadPool,
    conn: Option<Connection>,
    generation: u64,
    account_session: String,
}

impl PooledReader<'_> {
    fn connection(&self) -> &Connection {
        self.conn.as_ref().expect("pooled reader active")
    }
}

impl Drop for PooledReader<'_> {
    fn drop(&mut self) {
        let Some(conn) = self.conn.take() else {
            return;
        };
        // Belt-and-suspenders: ensure no pooled connection ever returns to `idle`
        // holding an open WAL read transaction / snapshot.
        if !conn.is_autocommit() {
            let _ = conn.execute_batch("ROLLBACK");
        }
        let reusable = conn.is_autocommit();
        let discarded = {
            let mut state = self
                .pool
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.generation == self.generation && state.db_path.is_some() {
                state.checked_out = state.checked_out.saturating_sub(1);
                if reusable && state.idle.len() + state.checked_out < state.max_conns {
                    state.idle.push(conn);
                    self.pool.cv.notify_one();
                    None
                } else {
                    self.pool.cv.notify_one();
                    Some(conn)
                }
            } else {
                // Stale connection from a previous profile/generation: drop outside lock,
                // never return to the active pool and never touch the new generation count.
                Some(conn)
            }
        };
        drop(discarded);
    }
}

impl ReadPool {
    fn new(db_path: Option<PathBuf>, account_session: String, max_conns: usize) -> Self {
        Self {
            state: Mutex::new(ReadPoolState {
                db_path,
                generation: 1,
                account_session,
                idle: Vec::new(),
                checked_out: 0,
                max_conns: max_conns.max(1),
            }),
            cv: Condvar::new(),
        }
    }

    fn checkout(&self) -> Result<ReadCheckout<'_>, DatabaseError> {
        loop {
            let open_target = {
                let mut state = self.state.lock().map_err(|_| DatabaseError::Poisoned)?;
                loop {
                    if state.db_path.is_none() {
                        return Ok(ReadCheckout::FallbackToPrimary);
                    }
                    if let Some(conn) = state.idle.pop() {
                        state.checked_out += 1;
                        return Ok(ReadCheckout::Pooled(PooledReader {
                            pool: self,
                            conn: Some(conn),
                            generation: state.generation,
                            account_session: state.account_session.clone(),
                        }));
                    }
                    if state.checked_out < state.max_conns {
                        state.checked_out += 1;
                        break (
                            state.db_path.clone().expect("file-backed db_path present"),
                            state.generation,
                            state.account_session.clone(),
                        );
                    }
                    state = self.cv.wait(state).map_err(|_| DatabaseError::Poisoned)?;
                }
            };

            let (path, generation, account_session) = open_target;
            match open_read_only_connection(&path) {
                Ok(conn) => {
                    let still_current = {
                        let state = self.state.lock().map_err(|_| DatabaseError::Poisoned)?;
                        state.generation == generation && state.db_path.is_some()
                    };
                    if still_current {
                        return Ok(ReadCheckout::Pooled(PooledReader {
                            pool: self,
                            conn: Some(conn),
                            generation,
                            account_session,
                        }));
                    }
                    // Profile switched while opening the reader; drop and retry against the new DB.
                    drop(conn);
                }
                Err(error) => {
                    let mut state = self
                        .state
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if state.generation != generation {
                        // Active DB switched while we tried to open the outgoing file; retry.
                        continue;
                    }
                    state.checked_out = state.checked_out.saturating_sub(1);
                    self.cv.notify_one();
                    return Err(DatabaseError::OpenReader(error.to_string()));
                }
            }
        }
    }

    fn reset(&self, new_path: Option<PathBuf>, new_session: String) {
        let drained = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let drained = std::mem::take(&mut state.idle);
            state.generation = state.generation.wrapping_add(1);
            state.db_path = new_path;
            state.account_session = new_session;
            state.checked_out = 0;
            self.cv.notify_all();
            drained
        };
        drop(drained);
    }

    fn cached_session_if_file_backed(&self) -> Result<Option<String>, DatabaseError> {
        let state = self.state.lock().map_err(|_| DatabaseError::Poisoned)?;
        if state.db_path.is_some() {
            Ok(Some(state.account_session.clone()))
        } else {
            Ok(None)
        }
    }

    #[cfg_attr(not(test), allow(dead_code))]
    fn snapshot(&self) -> ReadPoolSnapshot {
        let state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        ReadPoolSnapshot {
            generation: state.generation,
            idle: state.idle.len(),
            checked_out: state.checked_out,
            max_conns: state.max_conns,
            file_backed: state.db_path.is_some(),
        }
    }
}

fn open_read_only_connection(path: &Path) -> rusqlite::Result<Connection> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(path, flags)?;
    conn.busy_timeout(Duration::from_millis(READ_BUSY_TIMEOUT_MS))?;
    conn.execute_batch(&format!(
        "PRAGMA query_only = ON;
         PRAGMA cache_size = {READ_CACHE_SIZE_KIB};
         PRAGMA mmap_size = 0;"
    ))?;
    Ok(conn)
}

fn peek_account_session(connection: &Connection) -> Option<String> {
    connection
        .query_row("SELECT token FROM temp.account_session", [], |row| {
            row.get(0)
        })
        .ok()
}

fn connection_file_path(connection: &Connection) -> Option<PathBuf> {
    connection
        .path()
        .filter(|path| !path.is_empty() && *path != ":memory:")
        .map(PathBuf::from)
}

/// Priority-coordinated single-writer channel paired with a bounded WAL read pool.
///
/// Exposed as `Database.0` so existing `database.0.lock()` / `database.0.try_lock()`
/// call sites continue to compile and automatically participate in write-priority QoS
/// and dirty-version tracking.
pub struct WriteChannel {
    writer: Mutex<Connection>,
    gate: WriteGate,
    read_pool: ReadPool,
    dirty_version: AtomicU64,
}

impl WriteChannel {
    fn new(connection: Connection, db_path: Option<PathBuf>, max_read_conns: usize) -> Self {
        let session = account_session(&connection).unwrap_or_default();
        Self {
            writer: Mutex::new(connection),
            gate: WriteGate::new(),
            read_pool: ReadPool::new(db_path, session, max_read_conns),
            dirty_version: AtomicU64::new(0),
        }
    }

    /// Acquire the primary writer connection with `WritePriority::High` (default).
    pub fn lock(&self) -> Result<WriterGuard<'_>, DatabaseError> {
        self.lock_with_priority(WritePriority::High)
    }

    /// Acquire the primary writer connection with explicit QoS priority.
    pub fn lock_with_priority(
        &self,
        priority: WritePriority,
    ) -> Result<WriterGuard<'_>, DatabaseError> {
        let lease = self.gate.acquire(priority)?;
        self.finish_lock(lease)
    }

    /// Consume this channel and return the underlying primary writer connection.
    pub fn into_inner(self) -> Result<Connection, DatabaseError> {
        self.writer
            .into_inner()
            .map_err(|_| DatabaseError::Poisoned)
    }

    /// Return a mutable reference to the underlying primary writer connection
    /// when exclusive ownership is held.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn get_mut(&mut self) -> std::sync::LockResult<&mut Connection> {
        self.writer.get_mut()
    }

    fn finish_lock<'a>(&'a self, lease: GateLease<'a>) -> Result<WriterGuard<'a>, DatabaseError> {
        let guard = self.writer.lock().map_err(|_| DatabaseError::Poisoned)?;
        let changes_before = guard.total_changes();
        let initial_path = connection_file_path(&guard);
        let initial_session = peek_account_session(&guard);
        Ok(WriterGuard {
            guard,
            _lease: lease,
            channel: self,
            changes_before,
            initial_path,
            initial_session,
            used_mut: false,
        })
    }

    fn mark_dirty(&self) {
        self.dirty_version.fetch_add(1, Ordering::Release);
    }
}

/// RAII guard for the single writer connection.
///
/// Field declaration order guarantees `guard` unlocks `writer` strictly BEFORE
/// `_lease` releases `WriteGate` and wakes the next waiter.
pub struct WriterGuard<'a> {
    guard: MutexGuard<'a, Connection>,
    _lease: GateLease<'a>,
    channel: &'a WriteChannel,
    changes_before: u64,
    initial_path: Option<PathBuf>,
    initial_session: Option<String>,
    used_mut: bool,
}

impl WriterGuard<'_> {
    fn replace_inner(&mut self, next: Connection, new_path: Option<PathBuf>, new_session: String) {
        self.channel
            .read_pool
            .reset(new_path.clone(), new_session.clone());
        *self.guard = next;
        self.initial_path = new_path;
        self.initial_session = Some(new_session);
        self.changes_before = self.guard.total_changes();
        self.used_mut = false;
        self.channel.mark_dirty();
    }
}

impl Deref for WriterGuard<'_> {
    type Target = Connection;

    fn deref(&self) -> &Self::Target {
        &self.guard
    }
}

impl DerefMut for WriterGuard<'_> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.used_mut = true;
        &mut self.guard
    }
}

impl Drop for WriterGuard<'_> {
    fn drop(&mut self) {
        let changed = self.guard.total_changes() != self.changes_before;
        if self.used_mut {
            let current_path = connection_file_path(&self.guard);
            let current_session = peek_account_session(&self.guard);
            let path_changed = current_path != self.initial_path;
            let session_changed = current_session != self.initial_session;
            if path_changed || session_changed {
                let new_session = current_session
                    .or_else(|| account_session(&self.guard).ok())
                    .unwrap_or_default();
                self.channel.read_pool.reset(current_path, new_session);
                self.channel.mark_dirty();
                return;
            }
        }
        if changed {
            self.channel.mark_dirty();
        }
    }
}

pub struct Database(pub WriteChannel, pub std::path::PathBuf);

pub(crate) const INTERRUPTED_DOWNLOAD_MESSAGE: &str = "上次下载被中断，可以重新下载";

pub fn account_session(c: &Connection) -> rusqlite::Result<String> {
    c.execute_batch("CREATE TEMP TABLE IF NOT EXISTS account_session(token TEXT NOT NULL); INSERT INTO account_session SELECT lower(hex(randomblob(16))) WHERE NOT EXISTS(SELECT 1 FROM account_session);")?;
    c.query_row("SELECT token FROM account_session", [], |r| r.get(0))
}

impl Database {
    pub fn open_at(data_dir: std::path::PathBuf) -> Result<Self, Box<dyn std::error::Error>> {
        std::fs::create_dir_all(&data_dir)?;
        crate::sync::request_budget::initialize(&data_dir);
        let marker = data_dir.join("active-profile");
        let pending = data_dir.join("active-profile.tmp");
        let profile = std::fs::read_to_string(&marker).unwrap_or_default();
        let mut path = profile_path(&data_dir, &profile);
        let mut connection = Connection::open(&path)?;
        super::migrations::migrate(&connection)?;
        if finish_interrupted_logout(&connection, &profile, &marker, &pending)? {
            path = profile_path(&data_dir, "");
            connection = Connection::open(&path)?;
            super::migrations::migrate(&connection)?;
        }
        super::repositories::downloads::DownloadRepository::recover_removals(&connection);
        DownloadRepository::fail_interrupted(&connection, INTERRUPTED_DOWNLOAD_MESSAGE)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
        }
        crate::sync::storage::init(&connection)?;
        Ok(Self(
            WriteChannel::new(connection, Some(path), MAX_READ_CONNS),
            data_dir,
        ))
    }

    /// Non-destructive in-memory placeholder database used only when opening the
    /// on-disk profile database fails during boot, allowing the recovery shell
    /// and diagnostics/safe-mode commands to open without deleting user files.
    pub fn recovery_fallback(
        data_dir: std::path::PathBuf,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let connection = Connection::open_in_memory()?;
        super::migrations::migrate(&connection)?;
        crate::sync::storage::init(&connection)?;
        Ok(Self(
            WriteChannel::new(connection, None, MAX_READ_CONNS),
            data_dir,
        ))
    }

    /// Create a fully migrated in-memory database (primarily for tests).
    /// Read queries transparently fall back to the primary connection.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn in_memory() -> Result<Self, Box<dyn std::error::Error>> {
        Self::recovery_fallback(PathBuf::new())
    }

    /// Wrap an existing SQLite connection as a `Database`.
    /// Automatically enables the bounded read pool when `connection` is file-backed,
    /// or falls back to the primary connection for in-memory connections.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn from_connection(connection: Connection, data_dir: std::path::PathBuf) -> Self {
        let db_path = connection_file_path(&connection);
        Self(
            WriteChannel::new(connection, db_path, MAX_READ_CONNS),
            data_dir,
        )
    }

    pub fn active_database_path(data_dir: &std::path::Path) -> std::path::PathBuf {
        let profile = std::fs::read_to_string(data_dir.join("active-profile")).unwrap_or_default();
        profile_path(data_dir, &profile)
    }

    /// Execute a read-only query on a pooled `SQLITE_OPEN_READ_ONLY` WAL connection
    /// inside a consistent `BEGIN DEFERRED` read snapshot without contending on the
    /// primary writer mutex. Falls back transparently to the primary connection for
    /// in-memory databases.
    pub fn read<T, F>(&self, f: F) -> Result<T, DatabaseError>
    where
        F: FnOnce(&Connection) -> T,
    {
        match self.0.read_pool.checkout()? {
            ReadCheckout::Pooled(reader) => {
                let tx = reader
                    .connection()
                    .unchecked_transaction()
                    .map_err(|error| DatabaseError::OpenReader(error.to_string()))?;
                let result = f(&tx);
                // Explicitly close the read snapshot before returning the reader to `idle`.
                let _ = tx.finish();
                Ok(result)
            }
            ReadCheckout::FallbackToPrimary => {
                let conn = self.0.lock_with_priority(WritePriority::High)?;
                Ok(f(&conn))
            }
        }
    }

    /// Execute a read-only query on a pooled read-only connection inside a consistent
    /// `BEGIN DEFERRED` read snapshot, passing the active profile's `account_session`
    /// token captured consistently with the connection's profile generation.
    pub fn read_with_session<T, F>(&self, f: F) -> Result<T, DatabaseError>
    where
        F: FnOnce(&Connection, &str) -> T,
    {
        match self.0.read_pool.checkout()? {
            ReadCheckout::Pooled(reader) => {
                let tx = reader
                    .connection()
                    .unchecked_transaction()
                    .map_err(|error| DatabaseError::OpenReader(error.to_string()))?;
                let result = f(&tx, &reader.account_session);
                // Explicitly close the read snapshot before returning the reader to `idle`.
                let _ = tx.finish();
                Ok(result)
            }
            ReadCheckout::FallbackToPrimary => {
                let conn = self.0.lock_with_priority(WritePriority::High)?;
                let session = account_session(&conn)
                    .map_err(|error| DatabaseError::OpenReader(error.to_string()))?;
                Ok(f(&conn, &session))
            }
        }
    }

    /// Execute a high-priority write (playback checkpoint, queue commit, interactive edit).
    /// Strictly preempts queued background writers.
    pub fn write_high<T, F>(&self, f: F) -> Result<T, DatabaseError>
    where
        F: FnOnce(&mut Connection) -> T,
    {
        let mut conn = self.0.lock_with_priority(WritePriority::High)?;
        Ok(f(&mut conn))
    }

    /// Execute a background-priority write (cloud sync, backup/restore, bulk import).
    /// Yields to any queued high-priority writer.
    pub fn write_background<T, F>(&self, f: F) -> Result<T, DatabaseError>
    where
        F: FnOnce(&mut Connection) -> T,
    {
        let mut conn = self.0.lock_with_priority(WritePriority::Background)?;
        Ok(f(&mut conn))
    }

    /// Execute a chunked background write workload as short transactions, yielding
    /// between batches whenever a high-priority writer arrives.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn write_batched_background<T, E, F>(
        &self,
        items: &[T],
        batch_size: usize,
        mut f: F,
    ) -> Result<Result<(), E>, DatabaseError>
    where
        F: FnMut(&mut Connection, &[T]) -> Result<(), E>,
    {
        let chunk_size = batch_size.max(1);
        for chunk in items.chunks(chunk_size) {
            let outcome = self.write_background(|conn| f(conn, chunk))?;
            if outcome.is_err() {
                return Ok(outcome);
            }
            self.yield_if_high_priority_waiting();
        }
        Ok(Ok(()))
    }

    /// Acquire a `High` priority RAII writer guard.
    pub fn lock_high(&self) -> Result<WriterGuard<'_>, DatabaseError> {
        self.0.lock_with_priority(WritePriority::High)
    }

    /// Acquire a `Background` priority RAII writer guard.
    pub fn lock_background(&self) -> Result<WriterGuard<'_>, DatabaseError> {
        self.0.lock_with_priority(WritePriority::Background)
    }

    /// Lock-free check whether any high-priority writer is currently waiting.
    pub fn has_high_priority_waiters(&self) -> bool {
        self.0.gate.has_high_waiters()
    }

    /// Cooperative yield point for background batch loops between short transactions.
    pub fn yield_if_high_priority_waiting(&self) {
        if self.has_high_priority_waiters() {
            std::thread::yield_now();
        }
    }

    /// Monotonic counter incremented whenever a write mutates rows or the active
    /// profile database switches (supports event-driven sync in ARCH-08 without polling).
    pub fn write_dirty_version(&self) -> u64 {
        self.0.dirty_version.load(Ordering::Acquire)
    }

    /// Read the active profile's `account_session` token without acquiring the
    /// writer mutex on file-backed databases.
    pub fn account_session(&self) -> Result<String, DatabaseError> {
        if let Some(session) = self.0.read_pool.cached_session_if_file_backed()? {
            return Ok(session);
        }
        let conn = self.0.lock_with_priority(WritePriority::High)?;
        account_session(&conn).map_err(|error| DatabaseError::OpenReader(error.to_string()))
    }

    /// Atomically replace the active SQLite connection and drain/invalidate all
    /// pooled read-only connections from the previous generation.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn replace_connection(&self, next: Connection) -> Result<(), DatabaseError> {
        let mut current = self.lock_high()?;
        let new_path = connection_file_path(&next);
        let new_session =
            account_session(&next).map_err(|error| DatabaseError::OpenReader(error.to_string()))?;
        current.replace_inner(next, new_path, new_session);
        Ok(())
    }

    /// Inspect current read-pool state (diagnostics & tests).
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn read_pool_snapshot(&self) -> ReadPoolSnapshot {
        self.0.read_pool.snapshot()
    }

    pub fn switch(&self, uid: Option<i64>, cookie: Option<&str>) -> Result<(), String> {
        self.switch_profile(uid, cookie, None)
    }

    pub fn switch_profile(
        &self,
        uid: Option<i64>,
        cookie: Option<&str>,
        expected_session: Option<&str>,
    ) -> Result<(), String> {
        let mut current = self.lock_high().map_err(|_| "数据库正忙")?;
        if let Some(expected) = expected_session
            && account_session(&current).map_err(|e| e.to_string())? != expected
        {
            return Err("B 站账号已变更，请重试".into());
        }
        let marker = self.1.join("active-profile");
        let temporary = self.1.join("active-profile.tmp");
        let previous = match std::fs::read_to_string(&marker) {
            Ok(profile) => profile,
            Err(error) if error.kind() == ErrorKind::NotFound => String::new(),
            Err(error) => return Err(error.to_string()),
        };
        let profile = uid
            .filter(|n| *n > 0)
            .map(|n| n.to_string())
            .unwrap_or_default();
        let path = profile_path(&self.1, &profile);
        let next = Connection::open(&path).map_err(|e| e.to_string())?;
        super::migrations::migrate(&next).map_err(|e| e.to_string())?;
        // Switching profiles replaces the temporary account session, so any
        // `queued`/`downloading` row in the target profile cannot have a live
        // instance anymore; let re-entry retry or remove it like startup does.
        DownloadRepository::fail_interrupted(&next, INTERRUPTED_DOWNLOAD_MESSAGE)
            .map_err(|e| e.to_string())?;
        crate::sync::storage::init(&next)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
                .map_err(|e| e.to_string())?;
        }
        std::fs::write(&temporary, &profile).map_err(|e| e.to_string())?;
        let auth = match cookie {
            Some(_) => &next,
            None => {
                if !previous.is_empty() {
                    AuthRepository::clear(&next, "bilibili").map_err(|e| e.to_string())?;
                }
                &current
            }
        };
        let old_cookie = AuthRepository::get_cookie(auth, "bilibili").map_err(|e| e.to_string())?;
        let old_mcp_token = if cookie.is_none() {
            AuthRepository::get_cookie(auth, "mcp_service_token").map_err(|e| e.to_string())?
        } else {
            None
        };
        set_bilibili_cookie(auth, cookie).map_err(|e| e.to_string())?;
        if cookie.is_none() {
            AuthRepository::clear(auth, "mcp_service_token").map_err(|e| e.to_string())?;
        }
        if let Err(error) = std::fs::rename(&temporary, &marker) {
            set_bilibili_cookie(auth, old_cookie.as_deref())
                .map_err(|restore| format!("{error}，恢复账号凭据失败：{restore}"))?;
            if let Some(saved) = old_mcp_token.as_deref() {
                let _ = AuthRepository::save_cookie(auth, "mcp_service_token", saved);
            }
            return Err(error.to_string());
        }
        super::repositories::downloads::DownloadRepository::recover_removals(&next);
        let new_session = account_session(&next).map_err(|e| e.to_string())?;
        current.replace_inner(next, Some(path), new_session);
        Ok(())
    }
}

fn profile_path(directory: &std::path::Path, profile: &str) -> std::path::PathBuf {
    if !profile.is_empty() && profile.bytes().all(|c| c.is_ascii_digit()) {
        directory.join(format!("profile-{profile}.sqlite3"))
    } else {
        directory.join("resonance.sqlite3")
    }
}

fn set_bilibili_cookie(connection: &Connection, cookie: Option<&str>) -> rusqlite::Result<()> {
    match cookie {
        Some(cookie) => AuthRepository::save_cookie(connection, "bilibili", cookie),
        None => AuthRepository::clear(connection, "bilibili"),
    }
}

// A logout stages the empty marker before removing credentials from the active
// database. If the app stops after that removal, startup finishes the switch.
fn finish_interrupted_logout(
    connection: &Connection,
    profile: &str,
    marker: &std::path::Path,
    pending: &std::path::Path,
) -> Result<bool, Box<dyn std::error::Error>> {
    if profile.is_empty()
        || !std::fs::metadata(pending).is_ok_and(|entry| entry.is_file() && entry.len() == 0)
        || AuthRepository::get_cookie(connection, "bilibili")?.is_some()
    {
        return Ok(false);
    }
    std::fs::rename(pending, marker)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn switching_accounts_keeps_libraries_separate_and_preserves_guest_data() {
        let dir =
            std::env::temp_dir().join(format!("bilimusic-profile-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let guest = Connection::open(dir.join("resonance.sqlite3")).unwrap();
        guest
            .execute_batch(include_str!("../../migrations/0001_initial.sql"))
            .unwrap();
        guest
            .execute(
                "INSERT INTO playlists(id,name) VALUES('guest','Guest data')",
                [],
            )
            .unwrap();
        let db = Database::from_connection(guest, dir.clone());
        let guest_session = account_session(&db.0.lock().unwrap()).unwrap();
        db.switch(Some(42), Some("SESSDATA=test")).unwrap();
        {
            let c = db.0.lock().unwrap();
            assert_eq!(
                c.query_row("SELECT COUNT(*) FROM playlists", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                0
            );
            c.execute("INSERT INTO playlists(id,name) VALUES('a','Account A')", [])
                .unwrap();
        }
        let first_a = account_session(&db.0.lock().unwrap()).unwrap();
        assert_ne!(guest_session, first_a);
        db.switch(Some(43), Some("SESSDATA=other")).unwrap();
        assert_eq!(
            db.0.lock()
                .unwrap()
                .query_row("SELECT COUNT(*) FROM playlists", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
        db.switch(Some(42), Some("SESSDATA=test")).unwrap();
        assert_eq!(
            db.0.lock()
                .unwrap()
                .query_row("SELECT name FROM playlists", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "Account A"
        );
        assert_ne!(first_a, account_session(&db.0.lock().unwrap()).unwrap());
        db.switch(None, None).unwrap();
        assert_ne!(
            guest_session,
            account_session(&db.0.lock().unwrap()).unwrap()
        );
        assert_eq!(
            db.0.lock()
                .unwrap()
                .query_row("SELECT name FROM playlists", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "Guest data"
        );
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_profile_switch_leaves_the_active_cookie_and_session_intact() {
        let dir =
            std::env::temp_dir().join(format!("bilimusic-profile-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let guest = Connection::open(dir.join("resonance.sqlite3")).unwrap();
        super::super::migrations::migrate(&guest).unwrap();
        let db = Database::from_connection(guest, dir.clone());
        db.switch(Some(42), Some("SESSDATA=original")).unwrap();
        let original = account_session(&db.0.lock().unwrap()).unwrap();
        std::fs::create_dir(dir.join("active-profile.tmp")).unwrap();
        assert!(
            db.switch_profile(Some(42), Some("SESSDATA=candidate"), Some(&original))
                .is_err()
        );
        assert!(db.switch(None, None).is_err());
        assert_eq!(
            std::fs::read_to_string(dir.join("active-profile")).unwrap(),
            "42"
        );
        {
            let connection = db.0.lock().unwrap();
            assert_eq!(account_session(&connection).unwrap(), original);
            assert_eq!(
                AuthRepository::get_cookie(&connection, "bilibili")
                    .unwrap()
                    .as_deref(),
                Some("SESSDATA=original")
            );
        }
        std::fs::remove_dir(dir.join("active-profile.tmp")).unwrap();
        db.switch(None, None).unwrap();
        db.switch(Some(42), Some("SESSDATA=new")).unwrap();
        assert!(
            db.switch_profile(Some(42), Some("SESSDATA=stale"), Some(&original))
                .is_err()
        );
        assert_eq!(
            AuthRepository::get_cookie(&db.0.lock().unwrap(), "bilibili")
                .unwrap()
                .as_deref(),
            Some("SESSDATA=new")
        );
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn startup_finishes_a_logout_interrupted_after_the_cookie_removal() {
        let dir =
            std::env::temp_dir().join(format!("bilimusic-profile-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let profile = Connection::open(profile_path(&dir, "42")).unwrap();
        super::super::migrations::migrate(&profile).unwrap();
        let marker = dir.join("active-profile");
        let pending = dir.join("active-profile.tmp");
        std::fs::write(&marker, "42").unwrap();
        std::fs::write(&pending, "").unwrap();
        set_bilibili_cookie(&profile, Some("SESSDATA=original")).unwrap();
        assert!(!finish_interrupted_logout(&profile, "42", &marker, &pending).unwrap());
        assert_eq!(std::fs::read_to_string(&marker).unwrap(), "42");
        set_bilibili_cookie(&profile, None).unwrap();
        assert!(finish_interrupted_logout(&profile, "42", &marker, &pending).unwrap());
        assert_eq!(std::fs::read_to_string(&marker).unwrap(), "");
        assert!(!pending.exists());
        drop(profile);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn reentering_a_profile_fails_interrupted_downloads_without_touching_other_profiles() {
        let dir =
            std::env::temp_dir().join(format!("bilimusic-profile-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let db = Database::open_at(dir.clone()).unwrap();
        db.switch(Some(42), Some("SESSDATA=a")).unwrap();
        {
            let c = db.0.lock().unwrap();
            c.execute_batch(
                "INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source-42','bilibili','BV42',1);
                 INSERT INTO tracks(id,source_item_id,title) VALUES ('track-42','source-42','Track');
                 INSERT INTO downloads(id,track_id,target_path,status,received_bytes,error_message) VALUES
                   ('a-downloading','track-42','/tmp/a.part','downloading',128,NULL),
                   ('a-queued','track-42','/tmp/b.part','queued',0,NULL),
                   ('a-paused','track-42','/tmp/c.part','paused',64,NULL),
                   ('a-completed','track-42','/tmp/d.m4a','completed',100,NULL);",
            )
            .unwrap();
        }
        db.switch(Some(43), Some("SESSDATA=b")).unwrap();
        {
            let c = db.0.lock().unwrap();
            c.execute_batch(
                "INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source-43','bilibili','BV43',1);
                 INSERT INTO tracks(id,source_item_id,title) VALUES ('track-43','source-43','Track B');
                 INSERT INTO downloads(id,track_id,target_path,status) VALUES
                   ('b-downloading','track-43','/tmp/b.part','downloading');",
            )
            .unwrap();
            assert_eq!(
                c.query_row(
                    "SELECT status FROM downloads WHERE id='b-downloading'",
                    [],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
                "downloading"
            );
        }
        db.switch(Some(42), Some("SESSDATA=a")).unwrap();
        {
            let c = db.0.lock().unwrap();
            let status = |id: &str| {
                c.query_row(
                    "SELECT status,error_message FROM downloads WHERE id=?1",
                    [id],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
                )
                .unwrap()
            };
            assert_eq!(
                status("a-downloading"),
                ("failed".into(), Some(INTERRUPTED_DOWNLOAD_MESSAGE.into()))
            );
            assert_eq!(
                status("a-queued"),
                ("failed".into(), Some(INTERRUPTED_DOWNLOAD_MESSAGE.into()))
            );
            assert_eq!(status("a-paused"), ("paused".into(), None));
            assert_eq!(status("a-completed"), ("completed".into(), None));
        }
        {
            let other = Connection::open(profile_path(&dir, "43")).unwrap();
            let b = other
                .query_row(
                    "SELECT status FROM downloads WHERE id='b-downloading'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap();
            assert_eq!(b, "downloading");
        }
        db.switch(Some(43), Some("SESSDATA=b")).unwrap();
        {
            let c = db.0.lock().unwrap();
            assert_eq!(
                c.query_row(
                    "SELECT status,error_message FROM downloads WHERE id='b-downloading'",
                    [],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
                )
                .unwrap(),
                ("failed".into(), Some(INTERRUPTED_DOWNLOAD_MESSAGE.into()))
            );
        }
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn mcp_service_token_persists_across_reopen_for_same_account_and_clears_on_logout() {
        let dir = std::env::temp_dir().join(format!(
            "bilimusic-mcp-token-db-test-{}",
            uuid::Uuid::new_v4()
        ));
        let db = Database::open_at(dir.clone()).unwrap();
        db.switch(Some(77), Some("SESSDATA=acct77")).unwrap();
        {
            let c = db.0.lock().unwrap();
            AuthRepository::save_cookie(&c, "mcp_service_token", "tok-acct-77").unwrap();
        }
        // Reopen database (simulating app restart for the same account): token survives!
        drop(db);
        let reopened = Database::open_at(dir.clone()).unwrap();
        {
            let c = reopened.0.lock().unwrap();
            assert_eq!(
                AuthRepository::get_cookie(&c, "mcp_service_token")
                    .unwrap()
                    .as_deref(),
                Some("tok-acct-77")
            );
        }
        // Switching to another account isolates the persisted token.
        reopened.switch(Some(88), Some("SESSDATA=acct88")).unwrap();
        {
            let c = reopened.0.lock().unwrap();
            assert_eq!(
                AuthRepository::get_cookie(&c, "mcp_service_token").unwrap(),
                None
            );
        }
        // Switching back to account 77 and logging out clears account 77's persisted MCP token.
        reopened.switch(Some(77), Some("SESSDATA=acct77")).unwrap();
        reopened.switch(None, None).unwrap();
        drop(reopened);
        let check = Connection::open(profile_path(&dir, "77")).unwrap();
        assert_eq!(
            AuthRepository::get_cookie(&check, "mcp_service_token").unwrap(),
            None
        );
        drop(check);
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn p95(samples: &mut [Duration]) -> Duration {
        samples.sort_unstable();
        let idx = ((samples.len() as f64 * 0.95).ceil() as usize)
            .saturating_sub(1)
            .min(samples.len().saturating_sub(1));
        samples[idx]
    }

    #[test]
    fn wal_reads_complete_concurrently_without_waiting_for_active_write_transaction() {
        use std::sync::{Arc, mpsc};
        use std::time::Instant;

        let dir = std::env::temp_dir().join(format!(
            "bilimusic-wal-concurrent-read-{}",
            uuid::Uuid::new_v4()
        ));
        let db = Arc::new(Database::open_at(dir.clone()).unwrap());
        let initial_dirty = db.write_dirty_version();
        db.write_high(|conn| {
            conn.execute(
                "INSERT INTO playlists(id,name) VALUES('committed','Committed Row')",
                [],
            )
            .unwrap();
        })
        .unwrap();
        let after_seed_dirty = db.write_dirty_version();
        assert!(after_seed_dirty > initial_dirty);

        // Hold an active BEGIN IMMEDIATE write transaction with an uncommitted insert.
        let (tx_locked, rx_locked) = mpsc::channel();
        let (tx_release, rx_release) = mpsc::channel();
        let writer_db = Arc::clone(&db);
        let writer = std::thread::spawn(move || {
            writer_db
                .write_background(|conn| {
                    let tx = conn
                        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                        .unwrap();
                    tx.execute(
                        "INSERT INTO playlists(id,name) VALUES('uncommitted','In Flight')",
                        [],
                    )
                    .unwrap();
                    tx_locked.send(()).unwrap();
                    rx_release.recv().unwrap();
                    tx.commit().unwrap();
                })
                .unwrap();
        });

        rx_locked.recv().unwrap();

        // While the writer holds the write lock & active SQLite write transaction,
        // run 25 reads through the WAL read pool and confirm none wait on the writer.
        let mut latencies = Vec::with_capacity(25);
        let expected_session = db.account_session().unwrap();
        for _ in 0..25 {
            let started = Instant::now();
            let (names, session) = db
                .read_with_session(|conn, session| {
                    let mut stmt = conn
                        .prepare("SELECT name FROM playlists ORDER BY id")
                        .unwrap();
                    let names: Vec<String> = stmt
                        .query_map([], |row| row.get(0))
                        .unwrap()
                        .collect::<Result<Vec<_>, _>>()
                        .unwrap();
                    (names, session.to_owned())
                })
                .unwrap();
            latencies.push(started.elapsed());
            assert_eq!(names, vec!["Committed Row".to_owned()]);
            assert_eq!(session, expected_session);
        }
        // Pure reads must not bump dirty version.
        assert_eq!(db.write_dirty_version(), after_seed_dirty);

        let p95_latency = p95(&mut latencies);
        assert!(
            p95_latency < Duration::from_millis(15),
            "expected concurrent WAL read P95 < 15ms during active write tx, got {p95_latency:?}"
        );

        tx_release.send(()).unwrap();
        writer.join().unwrap();

        // After commit, dirty version advances and subsequent reads observe the new row.
        assert!(db.write_dirty_version() > after_seed_dirty);
        let names: Vec<String> = db
            .read(|conn| {
                let mut stmt = conn
                    .prepare("SELECT name FROM playlists ORDER BY id")
                    .unwrap();
                stmt.query_map([], |row| row.get(0))
                    .unwrap()
                    .collect::<Result<Vec<_>, _>>()
                    .unwrap()
            })
            .unwrap();
        assert_eq!(
            names,
            vec!["Committed Row".to_owned(), "In Flight".to_owned()]
        );

        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn high_priority_writes_preempt_queued_background_writers_with_bounded_latency() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering as AtomicOrdering};
        use std::sync::{Arc, Mutex as StdMutex, mpsc};
        use std::time::Instant;

        let dir =
            std::env::temp_dir().join(format!("bilimusic-qos-priority-{}", uuid::Uuid::new_v4()));
        let db = Arc::new(Database::open_at(dir.clone()).unwrap());

        // Part 1: Deterministic strict preemption ordering test.
        let order = Arc::new(StdMutex::new(Vec::<&'static str>::new()));
        let holder = db.lock_background().unwrap();

        let mut bg_threads = Vec::new();
        for _ in 0..3 {
            let db_clone = Arc::clone(&db);
            let order_clone = Arc::clone(&order);
            bg_threads.push(std::thread::spawn(move || {
                db_clone
                    .write_background(|_| {
                        order_clone.lock().unwrap().push("bg");
                    })
                    .unwrap();
            }));
        }
        // Wait until all 3 background writers are parked on the gate.
        loop {
            let queued = db.0.gate.state.lock().unwrap().background_waiters;
            if queued == 3 {
                break;
            }
            std::thread::sleep(Duration::from_millis(1));
        }

        // Now enqueue a High priority playback write while 3 background writers are already waiting.
        let db_high = Arc::clone(&db);
        let order_high = Arc::clone(&order);
        let (tx_high_done, rx_high_done) = mpsc::channel();
        let high_thread = std::thread::spawn(move || {
            db_high
                .write_high(|_| {
                    order_high.lock().unwrap().push("high");
                })
                .unwrap();
            tx_high_done.send(()).unwrap();
        });

        while !db.has_high_priority_waiters() {
            std::thread::sleep(Duration::from_millis(1));
        }
        // Release the initial holder: High MUST acquire strictly before ALL 3 queued background writers!
        drop(holder);
        rx_high_done.recv().unwrap();
        high_thread.join().unwrap();
        for t in bg_threads {
            t.join().unwrap();
        }
        assert_eq!(
            *order.lock().unwrap(),
            vec!["high", "bg", "bg", "bg"],
            "High priority writer must strictly preempt queued Background writers"
        );

        // Part 2: Latency regression test while background threads run batched writes.
        // Disable disk fsync on this temporary test database so the QoS preemption benchmark
        // measures WriteGate lock scheduling and SQLite WAL batch transactions without
        // shared-CI VM NTFS FlushFileBuffers disk-sync stalls.
        db.write_high(|conn| {
            conn.execute_batch("PRAGMA synchronous = OFF").unwrap();
        })
        .unwrap();

        let stop = Arc::new(AtomicBool::new(false));
        let bg_batches = Arc::new(AtomicUsize::new(0));
        let mut workers = Vec::new();
        for worker_id in 0..2 {
            let db_w = Arc::clone(&db);
            let stop_w = Arc::clone(&stop);
            let batches_w = Arc::clone(&bg_batches);
            workers.push(std::thread::spawn(move || {
                let items: Vec<usize> = (0..100).collect();
                let mut round = 0usize;
                while !stop_w.load(AtomicOrdering::Acquire) {
                    round += 1;
                    let _ = db_w.write_batched_background(&items, 5, |conn, chunk| {
                        let tx = conn.transaction()?;
                        for item in chunk {
                            let id = format!("bg-{worker_id}-{round}-{item}");
                            tx.execute(
                                "INSERT OR REPLACE INTO playlists(id,name) VALUES(?1,?2)",
                                [&id, &id],
                            )?;
                        }
                        tx.commit()?;
                        batches_w.fetch_add(1, AtomicOrdering::Release);
                        Ok::<(), rusqlite::Error>(())
                    });
                }
            }));
        }

        // Wait briefly for background workers to ramp up.
        let ramp_deadline = Instant::now() + Duration::from_secs(2);
        while bg_batches.load(AtomicOrdering::Acquire) == 0 && Instant::now() < ramp_deadline {
            std::thread::sleep(Duration::from_millis(1));
        }

        let batches_before_high = bg_batches.load(AtomicOrdering::Acquire);
        let mut wait_samples = Vec::with_capacity(20);
        for i in 0..20 {
            let started = Instant::now();
            let mut acquired = Duration::ZERO;
            db.write_high(|conn| {
                acquired = started.elapsed();
                let id = format!("checkpoint-{i}");
                conn.execute(
                    "INSERT OR REPLACE INTO playlists(id,name) VALUES(?1,?2)",
                    [&id, "Playback Checkpoint"],
                )
                .unwrap();
            })
            .unwrap();
            wait_samples.push(acquired);
            std::thread::sleep(Duration::from_millis(2));
        }
        let batches_during_high = bg_batches
            .load(AtomicOrdering::Acquire)
            .saturating_sub(batches_before_high);

        stop.store(true, AtomicOrdering::Release);
        for w in workers {
            w.join().unwrap();
        }
        assert!(
            bg_batches.load(AtomicOrdering::Acquire) > 0,
            "expected background workers to run batched writes during contention"
        );
        assert!(
            batches_during_high > 0,
            "expected background workers to keep making progress alongside high-priority writes"
        );

        let p95_wait = p95(&mut wait_samples);
        #[cfg(windows)]
        let max_p95 = Duration::from_millis(50);
        #[cfg(not(windows))]
        let max_p95 = Duration::from_millis(15);
        assert!(
            p95_wait <= max_p95,
            "expected High priority playback write lock-acquire P95 <= {max_p95:?} under background load, got {p95_wait:?}"
        );

        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn read_pool_is_lazy_bounded_enforces_memory_pragmas_and_rejects_writes() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};

        let dir = std::env::temp_dir().join(format!(
            "bilimusic-read-pool-bounds-{}",
            uuid::Uuid::new_v4()
        ));
        let db = Arc::new(Database::open_at(dir.clone()).unwrap());

        // Lazy creation: 0 read connections opened on startup!
        let initial = db.read_pool_snapshot();
        assert_eq!(initial.idle, 0);
        assert_eq!(initial.checked_out, 0);
        assert_eq!(initial.max_conns, MAX_READ_CONNS);
        assert!(initial.file_backed);

        // Verify PRAGMAs and read-only enforcement on a pooled connection.
        db.read(|conn| {
            let query_only: i64 = conn
                .query_row("PRAGMA query_only", [], |r| r.get(0))
                .unwrap();
            let cache_size: i64 = conn
                .query_row("PRAGMA cache_size", [], |r| r.get(0))
                .unwrap();
            let mmap_size: i64 = conn
                .query_row("PRAGMA mmap_size", [], |r| r.get(0))
                .unwrap();
            let busy_timeout: i64 = conn
                .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
                .unwrap();
            assert_eq!(query_only, 1);
            assert_eq!(cache_size, READ_CACHE_SIZE_KIB);
            assert_eq!(mmap_size, 0);
            assert_eq!(busy_timeout, READ_BUSY_TIMEOUT_MS as i64);

            // Any attempted write on a read-pool connection MUST fail safely.
            let write_attempt = conn.execute(
                "INSERT INTO playlists(id,name) VALUES('illegal','Must Fail')",
                [],
            );
            assert!(
                write_attempt.is_err(),
                "writes on pooled read-only connection must fail"
            );
        })
        .unwrap();

        let after_one = db.read_pool_snapshot();
        assert_eq!(after_one.idle, 1);
        assert_eq!(after_one.checked_out, 0);

        // Fan out MAX_READ_CONNS * 3 concurrent readers and verify active readers
        // NEVER exceed MAX_READ_CONNS.
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let mut readers = Vec::new();
        for _ in 0..(MAX_READ_CONNS * 3) {
            let db_r = Arc::clone(&db);
            let active_r = Arc::clone(&active);
            let peak_r = Arc::clone(&peak);
            readers.push(std::thread::spawn(move || {
                db_r.read(|conn| {
                    let now_active = active_r.fetch_add(1, AtomicOrdering::SeqCst) + 1;
                    peak_r.fetch_max(now_active, AtomicOrdering::SeqCst);
                    let snap = db_r.read_pool_snapshot();
                    assert!(snap.checked_out + snap.idle <= MAX_READ_CONNS);
                    let _: i64 = conn
                        .query_row("SELECT COUNT(*) FROM playlists", [], |r| r.get(0))
                        .unwrap();
                    std::thread::sleep(Duration::from_millis(8));
                    active_r.fetch_sub(1, AtomicOrdering::SeqCst);
                })
                .unwrap();
            }));
        }
        for r in readers {
            r.join().unwrap();
        }

        assert!(
            peak.load(AtomicOrdering::SeqCst) <= MAX_READ_CONNS,
            "peak concurrent readers exceeded MAX_READ_CONNS"
        );
        let settled = db.read_pool_snapshot();
        assert_eq!(settled.checked_out, 0);
        assert!(settled.idle <= MAX_READ_CONNS);

        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn profile_switch_and_replace_connection_isolate_and_drain_stale_readers() {
        use std::sync::{Arc, mpsc};

        let dir = std::env::temp_dir().join(format!(
            "bilimusic-profile-pool-isolation-{}",
            uuid::Uuid::new_v4()
        ));
        let db = Arc::new(Database::open_at(dir.clone()).unwrap());
        db.switch(Some(42), Some("SESSDATA=acctA")).unwrap();
        db.write_high(|conn| {
            conn.execute("INSERT INTO playlists(id,name) VALUES('a','Profile A')", [])
                .unwrap();
        })
        .unwrap();
        let session_a = db.account_session().unwrap();

        // Warm one idle reader on Profile A.
        let names_a: Vec<String> = db
            .read(|conn| {
                let mut stmt = conn.prepare("SELECT name FROM playlists").unwrap();
                stmt.query_map([], |r| r.get(0))
                    .unwrap()
                    .collect::<Result<Vec<_>, _>>()
                    .unwrap()
            })
            .unwrap();
        assert_eq!(names_a, vec!["Profile A".to_owned()]);
        let gen_a = db.read_pool_snapshot().generation;
        assert_eq!(db.read_pool_snapshot().idle, 1);

        // Hold a reader checked out on Profile A CONCURRENTLY while switching to Profile B!
        let (tx_checked_out, rx_checked_out) = mpsc::channel();
        let (tx_finish_old, rx_finish_old) = mpsc::channel();
        let old_reader_db = Arc::clone(&db);
        let expected_session_a = session_a.clone();
        let old_reader = std::thread::spawn(move || {
            old_reader_db
                .read_with_session(|conn, session| {
                    assert_eq!(session, expected_session_a);
                    tx_checked_out.send(()).unwrap();
                    rx_finish_old.recv().unwrap();
                    let name: String = conn
                        .query_row("SELECT name FROM playlists", [], |r| r.get(0))
                        .unwrap();
                    assert_eq!(name, "Profile A");
                })
                .unwrap();
        });
        rx_checked_out.recv().unwrap();

        // Switch to Profile B while the old Profile A reader is still checked out!
        db.switch(Some(43), Some("SESSDATA=acctB")).unwrap();
        let after_switch = db.read_pool_snapshot();
        assert!(after_switch.generation > gen_a);
        assert_eq!(after_switch.idle, 0);
        assert_eq!(after_switch.checked_out, 0);

        let session_b = db.account_session().unwrap();
        assert_ne!(session_b, session_a);
        db.write_high(|conn| {
            conn.execute("INSERT INTO playlists(id,name) VALUES('b','Profile B')", [])
                .unwrap();
        })
        .unwrap();

        // New reads immediately see ONLY Profile B even while the stale Profile A reader is open.
        let (name_b, seen_session) = db
            .read_with_session(|conn, session| {
                let name: String = conn
                    .query_row("SELECT name FROM playlists", [], |r| r.get(0))
                    .unwrap();
                (name, session.to_owned())
            })
            .unwrap();
        assert_eq!(name_b, "Profile B");
        assert_eq!(seen_session, session_b);

        // Now release the stale Profile A reader: it MUST be dropped, NEVER returned to Profile B's pool!
        tx_finish_old.send(()).unwrap();
        old_reader.join().unwrap();

        let snap_after_stale_return = db.read_pool_snapshot();
        assert_eq!(snap_after_stale_return.checked_out, 0);
        assert_eq!(
            snap_after_stale_return.idle, 1,
            "stale Profile A reader must be dropped and never inserted into Profile B's idle pool"
        );

        // Multiple subsequent reads must ALL see Profile B.
        for _ in 0..(MAX_READ_CONNS + 2) {
            let name: String = db
                .read(|conn| {
                    conn.query_row("SELECT name FROM playlists", [], |r| r.get(0))
                        .unwrap()
                })
                .unwrap();
            assert_eq!(name, "Profile B");
        }

        // Also verify replace_connection cleanly drains & switches to an in-memory connection.
        let replacement = Connection::open_in_memory().unwrap();
        super::super::migrations::migrate(&replacement).unwrap();
        replacement
            .execute(
                "INSERT INTO playlists(id,name) VALUES('mem','Replaced Mem')",
                [],
            )
            .unwrap();
        let gen_before_replace = db.read_pool_snapshot().generation;
        db.replace_connection(replacement).unwrap();
        let after_replace = db.read_pool_snapshot();
        assert!(after_replace.generation > gen_before_replace);
        assert!(!after_replace.file_backed);
        assert_eq!(after_replace.idle, 0);
        let replaced_name: String = db
            .read(|conn| {
                conn.query_row("SELECT name FROM playlists", [], |r| r.get(0))
                    .unwrap()
            })
            .unwrap();
        assert_eq!(replaced_name, "Replaced Mem");

        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn in_memory_database_falls_back_seamlessly_for_reads_and_priority_writes() {
        let db = Database::in_memory().unwrap();
        assert!(!db.read_pool_snapshot().file_backed);
        let initial_dirty = db.write_dirty_version();

        db.write_high(|conn| {
            conn.execute("INSERT INTO playlists(id,name) VALUES('h','High')", [])
                .unwrap();
        })
        .unwrap();
        assert!(db.write_dirty_version() > initial_dirty);

        db.write_background(|conn| {
            conn.execute(
                "INSERT INTO playlists(id,name) VALUES('b','Background')",
                [],
            )
            .unwrap();
        })
        .unwrap();

        let batch = ["c1", "c2", "c3"];
        db.write_batched_background(&batch, 2, |conn, chunk| {
            for id in chunk {
                conn.execute("INSERT INTO playlists(id,name) VALUES(?1,?1)", [id])?;
            }
            Ok::<(), rusqlite::Error>(())
        })
        .unwrap()
        .unwrap();

        let session = db.account_session().unwrap();
        let (count, read_session) = db
            .read_with_session(|conn, s| {
                let count: i64 = conn
                    .query_row("SELECT COUNT(*) FROM playlists", [], |r| r.get(0))
                    .unwrap();
                (count, s.to_owned())
            })
            .unwrap();
        assert_eq!(count, 5);
        assert_eq!(read_session, session);

        let direct_count: i64 = db
            .read(|conn| {
                conn.query_row("SELECT COUNT(*) FROM playlists", [], |r| r.get(0))
                    .unwrap()
            })
            .unwrap();
        assert_eq!(direct_count, 5);
    }

    #[test]
    fn pooled_read_peeks_cached_loudness_without_write_error_on_file_backed_db() {
        use crate::domain::loudness::LoudnessDescriptor;
        use crate::infrastructure::repositories::loudness::LoudnessRepository;

        let dir = std::env::temp_dir().join(format!(
            "bilimusic-wal-loudness-peek-{}",
            uuid::Uuid::new_v4()
        ));
        let db = Database::open_at(dir.clone()).unwrap();
        let session = db.account_session().unwrap();
        let descriptor = LoudnessDescriptor::from_volume(
            "BVloudtest1",
            7,
            &serde_json::json!({ "measured_i": -12.0 }),
        )
        .unwrap();

        db.write_high(|conn| {
            LoudnessRepository::save_for_session(conn, &session, &descriptor).unwrap();
        })
        .unwrap();

        // Pooled read-only connection MUST read cached loudness accurately via `peek`
        // (whereas `get` attempts `UPDATE loudness_cache` and fails on `query_only = ON`).
        let (peeked, get_result) = db
            .read_with_session(|conn, active_session| {
                assert_eq!(active_session, session);
                let peeked = LoudnessRepository::peek(conn, "BVloudtest1", 7).unwrap();
                let get_result = LoudnessRepository::get(conn, "BVloudtest1", 7);
                (peeked, get_result)
            })
            .unwrap();

        let loaded = peeked.expect("cached loudness must be returned on file-backed read pool");
        assert_eq!(loaded.gain_db(), -7.0);
        assert!(
            get_result.is_err(),
            "LoudnessRepository::get performs UPDATE and must fail on query_only pooled reader"
        );

        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn pooled_read_lists_and_reads_custom_ordered_imported_playlist_on_file_backed_db() {
        use crate::infrastructure::repositories::imported_entries::{self, Change, SeedRow, Song};
        use crate::infrastructure::repositories::library::TrackInput;
        use crate::infrastructure::repositories::playlists::{self, PlaylistRepository};

        let dir = std::env::temp_dir().join(format!(
            "bilimusic-wal-imported-playlist-{}",
            uuid::Uuid::new_v4()
        ));
        let db = Database::open_at(dir.clone()).unwrap();
        let playlist_id = format!("import:{}", uuid::Uuid::new_v4());
        let rows = vec![
            SeedRow {
                order: 0,
                song: Song {
                    source_id: "src-1".into(),
                    title: "First Song".into(),
                    artists: vec!["Artist A".into()],
                    aliases: vec![],
                    duration_seconds: Some(180.0),
                    album: None,
                    cover_url: Some("https://cover.example/first.jpg".into()),
                },
            },
            SeedRow {
                order: 1,
                song: Song {
                    source_id: "src-2".into(),
                    title: "Second Song".into(),
                    artists: vec!["Artist B".into()],
                    aliases: vec![],
                    duration_seconds: Some(200.0),
                    album: None,
                    cover_url: Some("https://cover.example/second.jpg".into()),
                },
            },
        ];

        let (entry_0, entry_1) = db
            .write_high(|conn| {
                imported_entries::seed(conn, &playlist_id, "Imported Mix", "netease", &rows)
                    .unwrap();
                let entries = imported_entries::list(conn, &playlist_id).unwrap();
                assert_eq!(entries.len(), 2);
                let changes = vec![
                    Change {
                        entry_id: entries[0].entry_id.clone(),
                        expected_revision: entries[0].revision.clone(),
                        track: TrackInput {
                            id: "bilibili:BV1GJ411x7h7:1".into(),
                            bvid: "BV1GJ411x7h7".into(),
                            aid: None,
                            cid: 1,
                            page: 1,
                            source_title: "First".into(),
                            source_title_context: None,
                            title: "First".into(),
                            artist: Some("Artist A".into()),
                            album: None,
                            cover_url: Some("https://cover.example/first.jpg".into()),
                            duration_seconds: 180,
                            uploader_id: None,
                            uploader_name: None,
                        },
                        mode: "automatic".into(),
                    },
                    Change {
                        entry_id: entries[1].entry_id.clone(),
                        expected_revision: entries[1].revision.clone(),
                        track: TrackInput {
                            id: "bilibili:BV1GJ411x7h8:2".into(),
                            bvid: "BV1GJ411x7h8".into(),
                            aid: None,
                            cid: 2,
                            page: 1,
                            source_title: "Second".into(),
                            source_title_context: None,
                            title: "Second".into(),
                            artist: Some("Artist B".into()),
                            album: None,
                            cover_url: Some("https://cover.example/second.jpg".into()),
                            duration_seconds: 200,
                            uploader_id: None,
                            uploader_name: None,
                        },
                        mode: "automatic".into(),
                    },
                ];
                imported_entries::bind(conn, &playlist_id, &changes).unwrap();
                // Reverse the order so custom_tracks + imported_entries::entry_ids_by_track runs!
                crate::sync::playlist_order::save(
                    conn,
                    &dir,
                    &playlist_id,
                    &[entries[1].entry_id.clone(), entries[0].entry_id.clone()],
                )
                .unwrap();
                (entries[0].entry_id.clone(), entries[1].entry_id.clone())
            })
            .unwrap();
        assert_ne!(entry_0, entry_1);

        // Execute playlists_list, playlist_tracks, and download_page on a query_only pooled WAL reader.
        let (listed, tracks, page) = db
            .read(|conn| {
                let listed = PlaylistRepository::list(conn).unwrap();
                let tracks = PlaylistRepository::tracks(conn, &playlist_id).unwrap();
                let page = playlists::download_page(conn, &playlist_id, 0).unwrap();
                (listed, tracks, page)
            })
            .unwrap();

        let imported = listed
            .iter()
            .find(|p| p.id == playlist_id)
            .expect("imported playlist must appear in playlists_list");
        assert_eq!(
            imported.cover_url.as_deref(),
            Some("https://cover.example/second.jpg"),
            "ordered cover must reflect the reordered first track"
        );
        let track_ids: Vec<&str> = tracks.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(
            track_ids,
            vec!["bilibili:BV1GJ411x7h8:2", "bilibili:BV1GJ411x7h7:1"]
        );
        let page_ids: Vec<&str> = page.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(page_ids, track_ids);

        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn pooled_read_maintains_consistent_deferred_snapshot_and_releases_tx_before_idle() {
        use std::sync::{Arc, mpsc};

        let dir = std::env::temp_dir().join(format!(
            "bilimusic-wal-deferred-snapshot-{}",
            uuid::Uuid::new_v4()
        ));
        let db = Arc::new(Database::open_at(dir.clone()).unwrap());
        db.write_high(|conn| {
            conn.execute("INSERT INTO playlists(id,name) VALUES('p1','Initial')", [])
                .unwrap();
        })
        .unwrap();

        let (tx_snapshot_acquired, rx_snapshot_acquired) = mpsc::channel();
        let (tx_write_committed, rx_write_committed) = mpsc::channel();

        let reader_db = Arc::clone(&db);
        let reader = std::thread::spawn(move || {
            reader_db
                .read(|conn| {
                    assert!(
                        !conn.is_autocommit(),
                        "pooled read closure must execute inside an explicit BEGIN DEFERRED transaction"
                    );
                    let first_count: i64 = conn
                        .query_row("SELECT COUNT(*) FROM playlists", [], |r| r.get(0))
                        .unwrap();
                    assert_eq!(first_count, 1);

                    // Wait for the main thread to commit a second row while our read tx stays open.
                    tx_snapshot_acquired.send(()).unwrap();
                    rx_write_committed.recv().unwrap();

                    // Second SELECT in the same `database.read` closure MUST see the exact same snapshot!
                    let second_count: i64 = conn
                        .query_row("SELECT COUNT(*) FROM playlists", [], |r| r.get(0))
                        .unwrap();
                    assert_eq!(
                        second_count, 1,
                        "multi-statement pooled read must observe a consistent point-in-time snapshot"
                    );
                })
                .unwrap();
        });

        rx_snapshot_acquired.recv().unwrap();
        db.write_high(|conn| {
            conn.execute(
                "INSERT INTO playlists(id,name) VALUES('p2','Concurrent Commit')",
                [],
            )
            .unwrap();
        })
        .unwrap();
        tx_write_committed.send(()).unwrap();
        reader.join().unwrap();

        // Reader returned to idle cleanly with its read transaction closed!
        let snap = db.read_pool_snapshot();
        assert_eq!(snap.checked_out, 0);
        assert_eq!(snap.idle, 1);

        // Next read observes the committed second row.
        let latest_count: i64 = db
            .read(|conn| {
                conn.query_row("SELECT COUNT(*) FROM playlists", [], |r| r.get(0))
                    .unwrap()
            })
            .unwrap();
        assert_eq!(latest_count, 2);

        // Because idle readers do NOT hold open transactions, WAL truncate checkpoint is unblocked!
        let (busy, _log, _checkpointed): (i64, i64, i64) = db
            .write_high(|conn| {
                conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })
                .unwrap()
            })
            .unwrap();
        assert_eq!(
            busy, 0,
            "idle pooled reader must release its read transaction so WAL checkpointing is never pinned"
        );

        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn writer_guard_drop_resets_read_pool_and_session_on_same_path_connection_replacement() {
        let dir = std::env::temp_dir().join(format!(
            "bilimusic-same-path-replace-{}",
            uuid::Uuid::new_v4()
        ));
        let db = Database::open_at(dir.clone()).unwrap();
        let same_path = Database::active_database_path(&dir);

        // Warm one idle pooled reader.
        let _: i64 = db
            .read(|conn| {
                conn.query_row("SELECT COUNT(*) FROM playlists", [], |r| r.get(0))
                    .unwrap()
            })
            .unwrap();
        let gen_before = db.read_pool_snapshot().generation;
        assert_eq!(db.read_pool_snapshot().idle, 1);
        let session_before = db.account_session().unwrap();
        let dirty_before = db.write_dirty_version();

        // Directly replace the writer connection via DerefMut at the EXACT SAME file path
        // (matching the pattern used in sync/engine.rs & sync/statistics_v2.rs tests).
        {
            let mut guard = db.0.lock().unwrap();
            *guard = Connection::open(&same_path).unwrap();
        }

        let snap_after = db.read_pool_snapshot();
        assert!(
            snap_after.generation > gen_before,
            "same-path connection replacement must bump ReadPool generation"
        );
        assert_eq!(
            snap_after.idle, 0,
            "same-path connection replacement must drain old idle readers"
        );
        assert!(db.write_dirty_version() > dirty_before);

        let session_after = db.account_session().unwrap();
        assert_ne!(
            session_after, session_before,
            "cached account_session must refresh after same-path connection replacement"
        );
        let primary_session = account_session(&db.0.lock().unwrap()).unwrap();
        assert_eq!(session_after, primary_session);

        let pooled_session = db
            .read_with_session(|_conn, session| session.to_owned())
            .unwrap();
        assert_eq!(pooled_session, primary_session);

        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
