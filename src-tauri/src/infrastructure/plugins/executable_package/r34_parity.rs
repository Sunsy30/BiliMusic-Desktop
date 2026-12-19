use super::{DesktopRelease, Platform, schema, verify_executable};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    io::{Cursor, Read, Write},
    path::{Path, PathBuf},
};

const PACKAGES: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../plugins/visual-r34/packages"
);
const VISUAL_CATEGORIES: [&str; 4] = ["layouts", "widgets", "effects", "presets"];

type Files = BTreeMap<String, Vec<u8>>;

fn archive_paths(directory: &Path, paths: &mut Vec<PathBuf>) {
    let entries = fs::read_dir(directory)
        .unwrap_or_else(|error| panic!("read {}: {error}", directory.display()));
    for entry in entries {
        let path = entry.unwrap().path();
        if path.is_dir() {
            archive_paths(&path, paths);
        } else if path.extension().and_then(|value| value.to_str()) == Some("bmplugin") {
            paths.push(path);
        }
    }
}

fn packages() -> Vec<(PathBuf, Vec<u8>)> {
    let mut paths = Vec::new();
    archive_paths(Path::new(PACKAGES), &mut paths);
    paths.sort();
    assert!(
        !paths.is_empty(),
        "expected at least one R34 .bmplugin archive in {PACKAGES}"
    );
    paths
        .into_iter()
        .map(|path| {
            let bytes = fs::read(&path).unwrap();
            (path, bytes)
        })
        .collect()
}

fn read_files(bytes: &[u8]) -> (Value, Files) {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).expect("valid R34 zip archive");
    let mut files = BTreeMap::new();
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).unwrap();
        let name = String::from_utf8(entry.name_raw().to_vec()).unwrap();
        let mut data = Vec::new();
        entry.read_to_end(&mut data).unwrap();
        files.insert(name, data);
    }
    let manifest: Value = serde_json::from_slice(
        files
            .get("manifest.json")
            .expect("R34 archive contains manifest.json"),
    )
    .expect("R34 manifest is JSON");
    (manifest, files)
}

