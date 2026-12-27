use super::{
    desktop_tests::{ID, desktop_version, executable_version, with_desktop_catalog},
    *,
};

const TRUST: &str = "/plugin-registry/trust-desktop.json";
const V4: &str = "/plugin-registry/catalog-v4.json";

struct Fixture {
    mandate: Value,
    catalog: Value,
    files: Files,
}

impl Fixture {
    fn new(
        signer: &SigningKey,
        epoch: u64,
        revision: u64,
        releases: Vec<Value>,
        files: Files,
    ) -> Self {
        let now = time_now();
        let key_id = schema::sha256(&signer.public_key());
        let mandate = json!({
            "schemaVersion": 1, "purpose": "desktop-plugins", "epoch": epoch, "keyId": key_id,
            "publicKey": STANDARD.encode(signer.public_key()), "notBefore": now - 60, "expiresAt": now + 7200
        });
        let mut catalog = catalog(
            revision,
            now + 3600,
            vec![plugin(ID, "tool", releases)],
            vec![],
        );
        catalog["schemaVersion"] = json!(4);
        catalog["epoch"] = json!(epoch);
        catalog["keyId"] = json!(key_id);
        catalog["issuedAt"] = json!(now);
        Self {
            mandate,
            catalog,
            files,
        }
    }

    fn publication(&self, root: &SigningKey, signer: &SigningKey) -> Files {
        let mut files = self.files.clone();
        files.insert(TRUST.into(), root.envelope(&self.mandate));
        files.insert(V4.into(), signer.envelope(&self.catalog));
        files
    }
}

fn registry(
    directory: &TemporaryRegistry,
    legacy: &SigningKey,
    root: &SigningKey,
    hosts: &[&Host],
) -> PluginRegistry {
    let mut client = directory.client_for(
        Platform::Macos,
        legacy,
        hosts.iter().map(|host| host.url.clone()).collect(),
    );
    client.desktop_recovery_key = Some(root.public_key());
    client
}

#[test]
fn desktop_v4_accepts_ninety_days_but_rejects_an_extra_second() {
    run(async {
        let root = SigningKey::new();
        let signer = SigningKey::new();
        let legacy = SigningKey::new();
        let mut files = Files::new();
        let release = desktop_version(
            "1.0.0",
            json!([]),
            "export function activate() {}",
            &mut files,
        );
        let mut fixture = Fixture::new(&signer, 1, 1, vec![release], files);
        let issued = fixture.catalog["issuedAt"].as_u64().unwrap();
        fixture.mandate["expiresAt"] = json!(issued + 365 * 86_400);
        let limit = issued + 90 * 86_400;
        fixture.catalog["expiresAt"] = json!(limit + 1);
        let host = Host::start(fixture.publication(&root, &signer)).await;
        let directory = TemporaryRegistry::new();
        let client = registry(&directory, &legacy, &root, &[&host]);
        assert!(client.refresh().await.unwrap().desktop_catalog.is_none());
        fixture.catalog["expiresAt"] = json!(limit);
        host.publish(fixture.publication(&root, &signer));
        assert_eq!(
            client
                .refresh()
                .await
                .unwrap()
                .desktop_catalog
                .unwrap()
                .expires_at,
            limit
        );
    });
}

#[test]
fn executable_install_respects_the_published_platform_scope() {
    run(async {
        let root = SigningKey::new();
        let signer = SigningKey::new();
        let legacy = SigningKey::new();
        let mut files = Files::new();
        let desktop_only = desktop_version(
            "1.0.0",
            json!([]),
            "export function activate() {}",
            &mut files,
        );
        let mobile_only = executable_version(
            "2.0.0",
            json!([]),
            "export function activate() {}",
            json!(["android", "ios", "car", "harmony"]),
            &mut files,
        );
        let optional_capability = executable_version(
            "3.0.0",
            json!([{"name": "files.write", "required": false, "scope": {"types": ["text/plain"]}}]),
            "export function activate() {}",
            json!(["ios"]),
            &mut files,
        );
        let missing_capability = executable_version(
            "4.0.0",
            json!([{"name": "files.write", "scope": {"types": ["text/plain"]}}]),
            "export function activate() {}",
            json!(["ios"]),
            &mut files,
        );
        let fixture = Fixture::new(
            &signer,
            1,
            1,
            vec![
                missing_capability,
                optional_capability,
                mobile_only,
                desktop_only,
            ],
            files,
        );
        let host = Host::start(fixture.publication(&root, &signer)).await;
        for (platform, supported, excluded) in [
            (Platform::Macos, 1, 2),
            (Platform::Ios, 2, 1),
            (Platform::Android, 2, 1),
            (Platform::Car, 2, 1),
            (Platform::Harmony, 2, 1),
        ] {
            let directory = TemporaryRegistry::new();
            let mut client = directory.client_for(platform, &legacy, vec![host.url.clone()]);
            client.desktop_recovery_key = Some(root.public_key());
            assert!(client.refresh().await.unwrap().desktop_catalog.is_some());
            assert!(matches!(
                client
                    .install_executable(ID, Version::new(excluded, 0, 0), vec![])
                    .await,
                Err(PluginError::Incompatible)
            ));
            let version = Version::new(supported, 0, 0);
            client
                .install_executable(ID, version.clone(), vec![])
                .await
                .unwrap();
            let active = client
                .active_executable(ID)
                .await
                .expect("matching platform activates");
            assert_eq!(active.manifest.version, version);
            if platform == Platform::Ios {
                assert!(matches!(
                    client
                        .install_executable(ID, Version::new(4, 0, 0), vec![])
                        .await,
                    Err(PluginError::Incompatible)
                ));
                client
                    .install_executable(ID, Version::new(3, 0, 0), vec![])
                    .await
                    .unwrap();
                let active = client.active_executable(ID).await.unwrap();
                assert_eq!(active.manifest.version, Version::new(3, 0, 0));
                assert!(active.grants.is_empty());
            }
        }
    });
}

