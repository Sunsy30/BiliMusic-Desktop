//! Profile-local persistent SQLite storage for external playlist import jobs.
//! Canonical song slots and track bindings live in `imported_entries`; this table
//! tracks durable background matching progress, pause state, and single-song fault
//! isolation across window hide and process restart.

use super::imported_entries::{Entry, Song};
use crate::interface::error::CommandError;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ImportJobError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_code: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation: Option<String>,
}

impl From<&CommandError> for ImportJobError {
    fn from(error: &CommandError) -> Self {
        Self {
            code: error.code.to_owned(),
            message: error.message.clone(),
            retryable: error.retryable,
            retry_at: error.retry_at,
            http_status: error.http_status,
            upstream_code: error.upstream_code,
            stage: error.stage.map(str::to_owned),
            operation: error.operation.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ImportJobRowRecord {
    pub order: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_id: Option<String>,
    pub song: Song,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub track_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ImportJobError>,
}

#[derive(Debug, Clone)]
pub struct StoredImportJob {
    pub id: String,
    pub playlist_id: String,
    pub name: String,
    pub source: String,
    pub state: String,
    pub message: String,
    pub retries: u32,
    pub retry_at: Option<u64>,
    pub error: Option<ImportJobError>,
    pub rows: Vec<ImportJobRowRecord>,
}

pub struct PlaylistImportJobRepository;

impl PlaylistImportJobRepository {
    pub fn create_job(
        connection: &Connection,
        id: &str,
        playlist_id: &str,
        name: &str,
        source: &str,
        rows: &[(usize, Song)],
    ) -> rusqlite::Result<()> {
        let tx = connection.unchecked_transaction()?;
        tx.execute("DELETE FROM playlist_import_jobs WHERE active=1", [])?;
        tx.execute(
            "INSERT INTO playlist_import_jobs(id,playlist_id,name,source,state,message,retries,retry_at,error_json,active)
             VALUES (?1,?2,?3,?4,'ready','',0,NULL,NULL,1)",
            params![id, playlist_id, name, source],
        )?;
        let mut stmt = tx.prepare(
            "INSERT INTO playlist_import_job_rows(job_id,row_order,entry_id,song_json,status,track_id,message,error_json)
             VALUES (?1,?2,NULL,?3,'pending',NULL,NULL,NULL)",
        )?;
        for (order, song) in rows {
            let song_json = serde_json::to_string(song).unwrap_or_default();
            stmt.execute(params![id, *order as i64, song_json])?;
        }
        drop(stmt);
        tx.commit()
    }

    pub fn create_retry_job(
        connection: &Connection,
        id: &str,
        playlist_id: &str,
        name: &str,
        source: &str,
        entries: &[Entry],
        only_entry_id: Option<&str>,
    ) -> rusqlite::Result<usize> {
        let tx = connection.unchecked_transaction()?;
        tx.execute("DELETE FROM playlist_import_jobs WHERE active=1", [])?;
        tx.execute(
            "INSERT INTO playlist_import_jobs(id,playlist_id,name,source,state,message,retries,retry_at,error_json,active)
             VALUES (?1,?2,?3,?4,'ready','',0,NULL,NULL,1)",
            params![id, playlist_id, name, source],
        )?;
        let mut pending = 0usize;
        let mut stmt = tx.prepare(
            "INSERT INTO playlist_import_job_rows(job_id,row_order,entry_id,song_json,status,track_id,message,error_json)
             VALUES (?1,?2,?3,?4,?5,?6,?7,NULL)",
        )?;
        for entry in entries {
            let song_json = serde_json::to_string(&entry.song).unwrap_or_default();
            let (status, track_id, message) = if let Some(track_id) = entry.track_id.as_deref() {
                ("saved", Some(track_id), None)
            } else if only_entry_id.is_none_or(|target| target == entry.entry_id) {
                pending += 1;
                ("pending", None, None)
            } else {
                ("missing", None, entry.message.as_deref())
            };
            stmt.execute(params![
                id,
                entry.order as i64,
                &entry.entry_id,
                song_json,
                status,
                track_id,
                message,
            ])?;
        }
        drop(stmt);
        tx.commit()?;
        Ok(pending)
    }

    pub fn load_active(connection: &Connection) -> rusqlite::Result<Option<StoredImportJob>> {
        let job_id: Option<String> = connection
            .query_row(
                "SELECT id FROM playlist_import_jobs WHERE active=1 ORDER BY rowid DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        match job_id {
            Some(id) => Self::load_by_id(connection, &id),
            None => Ok(None),
        }
    }

    pub fn load_by_id(
        connection: &Connection,
        job_id: &str,
    ) -> rusqlite::Result<Option<StoredImportJob>> {
        let Some(mut job) = connection
            .query_row(
                "SELECT id,playlist_id,name,source,state,message,retries,retry_at,error_json
                 FROM playlist_import_jobs WHERE id=?1",
                [job_id],
                |row| {
                    let retry_at: Option<i64> = row.get(7)?;
                    let error_json: Option<String> = row.get(8)?;
                    Ok(StoredImportJob {
                        id: row.get(0)?,
                        playlist_id: row.get(1)?,
                        name: row.get(2)?,
                        source: row.get(3)?,
                        state: row.get(4)?,
                        message: row.get(5)?,
                        retries: u32::try_from(row.get::<_, i64>(6)?).unwrap_or(0),
                        retry_at: retry_at.and_then(|v| u64::try_from(v).ok()),
                        error: error_json.and_then(|raw| serde_json::from_str(&raw).ok()),
                        rows: Vec::new(),
                    })
                },
            )
            .optional()?
        else {
            return Ok(None);
        };
        let mut stmt = connection.prepare(
            "SELECT row_order,entry_id,song_json,status,track_id,message,error_json
             FROM playlist_import_job_rows
             WHERE job_id=?1
             ORDER BY row_order ASC",
        )?;
        let rows = stmt
            .query_map([job_id], |row| {
                let song_json: String = row.get(2)?;
                let error_json: Option<String> = row.get(6)?;
                Ok((
                    usize::try_from(row.get::<_, i64>(0)?).unwrap_or(0),
                    row.get::<_, Option<String>>(1)?,
                    song_json,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    error_json,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        job.rows = rows
            .into_iter()
            .filter_map(
                |(order, entry_id, song_json, status, track_id, message, error_json)| {
                    let song: Song = serde_json::from_str(&song_json).ok()?;
                    let error = error_json.and_then(|raw| serde_json::from_str(&raw).ok());
                    Some(ImportJobRowRecord {
                        order,
                        entry_id,
                        song,
                        status,
                        track_id,
                        message,
                        error,
                    })
                },
            )
            .collect();
        Ok(Some(job))
    }

    pub fn sync_entries(
        connection: &Connection,
        job_id: &str,
        entries: &[Entry],
    ) -> rusqlite::Result<()> {
        let tx = connection.unchecked_transaction()?;
        let by_order: HashMap<usize, &Entry> =
            entries.iter().map(|entry| (entry.order, entry)).collect();
        let mut existing_stmt = tx.prepare(
            "SELECT row_order,status FROM playlist_import_job_rows WHERE job_id=?1 ORDER BY row_order ASC",
        )?;
        let existing: Vec<(usize, String)> = existing_stmt
            .query_map([job_id], |row| {
                Ok((
                    usize::try_from(row.get::<_, i64>(0)?).unwrap_or(0),
                    row.get::<_, String>(1)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(existing_stmt);
        let mut update = tx.prepare(
            "UPDATE playlist_import_job_rows
             SET entry_id=?3, status=?4, track_id=?5, message=CASE WHEN ?4='saved' THEN NULL ELSE message END, error_json=CASE WHEN ?4='saved' THEN NULL ELSE error_json END
             WHERE job_id=?1 AND row_order=?2",
        )?;
        for (order, current_status) in existing {
            if let Some(entry) = by_order.get(&order) {
                let next_status = if entry.track_id.is_some() {
                    "saved"
                } else if current_status == "saved" {
                    "pending"
                } else {
                    current_status.as_str()
                };
                update.execute(params![
                    job_id,
                    order as i64,
                    &entry.entry_id,
                    next_status,
                    entry.track_id.as_deref(),
                ])?;
            }
        }
        drop(update);
        tx.commit()
    }

    pub fn next_pending_row(
        connection: &Connection,
        job_id: &str,
    ) -> rusqlite::Result<Option<ImportJobRowRecord>> {
        let raw = connection
            .query_row(
                "SELECT row_order,entry_id,song_json,status,track_id,message,error_json
                 FROM playlist_import_job_rows
                 WHERE job_id=?1 AND status='pending'
                 ORDER BY row_order ASC
                 LIMIT 1",
                [job_id],
                |row| {
                    Ok((
                        usize::try_from(row.get::<_, i64>(0)?).unwrap_or(0),
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, Option<String>>(4)?,
                        row.get::<_, Option<String>>(5)?,
                        row.get::<_, Option<String>>(6)?,
                    ))
                },
            )
            .optional()?;
        Ok(raw.and_then(
            |(order, entry_id, song_json, status, track_id, message, error_json)| {
                let song: Song = serde_json::from_str(&song_json).ok()?;
                let error = error_json.and_then(|raw| serde_json::from_str(&raw).ok());
                Some(ImportJobRowRecord {
                    order,
                    entry_id,
                    song,
                    status,
                    track_id,
                    message,
                    error,
                })
            },
        ))
    }

    pub fn update_row(
        connection: &Connection,
        job_id: &str,
        order: usize,
        status: &str,
        track_id: Option<&str>,
        message: Option<&str>,
        error: Option<&ImportJobError>,
    ) -> rusqlite::Result<bool> {
        let error_json = error.and_then(|item| serde_json::to_string(item).ok());
        Ok(connection.execute(
            "UPDATE playlist_import_job_rows
             SET status=?3, track_id=?4, message=?5, error_json=?6
             WHERE job_id=?1 AND row_order=?2",
            params![job_id, order as i64, status, track_id, message, error_json],
        )? > 0)
    }

    pub fn update_job(
        connection: &Connection,
        job_id: &str,
        state: &str,
        message: &str,
        retries: u32,
        retry_at: Option<u64>,
        error: Option<&ImportJobError>,
    ) -> rusqlite::Result<bool> {
        let error_json = error.and_then(|item| serde_json::to_string(item).ok());
        Ok(connection.execute(
            "UPDATE playlist_import_jobs
             SET state=?2, message=?3, retries=?4, retry_at=?5, error_json=?6, updated_at=CURRENT_TIMESTAMP
             WHERE id=?1",
            params![
                job_id,
                state,
                message,
                i64::from(retries),
                retry_at.and_then(|v| i64::try_from(v).ok()),
                error_json,
            ],
        )? > 0)
    }

    pub fn reset_rows_to_pending(
        connection: &Connection,
        job_id: &str,
        include_missing: bool,
        include_failed: bool,
    ) -> rusqlite::Result<usize> {
        match (include_missing, include_failed) {
            (true, true) => connection.execute(
                "UPDATE playlist_import_job_rows
                 SET status='pending', message=NULL, error_json=NULL
                 WHERE job_id=?1 AND status IN ('missing','failed')",
                [job_id],
            ),
            (true, false) => connection.execute(
                "UPDATE playlist_import_job_rows
                 SET status='pending', message=NULL, error_json=NULL
                 WHERE job_id=?1 AND status='missing'",
                [job_id],
            ),
            (false, true) => connection.execute(
                "UPDATE playlist_import_job_rows
                 SET status='pending', message=NULL, error_json=NULL
                 WHERE job_id=?1 AND status='failed'",
                [job_id],
            ),
            (false, false) => Ok(0),
        }
    }

    pub fn skip_first_pending(
        connection: &Connection,
        job_id: &str,
    ) -> rusqlite::Result<Option<ImportJobRowRecord>> {
        let Some(row) = Self::next_pending_row(connection, job_id)? else {
            return Ok(None);
        };
        Self::update_row(
            connection,
            job_id,
            row.order,
            "missing",
            None,
            Some("已手动跳过，可稍后查找匹配"),
            None,
        )?;
        Ok(Some(row))
    }

    pub fn clear_active(connection: &Connection) -> rusqlite::Result<()> {
        connection.execute("DELETE FROM playlist_import_jobs WHERE active=1", [])?;
        Ok(())
    }

    pub fn sync_manual_binding(
        connection: &Connection,
        playlist_id: &str,
        entry_id: &str,
        track_id: &str,
    ) -> rusqlite::Result<()> {
        connection.execute(
            "UPDATE playlist_import_job_rows
             SET status='saved', track_id=?3, message=NULL, error_json=NULL
             WHERE entry_id=?2
               AND job_id IN (SELECT id FROM playlist_import_jobs WHERE playlist_id=?1 AND active=1)",
            params![playlist_id, entry_id, track_id],
        )?;
        Ok(())
    }
}
