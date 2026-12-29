use super::{HostCallback, Outcome, PluginFailure, PluginRuntime};
use crate::infrastructure::plugins::{
    Configuration, ExecutablePlugin, PluginError, PrivateStorage, StoragePatch,
};
use semver::Version;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

const PAGE_SIZE: usize = 50;

/// Validate the entry and run its optional storage migration in a separate, restricted worker.
/// The caller owns the snapshot and passes the returned state to the activation transaction.
pub async fn prepare_candidate(
    plugin: ExecutablePlugin,
    previous_version: Option<Version>,
    storage: PrivateStorage,
    account: Option<String>,
) -> Result<PrivateStorage, PluginError> {
    prepare_debug_candidate(plugin, previous_version, storage, account, None).await
}
pub(crate) async fn prepare_debug_candidate(
    plugin: ExecutablePlugin,
    previous_version: Option<Version>,
    mut storage: PrivateStorage,
    account: Option<String>,
    debug: Option<super::DebugSink>,
) -> Result<PrivateStorage, PluginError> {
    let manifest = &plugin.manifest;
    let source = manifest
        .entry
        .as_deref()
        .map(|entry| {
            plugin
                .asset(entry)
                .and_then(|bytes| std::str::from_utf8(bytes).ok())
                .ok_or(PluginError::Preparation)
                .map(str::to_owned)
        })
        .transpose()?;
    if let Some(config) = manifest.contributes.get("configuration") {
        let config = Configuration::parse(config).map_err(|_| PluginError::Preparation)?;
        let jobs = storage
            .settings
            .migration_inputs(&config)
            .map_err(|_| PluginError::Preparation)?;
        for (partition, input) in jobs {
            let output = match &source {
                Some(source) => migrate_settings(source, input).await?,
                None => input["values"].clone(),
            };
            let values = serde_json::from_value(output).map_err(|_| PluginError::Preparation)?;
            storage
                .settings
                .replace(&config, &partition, values)
                .map_err(|_| PluginError::Preparation)?;
        }
    } else {
        storage.settings = Default::default();
    }
    let Some(source) = source else {
        return Ok(storage);
    };
    let context = json!({"previousVersion": previous_version, "version": manifest.version});
    let candidate = Arc::new(Mutex::new(storage));
    let staged = candidate.clone();
    let account = Arc::new(account);
    let callback: HostCallback = Arc::new(move |call| {
        let staged = staged.clone();
        let account = account.clone();
        Box::pin(async move {
            if *call.cancelled.borrow() || call.invocation != "prepare" {
                return Err(PluginFailure::stopped());
            }
            let mut storage = staged.lock().map_err(|_| internal())?;
            handle(&mut storage, account.as_deref(), &call.method, &call.args)
        })
    });
    PluginRuntime::probe(source, context, callback, debug)
        .await
        .map_err(|_| PluginError::Preparation)?;
    // The worker returns readiness only after its migration calls are complete. The
    // temporary worker explicitly exits after that frame, without entering live mode.
    let storage = candidate.lock().map_err(|_| PluginError::Storage)?.clone();
    Ok(storage)
}

async fn migrate_settings(source: &str, input: Value) -> Result<Value, PluginError> {
    let result = Arc::new(Mutex::new(None));
    let staged = result.clone();
    let callback: HostCallback = Arc::new(move |call| {
        let staged = staged.clone();
        Box::pin(async move {
            if *call.cancelled.borrow() || call.invocation != "prepare" {
                return Err(PluginFailure::stopped());
            }
            let [value] = call.args.as_slice() else {
                return Err(invalid());
            };
            if call.method != "settings.migration.write" || !value.is_object() {
                return Err(denied());
            }
            let mut output = staged.lock().map_err(|_| internal())?;
            if output.is_some() {
                return Err(invalid());
            }
            *output = Some(value.clone());
            Ok(Value::Null)
        })
    });
    PluginRuntime::probe(
        source.to_owned(),
        json!({"settingsMigration": input}),
        callback,
        None,
    )
    .await
    .map_err(|_| PluginError::Preparation)?;
    result
        .lock()
        .map_err(|_| PluginError::Storage)?
        .take()
        .ok_or(PluginError::Preparation)
}

fn invalid() -> PluginFailure {
    PluginFailure::new("invalid_argument", "插件迁移参数无效")
}

fn denied() -> PluginFailure {
    PluginFailure::new("permission_denied", "插件迁移只能访问已暂存的私有存储")
}

fn internal() -> PluginFailure {
    PluginFailure::new("internal", "插件迁移存储不可用")
}

fn partition<'a>(
    selection: Option<&Value>,
    account: Option<&'a str>,
) -> Result<&'a str, PluginFailure> {
    match selection {
        None | Some(Value::Null) => Ok("device"),
        Some(Value::String(name)) if name == "device" => Ok("device"),
        Some(Value::String(name)) if name == "account" => account.ok_or_else(denied),
        Some(_) => Err(denied()),
    }
}

