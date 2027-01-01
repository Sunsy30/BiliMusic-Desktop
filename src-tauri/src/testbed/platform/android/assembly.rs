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

struct AppRegistry {
    app: tauri::AppHandle,
}

impl TestbedRegistry for AppRegistry {
    fn state_json(&self) -> BoxFuture<'_, Value> {
        Box::pin(async move {
            self.app
                .state::<PluginRegistry>()
                .testbed_state_json()
                .await
        })
    }

    fn set_active<'a>(
        &'a self,
        id: &'a str,
        active: bool,
    ) -> BoxFuture<'a, Result<(), PluginError>> {
        Box::pin(async move {
            self.app
                .state::<PluginRegistry>()
                .testbed_set_active(id, active)
                .await
        })
    }

    fn uninstall<'a>(
        &'a self,
        id: &'a str,
        retain_private: bool,
    ) -> BoxFuture<'a, Result<(), PluginError>> {
        Box::pin(async move {
            self.app
                .state::<PluginRegistry>()
                .testbed_uninstall(id, retain_private)
                .await
        })
    }

    fn expire_catalog(&self) -> BoxFuture<'_, Result<(), TestbedOverlayError>> {
        Box::pin(async move { self.app.state::<PluginRegistry>().testbed_expire_catalog() })
    }

    fn revoke_package<'a>(
        &'a self,
        id: &'a str,
        version: &'a Version,
    ) -> BoxFuture<'a, Result<(), TestbedOverlayError>> {
        Box::pin(async move {
            self.app
                .state::<PluginRegistry>()
                .testbed_revoke_local_package(id, version)
        })
    }

    fn select_install_version(
        &self,
        id: &str,
        range: &VersionReq,
    ) -> Result<Version, TestbedSelectionError> {
        self.app
            .state::<PluginRegistry>()
            .testbed_select_install_version(id, range)
    }

    fn add_local_package(
        &self,
        id: &str,
        version: &Version,
        bytes: &[u8],
    ) -> Result<TestbedOverlayUndo, TestbedOverlayError> {
        self.app
            .state::<PluginRegistry>()
            .testbed_add_local_package_version(bytes, id, version)
    }

    fn rollback_local_packages(&self, undos: Vec<TestbedOverlayUndo>) {
        self.app
            .state::<PluginRegistry>()
            .testbed_rollback_local_packages(undos);
    }

    fn preview_install<'a>(
        &'a self,
        target: &'a str,
        version: &'a Version,
        omitted: &'a BTreeSet<String>,
    ) -> BoxFuture<'a, Result<InstallPlan, PluginError>> {
        Box::pin(async move {
            self.app
                .state::<PluginRegistry>()
                .testbed_preview_install(target, version, omitted)
                .await
        })
    }

    fn apply_install(
        &self,
        consent: PlanConsent,
    ) -> BoxFuture<'_, Result<Vec<String>, PluginError>> {
        Box::pin(async move {
            self.app
                .state::<PluginRegistry>()
                .testbed_apply_install(consent)
                .await
        })
    }
}

struct AndroidHostSurface {
    app: tauri::AppHandle,
}

impl HostSurface for AndroidHostSurface {
    fn stop_plugin<'a>(&'a self, id: &'a str) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            if let Some(host) = self
                .app
                .try_state::<crate::interface::plugin_platform::PluginHost>()
            {
                host.stop_plugin_for_testbed(&self.app, id, false).await;
            }
        })
    }

    fn stop_all(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            if let Some(host) = self
                .app
                .try_state::<crate::interface::plugin_platform::PluginHost>()
            {
                host.stop_all_for_testbed(&self.app).await;
            }
        })
    }

    fn reconcile_authority(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            if let Some(host) = self
                .app
                .try_state::<crate::interface::plugin_platform::PluginHost>()
            {
                host.reconcile_authority_for_testbed(&self.app).await;
            }
        })
    }

    fn release_plugin_windows<'a>(&'a self, id: &'a str) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            crate::interface::plugins::release_plugin_windows(&self.app, id);
        })
    }

    fn release_all_plugin_windows(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            crate::interface::plugins::release_all_plugin_windows(&self.app);
        })
    }

    fn recheck_plugin_windows(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            crate::interface::plugins::recheck_plugin_windows(&self.app).await;
        })
    }
}

