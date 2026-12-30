use super::{DesktopRelease, Platform, schema, valid_stage_style, verify_executable};
use semver::Version;
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{Cursor, Write},
};

const FIXTURE: &str = include_str!("../../../../../tests/fixtures/m13-parity.json");

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).expect("valid shared M13 parity fixture")
}

fn archive_bytes(manifest: &Value, files: &Value, archive: Option<&Value>) -> Vec<u8> {
    let drop: BTreeSet<&str> = archive
        .and_then(|value| value.get("drop"))
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut entries = BTreeMap::new();
    if !drop.contains("manifest.json") {
        entries.insert(
            "manifest.json".to_owned(),
            serde_json::to_vec(manifest).expect("manifest serializes"),
        );
    }
    for (path, content) in files.as_object().expect("fixture files object").iter() {
        if drop.contains(path.as_str()) {
            continue;
        }
        let bytes = match content {
            Value::String(text) => text.as_bytes().to_vec(),
            other => serde_json::to_vec(other).expect("resource serializes"),
        };
        entries.insert(path.clone(), bytes);
    }
    let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    for (name, data) in entries {
        writer.start_file(name, options).unwrap();
        writer.write_all(&data).unwrap();
    }
    writer.finish().unwrap().into_inner()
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
    fields.insert("changelog".into(), serde_json::json!([]));
    fields.insert("sha256".into(), serde_json::json!(schema::sha256(bytes)));
    fields.insert("size".into(), serde_json::json!(bytes.len()));
    let release: DesktopRelease =
        serde_json::from_value(Value::Object(fields)).expect("valid release metadata");
    assert!(release.valid(), "fixture release metadata must be valid");
    release
}

fn platform_from_name(name: &str) -> Platform {
    match name {
        "macos" => Platform::Macos,
        "windows" => Platform::Windows,
        "linux" => Platform::Linux,
        "ios" => Platform::Ios,
        "android" => Platform::Android,
        "car" => Platform::Car,
        "harmony" => Platform::Harmony,
        other => panic!("unknown fixture platform {other}"),
    }
}

#[test]
fn r49_parity_fixture_actual_archives_match_host_installer() {
    let data = fixture();
    assert_eq!(data["schemaVersion"], 1);
    let cases = data["cases"].as_array().expect("fixture cases array");
    assert!(!cases.is_empty());
    let mut ids = BTreeSet::new();
    let mut accepted = 0usize;
    let mut rejected_visual = 0usize;
    for case in cases {
        let id = case["id"].as_str().expect("case id");
        assert!(ids.insert(id.to_owned()), "duplicate fixture case id {id}");
        let manifest = &case["manifest"];
        let files = &case["files"];
        let expected = case["expected"]["accepted"]
            .as_bool()
            .unwrap_or_else(|| panic!("{id} expected.accepted boolean"));
        let archive = case.get("archive");
        let bytes = archive_bytes(manifest, files, archive);
        let release = release_from(manifest, &bytes);
        let mut verified_bytes = bytes.clone();
        if archive
            .and_then(|value| value.get("tamperByte"))
            .and_then(Value::as_bool)
            == Some(true)
            && let Some(last) = verified_bytes.last_mut()
        {
            *last ^= 0xff;
        }
        let plugin_id = manifest["id"].as_str().expect("manifest id");
        let plugin = verify_executable(&verified_bytes, plugin_id, &release);
        assert_eq!(
            plugin.is_some(),
            expected,
            "{id} must match shared parity expectation in Rust installer verifier"
        );
        if expected {
            accepted += 1;
        } else {
            rejected_visual += 1;
        }
    }
    assert!(accepted >= 3);
    assert!(
        rejected_visual >= 50,
        "visual option negatives must stay covered, got {rejected_visual}"
    );
}

