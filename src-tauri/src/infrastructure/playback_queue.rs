//! Local player state only. Never participates in library exports or WebDAV.
use super::database::account_session;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const SCHEMA: &str = include_str!("../../migrations/local_queue.sql");

#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Commit {
    pub expected: Option<String>,
    pub checkpoint: Value,
    pub document: Option<Value>,
    pub legacy: Option<Value>,
}

fn invalid() -> rusqlite::Error {
    rusqlite::Error::InvalidQuery
}
fn parse(text: String) -> rusqlite::Result<Value> {
    serde_json::from_str(&text).map_err(|_| invalid())
}
fn key<'a>(value: &'a Value, field: &str) -> rusqlite::Result<&'a str> {
    value[field]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 2048)
        .ok_or_else(invalid)
}

fn table_exists(c: &Connection, table: &str) -> rusqlite::Result<bool> {
    c.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [table],
        |r| r.get(0),
    )
}

#[cfg(test)]
pub fn read(c: &Connection, backup: bool) -> rusqlite::Result<Value> {
    read_range(c, backup, None)
}

/// Read-only playback queue snapshot safe on `PRAGMA query_only = ON` WAL read connections.
pub fn read_with_session(c: &Connection, session: &str, backup: bool) -> rusqlite::Result<Value> {
    read_range_with_session(c, session, backup, None)
}

// A page and its head are read under the same database snapshot. A progress-only
// stamp can advance without invalidating row identities.
#[cfg(test)]
pub(crate) fn read_range(
    c: &Connection,
    backup: bool,
    range: Option<(usize, usize)>,
) -> rusqlite::Result<Value> {
    c.execute_batch(SCHEMA)?;
    let session = account_session(c)?;
    read_range_with_session(c, &session, backup, range)
}

/// Read-only paged queue lookup safe on `PRAGMA query_only = ON` WAL connections
/// (never executes `CREATE TABLE` DDL or mutates temporary tables).
pub(crate) fn read_range_with_session(
    c: &Connection,
    session: &str,
    backup: bool,
    range: Option<(usize, usize)>,
) -> rusqlite::Result<Value> {
    if backup {
        if !table_exists(c, "local_queue_legacy")? {
            return Ok(json!({"session":session,"legacy":Value::Null}));
        }
        let row: Option<String> = c
            .query_row(
                "SELECT saved FROM local_queue_legacy WHERE singleton=1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        return Ok(json!({"session":session,"legacy":row.map(parse).transpose()?}));
    }
    if !table_exists(c, "local_queue_head")? {
        return Ok(json!({"session":session}));
    }
    let Some((stamp, head, checkpoint)) = c
        .query_row(
            "SELECT stamp, head, checkpoint FROM local_queue_head WHERE singleton=1",
            [],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?
    else {
        return Ok(json!({"session":session}));
    };
    let (offset, count) = range.map_or((0, -1), |(o, n)| (o as i64, n.clamp(1, 512) as i64));
    let mut document = if offset == 0 { parse(head)? } else { json!({}) };
    if offset == 0 {
        let mut sources = serde_json::Map::new();
        let mut stmt = c.prepare("SELECT source_id,snapshot FROM local_queue_sources")?;
        for pair in stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })? {
            let (id, body) = pair?;
            sources.insert(id, parse(body)?);
        }
        document["sources"] = Value::Object(sources);
    }
    let mut stmt = c.prepare(
        "SELECT row_json FROM local_queue_entries WHERE position>=?1 ORDER BY position LIMIT ?2",
    )?;
    let rows = stmt
        .query_map(params![offset, count], |row| row.get(0))?
        .map(|row| parse(row?))
        .collect::<rusqlite::Result<Vec<_>>>()?;
    document["entries"] = Value::Array(rows);
    let mut out = json!({"session":session,"stamp":stamp,"checkpoint":parse(checkpoint)?});
    out["document"] = document;
    if range.is_some() {
        let len: i64 = c.query_row("SELECT count(*) FROM local_queue_entries", [], |r| r.get(0))?;
        out["length"] = json!(len);
        out["offset"] = json!(offset);
        out["structure"] = json!(stamp.split(':').next());
    }
    Ok(out)
}

