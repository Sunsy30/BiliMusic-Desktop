//! Put, read, list, delete and usage over the chunk tree and metadata database.
//!
//! One object is one row in `blob_object` plus an ordered `[{hash, length}]`
//! manifest. Chunks are written install-if-absent and referenced by the rows in
//! `blob_chunk`; an overwrite swaps the manifest in the same transaction that
//! updates every refcount, so a reader never observes half of a new object.
//! Physical deletion waits for the GC grace period: a chunk whose refcount
//! reaches zero is recorded in `blob_gc`, and `sweep` removes it once the grace
//! window has passed. That keeps a crashed writer or a slow reader from
//! observing a hole between the refcount update and the file removal.

use super::params::{
    CHUNK_BYTES, DEFAULT_NAMESPACE, GC_GRACE_MS, LIST_DEFAULT, LIST_MAX, MAX_KEY_BYTES,
    MAX_OBJECTS, MAX_WRITE_BYTES, UPLOAD_TTL_MS,
};
use super::{BlobError, BlobStorage};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

static REVISION: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobMeta {
    pub key: String,
    pub size_bytes: u64,
    pub content_type: Option<String>,
    pub revision: String,
    pub updated_at: u64,
}

#[derive(Clone, Debug)]
pub struct BlobWrite<'a> {
    pub key: &'a str,
    pub bytes: &'a [u8],
    pub content_type: Option<&'a str>,
    /// `None` means last-writer-wins. `Some(None)` requires the key to be
    /// absent; `Some(Some(revision))` requires that exact current revision.
    pub expected: Option<Option<&'a str>>,
    pub cache: bool,
}

/// One in-flight upload. `offset` is the byte position the next `write` must
/// start at, which is also the number of bytes accepted so far.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobUpload {
    pub id: String,
    pub offset: u64,
}

