use super::*;
use crate::infrastructure::plugins::testbed_overlay::TestbedOverlayError;
use semver::Version;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{Cursor, Write};

fn package(
    id: &str,
    version: &str,
    host_api: u64,
    permissions: Value,
    dependencies: Value,
    entry: &str,
) -> Vec<u8> {
    let mut manifest = json!({
        "format": "bmplugin/1", "id": id, "version": version,
        "hostApiVersion": host_api, "minAppVersion": "0.4.7",
        "platforms": ["windows"], "permissions": permissions, "entry": entry,
    });
    if dependencies != json!([]) {
        manifest["dependencies"] = dependencies;
    }
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    zip.start_file("manifest.json", options).unwrap();
    zip.write_all(&serde_json::to_vec(&manifest).unwrap())
        .unwrap();
    zip.start_file("code/main.js", options).unwrap();
    zip.write_all(b"export function activate() {}").unwrap();
    zip.finish().unwrap().into_inner()
}

fn valid(id: &str, version: &str) -> Vec<u8> {
    package(id, version, 1, json!([]), json!([]), "code/main.js")
}

fn overlay(directory: &TemporaryRegistry) -> PluginRegistry {
    directory
        .client_for(Platform::Windows, &SigningKey::new(), vec![])
        .with_testbed_overlay()
}

async fn preview_plan(registry: &PluginRegistry, id: &str) -> Result<InstallPlan, PluginError> {
    registry
        .preview_install_plan(
            id,
            &Version::new(1, 0, 0),
            &BTreeSet::new(),
            "first",
            || Ok(()),
        )
        .await
}

#[test]
fn testbed_overlay_installs_local_packages_and_dependencies_with_grants() {
    run(async {
        let directory = TemporaryRegistry::new();
        let registry = overlay(&directory);
        let (base_id, target_id) = ("demo.base", "demo.target");
        let base = valid(base_id, "1.2.0");
        let target = package(
            target_id,
            "2.0.0",
            2,
            json!([{"name": "chapters.read"}]),
            json!([{"id": base_id, "range": "^1.2"}]),
            "code/main.js",
        );
        registry
            .testbed_add_local_package(&base, Some(base_id))
            .unwrap();
        registry
            .testbed_add_local_package(&target, Some(target_id))
            .unwrap();
        let catalog = registry.cached_desktop_catalog().unwrap();
        assert_eq!((catalog.revision, catalog.plugins.len()), (1, 2));
        let plan = registry
            .preview_install_plan(
                target_id,
                &Version::new(2, 0, 0),
                &BTreeSet::new(),
                "first",
                || Ok(()),
            )
            .await
            .unwrap();
        let row = |id| plan.packages.iter().find(|row| row.id == id).unwrap();
        assert_eq!(row(base_id).version, Version::new(1, 2, 0));
        assert_eq!(row(target_id).permissions[0].name, "chapters.read");
        let consent = |grants| PlanConsent {
            id: plan.id.clone(),
            target: target_id.into(),
            version: Version::new(2, 0, 0),
            omitted: BTreeSet::new(),
            grants,
        };
        let unchanged = |_, _, storage| async move { Ok(storage) };
        assert!(matches!(
            registry
                .apply_install_plan(consent(BTreeMap::new()), "first", unchanged, || Ok(()))
                .await,
            Err(PluginError::PermissionRequired)
        ));
        assert!(registry.active_executable(target_id).await.is_none());
        let granted = BTreeMap::from([(
            target_id.to_owned(),
            vec![Grant {
                name: "chapters.read".into(),
                scope: None,
            }],
        )]);
        registry
            .apply_install_plan(consent(granted), "first", unchanged, || Ok(()))
            .await
            .unwrap();
        let active = registry.active_executable(target_id).await.unwrap();
        assert!(
            active
                .grants
                .iter()
                .any(|grant| grant.name == "chapters.read")
        );
        assert!(registry.active_executable(base_id).await.is_some());
    });
}

