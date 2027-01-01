//! Shared Android launch state machine helpers: bootstrap lookup, validation,
//! one-time consumption, per-launch failure records and owner exit records.
//!
//! Platform adapters supply the private directory/file primitives and the
//! application-level lock; the record shapes and decision rules stay here so
//! Windows contract tests and the Android entry point exercise the same code.

use super::contract::{
    BootstrapRecord, CONTRACT, EXIT_CONTRACT, ExitRecord, LaunchFailureRecord, launch_failure_code,
    valid_launch_id,
};
use super::platform::ProfileStore;
use super::profile_rules;
use super::records::{
    TestbedError, now_iso8601, parse_utc_timestamp, random_hex, read_text, unix_seconds_now,
};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

pub(crate) const BOOTSTRAP_TTL_SECONDS: i64 = 60;
pub(crate) const BOOTSTRAP_DIR: &str = "bootstrap";
pub(crate) const LAUNCHES_DIR: &str = "launches";
pub(crate) const READY_FILE: &str = "ready.json";
pub(crate) const EXIT_FILE: &str = "exit.json";
const BOOTSTRAP_SUFFIX: &str = ".json";
const CONSUMED_SUFFIX: &str = ".json.consumed";
const MAX_BOOTSTRAP_BYTES: u64 = 64 * 1024;
const FUTURE_SKEW_SECONDS: i64 = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BootstrapState {
    Present,
    Consumed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct BootstrapLocation {
    pub profile_dir: PathBuf,
    pub profile_id: String,
    pub state: BootstrapState,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum BootstrapLookup {
    Found(BootstrapLocation),
    Missing { profiles: Vec<PathBuf> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BootstrapRejection {
    Invalid,
    Expired,
    Consumed,
}

impl BootstrapRejection {
    pub(crate) fn reason(self) -> &'static str {
        match self {
            Self::Invalid => "bootstrap_invalid",
            Self::Expired => "bootstrap_expired",
            Self::Consumed => "bootstrap_consumed",
        }
    }

    pub(crate) fn code(self) -> i32 {
        EXIT_CONTRACT
    }
}

fn bootstrap_path(profile_dir: &Path, launch_id: &str) -> PathBuf {
    profile_dir
        .join("run")
        .join(BOOTSTRAP_DIR)
        .join(format!("{launch_id}{BOOTSTRAP_SUFFIX}"))
}

fn consumed_path(profile_dir: &Path, launch_id: &str) -> PathBuf {
    profile_dir
        .join("run")
        .join(BOOTSTRAP_DIR)
        .join(format!("{launch_id}{CONSUMED_SUFFIX}"))
}

/// Locates the one bootstrap file for `launch_id` under the profile root.
pub(crate) fn find_bootstrap(
    profiles_root: &Path,
    launch_id: &str,
) -> Result<BootstrapLookup, TestbedError> {
    if !valid_launch_id(launch_id) {
        return Err(TestbedError::new(EXIT_CONTRACT, "invalid testbed launchId"));
    }
    let entries = match fs::read_dir(profiles_root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(BootstrapLookup::Missing {
                profiles: Vec::new(),
            });
        }
        Err(_) => {
            return Err(TestbedError::new(
                EXIT_CONTRACT,
                "testbed profiles directory is not accessible",
            ));
        }
    };
    let mut profiles = Vec::new();
    let mut found = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else { continue };
        let profile_dir = entry.path();
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if !profile_rules::valid_profile_id(&name) {
            continue;
        }
        let meta = match fs::symlink_metadata(&profile_dir) {
            Ok(meta) => meta,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        profiles.push(profile_dir.clone());
        if fs::symlink_metadata(bootstrap_path(&profile_dir, launch_id)).is_ok() {
            found.push(BootstrapLocation {
                profile_dir,
                profile_id: name,
                state: BootstrapState::Present,
            });
            continue;
        }
        if fs::symlink_metadata(consumed_path(&profile_dir, launch_id)).is_ok() {
            found.push(BootstrapLocation {
                profile_dir,
                profile_id: name,
                state: BootstrapState::Consumed,
            });
        }
    }
    match found.len() {
        0 => Ok(BootstrapLookup::Missing { profiles }),
        1 => Ok(BootstrapLookup::Found(found.remove(0))),
        _ => Err(TestbedError::new(
            EXIT_CONTRACT,
            "testbed launchId matches more than one profile",
        )),
    }
}

/// Reads and validates the bootstrap record for one located profile.
pub(crate) fn read_bootstrap(
    location: &BootstrapLocation,
    launch_id: &str,
    now_seconds: i64,
    ttl_seconds: i64,
) -> Result<BootstrapRecord, BootstrapRejection> {
    if location.state == BootstrapState::Consumed {
        return Err(BootstrapRejection::Consumed);
    }
    let path = bootstrap_path(&location.profile_dir, launch_id);
    let meta = fs::symlink_metadata(&path).map_err(|_| BootstrapRejection::Invalid)?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_BOOTSTRAP_BYTES {
        return Err(BootstrapRejection::Invalid);
    }
    let text = read_text(&path, MAX_BOOTSTRAP_BYTES)
        .ok()
        .flatten()
        .ok_or(BootstrapRejection::Invalid)?;
    let record: BootstrapRecord =
        serde_json::from_str(&text).map_err(|_| BootstrapRejection::Invalid)?;
    validate_bootstrap(&record, launch_id, &location.profile_id)?;
    if bootstrap_is_expired(&record, now_seconds, ttl_seconds) {
        return Err(BootstrapRejection::Expired);
    }
    Ok(record)
}

pub(crate) fn validate_bootstrap(
    record: &BootstrapRecord,
    launch_id: &str,
    profile_id: &str,
) -> Result<(), BootstrapRejection> {
    record.validate().map_err(|_| BootstrapRejection::Invalid)?;
    if record.launch_id != launch_id {
        return Err(BootstrapRejection::Invalid);
    }
    if profile_rules::bootstrap_profile_id(&record.profile) != Some(profile_id) {
        return Err(BootstrapRejection::Invalid);
    }
    if parse_utc_timestamp(&record.created_at).is_none() {
        return Err(BootstrapRejection::Invalid);
    }
    Ok(())
}

pub(crate) fn bootstrap_is_expired(
    record: &BootstrapRecord,
    now_seconds: i64,
    ttl_seconds: i64,
) -> bool {
    let Some(created) = parse_utc_timestamp(&record.created_at) else {
        return true;
    };
    now_seconds.saturating_sub(created) > ttl_seconds
        || created > now_seconds.saturating_add(FUTURE_SKEW_SECONDS)
}

/// Atomically consumes the bootstrap file by renaming it to the consumed name.
/// Only one concurrent caller can succeed because the source disappears.
pub(crate) fn consume_bootstrap(
    location: &BootstrapLocation,
    launch_id: &str,
) -> Result<(), BootstrapRejection> {
    let from = bootstrap_path(&location.profile_dir, launch_id);
    let to = consumed_path(&location.profile_dir, launch_id);
    match fs::rename(&from, &to) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Err(BootstrapRejection::Consumed)
        }
        Err(_) => Err(BootstrapRejection::Invalid),
    }
}

