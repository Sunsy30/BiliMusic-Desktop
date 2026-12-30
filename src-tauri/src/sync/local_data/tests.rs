use super::*;
use crate::infrastructure::{migrations, repositories::auth::AuthRepository};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{fs, path::PathBuf, sync::Mutex};

const TRACK: &str = "bilibili:BV1xx411c7mD:1";

struct TempDirectory(PathBuf);

impl TempDirectory {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("bilimusic-backup-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path.canonicalize().unwrap())
    }
}

impl Drop for TempDirectory {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn database(root: &TempDirectory, uid: &str) -> (Database, String) {
    let c = Connection::open_in_memory().unwrap();
    migrations::migrate(&c).unwrap();
    super::super::storage::init(&c).unwrap();
    if !uid.is_empty() {
        fs::write(root.0.join("active-profile"), uid).unwrap();
    }
    let session = account_session(&c).unwrap();
    (Database(Mutex::new(c), root.0.clone()), session)
}

fn seed_user(db: &Database, name: &str) {
    let c = db.0.lock().unwrap();
    c.execute_batch(
        "INSERT INTO source_items(id,provider,bvid,cid)
            VALUES('bilibili:BV1xx411c7mD:1','bilibili','BV1xx411c7mD',1);
         INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV1xx411c7mD:1','bilibili:BV1xx411c7mD:1','Song');
         INSERT INTO favorites(track_id) VALUES('bilibili:BV1xx411c7mD:1');
         INSERT INTO play_history(track_id,played_at,progress_seconds)
            VALUES('bilibili:BV1xx411c7mD:1','2026-12-01 00:00:01',12);
         INSERT INTO lyrics(track_id,provider,provider_lyric_id,raw_text,parsed_json,bias_ms,selected_manually,bias_source)
            VALUES('bilibili:BV1xx411c7mD:1','netease','123','DEVICE-LYRIC-TEXT','[]',42,1,'manual');
         INSERT INTO collections(bvid) VALUES('BV1xx411c7mD');
         INSERT INTO collection_progress(reference,bvid,cid,position_ms,observed_at)
            VALUES('BV1xx411c7mD','BV1xx411c7mD',1,123,456);
         INSERT INTO listening_totals VALUES('bilibili:BV1xx411c7mD:1',35);",
    ).unwrap();
    c.execute("INSERT INTO playlists(id,name) VALUES('shared',?1)", [name])
        .unwrap();
    c.execute(
        "INSERT INTO playlist_items(playlist_id,track_id,position) VALUES('shared',?1,0)",
        [TRACK],
    )
    .unwrap();
}

fn seed_device(db: &Database) {
    let c = db.0.lock().unwrap();
    AuthRepository::save_cookie(&c, "bilibili", "SESSDATA=COOKIE-SENTINEL").unwrap();
    c.execute(
        "INSERT INTO collection_snapshots(reference,snapshot) VALUES('season:1:2','COLLECTION-SNAPSHOT-SENTINEL')",
        [],
    ).unwrap();
    c.execute(
        "INSERT INTO sync_settings VALUES(1,?1)",
        [r#"{"password":"WEBDAV-SENTINEL"}"#],
    )
    .unwrap();
    c.execute(
        "INSERT INTO downloads(id,track_id,target_path,status) VALUES('download',?1,'DOWNLOAD-PATH','completed')",
        [TRACK],
    ).unwrap();
    c.execute(
        "INSERT INTO download_options VALUES('download','DOWNLOAD-OPTIONS-SENTINEL',30280,'original',0)",
        [],
    )
    .unwrap();
    c.execute(
        "INSERT INTO offline_subtitles(bvid,cid,language,language_key,label,ai,lines_json)
         VALUES('BV1xx411c7mD',1,'ai-zh','zh','中文',1,'SUBTITLE-SENTINEL')",
        [],
    )
    .unwrap();
    c.execute_batch(
        "INSERT INTO source_items(id,provider,bvid,cid) VALUES('local-source','local','',0);
         INSERT INTO tracks(id,source_item_id,title) VALUES('local-track','local-source','LOCAL-TRACK-SENTINEL');
         INSERT INTO local_audio VALUES('local-track','LOCAL-AUDIO-PATH');
         INSERT INTO playlist_items(playlist_id,track_id,position) VALUES('shared','local-track',1);",
    ).unwrap();
    fs::write(db.1.join("sync-password"), "WEBDAV-FILE-SENTINEL").unwrap();
    fs::create_dir(db.1.join("playback-cache")).unwrap();
    fs::write(db.1.join("playback-cache/chunk"), "CACHE-SENTINEL").unwrap();
}

fn payload(bundle: &files::Bundle) -> library::Library {
    files::parse(&bundle.manifest_json, &bundle.backup_json)
        .unwrap()
        .1
}

fn read_value(db: &Database, sql: &str) -> String {
    db.0.lock()
        .unwrap()
        .query_row(sql, [], |row| row.get(0))
        .unwrap()
}

#[test]
fn local_backup_round_trips_plays_and_root_collection_local_sorts() {
    use crate::infrastructure::repositories::list_preferences::{self, Preference};

    let root = TempDirectory::new();
    let (db, session) = database(&root, "42");
    seed_user(&db, "Playlist");
    {
        let c = db.0.lock().unwrap();
        c.execute(
            "INSERT INTO collection_folders(id,name,scope) VALUES('folder-1','Folder','collections')",
            [],
        )
        .unwrap();
        c.execute(
            "INSERT INTO linked_bili_folders(folder_id,name,owner_uid,videos_json,refreshed_at)
             VALUES(99,'Linked','42','[]',0)",
            [],
        )
        .unwrap();
        list_preferences::save(
            &c,
            &[
                Preference {
                    entity: "collectionFolder:".into(),
                    display_rank: None,
                    sort_rule: Some("plays:desc".into()),
                },
                Preference {
                    entity: "collectionFolder:folder-1".into(),
                    display_rank: None,
                    sort_rule: Some("plays:asc".into()),
                },
                Preference {
                    entity: "playlist:shared".into(),
                    display_rank: None,
                    sort_rule: Some("plays:desc".into()),
                },
                Preference {
                    entity: "collection:BV1xx411c7mD".into(),
                    display_rank: None,
                    sort_rule: Some("plays:asc".into()),
                },
                Preference {
                    entity: "view:favorites".into(),
                    display_rank: None,
                    sort_rule: Some("plays:desc".into()),
                },
                Preference {
                    entity: "linkedFolder:99".into(),
                    display_rank: None,
                    sort_rule: Some("plays:asc".into()),
                },
            ],
        )
        .unwrap();
    }

    let bundle = build(&db, &session).unwrap();
    let exported: Value = serde_json::from_str(&bundle.backup_json).unwrap();
    assert_eq!(exported["localSort"]["collectionFolder:"], "plays:desc");
    assert_eq!(
        exported["localSort"]["collectionFolder:folder-1"],
        "plays:asc"
    );
    assert_eq!(exported["localSort"]["playlist:shared"], "plays:desc");
    assert_eq!(
        exported["localSort"]["collection:BV1xx411c7mD"],
        "plays:asc"
    );
    assert_eq!(exported["localSort"]["view:favorites"], "plays:desc");
    assert_eq!(exported["localSort"]["linkedFolder:99"], "plays:asc");

    // Overwrite restore (including pre-import safety snapshot capture when dest also has plays:*)
    let dest = TempDirectory::new();
    let (into, dest_session) = database(&dest, "42");
    seed_user(&into, "Before");
    list_preferences::save(
        &into.0.lock().unwrap(),
        &[
            Preference {
                entity: "collectionFolder:".into(),
                display_rank: None,
                sort_rule: Some("name:asc".into()),
            },
            Preference {
                entity: "playlist:shared".into(),
                display_rank: None,
                sort_rule: Some("plays:asc".into()),
            },
        ],
    )
    .unwrap();

    // Merge keeps existing local rules and fills missing ones from backup.
    restore_with(
        &into,
        || Ok(payload(&bundle)),
        ImportMode::Merge,
        &dest_session,
    )
    .unwrap();
    assert_eq!(
        read_value(
            &into,
            "SELECT value FROM sync_info WHERE key='local-sort:collectionFolder:'"
        ),
        "name:asc"
    );
    assert_eq!(
        read_value(
            &into,
            "SELECT value FROM sync_info WHERE key='local-sort:playlist:shared'"
        ),
        "plays:asc"
    );
    assert_eq!(
        read_value(
            &into,
            "SELECT value FROM sync_info WHERE key='local-sort:collectionFolder:folder-1'"
        ),
        "plays:asc"
    );

    // Overwrite replaces local sorts with the backup values and captures a valid safety snapshot.
    let result = restore_with(
        &into,
        || Ok(payload(&bundle)),
        ImportMode::Overwrite,
        &dest_session,
    )
    .unwrap();
    let (snap_manifest, snap_backup) =
        files::read_directory(Path::new(&result.safety_snapshot_path)).unwrap();
    assert!(files::parse(&snap_manifest, &snap_backup).is_ok());
    let snapshot_json: Value = serde_json::from_str(&snap_backup).unwrap();
    assert_eq!(snapshot_json["localSort"]["collectionFolder:"], "name:asc");

    for (key, expected) in [
        ("local-sort:collectionFolder:", "plays:desc"),
        ("local-sort:collectionFolder:folder-1", "plays:asc"),
        ("local-sort:playlist:shared", "plays:desc"),
        ("local-sort:collection:BV1xx411c7mD", "plays:asc"),
        ("local-sort:view:favorites", "plays:desc"),
        ("local-sort:linkedFolder:99", "plays:asc"),
    ] {
        assert_eq!(
            read_value(
                &into,
                &format!("SELECT value FROM sync_info WHERE key='{key}'")
            ),
            expected
        );
    }

    // Invalid entity or rule in localSort must still be rejected.
    for (bad_entity, bad_rule) in [
        ("unknown:123", "plays:desc"),
        ("playlist:", "plays:desc"),
        ("playlist:shared", "invalid:asc"),
        ("linkedFolder:not-a-number", "plays:asc"),
    ] {
        let mut tampered: Value = serde_json::from_str(&bundle.backup_json).unwrap();
        tampered["localSort"]
            .as_object_mut()
            .unwrap()
            .insert(bad_entity.into(), json!(bad_rule));
        let bad_backup = serde_json::to_string(&tampered).unwrap();
        let mut manifest: Value = serde_json::from_str(&bundle.manifest_json).unwrap();
        manifest["backupSize"] = json!(bad_backup.len());
        manifest["backupSha256"] = json!(super::super::causal::hash(bad_backup.as_bytes()));
        assert!(
            files::parse(&manifest.to_string(), &bad_backup).is_err(),
            "expected validation error for ({bad_entity}, {bad_rule})"
        );
    }
}

#[test]
fn overwrite_clears_listening_sessions_and_listening_ranges() {
    let source = TempDirectory::new();
    let (from, from_session) = database(&source, "");
    seed_user(&from, "Backup");
    let bundle = build(&from, &from_session).unwrap();

    let dest = TempDirectory::new();
    let (into, session) = database(&dest, "");
    seed_user(&into, "Local");
    {
        let c = into.0.lock().unwrap();
        super::super::statistics::init(&c, &dest.0, "").unwrap();
        c.execute_batch(
            "CREATE TABLE IF NOT EXISTS listening_ranges(session TEXT NOT NULL REFERENCES listening_sessions(id) ON DELETE CASCADE, first REAL NOT NULL, last REAL NOT NULL, PRIMARY KEY(session,first));
             INSERT INTO listening_sessions VALUES('sess-1','bilibili:BV1xx411c7mD:1',45.0,1,1700000000);
             INSERT INTO listening_ranges VALUES('sess-1',0.0,45.0);",
        )
        .unwrap();
    }

    restore_with(
        &into,
        || Ok(payload(&bundle)),
        ImportMode::Overwrite,
        &session,
    )
    .unwrap();

    let sessions: i64 = into
        .0
        .lock()
        .unwrap()
        .query_row("SELECT COUNT(*) FROM listening_sessions", [], |r| r.get(0))
        .unwrap();
    let ranges: i64 = into
        .0
        .lock()
        .unwrap()
        .query_row("SELECT COUNT(*) FROM listening_ranges", [], |r| r.get(0))
        .unwrap();
    assert_eq!(sessions, 0);
    assert_eq!(ranges, 0);
}

#[tokio::test]
async fn prepare_import_owned_runs_off_async_worker_for_ready_and_staged_payloads() {
    let root = TempDirectory::new();
    let (db, epoch) = database(&root, "");
    seed_user(&db, "AsyncBackup");
    let bundle = build(&db, &epoch).unwrap();
    let digest = files::parse(&bundle.manifest_json, &bundle.backup_json)
        .unwrap()
        .0
        .backup_sha256;

    for threshold in [usize::MAX, 0] {
        let manifest = bundle.manifest_json.clone();
        let backup = bundle.backup_json.clone();
        let expected = digest.clone();
        let prepared = tokio::task::spawn_blocking(move || {
            prepare_import_owned(manifest, backup, expected, threshold)
        })
        .await
        .unwrap()
        .unwrap();
        let lib = tokio::task::spawn_blocking(move || prepared.into_library())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(lib.counts().playlists, 1);
    }
}

#[test]
fn backups_preserve_zero_bias_sources_and_infer_missing_legacy_sources() {
    let root = TempDirectory::new();
    let (db, session) = database(&root, "");
    seed_user(&db, "Playlist");
    for (bias, source, legacy) in [
        (0, "auto", "none"),
        (0, "manual", "none"),
        (-250, "manual", "manual"),
    ] {
        db.0.lock()
            .unwrap()
            .execute(
                "UPDATE lyrics SET bias_ms=?1,bias_source=?2,selected_manually=0",
                rusqlite::params![bias, source],
            )
            .unwrap();
        let bundle = build(&db, &session).unwrap();
        let mut data: Value = serde_json::from_str(&bundle.backup_json).unwrap();
        assert_eq!(data["tables"]["lyrics"][0][5], source);
        data["tables"]["lyrics"][0].as_array_mut().unwrap().pop();
        let legacy_backup = serde_json::to_string(&data).unwrap();
        let mut manifest: Value = serde_json::from_str(&bundle.manifest_json).unwrap();
        manifest["backupSize"] = json!(legacy_backup.len());
        manifest["backupSha256"] = json!(super::super::causal::hash(legacy_backup.as_bytes()));
        let (_, legacy_payload) = files::parse(&manifest.to_string(), &legacy_backup).unwrap();
        for (data, expected) in [(payload(&bundle), source), (legacy_payload, legacy)] {
            let target = TempDirectory::new();
            let (dest, dest_session) = database(&target, "");
            restore_with(&dest, || Ok(data), ImportMode::Merge, &dest_session).unwrap();
            assert_eq!(
                read_value(&dest, "SELECT bias_source FROM lyrics"),
                expected
            );
        }
    }
}

#[test]
fn exports_two_files_with_sha256_and_rejects_tampering() {
    let root = TempDirectory::new();
    let (db, session) = database(&root, "");
    seed_user(&db, "原始歌单");
    let bundle = build(&db, &session).unwrap();
    let first = files::write_bundle(&root.0, &bundle).unwrap();
    assert_eq!(
        files::read_directory(&root.0),
        files::read_directory(&first)
    );
    let second = files::write_bundle(&root.0, &bundle).unwrap();
    assert!(files::read_directory(&root.0).is_err());
    assert_ne!(first, second);
    assert_eq!(first.file_name().unwrap(), bundle.folder_name.as_str());
    let mut entries: Vec<_> = fs::read_dir(&first)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    entries.sort();
    assert_eq!(entries, ["library-backup.json", "manifest.json"]);
    let (manifest, backup) = files::read_directory(&first).unwrap();
    let info: Value = serde_json::from_str(&manifest).unwrap();
    let digest: String = ring::digest::digest(&ring::digest::SHA256, backup.as_bytes())
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    assert_eq!(info["backupSha256"], digest);
    assert_eq!(info["backupSize"], backup.len());
    assert!(files::parse(&manifest, &backup).is_ok());

    fs::write(
        first.join("library-backup.json"),
        backup.replace("原始歌单", "篡改歌单"),
    )
    .unwrap();
    let (manifest, modified) = files::read_directory(&first).unwrap();
    let error = files::parse(&manifest, &modified).err().unwrap();
    assert!(error.contains("校验失败"));
    let bad_manifest = manifest.replace("library-backup.json", "../library-backup.json");
    assert!(files::parse(&bad_manifest, &backup).is_err());
}

#[test]
fn guest_and_account_exports_include_only_active_portable_data() {
    let root = TempDirectory::new();
    let (db, guest) = database(&root, "");
    seed_user(&db, "Guest playlist");
    seed_device(&db);
    let guest_bundle = build(&db, &guest).unwrap();

    db.switch(Some(9672314), Some("SESSDATA=ACCOUNT-COOKIE"))
        .unwrap();
    let account = account_session(&db.0.lock().unwrap()).unwrap();
    seed_user(&db, "Account playlist");
    let account_bundle = build(&db, &account).unwrap();
    assert!(!account_bundle.backup_json.contains("Guest playlist"));
    assert!(!guest_bundle.backup_json.contains("Account playlist"));
    assert!(build(&db, &guest).is_err());

    for (scope, bundle) in [("guest", guest_bundle), ("account", account_bundle)] {
        let preview = serde_json::to_value(
            local_data_preview_import_payload(
                bundle.manifest_json.clone(),
                bundle.backup_json.clone(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(preview["accountScope"], scope);
        assert_eq!(preview["counts"]["tracks"], 1);
        assert_eq!(preview["counts"]["lyrics"], 1);
        assert_eq!(preview["counts"]["collections"], 1);
        let library: Value = serde_json::from_str(&bundle.backup_json).unwrap();
        assert_eq!(library["listening"][0]["uid"], "");
        assert_eq!(
            library["tables"]["lyrics"][0],
            json!([TRACK, "netease", "123", 42, 1, "manual"])
        );
        for forbidden in [
            "COOKIE",
            "WEBDAV",
            "DOWNLOAD-PATH",
            "DOWNLOAD-OPTIONS-SENTINEL",
            "download_options",
            "SUBTITLE-SENTINEL",
            "COLLECTION-SNAPSHOT-SENTINEL",
            "collection_snapshots",
            "CACHE-SENTINEL",
            "DEVICE-LYRIC-TEXT",
            "LOCAL-AUDIO-PATH",
            "LOCAL-TRACK-SENTINEL",
            "9672314",
            "auth_session",
            "sync_settings",
            "offline_subtitles",
            "downloads",
            "playback-cache",
        ] {
            assert!(
                !bundle.backup_json.contains(forbidden),
                "export contains {forbidden}"
            );
        }
    }
}

#[test]
fn merge_keeps_local_edits_and_is_idempotent() {
    let source = TempDirectory::new();
    let (from, from_session) = database(&source, "41");
    seed_user(&from, "Backup name");
    from.0
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO playlists(id,name) VALUES('new','New playlist')",
            [],
        )
        .unwrap();
    let bundle = build(&from, &from_session).unwrap();

    let dest = TempDirectory::new();
    let (into, session) = database(&dest, "42");
    seed_user(&into, "Local name");
    let mut first = None;
    for _ in 0..2 {
        restore_with(&into, || Ok(payload(&bundle)), ImportMode::Merge, &session).unwrap();
        let result: Value =
            serde_json::from_str(&build(&into, &session).unwrap().backup_json).unwrap();
        assert_eq!(result["tables"]["playlists"].as_array().unwrap().len(), 2);
        assert_eq!(
            result["tables"]["play_history"].as_array().unwrap().len(),
            1
        );
        assert_eq!(result["listening"].as_array().unwrap().len(), 2);
        assert_eq!(
            read_value(&into, "SELECT name FROM playlists WHERE id='shared'"),
            "Local name"
        );
        if let Some(previous) = &first {
            assert_eq!(&result, previous);
        }
        first = Some(result);
    }
}

#[test]
fn overwrite_restores_portable_data_without_touching_device_data_and_keeps_snapshot() {
    let source = TempDirectory::new();
    let (from, from_session) = database(&source, "");
    seed_user(&from, "Backup name");
    let bundle = build(&from, &from_session).unwrap();

    let dest = TempDirectory::new();
    let (into, session) = database(&dest, "42");
    seed_user(&into, "Before overwrite");
    seed_device(&into);
    into.0
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO playlists(id,name) VALUES('old','Old playlist')",
            [],
        )
        .unwrap();

    let result = restore_with(
        &into,
        || Ok(payload(&bundle)),
        ImportMode::Overwrite,
        &session,
    )
    .unwrap();
    let snapshot = PathBuf::from(result.safety_snapshot_path);
    assert_eq!(snapshot.parent(), Some(dest.0.as_path()));
    let (manifest, backup) = files::read_directory(&snapshot).unwrap();
    assert!(files::parse(&manifest, &backup).is_ok());
    assert!(backup.contains("Before overwrite"));
    assert!(backup.contains("Old playlist"));
    assert!(!backup.contains("COOKIE-SENTINEL"));

    for (sql, expected) in [
        ("SELECT group_concat(name) FROM playlists", "Backup name"),
        ("SELECT cover_url FROM collections", ""),
        ("SELECT CAST(bias_ms AS TEXT) FROM lyrics", "42"),
        ("SELECT bias_source FROM lyrics", "manual"),
        ("SELECT target_path FROM downloads", "DOWNLOAD-PATH"),
        (
            "SELECT lines_json FROM offline_subtitles",
            "SUBTITLE-SENTINEL",
        ),
        (
            "SELECT snapshot FROM collection_snapshots",
            "COLLECTION-SNAPSHOT-SENTINEL",
        ),
        (
            "SELECT cookie_header FROM auth_session",
            "SESSDATA=COOKIE-SENTINEL",
        ),
        (
            "SELECT json_extract(json,'$.password') FROM sync_settings",
            "WEBDAV-SENTINEL",
        ),
        ("SELECT path FROM local_audio", "LOCAL-AUDIO-PATH"),
    ] {
        assert_eq!(read_value(&into, sql), expected);
    }
    assert_eq!(
        fs::read_to_string(dest.0.join("playback-cache/chunk")).unwrap(),
        "CACHE-SENTINEL"
    );
    assert_eq!(
        fs::read_to_string(dest.0.join("sync-password")).unwrap(),
        "WEBDAV-FILE-SENTINEL"
    );
}

#[test]
fn failed_overwrite_rolls_back_all_database_changes_and_keeps_snapshot() {
    let source = TempDirectory::new();
    let (from, from_session) = database(&source, "");
    seed_user(&from, "Backup name");
    let bundle = build(&from, &from_session).unwrap();

    let dest = TempDirectory::new();
    let (into, session) = database(&dest, "");
    seed_user(&into, "Keep this");
    let before = build(&into, &session).unwrap().backup_json;
    into.0
        .lock()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER abort_restore BEFORE INSERT ON collection_progress BEGIN
            SELECT RAISE(ABORT,'injected restore failure');
         END;",
        )
        .unwrap();
    assert!(
        restore_with(
            &into,
            || Ok(payload(&bundle)),
            ImportMode::Overwrite,
            "stale-session"
        )
        .is_err()
    );
    assert_eq!(
        fs::read_dir(&dest.0)
            .unwrap()
            .filter(|entry| entry
                .as_ref()
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with("BiliMusic-Backup-"))
            .count(),
        0
    );
    let error = restore_with(
        &into,
        || Ok(payload(&bundle)),
        ImportMode::Overwrite,
        &session,
    )
    .err()
    .unwrap();
    assert!(error.contains("已回滚"));
    let snapshot = Path::new(error.split_once("安全快照位于 ").unwrap().1);
    let (manifest, backup) = files::read_directory(snapshot).unwrap();
    assert!(files::parse(&manifest, &backup).is_ok());
    assert_eq!(backup, before);
    assert_eq!(build(&into, &session).unwrap().backup_json, before);
}

#[test]
fn staged_import_rechecks_preview_and_preserves_playlist_only_tracks() {
    let root = TempDirectory::new();
    let (db, epoch) = database(&root, "");
    seed_user(&db, "original");
    db.0.lock()
        .unwrap()
        .execute_batch("DELETE FROM favorites; DELETE FROM play_history; DELETE FROM lyrics;")
        .unwrap();
    let original = build(&db, &epoch).unwrap();
    let digest = files::parse(&original.manifest_json, &original.backup_json)
        .unwrap()
        .0
        .backup_sha256;
    db.0.lock()
        .unwrap()
        .execute_batch("UPDATE playlists SET name='changed'")
        .unwrap();
    let changed = build(&db, &epoch).unwrap();
    assert!(prepare_import(&changed.manifest_json, &changed.backup_json, &digest, 0).is_err());
    let prepare =
        || prepare_import(&original.manifest_json, &original.backup_json, &digest, 0).unwrap();
    assert!(restore_with(&db, prepare(), ImportMode::Overwrite, "stale").is_err());
    assert_eq!(build(&db, &epoch).unwrap().backup_json, changed.backup_json);
    let result = restore_with(&db, prepare(), ImportMode::Overwrite, &epoch).unwrap();
    let (_, saved) = files::read_directory(Path::new(&result.safety_snapshot_path)).unwrap();
    assert_eq!(saved, changed.backup_json);
    assert_eq!(
        build(&db, &epoch).unwrap().backup_json,
        original.backup_json
    );
    assert_eq!(
        read_value(&db, "SELECT track_id FROM playlist_items"),
        TRACK
    );
}

#[test]
fn local_backup_round_trips_and_cleans_import_playlist_orders() {
    use crate::infrastructure::repositories::imported_entries::deterministic_id;
    use crate::sync::playlist_order;

    let first_id = "import:8076ad4b-2861-4be1-8b08-a6a0fb0b0579";
    let second_id = "import:9076ad4b-2861-4be1-8b08-a6a0fb0b0579";
    let track2 = "bilibili:BV1xx411c7mD:2";
    let entry1 = deterministic_id(first_id, 0);
    let entry2 = deterministic_id(second_id, 0);

    let root = TempDirectory::new();
    let (src, src_epoch) = database(&root, "42");
    {
        let c = src.0.lock().unwrap();
        c.execute_batch(&format!(
            "INSERT INTO source_items(id,provider,bvid,cid)
                VALUES('{TRACK}','bilibili','BV1xx411c7mD',1),('{track2}','bilibili','BV1xx411c7mD',2);
             INSERT INTO tracks(id,source_item_id,title)
                VALUES('{TRACK}','{TRACK}','Song 1'),('{track2}','{track2}','Song 2');
             INSERT INTO playlists(id,name) VALUES('{first_id}','Import 1'),('{second_id}','Import 2');
             INSERT INTO playlist_items(playlist_id,track_id,position)
                VALUES('{first_id}','{TRACK}',0),('{first_id}','{track2}',1),('{second_id}','{TRACK}',0);"
        ))
        .unwrap();
        playlist_order::save(&c, &src.1, first_id, &[track2.into(), entry1.clone()]).unwrap();
        playlist_order::save(&c, &src.1, second_id, &[entry2.clone(), TRACK.into()]).unwrap();
    }

    let bundle = build(&src, &src_epoch).unwrap();
    let exported: Value = serde_json::from_str(&bundle.backup_json).unwrap();
    assert_eq!(
        exported["importPlaylistOrder"][first_id],
        json!([track2, entry1])
    );
    assert_eq!(
        exported["importPlaylistOrder"][second_id],
        json!([entry2, TRACK])
    );

    // Overwrite restores import playlist orders and cleans stale/removed keys.
    let dest_root = TempDirectory::new();
    let (dest, dest_epoch) = database(&dest_root, "42");
    let stale_id = "import:11111111-2861-4be1-8b08-a6a0fb0b0579";
    {
        let c = dest.0.lock().unwrap();
        c.execute(
            "INSERT INTO playlists(id,name) VALUES(?1,'Stale')",
            [stale_id],
        )
        .unwrap();
        playlist_order::save(&c, &dest.1, stale_id, &[TRACK.into()]).unwrap();
    }
    restore_with(
        &dest,
        || Ok(payload(&bundle)),
        ImportMode::Overwrite,
        &dest_epoch,
    )
    .unwrap();
    {
        let c = dest.0.lock().unwrap();
        assert_eq!(
            playlist_order::positions(&c, first_id).unwrap(),
            Some(vec![track2.into(), entry1.clone()])
        );
        assert_eq!(
            playlist_order::positions(&c, second_id).unwrap(),
            Some(vec![entry2.clone(), TRACK.into()])
        );
        assert_eq!(playlist_order::positions(&c, stale_id).unwrap(), None);
        let stale_key_exists: bool = c
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sync_info WHERE key=?1)",
                [format!("import-playlist-order:{stale_id}")],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!stale_key_exists);
    }

