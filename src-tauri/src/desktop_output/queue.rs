//! One committed mirror. A partial page stream is never playable.
use super::*;
use crate::playback_core::{
    LcgRng, PlaybackBounds, SHUFFLE_SNAPSHOT_VERSION, ShuffleDeck, ShuffleItem, ShuffleSnapshot,
    TrackPresentation, ordered_queue_target,
};

const QUEUE_BINDING_FIELDS: [&str; 7] = [
    "queueEntryId",
    "queueId",
    "queueRevision",
    "bindingVersion",
    "bindingStatus",
    "checkpointBinding",
    "bounds",
];

const PRESENTATION_FIELDS: [&str; 8] = [
    "title",
    "displayTitle",
    "artist",
    "album",
    "coverUrl",
    "importedEntry",
    "importedSourceMetadata",
    "titleOverridden",
];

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

pub(super) fn presentation_from_value(track: &Value) -> TrackPresentation {
    TrackPresentation {
        title: track["title"].as_str().unwrap_or_default().to_owned(),
        display_title: track["displayTitle"].as_str().map(str::to_owned),
        artist: track["artist"].as_str().unwrap_or_default().to_owned(),
        album: track["album"].as_str().map(str::to_owned),
        cover_url: track["coverUrl"].as_str().map(str::to_owned),
        imported_catalog: track["importedSourceMetadata"].is_object()
            || track["importedEntry"].is_object(),
        title_overridden: track["titleOverridden"].as_bool() == Some(true),
    }
}

pub(super) fn bounds_from_value(row: &Value) -> Option<PlaybackBounds> {
    let bounds = row.get("bounds")?.as_object()?;
    let intro_ms = bounds
        .get("introSeconds")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v > 0.)
        .map_or(0, |v| (v * 1000.0).round() as u64);
    let end_ms = bounds
        .get("endSeconds")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v > 0.)
        .map(|v| (v * 1000.0).round() as u64);
    (intro_ms > 0 || end_ms.is_some()).then_some(PlaybackBounds::new(intro_ms, end_ms))
}

fn copy_presentation(dst: &mut Value, src: &Value) {
    let Some(dst_obj) = dst.as_object_mut() else {
        return;
    };
    let Some(src_obj) = src.as_object() else {
        return;
    };
    for field in PRESENTATION_FIELDS {
        if let Some(value) = src_obj.get(field) {
            dst_obj.insert(field.to_owned(), value.clone());
        } else {
            dst_obj.remove(field);
        }
    }
}

/// Merge queue binding fields from `row` into `track` without clobbering
/// `importedPresentation` or user-edited metadata (`D-02`).
pub(super) fn merge_queue_binding(track: &mut Value, row: &Value) {
    let track_pres = presentation_from_value(track);
    let row_pres = presentation_from_value(row);
    if let (Some(track_obj), Some(row_obj)) = (track.as_object_mut(), row.as_object()) {
        for field in QUEUE_BINDING_FIELDS {
            if let Some(value) = row_obj.get(field)
                && track_obj.get(field).is_none_or(Value::is_null)
            {
                track_obj.insert(field.to_owned(), value.clone());
            }
        }
    }
    // Preserve protected catalog/user-edited presentation from the queue row if
    // the freshly resolved audio track lost it during binding resolution.
    if row_pres.is_protected() && !track_pres.is_protected() {
        copy_presentation(track, row);
    }
}

