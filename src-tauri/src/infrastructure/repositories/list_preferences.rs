//! Small per-list view preferences. No materialized song ordering is uploaded.
use crate::sync::model::{Snapshot, text};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
pub const COLLECTION_ROOT_ENTITY: &str = "collectionFolder:";
pub fn valid_local_rule(rule: &str) -> bool {
    valid_rule(rule) || matches!(rule, "plays:asc" | "plays:desc")
}
pub fn valid_local_entity(entity: &str) -> bool {
    if entity.len() > 256 || entity.contains('\0') {
        return false;
    }
    if entity == COLLECTION_ROOT_ENTITY || matches!(entity, "view:favorites" | "view:saved") {
        return true;
    }
    let Some((kind, id)) = entity.split_once(':') else {
        return false;
    };
    if id.is_empty() {
        return false;
    }
    match kind {
        "playlist" | "collectionFolder" => true,
        "linkedFolder" => id.parse::<i64>().is_ok_and(|n| n.to_string() == id),
        "collection" => crate::infrastructure::repositories::collections::valid_reference(id),
        _ => false,
    }
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Preference {
    pub entity: String,
    pub display_rank: Option<String>,
    pub sort_rule: Option<String>,
}
pub use crate::domain::list_preferences::{valid_rank, valid_rule};
pub fn init(c: &Connection) -> rusqlite::Result<()> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS list_preferences(entity TEXT PRIMARY KEY,display_rank TEXT,sort_rule TEXT);")?;
    let legacy_root = c
        .query_row(
            "SELECT sort_rule FROM list_preferences WHERE entity=?1",
            [COLLECTION_ROOT_ENTITY],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten();
    if let Some(rule) = legacy_root.filter(|rule| valid_local_rule(rule)) {
        c.execute(
            "INSERT INTO sync_info(key,value) VALUES(?1,?2) ON CONFLICT(key) DO NOTHING",
            params![format!("local-sort:{COLLECTION_ROOT_ENTITY}"), rule],
        )?;
    }
    c.execute(
        "DELETE FROM list_preferences WHERE entity=?1",
        [COLLECTION_ROOT_ENTITY],
    )?;
    Ok(())
}

pub fn read(c: &Connection) -> Result<serde_json::Value, String> {
    let mut q = c
        .prepare("SELECT entity,display_rank,sort_rule FROM list_preferences")
        .map_err(|e| e.to_string())?;
    let mut rows = q
        .query_map([], |r| {
            Ok(Preference {
                entity: r.get(0)?,
                display_rank: r.get(1)?,
                sort_rule: r.get(2)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    rows.retain(|row| row.entity != COLLECTION_ROOT_ENTITY);
    let mut dates = BTreeMap::new();
    let mut q=c.prepare("SELECT substr(key,18),CAST(value AS INTEGER) FROM sync_info WHERE key LIKE 'source-published:%'").map_err(|e|e.to_string())?;
    for row in q
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u64>(1)?)))
        .map_err(|e| e.to_string())?
    {
        let (key, value) = row.map_err(|e| e.to_string())?;
        if value > 0 {
            dates.insert(key, value);
        }
    }
    let mut play_counts = BTreeMap::new();
    let mut q = c.prepare("SELECT substr(key,14),CAST(value AS INTEGER) FROM sync_info WHERE key LIKE 'source-plays:%'").map_err(|e|e.to_string())?;
    for row in q
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u64>(1)?)))
        .map_err(|e| e.to_string())?
    {
        let (id, value) = row.map_err(|e| e.to_string())?;
        play_counts.insert(id, value);
    }
    // New view-only rules stay local: older clients validate synchronized rule
    // names strictly. A play-count preference must not make their sync fail.
    let mut q = c
        .prepare("SELECT substr(key,12),value FROM sync_info WHERE key LIKE 'local-sort:%'")
        .map_err(|e| e.to_string())?;
    for row in q
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?
    {
        let (entity, rule) = row.map_err(|e| e.to_string())?;
        if let Some(row) = rows.iter_mut().find(|row| row.entity == entity) {
            row.sort_rule = Some(rule);
        } else {
            rows.push(Preference {
                entity,
                display_rank: None,
                sort_rule: Some(rule),
            });
        }
    }
    Ok(serde_json::json!({"preferences":rows,"dates":dates,"playCounts":play_counts}))
}
fn entity_exists(c: &Connection, entity: &str) -> Result<bool, String> {
    let Some((kind, id)) = entity.split_once(':') else {
        return Ok(false);
    };
    let sql = match kind {
        "playlist" => "SELECT EXISTS(SELECT 1 FROM playlists WHERE id=?1)",
        "linkedFolder" => {
            "SELECT EXISTS(SELECT 1 FROM linked_bili_folders WHERE folder_id=CAST(?1 AS INTEGER) AND CAST(folder_id AS TEXT)=?1)"
        }
        "collectionFolder" => "SELECT EXISTS(SELECT 1 FROM collection_folders WHERE id=?1)",
        "collection" => "SELECT EXISTS(SELECT 1 FROM collections WHERE bvid=?1)",
        _ => return Ok(false),
    };
    c.query_row(sql, [id], |r| r.get(0))
        .map_err(|e| e.to_string())
}
#[cfg(test)]
pub fn save(c: &Connection, changes: &[Preference]) -> Result<(), String> {
    save_scoped(c, changes, None)
}
pub fn save_scoped(
    c: &Connection,
    changes: &[Preference],
    expected_account_session: Option<&str>,
) -> Result<(), String> {
    let tx = c.unchecked_transaction().map_err(|e| e.to_string())?;
    if let Some(expected) = expected_account_session {
        let current =
            crate::infrastructure::database::account_session(&tx).map_err(|e| e.to_string())?;
        if current != expected {
            return Err("ACCOUNT_SESSION_EXPIRED".into());
        }
    }
    if changes.len() > 3000 {
        return Err("一次整理的项目过多".into());
    }
    save_in_transaction(&tx, changes)?;
    tx.commit().map_err(|e| e.to_string())
}

