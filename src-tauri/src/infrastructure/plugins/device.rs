//! Local builds get a new principal, never the publisher's storage, grants or service tokens.
//! The signed catalog and market installation are not rewritten during testing.
use super::super::LocalSource;
use super::super::executable_package::{local_catalog, verify_local_package};
use super::*;
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Default, Clone, Deserialize, Serialize, PartialEq)]
pub(super) struct Developer {
    current: Option<Build>,
}
#[derive(Clone, Deserialize, Serialize, PartialEq)]
struct Build {
    original: String,
    alias: String,
    release: DesktopRelease,
    previous: Option<DesktopRelease>,
}
impl Developer {
    pub(super) fn owns(&self, id: &str) -> bool {
        self.current.as_ref().is_some_and(|b| b.alias == id)
    }
}
impl PluginRegistry {
    fn device_flag(&self) -> Option<&std::sync::OnceLock<AtomicBool>> {
        match &self.local_source {
            LocalSource::Device(active) => Some(active),
            #[cfg(any(test, all(feature = "plugin-testbed", target_os = "windows")))]
            LocalSource::Testbed(_) => None,
        }
    }
    fn device_enabled(&self) -> bool {
        let Some(active) = self.device_flag() else {
            return false;
        };
        active
            .get_or_init(|| {
                AtomicBool::new(
                    self.read_desktop_state()
                        .is_ok_and(|s| s.developer.is_some()),
                )
            })
            .load(Ordering::Acquire)
    }
    pub(super) fn set_device_active(&self, active: bool) {
        if let Some(flag) = self.device_flag() {
            flag.get_or_init(|| AtomicBool::new(active))
                .store(active, Ordering::Release);
        }
    }
    fn local_build(&self) -> Option<Build> {
        if !self.device_enabled() {
            return None;
        }
        let state = self.read_desktop_state().ok()?;
        let build = state.developer?.current?;
        state.plugins.contains_key(&build.alias).then_some(build)
    }
    pub(super) fn device_original(&self, id: &str) -> Option<String> {
        if !id.starts_with("dev-") {
            return None;
        }
        self.local_build()
            .filter(|b| b.alias == id)
            .map(|b| b.original)
    }
    pub(super) fn is_local_id(&self, id: &str) -> bool {
        self.device_original(id).is_some()
    }
    pub(in crate::infrastructure::plugins) fn device_snapshot(
        &self,
        signed: Option<&DesktopCatalog>,
    ) -> Vec<InstalledExecutableView> {
        if let Some(build) = self.local_build() {
            let catalog = self.overlay(signed.cloned(), &build);
            let mut rows = self.snapshot_executables(catalog.as_ref());
            rows.retain(|row| row.id != build.original);
            return rows;
        }
        self.snapshot_executables(signed)
    }
    pub(in crate::infrastructure::plugins) fn device_catalog(
        &self,
        signed: Option<DesktopCatalog>,
    ) -> Option<DesktopCatalog> {
        match self.local_build() {
            Some(build) => self.overlay(signed, &build),
            None => signed,
        }
    }
    fn overlay(&self, signed: Option<DesktopCatalog>, build: &Build) -> Option<DesktopCatalog> {
        // Do not renew the lease of expired market packages or service descriptors.
        let mut local = local_catalog(
            &[(&build.alias, &build.release)],
            1,
            time_now() + 86400,
            vec![],
        )?;
        local.plugins.first_mut()?.name = format!("{} · 本地开发", build.original);
        let Some(mut catalog) = signed.filter(|c| c.expires_at > time_now()) else {
            return Some(local);
        };
        if find_entry(&catalog, &build.alias).is_some() {
            return None;
        }
        catalog.plugins.retain(|p| p.id != build.original);
        catalog.plugins.extend(local.plugins);
        catalog.authors.extend(local.authors);
        Some(catalog)
    }
    pub(crate) async fn device_status(&self) -> Result<Value, PluginError> {
        if self.isolated() {
            return Ok(json!({"enabled":false, "active":null}));
        }
        let _guard = self.operations.lock().await;
        let state = self.read_desktop_state()?;
        let build = state
            .developer
            .as_ref()
            .and_then(|d| d.current.as_ref())
            .filter(|b| state.plugins.contains_key(&b.alias));
        Ok(
            json!({"enabled":state.developer.is_some(),"active":build.as_ref().map(|b|json!({
                "id":b.original,"alias":b.alias,"version":b.release.version,"sha256":b.release.sha256,"rollback":b.previous.is_some()
            }))}),
        )
    }
    pub(crate) async fn device_mode(&self, enabled: bool) -> Result<(), PluginError> {
        if self.isolated() {
            return Err(PluginError::PermissionRequired);
        }
        let _guard = self.operations.lock().await;
        let mut state = self.read_desktop_state()?;
        if enabled == state.developer.is_some() {
            return Ok(());
        }
        let old = state
            .developer
            .take()
            .and_then(|d| d.current)
            .and_then(|b| {
                clear_icon_theme(&mut state, &b.alias);
                state.plugins.remove(&b.alias)
            });
        if enabled {
            state.developer = Some(Developer::default())
        }
        self.save_desktop_state(&state)?;
        self.cleanup_build(&state, old);
        self.recheck_desktop_authority();
        Ok(())
    }
    fn cleanup_build(&self, state: &DesktopState, old: Option<InstalledExecutable>) {
        if let Some(old) = old {
            for p in [Some(old.active), old.previous].into_iter().flatten() {
                self.cleanup_blob(state, &p.digest);
                if let Some(d) = p.storage {
                    self.cleanup_private(state, &d)
                }
            }
        }
    }
    pub(crate) async fn device_storage(
        &self,
        alias: &str,
        account: &str,
    ) -> Result<Value, PluginError> {
        let _guard = self.operations.lock().await;
        if !self.is_local_id(alias) {
            return Err(PluginError::NotInstalled);
        }
        let state = self.read_desktop_state()?;
        let data = self.read_private(state.storage_digest(alias).map(String::as_str))?;
        Ok(
            json!({"device":data.scan("device","")?,"account":data.scan(account,"")?,"settings":data.settings.device_debug_values(account)}),
        )
    }
    pub(crate) async fn device_package(
        &self,
        alias: &str,
        previous: bool,
    ) -> Result<Vec<u8>, PluginError> {
        let _guard = self.operations.lock().await;
        let build = self
            .local_build()
            .filter(|b| b.alias == alias)
            .ok_or(PluginError::NotInstalled)?;
        let release = if previous {
            build.previous.ok_or(PluginError::NotInstalled)?
        } else {
            build.release
        };
        let bytes = read_limited(&self.desktop_blob(&release.sha256)?, release.size)
            .ok_or(PluginError::Storage)?;
        if schema::sha256(&bytes) != release.sha256 {
            return Err(PluginError::InvalidPackage);
        }
        Ok(bytes)
    }
    // Never trust the frontend's preview. Parse the exact approved bytes again at activation.
    pub(crate) fn device_preview(&self, bytes: &[u8]) -> Result<Value, PluginError> {
        if !self.device_enabled() {
            return Err(PluginError::PermissionRequired);
        }
        let (p, r) = verify_local_package(bytes, None).map_err(|_| PluginError::InvalidPackage)?;
        if !r.compatible(
            self.platform,
            &self.version,
            self.current_web_view_version(),
        ) {
            return Err(PluginError::Incompatible);
        }
        let catalog = self.signed_desktop_catalog();
        let page = self.supports_executable_page(&p);
        let own_routes = p.declarative_service_routes();
        let permissions = p
            .manifest
            .permissions
            .iter()
            .filter(|g| g.applies(self.platform))
            .filter(|g| {
                g.required
                    || (g.supported(self.platform)
                        && g.accepts_webview(page)
                        && catalog.as_ref().map_or(
                            !matches!(g.name.as_str(), "accounts.connect" | "accounts.request")
                                || (g.name == "accounts.request"
                                    && g.scope
                                        .as_ref()
                                        .and_then(|scope| scope.get("routes"))
                                        .and_then(Value::as_array)
                                        .is_some_and(|values| {
                                            !values.is_empty()
                                                && values.iter().all(|value| {
                                                    value.as_str().is_some_and(|route| {
                                                        crate::infrastructure::plugins::service::application_service_route(
                                                            route,
                                                        )
                                                        .is_some()
                                                            || own_routes.contains_key(route)
                                                    })
                                                })
                                        })),
                            |c| c.supports_service_scope_for(&g.grant(), Some(&own_routes)),
                        ))
            })
            .collect::<Vec<_>>();
        Ok(
            json!({"id":p.manifest.id,"version":r.version,"sha256":r.sha256,"permissions":permissions}),
        )
    }
    pub(crate) async fn device_install<F, Pending, Guard>(
        &self,
        bytes: Vec<u8>,
        approved: &str,
        grants: Vec<Grant>,
        prepare: F,
        ensure_current: impl Fn() -> Result<Guard, PluginError>,
    ) -> Result<(), PluginError>
    where
        F: FnOnce(ExecutablePlugin, Option<Version>, PrivateStorage) -> Pending,
        Pending: Future<Output = Result<PrivateStorage, PluginError>>,
    {
        if !self.device_enabled() {
            return Err(PluginError::PermissionRequired);
        }
        let (mut package, release) =
            verify_local_package(&bytes, None).map_err(|_| PluginError::InvalidPackage)?;
        if approved != release.sha256
            || !release.compatible(
                self.platform,
                &self.version,
                self.current_web_view_version(),
            )
        {
            return Err(PluginError::Incompatible);
        }
        let id = package.manifest.id.clone();
        let (before, build, source, data, previous) = {
            let _guard = self.operations.lock().await;
            let state = self.read_desktop_state()?;
            let dev = state
                .developer
                .clone()
                .ok_or(PluginError::PermissionRequired)?;
            let old = dev
                .current
                .as_ref()
                .filter(|b| b.original == id && state.plugins.contains_key(&b.alias));
            let alias = old.map(|b| b.alias.clone()).unwrap_or_else(|| {
                format!(
                    "dev-{}.{}",
                    uuid::Uuid::new_v4().simple(),
                    id.split_once('.').unwrap().1
                )
            });
            let previous = old.map(|b| b.release.version.clone());
            let build = Build {
                original: id.clone(),
                alias: alias.clone(),
                release: release.clone(),
                previous: old.and_then(|b| {
                    if b.release.sha256 == release.sha256 {
                        b.previous.clone()
                    } else {
                        Some(b.release.clone())
                    }
                }),
            };
            let catalog = self
                .overlay(self.signed_desktop_catalog(), &build)
                .ok_or(PluginError::InvalidPackage)?;
            if !self.required_dependencies_ready(&catalog, &state, &alias, &release) {
                return Err(PluginError::DependencyPlanRequired);
            }
            package.manifest.id = alias.clone();
            package.grants = candidate_grants(
                &package,
                self.platform,
                &catalog,
                None,
                &grants,
                self.supports_executable_page(&package),
            )?;
            let source = state.storage_digest(&alias).cloned();
            let data = self.read_private(source.as_deref())?;
            (dev, build, source, data, previous)
        };
        let data = prepare(package.clone(), previous, data).await?;
        let _guard = self.operations.lock().await;
        let _current = ensure_current()?;
        let original = self.read_desktop_state()?;
        if original.developer.as_ref() != Some(&before)
            || original.storage_digest(&build.alias) != source.as_ref()
        {
            return Err(PluginError::StaleContext);
        }
        let mut state = original.clone();
        let old = before
            .current
            .filter(|b| b.alias != build.alias)
            .and_then(|b| {
                clear_icon_theme(&mut state, &b.alias);
                state.plugins.remove(&b.alias)
            });
        state.developer = Some(Developer {
            current: Some(build),
        });
        let staged = self.stage_candidate(
            &mut state,
            CandidatePackage {
                bytes: &bytes,
                release: &release,
                package: &package,
            },
            &data,
            source,
            true,
        )?;
        self.finish_candidates(&original, &state, &[staged])?;
        self.cleanup_build(&state, old);
        self.recheck_desktop_authority();
        Ok(())
    }
}
