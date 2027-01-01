//! Android platform adapter for the shared testbed modules.
//!
//! Identity comes from the runtime package (`Context.packageName`) and the
//! application sandbox data directory. Tauri bundle identifiers are never
//! used for ownership markers, records or ready/hello identity.

pub(crate) mod assembly;
pub(crate) mod store;

use super::{LaunchCapabilities, Platform, ProfileLockGuard, ProfileStore};
use crate::testbed::contract::{self, Capabilities, HOST_API_VERSION, ProfileMarker};
use crate::testbed::profile_rules::DirectoryIdentity;
use crate::testbed::records::TestbedError;
use std::{
    fs::File,
    path::{Path, PathBuf},
};

pub(crate) use assembly::{
    apply_tauri_directories, deliver_launch, finish_and_exit, mark_ready as mark_ready_android,
    prepare_cold_launch, record_launch, release_android_session, start_minimal,
};

#[derive(Debug, Default)]
pub(crate) struct AndroidPlatform;

impl AndroidPlatform {
    pub(crate) const fn new() -> Self {
        Self
    }
}

pub(crate) static PLATFORM: AndroidPlatform = AndroidPlatform::new();

impl Platform for AndroidPlatform {
    fn platform_id(&self) -> &'static str {
        "android"
    }

    fn host_api_version(&self) -> u64 {
        HOST_API_VERSION
    }

    fn profiles_root(&self) -> Option<PathBuf> {
        store::profiles_root().ok()
    }

    fn production_roots(&self) -> Vec<PathBuf> {
        Vec::new()
    }

    fn launch_capabilities(&self) -> LaunchCapabilities {
        LaunchCapabilities {
            launch_id: true,
            bootstrap: true,
            per_launch_failure_record: true,
            owner_exit_record: true,
            real_exit_code: false,
        }
    }
}

impl ProfileStore for AndroidPlatform {
    fn ensure_private_dir(&self, path: &Path, parent: Option<&Path>) -> Result<(), TestbedError> {
        store::ensure_private_dir(path, parent)
    }

    fn ensure_private_file(&self, path: &Path) -> Result<(), TestbedError> {
        store::ensure_private_file(path)
    }

    fn create_private_file(&self, path: &Path) -> Result<File, TestbedError> {
        store::create_private_file(path)
    }

    fn assert_private_dir(&self, path: &Path) -> Result<(), TestbedError> {
        store::assert_private_dir(path)
    }

    fn assert_private_file(&self, path: &Path) -> Result<(), TestbedError> {
        store::assert_private_file(path)
    }

    fn harden_private_dir(&self, path: &Path) -> Result<(), TestbedError> {
        store::assert_private_dir(path)
    }

    fn read_marker(&self, directory: &Path) -> Result<Option<ProfileMarker>, TestbedError> {
        store::read_marker(directory)
    }

    fn write_marker(&self, directory: &Path) -> Result<(ProfileMarker, bool), TestbedError> {
        // Android clients create marker.json before writing the bootstrap
        // record. The host validates it and never invents profile ownership.
        match store::read_marker(directory)? {
            Some(marker) => Ok((marker, false)),
            None => Err(TestbedError::init(
                "android profiles require a client marker.json",
            )),
        }
    }

    fn acquire_lock(&self, directory: &Path) -> Result<Box<dyn ProfileLockGuard>, TestbedError> {
        store::acquire_profile_lock(directory)
    }

    fn directory_identity(&self, directory: &Path) -> Result<DirectoryIdentity, TestbedError> {
        store::directory_identity(directory)
    }

    fn path_matches_handle(&self, path: &Path, handle: &File) -> Result<bool, TestbedError> {
        store::path_matches_handle(path, handle)
    }

    fn process_is_alive(&self, pid: u32) -> bool {
        store::process_is_alive(pid)
    }

    fn reset_profile(&self, input: &Path) -> Result<(), TestbedError> {
        store::reset_profile(input)
    }
}

impl super::FrontendDescriptor for AndroidPlatform {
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

    fn capabilities(&self) -> Capabilities {
        Capabilities::default()
    }
}
