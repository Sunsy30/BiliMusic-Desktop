use super::plugin_blob::Blobs;
use crate::infrastructure::{
    database::Database,
    lyric_sidecar,
    media_proxy::MediaProxy,
    storage_governance::{
        self, ARTWORK_CACHE_LIMIT_BYTES, ConsumerSpec, StorageOverview, StorageState,
        plugin_artwork_cache_path, sqlite_with_siblings,
    },
};
use std::{collections::BTreeSet, path::PathBuf};
use tauri::{AppHandle, Manager, State};

/// Read-only view of local disk space and the app-managed storage consumers.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn storage_overview(
    app: AppHandle,
    database: State<'_, Database>,
    proxy: State<'_, MediaProxy>,
    blobs: State<'_, Blobs>,
    storage: State<'_, StorageState>,
) -> Result<StorageOverview, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "无法读取应用数据目录".to_owned())?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|_| "无法读取应用缓存目录".to_owned())?;

    let download_files = {
        let connection = database.0.lock().map_err(|_| "数据库正忙".to_owned())?;
        let mut statement = connection
            .prepare("SELECT DISTINCT target_path FROM downloads WHERE target_path IS NOT NULL AND target_path <> ''")
            .map_err(|_| "无法读取下载记录".to_owned())?;
        let paths = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|_| "无法读取下载记录".to_owned())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "无法读取下载记录".to_owned())?;
        let mut unique = BTreeSet::new();
        for value in paths {
            let path = PathBuf::from(value);
            if path.as_os_str().is_empty() {
                continue;
            }
            unique.insert(lyric_sidecar::path_for(&path));
            unique.insert(path);
        }
        unique.into_iter().collect::<Vec<_>>()
    };

    let blob_location = blobs.location();
    let default_blob_root = data_dir.join("plugin-blobs");
    let mut blob_paths = vec![default_blob_root.clone()];
    let configured_blob_root = PathBuf::from(blob_location.root);
    let default_data_root = PathBuf::from(blob_location.default_root);
    if configured_blob_root != default_data_root
        && !configured_blob_root.as_os_str().is_empty()
        && !configured_blob_root.starts_with(&default_blob_root)
    {
        blob_paths.push(configured_blob_root);
    }

    let sync_caches = crate::sync::CACHE_DIRS
        .iter()
        .map(|name| data_dir.join(name))
        .collect();

    let mut specs = vec![
        ConsumerSpec {
            id: "playback_cache",
            paths: vec![cache_dir.join("playback-v1")],
            limit_bytes: None,
            reclaimable: true,
        },
        ConsumerSpec {
            id: "plugin_artwork",
            paths: sqlite_with_siblings(&plugin_artwork_cache_path(&cache_dir)),
            limit_bytes: Some(ARTWORK_CACHE_LIMIT_BYTES),
            reclaimable: true,
        },
        ConsumerSpec {
            id: "hot_search",
            paths: vec![cache_dir.join("music-hot-search-v1")],
            limit_bytes: None,
            reclaimable: true,
        },
        ConsumerSpec {
            id: "sync_cache",
            paths: sync_caches,
            limit_bytes: None,
            reclaimable: true,
        },
        ConsumerSpec {
            id: "updates",
            paths: vec![cache_dir.join("updates")],
            limit_bytes: None,
            reclaimable: true,
        },
        ConsumerSpec {
            id: "music_lexicon",
            paths: vec![data_dir.join("music-lexicon")],
            limit_bytes: None,
            reclaimable: false,
        },
        ConsumerSpec {
            id: "diagnostics",
            paths: vec![data_dir.join("diagnostics-v1")],
            limit_bytes: None,
            reclaimable: false,
        },
        ConsumerSpec {
            id: "plugin_data",
            paths: vec![data_dir.join("plugins-v1")],
            limit_bytes: None,
            reclaimable: false,
        },
        ConsumerSpec {
            id: "plugin_blobs",
            paths: blob_paths,
            limit_bytes: None,
            reclaimable: false,
        },
        ConsumerSpec {
            id: "main_database",
            paths: storage_governance::database_files(&data_dir),
            limit_bytes: None,
            reclaimable: false,
        },
        ConsumerSpec {
            id: "recommendations",
            paths: sqlite_with_siblings(&data_dir.join("recommendations.sqlite3")),
            limit_bytes: None,
            reclaimable: false,
        },
        ConsumerSpec {
            id: "local_music",
            paths: vec![super::local_music::private_root(&data_dir)],
            limit_bytes: None,
            reclaimable: false,
        },
        ConsumerSpec {
            id: "downloads",
            paths: download_files,
            limit_bytes: None,
            reclaimable: false,
        },
    ];

    let playback_cache = proxy.cache().ok().cloned();
    let state = storage.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Empty SQLite indexes still occupy disk space. Offer cleanup only for payloads.
        let status = playback_cache.and_then(|cache| cache.status().ok());
        for spec in &mut specs {
            match spec.id {
                "playback_cache" => {
                    spec.limit_bytes = status.as_ref().map(|status| status.limit_bytes);
                    spec.reclaimable = status.as_ref().is_some_and(|status| status.used_bytes > 0);
                }
                "plugin_artwork" => {
                    spec.reclaimable = super::plugin_pages::has_cached_artwork(&cache_dir)
                }
                _ => {}
            }
        }
        // A user-initiated refresh can immediately follow a cleanup on either volume.
        state.invalidate(&cache_dir);
        state.invalidate(&data_dir);
        state.overview(specs)
    })
    .await
    .map_err(|_| "无法读取存储信息".to_owned())
}

/// These caches are disposable. Playback and diagnostics have separate commands
/// with their own active-track and account-session checks.
#[derive(Debug, serde::Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "snake_case")]
pub enum StorageCache {
    PluginArtwork,
    HotSearch,
    SyncCache,
    Updates,
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn storage_clear_cache(app: AppHandle, cache: StorageCache) -> Result<(), String> {
    let cache_dir = || {
        app.path()
            .app_cache_dir()
            .map_err(|_| "无法读取应用缓存目录")
    };
    match cache {
        StorageCache::SyncCache => {
            let data_dir = app
                .path()
                .app_data_dir()
                .map_err(|_| "无法读取应用数据目录")?;
            app.state::<crate::sync::SyncState>()
                .clear_cache(&data_dir)
                .await
        }
        StorageCache::PluginArtwork => {
            super::plugin_pages::clear_artwork_cache(
                app.state::<super::plugin_platform::PluginHost>().inner(),
                cache_dir()?,
                app.state::<StorageState>().inner().clone(),
            )
            .await
        }
        StorageCache::HotSearch => {
            storage_governance::clear_hot_search_cache(&app, &cache_dir()?).await
        }
        StorageCache::Updates => {
            app.state::<crate::infrastructure::update_install::UpdateState>()
                .clear_cache(&cache_dir()?)
                .await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleanup_only_accepts_named_disposable_caches() {
        for id in ["plugin_artwork", "hot_search", "sync_cache", "updates"] {
            assert!(serde_json::from_value::<StorageCache>(serde_json::json!(id)).is_ok());
        }
        for id in [
            "downloads",
            "local_music",
            "main_database",
            "diagnostics",
            "playback_cache",
            "plugin_data",
            "plugin_blobs",
            "recommendations",
            "music_lexicon",
            "../updates",
            "/tmp",
            "unknown",
        ] {
            assert!(serde_json::from_value::<StorageCache>(serde_json::json!(id)).is_err());
        }
    }
}