// Only a binding may be filled in place by a native resolver. A structural
// edit invalidates positional hints, even if every song id stayed the same.
#[cfg(any(bm_output, test))]
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn binding_changes(c: &Connection, request: &Value) -> rusqlite::Result<Value> {
    let session = account_session(c)?;
    binding_changes_with_session(c, &session, request)
}

/// Read-only binding diff safe on `PRAGMA query_only = ON` WAL connections.
#[cfg(any(bm_output, test))]
pub(crate) fn binding_changes_with_session(
    c: &Connection,
    session: &str,
    request: &Value,
) -> rusqlite::Result<Value> {
    let known = request["known"]
        .as_array()
        .filter(|v| v.len() <= 512)
        .ok_or_else(invalid)?;
    if request["session"] != session {
        return Err(invalid());
    }
    if !table_exists(c, "local_queue_head")? {
        return Ok(Value::Null);
    }
    let header = c.query_row("SELECT queue_id,stamp,(SELECT count(*) FROM local_queue_entries) FROM local_queue_head WHERE singleton=1", [], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,u64>(2)?))).optional()?;
    let Some((id, stamp, len)) = header else {
        return Ok(Value::Null);
    };
    if request["queueId"] != id
        || request["length"] != len
        || request["structure"] != stamp.split(':').next().unwrap_or_default()
    {
        return Ok(Value::Null);
    }
    let mut changes = vec![];
    let mut stmt = c.prepare(
        "SELECT entry_id,binding_version,row_json FROM local_queue_entries WHERE position=?1",
    )?;
    for hint in known {
        let pos = hint[0].as_u64().ok_or_else(invalid)?;
        if pos >= len {
            return Ok(Value::Null);
        }
        let mut rows = stmt.query([pos])?;
        let Some(row) = rows.next()? else {
            return Ok(Value::Null);
        };
        if hint[1] != row.get::<_, String>(0)? {
            return Ok(Value::Null);
        }
        if row.get::<_, u64>(1)? > hint[2].as_u64().ok_or_else(invalid)? {
            changes.push(json!([pos, parse(row.get(2)?)?]));
        }
    }
    Ok(Value::Array(changes))
}

