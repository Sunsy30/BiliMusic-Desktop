//! `install` control method mapped onto the single-target install planner.
//!
//! Local overrides are resolved over the active control session and added to
//! the testbed-only overlay before the root catalog version is selected.
use super::{
    contract::CommandError,
    host::TestbedHost,
    resolve::{PackageResolver, ResolveSource, ResolvedPackage},
};
use crate::infrastructure::plugins::{
    Grant, InstallPlan, PlanConsent, TestbedInstallRecord, TestbedOverlayUndo,
    testbed_declared_grants, valid_plugin_id,
};
use semver::{Version, VersionReq};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InstallParams {
    dependencies: BTreeMap<String, String>,
    #[serde(default)]
    target: Option<String>,
    #[serde(default)]
    omit: BTreeSet<String>,
    #[serde(default)]
    local_overrides: BTreeSet<String>,
    #[serde(default)]
    grants: Option<InstallGrants>,
    #[serde(default)]
    preview: bool,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum InstallGrants {
    Declared(String),
    Explicit(BTreeMap<String, Vec<Grant>>),
}

struct Request {
    params: InstallParams,
    deps: BTreeMap<String, VersionReq>,
    root: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PatchParams {
    r#override: BTreeMap<String, String>,
    remove: Vec<String>,
    #[serde(default)]
    local_overrides: BTreeSet<String>,
    #[serde(default)]
    grants: Option<InstallGrants>,
}

struct PatchRequest {
    params: PatchParams,
    removed: BTreeSet<String>,
    local_ids: BTreeSet<String>,
    deps: BTreeMap<String, VersionReq>,
    dependencies: BTreeMap<String, String>,
}

struct OverlayRollback<'a> {
    host: &'a TestbedHost,
    undos: Vec<TestbedOverlayUndo>,
}

impl<'a> OverlayRollback<'a> {
    fn new(host: &'a TestbedHost) -> Self {
        Self {
            host,
            undos: Vec::new(),
        }
    }

    fn record(&mut self, undo: TestbedOverlayUndo) {
        self.undos.push(undo);
    }

    fn commit(&mut self) {
        self.undos.clear();
    }
}

impl Drop for OverlayRollback<'_> {
    fn drop(&mut self) {
        if !self.undos.is_empty() {
            let undos = std::mem::take(&mut self.undos);
            self.host.rollback_local_packages(undos);
        }
    }
}

fn invalid(message: &'static str) -> CommandError {
    CommandError::new("invalid_request", message)
}

fn validate_grants(grants: &Option<InstallGrants>) -> Result<(), CommandError> {
    match grants {
        Some(InstallGrants::Declared(v)) if v != "declared" => {
            Err(invalid("grants must be \"declared\" or an object"))
        }
        Some(InstallGrants::Explicit(grants)) if grants.keys().any(|id| !valid_plugin_id(id)) => {
            Err(invalid("grants contains an invalid plugin id"))
        }
        _ => Ok(()),
    }
}

fn parse_request(value: &Value) -> Result<Request, CommandError> {
    let params = value.get("params").cloned().unwrap_or(Value::Null);
    let params: InstallParams =
        serde_json::from_value(params).map_err(|_| invalid("invalid install params"))?;
    validate_grants(&params.grants)?;
    if params.omit.iter().any(|id| !valid_plugin_id(id)) {
        return Err(invalid("omit contains an invalid plugin id"));
    }
    if params.local_overrides.iter().any(|id| !valid_plugin_id(id)) {
        return Err(invalid("localOverrides contains an invalid plugin id"));
    }
    let mut deps = BTreeMap::new();
    for (id, range) in &params.dependencies {
        if !valid_plugin_id(id) {
            return Err(invalid("dependency id is invalid"));
        }
        let range =
            VersionReq::parse(range).map_err(|_| invalid("dependency range must be semver"))?;
        deps.insert(id.clone(), range);
    }
    let root = match &params.target {
        Some(target) => {
            if !valid_plugin_id(target) {
                return Err(invalid("target id is invalid"));
            }
            target.clone()
        }
        None => {
            if deps.len() != 1 {
                return Err(invalid(
                    "dependencies must contain exactly one root when target is omitted",
                ));
            }
            deps.keys().next().cloned().unwrap_or_default()
        }
    };
    Ok(Request { params, deps, root })
}