fn failure_record(
    launch_id: &str,
    reason: &str,
    at: String,
) -> Result<LaunchFailureRecord, TestbedError> {
    let code = launch_failure_code(reason)
        .ok_or_else(|| TestbedError::new(EXIT_CONTRACT, "invalid launch failure reason"))?;
    let record = LaunchFailureRecord {
        contract: CONTRACT.to_owned(),
        launch_id: launch_id.to_owned(),
        ok: false,
        code,
        reason: reason.to_owned(),
        at,
    };
    record
        .validate()
        .map_err(|message| TestbedError::new(EXIT_CONTRACT, message))?;
    Ok(record)
}

pub(crate) fn write_private_atomic(
    store: &dyn ProfileStore,
    path: &Path,
    contents: &[u8],
) -> Result<(), TestbedError> {
    let parent = path
        .parent()
        .ok_or_else(|| TestbedError::internal("record path has no parent"))?;
    let temp = parent.join(format!(".record-{}.tmp", random_hex(8)?));
    let mut file = store
        .create_private_file(&temp)
        .map_err(|_| TestbedError::internal("unable to create private record"))?;
    let written = file.write_all(contents).and_then(|()| file.sync_all());
    drop(file);
    if written.is_err() {
        let _ = fs::remove_file(&temp);
        return Err(TestbedError::internal("unable to write private record"));
    }
    if fs::rename(&temp, path).is_err() {
        let _ = fs::remove_file(&temp);
        return Err(TestbedError::internal("unable to publish private record"));
    }
    store.assert_private_file(path)?;
    Ok(())
}

