// Testbed modes are only available on Windows. Other desktop targets reject
// the testbed arguments explicitly and keep normal startup untouched.
#[cfg_attr(
    all(not(test), not(target_os = "windows")),
    expect(dead_code, reason = "portable")
)]
#[cfg(any(test, feature = "plugin-testbed"))]
mod contract;
#[cfg_attr(
    all(not(test), not(any(target_os = "windows", target_os = "android"))),
    expect(
        dead_code,
        reason = "shared control plane is exercised by contract tests and Windows assembly"
    )
)]
#[cfg(feature = "plugin-testbed")]
mod control;
#[cfg_attr(
    all(not(test), not(any(target_os = "windows", target_os = "android"))),
    expect(
        dead_code,
        reason = "shared host surface is exercised by contract tests and Windows assembly"
    )
)]
#[cfg(any(test, feature = "plugin-testbed"))]
mod host;
#[cfg(all(
    feature = "plugin-testbed",
    any(target_os = "windows", target_os = "android")
))]
mod install;
#[cfg_attr(
    not(target_os = "android"),
    expect(
        dead_code,
        reason = "shared launch helpers are used by the Android entry point"
    )
)]
#[cfg(feature = "plugin-testbed")]
mod launch;
#[cfg_attr(
    all(not(test), not(any(target_os = "windows", target_os = "android"))),
    expect(dead_code, reason = "portable")
)]
#[cfg(feature = "plugin-testbed")]
pub(crate) mod paths;
#[cfg(feature = "plugin-testbed")]
#[cfg_attr(
    not(test),
    expect(
        dead_code,
        reason = "platform traits and launch hooks are implemented by target adapters and tested"
    )
)]
mod platform;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
mod process;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
mod profile;
#[cfg_attr(
    all(not(test), not(target_os = "windows")),
    expect(dead_code, reason = "portable")
)]
#[cfg(any(test, feature = "plugin-testbed"))]
mod profile_rules;
#[cfg_attr(
    all(not(test), not(any(target_os = "windows", target_os = "android"))),
    expect(dead_code, reason = "portable")
)]
#[cfg(any(test, feature = "plugin-testbed"))]
mod records;
#[cfg(all(
    feature = "plugin-testbed",
    any(target_os = "windows", target_os = "android")
))]
mod resolve;
#[cfg(all(feature = "plugin-testbed", any(test, not(target_os = "android"))))]
mod secrets;

#[cfg(any(test, not(target_os = "android")))]
use std::ffi::OsString;

#[cfg(feature = "plugin-testbed")]
pub(crate) use contract::CONTRACT;
#[cfg(any(test, not(target_os = "android")))]
const CLI_USAGE: &str =
    "usage: --prepare --profile <dir> | --reset-profile --profile <dir> | --profile <dir>";

#[cfg(any(test, not(target_os = "android")))]
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum CliAction {
    Prepare(OsString),
    Reset(OsString),
    Minimal(OsString),
}

#[cfg(any(test, not(target_os = "android")))]
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct CliError {
    message: &'static str,
}

#[cfg(any(test, not(target_os = "android")))]
impl CliError {
    const fn new(message: &'static str) -> Self {
        Self { message }
    }
}

