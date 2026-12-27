use super::{CommandError, CommandResult, Database, files, repo, run_scoped_write_tx, scoped};
use serde::Serialize;
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Serialize, Default, Clone)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct LocalMusicImport {
    pub cancelled: bool,
    pub imported: u32,
    pub duplicates: u32,
    pub failed: u32,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Progress<'a> {
    account_session: &'a str,
    #[serde(flatten)]
    report: &'a LocalMusicImport,
}

const BATCH: usize = 32;

fn flush(
    database: &Database,
    session: &str,
    pending: &mut Vec<files::Pending>,
    report: &mut LocalMusicImport,
) -> CommandResult<()> {
    let inserted = run_scoped_write_tx(database, session, |tx| {
        pending
            .iter()
            .map(|item| repo::insert(tx, &item.track).map_err(CommandError::database))
            .collect::<Result<Vec<_>, _>>()
    })?;
    for (mut item, saved) in pending.drain(..).zip(inserted) {
        if saved {
            item.commit();
            report.imported += 1;
        } else {
            report.duplicates += 1;
        }
    }
    Ok(())
}

// Enumeration, metadata parsing, hashing and staging happen without a SQLite
// lock. Each commit checks the session anew and only touches one bounded batch.
pub(super) fn scan(
    database: &Database,
    session: &str,
    paths: impl Iterator<Item = Option<PathBuf>>,
    owned: bool,
    failed: u32,
    mut progress: impl FnMut(&LocalMusicImport),
) -> CommandResult<LocalMusicImport> {
    scoped(database, session, |_| Ok(()))?;
    let mut report = LocalMusicImport {
        failed,
        ..Default::default()
    };
    let mut pending = Vec::with_capacity(BATCH);
    let mut last = Instant::now();
    for path in paths {
        if let Some(item) = path
            .as_deref()
            .and_then(|p| files::inspect(p, &database.1, owned))
        {
            pending.push(item);
        } else {
            report.failed += 1;
        }
        if pending.len() == BATCH || last.elapsed() >= Duration::from_millis(300) {
            flush(database, session, &mut pending, &mut report)?;
            progress(&report);
            last = Instant::now();
        }
    }
    flush(database, session, &mut pending, &mut report)?;
    progress(&report);
    Ok(report)
}

#[cfg(all(desktop, not(target_env = "ohos")))]
fn folder(path: &Path) -> impl Iterator<Item = Option<PathBuf>> {
    walkdir::WalkDir::new(path)
        .min_depth(1)
        .sort_by_file_name()
        .into_iter()
        .filter_map(|entry| match entry {
            Err(_) => Some(None),
            Ok(entry) if entry.file_type().is_file() && files::audio(entry.path()) => {
                Some(Some(entry.into_path()))
            }
            _ => None,
        })
}

#[cfg(all(desktop, not(target_env = "ohos")))]
pub(super) async fn pick(
    app: AppHandle,
    session: String,
    directory: bool,
) -> CommandResult<LocalMusicImport> {
    use tauri_plugin_dialog::DialogExt;
    #[cfg(feature = "plugin-testbed")]
    crate::testbed::check_file_picker(crate::testbed::is_active())?;
    tauri::async_runtime::spawn_blocking(move || {
        let database = app.state::<Database>();
        scoped(&database, &session, |_| Ok(()))?;
        let emit = |report: &LocalMusicImport| {
            let _ = app.emit(
                "local-music-import-progress",
                Progress {
                    account_session: &session,
                    report,
                },
            );
        };
        let chooser = app.dialog().file();
        if directory {
            if let Some(selected) = chooser
                .set_title("导入本地音乐文件夹")
                .blocking_pick_folder()
            {
                let path = selected
                    .into_path()
                    .map_err(|_| CommandError::validation("无法读取所选文件夹"))?;
                return scan(&database, &session, folder(&path), false, 0, emit);
            }
        } else if let Some(paths) = chooser
            .add_filter("音频文件", files::EXTENSIONS)
            .set_title("导入本地音乐")
            .blocking_pick_files()
        {
            return scan(
                &database,
                &session,
                paths.into_iter().map(|p| p.into_path().ok()),
                false,
                0,
                emit,
            );
        }
        Ok(LocalMusicImport {
            cancelled: true,
            ..Default::default()
        })
    })
    .await
    .map_err(CommandError::database)?
}

#[cfg(any(test, target_os = "android", target_os = "ios", target_env = "ohos"))]
pub(super) fn staged(path: &Path) -> CommandResult<impl Iterator<Item = Option<PathBuf>>> {
    // Only accept staging/<entry>/<audio>. Avoid following nested links supplied
    // by a document provider or moving files from outside the temporary tree.
    let entries =
        std::fs::read_dir(path).map_err(|_| CommandError::validation("无法读取导入目录"))?;
    // Native pickers number folders in selection order. Keep only ordinals
    // while sorting, never a second full list of file names or metadata.
    let mut order: Vec<Option<u32>> = entries
        .map(|entry| entry.ok()?.file_name().to_str()?.parse().ok())
        .collect();
    order.sort_unstable();
    Ok(order.into_iter().map(move |entry| {
        let folder = path.join(entry?.to_string());
        if !std::fs::symlink_metadata(&folder).ok()?.is_dir() {
            return None;
        }
        std::fs::read_dir(folder)
            .ok()?
            .filter_map(Result::ok)
            .find(|e| e.file_type().is_ok_and(|t| t.is_file()) && files::audio(&e.path()))
            .map(|e| e.path())
    }))
}

#[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
pub(super) async fn pick(
    app: AppHandle,
    session: String,
    directory: bool,
) -> CommandResult<LocalMusicImport> {
    let staging = {
        let db = app.state::<Database>();
        scoped(&db, &session, |_| Ok(()))?;
        tempfile::Builder::new()
            .prefix(".music-import-")
            .tempdir_in(&db.1)
            .map_err(|_| CommandError::validation("无法创建导入目录，请检查剩余空间"))?
    };
    #[cfg(target_os = "android")]
    use tauri_plugin_android_player::pick_local_music;
    #[cfg(target_os = "ios")]
    use tauri_plugin_ios_player::pick_local_music;
    #[cfg(target_env = "ohos")]
    use tauri_plugin_ohos_player::pick_local_music;
    let result = {
        let storage = app.state::<crate::infrastructure::storage_governance::StorageState>();
        let reserve_bytes = storage.import_margin(staging.path());
        let result = pick_local_music(&app, staging.path(), directory, reserve_bytes).await;
        storage.invalidate(staging.path());
        result.map_err(CommandError::validation)?
    };
    if result["cancelled"].as_bool() == Some(true) {
        return Ok(LocalMusicImport {
            cancelled: true,
            ..Default::default()
        });
    }
    let failed = result["failed"]
        .as_u64()
        .unwrap_or_default()
        .min(u32::MAX as u64) as u32;
    tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<Database>();
        let paths = staged(staging.path())?;
        scan(&db, &session, paths, true, failed, |report| {
            let _ = app.emit(
                "local-music-import-progress",
                Progress {
                    account_session: &session,
                    report,
                },
            );
        })
    })
    .await
    .map_err(CommandError::database)?
}
