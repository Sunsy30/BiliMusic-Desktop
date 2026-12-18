//! Writes a finished download's lyrics next to the audio file as a ".lrc"
//! sibling, so players outside BiliMusic can pick them up. BiliMusic itself
//! always reads lyrics from the database, so these files are write-only here.

// iOS and HarmonyOS keep downloads inside the app sandbox and only share the
// audio file, so a sibling .lrc would never reach another player; those builds
// skip the sidecar instead of leaving an invisible copy behind.
#![cfg_attr(any(target_os = "ios", target_env = "ohos"), allow(dead_code))]

use super::database::{self, Database};
use super::repositories::downloads::{DownloadRepository, download_file_available};
use super::repositories::lyrics::LyricsRepository;
use rusqlite::OptionalExtension;
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

/// .../晴天-BV1irysz4E1k-43773659713-HiRes.m4a -> the same stem with ".lrc".
pub fn path_for(audio: &Path) -> PathBuf {
    audio.with_extension("lrc")
}

/// Mirrors raw_text into the sibling only when no file (or link) exists there.
/// An existing sidecar may be the user's own lyric, so blank text and write
/// failures never delete or truncate it by path.
pub fn write(audio: &Path, raw_text: &str) -> Result<Option<PathBuf>, String> {
    if raw_text.trim().is_empty() {
        return Ok(None);
    }
    let path = path_for(audio);
    let mut file = match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => return Ok(None),
        Err(error) => return Err(format!("写入同名歌词失败: {error}")),
    };
    if let Err(error) = file
        .write_all(raw_text.as_bytes())
        .and_then(|()| file.flush())
    {
        // Never unlink by path here: a concurrent writer or the user may have
        // taken over the name after our exclusive create.
        return Err(format!("写入同名歌词失败: {error}"));
    }
    Ok(Some(path))
}

/// Sync core behind export(): the finished download audio path plus the lyric
/// stored for it.
fn export_with(
    connection: &rusqlite::Connection,
    track_id: &str,
) -> Result<Option<PathBuf>, String> {
    let audio = DownloadRepository::existing_file(connection, track_id)
        .map_err(|error| error.to_string())?;
    let Some(audio) = audio else {
        return Ok(None);
    };
    let lyrics = LyricsRepository::get(connection, track_id).map_err(|error| error.to_string())?;
    let Some(lyrics) = lyrics else {
        return Ok(None);
    };
    write(Path::new(&audio), &lyrics.raw_text)
}

/// Best-effort: the download already succeeded, so a missing lyric, a
/// read-only folder or an unsupported container only means no .lrc this time.
pub(crate) async fn export(app: &AppHandle, track_id: &str) {
    #[cfg(any(target_os = "ios", target_env = "ohos"))]
    {
        let _ = (app, track_id);
    }
    #[cfg(not(any(target_os = "ios", target_env = "ohos")))]
    {
        let task_app = app.clone();
        let track_id = track_id.to_owned();
        let path = tokio::task::spawn_blocking(move || {
            let database = task_app.state::<Database>();
            let connection = database.0.lock().map_err(|_| "数据库正忙".to_owned())?;
            export_with(&connection, &track_id)
        })
        .await;
        let Ok(Ok(path)) = path else {
            return;
        };
        let _ = publish(app, path, None).await;
    }
}

fn session_matches(connection: &rusqlite::Connection, expected: &str) -> Result<(), String> {
    if database::account_session(connection).map_err(|error| error.to_string())? != expected {
        return Err("账号会话已变更".into());
    }
    Ok(())
}

/// Download-success entry point: verifies the expected account session and
/// that the sidecar still belongs to a completed download record before
/// creating a missing .lrc. Existing sidecars are left untouched.
pub(crate) async fn export_completed(
    app: &AppHandle,
    expected_account_session: &str,
    download_id: &str,
) -> Result<Option<PathBuf>, String> {
    #[cfg(any(target_os = "ios", target_env = "ohos"))]
    {
        let _ = (app, expected_account_session, download_id);
        Ok(None)
    }
    #[cfg(not(any(target_os = "ios", target_env = "ohos")))]
    {
        let task_app = app.clone();
        let expected = expected_account_session.to_owned();
        let id = download_id.to_owned();
        let path = tokio::task::spawn_blocking(move || {
            let database = task_app.state::<Database>();
            let connection = database.0.lock().map_err(|_| "数据库正忙".to_owned())?;
            export_completed_locked(&connection, &expected, &id)
        })
        .await
        .map_err(|_| "写入同名歌词任务失败".to_owned())??;
        publish(app, path, Some(expected_account_session)).await
    }
}