#[derive(Clone, Copy, Debug)]
pub struct BlobUploadRequest<'a> {
    pub key: &'a str,
    /// Advisory total size used to reject an upload that cannot fit before the
    /// plugin sends any body.
    pub size_hint: Option<u64>,
    pub content_type: Option<&'a str>,
    /// Same meaning as `BlobWrite::expected`, checked when the upload finishes.
    pub expected: Option<Option<&'a str>>,
    pub cache: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobUsage {
    pub limit_bytes: u64,
    pub used_bytes: u64,
    pub object_count: u64,
    pub physical_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobPage {
    pub items: Vec<BlobMeta>,
    pub next: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ManifestChunk {
    hash: String,
    length: u64,
}

/// One object waiting to become visible: `put` installs its chunks from memory,
/// `finish_upload` streams them from the staged upload file. Both then commit
/// the same metadata shape.
struct CommitObject<'a> {
    key: &'a str,
    content_type: Option<&'a str>,
    cache: bool,
    expected: Option<Option<&'a str>>,
    size: u64,
    chunks: &'a [ManifestChunk],
}

impl BlobStorage {
    pub fn put(
        &self,
        plugin_id: &str,
        publisher: Option<&str>,
        key_id: Option<&str>,
        write: BlobWrite<'_>,
    ) -> Result<BlobMeta, BlobError> {
        valid_key(write.key)?;
        if write.bytes.len() as u64 > MAX_WRITE_BYTES {
            return Err(BlobError::TooLarge);
        }
        valid_content_type(write.content_type)?;
        let chunks = chunk_manifest(write.bytes);
        let chunks_root = self.plugin_chunks(plugin_id)?;
        fs::create_dir_all(&chunks_root).map_err(BlobError::Io)?;
        write_chunks(&chunks_root, write.bytes, &chunks)?;
        self.commit_object(
            plugin_id,
            publisher,
            key_id,
            CommitObject {
                key: write.key,
                content_type: write.content_type,
                cache: write.cache,
                expected: write.expected,
                size: write.bytes.len() as u64,
                chunks: &chunks,
            },
        )
    }

    /// Writes the metadata for already installed chunks. Revision, quota and
    /// object-count checks share one immediate transaction with the manifest
    /// swap, so two concurrent writers of the same key cannot both win and a
    /// reader never sees half of an object.
    fn commit_object(
        &self,
        plugin_id: &str,
        publisher: Option<&str>,
        key_id: Option<&str>,
        object: CommitObject<'_>,
    ) -> Result<BlobMeta, BlobError> {
        let mut connection = self.open()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(BlobError::Database)?;

        let current: Option<(u64, String)> = transaction
            .query_row(
                "SELECT size_bytes, revision FROM blob_object
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, object.key],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(BlobError::Database)?;
        match (object.expected, &current) {
            (None, _) => {}
            (Some(None), Some(_)) => return Err(BlobError::RevisionConflict),
            (Some(Some(expected)), Some((_, revision))) if expected != revision => {
                return Err(BlobError::RevisionConflict);
            }
            (Some(Some(_)), None) => return Err(BlobError::RevisionConflict),
            _ => {}
        }

        let limit = quota_limit(&transaction, plugin_id)?;
        let used: u64 = transaction
            .query_row(
                "SELECT coalesce(sum(size_bytes), 0) FROM blob_object WHERE plugin_id = ?1",
                [plugin_id],
                |row| row.get(0),
            )
            .map_err(BlobError::Database)?;
        let previous = current.as_ref().map_or(0, |(size, _)| *size);
        let next_used = used - previous + object.size;
        if next_used > limit {
            return Err(BlobError::Full);
        }
        if current.is_none() {
            let count: u64 = transaction
                .query_row(
                    "SELECT count(*) FROM blob_object WHERE plugin_id = ?1",
                    [plugin_id],
                    |row| row.get(0),
                )
                .map_err(BlobError::Database)?;
            if count >= MAX_OBJECTS {
                return Err(BlobError::TooLarge);
            }
        }

        let previous_chunks: Vec<ManifestChunk> = transaction
            .query_row(
                "SELECT manifest_json FROM blob_object
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, object.key],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(BlobError::Database)?
            .map(|json| parse_manifest(&json))
            .transpose()?
            .unwrap_or_default();

        for chunk in object.chunks {
            transaction
                .execute(
                    "INSERT INTO blob_chunk (plugin_id, hash, length, refs, created_at)
                     VALUES (?1, ?2, ?3, 0, ?4)
                     ON CONFLICT (plugin_id, hash) DO NOTHING",
                    params![plugin_id, chunk.hash, chunk.length, now_ms()],
                )
                .map_err(BlobError::Database)?;
        }

        let revision = next_revision();
        let now = now_ms();
        transaction
            .execute(
                "INSERT INTO blob_object
                   (plugin_id, namespace, key, manifest_json, size_bytes, content_type,
                    revision, publisher, key_id, cache, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)
                 ON CONFLICT (plugin_id, namespace, key) DO UPDATE SET
                   manifest_json = excluded.manifest_json,
                   size_bytes = excluded.size_bytes,
                   content_type = excluded.content_type,
                   revision = excluded.revision,
                   publisher = excluded.publisher,
                   key_id = excluded.key_id,
                   cache = excluded.cache,
                   updated_at = excluded.updated_at",
                params![
                    plugin_id,
                    DEFAULT_NAMESPACE,
                    object.key,
                    serde_json::to_string(object.chunks).map_err(|_| BlobError::Invalid)?,
                    object.size,
                    object.content_type,
                    revision,
                    publisher,
                    key_id,
                    i64::from(object.cache),
                    now,
                ],
            )
            .map_err(BlobError::Database)?;

        transaction
            .execute(
                "DELETE FROM blob_object_chunk
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, object.key],
            )
            .map_err(BlobError::Database)?;
        for (position, chunk) in object.chunks.iter().enumerate() {
            transaction
                .execute(
                    "INSERT INTO blob_object_chunk
                       (plugin_id, namespace, key, position, hash)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        plugin_id,
                        DEFAULT_NAMESPACE,
                        object.key,
                        position as u64,
                        chunk.hash
                    ],
                )
                .map_err(BlobError::Database)?;
        }

        adjust_refs(
            &transaction,
            plugin_id,
            &previous_chunks,
            object.chunks,
            now,
        )?;
        let used = transaction
            .query_row(
                "SELECT coalesce(sum(size_bytes), 0) FROM blob_object WHERE plugin_id = ?1",
                [plugin_id],
                |row| row.get(0),
            )
            .map_err(BlobError::Database)?;
        sync_quota(&transaction, plugin_id, limit, used, now)?;
        transaction.commit().map_err(BlobError::Database)?;

        Ok(BlobMeta {
            key: object.key.to_owned(),
            size_bytes: object.size,
            content_type: object.content_type.map(str::to_owned),
            revision,
            updated_at: now,
        })
    }

    /// Starts a streamed upload. The body is staged in `uploads/<id>` and only
    /// becomes an object when `finish_upload` commits it, so an interrupted
    /// upload never leaves a half-written object behind.
    pub fn create_upload(
        &self,
        plugin_id: &str,
        request: BlobUploadRequest<'_>,
    ) -> Result<BlobUpload, BlobError> {
        valid_key(request.key)?;
        valid_content_type(request.content_type)?;
        let connection = self.open()?;
        if let Some(hint) = request.size_hint
            && hint > quota_limit(&connection, plugin_id)?
        {
            return Err(BlobError::Full);
        }
        fs::create_dir_all(self.upload_root()).map_err(BlobError::Io)?;
        let id = uuid::Uuid::new_v4().to_string();
        let (kind, revision) = match request.expected {
            None => (0i64, None),
            Some(None) => (1i64, None),
            Some(Some(revision)) => (2i64, Some(revision)),
        };
        connection
            .execute(
                "INSERT INTO blob_upload
                   (id, plugin_id, namespace, key, content_type, expected_kind,
                    expected_revision, cache, written_bytes, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?9)",
                params![
                    id,
                    plugin_id,
                    DEFAULT_NAMESPACE,
                    request.key,
                    request.content_type,
                    kind,
                    revision,
                    i64::from(request.cache),
                    now_ms(),
                ],
            )
            .map_err(BlobError::Database)?;
        fs::write(self.upload_path(&id), b"").map_err(BlobError::Io)?;
        Ok(BlobUpload { id, offset: 0 })
    }

    /// Appends one block. `offset` must equal the number of bytes already
    /// accepted, which makes a retried call with the same offset fail instead
    /// of duplicating the block. Returns the next offset.
    pub fn write_upload(
        &self,
        plugin_id: &str,
        upload_id: &str,
        offset: u64,
        bytes: &[u8],
    ) -> Result<u64, BlobError> {
        if bytes.len() as u64 > MAX_WRITE_BYTES {
            return Err(BlobError::TooLarge);
        }
        let mut connection = self.open()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(BlobError::Database)?;
        let written: Option<u64> = transaction
            .query_row(
                "SELECT written_bytes FROM blob_upload WHERE id = ?1 AND plugin_id = ?2",
                params![upload_id, plugin_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(BlobError::Database)?;
        let written = written.ok_or(BlobError::NotFound)?;
        let path = self.upload_path(upload_id);
        if offset != written || fs::metadata(&path).map_err(BlobError::Io)?.len() != written {
            return Err(BlobError::Invalid);
        }
        let next = written + bytes.len() as u64;
        // A plugin can have several uploads in flight. Bound their combined
        // temporary footprint separately from committed objects.
        let staged: u64 = transaction
            .query_row(
                "SELECT coalesce(sum(written_bytes), 0) FROM blob_upload WHERE plugin_id=?1",
                [plugin_id],
                |row| row.get(0),
            )
            .map_err(BlobError::Database)?;
        if staged.saturating_add(bytes.len() as u64) > quota_limit(&transaction, plugin_id)? {
            return Err(BlobError::Full);
        }
        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .map_err(BlobError::Io)?;
        file.write_all(bytes).map_err(BlobError::Io)?;
        file.sync_data().map_err(BlobError::Io)?;
        transaction
            .execute(
                "UPDATE blob_upload SET written_bytes = ?3 WHERE id = ?1 AND plugin_id = ?2",
                params![upload_id, plugin_id, next],
            )
            .map_err(BlobError::Database)?;
        transaction.commit().map_err(BlobError::Database)?;
        Ok(next)
    }

    /// Commits a finished upload. Chunks are hashed and installed block by
    /// block, so the body is never held in memory at once; the metadata write
    /// then re-checks the revision and quota under one immediate transaction.
    pub fn finish_upload(
        &self,
        plugin_id: &str,
        publisher: Option<&str>,
        key_id: Option<&str>,
        upload_id: &str,
    ) -> Result<BlobMeta, BlobError> {
        let connection = self.open()?;
        let upload = connection
            .query_row(
                "SELECT key, content_type, expected_kind, expected_revision, cache, written_bytes
                 FROM blob_upload WHERE id = ?1 AND plugin_id = ?2",
                params![upload_id, plugin_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, u64>(5)?,
                    ))
                },
            )
            .optional()
            .map_err(BlobError::Database)?
            .ok_or(BlobError::NotFound)?;
        let (key, content_type, expected_kind, expected_revision, cache, written) = upload;
        let path = self.upload_path(upload_id);
        if fs::metadata(&path).map_err(BlobError::Io)?.len() != written {
            return Err(BlobError::Invalid);
        }
        let chunks_root = self.plugin_chunks(plugin_id)?;
        fs::create_dir_all(&chunks_root).map_err(BlobError::Io)?;
        let chunks = stream_chunks(&path, written, &chunks_root)?;
        let expected = match expected_kind {
            1 => Some(None),
            2 => Some(expected_revision.as_deref()),
            _ => None,
        };
        let meta = self.commit_object(
            plugin_id,
            publisher,
            key_id,
            CommitObject {
                key: &key,
                content_type: content_type.as_deref(),
                cache: cache != 0,
                expected,
                size: written,
                chunks: &chunks,
            },
        )?;
        connection
            .execute(
                "DELETE FROM blob_upload WHERE id = ?1 AND plugin_id = ?2",
                params![upload_id, plugin_id],
            )
            .map_err(BlobError::Database)?;
        let _ = fs::remove_file(&path);
        Ok(meta)
    }

    pub fn stat(&self, plugin_id: &str, key: &str) -> Result<Option<BlobMeta>, BlobError> {
        valid_key(key)?;
        let connection = self.open()?;
        connection
            .query_row(
                "SELECT size_bytes, content_type, revision, updated_at FROM blob_object
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, key],
                |row| {
                    Ok(BlobMeta {
                        key: key.to_owned(),
                        size_bytes: row.get(0)?,
                        content_type: row.get(1)?,
                        revision: row.get(2)?,
                        updated_at: row.get(3)?,
                    })
                },
            )
            .optional()
            .map_err(BlobError::Database)
    }

    pub fn get(
        &self,
        plugin_id: &str,
        key: &str,
        offset: u64,
        length: Option<u64>,
    ) -> Result<Option<Vec<u8>>, BlobError> {
        valid_key(key)?;
        let connection = self.open()?;
        let row: Option<(String, u64)> = connection
            .query_row(
                "SELECT manifest_json, size_bytes FROM blob_object
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, key],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(BlobError::Database)?;
        let Some((manifest, size)) = row else {
            return Ok(None);
        };
        if offset > size {
            return Err(BlobError::Invalid);
        }
        let end = length.map_or(size, |length| offset.saturating_add(length).min(size));
        if end == offset {
            return Ok(Some(Vec::new()));
        }
        let chunks = parse_manifest(&manifest)?;
        let root = self.plugin_chunks(plugin_id)?;
        let mut output = Vec::with_capacity((end - offset) as usize);
        let mut position = 0u64;
        for chunk in chunks {
            let chunk_end = position + chunk.length;
            if chunk_end > offset && position < end {
                let bytes = fs::read(root.join(&chunk.hash)).map_err(BlobError::Io)?;
                if bytes.len() as u64 != chunk.length {
                    return Err(BlobError::Invalid);
                }
                let start = offset.saturating_sub(position) as usize;
                let stop = (end - position).min(chunk.length) as usize;
                output.extend_from_slice(&bytes[start..stop]);
            }
            position = chunk_end;
            if position >= end {
                break;
            }
        }
        if output.len() as u64 != end - offset {
            return Err(BlobError::Invalid);
        }
        Ok(Some(output))
    }

    pub fn list(
        &self,
        plugin_id: &str,
        prefix: &str,
        cursor: Option<&str>,
        limit: Option<u32>,
    ) -> Result<BlobPage, BlobError> {
        if prefix.len() > MAX_KEY_BYTES || prefix.contains('\0') {
            return Err(BlobError::Invalid);
        }
        if let Some(cursor) = cursor {
            valid_key(cursor)?;
        }
        let limit = limit.unwrap_or(LIST_DEFAULT).clamp(1, LIST_MAX) as u64;
        let connection = self.open()?;
        let mut statement = connection
            .prepare(
                "SELECT key, size_bytes, content_type, revision, updated_at FROM blob_object
                 WHERE plugin_id = ?1 AND namespace = ?2
                   AND key > ?3 AND substr(key, 1, length(?4)) = ?4
                 ORDER BY key LIMIT ?5",
            )
            .map_err(BlobError::Database)?;
        let items = statement
            .query_map(
                params![
                    plugin_id,
                    DEFAULT_NAMESPACE,
                    cursor.unwrap_or(""),
                    prefix,
                    limit + 1
                ],
                |row| {
                    Ok(BlobMeta {
                        key: row.get(0)?,
                        size_bytes: row.get(1)?,
                        content_type: row.get(2)?,
                        revision: row.get(3)?,
                        updated_at: row.get(4)?,
                    })
                },
            )
            .map_err(BlobError::Database)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(BlobError::Database)?;
        let more = items.len() as u64 > limit;
        let items = items.into_iter().take(limit as usize).collect::<Vec<_>>();
        let next = if more {
            items.last().map(|item| item.key.clone())
        } else {
            None
        };
        Ok(BlobPage { items, next })
    }

    /// Idempotent: a missing key is a successful delete. An `expected`
    /// revision that does not match the current object is a conflict.
    pub fn delete(
        &self,
        plugin_id: &str,
        key: &str,
        expected: Option<Option<&str>>,
    ) -> Result<bool, BlobError> {
        valid_key(key)?;
        let mut connection = self.open()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(BlobError::Database)?;
        let current: Option<String> = transaction
            .query_row(
                "SELECT revision FROM blob_object
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, key],
                |row| row.get(0),
            )
            .optional()
            .map_err(BlobError::Database)?;
        match (expected, &current) {
            (None, _) => {}
            (Some(None), Some(_)) => return Err(BlobError::RevisionConflict),
            (Some(Some(expected)), Some(revision)) if expected != revision => {
                return Err(BlobError::RevisionConflict);
            }
            (Some(Some(_)), None) => return Err(BlobError::RevisionConflict),
            _ => {}
        }
        let Some(_) = current else {
            return Ok(false);
        };
        let manifest: Vec<ManifestChunk> = transaction
            .query_row(
                "SELECT manifest_json FROM blob_object
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, key],
                |row| row.get::<_, String>(0),
            )
            .map_err(BlobError::Database)
            .and_then(|json| parse_manifest(&json))?;
        transaction
            .execute(
                "DELETE FROM blob_object_chunk
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, key],
            )
            .map_err(BlobError::Database)?;
        transaction
            .execute(
                "DELETE FROM blob_object WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, key],
            )
            .map_err(BlobError::Database)?;
        adjust_refs(&transaction, plugin_id, &manifest, &[], now_ms())?;
        let limit = quota_limit(&transaction, plugin_id)?;
        let used: u64 = transaction
            .query_row(
                "SELECT coalesce(sum(size_bytes), 0) FROM blob_object WHERE plugin_id = ?1",
                [plugin_id],
                |row| row.get(0),
            )
            .map_err(BlobError::Database)?;
        sync_quota(&transaction, plugin_id, limit, used, now_ms())?;
        transaction.commit().map_err(BlobError::Database)?;
        Ok(true)
    }

    pub fn usage(&self, plugin_id: &str) -> Result<BlobUsage, BlobError> {
        let connection = self.open()?;
        let limit = quota_limit(&connection, plugin_id)?;
        let used: u64 = connection
            .query_row(
                "SELECT coalesce(sum(size_bytes), 0) FROM blob_object WHERE plugin_id = ?1",
                [plugin_id],
                |row| row.get(0),
            )
            .map_err(BlobError::Database)?;
        let object_count: u64 = connection
            .query_row(
                "SELECT count(*) FROM blob_object WHERE plugin_id = ?1",
                [plugin_id],
                |row| row.get(0),
            )
            .map_err(BlobError::Database)?;
        let physical_bytes: u64 = connection
            .query_row(
                "SELECT coalesce(sum(length), 0) FROM blob_chunk WHERE plugin_id = ?1",
                [plugin_id],
                |row| row.get(0),
            )
            .map_err(BlobError::Database)?;
        Ok(BlobUsage {
            limit_bytes: limit,
            used_bytes: used,
            object_count,
            physical_bytes,
        })
    }

    /// Drops expired uploads and reclaims chunks whose grace window has
    /// passed. Startup and the hourly background task both call this; nothing
    /// here touches an object a plugin can still address.
    pub fn sweep(&self) -> Result<(), BlobError> {
        self.sweep_at(now_ms())
    }

    fn sweep_at(&self, now: u64) -> Result<(), BlobError> {
        let connection = self.open()?;
        let upload_cutoff = now.saturating_sub(UPLOAD_TTL_MS);
        let stale_uploads: Vec<String> = {
            let mut statement = connection
                .prepare("SELECT id FROM blob_upload WHERE created_at <= ?1")
                .map_err(BlobError::Database)?;
            let rows = statement
                .query_map([upload_cutoff], |row| row.get(0))
                .map_err(BlobError::Database)?;
            rows.collect::<rusqlite::Result<Vec<String>>>()
                .map_err(BlobError::Database)?
        };
        if !stale_uploads.is_empty() {
            connection
                .execute(
                    "DELETE FROM blob_upload WHERE created_at <= ?1",
                    [upload_cutoff],
                )
                .map_err(BlobError::Database)?;
            for id in stale_uploads {
                let _ = fs::remove_file(self.upload_path(&id));
            }
        }

        let chunk_cutoff = now.saturating_sub(GC_GRACE_MS);
        let stale_chunks: Vec<(String, String)> = {
            let mut statement = connection
                .prepare(
                    "SELECT g.plugin_id, g.hash FROM blob_gc g
                     JOIN blob_chunk c ON c.plugin_id = g.plugin_id AND c.hash = g.hash
                     WHERE c.refs = 0 AND g.orphaned_at <= ?1",
                )
                .map_err(BlobError::Database)?;
            let rows = statement
                .query_map([chunk_cutoff], |row| Ok((row.get(0)?, row.get(1)?)))
                .map_err(BlobError::Database)?;
            rows.collect::<rusqlite::Result<Vec<(String, String)>>>()
                .map_err(BlobError::Database)?
        };
        for (plugin_id, hash) in stale_chunks {
            if let Ok(root) = self.plugin_chunks(&plugin_id) {
                let _ = fs::remove_file(root.join(&hash));
            }
            connection
                .execute(
                    "DELETE FROM blob_gc WHERE plugin_id = ?1 AND hash = ?2",
                    params![plugin_id, hash],
                )
                .map_err(BlobError::Database)?;
            connection
                .execute(
                    "DELETE FROM blob_chunk WHERE plugin_id = ?1 AND hash = ?2",
                    params![plugin_id, hash],
                )
                .map_err(BlobError::Database)?;
        }

        // A writer can crash after installing chunk files but before the
        // metadata transaction commits. Those rows are unreferenced and were
        // never marked in `blob_gc`, so age them out by their creation time.
        let orphan_chunks: Vec<(String, String)> = {
            let mut statement = connection
                .prepare(
                    "SELECT c.plugin_id, c.hash FROM blob_chunk c
                     WHERE c.refs = 0 AND c.created_at <= ?1
                       AND NOT EXISTS (
                         SELECT 1 FROM blob_gc g
                         WHERE g.plugin_id = c.plugin_id AND g.hash = c.hash
                       )",
                )
                .map_err(BlobError::Database)?;
            let rows = statement
                .query_map([chunk_cutoff], |row| Ok((row.get(0)?, row.get(1)?)))
                .map_err(BlobError::Database)?;
            rows.collect::<rusqlite::Result<Vec<(String, String)>>>()
                .map_err(BlobError::Database)?
        };
        for (plugin_id, hash) in orphan_chunks {
            if let Ok(root) = self.plugin_chunks(&plugin_id) {
                let _ = fs::remove_file(root.join(&hash));
            }
            connection
                .execute(
                    "DELETE FROM blob_chunk WHERE plugin_id = ?1 AND hash = ?2",
                    params![plugin_id, hash],
                )
                .map_err(BlobError::Database)?;
        }
        Ok(())
    }

    /// Body of one unfinished upload. The id is host-generated, so a plugin
    /// never contributes a path segment here.
    fn upload_path(&self, upload_id: &str) -> PathBuf {
        self.upload_root().join(format!("{upload_id}.part"))
    }

    fn plugin_chunks(&self, plugin_id: &str) -> Result<PathBuf, BlobError> {
        if plugin_id.is_empty()
            || plugin_id.len() > 128
            || plugin_id.contains(['/', '\\', ':', '\0'])
            || plugin_id == "."
            || plugin_id == ".."
        {
            return Err(BlobError::Invalid);
        }
        Ok(self.data_root().join(plugin_id).join("chunks"))
    }
}

