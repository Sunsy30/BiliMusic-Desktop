// Testbed modes are only available on Windows. Other desktop targets reject
// the testbed arguments explicitly and keep normal startup untouched.
#[cfg(any(test, all(feature = "plugin-testbed", target_os = "windows")))]
mod contract;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
mod control;
#[cfg(any(test, all(feature = "plugin-testbed", target_os = "windows")))]
mod frontend;
#[cfg(any(test, all(feature = "plugin-testbed", target_os = "windows")))]
mod host;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
mod install;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
pub(crate) mod paths;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
mod process;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
mod profile;
#[cfg(any(test, all(feature = "plugin-testbed", target_os = "windows")))]
mod records;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
mod resolve;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
mod secrets;

use std::ffi::OsString;

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
pub(crate) use contract::CONTRACT;
const CLI_USAGE: &str =
    "usage: --prepare --profile <dir> | --reset-profile --profile <dir> | --profile <dir>";

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum CliAction {
    Prepare(OsString),
    Reset(OsString),
    Minimal(OsString),
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct CliError {
    message: &'static str,
}

impl CliError {
    const fn new(message: &'static str) -> Self {
        Self { message }
    }
}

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

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
struct ActiveSession {
    paths: paths::ProfilePaths,
    lock: std::sync::Mutex<Option<profile::ProfileLock>>,
    mode: SessionMode,
    control: std::sync::Mutex<Option<control::ControlHandle>>,
    requested_exit: std::sync::atomic::AtomicI32,
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
static SESSION: std::sync::OnceLock<ActiveSession> = std::sync::OnceLock::new();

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

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
fn install_panic_hook() {
    std::panic::set_hook(Box::new(|_| {
        let ready = crate::TESTBED_READY.load(std::sync::atomic::Ordering::Acquire);
        if ready {
            eprintln!("BiliMusic testbed: internal failure");
        } else {
            eprintln!("BiliMusic testbed: profile initialization failed");
        }
    }));
}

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
        CliAction::Prepare(directory) => open_session(directory, SessionMode::Prepare),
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
            open_session(
                directory,
                SessionMode::Minimal {
                    parent,
                    ready_file: config.ready_file,
                },
            )
        }
    }
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
fn open_session(directory: OsString, mode: SessionMode) -> Option<i32> {
    let context = profile::SecurityContext::from_process();
    let session = match profile::open_testbed_profile(std::path::Path::new(&directory), &context) {
        Ok(session) => session,
        Err(error) => {
            eprintln!("BiliMusic testbed: {}", error.message);
            return Some(error.exit_code);
        }
    };
    // ProfileLock releases its own metadata and OS lock on drop, including
    // every early return before ownership passes to SESSION.
    if let Err(error) = profile::prepare_webview_data_directory(&session.paths) {
        eprintln!("BiliMusic testbed: {}", error.message);
        return Some(error.exit_code);
    }
    if matches!(mode, SessionMode::Minimal { .. })
        && let Err(error) = process::contain_process_tree()
    {
        eprintln!("BiliMusic testbed: {}", error.message);
        return Some(error.exit_code);
    }
    let active = ActiveSession {
        paths: session.paths,
        lock: std::sync::Mutex::new(Some(session.lock)),
        mode,
        control: std::sync::Mutex::new(None),
        requested_exit: std::sync::atomic::AtomicI32::new(0),
    };
    if SESSION.set(active).is_err() {
        eprintln!("BiliMusic testbed: internal initialization error");
        return Some(profile::EXIT_INTERNAL);
    }
    install_panic_hook();
    None
}

#[cfg(all(feature = "plugin-testbed", not(target_os = "windows")))]
fn execute(action: CliAction) -> Option<i32> {
    let _ = action;
    // Unsupported platforms reject the testbed mode outright instead of
    // falling through to the normal application startup.
    eprintln!("BiliMusic testbed: testbed profile mode is only supported on Windows");
    Some(2)
}

