//! Windows root management for plugin Blob storage.
//!
//! `index.sqlite3` and unfinished uploads stay in the application data
//! directory; only the content-addressed chunk tree moves. A migration copies
//! and verifies every chunk, atomically rewrites `blob-root.json`, and keeps
//! the old tree until the user deletes it. Interrupted migrations keep the old
//! root authoritative: the next initialization removes the partial target
//! copy, as `docs/PLUGIN_BLOB_STORAGE.md` §10 requires.

use super::{
    BlobError, BlobStorage,
    params::{MIGRATION_HEADROOM_BYTES, ROOT_MARKER},
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        RwLock,
        atomic::{AtomicBool, Ordering},
    },
};

const CONFIG_FILE: &str = "blob-root.json";
const JOURNAL_FILE: &str = "blob-migration.json";

#[derive(Debug)]
pub(super) struct RootState {
    data: RwLock<PathBuf>,
    migrating: AtomicBool,
    /// Held shared by one data-plane operation and exclusively by a
    /// migration, so a copy never starts on a tree that is still being
    /// written.
    activity: RwLock<()>,
}

impl RootState {
    pub(super) fn new(data: PathBuf) -> Self {
        Self {
            data: RwLock::new(data),
            migrating: AtomicBool::new(false),
            activity: RwLock::new(()),
        }
    }

    pub(super) fn data(&self) -> PathBuf {
        self.data
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    pub(super) fn set_data(&self, path: PathBuf) {
        *self.data.write().unwrap_or_else(|error| error.into_inner()) = path;
    }

    pub(super) fn migrating(&self) -> bool {
        self.migrating.load(Ordering::Acquire)
    }

    /// Marks the migration and waits until every operation that started
    /// before it has left the chunk tree.
    fn begin_migration(&self) -> Result<MigrationGuard<'_>, BlobError> {
        if self
            .migrating
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err(BlobError::Migrating);
        }
        let activity = self
            .activity
            .write()
            .unwrap_or_else(|error| error.into_inner());
        Ok(MigrationGuard {
            migrating: &self.migrating,
            activity,
        })
    }

    /// Shared guard for one data-plane call. Refuses new work as soon as a
    /// migration owns the tree, including work that was still waiting for
    /// the lock.
    pub(super) fn activity(&self) -> Result<std::sync::RwLockReadGuard<'_, ()>, BlobError> {
        if self.migrating() {
            return Err(BlobError::Migrating);
        }
        // Do not queue behind a migration that is already waiting for the
        // writer lock: plugin calls must fail fast with `storage_migrating`.
        let guard = self.activity.try_read().map_err(|_| BlobError::Migrating)?;
        if self.migrating() {
            return Err(BlobError::Migrating);
        }
        Ok(guard)
    }
}

struct MigrationGuard<'a> {
    migrating: &'a AtomicBool,
    activity: std::sync::RwLockWriteGuard<'a, ()>,
}

impl Drop for MigrationGuard<'_> {
    fn drop(&mut self) {
        self.migrating.store(false, Ordering::Release);
        let _ = &self.activity;
    }
}

/// Persisted root preference. A missing file means the default root; a file the
/// host cannot read or parse is reported as unavailable instead of being
/// silently ignored, so a half-corrupted preference never looks like data loss.
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RootConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    data_root: Option<PathBuf>,
    /// Source tree of the last successful migration. It is kept on disk until
    /// the user explicitly deletes it from the settings page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    previous_root: Option<PathBuf>,
}

/// Interrupted-migration journal. It is written before the copy starts, while
/// the config still names the old root, and removed after the config switch.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MigrationJournal {
    source: PathBuf,
    target: PathBuf,
}

/// Root state for the settings page. `root` and `previousRoot` are real host
/// paths: they stay in the app window and never reach a plugin session.
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobLocation {
    pub supported: bool,
    pub root: String,
    pub default_root: String,
    pub previous_root: Option<String>,
    pub available: bool,
}

/// A folder the user picked, with the space check already applied. The token
/// is single-use and expires; the path is only shown in the host settings page.
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobMigrationTarget {
    pub token: String,
    pub path: String,
    pub copy_bytes: u64,
    pub required_bytes: u64,
    pub available_bytes: u64,
}

