//! Pure testbed profile decisions: marker and lock-record parsing, lock-owner
//! liveness rules, ownership verification observations and lexical path rules.

use super::contract::{
    CONTRACT, PROFILE_KIND, PROFILE_OWNER, PROFILE_SCHEMA, PROFILE_VERSION, ProfileMarker,
};
use super::records::TestbedError;
use serde_json::{Value, json};
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LockOwner {
    pub(crate) pid: u32,
    pub(crate) token: String,
    pub(crate) created_at: String,
}

pub(crate) fn parse_lock_owner(text: &str) -> Option<LockOwner> {
    let value: Value = serde_json::from_str(text).ok()?;
    let object = value.as_object()?;
    let pid = object.get("pid")?.as_u64()?;
    if pid == 0 || pid > u32::MAX as u64 {
        return None;
    }
    let token = object.get("token")?.as_str()?;
    if !is_hex(token.as_bytes(), 32) {
        return None;
    }
    let created_at = object.get("createdAt")?.as_str()?;
    if created_at.is_empty() {
        return None;
    }
    Some(LockOwner {
        pid: pid as u32,
        token: token.to_owned(),
        created_at: created_at.to_owned(),
    })
}

pub(crate) fn parse_lock_content(content: &[u8]) -> Result<Option<LockOwner>, TestbedError> {
    if content.is_empty() {
        return Ok(None);
    }
    let text =
        std::str::from_utf8(content).map_err(|_| TestbedError::init("profile lock is invalid"))?;
    parse_lock_owner(text)
        .map(Some)
        .ok_or_else(|| TestbedError::init("profile lock is invalid"))
}

pub(crate) fn lock_content_ready(content: &[u8]) -> bool {
    if content.is_empty() {
        return false;
    }
    std::str::from_utf8(content)
        .ok()
        .and_then(parse_lock_owner)
        .is_some()
}

/// A lock record blocks acquisition when it belongs to this process or to a
/// process that the platform adapter reports as still alive.
pub(crate) fn lock_owner_blocks(
    owner: &LockOwner,
    current_pid: u32,
    process_is_alive: impl FnOnce(u32) -> bool,
) -> bool {
    owner.pid == current_pid || process_is_alive(owner.pid)
}