#[cfg(not(feature = "plugin-testbed"))]
fn execute(action: CliAction) -> Option<i32> {
    let _ = action;
    eprintln!("BiliMusic testbed: profile and testbed options are not supported by this build");
    Some(2)
}

pub fn is_active() -> bool {
    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    {
        SESSION.get().is_some()
    }
    #[cfg(not(all(feature = "plugin-testbed", target_os = "windows")))]
    {
        false
    }
}

#[cfg_attr(not(feature = "plugin-testbed"), allow(dead_code))]
pub fn is_minimal() -> bool {
    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    {
        SESSION
            .get()
            .is_some_and(|session| matches!(session.mode, SessionMode::Minimal { .. }))
    }
    #[cfg(not(all(feature = "plugin-testbed", target_os = "windows")))]
    {
        false
    }
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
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

#[cfg_attr(not(feature = "plugin-testbed"), allow(dead_code))]
pub fn final_exit_code(reported: i32) -> i32 {
    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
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

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
pub fn start_minimal(app: &tauri::AppHandle) -> Result<(), i32> {
    let Some(session) = SESSION.get() else {
        return Ok(());
    };
    let SessionMode::Minimal { parent, ready_file } = &session.mode else {
        return Ok(());
    };
    if let Some(parent) = parent
        && !parent.is_alive().map_err(|error| error.exit_code)?
    {
        return Err(process::EXIT_PARENT_GONE);
    }
    let host_version = app.package_info().version.to_string();
    let identifier = app.config().identifier.clone();
    let fatal_app = app.clone();
    let shutdown_app = app.clone();
    let handle = control::start(
        &session.paths,
        &host_version,
        &identifier,
        control::ControlHost {
            ready_file: ready_file.clone(),
            host: Some(host::TestbedHost::app(app.clone())),
        },
        move || {
            request_exit(profile::EXIT_INTERNAL);
            fatal_app.exit(profile::EXIT_INTERNAL);
        },
        move |code| {
            request_exit(code);
            shutdown_app.exit(code);
        },
    )
    .map_err(|error| {
        eprintln!("BiliMusic testbed: {}", error.message);
        error.exit_code
    })?;
    let cancel = handle.cancellation();
    *session
        .control
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(handle);
    if let Some(parent) = parent {
        spawn_parent_monitor(app.clone(), parent, cancel);
    }
    Ok(())
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
fn spawn_parent_monitor(
    app: tauri::AppHandle,
    parent: &'static process::ParentProcess,
    cancel: tokio_util::sync::CancellationToken,
) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_millis(250));
        loop {
            tokio::select! {
                biased;
                () = cancel.cancelled() => break,
                _ = interval.tick() => {}
            }
            let code = match parent.is_alive() {
                Ok(true) => continue,
                Ok(false) => process::EXIT_PARENT_GONE,
                Err(error) => {
                    eprintln!("BiliMusic testbed: {}", error.message);
                    error.exit_code
                }
            };
            request_exit(code);
            app.exit(code);
            break;
        }
    });
}

#[cfg(not(all(feature = "plugin-testbed", target_os = "windows")))]
#[cfg_attr(not(feature = "plugin-testbed"), allow(dead_code))]
pub fn start_minimal(_app: &tauri::AppHandle) -> Result<(), i32> {
    Ok(())
}

#[cfg_attr(not(feature = "plugin-testbed"), allow(dead_code))]
pub fn mark_ready() -> Result<(), &'static str> {
    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    if let Some(session) = SESSION.get() {
        let guard = session
            .control
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(handle) = guard.as_ref() {
            return handle.mark_ready().map_err(|error| error.message);
        }
    }
    Ok(())
}