/// Result of a finished migration, for the settings page confirmation.
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobMigrationReport {
    pub copied_bytes: u64,
    pub chunk_count: u64,
    pub root: String,
    pub previous_root: String,
}

impl BlobStorage {
    /// Whether this build offers root management. The switch is Windows-only:
    /// other platforms keep Blob in their application sandbox.
    pub fn root_supported() -> bool {
        cfg!(windows)
    }

    pub fn location(&self) -> BlobLocation {
        let default_root = self.root.join("data");
        let Ok(config) = self.read_config() else {
            return BlobLocation {
                supported: Self::root_supported(),
                root: default_root.display().to_string(),
                default_root: default_root.display().to_string(),
                previous_root: None,
                available: false,
            };
        };
        let root = self.data_root();
        BlobLocation {
            supported: Self::root_supported(),
            available: root.is_dir(),
            root: root.display().to_string(),
            default_root: default_root.display().to_string(),
            previous_root: config
                .previous_root
                .filter(|path| path.is_dir())
                .map(|path| path.display().to_string()),
        }
    }

    /// Applies `blob-root.json` and rolls back an interrupted copy. Called by
    /// `initialize`, i.e. only once a plugin actually uses Blob storage.
    pub(super) fn load_root(&self) -> Result<(), BlobError> {
        self.recover_interrupted(self.read_config()?)?;
        if let Some(root) = self.read_config()?.data_root {
            if !root.is_dir() {
                return Err(BlobError::Unavailable);
            }
            self.set_data_root(root);
        } else {
            self.set_data_root(self.root.join("data"));
        }
        Ok(())
    }

    /// Writes the ownership marker into the active root. Deleting a previous
    /// copy later requires it, so no unrelated folder can be removed.
    pub(super) fn mark_root(&self) -> Result<(), BlobError> {
        let marker = self.data_root().join(ROOT_MARKER);
        if !marker.exists() {
            fs::write(&marker, b"BiliMusic plugin Blob storage\n").map_err(BlobError::Io)?;
        }
        Ok(())
    }

    /// Validates a picked folder and computes the D-16 headroom requirement.
    /// The target must be an existing, empty, writable, local fixed-disk
    /// directory outside system, install, sync and Blob paths.
    pub fn validate_target(&self, target: &Path) -> Result<(PathBuf, u64, u64, u64), BlobError> {
        if !Self::root_supported() {
            return Err(BlobError::Unsupported);
        }
        let target = validate_location(target)?;
        let source = fs::canonicalize(self.data_root()).unwrap_or_else(|_| self.data_root());
        if target == source || target.starts_with(&source) || source.starts_with(&target) {
            return Err(BlobError::Invalid);
        }
        if !is_empty_directory(&target)? {
            return Err(BlobError::Invalid);
        }
        probe_writable(&target)?;
        let copy_bytes = self.physical_bytes()?;
        let required = migration_required(copy_bytes);
        let available = available_bytes(&target)?;
        if available < required {
            return Err(BlobError::InsufficientSpace {
                required,
                available,
            });
        }
        Ok((target, copy_bytes, required, available))
    }

    /// Copies and verifies the chunk tree, then switches `blob-root.json`. The
    /// old tree is never removed here; `delete_previous_root` does that after
    /// the user confirms.
    pub fn migrate_to(&self, target: &Path) -> Result<BlobMigrationReport, BlobError> {
        let _guard = self.state.begin_migration()?;
        let (target, _, _, _) = self.validate_target(target)?;
        let source = self.data_root();
        let journal_path = self.root.join(JOURNAL_FILE);
        write_json(
            &journal_path,
            &MigrationJournal {
                source: source.clone(),
                target: target.clone(),
            },
        )?;
        let result = self
            .copy_tree(&source, &target)
            .and_then(|(bytes, chunks)| {
                self.switch_root(&source, &target)?;
                Ok((bytes, chunks))
            });
        match result {
            Ok((bytes, chunks)) => {
                let _ = fs::remove_file(&journal_path);
                Ok(BlobMigrationReport {
                    copied_bytes: bytes,
                    chunk_count: chunks,
                    root: target.display().to_string(),
                    previous_root: source.display().to_string(),
                })
            }
            Err(error) => {
                // Nothing switched, so the old root is authoritative; remove
                // the partial copy and its journal.
                let _ = remove_rollback_target(&target);
                let _ = fs::remove_file(&journal_path);
                Err(error)
            }
        }
    }