#[cfg(any(test, not(target_os = "android")))]
pub(crate) fn parse_cli(
    args: impl IntoIterator<Item = OsString>,
) -> Result<Option<CliAction>, CliError> {
    let args: Vec<OsString> = args.into_iter().collect();
    let has_testbed_flag = args.iter().any(|arg| {
        arg.to_str()
            .map(|text| {
                text == "--profile"
                    || text == "--prepare"
                    || text == "--reset-profile"
                    || text.starts_with("--profile=")
            })
            .unwrap_or(false)
    });
    if !has_testbed_flag {
        // Production startup without testbed arguments is left untouched.
        return Ok(None);
    }

    let mut profile: Option<OsString> = None;
    let mut prepare = false;
    let mut reset = false;
    let mut index = 0usize;
    while index < args.len() {
        let Some(text) = args[index].to_str() else {
            return Err(CliError::new(CLI_USAGE));
        };
        match text {
            "--prepare" => {
                if prepare {
                    return Err(CliError::new("duplicate --prepare argument"));
                }
                prepare = true;
            }
            "--reset-profile" => {
                if reset {
                    return Err(CliError::new("duplicate --reset-profile argument"));
                }
                reset = true;
            }
            "--profile" => {
                if profile.is_some() {
                    return Err(CliError::new("duplicate --profile argument"));
                }
                index += 1;
                let Some(value) = args.get(index) else {
                    return Err(CliError::new("--profile requires a directory"));
                };
                let value_text = value.to_str();
                if value_text
                    .map(|value| value.trim().is_empty() || value.starts_with("--"))
                    .unwrap_or(false)
                {
                    return Err(CliError::new("--profile requires a directory"));
                }
                profile = Some(value.clone());
            }
            text if text.starts_with("--profile=") => {
                if profile.is_some() {
                    return Err(CliError::new("duplicate --profile argument"));
                }
                let value = &text["--profile=".len()..];
                if value.trim().is_empty() {
                    return Err(CliError::new("--profile requires a directory"));
                }
                profile = Some(OsString::from(value));
            }
            _ => {
                return Err(CliError::new("unknown argument for testbed profile mode"));
            }
        }
        index += 1;
    }

    if prepare && reset {
        return Err(CliError::new(
            "--prepare and --reset-profile are mutually exclusive",
        ));
    }
    let Some(profile) = profile else {
        return Err(CliError::new("--profile is required"));
    };
    if prepare {
        Ok(Some(CliAction::Prepare(profile)))
    } else if reset {
        Ok(Some(CliAction::Reset(profile)))
    } else {
        Ok(Some(CliAction::Minimal(profile)))
    }
}

#[cfg(any(test, not(target_os = "android")))]
fn parse_request(
    args: Vec<OsString>,
    env: impl Fn(&str) -> Option<OsString>,
) -> Result<Option<CliAction>, CliError> {
    let cli = parse_cli(args)?;
    let env_minimal = match env("BILIMUSIC_PLUGIN_TESTBED") {
        None => None,
        Some(value) => match value.to_str() {
            Some("") | Some("0") => None,
            Some("1") => Some(
                env("BILIMUSIC_PLUGIN_TESTBED_DATA_DIR")
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| {
                        CliError::new("BILIMUSIC_PLUGIN_TESTBED_DATA_DIR is required")
                    })?,
            ),
            _ => return Err(CliError::new("BILIMUSIC_PLUGIN_TESTBED must be 1")),
        },
    };
    match (cli, env_minimal) {
        (Some(_), Some(_)) => Err(CliError::new(
            "testbed profile arguments cannot be combined with BILIMUSIC_PLUGIN_TESTBED=1",
        )),
        (Some(action), None) => Ok(Some(action)),
        (None, Some(directory)) => Ok(Some(CliAction::Minimal(directory))),
        (None, None) => Ok(None),
    }
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
#[derive(Clone, Debug, PartialEq, Eq)]
struct MinimalConfig {
    ready_file: Option<std::path::PathBuf>,
    parent_pid: Option<u32>,
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
fn parse_minimal_config(env: impl Fn(&str) -> Option<OsString>) -> Result<MinimalConfig, CliError> {
    if let Some(contract) = env("BILIMUSIC_PLUGIN_TESTBED_CONTRACT")
        && !contract
            .to_str()
            .is_some_and(|value| matches!(value, "" | "1" | CONTRACT))
    {
        return Err(CliError::new("unsupported testbed contract version"));
    }
    if let Some(offline) = env("BILIMUSIC_PLUGIN_TESTBED_OFFLINE")
        && !matches!(offline.to_str(), Some("" | "1"))
    {
        return Err(CliError::new(
            "online testbed mode is not supported in DEV-02a1",
        ));
    }
    let ready_file = env("BILIMUSIC_PLUGIN_TESTBED_READY_FILE")
        .filter(|value| !value.is_empty())
        .map(std::path::PathBuf::from);
    let parent_pid = match env("BILIMUSIC_PLUGIN_TESTBED_PARENT_PID") {
        None => None,
        Some(value) => {
            let text = value
                .to_str()
                .map(str::trim)
                .ok_or_else(|| CliError::new("invalid testbed parent pid"))?;
            let pid: u32 = text
                .parse()
                .map_err(|_| CliError::new("invalid testbed parent pid"))?;
            if pid == 0 {
                return Err(CliError::new("invalid testbed parent pid"));
            }
            Some(pid)
        }
    };
    Ok(MinimalConfig {
        ready_file,
        parent_pid,
    })
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
enum SessionMode {
    Prepare,
    Minimal {
        parent: Option<process::ParentProcess>,
        ready_file: Option<std::path::PathBuf>,
    },
}

#[cfg(feature = "plugin-testbed")]
struct ActiveSession {
    paths: paths::ProfilePaths,
    #[cfg_attr(
        all(not(test), target_os = "android"),
        expect(dead_code, reason = "Android control owns its profile store adapter")
    )]
    store: &'static dyn platform::ProfileStore,
    minimal: bool,
    requested_exit: std::sync::atomic::AtomicI32,
    #[cfg(target_os = "windows")]
    lock: std::sync::Mutex<Option<profile::ProfileLock>>,
    #[cfg(target_os = "windows")]
    mode: SessionMode,
    #[cfg(target_os = "windows")]
    control: std::sync::Mutex<Option<control::ControlHandle>>,
    #[cfg(target_os = "android")]
    android: std::sync::Mutex<Option<platform::android::assembly::AndroidRuntime>>,
}