pub(super) fn save_in_transaction(c: &Connection, changes: &[Preference]) -> Result<(), String> {
    for row in changes {
        let root_rule = row.entity == COLLECTION_ROOT_ENTITY
            && row.display_rank.is_none()
            && row.sort_rule.is_some();
        let local_collection_rule = row.display_rank.is_none()
            && row.sort_rule.is_some()
            && row
                .entity
                .strip_prefix("collection:")
                .is_some_and(crate::infrastructure::repositories::collections::valid_reference);
        if !root_rule
            && !local_collection_rule
            && !matches!(row.entity.as_str(), "view:favorites" | "view:saved")
            && !entity_exists(c, &row.entity)?
        {
            return Err("收藏已被删除，请刷新列表后重试".into());
        }
        let play_sort = matches!(row.sort_rule.as_deref(), Some("plays:asc" | "plays:desc"));
        if row.display_rank.as_ref().is_some_and(|s| !valid_rank(s))
            || row.sort_rule.as_ref().is_some_and(|s| !valid_rule(s)) && !play_sort
        {
            return Err("排序设置无效".into());
        }
        if root_rule {
            let local_key = format!("local-sort:{}", row.entity);
            c.execute(
                "INSERT INTO sync_info(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                params![local_key, row.sort_rule],
            )
            .map_err(|e| e.to_string())?;
            c.execute(
                "DELETE FROM list_preferences WHERE entity=?1",
                [COLLECTION_ROOT_ENTITY],
            )
            .map_err(|e| e.to_string())?;
            continue;
        }
        let local_key = format!("local-sort:{}", row.entity);
        if play_sort {
            c.execute("INSERT INTO sync_info(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![local_key,row.sort_rule]).map_err(|e|e.to_string())?;
        } else if row.sort_rule.is_some() {
            c.execute("DELETE FROM sync_info WHERE key=?1", [&local_key])
                .map_err(|e| e.to_string())?;
        }
        let sync_rule = if play_sort {
            None
        } else {
            row.sort_rule.as_ref()
        };
        c.execute("INSERT INTO list_preferences(entity,display_rank,sort_rule) VALUES(?1,?2,?3) ON CONFLICT(entity) DO UPDATE SET display_rank=COALESCE(excluded.display_rank,display_rank),sort_rule=COALESCE(excluded.sort_rule,sort_rule)",params![row.entity,row.display_rank,sync_rule]).map_err(|e|e.to_string())?;
    }
    Ok(())
}

pub fn export(c: &Connection, snapshot: &mut Snapshot) -> Result<(), String> {
    let mut q = c
        .prepare("SELECT entity,display_rank,sort_rule FROM list_preferences")
        .map_err(|e| e.to_string())?;
    for row in q
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })
        .map_err(|e| e.to_string())?
    {
        let (id, rank, rule) = row.map_err(|e| e.to_string())?;
        if id == COLLECTION_ROOT_ENTITY {
            continue;
        }
        if matches!(id.as_str(), "view:favorites" | "view:saved") {
            snapshot
                .records
                .entry(id.clone())
                .or_insert_with(|| crate::sync::model::Record {
                    kind: "view".into(),
                    fields: std::collections::BTreeMap::from([(
                        "id".into(),
                        id.strip_prefix("view:").unwrap().into(),
                    )]),
                });
        }
        if let Some(r) = snapshot.records.get_mut(&id) {
            if let Some(rank) = rank {
                r.fields.insert("displayRank".into(), rank.into());
            }
            if let Some(rule) = rule {
                r.fields.insert("sortRule".into(), rule.into());
            }
        }
    }
    Ok(())
}
pub fn apply(c: &Connection, s: &Snapshot) -> rusqlite::Result<()> {
    c.execute("DELETE FROM list_preferences", [])?;
    for (entity, r) in &s.records {
        let rank = text(r, "displayRank");
        let rule = text(r, "sortRule");
        if !rank.is_empty() || !rule.is_empty() {
            c.execute(
                "INSERT INTO list_preferences VALUES(?1,?2,?3)",
                params![
                    entity,
                    if rank.is_empty() { None } else { Some(rank) },
                    if rule.is_empty() { None } else { Some(rule) }
                ],
            )?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_sort_is_independent_of_invalid_sync_data_and_batch_is_atomic() {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        c.execute("INSERT INTO playlists(id,name) VALUES('p','')", [])
            .unwrap();
        assert!(crate::sync::storage::export(&c, "42", false).is_err());
        let change = Preference {
            entity: "playlist:p".into(),
            display_rank: None,
            sort_rule: Some("plays:desc".into()),
        };
        save(&c, std::slice::from_ref(&change)).unwrap();
        let invalid = Preference {
            entity: "playlist:missing".into(),
            ..change.clone()
        };
        let changed = Preference {
            sort_rule: Some("name:asc".into()),
            ..change
        };
        assert!(save(&c, &[changed, invalid]).is_err());
        assert_eq!(
            read(&c).unwrap()["preferences"][0]["sortRule"],
            "plays:desc"
        );
    }

    #[test]
    fn play_count_view_is_local_and_survives_sync_without_breaking_older_rule_validation() {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        save(
            &c,
            &[Preference {
                entity: "view:favorites".into(),
                sort_rule: Some("name:asc".into()),
                display_rank: None,
            }],
        )
        .unwrap();
        save(
            &c,
            &[Preference {
                entity: "view:favorites".into(),
                sort_rule: Some("plays:desc".into()),
                display_rank: None,
            }],
        )
        .unwrap();
        c.execute(
            "INSERT INTO sync_info VALUES('source-plays:BV1GFRFBREe6','0')",
            [],
        )
        .unwrap();
        let snapshot = crate::sync::storage::export(&c, "42", false).unwrap();
        assert_eq!(
            snapshot.records["view:favorites"].fields["sortRule"],
            "name:asc"
        );
        assert!(!valid_rule("plays:desc"));
        assert!(
            !serde_json::to_string(&snapshot)
                .unwrap()
                .contains("source-plays")
        );
        crate::sync::storage::apply(&c, &snapshot, false).unwrap();
        let view = read(&c).unwrap();
        assert_eq!(view["preferences"][0]["sortRule"], "plays:desc");
        assert_eq!(view["playCounts"]["BV1GFRFBREe6"], 0);
        save(
            &c,
            &[Preference {
                entity: "view:favorites".into(),
                sort_rule: Some("date:desc".into()),
                display_rank: None,
            }],
        )
        .unwrap();
        assert_eq!(read(&c).unwrap()["preferences"][0]["sortRule"], "date:desc");
    }
    #[test]
    fn virtual_views_and_preferences_round_trip_without_creating_playlists_or_song_positions() {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        save(
            &c,
            &[Preference {
                entity: "view:favorites".into(),
                display_rank: None,
                sort_rule: Some("name:desc".into()),
            }],
        )
        .unwrap();
        let snapshot = crate::sync::storage::export(&c, "42", false).unwrap();
        assert!(snapshot.records.contains_key("view:favorites"));
        let target = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&target).unwrap();
        crate::sync::storage::apply(&target, &snapshot, false).unwrap();
        assert_eq!(
            target
                .query_row(
                    "SELECT sort_rule FROM list_preferences WHERE entity='view:favorites'",
                    [],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
            "name:desc"
        );
        assert_eq!(
            target
                .query_row("SELECT COUNT(*) FROM playlists", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert!(
            save(
                &c,
                &[Preference {
                    entity: "view:favorites".into(),
                    display_rank: None,
                    sort_rule: Some("invalid".into())
                }]
            )
            .is_err()
        );
        save(
            &c,
            &[Preference {
                entity: "collection:BV1GFRFBREe6".into(),
                display_rank: None,
                sort_rule: Some("source:desc".into()),
            }],
        )
        .unwrap();
        let local_view = crate::sync::storage::export(&c, "42", false).unwrap();
        assert!(!local_view.records.contains_key("collection:BV1GFRFBREe6"));
        assert!(
            save(
                &c,
                &[Preference {
                    entity: "playlist:deleted".into(),
                    display_rank: None,
                    sort_rule: Some("name:asc".into())
                }]
            )
            .is_err()
        );
    }
    const FOLDER_A: &str = "11111111-1111-4111-8111-111111111111";
    const FOLDER_B: &str = "22222222-2222-4222-8222-222222222222";
    const RANK_1: &str = "00000000000000000001";
    const RANK_2: &str = "00000000000000000002";
    const RANK_3: &str = "00000000000000000003";
    fn folder(id: &str) -> String {
        format!("collectionFolder:{id}")
    }
    fn change(entity: String, rank: Option<&str>, rule: Option<&str>) -> Preference {
        Preference {
            entity,
            display_rank: rank.map(str::to_owned),
            sort_rule: rule.map(str::to_owned),
        }
    }
    fn rule(entity: &str, rule: &str) -> Preference {
        change(entity.to_owned(), None, Some(rule))
    }
    fn rank(entity: &str, rank: &str) -> Preference {
        change(entity.to_owned(), Some(rank), None)
    }
    fn seeded() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        seed(&c);
        c
    }
    fn seed(c: &Connection) {
        c.execute_batch(&format!(
            "INSERT INTO collection_folders(id,name,scope) VALUES('{FOLDER_A}','A','collections'),('{FOLDER_B}','B','collections');
             INSERT INTO collections(bvid,folder_id,title) VALUES
               ('BVroot','','root'),('BVa1','{FOLDER_A}','a1'),('BVa2','{FOLDER_A}','a2'),('BVb1','{FOLDER_B}','b1');"
        ))
        .unwrap();
    }
    fn preference<'a>(view: &'a serde_json::Value, entity: &str) -> Option<&'a serde_json::Value> {
        view["preferences"]
            .as_array()?
            .iter()
            .find(|p| p["entity"].as_str() == Some(entity))
    }
    fn stored_rule(view: &serde_json::Value, entity: &str) -> Option<String> {
        preference(view, entity)
            .and_then(|p| p["sortRule"].as_str())
            .map(str::to_owned)
    }
    fn stored_rank(view: &serde_json::Value, entity: &str) -> Option<String> {
        preference(view, entity)
            .and_then(|p| p["displayRank"].as_str())
            .map(str::to_owned)
    }
    #[test]
    fn root_rule_stays_in_local_sort_and_sync_snapshot_keeps_old_protocol() {
        let c = seeded();
        save(
            &c,
            &[
                rule(COLLECTION_ROOT_ENTITY, "plays:desc"),
                change(folder(FOLDER_A), Some(RANK_1), Some("name:asc")),
                change(folder(FOLDER_B), Some(RANK_2), Some("date:desc")),
                rank("collection:BVroot", RANK_1),
                rank("collection:BVa1", RANK_1),
                rank("collection:BVa2", RANK_2),
            ],
        )
        .unwrap();
        let view = read(&c).unwrap();
        assert_eq!(
            stored_rule(&view, COLLECTION_ROOT_ENTITY).as_deref(),
            Some("plays:desc")
        );
        assert_eq!(stored_rank(&view, COLLECTION_ROOT_ENTITY), None);
        assert_eq!(
            stored_rule(&view, &folder(FOLDER_A)).as_deref(),
            Some("name:asc")
        );
        assert_eq!(
            stored_rank(&view, &folder(FOLDER_A)).as_deref(),
            Some(RANK_1)
        );
        assert_eq!(
            stored_rule(&view, &folder(FOLDER_B)).as_deref(),
            Some("date:desc")
        );
        assert_eq!(
            stored_rank(&view, &folder(FOLDER_B)).as_deref(),
            Some(RANK_2)
        );
        let root_rows: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM list_preferences WHERE entity=?1",
                [COLLECTION_ROOT_ENTITY],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(root_rows, 0);
        let local_rule: String = c
            .query_row(
                "SELECT value FROM sync_info WHERE key=?1",
                [format!("local-sort:{COLLECTION_ROOT_ENTITY}")],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(local_rule, "plays:desc");
        let snapshot = crate::sync::storage::export(&c, "42", false).unwrap();
        assert!(!snapshot.records.contains_key(COLLECTION_ROOT_ENTITY));
        assert_eq!(
            snapshot.records[&folder(FOLDER_A)].fields["sortRule"],
            "name:asc"
        );
        assert_eq!(
            snapshot.records[&folder(FOLDER_A)].fields["displayRank"],
            RANK_1
        );
        assert_eq!(
            snapshot.records[&folder(FOLDER_B)].fields["sortRule"],
            "date:desc"
        );
        assert_eq!(
            snapshot.records["collection:BVa1"].fields["displayRank"],
            RANK_1
        );
        let serialized = serde_json::to_string(&snapshot).unwrap();
        assert!(!serialized.contains("plays:desc"));
        assert!(!serialized.contains("\"collectionFolder:\""));

        save(&c, &[rule(&folder(FOLDER_A), "plays:asc")]).unwrap();
        let view = read(&c).unwrap();
        assert_eq!(
            stored_rule(&view, COLLECTION_ROOT_ENTITY).as_deref(),
            Some("plays:desc")
        );
        assert_eq!(
            stored_rule(&view, &folder(FOLDER_A)).as_deref(),
            Some("plays:asc")
        );
        assert_eq!(
            stored_rule(&view, &folder(FOLDER_B)).as_deref(),
            Some("date:desc")
        );
        let snapshot = crate::sync::storage::export(&c, "42", false).unwrap();
        let serialized = serde_json::to_string(&snapshot).unwrap();
        assert!(!serialized.contains("plays:asc"));
        assert!(!serialized.contains("plays:desc"));
        assert_eq!(
            snapshot.records[&folder(FOLDER_A)].fields["sortRule"],
            "name:asc"
        );

        save(&c, &[rule(COLLECTION_ROOT_ENTITY, "name:desc")]).unwrap();
        let view = read(&c).unwrap();
        assert_eq!(
            stored_rule(&view, COLLECTION_ROOT_ENTITY).as_deref(),
            Some("name:desc")
        );
        assert_eq!(
            c.query_row(
                "SELECT COUNT(*) FROM list_preferences WHERE entity=?1",
                [COLLECTION_ROOT_ENTITY],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        let snapshot = crate::sync::storage::export(&c, "42", false).unwrap();
        assert!(!snapshot.records.contains_key(COLLECTION_ROOT_ENTITY));
        assert!(
            !serde_json::to_string(&snapshot)
                .unwrap()
                .contains("name:desc")
        );
    }
    #[test]
    fn sync_export_apply_round_trip_preserves_each_device_root_rule_and_separates_folders() {
        let a = seeded();
        let b = seeded();
        save(
            &a,
            &[
                rule(COLLECTION_ROOT_ENTITY, "plays:desc"),
                change(folder(FOLDER_A), Some(RANK_1), Some("name:asc")),
                change(folder(FOLDER_B), Some(RANK_2), Some("date:desc")),
                rank("collection:BVroot", RANK_1),
                rank("collection:BVa1", RANK_1),
                rank("collection:BVa2", RANK_2),
                rank("collection:BVb1", RANK_1),
            ],
        )
        .unwrap();
        save(
            &b,
            &[
                rule(COLLECTION_ROOT_ENTITY, "plays:asc"),
                rule(&folder(FOLDER_A), "source:asc"),
                rank("collection:BVroot", RANK_3),
            ],
        )
        .unwrap();
        let from_a = crate::sync::storage::export(&a, "42", false).unwrap();
        assert!(from_a.validate("42").is_ok());
        assert!(!from_a.records.contains_key(COLLECTION_ROOT_ENTITY));
        assert!(!serde_json::to_string(&from_a).unwrap().contains("plays:"));
        crate::sync::storage::apply(&b, &from_a, false).unwrap();
        let view_b = read(&b).unwrap();
        assert_eq!(
            stored_rule(&view_b, COLLECTION_ROOT_ENTITY).as_deref(),
            Some("plays:asc")
        );
        assert_eq!(
            stored_rule(&view_b, &folder(FOLDER_A)).as_deref(),
            Some("name:asc")
        );
        assert_eq!(
            stored_rank(&view_b, &folder(FOLDER_A)).as_deref(),
            Some(RANK_1)
        );
        assert_eq!(
            stored_rule(&view_b, &folder(FOLDER_B)).as_deref(),
            Some("date:desc")
        );
        assert_eq!(
            stored_rank(&view_b, &folder(FOLDER_B)).as_deref(),
            Some(RANK_2)
        );
        assert_eq!(
            stored_rank(&view_b, "collection:BVroot").as_deref(),
            Some(RANK_1)
        );
        assert_eq!(
            stored_rank(&view_b, "collection:BVb1").as_deref(),
            Some(RANK_1)
        );

        save(&b, &[rule(&folder(FOLDER_A), "name:desc")]).unwrap();
        let from_b = crate::sync::storage::export(&b, "42", false).unwrap();
        assert!(from_b.validate("42").is_ok());
        assert!(!from_b.records.contains_key(COLLECTION_ROOT_ENTITY));
        assert!(!serde_json::to_string(&from_b).unwrap().contains("plays:"));
        crate::sync::storage::apply(&a, &from_b, false).unwrap();
        let view_a = read(&a).unwrap();
        assert_eq!(
            stored_rule(&view_a, COLLECTION_ROOT_ENTITY).as_deref(),
            Some("plays:desc")
        );
        assert_eq!(
            stored_rule(&view_a, &folder(FOLDER_A)).as_deref(),
            Some("name:desc")
        );
        assert_eq!(
            stored_rule(&view_a, &folder(FOLDER_B)).as_deref(),
            Some("date:desc")
        );
        assert_eq!(
            stored_rank(&view_a, &folder(FOLDER_B)).as_deref(),
            Some(RANK_2)
        );
        assert_eq!(
            stored_rank(&view_a, "collection:BVa2").as_deref(),
            Some(RANK_2)
        );
    }
    #[test]
    fn moves_and_deleted_entities_do_not_mix_root_and_folder_orders_or_rules() {
        let mut c = seeded();
        save(
            &c,
            &[
                rule(COLLECTION_ROOT_ENTITY, "plays:desc"),
                change(folder(FOLDER_A), Some(RANK_1), Some("name:asc")),
                change(folder(FOLDER_B), Some(RANK_2), Some("date:desc")),
                rank("collection:BVroot", RANK_1),
                rank("collection:BVa1", RANK_1),
                rank("collection:BVa2", RANK_2),
                rank("collection:BVb1", RANK_1),
            ],
        )
        .unwrap();
        crate::infrastructure::repositories::collections::change(
            &mut c, "move", "BVa1", FOLDER_B, None,
        )
        .unwrap();
        let after_move = read(&c).unwrap();
        assert_eq!(
            stored_rule(&after_move, COLLECTION_ROOT_ENTITY).as_deref(),
            Some("plays:desc")
        );
        assert_eq!(
            stored_rule(&after_move, &folder(FOLDER_A)).as_deref(),
            Some("name:asc")
        );
        assert_eq!(
            stored_rule(&after_move, &folder(FOLDER_B)).as_deref(),
            Some("date:desc")
        );
        assert_eq!(
            stored_rank(&after_move, "collection:BVa1").as_deref(),
            Some(RANK_1)
        );
        assert_eq!(
            stored_rank(&after_move, "collection:BVa2").as_deref(),
            Some(RANK_2)
        );
        assert_eq!(
            stored_rank(&after_move, &folder(FOLDER_A)).as_deref(),
            Some(RANK_1)
        );
        assert_eq!(
            stored_rank(&after_move, &folder(FOLDER_B)).as_deref(),
            Some(RANK_2)
        );

        save(
            &c,
            &[
                rank("collection:BVa1", RANK_2),
                rank("collection:BVb1", RANK_1),
            ],
        )
        .unwrap();
        let reordered_b = read(&c).unwrap();
        assert_eq!(
            stored_rank(&reordered_b, "collection:BVa1").as_deref(),
            Some(RANK_2)
        );
        assert_eq!(
            stored_rank(&reordered_b, "collection:BVb1").as_deref(),
            Some(RANK_1)
        );
        assert_eq!(
            stored_rank(&reordered_b, "collection:BVa2").as_deref(),
            Some(RANK_2)
        );
        assert_eq!(
            stored_rank(&reordered_b, "collection:BVroot").as_deref(),
            Some(RANK_1)
        );
        assert_eq!(
            stored_rule(&reordered_b, &folder(FOLDER_A)).as_deref(),
            Some("name:asc")
        );
        assert_eq!(
            stored_rule(&reordered_b, &folder(FOLDER_B)).as_deref(),
            Some("date:desc")
        );
        assert_eq!(
            stored_rule(&reordered_b, COLLECTION_ROOT_ENTITY).as_deref(),
            Some("plays:desc")
        );

        crate::infrastructure::repositories::collections::change(
            &mut c, "delete", FOLDER_B, "", None,
        )
        .unwrap();
        let before = read(&c).unwrap();
        for change in [
            change(folder(FOLDER_B), Some(RANK_3), None),
            rule(&folder(FOLDER_B), "name:asc"),
        ] {
            let error = save(&c, &[change]).unwrap_err();
            assert!(error.contains("收藏已被删除"), "{error}");
            assert_eq!(read(&c).unwrap(), before);
        }
        crate::infrastructure::repositories::collections::change(
            &mut c, "remove", "BVa2", "", None,
        )
        .unwrap();
        let before = read(&c).unwrap();
        let error = save(&c, &[rank("collection:BVa2", RANK_3)]).unwrap_err();
        assert!(error.contains("收藏已被删除"), "{error}");
        assert_eq!(read(&c).unwrap(), before);
        assert_eq!(
            stored_rule(&before, COLLECTION_ROOT_ENTITY).as_deref(),
            Some("plays:desc")
        );
        assert_eq!(
            stored_rule(&before, &folder(FOLDER_A)).as_deref(),
            Some("name:asc")
        );
    }
    #[test]
    fn preferences_persist_across_reopen_and_failed_transactions_roll_back() {
        let dir =
            std::env::temp_dir().join(format!("bilimusic-preferences-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("preferences.sqlite3");
        {
            let c = Connection::open(&path).unwrap();
            crate::infrastructure::migrations::migrate(&c).unwrap();
            seed(&c);
            save(
                &c,
                &[
                    rule(COLLECTION_ROOT_ENTITY, "plays:desc"),
                    change(folder(FOLDER_A), Some(RANK_1), Some("name:asc")),
                    change(folder(FOLDER_B), Some(RANK_2), Some("date:desc")),
                    rank("collection:BVa1", RANK_1),
                    rank("collection:BVa2", RANK_2),
                ],
            )
            .unwrap();
            let error = save(
                &c,
                &[
                    rule(COLLECTION_ROOT_ENTITY, "name:asc"),
                    rule(&folder(FOLDER_A), "date:asc"),
                    Preference {
                        entity: folder("33333333-3333-4333-8333-333333333333"),
                        display_rank: None,
                        sort_rule: Some("name:asc".into()),
                    },
                ],
            )
            .unwrap_err();
            assert!(error.contains("收藏已被删除"), "{error}");
            let view = read(&c).unwrap();
            assert_eq!(
                stored_rule(&view, COLLECTION_ROOT_ENTITY).as_deref(),
                Some("plays:desc")
            );
            assert_eq!(
                stored_rule(&view, &folder(FOLDER_A)).as_deref(),
                Some("name:asc")
            );

            c.execute_batch(
                "CREATE TEMP TRIGGER fail_pref_update BEFORE UPDATE ON list_preferences
                 BEGIN SELECT RAISE(ABORT,'forced pref failure'); END;",
            )
            .unwrap();
            let error = save(
                &c,
                &[
                    rule(COLLECTION_ROOT_ENTITY, "name:asc"),
                    rule(&folder(FOLDER_A), "date:asc"),
                ],
            )
            .unwrap_err();
            assert!(error.contains("forced pref failure"), "{error}");
            let view = read(&c).unwrap();
            assert_eq!(
                stored_rule(&view, COLLECTION_ROOT_ENTITY).as_deref(),
                Some("plays:desc")
            );
            assert_eq!(
                stored_rule(&view, &folder(FOLDER_A)).as_deref(),
                Some("name:asc")
            );
            c.execute_batch("DROP TRIGGER fail_pref_update;").unwrap();
        }
        {
            let c = Connection::open(&path).unwrap();
            crate::sync::storage::init(&c).unwrap();
            let view = read(&c).unwrap();
            assert_eq!(
                stored_rule(&view, COLLECTION_ROOT_ENTITY).as_deref(),
                Some("plays:desc")
            );
            assert_eq!(
                stored_rule(&view, &folder(FOLDER_A)).as_deref(),
                Some("name:asc")
            );
            assert_eq!(
                stored_rank(&view, &folder(FOLDER_A)).as_deref(),
                Some(RANK_1)
            );
            assert_eq!(
                stored_rule(&view, &folder(FOLDER_B)).as_deref(),
                Some("date:desc")
            );
            assert_eq!(
                stored_rank(&view, &folder(FOLDER_B)).as_deref(),
                Some(RANK_2)
            );
            assert_eq!(
                stored_rank(&view, "collection:BVa2").as_deref(),
                Some(RANK_2)
            );
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
    #[test]
    fn init_moves_legacy_sync_table_root_rule_to_local_sort() {
        let c = seeded();
        c.execute(
            "INSERT INTO list_preferences(entity,display_rank,sort_rule) VALUES(?1,NULL,?2)",
            params![COLLECTION_ROOT_ENTITY, "plays:desc"],
        )
        .unwrap();
        init(&c).unwrap();
        assert_eq!(
            c.query_row(
                "SELECT COUNT(*) FROM list_preferences WHERE entity=?1",
                [COLLECTION_ROOT_ENTITY],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        assert_eq!(
            read(&c).unwrap()["preferences"]
                .as_array()
                .unwrap()
                .iter()
                .find(|p| p["entity"] == COLLECTION_ROOT_ENTITY)
                .unwrap()["sortRule"],
            "plays:desc"
        );
        let snapshot = crate::sync::storage::export(&c, "42", false).unwrap();
        assert!(!snapshot.records.contains_key(COLLECTION_ROOT_ENTITY));
    }
}
