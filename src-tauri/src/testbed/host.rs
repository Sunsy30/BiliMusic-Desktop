//! Registry and host access for the minimal testbed control plane.

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
use crate::infrastructure::plugins::{InstallPlan, PlanConsent, TestbedSelectionError};
use crate::infrastructure::plugins::{PluginError, PluginRegistry, TestbedOverlayError};
use semver::Version;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
use semver::VersionReq;
use serde_json::Value;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
use std::collections::BTreeSet;
#[cfg(test)]
use std::sync::Arc;
use tauri::Manager;

#[derive(Debug)]
#[cfg_attr(
    all(test, not(all(feature = "plugin-testbed", target_os = "windows"))),
    allow(dead_code)
)]
pub(crate) struct CommandError {
    pub(crate) code: &'static str,
    pub(crate) message: String,
}

impl CommandError {
    pub(crate) fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl From<PluginError> for CommandError {
    fn from(error: PluginError) -> Self {
        let code = match error {
            PluginError::NotInstalled => "not_installed",
            PluginError::PermissionRequired => "permission_required",
            PluginError::Revoked => "package_revoked",
            PluginError::Expired => "catalog_expired",
            PluginError::Unavailable | PluginError::Unconfigured => "catalog_unavailable",
            PluginError::AlreadyInstalled => "already_installed",
            PluginError::StaleContext | PluginError::StorageConflict => "stale_context",
            PluginError::DependencyInUse(_) => "dependency_in_use",
            PluginError::DependencyConflict(_) => "dependency_range_unsatisfied",
            PluginError::DependencyPlanRequired => "dependency_plan_required",
            PluginError::InvalidPackage => "invalid_package",
            PluginError::Incompatible => "package_incompatible",
            PluginError::Preparation => "preparation_failed",
            PluginError::Storage | PluginError::StorageQuota | PluginError::StorageInput => {
                "storage_error"
            }
            _ => "internal_error",
        };
        Self::new(code, error.to_string())
    }
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
macro_rules! registry_call {
    ($self:expr, $registry:ident => $body:expr) => {
        match $self {
            Self::App(app) => {
                let $registry = app.state::<PluginRegistry>();
                $body
            }
            #[cfg(test)]
            Self::Registry($registry)
            | Self::WithHook {
                registry: $registry,
                ..
            } => $body,
        }
    };
}

fn overlay_error(error: TestbedOverlayError) -> CommandError {
    match error {
        TestbedOverlayError::Disabled => CommandError::new(
            "unsupported_capability",
            "testbed local package overlay is not enabled",
        ),
        TestbedOverlayError::Invalid => {
            CommandError::new("invalid_request", "invalid local package request")
        }
        TestbedOverlayError::IdMismatch => CommandError::new(
            "local_package_id_mismatch",
            "local package id does not match the requested id",
        ),
        TestbedOverlayError::Storage => CommandError::new(
            "internal_error",
            "testbed local package overlay is unavailable",
        ),
    }
}

#[cfg(test)]
type CleanupHook = Arc<dyn Fn(CleanupEvent) + Send + Sync>;

#[cfg(test)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum CleanupEvent {
    Plugin(String),
    Revoke(String),
    All,
}

enum CleanupAction<'a> {
    Plugin(&'a str),
    Revoke(&'a str),
    All,
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
fn install_overlay_error(error: TestbedOverlayError) -> CommandError {
    match error {
        TestbedOverlayError::Invalid => {
            CommandError::new("local_package_invalid", "local package is invalid")
        }
        error => overlay_error(error),
    }
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
fn selection_error(error: TestbedSelectionError) -> CommandError {
    match error {
        TestbedSelectionError::PackageNotFound => {
            CommandError::new("package_not_found", "package is not in the catalog")
        }
        TestbedSelectionError::RangeUnsatisfied => CommandError::new(
            "dependency_range_unsatisfied",
            "no catalog version satisfies the requested range",
        ),
        TestbedSelectionError::Plugin(error) => CommandError::from(error),
    }
}

#[derive(Clone)]
#[cfg_attr(
    all(test, not(all(feature = "plugin-testbed", target_os = "windows"))),
    allow(dead_code)
)]
pub(crate) enum TestbedHost {
    App(tauri::AppHandle),
    #[cfg(test)]
    Registry(Arc<PluginRegistry>),
    #[cfg(test)]
    WithHook {
        registry: Arc<PluginRegistry>,
        on_cleanup: CleanupHook,
    },
}

#[cfg_attr(
    all(test, not(all(feature = "plugin-testbed", target_os = "windows"))),
    allow(dead_code)
)]
impl TestbedHost {
    pub(crate) fn app(app: tauri::AppHandle) -> Self {
        Self::App(app)
    }