#[test]
fn desktop_v4_epoch_fence_survives_missing_catalog_restart_and_mirror_replay() {
    run(async {
        let root = SigningKey::new();
        let legacy = SigningKey::new();
        let first = SigningKey::new();
        let next = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut files = Files::new();
        let release = desktop_version(
            "1.0.0",
            json!([]),
            "export function activate() {}",
            &mut files,
        );
        let projection = catalog(7, expires_later(), vec![], vec![]);
        let epoch1 = Fixture::new(
            &first,
            1,
            10,
            vec![release.clone()],
            publication(&legacy, &projection, files),
        );
        let primary = Host::start(epoch1.publication(&root, &first)).await;
        let mirror = Host::start(epoch1.publication(&root, &first)).await;
        let client = registry(&directory, &legacy, &root, &[&primary, &mirror]);
        assert_eq!(
            client
                .refresh()
                .await
                .unwrap()
                .desktop_catalog
                .unwrap()
                .revision,
            10
        );
        let mut changes = client.desktop_authority_changes();
        client
            .install_executable(ID, Version::new(1, 0, 0), vec![])
            .await
            .unwrap();
        assert!(client.active_executable(ID).await.is_some());
        let epoch2 = Fixture::new(&next, 2, 1, vec![release], epoch1.files.clone());
        let mut interrupted = epoch2.publication(&root, &next);
        interrupted.remove(V4);
        primary.publish(interrupted);
        let old = client.refresh().await.unwrap();
        assert_eq!(old.catalog.unwrap().revision, 7);
        assert!(old.desktop_catalog.is_none());
        assert!(changes.has_changed().unwrap());
        changes.borrow_and_update();
        assert!(client.executable_catalog_lease().is_none());
        drop(client);
        primary.publish(epoch1.publication(&root, &first));
        let restarted = registry(&directory, &legacy, &root, &[&primary, &mirror]);
        assert!(restarted.refresh().await.unwrap().desktop_catalog.is_none());
        assert!(restarted.active_executable(ID).await.is_none());
        mirror.publish(epoch2.publication(&root, &next));
        assert_eq!(
            restarted
                .refresh()
                .await
                .unwrap()
                .desktop_catalog
                .unwrap()
                .revision,
            1
        );
        assert!(restarted.active_executable(ID).await.is_some());
    });
}

