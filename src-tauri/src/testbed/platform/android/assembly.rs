//! Android launch entry, bootstrap consumption and minimal session assembly.

use super::super::super::{
    ActiveSession, SESSION,
    contract::{
        BootstrapRecord, BoxFuture, Capabilities, EXIT_CONTRACT, EXIT_INIT, EXIT_INTERNAL,
        EXIT_LOCK_BUSY, FrontendDescriptor, FrontendTransport,
    },
    control,
    host::{HostSurface, TestbedHost, TestbedRegistry},
    launch::{
        self, BOOTSTRAP_TTL_SECONDS, BootstrapLookup, consume_bootstrap, find_bootstrap,
        read_bootstrap,
    },
    paths::ProfilePaths,
    records::TestbedError,
};
use super::super::{ProfileLockGuard, ProfileStore};
use super::{AndroidPlatform, store};
use crate::infrastructure::plugins::{
    InstallPlan, PlanConsent, PluginError, PluginRegistry, TestbedOverlayError, TestbedOverlayUndo,
    TestbedSelectionError,
};
use semver::{Version, VersionReq};
use serde_json::Value;
use std::{
    collections::BTreeSet,
    ffi::OsStr,
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use tauri::Manager;

/// Minimal testbed mode has no frontend and no plugin page to debug.
const MINIMAL_PLUGIN_PAGE_CDP: bool = false;

#[derive(Clone, Debug)]
struct LaunchContext {
    launch_id: String,
    package_name: String,
    data_dir: String,
}

struct LaunchState {
    pending: Option<LaunchContext>,
    started: bool,
    cold_active: bool,
}

static LAUNCH_STATE: Mutex<LaunchState> = Mutex::new(LaunchState {
    pending: None,
    started: false,
    cold_active: false,
});
static INVALID_LAUNCH_REQUEST: AtomicBool = AtomicBool::new(false);

pub(crate) struct AndroidRuntime {
    launch_id: String,
    instance_id: Option<String>,
    cdp: bool,
    idle_timeout_ms: u64,
    ready: bool,
    exit_written: bool,
    control: Option<control::ControlHandle>,
    profile_lock: Option<Box<dyn ProfileLockGuard>>,
    app_lock: Option<store::AppLock>,
}

/// Finishes the current Activity and stops the process through the Kotlin
/// launch helper. Called only for debug testbed launches; the helper always
/// stores the Activity before `run()` starts, so the callback is available.
pub(crate) fn finish_and_exit(code: i32) -> ! {
    if let Some((vm, class)) = crate::testbed_android_bridge::exit_target()
        && let Ok(mut env) = vm.attach_current_thread()
        && env
            .call_static_method(
                class,
                "finishAndExit",
                "(I)V",
                &[jni::objects::JValue::Int(code)],
            )
            .is_ok()
    {
        loop {
            std::thread::park();
        }
    }
    unsafe extern "C" {
        fn _exit(status: i32) -> !;
    }
    unsafe { _exit(code) }
}

pub(crate) fn record_launch(launch_id: &str, package_name: &str, data_dir: &str) {
    let context = LaunchContext {
        launch_id: launch_id.to_owned(),
        package_name: package_name.to_owned(),
        data_dir: data_dir.to_owned(),
    };
    let hot = {
        let mut state = LAUNCH_STATE
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if state.started {
            true
        } else {
            state.pending = Some(context.clone());
            false
        }
    };
    if hot {
        handle_hot_launch(context);
    }
}

pub(crate) fn deliver_launch(launch_id: &str, package_name: &str, data_dir: &str) {
    record_launch(launch_id, package_name, data_dir);
}

/// Called once at the top of the Android Rust entry point. Returns an exit
/// code when a requested testbed launch was rejected before the session
/// started; `None` lets startup continue (normal app without launchId, or a
/// prepared minimal testbed session).
pub(crate) fn prepare_cold_launch() -> Option<i32> {
    let (pending, invalid) = {
        let mut state = LAUNCH_STATE
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.started = true;
        if state.pending.is_some() {
            state.cold_active = true;
        }
        (
            state.pending.take(),
            INVALID_LAUNCH_REQUEST.swap(false, Ordering::AcqRel),
        )
    };
    if let Some(context) = pending {
        let result = cold_attempt(&context);
        {
            let mut state = LAUNCH_STATE
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            state.cold_active = false;
        }
        match result {
            Ok(()) => None,
            Err(code) => Some(code),
        }
    } else if invalid {
        eprintln!("BiliMusic testbed: invalid launch request");
        Some(EXIT_CONTRACT)
    } else {
        None
    }
}

fn write_failure(profile_dir: &Path, launch_id: &str, reason: &str) {
    let store = AndroidPlatform::new();
    if crate::testbed::launch::write_launch_failure(&store, profile_dir, launch_id, reason, None)
        .is_err()
    {
        eprintln!("BiliMusic testbed: unable to write launch failure record");
    }
}

fn validate_and_consume(
    profiles_root: &Path,
    launch_id: &str,
) -> Result<(PathBuf, BootstrapRecord), i32> {
    let lookup = match find_bootstrap(profiles_root, launch_id) {
        Ok(lookup) => lookup,
        Err(error) => {
            eprintln!("BiliMusic testbed: {}", error.message);
            return Err(error.exit_code);
        }
    };
    let location = match lookup {
        BootstrapLookup::Found(location) => location,
        BootstrapLookup::Missing { profiles } => {
            for profile in profiles {
                write_failure(&profile, launch_id, "bootstrap_invalid");
            }
            return Err(EXIT_CONTRACT);
        }
    };
    let now = launch::now_seconds();
    let record = match read_bootstrap(&location, launch_id, now, BOOTSTRAP_TTL_SECONDS) {
        Ok(record) => record,
        Err(rejection) => {
            write_failure(&location.profile_dir, launch_id, rejection.reason());
            return Err(rejection.code());
        }
    };
    if let Err(rejection) = consume_bootstrap(&location, launch_id) {
        write_failure(&location.profile_dir, launch_id, rejection.reason());
        return Err(rejection.code());
    }
    Ok((location.profile_dir, record))
}

fn safe_remove(path: &Path) -> Result<(), TestbedError> {
    let meta = fs::symlink_metadata(path)
        .map_err(|_| TestbedError::init("profile entry is not accessible"))?;
    if meta.file_type().is_symlink() {
        return Err(TestbedError::init("profile contains a symbolic link"));
    }
    if meta.is_dir() {
        for entry in fs::read_dir(path)
            .map_err(|_| TestbedError::init("profile directory is not accessible"))?
        {
            let entry =
                entry.map_err(|_| TestbedError::init("profile directory is not accessible"))?;
            safe_remove(&entry.path())?;
        }
        fs::remove_dir(path)
            .map_err(|_| TestbedError::init("unable to remove stale profile data"))?;
    } else {
        fs::remove_file(path)
            .map_err(|_| TestbedError::init("unable to remove stale profile data"))?;
    }
    Ok(())
}

fn prepare_layout(paths: &ProfilePaths) -> Result<(), TestbedError> {
    let store = AndroidPlatform::new();
    store.ensure_private_dir(&paths.root, None)?;
    store.ensure_private_dir(&paths.data, None)?;
    store.ensure_private_dir(&paths.config, Some(&paths.data))?;
    store.ensure_private_dir(&paths.cache, None)?;
    store.ensure_private_dir(&paths.logs, None)?;
    store.ensure_private_dir(&paths.temp, None)?;
    store.ensure_private_dir(&paths.webview, None)?;
    store.ensure_private_dir(&paths.secrets, None)?;
    store.ensure_private_dir(&paths.run, None)?;
    for entry in fs::read_dir(&paths.run)
        .map_err(|_| TestbedError::init("unable to read the profile run directory"))?
    {
        let entry =
            entry.map_err(|_| TestbedError::init("unable to read the profile run directory"))?;
        let name = entry.file_name();
        if name == OsStr::new(launch::BOOTSTRAP_DIR) || name == OsStr::new(launch::LAUNCHES_DIR) {
            let path = entry.path();
            let meta = fs::symlink_metadata(&path)
                .map_err(|_| TestbedError::init("profile run directory is not accessible"))?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(TestbedError::init("profile run directory is invalid"));
            }
            store.assert_private_dir(&path)?;
            continue;
        }
        safe_remove(&entry.path())?;
    }
    store.assert_private_dir(&paths.run)
}

