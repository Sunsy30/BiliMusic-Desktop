//! In-memory/filesystem test adapter for the platform traits.
//!
//! It is compiled only in test builds (including Windows) so shared contract
//! tests can use it on non-Windows targets and local builds can type-check
//! them. No real process is spawned; private permissions are approximated
//! with Unix mode bits where available.

use super::{
    FrontendDescriptor, LaunchCapabilities, LaunchEntry, LaunchRequest, ParentMonitor, Platform,
    ProcessGuard, ProfileLockGuard, ProfileStore,
};
use crate::testbed::contract::{self, BoxFuture, Capabilities, HOST_API_VERSION, ProfileMarker};
use crate::testbed::paths::ProfilePaths;
use crate::testbed::profile_rules::{self, DirectoryIdentity};
use crate::testbed::records::{TestbedError, now_iso8601, random_hex};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

const MARKER_FILE: &str = ".bilimusic-profile.json";
const LOCK_FILE: &str = ".bilimusic-profile.lock";
const MAX_MARKER_BYTES: u64 = 64 * 1024;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

fn init(message: &'static str) -> TestbedError {
    TestbedError::init(message)
}

#[derive(Debug, Default)]
struct TestingState {
    locks: Mutex<HashSet<PathBuf>>,
    launches: Mutex<Vec<RecordedLaunch>>,
    identities: Mutex<HashMap<PathBuf, DirectoryIdentity>>,
    next_identity: AtomicU64,
    next_launch: AtomicU64,
    parent_alive: AtomicBool,
}

/// Recorded LaunchEntry start request; no process is actually spawned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RecordedLaunch {
    pub root: PathBuf,
    pub ready_file: Option<PathBuf>,
    pub parent_pid: Option<u32>,
}

#[derive(Debug)]
pub(crate) struct TestingPlatform {
    root: PathBuf,
    capabilities: LaunchCapabilities,
    state: Arc<TestingState>,
}

impl TestingPlatform {
    pub(crate) fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            capabilities: LaunchCapabilities {
                launch_id: true,
                bootstrap: true,
                per_launch_failure_record: true,
                owner_exit_record: true,
                real_exit_code: false,
            },
            state: Arc::new(TestingState {
                parent_alive: AtomicBool::new(true),
                ..TestingState::default()
            }),
        }
    }

    pub(crate) fn recorded_launches(&self) -> Vec<RecordedLaunch> {
        lock(&self.state.launches).clone()
    }

    /// Shared parent liveness for all pids; this adapter does not track pids individually.
    pub(crate) fn set_parent_alive(&self, alive: bool) {
        self.state.parent_alive.store(alive, Ordering::SeqCst);
    }
}

fn identity_key(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn set_mode(path: &Path, mode: u32) -> Result<(), TestbedError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        return fs::set_permissions(path, fs::Permissions::from_mode(mode))
            .map_err(|_| init("unable to set private permissions"));
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode);
        Ok(())
    }
}

fn assert_private(path: &Path, directory: bool) -> Result<(), TestbedError> {
    let invalid = || {
        init(if directory {
            "private directory is invalid"
        } else {
            "private file is invalid"
        })
    };
    let meta = fs::symlink_metadata(path).map_err(|_| invalid())?;
    if meta.file_type().is_symlink() || meta.is_dir() != directory {
        return Err(invalid());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
            return Err(init("private path is accessible to others"));
        }
    }
    Ok(())
}

impl Platform for TestingPlatform {
    fn platform_id(&self) -> &'static str {
        "testing"
    }
    fn host_api_version(&self) -> u64 {
        HOST_API_VERSION
    }
    fn profiles_root(&self) -> Option<PathBuf> {
        Some(self.root.clone())
    }
    fn production_roots(&self) -> Vec<PathBuf> {
        vec![self.root.join("production")]
    }
    fn launch_capabilities(&self) -> LaunchCapabilities {
        self.capabilities
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            executable_plugins: true,
            blob: false,
            mcp: false,
            eval: false,
            audit: false,
            frontend_cdp: self.descriptor().kind == "cdp",
        }
    }
}