#[cfg(not(any(target_os = "ios", target_env = "ohos")))]
async fn publish(
    app: &AppHandle,
    path: Option<PathBuf>,
    expected_account_session: Option<&str>,
) -> Result<Option<PathBuf>, String> {
    let Some(path) = path else {
        return Ok(None);
    };
    #[cfg(target_os = "android")]
    {
        if let Some(expected) = expected_account_session {
            let database = app.state::<Database>();
            let connection = database.0.lock().map_err(|_| "数据库正忙".to_owned())?;
            session_matches(&connection, expected)?;
        }
        tauri_plugin_android_player::save_download(app, &path)
            .await
            .map_err(|error| format!("保存同名歌词失败: {error}"))?;
    }
    #[cfg(not(target_os = "android"))]
    let _ = (app, expected_account_session);
    Ok(Some(path))
}

/// Runs export() off the caller thread; for commands that cannot await.
pub(crate) fn schedule(app: &AppHandle, track_id: &str) {
    let app = app.clone();
    let track_id = track_id.to_owned();
    tauri::async_runtime::spawn(async move { export(&app, &track_id).await });
}

fn export_completed_locked(
    connection: &rusqlite::Connection,
    expected_account_session: &str,
    download_id: &str,
) -> Result<Option<PathBuf>, String> {
    session_matches(connection, expected_account_session)?;
    let (track_id, target_path) = connection
        .query_row(
            "SELECT track_id,target_path FROM downloads WHERE id=?1 AND status='completed'",
            [download_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "下载记录不存在或尚未完成".to_owned())?;
    if !download_file_available(&target_path) {
        return Ok(None);
    }
    let Some(lyrics) =
        LyricsRepository::get(connection, &track_id).map_err(|error| error.to_string())?
    else {
        return Ok(None);
    };
    if lyrics.account_session != expected_account_session {
        return Err("账号会话已变更".into());
    }
    write(Path::new(&target_path), &lyrics.raw_text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::migrations;
    use crate::infrastructure::repositories::lyrics::SaveLyricsInput;

    fn lyrics(raw_text: &str) -> SaveLyricsInput {
        SaveLyricsInput {
            provider: "lrclib".into(),
            provider_lyric_id: "1".into(),
            raw_text: raw_text.into(),
            parsed_json: "[]".into(),
        }
    }

    fn temp_directory() -> PathBuf {
        let directory =
            std::env::temp_dir().join(format!("bilimusic-sidecar-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&directory).unwrap();
        directory
    }

    fn download_fixture(directory: &Path) -> (rusqlite::Connection, String, PathBuf) {
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        migrations::migrate(&connection).unwrap();
        connection
            .execute_batch(
                "INSERT INTO source_items(id,provider,bvid,cid) VALUES('source','bilibili','BV1test12345',42);
                 INSERT INTO tracks(id,source_item_id,title,artist,duration_seconds)
                 VALUES('bilibili:BV1test12345:42','source','示例歌曲','示例歌手',120);",
            )
            .unwrap();
        let id = "bilibili:BV1test12345:42".to_owned();
        let audio = directory.join("song.m4a");
        std::fs::write(&audio, b"audio fixture").unwrap();
        DownloadRepository::create(&connection, "download", &id, audio.to_str().unwrap()).unwrap();
        DownloadRepository::complete(&connection, "download", 13).unwrap();
        (connection, id, audio)
    }

    #[test]
    fn sidecar_keeps_the_audio_stem() {
        let audio = Path::new("/tmp/晴天-BV1irysz4E1k-43773659713-HiRes.m4a");
        assert_eq!(
            path_for(audio),
            Path::new("/tmp/晴天-BV1irysz4E1k-43773659713-HiRes.lrc")
        );
    }

    #[test]
    fn a_completed_download_creates_a_sidecar_once_and_preserves_the_users_file() {
        let directory = temp_directory();
        let (connection, id, audio) = download_fixture(&directory);
        let lrc = audio.with_extension("lrc");
        assert!(export_with(&connection, &id).unwrap().is_none());

        LyricsRepository::save(&connection, &id, &lyrics("[00:01.20]离线歌词\n"), false).unwrap();
        assert_eq!(export_with(&connection, &id).unwrap(), Some(lrc.clone()));
        assert_eq!(
            std::fs::read_to_string(&lrc).unwrap(),
            "[00:01.20]离线歌词\n"
        );

        // An external editor owns the file now; later app lyric changes must
        // not overwrite or remove it, even when the stored lyric is cleared.
        std::fs::write(&lrc, "user edited lyrics\n").unwrap();
        LyricsRepository::save(&connection, &id, &lyrics("[00:09.00]新歌词\n"), true).unwrap();
        assert!(export_with(&connection, &id).unwrap().is_none());
        assert_eq!(
            std::fs::read_to_string(&lrc).unwrap(),
            "user edited lyrics\n"
        );

        LyricsRepository::save(&connection, &id, &lyrics("   "), true).unwrap();
        assert!(export_with(&connection, &id).unwrap().is_none());
        assert_eq!(
            std::fs::read_to_string(&lrc).unwrap(),
            "user edited lyrics\n"
        );
        assert!(audio.exists());

        // A blank lyric with no existing sidecar does not create one either.
        std::fs::remove_file(&lrc).unwrap();
        assert!(export_with(&connection, &id).unwrap().is_none());
        assert!(!lrc.exists());

        LyricsRepository::save(&connection, &id, &lyrics("[00:03.00]再来\n"), true).unwrap();
        assert_eq!(export_with(&connection, &id).unwrap(), Some(lrc.clone()));
        assert_eq!(std::fs::read_to_string(&lrc).unwrap(), "[00:03.00]再来\n");
        assert!(audio.exists());

        std::fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_completed_download_never_follows_or_replaces_a_sidecar_link() {
        use std::os::unix::fs::symlink;

        let directory = temp_directory();
        let (connection, id, audio) = download_fixture(&directory);
        let lrc = audio.with_extension("lrc");
        let user_file = directory.join("user-lyrics.txt");
        std::fs::write(&user_file, "user original\n").unwrap();
        symlink(&user_file, &lrc).unwrap();
        LyricsRepository::save(&connection, &id, &lyrics("[00:01.20]离线歌词\n"), false).unwrap();

        assert!(export_with(&connection, &id).unwrap().is_none());
        assert!(
            std::fs::symlink_metadata(&lrc)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert_eq!(std::fs::read_link(&lrc).unwrap(), user_file);
        assert_eq!(
            std::fs::read_to_string(&user_file).unwrap(),
            "user original\n"
        );

        std::fs::remove_file(&user_file).unwrap();
        assert!(export_with(&connection, &id).unwrap().is_none());
        assert!(
            std::fs::symlink_metadata(&lrc)
                .unwrap()
                .file_type()
                .is_symlink()
        );

        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn concurrent_sidecar_writes_never_overwrite_the_winner() {
        let directory = temp_directory();
        let audio = directory.join("song.m4a");
        std::fs::write(&audio, b"audio fixture").unwrap();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let handles: Vec<_> = ["[00:01.00]甲\n", "[00:02.00]乙\n"]
            .into_iter()
            .map(|text| {
                let audio = audio.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    write(&audio, text).map(|path| (path, text))
                })
            })
            .collect();
        let results: Vec<_> = handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect();
        let winners: Vec<_> = results
            .into_iter()
            .filter_map(|result| {
                let (path, text) = result.unwrap();
                path.map(|path| (path, text))
            })
            .collect();
        assert_eq!(winners.len(), 1);
        let (path, text) = &winners[0];
        assert_eq!(*path, audio.with_extension("lrc"));
        assert_eq!(std::fs::read_to_string(path).unwrap(), *text);

        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn export_completed_checks_the_session_and_download_identity() {
        let directory = temp_directory();
        let (connection, id, audio) = download_fixture(&directory);
        let lrc = audio.with_extension("lrc");
        let session = database::account_session(&connection).unwrap();
        LyricsRepository::save(&connection, &id, &lyrics("[00:01.20]离线歌词\n"), false).unwrap();

        assert!(export_completed_locked(&connection, "other-session", "download").is_err());
        assert!(export_completed_locked(&connection, &session, "missing").is_err());
        let other = directory.join("other.m4a");
        std::fs::write(&other, b"other").unwrap();
        DownloadRepository::create(&connection, "pending", &id, other.to_str().unwrap()).unwrap();
        assert!(export_completed_locked(&connection, &session, "pending").is_err());
        assert!(!lrc.exists());

        assert_eq!(
            export_completed_locked(&connection, &session, "download").unwrap(),
            Some(lrc.clone())
        );
        assert_eq!(
            std::fs::read_to_string(&lrc).unwrap(),
            "[00:01.20]离线歌词\n"
        );

        std::fs::write(&lrc, "user edited lyrics\n").unwrap();
        LyricsRepository::save(&connection, &id, &lyrics("   "), true).unwrap();
        assert!(
            export_completed_locked(&connection, &session, "download")
                .unwrap()
                .is_none()
        );
        assert_eq!(
            std::fs::read_to_string(&lrc).unwrap(),
            "user edited lyrics\n"
        );

        std::fs::remove_file(&lrc).unwrap();
        LyricsRepository::save(&connection, &id, &lyrics("[00:04.00]再导出\n"), true).unwrap();
        assert_eq!(
            export_completed_locked(&connection, &session, "download").unwrap(),
            Some(lrc.clone())
        );
        assert_eq!(std::fs::read_to_string(&lrc).unwrap(), "[00:04.00]再导出\n");

        std::fs::remove_dir_all(directory).unwrap();
    }
}