#[test]
fn r49_parity_fixture_release_selection_matches_old_and_new_hosts() {
    let data = fixture();
    let plugins = data["plugins"].as_object().expect("fixture plugins object");
    let cases = data["releaseCases"]
        .as_array()
        .expect("fixture releaseCases array");
    assert!(!cases.is_empty());
    let mut ids = BTreeSet::new();
    for case in cases {
        let id = case["id"].as_str().expect("release case id");
        assert!(ids.insert(id.to_owned()), "duplicate release case id {id}");
        let plugin_id = case["plugin"].as_str().expect("plugin key");
        let plugin = plugins
            .get(plugin_id)
            .unwrap_or_else(|| panic!("{id}: unknown plugin {plugin_id}"));
        assert_eq!(plugin["id"], plugin_id);
        let snapshot = &case["snapshot"];
        let platform =
            platform_from_name(snapshot["platform"].as_str().expect("snapshot platform"));
        let app_version = Version::parse(
            snapshot["appVersion"]
                .as_str()
                .expect("snapshot appVersion"),
        )
        .unwrap();
        let revoked: BTreeSet<String> = snapshot["catalog"]["revoked"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter(|item| item["id"].as_str() == Some(plugin_id))
                    .filter_map(|item| item["version"].as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let mut releases = Vec::new();
        for release in plugin["releases"].as_array().expect("plugin releases") {
            let mut fields = release.as_object().expect("release object").clone();
            fields.insert("sha256".into(), serde_json::json!("0".repeat(64)));
            fields.insert("size".into(), serde_json::json!(1));
            let release: DesktopRelease = serde_json::from_value(Value::Object(fields))
                .unwrap_or_else(|error| panic!("{id}: invalid fixture release: {error}"));
            assert!(release.valid(), "{id}: fixture release must be valid");
            if !revoked.contains(&release.version.to_string()) {
                releases.push(release);
            }
        }
        releases.sort_by(|left, right| left.version.cmp(&right.version));
        let latest = releases
            .iter()
            .last()
            .map(|release| release.version.to_string());
        let expected_latest = case["expected"]["latest"].as_str().map(str::to_owned);
        assert_eq!(latest, expected_latest, "{id}: latest release");

        let compatible: Vec<String> = releases
            .iter()
            .filter(|release| release.compatible(platform, &app_version, None))
            .map(|release| release.version.to_string())
            .collect();
        let expected_compatible: Vec<String> = case["compatibleVersions"]
            .as_array()
            .expect("compatibleVersions array")
            .iter()
            .map(|value| value.as_str().expect("version string").to_owned())
            .collect();
        assert_eq!(
            compatible, expected_compatible,
            "{id}: Rust release compatibility must match shared sample"
        );
        let installable = compatible.last().cloned();
        let expected_installable = case["expected"]["installable"].as_str().map(str::to_owned);
        assert_eq!(
            installable, expected_installable,
            "{id}: installable release"
        );
    }
}

#[test]
fn r49_parity_fixture_archive_paths_and_long_stage_node_ids_match_host_installer() {
    let data = fixture();
    let cases = data["archivePathCases"]
        .as_array()
        .expect("fixture archivePathCases array");
    assert!(cases.len() >= 8);
    let mut ids = BTreeSet::new();
    for case in cases {
        let id = case["id"].as_str().expect("archive path case id");
        assert!(
            ids.insert(id.to_owned()),
            "duplicate archivePathCases id {id}"
        );
        let manifest = &case["manifest"];
        let files = &case["files"];
        let expected = case["expected"]["accepted"]
            .as_bool()
            .unwrap_or_else(|| panic!("{id} expected.accepted boolean"));
        let bytes = archive_bytes(manifest, files, None);
        let release = release_from(manifest, &bytes);
        let plugin_id = manifest["id"].as_str().expect("manifest id");
        let plugin = verify_executable(&bytes, plugin_id, &release);
        assert_eq!(
            plugin.is_some(),
            expected,
            "{id} must match shared archive path parity expectation in Rust installer"
        );
    }

    let valid_81 =
        "section_alpha_12345678901234567890123456.panel_beta_12345678901234567890123456789";
    let valid_128 = format!("{}.{}", "a".repeat(64), "b".repeat(63));
    let valid_three_128 = format!("{}.{}.{}", "a".repeat(42), "b".repeat(42), "c".repeat(42));
    let invalid_single_65 = "a".repeat(65);
    let invalid_multi_129 = format!("{}.{}", "a".repeat(64), "b".repeat(64));
    assert_eq!(valid_81.len(), 81);
    assert_eq!(valid_128.len(), 128);
    assert_eq!(valid_three_128.len(), 128);
    for node in [valid_81, valid_128.as_str(), valid_three_128.as_str()] {
        assert!(
            valid_stage_style(node, "lyrics.currentText", "color", "#4fa3a5"),
            "expected valid_stage_style to accept valid multi-segment node id {node}"
        );
    }
    for node in [invalid_single_65.as_str(), invalid_multi_129.as_str()] {
        assert!(
            !valid_stage_style(node, "lyrics.currentText", "color", "#4fa3a5"),
            "expected valid_stage_style to reject invalid node id {node}"
        );
    }
}
