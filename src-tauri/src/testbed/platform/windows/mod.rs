//! Windows platform adapter for the shared testbed modules.
//!
//! Each wrapper delegates to the existing Windows primitives in `profile.rs`
//! and `process.rs`; profile ACLs, File Locking, handle identity, process
//! liveness and the kill-on-close Job Object keep their current behavior.

mod assembly;

use super::{
    FrontendDescriptor, LaunchCapabilities, ParentMonitor, Platform, ProcessGuard,
    ProfileLockGuard, ProfileStore,
};
use crate::testbed::contract::{self, Capabilities, HOST_API_VERSION};
use crate::testbed::process;
use crate::testbed::profile::{self, ProfileLock, ProfileMarker, TestbedError};
use crate::testbed::profile_rules::DirectoryIdentity;
pub(crate) use assembly::{apply_tauri_directories, open_session, start_minimal};
use std::{
    fs::{self, File, OpenOptions},
    path::{Path, PathBuf},
};

#[derive(Debug, Default)]
pub(crate) struct WindowsPlatform;

impl WindowsPlatform {
    pub(crate) const fn new() -> Self {
        Self
    }
}

pub(crate) static PLATFORM: WindowsPlatform = WindowsPlatform::new();

impl Platform for WindowsPlatform {
    fn platform_id(&self) -> &'static str {
        std::env::consts::OS
    }

    fn host_api_version(&self) -> u64 {
        HOST_API_VERSION
    }

    fn profiles_root(&self) -> Option<PathBuf> {
        // Testbed entry points always receive an explicit profile directory
        // (--profile or BILIMUSIC_PLUGIN_TESTBED_DATA_DIR).
        None
    }

    fn production_roots(&self) -> Vec<PathBuf> {
        let home = profile::env_path("USERPROFILE").or_else(|| profile::env_path("HOME"));
        profile::production_roots(&home)
    }

    fn launch_capabilities(&self) -> LaunchCapabilities {
        LaunchCapabilities {
            launch_id: false,
            bootstrap: false,
            per_launch_failure_record: false,
            owner_exit_record: false,
            real_exit_code: true,
        }
    }

    fn capabilities(&self) -> Capabilities {
        let frontend = self.descriptor();
        Capabilities {
            executable_plugins: true,
            blob: false,
            mcp: false,
            eval: false,
            audit: false,
            frontend_cdp: frontend.kind == "cdp",
        }
    }
}

impl ProfileStore for WindowsPlatform {
    fn ensure_private_dir(&self, path: &Path, parent: Option<&Path>) -> Result<(), TestbedError> {
        profile::ensure_private_directory(path, parent)
    }

    fn ensure_private_file(&self, path: &Path) -> Result<(), TestbedError> {
        match fs::symlink_metadata(path) {
            Ok(_) => profile::assert_private_file(path),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                drop(self.create_private_file(path)?);
                Ok(())
            }
            Err(_) => Err(TestbedError::init("private file is inaccessible")),
        }
    }

    fn create_private_file(&self, path: &Path) -> Result<File, TestbedError> {
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(|_| TestbedError::init("unable to create private file"))?;
        let result = profile::set_windows_private_acl(path)
            .and_then(|()| profile::assert_private_file(path));
        if let Err(error) = result {
            drop(file);
            let _ = fs::remove_file(path);
            return Err(error);
        }
        Ok(file)
    }

    fn assert_private_dir(&self, path: &Path) -> Result<(), TestbedError> {
        profile::assert_private_directory(path)
    }

    fn assert_private_file(&self, path: &Path) -> Result<(), TestbedError> {
        profile::assert_private_file(path)
    }

    fn harden_private_dir(&self, path: &Path) -> Result<(), TestbedError> {
        profile::harden_private_directory(path)
    }

    fn read_marker(&self, directory: &Path) -> Result<Option<ProfileMarker>, TestbedError> {
        profile::read_marker_if_present(directory)
    }

    fn write_marker(&self, directory: &Path) -> Result<(ProfileMarker, bool), TestbedError> {
        profile::initialize_marker(directory)
    }

    fn acquire_lock(&self, directory: &Path) -> Result<Box<dyn ProfileLockGuard>, TestbedError> {
        Ok(Box::new(WindowsProfileLock(ProfileLock::acquire(
            directory,
        )?)))
    }

    fn directory_identity(&self, directory: &Path) -> Result<DirectoryIdentity, TestbedError> {
        profile::directory_identity(directory)
    }

    fn path_matches_handle(&self, path: &Path, handle: &File) -> Result<bool, TestbedError> {
        profile::path_matches_handle(path, handle)
    }

    fn process_is_alive(&self, pid: u32) -> bool {
        profile::process_is_alive(pid)
    }

    fn reset_profile(&self, input: &Path) -> Result<(), TestbedError> {
        let context = profile::SecurityContext::from_process();
        profile::reset_testbed_profile(input, &context)
    }
}