/// Shared profile-name rule (also used by bootstrap validation). Mirrors the
/// client's restricted Android profile pattern: ASCII alphanumeric first
/// character, then up to 63 ASCII alphanumerics, `.`, `_` or `-`.
pub(crate) fn valid_profile_id(value: &str) -> bool {
    let mut bytes = value.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() || value.len() > 64 {
        return false;
    }
    bytes.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

/// Returns the profile directory segment of a contract `profiles/<id>` field.
pub(crate) fn bootstrap_profile_id(profile: &str) -> Option<&str> {
    let id = profile.strip_prefix("profiles/")?;
    valid_profile_id(id).then_some(id)
}

pub(crate) fn parse_marker(text: &str) -> Option<ProfileMarker> {
    let value: Value = serde_json::from_str(text).ok()?;
    let object = value.as_object()?;
    if object.get("schema")?.as_str()? != PROFILE_SCHEMA
        || object.get("version")?.as_u64()? != PROFILE_VERSION
        || object.get("kind")?.as_str()? != PROFILE_KIND
        || object.get("owner")?.as_str()? != PROFILE_OWNER
    {
        return None;
    }
    if object.contains_key("devSession") || object.contains_key("testbed.profileId") {
        return None;
    }
    let created_at = object.get("createdAt")?.as_str()?;
    if created_at.is_empty() {
        return None;
    }
    let testbed = object.get("testbed")?.as_object()?;
    let profile_id = testbed.get("profileId")?.as_str()?;
    if !is_hex(profile_id.as_bytes(), 48) {
        return None;
    }
    Some(ProfileMarker {
        profile_id: profile_id.to_owned(),
        created_at: created_at.to_owned(),
        application_id: None,
        mode: None,
    })
}

/// Parses the Android `<profile>/marker.json` ownership marker written by
/// the client before launch and checked by the host against the runtime
/// package identity.
pub(crate) fn parse_android_marker(text: &str) -> Option<ProfileMarker> {
    let value: Value = serde_json::from_str(text).ok()?;
    let object = value.as_object()?;
    if object.get("contract")?.as_str()? != CONTRACT {
        return None;
    }
    let profile_id = object.get("profileId")?.as_str()?;
    let application_id = object.get("applicationId")?.as_str()?;
    let mode = object.get("mode")?.as_str()?;
    let created_at = object.get("createdAt")?.as_str()?;
    if !valid_profile_id(profile_id)
        || application_id.is_empty()
        || !matches!(mode, "ephemeral" | "named")
        || created_at.is_empty()
    {
        return None;
    }
    Some(ProfileMarker {
        profile_id: profile_id.to_owned(),
        created_at: created_at.to_owned(),
        application_id: Some(application_id.to_owned()),
        mode: Some(mode.to_owned()),
    })
}

pub(crate) fn android_marker_json(
    profile_id: &str,
    application_id: &str,
    mode: &str,
    created_at: &str,
) -> Value {
    json!({
        "contract": CONTRACT,
        "profileId": profile_id,
        "applicationId": application_id,
        "mode": mode,
        "createdAt": created_at,
    })
}

pub(crate) fn marker_json(profile_id: &str, created_at: &str) -> Value {
    json!({
        "schema": PROFILE_SCHEMA,
        "version": PROFILE_VERSION,
        "kind": PROFILE_KIND,
        "owner": PROFILE_OWNER,
        "createdAt": created_at,
        "testbed": {"profileId": profile_id},
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DirectoryIdentity {
    first: u64,
    second: u64,
}

impl DirectoryIdentity {
    pub(crate) fn new(first: u64, second: u64) -> Self {
        Self { first, second }
    }
}

pub(crate) fn check_ownership_marker(
    expected_profile_id: &str,
    observed: Option<&ProfileMarker>,
) -> Result<(), &'static str> {
    let marker = observed.ok_or("profile ownership was lost")?;
    if marker.profile_id != expected_profile_id {
        return Err("profile ownership changed");
    }
    Ok(())
}

pub(crate) fn check_directory_identity(
    expected: DirectoryIdentity,
    observed: DirectoryIdentity,
) -> Result<(), &'static str> {
    if expected != observed {
        return Err("profile directory changed");
    }
    Ok(())
}

pub(crate) fn lexical_absolute(path: &Path) -> PathBuf {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };
    let mut normalized = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

pub(crate) fn comparable(path: &Path) -> PathBuf {
    let normalized = lexical_absolute(path);
    let text = normalized.to_string_lossy();
    let text = text.strip_prefix(r"\\?\").unwrap_or(&text);
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    let text = text.to_lowercase();
    PathBuf::from(text)
}

pub(crate) fn is_same_or_inside(parent: &Path, child: &Path) -> bool {
    let parent = comparable(parent);
    let child = comparable(child);
    child.starts_with(&parent)
}

#[cfg(target_os = "windows")]
pub(crate) fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{}", rest));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path
}

fn is_hex(bytes: &[u8], expected_len: usize) -> bool {
    bytes.len() == expected_len
        && bytes
            .iter()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_strict_markers_and_builds_marker_json() {
        let value = marker_json(&"a".repeat(48), "2026-01-01T00:00:00Z");
        let marker = parse_marker(&value.to_string()).expect("valid marker");
        assert_eq!(marker.profile_id, "a".repeat(48));
        assert_eq!(marker.created_at, "2026-01-01T00:00:00Z");

        for invalid in [
            json!({"schema": PROFILE_SCHEMA, "version": 1, "kind": "dev", "owner": "plugin-tools", "createdAt": "x", "devSession": "a".repeat(48)}),
            json!({"schema": PROFILE_SCHEMA, "version": 1, "kind": PROFILE_KIND, "owner": PROFILE_OWNER, "createdAt": "x", "devSession": "a".repeat(48), "testbed": {"profileId": "a".repeat(48)}}),
            json!({"schema": PROFILE_SCHEMA, "version": 2, "kind": PROFILE_KIND, "owner": PROFILE_OWNER, "createdAt": "x", "testbed": {"profileId": "a".repeat(48)}}),
            json!({"schema": PROFILE_SCHEMA, "version": 1, "kind": PROFILE_KIND, "owner": PROFILE_OWNER, "createdAt": "x", "testbed": {"profileId": "A".repeat(48)}}),
            json!({"schema": PROFILE_SCHEMA, "version": 1, "kind": PROFILE_KIND, "owner": PROFILE_OWNER, "createdAt": "", "testbed": {"profileId": "a".repeat(48)}}),
        ] {
            assert!(parse_marker(&invalid.to_string()).is_none(), "{invalid}");
        }
    }

    #[test]
    fn parses_lock_owners_and_validates_content() {
        let text = format!(
            "{{\"pid\":42,\"token\":\"{}\",\"createdAt\":\"2026-01-01T00:00:00Z\",\"extra\":1}}",
            "b".repeat(32)
        );
        let owner = parse_lock_owner(&text).expect("owner");
        assert_eq!(owner.pid, 42);
        assert_eq!(owner.token, "b".repeat(32));
        assert_eq!(owner.created_at, "2026-01-01T00:00:00Z");
        assert!(
            parse_lock_owner(&format!(
                "{{\"pid\":42,\"token\":\"{}\",\"createdAt\":\"x\"}}",
                "B".repeat(32)
            ))
            .is_none()
        );
        assert!(parse_lock_content(b"").expect("empty").is_none());
        assert!(
            parse_lock_content(text.as_bytes())
                .expect("valid")
                .is_some()
        );
        let error = parse_lock_content(b"\xff").expect_err("invalid utf8");
        assert_eq!(error.exit_code, super::super::contract::EXIT_INIT);
        assert_eq!(error.message, "profile lock is invalid");
        let error = parse_lock_content(b"{not-json").expect_err("invalid json");
        assert_eq!(error.message, "profile lock is invalid");
        assert!(!lock_content_ready(b""));
        assert!(!lock_content_ready(b"{\"pid\":42"));
        assert!(lock_content_ready(text.as_bytes()));
    }

    #[test]
    fn lock_owner_blocks_current_process_and_live_owners_only() {
        let owner = parse_lock_owner(
            &json!({"pid": 42, "token": "c".repeat(32), "createdAt": "x"}).to_string(),
        )
        .expect("owner");
        assert!(lock_owner_blocks(&owner, 42, |_| false));
        assert!(lock_owner_blocks(&owner, 7, |pid| {
            assert_eq!(pid, 42);
            true
        }));
        assert!(!lock_owner_blocks(&owner, 7, |_| false));
    }

    #[test]
    fn ownership_checks_distinguish_missing_changed_and_directory_identity() {
        let marker = ProfileMarker {
            profile_id: "a".repeat(48),
            created_at: "x".into(),
            application_id: None,
            mode: None,
        };
        let expected = "a".repeat(48);
        assert_eq!(
            check_ownership_marker(&expected, None),
            Err("profile ownership was lost")
        );
        assert_eq!(check_ownership_marker(&expected, Some(&marker)), Ok(()));
        let other = "b".repeat(48);
        assert_eq!(
            check_ownership_marker(&other, Some(&marker)),
            Err("profile ownership changed")
        );
        let first = DirectoryIdentity::new(1, 2);
        assert_eq!(check_directory_identity(first, first), Ok(()));
        assert_eq!(
            check_directory_identity(first, DirectoryIdentity::new(1, 3)),
            Err("profile directory changed")
        );
    }

    #[test]
    fn lexical_paths_normalize_and_compare_containment() {
        let root = std::env::temp_dir().join("bilimusic-profile-rules");
        let nested = root.join("outer").join("..").join("inner");
        assert_eq!(lexical_absolute(&nested), root.join("inner"));
        assert!(is_same_or_inside(&root, &nested));
        assert!(!is_same_or_inside(
            &root.join("inner"),
            &root.join("inner2")
        ));
        assert!(!is_same_or_inside(&root.join("inner"), &root));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn strips_windows_verbatim_prefixes() {
        assert_eq!(
            strip_verbatim_prefix(PathBuf::from(r"\\?\C:\Profiles\Test")),
            PathBuf::from(r"C:\Profiles\Test")
        );
        assert_eq!(
            strip_verbatim_prefix(PathBuf::from(r"\\?\UNC\server\share\file")),
            PathBuf::from(r"\\server\share\file")
        );
        assert_eq!(
            strip_verbatim_prefix(PathBuf::from(r"C:\Profiles\Test")),
            PathBuf::from(r"C:\Profiles\Test")
        );
    }

    #[test]
    fn profile_names_use_the_shared_restricted_character_rule() {
        for valid in ["demo", "ephemeral-0123456789abcdef", "A_b-c.9"] {
            assert!(valid_profile_id(valid), "{valid}");
            assert_eq!(
                bootstrap_profile_id(&format!("profiles/{valid}")),
                Some(valid)
            );
        }
        for invalid in [
            "",
            ".hidden",
            "..",
            "a/b",
            "a\\b",
            "a b",
            "a\u{00e9}",
            "a\n",
            &"a".repeat(65),
        ] {
            assert!(!valid_profile_id(invalid), "{invalid}");
            assert!(bootstrap_profile_id(&format!("profiles/{invalid}")).is_none());
        }
        assert!(bootstrap_profile_id("profiles/").is_none());
        assert!(bootstrap_profile_id("other/demo").is_none());
        assert!(bootstrap_profile_id("profiles/../other").is_none());
    }

    #[test]
    fn parses_android_markers_and_rejects_wrong_contract_or_fields() {
        let value = android_marker_json(
            "ephemeral-0123456789abcdef",
            "app.bilimusic.mobile.testbed.v70000",
            "ephemeral",
            "2027-01-01T00:00:00.000Z",
        );
        let marker = parse_android_marker(&value.to_string()).expect("android marker");
        assert_eq!(marker.profile_id, "ephemeral-0123456789abcdef");
        assert_eq!(
            marker.application_id.as_deref(),
            Some("app.bilimusic.mobile.testbed.v70000")
        );
        assert_eq!(marker.mode.as_deref(), Some("ephemeral"));
        for (key, replacement) in [
            ("contract", json!("bilimusic.plugin-testbed/2")),
            ("profileId", json!("..")),
            ("applicationId", json!("")),
            ("mode", json!("other")),
            ("createdAt", json!("")),
        ] {
            let mut bad = value.clone();
            bad[key] = replacement;
            assert!(parse_android_marker(&bad.to_string()).is_none(), "{key}");
        }
    }
}