    #[cfg(test)]
    pub(crate) fn registry(registry: Arc<PluginRegistry>) -> Self {
        Self::Registry(registry)
    }

    #[cfg(test)]
    pub(crate) fn with_cleanup_hook(
        registry: Arc<PluginRegistry>,
        on_cleanup: impl Fn(CleanupEvent) + Send + Sync + 'static,
    ) -> Self {
        Self::WithHook {
            registry,
            on_cleanup: Arc::new(on_cleanup),
        }
    }

    async fn apply_cleanup(&self, action: CleanupAction<'_>) {
        match self {
            Self::App(app) => match action {
                CleanupAction::Plugin(id) => {
                    if let Some(host) =
                        app.try_state::<crate::interface::plugin_platform::PluginHost>()
                    {
                        host.stop_plugin_for_testbed(app, id, false).await;
                    }
                    crate::interface::plugins::release_plugin_windows(app, id);
                    crate::interface::plugins::recheck_plugin_windows(app).await;
                }
                CleanupAction::Revoke(id) => {
                    if let Some(host) =
                        app.try_state::<crate::interface::plugin_platform::PluginHost>()
                    {
                        host.reconcile_authority_for_testbed(app).await;
                    }
                    crate::interface::plugins::release_plugin_windows(app, id);
                    crate::interface::plugins::recheck_plugin_windows(app).await;
                }
                CleanupAction::All => {
                    if let Some(host) =
                        app.try_state::<crate::interface::plugin_platform::PluginHost>()
                    {
                        host.stop_all_for_testbed(app).await;
                    }
                    crate::interface::plugins::release_all_plugin_windows(app);
                }
            },
            #[cfg(test)]
            Self::Registry(_) => {}
            #[cfg(test)]
            Self::WithHook { on_cleanup, .. } => {
                let event = match action {
                    CleanupAction::Plugin(id) => CleanupEvent::Plugin(id.to_owned()),
                    CleanupAction::Revoke(id) => CleanupEvent::Revoke(id.to_owned()),
                    CleanupAction::All => CleanupEvent::All,
                };
                on_cleanup(event);
            }
        }
    }

    pub(crate) async fn state(&self) -> Value {
        match self {
            Self::App(app) => app.state::<PluginRegistry>().testbed_state_json().await,
            #[cfg(test)]
            Self::Registry(registry) | Self::WithHook { registry, .. } => {
                registry.testbed_state_json().await
            }
        }
    }

    pub(crate) async fn set_active(&self, id: &str, active: bool) -> Result<(), CommandError> {
        let result = match self {
            Self::App(app) => {
                app.state::<PluginRegistry>()
                    .testbed_set_active(id, active)
                    .await
            }
            #[cfg(test)]
            Self::Registry(registry) | Self::WithHook { registry, .. } => {
                registry.testbed_set_active(id, active).await
            }
        };
        result.map_err(CommandError::from)?;
        if !active {
            self.apply_cleanup(CleanupAction::Plugin(id)).await;
        }
        Ok(())
    }

    pub(crate) async fn uninstall(
        &self,
        id: &str,
        retain_private: bool,
    ) -> Result<(), CommandError> {
        let result = match self {
            Self::App(app) => {
                app.state::<PluginRegistry>()
                    .testbed_uninstall(id, retain_private)
                    .await
            }
            #[cfg(test)]
            Self::Registry(registry) | Self::WithHook { registry, .. } => {
                registry.testbed_uninstall(id, retain_private).await
            }
        };
        result.map_err(CommandError::from)?;
        self.apply_cleanup(CleanupAction::Plugin(id)).await;
        Ok(())
    }