#[test]
fn desktop_v4_ignores_wrong_signature_and_cannot_restore_revoked_release() {
    run(async {
        let root = SigningKey::new();
        let online = SigningKey::new();
        let next = SigningKey::new();
        let legacy = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut files = Files::new();
        let release = desktop_version(
            "1.0.0",
            json!([]),
            "export function activate() {}",
            &mut files,
        );
        let mut epoch1 = Fixture::new(&online, 1, 4, vec![release.clone()], files);
        let primary = Host::start(epoch1.publication(&root, &online)).await;
        let mirror = Host::start(epoch1.publication(&root, &online)).await;
        let client = registry(&directory, &legacy, &root, &[&primary, &mirror]);
        client.refresh().await.unwrap();
        client
            .install_executable(ID, Version::new(1, 0, 0), vec![])
            .await
            .unwrap();
        assert!(client.executable_release_authorized(
            ID,
            "1.0.0",
            release["sha256"].as_str().unwrap()
        ));
        epoch1.catalog["revoked"] = json!([{"id": ID, "version": "1.0.0"}]);
        primary.publish(epoch1.publication(&root, &online));
        assert!(client.active_executable(ID).await.is_some());
        client.refresh().await.unwrap();
        assert!(
            client.active_executable(ID).await.is_some(),
            "a conflicting index must not replace the accepted revision"
        );
        epoch1.catalog["revision"] = json!(5);
        primary.publish(epoch1.publication(&root, &next));
        client.refresh().await.unwrap();
        assert!(
            client.active_executable(ID).await.is_some(),
            "the catalog must be signed by the active key"
        );
        primary.publish(epoch1.publication(&root, &online));
        assert_eq!(
            client
                .refresh()
                .await
                .unwrap()
                .desktop_catalog
                .unwrap()
                .revision,
            5
        );
        assert!(client.active_executable(ID).await.is_none());
        let mut epoch2 = Fixture::new(&next, 2, 1, vec![release], epoch1.files.clone());
        mirror.publish(epoch2.publication(&root, &next));
        assert!(
            client.refresh().await.unwrap().desktop_catalog.is_none(),
            "rotation may not remove revocations"
        );
        epoch2.catalog["revoked"] = epoch1.catalog["revoked"].clone();
        mirror.publish(epoch2.publication(&root, &next));
        assert_eq!(
            client
                .refresh()
                .await
                .unwrap()
                .desktop_catalog
                .unwrap()
                .revision,
            1
        );
        assert!(client.active_executable(ID).await.is_none());
    });
}

#[test]
fn desktop_v4_expiry_disables_cached_code_without_network_or_v3_fallback() {
    run(async {
        let root = SigningKey::new();
        let online = SigningKey::new();
        let legacy = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut files = Files::new();
        let release = desktop_version(
            "1.0.0",
            json!([]),
            "export function activate() {}",
            &mut files,
        );
        let mut epoch1 = Fixture::new(&online, 1, 1, vec![release.clone()], files);
        epoch1.catalog["expiresAt"] = json!(time_now() + 2);
        let old = with_desktop_catalog(
            &legacy,
            4,
            vec![release],
            vec![],
            epoch1.publication(&root, &online),
        );
        let mut primary = Host::start(old).await;
        let old_client = directory.client_for(Platform::Macos, &legacy, vec![primary.url.clone()]);
        assert_eq!(
            old_client
                .refresh()
                .await
                .unwrap()
                .desktop_catalog
                .unwrap()
                .revision,
            4
        );
        let client = registry(&directory, &legacy, &root, &[&primary]);
        assert_eq!(
            client
                .refresh()
                .await
                .unwrap()
                .desktop_catalog
                .unwrap()
                .revision,
            1
        );
        assert!(client.executable_catalog_lease().is_some());
        primary.stop().await;
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert!(client.refresh().await.unwrap().desktop_catalog.is_none());
        assert!(client.executable_catalog_lease().is_none());
        assert_eq!(
            old_client
                .snapshot()
                .await
                .desktop_catalog
                .unwrap()
                .revision,
            4
        );
        let mut mobile = directory.client(&legacy, vec![]);
        mobile.desktop_recovery_key = Some(root.public_key());
        assert!(mobile.snapshot().await.desktop_catalog.is_none());
    });
}

#[test]
fn desktop_v4_remembers_observed_expiry_across_restart() {
    run(async {
        let root = SigningKey::new();
        let online = SigningKey::new();
        let legacy = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut files = Files::new();
        let release = desktop_version(
            "1.0.0",
            json!([]),
            "export function activate() {}",
            &mut files,
        );
        let epoch = Fixture::new(&online, 1, 1, vec![release], files);
        let deadline = epoch.catalog["expiresAt"].as_u64().unwrap();
        let mut primary = Host::start(epoch.publication(&root, &online)).await;
        let client = registry(&directory, &legacy, &root, &[&primary]);
        client.refresh().await.unwrap();
        client
            .install_executable(ID, Version::new(1, 0, 0), vec![])
            .await
            .unwrap();
        assert!(client.active_executable(ID).await.is_some());
        primary.stop().await;

        client.desktop_clock.now(deadline);
        assert!(client.active_executable(ID).await.is_none());
        client.remember_desktop_expiry().await;
        let restarted = registry(&directory, &legacy, &root, &[&primary]);
        assert!(time_now() < deadline);
        assert!(restarted.active_executable(ID).await.is_none());
        assert_eq!(restarted.desktop_v4_issue(), Some("clockMismatch"));
    });
}

