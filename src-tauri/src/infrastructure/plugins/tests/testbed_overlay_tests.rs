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
