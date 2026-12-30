use super::model::*;
use crate::infrastructure::repositories::lyrics::LyricBiasSource;
use crate::infrastructure::repositories::track_cleanup::{
    self, LOCAL_TRACK_REFERENCE, SAVED_TRACK_REFERENCE,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

pub fn init(c: &Connection) -> Result<(), String> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS sync_settings(id INTEGER PRIMARY KEY CHECK(id=1),json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS sync_base(provider TEXT PRIMARY KEY,json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS sync_info(key TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sync_scheduler(target TEXT PRIMARY KEY,json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sync_traffic(target TEXT NOT NULL,day TEXT NOT NULL,domain TEXT NOT NULL,requests INTEGER NOT NULL DEFAULT 0,uploaded INTEGER NOT NULL DEFAULT 0,downloaded INTEGER NOT NULL DEFAULT 0,cache_hits INTEGER NOT NULL DEFAULT 0,failed INTEGER NOT NULL DEFAULT 0,elapsed_ms INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(target,day,domain));
        CREATE TABLE IF NOT EXISTS sync_target_base(target TEXT PRIMARY KEY,json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sync_legacy_binding(provider TEXT PRIMARY KEY,target TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sync_lyric_archive(track_id TEXT PRIMARY KEY,provider TEXT NOT NULL,provider_lyric_id TEXT,raw_text TEXT NOT NULL,parsed_json TEXT NOT NULL,bias_ms INTEGER NOT NULL,selected_manually INTEGER NOT NULL,updated_at TEXT NOT NULL);").map_err(|e|e.to_string())?;
    crate::infrastructure::repositories::list_preferences::init(c).map_err(|e| e.to_string())
}

pub fn target_key(
    provider: &str,
    uid: &str,
    endpoint: &str,
    principal: &str,
) -> Result<String, String> {
    let url = url::Url::parse(endpoint).map_err(|_| "同步地址无效")?;
    let identity = serde_json::to_string(&(
        provider,
        uid,
        url.as_str().trim_end_matches('/'),
        principal.trim(),
    ))
    .unwrap();
    // This is a stable namespace, not an authentication token. Password is excluded.
    Ok(format!("target-v1-{:x}", md5::compute(identity)))
}

/// Claim the original BiliMusic Cloud baseline once, before replacing its credentials.
#[cfg(test)]
pub(super) fn bind_cloud_baseline(c: &Connection, target: &str) -> Result<(), String> {
    init(c)?;
    let tx = c.unchecked_transaction().map_err(|e| e.to_string())?;
    c.execute(
        "INSERT OR IGNORE INTO sync_legacy_binding(provider,target) VALUES('cloud',?1)",
        [target],
    )
    .map_err(|e| e.to_string())?;
    c.execute("INSERT OR IGNORE INTO sync_target_base(target,json) SELECT ?1,b.json FROM sync_base b JOIN sync_legacy_binding l ON l.provider=b.provider WHERE b.provider='cloud' AND l.target=?1",[target]).map_err(|e|e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

fn retained_track_reference() -> String {
    format!(
        "EXISTS(SELECT 1 FROM tracks t JOIN source_items s ON s.id=t.source_item_id
            WHERE t.id=?1 AND s.provider='bilibili' AND s.cid>0
              AND t.id='bilibili:'||s.bvid||':'||s.cid
              AND NOT EXISTS(SELECT 1 FROM local_audio WHERE track_id=t.id)
              AND {SAVED_TRACK_REFERENCE})"
    )
}

pub(super) fn has_retained_track_reference(c: &Connection, id: &str) -> Result<bool, String> {
    c.prepare_cached(&format!("SELECT {}", retained_track_reference()))
        .and_then(|mut query| query.query_row([id], |row| row.get(0)))
        .map_err(|error| error.to_string())
}

/// Capture checkpoints for explicitly removed history supplied by the WebDAV
/// engine. A retained track uses its existing resume field without a history row.
pub(super) fn retained_track_checkpoints(
    c: &Connection,
    ids: &[String],
) -> Result<Vec<(String, String)>, String> {
    let mut query = c
        .prepare_cached(&format!(
            "SELECT seconds,observed_at FROM playback_positions WHERE track_id=?1
                AND NOT EXISTS(SELECT 1 FROM play_history WHERE track_id=?1)
                AND {}",
            retained_track_reference()
        ))
        .map_err(|error| error.to_string())?;
    let mut checkpoints = Vec::new();
    for id in ids {
        let stored: Option<(f64, i64)> = query
            .query_row([id], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()
            .map_err(|error| error.to_string())?;
        if let Some((seconds, observed)) = stored
            && (0.0..=604800.0).contains(&seconds)
            && (1..=9_007_199_254_740_991).contains(&observed)
        {
            checkpoints.push((
                id.clone(),
                format!("{observed}:{}", (seconds * 1000.0).round() as i64),
            ));
        }
    }
    Ok(checkpoints)
}

/// Apply position data to retained library entries without re-creating history.
/// Called after the same transaction projects changes to the library references.
pub(super) fn apply_retained_track_checkpoints(
    c: &Connection,
    checkpoints: &[(String, String)],
) -> Result<(), String> {
    let mut save = c
        .prepare_cached(&format!(
            "INSERT INTO playback_positions(track_id,seconds,observed_at)
                SELECT ?1,?2,?3 WHERE {}
                ON CONFLICT(track_id) DO UPDATE SET seconds=excluded.seconds,observed_at=excluded.observed_at
                WHERE excluded.observed_at >= playback_positions.observed_at",
            retained_track_reference()
        ))
        .map_err(|error| error.to_string())?;
    for (id, checkpoint) in checkpoints {
        if let Some((observed, ms)) = parse_track_position(checkpoint) {
            save.execute(params![id, ms as f64 / 1000.0, observed])
                .map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

/// Clear only positions superseded by explicit deletion. A fresh play can be
/// projected in the same exchange as the deletion, so ignore history presence.
pub(super) fn clear_track_checkpoints_before(
    c: &Connection,
    cutoffs: &[(String, String)],
) -> Result<(), String> {
    let mut clear = c
        .prepare_cached(&format!(
            "DELETE FROM playback_positions WHERE track_id=?1
                AND observed_at<=CAST(ROUND(unixepoch(?2,'subsec')*1000) AS INTEGER)
                AND NOT EXISTS(SELECT 1 FROM tracks t WHERE t.id=?1
                    AND ({SAVED_TRACK_REFERENCE} OR {LOCAL_TRACK_REFERENCE}))"
        ))
        .map_err(|error| error.to_string())?;
    for (id, cutoff) in cutoffs {
        clear
            .execute(params![id, cutoff])
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn record_fields<const N: usize>(
    entries: [(&str, Value); N],
) -> std::collections::BTreeMap<String, Value> {
    let mut fields = std::collections::BTreeMap::new();
    for (key, value) in entries {
        fields.insert(key.to_owned(), value);
    }
    fields
}

pub fn export(c: &Connection, uid: &str, history: bool) -> Result<Snapshot, String> {
    export_with_bytes(c, uid, history).map(|(snapshot, _)| snapshot)
}

/// Pure read-only bulk snapshot export (safe on `PRAGMA query_only = ON` WAL pooled readers).
/// Eliminates `2N+1` per-track SQL queries via single-pass `json_each` bulk joins and returns
/// the validated compact JSON byte count without double full-snapshot serialization.
pub(super) fn export_with_bytes(
    c: &Connection,
    uid: &str,
    history: bool,
) -> Result<(Snapshot, usize), String> {
    // Downloads, playback bytes and offline subtitle tracks are device-local.
    let mut s = Snapshot::empty(uid);
    let mut add = |key: String, kind: &str, fields: std::collections::BTreeMap<String, Value>| {
        s.records.insert(
            key,
            Record {
                kind: kind.into(),
                fields,
            },
        );
    };
    let result = (|| -> rusqlite::Result<()> {
        let mut q = c.prepare("SELECT id,name,scope FROM collection_folders LIMIT 101")?;
        for row in q.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })? {
            let (id, name, scope) = row?;
            let key = format!("collectionFolder:{id}");
            let mut fields = record_fields([("id", Value::from(id)), ("name", Value::from(name))]);
            if scope == "creators" {
                fields.insert("scope".into(), Value::from(scope));
            }
            add(key, "collectionFolder", fields);
        }
        // Bilibili owns the videos. Sync only which folders this account linked.
        let mut q = c.prepare("SELECT folder_id,name FROM linked_bili_folders WHERE CAST(owner_uid AS TEXT)=?1 ORDER BY folder_id LIMIT 501")?;
        for row in q.query_map([uid], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))? {
            let (id, name) = row?;
            add(
                format!("linkedFolder:{id}"),
                "linkedFolder",
                record_fields([("folderId", Value::from(id)), ("name", Value::from(name))]),
            );
        }
        let mut q = c.prepare("SELECT bvid,folder_id FROM collections LIMIT 2001")?;
        for row in q.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
            let (bvid, folder) = row?;
            add(
                format!("collection:{bvid}"),
                "collection",
                record_fields([
                    ("bvid", Value::from(bvid)),
                    ("folderId", Value::from(folder)),
                ]),
            );
        }
        if history {
            let mut q = c.prepare(
                "SELECT p.reference,p.bvid,p.cid,p.position_ms,p.observed_at
                 FROM collection_progress p
                 LEFT JOIN collections own ON own.bvid=p.reference
                 LEFT JOIN collections creator ON creator.bvid=p.creator_ref
                 WHERE own.bvid IS NOT NULL OR creator.bvid IS NOT NULL
                 ORDER BY own.bvid IS NOT NULL DESC,p.observed_at DESC,p.reference
                 LIMIT ?1",
            )?;
            for row in q.query_map([COLLECTION_PROGRESS_LIMIT], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, i64>(4)?,
                ))
            })? {
                let (reference, bvid, cid, position, time) = row?;
                add(
                    format!("collectionProgress:{reference}"),
                    "collectionProgress",
                    record_fields([
                        ("reference", Value::from(reference)),
                        (
                            "checkpoint",
                            Value::from(format!("{time}:{bvid}:{cid}:{position}")),
                        ),
                    ]),
                );
            }
        }
        let mut q =
            c.prepare("SELECT id,name,description,cover_url FROM playlists ORDER BY id LIMIT 501")?;
        for row in q.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        })? {
            let (id, name, description, cover) = row?;
            add(
                format!("playlist:{id}"),
                "playlist",
                record_fields([
                    ("id", Value::from(id)),
                    ("name", Value::from(name)),
                    ("description", Value::from(description)),
                    (
                        "coverUrl",
                        cover
                            .filter(|s| safe_cover(s))
                            .map_or(Value::Null, Value::from),
                    ),
                ]),
            );
        }
        let mut q = c.prepare("SELECT playlist_id,track_id,position FROM playlist_items WHERE track_id NOT IN (SELECT track_id FROM local_audio) LIMIT 10001")?;
        for row in q.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })? {
            let (p, t, pos) = row?;
            add(
                format!("item:{p}|{t}"),
                "item",
                record_fields([
                    ("playlistId", Value::from(p)),
                    ("trackId", Value::from(t)),
                    ("position", Value::from(pos)),
                ]),
            );
        }
        let mut q = c.prepare("SELECT track_id FROM favorites WHERE track_id NOT IN (SELECT track_id FROM local_audio) LIMIT 5001")?;
        for row in q.query_map([], |r| r.get::<_, String>(0))? {
            let t = row?;
            add(
                format!("favorite:{t}"),
                "favorite",
                record_fields([("trackId", Value::from(t))]),
            );
        }
        if history {
            let mut q = c.prepare(
                "SELECT h.track_id,h.played_at,p.seconds,p.observed_at FROM (
                  SELECT track_id,MAX(played_at) played_at FROM play_history
                  WHERE track_id NOT IN (SELECT track_id FROM local_audio)
                  GROUP BY track_id ORDER BY played_at DESC,MAX(id) DESC LIMIT 200
                ) h LEFT JOIN playback_positions p ON p.track_id=h.track_id",
            )?;
            for row in q.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<f64>>(2)?,
                    r.get::<_, Option<i64>>(3)?,
                ))
            })? {
                let (t, time, seconds, observed) = row?;
                let key = format!("history:{t}");
                let mut fields =
                    record_fields([("trackId", Value::from(t)), ("playedAt", Value::from(time))]);
                if let (Some(seconds), Some(observed)) = (seconds, observed)
                    && (0.0..=604800.0).contains(&seconds)
                {
                    fields.insert(
                        "resume".into(),
                        Value::from(format!("{observed}:{}", (seconds * 1000.0).round() as i64)),
                    );
                }
                add(key, "history", fields);
            }
        }
        Ok(())
    })();
    result.map_err(|e| e.to_string())?;

    let refs: std::collections::BTreeSet<&str> = s
        .records
        .values()
        .filter_map(|r| r.fields.get("trackId").and_then(Value::as_str))
        .collect();
    if !refs.is_empty() {
        let refs_json = serde_json::to_string(&refs).map_err(|e| e.to_string())?;
        let bulk_result = (|| -> rusqlite::Result<()> {
            let mut track_stmt = c.prepare(
                "SELECT t.id,s.bvid,s.cid,m.title,m.artist,m.album,m.cover_url
                 FROM json_each(?1) ref
                 JOIN tracks t ON t.id=ref.value
                 JOIN source_items s ON s.id=t.source_item_id
                 LEFT JOIN metadata_overrides m ON m.track_id=t.id",
            )?;
            let mut track_rows = track_stmt.query([&refs_json])?;
            while let Some(r) = track_rows.next()? {
                let id: String = r.get(0)?;
                let bvid: String = r.get(1)?;
                let cid: i64 = r.get(2)?;
                let override_title: Option<String> = r.get(3)?;
                let override_artist: Option<String> = r.get(4)?;
                let override_album: Option<String> = r.get(5)?;
                let override_cover: Option<String> =
                    r.get::<_, Option<String>>(6)?.filter(|v| safe_cover(v));
                let key = format!("track:{id}");
                s.records.insert(
                    key,
                    Record {
                        kind: "track".into(),
                        fields: record_fields([
                            ("id", Value::from(id)),
                            ("bvid", Value::from(bvid)),
                            ("cid", Value::from(cid)),
                            (
                                "overrideTitle",
                                override_title.map_or(Value::Null, Value::from),
                            ),
                            (
                                "overrideArtist",
                                override_artist.map_or(Value::Null, Value::from),
                            ),
                            (
                                "overrideAlbum",
                                override_album.map_or(Value::Null, Value::from),
                            ),
                            (
                                "overrideCover",
                                override_cover.map_or(Value::Null, Value::from),
                            ),
                        ]),
                    },
                );
            }

            let mut lyric_stmt = c.prepare(
                "SELECT l.track_id,l.provider,l.provider_lyric_id,l.bias_ms,l.selected_manually,l.bias_source
                 FROM json_each(?1) ref
                 JOIN lyrics l ON l.track_id=ref.value
                 WHERE l.provider<>'bilibili'",
            )?;
            let mut lyric_rows = lyric_stmt.query([&refs_json])?;
            while let Some(r) = lyric_rows.next()? {
                let id: String = r.get(0)?;
                let provider: String = r.get(1)?;
                let provider_lyric_id: Option<String> = r.get(2)?;
                let bias_ms: i64 = r.get(3)?;
                let manual: bool = r.get(4)?;
                let bias_source: LyricBiasSource = r.get(5)?;
                let key = format!("lyric:{id}");
                let mut fields = record_fields([
                    ("id", Value::from(id)),
                    ("provider", Value::from(provider)),
                    (
                        "providerLyricId",
                        provider_lyric_id.map_or(Value::Null, Value::from),
                    ),
                    ("biasMs", Value::from(bias_ms)),
                    ("manual", Value::from(manual)),
                ]);
                // Existing snapshots already represent these two cases through biasMs.
                if bias_source != LyricBiasSource::from_legacy(bias_ms) {
                    fields.insert("biasSource".into(), json!(bias_source));
                }
                s.records.insert(
                    key,
                    Record {
                        kind: "lyric".into(),
                        fields,
                    },
                );
            }
            Ok(())
        })();
        bulk_result.map_err(|e| e.to_string())?;
    }

    crate::infrastructure::repositories::list_preferences::export(c, &mut s)?;
    s.compact(history);
    let restored = s.restore_missing_tracks();
    if !restored.is_empty() {
        let restored_ids: Vec<&str> = restored
            .iter()
            .filter_map(|key| s.records.get(key).map(|r| text(r, "id")))
            .collect();
        let restored_json = serde_json::to_string(&restored_ids).map_err(|e| e.to_string())?;
        let mut stmt = c
            .prepare(
                "SELECT m.track_id,m.title,m.artist,m.album,m.cover_url
                 FROM json_each(?1) ref
                 JOIN metadata_overrides m ON m.track_id=ref.value",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([&restored_json]).map_err(|e| e.to_string())?;
        while let Some(r) = rows.next().map_err(|e| e.to_string())? {
            let id: String = r.get(0).map_err(|e| e.to_string())?;
            let overrides = [
                r.get::<_, Option<String>>(1).map_err(|e| e.to_string())?,
                r.get::<_, Option<String>>(2).map_err(|e| e.to_string())?,
                r.get::<_, Option<String>>(3).map_err(|e| e.to_string())?,
                r.get::<_, Option<String>>(4)
                    .map_err(|e| e.to_string())?
                    .filter(|v| safe_cover(v)),
            ];
            if let Some(record) = s.records.get_mut(&format!("track:{id}")) {
                for (field, value) in [
                    "overrideTitle",
                    "overrideArtist",
                    "overrideAlbum",
                    "overrideCover",
                ]
                .into_iter()
                .zip(overrides)
                {
                    record
                        .fields
                        .insert(field.into(), value.map_or(Value::Null, Value::from));
                }
            }
        }
    }
    let bytes = s
        .validate_with_size(uid)
        .map_err(|e| format!("本机同步资料校验失败：{e}"))?;
    Ok((s, bytes))
}
fn optional<'a>(r: &'a Record, k: &str) -> Option<&'a str> {
    r.fields.get(k).and_then(Value::as_str)
}
pub fn apply(c: &Connection, s: &Snapshot, history: bool) -> Result<(), String> {
    apply_with_inferred_tracks(c, s, history, &Default::default())
}