fn valid_key(value: &str) -> Result<(), BlobError> {
    let bytes = value.as_bytes();
    if bytes.is_empty()
        || bytes.len() > MAX_KEY_BYTES
        || bytes.contains(&0)
        || value.contains("..")
        || value.starts_with('/')
        || value.starts_with('\\')
        || value.contains('\\')
        || value.contains(':')
    {
        return Err(BlobError::Invalid);
    }
    Ok(())
}

fn valid_content_type(value: Option<&str>) -> Result<(), BlobError> {
    if let Some(content_type) = value
        && (content_type.is_empty() || content_type.len() > 255 || content_type.contains('\0'))
    {
        return Err(BlobError::Invalid);
    }
    Ok(())
}

/// Hashes a staged upload block by block and installs each chunk as it is
/// read, so peak memory stays at one chunk no matter how large the object is.
fn stream_chunks(
    path: &Path,
    size: u64,
    chunks_root: &Path,
) -> Result<Vec<ManifestChunk>, BlobError> {
    let mut file = fs::File::open(path).map_err(BlobError::Io)?;
    let mut buffer = vec![0u8; CHUNK_BYTES];
    let mut remaining = size;
    let mut chunks = Vec::new();
    while remaining > 0 {
        let take = remaining.min(CHUNK_BYTES as u64) as usize;
        file.read_exact(&mut buffer[..take])
            .map_err(BlobError::Io)?;
        let hash = crate::sync::causal::hash(&buffer[..take]);
        install_chunk(chunks_root, &hash, &buffer[..take])?;
        chunks.push(ManifestChunk {
            hash,
            length: take as u64,
        });
        remaining -= take as u64;
    }
    Ok(chunks)
}

