use super::contract::{EXIT_INIT, EXIT_INTERNAL};
use super::platform::ProfileStore;
use super::records::TestbedError;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};

const SECRETS_FILE: &str = "secrets.json";
const MAX_SECRETS_BYTES: u64 = 4 * 1024 * 1024;
static SECRETS_IO: Mutex<()> = Mutex::new(());

type SecretMap = BTreeMap<String, BTreeMap<String, String>>;

fn init_error(message: &'static str) -> TestbedError {
    TestbedError::new(EXIT_INIT, message)
}

fn invalid_store() -> TestbedError {
    init_error("secret store is invalid")
}

fn secrets_path(secrets_dir: &Path) -> PathBuf {
    secrets_dir.join(SECRETS_FILE)
}

fn parse_store(text: &str) -> Result<SecretMap, TestbedError> {
    let value: Value = serde_json::from_str(text).map_err(|_| invalid_store())?;
    let object = value.as_object().ok_or_else(invalid_store)?;
    let mut store = SecretMap::new();
    for (service, entries) in object {
        let entries = entries.as_object().ok_or_else(invalid_store)?;
        let mut values = BTreeMap::new();
        for (key, value) in entries {
            let value = value.as_str().ok_or_else(invalid_store)?;
            values.insert(key.clone(), value.to_owned());
        }
        store.insert(service.clone(), values);
    }
    Ok(store)
}

fn load(store: &dyn ProfileStore, secrets_dir: &Path) -> Result<SecretMap, TestbedError> {
    store.assert_private_dir(secrets_dir)?;
    let path = secrets_path(secrets_dir);
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(SecretMap::new());
        }
        Err(_) => return Err(init_error("secret store is inaccessible")),
    };
    if meta.len() > MAX_SECRETS_BYTES {
        return Err(invalid_store());
    }
    store.assert_private_file(&path)?;
    let text = fs::read_to_string(&path).map_err(|_| init_error("secret store is inaccessible"))?;
    parse_store(&text)
}

fn save(
    platform: &dyn ProfileStore,
    secrets_dir: &Path,
    store: &SecretMap,
) -> Result<(), TestbedError> {
    platform.assert_private_dir(secrets_dir)?;
    let text = serde_json::to_string(store)
        .map_err(|_| init_error("secret store could not be encoded"))?;
    if text.len() as u64 > MAX_SECRETS_BYTES {
        return Err(init_error("secret store is too large"));
    }
    let temp_path = secrets_dir.join(format!("secrets-{}.tmp", uuid::Uuid::new_v4()));
    let mut file = platform
        .create_private_file(&temp_path)
        .map_err(|_| init_error("secret store could not be written"))?;
    let written = file
        .write_all(text.as_bytes())
        .and_then(|()| file.sync_all());
    drop(file);
    if written.is_err() {
        let _ = fs::remove_file(&temp_path);
        return Err(init_error("secret store could not be written"));
    }
    if let Err(error) = platform.assert_private_file(&temp_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(error);
    }
    let target = secrets_path(secrets_dir);
    if fs::rename(&temp_path, &target).is_err() {
        let _ = fs::remove_file(&temp_path);
        return Err(init_error("secret store could not be replaced"));
    }
    platform.assert_private_file(&target)?;
    Ok(())
}

pub(crate) fn secret_read(
    store: &dyn ProfileStore,
    secrets_dir: &Path,
    service: &str,
    key: &str,
) -> Result<Option<String>, TestbedError> {
    let _guard = SECRETS_IO
        .lock()
        .map_err(|_| TestbedError::new(EXIT_INTERNAL, "secret store lock failed"))?;
    let secrets = load(store, secrets_dir)?;
    Ok(secrets
        .get(service)
        .and_then(|entries| entries.get(key))
        .cloned())
}

pub(crate) fn secret_set(
    store: &dyn ProfileStore,
    secrets_dir: &Path,
    service: &str,
    key: &str,
    value: &str,
) -> Result<(), TestbedError> {
    let _guard = SECRETS_IO
        .lock()
        .map_err(|_| TestbedError::new(EXIT_INTERNAL, "secret store lock failed"))?;
    let mut secrets = load(store, secrets_dir)?;
    secrets
        .entry(service.to_owned())
        .or_default()
        .insert(key.to_owned(), value.to_owned());
    save(store, secrets_dir, &secrets)
}

