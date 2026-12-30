//! `install` control method mapped onto the single-target install planner.
//!
//! Local overrides are resolved over the active control session and added to
//! the testbed-only overlay before the root catalog version is selected.
use super::{
    host::{CommandError, TestbedHost},
    resolve::{PackageResolver, ResolveSource, ResolvedPackage},
};
use crate::infrastructure::plugins::{
    Grant, InstallPlan, PlanConsent, testbed_declared_grants, valid_plugin_id,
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

fn invalid(message: &'static str) -> CommandError {
    CommandError::new("invalid_request", message)
}

fn parse_request(value: &Value) -> Result<Request, CommandError> {
    let params = value.get("params").cloned().unwrap_or(Value::Null);
    let params: InstallParams =
        serde_json::from_value(params).map_err(|_| invalid("invalid install params"))?;
    if matches!(&params.grants, Some(InstallGrants::Declared(v)) if v != "declared") {
        return Err(invalid("grants must be \"declared\" or an object"));
    }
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

async fn ingest_overrides(
    request: &Request,
    host: &TestbedHost,
    mut resolver: Option<&mut PackageResolver<'_>>,
) -> Result<(), CommandError> {
    for id in &request.params.local_overrides {
        let Some(resolver) = resolver.as_deref_mut() else {
            return Err(CommandError::new(
                "internal_error",
                "resolvePackage transport is unavailable",
            ));
        };
        let range = request
            .params
            .dependencies
            .get(id)
            .map(String::as_str)
            .unwrap_or("*");
        let found = resolver.resolve(id, range, ResolveSource::Override).await?;
        let ResolvedPackage::Found { version, bytes, .. } = found else {
            return Err(CommandError::new(
                "local_package_invalid",
                "local override did not resolve to a package",
            ));
        };
        host.add_local_package(id, &version, &bytes)?;
    }
    Ok(())
}

fn installed_versions(state: &Value) -> BTreeMap<String, Version> {
    let items = state.get("installed").and_then(Value::as_array);
    items
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let id = item.get("id")?.as_str()?;
            let version = Version::parse(item.get("version")?.as_str()?).ok()?;
            Some((id.to_owned(), version))
        })
        .collect()
}

