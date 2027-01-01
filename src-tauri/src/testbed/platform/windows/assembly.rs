//! Windows testbed session assembly and host-facing adapter operations.

use super::super::{LaunchEntry, LaunchRequest};
use super::WindowsPlatform;
use crate::infrastructure::plugins::{
    InstallPlan, PlanConsent, PluginError, PluginRegistry, TestbedInstallRecord,
    TestbedOverlayError, TestbedOverlayUndo, TestbedSelectionError,
};
use crate::testbed::{
    ActiveSession, SESSION, SessionMode,
    contract::BoxFuture,
    control,
    host::{HostSurface, TestbedHost, TestbedRegistry},
    paths::ProfilePaths,
    process, profile, request_exit,
};
use semver::{Version, VersionReq};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsString;
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use tauri::Manager;

/// Windows minimal host entries are spawned without a console window.
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Windows launch entry: spawn the hidden testbed host with minimal-mode
/// environment variables, an optional ready file and parent monitoring.
impl LaunchEntry for WindowsPlatform {
    fn capabilities(&self) -> super::super::LaunchCapabilities {
        <Self as super::super::Platform>::launch_capabilities(self)
    }

    fn start<'a>(
        &'a self,
        request: LaunchRequest<'a>,
    ) -> BoxFuture<'a, Result<Option<String>, crate::testbed::records::TestbedError>> {
        Box::pin(async move {
            let mut command =
                launch_command(request.paths, request.ready_file, request.parent_pid)?;
            command.spawn().map_err(|_| {
                crate::testbed::records::TestbedError::init("unable to start testbed host")
            })?;
            Ok(None)
        })
    }

    fn exit_code(&self, observed: Option<i32>, recorded: Option<i32>) -> Option<i32> {
        observed.or(recorded)
    }
}

fn launch_command(
    paths: &ProfilePaths,
    ready_file: Option<&Path>,
    parent_pid: Option<u32>,
) -> Result<Command, crate::testbed::records::TestbedError> {
    let executable = std::env::current_exe().map_err(|_| {
        crate::testbed::records::TestbedError::init("unable to locate testbed host")
    })?;
    let mut command = Command::new(executable);
    command
        .env_remove("BILIMUSIC_PLUGIN_TESTBED_READY_FILE")
        .env_remove("BILIMUSIC_PLUGIN_TESTBED_PARENT_PID")
        .env("BILIMUSIC_PLUGIN_TESTBED", "1")
        .env("BILIMUSIC_PLUGIN_TESTBED_DATA_DIR", paths.root.as_os_str())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    if let Some(path) = ready_file {
        command.env("BILIMUSIC_PLUGIN_TESTBED_READY_FILE", path);
    }
    if let Some(pid) = parent_pid {
        command.env("BILIMUSIC_PLUGIN_TESTBED_PARENT_PID", pid.to_string());
    }
    Ok(command)
}

/// Windows adapter for the shared host's registry operations: resolves the
/// managed `PluginRegistry` from the app handle on every call.
pub(crate) struct AppRegistry {
    app: tauri::AppHandle,
}

impl AppRegistry {
    pub(crate) fn new(app: tauri::AppHandle) -> Self {
        Self { app }
    }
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

    fn install_target(&self) -> Option<String> {
        self.app
            .state::<PluginRegistry>()
            .testbed_install_record()
            .map(|record| record.target)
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

    fn install_record(&self) -> Option<TestbedInstallRecord> {
        self.app.state::<PluginRegistry>().testbed_install_record()
    }

    fn save_install_record(&self, record: TestbedInstallRecord) -> Result<(), PluginError> {
        self.app
            .state::<PluginRegistry>()
            .testbed_save_install_record(&record)
    }

    fn manifest_dependencies(&self, id: &str, version: &Version) -> Vec<String> {
        self.app
            .state::<PluginRegistry>()
            .testbed_manifest_dependencies(id, version)
    }

    fn preview_install<'a>(
        &'a self,
        target: &'a str,
        version: &'a Version,
        omitted: &'a BTreeSet<String>,
        dependencies: Option<BTreeMap<String, String>>,
    ) -> BoxFuture<'a, Result<InstallPlan, PluginError>> {
        Box::pin(async move {
            self.app
                .state::<PluginRegistry>()
                .testbed_preview_install(target, version, omitted, dependencies)
                .await
        })
    }

    fn apply_install(
        &self,
        consent: PlanConsent,
        dependencies: Option<BTreeMap<String, String>>,
    ) -> BoxFuture<'_, Result<Vec<String>, PluginError>> {
        Box::pin(async move {
            self.app
                .state::<PluginRegistry>()
                .testbed_apply_install(consent, dependencies)
                .await
        })
    }
}