#[test]
fn desktop_v4_rotation_cancels_installation_between_prepare_and_commit() {
    run(async {
        let root = SigningKey::new();
        let legacy = SigningKey::new();
        let online = SigningKey::new();
        let next = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut files = Files::new();
        let first = desktop_version(
            "1.0.0",
            json!([]),
            "export function activate() {}",
            &mut files,
        );
        let update = desktop_version(
            "1.0.1",
            json!([]),
            "export function activate() {}",
            &mut files,
        );
        let epoch1 = Fixture::new(&online, 1, 1, vec![update.clone(), first.clone()], files);
        let primary = Host::start(epoch1.publication(&root, &online)).await;
        let client = registry(&directory, &legacy, &root, &[&primary]);
        client.refresh().await.unwrap();
        client
            .install_executable(ID, Version::new(1, 0, 0), vec![])
            .await
            .unwrap();
        let epoch2 = Fixture::new(&next, 2, 1, vec![update, first], epoch1.files.clone());
        let preparing = tokio::sync::Notify::new();
        let proceed = tokio::sync::Notify::new();
        let (installation, ()) = tokio::join!(
            client.install_executable_prepared(
                ID,
                Version::new(1, 0, 1),
                vec![],
                LegacyStorage::new(),
                |_, _, data| async {
                    preparing.notify_one();
                    proceed.notified().await;
                    Ok(data)
                },
                || Ok(())
            ),
            async {
                preparing.notified().await;
                primary.publish(epoch2.publication(&root, &next));
                assert_eq!(
                    client
                        .refresh()
                        .await
                        .unwrap()
                        .desktop_catalog
                        .unwrap()
                        .revision,
                    1
                );
                proceed.notify_one();
            }
        );
        assert!(matches!(installation, Err(PluginError::StaleContext)));
        assert_eq!(
            client.active_executable(ID).await.unwrap().manifest.version,
            Version::new(1, 0, 0)
        );
    });
}

#[test]
fn desktop_v4_restart_preserves_pointer_when_install_stops_before_atomic_rename() {
    run(async {
        let root = SigningKey::new();
        let legacy = SigningKey::new();
        let online = SigningKey::new();
        let interrupted = TemporaryRegistry::new();
        let completed = TemporaryRegistry::new();
        let mut files = Files::new();
        let initial_version = Version::new(1, 0, 0);
        let update_version = Version::new(1, 0, 1);
        let first = desktop_version(
            "1.0.0",
            json!([]),
            "export function activate() {}",
            &mut files,
        );
        let update = desktop_version(
            "1.0.1",
            json!([]),
            "export function activate() {}",
            &mut files,
        );
        let blob = format!(
            "desktop-packages/{}.bmplugin",
            update["sha256"].as_str().unwrap()
        );
        let publication = Fixture::new(&online, 1, 1, vec![update, first], files);
        let primary = Host::start(publication.publication(&root, &online)).await;
        for directory in [&interrupted, &completed] {
            let client = registry(directory, &legacy, &root, &[&primary]);
            client.refresh().await.unwrap();
            client
                .install_executable(ID, initial_version.clone(), vec![])
                .await
                .unwrap();
        }
        let client = registry(&completed, &legacy, &root, &[&primary]);
        client
            .install_executable(ID, update_version.clone(), vec![])
            .await
            .unwrap();

        // Recreate the on-disk state after staging both files and before replacing the pointer.
        let state = "desktop-installed-macos.json";
        let old_pointer = fs::read(interrupted.0.join(state)).unwrap();
        fs::copy(completed.0.join(&blob), interrupted.0.join(&blob)).unwrap();
        fs::copy(
            completed.0.join(state),
            interrupted.0.join(".plugin-write-interrupted"),
        )
        .unwrap();

        let restarted = registry(&interrupted, &legacy, &root, &[&primary]);
        assert_eq!(
            restarted
                .active_executable(ID)
                .await
                .unwrap()
                .manifest
                .version,
            initial_version
        );
        assert_eq!(fs::read(interrupted.0.join(state)).unwrap(), old_pointer);
        restarted
            .install_executable(ID, update_version.clone(), vec![])
            .await
            .unwrap();
        assert_eq!(
            restarted
                .active_executable(ID)
                .await
                .unwrap()
                .manifest
                .version,
            update_version
        );
        restarted.rollback_executable(ID).await.unwrap();
        assert_eq!(
            restarted
                .active_executable(ID)
                .await
                .unwrap()
                .manifest
                .version,
            initial_version
        );
    });
}

fn theme_release(id: &str, with_code: bool, files: &mut Files) -> Value {
    appearance_release(id, with_code, false, files)
}

