//! Native transitions reuse the account-local row, never a URL supplied by a page.
use super::{CommandError, Database, Trace, Value, json, resolve_inner, visibility_skip};
use crate::infrastructure::database::account_session;
use crate::interface::queue_resolution::{self, Target};
use rusqlite::{Connection, params};
use tauri::Manager;

fn stale() -> CommandError {
    CommandError::new("stale_context", "播放队列已更新", false)
}

struct Binding {
    target: Target,
    revision: i64,
}

impl Binding {
    fn parse(payload: &Value) -> Result<Self, CommandError> {
        let track = &payload["track"];
        Ok(Self {
            target: Target {
                session: payload["accountSession"]
                    .as_str()
                    .ok_or_else(stale)?
                    .to_owned(),
                queue_id: track["queueId"].as_str().ok_or_else(stale)?.to_owned(),
                entry_id: track["queueEntryId"].as_str().ok_or_else(stale)?.to_owned(),
                binding_version: track["bindingVersion"].as_i64().ok_or_else(stale)?,
                prefetch: false,
            },
            revision: track["queueRevision"].as_i64().ok_or_else(stale)?,
        })
    }

    fn read(&self, c: &Connection) -> Result<Value, CommandError> {
        let t = &self.target;
        if account_session(c).map_err(CommandError::database)? != t.session {
            return Err(stale());
        }
        let raw:String=c.query_row("SELECT e.row_json FROM local_queue_entries e JOIN local_queue_head h ON h.singleton=1 WHERE h.queue_id=?1 AND e.entry_id=?2 AND e.binding_version=?3 AND h.revision>=?4",
        params![t.queue_id,t.entry_id,t.binding_version,self.revision], |r|r.get(0)).map_err(|_|stale())?;
        let row: Value = serde_json::from_str(&raw).map_err(|_| stale())?;
        if row["hidden"] == true {
            return Err(stale());
        }
        Ok(row)
    }

    fn finish(
        &self,
        c: &mut Connection,
        result: &mut Value,
        current: impl Fn() -> bool,
    ) -> Result<(), CommandError> {
        let t = &self.target;
        let tx = c.transaction().map_err(CommandError::database)?;
        let mut row = self.read(&tx)?;
        if !current() {
            return Err(stale());
        }
        result["entryId"] = json!(t.entry_id);
        if result["skip"] == true {
            return Ok(());
        }
        let track = &mut result["track"];
        let mut version = t.binding_version;
        if row["status"] != "ready" {
            version = version.checked_add(1).ok_or_else(stale)?;
            let mut saved = track.clone();
            if let Some(url) = saved["coverUrl"].as_str() {
                saved["coverUrl"] = json!(url.split(['?', '#']).next().unwrap_or_default());
            }
            row["track"] = saved;
            row["status"] = json!("ready");
            row["bindingVersion"] = json!(version);
            tx.execute("UPDATE local_queue_entries SET binding_status='ready',binding_version=?1,row_json=?2 WHERE entry_id=?3",params![version,row.to_string(),t.entry_id]).map_err(CommandError::database)?;
        }
        track["queueId"] = json!(t.queue_id);
        track["queueRevision"] = json!(self.revision);
        track["queueEntryId"] = json!(t.entry_id);
        track["bindingVersion"] = json!(version);
        track["bindingStatus"] = json!("ready");
        if !current() {
            return Err(stale());
        }
        tx.commit().map_err(CommandError::database)
    }
}