#[cfg(feature = "plugin-testbed")]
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

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
pub fn release_session() {
    if let Some(session) = SESSION.get() {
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
}

#[cfg(all(feature = "plugin-testbed", not(target_os = "windows")))]
pub fn release_session() {}

/// Preflight the visible frontend source before Tauri creates the main window.
///
/// Only `--prepare` shows the main window; minimal control sessions load
/// about:blank and skip this check.
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
pub fn preflight_visible_frontend<R: tauri::Runtime>(
    context: &tauri::Context<R>,
) -> Result<(), i32> {
    let Some(session) = SESSION.get() else {
        return Ok(());
    };
    if !matches!(session.mode, SessionMode::Prepare) {
        return Ok(());
    }
    let embedded = context
        .assets()
        .get(&tauri::utils::assets::AssetKey::from("index.html"))
        .is_some_and(|bytes| !bytes.is_empty());
    let dev_url = context
        .config()
        .build
        .dev_url
        .as_ref()
        .map(|url| url.as_str());
    frontend::preflight(tauri::is_dev(), dev_url, embedded).map_err(|failure| {
        eprintln!("BiliMusic testbed: {}", failure.message());
        failure.exit_code()
    })
}

#[cfg(all(feature = "plugin-testbed", not(target_os = "windows")))]
pub fn preflight_visible_frontend<R: tauri::Runtime>(
    _context: &tauri::Context<R>,
) -> Result<(), i32> {
    Ok(())
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
pub fn apply_tauri_directories<R: tauri::Runtime>(context: &mut tauri::Context<R>) {
    if let Some(session) = SESSION.get() {
        use tauri::utils::config::{AppDirectoriesOverride, AppDirectoryOverrides};
        let paths = &session.paths;
        let minimal = matches!(session.mode, SessionMode::Minimal { .. });
        let config = context.config_mut();
        config.app.app_directories_override =
            Some(AppDirectoriesOverride::Directories(AppDirectoryOverrides {
                config: Some(paths.config.clone()),
                data: Some(paths.data.clone()),
                local_data: Some(paths.webview.clone()),
                cache: Some(paths.cache.clone()),
                log: Some(paths.logs.clone()),
            }));
        if minimal {
            let blank: tauri::Url = "about:blank".parse().expect("valid about:blank URL");
            for window in &mut config.app.windows {
                window.visible = false;
                window.url = tauri::WebviewUrl::External(blank.clone());
            }
        }
    }
}

#[cfg(all(feature = "plugin-testbed", not(target_os = "windows")))]
pub fn apply_tauri_directories<R: tauri::Runtime>(_context: &mut tauri::Context<R>) {}

pub fn temp_dir() -> Option<std::path::PathBuf> {
    #[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
    {
        SESSION.get().map(|session| session.paths.temp.clone())
    }
    #[cfg(not(all(feature = "plugin-testbed", target_os = "windows")))]
    {
        None
    }
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
fn secret_store() -> Result<&'static std::path::Path, ()> {
    SESSION
        .get()
        .map(|session| session.paths.secrets.as_path())
        .ok_or(())
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
pub fn secret_read(service: &str, key: &str) -> Result<Option<String>, ()> {
    secrets::secret_read(secret_store()?, service, key).map_err(|_| ())
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
pub fn secret_set(service: &str, key: &str, value: &str) -> Result<(), ()> {
    secrets::secret_set(secret_store()?, service, key, value).map_err(|_| ())
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
pub fn secret_delete(service: &str, key: &str) -> Result<(), ()> {
    secrets::secret_delete(secret_store()?, service, key).map_err(|_| ())
}

#[cfg(all(feature = "plugin-testbed", not(target_os = "windows")))]
pub fn secret_read(_service: &str, _key: &str) -> Result<Option<String>, ()> {
    Err(())
}

#[cfg(all(feature = "plugin-testbed", not(target_os = "windows")))]
pub fn secret_set(_service: &str, _key: &str, _value: &str) -> Result<(), ()> {
    Err(())
}

#[cfg(all(feature = "plugin-testbed", not(target_os = "windows")))]
pub fn secret_delete(_service: &str, _key: &str) -> Result<(), ()> {
    Err(())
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