/// Synchronize authoritative display metadata from a refreshed queue row or
/// metadata update into `target`. Returns `true` when any display field changed (`L-08`).
pub(super) fn sync_track_presentation(target: &mut Value, incoming: &Value) -> bool {
    let current_pres = presentation_from_value(target);
    let incoming_pres = presentation_from_value(incoming);
    // Never downgrade a protected imported catalog presentation to raw video metadata.
    if current_pres.imported_catalog
        && !incoming_pres.imported_catalog
        && !incoming_pres.title_overridden
    {
        return false;
    }
    let Some(dst) = target.as_object_mut() else {
        return false;
    };
    let Some(src) = incoming.as_object() else {
        return false;
    };
    let mut changed = false;
    for field in PRESENTATION_FIELDS {
        let Some(next) = src.get(field) else {
            continue;
        };
        if matches!(field, "title" | "displayTitle")
            && next.as_str().is_some_and(|s| s.trim().is_empty())
        {
            continue;
        }
        if dst.get(field) != Some(next) {
            dst.insert(field.to_owned(), next.clone());
            changed = true;
        }
    }
    changed
}

fn parse_shuffle_snapshot(value: &Value) -> Option<ShuffleSnapshot> {
    let obj = value.as_object()?;
    let version = obj
        .get("version")
        .and_then(Value::as_u64)
        .map_or(SHUFFLE_SNAPSHOT_VERSION, |v| v as u32);
    let string_vec = |key: &str| -> Vec<String> {
        obj.get(key)
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default()
    };
    let cursor = obj.get("cursor").and_then(Value::as_i64).unwrap_or(-1) as i32;
    Some(ShuffleSnapshot {
        version,
        remaining: string_vec("remaining"),
        played: string_vec("played"),
        history: string_vec("history"),
        cursor,
    })
}

