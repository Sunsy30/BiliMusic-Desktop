//! Put, read, list, delete and usage over the chunk tree and metadata database.
//!
//! One object is one row in `blob_object` plus an ordered `[{hash, length}]`
//! manifest. Chunks are written install-if-absent and referenced by the rows in
//! `blob_chunk`; an overwrite swaps the manifest in the same transaction that
//! updates every refcount, so a reader never observes half of a new object.
//! Physical deletion of a chunk happens as soon as its refcount reaches zero;
//! the grace-period GC of `blob_gc` belongs to the upload/lease step.

use super::params::{
    DEFAULT_NAMESPACE, LIST_DEFAULT, LIST_MAX, MAX_KEY_BYTES, MAX_OBJECTS, MAX_WRITE_BYTES,
};
use super::{BlobError, BlobStorage};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

/// Chunk size the host picks for a new object. The last chunk may be shorter.
const CHUNK_BYTES: usize = 1024 * 1024;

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
        if let Some(content_type) = write.content_type
            && (content_type.is_empty() || content_type.len() > 255 || content_type.contains('\0'))
        {
            return Err(BlobError::Invalid);
        }
        let chunks = chunk_manifest(write.bytes);
        let chunks_root = self.plugin_chunks(plugin_id)?;
        fs::create_dir_all(&chunks_root).map_err(BlobError::Io)?;
        let mut connection = self.open()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(BlobError::Database)?;

        let current: Option<(u64, String)> = transaction
            .query_row(
                "SELECT size_bytes, revision FROM blob_object
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, write.key],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(BlobError::Database)?;
        match (write.expected, &current) {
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
        let next_used = used - previous + write.bytes.len() as u64;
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
                params![plugin_id, DEFAULT_NAMESPACE, write.key],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(BlobError::Database)?
            .map(|json| parse_manifest(&json))
            .transpose()?
            .unwrap_or_default();

        for chunk in &chunks {
            transaction
                .execute(
                    "INSERT INTO blob_chunk (plugin_id, hash, length, refs, created_at)
                     VALUES (?1, ?2, ?3, 0, ?4)
                     ON CONFLICT (plugin_id, hash) DO NOTHING",
                    params![plugin_id, chunk.hash, chunk.length, now_ms()],
                )
                .map_err(BlobError::Database)?;
        }
        write_chunks(&chunks_root, write.bytes, &chunks)?;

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
                    write.key,
                    serde_json::to_string(&chunks).map_err(|_| BlobError::Invalid)?,
                    write.bytes.len() as u64,
                    write.content_type,
                    revision,
                    publisher,
                    key_id,
                    i64::from(write.cache),
                    now,
                ],
            )
            .map_err(BlobError::Database)?;

        transaction
            .execute(
                "DELETE FROM blob_object_chunk
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, write.key],
            )
            .map_err(BlobError::Database)?;
        for (position, chunk) in chunks.iter().enumerate() {
            transaction
                .execute(
                    "INSERT INTO blob_object_chunk
                       (plugin_id, namespace, key, position, hash)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        plugin_id,
                        DEFAULT_NAMESPACE,
                        write.key,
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
            &chunks,
            &chunks_root,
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
            key: write.key.to_owned(),
            size_bytes: write.bytes.len() as u64,
            content_type: write.content_type.map(str::to_owned),
            revision,
            updated_at: now,
        })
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
        let root = self.plugin_chunks(plugin_id)?;
        adjust_refs(&transaction, plugin_id, &manifest, &[], &root)?;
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
        let path = root.join(&chunk.hash);
        let start = offset;
        let end = offset + chunk.length as usize;
        offset = end;
        if fs::metadata(&path).is_ok_and(|metadata| metadata.len() == chunk.length) {
            continue;
        }
        let temporary = root.join(format!(".tmp-{}", uuid::Uuid::new_v4()));
        fs::write(&temporary, &bytes[start..end]).map_err(BlobError::Io)?;
        match fs::rename(&temporary, &path) {
            Ok(()) => {}
            Err(_) if path.exists() => {
                let _ = fs::remove_file(&temporary);
            }
            Err(error) => {
                let _ = fs::remove_file(&temporary);
                return Err(BlobError::Io(error));
            }
        }
    }
    Ok(())
}

/// Applies the refcount delta between the old and new manifest of one object
/// and removes every chunk that no object references any more.
fn adjust_refs(
    transaction: &rusqlite::Transaction<'_>,
    plugin_id: &str,
    previous: &[ManifestChunk],
    next: &[ManifestChunk],
    chunks_root: &Path,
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
                    "DELETE FROM blob_chunk WHERE plugin_id = ?1 AND hash = ?2",
                    params![plugin_id, hash],
                )
                .map_err(BlobError::Database)?;
            let _ = fs::remove_file(chunks_root.join(hash));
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
        assert_eq!(usage.physical_bytes, 0);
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
}
