mod removal;
use super::library::{LibraryRepository, TrackRecord};
use crate::infrastructure::file_identity::FileIdentity;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct DownloadRecord {
    pub id: String,
    pub track_id: String,
    pub target_path: String,
    pub status: String,
    pub received_bytes: i64,
    pub total_bytes: Option<i64>,
    pub error_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track: Option<TrackRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<DownloadOptions>,
}

#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadOptions {
    pub directory: String,
    pub audio_id: u32,
    pub export_format: String,
    pub skip_existing: bool,
}

#[derive(Debug, Clone)]
pub struct QueuedDownloadRow {
    pub id: String,
    pub track_id: String,
    pub options: DownloadOptions,
    pub track: TrackRecord,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct DownloadQueueCounts {
    pub queued: usize,
    pub downloading_id: Option<String>,
    pub paused: usize,
}

pub fn download_file_available(path: impl AsRef<Path>) -> bool {
    std::fs::metadata(path).is_ok_and(|metadata| metadata.is_file() && metadata.len() > 0)
}

impl DownloadRecord {
    pub fn check_file(&mut self) {
        if self.status == "completed" && !download_file_available(&self.target_path) {
            self.status = "missing".into();
        }
    }
}

pub struct DownloadRepository;

#[derive(Debug)]
pub enum RemoveDownloadError {
    Database(rusqlite::Error),
    InProgress,
    FileUnavailable,
}

impl From<rusqlite::Error> for RemoveDownloadError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error)
    }
}

impl DownloadRepository {
    pub fn existing_file(
        connection: &Connection,
        track_id: &str,
    ) -> rusqlite::Result<Option<String>> {
        let mut statement = connection.prepare(
            "SELECT target_path FROM downloads WHERE track_id=?1 AND status='completed' ORDER BY updated_at DESC, rowid DESC",
        )?;
        let paths = statement.query_map([track_id], |row| row.get::<_, String>(0))?;
        for path in paths {
            let path = path?;
            if download_file_available(&path) {
                return Ok(Some(path));
            }
        }
        Ok(None)
    }