// A stale queue document can miss intermediate native transitions. Keep
// only bindings for the same source occurrence that it still marks unbound.
fn preserve_resolved(c: &Connection, id: &str, rows: &mut Value) -> rusqlite::Result<()> {
    let mut query=c.prepare("SELECT e.entry_id,e.row_json FROM local_queue_entries e JOIN local_queue_head h ON h.singleton=1 WHERE h.queue_id=?1 AND e.binding_status='ready'")?;
    let mut saved = query
        .query_map([id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<std::collections::HashMap<_, _>>>()?;
    for row in rows.as_array_mut().ok_or_else(invalid)? {
        if row["status"] == "ready" {
            continue;
        }
        let Some(raw) = saved.remove(key(row, "queueEntryId")?) else {
            continue;
        };
        let existing = parse(raw)?;
        if existing["sourceEntryId"] == row["sourceEntryId"]
            && existing["sourceId"] == row["sourceId"]
            && existing["bindingVersion"].as_i64() > row["bindingVersion"].as_i64()
        {
            for field in ["status", "track", "bindingVersion", "manual"] {
                if let Some(value) = existing.get(field) {
                    row[field] = value.clone();
                }
            }
        }
    }
    Ok(())
}

fn replace(
    c: &Connection,
    mut doc: Value,
    checkpoint: String,
    stamp: &str,
) -> rusqlite::Result<()> {
    let mut rows = doc
        .get_mut("entries")
        .map(Value::take)
        .ok_or_else(invalid)?;
    let sources = doc
        .get_mut("sources")
        .map(Value::take)
        .ok_or_else(invalid)?;
    let id = key(&doc, "queueId")?;
    let revision = doc["revision"]
        .as_i64()
        .filter(|n| *n > 0)
        .ok_or_else(invalid)?;
    if doc["managed"] == true {
        preserve_resolved(c, id, &mut rows)?;
    }
    c.execute_batch("DELETE FROM local_queue_entries; DELETE FROM local_queue_sources;")?;
    let mut insert =
        c.prepare("INSERT INTO local_queue_sources(source_id,snapshot) VALUES(?1,?2)")?;
    for (name, source) in sources.as_object().ok_or_else(invalid)? {
        insert.execute(params![name, source.to_string()])?;
    }
    let mut insert=c.prepare("INSERT INTO local_queue_entries(position,entry_id,source_id,source_entry,binding_version,binding_status,row_json) VALUES(?1,?2,?3,?4,?5,?6,?7)")?;
    for (i, row) in rows.as_array().ok_or_else(invalid)?.iter().enumerate() {
        let version = row["bindingVersion"]
            .as_i64()
            .filter(|n| *n >= 0)
            .ok_or_else(invalid)?;
        let status = key(row, "status")?;
        if !matches!(status, "ready" | "pending" | "unavailable")
            || (status == "ready") != row["track"].is_object()
        {
            return Err(invalid());
        }
        insert.execute(params![
            i,
            key(row, "queueEntryId")?,
            row["sourceId"].as_str(),
            key(row, "sourceEntryId")?,
            version,
            status,
            row.to_string()
        ])?;
    }
    c.execute("INSERT OR REPLACE INTO local_queue_head(singleton,stamp,queue_id,revision,head,checkpoint) VALUES(1,?1,?2,?3,?4,?5)",params![stamp,id,revision,doc.to_string(),checkpoint])?;
    Ok(())
}

// The account check, compare-and-swap and all writes share the database lock.
// A position tick never encodes the list or touches individual bindings.
pub(crate) fn progress_stamp(previous: &str) -> String {
    let structure = previous.split(':').next().unwrap_or(previous);
    format!("{structure}:{}", uuid::Uuid::new_v4())
}

pub fn commit(
    c: &mut Connection,
    session: &str,
    change: Commit,
) -> rusqlite::Result<Option<String>> {
    if account_session(c)? != session {
        return Ok(None);
    }
    let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    tx.execute_batch(SCHEMA)?;
    let previous: Option<String> = tx
        .query_row(
            "SELECT stamp FROM local_queue_head WHERE singleton=1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if previous != change.expected {
        return Ok(None);
    }
    let stamp = if change.document.is_some() {
        uuid::Uuid::new_v4().to_string()
    } else {
        progress_stamp(previous.as_deref().ok_or_else(invalid)?)
    };
    let mut next = change.checkpoint;
    // Mobile clocks do not retransmit the native shuffle deck on every tick,
    // whereas an explicit `null` clears stale shuffle state when shuffle is disabled.
    if next.get("shuffleState").is_some_and(Value::is_null) {
        if let Some(object) = next.as_object_mut() {
            object.remove("shuffleState");
        }
    } else if next["nativeSession"].is_string() && next.get("shuffleState").is_none() {
        let old: Option<String> = tx
            .query_row(
                "SELECT checkpoint FROM local_queue_head WHERE singleton=1",
                [],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(raw) = old {
            let saved = parse(raw)?;
            if saved["nativeSession"] == next["nativeSession"]
                && saved["current"] == next["current"]
                && saved["shuffleState"].is_object()
            {
                next["shuffleState"] = saved["shuffleState"].clone();
            }
        }
    }
    let checkpoint = next.to_string();
    if let Some(doc) = change.document {
        if previous.is_none()
            && let Some(old) = change.legacy
        {
            tx.execute(
                "INSERT OR IGNORE INTO local_queue_legacy(singleton,saved) VALUES(1,?1)",
                [old.to_string()],
            )?;
        }
        replace(&tx, doc, checkpoint, &stamp)?;
    } else if tx.execute(
        "UPDATE local_queue_head SET stamp=?1,checkpoint=?2 WHERE singleton=1",
        params![stamp, checkpoint],
    )? != 1
    {
        return Err(invalid());
    }
    tx.commit()?;
    Ok(Some(stamp))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn migration() -> Commit {
        let entries=(0..3000).map(|i|json!({"queueEntryId":format!("q-{i}"),"sourceEntryId":format!("s-{i}"),"sourceId":"a","bindingVersion":0,"status":"ready","track":{"id":"same"}})).collect::<Vec<_>>();
        Commit {
            expected: None,
            checkpoint: json!({"progressSeconds":13.5,"current":"q-36"}),
            document: Some(
                json!({"queueId":"q","revision":1,"sources":{"a":{"listRevision":"v"}},"entries":entries}),
            ),
            legacy: Some(json!({"currentIndex":36,"progressSeconds":13.5})),
        }
    }
    #[test]
    fn detached_pages_are_bounded_and_preserve_repeated_occurrences() {
        let mut c = Connection::open_in_memory().unwrap();
        let session = account_session(&c).unwrap();
        let mut initial = migration();
        let entries = initial.document.as_mut().unwrap()["entries"]
            .as_array_mut()
            .unwrap();
        for i in 3000..10000 {
            let mut r = entries[0].clone();
            r["queueEntryId"] = json!(format!("q-{i}"));
            r["sourceEntryId"] = json!(format!("s-{i}"));
            entries.push(r)
        }
        commit(&mut c, &session, initial).unwrap().unwrap();
        let page = read_range(&c, false, Some((0, 64))).unwrap();
        assert_eq!(page["length"], 10000);
        assert_eq!(page["document"]["entries"].as_array().unwrap().len(), 64);
        let last = read_range(&c, false, Some((9999, 512))).unwrap();
        assert_eq!(last["structure"], page["structure"]);
        assert_eq!(last["document"]["entries"][0]["queueEntryId"], "q-9999");
        assert!(
            read_range(&c, false, Some((10000, 64))).unwrap()["document"]["entries"]
                .as_array()
                .unwrap()
                .is_empty()
        );
    }
    #[test]
    fn binding_diff_rejects_reorder_tail_delete_and_account_change() {
        let mut c = Connection::open_in_memory().unwrap();
        let session = account_session(&c).unwrap();
        let stamp = commit(&mut c, &session, migration()).unwrap().unwrap();
        let mut q = json!({"queueId":"q","session":session,"structure":stamp.split(':').next(),"length":3000,"known":[[1,"q-1",0],[2999,"q-2999",0]]});
        assert_eq!(binding_changes(&c, &q).unwrap(), json!([]));
        c.execute("UPDATE local_queue_entries SET binding_version=1,row_json=json_set(row_json,'$.bindingVersion',1) WHERE position=2999",[]).unwrap();
        let delta = binding_changes(&c, &q).unwrap();
        assert_eq!(delta.as_array().unwrap().len(), 1);
        assert_eq!(delta[0][0], 2999);
        assert_eq!(delta[0][1]["queueEntryId"], "q-2999");
        q["known"][0][1] = json!("q-2999");
        assert!(binding_changes(&c, &q).unwrap().is_null());
        q["known"] = json!([[1, "q-1", 0]]);
        c.execute("DELETE FROM local_queue_entries WHERE position=2999", [])
            .unwrap();
        assert!(binding_changes(&c, &q).unwrap().is_null());
        q["session"] = json!("other");
        assert!(binding_changes(&c, &q).is_err());
    }
    #[test]
    fn source_envelopes_round_trip_and_preserve_legacy_reads() {
        let mut c = Connection::open_in_memory().unwrap();
        let session = account_session(&c).unwrap();
        let envelope = json!({
            "version": 1,
            "origin": {"kind": "builtin", "query": {"directory": "songs"}, "listRevision": "v1", "orderDigest": "songs"}
        });
        let legacy = json!({"plugin": "demo.music", "digest": "a".repeat(64), "query": {"directory": "music"}, "listRevision": "v1", "orderDigest": "g"});
        let document = json!({
            "queueId": "q-envelope",
            "revision": 1,
            "managed": true,
            "sources": {"builtin": envelope, "legacy": legacy},
            "entries": [{"queueEntryId": "q1", "sourceEntryId": "s1", "sourceId": "builtin", "bindingVersion": 1, "status": "ready", "track": {"id": "same"}}]
        });
        let stamp = commit(
            &mut c,
            &session,
            Commit {
                expected: None,
                document: Some(document),
                checkpoint: json!({"current": "q1"}),
                legacy: None,
            },
        )
        .unwrap()
        .unwrap();
        let saved = read(&c, false).unwrap();
        assert_eq!(saved["document"]["sources"]["builtin"], envelope);
        assert_eq!(saved["document"]["sources"]["legacy"], legacy);
        // A stale write still preserves native bindings while replacing sources atomically.
        let updated = json!({
            "queueId": "q-envelope",
            "revision": 2,
            "managed": true,
            "sources": {"builtin": {"version": 1, "origin": {"kind": "builtin", "query": {"directory": "songs"}, "listRevision": "v2", "orderDigest": "songs"}}},
            "entries": [{"queueEntryId": "q1", "sourceEntryId": "s1", "sourceId": "builtin", "bindingVersion": 0, "status": "pending"}]
        });
        assert!(
            commit(
                &mut c,
                &session,
                Commit {
                    expected: Some(stamp),
                    document: Some(updated),
                    checkpoint: json!({"current": "q1"}),
                    legacy: None,
                }
            )
            .unwrap()
            .is_some()
        );
        let after = read(&c, false).unwrap();
        assert_eq!(
            after["document"]["sources"]["builtin"]["origin"]["listRevision"],
            "v2"
        );
        assert_eq!(after["document"]["entries"][0]["status"], "ready");
        // Wrong expected stamp leaves both sources and head untouched.
        assert!(
            commit(
                &mut c,
                &session,
                Commit {
                    expected: Some("old".into()),
                    document: Some(json!({"queueId":"q2","revision":1,"sources":{},"entries":[]})),
                    checkpoint: json!({}),
                    legacy: None,
                }
            )
            .unwrap()
            .is_none()
        );
        assert_eq!(read(&c, false).unwrap(), after);
    }
    #[test]
    fn repeated_sources_restart_conflict_rollback_and_session_switch() {
        let mut c = Connection::open_in_memory().unwrap();
        c.execute_batch("PRAGMA foreign_keys=ON").unwrap();
        let session = account_session(&c).unwrap();
        let stamp = commit(&mut c, &session, migration()).unwrap().unwrap();
        assert!(commit(&mut c, &session, migration()).unwrap().is_none());
        let before = read(&c, false).unwrap();
        assert_eq!(
            before["document"]["entries"].as_array().unwrap().len(),
            3000
        );
        assert_eq!(before["document"]["entries"][36]["queueEntryId"], "q-36");
        assert_eq!(before["checkpoint"]["current"], "q-36");
        assert_eq!(
            read(&c, true).unwrap()["legacy"],
            migration().legacy.unwrap()
        );
        let mut invalid = migration();
        invalid.expected = Some(stamp.clone());
        invalid.document.as_mut().unwrap()["entries"][1800]["queueEntryId"] = json!("q-0");
        assert!(commit(&mut c, &session, invalid).is_err());
        assert_eq!(read(&c, false).unwrap(), before);
        let tick = || Commit {
            expected: Some(stamp.clone()),
            checkpoint: json!({"current":"q-36","progressSeconds":22}),
            document: None,
            legacy: None,
        };
        assert!(commit(&mut c, "expired", tick()).unwrap().is_none());
        assert!(commit(&mut c, &session, tick()).unwrap().is_some());
        assert!(commit(&mut c, &session, tick()).unwrap().is_none());
        let after = read(&c, false).unwrap();
        assert_eq!(after["document"], before["document"]);
        assert_eq!(after["checkpoint"]["progressSeconds"], 22);
    }
    #[test]
    fn explicit_null_shuffle_state_clears_saved_deck_while_omitted_tick_preserves_it() {
        let mut c = Connection::open_in_memory().unwrap();
        let session = account_session(&c).unwrap();
        let deck =
            json!({"version":1,"history":["q-36"],"cursor":0,"played":["q-36"],"remaining":[]});
        let mut initial = migration();
        initial.checkpoint = json!({"nativeSession":"native:1","current":"q-36","progressSeconds":10,"shuffleState":deck});
        let stamp = commit(&mut c, &session, initial).unwrap().unwrap();
        // Omitted shuffleState on a mobile progress tick preserves the native deck.
        let stamp = commit(
            &mut c,
            &session,
            Commit {
                expected: Some(stamp),
                document: None,
                checkpoint: json!({"nativeSession":"native:1","current":"q-36","progressSeconds":25}),
                legacy: None,
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(read(&c, false).unwrap()["checkpoint"]["shuffleState"], deck);
        // Explicit null shuffleState (shuffle turned off) removes the stale deck.
        commit(
            &mut c,
            &session,
            Commit {
                expected: Some(stamp),
                document: None,
                checkpoint: json!({"nativeSession":"native:1","current":"q-36","progressSeconds":30,"shuffleState":null}),
                legacy: None,
            },
        )
        .unwrap()
        .unwrap();
        assert!(
            read(&c, false).unwrap()["checkpoint"]
                .get("shuffleState")
                .is_none()
        );
    }
}
