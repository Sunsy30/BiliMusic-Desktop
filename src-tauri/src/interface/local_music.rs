//! The renderer supplies opaque ids, never a path. Reuse the shared track/lyrics
//! tables for the player while keeping membership and file ownership device-only.
mod files;
#[cfg(all(desktop, not(target_env = "ohos")))]
pub(super) use files::filename_metadata;
pub(super) use files::private_root;
mod import;
#[cfg(test)]
mod tests;

use super::{
    account::check_account_session, error::CommandError, track_writes::run_scoped_write_tx,
};
use crate::infrastructure::{
    database::Database,
    repositories::{
        library::TrackRecord,
        local_music::{self as repo, LocalMusicSummary},
    },
};
use rusqlite::{Connection, params};
use std::path::PathBuf;
use tauri::{Manager, State};

type CommandResult<T> = Result<T, CommandError>;

fn scoped<T>(
    database: &Database,
    expected: &str,
    operation: impl FnOnce(&Connection) -> rusqlite::Result<T>,
) -> CommandResult<T> {
    let c = database.0.lock().map_err(CommandError::database)?;
    check_account_session(&c, expected)?;
    operation(&c).map_err(CommandError::database)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn local_music_summary(
    database: State<'_, Database>,
    expected_account_session: String,
) -> Result<LocalMusicSummary, CommandError> {
    scoped(&database, &expected_account_session, repo::summary)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn local_music_tracks(
    database: State<'_, Database>,
    expected_account_session: String,
    playlist_id: Option<String>,
    offset: u32,
    limit: u32,
) -> Result<Vec<TrackRecord>, CommandError> {
    if !(1..=500).contains(&limit) {
        return Err(CommandError::validation("每页读取 1 到 500 首歌曲"));
    }
    scoped(&database, &expected_account_session, |c| {
        repo::page(c, playlist_id.as_deref(), offset, limit)
    })
}

fn save_name(
    database: &Database,
    expected: &str,
    id: Option<&str>,
    name: &str,
    initial_tracks: &[String],
) -> CommandResult<String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 100 || name.chars().any(char::is_control) {
        return Err(CommandError::validation("本地歌单名称应为 1 到 100 个字符"));
    }
    run_scoped_write_tx(database, expected, |tx| {
        let taken: bool = tx.query_row(
            "SELECT EXISTS (SELECT 1 FROM local_music_playlists WHERE name=?1 AND id IS NOT ?2)",
            params![name,id],
            |r|r.get(0),
        ).map_err(CommandError::database)?;
        if taken {
            return Err(CommandError::validation("已有同名本地歌单"));
        }
        if let Some(id) = id {
            if tx
                .execute(
                    "UPDATE local_music_playlists SET name=?2 WHERE id=?1",
                    params![id, name],
                )
                .map_err(CommandError::database)?
                == 0
            {
                return Err(CommandError::validation("本地歌单不存在"));
            }
            Ok(id.into())
        } else {
            let id = format!("local:playlist:{}", uuid::Uuid::new_v4());
            tx.execute(
                "INSERT INTO local_music_playlists(id,name) VALUES(?1,?2)",
                params![id, name],
            )
            .map_err(CommandError::database)?;
            update_items(tx, &id, initial_tracks, true)?;
            Ok(id)
        }
    })
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn local_music_create_playlist(
    database: State<'_, Database>,
    expected_account_session: String,
    name: String,
    track_ids: Option<Vec<String>>,
) -> Result<String, CommandError> {
    save_name(
        &database,
        &expected_account_session,
        None,
        &name,
        track_ids.as_deref().unwrap_or_default(),
    )
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn local_music_rename_playlist(
    database: State<'_, Database>,
    expected_account_session: String,
    playlist_id: String,
    name: String,
) -> Result<(), CommandError> {
    save_name(
        &database,
        &expected_account_session,
        Some(&playlist_id),
        &name,
        &[],
    )
    .map(drop)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn local_music_delete_playlist(
    database: State<'_, Database>,
    expected_account_session: String,
    playlist_id: String,
) -> Result<(), CommandError> {
    run_scoped_write_tx(&database, &expected_account_session, |tx| {
        tx.execute(
            "DELETE FROM local_music_playlists WHERE id=?1",
            [playlist_id],
        )
        .map_err(CommandError::database)?;
        Ok(())
    })
}

fn membership(
    database: &Database,
    expected: &str,
    playlist: &str,
    tracks: &[String],
    add: bool,
) -> CommandResult<u32> {
    run_scoped_write_tx(database, expected, |tx| {
        let exists: bool = tx
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM local_music_playlists WHERE id=?1)",
                [playlist],
                |r| r.get(0),
            )
            .map_err(CommandError::database)?;
        if !exists {
            return Err(CommandError::validation("本地歌单不存在"));
        }
        update_items(tx, playlist, tracks, add)
    })
}
fn update_items(
    tx: &Connection,
    playlist: &str,
    tracks: &[String],
    add: bool,
) -> CommandResult<u32> {
    let sql = if add {
        "INSERT INTO local_music_items(playlist_id,track_id) VALUES(?1,?2) ON CONFLICT DO NOTHING"
    } else {
        "DELETE FROM local_music_items WHERE playlist_id=?1 AND track_id=?2"
    };
    let mut q = tx.prepare(sql).map_err(CommandError::database)?;
    let mut changed = 0;
    for track in tracks {
        if !track.starts_with(repo::PREFIX) {
            return Err(CommandError::validation("本地歌单只能添加本地音乐"));
        }
        changed += q
            .execute(params![playlist, track])
            .map_err(CommandError::database)? as u32;
    }
    Ok(changed)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn local_music_add_tracks(
    database: State<'_, Database>,
    expected_account_session: String,
    playlist_id: String,
    track_ids: Vec<String>,
) -> Result<u32, CommandError> {
    membership(
        &database,
        &expected_account_session,
        &playlist_id,
        &track_ids,
        true,
    )
}

fn remove(database: &Database, expected: &str, tracks: &[String]) -> CommandResult<u32> {
    let mut copies = Vec::new();
    let removed = run_scoped_write_tx(database, expected, |tx| {
        let mut count = 0;
        for id in tracks {
            if !id.starts_with(repo::PREFIX) {
                return Err(CommandError::validation("只能移除本地音乐"));
            }
            if let Some(file) = repo::remove(tx, id).map_err(CommandError::database)? {
                if file.fingerprint.is_some() {
                    copies.push((id, file));
                }
                count += 1;
            }
        }
        Ok(count)
    })?;
    // Never delete a source or a file from a rolled-back transaction.
    for (id, file) in copies {
        files::delete_copy(&database.1, id, &file);
    }
    Ok(removed)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn local_music_remove_tracks(
    app: tauri::AppHandle,
    expected_account_session: String,
    playlist_id: Option<String>,
    track_ids: Vec<String>,
) -> Result<u32, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let database = app.state::<Database>();
        if let Some(playlist) = playlist_id {
            membership(
                &database,
                &expected_account_session,
                &playlist,
                &track_ids,
                false,
            )
        } else {
            remove(&database, &expected_account_session, &track_ids)
        }
    })
    .await
    .map_err(CommandError::database)?
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn local_music_import(
    app: tauri::AppHandle,
    expected_account_session: String,
    directory: bool,
) -> Result<import::LocalMusicImport, CommandError> {
    import::pick(app, expected_account_session, directory).await
}

pub(crate) fn audio_path(database: &Database, expected: &str, id: &str) -> CommandResult<PathBuf> {
    let file = scoped(database, expected, |c| repo::file(c, id))?
        .ok_or_else(|| CommandError::new("track_missing", "本地歌曲不存在", false))?;
    files::resolve(&database.1, id, &file)
        .ok_or_else(|| CommandError::validation("本地音乐文件位置无效"))
}

fn read_media<T>(
    database: &Database,
    expected: &str,
    id: &str,
    read: impl FnOnce(&std::path::Path) -> Option<T>,
) -> CommandResult<Option<T>> {
    let path = audio_path(database, expected, id)?;
    let result = read(&path);
    scoped(database, expected, |c| Ok(repo::file(c, id)?.and(result)))
}

pub(crate) fn read_lyrics(
    database: &Database,
    expected: &str,
    id: &str,
) -> CommandResult<Option<String>> {
    read_media(database, expected, id, files::lyrics)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn local_music_lyrics(
    app: tauri::AppHandle,
    expected_account_session: String,
    track_id: String,
) -> Result<Option<String>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        read_lyrics(
            &app.state::<Database>(),
            &expected_account_session,
            &track_id,
        )
    })
    .await
    .map_err(CommandError::database)?
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn local_music_cover(
    app: tauri::AppHandle,
    expected_account_session: String,
    track_id: String,
) -> Result<Option<String>, CommandError> {
    // A newly visible virtualized page can request many large embedded images
    // together. Bound decoder memory independently of the blocking thread pool.
    static COVERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let permit = COVERS.acquire().await.map_err(CommandError::database)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        read_media(
            &app.state::<Database>(),
            &expected_account_session,
            &track_id,
            files::cover,
        )
    })
    .await
    .map_err(CommandError::database)?
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn local_music_fill_cover(
    database: State<'_, Database>,
    expected_account_session: String,
    track_id: String,
    cover_url: String,
) -> Result<Option<TrackRecord>, CommandError> {
    if cover_url.len() > 4096
        || !url::Url::parse(&cover_url).is_ok_and(|u| {
            u.scheme() == "https"
                && u.has_host()
                && u.username().is_empty()
                && u.password().is_none()
        })
    {
        return Err(CommandError::validation("封面地址无效"));
    }
    run_scoped_write_tx(&database, &expected_account_session, |tx| {
        repo::fill_cover(tx, &track_id, &cover_url).map_err(CommandError::database)
    })
}