fn chunk_manifest(bytes: &[u8]) -> Vec<ManifestChunk> {
    if bytes.is_empty() {
        return Vec::new();
    }
    bytes
        .chunks(CHUNK_BYTES)
        .map(|chunk| ManifestChunk {
            hash: crate::sync::causal::hash(chunk),
            length: chunk.len() as u64,
        })
        .collect()
}

fn parse_manifest(json: &str) -> Result<Vec<ManifestChunk>, BlobError> {
    serde_json::from_str(json).map_err(|_| BlobError::Invalid)
}

fn write_chunks(root: &Path, bytes: &[u8], chunks: &[ManifestChunk]) -> Result<(), BlobError> {
    let mut offset = 0usize;
    for chunk in chunks {
        let start = offset;
        let end = offset + chunk.length as usize;
        offset = end;
        install_chunk(root, &chunk.hash, &bytes[start..end])?;
    }
    Ok(())
}

/// Installs one chunk without ever overwriting an existing file: a concurrent
/// writer may have installed the same content-addressed chunk first, and that
/// is a dedup hit rather than an error.
fn install_chunk(root: &Path, hash: &str, bytes: &[u8]) -> Result<(), BlobError> {
    let path = root.join(hash);
    if fs::metadata(&path).is_ok_and(|metadata| metadata.len() == bytes.len() as u64) {
        return Ok(());
    }
    let temporary = root.join(format!(".tmp-{}", uuid::Uuid::new_v4()));
    fs::write(&temporary, bytes).map_err(BlobError::Io)?;
    match fs::rename(&temporary, &path) {
        Ok(()) => Ok(()),
        Err(_) if path.exists() => {
            let _ = fs::remove_file(&temporary);
            Ok(())
        }
        Err(error) => {
            let _ = fs::remove_file(&temporary);
            Err(BlobError::Io(error))
        }
    }
}