#[cfg(feature = "plugin-testbed")]
static SESSION: std::sync::OnceLock<ActiveSession> = std::sync::OnceLock::new();

#[cfg(any(test, not(target_os = "android")))]
pub fn run_if_requested() -> Option<i32> {
    let action = match parse_request(std::env::args_os().skip(1).collect(), |name| {
        std::env::var_os(name)
    }) {
        Ok(None) => return None,
        Ok(Some(action)) => action,
        Err(error) => {
            eprintln!("BiliMusic testbed: {}", error.message);
            return Some(2);
        }
    };
    execute(action)
}

#[cfg(all(
    feature = "plugin-testbed",
    any(target_os = "windows", target_os = "android")
))]
fn install_panic_hook() {
    std::panic::set_hook(Box::new(|_| {
        #[cfg(target_os = "windows")]
        let ready = crate::TESTBED_READY.load(std::sync::atomic::Ordering::Acquire);
        #[cfg(not(target_os = "windows"))]
        let ready = false;
        if ready {
            eprintln!("BiliMusic testbed: internal failure");
        } else {
            eprintln!("BiliMusic testbed: profile initialization failed");
        }
    }));
}

#[cfg(all(feature = "plugin-testbed", target_os = "android"))]
pub(crate) fn install_android_panic_hook() {
    install_panic_hook();
}

#[cfg(any(test, not(target_os = "android")))]
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
fn execute(action: CliAction) -> Option<i32> {
    match action {
        CliAction::Reset(directory) => {
            let context = profile::SecurityContext::from_process();
            match profile::reset_testbed_profile(std::path::Path::new(&directory), &context) {
                Ok(()) => Some(0),
                Err(error) => {
                    eprintln!("BiliMusic testbed: {}", error.message);
                    Some(error.exit_code)
                }
            }
        }
        CliAction::Prepare(directory) => {
            platform::windows::open_session(directory, SessionMode::Prepare)
        }
        CliAction::Minimal(directory) => {
            let config = match parse_minimal_config(|name| std::env::var_os(name)) {
                Ok(config) => config,
                Err(error) => {
                    eprintln!("BiliMusic testbed: {}", error.message);
                    return Some(2);
                }
            };
            // Capture the process identity before touching the profile. A PID
            // could already have been reused by the time WebView2 is ready.
            let parent = match config
                .parent_pid
                .map(process::ParentProcess::open)
                .transpose()
            {
                Ok(parent) => parent,
                Err(error) => {
                    eprintln!("BiliMusic testbed: {}", error.message);
                    return Some(error.exit_code);
                }
            };
            platform::windows::open_session(
                directory,
                SessionMode::Minimal {
                    parent,
                    ready_file: config.ready_file,
                },
            )
        }
    }
}

#[cfg(any(test, not(target_os = "android")))]
#[cfg(all(feature = "plugin-testbed", not(target_os = "windows")))]
fn execute(action: CliAction) -> Option<i32> {
    let _ = action;
    // Unsupported platforms reject the testbed mode outright instead of
    // falling through to the normal application startup.
    eprintln!("BiliMusic testbed: testbed profile mode is only supported on Windows");
    Some(2)
}

#[cfg(any(test, not(target_os = "android")))]
#[cfg(not(feature = "plugin-testbed"))]
fn execute(action: CliAction) -> Option<i32> {
    let _ = action;
    eprintln!("BiliMusic testbed: profile and testbed options are not supported by this build");
    Some(2)
}

