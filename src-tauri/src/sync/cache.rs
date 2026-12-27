//! Disposable conditional-GET cache, isolated by remote principal and account.
use crate::infrastructure::storage_governance::{cache_directory_exists, cache_file_exists};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Only Client::cached directories. Backups, sync configuration, pending
/// writes and the local library are deliberately outside this list.
pub(crate) const CACHE_DIRS: &[&str] = &[
    "sync-v2-cache",
    "import-entry-cache",
    "chapter-sync-cache",
    "chapter-songs-sync-cache",
    "favorite-order-sync-cache",
    "import-playlist-order-sync-cache",
    "visibility-cache",
];

impl super::SyncState {
    pub(crate) async fn clear_cache(&self, data_dir: &Path) -> Result<(), String> {
        const BUSY: &str = "正在同步，请稍后再清理同步缓存";
        let _exchange = self.exchange_gate.try_lock().map_err(|_| BUSY)?;
        let _library = self.gate.try_lock().map_err(|_| BUSY)?;
        let _statistics = self.statistics_gate.try_lock().map_err(|_| BUSY)?;
        let data_dir = data_dir.to_owned();
        tokio::task::spawn_blocking(move || clear_files(&data_dir))
            .await
            .map_err(|_| "无法清理同步缓存")?
            .map_err(|_| "部分同步缓存无法清理，请检查目录权限".to_owned())
    }
}

