use crate::infrastructure::feedback::FeedbackDevices;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct TrackedFeedback {
    pub local_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub created_at: String,
}

pub struct PendingFeedback {
    pub local_id: String,
    pub tracking_key: String,
    pub is_new: bool,
}

pub struct ConfirmedFeedbackKey {
    pub local_id: String,
    pub receipt_id: String,
    pub tracking_key: String,
}

// This table lives in the active profile database and is excluded from library sync and export.
fn initialize(connection: &Connection) -> rusqlite::Result<()> {
    connection.execute_batch(
        "CREATE TABLE IF NOT EXISTS feedback_tracking (
            local_id TEXT PRIMARY KEY NOT NULL,
            tracking_key TEXT NOT NULL UNIQUE,
            pending_fingerprint TEXT UNIQUE,
            title TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
            receipt_id TEXT,
            description TEXT
        );",
    )?;
    let has_description: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('feedback_tracking') WHERE name = 'description')",
        [],
        |row| row.get(0),
    )?;
    if !has_description {
        connection.execute(
            "ALTER TABLE feedback_tracking ADD COLUMN description TEXT",
            [],
        )?;
    }
    Ok(())
}

pub fn pending(
    connection: &Connection,
    fingerprint: &str,
) -> rusqlite::Result<Option<PendingFeedback>> {
    initialize(connection)?;
    connection
        .query_row(
            "SELECT local_id, tracking_key FROM feedback_tracking WHERE pending_fingerprint = ?1",
            [fingerprint],
            |row| {
                Ok(PendingFeedback {
                    local_id: row.get(0)?,
                    tracking_key: row.get(1)?,
                    is_new: false,
                })
            },
        )
        .optional()
}

pub fn insert_pending(
    connection: &Connection,
    pending: &PendingFeedback,
    fingerprint: &str,
    title: &str,
    description: &str,
) -> rusqlite::Result<()> {
    initialize(connection)?;
    connection.execute(
        "INSERT INTO feedback_tracking(local_id, tracking_key, pending_fingerprint, title, description)
         VALUES(?1, ?2, ?3, ?4, ?5)",
        params![pending.local_id, pending.tracking_key, fingerprint, title, description],
    )?;
    Ok(())
}

pub fn list(connection: &Connection) -> rusqlite::Result<Vec<TrackedFeedback>> {
    initialize(connection)?;
    let mut query = connection.prepare(
        "SELECT local_id, receipt_id, title, created_at, description FROM feedback_tracking ORDER BY created_at DESC, rowid DESC",
    )?;
    query
        .query_map([], |row| {
            Ok(TrackedFeedback {
                local_id: row.get(0)?,
                id: row.get(1)?,
                title: row.get(2)?,
                created_at: row.get(3)?,
                description: row.get(4)?,
            })
        })?
        .collect()
}

pub fn key(connection: &Connection, local_id: &str) -> rusqlite::Result<Option<String>> {
    initialize(connection)?;
    connection
        .query_row(
            "SELECT tracking_key FROM feedback_tracking WHERE local_id = ?1",
            [local_id],
            |row| row.get(0),
        )
        .optional()
}

pub fn confirmed_keys(connection: &Connection) -> rusqlite::Result<Vec<ConfirmedFeedbackKey>> {
    initialize(connection)?;
    let mut query = connection.prepare(
        "SELECT local_id, receipt_id, tracking_key FROM feedback_tracking
         WHERE receipt_id IS NOT NULL ORDER BY created_at DESC, rowid DESC",
    )?;
    query
        .query_map([], |row| {
            Ok(ConfirmedFeedbackKey {
                local_id: row.get(0)?,
                receipt_id: row.get(1)?,
                tracking_key: row.get(2)?,
            })
        })?
        .collect()
}

pub fn confirm(connection: &Connection, local_id: &str, id: &str) -> rusqlite::Result<bool> {
    let updated = connection.execute(
        "UPDATE feedback_tracking SET receipt_id = ?2, pending_fingerprint = NULL
         WHERE local_id = ?1 AND receipt_id IS NULL",
        params![local_id, id],
    )?;
    if updated == 1 {
        return Ok(true);
    }
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM feedback_tracking WHERE local_id = ?1 AND receipt_id = ?2)",
        params![local_id, id],
        |row| row.get(0),
    )
}

pub fn forget_pending(connection: &Connection, local_id: &str) -> rusqlite::Result<()> {
    connection.execute(
        "DELETE FROM feedback_tracking WHERE local_id = ?1 AND receipt_id IS NULL",
        [local_id],
    )?;
    Ok(())
}

