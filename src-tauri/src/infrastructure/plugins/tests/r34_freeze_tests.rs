use super::*;
use crate::plugin_runtime::prepare_candidate;
use semver::Version;
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::BTreeMap,
    fs,
    future::Future,
    io::{Cursor, Read, Write},
    path::{Path, PathBuf},
};

fn run_value<T>(test: impl Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(test)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DrillInputFile {
    packages: Vec<DrillInputPackage>,
    upgrade_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DrillInputPackage {
    file: PathBuf,
    #[serde(default)]
    grants: Vec<Grant>,
    #[serde(default = "default_install")]
    install: bool,
}

fn default_install() -> bool {
    true
}

struct DrillPackage {
    bytes: Vec<u8>,
    manifest: Value,
    id: String,
    version: Version,
    grants: Vec<Grant>,
    install: bool,
}

struct DrillInput {
    packages: Vec<DrillPackage>,
    upgrade_id: String,
}

fn archive_entries(bytes: &[u8]) -> Vec<(String, Vec<u8>)> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).expect("valid zip archive");
    let mut entries = Vec::with_capacity(archive.len());
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).unwrap();
        let name = String::from_utf8(entry.name_raw().to_vec()).unwrap();
        let mut data = Vec::new();
        entry.read_to_end(&mut data).unwrap();
        entries.push((name, data));
    }
    entries
}

fn manifest_from_archive(bytes: &[u8]) -> Value {
    let entries = archive_entries(bytes);
    let (_, manifest) = entries
        .iter()
        .find(|(name, _)| name == "manifest.json")
        .expect("plugin archive contains manifest.json");
    serde_json::from_slice(manifest).expect("plugin archive manifest is JSON")
}

