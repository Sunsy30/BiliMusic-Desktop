//! Shared testbed contract constants, error mappings and record schemas.
//!
//! SC1a is a pure move of values and mappings previously defined in
//! `mod.rs`, `profile.rs`, `process.rs` and `host.rs`; behavior is unchanged.
//! Validation helpers and the r4 launch records follow in SC1b/SC5.

use crate::infrastructure::plugins::{PluginError, TestbedOverlayError};

pub(crate) const CONTRACT: &str = "bilimusic.plugin-testbed/1";

pub(crate) const EXIT_INIT: i32 = 3;
pub(crate) const EXIT_INTERNAL: i32 = 4;
pub(crate) const EXIT_LOCK_BUSY: i32 = 5;
pub(crate) const EXIT_PARENT_GONE: i32 = 6;

pub(crate) const PROFILE_SCHEMA: &str = "bilimusic.debug-profile";
pub(crate) const PROFILE_VERSION: u64 = 1;
pub(crate) const PROFILE_KIND: &str = "testbed";
pub(crate) const PROFILE_OWNER: &str = "host-testbed";

#[derive(Debug, Clone)]
pub(crate) struct ProfileMarker {
    pub profile_id: String,
    pub created_at: String,
}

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

pub(crate) fn overlay_error(error: TestbedOverlayError) -> CommandError {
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
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn exit_codes_and_contract_identifier_are_stable() {
        assert_eq!(CONTRACT, "bilimusic.plugin-testbed/1");
        assert_eq!(EXIT_INIT, 3);
        assert_eq!(EXIT_INTERNAL, 4);
        assert_eq!(EXIT_LOCK_BUSY, 5);
        assert_eq!(EXIT_PARENT_GONE, 6);
    }

    #[test]
    fn plugin_error_codes_are_stable() {
        let code = |error| CommandError::from(error).code;
        assert_eq!(code(PluginError::NotInstalled), "not_installed");
        assert_eq!(code(PluginError::PermissionRequired), "permission_required");
        assert_eq!(code(PluginError::Revoked), "package_revoked");
        assert_eq!(code(PluginError::Expired), "catalog_expired");
        assert_eq!(code(PluginError::Unavailable), "catalog_unavailable");
        assert_eq!(code(PluginError::Unconfigured), "catalog_unavailable");
        assert_eq!(code(PluginError::AlreadyInstalled), "already_installed");
        assert_eq!(code(PluginError::StaleContext), "stale_context");
        assert_eq!(code(PluginError::StorageConflict), "stale_context");
        assert_eq!(
            code(PluginError::DependencyInUse("x".into())),
            "dependency_in_use"
        );
        assert_eq!(
            code(PluginError::DependencyConflict("x".into())),
            "dependency_range_unsatisfied"
        );
        assert_eq!(
            code(PluginError::DependencyPlanRequired),
            "dependency_plan_required"
        );
        assert_eq!(code(PluginError::InvalidPackage), "invalid_package");
        assert_eq!(code(PluginError::Incompatible), "package_incompatible");
        assert_eq!(code(PluginError::Preparation), "preparation_failed");
        assert_eq!(code(PluginError::Storage), "storage_error");
        assert_eq!(code(PluginError::StorageQuota), "storage_error");
        assert_eq!(code(PluginError::StorageInput), "storage_error");
        assert_eq!(code(PluginError::InvalidRating), "internal_error");
        assert!(
            !CommandError::from(PluginError::NotInstalled)
                .message
                .is_empty()
        );
    }

    #[test]
    fn overlay_error_codes_are_stable() {
        assert_eq!(
            overlay_error(TestbedOverlayError::Disabled).code,
            "unsupported_capability"
        );
        assert_eq!(
            overlay_error(TestbedOverlayError::Invalid).code,
            "invalid_request"
        );
        assert_eq!(
            overlay_error(TestbedOverlayError::IdMismatch).code,
            "local_package_id_mismatch"
        );
        assert_eq!(
            overlay_error(TestbedOverlayError::Storage).code,
            "internal_error"
        );
        assert!(
            !overlay_error(TestbedOverlayError::Disabled)
                .message
                .is_empty()
        );
    }

    #[test]
    fn profile_marker_schema_constants_are_stable() {
        assert_eq!(PROFILE_SCHEMA, "bilimusic.debug-profile");
        assert_eq!(PROFILE_VERSION, 1);
        assert_eq!(PROFILE_KIND, "testbed");
        assert_eq!(PROFILE_OWNER, "host-testbed");
        let profile_id = "a".repeat(48);
        let marker = ProfileMarker {
            profile_id: profile_id.clone(),
            created_at: "2026-12-30T00:00:00Z".into(),
        };
        let value = json!({
            "schema": PROFILE_SCHEMA,
            "version": PROFILE_VERSION,
            "kind": PROFILE_KIND,
            "owner": PROFILE_OWNER,
            "createdAt": marker.created_at,
            "testbed": {"profileId": marker.profile_id},
        });
        assert_eq!(value["schema"], "bilimusic.debug-profile");
        assert_eq!(value["testbed"]["profileId"], profile_id);
    }
}