pub fn is_active() -> bool {
    #[cfg(feature = "plugin-testbed")]
    {
        SESSION.get().is_some()
    }
    #[cfg(not(feature = "plugin-testbed"))]
    {
        false
    }
}

#[cfg_attr(
    not(feature = "plugin-testbed"),
    expect(dead_code, reason = "only called by the feature-gated testbed wiring")
)]
pub fn is_minimal() -> bool {
    #[cfg(feature = "plugin-testbed")]
    {
        SESSION.get().is_some_and(|session| session.minimal)
    }
    #[cfg(not(feature = "plugin-testbed"))]
    {
        false
    }
}

/// Terminates the process with the testbed exit code. On Android libc `exit`
/// runs C++ static destructors while the ART runtime is still active and
/// aborts with a mutex crash; `_exit` lets ActivityManager relaunch the top
/// Activity forever. The Kotlin launch helper removes the task and stops the
/// process instead.
#[cfg(all(
    feature = "plugin-testbed",
    any(target_os = "windows", target_os = "android")
))]
pub(crate) fn exit_process(code: i32) -> ! {
    #[cfg(target_os = "android")]
    {
        platform::android::finish_and_exit(code)
    }
    #[cfg(not(target_os = "android"))]
    {
        std::process::exit(code)
    }
}

#[cfg(all(
    feature = "plugin-testbed",
    any(target_os = "windows", target_os = "android")
))]
pub(crate) fn request_exit(code: i32) {
    if let Some(session) = SESSION.get() {
        let _ = session.requested_exit.compare_exchange(
            0,
            code,
            std::sync::atomic::Ordering::AcqRel,
            std::sync::atomic::Ordering::Acquire,
        );
    }
}

#[cfg_attr(
    any(
        not(feature = "plugin-testbed"),
        not(any(target_os = "windows", target_os = "android"))
    ),
    expect(dead_code, reason = "called by Windows testbed runtime exit wiring")
)]
#[cfg(any(test, not(target_os = "android")))]
pub fn final_exit_code(reported: i32) -> i32 {
    #[cfg(feature = "plugin-testbed")]
    if let Some(session) = SESSION.get() {
        let requested = session
            .requested_exit
            .load(std::sync::atomic::Ordering::Acquire);
        if requested != 0 {
            return requested;
        }
    }
    reported
}

#[cfg(all(feature = "plugin-testbed", target_os = "android"))]
pub(crate) use platform::android::{apply_tauri_directories, start_minimal};
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
pub(crate) use platform::windows::{apply_tauri_directories, start_minimal};

#[cfg(all(feature = "plugin-testbed", target_os = "android"))]
pub(crate) fn prepare_android_launch() -> Option<i32> {
    platform::android::prepare_cold_launch()
}

#[cfg(all(feature = "plugin-testbed", target_os = "android"))]
pub(crate) fn android_record_launch(launch_id: &str, package_name: &str, data_dir: &str) {
    platform::android::record_launch(launch_id, package_name, data_dir);
}

#[cfg(all(feature = "plugin-testbed", target_os = "android"))]
pub(crate) fn android_deliver_launch(launch_id: &str, package_name: &str, data_dir: &str) {
    platform::android::deliver_launch(launch_id, package_name, data_dir);
}

#[cfg(all(feature = "plugin-testbed", target_os = "android"))]
pub(crate) fn runtime_identifier() -> Option<String> {
    platform::android::assembly::runtime_identifier()
}

#[cfg_attr(
    any(
        not(feature = "plugin-testbed"),
        not(any(target_os = "windows", target_os = "android"))
    ),
    expect(dead_code, reason = "called by testbed runtime ready wiring")
)]
pub fn mark_ready() -> Result<(), &'static str> {
    #[cfg(feature = "plugin-testbed")]
    if SESSION.get().is_some() {
        #[cfg(target_os = "windows")]
        {
            let session = SESSION.get().expect("checked above");
            let guard = session
                .control
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(handle) = guard.as_ref() {
                return handle.mark_ready().map_err(|error| error.message);
            }
        }
        #[cfg(target_os = "android")]
        {
            return platform::android::mark_ready_android();
        }
    }
    Ok(())
}

#[cfg(all(feature = "plugin-testbed", any(test, not(target_os = "android"))))]
pub(crate) fn check_file_picker(active: bool) -> Result<(), crate::interface::error::CommandError> {
    if active {
        return Err(crate::interface::error::CommandError::new(
            "provider_error",
            "集成测试配置不打开文件选择",
            false,
        ));
    }
    Ok(())
}

