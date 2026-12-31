//! Shared testbed contract constants, error mappings and record schemas.
//!
//! SC1a moved the shared constants/mappings; SC1b adds ready/hello schemas and validation; SC5 adds launch.

use crate::infrastructure::plugins::{PluginError, TestbedOverlayError};
use crate::plugin_runtime::protocol::FRAME_LIMIT;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub(crate) const CONTRACT: &str = "bilimusic.plugin-testbed/1";
pub(crate) const CONTROL_VERSION: u8 = 1;
pub(crate) const HOST_API_VERSION: u64 = 2;
pub(crate) const EXIT_CONTRACT: i32 = 2;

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

/// Exit reasons written to the owner-only `run/exit.json` record (r4 §4.4).
#[cfg_attr(not(test), expect(dead_code, reason = "r4 schema for SC5"))]
pub(crate) const EXIT_REASONS: [&str; 5] = [
    "shutdown",
    "idle_timeout",
    "startup_failed",
    "internal_error",
    "parent_lost",
];

/// Per-launch failure reasons written before `ready` (r4 §4.3).
#[cfg_attr(not(test), expect(dead_code, reason = "r4 schema for SC5"))]
pub(crate) const LAUNCH_FAILURE_REASONS: [&str; 5] = [
    "lock_busy",
    "bootstrap_invalid",
    "bootstrap_expired",
    "bootstrap_consumed",
    "startup_failed",
];

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Capabilities {
    pub executable_plugins: bool,
    pub blob: bool,
    pub mcp: bool,
    pub eval: bool,
    pub audit: bool,
    pub frontend_cdp: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum FrontendTransport {
    Direct,
    AdbWebview,
}

fn skip_direct_transport(transport: &Option<FrontendTransport>) -> bool {
    matches!(transport, None | Some(FrontendTransport::Direct))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct FrontendDescriptor {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "skip_direct_transport")]
    pub transport: Option<FrontendTransport>,
    pub capabilities: Vec<String>,
}

impl FrontendDescriptor {
    fn validate(&self, capabilities: &Capabilities) -> Result<(), &'static str> {
        let adb = self.transport == Some(FrontendTransport::AdbWebview);
        let bad_url = self.url.as_deref().is_some_and(|url| url.is_empty())
            || (self.kind == "cdp" && adb == self.url.is_some())
            || (self.kind == "none" && (self.url.is_some() || adb));
        check(
            !matches!(self.kind.as_str(), "cdp" | "none")
                || self.capabilities.iter().any(String::is_empty)
                || bad_url
                || capabilities.frontend_cdp != (self.kind == "cdp"),
            "invalid frontend descriptor",
        )?;
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EnvironmentDescriptor {
    pub offline: bool,
    pub capabilities: Vec<String>,
    pub cache_dir: String,
    pub cache_max_bytes: u64,
}

impl EnvironmentDescriptor {
    fn validate(&self) -> Result<(), &'static str> {
        check(
            self.cache_dir.is_empty()
                || self.cache_max_bytes == 0
                || self.capabilities.iter().any(String::is_empty),
            "invalid environment descriptor",
        )?;
        Ok(())
    }
}

/// Ready record published at startup and on stdout (contract v1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReadyRecord {
    pub contract: String,
    pub instance_id: String,
    pub pid: u32,
    pub port: u16,
    pub url: String,
    pub ws: String,
    pub token_file: String,
    pub identifier: String,
    pub data_dir: String,
    pub host_version: String,
    pub host_api_version: u64,
    pub platform: String,
    pub frontend: FrontendDescriptor,
    pub capabilities: Capabilities,
    pub environment: EnvironmentDescriptor,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch_id: Option<String>,
}

impl ReadyRecord {
    pub(crate) fn validate(&self) -> Result<(), &'static str> {
        check(self.contract != CONTRACT, "ready contract mismatch")?;
        check(
            !valid_hex_id(&self.instance_id, 32),
            "ready instanceId must be 32 lowercase hex characters",
        )?;
        check(self.port == 0, "ready port is missing")?;
        if self.url != format!("http://127.0.0.1:{}", self.port) {
            return Err("ready url does not match port");
        }
        if self.ws != format!("ws://127.0.0.1:{}/session", self.port) {
            return Err("ready ws does not match port");
        }
        check(
            self.token_file.is_empty()
                || self.data_dir.is_empty()
                || self.identifier.is_empty()
                || self.host_version.is_empty()
                || self.platform.is_empty(),
            "ready identity fields are required",
        )?;
        check(
            self.host_api_version != HOST_API_VERSION,
            "ready hostApiVersion is unsupported",
        )?;
        check(
            self.launch_id
                .as_deref()
                .is_some_and(|id| !valid_launch_id(id)),
            "ready launchId must be at least 128-bit lowercase hex",
        )?;
        self.frontend.validate(&self.capabilities)?;
        self.environment.validate()
    }
}