fn handle(
    storage: &mut PrivateStorage,
    account: Option<&str>,
    method: &str,
    args: &[Value],
) -> Outcome {
    match method {
        "storage.get" => {
            let [keys, options @ ..] = args else {
                return Err(invalid());
            };
            if options.len() > 1 {
                return Err(invalid());
            }
            let partition = partition(
                options.first().and_then(|value| value.get("partition")),
                account,
            )?;
            let keys: Vec<String> = serde_json::from_value(keys.clone()).map_err(|_| invalid())?;
            if keys.is_empty() || keys.len() > 200 {
                return Err(invalid());
            }
            let entries = storage.get(partition, &keys).map_err(storage_failure)?;
            serde_json::to_value(entries).map_err(|_| internal())
        }
        "storage.scan" => {
            let [input] = args else {
                return Err(invalid());
            };
            let input = input.as_object().ok_or_else(invalid)?;
            let partition = partition(input.get("partition"), account)?;
            let prefix = input
                .get("prefix")
                .map_or(Some(""), Value::as_str)
                .ok_or_else(invalid)?;
            let offset = match input.get("cursor") {
                None => 0,
                Some(value) => value
                    .as_str()
                    .and_then(|offset| offset.parse::<usize>().ok())
                    .ok_or_else(invalid)?,
            };
            let rows = storage.scan(partition, prefix).map_err(storage_failure)?;
            let end = offset.saturating_add(PAGE_SIZE);
            let has_more = rows.len() > end;
            let items: Vec<_> = rows.into_iter().skip(offset).take(PAGE_SIZE).collect();
            if has_more {
                Ok(json!({"items": items, "next": end.to_string()}))
            } else {
                Ok(json!({"items": items}))
            }
        }
        "storage.commit" => {
            let [input] = args else {
                return Err(invalid());
            };
            let mut input = input.as_object().cloned().ok_or_else(invalid)?;
            let partition = partition(input.remove("partition").as_ref(), account)?;
            let patch: StoragePatch =
                serde_json::from_value(Value::Object(input)).map_err(|_| invalid())?;
            let revision = storage.apply(partition, patch).map_err(storage_failure)?;
            Ok(Value::String(revision))
        }
        _ => Err(denied()),
    }
}

fn storage_failure(error: PluginError) -> PluginFailure {
    match error {
        PluginError::PermissionRequired => denied(),
        PluginError::StorageConflict => PluginFailure::new("conflict", "插件迁移数据已变化"),
        PluginError::StorageQuota => PluginFailure::new("limit_exceeded", "插件迁移超出存储配额"),
        PluginError::StaleContext => PluginFailure::new("stale_context", "插件迁移会话已变化"),
        PluginError::Storage => internal(),
        _ => invalid(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_changes_only_the_staged_data_and_enforces_its_scope() {
        let mut original = PrivateStorage::default();
        let first = handle(
            &mut original,
            None,
            "storage.commit",
            &[json!({"set":{"setting":"before"},"expected":{"setting":null}})],
        )
        .unwrap();
        let mut staged = original.clone();
        let change = json!({"set":{"setting":"after"},"expected":{"setting":first}});
        handle(
            &mut staged,
            None,
            "storage.commit",
            std::slice::from_ref(&change),
        )
        .unwrap();
        let conflict = handle(&mut staged, None, "storage.commit", &[change]).unwrap_err();
        assert_eq!(conflict.code, "conflict");
        for (storage, value) in [(&mut original, "before"), (&mut staged, "after")] {
            let rows = handle(storage, None, "storage.get", &[json!(["setting"])]).unwrap();
            assert_eq!(rows[0]["value"], value);
        }
        for (method, args) in [
            ("http.request", vec![json!({"url":"https://example.test"})]),
            (
                "storage.get",
                vec![json!(["setting"]), json!({"partition":"account"})],
            ),
            (
                "storage.get",
                vec![
                    json!(["setting"]),
                    json!({"partition":{"connection":"opaque"}}),
                ],
            ),
        ] {
            assert_eq!(
                handle(&mut staged, None, method, &args).unwrap_err().code,
                "permission_denied"
            );
        }
        handle(
            &mut staged,
            Some("account:123"),
            "storage.commit",
            &[json!({"partition":"account","set":{"setting":"account only"}})],
        )
        .unwrap();
        let account = handle(
            &mut staged,
            Some("account:123"),
            "storage.scan",
            &[json!({"partition":"account","prefix":"set"})],
        )
        .unwrap();
        assert_eq!(account["items"][0]["value"], "account only");
        let guest = handle(
            &mut staged,
            Some("account:guest"),
            "storage.scan",
            &[json!({"partition":"account"})],
        )
        .unwrap();
        assert_eq!(guest, json!({"items":[]}));
    }
}