    pub(crate) fn has_subtitle_source(
        c: &Connection,
        bvid: &str,
        cid: i64,
    ) -> rusqlite::Result<bool> {
        let mut query = c.prepare_cached(
            "SELECT d.target_path FROM downloads d JOIN tracks t ON t.id=d.track_id
             JOIN source_items s ON s.id=t.source_item_id
             WHERE d.status='completed' AND s.provider='bilibili' AND s.bvid=?1 AND s.cid=?2",
        )?;
        for path in query.query_map(params![bvid, cid], |row| row.get::<_, String>(0))? {
            if download_file_available(path?) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub(crate) fn subtitle_sources(
        c: &Connection,
    ) -> rusqlite::Result<super::offline_subtitle::SubtitleSources> {
        c.prepare_cached(
            "SELECT s.bvid,s.cid,d.target_path FROM downloads d
             JOIN tracks t ON t.id=d.track_id JOIN source_items s ON s.id=t.source_item_id
             WHERE d.status='completed' AND s.provider='bilibili'",
        )?
        .query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get::<_, String>(2)?))
        })?
        .filter_map(|row| match row {
            Ok((bvid, cid, path)) => download_file_available(path).then_some(Ok((bvid, cid))),
            Err(error) => Some(Err(error)),
        })
        .collect()
    }

    // Resolve by download identity, not the 500 most recently updated library tracks.
    pub fn list_with_tracks(connection: &Connection) -> rusqlite::Result<Vec<DownloadRecord>> {
        let mut records = Self::list(connection)?;
        let mut options = connection.prepare(
            "SELECT download_id,directory,audio_id,export_format,skip_existing
             FROM download_options JOIN downloads ON downloads.id=download_id
             WHERE status IN ('queued','downloading','paused','failed')",
        )?;
        let mut options = options
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    DownloadOptions {
                        directory: row.get(1)?,
                        audio_id: row.get(2)?,
                        export_format: row.get(3)?,
                        skip_existing: row.get(4)?,
                    },
                ))
            })?
            .collect::<rusqlite::Result<HashMap<_, _>>>()?;
        let tracks: HashMap<_, _> = LibraryRepository::downloaded_tracks(connection)?
            .into_iter()
            .map(|track| (track.id.clone(), track))
            .collect();
        for record in &mut records {
            record.options = options.remove(&record.id);
            record.track = tracks.get(&record.track_id).cloned();
        }
        Ok(records)
    }
    pub fn create(
        connection: &Connection,
        id: &str,
        track_id: &str,
        path: &str,
    ) -> rusqlite::Result<()> {
        connection.execute(
            "INSERT INTO downloads(id,track_id,target_path,status) VALUES (?1,?2,?3,'queued')",
            params![id, track_id, path],
        )?;
        Ok(())
    }

    pub fn enqueue(
        connection: &Connection,
        id: &str,
        track_id: &str,
        options: &DownloadOptions,
    ) -> rusqlite::Result<bool> {
        let tx = connection.unchecked_transaction()?;
        let duplicate: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM downloads WHERE track_id=?1 AND status IN ('queued','downloading','paused'))",
            [track_id],
            |row| row.get(0),
        )?;
        if duplicate {
            return Ok(false);
        }
        let path = part_path(Path::new(&options.directory), id, false);
        Self::create(&tx, id, track_id, &path.to_string_lossy())?;
        tx.execute(
            "INSERT OR REPLACE INTO download_options(download_id,directory,audio_id,export_format,skip_existing)
             VALUES (?1,?2,?3,?4,?5)",
            params![id, options.directory, options.audio_id, options.export_format, options.skip_existing],
        )?;
        tx.commit()?;
        Ok(true)
    }

    pub fn next_queued(connection: &Connection) -> rusqlite::Result<Option<QueuedDownloadRow>> {
        let mut statement = connection.prepare(
            "SELECT d.id,d.track_id,o.directory,o.audio_id,o.export_format,o.skip_existing
             FROM downloads d
             JOIN download_options o ON o.download_id=d.id
             WHERE d.status='queued'
             ORDER BY d.rowid ASC",
        )?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    DownloadOptions {
                        directory: row.get(2)?,
                        audio_id: row.get(3)?,
                        export_format: row.get(4)?,
                        skip_existing: row.get(5)?,
                    },
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (id, track_id, options) in rows {
            if let Some(track) = LibraryRepository::get(connection, &track_id)? {
                return Ok(Some(QueuedDownloadRow {
                    id,
                    track_id,
                    options,
                    track,
                }));
            }
        }
        Ok(None)
    }

    pub fn resume(connection: &Connection, id: &str) -> rusqlite::Result<bool> {
        Ok(connection.execute(
            "UPDATE downloads
             SET status='queued',received_bytes=0,total_bytes=NULL,error_message=NULL,updated_at=CURRENT_TIMESTAMP
             WHERE id=?1 AND status='paused'
               AND EXISTS(SELECT 1 FROM download_options WHERE download_id=downloads.id)",
            [id],
        )? > 0)
    }

    pub fn retry_failed(
        connection: &Connection,
        failed_id: &str,
        new_id: &str,
    ) -> rusqlite::Result<Option<(String, DownloadOptions)>> {
        let row = connection
            .query_row(
                "SELECT d.track_id,o.directory,o.audio_id,o.export_format,o.skip_existing
                 FROM downloads d
                 JOIN download_options o ON o.download_id=d.id
                 WHERE d.id=?1 AND d.status='failed'",
                [failed_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        DownloadOptions {
                            directory: row.get(1)?,
                            audio_id: row.get(2)?,
                            export_format: row.get(3)?,
                            skip_existing: row.get(4)?,
                        },
                    ))
                },
            )
            .optional()?;
        let Some((track_id, options)) = row else {
            return Ok(None);
        };
        if Self::enqueue(connection, new_id, &track_id, &options)? {
            Ok(Some((track_id, options)))
        } else {
            Ok(None)
        }
    }

    pub fn queue_counts(connection: &Connection) -> rusqlite::Result<DownloadQueueCounts> {
        let queued: i64 = connection.query_row(
            "SELECT COUNT(*) FROM downloads d
             JOIN download_options o ON o.download_id=d.id
             WHERE d.status='queued'",
            [],
            |row| row.get(0),
        )?;
        let downloading_id: Option<String> = connection
            .query_row(
                "SELECT id FROM downloads WHERE status='downloading' ORDER BY rowid ASC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        let paused: i64 = connection.query_row(
            "SELECT COUNT(*) FROM downloads WHERE status='paused'",
            [],
            |row| row.get(0),
        )?;
        Ok(DownloadQueueCounts {
            queued: usize::try_from(queued).unwrap_or(0),
            downloading_id,
            paused: usize::try_from(paused).unwrap_or(0),
        })
    }

    pub fn start(
        connection: &Connection,
        id: &str,
        track_id: &str,
        options: &DownloadOptions,
    ) -> rusqlite::Result<()> {
        let tx = connection.unchecked_transaction()?;
        let resumed = tx.execute(
            "UPDATE downloads SET status='downloading',received_bytes=0,total_bytes=NULL,error_message=NULL
             WHERE id=?1 AND track_id=?2 AND status IN ('queued','paused')",
            params![id, track_id],
        )?;
        if resumed == 0 {
            let path = part_path(Path::new(&options.directory), id, false);
            Self::create(&tx, id, track_id, &path.to_string_lossy())?;
            Self::progress(&tx, id, 0, None)?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO download_options(download_id,directory,audio_id,export_format,skip_existing)
             VALUES (?1,?2,?3,?4,?5)",
            params![id, options.directory, options.audio_id, options.export_format, options.skip_existing],
        )?;
        tx.commit()
    }

    pub fn status(connection: &Connection, id: &str) -> rusqlite::Result<Option<String>> {
        connection
            .query_row("SELECT status FROM downloads WHERE id=?1", [id], |row| {
                row.get(0)
            })
            .optional()
    }

    pub fn pause(connection: &Connection, id: &str) -> rusqlite::Result<bool> {
        Ok(connection.execute(
            "UPDATE downloads SET status='paused',updated_at=CURRENT_TIMESTAMP
             WHERE id=?1 AND status IN ('queued','downloading')",
            [id],
        )? > 0)
    }

    pub fn progress(
        connection: &Connection,
        id: &str,
        received: i64,
        total: Option<i64>,
    ) -> rusqlite::Result<()> {
        connection.execute("UPDATE downloads SET status='downloading',received_bytes=?2,total_bytes=?3,updated_at=CURRENT_TIMESTAMP WHERE id=?1", params![id, received, total])?;
        Ok(())
    }

    #[cfg(test)]
    pub fn complete(connection: &Connection, id: &str, received: i64) -> rusqlite::Result<()> {
        let target_path: Option<String> = connection
            .query_row(
                "SELECT target_path FROM downloads WHERE id=?1",
                [id],
                |row| row.get(0),
            )
            .optional()?;
        let identity = target_path
            .as_deref()
            .and_then(|path| FileIdentity::of_path(Path::new(path)).ok())
            .map(|identity| identity.fingerprint());
        let transaction = connection.unchecked_transaction()?;
        complete_row(&transaction, id, None, received, identity.as_deref())?;
        transaction.commit()
    }

    /// Complete a downloading row inside the caller's transaction. The target
    /// path, recorded file identity, completion status, deduplication and
    /// option cleanup commit together.
    pub(crate) fn write_completed_row(
        connection: &Connection,
        id: &str,
        target_path: &str,
        received: i64,
        file_identity: &str,
    ) -> rusqlite::Result<bool> {
        complete_row(
            connection,
            id,
            Some(target_path),
            received,
            Some(file_identity),
        )
    }

    /// Recover interrupted downloads after restart or profile re-entry:
    /// - Resumable `downloading` rows with persisted `download_options` return to
    ///   `queued` so the persistent Rust scheduler can continue automatically.
    /// - Resumable `queued` rows with persisted `download_options` remain `queued`.
    /// - Legacy `queued`/`downloading` rows without `download_options` are marked
    ///   `failed` so they can be removed or retried manually.
    /// - `paused` tasks keep their resumable state.
    pub(crate) fn fail_interrupted(
        connection: &Connection,
        message: &str,
    ) -> rusqlite::Result<usize> {
        let has_options_table: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='download_options')",
            [],
            |row| row.get(0),
        )?;
        if has_options_table {
            connection.execute(
                "UPDATE downloads
                 SET status='queued',received_bytes=0,total_bytes=NULL,error_message=NULL,updated_at=CURRENT_TIMESTAMP
                 WHERE status='downloading'
                   AND EXISTS(SELECT 1 FROM download_options WHERE download_id=downloads.id)",
                [],
            )?;
            connection.execute(
                "UPDATE downloads SET status='failed',error_message=?1,updated_at=CURRENT_TIMESTAMP
                 WHERE status IN ('queued','downloading')
                   AND NOT EXISTS(SELECT 1 FROM download_options WHERE download_id=downloads.id)",
                [message],
            )
        } else {
            connection.execute(
                "UPDATE downloads SET status='failed',error_message=?1,updated_at=CURRENT_TIMESTAMP
                 WHERE status IN ('queued','downloading')",
                [message],
            )
        }
    }

    pub(crate) fn fail_unfinished(
        connection: &Connection,
        id: &str,
        message: &str,
    ) -> rusqlite::Result<bool> {
        Ok(connection.execute(
            "UPDATE downloads SET status='failed',error_message=?2,updated_at=CURRENT_TIMESTAMP
             WHERE id=?1 AND status IN ('queued','downloading','paused')",
            params![id, message],
        )? > 0)
    }

    #[cfg(test)]
    pub fn fail(connection: &Connection, id: &str, message: &str) -> rusqlite::Result<()> {
        Self::fail_unfinished(connection, id, message)?;
        Ok(())
    }

    /// Delete an unfinished task row without touching any predicted `.part`
    /// path. Private staging owns its cleanup; legacy orphans stay on disk.
    pub(crate) fn discard_unfinished(connection: &Connection, id: &str) -> rusqlite::Result<bool> {
        let tx = connection.unchecked_transaction()?;
        let Some((status, track_id)) = tx
            .query_row(
                "SELECT status,track_id FROM downloads WHERE id=?1",
                [id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?
        else {
            return Ok(false);
        };
        if !matches!(status.as_str(), "queued" | "downloading" | "paused") {
            return Ok(false);
        }
        tx.execute("DELETE FROM download_options WHERE download_id=?1", [id])?;
        tx.execute("DELETE FROM downloads WHERE id=?1", [id])?;
        super::track_cleanup::collect_unreferenced(&tx, &[track_id])?;
        tx.commit()?;
        Ok(true)
    }

    pub fn remove(connection: &Connection, id: &str) -> Result<(), RemoveDownloadError> {
        Self::remove_with_hook(connection, id, || {})
    }

    fn remove_with_hook(
        connection: &Connection,
        id: &str,
        before_commit: impl FnOnce(),
    ) -> Result<(), RemoveDownloadError> {
        removal::finish(connection, id)?;
        let token = removal::prepare(connection, id)?;
        let result = Self::remove_record(connection, id, &token, before_commit);
        // SQLite rolls back before we consult the durable intent. Use the same
        // recovery path on a failed commit, a successful commit and restart.
        removal::finish(connection, id)?;
        result
    }

    pub(crate) fn recover_removals(connection: &Connection) {
        if removal::recover(connection).is_err() {
            eprintln!("Download cleanup pending; retrying next time this profile opens");
        }
    }

    fn remove_record(
        connection: &Connection,
        id: &str,
        token: &str,
        before_commit: impl FnOnce(),
    ) -> Result<(), RemoveDownloadError> {
        let tx = connection.unchecked_transaction()?;
        let Some((path, status, track_id, file_identity)) = tx
            .query_row(
                "SELECT target_path,status,track_id,file_identity FROM downloads WHERE id=?1",
                [id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                    ))
                },
            )
            .optional()?
        else {
            return Ok(());
        };
        if matches!(status.as_str(), "failed" | "queued" | "paused") {
            tx.execute("DELETE FROM download_options WHERE download_id=?1", [id])?;
            tx.execute("DELETE FROM downloads WHERE id=?1", [id])?;
            super::track_cleanup::collect_unreferenced(&tx, &[track_id])?;
            tx.commit()?;
            return Ok(());
        }
        let busy = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM downloads WHERE target_path=?1 AND status IN ('queued','downloading'))",
            [&path], |row| row.get::<_, bool>(0),
        )?;
        if status != "completed" || busy {
            return Err(RemoveDownloadError::InProgress);
        }
        let candidates = super::track_cleanup::track_ids(
            &tx,
            "DELETE FROM downloads WHERE target_path=?1 AND status='completed' RETURNING track_id",
            [&path],
        )?;
        super::track_cleanup::collect_unreferenced(&tx, &candidates)?;
        if let Some(identity) = file_identity {
            removal::stage(&tx, id, token, &path, &identity)?;
        }
        before_commit();
        tx.commit()?;
        Ok(())
    }

    pub fn list(connection: &Connection) -> rusqlite::Result<Vec<DownloadRecord>> {
        let mut statement = connection.prepare("SELECT id,track_id,target_path,status,received_bytes,total_bytes,error_message FROM downloads ORDER BY rowid DESC")?;
        statement
            .query_map([], |row| {
                Ok(DownloadRecord {
                    id: row.get(0)?,
                    track_id: row.get(1)?,
                    target_path: row.get(2)?,
                    status: row.get(3)?,
                    received_bytes: row.get(4)?,
                    total_bytes: row.get(5)?,
                    error_message: row.get(6)?,
                    track: None,
                    options: None,
                })
            })?
            .collect()
    }
}