fn validate_session_profile(profile_dir: &Path) -> Result<(), TestbedError> {
    let store = AndroidPlatform::new();
    store.assert_private_dir(profile_dir)?;
    match store.read_marker(profile_dir)? {
        Some(_) => Ok(()),
        None => Err(TestbedError::init("profile marker is missing")),
    }
}

fn cold_attempt(context: &LaunchContext) -> Result<(), i32> {
    if let Err(error) = store::set_runtime_identity(&context.package_name, &context.data_dir) {
        eprintln!("BiliMusic testbed: {}", error.message);
        return Err(EXIT_CONTRACT);
    }
    if !crate::testbed::contract::valid_launch_id(&context.launch_id) {
        eprintln!("BiliMusic testbed: invalid testbed launchId");
        return Err(EXIT_CONTRACT);
    }
    let profiles_root = match store::profiles_root() {
        Ok(root) => root,
        Err(error) => {
            eprintln!("BiliMusic testbed: {}", error.message);
            return Err(EXIT_CONTRACT);
        }
    };
    let (profile_dir, record) = validate_and_consume(&profiles_root, &context.launch_id)?;
    let app_lock = match store::open_and_lock_app() {
        Ok(lock) => lock,
        Err(error) => {
            let reason = if error.exit_code == EXIT_LOCK_BUSY {
                "lock_busy"
            } else {
                "startup_failed"
            };
            write_failure(&profile_dir, &context.launch_id, reason);
            return Err(error.exit_code);
        }
    };
    if validate_session_profile(&profile_dir).is_err() {
        write_failure(&profile_dir, &context.launch_id, "startup_failed");
        return Err(EXIT_INIT);
    }
    let profile_lock = match AndroidPlatform::new().acquire_lock(&profile_dir) {
        Ok(lock) => lock,
        Err(error) => {
            let reason = if error.exit_code == EXIT_LOCK_BUSY {
                "lock_busy"
            } else {
                "startup_failed"
            };
            write_failure(&profile_dir, &context.launch_id, reason);
            return Err(error.exit_code);
        }
    };
    let paths = ProfilePaths::new(profile_dir.clone());
    if prepare_layout(&paths).is_err() {
        drop(profile_lock);
        write_failure(&profile_dir, &context.launch_id, "startup_failed");
        return Err(EXIT_INIT);
    }
    let active = ActiveSession {
        paths,
        store: &super::PLATFORM,
        minimal: true,
        requested_exit: std::sync::atomic::AtomicI32::new(0),
        #[cfg(target_os = "windows")]
        lock: Mutex::new(None),
        #[cfg(target_os = "windows")]
        mode: unreachable!(),
        #[cfg(target_os = "windows")]
        control: Mutex::new(None),
        #[cfg(target_os = "android")]
        android: Mutex::new(Some(AndroidRuntime {
            launch_id: context.launch_id.clone(),
            instance_id: None,
            cdp: record.cdp,
            idle_timeout_ms: record.idle_timeout_ms,
            ready: false,
            exit_written: false,
            control: None,
            profile_lock: Some(profile_lock),
            app_lock: Some(app_lock),
        })),
    };
    if SESSION.set(active).is_err() {
        eprintln!("BiliMusic testbed: internal initialization error");
        return Err(EXIT_INTERNAL);
    }
    crate::testbed::install_android_panic_hook();
    Ok(())
}