fn appearance_release(id: &str, with_code: bool, icons: bool, files: &mut Files) -> Value {
    use std::io::Cursor;

    let mut release = json!({
        "format": "bmplugin/1", "version": "1.0.0", "hostApiVersion": 2,
        "minAppVersion": "0.4.7", "platforms": ["macos"], "permissions": []
    });
    let mut manifest = release.clone();
    manifest["id"] = json!(id);
    manifest["entry"] = if with_code {
        json!("code/main.js")
    } else {
        Value::Null
    };
    let (kind, path, document) = if icons {
        (
            "iconThemes",
            "icons/sample.json",
            json!({"format":"vector-v1","icons":{"play":["M0 0H4V4Z"]}}),
        )
    } else {
        (
            "themes",
            "themes/sample.json",
            json!({"dark":{"background":"#102030"}}),
        )
    };
    manifest["contributes"] = json!({kind: [{"id": "sample", "title": "Sample", "entry": path}]});
    let mut archive = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    archive.start_file("manifest.json", options).unwrap();
    archive
        .write_all(&serde_json::to_vec(&manifest).unwrap())
        .unwrap();
    archive.start_file(path, options).unwrap();
    archive
        .write_all(&serde_json::to_vec(&document).unwrap())
        .unwrap();
    if with_code {
        archive.start_file("code/main.js", options).unwrap();
        archive.write_all(b"export function activate() {}").unwrap();
    }
    let bytes = archive.finish().unwrap().into_inner();
    let digest = schema::sha256(&bytes);
    release["size"] = json!(bytes.len());
    release["sha256"] = json!(digest);
    release["changelog"] = json!([]);
    files.insert(
        format!("/plugin-registry/packages/{id}/1.0.0/{digest}.bmplugin"),
        bytes,
    );
    release
}

fn wallpaper_release(id: &str, version: &str, files: &mut Files) -> Value {
    let mut release = json!({
        "format": "bmplugin/1", "version": version, "hostApiVersion": 2,
        "minAppVersion": "0.6.6", "platforms": ["macos","windows","linux","android","ios","car","harmony"], "permissions": []
    });
    let mut manifest = release.clone();
    manifest["id"] = json!(id);
    manifest["entry"] = Value::Null;
    manifest["contributes"] = json!({"wallpapers": [
        {"id": "sample", "title": "Sample", "entry": "themes/sample.json"}
    ]});
    let document = json!({
        "backgrounds":{"app":"assets/lake.png"},
        "customization":{"background":"user","controls":["blur","opacity"]},
        "material":{"background":{"source":"app","blur":4},"dark":{"background":{"shade":[0.1,0.2,0.3]}}}
    });
    let mut archive = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let options =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    let png = STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=").unwrap();
    for (path, bytes) in [
        ("manifest.json", serde_json::to_vec(&manifest).unwrap()),
        ("themes/sample.json", serde_json::to_vec(&document).unwrap()),
        ("assets/lake.png", png),
    ] {
        archive.start_file(path, options).unwrap();
        archive.write_all(&bytes).unwrap();
    }
    let bytes = archive.finish().unwrap().into_inner();
    let digest = schema::sha256(&bytes);
    release["size"] = json!(bytes.len());
    release["sha256"] = json!(digest);
    release["changelog"] = json!([]);
    files.insert(
        format!("/plugin-registry/packages/{id}/{version}/{digest}.bmplugin"),
        bytes,
    );
    release
}

