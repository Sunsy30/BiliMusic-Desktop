use super::profile::{TestbedError, assert_private_directory, assert_private_file};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};

const SECRETS_FILE: &str = "secrets.json";
const MAX_SECRETS_BYTES: u64 = 4 * 1024 * 1024;
static SECRETS_IO: Mutex<()> = Mutex::new(());

type SecretMap = BTreeMap<String, BTreeMap<String, String>>;

fn secrets_path(secrets_dir: &Path) -> PathBuf {
    secrets_dir.join(SECRETS_FILE)
}

fn parse_store(text: &str) -> Result<SecretMap, TestbedError> {
    let value: Value = serde_json::from_str(text)
        .map_err(|_| TestbedError::new(super::profile::EXIT_INIT, "secret store is invalid"))?;
    let object = value
        .as_object()
        .ok_or_else(|| TestbedError::new(super::profile::EXIT_INIT, "secret store is invalid"))?;
    let mut store = SecretMap::new();
    for (service, entries) in object {
        let entries = entries.as_object().ok_or_else(|| {
            TestbedError::new(super::profile::EXIT_INIT, "secret store is invalid")
        })?;
        let mut values = BTreeMap::new();
        for (key, value) in entries {
            let value = value.as_str().ok_or_else(|| {
                TestbedError::new(super::profile::EXIT_INIT, "secret store is invalid")
            })?;
            values.insert(key.clone(), value.to_owned());
        }
        store.insert(service.clone(), values);
    }
    Ok(store)
}

fn load(secrets_dir: &Path) -> Result<SecretMap, TestbedError> {
    assert_private_directory(secrets_dir)?;
    let path = secrets_path(secrets_dir);
    let Some(meta) = fs::symlink_metadata(&path).map(Some).or_else(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            Ok(None)
        } else {
            Err(TestbedError::new(
                super::profile::EXIT_INIT,
                "secret store is inaccessible",
            ))
        }
    })?
    else {
        return Ok(SecretMap::new());
    };
    if meta.len() > MAX_SECRETS_BYTES {
        return Err(TestbedError::new(
            super::profile::EXIT_INIT,
            "secret store is invalid",
        ));
    }
    assert_private_file(&path)?;
    let text = fs::read_to_string(&path).map_err(|_| {
        TestbedError::new(super::profile::EXIT_INIT, "secret store is inaccessible")
    })?;
    parse_store(&text)
}

fn save(secrets_dir: &Path, store: &SecretMap) -> Result<(), TestbedError> {
    assert_private_directory(secrets_dir)?;
    let text = serde_json::to_string(store).map_err(|_| {
        TestbedError::new(
            super::profile::EXIT_INIT,
            "secret store could not be encoded",
        )
    })?;
    if text.len() as u64 > MAX_SECRETS_BYTES {
        return Err(TestbedError::new(
            super::profile::EXIT_INIT,
            "secret store is too large",
        ));
    }
    let temp_path = secrets_dir.join(format!("secrets-{}.tmp", uuid::Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temp_path).map_err(|_| {
        TestbedError::new(
            super::profile::EXIT_INIT,
            "secret store could not be written",
        )
    })?;
    let write_result = (|| -> std::io::Result<()> {
        file.write_all(text.as_bytes())?;
        file.sync_all()
    })();
    if write_result.is_err() {
        drop(file);
        let _ = fs::remove_file(&temp_path);
        return Err(TestbedError::new(
            super::profile::EXIT_INIT,
            "secret store could not be written",
        ));
    }
    drop(file);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if fs::set_permissions(&temp_path, fs::Permissions::from_mode(0o600)).is_err() {
            let _ = fs::remove_file(&temp_path);
            return Err(TestbedError::new(
                super::profile::EXIT_INIT,
                "secret store permissions could not be restricted",
            ));
        }
    }
    let target = secrets_path(secrets_dir);
    if fs::rename(&temp_path, &target).is_err() {
        let _ = fs::remove_file(&temp_path);
        return Err(TestbedError::new(
            super::profile::EXIT_INIT,
            "secret store could not be replaced",
        ));
    }
    assert_private_file(&target)?;
    Ok(())
}