/// First frame sent on every authenticated session (contract v1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HelloRecord {
    #[serde(rename = "type")]
    pub kind: String,
    pub contract: String,
    pub host_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub capabilities: Capabilities,
    pub frontend: FrontendDescriptor,
    pub environment: EnvironmentDescriptor,
}

impl HelloRecord {
    pub(crate) fn validate(&self) -> Result<(), &'static str> {
        check(
            self.kind != "hello" || self.contract != CONTRACT,
            "hello contract mismatch",
        )?;
        check(
            self.host_version.is_empty(),
            "hello hostVersion is required",
        )?;
        let ok = matches!(self.platform.as_deref(), None | Some("android" | "windows"));
        check(!ok, "invalid hello platform")?;
        check(
            self.session_id
                .as_deref()
                .is_some_and(|id| !valid_hex_id(id, 32)),
            "hello sessionId must be 32 lowercase hex characters",
        )?;
        self.frontend.validate(&self.capabilities)?;
        self.environment.validate()
    }
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub(crate) struct ErrorPayload {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub(crate) struct ErrorEnvelope {
    pub v: u8,
    pub id: Value,
    pub error: ErrorPayload,
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub(crate) struct ResultEnvelope {
    pub v: u8,
    pub id: Value,
    pub result: Value,
}

pub(crate) fn error_envelope(id: Value, code: &str, message: &str) -> String {
    const FALLBACK_MESSAGE: &str = "control response exceeds the frame limit";
    let envelope = ErrorEnvelope {
        v: CONTROL_VERSION,
        id,
        error: ErrorPayload {
            code: code.to_owned(),
            message: message.to_owned(),
        },
    };
    let text = serde_json::to_string(&envelope).unwrap_or_default();
    if text.len() <= FRAME_LIMIT {
        return text;
    }
    let with_id = json!({
        "v": CONTROL_VERSION,
        "id": envelope.id,
        "error": {"code": code, "message": FALLBACK_MESSAGE}
    })
    .to_string();
    if with_id.len() <= FRAME_LIMIT {
        return with_id;
    }
    let fallback = json!({
        "v": CONTROL_VERSION,
        "error": {"code": code, "message": FALLBACK_MESSAGE}
    })
    .to_string();
    if fallback.len() <= FRAME_LIMIT {
        return fallback;
    }
    json!({
        "v": CONTROL_VERSION,
        "error": {"code": "response_too_large", "message": "response exceeds the frame limit"}
    })
    .to_string()
}

pub(crate) fn result_envelope(id: Value, result: Value) -> String {
    let envelope = ResultEnvelope {
        v: CONTROL_VERSION,
        id,
        result,
    };
    serde_json::to_string(&envelope).unwrap_or_default()
}

fn check(invalid: bool, message: &'static str) -> Result<(), &'static str> {
    if invalid { Err(message) } else { Ok(()) }
}

fn valid_hex_id(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn valid_launch_id(value: &str) -> bool {
    value.len() >= 32 && value.len().is_multiple_of(2) && valid_hex_id(value, value.len())
}

fn launch_failure_code(reason: &str) -> Option<i32> {
    match reason {
        "lock_busy" => Some(EXIT_LOCK_BUSY),
        "bootstrap_invalid" | "bootstrap_expired" | "bootstrap_consumed" => Some(EXIT_CONTRACT),
        "startup_failed" => Some(EXIT_INIT),
        _ => None,
    }
}

/// Run-as bootstrap record consumed once by the Android launch entry (r4 §4.2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(test), expect(dead_code, reason = "r4 schema for SC5"))]
pub(crate) struct BootstrapRecord {
    pub contract: String,
    pub launch_id: String,
    pub profile: String,
    pub offline: bool,
    pub cdp: bool,
    pub idle_timeout_ms: u64,
    pub created_at: String,
}

#[cfg_attr(not(test), expect(dead_code, reason = "r4 schema for SC5"))]
impl BootstrapRecord {
    pub(crate) fn validate(&self) -> Result<(), &'static str> {
        check(self.contract != CONTRACT, "bootstrap contract mismatch")?;
        check(!valid_launch_id(&self.launch_id), "invalid launchId")?;
        // r5 §4.2/§5.1: SC5 reuses the shared profile-name rules here instead of these coarse path checks.
        let profile = self.profile.strip_prefix("profiles/").unwrap_or("");
        check(
            profile.is_empty()
                || profile.contains('/')
                || profile.contains('\\')
                || profile.contains(".."),
            "bootstrap profile must be profiles/<id>",
        )?;
        check(!self.offline, "bootstrap must be offline")?;
        check(
            self.idle_timeout_ms == 0 || self.created_at.is_empty(),
            "bootstrap idleTimeoutMs and createdAt are required",
        )?;
        Ok(())
    }
}

/// Owner-written exit record (`run/exit.json`, r4 §4.4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(test), expect(dead_code, reason = "r4 schema for SC5"))]
pub(crate) struct ExitRecord {
    pub contract: String,
    pub instance_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch_id: Option<String>,
    pub code: i32,
    pub reason: String,
    pub at: String,
}

#[cfg_attr(not(test), expect(dead_code, reason = "r4 schema for SC5"))]
impl ExitRecord {
    pub(crate) fn validate(&self) -> Result<(), &'static str> {
        check(self.contract != CONTRACT, "exit contract mismatch")?;
        check(!valid_hex_id(&self.instance_id, 32), "invalid instanceId")?;
        check(
            self.launch_id
                .as_deref()
                .is_some_and(|id| !valid_launch_id(id)),
            "exit launchId must be at least 128-bit lowercase hex",
        )?;
        check(!(0..=125).contains(&self.code), "exit code is out of range")?;
        check(
            !EXIT_REASONS.contains(&self.reason.as_str()),
            "exit reason is not in the contract table",
        )?;
        check(self.at.is_empty(), "exit at is required")?;
        Ok(())
    }
}

/// Per-launch failure record (`run/launches/<launchId>.json`, r4 §4.3).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(test), expect(dead_code, reason = "r4 schema for SC5"))]
pub(crate) struct LaunchFailureRecord {
    pub contract: String,
    pub launch_id: String,
    pub ok: bool,
    pub code: i32,
    pub reason: String,
    pub at: String,
}

#[cfg_attr(not(test), expect(dead_code, reason = "r4 schema for SC5"))]
impl LaunchFailureRecord {
    pub(crate) fn validate(&self) -> Result<(), &'static str> {
        check(self.contract != CONTRACT, "invalid contract")?;
        check(!valid_launch_id(&self.launch_id), "invalid launchId")?;
        check(self.ok, "launch failure record must have ok false")?;
        check(
            !LAUNCH_FAILURE_REASONS.contains(&self.reason.as_str()),
            "launch failure reason is not in the contract table",
        )?;
        check(
            launch_failure_code(&self.reason) != Some(self.code),
            "launch failure code does not match reason",
        )?;
        check(self.at.is_empty(), "launch failure at is required")?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const CONTRACT_FIXTURE: &str =
        include_str!("../../tests/fixtures/plugin-testbed/v1/contract.json");

    fn fixture() -> Value {
        serde_json::from_str(CONTRACT_FIXTURE).expect("contract fixture json")
    }

    const ANDROID_FIXTURE: &str =
        include_str!("../../tests/fixtures/plugin-testbed/v1/android.json");

    #[test]
    fn android_r4_fixture_records_round_trip_and_validate() {
        let fixture: Value = serde_json::from_str(ANDROID_FIXTURE).expect("android fixture json");
        assert_eq!(fixture["contract"], CONTRACT);
        assert_eq!(fixture["platform"], "android");
        for key in ["ready", "readyWithCdp"] {
            let ready: ReadyRecord = round_trip(&fixture[key]);
            ready.validate().expect("valid android ready");
            assert_eq!(ready.platform, "android");
            assert!(ready.launch_id.is_some());
            let adb = ready.frontend.transport == Some(FrontendTransport::AdbWebview);
            assert_eq!(adb, key == "readyWithCdp", "{key}");
            assert_eq!(ready.capabilities.frontend_cdp, adb, "{key}");
        }
        for key in ["hello", "helloWithCdp"] {
            let hello: HelloRecord = round_trip(&fixture[key]);
            hello.validate().expect("valid android hello");
            assert_eq!(hello.platform.as_deref(), Some("android"));
            let adb = hello.frontend.transport == Some(FrontendTransport::AdbWebview);
            assert_eq!(adb, key == "helloWithCdp", "{key}");
        }
        let bootstrap: BootstrapRecord = round_trip(&fixture["bootstrap"]);
        bootstrap.validate().expect("valid bootstrap");
        assert!(bootstrap.offline && bootstrap.cdp);
        let failures = fixture["launchFailures"]
            .as_array()
            .expect("launch failures");
        assert_eq!(failures.len(), 5);
        for value in failures {
            let record: LaunchFailureRecord = round_trip(value);
            record.validate().expect("valid launch failure");
            assert_eq!(launch_failure_code(&record.reason), Some(record.code));
        }
        for value in fixture["exits"].as_array().expect("exits") {
            let record: ExitRecord = round_trip(value);
            record.validate().expect("valid exit");
            assert!(record.launch_id.is_some());
        }
        let sidecar = &fixture["sidecar"];
        assert_eq!(sidecar["contract"], CONTRACT);
        assert_eq!(sidecar["hostVersion"], sidecar["versionName"]);
        assert_eq!(sidecar["hostApiVersion"], HOST_API_VERSION);
        assert_eq!(sidecar["sha256"].as_str().map(str::len), Some(64));
    }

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

    fn round_trip<T: serde::Serialize + serde::de::DeserializeOwned>(value: &Value) -> T {
        let record: T = serde_json::from_value(value.clone()).expect("fixture record");
        assert_eq!(&serde_json::to_value(&record).expect("record json"), value);
        record
    }

    #[test]
    fn ready_hello_and_envelopes_round_trip_the_contract_fixture() {
        let fixture = fixture();
        let ready: ReadyRecord = round_trip(&fixture["ready"]);
        ready.validate().expect("valid ready");
        let hello: HelloRecord = round_trip(&fixture["hello"]);
        hello.validate().expect("valid hello");
        let error: ErrorEnvelope = round_trip(&fixture["control"]["error"]);
        assert_eq!(error.v, CONTROL_VERSION);
        let result: ResultEnvelope = round_trip(&fixture["control"]["result"]);
        assert_eq!(result.v, CONTROL_VERSION);
        let text = error_envelope(json!("s1"), "invalid_request", "<message>");
        assert_eq!(
            serde_json::from_str::<Value>(&text).expect("error envelope"),
            fixture["control"]["error"]
        );
        let text = result_envelope(json!("s1"), json!({"ok": true}));
        assert_eq!(
            serde_json::from_str::<Value>(&text).expect("result envelope"),
            fixture["control"]["result"]
        );
    }

    #[test]
    fn record_validation_rejects_bad_fields() {
        let fixture = fixture();
        let ready: ReadyRecord = serde_json::from_value(fixture["ready"].clone()).unwrap();
        let bad_ready = |mutate: fn(&mut ReadyRecord)| {
            let mut value = ready.clone();
            mutate(&mut value);
            assert!(value.validate().is_err());
        };
        bad_ready(|r| r.contract = "bilimusic.plugin-testbed/2".into());
        bad_ready(|r| r.instance_id = "XYZ".into());
        bad_ready(|r| r.url = "http://127.0.0.1:1".into());
        bad_ready(|r| r.host_api_version = 1);
        bad_ready(|r| r.launch_id = Some("short".into()));
        let hello: HelloRecord = serde_json::from_value(fixture["hello"].clone()).unwrap();
        let bad_hello = |mutate: fn(&mut HelloRecord)| {
            let mut value = hello.clone();
            mutate(&mut value);
            assert!(value.validate().is_err());
        };
        bad_hello(|h| h.kind = "ready".into());
        bad_hello(|h| h.session_id = Some("ABC".into()));
    }

    #[test]
    #[rustfmt::skip]
    fn hello_platform_and_frontend_transport_round_trip() {
        let hello = json!({"type": "hello", "contract": CONTRACT, "hostVersion": "0.0.0-fixture", "platform": "android", "capabilities": Capabilities { frontend_cdp: true, ..Capabilities::default() }, "frontend": {"kind": "cdp", "transport": "adb-webview", "capabilities": ["evaluate"]}, "environment": {"offline": true, "capabilities": [], "cacheDir": "x", "cacheMaxBytes": 1}});
        let record: HelloRecord = round_trip(&hello); record.validate().expect("valid hello platform");
        for (key, value) in [("platform", json!("ios")), ("frontend", json!({"kind": "cdp", "url": "", "capabilities": []})), ("frontend", json!({"kind": "cdp", "url": "http://x", "transport": "adb-webview", "capabilities": []}))] {
            let mut bad = hello.clone(); bad[key] = value; let record: HelloRecord = serde_json::from_value(bad).unwrap(); assert!(record.validate().is_err(), "{key}");
        }
        assert!(serde_json::from_value::<FrontendDescriptor>(json!({"kind": "none", "transport": "unknown", "capabilities": []})).is_err());
        let direct: FrontendDescriptor = serde_json::from_value(json!({"kind": "cdp", "url": "http://127.0.0.1:43123", "transport": "direct", "capabilities": []})).unwrap(); let caps = Capabilities { frontend_cdp: true, ..Capabilities::default() }; direct.validate(&caps).expect("direct transport"); let encoded = serde_json::to_value(&direct).unwrap(); assert!(encoded.get("transport").is_none() && encoded["url"] == "http://127.0.0.1:43123");
    }

    #[test]
    #[rustfmt::skip]
    fn r4_record_schemas_serialize_and_validate() {
        let launch_id = "0123456789abcdef0123456789abcdef";
        let bootstrap = json!({"contract": CONTRACT, "launchId": launch_id, "profile": "profiles/demo", "offline": true, "cdp": true, "idleTimeoutMs": 60000, "createdAt": "2026-12-30T12:00:00Z"});
        let record: BootstrapRecord = round_trip(&bootstrap);
        record.validate().expect("valid bootstrap");
        for (key, field) in [("offline", json!(false)), ("profile", json!("profiles/../other")), ("launchId", json!("short")), ("idleTimeoutMs", json!(0))] {
            let mut value = bootstrap.clone();
            value[key] = field;
            let record: BootstrapRecord = serde_json::from_value(value).unwrap();
            assert!(record.validate().is_err(), "{key}");
        }
        let exit = json!({"contract": CONTRACT, "instanceId": "0123456789abcdef0123456789abcdef", "launchId": launch_id, "code": 0, "reason": "shutdown", "at": "2026-12-30T12:00:00Z"});
        let record: ExitRecord = round_trip(&exit);
        record.validate().expect("valid exit");
        let mut without_launch = exit.clone();
        without_launch.as_object_mut().unwrap().remove("launchId");
        let record: ExitRecord = round_trip(&without_launch);
        record.validate().expect("launchId is optional on Windows");
        let mut bad = exit;
        bad["reason"] = json!("lock_busy");
        let record: ExitRecord = serde_json::from_value(bad).unwrap();
        assert!(record.validate().is_err());
        let failure = json!({"contract": CONTRACT, "launchId": launch_id, "ok": false, "code": 5, "reason": "lock_busy", "at": "2026-12-30T12:00:01Z"});
        let record: LaunchFailureRecord = round_trip(&failure);
        record.validate().expect("valid launch failure");
        for (reason, code) in [("bootstrap_invalid", 2), ("bootstrap_expired", 2), ("bootstrap_consumed", 2), ("startup_failed", 3), ("lock_busy", 5)] {
            assert_eq!(launch_failure_code(reason), Some(code), "{reason}");
        }
        for (field, value) in [("code", json!(3)), ("ok", json!(true)), ("reason", json!("other"))] {
            let mut bad = failure.clone();
            bad[field] = value;
            let record: LaunchFailureRecord = serde_json::from_value(bad).unwrap();
            assert!(record.validate().is_err(), "{field}");
        }
    }

    #[test]
    #[rustfmt::skip]
    fn reason_tables_match_the_contract() {
        assert_eq!(EXIT_REASONS, ["shutdown", "idle_timeout", "startup_failed", "internal_error", "parent_lost"]);
        assert_eq!(LAUNCH_FAILURE_REASONS, ["lock_busy", "bootstrap_invalid", "bootstrap_expired", "bootstrap_consumed", "startup_failed"]);
        assert_eq!(EXIT_CONTRACT, 2);
        assert_eq!(launch_failure_code("unknown"), None);
    }
}