#[test]
fn signed_wallpapers_are_exclusive_only_with_other_wallpapers() {
    run(async {
        let root = SigningKey::new();
        let signer = SigningKey::new();
        let legacy = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut files = Files::new();
        let theme = "demo.skin";
        let first = "demo.wall";
        let second = "demo.wall2";
        let plugins = vec![
            plugin(
                theme,
                "theme",
                vec![theme_release(theme, false, &mut files)],
            ),
            plugin(
                first,
                "tool",
                vec![
                    wallpaper_release(first, "1.1.0", &mut files),
                    wallpaper_release(first, "1.0.0", &mut files),
                ],
            ),
            plugin(
                second,
                "tool",
                vec![wallpaper_release(second, "1.0.0", &mut files)],
            ),
        ];
        let mut fixture = Fixture::new(&signer, 1, 1, vec![], files);
        fixture.catalog["plugins"] = json!(plugins);
        let host = Host::start(fixture.publication(&root, &signer)).await;
        let open = || {
            let mut client = registry(&directory, &legacy, &root, &[&host]);
            client.version = Version::new(0, 6, 6);
            client
        };
        let client = open();
        client.refresh().await.unwrap();
        async fn active(client: &PluginRegistry) -> Vec<String> {
            client
                .active_executables()
                .await
                .into_iter()
                .map(|p| p.manifest.id)
                .collect()
        }
        for id in [theme, first] {
            client
                .install_executable(id, Version::new(1, 0, 0), vec![])
                .await
                .unwrap();
        }
        assert_eq!(active(&client).await, [theme, first]);
        client
            .install_executable(second, Version::new(1, 0, 0), vec![])
            .await
            .unwrap();
        assert_eq!(active(&client).await, [theme, second]);
        client.set_enabled(first, true).await.unwrap();
        client
            .install_executable(first, Version::new(1, 1, 0), vec![])
            .await
            .unwrap();
        assert_eq!(active(&client).await, [theme, first]);
        let restarted = open();
        restarted.rollback_executable(first).await.unwrap();
        assert_eq!(active(&restarted).await, [theme, first]);
        restarted.reset_plugin_theme().await.unwrap();
        assert_eq!(active(&restarted).await, [first]);
        restarted.set_enabled(theme, true).await.unwrap();
        assert_eq!(active(&restarted).await, [theme, first]);
        restarted.uninstall(first).await.unwrap();
        assert_eq!(active(&restarted).await, [theme]);

        for platform in [
            Platform::Windows,
            Platform::Linux,
            Platform::Ios,
            Platform::Android,
            Platform::Car,
            Platform::Harmony,
        ] {
            let directory = TemporaryRegistry::new();
            let mut client = directory.client_for(platform, &legacy, vec![host.url.clone()]);
            client.desktop_recovery_key = Some(root.public_key());
            client.version = Version::new(0, 6, 5);
            client.refresh().await.unwrap();
            let version = Version::new(1, 1, 0);
            assert!(matches!(
                client
                    .install_executable(first, version.clone(), vec![])
                    .await,
                Err(PluginError::Incompatible)
            ));
            client.version = Version::new(0, 6, 6);
            client
                .install_executable(first, version, vec![])
                .await
                .unwrap();
            assert_eq!(active(&client).await, [first]);
        }
    });
}

fn sign_preview(signer: &SigningKey, data: &Value) -> Vec<u8> {
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    serde_json::to_writer(&mut encoder, data).unwrap();
    let bytes = encoder.finish().unwrap();
    serde_json::to_vec(&json!({
        "payload": STANDARD.encode(&bytes),
        "signature": STANDARD.encode(signer.0.sign(&bytes).as_ref())
    }))
    .unwrap()
}

#[test]
fn style_preview_requires_a_signed_projection_and_never_downloads_a_package() {
    run(async {
        let root = SigningKey::new();
        let signer = SigningKey::new();
        let legacy = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let id = "demo.preview";
        let mut files = Files::new();
        let release = appearance_release(id, true, true, &mut files);
        let digest = release["sha256"].as_str().unwrap();
        let path = format!(
            "/plugin-registry/previews/v1/{}/{digest}.json",
            schema::sha256(&signer.public_key())
        );
        let asset = b"sample";
        let hash = schema::sha256(asset);
        let asset_path = format!("/plugin-registry/previews/v1/assets/{hash}.bin");
        let data = json!({
            "format":"bm-style-preview/1", "sha256": digest,
            "manifest":{"id": id, "format":"bmplugin/1","hostApiVersion":2, "version":"1.0.0",
                "minAppVersion":"0.4.7","platforms":["macos"],"entry":null,"permissions":[],
                "contributes":{
                    "iconThemes":[{"id":"sample","title":"Sample","entry":"icons/sample.json"}],
                    "themes":[{"id":"skin","title":"Skin","entry":"themes/skin.json"}]
                }
            },
            "documents":{
                "icons/sample.json":{"format":"vector-v1","icons":{"play":["M0 0H4V4Z"]}},
                "themes/skin.json":{"backgrounds":{"app":"assets/test.png"}}
            },
            "assets":{"assets/test.png": hash}
        });
        let mut fixture = Fixture::new(&signer, 1, 1, vec![], files);
        fixture.catalog["plugins"] = json!([plugin(id, "theme", vec![release])]);
        let host = Host::start(fixture.publication(&root, &signer)).await;
        let client = registry(&directory, &legacy, &root, &[&host]);
        let version = Version::new(1, 0, 0);
        let preview = || client.style_preview_package(id, &version, None);
        assert!(preview().await.is_err());
        client.refresh().await.unwrap();
        assert!(
            client
                .style_preview_package(id, &Version::new(1, 0, 1), None)
                .await
                .is_err()
        );
        assert!(preview().await.is_err()); // A package is available, but no preview yet.
        let mut mismatch = data.clone();
        mismatch["sha256"] = json!("f".repeat(64));
        let mut code = data.clone();
        code["manifest"]["entry"] = json!("code/main.js");
        let mut oversized = data.clone();
        oversized["padding"] = json!("x".repeat(2 * 1024 * 1024));
        for bad in [
            sign_preview(&legacy, &data),
            sign_preview(&signer, &mismatch),
            sign_preview(&signer, &code),
            sign_preview(&signer, &oversized),
        ] {
            fixture.files.insert(path.clone(), bad);
            host.publish(fixture.publication(&root, &signer));
            assert!(preview().await.is_err());
        }
        fixture
            .files
            .insert(path.clone(), sign_preview(&signer, &data));
        fixture.files.insert(asset_path.clone(), b"wrong".to_vec());
        host.publish(fixture.publication(&root, &signer));
        let projected = preview().await.unwrap();
        assert!(projected.icon_theme("sample").is_some());
        assert!(projected.manifest.entry.is_none() && projected.grants.is_empty());
        assert!(projected.asset("assets/test.png").is_none());
        assert!(!host.requests().contains(&asset_path));
        let request_count = host.requests().len();
        assert!(preview().await.is_ok());
        assert_eq!(host.requests().len(), request_count);
        let skin = || client.style_preview_package(id, &version, Some("skin"));
        assert!(skin().await.is_err());
        fixture.files.insert(asset_path.clone(), asset.to_vec());
        host.publish(fixture.publication(&root, &signer));
        assert_eq!(
            skin().await.unwrap().asset("assets/test.png"),
            Some(asset.as_slice())
        );
        assert!(
            !host
                .requests()
                .iter()
                .any(|name| name.ends_with(".bmplugin"))
        );
        assert!(client.active_executables().await.is_empty());
        assert_eq!(
            serde_json::to_value(client.snapshot().await).unwrap()["desktopInstalled"],
            json!([])
        );
        client
            .install_executable(id, version.clone(), vec![])
            .await
            .unwrap();
        host.publish(Files::new());
        let local = preview().await.unwrap();
        assert_eq!(projected.digest, local.digest);
        assert!(local.manifest.entry.is_some()); // from the installed blob, never activated
        fixture.catalog["revision"] = json!(2);
        fixture.catalog["revoked"] = json!([{"id":id,"version":"1.0.0"}]);
        host.publish(fixture.publication(&root, &signer));
        client.refresh().await.unwrap();
        assert!(matches!(preview().await, Err(PluginError::Revoked)));
    });
}