struct WindowsProfileLock(ProfileLock);

impl ProfileLockGuard for WindowsProfileLock {
    fn remove_metadata_while_locked(&mut self) -> std::io::Result<()> {
        self.0.remove_metadata_while_locked()
    }

    fn release(&mut self) {
        self.0.release();
    }
}

struct WindowsParentMonitor(process::ParentProcess);

impl ParentMonitor for WindowsParentMonitor {
    fn is_alive(&self) -> Result<bool, TestbedError> {
        self.0.is_alive()
    }
}

impl ProcessGuard for WindowsPlatform {
    fn contain_process_tree(&self) -> Result<(), TestbedError> {
        process::contain_process_tree()
    }

    fn open_parent(&self, pid: u32) -> Result<Box<dyn ParentMonitor>, TestbedError> {
        Ok(Box::new(WindowsParentMonitor(
            process::ParentProcess::open(pid)?,
        )))
    }
}

impl FrontendDescriptor for WindowsPlatform {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testbed::contract::{EXIT_LOCK_BUSY, EXIT_PARENT_GONE};
    use crate::testbed::platform::ActivePlatform;
    use crate::testbed::records::random_hex;

    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "bilimusic-platform-{name}-{}",
            random_hex(8).expect("random")
        ));
        fs::create_dir_all(&dir).expect("create test root");
        dir
    }

    #[test]
    fn platform_metadata_and_descriptor_match_windows_behavior() {
        let platform = ActivePlatform::new();
        assert_eq!(platform.platform_id(), std::env::consts::OS);
        assert_eq!(platform.host_api_version(), HOST_API_VERSION);
        assert!(platform.profiles_root().is_none());
        assert!(!platform.production_roots().is_empty());
        assert_eq!(
            platform.launch_capabilities(),
            LaunchCapabilities {
                launch_id: false,
                bootstrap: false,
                per_launch_failure_record: false,
                owner_exit_record: false,
                real_exit_code: true,
            }
        );
        let frontend: &dyn FrontendDescriptor = &platform;
        assert!(!frontend.webview_debug_enabled());
        let descriptor = frontend.descriptor();
        assert_eq!(descriptor.kind, "none");
        assert!(descriptor.url.is_none() && descriptor.transport.is_none());
    }

    #[test]
    fn windows_capabilities_match_adapter() {
        let platform = ActivePlatform::new();
        let capabilities = platform.capabilities();
        let descriptor = platform.descriptor();
        assert_eq!(
            capabilities,
            Capabilities {
                executable_plugins: true,
                blob: false,
                mcp: false,
                eval: false,
                audit: false,
                frontend_cdp: descriptor.kind == "cdp",
            }
        );
        assert!(capabilities.executable_plugins);
        assert!(!capabilities.eval);
        assert_eq!(capabilities.frontend_cdp, descriptor.kind == "cdp");
    }

    #[test]
    fn profile_store_hardens_layout_markers_and_files() {
        let root = temp_root("store");
        let platform = ActivePlatform::new();
        let data = root.join("data");
        platform
            .ensure_private_dir(&data, None)
            .expect("private dir");
        platform
            .assert_private_dir(&data)
            .expect("assert private dir");
        platform
            .ensure_private_dir(&data, None)
            .expect("idempotent dir");
        platform
            .harden_private_dir(&data)
            .expect("harden private dir");

        let marker_dir = root.join("marker");
        platform
            .ensure_private_dir(&marker_dir, None)
            .expect("marker dir");
        assert!(
            platform
                .read_marker(&marker_dir)
                .expect("no marker")
                .is_none()
        );
        let (marker, created) = platform.write_marker(&marker_dir).expect("write marker");
        assert!(created);
        let (reopened, created_again) =
            platform.write_marker(&marker_dir).expect("existing marker");
        assert!(!created_again);
        assert_eq!(reopened.profile_id, marker.profile_id);
        assert_eq!(
            platform
                .read_marker(&marker_dir)
                .expect("read")
                .expect("marker")
                .profile_id,
            marker.profile_id
        );

        let file = root.join("private.txt");
        platform
            .ensure_private_file(&file)
            .expect("create private file");
        assert!(file.is_file());
        platform
            .assert_private_file(&file)
            .expect("assert private file");
        platform
            .ensure_private_file(&file)
            .expect("idempotent file");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn profile_store_lock_identity_and_reset() {
        let root = temp_root("lock");
        let platform = ActivePlatform::new();
        let directory = root.join("profile");
        platform
            .ensure_private_dir(&directory, None)
            .expect("private profile");
        let (marker, _) = platform.write_marker(&directory).expect("marker");
        assert!(!marker.profile_id.is_empty());
        assert_eq!(
            platform.directory_identity(&directory).expect("identity"),
            platform
                .directory_identity(&directory)
                .expect("identity again")
        );

        let mut guard = platform.acquire_lock(&directory).expect("lock");
        let busy = platform.acquire_lock(&directory).err().expect("busy");
        assert_eq!(busy.exit_code, EXIT_LOCK_BUSY);
        assert!(platform.process_is_alive(std::process::id()));
        assert!(!platform.process_is_alive(0));

        let lock_path = directory.join(profile::PROFILE_LOCK);
        let handle = File::open(&lock_path).expect("open lock");
        assert!(
            platform
                .path_matches_handle(&lock_path, &handle)
                .expect("same handle")
        );
        let other = root.join("private.txt");
        platform.ensure_private_file(&other).expect("other file");
        assert!(
            !platform
                .path_matches_handle(&other, &handle)
                .expect("different file")
        );
        guard
            .remove_metadata_while_locked()
            .expect("remove lock metadata");
        guard.release();
        drop(guard);

        platform.reset_profile(&directory).expect("reset owned");
        assert!(!directory.exists());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn secrets_use_windows_private_store_primitives() {
        let root = temp_root("secrets");
        let secrets_dir = root.join("secrets");
        let platform = ActivePlatform::new();
        platform
            .ensure_private_dir(&secrets_dir, None)
            .expect("create secrets dir");
        crate::testbed::secrets::secret_set(&platform, &secrets_dir, "svc", "key", "value")
            .expect("set secret");
        assert_eq!(
            crate::testbed::secrets::secret_read(&platform, &secrets_dir, "svc", "key")
                .expect("read secret")
                .as_deref(),
            Some("value")
        );
        platform
            .assert_private_dir(&secrets_dir)
            .expect("private secrets directory");
        platform
            .assert_private_file(&secrets_dir.join("secrets.json"))
            .expect("private secrets file");
        crate::testbed::secrets::secret_delete(&platform, &secrets_dir, "svc", "key")
            .expect("delete secret");
        assert_eq!(
            crate::testbed::secrets::secret_read(&platform, &secrets_dir, "svc", "key")
                .expect("read deleted secret"),
            None
        );
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn process_guard_monitors_parent_and_reports_invalid_pid() {
        let platform = ActivePlatform::new();
        let _contain: fn(&WindowsPlatform) -> Result<(), TestbedError> =
            <WindowsPlatform as ProcessGuard>::contain_process_tree;
        let monitor = platform
            .open_parent(std::process::id())
            .expect("open current process");
        assert!(monitor.is_alive().expect("current process alive"));
        let error = platform.open_parent(0).err().expect("pid zero must fail");
        assert_eq!(error.exit_code, EXIT_PARENT_GONE);
    }
}