#[cfg_attr(not(feature = "plugin-testbed"), allow(dead_code))]
pub(crate) fn start_minimal(app: &tauri::AppHandle) -> Result<(), i32> {
    let Some(session) = SESSION.get() else {
        return Ok(());
    };
    if !session.minimal {
        return Ok(());
    }
    let Some(runtime) = session
        .android
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .as_ref()
        .map(|runtime| {
            (
                runtime.launch_id.clone(),
                runtime.cdp,
                runtime.idle_timeout_ms,
            )
        })
    else {
        return Ok(());
    };
    let (launch_id, cdp_requested, idle_timeout_ms) = runtime;
    let identity = store::runtime_identity().ok_or(EXIT_INIT)?;
    let host_version = app.package_info().version.to_string();
    let identifier = identity.package_name.clone();
    // Phase 1 runs the minimal shell with about:blank and no mounted plugin
    // page, so plugin-page CDP cannot work here. The visible-window host
    // enables debugging and advertises `adb-webview`; the minimal shell must
    // report the capability truthfully instead of advertising an unreachable
    // socket.
    let cdp_enabled = cdp_requested && debug_available() && MINIMAL_PLUGIN_PAGE_CDP;
    crate::plugin_runtime::set_android_testbed_debug_enabled(cdp_enabled);
    let capabilities = Capabilities {
        frontend_cdp: cdp_enabled,
        ..Capabilities::default()
    };
    let frontend = if cdp_enabled {
        FrontendDescriptor {
            kind: "cdp".to_owned(),
            url: None,
            transport: Some(FrontendTransport::AdbWebview),
            capabilities: vec![
                "evaluate".to_owned(),
                "screenshot".to_owned(),
                "dom".to_owned(),
            ],
        }
    } else {
        FrontendDescriptor {
            kind: "none".to_owned(),
            url: None,
            transport: None,
            capabilities: Vec::new(),
        }
    };
    let ready_file = session.paths.run.join(launch::READY_FILE);
    let host = TestbedHost::new(
        Arc::new(AppRegistry { app: app.clone() }),
        Arc::new(AndroidHostSurface { app: app.clone() }),
    );
    let handle = control::start(
        &session.paths,
        &host_version,
        &identifier,
        control::ControlHost {
            ready_file: Some(ready_file),
            host: Some(host),
            store: std::sync::Arc::new(AndroidPlatform::new()),
            platform: Some("android"),
            hello_platform: Some("android"),
            launch_id: Some(launch_id.clone()),
            frontend: Some(frontend),
            capabilities: Some(capabilities),
            private_ready: true,
        },
        || {
            finish_owner("internal_error", EXIT_INTERNAL);
        },
        |code| {
            finish_owner("shutdown", code);
        },
    )
    .map_err(|error| {
        eprintln!("BiliMusic testbed: {}", error.message);
        error.exit_code
    })?;
    let instance_id = handle.instance_id().to_owned();
    let cancel = handle.cancellation();
    {
        let mut guard = session
            .android
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(runtime) = guard.as_mut() else {
            return Err(EXIT_INTERNAL);
        };
        runtime.instance_id = Some(instance_id);
        runtime.control = Some(handle);
    }
    spawn_idle_timer(idle_timeout_ms, cancel);
    Ok(())
}