impl FrontendDescriptor for TestingPlatform {
    fn webview_debug_enabled(&self) -> bool {
        false
    }
    fn descriptor(&self) -> contract::FrontendDescriptor {
        contract::FrontendDescriptor {
            kind: "none".to_owned(),
            url: None,
            transport: None,
            capabilities: Vec::new(),
        }
    }
}

impl ProfileStore for TestingPlatform {
    fn ensure_private_dir(&self, path: &Path, parent: Option<&Path>) -> Result<(), TestbedError> {
        if fs::symlink_metadata(path).is_ok() {
            return assert_private(path, true);
        }
        if let Some(parent) = parent {
            self.ensure_private_dir(parent, None)?;
        } else if path.parent().is_some_and(|parent| !parent.exists()) {
            return Err(init("profile layout parent is missing"));
        }
        fs::create_dir(path).map_err(|_| init("unable to create profile directory"))?;
        set_mode(path, 0o700)?;
        assert_private(path, true)
    }

    fn ensure_private_file(&self, path: &Path) -> Result<(), TestbedError> {
        if fs::symlink_metadata(path).is_ok() {
            return assert_private(path, false);
        }
        drop(self.create_private_file(path)?);
        Ok(())
    }

    fn create_private_file(&self, path: &Path) -> Result<File, TestbedError> {
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(|_| init("unable to create private file"))?;
        if let Err(error) = set_mode(path, 0o600).and_then(|()| assert_private(path, false)) {
            drop(file);
            let _ = fs::remove_file(path);
            return Err(error);
        }
        Ok(file)
    }

    fn assert_private_dir(&self, path: &Path) -> Result<(), TestbedError> {
        assert_private(path, true)
    }

    fn assert_private_file(&self, path: &Path) -> Result<(), TestbedError> {
        assert_private(path, false)
    }