#[test]
fn signed_theme_install_enable_and_reset_preserve_other_plugins_and_restart_state() {
    run(async {
        let root = SigningKey::new();
        let signer = SigningKey::new();
        let legacy = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut files = Files::new();
        let first = "demo.first";
        let second = "demo.second";
        let hybrid = "demo.hybrid";
        let plugins: Vec<_> = [(first, false), (second, false), (hybrid, true)]
            .into_iter()
            .map(|(id, with_code)| {
                plugin(id, "theme", vec![theme_release(id, with_code, &mut files)])
            })
            .collect();
        let mut fixture = Fixture::new(&signer, 1, 1, vec![], files);
        fixture.catalog["plugins"] = json!(plugins);
        let host = Host::start(fixture.publication(&root, &signer)).await;
        let client = registry(&directory, &legacy, &root, &[&host]);
        client.refresh().await.unwrap();
        for id in [hybrid, first, second] {
            client
                .install_executable(id, Version::new(1, 0, 0), vec![])
                .await
                .unwrap();
        }
        async fn active(client: &PluginRegistry) -> Vec<String> {
            client
                .active_executables()
                .await
                .into_iter()
                .map(|p| p.manifest.id)
                .collect()
        }
        assert_eq!(active(&client).await, [hybrid, second]);
        let installed = serde_json::to_value(client.snapshot().await).unwrap();
        assert!(
            installed["desktopInstalled"]
                .as_array()
                .unwrap()
                .iter()
                .any(|row| {
                    row["id"] == first
                        && row["enabled"] == false
                        && row["manifest"]["contributes"]["themes"][0]["title"] == "Sample"
                })
        );
        client.set_enabled(first, true).await.unwrap();
        assert_eq!(active(&client).await, [first, hybrid]);
        let restarted = registry(&directory, &legacy, &root, &[&host]);
        assert_eq!(active(&restarted).await, [first, hybrid]);
        restarted.set_enabled(first, false).await.unwrap();
        assert_eq!(active(&restarted).await, [hybrid]);
        restarted.set_enabled(second, true).await.unwrap();
        restarted.reset_plugin_theme().await.unwrap();
        assert_eq!(active(&restarted).await, [hybrid]);
        let installed = serde_json::to_value(restarted.snapshot().await).unwrap();
        assert_eq!(installed["desktopInstalled"].as_array().unwrap().len(), 3);
    });
}