    // Merge preserves an existing local custom order while restoring missing orders.
    let merge_root = TempDirectory::new();
    let (merged, merge_epoch) = database(&merge_root, "42");
    {
        let c = merged.0.lock().unwrap();
        c.execute_batch(&format!(
            "INSERT INTO source_items(id,provider,bvid,cid)
                VALUES('{TRACK}','bilibili','BV1xx411c7mD',1);
             INSERT INTO tracks(id,source_item_id,title)
                VALUES('{TRACK}','{TRACK}','Song 1');
             INSERT INTO playlists(id,name) VALUES('{first_id}','Local Import 1');"
        ))
        .unwrap();
        playlist_order::save(&c, &merged.1, first_id, &[entry1.clone(), TRACK.into()]).unwrap();
    }
    restore_with(
        &merged,
        || Ok(payload(&bundle)),
        ImportMode::Merge,
        &merge_epoch,
    )
    .unwrap();
    {
        let c = merged.0.lock().unwrap();
        assert_eq!(
            playlist_order::positions(&c, first_id).unwrap(),
            Some(vec![entry1.clone(), TRACK.into()])
        );
        assert_eq!(
            playlist_order::positions(&c, second_id).unwrap(),
            Some(vec![entry2.clone(), TRACK.into()])
        );
    }

