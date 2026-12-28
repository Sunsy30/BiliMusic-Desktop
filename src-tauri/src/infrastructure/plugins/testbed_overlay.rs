use super::PluginRegistry;
use super::executable_package::{
    DesktopCatalog, DesktopRelease, LocalPackageError, local_catalog, verify_local_package,
};
use super::schema::Revocation;
use semver::Version;
use std::collections::BTreeMap;

const MAX_PACKAGES: usize = 32;
const MAX_LOCAL_BYTES: usize = 64 * 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TestbedOverlayError {
    Disabled,
    Invalid,
    IdMismatch,
    Storage,
}

#[cfg_attr(not(test), allow(dead_code))]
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

#[derive(Default)]
pub(super) struct TestbedOverlay {
    enabled: bool,
    revision: u64,
    expires_at: u64,
    packages: BTreeMap<(String, Version), LocalPackage>,
    revoked: Vec<Revocation>,
    catalog: Option<DesktopCatalog>,
}

impl TestbedOverlay {
    pub(super) fn enable(&mut self) {
        if self.enabled {
            return;
        }
        self.enabled = true;
        self.revision = 1;
        self.expires_at = MAX_SAFE_INTEGER;
        self.rebuild();
    }

    pub(super) fn catalog(&self) -> Option<DesktopCatalog> {
        self.enabled.then(|| self.catalog.clone()).flatten()
    }

    pub(super) fn bytes_for(&self, id: &str, release: &DesktopRelease) -> Option<Vec<u8>> {
        if !self.enabled {
            return None;
        }
        self.packages
            .get(&(id.to_owned(), release.version.clone()))
            .filter(|package| package.release == *release)
            .map(|package| package.bytes.clone())
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) fn add(
        &mut self,
        bytes: &[u8],
        expected_id: Option<&str>,
    ) -> Result<LocalPackageInfo, TestbedOverlayError> {
        if !self.enabled {
            return Err(TestbedOverlayError::Disabled);
        }
        let (id, release) =
            verify_local_package(bytes, expected_id).map_err(|error| match error {
                LocalPackageError::Invalid => TestbedOverlayError::Invalid,
                LocalPackageError::IdMismatch => TestbedOverlayError::IdMismatch,
            })?;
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
        Ok(info)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) fn expire(&mut self) -> Result<(), TestbedOverlayError> {
        if !self.enabled {
            return Err(TestbedOverlayError::Disabled);
        }
        self.expires_at = 1;
        self.rebuild();
        Ok(())
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) fn revoke(
        &mut self,
        id: &str,
        version: &Version,
    ) -> Result<(), TestbedOverlayError> {
        if !self.enabled {
            return Err(TestbedOverlayError::Disabled);
        }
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

impl PluginRegistry {
    /// Enables the testbed-only local package overlay. Only constructed in
    /// the isolated Windows testbed profile (D-37).
    pub(crate) fn with_testbed_overlay(self) -> Self {
        if let Ok(mut overlay) = self.testbed_overlay.lock() {
            overlay.enable();
        }
        self
    }

    pub(super) fn testbed_overlay_catalog(&self) -> Option<DesktopCatalog> {
        self.testbed_overlay.lock().ok()?.catalog()
    }

    pub(super) fn testbed_overlay_bytes(
        &self,
        id: &str,
        release: &DesktopRelease,
    ) -> Option<Vec<u8>> {
        self.testbed_overlay.lock().ok()?.bytes_for(id, release)
    }

    fn testbed_overlay_mut<R>(
        &self,
        update: impl FnOnce(&mut TestbedOverlay) -> Result<R, TestbedOverlayError>,
    ) -> Result<R, TestbedOverlayError> {
        let mut overlay = self
            .testbed_overlay
            .lock()
            .map_err(|_| TestbedOverlayError::Storage)?;
        update(&mut overlay)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn testbed_add_local_package(
        &self,
        bytes: &[u8],
        expected_id: Option<&str>,
    ) -> Result<LocalPackageInfo, TestbedOverlayError> {
        self.testbed_overlay_mut(|overlay| overlay.add(bytes, expected_id))
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn testbed_expire_catalog(&self) -> Result<(), TestbedOverlayError> {
        self.testbed_overlay_mut(TestbedOverlay::expire)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn testbed_revoke_local_package(
        &self,
        id: &str,
        version: &Version,
    ) -> Result<(), TestbedOverlayError> {
        self.testbed_overlay_mut(|overlay| overlay.revoke(id, version))
    }
}