    /// Deletes the old copy left by a successful migration. Only a directory
    /// carrying the host marker and matching the recorded previous root can
    /// be removed.
    pub fn delete_previous_root(&self) -> Result<(), BlobError> {
        let mut config = self.read_config()?;
        let Some(previous) = config.previous_root.clone() else {
            return Err(BlobError::NotFound);
        };
        let current = self.data_root();
        if previous == current {
            config.previous_root = None;
            return self.write_config(&config);
        }
        if previous.exists() {
            remove_marked_tree(&previous)?;
        }
        config.previous_root = None;
        self.write_config(&config)
    }

    /// Points the store back at the default root. The settings page only
    /// offers this while the configured root is unavailable, i.e. when there
    /// is nothing to copy from.
    pub fn reset_root(&self) -> Result<BlobLocation, BlobError> {
        let mut config = self.read_config()?;
        config.data_root = None;
        config.previous_root = None;
        let journal = self.root.join(JOURNAL_FILE);
        if let Ok(text) = fs::read_to_string(&journal)
            && let Ok(journal) = serde_json::from_str::<MigrationJournal>(&text)
        {
            let _ = remove_rollback_target(&journal.target);
        }
        let _ = fs::remove_file(&journal);
        self.write_config(&config)?;
        self.set_data_root(self.root.join("data"));
        Ok(self.location())
    }

    fn copy_tree(&self, source: &Path, target: &Path) -> Result<(u64, u64), BlobError> {
        if !source.is_dir() {
            return Err(BlobError::Unavailable);
        }
        fs::create_dir_all(target).map_err(BlobError::Io)?;
        fs::write(target.join(ROOT_MARKER), b"BiliMusic plugin Blob storage\n")
            .map_err(BlobError::Io)?;
        let mut copied = 0u64;
        let mut chunks = 0u64;
        copy_directory(source, target, &mut copied, &mut chunks)?;
        Ok((copied, chunks))
    }

    fn switch_root(&self, source: &Path, target: &Path) -> Result<(), BlobError> {
        // The metadata database does not move, so verify it still opens before
        // the config switch. After the atomic write nothing below can fail; a
        // failed write leaves the old root authoritative.
        self.open_unchecked()?;
        let mut config = self.read_config()?;
        config.data_root = Some(target.to_path_buf());
        config.previous_root = Some(source.to_path_buf());
        self.write_config(&config)?;
        self.set_data_root(target.to_path_buf());
        Ok(())
    }

    fn recover_interrupted(&self, config: RootConfig) -> Result<(), BlobError> {
        let journal_path = self.root.join(JOURNAL_FILE);
        let Ok(text) = fs::read_to_string(&journal_path) else {
            return Ok(());
        };
        let Ok(journal) = serde_json::from_str::<MigrationJournal>(&text) else {
            let _ = fs::remove_file(&journal_path);
            return Ok(());
        };
        match config.data_root.as_deref() {
            // The config switch happened; only the journal is stale.
            Some(root) if root == journal.target.as_path() => {}
            // The copy was interrupted; the old root is still authoritative.
            _ => remove_rollback_target(&journal.target)?,
        }
        let _ = fs::remove_file(&journal_path);
        Ok(())
    }

    fn physical_bytes(&self) -> Result<u64, BlobError> {
        if !self.index_path().try_exists().map_err(BlobError::Io)? {
            return Ok(0);
        }
        self.open_unchecked()?
            .query_row(
                "SELECT coalesce(sum(length), 0) FROM blob_chunk",
                [],
                |row| row.get(0),
            )
            .map_err(BlobError::Database)
    }

    fn read_config(&self) -> Result<RootConfig, BlobError> {
        let path = self.root.join(CONFIG_FILE);
        match fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text).map_err(|_| BlobError::Unavailable),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(RootConfig::default()),
            Err(_) => Err(BlobError::Unavailable),
        }
    }

    fn write_config(&self, config: &RootConfig) -> Result<(), BlobError> {
        write_json(&self.root.join(CONFIG_FILE), config)
    }
}