    pub(crate) async fn expire_catalog(&self) -> Result<(), CommandError> {
        let result = match self {
            Self::App(app) => app.state::<PluginRegistry>().testbed_expire_catalog(),
            #[cfg(test)]
            Self::Registry(registry) | Self::WithHook { registry, .. } => {
                registry.testbed_expire_catalog()
            }
        };
        result.map_err(overlay_error)?;
        self.apply_cleanup(CleanupAction::All).await;
        Ok(())
    }

    pub(crate) async fn revoke_package(
        &self,
        id: &str,
        version: &Version,
    ) -> Result<(), CommandError> {
        let result = match self {
            Self::App(app) => app
                .state::<PluginRegistry>()
                .testbed_revoke_local_package(id, version),
            #[cfg(test)]
            Self::Registry(registry) | Self::WithHook { registry, .. } => {
                registry.testbed_revoke_local_package(id, version)
            }
        };
        result.map_err(overlay_error)?;
        self.apply_cleanup(CleanupAction::Revoke(id)).await;
        Ok(())
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    pub(crate) fn select_install_version(
        &self,
        id: &str,
        range: &VersionReq,
    ) -> Result<Version, CommandError> {
        let result =
            registry_call!(self, registry => registry.testbed_select_install_version(id, range));
        result.map_err(selection_error)
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    pub(crate) fn add_local_package(
        &self,
        id: &str,
        version: &Version,
        bytes: &[u8],
    ) -> Result<(), CommandError> {
        let result = registry_call!(self, registry =>
            registry.testbed_add_local_package_version(bytes, id, version));
        result.map(|_| ()).map_err(install_overlay_error)
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    pub(crate) async fn preview_install(
        &self,
        target: &str,
        version: &Version,
        omitted: &BTreeSet<String>,
    ) -> Result<InstallPlan, CommandError> {
        let result = registry_call!(self, registry => registry
            .testbed_preview_install(target, version, omitted)
            .await);
        result.map_err(CommandError::from)
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    pub(crate) async fn apply_install(&self, consent: PlanConsent) -> Result<(), CommandError> {
        let result =
            registry_call!(self, registry => registry.testbed_apply_install(consent).await);
        let changed = result.map_err(CommandError::from)?;
        for id in &changed {
            self.apply_cleanup(CleanupAction::Plugin(id)).await;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::plugins::PlanConsent;
    use serde_json::json;
    use std::collections::{BTreeMap, BTreeSet};
    use std::io::{Cursor, Write};
    use std::sync::Mutex;

    fn test_package(id: &str, version: &str) -> Vec<u8> {
        let manifest = json!({
            "format": "bmplugin/1",
            "id": id,
            "version": version,
            "hostApiVersion": 1,
            "minAppVersion": "0.4.7",
            "platforms": ["windows", "macos", "linux"],
            "permissions": [],
            "entry": "code/main.js",
        });
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        zip.start_file("manifest.json", options).unwrap();
        zip.write_all(&serde_json::to_vec(&manifest).unwrap())
            .unwrap();
        zip.start_file("code/main.js", options).unwrap();
        zip.write_all(b"export function activate() {}").unwrap();
        zip.finish().unwrap().into_inner()
    }

    #[test]
    fn maps_stable_error_codes() {
        use PluginError::*;
        let code = |error| CommandError::from(error).code;
        let conflict = DependencyConflict("x".into());
        assert_eq!(code(Revoked), "package_revoked");
        assert_eq!(code(conflict), "dependency_range_unsatisfied");
        assert_eq!(code(DependencyPlanRequired), "dependency_plan_required");
    }

    #[tokio::test]
    async fn control_plane_operations_broadcast_authority_and_release_workers_and_windows() {
        let temp = tempfile::tempdir().unwrap();
        let registry = Arc::new(
            PluginRegistry::new(
                temp.path().to_path_buf(),
                Version::new(0, 6, 5),
                "app.bilimusic",
            )
            .with_testbed_overlay(),
        );
        let id = "demo.testbed";
        let version = Version::new(1, 0, 0);
        registry
            .testbed_add_local_package(&test_package(id, "1.0.0"), Some(id))
            .unwrap();
        let plan = registry
            .preview_install_plan(id, &version, &BTreeSet::new(), "first", || Ok(()))
            .await
            .unwrap();
        registry
            .apply_install_plan(
                PlanConsent {
                    id: plan.id,
                    target: id.into(),
                    version: version.clone(),
                    omitted: BTreeSet::new(),
                    grants: BTreeMap::new(),
                },
                "first",
                |_, _, storage| async move { Ok(storage) },
                || Ok(()),
            )
            .await
            .unwrap();

        let events = Arc::new(Mutex::new(Vec::<CleanupEvent>::new()));
        let active_workers = Arc::new(Mutex::new(BTreeSet::from([id.to_owned()])));
        let open_windows = Arc::new(Mutex::new(BTreeSet::from([id.to_owned()])));
        let hook_events = events.clone();
        let hook_workers = active_workers.clone();
        let hook_windows = open_windows.clone();
        let host = TestbedHost::with_cleanup_hook(registry.clone(), move |event| {
            match &event {
                CleanupEvent::Plugin(target) | CleanupEvent::Revoke(target) => {
                    hook_workers.lock().unwrap().remove(target);
                    hook_windows.lock().unwrap().remove(target);
                }
                CleanupEvent::All => {
                    hook_workers.lock().unwrap().clear();
                    hook_windows.lock().unwrap().clear();
                }
            }
            hook_events.lock().unwrap().push(event);
        });

        let mut authority = registry.desktop_authority_changes();
        assert!(!authority.has_changed().unwrap());

        // 1) deactivate broadcasts authority and drives workers + windows to 0.
        host.set_active(id, false).await.unwrap();
        assert!(authority.has_changed().unwrap());
        authority.borrow_and_update();
        assert!(active_workers.lock().unwrap().is_empty());
        assert!(open_windows.lock().unwrap().is_empty());
        assert_eq!(
            events.lock().unwrap().as_slice(),
            &[CleanupEvent::Plugin(id.to_owned())]
        );

        // Reactivating broadcasts authority without tearing down windows.
        events.lock().unwrap().clear();
        active_workers.lock().unwrap().insert(id.to_owned());
        open_windows.lock().unwrap().insert(id.to_owned());
        host.set_active(id, true).await.unwrap();
        assert!(authority.has_changed().unwrap());
        authority.borrow_and_update();
        assert!(events.lock().unwrap().is_empty());
        assert_eq!(active_workers.lock().unwrap().len(), 1);
        assert_eq!(open_windows.lock().unwrap().len(), 1);

        // 2) catalog.revoke broadcasts authority and clears workers + windows.
        host.revoke_package(id, &version).await.unwrap();
        assert!(authority.has_changed().unwrap());
        authority.borrow_and_update();
        assert!(active_workers.lock().unwrap().is_empty());
        assert!(open_windows.lock().unwrap().is_empty());
        assert_eq!(
            events.lock().unwrap().as_slice(),
            &[CleanupEvent::Revoke(id.to_owned())]
        );

        // 3) uninstall broadcasts authority and clears workers + windows.
        events.lock().unwrap().clear();
        active_workers.lock().unwrap().insert(id.to_owned());
        open_windows.lock().unwrap().insert(id.to_owned());
        host.uninstall(id, true).await.unwrap();
        assert!(authority.has_changed().unwrap());
        authority.borrow_and_update();
        assert!(active_workers.lock().unwrap().is_empty());
        assert!(open_windows.lock().unwrap().is_empty());
        assert_eq!(
            events.lock().unwrap().as_slice(),
            &[CleanupEvent::Plugin(id.to_owned())]
        );

        // 4) catalog.expire broadcasts authority and clears all workers + windows.
        events.lock().unwrap().clear();
        active_workers.lock().unwrap().insert(id.to_owned());
        open_windows.lock().unwrap().insert(id.to_owned());
        host.expire_catalog().await.unwrap();
        assert!(authority.has_changed().unwrap());
        assert!(active_workers.lock().unwrap().is_empty());
        assert!(open_windows.lock().unwrap().is_empty());
        assert_eq!(events.lock().unwrap().as_slice(), &[CleanupEvent::All]);
    }
}
