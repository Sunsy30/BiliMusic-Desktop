//! Platform adapter boundary for the shared testbed modules.
//!
//! Shared logic depends only on these minimal traits, and each supported
//! target provides exactly one adapter under `platform/<target>`. The traits
//! are object safe so callers can hold `Arc<dyn ...>`; async methods use
//! boxed futures because `async fn` in traits is not dyn compatible.

use super::contract::{self, Capabilities, ProfileMarker};
use super::paths::ProfilePaths;
use super::profile_rules::DirectoryIdentity;
use super::records::TestbedError;
use std::{
    fs::File,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
};

pub(crate) type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Launch capabilities per platform (design §3.1). Windows keeps the existing
/// ready-file launch without launchId/bootstrap/exit-record files.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct LaunchCapabilities {
    pub launch_id: bool,
    pub bootstrap: bool,
    pub per_launch_failure_record: bool,
    pub owner_exit_record: bool,
    pub real_exit_code: bool,
}

/// Platform identity, host API version, profile/data roots and capabilities.
pub(crate) trait Platform: Send + Sync {
    fn platform_id(&self) -> &'static str;
    fn host_api_version(&self) -> u64;
    /// Root directory for platform-managed profiles, or `None` when the entry
    /// point always receives an explicit profile directory.
    fn profiles_root(&self) -> Option<PathBuf>;
    fn production_roots(&self) -> Vec<PathBuf>;
    fn launch_capabilities(&self) -> LaunchCapabilities;
}

/// Private profile storage primitives: layout hardening, marker records,
/// per-profile lock, directory/handle identity and lock-owner liveness.
pub(crate) trait ProfileStore: Send + Sync {
    fn ensure_private_dir(&self, path: &Path, parent: Option<&Path>) -> Result<(), TestbedError>;
    fn ensure_private_file(&self, path: &Path) -> Result<(), TestbedError>;
    /// Create a new private file and return its writable handle.
    fn create_private_file(&self, path: &Path) -> Result<File, TestbedError>;
    fn assert_private_dir(&self, path: &Path) -> Result<(), TestbedError>;
    fn assert_private_file(&self, path: &Path) -> Result<(), TestbedError>;
    fn harden_private_dir(&self, path: &Path) -> Result<(), TestbedError>;
    fn read_marker(&self, directory: &Path) -> Result<Option<ProfileMarker>, TestbedError>;
    fn write_marker(&self, directory: &Path) -> Result<(ProfileMarker, bool), TestbedError>;
    fn acquire_lock(&self, directory: &Path) -> Result<Box<dyn ProfileLockGuard>, TestbedError>;
    fn directory_identity(&self, directory: &Path) -> Result<DirectoryIdentity, TestbedError>;
    fn path_matches_handle(&self, path: &Path, handle: &File) -> Result<bool, TestbedError>;
    fn process_is_alive(&self, pid: u32) -> bool;
    /// Reset a profile only after confirming marker and directory ownership.
    fn reset_profile(&self, input: &Path) -> Result<(), TestbedError>;
}

/// Guard for a held per-profile lock. Dropping the guard also releases it.
pub(crate) trait ProfileLockGuard: Send {
    fn remove_metadata_while_locked(&mut self) -> std::io::Result<()>;
    fn release(&mut self);
}

/// Handle to an already opened parent process, checked without PID reuse.
pub(crate) trait ParentMonitor: Send + Sync {
    fn is_alive(&self) -> Result<bool, TestbedError>;
}

/// Process-tree containment and parent liveness observation.
pub(crate) trait ProcessGuard: Send + Sync {
    fn contain_process_tree(&self) -> Result<(), TestbedError>;
    fn open_parent(&self, pid: u32) -> Result<Box<dyn ParentMonitor>, TestbedError>;
}

/// WebView debug switch and the frontend descriptor/capabilities advertised in
/// ready and hello records.
pub(crate) trait FrontendDescriptor: Send + Sync {
    fn webview_debug_enabled(&self) -> bool;
    fn descriptor(&self) -> contract::FrontendDescriptor;
    fn capabilities(&self) -> Capabilities;
}

/// Request for one platform launch entry.
#[derive(Debug, Clone, Copy)]
pub(crate) struct LaunchRequest<'a> {
    pub paths: &'a ProfilePaths,
    pub ready_file: Option<&'a Path>,
    pub parent_pid: Option<u32>,
}