fn migration_required(copy_bytes: u64) -> u64 {
    // ceil(copyBytes × 1.1) without floating point: add 10% rounded up.
    copy_bytes
        .saturating_add(copy_bytes.div_ceil(10))
        .saturating_add(MIGRATION_HEADROOM_BYTES)
}

fn write_json(path: &Path, value: &impl Serialize) -> Result<(), BlobError> {
    let temporary = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec(value).map_err(|_| BlobError::Invalid)?;
    {
        let mut file = fs::File::create(&temporary).map_err(BlobError::Io)?;
        file.write_all(&bytes).map_err(BlobError::Io)?;
        file.sync_all().map_err(BlobError::Io)?;
    }
    fs::rename(&temporary, path).map_err(BlobError::Io)
}

fn is_empty_directory(path: &Path) -> Result<bool, BlobError> {
    let mut entries = fs::read_dir(path).map_err(BlobError::Io)?;
    Ok(entries.next().is_none())
}

fn probe_writable(path: &Path) -> Result<(), BlobError> {
    let probe = path.join(format!(".bilimusic-blob-probe-{}", uuid::Uuid::new_v4()));
    let result = fs::write(&probe, b"probe").and_then(|()| fs::remove_file(&probe));
    match result {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
            Err(BlobError::Unavailable)
        }
        Err(error) => Err(BlobError::Io(error)),
    }
}

/// Recursively copies one tree. Chunk files whose name is a SHA-256 hash are
/// verified against their content while copying; a mismatch aborts the whole
/// migration before the config switch.
fn copy_directory(
    source: &Path,
    target: &Path,
    copied: &mut u64,
    chunks: &mut u64,
) -> Result<(), BlobError> {
    for entry in fs::read_dir(source).map_err(BlobError::Io)? {
        let entry = entry.map_err(BlobError::Io)?;
        let file_type = entry.file_type().map_err(BlobError::Io)?;
        let name = entry.file_name();
        let destination = target.join(&name);
        if file_type.is_symlink() {
            // Never follow a link out of the managed tree.
            return Err(BlobError::Invalid);
        }
        if file_type.is_dir() {
            fs::create_dir_all(&destination).map_err(BlobError::Io)?;
            copy_directory(&entry.path(), &destination, copied, chunks)?;
            continue;
        }
        if name == ROOT_MARKER {
            continue;
        }
        // Only files directly under `chunks/` are content-addressed chunks;
        // anything else in the tree is copied verbatim.
        let chunk = entry
            .path()
            .parent()
            .and_then(Path::file_name)
            .is_some_and(|parent| parent == "chunks")
            && is_chunk_name(&name);
        let mut bytes = Vec::new();
        fs::File::open(entry.path())
            .map_err(BlobError::Io)?
            .read_to_end(&mut bytes)
            .map_err(BlobError::Io)?;
        if chunk && crate::sync::causal::hash(&bytes) != name.to_string_lossy() {
            return Err(BlobError::Invalid);
        }
        let mut file = fs::File::create(&destination).map_err(BlobError::Io)?;
        file.write_all(&bytes).map_err(BlobError::Io)?;
        file.sync_all().map_err(BlobError::Io)?;
        *copied = copied.saturating_add(bytes.len() as u64);
        if chunk {
            *chunks += 1;
        }
    }
    Ok(())
}

