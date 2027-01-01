#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
use super::executable_package::Dependency;
use super::executable_package::{
    DesktopCatalog, DesktopRelease, LocalPackageError, local_catalog, verify_local_package,
};
use super::schema::Revocation;
use super::{LocalSource, PluginError, PluginRegistry};
use semver::Version;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
use std::collections::BTreeSet;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
use std::fs;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
use std::path::PathBuf;

const MAX_PACKAGES: usize = 32;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
const MAX_DEPENDENCIES: usize = 24;
const MAX_LOCAL_BYTES: usize = 64 * 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
const INSTALL_RECORD_FILE: &str = "testbed-install.json";
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
const INSTALL_RECORD_LIMIT: usize = 256 * 1024;

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TestbedInstallRecord {
    pub(crate) target: String,
    pub(crate) omit: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) dependencies: Option<BTreeMap<String, String>>,
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
impl TestbedInstallRecord {
    fn valid(&self) -> bool {
        super::schema::valid_id(&self.target)
            && self.omit.len() <= MAX_PACKAGES
            && self.omit.iter().all(|id| super::schema::valid_id(id))
            && self.dependencies.as_ref().is_none_or(|dependencies| {
                dependencies.len() <= MAX_DEPENDENCIES
                    && dependencies.iter().all(|(id, range)| {
                        id != &self.target
                            && super::schema::valid_id(id)
                            && semver::VersionReq::parse(range).is_ok()
                    })
            })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TestbedOverlayError {
    Disabled,
    Invalid,
    IdMismatch,
    Storage,
}

#[derive(Debug)]
pub(crate) enum TestbedSelectionError {
    PackageNotFound,
    RangeUnsatisfied,
    Plugin(PluginError),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LocalPackageInfo {
    pub(crate) id: String,
    pub(crate) version: Version,
    pub(crate) sha256: String,
    pub(crate) size: usize,
}

struct LocalPackage {
    release: DesktopRelease,
    bytes: Vec<u8>,
}

pub(crate) struct TestbedOverlayUndo {
    key: (String, Version),
    previous: Option<LocalPackage>,
}

#[derive(Default)]
pub(super) struct TestbedOverlay {
    revision: u64,
    expires_at: u64,
    packages: BTreeMap<(String, Version), LocalPackage>,
    revoked: Vec<Revocation>,
    catalog: Option<DesktopCatalog>,
}

impl TestbedOverlay {
    pub(super) fn catalog(&self) -> Option<DesktopCatalog> {
        self.catalog.clone()
    }

    pub(super) fn bytes_for(&self, id: &str, release: &DesktopRelease) -> Option<Vec<u8>> {
        self.packages
            .get(&(id.to_owned(), release.version.clone()))
            .filter(|package| package.release == *release)
            .map(|package| package.bytes.clone())
    }

    pub(super) fn add(
        &mut self,
        bytes: &[u8],
        expected_id: Option<&str>,
        expected_version: Option<&Version>,
    ) -> Result<(LocalPackageInfo, TestbedOverlayUndo), TestbedOverlayError> {
        let (package, release) =
            verify_local_package(bytes, expected_id).map_err(|error| match error {
                LocalPackageError::Invalid => TestbedOverlayError::Invalid,
                LocalPackageError::IdMismatch => TestbedOverlayError::IdMismatch,
            })?;
        if expected_version.is_some_and(|version| release.version != *version) {
            return Err(TestbedOverlayError::Invalid);
        }
        let id = package.manifest.id;
        let version = release.version.clone();
        let key = (id.clone(), version.clone());
        if !self.packages.contains_key(&key) && self.packages.len() >= MAX_PACKAGES {
            return Err(TestbedOverlayError::Invalid);
        }
        let previous = self
            .packages
            .get(&key)
            .map_or(0, |package| package.bytes.len());
        let total = self
            .packages
            .values()
            .map(|package| package.bytes.len())
            .sum::<usize>()
            + bytes.len();
        if total.saturating_sub(previous) > MAX_LOCAL_BYTES {
            return Err(TestbedOverlayError::Invalid);
        }
        let info = LocalPackageInfo {
            id: id.clone(),
            version: version.clone(),
            sha256: release.sha256.clone(),
            size: release.size,
        };
        let old = self.packages.insert(
            key.clone(),
            LocalPackage {
                release,
                bytes: bytes.to_vec(),
            },
        );
        self.rebuild();
        if self.catalog.is_none() && !self.packages.is_empty() {
            if let Some(old) = old {
                self.packages.insert(key, old);
            } else {
                self.packages.remove(&key);
            }
            self.rebuild();
            return Err(TestbedOverlayError::Invalid);
        }
        Ok((info, TestbedOverlayUndo { key, previous: old }))
    }

    pub(super) fn rollback(&mut self, undos: Vec<TestbedOverlayUndo>) {
        if undos.is_empty() {
            return;
        }
        for undo in undos.into_iter().rev() {
            if let Some(previous) = undo.previous {
                self.packages.insert(undo.key, previous);
            } else {
                self.packages.remove(&undo.key);
            }
        }
        self.rebuild();
    }

    pub(super) fn expire(&mut self) -> Result<(), TestbedOverlayError> {
        self.expires_at = 1;
        self.rebuild();
        Ok(())
    }

    pub(super) fn revoke(
        &mut self,
        id: &str,
        version: &Version,
    ) -> Result<(), TestbedOverlayError> {
        if !super::schema::valid_id(id) || !super::schema::stable_version(version) {
            return Err(TestbedOverlayError::Invalid);
        }
        let entry = Revocation {
            id: id.to_owned(),
            version: version.clone(),
        };
        if self.revoked.contains(&entry) {
            return Ok(());
        }
        self.revoked.push(entry);
        self.rebuild();
        if self.catalog.is_none() && !self.packages.is_empty() {
            self.revoked.pop();
            self.rebuild();
            return Err(TestbedOverlayError::Invalid);
        }
        Ok(())
    }

    fn rebuild(&mut self) {
        let items = self
            .packages
            .iter()
            .map(|((id, _), package)| (id.as_str(), &package.release))
            .collect::<Vec<_>>();
        let catalog = local_catalog(&items, self.revision, self.expires_at, self.revoked.clone());
        self.catalog = if self.packages.is_empty() {
            None
        } else {
            catalog
        };
    }
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
pub(crate) fn testbed_declared_grants(
    plan: &super::InstallPlan,
) -> BTreeMap<String, Vec<super::Grant>> {
    plan.packages
        .iter()
        .filter(|row| !row.already_active && !row.permissions.is_empty())
        .map(|row| {
            (
                row.id.clone(),
                row.permissions
                    .iter()
                    .map(super::executable_package::PermissionRequest::grant)
                    .collect(),
            )
        })
        .collect()
}

impl PluginRegistry {
    pub(crate) fn testbed_select_install_version(
        &self,
        id: &str,
        range: &semver::VersionReq,
    ) -> Result<Version, TestbedSelectionError> {
        let catalog = self
            .cached_desktop_catalog()
            .ok_or(TestbedSelectionError::Plugin(PluginError::Unavailable))?;
        if catalog.expires_at <= super::time_now() {
            return Err(TestbedSelectionError::Plugin(PluginError::Expired));
        }
        let entry = super::desktop::find_entry(&catalog, id)
            .ok_or(TestbedSelectionError::PackageNotFound)?;
        if entry.releases.is_empty() {
            return Err(TestbedSelectionError::PackageNotFound);
        }
        let in_range = entry
            .releases
            .iter()
            .filter(|release| range.matches(&release.version))
            .collect::<Vec<_>>();
        if in_range.is_empty() {
            return Err(TestbedSelectionError::RangeUnsatisfied);
        }
        let mut matching = in_range
            .into_iter()
            .filter(|release| !catalog.revoked(id, &release.version))
            .collect::<Vec<_>>();
        if matching.is_empty() {
            return Err(TestbedSelectionError::Plugin(PluginError::Revoked));
        }
        matching.sort_by(|a, b| b.version.cmp(&a.version));
        for release in matching {
            if self.trusted_release(&catalog, id, &release.version).is_ok() {
                return Ok(release.version.clone());
            }
        }
        Err(TestbedSelectionError::Plugin(PluginError::Incompatible))
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    pub(crate) async fn testbed_preview_install(
        &self,
        target: &str,
        version: &Version,
        omitted: &BTreeSet<String>,
        dependencies: Option<BTreeMap<String, String>>,
    ) -> Result<super::InstallPlan, PluginError> {
        self.preview_install_plan_with_dependencies(
            target,
            version,
            omitted,
            Some((target, dependencies.as_ref())),
            "testbed",
            || Ok(()),
        )
        .await
    }

    pub(crate) async fn testbed_apply_install(
        &self,
        consent: super::PlanConsent,
        dependencies: Option<BTreeMap<String, String>>,
    ) -> Result<Vec<String>, PluginError> {
        let target = consent.target.clone();
        let (_, changed) = self
            .apply_install_plan_with_dependencies(
                consent,
                Some((&target, dependencies.as_ref())),
                "testbed",
                |candidate, previous, storage| async move {
                    #[cfg(not(test))]
                    {
                        crate::plugin_runtime::prepare_candidate(candidate, previous, storage, None)
                            .await
                    }
                    #[cfg(test)]
                    {
                        // Test-only bypass: unit-test executables cannot spawn the plugin worker;
                        // real binaries prepare through the cfg(not(test)) prepare_candidate path.
                        let _ = (candidate, previous);
                        Ok(storage)
                    }
                },
                || Ok(()),
            )
            .await?;
        if !changed.is_empty() {
            self.recheck_desktop_authority();
        }
        Ok(changed)
    }
}

impl PluginRegistry {
    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    fn testbed_install_record_path(&self) -> PathBuf {
        self.path.join(INSTALL_RECORD_FILE)
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    pub(crate) fn testbed_install_record(&self) -> Option<TestbedInstallRecord> {
        super::read_json::<TestbedInstallRecord>(
            &self.testbed_install_record_path(),
            INSTALL_RECORD_LIMIT,
        )
        .filter(TestbedInstallRecord::valid)
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    pub(crate) fn testbed_save_install_record(
        &self,
        record: &TestbedInstallRecord,
    ) -> Result<(), PluginError> {
        if !record.valid() {
            return Err(PluginError::StorageInput);
        }
        let bytes = serde_json::to_vec(record).map_err(|_| PluginError::Storage)?;
        if bytes.len() > INSTALL_RECORD_LIMIT {
            return Err(PluginError::Storage);
        }
        super::write_atomic(&self.testbed_install_record_path(), &bytes)
            .map_err(|_| PluginError::Storage)
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    pub(crate) fn testbed_clear_install_record_if_target(&self, id: &str) {
        if self
            .testbed_install_record()
            .is_some_and(|record| record.target == id)
        {
            let _ = fs::remove_file(self.testbed_install_record_path());
        }
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    pub(super) fn testbed_patched_dependencies(&self, id: &str) -> Option<Vec<Dependency>> {
        let record = self.testbed_install_record()?;
        if record.target != id {
            return None;
        }
        let dependencies = record.dependencies?;
        Some(
            dependencies
                .into_iter()
                .map(|(id, range)| Dependency {
                    id,
                    range,
                    optional: false,
                    platforms: None,
                })
                .collect(),
        )
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    pub(crate) fn testbed_manifest_dependencies(&self, id: &str, version: &Version) -> Vec<String> {
        let Some(catalog) = self.cached_desktop_catalog() else {
            return Vec::new();
        };
        super::desktop::find_release(&catalog, id, version)
            .into_iter()
            .flat_map(|release| &release.dependencies)
            .filter(|edge| edge.applies(self.platform))
            .map(|edge| edge.id.clone())
            .collect()
    }

    /// Enables the testbed-only local package overlay. Only constructed in
    /// the isolated Windows testbed profile (D-37).
    pub(crate) fn with_testbed_overlay(mut self) -> Self {
        self.local_source = LocalSource::Testbed(Box::new(std::sync::Mutex::new(TestbedOverlay {
            revision: 1,
            expires_at: MAX_SAFE_INTEGER,
            ..Default::default()
        })));
        self.origins.clear();
        self.statistics_origin = None;
        self.development = true;
        self
    }

    fn testbed_overlay_mut<R>(
        &self,
        update: impl FnOnce(&mut TestbedOverlay) -> Result<R, TestbedOverlayError>,
    ) -> Result<R, TestbedOverlayError> {
        let LocalSource::Testbed(overlay) = &self.local_source else {
            return Err(TestbedOverlayError::Disabled);
        };
        let mut overlay = overlay.lock().map_err(|_| TestbedOverlayError::Storage)?;
        update(&mut overlay)
    }

    #[cfg(test)]
    pub(crate) fn testbed_add_local_package(
        &self,
        bytes: &[u8],
        expected_id: Option<&str>,
    ) -> Result<LocalPackageInfo, TestbedOverlayError> {
        self.testbed_overlay_mut(|overlay| overlay.add(bytes, expected_id, None))
            .map(|(info, _)| info)
    }

    pub(crate) fn testbed_add_local_package_version(
        &self,
        bytes: &[u8],
        id: &str,
        version: &Version,
    ) -> Result<TestbedOverlayUndo, TestbedOverlayError> {
        self.testbed_overlay_mut(|overlay| overlay.add(bytes, Some(id), Some(version)))
            .map(|(_, undo)| undo)
    }

    pub(crate) fn testbed_rollback_local_packages(&self, undos: Vec<TestbedOverlayUndo>) {
        if undos.is_empty() {
            return;
        }
        let _ = self.testbed_overlay_mut(|overlay| {
            overlay.rollback(undos);
            Ok(())
        });
    }

    pub(crate) fn testbed_expire_catalog(&self) -> Result<(), TestbedOverlayError> {
        self.testbed_overlay_mut(TestbedOverlay::expire)?;
        self.clear_verified_packages();
        self.recheck_desktop_authority();
        Ok(())
    }

    pub(crate) fn testbed_revoke_local_package(
        &self,
        id: &str,
        version: &Version,
    ) -> Result<(), TestbedOverlayError> {
        self.testbed_overlay_mut(|overlay| overlay.revoke(id, version))?;
        self.clear_verified_packages();
        self.recheck_desktop_authority();
        Ok(())
    }

    pub(crate) async fn testbed_set_active(
        &self,
        id: &str,
        active: bool,
    ) -> Result<(), PluginError> {
        if !super::schema::valid_id(id) {
            return Err(PluginError::NotInstalled);
        }
        let _lock = self.operations.lock().await;
        if self.set_desktop_enabled(id, active)? {
            self.recheck_desktop_authority();
            Ok(())
        } else {
            Err(PluginError::NotInstalled)
        }
    }

    pub(crate) async fn testbed_uninstall(
        &self,
        id: &str,
        retain_private: bool,
    ) -> Result<(), PluginError> {
        if !super::schema::valid_id(id) {
            return Err(PluginError::NotInstalled);
        }
        self.uninstall_with_data(id, retain_private).await?;
        self.recheck_desktop_authority();
        Ok(())
    }

    pub(crate) async fn testbed_state_json(&self) -> Value {
        let snapshot = self.snapshot().await;
        let catalog = snapshot
            .desktop_catalog
            .as_ref()
            .map(|catalog| (catalog.revision, catalog.expires_at));
        let views = serde_json::to_value(snapshot.desktop_installed)
            .ok()
            .and_then(|value| value.as_array().cloned())
            .unwrap_or_default();
        let installed = views
            .into_iter()
            .map(|view| {
                let permissions = view
                    .pointer("/manifest/permissions")
                    .cloned()
                    .unwrap_or_else(|| json!([]));
                json!({
                    "id": view.get("id").cloned().unwrap_or(Value::Null),
                    "version": view.get("version").cloned().unwrap_or(Value::Null),
                    "enabled": view.get("enabled").cloned().unwrap_or(json!(false)),
                    "trusted": view.get("trusted").cloned().unwrap_or(json!(false)),
                    "compatible": view.get("compatible").cloned().unwrap_or(json!(false)),
                    "revoked": view.get("revoked").cloned().unwrap_or(json!(false)),
                    "grants": view.get("grants").cloned().unwrap_or_else(|| json!([])),
                    "permissions": permissions,
                })
            })
            .collect::<Vec<_>>();
        let mut active = self.active_executables().await;
        active.sort_by(|a, b| a.manifest.id.cmp(&b.manifest.id));
        let active: Vec<_> = active.into_iter().map(|p| p.manifest.id).collect();
        let now = super::time_now();
        let catalog = catalog.map(|(revision, expires_at)| {
            json!({
                "revision": revision,
                "expiresAt": expires_at,
                "expired": expires_at <= now,
            })
        });
        json!({
            "catalog": catalog,
            "installed": installed,
            "active": active,
            "mcp": null,
        })
    }
}