fn spawn_idle_timer(timeout_ms: u64, cancel: tokio_util::sync::CancellationToken) {
    if timeout_ms == 0 {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_millis(500));
        let timeout = std::time::Duration::from_millis(timeout_ms);
        loop {
            tokio::select! {
                biased;
                () = cancel.cancelled() => break,
                _ = interval.tick() => {}
            }
            let idle = SESSION
                .get()
                .and_then(|session| {
                    session.android.lock().ok().and_then(|guard| {
                        guard.as_ref().and_then(|runtime| {
                            runtime.control.as_ref().map(|handle| handle.idle_for())
                        })
                    })
                })
                .unwrap_or_default();
            if idle >= timeout {
                finish_owner("idle_timeout", 0);
                break;
            }
        }
    });
}

pub(crate) fn debug_available() -> bool {
    cfg!(debug_assertions)
}

fn finish_owner(reason: &str, code: i32) {
    if let Some(session) = SESSION.get() {
        let mut guard = session
            .android
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(runtime) = guard.as_mut() {
            if !runtime.exit_written {
                runtime.exit_written = true;
                let instance_id = runtime.instance_id.clone().unwrap_or_default();
                let launch_id = runtime.launch_id.clone();
                let store = AndroidPlatform::new();
                match launch::exit_record(&instance_id, Some(&launch_id), code, reason, None)
                    .and_then(|record| {
                        launch::write_exit_record(&store, &session.paths.run, &record)
                    }) {
                    Ok(()) => {}
                    Err(error) => eprintln!("BiliMusic testbed: {}", error.message),
                }
            }
        }
    }
    crate::testbed::exit_process(code);
}

pub(crate) fn mark_ready() -> Result<(), &'static str> {
    let Some(session) = SESSION.get() else {
        return Ok(());
    };
    let mut guard = session
        .android
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some(runtime) = guard.as_mut() else {
        return Ok(());
    };
    let Some(handle) = runtime.control.as_ref() else {
        return Ok(());
    };
    handle.mark_ready().map_err(|error| error.message)?;
    runtime.ready = true;
    Ok(())
}

pub(crate) fn release_android_session(session: &ActiveSession) {
    let mut guard = session
        .android
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some(runtime) = guard.as_mut() else {
        return;
    };
    if let Some(handle) = runtime.control.take() {
        handle.stop();
    }
    crate::plugin_runtime::set_android_testbed_debug_enabled(false);
    if !runtime.exit_written && session.minimal {
        runtime.exit_written = true;
        let requested = session
            .requested_exit
            .load(std::sync::atomic::Ordering::Acquire);
        let (reason, code) = if requested != 0 {
            ("internal_error", requested)
        } else if runtime.ready {
            ("internal_error", EXIT_INTERNAL)
        } else {
            ("startup_failed", EXIT_INIT)
        };
        if let Some(instance_id) = runtime.instance_id.as_deref() {
            let store = AndroidPlatform::new();
            if let Ok(record) =
                launch::exit_record(instance_id, Some(&runtime.launch_id), code, reason, None)
            {
                let _ = launch::write_exit_record(&store, &session.paths.run, &record);
            }
        }
    }
    runtime.profile_lock.take();
    runtime.app_lock.take();
}

pub(crate) fn apply_tauri_directories<R: tauri::Runtime>(context: &mut tauri::Context<R>) {
    if let Some(session) = SESSION.get() {
        use tauri::utils::config::{AppDirectoriesOverride, AppDirectoryOverrides};
        let paths = &session.paths;
        let config = context.config_mut();
        config.app.app_directories_override =
            Some(AppDirectoriesOverride::Directories(AppDirectoryOverrides {
                config: Some(paths.config.clone()),
                data: Some(paths.data.clone()),
                local_data: Some(paths.webview.clone()),
                cache: Some(paths.cache.clone()),
                log: Some(paths.logs.clone()),
            }));
        if session.minimal {
            let blank: tauri::Url = "about:blank".parse().expect("valid about:blank URL");
            for window in &mut config.app.windows {
                window.url = tauri::WebviewUrl::External(blank.clone());
            }
        }
    }
}

pub(crate) fn runtime_identifier() -> Option<String> {
    store::runtime_identity().map(|identity| identity.package_name.clone())
}
