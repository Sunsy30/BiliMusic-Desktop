use crate::infrastructure::database::Database;
pub use crate::infrastructure::repositories::list_preferences::*;
use tauri::State;
pub(super) fn save_locked(
    database: &Database,
    changes: Vec<Preference>,
    expected_account_session: Option<String>,
) -> Result<(), String> {
    let c = database.0.lock().map_err(|_| "数据库正忙")?;
    save_scoped(&c, &changes, expected_account_session.as_deref())
}
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn list_preferences(database: State<'_, Database>) -> Result<serde_json::Value, String> {
    let c = database.0.lock().map_err(|_| "数据库正忙")?;
    read(&c)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn list_preferences_save(
    database: State<'_, Database>,
    changes: Vec<Preference>,
    expected_account_session: Option<String>,
) -> Result<(), String> {
    save_locked(database.inner(), changes, expected_account_session)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::database::account_session;
    use std::path::PathBuf;

    fn root_rule(rule: &str) -> Preference {
        Preference {
            entity: COLLECTION_ROOT_ENTITY.into(),
            display_rank: None,
            sort_rule: Some(rule.into()),
        }
    }

    fn root_rule_value(database: &Database) -> Option<String> {
        let c = database.0.lock().unwrap();
        read(&c).unwrap()["preferences"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["entity"] == COLLECTION_ROOT_ENTITY)
            .and_then(|p| p["sortRule"].as_str())
            .map(str::to_owned)
    }

    #[test]
    fn stale_account_session_is_rejected_inside_lock_and_profile_switch_keeps_rules() {
        let dir: PathBuf =
            std::env::temp_dir().join(format!("bilimusic-pref-session-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = Database::open_at(dir.clone()).unwrap();
        db.switch(Some(42), Some("SESSDATA=test")).unwrap();
        let session_a = {
            let c = db.0.lock().unwrap();
            account_session(&c).unwrap()
        };
        save_locked(&db, vec![root_rule("plays:desc")], Some(session_a.clone())).unwrap();
        assert_eq!(root_rule_value(&db).as_deref(), Some("plays:desc"));
        {
            let c = db.0.lock().unwrap();
            let stored: String = c
                .query_row(
                    "SELECT value FROM sync_info WHERE key='local-sort:collectionFolder:'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(stored, "plays:desc");
            assert_eq!(
                c.query_row(
                    "SELECT COUNT(*) FROM list_preferences WHERE entity='collectionFolder:'",
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
                0
            );
        }

        db.switch(Some(43), Some("SESSDATA=other")).unwrap();
        let error =
            save_locked(&db, vec![root_rule("name:asc")], Some(session_a.clone())).unwrap_err();
        assert_eq!(error, "ACCOUNT_SESSION_EXPIRED");
        assert_eq!(root_rule_value(&db), None);
        let session_b = {
            let c = db.0.lock().unwrap();
            account_session(&c).unwrap()
        };
        save_locked(&db, vec![root_rule("name:asc")], Some(session_b)).unwrap();
        assert_eq!(root_rule_value(&db).as_deref(), Some("name:asc"));

        db.switch(Some(42), Some("SESSDATA=test")).unwrap();
        let error = save_locked(&db, vec![root_rule("name:desc")], Some(session_a)).unwrap_err();
        assert_eq!(error, "ACCOUNT_SESSION_EXPIRED");
        assert_eq!(root_rule_value(&db).as_deref(), Some("plays:desc"));
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