// Per-profile only. Device credentials and imported capabilities must never be
// included in library exports, WebDAV sync, logs or WebView responses.
pub struct DeviceBatch {
    pub token: String,
    pub after: i64,
    pub group: Option<String>,
    pub keys: Vec<String>,
}
pub fn device_batch(
    c: &Connection,
    new_token: Option<&str>,
) -> rusqlite::Result<Option<DeviceBatch>> {
    initialize(c)?;
    c.execute_batch("CREATE TABLE IF NOT EXISTS feedback_device (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), token TEXT NOT NULL, group_id TEXT, cursor INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS feedback_shared_items (
        local_id TEXT PRIMARY KEY, imported INTEGER NOT NULL);")?;
    if let Some(token) = new_token {
        c.execute(
            "INSERT OR IGNORE INTO feedback_device(singleton,token) VALUES(1,?1)",
            [token],
        )?;
    }
    let Some((token, after, group)) = c
        .query_row(
            "SELECT token,cursor,group_id FROM feedback_device WHERE singleton=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?
    else {
        return Ok(None);
    };
    let mut stmt = c.prepare(
        "SELECT tracking_key FROM feedback_tracking WHERE receipt_id IS NOT NULL
        AND local_id NOT IN (SELECT local_id FROM feedback_shared_items) LIMIT 50",
    )?;
    let keys = stmt
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(Some(DeviceBatch {
        token,
        after,
        keys,
        group,
    }))
}

pub fn apply_device_page(
    c: &Connection,
    batch: &DeviceBatch,
    page: &FeedbackDevices,
) -> rusqlite::Result<bool> {
    let tx = c.unchecked_transaction()?;
    let group: Option<String> = tx.query_row(
        "SELECT group_id FROM feedback_device WHERE token=?1 AND cursor=?2",
        params![batch.token, batch.after],
        |row| row.get(0),
    )?;
    let changed = group != page.group;
    if changed || page.removed {
        tx.execute_batch("DELETE FROM feedback_tracking WHERE local_id IN (SELECT local_id FROM feedback_shared_items WHERE imported=1);
            DELETE FROM feedback_shared_items;")?;
    }
    if page.removed {
        tx.execute("DELETE FROM feedback_device", [])?;
        tx.commit()?;
        return Ok(group.is_some());
    }
    let mut cursor = if changed { 0 } else { batch.after };
    for key in &batch.keys {
        tx.execute("INSERT OR IGNORE INTO feedback_shared_items SELECT local_id,0 FROM feedback_tracking WHERE tracking_key=?1 AND receipt_id IS NOT NULL",[key])?;
    }
    let mut added = false;
    for item in &page.items {
        let seq = item
            .seq
            .parse::<i64>()
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        if seq <= cursor {
            return Err(rusqlite::Error::InvalidQuery);
        }
        cursor = seq;
        let local_id = uuid::Uuid::new_v4().to_string();
        let count = tx.execute(
            "INSERT INTO feedback_tracking(local_id,tracking_key,title,created_at,receipt_id)
            SELECT ?1,?2,?3,?4,?5 WHERE NOT EXISTS(SELECT 1 FROM feedback_tracking WHERE receipt_id=?5)",
            params![local_id, item.key, item.title, item.created_at, item.id],
        )?;
        if count > 0 {
            tx.execute("INSERT INTO feedback_shared_items VALUES(?1,1)", [local_id])?;
            added = true;
        }
    }
    tx.execute(
        "UPDATE feedback_device SET cursor=?1,group_id=?2",
        params![cursor, page.group],
    )?;
    tx.commit()?;
    Ok(added || (changed && group.is_some()))
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imported_feedback_is_deduplicated_scoped_and_revocable() {
        let c = Connection::open_in_memory().unwrap();
        assert!(device_batch(&c, None).unwrap().is_none());
        let local = PendingFeedback {
            local_id: "a".into(),
            tracking_key: "original".into(),
            is_new: true,
        };
        insert_pending(&c, &local, "fp", "original title", "private").unwrap();
        assert!(
            device_batch(&c, Some("device"))
                .unwrap()
                .unwrap()
                .keys
                .is_empty()
        );
        confirm(&c, "a", "r1").unwrap();
        let batch = device_batch(&c, None).unwrap().unwrap();
        assert_eq!(batch.keys, ["original"]);
        let mut page: FeedbackDevices = serde_json::from_value(serde_json::json!({
            "group":"group","connected":true,"items":[
                {"seq":"1","key":"alias1","id":"r1","title":"duplicate","createdAt":"2026"},
                {"seq":"2","key":"alias2","id":"r2","title":"other","createdAt":"2026"}
            ]
        }))
        .unwrap();
        assert!(apply_device_page(&c, &batch, &page).unwrap());
        assert!(apply_device_page(&c, &batch, &page).is_err());
        let next = device_batch(&c, None).unwrap().unwrap();
        assert!(next.keys.is_empty());
        assert_eq!(next.after, 2);
        assert_eq!(list(&c).unwrap().len(), 2);
        assert!(
            !serde_json::to_string(&list(&c).unwrap())
                .unwrap()
                .contains("alias2")
        );
        page.removed = true;
        assert!(apply_device_page(&c, &next, &page).unwrap());
        assert_eq!(list(&c).unwrap().len(), 1);
        assert_eq!(key(&c, "a").unwrap().as_deref(), Some("original"));
        assert!(device_batch(&c, None).unwrap().is_none());
    }
    #[test]
    fn old_tracking_records_keep_their_receipt_and_allow_a_missing_description() {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE feedback_tracking (
                    local_id TEXT PRIMARY KEY,
                    tracking_key TEXT NOT NULL,
                    pending_fingerprint TEXT,
                    title TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    receipt_id TEXT
                );
                INSERT INTO feedback_tracking VALUES
                    ('local-id', 'key', NULL, 'title', '2026-11-28T00:00:00Z', 'receipt');",
            )
            .unwrap();

        assert_eq!(
            key(&connection, "local-id").unwrap().as_deref(),
            Some("key")
        );
        let row = list(&connection).unwrap().pop().unwrap();
        assert_eq!(row.id.as_deref(), Some("receipt"));
        assert_eq!(row.title, "title");
        assert_eq!(row.description, None);
        assert!(
            serde_json::to_value(row)
                .unwrap()
                .get("description")
                .is_none()
        );
    }
}