    fn harden_private_dir(&self, path: &Path) -> Result<(), TestbedError> {
        let meta = fs::symlink_metadata(path)
            .map_err(|_| init("profile path must be a real directory"))?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(init("profile path must be a real directory"));
        }
        set_mode(path, 0o700)
    }

    fn read_marker(&self, directory: &Path) -> Result<Option<ProfileMarker>, TestbedError> {
        let path = directory.join(MARKER_FILE);
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                for entry in fs::read_dir(directory)
                    .map_err(|_| init("profile directory is not accessible"))?
                {
                    let entry = entry.map_err(|_| init("profile directory is not accessible"))?;
                    if entry.file_name() != LOCK_FILE {
                        return Err(init(
                            "profile directory is not empty and has no profile marker",
                        ));
                    }
                }
                return Ok(None);
            }
            Err(_) => return Err(init("profile marker is invalid")),
        };
        let invalid = || init("profile marker is invalid");
        if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_MARKER_BYTES {
            return Err(invalid());
        }
        let text = fs::read_to_string(&path).map_err(|_| invalid())?;
        profile_rules::parse_marker(&text)
            .map(Some)
            .ok_or_else(invalid)
    }

    fn write_marker(&self, directory: &Path) -> Result<(ProfileMarker, bool), TestbedError> {
        let marker = ProfileMarker {
            profile_id: random_hex(24)?,
            created_at: now_iso8601(),
        };
        let path = directory.join(MARKER_FILE);
        let fail = || init("unable to write profile marker");
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                let text = serde_json::to_string(&profile_rules::marker_json(
                    &marker.profile_id,
                    &marker.created_at,
                ))
                .map_err(|_| fail())?;
                if file
                    .write_all(format!("{text}\n").as_bytes())
                    .and_then(|()| file.sync_all())
                    .is_err()
                {
                    drop(file);
                    let _ = fs::remove_file(&path);
                    return Err(fail());
                }
                set_mode(&path, 0o600)?;
                Ok((marker, true))
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => self
                .read_marker(directory)?
                .map(|existing| (existing, false))
                .ok_or_else(fail),
            Err(_) => Err(fail()),
        }
    }

    fn acquire_lock(&self, directory: &Path) -> Result<Box<dyn ProfileLockGuard>, TestbedError> {
        let key = identity_key(directory);
        if !lock(&self.state.locks).insert(key.clone()) {
            return Err(TestbedError::lock_busy());
        }
        Ok(Box::new(TestingLockGuard {
            state: Arc::clone(&self.state),
            path: key,
            held: true,
        }))
    }

    /// Cached by canonical path; `reset_profile` clears the entry on success so
    /// a recreated directory gets a fresh identity. Aliases share one identity.
    fn directory_identity(&self, directory: &Path) -> Result<DirectoryIdentity, TestbedError> {
        let key =
            fs::canonicalize(directory).map_err(|_| init("profile directory is not accessible"))?;
        let mut identities = lock(&self.state.identities);
        if let Some(identity) = identities.get(&key) {
            return Ok(*identity);
        }
        let id = self.state.next_identity.fetch_add(1, Ordering::SeqCst) + 1;
        let identity = DirectoryIdentity::new(id, id.wrapping_mul(0x9e37_79b9_7f4a_7c15));
        identities.insert(key, identity);
        Ok(identity)
    }

    /// Exact dev/ino comparison on Unix; on Windows (and non-Unix) this is only a
    /// length+mtime approximation that can collide and must not gate security tests.
    fn path_matches_handle(&self, path: &Path, handle: &File) -> Result<bool, TestbedError> {
        let inaccessible = || init("private file is inaccessible");
        let path_meta = fs::metadata(path).map_err(|_| inaccessible())?;
        let handle_meta = handle.metadata().map_err(|_| inaccessible())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Ok(path_meta.dev() == handle_meta.dev() && path_meta.ino() == handle_meta.ino())
        }
        #[cfg(not(unix))]
        {
            Ok(path_meta.len() == handle_meta.len()
                && path_meta.modified().ok() == handle_meta.modified().ok())
        }
    }

    fn process_is_alive(&self, pid: u32) -> bool {
        pid != 0 && self.state.parent_alive.load(Ordering::SeqCst)
    }

    fn reset_profile(&self, input: &Path) -> Result<(), TestbedError> {
        let meta =
            fs::symlink_metadata(input).map_err(|_| init("profile directory does not exist"))?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(init("profile directory is invalid"));
        }
        let marker = self
            .read_marker(input)?
            .ok_or_else(|| init("profile directory is not a testbed profile"))?;
        assert_private(input, true)?;
        let identity = self.directory_identity(input)?;
        let key = identity_key(input);
        let mut guard = self.acquire_lock(input)?;
        let verify = || -> Result<(), TestbedError> {
            if self.read_marker(input)?.map(|m| m.profile_id) != Some(marker.profile_id.clone())
                || self.directory_identity(input)? != identity
            {
                return Err(init("profile root changed during reset"));
            }
            Ok(())
        };
        let result = (|| {
            // Re-check ownership and marker under the lock before deleting anything.
            verify()?;
            assert_private(input, true)?;
            for entry in fs::read_dir(input).map_err(|_| init("unable to remove profile data"))? {
                let entry = entry.map_err(|_| init("unable to remove profile data"))?;
                let name = entry.file_name();
                if name == MARKER_FILE || name == LOCK_FILE {
                    continue;
                }
                let path = entry.path();
                let meta = fs::symlink_metadata(&path)
                    .map_err(|_| init("unable to remove profile data"))?;
                let removed = if meta.is_dir() {
                    fs::remove_dir_all(&path)
                } else {
                    fs::remove_file(&path)
                };
                removed.map_err(|_| init("unable to remove profile data"))?;
            }
            verify()?;
            fs::remove_file(input.join(MARKER_FILE))
                .map_err(|_| init("unable to remove profile marker"))?;
            let lock_path = input.join(LOCK_FILE);
            if lock_path.exists() {
                fs::remove_file(&lock_path).map_err(|_| init("unable to remove profile lock"))?;
            }
            Ok(())
        })();
        if result.is_ok() {
            guard.release();
            fs::remove_dir(input).map_err(|_| init("unable to remove profile directory"))?;
            lock(&self.state.identities).remove(&key);
        }
        result
    }
}