// Called only by the owner after the decoder accepts the prepared item.
// Keep the previous shuffle deck unless the owner supplies a newer one.
pub(super) fn confirm(
    tx: &Connection,
    payload: &Value,
    session: &str,
    position: f64,
) -> Result<(), CommandError> {
    let binding = Binding::parse(payload)?;
    let row = binding.read(tx)?;
    if row["track"]["id"] != payload["track"]["id"] || row["status"] != "ready" {
        return Err(stale());
    }
    let (stamp, raw): (String, String) = tx
        .query_row(
            "SELECT stamp,checkpoint FROM local_queue_head WHERE singleton=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(CommandError::database)?;
    let mut checkpoint: Value = serde_json::from_str(&raw).map_err(|_| stale())?;
    if !checkpoint.is_object() {
        return Err(stale());
    }
    checkpoint.as_object_mut().unwrap().remove("detached");
    checkpoint["current"] = json!(binding.target.entry_id);
    checkpoint["progressSeconds"] = json!(position);
    checkpoint["durationSeconds"] = payload["track"]["durationSeconds"].clone();
    checkpoint["nativeSession"] = json!(session);
    if let Some(shuffle) = payload.get("shuffleState").filter(|v| v.is_object()) {
        checkpoint["shuffleState"] = shuffle.clone();
    } else {
        checkpoint.as_object_mut().unwrap().remove("shuffleState");
    }
    tx.execute(
        "UPDATE local_queue_head SET stamp=?1,checkpoint=?2 WHERE singleton=1",
        params![
            crate::infrastructure::playback_queue::progress_stamp(&stamp),
            checkpoint.to_string()
        ],
    )
    .map_err(CommandError::database)?;
    Ok(())
}

pub(super) async fn transition(
    app: &tauri::AppHandle,
    mut payload: Value,
    current: impl Fn() -> bool + Sync,
    trace: &mut Option<Trace>,
) -> Result<Value, CommandError> {
    if payload["track"].get("queueEntryId").is_none() {
        return resolve_inner(app, payload, current, trace).await;
    }
    let binding = Binding::parse(&payload)?;
    let db = app.state::<Database>();
    let read = || {
        let c = db.0.lock().map_err(CommandError::database)?;
        binding.read(&c)
    };
    let row = read()?;
    if !current() {
        return Err(stale());
    }
    let incoming_bounds = payload["track"].get("bounds").cloned();
    let incoming_imported_entry = payload["track"].get("importedEntry").cloned();
    let incoming_source_meta = payload["track"].get("importedSourceMetadata").cloned();
    let skip = || Ok(visibility_skip(&binding.target.entry_id));
    payload["track"] = if row["status"] == "ready" {
        row["track"].clone()
    } else {
        if payload["offlineOnly"] == true {
            return skip();
        }
        let answer = match queue_resolution::resolve(app, &binding.target).await {
            Ok(value) => value,
            Err(error) if error.code == "source_unavailable" => return skip(),
            Err(error) => return Err(error),
        };
        if !answer["track"].is_object() {
            return skip();
        }
        answer["track"].clone()
    };
    if let Some(bounds) = incoming_bounds
        && bounds.is_object()
        && payload["track"].get("bounds").is_none()
    {
        payload["track"]["bounds"] = bounds;
    }
    if let Some(entry) = incoming_imported_entry
        && entry.is_object()
        && payload["track"].get("importedEntry").is_none()
    {
        payload["track"]["importedEntry"] = entry;
    }
    if let Some(meta) = incoming_source_meta
        && meta.is_object()
        && payload["track"].get("importedSourceMetadata").is_none()
    {
        payload["track"]["importedSourceMetadata"] = meta;
    }
    read()?;
    let mut result = resolve_inner(app, payload, &current, trace).await?;
    let mut c = db.0.lock().map_err(CommandError::database)?;
    binding.finish(&mut c, &mut result, current)?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::playback_queue::{Commit, commit, read};
    #[test]
    fn transitions_bind_without_page_and_stale_requests_cannot_change_checkpoint() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/native-occurrences.json"
        ))
        .unwrap();
        let mut c = Connection::open_in_memory().unwrap();
        let session = account_session(&c).unwrap();
        let entries:Vec<_>=fixture["order"].as_array().unwrap().iter().map(|id|json!({"queueEntryId":id,"sourceEntryId":id,"bindingVersion":0,"status":"pending"})).collect();
        let doc =
            json!({"queueId":"fixture","managed":true,"sources":{},"revision":7,"entries":entries});
        commit(
            &mut c,
            &session,
            Commit {
                document: Some(doc.clone()),
                checkpoint: json!({}),
                legacy: None,
                expected: None,
            },
        )
        .unwrap()
        .unwrap();
        for (i, id) in fixture["order"].as_array().unwrap().iter().enumerate() {
            let binding=Binding::parse(&json!({"accountSession":session,"track":{"queueId":"fixture","queueRevision":7,"queueEntryId":id,"bindingVersion":0}})).unwrap();
            let mut result = json!({"position":20,"track":{"id":fixture["media"][i],"coverUrl":"https://example.org/a?temporary"}});
            assert!(binding.finish(&mut c, &mut result, || false).is_err());
            binding.finish(&mut c, &mut result, || true).unwrap();
            assert_eq!(result["track"]["queueEntryId"], *id);
            assert_eq!(result["track"]["bindingVersion"], 1);
            assert!(binding.finish(&mut c, &mut result, || true).is_err());
            let old = read(&c, false).unwrap();
            assert_ne!(old["checkpoint"]["current"], *id);
            let history = &fixture["order"].as_array().unwrap()[..=i];
            let deck =
                json!({"version":1,"history":history,"cursor":i,"played":history,"remaining":[]});
            let mut slot = Some(
                json!({"ticket":"renew","track":result["track"],"accountSession":session,"record":false}),
            );
            let ack =
                json!({"ticket":"renew","owner":"native","position":20.0,"shuffleState":deck});
            let media = result["track"]["id"].as_str().unwrap();
            assert!(super::super::accept(&mut c, &mut slot, &session, media, &ack).unwrap());
            assert!(!super::super::accept(&mut c, &mut slot, &session, media, &ack).unwrap());
            let state = read(&c, false).unwrap();
            assert_ne!(state["stamp"], old["stamp"]);
            assert_eq!(state["checkpoint"]["shuffleState"], deck);
            assert!(
                commit(
                    &mut c,
                    &session,
                    Commit {
                        expected: Some(old["stamp"].as_str().unwrap().into()),
                        document: None,
                        checkpoint: old["checkpoint"].clone(),
                        legacy: None
                    }
                )
                .unwrap()
                .is_none()
            );
            assert_eq!(state["checkpoint"]["current"], *id);
            assert_eq!(state["checkpoint"]["shuffleState"]["history"][i], *id);
            commit(
                &mut c,
                &session,
                Commit {
                    expected: Some(state["stamp"].as_str().unwrap().to_owned()),
                    document: None,
                    checkpoint: json!({"nativeSession":"native","current":id,"progressSeconds":22}),
                    legacy: None,
                },
            )
            .unwrap()
            .unwrap();
            assert_eq!(read(&c, false).unwrap()["checkpoint"]["shuffleState"], deck);
            assert_eq!(
                state["document"]["entries"][i]["track"]["coverUrl"],
                "https://example.org/a"
            );
        }
        let prior = read(&c, false).unwrap();
        commit(
            &mut c,
            &session,
            Commit {
                document: Some(doc),
                checkpoint: prior["checkpoint"].clone(),
                expected: Some(prior["stamp"].as_str().unwrap().to_owned()),
                legacy: None,
            },
        )
        .unwrap()
        .unwrap();
        let restored = read(&c, false).unwrap();
        assert_eq!(
            restored["document"]["entries"],
            prior["document"]["entries"]
        );

        // Disabling shuffle (omitted or null shuffleState) clears stale checkpoint.shuffleState.
        let active_id = fixture["order"][0].as_str().unwrap();
        let active_media = fixture["media"][0].as_str().unwrap();
        let active_track = json!({"id":active_media,"queueId":"fixture","queueRevision":7,"queueEntryId":active_id,"bindingVersion":1,"durationSeconds":180});
        let deck = json!({"version":1,"history":[active_id],"cursor":0,"played":[active_id],"remaining":[]});
        let mut slot = Some(
            json!({"ticket":"on","track":active_track,"accountSession":session,"record":false}),
        );
        assert!(
            super::super::accept(
                &mut c,
                &mut slot,
                &session,
                active_media,
                &json!({"ticket":"on","owner":"native","position":10.0,"shuffleState":deck})
            )
            .unwrap()
        );
        assert_eq!(read(&c, false).unwrap()["checkpoint"]["shuffleState"], deck);
        let mut slot = Some(
            json!({"ticket":"off","track":active_track,"accountSession":session,"record":false}),
        );
        assert!(
            super::super::accept(
                &mut c,
                &mut slot,
                &session,
                active_media,
                &json!({"ticket":"off","owner":"native","position":15.0})
            )
            .unwrap()
        );
        assert!(
            read(&c, false).unwrap()["checkpoint"]
                .get("shuffleState")
                .is_none()
        );
    }
}