fn check_dependencies(
    request: &Request,
    plan: &InstallPlan,
    installed: &BTreeMap<String, Version>,
) -> Result<(), CommandError> {
    for (id, range) in &request.deps {
        if id == &request.root {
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

fn consent_grants(params: &InstallParams, plan: &InstallPlan) -> BTreeMap<String, Vec<Grant>> {
    match &params.grants {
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
    ingest_overrides(&request, host, resolver).await?;
    let root_range = request
        .deps
        .get(&request.root)
        .cloned()
        .unwrap_or(VersionReq::STAR);
    let version = host.select_install_version(&request.root, &root_range)?;
    let plan = host
        .preview_install(&request.root, &version, &request.params.omit)
        .await?;
    let before = host.state().await;
    check_dependencies(&request, &plan, &installed_versions(&before))?;
    if request.params.preview {
        return Ok(json!({"plan": plan}));
    }
    let grants = consent_grants(&request.params, &plan);
    host.apply_install(PlanConsent {
        id: plan.id.clone(),
        target: request.root.clone(),
        version,
        omitted: request.params.omit.clone(),
        grants,
    })
    .await?;
    let after = host.state().await;
    let changed = before != after || plan.packages.iter().any(|row| !row.already_active);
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
        "changed": changed,
        "granted": granted,
    }))
}

#[cfg(test)]
#[rustfmt::skip]
mod tests {
    use super::*;
    use crate::infrastructure::plugins::{PluginRegistry, testbed_sha256};
    use crate::testbed::host::CleanupEvent;
    use axum::extract::ws::Message;
    use std::{sync::Arc, time::Duration};
    fn package(id: &str, version: &str, permissions: Value, deps: Value) -> Vec<u8> {
        use std::io::{Cursor, Write};
        let mut manifest = json!({"format": "bmplugin/1", "id": id, "version": version, "hostApiVersion": 2, "minAppVersion": "0.4.7", "platforms": ["windows"], "permissions": permissions, "entry": "code/main.js"});
        if deps != json!([]) { manifest["dependencies"] = deps; }
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new())); let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        zip.start_file("manifest.json", options).unwrap();
        zip.write_all(&serde_json::to_vec(&manifest).unwrap()).unwrap();
        zip.start_file("code/main.js", options).unwrap();
        zip.write_all(b"export function activate() {}").unwrap();
        zip.finish().unwrap().into_inner()
    }
    fn host() -> (tempfile::TempDir, Arc<PluginRegistry>, TestbedHost) {
        let root = tempfile::tempdir().unwrap(); let registry = Arc::new(PluginRegistry::new(root.path().to_path_buf(), Version::new(0, 6, 5), "app.bilimusic").with_testbed_overlay());
        (root, registry.clone(), TestbedHost::registry(registry))
    }
    async fn call(host: &TestbedHost, params: Value, frames: Vec<Message>) -> (Result<Value, CommandError>, Vec<String>) {
        let mut next = 0;
        let mut resolver = PackageResolver::mock(frames, &mut next, Duration::from_secs(1), "windows");
        let value = json!({"v": 1, "id": "i1", "method": "install", "params": params});
        let result = install(&value, host, Some(&mut resolver)).await;
        (result, resolver.sent_frames().to_vec())
    }
    fn block_on<F: std::future::Future>(future: F) -> F::Output { tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(future) }
    #[test]
    fn install_previews_applies_grants_and_repeats_idempotently() {
        block_on(async {
            let (_root, registry, host) = host();
            let target = package("demo.target", "2.0.0", json!([{"name": "chapters.read"}]), json!([{"id": "demo.base", "range": "^1.2"}]));
            let base = package("demo.base", "1.2.0", json!([]), json!([]));
            registry.testbed_add_local_package(&base, Some("demo.base")).unwrap();
            registry.testbed_add_local_package(&target, Some("demo.target")).unwrap();
            let deps = json!({"demo.target": "^2.0", "demo.base": "^1.2"});
            let preview = call(&host, json!({"dependencies": deps.clone(), "target": "demo.target", "preview": true}), vec![]).await.0.unwrap();
            assert!(preview.get("snapshot").is_none());
            assert_eq!(preview["plan"]["packages"].as_array().unwrap().len(), 2);
            let params = json!({"dependencies": deps, "target": "demo.target"});
            let applied = call(&host, params.clone(), vec![]).await.0.unwrap();
            assert_eq!(applied["changed"], true);
            assert_eq!(applied["resolved"]["demo.base"], "1.2.0");
            assert_eq!(applied["resolved"]["demo.target"], "2.0.0");
            assert_eq!(applied["granted"]["demo.target"], json!([{"name": "chapters.read"}]));
            assert_eq!(applied["granted"]["demo.base"], json!([]));
            assert_eq!(applied["snapshot"]["active"], json!(["demo.base", "demo.target"]));
            let again = call(&host, params, vec![]).await.0.unwrap();
            assert_eq!(again["changed"], false);
            assert_eq!(again["plan"]["packages"][0]["alreadyActive"], true);
            assert_eq!(again["granted"]["demo.target"], json!([{"name": "chapters.read"}]));
        });
    }
    #[test]
    fn install_releases_changed_plugins_and_upgraded_dependencies() {
        block_on(async {
            let (_root, registry, _) = host();
            let events = Arc::new(std::sync::Mutex::new(Vec::<CleanupEvent>::new()));
            let hook = events.clone();
            let host = TestbedHost::with_cleanup_hook(registry.clone(), move |event| hook.lock().unwrap().push(event));
            let base = package("demo.base", "1.0.0", json!([]), json!([]));
            let app = package("demo.app", "2.0.0", json!([]), json!([{"id": "demo.base", "range": "^1.0"}]));
            registry.testbed_add_local_package(&base, Some("demo.base")).unwrap();
            registry.testbed_add_local_package(&app, Some("demo.app")).unwrap();
            let params = json!({"dependencies": {"demo.app": "^2", "demo.base": "^1"}, "target": "demo.app"});
            call(&host, params, vec![]).await.0.unwrap();
            let expected = [CleanupEvent::Plugin("demo.app".into()), CleanupEvent::Plugin("demo.base".into())];
            assert_eq!(events.lock().unwrap().as_slice(), &expected);
        });
    }
    #[test]
    fn install_resolves_local_overrides_over_the_session() {
        block_on(async {
            let (_root, _registry, host) = host();
            let bytes = package("demo.override", "1.0.0", json!([]), json!([]));
            let header = json!({"v": 1, "id": "resolve-1", "result": {"id": "demo.override", "version": "1.0.0", "sha256": testbed_sha256(&bytes), "size": bytes.len()}}).to_string();
            let frames = vec![Message::Text(header.into()), Message::Binary(bytes.into())];
            let params = json!({"dependencies": {"demo.override": "^1.0"}, "localOverrides": ["demo.override"], "preview": true});
            let (result, sent) = call(&host, params, frames).await;
            assert_eq!(result.unwrap()["plan"]["packages"][0]["id"], "demo.override");
            let request: Value = serde_json::from_str(&sent[0]).unwrap();
            assert_eq!(request["id"], "resolve-1");
            assert_eq!(request["method"], "resolvePackage");
            assert_eq!(request["params"]["source"], "override");
            assert_eq!(request["params"]["range"], "^1.0");
            assert_eq!(request["params"]["platform"], "windows");
            let bad = package("demo.bad", "2.0.0", json!([]), json!([]));
            let header = json!({"v": 1, "id": "resolve-1", "result": {"id": "demo.bad", "version": "1.0.0", "sha256": testbed_sha256(&bad), "size": bad.len()}}).to_string();
            let frames = vec![Message::Text(header.into()), Message::Binary(bad.into())];
            let params = json!({"dependencies": {"demo.bad": "^1.0"}, "localOverrides": ["demo.bad"], "preview": true});
            let error = call(&host, params, frames).await.0.unwrap_err();
            assert_eq!(error.code, "local_package_invalid");
            assert_eq!(host.select_install_version("demo.bad", &VersionReq::STAR).unwrap_err().code, "package_not_found");
        });
    }
    #[test]
    fn install_rejects_invalid_requests_and_unsatisfied_dependencies() {
        block_on(async {
            let (_root, registry, host) = host();
            let base = package("demo.base", "1.2.0", json!([]), json!([]));
            let target = package("demo.target", "2.0.0", json!([{"name": "chapters.read"}]), json!([{"id": "demo.base", "range": "^1.2"}]));
            registry.testbed_add_local_package(&base, Some("demo.base")).unwrap();
            registry.testbed_add_local_package(&target, Some("demo.target")).unwrap();
            for params in [
                json!({}), json!({"dependencies": {"demo.base": "^1", "demo.target": "^2"}}),
                json!({"dependencies": {"demo.target": "^2"}, "omit": ["bad id"]}), json!({"dependencies": {"demo.target": "^2"}, "grants": "all"}),
                json!({"dependencies": {"demo.target": "^2"}, "grants": {"demo.target": ["chapters.read"]}}),
            ] {
                assert_eq!(call(&host, params, vec![]).await.0.unwrap_err().code, "invalid_request");
            }
            let missing = call(&host, json!({"dependencies": {"demo.missing": "*"}, "preview": true}), vec![]).await.0;
            assert_eq!(missing.unwrap_err().code, "package_not_found");
            let range = call(&host, json!({"dependencies": {"demo.target": "^2", "demo.base": "^2"}, "target": "demo.target", "preview": true}), vec![]).await.0;
            assert_eq!(range.unwrap_err().code, "dependency_range_unsatisfied");
            let denied = call(&host, json!({"dependencies": {"demo.target": "^2"}, "grants": {"demo.target": []}}), vec![]).await.0;
            assert_eq!(denied.unwrap_err().code, "permission_required");
            let granted = json!({"demo.target": [{"name": "chapters.read"}]});
            let params = json!({"dependencies": {"demo.target": "^2"}, "grants": granted});
            let applied = call(&host, params.clone(), vec![]).await.0.unwrap();
            assert_eq!(applied["changed"], true);
            assert_eq!(applied["granted"]["demo.target"], json!([{"name": "chapters.read"}]));
            assert_eq!(call(&host, params, vec![]).await.0.unwrap()["changed"], false);
        });
    }
}