struct TestingLockGuard {
    state: Arc<TestingState>,
    path: PathBuf,
    held: bool,
}

impl ProfileLockGuard for TestingLockGuard {
    fn remove_metadata_while_locked(&mut self) -> std::io::Result<()> {
        Ok(())
    }
    fn release(&mut self) {
        if self.held {
            self.held = false;
            lock(&self.state.locks).remove(&self.path);
        }
    }
}

impl Drop for TestingLockGuard {
    fn drop(&mut self) {
        self.release();
    }
}

struct TestingParentMonitor {
    state: Arc<TestingState>,
}

impl ParentMonitor for TestingParentMonitor {
    fn is_alive(&self) -> Result<bool, TestbedError> {
        Ok(self.state.parent_alive.load(Ordering::SeqCst))
    }
}

impl ProcessGuard for TestingPlatform {
    fn contain_process_tree(&self) -> Result<(), TestbedError> {
        Ok(())
    }
    fn open_parent(&self, pid: u32) -> Result<Box<dyn ParentMonitor>, TestbedError> {
        if pid == 0 {
            return Err(TestbedError::new(
                contract::EXIT_PARENT_GONE,
                "parent process is not available",
            ));
        }
        Ok(Box::new(TestingParentMonitor {
            state: Arc::clone(&self.state),
        }))
    }
}

impl LaunchEntry for TestingPlatform {
    fn capabilities(&self) -> LaunchCapabilities {
        self.capabilities
    }

