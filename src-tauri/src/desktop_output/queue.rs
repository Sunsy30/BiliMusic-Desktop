//! One committed mirror. A partial page stream is never playable.
use super::*;
#[derive(Default)]
pub(super) struct Queue {
    pub header: Value,
    pub rows: Vec<Value>,
    stage: Option<(String, u64, usize, Vec<Value>)>,
}
pub(super) fn key(t: &Value) -> &str {
    t["queueEntryId"]
        .as_str()
        .or_else(|| t["id"].as_str())
        .unwrap_or("")
}
impl Queue {
    pub fn complete_for(&self, account: &str, document: &str) -> bool {
        self.stage.is_none()
            && self.header["owner"] == document
            && self.header["accountSession"] == account
            && !self.rows.is_empty()
    }
    pub fn page_for(
        &mut self,
        mut p: Value,
        live: impl FnOnce(&str) -> bool,
    ) -> Result<bool, String> {
        let owner = p["owner"].as_str().ok_or("缺少来源")?.to_owned();
        if !live(&owner) {
            return Err("队列页面已关闭".into());
        }
        let rev = p["version"].as_u64().ok_or("缺少版本")?;
        let rows = p["tracks"].as_array_mut().ok_or("缺少条目")?;
        if rows.len() > 512 {
            return Err("分页过大".into());
        }
        let rows = std::mem::take(rows);
        let offset = p["pageOffset"].as_u64().unwrap_or(0) as usize;
        let total = p["pageTotal"].as_u64().map_or(rows.len(), |v| v as usize);
        if self.header["owner"] == owner && self.header["version"].as_u64().unwrap_or(0) >= rev {
            return Ok(false);
        }
        if offset == 0 {
            if self
                .stage
                .as_ref()
                .is_some_and(|(o, v, _, _)| o == &owner && *v > rev)
            {
                return Ok(false);
            }
            self.stage = Some((owner.clone(), rev, total, vec![]))
        }
        let (o, v, n, buf) = self.stage.as_mut().ok_or("缺少首页")?;
        if o != &owner
            || *v != rev
            || *n != total
            || offset != buf.len()
            || offset + rows.len() > total
        {
            return Err("队列版本或页序不一致".into());
        }
        buf.extend(rows);
        if buf.len() != total {
            return Ok(false);
        }
        self.rows = std::mem::take(buf);
        self.stage = None;
        p.as_object_mut().unwrap().remove("tracks");
        self.header = p;
        Ok(true)
    }
    pub fn row(&self, current: &Value) -> Option<&Value> {
        self.rows
            .iter()
            .find(|r| key(r) == key(current))
            .or_else(|| {
                self.rows.iter().find(|r| {
                    r["queueEntryId"] == self.header["currentQueueEntryId"]
                        && r["id"] == current["id"]
                })
            })
    }
    // Managed bindings can be filled during resolution, before the page
    // sees the new bindingVersion. Keep the occurrence, never match by song.
    pub fn adopt_binding(&mut self, t: &Value) {
        if t["queueEntryId"].is_string()
            && let Some(row) = self.rows.iter_mut().find(|r| key(r) == key(t))
            && row["queueId"] == t["queueId"]
            && row["bindingVersion"].as_u64() <= t["bindingVersion"].as_u64()
        {
            let bounds = row["bounds"].clone();
            *row = t.clone();
            row["bounds"] = bounds;
        }
    }
    pub fn confirmed(&mut self, t: &Value, deck: &Value) {
        let id = key(t);
        if let Some(q) = self.header["playNextEntries"].as_array_mut() {
            q.retain(|e| e["id"] != id)
        }
        if deck.is_object() {
            self.header["shuffleState"] = deck.clone();
        }
    }
    // The resolver input and its invalidation key share one allow-list.
    pub(super) fn resolution_policy(&self) -> Value {
        let h = &self.header;
        let mut input = json!({});
        for k in [
            "accountSession",
            "entryOrigins",
            "autoResume",
            "resumeThresholdSeconds",
            "collectionPlayback",
            "collectionRef",
            "offlineOnly",
        ] {
            if let Some(value) = h.get(k) {
                input[k] = value.clone()
            }
        }
        input
    }
    pub async fn choose(
        &self,
        app: &AppHandle,
        t: &Value,
        direction: i32,
        natural: bool,
    ) -> Result<Value, String> {
        let h = &self.header;
        let current = self.row(t).map(key).unwrap_or_else(|| key(t));
        let priority = if direction == 0 || (natural && h["repeatMode"] == "one") {
            Some(current)
        } else if direction > 0 {
            h["playNextEntries"].as_array().and_then(|q| {
                q.iter()
                    .filter_map(|r| r["id"].as_str())
                    .find(|id| self.rows.iter().any(|r| key(r) == *id))
            })
        } else {
            None
        };
        let items:Vec<_>=self.rows.iter().map(|r|json!({"id":key(r),"artist":r["artist"].as_str().unwrap_or(""),"bvid":r["source"]["bvid"].as_str().unwrap_or("")})).collect();
        let mut answer=device::call(app,&json!({"action":"target","current":current,"items":items,"direction":direction,"priority":priority,"order":h["entryOrder"],"shuffled":h["shuffled"],"shuffleState":h["shuffleState"],"wrap":!natural||h["repeatMode"]=="all"})).await?;
        if let Some(r) = self.rows.iter().find(|r| answer["id"] == key(r)) {
            let mut input = self.resolution_policy();
            input["track"] = r.clone();
            input["restart"] = json!(current == key(r));
            answer["input"] = input;
        }
        Ok(answer)
    }
}
#[test]
fn atomic_queue_mirror() {
    let mut q = Queue::default();
    let page = |offset, version| json!({"owner":"a","version":version,"tracks":[{"id":offset}],"pageOffset":offset,"pageTotal":2});
    assert!(!q.page_for(page(0, 1), |_| true).unwrap());
    assert!(q.rows.is_empty());
    assert!(q.page_for(page(1, 2), |_| true).is_err());
    assert!(q.page_for(page(1, 1), |_| true).unwrap());
    assert!(!q.page_for(page(0, 1), |_| true).unwrap());
    assert_eq!(q.rows.len(), 2);
}

#[test]
fn retired_document_cannot_reset_staging_or_publish() {
    let mut q = Queue::default();
    let page = |owner: &str, version, offset, total, id: &str| json!({"owner":owner,"version":version,"pageOffset":offset,"pageTotal":total,"tracks":[{"id":id}]});
    let new = |s: &str| s == "new";
    assert!(q.page_for(page("old", 1, 0, 1, "B"), |_| true).unwrap());
    assert!(!q.page_for(page("new", 1, 0, 2, "A"), new).unwrap());
    for (i, n) in [(0, 2), (1, 2), (0, 1)] {
        assert!(q.page_for(page("old", 3, i, n, "B"), new).is_err())
    }
    assert_eq!(key(&q.rows[0]), "B");
    assert!(q.page_for(page("new", 1, 1, 2, "C"), new).unwrap());
    assert!(q.page_for(page("old", 4, 0, 1, "B"), new).is_err());
    assert_eq!(key(&q.rows[1]), "C");
}