fn rebuild_archive(entries: &[(String, Vec<u8>)]) -> Vec<u8> {
    let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    for (name, data) in entries {
        writer.start_file(name, options).unwrap();
        writer.write_all(data).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

fn version_bumped(bytes: &[u8], version: &str) -> Vec<u8> {
    let mut entries = archive_entries(bytes);
    let mut changed = false;
    for (name, data) in &mut entries {
        if name != "manifest.json" {
            continue;
        }
        let mut manifest: Value = serde_json::from_slice(data).unwrap();
        manifest["version"] = json!(version);
        *data = serde_json::to_vec(&manifest).unwrap();
        changed = true;
    }
    assert!(changed, "manifest.json must exist");
    rebuild_archive(&entries)
}

fn drill_package(bytes: Vec<u8>, grants: Vec<Grant>, install: bool) -> DrillPackage {
    let manifest = manifest_from_archive(&bytes);
    let id = manifest["id"].as_str().expect("manifest id").to_owned();
    let version = Version::parse(manifest["version"].as_str().expect("manifest version"))
        .expect("semver manifest version");
    DrillPackage {
        bytes,
        manifest,
        id,
        version,
        grants,
        install,
    }
}

fn load_drill_input(path: &Path) -> DrillInput {
    let input: DrillInputFile = serde_json::from_slice(
        &fs::read(path).unwrap_or_else(|error| panic!("read {}: {error}", path.display())),
    )
    .expect("valid R34 host drill input");
    let packages = input
        .packages
        .into_iter()
        .map(|package| {
            let bytes = fs::read(&package.file)
                .unwrap_or_else(|error| panic!("read {}: {error}", package.file.display()));
            drill_package(bytes, package.grants, package.install)
        })
        .collect();
    DrillInput {
        packages,
        upgrade_id: input.upgrade_id,
    }
}

fn fixture_drill_packages() -> (String, Vec<DrillPackage>) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins/visual-r34/packages");
    let read = |name: &str| fs::read(root.join(name)).expect("R34 sample package exists");
    let player_control = vec![Grant {
        name: "player.control".into(),
        scope: None,
    }];
    let clear_dream_v1 = read("clear.dream-1.0.0.bmplugin");
    let clear_dream_v2 = version_bumped(&clear_dream_v1, "1.0.1");
    let packages = vec![
        drill_package(read("luna.type-1.0.0.bmplugin"), vec![], true),
        drill_package(read("river.motion-1.0.0.bmplugin"), vec![], true),
        drill_package(
            read("studio.split-1.0.0.bmplugin"),
            player_control.clone(),
            true,
        ),
        drill_package(clear_dream_v1, player_control.clone(), true),
        drill_package(read("aurora.light-1.0.0.bmplugin"), vec![], true),
        drill_package(clear_dream_v2, player_control, false),
    ];
    ("clear.dream".into(), packages)
}

fn release_json(manifest: &Value, bytes: &[u8]) -> Value {
    let mut fields = serde_json::Map::new();
    for key in [
        "format",
        "hostApiVersion",
        "version",
        "minAppVersion",
        "platforms",
        "minWebView",
        "permissions",
        "dependencies",
    ] {
        if let Some(value) = manifest.get(key) {
            fields.insert(key.to_owned(), value.clone());
        }
    }
    fields.insert("changelog".into(), json!([]));
    fields.insert("sha256".into(), json!(schema::sha256(bytes)));
    fields.insert("size".into(), json!(bytes.len()));
    let release = Value::Object(fields);
    let parsed: super::super::executable_package::DesktopRelease =
        serde_json::from_value(release.clone()).expect("valid release metadata");
    assert!(parsed.valid(), "release metadata must be valid");
    release
}

fn extension_view(plugin: &ExecutablePlugin) -> Value {
    json!({
        "digest": plugin.digest,
        "manifest": serde_json::to_value(&plugin.manifest).expect("serializable manifest"),
        "grants": plugin.grants,
    })
}

fn visual_documents(plugins: &[ExecutablePlugin]) -> BTreeMap<String, Value> {
    let mut documents = BTreeMap::new();
    for plugin in plugins {
        for category in ["effects", "layouts", "widgets", "presets"] {
            let Some(entries) = plugin
                .manifest
                .contributes
                .get(category)
                .and_then(Value::as_array)
            else {
                continue;
            };
            for entry in entries {
                let Some(id) = entry.get("id").and_then(Value::as_str) else {
                    continue;
                };
                let Some(document) = plugin.visual_document(category, id) else {
                    continue;
                };
                let reference = format!("{}/{category}/{id}", plugin.manifest.id);
                documents.insert(
                    reference,
                    json!({"digest": plugin.digest, "document": document}),
                );
            }
        }
    }
    documents
}

async fn installed_records(registry: &PluginRegistry) -> BTreeMap<String, Value> {
    let snapshot = serde_json::to_value(registry.snapshot().await).expect("serializable snapshot");
    let mut records = BTreeMap::new();
    for row in snapshot["desktopInstalled"]
        .as_array()
        .cloned()
        .unwrap_or_default()
    {
        let id = row["id"].as_str().expect("installed plugin id").to_owned();
        let active = registry.active_executable(&id).await;
        records.insert(
            id.clone(),
            json!({
                "id": id,
                "version": row["version"],
                "enabled": row["enabled"],
                "trusted": row["trusted"],
                "grants": row["grants"],
                "activeDigest": active.as_ref().map(|plugin| plugin.digest.clone()),
                "activeGrants": active.as_ref().map(|plugin| plugin.grants.clone()),
                "previousVersion": row.get("previousVersion").cloned().unwrap_or(Value::Null),
            }),
        );
    }
    records
}

fn registry_at(root: &Path, signing: &SigningKey, host: &Host) -> PluginRegistry {
    fs::create_dir_all(root).unwrap();
    let mut registry = PluginRegistry::with_sources(
        root.to_owned(),
        Version::new(0, 6, 2),
        Platform::Macos,
        Some(signing.public_key()),
        vec![host.url.clone()],
    );
    registry.desktop_key = Some(signing.public_key());
    registry
}

async fn install_package(
    registry: &PluginRegistry,
    package: &DrillPackage,
    account: &str,
) -> Result<Snapshot, PluginError> {
    let id = package.id.clone();
    let version = package.version.clone();
    registry
        .install_executable_prepared(
            &id,
            version,
            package.grants.clone(),
            Default::default(),
            |candidate, previous, storage| {
                let account = account.to_owned();
                async move { prepare_candidate(candidate, previous, storage, Some(account)).await }
            },
            || Ok(()),
        )
        .await
}

async fn host_upgrade_drill(input: DrillInput, root: PathBuf, source: &str) -> Value {
    let mut release_groups: BTreeMap<String, Vec<(Version, Value)>> = BTreeMap::new();
    let mut files = Files::new();
    for package in &input.packages {
        let release = release_json(&package.manifest, &package.bytes);
        let sha = release["sha256"]
            .as_str()
            .expect("release sha256")
            .to_owned();
        let path = format!(
            "/plugin-registry/packages/{}/{}/{}.bmplugin",
            package.id, package.version, sha
        );
        assert!(
            files.insert(path, package.bytes.clone()).is_none(),
            "duplicate package path for {} {}",
            package.id,
            package.version
        );
        release_groups
            .entry(package.id.clone())
            .or_default()
            .push((package.version.clone(), release));
    }
    let authors: Vec<Value> = release_groups
        .keys()
        .filter_map(|id| id.split_once('.').map(|(author, _)| author.to_owned()))
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .map(|author| {
            json!({
                "id": author,
                "name": author,
                "description": "R34 freeze drill author",
            })
        })
        .collect();
    let plugins = release_groups
        .into_iter()
        .map(|(id, mut releases)| {
            releases.sort_by(|left, right| right.0.cmp(&left.0));
            plugin(
                &id,
                "tool",
                releases.into_iter().map(|(_, release)| release).collect(),
            )
        })
        .collect();
    let signing = SigningKey::new();
    let mut body = catalog(1, expires_later(), plugins, vec![]);
    body["schemaVersion"] = json!(3);
    body["signingEpoch"] = json!(0);
    body["authors"] = json!(authors);
    files.insert(
        "/plugin-registry/catalog-v3.json".into(),
        signing.envelope(&body),
    );
    let mut host = Host::start(files).await;
    let account = "r34-freeze-account";
    let registry = registry_at(&root, &signing, &host);
    let initial = registry.refresh().await.unwrap();
    assert!(
        initial.desktop_catalog.is_some(),
        "signed desktop catalog must be accepted"
    );

    for package in input.packages.iter().filter(|package| package.install) {
        install_package(&registry, package, account)
            .await
            .unwrap_or_else(|error| {
                panic!(
                    "install {} {} failed: {error:?}",
                    package.id, package.version
                )
            });
        registry
            .set_enabled(&package.id, true)
            .await
            .unwrap_or_else(|error| panic!("enable {} failed: {error:?}", package.id));
    }
    let upgrade_v1 = input
        .packages
        .iter()
        .find(|package| package.install && package.id == input.upgrade_id)
        .expect("upgrade v1 package");
    let upgrade_v2 = input
        .packages
        .iter()
        .find(|package| !package.install && package.id == input.upgrade_id)
        .expect("upgrade v2 package");
    assert!(
        upgrade_v2.version > upgrade_v1.version,
        "upgrade package must be newer than active version"
    );
    let baseline = installed_records(&registry).await;
    assert_eq!(
        baseline.len(),
        input
            .packages
            .iter()
            .filter(|package| package.install)
            .count(),
        "all drill packages must be installed"
    );
    let v1_record = baseline.get(&input.upgrade_id).expect("upgrade v1 record");
    let v1_digest = schema::sha256(&upgrade_v1.bytes);
    let v1_grants = v1_record["activeGrants"].clone();
    assert_eq!(v1_record["activeDigest"], json!(v1_digest));
    assert_eq!(v1_record["enabled"], json!(true));
    assert_eq!(
        v1_grants,
        serde_json::to_value(&upgrade_v1.grants).unwrap(),
        "v1 grants must be stored"
    );

    let v2_digest = schema::sha256(&upgrade_v2.bytes);
    let blocker = root
        .join("desktop-packages")
        .join(format!("{v2_digest}.bmplugin"));
    fs::create_dir_all(blocker.parent().unwrap()).unwrap();
    fs::create_dir_all(&blocker).unwrap();
    let request_start = host.requests().len();
    let failed = install_package(&registry, upgrade_v2, account).await;
    let failure = match failed {
        Err(error) => error,
        Ok(_) => panic!("blocked package write unexpectedly succeeded"),
    };
    assert!(
        matches!(failure, PluginError::Storage),
        "upgrade write failure must be Storage, got {failure:?}"
    );
    let candidate_path = format!(
        "/plugin-registry/packages/{}/{}/{}.bmplugin",
        upgrade_v2.id, upgrade_v2.version, v2_digest
    );
    assert!(
        host.requests()[request_start..]
            .iter()
            .any(|path| path == &candidate_path),
        "new version must enter the host download and verification stage before write failure"
    );
    let after_failure = installed_records(&registry).await;
    assert_eq!(
        after_failure, baseline,
        "failed upgrade write must leave the active state untouched"
    );

    drop(registry);
    let reopened = registry_at(&root, &signing, &host);
    let reopened_snapshot = reopened.refresh().await.unwrap();
    assert!(
        reopened_snapshot.desktop_catalog.is_some(),
        "reopened host must reload the signed catalog"
    );
    let reopen_records = installed_records(&reopened).await;
    assert_eq!(
        reopen_records, baseline,
        "reopening the library must retain v1 digests, enabled state and grants"
    );
    let reopened_active = reopened
        .active_executable(&input.upgrade_id)
        .await
        .expect("v1 remains active after reopen");
    assert_eq!(reopened_active.digest, v1_digest);
    assert_eq!(reopened_active.manifest.version, upgrade_v1.version);
    assert_eq!(
        serde_json::to_value(&reopened_active.grants).unwrap(),
        v1_grants,
        "reopened active grants must match v1"
    );
    let active_plugins = reopened.active_executables().await;
    assert_eq!(active_plugins.len(), baseline.len());
    let extensions: Vec<Value> = active_plugins.iter().map(extension_view).collect();
    let documents = visual_documents(&active_plugins);
    assert!(
        documents.contains_key("clear.dream/presets/player")
            && documents.contains_key("studio.split/widgets/dial")
            && documents.contains_key("aurora.light/effects/arc-word"),
        "reopened host must expose visual documents for the combination check"
    );
    let other_unchanged = baseline
        .iter()
        .filter(|(id, _)| id.as_str() != input.upgrade_id)
        .all(|(id, record)| reopen_records.get(id) == Some(record));
    assert!(other_unchanged, "other plugins must remain unchanged");

    fs::remove_dir_all(&blocker).unwrap();
    install_package(&reopened, upgrade_v2, account)
        .await
        .unwrap_or_else(|error| panic!("successful control upgrade failed: {error:?}"));
    let switched = reopened
        .active_executable(&input.upgrade_id)
        .await
        .expect("v2 active after successful upgrade");
    assert_eq!(switched.digest, v2_digest);
    assert_eq!(switched.manifest.version, upgrade_v2.version);
    let after_success = installed_records(&reopened).await;
    let success_other_unchanged = baseline
        .iter()
        .filter(|(id, _)| id.as_str() != input.upgrade_id)
        .all(|(id, record)| after_success.get(id) == Some(record));
    assert!(
        success_other_unchanged,
        "other plugins must remain unchanged after the successful upgrade"
    );
    let success_record = after_success
        .get(&input.upgrade_id)
        .expect("upgraded plugin record");
    assert_eq!(success_record["activeDigest"], json!(v2_digest));
    assert_eq!(
        success_record["version"],
        json!(upgrade_v2.version.to_string())
    );
    assert_eq!(success_record["enabled"], json!(true));
    assert_eq!(success_record["grants"], v1_record["grants"]);
    assert_eq!(
        success_record["previousVersion"],
        json!(upgrade_v1.version.to_string())
    );

    host.stop().await;
    json!({
        "schema": 1,
        "task": "R34/freeze34-host-upgrade",
        "source": source,
        "isolatedDirectory": true,
        "packageId": input.upgrade_id,
        "before": v1_record,
        "installed": baseline,
        "failure": {
            "version": upgrade_v2.version.to_string(),
            "digest": v2_digest,
            "error": "Storage",
            "point": "package_blob_write",
            "candidateDownloaded": true,
            "stateUnchanged": true,
        },
        "reopen": {
            "registryReopened": true,
            "active": reopen_records.get(&input.upgrade_id),
            "installed": reopen_records,
            "otherPluginsUnchanged": other_unchanged,
            "extensions": extensions,
            "visualDocuments": documents,
        },
        "success": {
            "version": upgrade_v2.version.to_string(),
            "digest": v2_digest,
            "error": null,
            "activeSwitched": true,
            "previousVersion": upgrade_v1.version.to_string(),
            "record": success_record,
            "otherPluginsUnchanged": success_other_unchanged,
        },
    })
}

// The caller owns the parent, including any existing files. Only the
// uniquely created child is disposable, even when the drill panics.
fn drill_directory(parent: &Path) -> tempfile::TempDir {
    fs::create_dir_all(parent).unwrap();
    tempfile::Builder::new()
        .prefix("bilimusic-r34-host-")
        .tempdir_in(parent)
        .unwrap()
}

#[test]
fn r34_drill_cleanup_preserves_existing_parent_and_siblings() {
    let parent = tempfile::tempdir().unwrap();
    let sentinel = parent.path().join("existing");
    fs::write(&sentinel, b"keep").unwrap();
    let first = drill_directory(parent.path());
    let second = drill_directory(parent.path());
    let path = first.path().to_owned();
    assert_eq!(path.parent(), Some(parent.path()));
    fs::write(path.join("temporary"), b"discard").unwrap();
    drop(first);
    assert!(!path.exists());
    assert!(second.path().is_dir());
    assert_eq!(fs::read(sentinel).unwrap(), b"keep");
}

#[test]
fn r34_freeze_host_upgrade_drill() {
    let configured = std::env::var_os("BILIMUSIC_R34_HOST_DRILL_INPUT");
    let output = std::env::var_os("BILIMUSIC_R34_HOST_DRILL_OUTPUT").map(PathBuf::from);
    let parent = configured
        .as_ref()
        .and_then(|_| std::env::var_os("BILIMUSIC_R34_HOST_ROOT"))
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let directory = drill_directory(&parent);
    let (source, input) = if let Some(input_path) = configured {
        ("cli", load_drill_input(&PathBuf::from(input_path)))
    } else {
        let (upgrade_id, packages) = fixture_drill_packages();
        (
            "fixture",
            DrillInput {
                packages,
                upgrade_id,
            },
        )
    };
    let result = run_value(host_upgrade_drill(
        input,
        directory.path().to_owned(),
        source,
    ));
    if let Some(output) = output {
        if let Some(parent) = output.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        let mut bytes = serde_json::to_vec_pretty(&result).unwrap();
        bytes.push(b'\n');
        fs::write(output, bytes).unwrap();
    } else {
        assert_eq!(result["failure"]["error"], json!("Storage"));
        assert_eq!(result["success"]["activeSwitched"], json!(true));
    }
    directory.close().unwrap();
}