/// Host cleanup/authority operations wired into shared host.rs.
pub(crate) struct WindowsHostSurface {
    app: tauri::AppHandle,
}

impl WindowsHostSurface {
    pub(crate) fn new(app: tauri::AppHandle) -> Self {
        Self { app }
    }
}

impl HostSurface for WindowsHostSurface {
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

pub(crate) fn open_session(directory: OsString, mode: SessionMode) -> Option<i32> {
    let context = profile::SecurityContext::from_process();
    let session = match profile::open_testbed_profile(Path::new(&directory), &context) {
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
    let minimal = matches!(mode, SessionMode::Minimal { .. });
    if minimal && let Err(error) = process::contain_process_tree() {
        eprintln!("BiliMusic testbed: {}", error.message);
        return Some(error.exit_code);
    }
    let active = ActiveSession {
        paths: session.paths,
        store: super::super::active_platform(),
        minimal,
        lock: std::sync::Mutex::new(Some(session.lock)),
        mode,
        control: std::sync::Mutex::new(None),
        requested_exit: std::sync::atomic::AtomicI32::new(0),
    };
    if SESSION.set(active).is_err() {
        eprintln!("BiliMusic testbed: internal initialization error");
        return Some(profile::EXIT_INTERNAL);
    }
    crate::testbed::install_panic_hook();
    None
}

pub(crate) fn start_minimal(app: &tauri::AppHandle) -> Result<(), i32> {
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
    let host = TestbedHost::new(
        Arc::new(AppRegistry::new(app.clone())),
        Arc::new(WindowsHostSurface::new(app.clone())),
    );
    let handle = control::start(
        &session.paths,
        &host_version,
        &identifier,
        control::ControlHost {
            ready_file: ready_file.clone(),
            host: Some(host),
            store: Arc::new(WindowsPlatform::new()),
            platform: Arc::new(WindowsPlatform::new()),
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
                window.visible = false;
                window.url = tauri::WebviewUrl::External(blank.clone());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testbed::platform::LaunchCapabilities;
    use std::ffi::OsStr;
    use std::path::PathBuf;

    #[test]
    fn launch_command_sets_minimal_environment_without_arguments() {
        let paths = ProfilePaths::new(PathBuf::from("profile-root"));
        let ready = PathBuf::from("ready.json");
        let command = launch_command(&paths, Some(&ready), Some(42)).expect("command");
        assert!(command.get_args().next().is_none());
        let envs: Vec<_> = command.get_envs().collect();
        let value = |name: &str| {
            envs.iter()
                .find(|(key, _)| *key == std::ffi::OsStr::new(name))
                .and_then(|(_, value)| *value)
        };
        assert_eq!(value("BILIMUSIC_PLUGIN_TESTBED"), Some(OsStr::new("1")));
        assert_eq!(
            value("BILIMUSIC_PLUGIN_TESTBED_DATA_DIR"),
            Some(paths.root.as_os_str())
        );
        assert_eq!(
            value("BILIMUSIC_PLUGIN_TESTBED_READY_FILE"),
            Some(ready.as_os_str())
        );
        assert_eq!(
            value("BILIMUSIC_PLUGIN_TESTBED_PARENT_PID"),
            Some(OsStr::new("42"))
        );
    }

    #[test]
    fn launch_entry_reports_windows_capabilities_and_observed_exit_codes() {
        let platform = WindowsPlatform::new();
        assert_eq!(
            LaunchEntry::capabilities(&platform),
            LaunchCapabilities {
                launch_id: false,
                bootstrap: false,
                per_launch_failure_record: false,
                owner_exit_record: false,
                real_exit_code: true,
            }
        );
        assert_eq!(LaunchEntry::exit_code(&platform, Some(1), Some(7)), Some(1));
        assert_eq!(LaunchEntry::exit_code(&platform, None, Some(7)), Some(7));
        assert_eq!(LaunchEntry::exit_code(&platform, None, None), None);
    }
}