#[cfg(feature = "plugin-testbed")]
#[cfg_attr(
    not(any(target_os = "windows", target_os = "android")),
    expect(dead_code, reason = "called by testbed runtime lifecycle wiring")
)]
pub fn release_session() {
    if let Some(session) = SESSION.get() {
        #[cfg(target_os = "windows")]
        {
            if let Some(handle) = session
                .control
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take()
            {
                handle.stop();
            }
            if let Some(mut lock) = session
                .lock
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take()
            {
                lock.release();
            }
        }
        #[cfg(target_os = "android")]
        {
            platform::android::release_android_session(session);
        }
        #[cfg(not(any(target_os = "windows", target_os = "android")))]
        let _ = session;
    }
}

#[cfg(any(test, not(target_os = "android")))]
pub fn temp_dir() -> Option<std::path::PathBuf> {
    #[cfg(feature = "plugin-testbed")]
    {
        SESSION.get().map(|session| session.paths.temp.clone())
    }
    #[cfg(not(feature = "plugin-testbed"))]
    {
        None
    }
}

#[cfg(all(feature = "plugin-testbed", any(test, not(target_os = "android"))))]
fn secret_store() -> Result<
    (
        &'static dyn platform::ProfileStore,
        &'static std::path::Path,
    ),
    (),
> {
    let session = SESSION.get().ok_or(())?;
    Ok((session.store, session.paths.secrets.as_path()))
}

#[cfg(all(feature = "plugin-testbed", any(test, not(target_os = "android"))))]
pub fn secret_read(service: &str, key: &str) -> Result<Option<String>, ()> {
    let (store, secrets_dir) = secret_store()?;
    secrets::secret_read(store, secrets_dir, service, key).map_err(|_| ())
}

#[cfg(all(feature = "plugin-testbed", any(test, not(target_os = "android"))))]
pub fn secret_set(service: &str, key: &str, value: &str) -> Result<(), ()> {
    let (store, secrets_dir) = secret_store()?;
    secrets::secret_set(store, secrets_dir, service, key, value).map_err(|_| ())
}

#[cfg(all(feature = "plugin-testbed", any(test, not(target_os = "android"))))]
pub fn secret_delete(service: &str, key: &str) -> Result<(), ()> {
    let (store, secrets_dir) = secret_store()?;
    secrets::secret_delete(store, secrets_dir, service, key).map_err(|_| ())
}