/// Applies the refcount delta between the old and new manifest of one object.
/// A chunk that reaches zero references becomes a GC candidate instead of being
/// deleted here: the sweep removes it after the grace window, so a reader that
/// already opened the old revision never finds a missing file.
fn adjust_refs(
    transaction: &rusqlite::Transaction<'_>,
    plugin_id: &str,
    previous: &[ManifestChunk],
    next: &[ManifestChunk],
    now: u64,
) -> Result<(), BlobError> {
    let mut delta: BTreeMap<&str, i64> = BTreeMap::new();
    for chunk in previous {
        *delta.entry(chunk.hash.as_str()).or_default() -= 1;
    }
    for chunk in next {
        *delta.entry(chunk.hash.as_str()).or_default() += 1;
    }
    for (hash, change) in delta {
        if change == 0 {
            continue;
        }
        transaction
            .execute(
                "UPDATE blob_chunk SET refs = max(0, refs + ?3)
                 WHERE plugin_id = ?1 AND hash = ?2",
                params![plugin_id, hash, change],
            )
            .map_err(BlobError::Database)?;
        let refs: Option<i64> = transaction
            .query_row(
                "SELECT refs FROM blob_chunk WHERE plugin_id = ?1 AND hash = ?2",
                params![plugin_id, hash],
                |row| row.get(0),
            )
            .optional()
            .map_err(BlobError::Database)?;
        if refs == Some(0) {
            transaction
                .execute(
                    "INSERT INTO blob_gc (plugin_id, hash, orphaned_at) VALUES (?1, ?2, ?3)
                     ON CONFLICT (plugin_id, hash) DO UPDATE SET orphaned_at = excluded.orphaned_at",
                    params![plugin_id, hash, now],
                )
                .map_err(BlobError::Database)?;
        } else if change > 0 {
            transaction
                .execute(
                    "DELETE FROM blob_gc WHERE plugin_id = ?1 AND hash = ?2",
                    params![plugin_id, hash],
                )
                .map_err(BlobError::Database)?;
        }
    }
    Ok(())
}