fn is_cache_hash(s: &str) -> bool {
    s.len() == 32
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn clear_files(data_dir: &Path) -> std::io::Result<()> {
    if !cache_directory_exists(data_dir)? {
        return Ok(());
    }
    for name in CACHE_DIRS {
        let root = data_dir.join(name);
        if !cache_directory_exists(&root)? {
            continue;
        }
        // Only one directory level (storage::target_key) and one file
        // level (file). Leave unknown names and directory contents alone.
        for target in std::fs::read_dir(root)? {
            let target = target?;
            if !target
                .file_name()
                .to_str()
                .and_then(|s| s.strip_prefix("target-v1-"))
                .is_some_and(is_cache_hash)
                || !cache_directory_exists(&target.path())?
            {
                continue;
            }
            for entry in std::fs::read_dir(target.path())? {
                let entry = entry?;
                if entry
                    .file_name()
                    .to_str()
                    .and_then(|s| s.strip_suffix(".json"))
                    .is_some_and(is_cache_hash)
                    && cache_file_exists(&entry.path())?
                {
                    std::fs::remove_file(entry.path())?;
                }
            }
        }
    }
    Ok(())
}

#[derive(Serialize, Deserialize)]
pub struct Entry {
    pub etag: String,
    pub body: Vec<u8>,
    digest: String,
}
fn file(root: &Path, url: &str) -> PathBuf {
    root.join(format!("{:x}.json", md5::compute(url)))
}
pub fn load(root: &Path, url: &str) -> Option<Entry> {
    let path = file(root, url);
    if std::fs::metadata(&path).ok()?.len() > (super::v2_net::MAX_OBJECT_BYTES * 5) as u64 {
        return None;
    }
    let entry: Entry = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    (entry.body.len() <= super::v2_net::MAX_OBJECT_BYTES
        && entry.digest == format!("{:x}", md5::compute(&entry.body)))
    .then_some(entry)
}
pub fn save(root: &Path, url: &str, etag: String, body: Vec<u8>) {
    // Cache failures never prevent synchronization. Atomic rename avoids partial entries.
    let result = (|| -> std::io::Result<()> {
        std::fs::create_dir_all(root)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(root, std::fs::Permissions::from_mode(0o700))?;
        }
        let entry = Entry {
            digest: format!("{:x}", md5::compute(&body)),
            etag,
            body,
        };
        let path = file(root, url);
        let tmp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
        std::fs::write(&tmp, serde_json::to_vec(&entry)?)?;
        #[cfg(target_os = "windows")]
        if path.exists() {
            std::fs::remove_file(&path)?;
        }
        std::fs::rename(tmp, path)
    })();
    if result.is_ok() {
        trim(root);
    }
}
pub fn remove(root: &Path, key: &str) {
    let _ = std::fs::remove_file(file(root, key));
}
fn trim(root: &Path) {
    // Cache is disposable; bound serialized on-disk size, including JSON expansion.
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let mut files: Vec<_> = entries
        .filter_map(Result::ok)
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            (m.is_file() && e.path().extension().is_some_and(|s| s == "json")).then_some((
                m.modified().ok(),
                m.len(),
                e.path(),
            ))
        })
        .collect();
    let mut bytes: u64 = files.iter().map(|(_, n, _)| n).sum();
    if bytes <= 128 * 1024 * 1024 {
        return;
    }
    files.sort_by_key(|(t, _, _)| *t);
    for (_, size, path) in files {
        if bytes <= 96 * 1024 * 1024 {
            break;
        }
        if std::fs::remove_file(path).is_ok() {
            bytes = bytes.saturating_sub(size);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn target_name() -> String {
        crate::sync::storage::target_key("webdav", "123", "https://example.org/", "test").unwrap()
    }

    #[tokio::test]
    async fn cleanup_only_removes_managed_reads_and_allows_refilling_them() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let target = target_name();
        let unrelated = root.join("sync-v2-cache").join("target-v1-invalid");
        save(&unrelated, "keep", String::new(), vec![7]);
        let backup = root.join("sync-backup-123.json");
        std::fs::write(&backup, b"library").unwrap();
        for name in CACHE_DIRS {
            let dir = root.join(name).join(&target);
            save(&dir, "known-directories", String::new(), vec![1]);
            std::fs::write(dir.join("notes.json"), b"notes").unwrap();
        }
        let state = super::super::SyncState::default();
        state.clear_cache(root).await.unwrap();
        state.clear_cache(root).await.unwrap();
        assert_eq!(std::fs::read(backup).unwrap(), b"library");
        assert_eq!(load(&unrelated, "keep").unwrap().body, vec![7]);
        for name in CACHE_DIRS {
            let dir = root.join(name).join(&target);
            assert!(!file(&dir, "known-directories").exists());
            assert_eq!(std::fs::read(dir.join("notes.json")).unwrap(), b"notes");
            save(&dir, "known-directories", String::new(), vec![2]);
            assert_eq!(load(&dir, "known-directories").unwrap().body, vec![2]);
        }
    }

    #[tokio::test]
    async fn cleanup_refuses_active_library_statistics_and_background_sync() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("sync-v2-cache").join(target_name());
        save(&dir, "object", String::new(), vec![1]);
        let state = super::super::SyncState::default();
        for gate in [&state.gate, &state.statistics_gate, &state.exchange_gate] {
            let _running = gate.lock().await;
            assert!(state.clear_cache(tmp.path()).await.is_err());
            assert!(file(&dir, "object").exists());
        }
    }

    #[cfg(unix)]
    #[test]
    fn cleanup_rejects_a_linked_target_even_with_valid_entry_names() {
        let tmp = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        save(outside.path(), "object", String::new(), vec![1]);
        let dir = tmp.path().join("sync-v2-cache");
        std::fs::create_dir(&dir).unwrap();
        std::os::unix::fs::symlink(outside.path(), dir.join(target_name())).unwrap();
        assert!(clear_files(tmp.path()).is_err());
        assert!(file(outside.path(), "object").exists());
    }

    #[test]
    fn corrupt_or_partial_entries_are_cache_misses() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        save(&dir, "https://example/a", "\"1\"".into(), b"body".to_vec());
        assert_eq!(load(&dir, "https://example/a").unwrap().body, b"body");
        assert!(load(&dir, "https://example/b").is_none());
        let path = file(&dir, "https://example/a");
        let mut entry: Entry = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        entry.body[0] = b'x';
        std::fs::write(&path, serde_json::to_vec(&entry).unwrap()).unwrap();
        assert!(load(&dir, "https://example/a").is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
