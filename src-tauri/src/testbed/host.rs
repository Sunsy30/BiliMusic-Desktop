//! Registry and host access for the minimal testbed control plane.

use super::contract::{BoxFuture, CommandError, overlay_error};
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
use crate::infrastructure::plugins::{
    InstallPlan, PlanConsent, TestbedInstallRecord, TestbedOverlayUndo, TestbedSelectionError,
};
use crate::infrastructure::plugins::{PluginError, PluginRegistry, TestbedOverlayError};
use semver::Version;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
use semver::VersionReq;
use serde_json::Value;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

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

/// Registry operations the shared host needs from the platform plugin layer (design §2.5).
/// The Windows adapter resolves the managed `PluginRegistry` per call; tests use the blanket impl.
pub(crate) trait TestbedRegistry: Send + Sync {
    fn state_json(&self) -> BoxFuture<'_, Value>;
    fn install_target(&self) -> Option<String>;
    fn set_active<'a>(
        &'a self,
        id: &'a str,
        active: bool,
    ) -> BoxFuture<'a, Result<(), PluginError>>;
    fn uninstall<'a>(
        &'a self,
        id: &'a str,
        retain_private: bool,
    ) -> BoxFuture<'a, Result<(), PluginError>>;
    fn expire_catalog(&self) -> BoxFuture<'_, Result<(), TestbedOverlayError>>;
    fn revoke_package<'a>(
        &'a self,
        id: &'a str,
        version: &'a Version,
    ) -> BoxFuture<'a, Result<(), TestbedOverlayError>>;
    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    fn select_install_version(
        &self,
        id: &str,
        range: &VersionReq,
    ) -> Result<Version, TestbedSelectionError>;
    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    fn add_local_package(
        &self,
        id: &str,
        version: &Version,
        bytes: &[u8],
    ) -> Result<TestbedOverlayUndo, TestbedOverlayError>;
    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    fn rollback_local_packages(&self, undos: Vec<TestbedOverlayUndo>);
    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    fn install_record(&self) -> Option<TestbedInstallRecord>;
    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    fn save_install_record(&self, record: TestbedInstallRecord) -> Result<(), PluginError>;
    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    fn manifest_dependencies(&self, id: &str, version: &Version) -> Vec<String>;
    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    fn preview_install<'a>(
        &'a self,
        target: &'a str,
        version: &'a Version,
        omitted: &'a BTreeSet<String>,
        dependencies: Option<BTreeMap<String, String>>,
    ) -> BoxFuture<'a, Result<InstallPlan, PluginError>>;
    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    fn apply_install(
        &self,
        consent: PlanConsent,
        dependencies: Option<BTreeMap<String, String>>,
    ) -> BoxFuture<'_, Result<Vec<String>, PluginError>>;
}

