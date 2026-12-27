//! Cache owners supply fixed paths and serialize cleanup with their writers.
use std::{
    fs, io,
    path::{Path, PathBuf},
};

pub(super) fn is_redirect(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const REPARSE_POINT: u32 = 0x400;
        metadata.file_attributes() & REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    metadata.is_symlink()
}

pub(crate) fn cache_entry_metadata(
    path: &Path,
    expected: fn(&fs::Metadata) -> bool,
) -> io::Result<Option<fs::Metadata>> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if is_redirect(&metadata) || !expected(&metadata) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    // In particular, never modify a SQLite file shared by another path.
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.is_file() && metadata.nlink() != 1 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
    }
    Ok(Some(metadata))
}

pub(crate) fn cache_directory_exists(path: &Path) -> io::Result<bool> {
    Ok(cache_entry_metadata(path, fs::Metadata::is_dir)?.is_some())
}

pub(crate) fn cache_file_exists(path: &Path) -> io::Result<bool> {
    let exists = cache_entry_metadata(path, fs::Metadata::is_file)?.is_some();
    // SQLite updates its files in place. Another hard link would expose those
    // writes outside the cache even with SQLITE_OPEN_NOFOLLOW.
    #[cfg(windows)]
    if exists && super::windows_file_info(&fs::File::open(path)?)?.nNumberOfLinks != 1 {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(exists)
}

pub(crate) async fn clear_hot_search_cache(
    app: &tauri::AppHandle,
    cache_dir: &Path,
) -> Result<(), String> {
    #[cfg(any(not(feature = "external-desktop-plugins"), test))]
    {
        use crate::infrastructure::providers::hot_search::HotSearchProvider;
        use tauri::Manager;
        if let Some(provider) = app.try_state::<HotSearchProvider>() {
            return provider.clear_cache().await;
        }
    }
    #[cfg(all(feature = "external-desktop-plugins", not(test)))]
    let _ = app;
    // Builds using external providers may still have charts from older versions.
    clear_hot_search_files(cache_dir.join("music-hot-search-v1")).await
}

pub(crate) async fn clear_hot_search_files(directory: PathBuf) -> Result<(), String> {
    tokio::task::spawn_blocking(move || -> io::Result<()> {
        if let Some(parent) = directory.parent() {
            cache_directory_exists(parent)?;
        }
        if !cache_directory_exists(&directory)? {
            return Ok(());
        }
        for name in ["bilibili.json", "netease.json", "qq.json"] {
            let path = directory.join(name);
            if cache_file_exists(&path)? {
                fs::remove_file(path)?;
            }
        }
        Ok(())
    })
    .await
    .map_err(|_| "热搜缓存清理任务中断")?
    .map_err(|_| "无法清理热搜缓存，请稍后重试".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn clear_hot_search_files_only_removes_known_charts() {
        let temp = tempfile::tempdir().unwrap();
        let directory = temp.path().join("music-hot-search-v1");
        clear_hot_search_files(directory.clone()).await.unwrap();
        assert!(!directory.exists());
        fs::create_dir(&directory).unwrap();
        for name in ["bilibili.json", "netease.json", "qq.json", "notes.json"] {
            fs::write(directory.join(name), name).unwrap();
        }
        clear_hot_search_files(directory.clone()).await.unwrap();
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 1);
        assert_eq!(
            fs::read_to_string(directory.join("notes.json")).unwrap(),
            "notes.json"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn clear_hot_search_files_rejects_redirected_directories_and_files() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let directory = temp.path().join("music-hot-search-v1");
        let original = temp.path().join("qq.json");
        fs::write(&original, "kept").unwrap();
        symlink(temp.path(), &directory).unwrap();
        assert!(clear_hot_search_files(directory.clone()).await.is_err());
        fs::remove_file(&directory).unwrap();
        fs::create_dir(&directory).unwrap();
        let chart = directory.join("qq.json");
        symlink(&original, &chart).unwrap();
        assert!(clear_hot_search_files(directory.clone()).await.is_err());
        assert!(chart.is_symlink());
        fs::remove_file(&chart).unwrap();
        fs::hard_link(&original, &chart).unwrap();
        assert!(clear_hot_search_files(directory).await.is_err());
        assert_eq!(fs::read_to_string(original).unwrap(), "kept");
    }
}