/// Writes `<profile>/run/launches/<launchId>.json` without touching
/// `run/exit.json` or any other profile state.
pub(crate) fn write_launch_failure(
    store: &dyn ProfileStore,
    profile_dir: &Path,
    launch_id: &str,
    reason: &str,
    at: Option<&str>,
) -> Result<(), TestbedError> {
    if !valid_launch_id(launch_id) {
        return Err(TestbedError::new(EXIT_CONTRACT, "invalid testbed launchId"));
    }
    let record = failure_record(
        launch_id,
        reason,
        at.map(str::to_owned).unwrap_or_else(now_iso8601),
    )?;
    let run_dir = profile_dir.join("run");
    store.assert_private_dir(profile_dir)?;
    if !run_dir.exists() {
        store.ensure_private_dir(&run_dir, Some(profile_dir))?;
    }
    store.assert_private_dir(&run_dir)?;
    let launches = run_dir.join(LAUNCHES_DIR);
    if !launches.exists() {
        store.ensure_private_dir(&launches, Some(&run_dir))?;
    }
    store.assert_private_dir(&launches)?;
    let mut text = serde_json::to_string(&record)
        .map_err(|_| TestbedError::internal("unable to encode launch failure record"))?;
    text.push('\n');
    write_private_atomic(
        store,
        &launches.join(format!("{launch_id}.json")),
        text.as_bytes(),
    )
}

pub(crate) fn exit_record(
    instance_id: &str,
    launch_id: Option<&str>,
    code: i32,
    reason: &str,
    at: Option<&str>,
) -> Result<ExitRecord, TestbedError> {
    let record = ExitRecord {
        contract: CONTRACT.to_owned(),
        instance_id: instance_id.to_owned(),
        launch_id: launch_id.map(str::to_owned),
        code,
        reason: reason.to_owned(),
        at: at.map(str::to_owned).unwrap_or_else(now_iso8601),
    };
    record
        .validate()
        .map_err(|message| TestbedError::internal(message))?;
    Ok(record)
}

/// Writes the owner-only `<profile>/run/exit.json` record.
pub(crate) fn write_exit_record(
    store: &dyn ProfileStore,
    run_dir: &Path,
    record: &ExitRecord,
) -> Result<(), TestbedError> {
    record
        .validate()
        .map_err(|message| TestbedError::internal(message))?;
    store.assert_private_dir(run_dir)?;
    let mut text = serde_json::to_string(record)
        .map_err(|_| TestbedError::internal("unable to encode exit record"))?;
    text.push('\n');
    write_private_atomic(store, &run_dir.join(EXIT_FILE), text.as_bytes())
}