    fn start<'a>(
        &'a self,
        request: LaunchRequest<'a>,
    ) -> BoxFuture<'a, Result<Option<String>, TestbedError>> {
        lock(&self.state.launches).push(RecordedLaunch {
            root: request.paths.root.clone(),
            ready_file: request.ready_file.map(Path::to_path_buf),
            parent_pid: request.parent_pid,
        });
        let launch_id = self.capabilities.launch_id.then(|| {
            format!(
                "{:032x}",
                self.state.next_launch.fetch_add(1, Ordering::SeqCst)
            )
        });
        Box::pin(async move { Ok(launch_id) })
    }

    fn exit_code(&self, observed: Option<i32>, recorded: Option<i32>) -> Option<i32> {
        if self.capabilities.real_exit_code {
            observed.or(recorded)
        } else {
            recorded
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testbed::contract::{EXIT_INIT, EXIT_LOCK_BUSY, EXIT_PARENT_GONE};

    #[test]
    fn profile_store_manages_layout_markers_locks_and_reset() {
        let temp = crate::testbed::private_tempdir();
        let root = temp.path();
        let platform = TestingPlatform::new(root);
        assert!(platform.assert_private_dir(&root.join("missing")).is_err());
        assert!(
            platform
                .ensure_private_dir(&root.join("missing").join("child"), None)
                .is_err()
        );

        let dir = root.join("profile");
        platform.ensure_private_dir(&dir, Some(root)).expect("dir");
        platform.assert_private_dir(&dir).expect("private dir");
        assert!(platform.read_marker(&dir).expect("no marker").is_none());
        let (marker, created) = platform.write_marker(&dir).expect("marker");
        assert!(created);
        let (reused, created_again) = platform.write_marker(&dir).expect("existing");
        assert!(!created_again);
        assert_eq!(reused.profile_id, marker.profile_id);
        assert_eq!(
            platform
                .read_marker(&dir)
                .expect("read")
                .expect("marker")
                .profile_id,
            marker.profile_id
        );

        let file = root.join("private.txt");
        platform.ensure_private_file(&file).expect("private file");
        let manual = root.join("manual.txt");
        let mut handle = platform.create_private_file(&manual).expect("create");
        handle.write_all(b"hello").expect("write");
        assert!(
            platform
                .path_matches_handle(&manual, &handle)
                .expect("same")
        );
        assert!(!platform.path_matches_handle(&file, &handle).expect("other"));

        let identity = platform.directory_identity(&dir).expect("identity");
        #[cfg(unix)]
        {
            set_mode(&dir, 0o755).expect("loose mode");
            assert!(platform.assert_private_dir(&dir).is_err());
            platform.harden_private_dir(&dir).expect("tighten");
            platform.assert_private_dir(&dir).expect("tightened");
        }
        let mut guard = platform.acquire_lock(&dir).expect("lock");
        assert_eq!(
            platform
                .reset_profile(&dir)
                .expect_err("locked reset")
                .exit_code,
            EXIT_LOCK_BUSY
        );
        assert_eq!(
            platform.acquire_lock(&dir).err().expect("busy").exit_code,
            EXIT_LOCK_BUSY
        );
        guard.remove_metadata_while_locked().expect("metadata");
        guard.release();
        platform.reset_profile(&dir).expect("reset");
        assert!(!dir.exists());
        platform.ensure_private_dir(&dir, None).expect("recreate");
        assert_ne!(identity, platform.directory_identity(&dir).expect("new id"));

        let unowned = root.join("unowned");
        platform
            .ensure_private_dir(&unowned, None)
            .expect("unowned");
        fs::write(unowned.join("payload"), b"x").expect("payload");
        let unowned_error = platform.read_marker(&unowned).expect_err("non-empty");
        assert_eq!(unowned_error.exit_code, EXIT_INIT);
        assert!(platform.reset_profile(&unowned).is_err());
        let corrupt = root.join("corrupt");
        platform
            .ensure_private_dir(&corrupt, None)
            .expect("corrupt dir");
        fs::write(corrupt.join(MARKER_FILE), b"{not json").expect("corrupt marker");
        let corrupt_error = platform.read_marker(&corrupt).expect_err("corrupt");
        assert_eq!(corrupt_error.exit_code, EXIT_INIT);
    }

    #[tokio::test]
    async fn process_guard_and_launch_entry_record_without_processes() {
        let temp = tempfile::tempdir().expect("tempdir");
        let platform = TestingPlatform::new(temp.path());
        let platform_ref: &dyn Platform = &platform;
        assert_eq!(platform_ref.platform_id(), "testing");
        assert_eq!(platform_ref.host_api_version(), HOST_API_VERSION);
        assert_eq!(
            platform_ref.profiles_root(),
            Some(temp.path().to_path_buf())
        );
        assert!(platform.process_is_alive(7));
        let monitor = platform.open_parent(7).expect("parent");
        assert!(monitor.is_alive().expect("alive"));
        platform.set_parent_alive(false);
        assert!(!platform.process_is_alive(7));
        assert!(!monitor.is_alive().expect("gone"));
        let zero = platform.open_parent(0).err().expect("zero");
        assert_eq!(zero.exit_code, EXIT_PARENT_GONE);

        let paths = ProfilePaths::new(temp.path().join("launch"));
        let ready = temp.path().join("ready.json");
        let entry: &dyn LaunchEntry = &platform;
        let request = LaunchRequest {
            paths: &paths,
            ready_file: Some(&ready),
            parent_pid: Some(7),
        };
        let expected = "0".repeat(32);
        assert_eq!(entry.start(request).await.expect("start"), Some(expected));
        let launches = platform.recorded_launches();
        assert_eq!(launches.len(), 1);
        assert_eq!(launches[0].root, paths.root);
        assert_eq!(launches[0].ready_file, Some(ready));
        assert_eq!(launches[0].parent_pid, Some(7));
        assert_eq!(entry.exit_code(Some(3), Some(4)), Some(4));
        assert_eq!(entry.exit_code(Some(3), None), None);
    }
}