#[test]
fn testbed_overlay_keeps_archive_manifest_validation_and_normal_hosts_closed() {
    let directory = TemporaryRegistry::new();
    let normal = directory.client_for(Platform::Windows, &SigningKey::new(), vec![]);
    let valid = valid("demo.valid", "1.0.0");
    assert_eq!(
        normal
            .testbed_add_local_package(&valid, Some("demo.valid"))
            .unwrap_err(),
        TestbedOverlayError::Disabled
    );

    let registry = overlay(&directory);
    let reject = |bytes: &[u8], expected_id: Option<&str>, error| {
        assert_eq!(
            registry
                .testbed_add_local_package(bytes, expected_id)
                .unwrap_err(),
            error
        );
    };
    reject(b"not a zip", None, TestbedOverlayError::Invalid);
    reject(
        &package(
            "demo.traversal",
            "1.0.0",
            1,
            json!([]),
            json!([]),
            "../code/main.js",
        ),
        Some("demo.traversal"),
        TestbedOverlayError::Invalid,
    );
    assert_eq!(
        registry
            .testbed_add_local_package(&valid, Some("other.plugin"))
            .unwrap_err(),
        TestbedOverlayError::IdMismatch
    );
    assert!(
        registry
            .testbed_add_local_package(&valid, Some("demo.valid"))
            .is_ok()
    );
}

#[test]
fn testbed_overlay_catalog_expiry_and_revocation_are_enforced() {
    run(async {
        let directory = TemporaryRegistry::new();
        let expired = overlay(&directory);
        let id = "demo.expire";
        expired
            .testbed_add_local_package(&valid(id, "1.0.0"), Some(id))
            .unwrap();
        assert!(preview_plan(&expired, id).await.is_ok());
        expired.testbed_expire_catalog().unwrap();
        assert!(matches!(
            preview_plan(&expired, id).await,
            Err(PluginError::Expired)
        ));

        let revoked = overlay(&directory);
        revoked
            .testbed_add_local_package(&valid(id, "1.0.0"), Some(id))
            .unwrap();
        revoked
            .testbed_revoke_local_package(id, &Version::new(1, 0, 0))
            .unwrap();
        assert!(matches!(
            preview_plan(&revoked, id).await,
            Err(PluginError::Revoked)
        ));
    });
}

#[test]
fn local_sources_validate_the_same_package_but_never_share_authority() {
    run(async {
        let device_dir = TemporaryRegistry::new();
        let device = device_dir.client_for(Platform::Windows, &SigningKey::new(), vec![]);
        let test_dir = TemporaryRegistry::new();
        let isolated = overlay(&test_dir);
        let id = "demo.shared";
        let bytes = valid(id, "1.0.0");
        device.device_mode(true).await.unwrap();
        assert!(matches!(
            isolated.device_mode(true).await,
            Err(PluginError::PermissionRequired)
        ));
        assert!(isolated.device_preview(&bytes).is_err());
        assert!(isolated.origins.is_empty());
        assert!(isolated.refresh().await.unwrap().desktop_catalog.is_none());
        let bad = package(id, "1.0.0", 99, json!([]), json!([]), "code/main.js");
        for invalid in [bad.as_slice(), &b"broken"[..]] {
            assert!(matches!(
                device.device_preview(invalid),
                Err(PluginError::InvalidPackage)
            ));
            assert_eq!(
                isolated
                    .testbed_add_local_package(invalid, Some(id))
                    .unwrap_err(),
                TestbedOverlayError::Invalid
            );
        }
        let info = isolated
            .testbed_add_local_package(&bytes, Some(id))
            .unwrap();
        let preview = device.device_preview(&bytes).unwrap();
        assert_eq!(preview["sha256"], info.sha256);
        assert_eq!(preview["id"], info.id);
        assert!(device.cached_desktop_catalog().is_none());
        device
            .device_install(
                bytes,
                &info.sha256,
                vec![],
                |_, _, storage| async { Ok(storage) },
                || Ok(()),
            )
            .await
            .unwrap();
        let status = device.device_status().await.unwrap();
        let alias = status["active"]["alias"].as_str().unwrap();
        assert_ne!(alias, id);
        assert_eq!(
            device.cached_desktop_catalog().unwrap().plugins[0].id,
            alias
        );
        assert!(device.snapshot().await.desktop_catalog.is_none());
        assert!(isolated.signed_desktop_catalog().is_none());
        assert_eq!(isolated.cached_desktop_catalog().unwrap().plugins[0].id, id);
        isolated.testbed_expire_catalog().unwrap();
        assert!(device.active_executable(alias).await.is_some());
        device.device_mode(false).await.unwrap();
        assert!(device.cached_desktop_catalog().is_none());
        assert!(matches!(
            preview_plan(&isolated, id).await,
            Err(PluginError::Expired)
        ));
    });
}