#[test]
fn icon_themes_switch_independently_and_persist_until_disabled_or_uninstalled() {
    use crate::infrastructure::plugins::IconThemeSelection;
    run(async {
        let root = SigningKey::new();
        let signer = SigningKey::new();
        let legacy = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut files = Files::new();
        let first = "demo.icons-first";
        let second = "demo.icons-second";
        let light = "demo.light";
        let dark = "demo.dark";
        let runnable = "demo.runnable";
        let plugins: Vec<_> = [
            (first, false, true),
            (second, false, true),
            (light, false, false),
            (dark, false, false),
            (runnable, true, true),
        ]
        .into_iter()
        .map(|(id, code, icons)| {
            plugin(
                id,
                "theme",
                vec![appearance_release(id, code, icons, &mut files)],
            )
        })
        .collect();
        let mut fixture = Fixture::new(&signer, 1, 1, vec![], files);
        fixture.catalog["plugins"] = json!(plugins);
        let host = Host::start(fixture.publication(&root, &signer)).await;
        let client = registry(&directory, &legacy, &root, &[&host]);
        client.refresh().await.unwrap();
        let version = Version::new(1, 0, 0);
        for id in [light, runnable, first, second] {
            client
                .install_executable(id, version.clone(), vec![])
                .await
                .unwrap();
        }
        assert!(client.active_executable(first).await.is_none());
        assert!(
            client
                .active_executable(second)
                .await
                .unwrap()
                .icon_theme("sample")
                .is_some()
        );
        assert!(client.active_executable(light).await.is_some());
        assert!(client.active_executable(runnable).await.is_some());
        assert!(
            client
                .preview_icon_theme(first, &version, "sample")
                .await
                .is_some()
        );
        assert!(
            client
                .preview_icon_theme(first, &Version::new(2, 0, 0), "sample")
                .await
                .is_none()
        );

        client
            .install_executable(dark, version, vec![])
            .await
            .unwrap();
        assert!(client.active_executable(light).await.is_none());
        assert!(client.active_executable(second).await.is_some());
        let selection = |plugin: &str, id: &str| {
            Some(IconThemeSelection {
                plugin: plugin.to_owned(),
                id: id.to_owned(),
            })
        };
        assert!(
            client
                .select_icon_theme(selection(first, "missing"))
                .await
                .is_err()
        );
        assert!(client.active_executable(first).await.is_none());
        client
            .select_icon_theme(selection(first, "sample"))
            .await
            .unwrap();
        assert!(client.active_executable(second).await.is_none());
        assert!(client.active_executable(dark).await.is_some());
        let restarted = registry(&directory, &legacy, &root, &[&host]);
        assert_eq!(
            serde_json::to_value(restarted.snapshot().await).unwrap()["selectedIconTheme"],
            json!({"plugin":first,"id":"sample"})
        );
        assert!(restarted.active_executable(runnable).await.is_some());
        assert_eq!(
            restarted.current_icon_theme().await.unwrap()["format"],
            "vector-v1"
        );
        restarted.set_enabled(first, false).await.unwrap();
        assert!(
            serde_json::to_value(restarted.snapshot().await).unwrap()["selectedIconTheme"]
                .is_null()
        );
        restarted.set_enabled(second, true).await.unwrap();
        restarted.uninstall(second).await.unwrap();
        assert!(
            serde_json::to_value(restarted.snapshot().await).unwrap()["selectedIconTheme"]
                .is_null()
        );
        restarted
            .select_icon_theme(selection(runnable, "sample"))
            .await
            .unwrap();
        restarted.select_icon_theme(None).await.unwrap();
        assert!(restarted.active_executable(dark).await.is_some());
        assert!(restarted.active_executable(runnable).await.is_some());
    });
}

#[test]
fn website_display_index_falls_back_without_granting_catalog_authority() {
    run(async {
        let root = SigningKey::new();
        let legacy = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let display = "/plugin-registry/index-v4.json";
        let mut advertised = Files::new();
        let release = theme_release(ID, false, &mut advertised);
        let unsigned = json!({"schemaVersion":4, "authors":[], "plugins":[plugin(ID, "theme", vec![release])]});
        advertised.insert(display.into(), serde_json::to_vec(&unsigned).unwrap());
        let mirror = Host::start(advertised).await;
        let primary = Host::start(Files::from([(display.into(), b"broken".to_vec())])).await;
        let client = registry(&directory, &legacy, &root, &[&primary, &mirror]);
        assert_eq!(client.market_display_index().await, Some(unsigned));
        assert!(client.refresh().await.unwrap().desktop_catalog.is_none());
        assert!(
            client
                .install_executable(ID, Version::new(1, 0, 0), vec![])
                .await
                .is_err()
        );
        assert!(client.active_executables().await.is_empty());
        assert!(
            mirror
                .requests()
                .iter()
                .all(|path| !path.contains("/packages/"))
        );
    });
}