fn parse_patch_request(value: &Value) -> Result<PatchRequest, CommandError> {
    let params = value.get("params").cloned().unwrap_or(Value::Null);
    let params: PatchParams =
        serde_json::from_value(params).map_err(|_| invalid("invalid patchInstall params"))?;
    validate_grants(&params.grants)?;
    if params
        .r#override
        .keys()
        .chain(params.local_overrides.iter())
        .chain(params.remove.iter())
        .any(|id| !valid_plugin_id(id))
    {
        return Err(invalid("patchInstall contains an invalid plugin id"));
    }
    let mut removed = BTreeSet::new();
    for id in &params.remove {
        removed.insert(id.clone());
    }
    let mut deps = BTreeMap::new();
    for (id, range) in &params.r#override {
        let parsed =
            VersionReq::parse(range).map_err(|_| invalid("override range must be semver"))?;
        deps.insert(id.clone(), parsed);
    }
    let mut dependencies = params
        .r#override
        .iter()
        .filter(|(id, _)| !removed.contains(*id))
        .map(|(id, range)| (id.clone(), range.clone()))
        .collect::<BTreeMap<_, _>>();
    let local_ids = params
        .local_overrides
        .iter()
        .filter(|id| !removed.contains(*id))
        .cloned()
        .collect::<BTreeSet<_>>();
    for id in &local_ids {
        if !dependencies.contains_key(id) {
            dependencies.insert(id.clone(), "*".to_owned());
            deps.insert(id.clone(), VersionReq::STAR);
        }
    }
    Ok(PatchRequest {
        params,
        removed,
        local_ids,
        deps,
        dependencies,
    })
}

async fn ingest_overrides(
    ids: &BTreeSet<String>,
    ranges: &BTreeMap<String, String>,
    host: &TestbedHost,
    mut resolver: Option<&mut PackageResolver<'_>>,
    rollback: &mut OverlayRollback<'_>,
) -> Result<(), CommandError> {
    for id in ids {
        let Some(resolver) = resolver.as_deref_mut() else {
            return Err(CommandError::new(
                "internal_error",
                "resolvePackage transport is unavailable",
            ));
        };
        let range = ranges.get(id).map(String::as_str).unwrap_or("*");
        let found = resolver.resolve(id, range, ResolveSource::Override).await?;
        let ResolvedPackage::Found { version, bytes, .. } = found else {
            return Err(CommandError::new(
                "local_package_invalid",
                "local override did not resolve to a package",
            ));
        };
        let undo = host.add_local_package(id, &version, &bytes)?;
        rollback.record(undo);
    }
    Ok(())
}

fn active_installed_versions(state: &Value) -> BTreeMap<String, Version> {
    let active: BTreeSet<&str> = state
        .get("active")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    state
        .get("installed")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let id = item.get("id")?.as_str()?;
            if !active.contains(id) {
                return None;
            }
            let version = Version::parse(item.get("version")?.as_str()?).ok()?;
            Some((id.to_owned(), version))
        })
        .collect()
}

fn check_dependencies(
    root: &str,
    deps: &BTreeMap<String, VersionReq>,
    plan: &InstallPlan,
    installed: &BTreeMap<String, Version>,
) -> Result<(), CommandError> {
    for (id, range) in deps {
        if id == root {
            continue;
        }
        let planned = plan
            .packages
            .iter()
            .find(|row| &row.id == id)
            .map(|row| &row.version);
        if !planned
            .or_else(|| installed.get(id))
            .is_some_and(|version| range.matches(version))
        {
            return Err(CommandError::new(
                "dependency_range_unsatisfied",
                format!("{id} does not satisfy {range}"),
            ));
        }
    }
    Ok(())
}

fn consent_grants(
    grants: &Option<InstallGrants>,
    plan: &InstallPlan,
) -> BTreeMap<String, Vec<Grant>> {
    match grants {
        None | Some(InstallGrants::Declared(_)) => testbed_declared_grants(plan),
        Some(InstallGrants::Explicit(grants)) => grants
            .iter()
            .filter(|(id, _)| {
                plan.packages
                    .iter()
                    .any(|row| row.id == **id && !row.already_active)
            })
            .map(|(id, grants)| (id.clone(), grants.clone()))
            .collect(),
    }
}

fn effective_grants(state: &Value, plan: &InstallPlan) -> BTreeMap<String, Value> {
    plan.packages
        .iter()
        .map(|row| {
            let grants = state
                .get("installed")
                .and_then(Value::as_array)
                .and_then(|items| {
                    items
                        .iter()
                        .find(|item| item.get("id").and_then(Value::as_str) == Some(&row.id))
                })
                .and_then(|item| item.get("grants"))
                .cloned()
                .unwrap_or_else(|| json!([]));
            (row.id.clone(), grants)
        })
        .collect()
}