pub(crate) fn secret_delete(
    store: &dyn ProfileStore,
    secrets_dir: &Path,
    service: &str,
    key: &str,
) -> Result<(), TestbedError> {
    let _guard = SECRETS_IO
        .lock()
        .map_err(|_| TestbedError::new(EXIT_INTERNAL, "secret store lock failed"))?;
    let mut secrets = load(store, secrets_dir)?;
    let mut changed = false;
    if let Some(entries) = secrets.get_mut(service) {
        changed = entries.remove(key).is_some();
        if entries.is_empty() {
            secrets.remove(service);
        }
    }
    if changed {
        save(store, secrets_dir, &secrets)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "windows")]
    type TestPlatform = crate::testbed::platform::WindowsPlatform;
    #[cfg(not(target_os = "windows"))]
    type TestPlatform = crate::testbed::platform::testing::TestingPlatform;

    fn new_test_platform(root: &Path) -> TestPlatform {
        #[cfg(target_os = "windows")]
        {
            let _ = root;
            TestPlatform::new()
        }
        #[cfg(not(target_os = "windows"))]
        {
            TestPlatform::new(root)
        }
    }

    fn temp_root() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bm-secrets-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create root");
        dir
    }

    fn setup(create: bool) -> (PathBuf, PathBuf, TestPlatform) {
        let root = temp_root();
        let dir = root.join("secrets");
        let platform = new_test_platform(&root);
        if create {
            platform
                .ensure_private_dir(&dir, None)
                .expect("secrets dir");
        }
        (root, dir, platform)
    }

    fn write_store(platform: &dyn ProfileStore, dir: &Path, text: &str) {
        let path = secrets_path(dir);
        if !path.exists() {
            platform.create_private_file(&path).expect("create store");
        }
        fs::write(&path, text).expect("write store");
    }

    #[test]
    fn persists_namespaced_secrets_without_exposing_keys_as_paths() {
        let (root, dir, platform) = setup(true);
        let (svc, key, sync) = ("app.bilimusic.plugins", "../escape", "app.bilimusic.sync");
        let read = |s, k| secret_read(&platform, &dir, s, k).expect("read");
        assert_eq!(read(svc, key), None);
        secret_set(&platform, &dir, svc, key, "{\"value\":\"for-test\"}").expect("set");
        secret_set(&platform, &dir, sync, "sync-1-webdav", "another").expect("set sync");
        assert_eq!(read(svc, key).as_deref(), Some("{\"value\":\"for-test\"}"));
        assert_eq!(read(sync, "sync-1-webdav").as_deref(), Some("another"));
        assert_eq!(fs::read_dir(&dir).expect("entries").count(), 1);
        secret_delete(&platform, &dir, svc, key).expect("delete");
        assert_eq!(read(svc, key), None);
        assert_eq!(read(sync, "sync-1-webdav").as_deref(), Some("another"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_corrupt_store() {
        let (root, dir, platform) = setup(true);
        for text in [
            "not json",
            "[]",
            "{\"service\":\"scalar\"}",
            "{\"service\":{\"key\":1}}",
        ] {
            write_store(&platform, &dir, text);
            assert!(secret_read(&platform, &dir, "service", "key").is_err());
            assert!(secret_set(&platform, &dir, "service", "key", "value").is_err());
            assert!(secret_delete(&platform, &dir, "service", "key").is_err());
            assert_eq!(fs::read_to_string(secrets_path(&dir)).expect("read"), text);
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn missing_secrets_directory_is_rejected_without_creating_it() {
        let (root, dir, platform) = setup(false);
        assert!(secret_read(&platform, &dir, "service", "key").is_err());
        assert!(secret_delete(&platform, &dir, "service", "key").is_err());
        assert!(secret_set(&platform, &dir, "service", "key", "value").is_err());
        assert!(!dir.exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn enforces_secret_store_size_limit() {
        let (root, dir, platform) = setup(true);
        let huge = "x".repeat(MAX_SECRETS_BYTES as usize + 1);
        assert!(secret_set(&platform, &dir, "service", "key", &huge).is_err());
        assert!(!secrets_path(&dir).exists());
        write_store(&platform, &dir, &huge);
        assert!(secret_read(&platform, &dir, "service", "key").is_err());
        assert!(secret_delete(&platform, &dir, "service", "key").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn failed_atomic_write_keeps_previous_store() {
        let (root, dir, platform) = setup(true);
        secret_set(&platform, &dir, "svc", "key", "old").expect("initial");
        let path = secrets_path(&dir);
        let original = fs::metadata(&path).expect("meta").permissions();
        let mut permissions = original.clone();
        permissions.set_readonly(true);
        fs::set_permissions(&path, permissions).expect("readonly");
        assert!(secret_set(&platform, &dir, "svc", "key", "new").is_err());
        assert_eq!(
            secret_read(&platform, &dir, "svc", "key")
                .expect("read")
                .as_deref(),
            Some("old")
        );
        assert_eq!(fs::read_dir(&dir).expect("entries").count(), 1);
        fs::set_permissions(&path, original).expect("writable");
        let _ = fs::remove_dir_all(&root);
    }
}