/// Platform launch entry: process/Activity launch, per-launch records and
/// exit semantics. Windows spawns the hidden host with arguments, environment
/// and an optional ready file plus parent monitoring; Android later adds
/// Activity + Intent `launchId`, run-as bootstrap validation/consumption,
/// per-launch failure records and record-based exit semantics.
pub(crate) trait LaunchEntry: Send + Sync {
    fn capabilities(&self) -> LaunchCapabilities;
    /// Start one launch; returns the launch id when the platform supports it.
    fn start<'a>(
        &'a self,
        request: LaunchRequest<'a>,
    ) -> BoxFuture<'a, Result<Option<String>, TestbedError>>;
    /// Resolve the host exit code from an observed process exit and/or an
    /// owner record; never infer a code from a vanished process when the
    /// platform cannot observe real exit codes and no record exists.
    fn exit_code(&self, observed: Option<i32>, recorded: Option<i32>) -> Option<i32>;
}

/// Plugin window/worker cleanup and authority reconciliation injected into
/// the shared testbed host (design §2.5).
#[expect(dead_code, reason = "wired into shared host.rs in SC4a")]
pub(crate) trait HostSurface: Send + Sync {
    fn stop_plugin<'a>(&'a self, id: &'a str) -> BoxFuture<'a, ()>;
    fn stop_all(&self) -> BoxFuture<'_, ()>;
    fn reconcile_authority(&self) -> BoxFuture<'_, ()>;
    fn release_plugin_windows<'a>(&'a self, id: &'a str) -> BoxFuture<'a, ()>;
    fn release_all_plugin_windows(&self) -> BoxFuture<'_, ()>;
    fn recheck_plugin_windows(&self) -> BoxFuture<'_, ()>;
}

#[cfg(target_os = "windows")]
pub(crate) mod windows;
#[cfg(target_os = "windows")]
pub(crate) use windows::WindowsPlatform;

/// The single platform adapter compiled for the current target. Android adds
/// its own adapter module here later.
#[cfg(target_os = "windows")]
pub(crate) type ActivePlatform = WindowsPlatform;

/// Shared handle to the active profile store primitive implementation.
#[cfg(target_os = "windows")]
pub(crate) fn active_platform() -> &'static dyn ProfileStore {
    &windows::PLATFORM
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::*;

    struct FakeLaunch;

    impl LaunchEntry for FakeLaunch {
        fn capabilities(&self) -> LaunchCapabilities {
            LaunchCapabilities {
                launch_id: true,
                bootstrap: true,
                per_launch_failure_record: true,
                owner_exit_record: true,
                real_exit_code: false,
            }
        }

        fn start<'a>(
            &'a self,
            request: LaunchRequest<'a>,
        ) -> BoxFuture<'a, Result<Option<String>, TestbedError>> {
            Box::pin(async move {
                assert!(request.parent_pid.is_some());
                assert!(!request.paths.root.as_os_str().is_empty());
                Ok(request.ready_file.map(|path| path.display().to_string()))
            })
        }

        fn exit_code(&self, observed: Option<i32>, recorded: Option<i32>) -> Option<i32> {
            if self.capabilities().real_exit_code {
                observed.or(recorded)
            } else {
                recorded
            }
        }
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn launch_traits_are_object_safe_with_boxed_future_signatures() {
        fn accepts_platform(_: Option<Box<dyn Platform>>) {}
        accepts_platform(None);
        let paths = ProfilePaths::new("profile");
        let ready = PathBuf::from("ready.json");
        let request = LaunchRequest {
            paths: &paths,
            ready_file: Some(&ready),
            parent_pid: Some(42),
        };
        assert_eq!(request.parent_pid, Some(42));
        assert_eq!(request.ready_file, Some(ready.as_path()));
        let entry: Box<dyn LaunchEntry> = Box::new(FakeLaunch);
        assert!(entry.capabilities().launch_id);
        assert_eq!(
            entry.start(request).await.expect("start"),
            Some("ready.json".to_owned())
        );
        fn accepts_host_surface(_: Option<Box<dyn HostSurface>>) {}
        accepts_host_surface(None);
        assert_eq!(entry.exit_code(Some(0), Some(5)), Some(5));
        assert_eq!(entry.exit_code(Some(0), None), None);
    }
}