fn is_chunk_name(name: &std::ffi::OsStr) -> bool {
    let name = name.to_string_lossy();
    name.len() == 64 && name.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Removes a tree only when it carries the host marker; used for the explicit
/// "delete old copy" action.
fn remove_marked_tree(path: &Path) -> Result<(), BlobError> {
    if !path.join(ROOT_MARKER).is_file() {
        return Err(BlobError::Invalid);
    }
    fs::remove_dir_all(path).map_err(BlobError::Io)
}

/// Rollback is allowed to finish a target the host had just created, even if
/// it crashed before writing the marker: an empty directory we reserved is
/// ours, while a non-empty one without the marker is never touched.
fn remove_rollback_target(path: &Path) -> Result<(), BlobError> {
    if !path.exists() {
        return Ok(());
    }
    if path.join(ROOT_MARKER).is_file() {
        return fs::remove_dir_all(path).map_err(BlobError::Io);
    }
    if is_empty_directory(path)? {
        return fs::remove_dir(path).map_err(BlobError::Io);
    }
    Err(BlobError::Invalid)
}

#[cfg(windows)]
fn validate_location(path: &Path) -> Result<PathBuf, BlobError> {
    use std::os::windows::fs::MetadataExt;

    if !path.is_absolute() {
        return Err(BlobError::Invalid);
    }
    let metadata = fs::symlink_metadata(path).map_err(|_| BlobError::Unavailable)?;
    if !metadata.is_dir() {
        return Err(BlobError::Invalid);
    }
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(BlobError::Invalid);
    }
    let canonical = fs::canonicalize(path).map_err(|_| BlobError::Unavailable)?;
    if is_system_path(&canonical) || is_sync_path(&canonical) {
        return Err(BlobError::Invalid);
    }
    if !is_fixed_drive(&canonical) {
        return Err(BlobError::Invalid);
    }
    Ok(canonical)
}

#[cfg(not(windows))]
fn validate_location(_path: &Path) -> Result<PathBuf, BlobError> {
    Err(BlobError::Unsupported)
}

#[cfg(windows)]
fn is_fixed_drive(path: &Path) -> bool {
    use std::{ffi::OsString, os::windows::ffi::OsStrExt, path::Prefix};
    use windows::Win32::Storage::FileSystem::GetDriveTypeW;
    use windows::Win32::System::WindowsProgramming::DRIVE_FIXED;
    use windows::core::PCWSTR;

    // Canonical paths use the `\\?\` prefix, so read the drive letter from
    // the path prefix instead of from `ancestors()`, which keeps the verbatim
    // form that `GetDriveTypeW` does not accept.
    let Some(std::path::Component::Prefix(prefix)) = path.components().next() else {
        return false;
    };
    let letter = match prefix.kind() {
        Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => letter,
        _ => return false,
    };
    let volume = OsString::from(format!("{}:\\", letter as char));
    let mut wide: Vec<u16> = volume.encode_wide().collect();
    wide.push(0);
    // SAFETY: `wide` is NUL-terminated and lives for the duration of the call.
    unsafe { GetDriveTypeW(PCWSTR(wide.as_ptr())) == DRIVE_FIXED }
}

#[cfg(windows)]
fn available_bytes(path: &Path) -> Result<u64, BlobError> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    use windows::core::PCWSTR;

    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);
    let mut free = 0u64;
    // SAFETY: `wide` is NUL-terminated; `free` is a valid out pointer.
    unsafe {
        GetDiskFreeSpaceExW(PCWSTR(wide.as_ptr()), Some(&mut free), None, None)
            .map_err(|_| BlobError::Unavailable)?
    };
    Ok(free)
}

#[cfg(not(windows))]
fn available_bytes(_path: &Path) -> Result<u64, BlobError> {
    Err(BlobError::Unsupported)
}

#[cfg(windows)]
fn is_system_path(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;

    let normalized = |value: &std::ffi::OsStr| -> PathBuf {
        let wide: Vec<u16> = value.encode_wide().collect();
        // Only used for prefix checks; canonicalize is not needed because the
        // source is the process environment.
        PathBuf::from(String::from_utf16_lossy(&wide))
    };
    let mut roots: Vec<PathBuf> = [
        "SystemRoot",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramData",
    ]
    .iter()
    .filter_map(std::env::var_os)
    .map(|value| normalized(&value))
    .filter_map(|path| fs::canonicalize(path).ok())
    .collect();
    if let Some(executable) = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(Path::to_path_buf))
        .and_then(|path| fs::canonicalize(path).ok())
    {
        roots.push(executable);
    }
    if path.ancestors().count() <= 1 {
        // Drive root, e.g. `D:\`.
        return true;
    }
    roots.iter().any(|root| path.starts_with(root))
}

