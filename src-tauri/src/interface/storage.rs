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
use rusqlite::{Connection, OpenFlags};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{AppHandle, Manager, State};

fn read_download_paths(connection: &Connection) -> Result<Vec<PathBuf>, String> {
    let mut statement = connection
        .prepare(
            "SELECT DISTINCT target_path FROM downloads WHERE target_path IS NOT NULL AND target_path <> ''",
        )
        .map_err(|_| "无法读取下载记录".to_owned())?;
    let paths = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|_| "无法读取下载记录".to_owned())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "无法读取下载记录".to_owned())?;
    Ok(paths
        .into_iter()
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
        .collect())
}

fn profile_database_paths(data_dir: &Path) -> Vec<PathBuf> {
    let mut databases = vec![data_dir.join("resonance.sqlite3")];
    if let Ok(entries) = fs::read_dir(data_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if name.starts_with("profile-") && name.ends_with(".sqlite3") {
                databases.push(entry.path());
            }
        }
    }
    databases.sort();
    databases
}

fn canonical_or_raw(path: PathBuf) -> PathBuf {
    fs::canonicalize(&path).unwrap_or(path)
}

fn insert_download_with_sidecar(unique: &mut BTreeSet<PathBuf>, path: PathBuf) {
    if path.as_os_str().is_empty() {
        return;
    }
    let normalized = canonical_or_raw(path);
    let sidecar = canonical_or_raw(lyric_sidecar::path_for(&normalized));
    unique.insert(sidecar);
    unique.insert(normalized);
}

fn collect_download_files_across_profiles(
    active_paths: Vec<PathBuf>,
    data_dir: &Path,
    active_db_path: Option<&Path>,
) -> Vec<PathBuf> {
    let mut unique = BTreeSet::new();
    for path in active_paths {
        insert_download_with_sidecar(&mut unique, path);
    }
    let active_canonical = active_db_path.map(|path| canonical_or_raw(path.to_path_buf()));
    for db_path in profile_database_paths(data_dir) {
        if !db_path.is_file() {
            continue;
        }
        if active_canonical
            .as_deref()
            .is_some_and(|active| active == canonical_or_raw(db_path.clone()))
        {
            continue;
        }
        let Ok(connection) = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) else {
            continue;
        };
        let _ = connection.busy_timeout(Duration::from_millis(250));
        let has_downloads = connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='downloads')",
                [],
                |row| row.get::<_, bool>(0),
            )
            .unwrap_or(false);
        if !has_downloads {
            continue;
        }
        if let Ok(paths) = read_download_paths(&connection) {
            for path in paths {
                insert_download_with_sidecar(&mut unique, path);
            }
        }
    }
    unique.into_iter().collect()
}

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

    let (active_download_paths, active_db_path) = {
        let connection = database.0.lock().map_err(|_| "数据库正忙".to_owned())?;
        (
            read_download_paths(&connection)?,
            Database::active_database_path(&data_dir),
        )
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
            paths: Vec::new(),
            limit_bytes: None,
            reclaimable: false,
        },
    ];

    let playback_cache = proxy.cache().ok().cloned();
    let state = storage.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut download_files = Some(collect_download_files_across_profiles(
            active_download_paths,
            &data_dir,
            Some(&active_db_path),
        ));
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
                "downloads" => {
                    if let Some(paths) = download_files.take() {
                        spec.paths = paths;
                    }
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

    #[test]
    fn downloads_overview_aggregates_across_all_account_profiles_without_double_counting() {
        let root = std::env::temp_dir().join(format!(
            "bilimusic-storage-profiles-{}",
            uuid::Uuid::new_v4()
        ));
        let data_dir = root.join("data");
        let downloads_dir = root.join("downloads");
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&downloads_dir).unwrap();

        let guest_audio = downloads_dir.join("guest-song.m4a");
        let profile_a_audio = downloads_dir.join("profile-a.m4a");
        let profile_b_audio = downloads_dir.join("profile-b.m4a");
        let shared_audio = downloads_dir.join("shared.m4a");
        let shared_sidecar = lyric_sidecar::path_for(&shared_audio);

        fs::write(&guest_audio, vec![1u8; 100]).unwrap();
        fs::write(&profile_a_audio, vec![2u8; 250]).unwrap();
        fs::write(&profile_b_audio, vec![3u8; 400]).unwrap();
        fs::write(&shared_audio, vec![4u8; 300]).unwrap();
        fs::write(&shared_sidecar, vec![5u8; 50]).unwrap();

        let seed_db = |db_path: &Path, paths: &[&Path]| {
            let conn = Connection::open(db_path).unwrap();
            crate::infrastructure::migrations::migrate(&conn).unwrap();
            for (index, target) in paths.iter().enumerate() {
                let id = format!("bilibili:BV1TEST00001:{}", index + 1);
                conn.execute(
                    "INSERT INTO source_items(id,provider,bvid,cid) VALUES(?1,'bilibili','BV1TEST00001',?2)",
                    rusqlite::params![id, (index + 1) as i64],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO tracks(id,source_item_id,title) VALUES(?1,?1,'Song')",
                    [&id],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO downloads(id,track_id,target_path,status) VALUES(?1,?2,?3,'completed')",
                    rusqlite::params![
                        format!("dl-{index}"),
                        id,
                        target.to_string_lossy().as_ref()
                    ],
                )
                .unwrap();
            }
            conn
        };

        let guest_db_path = data_dir.join("resonance.sqlite3");
        let profile_a_db_path = data_dir.join("profile-1001.sqlite3");
        let profile_b_db_path = data_dir.join("profile-2002.sqlite3");
        let empty_profile_db_path = data_dir.join("profile-3003.sqlite3");

        drop(seed_db(&guest_db_path, &[&guest_audio, &shared_audio]));
        let active_conn = seed_db(&profile_a_db_path, &[&profile_a_audio, &shared_audio]);
        drop(seed_db(&profile_b_db_path, &[&profile_b_audio]));
        // Profile without a downloads table must be skipped gracefully.
        let empty_conn = Connection::open(&empty_profile_db_path).unwrap();
        empty_conn
            .execute("CREATE TABLE other(id INTEGER PRIMARY KEY)", [])
            .unwrap();
        drop(empty_conn);

        let active_paths = read_download_paths(&active_conn).unwrap();
        let aggregated = collect_download_files_across_profiles(
            active_paths,
            &data_dir,
            Some(&profile_a_db_path),
        );

        let overview = StorageState::default().overview(vec![ConsumerSpec {
            id: "downloads",
            paths: aggregated,
            limit_bytes: None,
            reclaimable: false,
        }]);
        // 100 (guest) + 250 (profile A) + 400 (profile B) + 300 (shared once) + 50 (sidecar once) = 1100
        assert_eq!(overview.consumers[0].bytes, 1100);

        drop(active_conn);
        fs::remove_dir_all(&root).unwrap();
    }
}