fn quota_limit(connection: &Connection, plugin_id: &str) -> Result<u64, BlobError> {
    let limit: Option<u64> = connection
        .query_row(
            "SELECT limit_bytes FROM blob_quota WHERE plugin_id = ?1",
            [plugin_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(BlobError::Database)?;
    Ok(limit.unwrap_or(super::params::DEFAULT_QUOTA_BYTES))
}

fn sync_quota(
    transaction: &rusqlite::Transaction<'_>,
    plugin_id: &str,
    limit: u64,
    used: u64,
    now: u64,
) -> Result<(), BlobError> {
    let count: u64 = transaction
        .query_row(
            "SELECT count(*) FROM blob_object WHERE plugin_id = ?1",
            [plugin_id],
            |row| row.get(0),
        )
        .map_err(BlobError::Database)?;
    transaction
        .execute(
            "INSERT INTO blob_quota (plugin_id, limit_bytes, used_bytes, object_count, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (plugin_id) DO UPDATE SET
               used_bytes = excluded.used_bytes,
               object_count = excluded.object_count,
               updated_at = excluded.updated_at",
            params![plugin_id, limit, used, count, now],
        )
        .map_err(BlobError::Database)?;
    Ok(())
}

fn next_revision() -> String {
    let now = now_ms();
    loop {
        let last = REVISION.load(Ordering::Relaxed);
        let next = now.max(last + 1);
        if REVISION
            .compare_exchange(last, next, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
        {
            return format!("{next:016x}");
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_millis() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::plugins::blob::tests::TemporaryRoot;

    fn write<'a>(key: &'a str, bytes: &'a [u8]) -> BlobWrite<'a> {
        BlobWrite {
            key,
            bytes,
            content_type: None,
            expected: None,
            cache: false,
        }
    }

    #[test]
    fn put_roundtrips_bytes_without_parsing_them() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let payload = [0, 1, 2, 255, 254, 0, 128];
        let meta = storage
            .put(
                "demo.plugin",
                Some("publisher"),
                Some("key"),
                write("body", &payload),
            )
            .unwrap();
        assert_eq!(meta.size_bytes, payload.len() as u64);
        assert_eq!(
            storage.get("demo.plugin", "body", 0, None).unwrap(),
            Some(payload.to_vec())
        );
        assert_eq!(storage.stat("demo.plugin", "body").unwrap(), Some(meta));
    }

    #[test]
    fn get_reads_any_window() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let payload: Vec<u8> = (0..MAX_WRITE_BYTES as usize)
            .map(|index| index as u8)
            .collect();
        storage
            .put("demo.plugin", None, None, write("big", &payload))
            .unwrap();
        assert_eq!(
            storage.get("demo.plugin", "big", 0, Some(16)).unwrap(),
            Some(payload[..16].to_vec())
        );
        let start = payload.len() - 8;
        assert_eq!(
            storage
                .get("demo.plugin", "big", start as u64, Some(32))
                .unwrap(),
            Some(payload[start..].to_vec())
        );
        assert_eq!(
            storage
                .get("demo.plugin", "big", payload.len() as u64, Some(4))
                .unwrap(),
            Some(Vec::new())
        );
        assert!(
            storage
                .get("demo.plugin", "big", payload.len() as u64 + 1, None)
                .is_err()
        );
    }

    #[test]
    fn overwrite_swaps_the_revision_and_keeps_referenced_chunks() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let first = storage
            .put("demo.plugin", None, None, write("body", b"first"))
            .unwrap();
        let shared = storage
            .put("demo.plugin", None, None, write("other", b"first"))
            .unwrap();
        let second = storage
            .put("demo.plugin", None, None, write("body", b"second"))
            .unwrap();
        assert_ne!(first.revision, second.revision);
        assert_eq!(
            storage.get("demo.plugin", "body", 0, None).unwrap(),
            Some(b"second".to_vec())
        );
        // The chunk still referenced by `other` survives the overwrite.
        assert_eq!(
            storage.get("demo.plugin", "other", 0, None).unwrap(),
            Some(b"first".to_vec())
        );
        assert_eq!(shared.size_bytes, 5);
        let usage = storage.usage("demo.plugin").unwrap();
        assert_eq!(usage.used_bytes, 11);
        assert_eq!(usage.object_count, 2);
        assert!(usage.physical_bytes <= 11);
    }

    #[test]
    fn expected_revision_guards_overwrite_and_delete() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let mut guarded = write("body", b"one");
        guarded.expected = Some(None);
        let first = storage.put("demo.plugin", None, None, guarded).unwrap();
        let mut again = write("body", b"two");
        again.expected = Some(None);
        assert!(matches!(
            storage.put("demo.plugin", None, None, again),
            Err(BlobError::RevisionConflict)
        ));
        let mut stale = write("body", b"two");
        stale.expected = Some(Some("stale"));
        assert!(matches!(
            storage.put("demo.plugin", None, None, stale),
            Err(BlobError::RevisionConflict)
        ));
        let mut replaced = write("body", b"two");
        replaced.expected = Some(Some(first.revision.as_str()));
        assert!(storage.put("demo.plugin", None, None, replaced).is_ok());
        assert!(matches!(
            storage.delete("demo.plugin", "body", Some(Some("stale"))),
            Err(BlobError::RevisionConflict)
        ));
    }

    #[test]
    fn delete_is_idempotent_and_reclaims_usage() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        storage
            .put("demo.plugin", None, None, write("body", b"content"))
            .unwrap();
        assert!(storage.delete("demo.plugin", "body", None).unwrap());
        assert!(!storage.delete("demo.plugin", "body", None).unwrap());
        let usage = storage.usage("demo.plugin").unwrap();
        assert_eq!(usage.used_bytes, 0);
        // The chunk file survives until the grace window ends, so a reader that
        // already opened the old revision never hits a missing file.
        assert_eq!(usage.physical_bytes, 7);
        storage.sweep_at(now_ms() + GC_GRACE_MS + 1).unwrap();
        assert_eq!(storage.usage("demo.plugin").unwrap().physical_bytes, 0);
    }

    #[test]
    fn list_pages_in_key_order_and_hides_content() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        for key in ["a", "b", "c", "d"] {
            storage
                .put("demo.plugin", None, None, write(key, b"x"))
                .unwrap();
        }
        let page = storage.list("demo.plugin", "", None, Some(2)).unwrap();
        assert_eq!(
            page.items
                .iter()
                .map(|item| item.key.as_str())
                .collect::<Vec<_>>(),
            ["a", "b"]
        );
        let cursor = page.next.unwrap();
        let page = storage
            .list("demo.plugin", "", Some(&cursor), Some(2))
            .unwrap();
        assert_eq!(
            page.items
                .iter()
                .map(|item| item.key.as_str())
                .collect::<Vec<_>>(),
            ["c", "d"]
        );
        assert!(page.next.is_none());
        let page = storage.list("demo.plugin", "b", None, None).unwrap();
        assert_eq!(
            page.items
                .iter()
                .map(|item| item.key.as_str())
                .collect::<Vec<_>>(),
            ["b"]
        );
        assert!(page.next.is_none());
    }

    #[test]
    fn quota_and_limits_are_enforced_before_writing() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let big = vec![7u8; MAX_WRITE_BYTES as usize + 1];
        assert!(matches!(
            storage.put("demo.plugin", None, None, write("big", &big)),
            Err(BlobError::TooLarge)
        ));
        let connection = root.connection();
        connection
            .execute(
                "INSERT INTO blob_quota (plugin_id, limit_bytes, updated_at)
                 VALUES ('demo.plugin', 8, 0)",
                [],
            )
            .unwrap();
        drop(connection);
        assert!(matches!(
            storage.put("demo.plugin", None, None, write("body", b"123456789")),
            Err(BlobError::Full)
        ));
        assert!(
            storage
                .put("demo.plugin", None, None, write("body", b"12345678"))
                .is_ok()
        );
    }

    #[test]
    fn keys_cannot_escape_their_namespace() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        for key in ["../x", "/etc/passwd", "a\\b", "a\0b", "a:b", ""] {
            assert!(
                storage
                    .put("demo.plugin", None, None, write(key, b"x"))
                    .is_err(),
                "{key:?}"
            );
        }
        assert!(
            storage
                .put("../plugin", None, None, write("body", b"x"))
                .is_err()
        );
    }

    #[test]
    fn plugins_do_not_share_chunks_or_usage() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        storage
            .put("demo.plugin", None, None, write("body", b"same"))
            .unwrap();
        storage
            .put("other.plugin", None, None, write("body", b"same"))
            .unwrap();
        assert_eq!(storage.usage("demo.plugin").unwrap().physical_bytes, 4);
        assert_eq!(storage.usage("other.plugin").unwrap().physical_bytes, 4);
    }

    fn upload<'a>(key: &'a str) -> BlobUploadRequest<'a> {
        BlobUploadRequest {
            key,
            size_hint: None,
            content_type: None,
            expected: None,
            cache: false,
        }
    }

    #[test]
    fn upload_streams_chunks_in_order_and_reads_back() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let first = vec![7u8; MAX_WRITE_BYTES as usize];
        let second = vec![9u8; 1_000];
        let created = storage
            .create_upload("demo.plugin", upload("streamed"))
            .unwrap();
        assert_eq!(created.offset, 0);
        let offset = storage
            .write_upload("demo.plugin", &created.id, 0, &first)
            .unwrap();
        assert_eq!(offset, MAX_WRITE_BYTES);
        let offset = storage
            .write_upload("demo.plugin", &created.id, offset, &second)
            .unwrap();
        assert_eq!(offset, MAX_WRITE_BYTES + 1_000);
        let meta = storage
            .finish_upload("demo.plugin", None, None, &created.id)
            .unwrap();
        assert_eq!(meta.size_bytes, MAX_WRITE_BYTES + 1_000);
        let body = storage
            .get("demo.plugin", "streamed", 0, None)
            .unwrap()
            .unwrap();
        assert_eq!(body.len() as u64, MAX_WRITE_BYTES + 1_000);
        assert_eq!(&body[..8], &[7; 8]);
        assert_eq!(&body[body.len() - 4..], &[9; 4]);
        assert!(matches!(
            storage.write_upload("demo.plugin", &created.id, 0, b"x"),
            Err(BlobError::NotFound)
        ));
    }

    #[test]
    fn concurrent_uploads_share_a_staging_budget_per_plugin() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let a = storage.create_upload("demo.plugin", upload("a")).unwrap();
        let b = storage.create_upload("demo.plugin", upload("b")).unwrap();
        let c = storage.create_upload("other.plugin", upload("a")).unwrap();
        storage.open().unwrap().execute("INSERT INTO blob_quota (plugin_id, limit_bytes, updated_at) VALUES ('demo.plugin', 4, 0)", []).unwrap();
        storage
            .write_upload("demo.plugin", &a.id, 0, b"123")
            .unwrap();
        assert!(matches!(
            storage.write_upload("demo.plugin", &b.id, 0, b"45"),
            Err(BlobError::Full)
        ));
        storage
            .write_upload("other.plugin", &c.id, 0, b"45")
            .unwrap();
        storage
            .finish_upload("demo.plugin", None, None, &a.id)
            .unwrap();
        storage
            .write_upload("demo.plugin", &b.id, 0, b"45")
            .unwrap();
    }

    #[test]
    fn upload_rejects_gaps_replays_and_oversized_blocks() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let created = storage
            .create_upload("demo.plugin", upload("body"))
            .unwrap();
        assert!(matches!(
            storage.write_upload("demo.plugin", &created.id, 5, b"abc"),
            Err(BlobError::Invalid)
        ));
        assert_eq!(
            storage
                .write_upload("demo.plugin", &created.id, 0, b"abc")
                .unwrap(),
            3
        );
        // A retried block with the old offset must not duplicate bytes.
        assert!(matches!(
            storage.write_upload("demo.plugin", &created.id, 0, b"abc"),
            Err(BlobError::Invalid)
        ));
        let oversized = vec![0u8; MAX_WRITE_BYTES as usize + 1];
        assert!(matches!(
            storage.write_upload("demo.plugin", &created.id, 3, &oversized),
            Err(BlobError::TooLarge)
        ));
        assert!(matches!(
            storage.write_upload("demo.plugin", "missing", 0, b"x"),
            Err(BlobError::NotFound)
        ));
        assert!(matches!(
            storage.finish_upload("demo.plugin", None, None, "missing"),
            Err(BlobError::NotFound)
        ));
    }

    #[test]
    fn finish_honours_revision_expectations_and_size_hints() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        storage
            .put("demo.plugin", None, None, write("exists", b"one"))
            .unwrap();
        let revision = storage
            .stat("demo.plugin", "exists")
            .unwrap()
            .unwrap()
            .revision;
        let if_absent = storage
            .create_upload(
                "demo.plugin",
                BlobUploadRequest {
                    expected: Some(None),
                    ..upload("exists")
                },
            )
            .unwrap();
        storage
            .write_upload("demo.plugin", &if_absent.id, 0, b"two")
            .unwrap();
        assert!(matches!(
            storage.finish_upload("demo.plugin", None, None, &if_absent.id),
            Err(BlobError::RevisionConflict)
        ));
        let stale = storage
            .create_upload(
                "demo.plugin",
                BlobUploadRequest {
                    expected: Some(Some("0000000000000000")),
                    ..upload("exists")
                },
            )
            .unwrap();
        storage
            .write_upload("demo.plugin", &stale.id, 0, b"two")
            .unwrap();
        assert!(matches!(
            storage.finish_upload("demo.plugin", None, None, &stale.id),
            Err(BlobError::RevisionConflict)
        ));
        let matching = storage
            .create_upload(
                "demo.plugin",
                BlobUploadRequest {
                    expected: Some(Some(revision.as_str())),
                    ..upload("exists")
                },
            )
            .unwrap();
        storage
            .write_upload("demo.plugin", &matching.id, 0, b"two")
            .unwrap();
        assert_eq!(
            storage
                .finish_upload("demo.plugin", None, None, &matching.id)
                .unwrap()
                .size_bytes,
            3
        );
        assert!(matches!(
            storage.create_upload(
                "demo.plugin",
                BlobUploadRequest {
                    size_hint: Some(MAX_WRITE_BYTES * 64),
                    ..upload("huge")
                },
            ),
            Err(BlobError::Full)
        ));
    }

    #[test]
    fn sweep_drops_expired_uploads_and_reclaims_orphan_chunks_after_grace() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        storage
            .put("demo.plugin", None, None, write("gone", b"payload"))
            .unwrap();
        let created = storage
            .create_upload("demo.plugin", upload("pending"))
            .unwrap();
        storage
            .write_upload("demo.plugin", &created.id, 0, b"partial")
            .unwrap();
        let connection = root.connection();
        connection
            .execute(
                "UPDATE blob_upload SET created_at = 1 WHERE id = ?1",
                [&created.id],
            )
            .unwrap();
        storage.delete("demo.plugin", "gone", None).unwrap();
        let chunks = storage.plugin_chunks("demo.plugin").unwrap();
        assert_eq!(fs::read_dir(&chunks).unwrap().count(), 1);

        storage.sweep_at(now_ms()).unwrap();
        assert!(matches!(
            storage.write_upload("demo.plugin", &created.id, 7, b"x"),
            Err(BlobError::NotFound)
        ));
        assert_eq!(fs::read_dir(&chunks).unwrap().count(), 1);

        storage.sweep_at(now_ms() + GC_GRACE_MS + 1).unwrap();
        assert_eq!(fs::read_dir(&chunks).unwrap().count(), 0);
        assert_eq!(storage.usage("demo.plugin").unwrap().physical_bytes, 0);
    }

    #[test]
    fn sweep_reclaims_chunks_left_by_a_crashed_writer() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let chunks = storage.plugin_chunks("demo.plugin").unwrap();
        fs::create_dir_all(&chunks).unwrap();
        let hash = "a".repeat(64);
        fs::write(chunks.join(&hash), b"partial").unwrap();
        let connection = root.connection();
        connection
            .execute(
                "INSERT INTO blob_chunk (plugin_id, hash, length, refs, created_at)
                 VALUES ('demo.plugin', ?1, 7, 0, ?2)",
                params![hash, now_ms()],
            )
            .unwrap();
        storage.sweep_at(now_ms()).unwrap();
        assert!(chunks.join(&hash).exists());
        storage.sweep_at(now_ms() + GC_GRACE_MS + 1).unwrap();
        assert!(!chunks.join(&hash).exists());
        let remaining: u64 = connection
            .query_row("SELECT count(*) FROM blob_chunk", [], |row| row.get(0))
            .unwrap();
        assert_eq!(remaining, 0);
    }
}