pub(super) async fn install(
    value: &Value,
    host: &TestbedHost,
    resolver: Option<&mut PackageResolver<'_>>,
) -> Result<Value, CommandError> {
    let request = parse_request(value)?;
    let before = host.state().await;
    let mut rollback = OverlayRollback::new(host);
    ingest_overrides(
        &request.params.local_overrides,
        &request.params.dependencies,
        host,
        resolver,
        &mut rollback,
    )
    .await?;
    let root_range = request
        .deps
        .get(&request.root)
        .cloned()
        .unwrap_or(VersionReq::STAR);
    let version = host.select_install_version(&request.root, &root_range)?;
    let plan = host
        .preview_install(&request.root, &version, &request.params.omit, None)
        .await?;
    check_dependencies(
        &request.root,
        &request.deps,
        &plan,
        &active_installed_versions(&before),
    )?;
    if request.params.preview {
        drop(rollback);
        return Ok(json!({"plan": plan}));
    }
    let needs_apply = plan.packages.iter().any(|row| !row.already_active);
    let after = if needs_apply {
        let grants = consent_grants(&request.params.grants, &plan);
        host.apply_install(
            PlanConsent {
                id: plan.id.clone(),
                target: request.root.clone(),
                version: version.clone(),
                omitted: request.params.omit.clone(),
                grants,
            },
            None,
        )
        .await?;
        rollback.commit();
        host.state().await
    } else {
        rollback.commit();
        if request.params.local_overrides.is_empty() {
            before
        } else {
            host.state().await
        }
    };
    host.save_install_record(TestbedInstallRecord {
        target: request.root.clone(),
        omit: request.params.omit.clone(),
        dependencies: None,
    })?;
    let resolved = plan
        .packages
        .iter()
        .map(|row| (row.id.clone(), row.version.to_string()))
        .collect::<BTreeMap<_, _>>();
    let granted = effective_grants(&after, &plan);
    Ok(json!({
        "plan": plan,
        "snapshot": after,
        "resolved": resolved,
        "changed": needs_apply,
        "granted": granted,
    }))
}

fn stale_context(message: &'static str) -> CommandError {
    CommandError::new("stale_context", message)
}