pub(crate) fn secret_read(
    secrets_dir: &Path,
    service: &str,
    key: &str,
) -> Result<Option<String>, TestbedError> {
    let _guard = SECRETS_IO.lock().map_err(|_| {
        TestbedError::new(super::profile::EXIT_INTERNAL, "secret store lock failed")
    })?;
    let store = load(secrets_dir)?;
    Ok(store
        .get(service)
        .and_then(|entries| entries.get(key))
        .cloned())
}

pub(crate) fn secret_set(
    secrets_dir: &Path,
    service: &str,
    key: &str,
    value: &str,
) -> Result<(), TestbedError> {
    let _guard = SECRETS_IO.lock().map_err(|_| {
        TestbedError::new(super::profile::EXIT_INTERNAL, "secret store lock failed")
    })?;
    let mut store = load(secrets_dir)?;
    store
        .entry(service.to_owned())
        .or_default()
        .insert(key.to_owned(), value.to_owned());
    save(secrets_dir, &store)
}

pub(crate) fn secret_delete(
    secrets_dir: &Path,
    service: &str,
    key: &str,
) -> Result<(), TestbedError> {
    let _guard = SECRETS_IO.lock().map_err(|_| {
        TestbedError::new(super::profile::EXIT_INTERNAL, "secret store lock failed")
    })?;
    let mut store = load(secrets_dir)?;
    let mut changed = false;
    if let Some(entries) = store.get_mut(service) {
        changed = entries.remove(key).is_some();
        if entries.is_empty() {
            store.remove(service);
        }
    }
    if changed {
        save(secrets_dir, &store)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testbed::profile::harden_private_directory;

    fn temp_secrets() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "bilimusic-testbed-secrets-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).expect("create root");
        harden_private_directory(&dir).expect("harden root");
        let secrets = dir.join("secrets");
        fs::create_dir(&secrets).expect("create secrets");
        harden_private_directory(&secrets).expect("harden secrets");
        secrets
    }

    #[test]
    fn persists_namespaced_secrets_without_exposing_keys_as_paths() {
        let dir = temp_secrets();
        let private = dir.parent().expect("root").join("secrets");
        assert_eq!(
            secret_read(&private, "app.bilimusic.plugins", "../escape").expect("read"),
            None
        );
        secret_set(
            &private,
            "app.bilimusic.plugins",
            "../escape",
            "{\"value\":\"for-test\"}",
        )
        .expect("set");
        secret_set(&private, "app.bilimusic.sync", "sync-1-webdav", "another").expect("set sync");
        assert_eq!(
            secret_read(&private, "app.bilimusic.plugins", "../escape").expect("read"),
            Some("{\"value\":\"for-test\"}".to_owned())
        );
        assert_eq!(
            secret_read(&private, "app.bilimusic.sync", "sync-1-webdav").expect("read"),
            Some("another".to_owned())
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::symlink_metadata(private.join(SECRETS_FILE))
                .expect("meta")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
        secret_delete(&private, "app.bilimusic.plugins", "../escape").expect("delete");
        assert_eq!(
            secret_read(&private, "app.bilimusic.plugins", "../escape").expect("read"),
            None
        );
        assert_eq!(
            secret_read(&private, "app.bilimusic.sync", "sync-1-webdav").expect("read"),
            Some("another".to_owned())
        );
        let root = private.parent().expect("root").to_path_buf();
        let _ = root;
        if let Some(parent) = private.parent() {
            let _ = fs::remove_dir_all(parent);
        }
    }

    #[test]
    fn rejects_corrupt_store() {
        let dir = temp_secrets();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = dir.join(SECRETS_FILE);
            fs::write(&path, "not json").expect("write");
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).expect("mode");
        }
        #[cfg(not(unix))]
        {
            fs::write(dir.join(SECRETS_FILE), "not json").expect("write");
        }
        assert!(secret_read(&dir, "service", "key").is_err());
        if let Some(parent) = dir.parent() {
            let _ = fs::remove_dir_all(parent);
        }
    }
}