#[test]
fn testbed_lifecycle_and_state_track_installed_packages() {
    run(async {
        let directory = TemporaryRegistry::new();
        let registry = overlay(&directory);
        let id = "demo.lifecycle";
        registry
            .testbed_add_local_package(&valid(id, "1.0.0"), Some(id))
            .unwrap();
        let plan = preview_plan(&registry, id).await.unwrap();
        let consent = PlanConsent {
            id: plan.id,
            target: id.into(),
            version: Version::new(1, 0, 0),
            omitted: BTreeSet::new(),
            grants: BTreeMap::new(),
        };
        let unchanged = |_, _, storage| async move { Ok(storage) };
        registry
            .apply_install_plan(consent, "first", unchanged, || Ok(()))
            .await
            .unwrap();
        let state = registry.testbed_state_json().await;
        assert_eq!(state["catalog"]["revision"], 1);
        assert_eq!(state["active"], json!([id]));
        assert_eq!(state["installed"][0]["permissions"], json!([]));

        registry.testbed_set_active(id, false).await.unwrap();
        let state = registry.testbed_state_json().await;
        assert_eq!(state["active"], json!([]));
        assert_eq!(state["installed"][0]["enabled"], false);
        assert!(registry.active_executable(id).await.is_none());

        registry.testbed_set_active(id, true).await.unwrap();
        assert!(registry.active_executable(id).await.is_some());
        registry
            .testbed_revoke_local_package(id, &Version::new(1, 0, 0))
            .unwrap();
        let state = registry.testbed_state_json().await;
        assert_eq!(state["installed"][0]["enabled"], true);
        assert_eq!(state["installed"][0]["revoked"], true);
        assert_eq!(state["active"], json!([]));
        registry.testbed_uninstall(id, true).await.unwrap();
        registry.testbed_uninstall(id, true).await.unwrap();
        let state = registry.testbed_state_json().await;
        assert_eq!(state["installed"], json!([]));
        assert_eq!(state["active"], json!([]));
        assert!(matches!(
            registry.testbed_set_active(id, true).await,
            Err(PluginError::NotInstalled)
        ));
    });
}

#[test]
fn testbed_control_operations_broadcast_desktop_authority_changes() {
    run(async {
        let directory = TemporaryRegistry::new();
        let registry = overlay(&directory);
        let id = "demo.authority";
        registry
            .testbed_add_local_package(&valid(id, "1.0.0"), Some(id))
            .unwrap();
        let plan = preview_plan(&registry, id).await.unwrap();
        let consent = PlanConsent {
            id: plan.id,
            target: id.into(),
            version: Version::new(1, 0, 0),
            omitted: BTreeSet::new(),
            grants: BTreeMap::new(),
        };
        let unchanged = |_, _, storage| async move { Ok(storage) };
        registry
            .apply_install_plan(consent, "first", unchanged, || Ok(()))
            .await
            .unwrap();

        let mut authority = registry.desktop_authority_changes();
        assert!(!authority.has_changed().unwrap());

        // 1) deactivate notifies desktop_authority
        registry.testbed_set_active(id, false).await.unwrap();
        assert!(authority.has_changed().unwrap());
        authority.borrow_and_update();

        // Re-enable before revocation test
        registry.testbed_set_active(id, true).await.unwrap();
        assert!(authority.has_changed().unwrap());
        authority.borrow_and_update();

        // 2) catalog.revoke notifies desktop_authority
        registry
            .testbed_revoke_local_package(id, &Version::new(1, 0, 0))
            .unwrap();
        assert!(authority.has_changed().unwrap());
        authority.borrow_and_update();

        // 3) uninstall notifies desktop_authority
        registry.testbed_uninstall(id, true).await.unwrap();
        assert!(authority.has_changed().unwrap());
        authority.borrow_and_update();

        // 4) catalog.expire notifies desktop_authority
        registry.testbed_expire_catalog().unwrap();
        assert!(authority.has_changed().unwrap());
    });
}