pub(super) async fn patch_install(
    value: &Value,
    host: &TestbedHost,
    resolver: Option<&mut PackageResolver<'_>>,
) -> Result<Value, CommandError> {
    let request = parse_patch_request(value)?;
    let record = host
        .install_record()
        .ok_or_else(|| stale_context("patchInstall requires an active install target"))?;
    let target = record.target;
    if request.removed.contains(&target)
        || request.deps.contains_key(&target)
        || request.params.local_overrides.contains(&target)
    {
        return Err(invalid(
            "target must not appear in patchInstall dependencies",
        ));
    }
    let before = host.state().await;
    let active = active_installed_versions(&before);
    let version = active
        .get(&target)
        .cloned()
        .ok_or_else(|| stale_context("install target is not installed and active"))?;
    let mut rollback = OverlayRollback::new(host);
    ingest_overrides(
        &request.local_ids,
        &request.params.r#override,
        host,
        resolver,
        &mut rollback,
    )
    .await?;
    let plan = host
        .preview_install(
            &target,
            &version,
            &record.omit,
            Some(request.dependencies.clone()),
        )
        .await?;
    check_dependencies(&target, &request.deps, &plan, &active)?;
    let needs_apply = plan.packages.iter().any(|row| !row.already_active);
    if needs_apply {
        let grants = consent_grants(&request.params.grants, &plan);
        host.apply_install(
            PlanConsent {
                id: plan.id.clone(),
                target: target.clone(),
                version: version.clone(),
                omitted: record.omit.clone(),
                grants,
            },
            Some(request.dependencies.clone()),
        )
        .await?;
    }
    rollback.commit();
    host.save_install_record(TestbedInstallRecord {
        target: target.clone(),
        omit: record.omit.clone(),
        dependencies: Some(request.dependencies.clone()),
    })?;
    let old: BTreeSet<String> = match &record.dependencies {
        Some(dependencies) => dependencies.keys().cloned().collect(),
        None => host
            .manifest_dependencies(&target, &version)
            .into_iter()
            .collect(),
    };
    let new_ids: BTreeSet<String> = request.dependencies.keys().cloned().collect();
    let mut pending: BTreeSet<String> = old.difference(&new_ids).cloned().collect();
    let mut removed = Vec::new();
    while !pending.is_empty() {
        let mut retry = BTreeSet::new();
        let mut progressed = false;
        for id in pending {
            match host.uninstall(&id, true).await {
                Ok(()) => {
                    removed.push(id);
                    progressed = true;
                }
                Err(error)
                    if error.code == "dependency_in_use" || error.code == "not_installed" =>
                {
                    retry.insert(id);
                }
                Err(error) => return Err(error),
            }
        }
        if !progressed {
            break;
        }
        pending = retry;
    }
    let after = if needs_apply || !removed.is_empty() {
        host.state().await
    } else {
        before
    };
    let resolved = plan
        .packages
        .iter()
        .map(|row| (row.id.clone(), row.version.to_string()))
        .collect::<BTreeMap<_, _>>();
    let granted = effective_grants(&after, &plan);
    Ok(json!({
        "plan": plan,
        "snapshot": after,
        "resolved": resolved,
        "changed": needs_apply || !removed.is_empty(),
        "granted": granted,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::plugins::{PluginRegistry, testbed_sha256};
    use crate::testbed::contract::BoxFuture;
    use crate::testbed::host::HostSurface;
    use axum::extract::ws::Message;
    use std::{sync::Arc, time::Duration};

    struct StopRecorder(Arc<std::sync::Mutex<Vec<String>>>);

    impl HostSurface for StopRecorder {
        fn stop_plugin<'a>(&'a self, id: &'a str) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                self.0.lock().unwrap().push(id.to_owned());
            })
        }

        fn stop_all(&self) -> BoxFuture<'_, ()> {
            Box::pin(async {})
        }

        fn reconcile_authority(&self) -> BoxFuture<'_, ()> {
            Box::pin(async {})
        }

        fn release_plugin_windows<'a>(&'a self, _id: &'a str) -> BoxFuture<'a, ()> {
            Box::pin(async {})
        }

        fn release_all_plugin_windows(&self) -> BoxFuture<'_, ()> {
            Box::pin(async {})
        }

        fn recheck_plugin_windows(&self) -> BoxFuture<'_, ()> {
            Box::pin(async {})
        }
    }

    fn package_with_code(
        id: &str,
        version: &str,
        permissions: Value,
        deps: Value,
        code: &[u8],
    ) -> Vec<u8> {
        use std::io::{Cursor, Write};
        let mut manifest = json!({
            "format": "bmplugin/1",
            "id": id,
            "version": version,
            "hostApiVersion": 2,
            "minAppVersion": "0.4.7",
            "platforms": ["windows"],
            "permissions": permissions,
            "entry": "code/main.js",
        });
        if deps != json!([]) {
            manifest["dependencies"] = deps;
        }
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        zip.start_file("manifest.json", options).unwrap();
        zip.write_all(&serde_json::to_vec(&manifest).unwrap())
            .unwrap();
        zip.start_file("code/main.js", options).unwrap();
        zip.write_all(code).unwrap();
        zip.finish().unwrap().into_inner()
    }

    fn package(id: &str, version: &str, permissions: Value, deps: Value) -> Vec<u8> {
        package_with_code(
            id,
            version,
            permissions,
            deps,
            b"export function activate() {}",
        )
    }

    fn resolve_frames(request_id: &str, id: &str, version: &str, bytes: Vec<u8>) -> Vec<Message> {
        let header = json!({
            "v": 1,
            "id": request_id,
            "result": {
                "id": id,
                "version": version,
                "sha256": testbed_sha256(&bytes),
                "size": bytes.len(),
            },
        })
        .to_string();
        vec![Message::Text(header.into()), Message::Binary(bytes.into())]
    }

    fn host() -> (tempfile::TempDir, Arc<PluginRegistry>, TestbedHost) {
        let root = tempfile::tempdir().unwrap();
        let registry = Arc::new(
            PluginRegistry::new(
                root.path().to_path_buf(),
                Version::new(0, 6, 5),
                "app.bilimusic",
            )
            .with_testbed_overlay(),
        );
        (root, registry.clone(), TestbedHost::registry(registry))
    }

    async fn call_method(
        method: &str,
        host: &TestbedHost,
        params: Value,
        frames: Vec<Message>,
    ) -> (Result<Value, CommandError>, Vec<String>) {
        let mut next = 0;
        let mut resolver =
            PackageResolver::mock(frames, &mut next, Duration::from_secs(1), "windows");
        let value = json!({"v": 1, "id": "i1", "method": method, "params": params});
        let result = match method {
            "patchInstall" => patch_install(&value, host, Some(&mut resolver)).await,
            _ => install(&value, host, Some(&mut resolver)).await,
        };
        (result, resolver.sent_frames().to_vec())
    }

    async fn call(
        host: &TestbedHost,
        params: Value,
        frames: Vec<Message>,
    ) -> (Result<Value, CommandError>, Vec<String>) {
        call_method("install", host, params, frames).await
    }

    fn block_on<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(future)
    }

    #[test]
    fn install_previews_applies_grants_and_repeats_idempotently() {
        block_on(async {
            let (_root, registry, host) = host();
            let target = package(
                "demo.target",
                "2.0.0",
                json!([{"name": "chapters.read"}]),
                json!([{"id": "demo.base", "range": "^1.2"}]),
            );
            let base = package("demo.base", "1.2.0", json!([]), json!([]));
            registry
                .testbed_add_local_package(&base, Some("demo.base"))
                .unwrap();
            registry
                .testbed_add_local_package(&target, Some("demo.target"))
                .unwrap();
            let deps = json!({"demo.target": "^2.0", "demo.base": "^1.2"});
            let preview = call(
                &host,
                json!({"dependencies": deps.clone(), "target": "demo.target", "preview": true}),
                vec![],
            )
            .await
            .0
            .unwrap();
            assert!(preview.get("snapshot").is_none());
            assert_eq!(preview["plan"]["packages"].as_array().unwrap().len(), 2);
            let params = json!({"dependencies": deps, "target": "demo.target"});
            let applied = call(&host, params.clone(), vec![]).await.0.unwrap();
            assert_eq!(applied["changed"], true);
            assert_eq!(applied["resolved"]["demo.base"], "1.2.0");
            assert_eq!(applied["resolved"]["demo.target"], "2.0.0");
            assert_eq!(
                applied["granted"]["demo.target"],
                json!([{"name": "chapters.read"}])
            );
            assert_eq!(applied["granted"]["demo.base"], json!([]));
            assert_eq!(
                applied["snapshot"]["active"],
                json!(["demo.base", "demo.target"])
            );
            let again = call(&host, params, vec![]).await.0.unwrap();
            assert_eq!(again["changed"], false);
            assert_eq!(again["plan"]["packages"][0]["alreadyActive"], true);
            assert_eq!(
                again["granted"]["demo.target"],
                json!([{"name": "chapters.read"}])
            );
        });
    }

    #[test]
    fn install_releases_changed_plugins_and_upgraded_dependencies() {
        block_on(async {
            let (_root, registry, _) = host();
            let events = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
            let host = TestbedHost::new(registry.clone(), Arc::new(StopRecorder(events.clone())));
            let base_v1 = package("demo.base", "1.0.0", json!([]), json!([]));
            registry
                .testbed_add_local_package(&base_v1, Some("demo.base"))
                .unwrap();
            let initial = call(
                &host,
                json!({"dependencies": {"demo.base": "^1.0"}}),
                vec![],
            )
            .await
            .0
            .unwrap();
            assert_eq!(initial["changed"], true);
            assert_eq!(events.lock().unwrap().as_slice(), &["demo.base".to_owned()]);
            events.lock().unwrap().clear();

            let mut authority = registry.desktop_authority_changes();
            assert!(!authority.has_changed().unwrap());

            let base_v2 = package("demo.base", "2.0.0", json!([]), json!([]));
            let app_v2 = package(
                "demo.app",
                "2.0.0",
                json!([]),
                json!([{"id": "demo.base", "range": "^2.0"}]),
            );
            registry
                .testbed_add_local_package(&base_v2, Some("demo.base"))
                .unwrap();
            registry
                .testbed_add_local_package(&app_v2, Some("demo.app"))
                .unwrap();

            let params = json!({
                "dependencies": {"demo.app": "^2.0", "demo.base": "^2.0"},
                "target": "demo.app",
            });
            let upgraded = call(&host, params.clone(), vec![]).await.0.unwrap();
            assert_eq!(upgraded["changed"], true);
            assert_eq!(upgraded["resolved"]["demo.base"], "2.0.0");
            assert_eq!(upgraded["resolved"]["demo.app"], "2.0.0");
            let expected = ["demo.app".to_owned(), "demo.base".to_owned()];
            assert_eq!(events.lock().unwrap().as_slice(), &expected);
            assert!(authority.has_changed().unwrap());
            authority.borrow_and_update();

            // Idempotent no-op repeat install must skip cleanup and authority broadcasts.
            events.lock().unwrap().clear();
            let repeat = call(&host, params, vec![]).await.0.unwrap();
            assert_eq!(repeat["changed"], false);
            assert!(events.lock().unwrap().is_empty());
            assert!(!authority.has_changed().unwrap());
        });
    }

    #[test]
    fn install_resolves_local_overrides_over_the_session() {
        block_on(async {
            let (_root, _registry, host) = host();
            let bytes = package("demo.override", "1.0.0", json!([]), json!([]));
            let frames = resolve_frames("resolve-1", "demo.override", "1.0.0", bytes);
            let params = json!({
                "dependencies": {"demo.override": "^1.0"},
                "localOverrides": ["demo.override"],
                "preview": true,
            });
            let (result, sent) = call(&host, params, frames).await;
            assert_eq!(
                result.unwrap()["plan"]["packages"][0]["id"],
                "demo.override"
            );
            let request: Value = serde_json::from_str(&sent[0]).unwrap();
            assert_eq!(request["id"], "resolve-1");
            assert_eq!(request["method"], "resolvePackage");
            assert_eq!(request["params"]["source"], "override");
            assert_eq!(request["params"]["range"], "^1.0");
            assert_eq!(request["params"]["platform"], "windows");
            // Preview must roll back the temporary override so the empty overlay stays empty.
            assert_eq!(
                host.select_install_version("demo.override", &VersionReq::STAR)
                    .unwrap_err()
                    .code,
                "catalog_unavailable"
            );

            let bad = package("demo.bad", "2.0.0", json!([]), json!([]));
            let frames = resolve_frames("resolve-1", "demo.bad", "1.0.0", bad);
            let params = json!({
                "dependencies": {"demo.bad": "^1.0"},
                "localOverrides": ["demo.bad"],
                "preview": true,
            });
            let error = call(&host, params, frames).await.0.unwrap_err();
            assert_eq!(error.code, "local_package_invalid");
            assert_eq!(
                host.select_install_version("demo.bad", &VersionReq::STAR)
                    .unwrap_err()
                    .code,
                "catalog_unavailable"
            );
        });
    }

    #[test]
    fn install_preview_and_failure_roll_back_overlay_overrides() {
        block_on(async {
            let (_root, registry, host) = host();
            let v1 = package_with_code(
                "demo.active",
                "1.0.0",
                json!([]),
                json!([]),
                b"export function activate() { return 1; }",
            );
            let v2 = package_with_code(
                "demo.active",
                "1.0.0",
                json!([]),
                json!([]),
                b"export function activate() { return 2; }",
            );
            let v2_sha = testbed_sha256(&v2);
            assert_ne!(testbed_sha256(&v1), v2_sha);
            registry
                .testbed_add_local_package(&v1, Some("demo.active"))
                .unwrap();
            let installed = call(
                &host,
                json!({"dependencies": {"demo.active": "^1.0"}}),
                vec![],
            )
            .await
            .0
            .unwrap();
            assert_eq!(installed["changed"], true);
            assert_eq!(installed["snapshot"]["active"], json!(["demo.active"]));

            // (a) preview: true with rebuilt same-version override must not untrust active plugin.
            let frames = resolve_frames("resolve-1", "demo.active", "1.0.0", v2);
            let preview = call(
                &host,
                json!({
                    "dependencies": {"demo.active": "^1.0"},
                    "localOverrides": ["demo.active"],
                    "preview": true,
                }),
                frames,
            )
            .await
            .0
            .unwrap();
            assert_eq!(preview["plan"]["packages"][0]["digest"], v2_sha);
            assert_eq!(preview["plan"]["packages"][0]["alreadyActive"], false);
            let state = host.state().await;
            assert_eq!(state["active"], json!(["demo.active"]));
            assert_eq!(state["installed"][0]["trusted"], true);
            assert!(registry.active_executable("demo.active").await.is_some());

            // (b) Partial multi-override failure must roll back earlier ingested overrides.
            let app = package("demo.app", "1.0.0", json!([]), json!([]));
            let mut frames = resolve_frames("resolve-1", "demo.app", "1.0.0", app);
            frames.push(Message::Text(
                json!({
                    "v": 1,
                    "id": "resolve-2",
                    "error": {"code": "local_package_invalid", "message": "broken dep"},
                })
                .to_string()
                .into(),
            ));
            let error = call(
                &host,
                json!({
                    "dependencies": {"demo.app": "^1.0", "demo.dep": "^1.0"},
                    "target": "demo.app",
                    "localOverrides": ["demo.app", "demo.dep"],
                }),
                frames,
            )
            .await
            .0
            .unwrap_err();
            assert_eq!(error.code, "local_package_invalid");
            assert_eq!(
                host.select_install_version("demo.app", &VersionReq::STAR)
                    .unwrap_err()
                    .code,
                "package_not_found"
            );

            // (c) Failed apply_install (e.g. permission_required) must roll back ingested overrides.
            let guarded = package(
                "demo.guarded",
                "1.0.0",
                json!([{"name": "chapters.read"}]),
                json!([]),
            );
            let frames = resolve_frames("resolve-1", "demo.guarded", "1.0.0", guarded);
            let error = call(
                &host,
                json!({
                    "dependencies": {"demo.guarded": "^1.0"},
                    "localOverrides": ["demo.guarded"],
                    "grants": {"demo.guarded": []},
                }),
                frames,
            )
            .await
            .0
            .unwrap_err();
            assert_eq!(error.code, "permission_required");
            assert_eq!(
                host.select_install_version("demo.guarded", &VersionReq::STAR)
                    .unwrap_err()
                    .code,
                "package_not_found"
            );
        });
    }

    #[test]
    fn install_rejects_invalid_requests_and_unsatisfied_dependencies() {
        block_on(async {
            let (_root, registry, host) = host();
            let base = package("demo.base", "1.2.0", json!([]), json!([]));
            let extra = package("demo.extra", "1.0.0", json!([]), json!([]));
            let target = package(
                "demo.target",
                "2.0.0",
                json!([{"name": "chapters.read"}]),
                json!([{"id": "demo.base", "range": "^1.2"}]),
            );
            registry
                .testbed_add_local_package(&base, Some("demo.base"))
                .unwrap();
            registry
                .testbed_add_local_package(&extra, Some("demo.extra"))
                .unwrap();
            registry
                .testbed_add_local_package(&target, Some("demo.target"))
                .unwrap();
            for params in [
                json!({}),
                json!({"dependencies": {"demo.base": "^1", "demo.target": "^2"}}),
                json!({"dependencies": {"demo.target": "^2"}, "omit": ["bad id"]}),
                json!({"dependencies": {"demo.target": "^2"}, "grants": "all"}),
                json!({"dependencies": {"demo.target": "^2"}, "grants": {"bad id": []}}),
                json!({"dependencies": {"demo.target": "^2"}, "grants": {"demo.target": ["chapters.read"]}}),
            ] {
                assert_eq!(
                    call(&host, params, vec![]).await.0.unwrap_err().code,
                    "invalid_request"
                );
            }
            let missing = call(
                &host,
                json!({"dependencies": {"demo.missing": "*"}, "preview": true}),
                vec![],
            )
            .await
            .0;
            assert_eq!(missing.unwrap_err().code, "package_not_found");
            let range = call(
                &host,
                json!({
                    "dependencies": {"demo.target": "^2", "demo.base": "^2"},
                    "target": "demo.target",
                    "preview": true,
                }),
                vec![],
            )
            .await
            .0;
            assert_eq!(range.unwrap_err().code, "dependency_range_unsatisfied");

            // Deactivated installed plugin must not satisfy a non-root dependency constraint.
            call(
                &host,
                json!({"dependencies": {"demo.extra": "^1.0"}}),
                vec![],
            )
            .await
            .0
            .unwrap();
            host.set_active("demo.extra", false).await.unwrap();
            let inactive = call(
                &host,
                json!({
                    "dependencies": {"demo.target": "^2", "demo.extra": "^1.0"},
                    "target": "demo.target",
                    "preview": true,
                }),
                vec![],
            )
            .await
            .0;
            assert_eq!(inactive.unwrap_err().code, "dependency_range_unsatisfied");

            let denied = call(
                &host,
                json!({"dependencies": {"demo.target": "^2"}, "grants": {"demo.target": []}}),
                vec![],
            )
            .await
            .0;
            assert_eq!(denied.unwrap_err().code, "permission_required");
            let granted = json!({"demo.target": [{"name": "chapters.read"}]});
            let params = json!({"dependencies": {"demo.target": "^2"}, "grants": granted});
            let applied = call(&host, params.clone(), vec![]).await.0.unwrap();
            assert_eq!(applied["changed"], true);
            assert_eq!(
                applied["granted"]["demo.target"],
                json!([{"name": "chapters.read"}])
            );
            assert_eq!(
                call(&host, params, vec![]).await.0.unwrap()["changed"],
                false
            );
        });
    }

    #[test]
    fn install_records_target_and_uninstall_clears_it() {
        block_on(async {
            let (_root, registry, host) = host();
            let target = package("demo.record", "1.0.0", json!([]), json!([]));
            registry
                .testbed_add_local_package(&target, Some("demo.record"))
                .unwrap();
            call(
                &host,
                json!({"dependencies": {"demo.record": "^1.0"}, "omit": ["demo.optional"]}),
                vec![],
            )
            .await
            .0
            .unwrap();
            let record = registry.testbed_install_record().unwrap();
            assert_eq!(record.target, "demo.record");
            assert!(record.omit.contains("demo.optional"));
            assert!(record.dependencies.is_none());
            host.uninstall("demo.record", true).await.unwrap();
            assert!(registry.testbed_install_record().is_none());
        });
    }

    #[test]
    fn install_record_is_cleared_by_reset_profile() {
        use crate::testbed::platform::{ProfileStore, testing::TestingPlatform};
        block_on(async {
            let temp = tempfile::tempdir().unwrap();
            let platform = TestingPlatform::new(temp.path());
            let profile = temp.path().join("profile");
            platform
                .ensure_private_dir(&profile, Some(temp.path()))
                .unwrap();
            platform.write_marker(&profile).unwrap();
            let registry = Arc::new(
                PluginRegistry::new(profile.join("data"), Version::new(0, 6, 5), "app.bilimusic")
                    .with_testbed_overlay(),
            );
            let host = TestbedHost::registry(registry.clone());
            let target = package("demo.target", "1.0.0", json!([]), json!([]));
            registry
                .testbed_add_local_package(&target, Some("demo.target"))
                .unwrap();
            call(
                &host,
                json!({"dependencies": {"demo.target": "^1.0"}}),
                vec![],
            )
            .await
            .0
            .unwrap();
            assert!(registry.testbed_install_record().is_some());
            platform.reset_profile(&profile).unwrap();
            assert!(registry.testbed_install_record().is_none());
        });
    }

    fn installed_contains(state: &Value, id: &str) -> bool {
        state["installed"]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item["id"] == id))
    }

    async fn patch_error(host: &TestbedHost, params: Value) -> &'static str {
        call_method("patchInstall", host, params, vec![])
            .await
            .0
            .unwrap_err()
            .code
    }

    #[test]
    fn patch_install_updates_unlisted_and_removed_direct_dependencies() {
        block_on(async {
            let (_root, registry, host) = host();
            let target = package(
                "demo.target",
                "2.0.0",
                json!([{"name": "chapters.read"}]),
                json!([
                    {"id": "demo.base", "range": "^1.2"},
                    {"id": "demo.extra", "range": "^1.0"},
                    {"id": "demo.optional", "range": "^1.0", "optional": true}
                ]),
            );
            let simple = |id: &str, version: &str| package(id, version, json!([]), json!([]));
            for (id, bytes) in [
                ("demo.base", simple("demo.base", "1.2.0")),
                ("demo.base", simple("demo.base", "2.0.0")),
                ("demo.extra", simple("demo.extra", "1.0.0")),
                ("demo.dep2", simple("demo.dep2", "1.0.0")),
                ("demo.target", target),
            ] {
                registry
                    .testbed_add_local_package(&bytes, Some(id))
                    .unwrap();
            }
            let installed = call(
                &host,
                json!({
                    "dependencies": {"demo.target": "^2", "demo.base": "^1.2", "demo.extra": "^1.0"},
                    "target": "demo.target",
                    "omit": ["demo.optional"]
                }),
                vec![],
            )
            .await
            .0
            .unwrap();
            assert_eq!(installed["changed"], true);
            let record = host.install_record().unwrap();
            assert_eq!(record.target, "demo.target");
            assert!(record.omit.contains("demo.optional"));
            assert!(record.dependencies.is_none());

            let patch = json!({"override": {"demo.base": "^2.0"}, "remove": []});
            let applied = call_method("patchInstall", &host, patch.clone(), vec![])
                .await
                .0
                .unwrap();
            assert_eq!(applied["changed"], true);
            assert_eq!(
                applied["resolved"],
                json!({"demo.base": "2.0.0", "demo.target": "2.0.0"})
            );
            assert_eq!(
                applied["snapshot"]["active"],
                json!(["demo.base", "demo.target"])
            );
            assert!(!installed_contains(&applied["snapshot"], "demo.extra"));
            let record = host.install_record().unwrap();
            assert!(record.omit.contains("demo.optional"));
            assert_eq!(
                record.dependencies.as_ref().unwrap().get("demo.base"),
                Some(&"^2.0".to_owned())
            );

            let repeat = call_method("patchInstall", &host, patch, vec![])
                .await
                .0
                .unwrap();
            assert_eq!(repeat["changed"], false);

            let removed = call_method(
                "patchInstall",
                &host,
                json!({
                    "override": {"demo.base": "^2.0", "demo.dep2": "^1.0"},
                    "remove": ["demo.base"]
                }),
                vec![],
            )
            .await
            .0
            .unwrap();
            assert_eq!(removed["changed"], true);
            assert_eq!(
                removed["resolved"],
                json!({"demo.dep2": "1.0.0", "demo.target": "2.0.0"})
            );
            assert_eq!(
                removed["snapshot"]["active"],
                json!(["demo.dep2", "demo.target"])
            );
            assert!(!installed_contains(&removed["snapshot"], "demo.base"));
        });
    }

    #[test]
    fn patch_install_resolves_local_overrides_and_rejects_stale_context() {
        block_on(async {
            let (root, registry, host) = host();
            let valid = json!({"override": {}, "remove": []});
            assert_eq!(patch_error(&host, valid.clone()).await, "stale_context");
            let target = package("demo.target", "1.0.0", json!([]), json!([]));
            registry
                .testbed_add_local_package(&target, Some("demo.target"))
                .unwrap();
            call(
                &host,
                json!({"dependencies": {"demo.target": "^1.0"}}),
                vec![],
            )
            .await
            .0
            .unwrap();

            let local = package("demo.local", "1.0.0", json!([]), json!([]));
            let frames = resolve_frames("resolve-1", "demo.local", "1.0.0", local);
            let (result, sent) = call_method(
                "patchInstall",
                &host,
                json!({"override": {}, "remove": [], "localOverrides": ["demo.local"]}),
                frames,
            )
            .await;
            let applied = result.unwrap();
            assert_eq!(applied["changed"], true);
            assert_eq!(applied["resolved"]["demo.local"], "1.0.0");
            assert_eq!(
                applied["snapshot"]["active"],
                json!(["demo.local", "demo.target"])
            );
            let resolve_request: Value = serde_json::from_str(&sent[0]).unwrap();
            assert_eq!(resolve_request["params"]["range"], "*");
            assert_eq!(resolve_request["params"]["source"], "override");
            assert_eq!(resolve_request["params"]["platform"], "windows");

            for params in [
                json!({}),
                json!({"override": {}}),
                json!({"override": {}, "remove": "demo.base"}),
                json!({"override": {"demo.target": "^1.0"}, "remove": []}),
                json!({"override": {"bad id": "^1.0"}, "remove": []}),
                json!({"override": {"demo.other": "nope"}, "remove": []}),
                json!({"override": {}, "remove": ["demo.target"]}),
                json!({"override": {}, "remove": ["bad id"]}),
                json!({"override": {}, "remove": [], "localOverrides": ["demo.target"]}),
                json!({"override": {}, "remove": [], "localOverrides": ["bad id"]}),
                json!({"override": {}, "remove": [], "grants": "all"}),
                json!({"override": {}, "remove": [], "unknown": true}),
            ] {
                assert_eq!(patch_error(&host, params).await, "invalid_request");
            }

            host.set_active("demo.target", false).await.unwrap();
            assert_eq!(patch_error(&host, valid.clone()).await, "stale_context");
            host.uninstall("demo.target", true).await.unwrap();
            assert!(host.install_record().is_none());
            assert_eq!(patch_error(&host, valid.clone()).await, "stale_context");

            call(
                &host,
                json!({"dependencies": {"demo.target": "^1.0"}}),
                vec![],
            )
            .await
            .0
            .unwrap();
            std::fs::write(root.path().join("testbed-install.json"), b"{broken").unwrap();
            assert!(host.install_record().is_none());
            assert_eq!(patch_error(&host, valid).await, "stale_context");
        });
    }
}