pub fn apply_with_inferred_tracks(
    c: &Connection,
    s: &Snapshot,
    history: bool,
    inferred: &std::collections::BTreeSet<String>,
) -> Result<(), String> {
    init(c)?;
    crate::infrastructure::repositories::imported_entries::init(c).map_err(|e| e.to_string())?;
    crate::infrastructure::repositories::collections::init_folders(c).map_err(|e| e.to_string())?;
    s.validate(&s.uid)?;
    c.execute_batch("SAVEPOINT sync_apply")
        .map_err(|e| e.to_string())?;
    let tx = c;
    let result = (|| -> rusqlite::Result<()> {
        let mut candidates = Vec::new();
        // Remove only sync-owned selections. Preserve local audio and B站 subtitles;
        // archive the former text before deleting so local content is recoverable.
        let keep: std::collections::BTreeSet<_> = s
            .records
            .values()
            .filter(|r| r.kind == "lyric")
            .map(|r| text(r, "id"))
            .collect();
        let mut q = tx.prepare("SELECT track_id FROM lyrics WHERE provider IN ('lrclib','netease','qq','local') AND track_id NOT IN (SELECT track_id FROM local_audio)")?;
        let ids = q
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for id in ids {
            let key = format!("track:{id}");
            if !keep.contains(id.as_str())
                && s.records.contains_key(&key)
                && !inferred.contains(&key)
            {
                tx.execute("INSERT OR REPLACE INTO sync_lyric_archive(track_id,provider,provider_lyric_id,raw_text,parsed_json,bias_ms,selected_manually,updated_at,bias_source) SELECT track_id,provider,provider_lyric_id,raw_text,parsed_json,bias_ms,selected_manually,updated_at,bias_source FROM lyrics WHERE track_id=?1",[&id])?;
                tx.execute("DELETE FROM lyrics WHERE track_id=?1", [&id])?;
            }
        }
        // Removing a link never issues a delete to Bilibili. Keep cached videos
        // and local ordering for surviving links; new devices hydrate from Bilibili.
        let owner = s
            .uid
            .parse::<i64>()
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        let linked = s.linked_folders();
        let mut query =
            tx.prepare("SELECT folder_id FROM linked_bili_folders WHERE owner_uid=?1")?;
        let existing = query
            .query_map([owner], |r| r.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for id in existing {
            if !linked.records.contains_key(&format!("linkedFolder:{id}")) {
                candidates.extend(track_cleanup::linked_folder_candidates(tx, id)?);
                tx.execute(
                    "DELETE FROM linked_bili_folders WHERE folder_id=?1 AND owner_uid=?2",
                    params![id, owner],
                )?;
            }
        }
        for r in linked.records.values() {
            let id = number(r, "folderId");
            let other_owner: Option<i64> = tx
                .query_row(
                    "SELECT owner_uid FROM linked_bili_folders WHERE folder_id=?1",
                    [id],
                    |r| r.get(0),
                )
                .optional()?;
            if other_owner.is_some_and(|value| value != owner) {
                return Err(rusqlite::Error::InvalidQuery);
            }
            tx.execute("INSERT INTO linked_bili_folders(folder_id,owner_uid,name,videos_json,refreshed_at) VALUES(?1,?2,?3,'[]',0) ON CONFLICT(folder_id) DO UPDATE SET name=excluded.name",params![id,owner,text(r,"name")])?;
            tx.execute("INSERT OR IGNORE INTO linked_bili_folder_order(folder_id,added_at) VALUES(?1,(julianday('now')-2440587.5)*86400)",[id])?;
        }
        // Updating surviving rows keeps their local creation order stable.
        for (table, kind) in [
            ("collection_folders", "collectionFolder"),
            ("playlists", "playlist"),
        ] {
            let keep: std::collections::BTreeSet<_> = s
                .records
                .values()
                .filter(|r| r.kind == kind)
                .map(|r| text(r, "id"))
                .collect();
            let mut query = tx.prepare(&format!("SELECT id FROM {table}"))?;
            let existing = query
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for id in existing {
                if !keep.contains(id.as_str()) {
                    if kind == "playlist" {
                        candidates.extend(track_cleanup::playlist_candidates(tx, &id)?);
                    }
                    tx.execute(&format!("DELETE FROM {table} WHERE id=?1"), [&id])?;
                }
            }
        }
        for r in s.records.values().filter(|r| r.kind == "collectionFolder") {
            tx.execute(
                "INSERT INTO collection_folders(id,name,scope) VALUES(?1,?2,?3) ON CONFLICT(id) DO UPDATE SET name=excluded.name,scope=CASE WHEN ?4 THEN excluded.scope ELSE collection_folders.scope END",
                params![text(r, "id"), text(r, "name"),if text(r,"scope")=="creators" {"creators"}else{"collections"},r.fields.contains_key("scope")],
            )?;
        }
        let keep: std::collections::BTreeSet<_> = s
            .records
            .values()
            .filter(|r| r.kind == "collection")
            .map(|r| text(r, "bvid").to_owned())
            .collect();
        let mut q = tx.prepare("SELECT bvid FROM collections")?;
        let existing = q
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for id in existing {
            if !keep.contains(&id) {
                candidates.extend(track_cleanup::collection_candidates(tx, &id)?);
                tx.execute("DELETE FROM collections WHERE bvid=?1", [id])?;
            }
        }
        for r in s.records.values().filter(|r| r.kind == "collection") {
            tx.execute("INSERT INTO collections(bvid,folder_id) VALUES(?1,?2) ON CONFLICT(bvid) DO UPDATE SET folder_id=excluded.folder_id",params![text(r,"bvid"),text(r,"folderId")])?;
        }
        crate::infrastructure::repositories::collections::separate_legacy_folders(tx)?;
        tx.execute(
            "DELETE FROM creator_notes WHERE bvid NOT IN (SELECT bvid FROM collections)",
            [],
        )?;
        crate::infrastructure::repositories::collections::prune_progress(tx)?;
        if history {
            for r in s
                .records
                .values()
                .filter(|r| r.kind == "collectionProgress")
            {
                if let Some((time, bvid, cid, position)) = parse_checkpoint(text(r, "checkpoint")) {
                    let (_, previous) = crate::infrastructure::repositories::collections::save_progress_in_transaction(
                        tx,
                        text(r, "reference"),
                        &format!("bilibili:{bvid}:{cid}"),
                        position as f64 / 1000.0,
                        time,
                    )?;
                    candidates.extend(previous);
                }
            }
        }
        for (key, r) in s.records.iter().filter(|(_, r)| r.kind == "track") {
            let id = text(r, "id");
            tx.execute("INSERT INTO source_items(id,provider,bvid,aid,cid,page,source_title,uploader_id,uploader_name) VALUES(?1,'bilibili',?2,?3,?4,?5,?6,?7,?8) ON CONFLICT(id) DO NOTHING",params![id,text(r,"bvid"),r.fields.get("aid").and_then(Value::as_i64),number(r,"cid"),1,"",r.fields.get("uploaderId").and_then(Value::as_i64),optional(r,"uploaderName")])?;
            tx.execute("INSERT INTO tracks(id,source_item_id,title,artist,album,cover_url,duration_seconds) VALUES(?1,?1,?2,?3,?4,?5,?6)
                ON CONFLICT(id) DO UPDATE SET source_item_id=excluded.source_item_id,
                duration_seconds=CASE WHEN tracks.duration_seconds<=0 AND excluded.duration_seconds>0 THEN excluded.duration_seconds ELSE tracks.duration_seconds END
                WHERE tracks.source_item_id=excluded.source_item_id OR NOT EXISTS(SELECT 1 FROM source_items WHERE id=tracks.source_item_id)",params![id,"B站歌曲（待加载）",optional(r,"artist"),optional(r,"album"),optional(r,"coverUrl"),number(r,"duration")])?;
            if inferred.contains(key) {
                continue;
            }
            if [
                "overrideTitle",
                "overrideArtist",
                "overrideAlbum",
                "overrideCover",
            ]
            .iter()
            .any(|k| optional(r, k).is_some())
            {
                // Sync carries values only. Keep local provenance when the incoming
                // override is identical; changed values have unknown provenance.
                tx.execute(
                    "INSERT INTO metadata_overrides(track_id,title,artist,album,cover_url,source)
                     VALUES(?1,?2,?3,?4,?5,'legacy')
                     ON CONFLICT(track_id) DO UPDATE SET title=excluded.title,artist=excluded.artist,
                       album=excluded.album,cover_url=excluded.cover_url,source=excluded.source,updated_at=CURRENT_TIMESTAMP
                     WHERE title IS NOT excluded.title OR artist IS NOT excluded.artist
                       OR album IS NOT excluded.album OR cover_url IS NOT excluded.cover_url",
                    params![id, optional(r,"overrideTitle"), optional(r,"overrideArtist"), optional(r,"overrideAlbum"), optional(r,"overrideCover")],
                )?;
            } else {
                tx.execute("DELETE FROM metadata_overrides WHERE track_id=?1", [id])?;
            }
        }
        for r in s.records.values().filter(|r| r.kind == "playlist") {
            tx.execute(
                "INSERT INTO playlists(id,name,description,cover_url,created_at) VALUES(?1,?2,?3,?4,strftime('%Y-%m-%d %H:%M:%f','now'))
                 ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=excluded.description,cover_url=excluded.cover_url",
                params![text(r,"id"), text(r,"name"), text(r,"description"), optional(r,"coverUrl")],
            )?;
        }
        tx.execute_batch(
            "CREATE TEMP TABLE sync_item_keys(playlist_id TEXT, track_id TEXT, PRIMARY KEY(playlist_id,track_id));
             CREATE TEMP TABLE sync_favorite_keys(track_id TEXT PRIMARY KEY);",
        )?;
        for r in s.records.values() {
            match r.kind.as_str() {
                "favorite" => {
                    let id = text(r, "trackId");
                    tx.execute("INSERT INTO sync_favorite_keys(track_id) VALUES(?1)", [id])?;
                    tx.execute(
                        "INSERT INTO favorites(track_id) VALUES(?1) ON CONFLICT(track_id) DO NOTHING",
                        [id],
                    )?;
                }
                "item" => {
                    let playlist = text(r, "playlistId");
                    let track = text(r, "trackId");
                    if crate::infrastructure::repositories::imported_entries::owned(
                        tx, playlist, track,
                    )? {
                        continue;
                    }
                    tx.execute(
                        "INSERT INTO sync_item_keys VALUES(?1,?2)",
                        params![playlist, track],
                    )?;
                    tx.execute(
                        "INSERT INTO playlist_items(playlist_id,track_id,position) VALUES(?1,?2,?3)
                        ON CONFLICT(playlist_id,track_id) DO UPDATE SET position=excluded.position",
                        params![playlist, track, number(r, "position")],
                    )?;
                }
                "lyric" => {
                    let bias_ms = number(r, "biasMs");
                    let bias_source = LyricBiasSource::parse(text(r, "biasSource"))
                        .unwrap_or_else(|| LyricBiasSource::from_legacy(bias_ms));
                    tx.execute(
                        "INSERT INTO lyrics(track_id,provider,provider_lyric_id,raw_text,parsed_json,bias_ms,selected_manually,bias_source)
                         VALUES(?1,?2,?3,'','[]',?4,?5,?6)
                         ON CONFLICT(track_id) DO UPDATE SET
                           raw_text=CASE WHEN lyrics.provider=excluded.provider AND lyrics.provider_lyric_id IS excluded.provider_lyric_id THEN lyrics.raw_text ELSE '' END,
                           parsed_json=CASE WHEN lyrics.provider=excluded.provider AND lyrics.provider_lyric_id IS excluded.provider_lyric_id THEN lyrics.parsed_json ELSE '[]' END,
                           provider=excluded.provider,provider_lyric_id=excluded.provider_lyric_id,
                           bias_ms=excluded.bias_ms,selected_manually=excluded.selected_manually,bias_source=excluded.bias_source",
                        params![text(r,"id"),text(r,"provider"),optional(r,"providerLyricId"),bias_ms,r.fields.get("manual").and_then(Value::as_bool).unwrap_or(false),bias_source.as_str()],
                    )?;
                }
                _ => {}
            }
        }
        candidates.extend(track_cleanup::track_ids(
            tx,
            "DELETE FROM playlist_items WHERE track_id NOT IN (SELECT track_id FROM local_audio)
               AND NOT EXISTS(SELECT 1 FROM sync_item_keys k WHERE k.playlist_id=playlist_items.playlist_id AND k.track_id=playlist_items.track_id)
               RETURNING track_id",
            [],
        )?);
        candidates.extend(track_cleanup::track_ids(
            tx,
            "DELETE FROM favorites WHERE track_id NOT IN (SELECT track_id FROM local_audio)
               AND NOT EXISTS(SELECT 1 FROM sync_favorite_keys k WHERE k.track_id=favorites.track_id)
               RETURNING track_id",
            [],
        )?);
        tx.execute_batch("DROP TABLE sync_item_keys; DROP TABLE sync_favorite_keys;")?;
        if history {
            tx.execute_batch("CREATE TEMP TABLE sync_history_keys(track_id TEXT PRIMARY KEY);")?;
            for r in s.records.values().filter(|r| r.kind == "history") {
                let track = text(r, "trackId");
                let time = text(r, "playedAt");
                tx.execute("INSERT INTO sync_history_keys VALUES(?1)", [track])?;
                tx.execute(
                    "INSERT INTO play_history(track_id,played_at) SELECT ?1,?2
                     WHERE NOT EXISTS(SELECT 1 FROM play_history WHERE track_id=?1 AND played_at>=?2)",
                    params![track, time],
                )?;
            }
            for r in s.records.values().filter(|r| r.kind == "history") {
                if let Some((observed, ms)) = parse_track_position(text(r, "resume")) {
                    tx.execute(
                        "INSERT INTO playback_positions(track_id,seconds,observed_at) VALUES(?1,?2,?3)
                         ON CONFLICT(track_id) DO UPDATE SET seconds=excluded.seconds,observed_at=excluded.observed_at
                         WHERE excluded.observed_at >= playback_positions.observed_at",
                        params![text(r,"trackId"),ms as f64 / 1000.0,observed],
                    )?;
                }
            }
            candidates.extend(track_cleanup::track_ids(
                tx,
                "DELETE FROM play_history WHERE track_id NOT IN (SELECT track_id FROM local_audio)
                    AND track_id NOT IN (SELECT track_id FROM sync_history_keys) RETURNING track_id",
                [],
            )?);
            tx.execute_batch("DROP TABLE sync_history_keys;")?;
        }
        crate::infrastructure::repositories::list_preferences::apply(tx, s)?;
        crate::infrastructure::repositories::imported_entries::project(tx)
            .map_err(rusqlite::Error::InvalidParameterName)?;
        candidates.extend(track_cleanup::trim_recent(tx)?);
        track_cleanup::collect_unreferenced(tx, &candidates)?;
        Ok(())
    })();
    match result {
        Ok(()) => c
            .execute_batch("RELEASE sync_apply")
            .map_err(|e| e.to_string()),
        Err(e) => {
            let _ = c.execute_batch("ROLLBACK TO sync_apply; RELEASE sync_apply");
            Err(e.to_string())
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::repositories::library::{LibraryRepository, PlaybackCheckpoint};

    #[test]
    fn sync_preserves_local_override_source_for_unchanged_values() {
        let c = linked_db();
        let id = "bilibili:BV1:1";
        c.execute_batch(
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES('bilibili:BV1:1','bilibili','BV1',1);
             INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV1:1','bilibili:BV1:1','Song');
             INSERT INTO favorites(track_id) VALUES('bilibili:BV1:1');",
        ).unwrap();
        for source in ["manual", "auto"] {
            c.execute(
                "INSERT OR REPLACE INTO metadata_overrides(track_id,title,source) VALUES(?1,'Edit',?2)",
                params![id, source],
            ).unwrap();
            let read = || {
                c.query_row(
                    "SELECT title,source FROM metadata_overrides WHERE track_id=?1",
                    [id],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )
                .unwrap()
            };
            let mut snapshot = export(&c, "42", false).unwrap();
            apply(&c, &snapshot, false).unwrap();
            assert_eq!(read(), ("Edit".into(), source.into()));
            snapshot
                .records
                .get_mut(&format!("track:{id}"))
                .unwrap()
                .fields
                .insert("overrideTitle".into(), json!("Remote edit"));
            apply(&c, &snapshot, false).unwrap();
            assert_eq!(read(), ("Remote edit".into(), "legacy".into()));
        }
    }

    #[test]
    fn retained_track_checkpoints_use_exact_refs_and_keep_history_hidden() {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        let ids = [
            "bilibili:BV123:1".to_owned(),
            "bilibili:BV123:2".to_owned(),
            "bilibili:BV123:3".to_owned(),
        ];
        for (index, id) in ids.iter().enumerate() {
            c.execute(
                "INSERT INTO source_items(id,provider,bvid,cid,uploader_id) VALUES(?1,'bilibili','BV123',?2,42)",
                params![id, index + 1],
            ).unwrap();
            c.execute(
                "INSERT INTO tracks(id,source_item_id,title) VALUES(?1,?1,'Example')",
                [id],
            )
            .unwrap();
        }
        c.execute_batch(
            "INSERT INTO collections(bvid) VALUES('up:42');
             INSERT INTO collection_progress(reference,bvid,cid,position_ms,observed_at)
               VALUES('season:42:7','BV123',1,3000,50);
             INSERT INTO downloads(id,track_id,target_path,status) VALUES('local','bilibili:BV123:3','local.m4a','completed');",
        ).unwrap();
        assert!(has_retained_track_reference(&c, &ids[0]).unwrap());
        assert!(!has_retained_track_reference(&c, &ids[1]).unwrap());
        assert!(!has_retained_track_reference(&c, &ids[2]).unwrap());
        for id in &ids {
            LibraryRepository::save_playback_position(&c, id, 42.0, 100).unwrap();
        }
        assert_eq!(
            retained_track_checkpoints(&c, &ids).unwrap(),
            [(ids[0].clone(), "100:42000".to_owned())]
        );
        apply_retained_track_checkpoints(
            &c,
            &ids.iter()
                .map(|id| (id.clone(), "150:57000".into()))
                .collect::<Vec<_>>(),
        )
        .unwrap();
        assert_eq!(
            LibraryRepository::playback_checkpoint(&c, &ids[0]).unwrap(),
            Some(PlaybackCheckpoint {
                seconds: 57.0,
                observed_at: 150
            })
        );
        assert_eq!(
            LibraryRepository::playback_checkpoint(&c, &ids[1]).unwrap(),
            None
        );
        assert_eq!(
            LibraryRepository::playback_position(&c, &ids[2]).unwrap(),
            42.0
        );
        assert!(LibraryRepository::recent(&c, 200).unwrap().is_empty());
    }

    #[test]
    fn explicit_deletion_cutoff_clears_old_position_even_when_a_replay_is_already_present() {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        let id = "bilibili:BV123:1".to_owned();
        c.execute_batch(
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES('bilibili:BV123:1','bilibili','BV123',1);
             INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV123:1','bilibili:BV123:1','Example');
             INSERT INTO play_history(track_id,played_at) VALUES('bilibili:BV123:1','1970-01-01 00:00:00.251');",
        ).unwrap();
        let cutoff = [(id.clone(), "1970-01-01 00:00:00.250".into())];
        LibraryRepository::save_playback_position(&c, &id, 80.0, 251).unwrap();
        clear_track_checkpoints_before(&c, &cutoff).unwrap();
        assert_eq!(LibraryRepository::playback_position(&c, &id).unwrap(), 80.0);
        c.execute("DELETE FROM playback_positions", []).unwrap();
        LibraryRepository::save_playback_position(&c, &id, 42.0, 250).unwrap();
        clear_track_checkpoints_before(&c, &cutoff).unwrap();
        assert_eq!(
            LibraryRepository::playback_checkpoint(&c, &id).unwrap(),
            None
        );
        assert_eq!(LibraryRepository::recent(&c, 200).unwrap().len(), 1);
    }

    #[test]
    fn target_baselines_do_not_follow_provider_reconnections() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        c.execute("INSERT INTO sync_base VALUES('cloud','old')", [])
            .unwrap();
        let a = target_key("cloud", "42", "https://bilimusic.cn/a/", "one").unwrap();
        let same = target_key("cloud", "42", "https://bilimusic.cn/a", "one").unwrap();
        let b = target_key("cloud", "42", "https://bilimusic.cn/b/", "one").unwrap();
        assert_eq!(a, same);
        assert_ne!(a, b);
        assert_ne!(
            a,
            target_key("cloud", "42", "https://bilimusic.cn/a/", "two").unwrap()
        );
        bind_cloud_baseline(&c, &a).unwrap();
        bind_cloud_baseline(&c, &b).unwrap();
        assert_eq!(
            c.query_row(
                "SELECT COUNT(*) FROM sync_target_base WHERE target=?1",
                [&b],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        assert_eq!(
            c.query_row(
                "SELECT json FROM sync_target_base WHERE target=?1",
                [&a],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "old"
        );
    }
    #[test]
    fn deleted_selection_stays_deleted_and_preserves_original_text_in_archive() {
        let c = linked_db();
        c.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES('bilibili:BV123:1','bilibili','BV123',1);
            INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV123:1','bilibili:BV123:1','Track');
            INSERT INTO favorites(track_id) VALUES('bilibili:BV123:1');
            INSERT INTO lyrics(track_id,provider,raw_text,parsed_json) VALUES('bilibili:BV123:1','local','original text','[]');").unwrap();
        let mut snapshot = export(&c, "42", false).unwrap();
        snapshot.records.remove("lyric:bilibili:BV123:1");
        for _ in 0..3 {
            apply(&c, &snapshot, false).unwrap();
            assert_eq!(export(&c, "42", false).unwrap(), snapshot);
        }
        assert_eq!(
            c.query_row("SELECT raw_text FROM sync_lyric_archive", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "original text"
        );
    }
    #[test]
    fn unshared_lyrics_and_bilibili_subtitles_are_not_deleted_by_sync() {
        let c = linked_db();
        for (cid, provider, favorite) in [(1, "local", false), (2, "bilibili", true)] {
            let id = format!("bilibili:BV123:{cid}");
            c.execute(
                "INSERT INTO source_items(id,provider,bvid,cid) VALUES(?1,'bilibili','BV123',?2)",
                params![id, cid],
            )
            .unwrap();
            c.execute(
                "INSERT INTO tracks(id,source_item_id,title) VALUES(?1,?1,'Track')",
                [&id],
            )
            .unwrap();
            c.execute("INSERT INTO lyrics(track_id,provider,raw_text,parsed_json) VALUES(?1,?2,'private text','[]')",params![id,provider]).unwrap();
            if favorite {
                c.execute("INSERT INTO favorites(track_id) VALUES(?1)", [&id])
                    .unwrap();
            } else {
                c.execute("INSERT INTO play_history(track_id) VALUES(?1)", [&id])
                    .unwrap();
            }
        }
        let snapshot = export(&c, "42", false).unwrap();
        apply(&c, &snapshot, false).unwrap();
        assert_eq!(
            c.query_row("SELECT COUNT(*) FROM lyrics", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            2
        );
    }
    fn linked_db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        c
    }
    fn insert_link(c: &Connection, id: i64, owner: i64, name: &str) {
        c.execute("INSERT INTO linked_bili_folders VALUES(?1,?2,?3,'[{\"bvid\":\"BVcached\",\"title\":\"private cached title\"}]',123)",params![id,owner,name]).unwrap();
        c.execute("INSERT INTO linked_bili_folder_order VALUES(?1,9)", [id])
            .unwrap();
    }
    #[test]
    fn export_never_includes_downloads_or_playback_cache_entries() {
        let c = linked_db();
        c.execute_batch(
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES('bilibili:BV1:1','bilibili','BV1',1);
             INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV1:1','bilibili:BV1:1','Song');
             INSERT INTO favorites(track_id) VALUES('bilibili:BV1:1');
             INSERT INTO downloads(id,track_id,target_path,status)
               VALUES('download-1','bilibili:BV1:1','/tmp/user-file.m4a','completed');
             INSERT INTO play_history(track_id,played_at)
               VALUES('bilibili:BV1:1','2026-01-01 00:00:00.000');
             INSERT INTO playback_positions(track_id,seconds,observed_at)
               VALUES('bilibili:BV1:1',12,100);",
        )
        .unwrap();
        let snapshot = export(&c, "42", true).unwrap();
        assert!(snapshot.records.contains_key("favorite:bilibili:BV1:1"));
        assert!(snapshot.records.contains_key("history:bilibili:BV1:1"));
        assert!(snapshot.records.keys().all(|key| {
            !key.starts_with("download:")
                && !key.starts_with("downloads:")
                && !key.starts_with("playbackCache:")
                && !key.starts_with("playback_cache:")
        }));
        assert!(snapshot.records.values().all(|record| {
            record.kind != "download"
                && record.kind != "downloads"
                && record.kind != "playbackCache"
                && record.kind != "playback_cache"
        }));
        let json = serde_json::to_string(&snapshot).unwrap();
        assert!(!json.contains("download-1"));
        assert!(!json.contains("/tmp/user-file.m4a"));
    }

    #[test]
    fn sync_excludes_offline_subtitles_even_for_synced_tracks_and_preserves_local_rows() {
        use crate::infrastructure::{
            providers::bilibili::{SubtitleChoice, SubtitleLine},
            repositories::offline_subtitle::OfflineSubtitleRepository,
        };
        let local = linked_db();
        local.execute_batch(
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES('source','bilibili','BV1test12345',42);
             INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV1test12345:42','source','歌曲');
             INSERT INTO favorites(track_id) VALUES('bilibili:BV1test12345:42');
             INSERT INTO downloads(id,track_id,status,target_path)
             VALUES('local','bilibili:BV1test12345:42','completed','offline-audio.m4a');",
        ).unwrap();
        let cues = vec![SubtitleLine {
            time_ms: 12,
            end_time_ms: 78,
            text: "device-only cue".into(),
        }];
        OfflineSubtitleRepository::save_lines(
            &local,
            "BV1test12345",
            42,
            &SubtitleChoice {
                language: "ai-zh".into(),
                language_key: "zh".into(),
                label: "device-only language".into(),
                ai: true,
            },
            &cues,
        )
        .unwrap();
        let snapshot = export(&local, "42", true).unwrap();
        assert!(
            snapshot
                .records
                .contains_key("track:bilibili:BV1test12345:42")
        );
        let json = serde_json::to_string(&snapshot).unwrap();
        assert!(!json.contains("device-only"));
        assert!(!json.contains("offline-audio.m4a"));
        let peer = linked_db();
        apply(&peer, &snapshot, true).unwrap();
        assert!(
            OfflineSubtitleRepository::choices(&peer, "BV1test12345", 42)
                .unwrap()
                .is_empty()
        );
        apply(&local, &Snapshot::empty("42"), true).unwrap();
        assert_eq!(
            OfflineSubtitleRepository::lines(&local, "BV1test12345", 42, "ai-zh").unwrap(),
            cues
        );
    }

    #[test]
    fn linked_folder_sync_transfers_identity_without_cached_bili_data_and_preserves_local_cache() {
        let source = linked_db();
        insert_link(&source, 12, 42, "我的 B站歌单");
        insert_link(&source, 99, 43, "另一个账号");
        let snapshot = export(&source, "42", false).unwrap();
        assert_eq!(snapshot.linked_folders().records.len(), 1);
        let json = serde_json::to_string(&snapshot).unwrap();
        assert!(!json.contains("BVcached"));
        assert!(!json.contains("private cached title"));
        assert!(!json.contains("另一个账号"));
        let destination = linked_db();
        apply(&destination, &snapshot, false).unwrap();
        let row=destination.query_row("SELECT owner_uid,name,videos_json,refreshed_at FROM linked_bili_folders WHERE folder_id=12",[],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,i64>(3)?))).unwrap();
        assert_eq!(row, (42, "我的 B站歌单".into(), "[]".into(), 0));
        assert_eq!(export(&destination, "42", false).unwrap(), snapshot);
        // A sync rename preserves this device's refresh cache and added order.
        let mut renamed = snapshot.clone();
        renamed
            .records
            .get_mut("linkedFolder:12")
            .unwrap()
            .fields
            .insert("name".into(), json!("新名称"));
        apply(&source, &renamed, false).unwrap();
        let (videos,at)=source.query_row("SELECT videos_json,added_at FROM linked_bili_folders JOIN linked_bili_folder_order USING(folder_id) WHERE folder_id=12",[],|r|Ok((r.get::<_,String>(0)?,r.get::<_,f64>(1)?))).unwrap();
        assert!(videos.contains("BVcached"));
        assert_eq!(at, 9.0);
        // A remote unlink removes only this account's local entry and its order.
        apply(&source, &Snapshot::empty("42"), false).unwrap();
        assert_eq!(
            source
                .query_row(
                    "SELECT COUNT(*) FROM linked_bili_folders WHERE owner_uid=42",
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
            0
        );
        assert_eq!(
            source
                .query_row(
                    "SELECT COUNT(*) FROM linked_bili_folder_order WHERE folder_id=12",
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
            0
        );
        assert_eq!(
            source
                .query_row(
                    "SELECT COUNT(*) FROM linked_bili_folders WHERE owner_uid=43",
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
            1
        );
    }
    #[test]
    fn linked_sync_merges_first_import_and_propagates_unlink_without_reimporting_stale_devices() {
        let a = linked_db();
        let b = linked_db();
        insert_link(&a, 1, 42, "A");
        insert_link(&b, 2, 42, "B");
        let empty = Snapshot::empty("42");
        let sa = export(&a, "42", false).unwrap();
        let sb = export(&b, "42", false).unwrap();
        let (merged, conflicts) = merge(&empty, &sa, &sb, None);
        assert!(conflicts.is_empty());
        apply(&a, &merged, false).unwrap();
        apply(&b, &merged, false).unwrap();
        a.execute("DELETE FROM linked_bili_folders WHERE folder_id=1", [])
            .unwrap();
        let deleted = export(&a, "42", false).unwrap();
        let (next, conflicts) = merge(&merged, &export(&b, "42", false).unwrap(), &deleted, None);
        assert!(conflicts.is_empty());
        apply(&b, &next, false).unwrap();
        assert!(
            !export(&b, "42", false)
                .unwrap()
                .records
                .contains_key("linkedFolder:1")
        );
        assert!(next.records.contains_key("linkedFolder:2"));
    }
    #[test]
    fn linked_records_validate_ids_owners_and_reject_extra_raw_fields() {
        let c = linked_db();
        insert_link(&c, 12, 42, "有效名称");
        let snapshot = export(&c, "42", false).unwrap();
        for id in [
            json!(0),
            json!(-1),
            json!("12"),
            json!(12.5),
            json!(9_007_199_254_740_992_i64),
        ] {
            let mut invalid = snapshot.clone();
            invalid
                .records
                .get_mut("linkedFolder:12")
                .unwrap()
                .fields
                .insert("folderId".into(), id);
            assert!(invalid.validate("42").is_err());
        }
        let mut extra = snapshot.clone();
        extra
            .records
            .get_mut("linkedFolder:12")
            .unwrap()
            .fields
            .insert("videos".into(), json!("private"));
        assert!(extra.validate("42").is_err());
        let other = linked_db();
        insert_link(&other, 12, 43, "其他账号");
        assert!(apply(&other, &snapshot, false).is_err());
        assert_eq!(
            other
                .query_row(
                    "SELECT name FROM linked_bili_folders WHERE folder_id=12",
                    [],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
            "其他账号"
        );
    }
    #[test]
    fn custom_playlist_order_reuses_item_positions_and_preserves_members_across_sync() {
        use crate::infrastructure::repositories::playlists::PlaylistRepository;
        let mut a = Connection::open_in_memory().unwrap();
        let b = Connection::open_in_memory().unwrap();
        for c in [&a, &b] {
            crate::infrastructure::migrations::migrate(c).unwrap();
        }
        let playlist = "8076ad4b-2861-4be1-8b08-a6a0fb0b0579";
        let order = |c: &Connection| {
            PlaylistRepository::tracks(c, playlist)
                .unwrap()
                .into_iter()
                .map(|t| t.id)
                .collect::<Vec<_>>()
        };
        PlaylistRepository::create(&a, playlist, "Custom").unwrap();
        let ids = (1..=4)
            .map(|n| format!("bilibili:BV123:{n}"))
            .collect::<Vec<_>>();
        for (index, id) in ids.iter().enumerate() {
            a.execute(
                "INSERT INTO source_items(id,provider,bvid,cid) VALUES(?1,'bilibili','BV123',?2)",
                params![id, index + 1],
            )
            .unwrap();
            a.execute(
                "INSERT INTO tracks(id,source_item_id,title) VALUES(?1,?1,'Track')",
                [id],
            )
            .unwrap();
        }
        PlaylistRepository::add_tracks(&a, playlist, &ids, true).unwrap();
        let baseline = export(&a, "42", false).unwrap();
        apply(&b, &baseline, false).unwrap();
        let mut reordered = ids.clone();
        reordered.swap(0, 1);
        assert!(
            PlaylistRepository::reorder(
                &mut a,
                std::path::Path::new("."),
                playlist,
                &ids,
                &reordered
            )
            .unwrap()
        );
        assert!(
            !PlaylistRepository::reorder(
                &mut a,
                std::path::Path::new("."),
                playlist,
                &ids,
                &reordered
            )
            .unwrap()
        );
        assert_eq!(order(&a), reordered);
        PlaylistRepository::remove_track(&b, playlist, &ids[3]).unwrap();
        let (synced, conflicts) = merge(
            &baseline,
            &export(&a, "42", false).unwrap(),
            &export(&b, "42", false).unwrap(),
            None,
        );
        assert!(conflicts.is_empty());
        for c in [&a, &b] {
            apply(c, &synced, false).unwrap();
            assert_eq!(order(c), reordered[..3]);
        }

        // Two edits can leave two rows with the same numeric position. Every
        // device must project the same order regardless of when it added them.
        let item = format!("item:{playlist}|{}", ids[2]);
        let mut tied = synced;
        let pos = tied.records[&format!("item:{playlist}|{}", ids[0])].fields["position"].clone();
        tied.records
            .get_mut(&item)
            .unwrap()
            .fields
            .insert("position".into(), pos);
        apply(&a, &tied, false).unwrap();
        apply(&b, &tied, false).unwrap();
        assert_eq!(order(&a), order(&b));
    }

    #[test]
    fn copied_bilibili_playlist_order_round_trips_as_existing_item_positions() {
        use crate::infrastructure::repositories::playlists::PlaylistRepository;

        let mut source = Connection::open_in_memory().unwrap();
        let target = Connection::open_in_memory().unwrap();
        for connection in [&source, &target] {
            crate::infrastructure::migrations::migrate(connection).unwrap();
        }
        let playlist = "import:8076ad4b-2861-4be1-8b08-a6a0fb0b0579";
        PlaylistRepository::create(&source, playlist, "B 站收藏夹副本").unwrap();
        let ids = (1..=2)
            .map(|cid| format!("bilibili:BV1GJ411x7h7:{cid}"))
            .collect::<Vec<_>>();
        for (index, id) in ids.iter().enumerate() {
            source.execute("INSERT INTO source_items(id,provider,bvid,cid) VALUES(?1,'bilibili','BV1GJ411x7h7',?2)", params![id, index + 1]).unwrap();
            source
                .execute(
                    "INSERT INTO tracks(id,source_item_id,title) VALUES(?1,?1,'歌名')",
                    [id],
                )
                .unwrap();
        }
        PlaylistRepository::add_tracks(&source, playlist, &ids, true).unwrap();
        let reordered = ids.iter().rev().cloned().collect::<Vec<_>>();
        assert!(
            PlaylistRepository::reorder(
                &mut source,
                std::path::Path::new("."),
                playlist,
                &ids,
                &reordered
            )
            .unwrap()
        );
        assert!(
            crate::sync::playlist_order::positions(&source, playlist)
                .unwrap()
                .is_none()
        );
        apply(&target, &export(&source, "42", false).unwrap(), false).unwrap();
        assert_eq!(
            PlaylistRepository::tracks(&target, playlist)
                .unwrap()
                .into_iter()
                .map(|track| track.id)
                .collect::<Vec<_>>(),
            reordered
        );
    }

    #[test]
    fn imported_playlists_and_members_round_trip_without_changing_identity() {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        let id = "import:8076ad4b-2861-4be1-8b08-a6a0fb0b0579";
        c.execute("INSERT INTO playlists(id,name) VALUES(?1,'Imported')", [id])
            .unwrap();
        c.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES('bilibili:BV123:1','bilibili','BV123',1);
            INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV123:1','bilibili:BV123:1','Track');
            INSERT INTO playlist_items(playlist_id,track_id,position) VALUES('import:8076ad4b-2861-4be1-8b08-a6a0fb0b0579','bilibili:BV123:1',0);").unwrap();
        let snapshot = export(&c, "42", false).unwrap();
        let destination = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&destination).unwrap();
        apply(&destination, &snapshot, false).unwrap();
        assert_eq!(snapshot, export(&destination, "42", false).unwrap());
        assert_eq!(
            destination
                .query_row("SELECT playlist_id FROM playlist_items", [], |r| r
                    .get::<_, String>(0))
                .unwrap(),
            id
        );
        for invalid in [
            "import:",
            "import:bad",
            "import:import:8076ad4b-2861-4be1-8b08-a6a0fb0b0579",
            "system:favorites",
        ] {
            let mut bad = snapshot.clone();
            let mut playlist = bad.records.remove(&format!("playlist:{id}")).unwrap();
            playlist.fields.insert("id".into(), json!(invalid));
            bad.records.insert(format!("playlist:{invalid}"), playlist);
            bad.records.retain(|_, r| r.kind != "item");
            assert!(bad.validate("42").is_err(), "{invalid}");
        }
    }
    #[test]
    fn sync_preserves_local_playlist_and_folder_creation_order() {
        use crate::infrastructure::repositories::{collections, playlists::PlaylistRepository};
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        let a = "ffffffff-2861-4be1-8b08-a6a0fb0b0579";
        let b = "00000000-2861-4be1-8b08-a6a0fb0b0579";
        for id in [a, b] {
            c.execute(
                "INSERT INTO playlists(id,name,created_at) VALUES(?1,?1,'2026-11-08 00:00:00')",
                [id],
            )
            .unwrap();
            c.execute(
                "INSERT INTO collection_folders(id,name) VALUES(?1,?1)",
                [id],
            )
            .unwrap();
        }
        let snapshot = export(&c, "42", false).unwrap();
        apply(&c, &snapshot, false).unwrap();
        assert_eq!(PlaylistRepository::list(&c).unwrap()[1].id, b);
        assert_eq!(collections::list(&c).unwrap().folders[0].id, b);
    }
    #[test]
    fn applying_sync_preserves_local_favorite_addition_order() {
        use crate::infrastructure::repositories::playlists::{
            FAVORITES_PLAYLIST_ID, PlaylistRepository,
        };
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        for (id, cid) in [("bilibili:BV123:2", 2), ("bilibili:BV123:1", 1)] {
            c.execute(
                "INSERT INTO source_items(id,provider,bvid,cid) VALUES(?1,'bilibili','BV123',?2)",
                params![id, cid],
            )
            .unwrap();
            c.execute(
                "INSERT INTO tracks(id,source_item_id,title) VALUES(?1,?1,'Track')",
                [id],
            )
            .unwrap();
            c.execute(
                "INSERT INTO favorites(track_id,created_at) VALUES(?1,'2026-11-10 00:00:00')",
                [id],
            )
            .unwrap();
        }
        let snapshot = export(&c, "42", false).unwrap();
        apply(&c, &snapshot, false).unwrap();
        let tracks = PlaylistRepository::tracks(&c, FAVORITES_PLAYLIST_ID).unwrap();
        assert_eq!(tracks[0].id, "bilibili:BV123:1");
        assert_eq!(tracks[1].id, "bilibili:BV123:2");
    }
    #[test]
    fn collection_progress_merges_and_syncs_without_song_metadata_or_history() {
        use crate::infrastructure::repositories::collections;
        let reference = "season:42:73";
        let local = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&local).unwrap();
        local
            .execute(
                "INSERT INTO collections(bvid,folder_id) VALUES(?1,'')",
                [reference],
            )
            .unwrap();
        let empty = export(&local, "42", true).unwrap();
        collections::save_progress(&local, reference, "bilibili:BV123:5", 85.25, 100).unwrap();
        let older = export(&local, "42", true).unwrap();
        collections::save_progress(&local, reference, "bilibili:BV456:7", 2.25, 200).unwrap();
        collections::save_progress(&local, reference, "bilibili:BV123:5", 99.0, 199).unwrap();
        let newer = export(&local, "42", true).unwrap();
        let (merged, conflicts) = merge(&empty, &newer, &older, None);
        assert!(conflicts.is_empty());
        assert_eq!(merged, newer);
        assert_eq!(merged.records.len(), 2);
        assert_eq!(export(&local, "42", false).unwrap().records.len(), 1);

        let remote = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&remote).unwrap();
        apply(&remote, &merged, true).unwrap();
        let progress = collections::progress(&remote, reference).unwrap().unwrap();
        assert_eq!(
            (progress.bvid.as_str(), progress.cid, progress.position_ms),
            ("BV456", 7, 2250)
        );
        apply(&remote, &Snapshot::empty("42"), false).unwrap();
        assert!(collections::progress(&remote, reference).unwrap().is_none());
    }

    #[test]
    fn recent_order_survives_history_sync_in_record_key_order() {
        use crate::infrastructure::repositories::library::LibraryRepository;
        let local = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&local).unwrap();
        for (id, cid, played_at) in [
            ("bilibili:BV123:2", 2, "2026-11-10 00:00:00.900"),
            ("bilibili:BV123:1", 1, "2026-11-10 00:00:00.100"),
        ] {
            local.execute("INSERT INTO source_items(id,provider,bvid,cid) VALUES(?1,'bilibili','BV123',?2)", params![id,cid]).unwrap();
            local
                .execute(
                    "INSERT INTO tracks(id,source_item_id,title) VALUES(?1,?1,'Track')",
                    [id],
                )
                .unwrap();
            local
                .execute(
                    "INSERT INTO play_history(track_id,played_at) VALUES(?1,?2)",
                    params![id, played_at],
                )
                .unwrap();
        }
        let track = "bilibili:BV123:2";
        let history = format!("history:{track}");
        LibraryRepository::save_playback_position(&local, track, 84.5, 200).unwrap();
        let snapshot = export(&local, "42", true).unwrap();
        assert_eq!(text(&snapshot.records[&history], "resume"), "200:84500");
        assert!(
            !export(&local, "42", false)
                .unwrap()
                .records
                .contains_key(&history)
        );
        let remote = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&remote).unwrap();
        apply(&remote, &snapshot, true).unwrap();
        apply(&remote, &snapshot, true).unwrap();
        let recent = LibraryRepository::recent(&remote, 10).unwrap();
        assert_eq!(recent.iter().map(|t| t.cid).collect::<Vec<_>>(), vec![2, 1]);
        assert_eq!(
            LibraryRepository::playback_position(&remote, track).unwrap(),
            84.5
        );
        LibraryRepository::save_playback_position(&remote, track, 0.0, 300).unwrap();
        let restarted = export(&remote, "42", true).unwrap();
        let (merged, conflicts) = merge(&snapshot, &restarted, &snapshot, None);
        assert!(conflicts.is_empty());
        assert_eq!(text(&merged.records[&history], "resume"), "300:0");

        apply(&local, &merged, true).unwrap();
        assert_eq!(
            LibraryRepository::playback_position(&local, track).unwrap(),
            0.0
        );

        assert_eq!(
            remote
                .query_row("SELECT COUNT(*) FROM play_history", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            2
        );
    }
    #[test]
    fn collections_round_trip_without_uploading_source_cache() {
        let mut c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        use crate::infrastructure::repositories::collections::{self, Collection};
        collections::change(&mut c, "create", "", "听书", None).unwrap();
        let id = collections::list(&c).unwrap().folders.remove(0).id;
        collections::change(
            &mut c,
            "save",
            "",
            "",
            Some(Collection {
                bvid: "BV123".into(),
                folder_id: id.clone(),
                title: "local cache".into(),
                cover_url: "".into(),
                uploader_name: "local uploader".into(),
                note: String::new(),
            }),
        )
        .unwrap();
        let s = export(&c, "42", false).unwrap();
        assert_eq!(s.records.len(), 2);
        assert!(!serde_json::to_string(&s).unwrap().contains("local cache"));
        let d = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&d).unwrap();
        apply(&d, &s, false).unwrap();
        assert_eq!(s, export(&d, "42", false).unwrap());
        collections::change(&mut c, "delete", &id, "", None).unwrap();
        let deleted = export(&c, "42", false).unwrap();
        apply(&d, &deleted, false).unwrap();
        assert_eq!(collections::list(&d).unwrap().items[0].folder_id, "");
    }
    #[test]
    fn cloud_round_trip_preserves_device_only_audio_memberships() {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        c.execute_batch("
            INSERT INTO source_items(id,provider,bvid,cid) VALUES('local:fixture','local','local:fixture',0);
            INSERT INTO tracks(id,source_item_id,title) VALUES('local:fixture','local:fixture','Device audio');
            INSERT INTO local_audio(track_id,path) VALUES('local:fixture','/private/example.mp3');
            INSERT INTO playlists(id,name) VALUES('8076ad4b-2861-4be1-8b08-a6a0fb0b0579','Mixed playlist');
            INSERT INTO playlist_items(playlist_id,track_id,position) VALUES('8076ad4b-2861-4be1-8b08-a6a0fb0b0579','local:fixture',0);
            INSERT INTO favorites(track_id) VALUES('local:fixture');
            INSERT INTO play_history(track_id) VALUES('local:fixture');
        ").unwrap();
        let snapshot = export(&c, "42", true).unwrap();
        assert_eq!(snapshot.records.len(), 1);
        assert!(
            snapshot
                .records
                .contains_key("playlist:8076ad4b-2861-4be1-8b08-a6a0fb0b0579")
        );
        apply(&c, &snapshot, true).unwrap();
        assert_eq!(
            c.query_row("SELECT (SELECT COUNT(*) FROM playlist_items) + (SELECT COUNT(*) FROM favorites) + (SELECT COUNT(*) FROM play_history)", [], |row| row.get::<_, i64>(0)).unwrap(),
            3
        );
    }
    #[test]
    fn bounded_export_excludes_unreferenced_metadata_and_secrets() {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        c.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES('bilibili:BV1:1','bilibili','BV1',1); INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV1:1','bilibili:BV1:1','Song'); INSERT INTO metadata_overrides(track_id,title) VALUES('bilibili:BV1:1','Edit'); INSERT INTO auth_session(provider,cookie_header) VALUES('bilibili','secret');").unwrap();
        assert!(export(&c, "42", false).unwrap().records.is_empty());
        c.execute(
            "INSERT INTO favorites(track_id) VALUES('bilibili:BV1:1')",
            [],
        )
        .unwrap();
        let s = export(&c, "42", false).unwrap();
        let j = serde_json::to_string(&s).unwrap();
        assert!(j.contains("Edit"));
        assert!(!j.contains("secret"));
        let d = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&d).unwrap();
        apply(&d, &s, false).unwrap();
        assert_eq!(s, export(&d, "42", false).unwrap());
        apply(&c, &Snapshot::empty("42"), false).unwrap();
        assert_eq!(
            c.query_row("SELECT COUNT(*) FROM metadata_overrides", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
    #[test]
    fn scoped_creator_folders_round_trip_including_empty_folders() {
        use crate::infrastructure::repositories::collections;
        let mut c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        collections::change(&mut c, "createCreator", "", "独立UP文件夹", None).unwrap();
        let source = export(&c, "42", true).unwrap();
        source.validate("42").unwrap();
        let d = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&d).unwrap();
        apply(&d, &source, true).unwrap();
        let data = collections::list(&d).unwrap();
        assert_eq!(data.folders.len(), 1);
        assert_eq!(data.folders[0].scope, "creators");
    }

    #[test]
    fn bulk_export_5000_tracks_on_wal_read_pool_preserves_parity_and_single_pass_byte_size() {
        let dir = std::env::temp_dir().join(format!("sync-bulk-5000-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("active-profile"), "42").unwrap();
        let db = crate::infrastructure::database::Database::open_at(dir.clone()).unwrap();
        let playlist_id = "8076ad4b-2861-4be1-8b08-a6a0fb0b0579";

        db.write_high(|c| {
            let tx = c.unchecked_transaction().unwrap();
            {
                tx.execute(
                    "INSERT INTO playlists(id,name,description,cover_url) VALUES(?1,'Big List','desc','https://example.com/list.jpg')",
                    [playlist_id],
                )
                .unwrap();
                let mut ins_src = tx
                    .prepare("INSERT INTO source_items(id,provider,bvid,cid) VALUES(?1,'bilibili',?2,?3)")
                    .unwrap();
                let mut ins_track = tx
                    .prepare("INSERT INTO tracks(id,source_item_id,title) VALUES(?1,?1,?2)")
                    .unwrap();
                let mut ins_fav = tx
                    .prepare("INSERT INTO favorites(track_id) VALUES(?1)")
                    .unwrap();
                let mut ins_item = tx
                    .prepare("INSERT INTO playlist_items(playlist_id,track_id,position) VALUES(?1,?2,?3)")
                    .unwrap();
                let mut ins_override = tx
                    .prepare("INSERT INTO metadata_overrides(track_id,title,artist,album,cover_url,source) VALUES(?1,?2,?3,?4,?5,'manual')")
                    .unwrap();
                let mut ins_lyric = tx
                    .prepare("INSERT INTO lyrics(track_id,provider,provider_lyric_id,raw_text,parsed_json,bias_ms,selected_manually,bias_source) VALUES(?1,?2,?3,'','[]',?4,?5,?6)")
                    .unwrap();
                let mut ins_history = tx
                    .prepare("INSERT INTO play_history(track_id,played_at) VALUES(?1,?2)")
                    .unwrap();
                let mut ins_pos = tx
                    .prepare("INSERT INTO playback_positions(track_id,seconds,observed_at) VALUES(?1,?2,?3)")
                    .unwrap();

                for i in 1..=5_000_i64 {
                    let bvid = format!("BV1bulk{i:05}");
                    let id = format!("bilibili:{bvid}:{i}");
                    ins_src.execute(params![&id, &bvid, i]).unwrap();
                    ins_track
                        .execute(params![&id, format!("Track {i}")])
                        .unwrap();
                    ins_fav.execute([&id]).unwrap();
                    if i <= 500 {
                        ins_item.execute(params![playlist_id, &id, i - 1]).unwrap();
                    }
                    if i % 5 == 0 {
                        let cover = if i % 10 == 0 {
                            "https://img.example.com/ok.jpg"
                        } else {
                            "http://insecure.example.com/drop.jpg"
                        };
                        ins_override
                            .execute(params![
                                &id,
                                format!("Override {i}"),
                                "Artist",
                                "Album",
                                cover
                            ])
                            .unwrap();
                    }
                    if i % 4 == 0 {
                        let (provider, bias_ms, bias_source) = if i % 8 == 0 {
                            ("bilibili", 0, "none")
                        } else {
                            ("lrclib", 0, "manual")
                        };
                        ins_lyric
                            .execute(params![
                                &id,
                                provider,
                                format!("lyr-{i}"),
                                bias_ms,
                                true,
                                bias_source
                            ])
                            .unwrap();
                    }
                    if i <= 250 {
                        let sec = i % 60;
                        let min = (i / 60) % 60;
                        let played_at = format!("2025-01-01 00:{min:02}:{sec:02}");
                        ins_history.execute(params![&id, played_at]).unwrap();
                        ins_pos.execute(params![&id, 12.5_f64, 1_000 + i]).unwrap();
                    }
                }
            }
            tx.commit().unwrap();
        })
        .unwrap();

        let started = std::time::Instant::now();
        let (snapshot, measured_bytes) = db
            .read(|c| {
                // Confirm we are genuinely running on a PRAGMA query_only = ON WAL reader.
                let query_only: i64 = c.query_row("PRAGMA query_only", [], |r| r.get(0)).unwrap();
                assert_eq!(query_only, 1);
                export_with_bytes(c, "42", true)
            })
            .unwrap()
            .unwrap();
        let elapsed = started.elapsed();

        let exact_bytes = serde_json::to_vec(&snapshot).unwrap().len();
        assert_eq!(measured_bytes, exact_bytes);
        assert!(
            elapsed < std::time::Duration::from_secs(3),
            "5,000-track bulk export took {elapsed:?}"
        );

        let track_count = snapshot
            .records
            .values()
            .filter(|r| r.kind == "track")
            .count();
        let favorite_count = snapshot
            .records
            .values()
            .filter(|r| r.kind == "favorite")
            .count();
        let item_count = snapshot
            .records
            .values()
            .filter(|r| r.kind == "item")
            .count();
        let history_count = snapshot
            .records
            .values()
            .filter(|r| r.kind == "history")
            .count();
        let lyric_count = snapshot
            .records
            .values()
            .filter(|r| r.kind == "lyric")
            .count();
        assert_eq!(track_count, 5_000);
        assert_eq!(favorite_count, 5_000);
        assert_eq!(item_count, 500);
        assert_eq!(history_count, HISTORY_LIMIT);
        // Half of i % 4 == 0 rows are 'bilibili' (excluded), half are 'lrclib' (625).
        assert_eq!(lyric_count, 625);

        // Safe https override cover kept; insecure http override cover stripped to null.
        let safe_track = &snapshot.records["track:bilibili:BV1bulk00010:10"];
        assert_eq!(safe_track.fields["overrideTitle"], json!("Override 10"));
        assert_eq!(
            safe_track.fields["overrideCover"],
            json!("https://img.example.com/ok.jpg")
        );
        let unsafe_track = &snapshot.records["track:bilibili:BV1bulk00005:5"];
        assert_eq!(unsafe_track.fields["overrideCover"], Value::Null);
        let lyric = &snapshot.records["lyric:bilibili:BV1bulk00004:4"];
        assert_eq!(lyric.fields["biasSource"], json!("manual"));
        assert!(
            !snapshot
                .records
                .contains_key("lyric:bilibili:BV1bulk00008:8")
        );

        // status_for_database uses WAL read pool + single-pass byte measurement.
        db.write_high(|c| {
            let cfg = super::super::Config {
                uid: "42".into(),
                history: true,
                ..Default::default()
            };
            c.execute(
                "INSERT OR REPLACE INTO sync_settings(id,json) VALUES(1,?1)",
                [serde_json::to_string(&cfg).unwrap()],
            )
            .unwrap();
        })
        .unwrap();
        let status = super::super::status_for_database(&db).unwrap();
        assert_eq!(status.records, snapshot.records.len());
        assert_eq!(status.bytes, exact_bytes);
        assert!(status.local_error.is_none());

        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bulk_restore_missing_tracks_attaches_overrides_and_repair_preview_matches_wal_session() {
        let dir = std::env::temp_dir().join(format!("sync-repair-wal-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("active-profile"), "42").unwrap();
        let db = crate::infrastructure::database::Database::open_at(dir.clone()).unwrap();

        db.write_high(|c| {
            c.execute_batch(
                "PRAGMA foreign_keys=OFF;
                 INSERT INTO favorites(track_id) VALUES('bilibili:BV1rest0001:9');
                 INSERT INTO metadata_overrides(track_id,title,cover_url,source)
                   VALUES('bilibili:BV1rest0001:9','Restored','https://img.example.com/r.jpg','manual');
                 PRAGMA foreign_keys=ON;",
            )
            .unwrap();
        })
        .unwrap();

        let (snapshot, bytes) = db
            .read(|c| export_with_bytes(c, "42", false))
            .unwrap()
            .unwrap();
        assert_eq!(bytes, serde_json::to_vec(&snapshot).unwrap().len());
        let restored = &snapshot.records["track:bilibili:BV1rest0001:9"];
        assert_eq!(restored.fields["overrideTitle"], json!("Restored"));
        assert_eq!(
            restored.fields["overrideCover"],
            json!("https://img.example.com/r.jpg")
        );

        // Now insert an unidentifiable reference and verify status_for_database on the WAL read
        // pool computes a repair preview revision that passes archive verification on the writer.
        db.write_high(|c| {
            c.execute_batch(
                "PRAGMA foreign_keys=OFF;
                 INSERT INTO favorites(track_id) VALUES('legacy-broken-id');
                 PRAGMA foreign_keys=ON;",
            )
            .unwrap();
        })
        .unwrap();
        let status = super::super::status_for_database(&db).unwrap();
        let preview = status.track_repair.expect("repair preview present");
        assert!(status.local_error.is_none());
        let revision = serde_json::to_value(&preview).unwrap()["revision"]
            .as_str()
            .unwrap()
            .to_owned();
        let archived = db
            .write_high(|c| super::super::repair::archive(c, &dir, "42", false, &revision))
            .unwrap()
            .unwrap();
        assert!(std::path::Path::new(&archived).is_file());

        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