    // Overwrite with a backup that has no custom order resets surviving playlists to default order.
    let mut no_order: Value = serde_json::from_str(&bundle.backup_json).unwrap();
    no_order
        .as_object_mut()
        .unwrap()
        .remove("importPlaylistOrder");
    let no_order_library: library::Library = serde_json::from_value(no_order).unwrap();
    no_order_library.validate().unwrap();
    restore_with(
        &dest,
        || Ok(no_order_library),
        ImportMode::Overwrite,
        &dest_epoch,
    )
    .unwrap();
    {
        let c = dest.0.lock().unwrap();
        assert_eq!(playlist_order::positions(&c, first_id).unwrap(), None);
        assert_eq!(playlist_order::positions(&c, second_id).unwrap(), None);
    }

    // Validation rejects orders referencing playlists absent from the backup.
    let mut orphan: Value = serde_json::from_str(&bundle.backup_json).unwrap();
    orphan["importPlaylistOrder"][stale_id] = json!([TRACK]);
    let orphan_library: library::Library = serde_json::from_value(orphan).unwrap();
    assert!(orphan_library.validate().is_err());
}

#[test]
fn merge_listening_backup_takes_component_wise_max() {
    use crate::sync::statistics::{self, Bucket};
    use std::collections::BTreeMap;

    let source_id = uuid::Uuid::new_v4().to_string();
    let track_a = TRACK.to_owned();
    let track_b = "bilibili:BV1xx411c7mD:2".to_owned();
    let track_c = "bilibili:BV1xx411c7mD:3".to_owned();

    let src_root = TempDirectory::new();
    let (src, src_epoch) = database(&src_root, "42");
    {
        let c = src.0.lock().unwrap();
        statistics::init(&c, &src.1, "42").unwrap();
        let backup_bucket = Bucket {
            schema: 1,
            uid: "42".into(),
            source: source_id.clone(),
            month: "2026-12".into(),
            revision: 3,
            tracks: BTreeMap::from([
                (track_a.clone(), 80.0),
                (track_b.clone(), 90.0),
                (track_c.clone(), 50.0),
            ]),
            days: BTreeMap::from([("2026-12-01".into(), 200.0), ("2026-12-02".into(), 50.0)]),
            plays: BTreeMap::from([
                (track_a.clone(), 4.0),
                (track_b.clone(), 1.0),
                (track_c.clone(), 2.0),
            ]),
            day_plays: BTreeMap::from([("2026-12-01".into(), 2.0), ("2026-12-02".into(), 2.0)]),
            daily: BTreeMap::from([(
                "2026-12-01".into(),
                BTreeMap::from([(track_a.clone(), 80.0), (track_b.clone(), 90.0)]),
            )]),
            daily_plays: BTreeMap::from([(
                "2026-12-01".into(),
                BTreeMap::from([(track_a.clone(), 4.0)]),
            )]),
            names: BTreeMap::from([(track_c.clone(), ("Song C".into(), "Artist C".into()))]),
        };
        statistics::save(&c, &backup_bucket, false, false).unwrap();
    }
    let bundle = build(&src, &src_epoch).unwrap();

    let dest_root = TempDirectory::new();
    let (dest, dest_epoch) = database(&dest_root, "42");
    {
        let c = dest.0.lock().unwrap();
        statistics::init(&c, &dest.1, "42").unwrap();
        let existing = Bucket {
            schema: 1,
            uid: "42".into(),
            source: source_id.clone(),
            month: "2026-12".into(),
            revision: 2,
            tracks: BTreeMap::from([(track_a.clone(), 120.0), (track_b.clone(), 30.0)]),
            days: BTreeMap::from([("2026-12-01".into(), 150.0)]),
            plays: BTreeMap::from([(track_a.clone(), 2.0), (track_b.clone(), 1.0)]),
            day_plays: BTreeMap::from([("2026-12-01".into(), 3.0)]),
            daily: BTreeMap::from([(
                "2026-12-01".into(),
                BTreeMap::from([(track_a.clone(), 120.0), (track_b.clone(), 30.0)]),
            )]),
            daily_plays: BTreeMap::from([(
                "2026-12-01".into(),
                BTreeMap::from([(track_a.clone(), 2.0)]),
            )]),
            names: BTreeMap::from([(track_a.clone(), ("Song A".into(), "Artist A".into()))]),
        };
        statistics::save(&c, &existing, false, false).unwrap();
    }

    restore_with(
        &dest,
        || Ok(payload(&bundle)),
        ImportMode::Merge,
        &dest_epoch,
    )
    .unwrap();

    let c = dest.0.lock().unwrap();
    let merged = statistics::load(&c, &source_id, "2026-12")
        .unwrap()
        .unwrap();
    assert_eq!(merged.tracks.get(&track_a), Some(&120.0));
    assert_eq!(merged.tracks.get(&track_b), Some(&90.0));
    assert_eq!(merged.tracks.get(&track_c), Some(&50.0));
    assert_eq!(merged.days.get("2026-12-01"), Some(&200.0));
    assert_eq!(merged.days.get("2026-12-02"), Some(&50.0));
    assert_eq!(merged.plays.get(&track_a), Some(&4.0));
    assert_eq!(merged.plays.get(&track_b), Some(&1.0));
    assert_eq!(merged.plays.get(&track_c), Some(&2.0));
    assert_eq!(merged.day_plays.get("2026-12-01"), Some(&3.0));
    assert_eq!(merged.day_plays.get("2026-12-02"), Some(&2.0));
    assert_eq!(merged.daily["2026-12-01"].get(&track_a), Some(&120.0));
    assert_eq!(merged.daily["2026-12-01"].get(&track_b), Some(&90.0));
    assert_eq!(merged.daily_plays["2026-12-01"].get(&track_a), Some(&4.0));
    assert!(merged.names.contains_key(&track_a));
    assert!(merged.names.contains_key(&track_c));
}