fn random_seed() -> u64 {
    let bytes = uuid::Uuid::new_v4().as_u128();
    (bytes as u64) ^ ((bytes >> 64) as u64)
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
    // sees the new bindingVersion. Keep the occurrence, bounds, and protected
    // catalog presentation; never match by song (`D-02`).
    pub fn adopt_binding(&mut self, t: &Value) {
        if t["queueEntryId"].is_string()
            && let Some(row) = self.rows.iter_mut().find(|r| key(r) == key(t))
            && row["queueId"] == t["queueId"]
            && row["bindingVersion"].as_u64() <= t["bindingVersion"].as_u64()
        {
            let row_pres = presentation_from_value(row);
            let incoming_pres = presentation_from_value(t);
            let preserved = row.clone();
            let bounds = row["bounds"].clone();
            let checkpoint_binding = row["checkpointBinding"].clone();
            *row = t.clone();
            row["bounds"] = bounds;
            if !checkpoint_binding.is_null() {
                row["checkpointBinding"] = checkpoint_binding;
            }
            if row_pres.is_protected() && !incoming_pres.title_overridden {
                copy_presentation(row, &preserved);
            }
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
    pub fn choose(&self, t: &Value, direction: i32, natural: bool) -> Value {
        self.choose_with_seed(t, direction, natural, random_seed())
    }
    pub(super) fn choose_with_seed(
        &self,
        t: &Value,
        direction: i32,
        natural: bool,
        seed: u64,
    ) -> Value {
        let h = &self.header;
        let current = self.row(t).map(key).unwrap_or_else(|| key(t));
        let priority = if direction == 0 || (natural && h["repeatMode"] == "one") {
            Some(current.to_owned())
        } else if direction > 0 {
            h["playNextEntries"].as_array().and_then(|q| {
                q.iter()
                    .filter_map(|r| r["id"].as_str())
                    .find(|id| self.rows.iter().any(|r| key(r) == *id))
                    .map(str::to_owned)
            })
        } else {
            None
        };
        let items: Vec<ShuffleItem> = self
            .rows
            .iter()
            .map(|r| ShuffleItem {
                id: key(r).to_owned(),
                artist: r["artist"].as_str().unwrap_or_default().to_owned(),
                bvid: r["source"]["bvid"].as_str().unwrap_or_default().to_owned(),
            })
            .collect();
        let mut answer = if h["shuffled"] == true {
            let mut deck = ShuffleDeck::new();
            if let Some(snapshot) = parse_shuffle_snapshot(&h["shuffleState"]) {
                deck.restore(&snapshot);
            }
            let mut rng = LcgRng::new(seed);
            let target =
                priority.or_else(|| deck.target(&items, current, direction, None, &mut rng));
            if let Some(id) = target {
                deck.observe(&items, &id, &mut rng);
                json!({"id": id, "deck": deck.snapshot()})
            } else {
                json!({})
            }
        } else {
            let order: Vec<&str> = h["entryOrder"]
                .as_array()
                .map(|arr| arr.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            let visible: Vec<&str> = items.iter().map(|item| item.id.as_str()).collect();
            let wrap = !natural || h["repeatMode"] == "all";
            let target = priority
                .or_else(|| ordered_queue_target(&order, &visible, current, direction, wrap));
            target.map_or_else(|| json!({}), |id| json!({"id": id}))
        };
        if let Some(r) = self.rows.iter().find(|r| answer["id"] == key(r)) {
            let mut input = self.resolution_policy();
            input["track"] = r.clone();
            input["restart"] = json!(current == key(r));
            answer["input"] = input;
        }
        answer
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

#[test]
fn choose_delegates_to_playback_core_for_ordered_play_next_and_shuffle() {
    let mut q = Queue {
        header: json!({
            "repeatMode": "all",
            "shuffled": false,
            "entryOrder": ["e1", "e2", "e3"],
            "playNextEntries": [{"id": "e3", "ticket": 1}]
        }),
        rows: vec![
            json!({"id": "t1", "queueEntryId": "e1", "artist": "A", "source": {"bvid": "BV1"}}),
            json!({"id": "t2", "queueEntryId": "e2", "artist": "B", "source": {"bvid": "BV2"}}),
            json!({"id": "t3", "queueEntryId": "e3", "artist": "C", "source": {"bvid": "BV3"}}),
        ],
        stage: None,
    };
    let current = q.rows[0].clone();
    // Play-next takes priority over sequential order.
    let ans = q.choose_with_seed(&current, 1, false, 42);
    assert_eq!(ans["id"], "e3");
    assert_eq!(ans["input"]["track"]["queueEntryId"], "e3");

    // Without play-next, sequential advance follows entryOrder and wraps on RepeatAll.
    q.header["playNextEntries"] = json!([]);
    assert_eq!(q.choose_with_seed(&q.rows[2], 1, true, 42)["id"], "e1");
    q.header["repeatMode"] = json!("off");
    assert!(q.choose_with_seed(&q.rows[2], 1, true, 42)["id"].is_null());
    // RepeatOne replays current on natural end.
    q.header["repeatMode"] = json!("one");
    let repeat_one = q.choose_with_seed(&q.rows[1], 1, true, 42);
    assert_eq!(repeat_one["id"], "e2");
    assert_eq!(repeat_one["input"]["restart"], true);

    // Shuffle uses playback_core::ShuffleDeck deterministically and returns a snapshot deck.
    q.header["shuffled"] = json!(true);
    q.header["repeatMode"] = json!("all");
    let shuffled = q.choose_with_seed(&q.rows[0], 1, false, 12345);
    assert!(shuffled["id"].is_string());
    assert_ne!(shuffled["id"], "e1");
    assert_eq!(shuffled["deck"]["version"], 1);
    assert_eq!(shuffled["deck"]["history"][0], "e1");
    assert_eq!(shuffled["deck"]["history"][1], shuffled["id"]);
}

#[test]
fn adopt_and_merge_binding_preserve_imported_presentation_and_bounds() {
    let mut q = Queue {
        header: json!({}),
        rows: vec![json!({
            "id": "bili:BV1:1",
            "queueId": "q1",
            "queueEntryId": "entry-1",
            "queueRevision": 3,
            "bindingVersion": 1,
            "bindingStatus": "ready",
            "title": "Catalog Song",
            "displayTitle": "Catalog Song",
            "artist": "Catalog Artist",
            "album": "Catalog Album",
            "coverUrl": "https://cdn.example/catalog.jpg",
            "importedSourceMetadata": {
                "title": "Raw Bili Video",
                "artist": "UP Name"
            },
            "bounds": {"introSeconds": 5, "endSeconds": 120},
            "checkpointBinding": {"queueEntryId": "entry-1", "queueRevision": 3}
        })],
        stage: None,
    };

    // Refreshed audio binding carries raw Bilibili video metadata without importedSourceMetadata.
    let mut incoming = json!({
        "id": "bili:BV1:2",
        "queueId": "q1",
        "queueEntryId": "entry-1",
        "bindingVersion": 2,
        "title": "Raw Bili Video P2",
        "artist": "UP Name",
        "coverUrl": "https://cdn.example/raw.jpg"
    });
    q.adopt_binding(&incoming);
    assert_eq!(q.rows[0]["id"], "bili:BV1:2");
    assert_eq!(q.rows[0]["title"], "Catalog Song");
    assert_eq!(q.rows[0]["artist"], "Catalog Artist");
    assert_eq!(q.rows[0]["coverUrl"], "https://cdn.example/catalog.jpg");
    assert_eq!(q.rows[0]["bounds"]["endSeconds"], 120);
    assert_eq!(q.rows[0]["checkpointBinding"]["queueEntryId"], "entry-1");

    // Merging row binding into a track missing queueEntryId preserves track's importedPresentation
    // AND backfills missing binding fields without replacing track wholesale.
    let mut track_with_catalog = json!({
        "id": "bili:BV1:2",
        "title": "My Imported Title",
        "artist": "My Imported Artist",
        "coverUrl": "https://cdn.example/my-cover.jpg",
        "importedSourceMetadata": {"title": "Raw"}
    });
    let stripped_row = json!({
        "id": "bili:BV1:2",
        "queueId": "q1",
        "queueEntryId": "entry-1",
        "bindingVersion": 2,
        "title": "Raw Video Title",
        "artist": "Raw Uploader",
        "bounds": {"introSeconds": 10, "endSeconds": 200}
    });
    merge_queue_binding(&mut track_with_catalog, &stripped_row);
    assert_eq!(track_with_catalog["queueEntryId"], "entry-1");
    assert_eq!(track_with_catalog["bounds"]["endSeconds"], 200);
    assert_eq!(track_with_catalog["title"], "My Imported Title");
    assert_eq!(track_with_catalog["artist"], "My Imported Artist");

    // Conversely, if incoming resolved track lost importedPresentation while row retains it,
    // merge_queue_binding restores the protected presentation from row.
    incoming["queueEntryId"] = Value::Null;
    merge_queue_binding(&mut incoming, &q.rows[0]);
    assert_eq!(incoming["queueEntryId"], "entry-1");
    assert_eq!(incoming["title"], "Catalog Song");
    assert_eq!(incoming["artist"], "Catalog Artist");
}

#[test]
fn sync_track_presentation_applies_edits_without_downgrading_imported_catalog() {
    let mut current = json!({
        "id": "bili:BV1:1",
        "title": "Catalog Song",
        "artist": "Catalog Artist",
        "importedSourceMetadata": {"title": "Raw"}
    });
    // Raw unedited row must not clobber imported catalog metadata.
    assert!(!sync_track_presentation(
        &mut current,
        &json!({"id": "bili:BV1:1", "title": "Raw", "artist": "UP"})
    ));
    assert_eq!(current["title"], "Catalog Song");

    // Explicit user metadata edit (`titleOverridden: true`) updates immediately.
    assert!(sync_track_presentation(
        &mut current,
        &json!({
            "id": "bili:BV1:1",
            "title": "User Edited Title",
            "artist": "User Edited Artist",
            "coverUrl": "https://cdn.example/edited.jpg",
            "titleOverridden": true
        })
    ));
    assert_eq!(current["title"], "User Edited Title");
    assert_eq!(current["artist"], "User Edited Artist");
    assert_eq!(current["coverUrl"], "https://cdn.example/edited.jpg");
}