#[test]
fn apply_install_plan_with_changed_reports_upgraded_dependencies() {
    run(async {
        let directory = TemporaryRegistry::new();
        let registry = overlay(&directory);
        let (base_id, app_id) = ("demo.base", "demo.app");
        registry
            .testbed_add_local_package(&valid(base_id, "1.0.0"), Some(base_id))
            .unwrap();
        registry
            .testbed_add_local_package(
                &package(
                    app_id,
                    "1.0.0",
                    2,
                    json!([]),
                    json!([{"id": base_id, "range": "^1.0"}]),
                    "code/main.js",
                ),
                Some(app_id),
            )
            .unwrap();
        let unchanged = |_, _, storage| async move { Ok(storage) };
        let initial_plan = registry
            .preview_install_plan(
                app_id,
                &Version::new(1, 0, 0),
                &BTreeSet::new(),
                "first",
                || Ok(()),
            )
            .await
            .unwrap();
        let (_, initial_changed) = registry
            .apply_install_plan_with_changed(
                PlanConsent {
                    id: initial_plan.id,
                    target: app_id.into(),
                    version: Version::new(1, 0, 0),
                    omitted: BTreeSet::new(),
                    grants: BTreeMap::new(),
                },
                "first",
                unchanged,
                || Ok(()),
            )
            .await
            .unwrap();
        assert!(initial_changed.contains(&app_id.to_owned()));
        assert!(initial_changed.contains(&base_id.to_owned()));

        // Publish upgraded dependency 1.2.0 and target 2.0.0 requiring ^1.2.
        registry
            .testbed_add_local_package(&valid(base_id, "1.2.0"), Some(base_id))
            .unwrap();
        registry
            .testbed_add_local_package(
                &package(
                    app_id,
                    "2.0.0",
                    2,
                    json!([]),
                    json!([{"id": base_id, "range": "^1.2"}]),
                    "code/main.js",
                ),
                Some(app_id),
            )
            .unwrap();
        let upgrade_plan = registry
            .preview_install_plan(
                app_id,
                &Version::new(2, 0, 0),
                &BTreeSet::new(),
                "first",
                || Ok(()),
            )
            .await
            .unwrap();
        let (_, upgrade_changed) = registry
            .apply_install_plan_with_changed(
                PlanConsent {
                    id: upgrade_plan.id,
                    target: app_id.into(),
                    version: Version::new(2, 0, 0),
                    omitted: BTreeSet::new(),
                    grants: BTreeMap::new(),
                },
                "first",
                unchanged,
                || Ok(()),
            )
            .await
            .unwrap();
        assert!(upgrade_changed.contains(&app_id.to_owned()));
        assert!(
            upgrade_changed.contains(&base_id.to_owned()),
            "upgraded dependency id must be returned so its open plugin windows are released"
        );
    });
}