fn handle_hot_launch(context: LaunchContext) {
    if let Err(error) = store::set_runtime_identity(&context.package_name, &context.data_dir) {
        eprintln!("BiliMusic testbed: {}", error.message);
        return;
    }
    if !crate::testbed::contract::valid_launch_id(&context.launch_id) {
        eprintln!("BiliMusic testbed: invalid testbed launchId");
        return;
    }
    let profiles_root = match store::profiles_root() {
        Ok(root) => root,
        Err(error) => {
            eprintln!("BiliMusic testbed: {}", error.message);
            return;
        }
    };
    let (profile_dir, _record) = match validate_and_consume(&profiles_root, &context.launch_id) {
        Ok(value) => value,
        Err(_) => return,
    };
    let cold_active = LAUNCH_STATE
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .cold_active;
    let session_active = SESSION.get().is_some_and(|session| session.minimal);
    if cold_active || session_active {
        write_failure(&profile_dir, &context.launch_id, "lock_busy");
        return;
    }
    // A normal application instance is already running in this process; an
    // onNewIntent request can never take it over or start a second session.
    if store::open_and_lock_app().is_ok() {
        write_failure(&profile_dir, &context.launch_id, "startup_failed");
    } else {
        write_failure(&profile_dir, &context.launch_id, "lock_busy");
    }
}