/// Kept for tests and callers that only need the current clock in seconds.
pub(crate) fn now_seconds() -> i64 {
    unix_seconds_now()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testbed::platform::testing::TestingPlatform;
    use crate::testbed::records::now_iso8601;
    use serde_json::json;

    const LAUNCH: &str = "0123456789abcdef0123456789abcdef";

    fn setup() -> (tempfile::TempDir, TestingPlatform, PathBuf) {
        let root = tempfile::tempdir().expect("temp root");
        let platform = TestingPlatform::new(root.path());
        let profiles = root.path().join("profiles");
        platform
            .ensure_private_dir(&profiles, Some(root.path()))
            .expect("profiles dir");
        let profile = profiles.join("ephemeral-demo");
        platform
            .ensure_private_dir(&profile, Some(&profiles))
            .expect("profile dir");
        let run = profile.join("run");
        platform
            .ensure_private_dir(&run, Some(&profile))
            .expect("run dir");
        let bootstrap = run.join(BOOTSTRAP_DIR);
        platform
            .ensure_private_dir(&bootstrap, Some(&run))
            .expect("bootstrap dir");
        (root, platform, profile)
    }

    fn write_bootstrap(platform: &TestingPlatform, profile: &Path, value: &serde_json::Value) {
        let path = profile
            .join("run")
            .join(BOOTSTRAP_DIR)
            .join(format!("{LAUNCH}.json"));
        let mut file = platform.create_private_file(&path).expect("bootstrap file");
        file.write_all(value.to_string().as_bytes()).expect("write");
    }

    fn bootstrap_json(created_at: &str) -> serde_json::Value {
        json!({
            "contract": CONTRACT,
            "launchId": LAUNCH,
            "profile": "profiles/ephemeral-demo",
            "offline": true,
            "cdp": true,
            "idleTimeoutMs": 60000,
            "createdAt": created_at,
        })
    }

    #[test]
    fn locates_validates_and_consumes_bootstrap_once() {
        let (root, platform, profile) = setup();
        let now = unix_seconds_now();
        write_bootstrap(&platform, &profile, &bootstrap_json(&now_iso8601()));
        let profiles = root.path().join("profiles");
        let BootstrapLookup::Found(location) = find_bootstrap(&profiles, LAUNCH).expect("lookup")
        else {
            panic!("bootstrap must be found");
        };
        assert_eq!(location.profile_id, "ephemeral-demo");
        assert_eq!(location.state, BootstrapState::Present);
        let record = read_bootstrap(&location, LAUNCH, now, BOOTSTRAP_TTL_SECONDS).expect("valid");
        assert!(record.cdp && record.idle_timeout_ms == 60_000);
        consume_bootstrap(&location, LAUNCH).expect("consume");
        let BootstrapLookup::Found(location) =
            find_bootstrap(&profiles, LAUNCH).expect("lookup again")
        else {
            panic!("consumed bootstrap must still locate the profile");
        };
        assert_eq!(location.state, BootstrapState::Consumed);
        assert_eq!(
            read_bootstrap(&location, LAUNCH, now, BOOTSTRAP_TTL_SECONDS),
            Err(BootstrapRejection::Consumed)
        );
        assert_eq!(
            consume_bootstrap(&location, LAUNCH),
            Err(BootstrapRejection::Consumed)
        );
    }

    #[test]
    fn rejects_expired_mismatched_and_invalid_bootstraps() {
        let (root, platform, profile) = setup();
        let now = unix_seconds_now();
        let old = now - BOOTSTRAP_TTL_SECONDS - 1;
        write_bootstrap(&platform, &profile, &bootstrap_json(&format_ts(old)));
        let profiles = root.path().join("profiles");
        let BootstrapLookup::Found(location) = find_bootstrap(&profiles, LAUNCH).unwrap() else {
            panic!("found");
        };
        assert_eq!(
            read_bootstrap(&location, LAUNCH, now, BOOTSTRAP_TTL_SECONDS),
            Err(BootstrapRejection::Expired)
        );
        // A future timestamp beyond clock skew is rejected as expired.
        let future = now + FUTURE_SKEW_SECONDS + 1;
        fs::write(
            profile
                .join("run")
                .join(BOOTSTRAP_DIR)
                .join(format!("{LAUNCH}.json")),
            bootstrap_json(&format_ts(future)).to_string(),
        )
        .unwrap();
        assert_eq!(
            read_bootstrap(&location, LAUNCH, now, BOOTSTRAP_TTL_SECONDS),
            Err(BootstrapRejection::Expired)
        );
        for mutate in [
            |v: &mut serde_json::Value| v["profile"] = json!("profiles/other"),
            |v: &mut serde_json::Value| v["launchId"] = json!("f".repeat(32)),
            |v: &mut serde_json::Value| v["offline"] = json!(false),
            |v: &mut serde_json::Value| v["createdAt"] = json!("yesterday"),
        ] {
            let mut value = bootstrap_json(&now_iso8601());
            mutate(&mut value);
            fs::write(
                profile
                    .join("run")
                    .join(BOOTSTRAP_DIR)
                    .join(format!("{LAUNCH}.json")),
                value.to_string(),
            )
            .unwrap();
            assert_eq!(
                read_bootstrap(&location, LAUNCH, now, BOOTSTRAP_TTL_SECONDS),
                Err(BootstrapRejection::Invalid)
            );
        }
        assert!(find_bootstrap(&profiles, "short").is_err());
    }

    #[test]
    fn writes_per_launch_failure_without_touching_exit_record() {
        let (_root, platform, profile) = setup();
        let exit_path = profile.join("run").join(EXIT_FILE);
        fs::write(&exit_path, "owner exit\n").unwrap();
        write_launch_failure(
            &platform,
            &profile,
            LAUNCH,
            "lock_busy",
            Some("2027-01-01T00:00:00Z"),
        )
        .expect("failure record");
        let path = profile
            .join("run")
            .join(LAUNCHES_DIR)
            .join(format!("{LAUNCH}.json"));
        let record: LaunchFailureRecord =
            serde_json::from_str(&fs::read_to_string(&path).expect("read")).expect("json");
        record.validate().expect("valid");
        assert_eq!((record.code, record.reason.as_str()), (5, "lock_busy"));
        assert_eq!(fs::read_to_string(&exit_path).unwrap(), "owner exit\n");
    }

    #[test]
    fn writes_owner_exit_record_and_validates_launch_binding() {
        let (_root, platform, profile) = setup();
        let run = profile.join("run");
        let record = exit_record(
            "0123456789abcdef0123456789abcdef",
            Some(LAUNCH),
            0,
            "shutdown",
            Some("2027-01-01T00:00:00Z"),
        )
        .expect("exit record");
        write_exit_record(&platform, &run, &record).expect("write exit");
        let stored: ExitRecord =
            serde_json::from_str(&fs::read_to_string(run.join(EXIT_FILE)).unwrap()).unwrap();
        assert_eq!(stored.launch_id.as_deref(), Some(LAUNCH));
        assert_eq!(stored.reason, "shutdown");
        assert!(exit_record("short", Some(LAUNCH), 0, "shutdown", None).is_err());
        assert!(
            exit_record(
                "0123456789abcdef0123456789abcdef",
                None,
                0,
                "lock_busy",
                None
            )
            .is_err()
        );
    }

    fn format_ts(seconds: i64) -> String {
        // Reuse the shared formatter through a round trip of known timestamps
        // only in tests; compute UTC from epoch seconds.
        let days = seconds.div_euclid(86_400);
        let time = seconds.rem_euclid(86_400);
        let (year, month, day) = civil(days);
        format!(
            "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
            time / 3600,
            (time % 3600) / 60,
            time % 60
        )
    }

    fn civil(days: i64) -> (i64, u32, u32) {
        let z = days + 719_468;
        let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
        let doe = (z - era * 146_097) as u64;
        let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
        let year = yoe as i64 + era * 400;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let day = doy - (153 * mp + 2) / 5 + 1;
        let month = if mp < 10 { mp + 3 } else { mp - 9 };
        (
            if month <= 2 { year + 1 } else { year },
            month as u32,
            day as u32,
        )
    }
}