#[test]
fn testbed_apply_install_broadcasts_desktop_authority_changes() {
    run(async {
        let directory = TemporaryRegistry::new();
        let registry = overlay(&directory);
        let id = "demo.apply";
        registry
            .testbed_add_local_package(&valid(id, "1.0.0"), Some(id))
            .unwrap();
        let authority = registry.desktop_authority_changes();
        assert!(!authority.has_changed().unwrap());

        let plan = registry
            .preview_install_plan(
                id,
                &Version::new(1, 0, 0),
                &BTreeSet::new(),
                "testbed",
                || Ok(()),
            )
            .await
            .unwrap();
        let changed = registry
            .testbed_apply_install(
                PlanConsent {
                    id: plan.id,
                    target: id.into(),
                    version: Version::new(1, 0, 0),
                    omitted: BTreeSet::new(),
                    grants: BTreeMap::new(),
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(changed, vec![id.to_owned()]);
        assert!(authority.has_changed().unwrap());
    });
}

#[test]
fn testbed_overlay_rollback_restores_replaced_and_new_entries() {
    run(async {
        let directory = TemporaryRegistry::new();
        let registry = overlay(&directory);
        let id = "demo.rollback";
        let version = Version::new(1, 0, 0);

        // Rolling back an entry added to an empty overlay restores the empty catalog.
        let fresh = valid(id, "1.0.0");
        let undo = registry
            .testbed_add_local_package_version(&fresh, id, &version)
            .unwrap();
        assert!(registry.cached_desktop_catalog().is_some());
        registry.testbed_rollback_local_packages(vec![undo]);
        assert!(registry.cached_desktop_catalog().is_none());

        // Install v1 and verify replacing same (id, version) then rolling back preserves active trust.
        registry
            .testbed_add_local_package(&fresh, Some(id))
            .unwrap();
        let plan = registry
            .preview_install_plan(id, &version, &BTreeSet::new(), "testbed", || Ok(()))
            .await
            .unwrap();
        registry
            .testbed_apply_install(
                PlanConsent {
                    id: plan.id,
                    target: id.into(),
                    version: version.clone(),
                    omitted: BTreeSet::new(),
                    grants: BTreeMap::new(),
                },
                None,
            )
            .await
            .unwrap();
        assert!(registry.active_executable(id).await.is_some());

        let rebuilt = package(id, "1.0.0", 2, json!([]), json!([]), "code/main.js");
        let extra = valid("demo.extra", "1.0.0");
        let undo_replaced = registry
            .testbed_add_local_package_version(&rebuilt, id, &version)
            .unwrap();
        let undo_extra = registry
            .testbed_add_local_package_version(&extra, "demo.extra", &version)
            .unwrap();
        assert!(registry.active_executable(id).await.is_none());

        registry.testbed_rollback_local_packages(vec![undo_replaced, undo_extra]);
        assert!(registry.active_executable(id).await.is_some());
        assert!(matches!(
            registry.testbed_select_install_version("demo.extra", &semver::VersionReq::STAR),
            Err(crate::infrastructure::plugins::TestbedSelectionError::PackageNotFound)
        ));
    });
}

#[test]
fn testbed_select_install_version_prioritizes_revocation_within_requested_range() {
    let directory = TemporaryRegistry::new();
    let registry = overlay(&directory);
    let id = "demo.select";
    registry
        .testbed_add_local_package(&valid(id, "1.0.0"), Some(id))
        .unwrap();
    registry
        .testbed_add_local_package(&valid(id, "2.0.0"), Some(id))
        .unwrap();
    registry
        .testbed_revoke_local_package(id, &Version::new(1, 0, 0))
        .unwrap();

    assert!(matches!(
        registry.testbed_select_install_version(id, &semver::VersionReq::parse("^1.0").unwrap()),
        Err(crate::infrastructure::plugins::TestbedSelectionError::Plugin(PluginError::Revoked))
    ));
    assert!(matches!(
        registry.testbed_select_install_version(id, &semver::VersionReq::parse("^3.0").unwrap()),
        Err(crate::infrastructure::plugins::TestbedSelectionError::RangeUnsatisfied)
    ));
    assert_eq!(
        registry
            .testbed_select_install_version(id, &semver::VersionReq::STAR)
            .unwrap(),
        Version::new(2, 0, 0)
    );
}