#[cfg(windows)]
fn is_sync_path(path: &Path) -> bool {
    ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"]
        .iter()
        .filter_map(std::env::var_os)
        .map(PathBuf::from)
        .filter_map(|path| fs::canonicalize(path).ok())
        .any(|root| path.starts_with(root))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::plugins::blob::BlobWrite;

    fn temporary() -> (PathBuf, std::path::PathBuf) {
        let base =
            std::env::temp_dir().join(format!("bilimusic-blob-root-{}", uuid::Uuid::new_v4()));
        let root = base.join("plugin-blobs");
        fs::create_dir_all(&root).unwrap();
        (base, root)
    }

    fn storage(root: &Path) -> BlobStorage {
        let storage = BlobStorage::at(root);
        storage.initialize().unwrap();
        storage
    }

    #[test]
    fn default_root_is_marked_and_reported() {
        let (base, root) = temporary();
        let storage = storage(&root);
        assert_eq!(
            storage.location().root,
            root.join("data").display().to_string()
        );
        assert!(root.join("data").join(ROOT_MARKER).is_file());
        drop(storage);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn migration_required_rounds_the_copy_size_up_to_ten_percent() {
        assert_eq!(migration_required(0), MIGRATION_HEADROOM_BYTES);
        assert_eq!(migration_required(1), MIGRATION_HEADROOM_BYTES + 2);
        assert_eq!(
            migration_required(10 * 1024 * 1024),
            MIGRATION_HEADROOM_BYTES + 11 * 1024 * 1024
        );
    }

    #[test]
    fn interrupted_copy_keeps_the_old_root_and_removes_the_partial_target() {
        let (base, root) = temporary();
        let storage = storage(&root);
        storage
            .put(
                "demo.plugin",
                None,
                None,
                BlobWrite {
                    key: "note",
                    bytes: b"hello",
                    content_type: None,
                    expected: None,
                    cache: false,
                },
            )
            .unwrap();
        let old_root = storage.data_root();
        let target = base.join("moved");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join(ROOT_MARKER), b"marker").unwrap();
        write_json(
            &root.join(JOURNAL_FILE),
            &MigrationJournal {
                source: old_root.clone(),
                target: target.clone(),
            },
        )
        .unwrap();
        // Simulate the next launch after a crash mid-copy.
        let restarted = BlobStorage::at(&root);
        restarted.initialize().unwrap();
        assert_eq!(restarted.data_root(), old_root);
        assert!(!target.exists());
        assert!(!root.join(JOURNAL_FILE).exists());
        assert!(
            restarted
                .get("demo.plugin", "note", 0, None)
                .unwrap()
                .is_some()
        );
        drop(restarted);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn interrupted_copy_before_the_marker_still_rolls_back() {
        let (base, root) = temporary();
        let storage = storage(&root);
        let old_root = storage.data_root();
        let target = base.join("reserved");
        fs::create_dir_all(&target).unwrap();
        write_json(
            &root.join(JOURNAL_FILE),
            &MigrationJournal {
                source: old_root.clone(),
                target: target.clone(),
            },
        )
        .unwrap();
        let restarted = BlobStorage::at(&root);
        restarted.initialize().unwrap();
        assert_eq!(restarted.data_root(), old_root);
        assert!(!target.exists());
        assert!(!root.join(JOURNAL_FILE).exists());
        drop(restarted);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn a_non_empty_target_without_the_marker_is_not_deleted_on_rollback() {
        let (base, root) = temporary();
        let storage = storage(&root);
        let old_root = storage.data_root();
        let target = base.join("user-folder");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("keep.txt"), b"keep").unwrap();
        write_json(
            &root.join(JOURNAL_FILE),
            &MigrationJournal {
                source: old_root.clone(),
                target: target.clone(),
            },
        )
        .unwrap();
        let restarted = BlobStorage::at(&root);
        assert!(matches!(restarted.initialize(), Err(BlobError::Invalid)));
        assert!(target.join("keep.txt").is_file());
        drop(restarted);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn interrupted_copy_after_the_switch_finalizes_the_new_root() {
        let (base, root) = temporary();
        let storage = storage(&root);
        let old_root = storage.data_root();
        let target = base.join("moved");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join(ROOT_MARKER), b"marker").unwrap();
        write_json(
            &root.join(JOURNAL_FILE),
            &MigrationJournal {
                source: old_root.clone(),
                target: target.clone(),
            },
        )
        .unwrap();
        // The config switch happened before the crash.
        let mut config = RootConfig::default();
        config.data_root = Some(target.clone());
        config.previous_root = Some(old_root.clone());
        write_json(&root.join(CONFIG_FILE), &config).unwrap();
        let restarted = BlobStorage::at(&root);
        restarted.initialize().unwrap();
        assert_eq!(restarted.data_root(), target);
        assert!(!root.join(JOURNAL_FILE).exists());
        assert!(old_root.is_dir());
        drop(restarted);
        fs::remove_dir_all(base).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn migration_copies_and_switches_then_the_old_tree_can_be_deleted() {
        let (base, root) = temporary();
        let storage = storage(&root);
        storage
            .put(
                "demo.plugin",
                None,
                None,
                BlobWrite {
                    key: "note",
                    bytes: b"migrated bytes",
                    content_type: Some("text/plain"),
                    expected: None,
                    cache: false,
                },
            )
            .unwrap();
        let old_root = storage.data_root();
        let target = base.join("moved");
        fs::create_dir_all(&target).unwrap();
        let report = storage.migrate_to(&target).unwrap();
        assert_eq!(report.copied_bytes, 14);
        assert_eq!(report.chunk_count, 1);
        let moved = fs::canonicalize(&target).unwrap();
        assert_eq!(storage.data_root(), moved);
        assert_eq!(
            storage.location().previous_root,
            Some(old_root.display().to_string())
        );
        assert!(old_root.join("demo.plugin").join("chunks").is_dir());
        assert_eq!(
            storage
                .get("demo.plugin", "note", 0, None)
                .unwrap()
                .unwrap(),
            b"migrated bytes"
        );
        storage.delete_previous_root().unwrap();
        assert!(!old_root.exists());
        assert!(storage.location().previous_root.is_none());
        drop(storage);
        fs::remove_dir_all(base).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn a_non_empty_target_is_rejected_without_touching_the_data() {
        let (base, root) = temporary();
        let storage = storage(&root);
        let target = base.join("occupied");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("mine.txt"), b"keep").unwrap();
        assert!(matches!(
            storage.migrate_to(&target),
            Err(BlobError::Invalid)
        ));
        assert!(target.join("mine.txt").is_file());
        assert!(root.join("data").is_dir());
        assert!(!root.join(JOURNAL_FILE).exists());
        drop(storage);
        fs::remove_dir_all(base).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn a_migration_waits_for_an_in_flight_operation_and_refuses_new_ones() {
        let (base, root) = temporary();
        let storage = storage(&root);
        storage
            .put(
                "demo.plugin",
                None,
                None,
                BlobWrite {
                    key: "note",
                    bytes: b"drain me",
                    content_type: None,
                    expected: None,
                    cache: false,
                },
            )
            .unwrap();
        let target = base.join("moved");
        fs::create_dir_all(&target).unwrap();
        let guard = storage.activity().unwrap();
        let worker = storage.clone();
        let moved = target.clone();
        let migration = std::thread::spawn(move || worker.migrate_to(&moved));
        // The migration marks itself before waiting for the shared guard, so
        // new calls fail instead of queueing up on the old tree.
        let mut attempts = 0;
        while !matches!(storage.gate(), Err(BlobError::Migrating)) {
            attempts += 1;
            assert!(attempts < 1_000);
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        drop(guard);
        migration.join().unwrap().unwrap();
        assert_eq!(storage.data_root(), fs::canonicalize(&target).unwrap());
        drop(storage);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn deleting_a_previous_root_requires_the_host_marker() {
        let (base, root) = temporary();
        let storage = storage(&root);
        let old = base.join("old");
        fs::create_dir_all(&old).unwrap();
        let mut config = RootConfig::default();
        config.previous_root = Some(old.clone());
        storage.write_config(&config).unwrap();
        assert!(matches!(
            storage.delete_previous_root(),
            Err(BlobError::Invalid)
        ));
        assert!(old.exists());
        fs::write(old.join(ROOT_MARKER), b"marker").unwrap();
        storage.delete_previous_root().unwrap();
        assert!(!old.exists());
        drop(storage);
        fs::remove_dir_all(base).unwrap();
    }
}