#[tokio::test]
async fn restored_listening_statistics_propagate_through_initialized_webdav_statistics_v2() {
    use crate::sync::{Config, statistics, statistics_v2, test_dav};

    let (cfg, secret, _store, server) = test_dav::server().await;
    let init_device = |root: &TempDirectory, cfg: &Config| {
        let (db, epoch) = database(root, &cfg.uid);
        {
            let c = db.0.lock().unwrap();
            c.execute(
                "INSERT INTO sync_settings VALUES(1,?1)",
                [serde_json::to_string(cfg).unwrap()],
            )
            .unwrap();
            statistics::init(&c, &db.1, &cfg.uid).unwrap();
        }
        (db, epoch)
    };
    let add_seconds = |db: &Database, cfg: &Config, seconds: f64| {
        let c = db.0.lock().unwrap();
        let source = statistics::init(&c, &db.1, &cfg.uid).unwrap();
        let day: String = c
            .query_row("SELECT date('now','+8 hours')", [], |r| r.get(0))
            .unwrap();
        let month = &day[..7];
        let mut bucket =
            statistics::load(&c, &source, month)
                .unwrap()
                .unwrap_or(statistics::Bucket {
                    schema: 1,
                    uid: cfg.uid.clone(),
                    source: source.clone(),
                    month: month.into(),
                    ..Default::default()
                });
        *bucket.days.entry(day.clone()).or_default() += seconds;
        *bucket.tracks.entry(TRACK.into()).or_default() += seconds;
        *bucket
            .daily
            .entry(day)
            .or_default()
            .entry(TRACK.into())
            .or_default() += seconds;
        bucket.revision += 1;
        statistics::save(&c, &bucket, true, true).unwrap();
    };
    let total_seconds = |db: &Database, cfg: &Config| -> f64 {
        statistics::query(&db.0.lock().unwrap(), &db.1, &cfg.uid).unwrap()["total"]["seconds"]
            .as_f64()
            .unwrap()
    };

    let root_a = TempDirectory::new();
    let root_b = TempDirectory::new();
    let (dev_a, epoch_a) = init_device(&root_a, &cfg);
    let (dev_b, _) = init_device(&root_b, &cfg);

    // Initialize WebDAV statistics_v2 on both A and B first.
    add_seconds(&dev_a, &cfg, 40.0);
    statistics_v2::exchange(&dev_a, &cfg, &secret)
        .await
        .unwrap();
    statistics_v2::exchange(&dev_b, &cfg, &secret)
        .await
        .unwrap();
    assert_eq!(total_seconds(&dev_b, &cfg), 40.0);

    // Export a backup from an offline device C and restore in Merge mode onto A.
    let root_c = TempDirectory::new();
    let (dev_c, epoch_c) = database(&root_c, &cfg.uid);
    add_seconds(&dev_c, &cfg, 95.0);
    let backup_c = build(&dev_c, &epoch_c).unwrap();
    restore_with(
        &dev_a,
        || Ok(payload(&backup_c)),
        ImportMode::Merge,
        &epoch_a,
    )
    .unwrap();
    assert_eq!(total_seconds(&dev_a, &cfg), 135.0);

    // Subsequent WebDAV statistics_v2 sync must publish C's restored bucket to B.
    statistics_v2::exchange(&dev_a, &cfg, &secret)
        .await
        .unwrap();
    statistics_v2::exchange(&dev_b, &cfg, &secret)
        .await
        .unwrap();
    assert_eq!(total_seconds(&dev_b, &cfg), 135.0);

    // Export a backup from offline device D and restore in Overwrite mode onto A.
    let root_d = TempDirectory::new();
    let (dev_d, epoch_d) = database(&root_d, &cfg.uid);
    add_seconds(&dev_d, &cfg, 200.0);
    let backup_d = build(&dev_d, &epoch_d).unwrap();
    restore_with(
        &dev_a,
        || Ok(payload(&backup_d)),
        ImportMode::Overwrite,
        &epoch_a,
    )
    .unwrap();
    assert_eq!(total_seconds(&dev_a, &cfg), 200.0);

    // Overwrite must publish D's restored bucket without rewinding prior WebDAV totals.
    statistics_v2::exchange(&dev_a, &cfg, &secret)
        .await
        .unwrap();
    statistics_v2::exchange(&dev_b, &cfg, &secret)
        .await
        .unwrap();
    assert_eq!(total_seconds(&dev_b, &cfg), 335.0);

    server.abort();
}