/// Creates a temporary root with owner-only mode on Unix so test profile
/// stores can validate it as a private parent directory.
#[cfg(all(test, feature = "plugin-testbed"))]
pub(crate) fn private_tempdir() -> tempfile::TempDir {
    let dir = tempfile::tempdir().expect("temp dir");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700))
            .expect("private temp dir");
    }
    dir
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "plugin-testbed")]
    #[test]
    fn file_import_requires_a_normal_profile() {
        assert!(check_file_picker(false).is_ok());
        let error = check_file_picker(true).expect_err("dialog plugin is absent in testbed");
        assert_eq!(error.code, "provider_error");
        assert!(!error.retryable);
    }

    #[cfg(feature = "plugin-testbed")]
    #[test]
    fn secret_entry_points_require_an_active_session() {
        assert_eq!(secret_read("app.bilimusic.plugins", "key"), Err(()));
        assert_eq!(secret_set("app.bilimusic.plugins", "key", "value"), Err(()));
        assert_eq!(secret_delete("app.bilimusic.plugins", "key"), Err(()));
    }

    fn args(values: &[&str]) -> Vec<OsString> {
        values.iter().map(OsString::from).collect()
    }

    fn env<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<OsString> + 'a {
        move |name| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| OsString::from(value))
        }
    }

    #[test]
    fn absent_and_unknown_non_testbed_arguments_preserve_production_startup() {
        assert_eq!(parse_cli(args(&[])).expect("empty"), None);
        assert_eq!(parse_cli(args(&["--debug"])).expect("unknown"), None);
    }

    #[test]
    fn parses_prepare_reset_minimal_and_rejects_bad_combinations() {
        assert_eq!(
            parse_cli(args(&["--profile", "C:/tmp/p", "--prepare"])).expect("prepare"),
            Some(CliAction::Prepare(OsString::from("C:/tmp/p")))
        );
        assert_eq!(
            parse_cli(args(&["--reset-profile", "--profile=C:/tmp/p"])).expect("reset"),
            Some(CliAction::Reset(OsString::from("C:/tmp/p")))
        );
        assert_eq!(
            parse_cli(args(&["--profile", "C:/tmp/p"])).expect("minimal"),
            Some(CliAction::Minimal(OsString::from("C:/tmp/p")))
        );
        for invalid in [
            vec!["--prepare"],
            vec!["--reset-profile"],
            vec!["--profile"],
            vec!["--profile", "--prepare"],
            vec!["--profile="],
            vec!["--prepare", "--profile", "p", "--reset-profile"],
            vec!["--prepare", "--prepare", "--profile", "p"],
            vec!["--profile", "a", "--profile", "b", "--prepare"],
            vec!["--profile", "p", "--prepare", "--unknown"],
        ] {
            assert!(parse_cli(args(&invalid)).is_err(), "{invalid:?}");
        }
    }

    #[test]
    fn environment_opt_in_requires_data_dir_and_does_not_combine_with_cli() {
        assert_eq!(
            parse_request(
                args(&[]),
                env(&[
                    ("BILIMUSIC_PLUGIN_TESTBED", "1"),
                    ("BILIMUSIC_PLUGIN_TESTBED_DATA_DIR", "p")
                ])
            )
            .expect("env minimal"),
            Some(CliAction::Minimal(OsString::from("p")))
        );
        assert!(parse_request(args(&[]), env(&[("BILIMUSIC_PLUGIN_TESTBED", "1")])).is_err());
        assert!(
            parse_request(
                args(&["--profile", "p"]),
                env(&[
                    ("BILIMUSIC_PLUGIN_TESTBED", "1"),
                    ("BILIMUSIC_PLUGIN_TESTBED_DATA_DIR", "p")
                ])
            )
            .is_err()
        );
        assert_eq!(
            parse_request(args(&[]), env(&[("BILIMUSIC_PLUGIN_TESTBED", "0")])).expect("off"),
            None
        );
        assert!(parse_request(args(&[]), env(&[("BILIMUSIC_PLUGIN_TESTBED", "yes")])).is_err());
    }

    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    #[test]
    fn minimal_environment_validates_contract_offline_and_parent_pid() {
        assert_eq!(
            parse_minimal_config(env(&[])).expect("defaults"),
            MinimalConfig {
                ready_file: None,
                parent_pid: None,
            }
        );
        assert_eq!(
            parse_minimal_config(env(&[
                (
                    "BILIMUSIC_PLUGIN_TESTBED_CONTRACT",
                    "bilimusic.plugin-testbed/1"
                ),
                ("BILIMUSIC_PLUGIN_TESTBED_OFFLINE", "1"),
                ("BILIMUSIC_PLUGIN_TESTBED_READY_FILE", "ready.json"),
                ("BILIMUSIC_PLUGIN_TESTBED_PARENT_PID", "42"),
            ]))
            .expect("valid"),
            MinimalConfig {
                ready_file: Some(std::path::PathBuf::from("ready.json")),
                parent_pid: Some(42),
            }
        );
        assert_eq!(
            parse_minimal_config(env(&[("BILIMUSIC_PLUGIN_TESTBED_READY_FILE", "")]))
                .expect("empty ready file"),
            MinimalConfig {
                ready_file: None,
                parent_pid: None,
            }
        );
        assert!(parse_minimal_config(env(&[("BILIMUSIC_PLUGIN_TESTBED_CONTRACT", "2")])).is_err());
        assert!(parse_minimal_config(env(&[("BILIMUSIC_PLUGIN_TESTBED_OFFLINE", "0")])).is_err());
        assert!(
            parse_minimal_config(env(&[("BILIMUSIC_PLUGIN_TESTBED_PARENT_PID", "0")])).is_err()
        );
        assert!(
            parse_minimal_config(env(&[("BILIMUSIC_PLUGIN_TESTBED_PARENT_PID", "x")])).is_err()
        );
    }

    #[cfg(all(feature = "plugin-testbed", not(target_os = "windows")))]
    #[test]
    fn rejects_testbed_mode_on_unsupported_platforms() {
        for action in [
            CliAction::Prepare(OsString::from("profile")),
            CliAction::Reset(OsString::from("profile")),
            CliAction::Minimal(OsString::from("profile")),
        ] {
            assert_eq!(execute(action), Some(2));
        }
        assert!(!is_active());
        assert!(!is_minimal());
        assert!(temp_dir().is_none());
    }
}