fn write_archive(entries: impl IntoIterator<Item = (String, Vec<u8>)>) -> Vec<u8> {
    let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    for (name, data) in entries {
        writer.start_file(name, options).unwrap();
        writer.write_all(&data).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

fn rebuild(files: &Files) -> Vec<u8> {
    write_archive(
        files
            .iter()
            .map(|(name, data)| (name.clone(), data.clone())),
    )
}

fn release_from(manifest: &Value, bytes: &[u8]) -> DesktopRelease {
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
    let release: DesktopRelease =
        serde_json::from_value(Value::Object(fields)).expect("valid release metadata");
    assert!(release.valid(), "release metadata must be valid");
    release
}

fn assert_rejected(bytes: &[u8], manifest: &Value, id: &str, context: &str) {
    let release = release_from(manifest, bytes);
    assert!(
        verify_executable(bytes, id, &release).is_none(),
        "{context} must be rejected by the Rust installer verifier"
    );
}

#[test]
fn r34_visual_packages_verify_original_archives_and_resources() {
    let mut visual_documents = 0usize;
    for (path, bytes) in packages() {
        let (manifest, files) = read_files(&bytes);
        let id = manifest["id"].as_str().expect("manifest id");
        let release = release_from(&manifest, &bytes);
        let plugin = verify_executable(&bytes, id, &release)
            .unwrap_or_else(|| panic!("{} rejected by Rust installer verifier", path.display()));
        assert_eq!(plugin.manifest.id, id);
        assert_eq!(plugin.manifest.version, release.version);
        assert_eq!(plugin.digest, schema::sha256(&bytes));
        for (category, contributions) in manifest
            .get("contributes")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
        {
            let items = contributions
                .as_array()
                .unwrap_or_else(|| panic!("{} {category} contributions array", path.display()));
            for item in items {
                let entry = item["entry"]
                    .as_str()
                    .unwrap_or_else(|| panic!("{} {category} entry path", path.display()));
                assert!(
                    files.contains_key(entry),
                    "{} references missing resource {entry}",
                    path.display()
                );
                if VISUAL_CATEGORIES.contains(&category.as_str()) {
                    let document_id = item["id"].as_str().unwrap();
                    let expected: Value = serde_json::from_slice(&files[entry]).unwrap();
                    assert_eq!(
                        plugin.visual_document(category, document_id),
                        Some(expected),
                        "{} {category}/{document_id}",
                        path.display()
                    );
                    visual_documents += 1;
                }
            }
        }
    }
    assert!(
        visual_documents > 0,
        "R34 packages must contain visual contribution documents"
    );
}

#[test]
fn r34_visual_packages_reject_negative_archives_not_only_manifests() {
    let mut visual_negatives = 0usize;
    for (path, bytes) in packages() {
        let (manifest, files) = read_files(&bytes);
        let id = manifest["id"].as_str().expect("manifest id");
        let label = path.display();

        let mut tampered = bytes.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0xff;
        let release = release_from(&manifest, &bytes);
        assert!(
            verify_executable(&tampered, id, &release).is_none(),
            "{label} tampered archive byte must be rejected"
        );

        let mut missing_manifest = files.clone();
        assert!(missing_manifest.remove("manifest.json").is_some());
        let bytes = rebuild(&missing_manifest);
        assert_rejected(&bytes, &manifest, id, &format!("{label} missing manifest"));

        let mut unsupported = files.clone();
        unsupported.insert("assets/payload.bmplugin".into(), b"not allowed".to_vec());
        let bytes = rebuild(&unsupported);
        assert_rejected(
            &bytes,
            &manifest,
            id,
            &format!("{label} unsupported archive path"),
        );

        let mut folded = files.clone();
        folded.insert("assets/parity.json".into(), b"{}".to_vec());
        folded.insert("assets/PARITY.json".into(), b"{}".to_vec());
        let bytes = rebuild(&folded);
        assert_rejected(
            &bytes,
            &manifest,
            id,
            &format!("{label} case-insensitive duplicate paths"),
        );

        let mut extra_manifest = manifest.clone();
        extra_manifest
            .as_object_mut()
            .unwrap()
            .insert("unexpectedManifestField".into(), json!(true));
        let mut extra_files = files.clone();
        extra_files.insert(
            "manifest.json".into(),
            serde_json::to_vec(&extra_manifest).unwrap(),
        );
        let bytes = rebuild(&extra_files);
        assert_rejected(
            &bytes,
            &manifest,
            id,
            &format!("{label} unknown manifest field"),
        );

        let Some(contributes) = manifest.get("contributes").and_then(Value::as_object) else {
            continue;
        };
        for category in VISUAL_CATEGORIES {
            let Some(items) = contributes.get(category).and_then(Value::as_array) else {
                continue;
            };
            for item in items {
                let entry = item["entry"].as_str().expect("visual entry path");
                let original: Value = serde_json::from_slice(&files[entry]).unwrap();

                let mut invalid_schema = original.clone();
                invalid_schema["schema"] = json!(2);
                let mut invalid_files = files.clone();
                invalid_files.insert(entry.into(), serde_json::to_vec(&invalid_schema).unwrap());
                let bytes = rebuild(&invalid_files);
                assert_rejected(
                    &bytes,
                    &manifest,
                    id,
                    &format!("{label} {entry} invalid schema"),
                );

                let mut capabilities = original
                    .get("capabilities")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                capabilities.push(json!("parity.unsupported"));
                let mut unsupported_capability = original.clone();
                unsupported_capability["capabilities"] = Value::Array(capabilities);
                let mut capability_files = files.clone();
                capability_files.insert(
                    entry.into(),
                    serde_json::to_vec(&unsupported_capability).unwrap(),
                );
                let bytes = rebuild(&capability_files);
                assert_rejected(
                    &bytes,
                    &manifest,
                    id,
                    &format!("{label} {entry} unsupported capability"),
                );

                let mut unexpected_field = original.clone();
                unexpected_field
                    .as_object_mut()
                    .unwrap()
                    .insert("unexpectedVisualField".into(), json!(true));
                let mut field_files = files.clone();
                field_files.insert(entry.into(), serde_json::to_vec(&unexpected_field).unwrap());
                let bytes = rebuild(&field_files);
                assert_rejected(
                    &bytes,
                    &manifest,
                    id,
                    &format!("{label} {entry} unknown visual field"),
                );

                let mut missing_resource = files.clone();
                assert!(missing_resource.remove(entry).is_some());
                let bytes = rebuild(&missing_resource);
                assert_rejected(
                    &bytes,
                    &manifest,
                    id,
                    &format!("{label} {entry} missing visual resource"),
                );
                visual_negatives += 1;
            }
        }
    }
    assert!(
        visual_negatives > 0,
        "R34 packages must produce visual negative archive cases"
    );
}

#[test]
fn r34_archive_release_mismatches_are_rejected() {
    let (path, bytes) = packages().into_iter().next().unwrap();
    let (manifest, _) = read_files(&bytes);
    let id = manifest["id"].as_str().expect("manifest id");
    let release = release_from(&manifest, &bytes);
    assert!(verify_executable(&bytes, id, &release).is_some());

    let mutate_release = |update: &dyn Fn(&mut Value)| -> DesktopRelease {
        let mut fields = serde_json::to_value(&release).unwrap();
        update(&mut fields);
        let changed: DesktopRelease = serde_json::from_value(fields).unwrap();
        assert!(changed.valid(), "mutated release metadata must stay valid");
        changed
    };
    let wrong_digest = mutate_release(&|fields| fields["sha256"] = json!("0".repeat(64)));
    assert!(verify_executable(&bytes, id, &wrong_digest).is_none());
    let wrong_size = mutate_release(&|fields| fields["size"] = json!(release.size + 1));
    assert!(verify_executable(&bytes, id, &wrong_size).is_none());
    let wrong_version = mutate_release(&|fields| fields["version"] = json!("9.9.9"));
    assert!(verify_executable(&bytes, id, &wrong_version).is_none());
    let wrong_platforms = mutate_release(&|fields| fields["platforms"] = json!([Platform::Linux]));
    assert!(verify_executable(&bytes, id, &wrong_platforms).is_none());
    assert!(
        verify_executable(&bytes, &format!("{id}.other"), &release).is_none(),
        "{} release id mismatch must be rejected",
        path.display()
    );
}