#[tokio::test]
async fn merge_listening_restore_after_lease_recovery_never_tombstones_restored_counters() {
    use crate::sync::{Config, statistics, statistics_v2, test_dav};

    let (cfg, secret, _store, server) = test_dav::server().await;
    let init_device = |root: &TempDirectory, cfg: &Config| {
        let (db, epoch) = database(root, &cfg.uid);
        {
            let c = db.0.lock().unwrap();
            c.execute(
                "INSERT INTO sync_settings VALUES(1,?1)",
                [serde_json::to_string(cfg).unwrap()],
            )
            .unwrap();
            statistics::init(&c, &db.1, &cfg.uid).unwrap();
        }
        (db, epoch)
    };
    let total_seconds = |db: &Database, cfg: &Config| -> f64 {
        statistics::query(&db.0.lock().unwrap(), &db.1, &cfg.uid).unwrap()["total"]["seconds"]
            .as_f64()
            .unwrap()
    };

    let root_a = TempDirectory::new();
    let root_b = TempDirectory::new();
    let (dev_a, epoch_a) = init_device(&root_a, &cfg);
    let (dev_b, _) = init_device(&root_b, &cfg);

    // Record initial seconds under A's own source, publish via WebDAV so a lease exists.
    let (day, month, source_before) = {
        let c = dev_a.0.lock().unwrap();
        let source = statistics::init(&c, &dev_a.1, &cfg.uid).unwrap();
        let day: String = c
            .query_row("SELECT date('now','+8 hours')", [], |r| r.get(0))
            .unwrap();
        let month = day[..7].to_owned();
        let mut bucket = statistics::Bucket {
            schema: 1,
            uid: cfg.uid.clone(),
            source: source.clone(),
            month: month.clone(),
            revision: 1,
            ..Default::default()
        };
        bucket.days.insert(day.clone(), 40.0);
        bucket.tracks.insert(TRACK.into(), 40.0);
        bucket
            .daily
            .entry(day.clone())
            .or_default()
            .insert(TRACK.into(), 40.0);
        statistics::save(&c, &bucket, true, true).unwrap();
        (day, month, source)
    };
    statistics_v2::exchange(&dev_a, &cfg, &secret)
        .await
        .unwrap();
    statistics_v2::exchange(&dev_b, &cfg, &secret)
        .await
        .unwrap();
    assert_eq!(total_seconds(&dev_b, &cfg), 40.0);

    // Build a backup containing a higher counter for A's pre-recovery source.
    let root_backup = TempDirectory::new();
    let (dev_backup, epoch_backup) = database(&root_backup, &cfg.uid);
    {
        let c = dev_backup.0.lock().unwrap();
        statistics::init(&c, &dev_backup.1, &cfg.uid).unwrap();
        let mut bucket = statistics::Bucket {
            schema: 1,
            uid: cfg.uid.clone(),
            source: source_before.clone(),
            month: month.clone(),
            revision: 2,
            ..Default::default()
        };
        bucket.days.insert(day.clone(), 120.0);
        bucket.tracks.insert(TRACK.into(), 120.0);
        bucket
            .daily
            .entry(day.clone())
            .or_default()
            .insert(TRACK.into(), 120.0);
        statistics::save(&c, &bucket, false, false).unwrap();
    }
    let backup = build(&dev_backup, &epoch_backup).unwrap();

    // Remove the external writer lease directory so `ensure()` triggers lease recovery
    // (which rotates `listening_meta['source']` and clears `state.observed`) inside `fold_restored`.
    fs::remove_dir_all(dev_a.1.join("statistics-v2")).unwrap();

    restore_with(&dev_a, || Ok(payload(&backup)), ImportMode::Merge, &epoch_a).unwrap();

    let source_after = statistics::meta(&dev_a.0.lock().unwrap(), "source")
        .unwrap()
        .unwrap();
    assert_ne!(
        source_after, source_before,
        "lease recovery must rotate the local writer source"
    );

    // Subsequent exchanges must publish and preserve the restored 120s without emitting tombstones.
    statistics_v2::exchange(&dev_a, &cfg, &secret)
        .await
        .unwrap();
    statistics_v2::exchange(&dev_b, &cfg, &secret)
        .await
        .unwrap();
    assert_eq!(total_seconds(&dev_a, &cfg), 120.0);
    assert_eq!(total_seconds(&dev_b, &cfg), 120.0);

    // A second exchange ensures `capture()` remains clean after stabilization.
    statistics_v2::exchange(&dev_a, &cfg, &secret)
        .await
        .unwrap();
    statistics_v2::exchange(&dev_b, &cfg, &secret)
        .await
        .unwrap();
    assert_eq!(total_seconds(&dev_a, &cfg), 120.0);
    assert_eq!(total_seconds(&dev_b, &cfg), 120.0);

    server.abort();
}
