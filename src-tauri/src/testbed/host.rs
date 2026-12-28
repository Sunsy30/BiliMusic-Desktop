//! Registry and host access for the minimal testbed control plane.

use crate::infrastructure::plugins::{
    InstallPlan, PlanConsent, PluginError, PluginRegistry, TestbedOverlayError,
    TestbedSelectionError,
};
use semver::{Version, VersionReq};
use serde_json::Value;
use std::collections::BTreeSet;
#[cfg(test)]
use std::sync::Arc;
use tauri::Manager;

#[derive(Debug)]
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

macro_rules! registry_call {
    ($self:expr, $registry:ident => $body:expr) => {
        match $self {
            Self::App(app) => {
                let $registry = app.state::<PluginRegistry>();
                $body
            }
            #[cfg(test)]
            Self::Registry($registry) => $body,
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

fn install_overlay_error(error: TestbedOverlayError) -> CommandError {
    match error {
        TestbedOverlayError::Invalid => {
            CommandError::new("local_package_invalid", "local package is invalid")
        }
        error => overlay_error(error),
    }
}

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
pub(crate) enum TestbedHost {
    App(tauri::AppHandle),
    #[cfg(test)]
    Registry(Arc<PluginRegistry>),
}

impl TestbedHost {
    pub(crate) fn app(app: tauri::AppHandle) -> Self {
        Self::App(app)
    }

    #[cfg(test)]
    pub(crate) fn registry(registry: Arc<PluginRegistry>) -> Self {
        Self::Registry(registry)
    }

    pub(crate) async fn state(&self) -> Value {
        match self {
            Self::App(app) => app.state::<PluginRegistry>().testbed_state_json().await,
            #[cfg(test)]
            Self::Registry(registry) => registry.testbed_state_json().await,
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
            Self::Registry(registry) => registry.testbed_set_active(id, active).await,
        };
        result.map_err(CommandError::from)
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
            Self::Registry(registry) => registry.testbed_uninstall(id, retain_private).await,
        };
        result.map_err(CommandError::from)
    }

    pub(crate) async fn expire_catalog(&self) -> Result<(), CommandError> {
        let result = match self {
            Self::App(app) => app.state::<PluginRegistry>().testbed_expire_catalog(),
            #[cfg(test)]
            Self::Registry(registry) => registry.testbed_expire_catalog(),
        };
        result.map_err(overlay_error)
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
            Self::Registry(registry) => registry.testbed_revoke_local_package(id, version),
        };
        result.map_err(overlay_error)
    }

    pub(crate) fn select_install_version(
        &self,
        id: &str,
        range: &VersionReq,
    ) -> Result<Version, CommandError> {
        let result =
            registry_call!(self, registry => registry.testbed_select_install_version(id, range));
        result.map_err(selection_error)
    }

    pub(crate) fn add_local_package(
        &self,
        id: &str,
        version: &Version,
        bytes: &[u8],
    ) -> Result<(), CommandError> {
        let result =
            registry_call!(self, registry => registry.testbed_add_local_package(bytes, Some(id)));
        let info = result.map_err(install_overlay_error)?;
        if info.version != *version {
            return Err(CommandError::new(
                "local_package_invalid",
                "local package version does not match resolvePackage header",
            ));
        }
        Ok(())
    }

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

    pub(crate) async fn apply_install(&self, consent: PlanConsent) -> Result<(), CommandError> {
        let result =
            registry_call!(self, registry => registry.testbed_apply_install(consent).await);
        result.map_err(CommandError::from)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn maps_stable_error_codes() {
        use PluginError::*;
        let code = |error| CommandError::from(error).code;
        let conflict = DependencyConflict("x".into());
        assert_eq!(code(Revoked), "package_revoked");
        assert_eq!(code(conflict), "dependency_range_unsatisfied");
        assert_eq!(code(DependencyPlanRequired), "dependency_plan_required");
    }
}
