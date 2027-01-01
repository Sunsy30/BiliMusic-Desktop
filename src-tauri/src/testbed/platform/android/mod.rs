//! Android platform adapter for the shared testbed modules.
//!
//! Identity comes from the runtime package (`Context.packageName`) and the
//! application sandbox data directory. Tauri bundle identifiers are never
//! used for ownership markers, records or ready/hello identity.

pub(crate) mod store;

use super::{LaunchCapabilities, Platform};
use crate::testbed::contract::{self, Capabilities, HOST_API_VERSION};
use std::path::PathBuf;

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
