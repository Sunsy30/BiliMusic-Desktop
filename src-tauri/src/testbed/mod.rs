// Slice A only enables the testbed profile on Windows. Other desktop targets
// reject the testbed arguments explicitly below and keep the normal startup
// path available without compiling the profile implementation.
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
pub(crate) mod paths;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
mod profile;
#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
mod secrets;

use std::ffi::OsString;

const CLI_USAGE: &str = "usage: --prepare --profile <dir> | --reset-profile --profile <dir>";

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum CliAction {
    Prepare(OsString),
    Reset(OsString),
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
        Err(CliError::new(
            "standalone --profile is not supported; use --prepare or --reset-profile",
        ))
    }
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
struct ActiveSession {
    paths: paths::ProfilePaths,
    lock: std::sync::Mutex<Option<profile::ProfileLock>>,
}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
static SESSION: std::sync::OnceLock<ActiveSession> = std::sync::OnceLock::new();

pub fn run_if_requested() -> Option<i32> {
    let action = match parse_cli(std::env::args_os().skip(1)) {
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
            let context = profile::SecurityContext::from_process();
            match profile::open_testbed_profile(std::path::Path::new(&directory), &context) {
                Ok(session) => {
                    let profile::ProfileSession {
                        paths,
                        lock,
                        marker: _,
                    } = session;
                    let mut lock = lock;
                    if let Err(error) = profile::prepare_webview_data_directory(&paths) {
                        lock.release();
                        eprintln!("BiliMusic testbed: {}", error.message);
                        return Some(error.exit_code);
                    }
                    let active = ActiveSession {
                        paths,
                        lock: std::sync::Mutex::new(Some(lock)),
                    };
                    match SESSION.set(active) {
                        // Continue into the normal Tauri startup with the
                        // isolated profile session active.
                        Ok(()) => {
                            std::panic::set_hook(Box::new(|_| {
                                let ready =
                                    crate::TESTBED_READY.load(std::sync::atomic::Ordering::Acquire);
                                if ready {
                                    eprintln!("BiliMusic testbed: internal failure");
                                } else {
                                    eprintln!("BiliMusic testbed: profile initialization failed");
                                }
                            }));
                            None
                        }
                        Err(active) => {
                            if let Ok(mut guard) = active.lock.lock()
                                && let Some(mut lock) = guard.take()
                            {
                                lock.release();
                            }
                            eprintln!("BiliMusic testbed: internal initialization error");
                            Some(4)
                        }
                    }
                }
                Err(error) => {
                    eprintln!("BiliMusic testbed: {}", error.message);
                    Some(error.exit_code)
                }
            }
        }
    }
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
    if let Some(session) = SESSION.get()
        && let Ok(mut guard) = session.lock.lock()
        && let Some(mut lock) = guard.take()
    {
        lock.release();
    }
}

#[cfg(all(feature = "plugin-testbed", not(target_os = "windows")))]
pub fn release_session() {}

#[cfg(all(feature = "plugin-testbed", target_os = "windows"))]
pub fn apply_tauri_directories<R: tauri::Runtime>(context: &mut tauri::Context<R>) {
    if let Some(session) = SESSION.get() {
        use tauri::utils::config::{AppDirectoriesOverride, AppDirectoryOverrides};
        let paths = &session.paths;
        context.config_mut().app.app_directories_override =
            Some(AppDirectoriesOverride::Directories(AppDirectoryOverrides {
                config: Some(paths.config.clone()),
                data: Some(paths.data.clone()),
                local_data: Some(paths.webview.clone()),
                cache: Some(paths.cache.clone()),
                log: Some(paths.logs.clone()),
            }));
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

    #[test]
    fn absent_and_unknown_non_testbed_arguments_preserve_production_startup() {
        assert_eq!(parse_cli(args(&[])).expect("empty"), None);
        assert_eq!(parse_cli(args(&["--debug"])).expect("unknown"), None);
    }

    #[test]
    fn parses_prepare_and_reset_and_rejects_bad_combinations() {
        assert_eq!(
            parse_cli(args(&["--profile", "C:/tmp/p", "--prepare"])).expect("prepare"),
            Some(CliAction::Prepare(OsString::from("C:/tmp/p")))
        );
        assert_eq!(
            parse_cli(args(&["--reset-profile", "--profile=C:/tmp/p"])).expect("reset"),
            Some(CliAction::Reset(OsString::from("C:/tmp/p")))
        );
        for invalid in [
            vec!["--prepare"],
            vec!["--reset-profile"],
            vec!["--profile", "p"],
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

    #[cfg(all(feature = "plugin-testbed", not(target_os = "windows")))]
    #[test]
    fn rejects_testbed_mode_on_unsupported_platforms() {
        for action in [
            CliAction::Prepare(OsString::from("profile")),
            CliAction::Reset(OsString::from("profile")),
        ] {
            assert_eq!(execute(action), Some(2));
        }
        assert!(!is_active());
        assert!(temp_dir().is_none());
    }
}