fn complete_row(
    connection: &Connection,
    id: &str,
    target_path: Option<&str>,
    received: i64,
    file_identity: Option<&str>,
) -> rusqlite::Result<bool> {
    // Keep a standard timestamp that strictly advances past the previous
    // completed row of the same track, so completions in one millisecond still
    // leave the latest success first in `updated_at DESC` order.
    let changed = connection.execute(
        "UPDATE downloads SET status='completed',
         target_path=COALESCE(?2,target_path),
         file_identity=?4,
         received_bytes=?3,total_bytes=?3,error_message=NULL,
         updated_at=MAX(
           strftime('%Y-%m-%d %H:%M:%f','now'),
           COALESCE(
             strftime('%Y-%m-%d %H:%M:%f',
               (SELECT MAX(strftime('%Y-%m-%d %H:%M:%f',updated_at)) FROM downloads
                WHERE track_id=(SELECT track_id FROM downloads WHERE id=?1)
                  AND status='completed'),
               '+0.001 seconds'),
             '')
         )
         WHERE id=?1 AND (?2 IS NULL OR status IN ('downloading','completed'))",
        params![id, target_path, received, file_identity],
    )?;
    if changed == 0 {
        return Ok(false);
    }
    connection.execute(
        "DELETE FROM downloads WHERE id<>?1 AND status='completed'
         AND (track_id,target_path)=(SELECT track_id,target_path FROM downloads WHERE id=?1)",
        [id],
    )?;
    if let Some((track_id, final_target_path)) = connection
        .query_row(
            "SELECT track_id,target_path FROM downloads WHERE id=?1",
            [id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?
    {
        let completed_dir = Path::new(&final_target_path).parent();
        let mut stale_failed = Vec::new();
        let failed_rows: Vec<(String, String, Option<String>)> = match connection.prepare(
            "SELECT d.id,d.target_path,o.directory
             FROM downloads d
             LEFT JOIN download_options o ON o.download_id=d.id
             WHERE d.id<>?1 AND d.track_id=?2 AND d.status='failed'",
        ) {
            Ok(mut statement) => statement
                .query_map(params![id, &track_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?,
            Err(_) => {
                let mut statement = connection.prepare(
                    "SELECT id,target_path FROM downloads
                     WHERE id<>?1 AND track_id=?2 AND status='failed'",
                )?;
                statement
                    .query_map(params![id, &track_id], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, None))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            }
        };
        for (failed_id, failed_path, failed_option_dir) in failed_rows {
            let same_target = failed_path == final_target_path;
            let same_dir = completed_dir.is_some_and(|dir| {
                failed_option_dir
                    .as_deref()
                    .is_some_and(|option_dir| Path::new(option_dir) == dir)
                    || Path::new(&failed_path).parent() == Some(dir)
            });
            if same_target || same_dir {
                stale_failed.push(failed_id);
            }
        }
        for failed_id in stale_failed {
            connection.execute(
                "DELETE FROM download_options WHERE download_id=?1",
                [&failed_id],
            )?;
            connection.execute("DELETE FROM downloads WHERE id=?1", [&failed_id])?;
        }
    }
    connection.execute("DELETE FROM download_options WHERE download_id=?1", [id])?;
    Ok(true)
}

pub(crate) fn part_path(directory: &Path, id: &str, converted: bool) -> std::path::PathBuf {
    let extension = if converted { "flac.part" } else { "part" };
    directory.join(format!(".download-{id}.{extension}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_17_keeps_local_resume_options_through_pause_and_removes_them_with_the_task() {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        c.execute_batch(
            "DROP TABLE download_options;
             DELETE FROM schema_migrations WHERE version=17;
             PRAGMA user_version=16;
             INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVoffline',1);
             INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','Title');
             INSERT INTO downloads(id,track_id,target_path,status)
               VALUES ('legacy','track','/tmp/existing.m4a','completed');",
        ).unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        let directory =
            std::env::temp_dir().join(format!("bilimusic-download-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let options = DownloadOptions {
            directory: directory.to_string_lossy().into_owned(),
            audio_id: 30280,
            export_format: "original".into(),
            skip_existing: false,
        };
        DownloadRepository::start(&c, &id, "track", &options).unwrap();
        DownloadRepository::progress(&c, &id, 600, Some(1000)).unwrap();
        assert!(DownloadRepository::pause(&c, &id).unwrap());
        assert!(!DownloadRepository::pause(&c, &id).unwrap());
        c.execute_batch(include_str!(
            "../../../migrations/0017_download_options.sql"
        ))
        .unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        let records = DownloadRepository::list_with_tracks(&c).unwrap();
        assert_eq!(records.len(), 2);
        let paused = records.iter().find(|record| record.id == id).unwrap();
        assert_eq!(paused.status, "paused");
        let saved = paused.options.as_ref().unwrap();
        assert_eq!(saved.audio_id, 30280);
        assert_eq!(saved.export_format, "original");
        DownloadRepository::start(&c, &id, "track", saved).unwrap();
        assert_eq!(
            DownloadRepository::status(&c, &id).unwrap().as_deref(),
            Some("downloading")
        );
        assert!(matches!(
            DownloadRepository::remove(&c, &id),
            Err(RemoveDownloadError::InProgress)
        ));
        DownloadRepository::pause(&c, &id).unwrap();
        let partial = part_path(&directory, &id, false);
        std::fs::write(&partial, b"partial").unwrap();
        DownloadRepository::remove(&c, &id).unwrap();
        assert!(partial.exists());
        assert_eq!(std::fs::read(&partial).unwrap(), b"partial");
        std::fs::remove_file(&partial).unwrap();
        assert!(DownloadRepository::status(&c, &id).unwrap().is_none());
        assert_eq!(
            c.query_row("SELECT COUNT(*) FROM download_options", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        std::fs::remove_dir(directory).unwrap();
    }

    #[test]
    fn downloaded_tracks_resolve_even_outside_the_library_preview() {
        use super::super::library::TrackInput;
        let mut connection = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        for cid in 1..=501 {
            LibraryRepository::upsert(
                &mut connection,
                &TrackInput {
                    id: format!("bilibili:BVTEST00001:{cid}"),
                    bvid: "BVTEST00001".into(),
                    aid: None,
                    cid,
                    page: 1,
                    source_title: "视频标题".into(),
                    source_title_context: None,
                    title: format!("歌曲 {cid}"),
                    artist: Some("歌手".into()),
                    album: None,
                    cover_url: Some("https://example.test/cover.jpg".into()),
                    duration_seconds: 120,
                    uploader_id: None,
                    uploader_name: None,
                },
            )
            .unwrap();
        }
        let id = "bilibili:BVTEST00001:1";
        connection
            .execute(
                "UPDATE tracks SET updated_at='2000-01-01' WHERE id=?1",
                [id],
            )
            .unwrap();
        assert!(
            LibraryRepository::list(&connection, false, 500)
                .unwrap()
                .iter()
                .all(|t| t.id != id)
        );
        DownloadRepository::create(&connection, "download", id, "/tmp/song.m4a").unwrap();
        DownloadRepository::complete(&connection, "download", 123).unwrap();
        let records = DownloadRepository::list_with_tracks(&connection).unwrap();
        let record = records.iter().find(|r| r.id == "download").unwrap();
        let track = record.track.as_ref().unwrap();
        assert_eq!(track.title, "歌曲 1");
        assert_eq!(track.artist.as_deref(), Some("歌手"));
        assert_eq!(
            track.cover_url.as_deref(),
            Some("https://example.test/cover.jpg")
        );
        assert_eq!(record.status, "completed");
    }

    #[test]
    fn records_progress_and_completion() {
        let connection = Connection::open_in_memory().unwrap();
        connection.execute_batch("CREATE TABLE downloads(id TEXT PRIMARY KEY,track_id TEXT,target_path TEXT,status TEXT,received_bytes INTEGER DEFAULT 0,total_bytes INTEGER,error_message TEXT,updated_at TEXT DEFAULT CURRENT_TIMESTAMP,file_identity TEXT);").unwrap();
        connection
            .execute_batch("CREATE TABLE download_options(download_id TEXT);")
            .unwrap();
        DownloadRepository::create(&connection, "d1", "t1", "/tmp/a.m4a").unwrap();
        DownloadRepository::progress(&connection, "d1", 512, Some(1024)).unwrap();
        DownloadRepository::complete(&connection, "d1", 1024).unwrap();
        let rows = DownloadRepository::list(&connection).unwrap();
        assert_eq!(rows[0].status, "completed");
        assert_eq!(rows[0].received_bytes, 1024);
        assert_eq!(rows[0].total_bytes, Some(1024));
    }

    #[test]
    fn deleted_download_is_unavailable_and_does_not_block_a_new_download() {
        let connection = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVTEST00001',1); INSERT INTO tracks(id,source_item_id,title) VALUES ('t1','source','歌曲');").unwrap();
        let path =
            std::env::temp_dir().join(format!("bilimusic-test-{}.m4a", uuid::Uuid::new_v4()));
        let target = path.to_str().unwrap();
        DownloadRepository::create(&connection, "d1", "t1", target).unwrap();
        DownloadRepository::complete(&connection, "d1", 7).unwrap();
        std::fs::write(&path, b"fixture").unwrap();

        let mut record = DownloadRepository::list(&connection).unwrap().remove(0);
        record.check_file();
        assert_eq!(record.status, "completed");
        assert_eq!(
            DownloadRepository::existing_file(&connection, "t1")
                .unwrap()
                .as_deref(),
            Some(target)
        );

        std::fs::remove_file(&path).unwrap();
        record.check_file();
        assert_eq!(record.status, "missing");
        assert_eq!(
            DownloadRepository::existing_file(&connection, "t1").unwrap(),
            None
        );
        DownloadRepository::create(&connection, "retry", "t1", target).unwrap();
        std::fs::write(&path, b"fixture").unwrap();
        DownloadRepository::complete(&connection, "retry", 7).unwrap();
        let records = DownloadRepository::list(&connection).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].id, "retry");
        DownloadRepository::remove(&connection, "retry").unwrap();
        assert!(DownloadRepository::list(&connection).unwrap().is_empty());
    }

    #[test]
    fn list_keeps_all_downloads_in_creation_order() {
        use super::super::library::TrackInput;
        let mut connection = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        let track = LibraryRepository::upsert(
            &mut connection,
            &TrackInput {
                id: "bilibili:BVTEST00001:1".into(),
                bvid: "BVTEST00001".into(),
                aid: None,
                cid: 1,
                page: 1,
                source_title: "视频标题".into(),
                source_title_context: None,
                title: "歌曲".into(),
                artist: None,
                album: None,
                cover_url: None,
                duration_seconds: 120,
                uploader_id: None,
                uploader_name: None,
            },
        )
        .unwrap();
        for index in 1..=267 {
            let id = index.to_string();
            DownloadRepository::create(&connection, &id, &track.id, "/tmp/song.m4a").unwrap();
        }
        DownloadRepository::complete(&connection, "1", 123).unwrap();
        DownloadRepository::fail(&connection, "2", "fixture").unwrap();

        let rows = DownloadRepository::list_with_tracks(&connection).unwrap();
        assert_eq!(rows.len(), 267);
        assert_eq!(rows[0].id, "267");
        assert_eq!(rows[0].status, "queued");
        assert_eq!(rows[265].status, "failed");
        assert_eq!(rows[266].id, "1");
        assert_eq!(rows[266].status, "completed");
        assert_eq!(rows[266].track.as_ref().unwrap().id, track.id);
    }

    #[test]
    fn deletion_preserves_active_download_and_removes_duplicate_completed_rows() {
        let connection = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVTEST00001',1); INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','歌曲');").unwrap();
        let path =
            std::env::temp_dir().join(format!("bilimusic-test-{}.m4a", uuid::Uuid::new_v4()));
        std::fs::write(&path, b"fixture").unwrap();
        let target = path.to_str().unwrap();
        for id in ["completed", "duplicate", "active", "failed"] {
            DownloadRepository::create(&connection, id, "track", target).unwrap();
        }
        DownloadRepository::complete(&connection, "completed", 7).unwrap();
        connection
            .execute(
                "UPDATE downloads SET status='completed' WHERE id='duplicate'",
                [],
            )
            .unwrap();
        DownloadRepository::fail(&connection, "failed", "fixture").unwrap();
        DownloadRepository::progress(&connection, "active", 0, None).unwrap();
        DownloadRepository::remove(&connection, "failed").unwrap();
        assert!(DownloadRepository::remove(&connection, "completed").is_err());
        assert!(path.is_file());
        connection
            .execute(
                "UPDATE downloads SET status='completed' WHERE id='active'",
                [],
            )
            .unwrap();
        DownloadRepository::remove(&connection, "completed").unwrap();
        assert!(!path.exists());
        assert!(DownloadRepository::list(&connection).unwrap().is_empty());
        DownloadRepository::remove(&connection, "completed").unwrap();
    }

    #[test]
    fn removing_completed_audio_preserves_sibling_user_lyrics() {
        let connection = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVTEST00001',1); INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','歌曲');").unwrap();
        let directory =
            std::env::temp_dir().join(format!("bilimusic-lrc-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let audio = directory.join("song.m4a");
        let lrc = directory.join("song.lrc");
        std::fs::write(&audio, b"audio").unwrap();
        std::fs::write(&lrc, b"user lyrics").unwrap();
        DownloadRepository::create(&connection, "done", "track", &audio.to_string_lossy()).unwrap();
        DownloadRepository::complete(&connection, "done", 5).unwrap();

        DownloadRepository::remove(&connection, "done").unwrap();

        assert!(!audio.exists());
        assert_eq!(std::fs::read(&lrc).unwrap(), b"user lyrics");
        assert!(
            DownloadRepository::status(&connection, "done")
                .unwrap()
                .is_none()
        );
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn removing_completed_download_preserves_a_replacement_and_sibling_lyrics() {
        let connection = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVTEST00001',1); INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','歌曲');").unwrap();
        let directory =
            std::env::temp_dir().join(format!("bilimusic-replaced-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let audio = directory.join("song.m4a");
        let lrc = directory.join("song.lrc");
        std::fs::write(&audio, b"downloaded").unwrap();
        std::fs::write(&lrc, b"user lyrics").unwrap();
        DownloadRepository::create(&connection, "done", "track", &audio.to_string_lossy()).unwrap();
        DownloadRepository::complete(&connection, "done", 10).unwrap();

        let replacement = directory.join("replacement.tmp");
        std::fs::write(&replacement, b"replacement-bytes").unwrap();
        std::fs::remove_file(&audio).unwrap();
        std::fs::rename(&replacement, &audio).unwrap();

        DownloadRepository::remove(&connection, "done").unwrap();

        assert_eq!(std::fs::read(&audio).unwrap(), b"replacement-bytes");
        assert_eq!(std::fs::read(&lrc).unwrap(), b"user lyrics");
        assert!(
            DownloadRepository::status(&connection, "done")
                .unwrap()
                .is_none()
        );
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn removing_legacy_record_without_identity_preserves_the_file() {
        let connection = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVTEST00001',1); INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','歌曲');").unwrap();
        let directory =
            std::env::temp_dir().join(format!("bilimusic-legacy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let audio = directory.join("song.m4a");
        std::fs::write(&audio, b"audio").unwrap();
        connection
            .execute(
                "INSERT INTO downloads(id,track_id,target_path,status,received_bytes,total_bytes) VALUES ('legacy','track',?1,'completed',5,5)",
                [audio.to_string_lossy().as_ref()],
            )
            .unwrap();

        DownloadRepository::remove(&connection, "legacy").unwrap();

        assert_eq!(std::fs::read(&audio).unwrap(), b"audio");
        assert!(
            DownloadRepository::status(&connection, "legacy")
                .unwrap()
                .is_none()
        );
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn commit_failure_restores_the_removed_download_file_and_record() {
        let connection = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVTEST00001',1); INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','歌曲');").unwrap();
        let directory =
            std::env::temp_dir().join(format!("bilimusic-commit-fail-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let audio = directory.join("song.m4a");
        let lrc = directory.join("song.lrc");
        std::fs::write(&audio, b"audio").unwrap();
        std::fs::write(&lrc, b"user lyrics").unwrap();
        DownloadRepository::create(&connection, "done", "track", &audio.to_string_lossy()).unwrap();
        DownloadRepository::complete(&connection, "done", 5).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE remove_guard(download_id TEXT NOT NULL REFERENCES downloads(id) DEFERRABLE INITIALLY DEFERRED);
                 INSERT INTO remove_guard(download_id) VALUES ('done');",
            )
            .unwrap();

        let error = DownloadRepository::remove(&connection, "done").unwrap_err();

        assert!(matches!(error, RemoveDownloadError::Database(_)));
        assert_eq!(std::fs::read(&audio).unwrap(), b"audio");
        assert_eq!(std::fs::read(&lrc).unwrap(), b"user lyrics");
        assert_eq!(
            DownloadRepository::status(&connection, "done")
                .unwrap()
                .as_deref(),
            Some("completed")
        );
        let mut entries: Vec<_> = std::fs::read_dir(&directory)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        entries.sort();
        assert_eq!(
            entries,
            vec![
                std::ffi::OsString::from("song.lrc"),
                std::ffi::OsString::from("song.m4a")
            ]
        );

        connection
            .execute_batch("DELETE FROM remove_guard;")
            .unwrap();
        DownloadRepository::remove(&connection, "done").unwrap();
        assert!(!audio.exists());
        assert_eq!(std::fs::read(&lrc).unwrap(), b"user lyrics");
        assert!(
            DownloadRepository::status(&connection, "done")
                .unwrap()
                .is_none()
        );
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn completion_timestamps_stay_valid_and_advance_within_one_millisecond() {
        let connection = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVTEST00001',1); INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','歌曲');").unwrap();
        for id in ["first", "second", "third"] {
            DownloadRepository::create(&connection, id, "track", &format!("/tmp/{id}.m4a"))
                .unwrap();
        }
        DownloadRepository::complete(&connection, "first", 1).unwrap();
        connection
            .execute(
                "UPDATE downloads SET updated_at=strftime('%Y-%m-%d %H:%M:%f','now','+1 hour') WHERE id='first'",
                [],
            )
            .unwrap();
        DownloadRepository::complete(&connection, "second", 1).unwrap();
        DownloadRepository::complete(&connection, "third", 1).unwrap();

        let timestamps: Vec<String> = ["first", "second", "third"]
            .into_iter()
            .map(|id| {
                connection
                    .query_row(
                        "SELECT updated_at FROM downloads WHERE id=?1",
                        [id],
                        |row| row.get(0),
                    )
                    .unwrap()
            })
            .collect();
        for timestamp in &timestamps {
            let normalized: String = connection
                .query_row(
                    "SELECT strftime('%Y-%m-%d %H:%M:%f',?1)",
                    [timestamp],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(timestamp, &normalized);
        }
        for pair in timestamps.windows(2) {
            let expected: String = connection
                .query_row(
                    "SELECT strftime('%Y-%m-%d %H:%M:%f',?1,'+0.001 seconds')",
                    [&pair[0]],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(pair[1], expected);
        }
        let latest: String = connection
            .query_row(
                "SELECT id FROM downloads WHERE track_id='track' AND status='completed' ORDER BY updated_at DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(latest, "third");
    }

    #[test]
    fn completed_row_can_retry_target_name_inside_the_same_transaction() {
        let connection = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVTEST00001',1); INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','歌曲');").unwrap();
        let directory =
            std::env::temp_dir().join(format!("bilimusic-publish-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        DownloadRepository::start(
            &connection,
            "job",
            "track",
            &DownloadOptions {
                directory: directory.to_string_lossy().into_owned(),
                audio_id: 30280,
                export_format: "original".into(),
                skip_existing: false,
            },
        )
        .unwrap();

        let tx = connection.unchecked_transaction().unwrap();
        assert!(
            DownloadRepository::write_completed_row(
                &tx,
                "job",
                "/tmp/first.m4a",
                3,
                "test-identity"
            )
            .unwrap()
        );
        assert!(
            DownloadRepository::write_completed_row(
                &tx,
                "job",
                "/tmp/second.m4a",
                3,
                "test-identity"
            )
            .unwrap()
        );
        tx.commit().unwrap();

        assert_eq!(
            DownloadRepository::status(&connection, "job")
                .unwrap()
                .as_deref(),
            Some("completed")
        );
        let stored: String = connection
            .query_row(
                "SELECT target_path FROM downloads WHERE id='job'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored, "/tmp/second.m4a");
        assert_eq!(
            connection
                .query_row("SELECT COUNT(*) FROM download_options", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn fail_and_status_leave_terminal_rows_untouched() {
        let connection = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVTEST00001',1); INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','歌曲');").unwrap();
        DownloadRepository::create(&connection, "done", "track", "/tmp/done.m4a").unwrap();
        DownloadRepository::complete(&connection, "done", 1).unwrap();
        assert!(!DownloadRepository::fail_unfinished(&connection, "done", "late").unwrap());
        assert!(!DownloadRepository::fail_unfinished(&connection, "missing", "late").unwrap());
        assert!(!DownloadRepository::discard_unfinished(&connection, "done").unwrap());
        assert_eq!(
            DownloadRepository::status(&connection, "done")
                .unwrap()
                .as_deref(),
            Some("completed")
        );
        assert_eq!(
            DownloadRepository::status(&connection, "missing").unwrap(),
            None
        );

        DownloadRepository::create(&connection, "queued", "track", "/tmp/queued.m4a").unwrap();
        assert!(DownloadRepository::fail_unfinished(&connection, "queued", "boom").unwrap());
        assert!(!DownloadRepository::fail_unfinished(&connection, "queued", "again").unwrap());
        assert_eq!(
            DownloadRepository::status(&connection, "queued")
                .unwrap()
                .as_deref(),
            Some("failed")
        );
        let message: String = connection
            .query_row(
                "SELECT error_message FROM downloads WHERE id='queued'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(message, "boom");

        DownloadRepository::create(&connection, "paused", "track", "/tmp/paused.m4a").unwrap();
        assert!(DownloadRepository::pause(&connection, "paused").unwrap());
        assert!(DownloadRepository::fail_unfinished(&connection, "paused", "boom").unwrap());
        assert_eq!(
            DownloadRepository::status(&connection, "paused")
                .unwrap()
                .as_deref(),
            Some("failed")
        );
    }
}