impl TestbedRegistry for PluginRegistry {
    fn state_json(&self) -> BoxFuture<'_, Value> {
        Box::pin(async move { self.testbed_state_json().await })
    }

    fn install_target(&self) -> Option<String> {
        #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
        {
            self.testbed_install_record().map(|record| record.target)
        }
        #[cfg(not(all(feature = "plugin-testbed", target_os = "windows")))]
        {
            None
        }
    }

    fn set_active<'a>(
        &'a self,
        id: &'a str,
        active: bool,
    ) -> BoxFuture<'a, Result<(), PluginError>> {
        Box::pin(async move { self.testbed_set_active(id, active).await })
    }

    fn uninstall<'a>(
        &'a self,
        id: &'a str,
        retain_private: bool,
    ) -> BoxFuture<'a, Result<(), PluginError>> {
        Box::pin(async move { self.testbed_uninstall(id, retain_private).await })
    }

    fn expire_catalog(&self) -> BoxFuture<'_, Result<(), TestbedOverlayError>> {
        Box::pin(async move { self.testbed_expire_catalog() })
    }

    fn revoke_package<'a>(
        &'a self,
        id: &'a str,
        version: &'a Version,
    ) -> BoxFuture<'a, Result<(), TestbedOverlayError>> {
        Box::pin(async move { self.testbed_revoke_local_package(id, version) })
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    fn select_install_version(
        &self,
        id: &str,
        range: &VersionReq,
    ) -> Result<Version, TestbedSelectionError> {
        self.testbed_select_install_version(id, range)
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    fn add_local_package(
        &self,
        id: &str,
        version: &Version,
        bytes: &[u8],
    ) -> Result<TestbedOverlayUndo, TestbedOverlayError> {
        self.testbed_add_local_package_version(bytes, id, version)
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    fn rollback_local_packages(&self, undos: Vec<TestbedOverlayUndo>) {
        self.testbed_rollback_local_packages(undos);
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    fn install_record(&self) -> Option<TestbedInstallRecord> {
        self.testbed_install_record()
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    fn save_install_record(&self, record: TestbedInstallRecord) -> Result<(), PluginError> {
        self.testbed_save_install_record(&record)
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    fn manifest_dependencies(&self, id: &str, version: &Version) -> Vec<String> {
        self.testbed_manifest_dependencies(id, version)
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    fn preview_install<'a>(
        &'a self,
        target: &'a str,
        version: &'a Version,
        omitted: &'a BTreeSet<String>,
        dependencies: Option<BTreeMap<String, String>>,
    ) -> BoxFuture<'a, Result<InstallPlan, PluginError>> {
        Box::pin(async move {
            self.testbed_preview_install(target, version, omitted, dependencies)
                .await
        })
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    fn apply_install(
        &self,
        consent: PlanConsent,
        dependencies: Option<BTreeMap<String, String>>,
    ) -> BoxFuture<'_, Result<Vec<String>, PluginError>> {
        Box::pin(async move { self.testbed_apply_install(consent, dependencies).await })
    }
}

/// Plugin window/worker cleanup and authority reconciliation injected into the shared host (design §2.5).
pub(crate) trait HostSurface: Send + Sync {
    fn stop_plugin<'a>(&'a self, id: &'a str) -> BoxFuture<'a, ()>;
    fn stop_all(&self) -> BoxFuture<'_, ()>;
    fn reconcile_authority(&self) -> BoxFuture<'_, ()>;
    fn release_plugin_windows<'a>(&'a self, id: &'a str) -> BoxFuture<'a, ()>;
    fn release_all_plugin_windows(&self) -> BoxFuture<'_, ()>;
    fn recheck_plugin_windows(&self) -> BoxFuture<'_, ()>;
}

#[derive(Clone)]
pub(crate) struct TestbedHost {
    registry: Arc<dyn TestbedRegistry>,
    surface: Arc<dyn HostSurface>,
}

impl TestbedHost {
    pub(crate) fn new(registry: Arc<dyn TestbedRegistry>, surface: Arc<dyn HostSurface>) -> Self {
        Self { registry, surface }
    }

    #[cfg(all(test, feature = "plugin-testbed"))]
    pub(crate) fn registry(registry: Arc<PluginRegistry>) -> Self {
        Self::new(registry, Arc::new(NoopHostSurface))
    }

    async fn apply_cleanup(&self, action: CleanupAction<'_>) {
        match action {
            CleanupAction::Plugin(id) => {
                self.surface.stop_plugin(id).await;
                self.surface.release_plugin_windows(id).await;
                self.surface.recheck_plugin_windows().await;
            }
            CleanupAction::Revoke(id) => {
                self.surface.reconcile_authority().await;
                self.surface.release_plugin_windows(id).await;
                self.surface.recheck_plugin_windows().await;
            }
            CleanupAction::All => {
                self.surface.stop_all().await;
                self.surface.release_all_plugin_windows().await;
            }
        }
    }

    pub(crate) async fn state(&self) -> Value {
        self.registry.state_json().await
    }

    pub(crate) async fn set_active(&self, id: &str, active: bool) -> Result<(), CommandError> {
        self.registry
            .set_active(id, active)
            .await
            .map_err(CommandError::from)?;
        if !active {
            self.apply_cleanup(CleanupAction::Plugin(id)).await;
        }
        Ok(())
    }

    pub(crate) async fn reload(&self, id: Option<&str>) -> Result<String, CommandError> {
        let target = match id {
            Some(id) => id.to_owned(),
            None => self.registry.install_target().ok_or_else(|| {
                CommandError::new("stale_context", "install target is unavailable")
            })?,
        };
        let state = self.state().await;
        let installed = state
            .get("installed")
            .and_then(Value::as_array)
            .is_some_and(|items| {
                items
                    .iter()
                    .any(|item| item.get("id").and_then(Value::as_str) == Some(target.as_str()))
            });
        if !installed {
            return Err(if id.is_some() {
                CommandError::new("not_installed", "plugin is not installed")
            } else {
                CommandError::new("stale_context", "install target is not installed")
            });
        }
        let active = state
            .get("active")
            .and_then(Value::as_array)
            .is_some_and(|items| {
                items
                    .iter()
                    .any(|item| item.as_str() == Some(target.as_str()))
            });
        if !active {
            return Err(CommandError::new("stale_context", "plugin is not active"));
        }
        self.set_active(&target, false).await?;
        self.set_active(&target, true).await?;
        Ok(target)
    }

    pub(crate) async fn uninstall(
        &self,
        id: &str,
        retain_private: bool,
    ) -> Result<(), CommandError> {
        self.registry
            .uninstall(id, retain_private)
            .await
            .map_err(CommandError::from)?;
        self.apply_cleanup(CleanupAction::Plugin(id)).await;
        Ok(())
    }

    pub(crate) async fn expire_catalog(&self) -> Result<(), CommandError> {
        self.registry
            .expire_catalog()
            .await
            .map_err(overlay_error)?;
        self.apply_cleanup(CleanupAction::All).await;
        Ok(())
    }

    pub(crate) async fn revoke_package(
        &self,
        id: &str,
        version: &Version,
    ) -> Result<(), CommandError> {
        self.registry
            .revoke_package(id, version)
            .await
            .map_err(overlay_error)?;
        self.apply_cleanup(CleanupAction::Revoke(id)).await;
        Ok(())
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    pub(crate) fn select_install_version(
        &self,
        id: &str,
        range: &VersionReq,
    ) -> Result<Version, CommandError> {
        self.registry
            .select_install_version(id, range)
            .map_err(selection_error)
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    pub(crate) fn add_local_package(
        &self,
        id: &str,
        version: &Version,
        bytes: &[u8],
    ) -> Result<TestbedOverlayUndo, CommandError> {
        self.registry
            .add_local_package(id, version, bytes)
            .map_err(install_overlay_error)
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    pub(crate) fn rollback_local_packages(&self, undos: Vec<TestbedOverlayUndo>) {
        self.registry.rollback_local_packages(undos);
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    pub(crate) fn install_record(&self) -> Option<TestbedInstallRecord> {
        self.registry.install_record()
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    pub(crate) fn save_install_record(
        &self,
        record: TestbedInstallRecord,
    ) -> Result<(), CommandError> {
        self.registry
            .save_install_record(record)
            .map_err(CommandError::from)
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    pub(crate) fn manifest_dependencies(&self, id: &str, version: &Version) -> Vec<String> {
        self.registry.manifest_dependencies(id, version)
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    pub(crate) async fn preview_install(
        &self,
        target: &str,
        version: &Version,
        omitted: &BTreeSet<String>,
        dependencies: Option<BTreeMap<String, String>>,
    ) -> Result<InstallPlan, CommandError> {
        self.registry
            .preview_install(target, version, omitted, dependencies)
            .await
            .map_err(CommandError::from)
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    pub(crate) async fn apply_install(
        &self,
        consent: PlanConsent,
        dependencies: Option<BTreeMap<String, String>>,
    ) -> Result<(), CommandError> {
        let changed = self
            .registry
            .apply_install(consent, dependencies)
            .await
            .map_err(CommandError::from)?;
        for id in &changed {
            self.apply_cleanup(CleanupAction::Plugin(id)).await;
        }
        Ok(())
    }
}

#[cfg(all(test, feature = "plugin-testbed"))]
struct NoopHostSurface;

#[cfg(all(test, feature = "plugin-testbed"))]
impl HostSurface for NoopHostSurface {
    fn stop_plugin<'a>(&'a self, _id: &'a str) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }

    fn stop_all(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }

    fn reconcile_authority(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }

    fn release_plugin_windows<'a>(&'a self, _id: &'a str) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }

    fn release_all_plugin_windows(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }

    fn recheck_plugin_windows(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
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
        use crate::infrastructure::plugins::PluginError::*;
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

        let active_workers = Arc::new(Mutex::new(BTreeSet::from([id.to_owned()])));
        let open_windows = Arc::new(Mutex::new(BTreeSet::from([id.to_owned()])));
        let surface = RecordingSurface {
            calls: Arc::new(Mutex::new(Vec::new())),
            active_workers: active_workers.clone(),
            open_windows: open_windows.clone(),
        };
        let calls = surface.calls.clone();
        let host = TestbedHost::new(registry.clone(), Arc::new(surface));
        fn expected(ops: &[&str]) -> Vec<String> {
            ops.iter().map(|op| (*op).to_owned()).collect()
        }

        let mut authority = registry.desktop_authority_changes();
        assert!(!authority.has_changed().unwrap());

        // 1) deactivate broadcasts authority and drives workers + windows to 0.
        host.set_active(id, false).await.unwrap();
        assert!(authority.has_changed().unwrap());
        authority.borrow_and_update();
        assert!(active_workers.lock().unwrap().is_empty());
        assert!(open_windows.lock().unwrap().is_empty());
        assert_eq!(
            calls.lock().unwrap().as_slice(),
            expected(&[
                "stop_plugin:demo.testbed",
                "release_plugin_windows:demo.testbed",
                "recheck_plugin_windows",
            ])
        );

        // Reactivating broadcasts authority without tearing down windows.
        calls.lock().unwrap().clear();
        active_workers.lock().unwrap().insert(id.to_owned());
        open_windows.lock().unwrap().insert(id.to_owned());
        host.set_active(id, true).await.unwrap();
        assert!(authority.has_changed().unwrap());
        authority.borrow_and_update();
        assert!(calls.lock().unwrap().is_empty());
        assert_eq!(active_workers.lock().unwrap().len(), 1);
        assert_eq!(open_windows.lock().unwrap().len(), 1);

        // 1b) reload rebuilds the active context through deactivate + activate.
        calls.lock().unwrap().clear();
        assert_eq!(host.reload(Some(id)).await.unwrap(), id);
        assert!(authority.has_changed().unwrap());
        authority.borrow_and_update();
        assert!(active_workers.lock().unwrap().is_empty());
        assert!(open_windows.lock().unwrap().is_empty());
        assert_eq!(
            calls.lock().unwrap().as_slice(),
            expected(&[
                "stop_plugin:demo.testbed",
                "release_plugin_windows:demo.testbed",
                "recheck_plugin_windows",
            ])
        );
        calls.lock().unwrap().clear();

        // 2) catalog.revoke broadcasts authority and clears workers + windows.
        host.revoke_package(id, &version).await.unwrap();
        assert!(authority.has_changed().unwrap());
        authority.borrow_and_update();
        assert!(active_workers.lock().unwrap().is_empty());
        assert!(open_windows.lock().unwrap().is_empty());
        assert_eq!(
            calls.lock().unwrap().as_slice(),
            expected(&[
                "reconcile_authority",
                "release_plugin_windows:demo.testbed",
                "recheck_plugin_windows",
            ])
        );

        // 3) uninstall broadcasts authority and clears workers + windows.
        calls.lock().unwrap().clear();
        active_workers.lock().unwrap().insert(id.to_owned());
        open_windows.lock().unwrap().insert(id.to_owned());
        host.uninstall(id, true).await.unwrap();
        assert!(authority.has_changed().unwrap());
        authority.borrow_and_update();
        assert!(active_workers.lock().unwrap().is_empty());
        assert!(open_windows.lock().unwrap().is_empty());
        assert_eq!(
            calls.lock().unwrap().as_slice(),
            expected(&[
                "stop_plugin:demo.testbed",
                "release_plugin_windows:demo.testbed",
                "recheck_plugin_windows",
            ])
        );

        // 4) catalog.expire broadcasts authority and clears all workers + windows.
        calls.lock().unwrap().clear();
        active_workers.lock().unwrap().insert(id.to_owned());
        open_windows.lock().unwrap().insert(id.to_owned());
        host.expire_catalog().await.unwrap();
        assert!(authority.has_changed().unwrap());
        assert!(active_workers.lock().unwrap().is_empty());
        assert!(open_windows.lock().unwrap().is_empty());
        assert_eq!(
            calls.lock().unwrap().as_slice(),
            expected(&["stop_all", "release_all_plugin_windows"])
        );
    }

    struct RecordingSurface {
        calls: Arc<Mutex<Vec<String>>>,
        active_workers: Arc<Mutex<BTreeSet<String>>>,
        open_windows: Arc<Mutex<BTreeSet<String>>>,
    }

    impl HostSurface for RecordingSurface {
        fn stop_plugin<'a>(&'a self, id: &'a str) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                self.calls.lock().unwrap().push(format!("stop_plugin:{id}"));
                self.active_workers.lock().unwrap().remove(id);
            })
        }

        fn stop_all(&self) -> BoxFuture<'_, ()> {
            Box::pin(async move {
                self.calls.lock().unwrap().push("stop_all".to_owned());
                self.active_workers.lock().unwrap().clear();
            })
        }

        fn reconcile_authority(&self) -> BoxFuture<'_, ()> {
            Box::pin(async move {
                self.calls
                    .lock()
                    .unwrap()
                    .push("reconcile_authority".to_owned());
                self.active_workers.lock().unwrap().clear();
            })
        }

        fn release_plugin_windows<'a>(&'a self, id: &'a str) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                self.calls
                    .lock()
                    .unwrap()
                    .push(format!("release_plugin_windows:{id}"));
                self.open_windows.lock().unwrap().remove(id);
            })
        }

        fn release_all_plugin_windows(&self) -> BoxFuture<'_, ()> {
            Box::pin(async move {
                self.calls
                    .lock()
                    .unwrap()
                    .push("release_all_plugin_windows".to_owned());
                self.open_windows.lock().unwrap().clear();
            })
        }

        fn recheck_plugin_windows(&self) -> BoxFuture<'_, ()> {
            Box::pin(async move {
                self.calls
                    .lock()
                    .unwrap()
                    .push("recheck_plugin_windows".to_owned());
            })
        }
    }

    struct FailingRegistry;

    impl TestbedRegistry for FailingRegistry {
        fn state_json(&self) -> BoxFuture<'_, Value> {
            Box::pin(async { Value::Null })
        }

        fn install_target(&self) -> Option<String> {
            None
        }

        fn set_active<'a>(
            &'a self,
            _id: &'a str,
            _active: bool,
        ) -> BoxFuture<'a, Result<(), PluginError>> {
            Box::pin(async { Err(PluginError::NotInstalled) })
        }

        fn uninstall<'a>(
            &'a self,
            _id: &'a str,
            _retain_private: bool,
        ) -> BoxFuture<'a, Result<(), PluginError>> {
            Box::pin(async { Err(PluginError::NotInstalled) })
        }

        fn expire_catalog(&self) -> BoxFuture<'_, Result<(), TestbedOverlayError>> {
            Box::pin(async { Err(TestbedOverlayError::Invalid) })
        }

        fn revoke_package<'a>(
            &'a self,
            _id: &'a str,
            _version: &'a Version,
        ) -> BoxFuture<'a, Result<(), TestbedOverlayError>> {
            Box::pin(async { Err(TestbedOverlayError::Disabled) })
        }

        #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
        fn select_install_version(
            &self,
            _id: &str,
            _range: &VersionReq,
        ) -> Result<Version, TestbedSelectionError> {
            Err(TestbedSelectionError::PackageNotFound)
        }

        #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
        fn add_local_package(
            &self,
            _id: &str,
            _version: &Version,
            _bytes: &[u8],
        ) -> Result<TestbedOverlayUndo, TestbedOverlayError> {
            Err(TestbedOverlayError::Disabled)
        }

        #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
        fn rollback_local_packages(&self, _undos: Vec<TestbedOverlayUndo>) {}

        #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
        fn install_record(&self) -> Option<TestbedInstallRecord> {
            None
        }

        #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
        fn save_install_record(&self, _record: TestbedInstallRecord) -> Result<(), PluginError> {
            Err(PluginError::Unavailable)
        }

        #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
        fn manifest_dependencies(&self, _id: &str, _version: &Version) -> Vec<String> {
            Vec::new()
        }

        #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
        fn preview_install<'a>(
            &'a self,
            _target: &'a str,
            _version: &'a Version,
            _omitted: &'a BTreeSet<String>,
            _dependencies: Option<BTreeMap<String, String>>,
        ) -> BoxFuture<'a, Result<InstallPlan, PluginError>> {
            Box::pin(async { Err(PluginError::Unavailable) })
        }

        #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
        fn apply_install(
            &self,
            _consent: PlanConsent,
            _dependencies: Option<BTreeMap<String, String>>,
        ) -> BoxFuture<'_, Result<Vec<String>, PluginError>> {
            Box::pin(async { Err(PluginError::Unavailable) })
        }
    }

    #[tokio::test]
    async fn registry_errors_map_codes_and_skip_surface_cleanup() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let surface = RecordingSurface {
            calls: calls.clone(),
            active_workers: Arc::new(Mutex::new(BTreeSet::new())),
            open_windows: Arc::new(Mutex::new(BTreeSet::new())),
        };
        let host = TestbedHost::new(Arc::new(FailingRegistry), Arc::new(surface));
        let version = Version::new(1, 0, 0);
        assert!(host.state().await.is_null());
        for result in [
            host.set_active("demo.testbed", false).await,
            host.uninstall("demo.testbed", false).await,
        ] {
            assert_eq!(result.unwrap_err().code, "not_installed");
        }
        assert_eq!(
            host.expire_catalog().await.unwrap_err().code,
            "invalid_request"
        );
        assert_eq!(
            host.revoke_package("demo.testbed", &version)
                .await
                .unwrap_err()
                .code,
            "unsupported_capability"
        );
        assert!(calls.lock().unwrap().is_empty());
    }

    #[test]
    fn host_traits_are_object_safe() {
        fn accepts_registry(_: Option<Box<dyn TestbedRegistry>>) {}
        fn accepts_surface(_: Option<Box<dyn HostSurface>>) {}
        accepts_registry(None);
        accepts_surface(None);
    }
}
