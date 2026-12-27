use super::*;
use crate::infrastructure::{
    database::account_session,
    migrations::migrate,
    repositories::{
        library::{LibraryRepository, MetadataPatch},
        lyrics::{LyricsRepository, SaveLyricsInput},
        playlists::PlaylistRepository,
    },
};
use std::{fs, path::Path, sync::Mutex};

fn library(root: &Path) -> (Database, String) {
    let c = Connection::open_in_memory().unwrap();
    migrate(&c).unwrap();
    let session = account_session(&c).unwrap();
    (Database(Mutex::new(c), root.to_owned()), session)
}

// One second of silent, unsigned 8-bit mono PCM. No external files or network.
fn audio(path: &Path) {
    let mut bytes = b"RIFF\x64\x1f\x00\x00WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x40\x1f\0\0\x01\0\x08\0data\x40\x1f\0\0".to_vec();
    bytes.resize(8044, 128);
    fs::write(path, bytes).unwrap();
}

fn select(db: &Database) -> TrackRecord {
    repo::page(&db.0.lock().unwrap(), None, 0, 10)
        .unwrap()
        .remove(0)
}

#[test]
fn desktop_references_are_safe_and_sidecars_are_loaded_lazily() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (db, session) = library(root);
    let song = root.join("01. Composer - Demo.WAV");
    audio(&song);
    fs::write(song.with_extension("lrc"), "\u{feff}[00:00]demo").unwrap();
    image::RgbImage::new(20, 10)
        .save(song.with_extension("png"))
        .unwrap();
    let report = import::scan(
        &db,
        &session,
        [Some(song.clone()), Some(song.clone()), None].into_iter(),
        false,
        0,
        |_| {},
    )
    .unwrap();
    assert_eq!(
        (report.imported, report.duplicates, report.failed),
        (1, 1, 1)
    );
    let track = select(&db);
    assert_eq!(track.id, track.bvid);
    assert_eq!(track.cid, 1);
    assert_eq!(track.duration_seconds, 1);
    assert_eq!(track.title, "Demo");
    assert_eq!(track.artist.as_deref(), Some("Composer"));
    assert_eq!(track.cover_url.as_ref(), Some(&track.id));
    assert!(
        !serde_json::to_string(&track)
            .unwrap()
            .contains(root.to_str().unwrap())
    );
    assert_eq!(
        read_lyrics(&db, &session, &track.id).unwrap().as_deref(),
        Some("[00:00]demo")
    );
    assert!(
        read_media(&db, &session, &track.id, files::cover)
            .unwrap()
            .unwrap()
            .starts_with("data:image/jpeg;base64,")
    );
    assert!(audio_path(&db, "changed", &track.id).is_err());
    assert!(audio_path(&db, &session, song.to_str().unwrap()).is_err());
    assert_eq!(remove(&db, &session, &[track.id]).unwrap(), 1);
    assert!(
        song.exists() && song.with_extension("png").exists() && song.with_extension("lrc").exists()
    );
}

#[test]
fn mobile_copies_dedup_by_content_and_are_removed_only_on_explicit_root_removal() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (db, session) = library(root);
    let stage = root.join("stage");
    for n in ["10", "2"] {
        let folder = stage.join(n);
        fs::create_dir_all(&folder).unwrap();
        audio(&folder.join(format!("{n}.wav")));
        fs::write(folder.join(format!("{n}.lrc")), "[00:00]demo").unwrap();
    }
    let report = import::scan(
        &db,
        &session,
        import::staged(&stage).unwrap(),
        true,
        0,
        |_| {},
    )
    .unwrap();
    assert_eq!((report.imported, report.duplicates), (1, 1));
    assert_eq!(root.join("local-music").read_dir().unwrap().count(), 1);
    let first = select(&db);
    assert_eq!(first.title, "2");
    let id = first.id;
    let ids = std::slice::from_ref(&id);
    let path = audio_path(&db, &session, &id).unwrap();
    assert!(path.starts_with(root.join("local-music")));
    let playlist = save_name(&db, &session, None, "Local", ids).unwrap();
    assert_eq!(membership(&db, &session, &playlist, ids, true).unwrap(), 0);
    assert_eq!(membership(&db, &session, &playlist, ids, false).unwrap(), 1);
    assert!(path.exists());
    assert!(remove(&db, "other", ids).is_err());
    assert!(path.exists());
    assert_eq!(membership(&db, &session, &playlist, ids, true).unwrap(), 1);
    let unowned = path.with_file_name("unrelated.wav");
    audio(&unowned);
    assert_eq!(remove(&db, &session, ids).unwrap(), 1);
    assert!(!path.exists() && !path.with_extension("lrc").exists());
    assert!(unowned.exists());
    let summary = repo::summary(&db.0.lock().unwrap()).unwrap();
    assert_eq!(summary.total, 0);
    assert_eq!(summary.playlists[0].count, 0);
}

#[test]
fn mobile_changed_copy_and_forged_paths_are_not_deleted() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (db, session) = library(root);
    let song = root.join("demo.wav");
    audio(&song);
    import::scan(
        &db,
        &session,
        [Some(song.clone())].into_iter(),
        true,
        0,
        |_| {},
    )
    .unwrap();
    let id = select(&db).id;
    let path = audio_path(&db, &session, &id).unwrap();
    let mut file = repo::file(&db.0.lock().unwrap(), &id).unwrap().unwrap();
    file.path = path.to_string_lossy().into_owned();
    files::delete_copy(root, &id, &file);
    assert!(path.exists());
    fs::write(&path, "replaced").unwrap();
    remove(&db, &session, &[id]).unwrap();
    assert_eq!(fs::read_to_string(path).unwrap(), "replaced");
}

#[test]
fn session_change_during_scan_cleans_up_uncommitted_copies() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (db, session) = library(root);
    let song = root.join("demo.wav");
    audio(&song);
    let inputs = std::iter::once_with(|| {
        db.0.lock()
            .unwrap()
            .execute("UPDATE account_session SET token='other'", [])
            .unwrap();
        Some(song)
    });
    assert!(import::scan(&db, &session, inputs, true, 0, |_| {}).is_err());
    assert_eq!(repo::summary(&db.0.lock().unwrap()).unwrap().total, 0);
    assert_eq!(root.join("local-music").read_dir().unwrap().count(), 0);
}

#[test]
fn lyrics_metadata_and_playlist_memberships_stay_local_through_cloud_round_trip() {
    let temp = tempfile::tempdir().unwrap();
    let (db, session) = library(temp.path());
    let path = temp.path().join("Private.wav");
    audio(&path);
    import::scan(&db, &session, [Some(path)].into_iter(), false, 0, |_| {}).unwrap();
    let id = select(&db).id;
    let ids = std::slice::from_ref(&id);
    let mixed = [id.clone(), "bilibili:BV1:1".into()];
    assert!(save_name(&db, &session, None, "Bad", &mixed).is_err());
    let playlist = save_name(&db, &session, None, "Local", ids).unwrap();
    let c = db.0.lock().unwrap();
    assert_eq!(repo::summary(&c).unwrap().playlists.len(), 1);
    assert!(LibraryRepository::get(&c, &id).unwrap().is_none());
    assert!(LibraryRepository::get_playable(&c, &id).unwrap().is_some());
    let ordinary = uuid::Uuid::new_v4().to_string();
    PlaylistRepository::create(&c, &ordinary, "Cloud").unwrap();
    assert!(PlaylistRepository::add_tracks(&c, &ordinary, ids, true).is_err());
    let art = repo::fill_cover(&c, &id, "https://example.com/demo.jpg")
        .unwrap()
        .unwrap();
    assert_eq!(
        art.cover_url.as_deref(),
        Some("https://example.com/demo.jpg")
    );
    assert!(
        repo::fill_cover(&c, &id, "https://example.com/late.jpg")
            .unwrap()
            .is_none()
    );
    let patch = MetadataPatch {
        title: "Private title".into(),
        artist: None,
        album: None,
        cover_url: None,
    };
    let lyrics = SaveLyricsInput {
        provider: "qq".into(),
        provider_lyric_id: "42".into(),
        raw_text: "[00:00]demo".into(),
        parsed_json: r#"[{"timeMs":0,"text":"demo"}]"#.into(),
    };
    let (_, new) =
        crate::interface::batch_matching::save_manual_pair_in_tx(&c, &id, patch, &lyrics).unwrap();
    assert_eq!(new.title, "Private title");
    LyricsRepository::set_bias(&c, &id, -250).unwrap();
    let snapshot = crate::sync::storage::export(&c, "42", true).unwrap();
    let json = serde_json::to_string(&snapshot).unwrap();
    assert!(!json.contains(&id) && !json.contains(&playlist) && !json.contains("Private"));
    crate::sync::storage::apply(&c, &snapshot, true).unwrap();
    migrate(&c).unwrap();
    assert_eq!(
        repo::page(&c, Some(&playlist), 0, 20).unwrap()[0].title,
        "Private title"
    );
    assert_eq!(
        LyricsRepository::get(&c, &id).unwrap().unwrap().bias_ms,
        -250
    );
}

#[test]
fn paging_preserves_order_beyond_legacy_playlist_import_limit() {
    let temp = tempfile::tempdir().unwrap();
    let (db, session) = library(temp.path());
    let ids: Vec<String> = (0..5003).map(|n| format!("local:music:{n}")).collect();
    run_scoped_write_tx(&db, &session, |tx| {
        for id in &ids {
            repo::insert(
                tx,
                &repo::ImportTrack {
                    id: id.clone(),
                    file: repo::AudioFile {
                        path: format!("{id}.wav"),
                        fingerprint: None,
                    },
                    title: id.clone(),
                    artist: None,
                    album: None,
                    duration: 1,
                    has_cover: false,
                },
            )
            .unwrap();
        }
        Ok(())
    })
    .unwrap();
    let playlist = save_name(&db, &session, None, "All", &ids).unwrap();
    let c = db.0.lock().unwrap();
    assert_eq!(repo::summary(&c).unwrap().total, 5003);
    for page in [None, Some(playlist.as_str())] {
        let rows = repo::page(&c, page, 5000, 100).unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].id, ids[5000]);
        assert_eq!(rows[2].id, ids[5002]);
    }
}

#[test]
fn embedded_tags_supply_title_artist_album_cover_and_lyrics_without_exposing_file_paths() {
    use lofty::{
        config::WriteOptions,
        picture::{Picture, PictureType},
        tag::{Accessor, ItemKey, Tag, TagExt, TagType},
    };
    let temp = tempfile::tempdir().unwrap();
    let (db, session) = library(temp.path());
    let path = temp.path().join("ignore - filename.wav");
    audio(&path);
    let mut tag = Tag::new(TagType::Id3v2);
    tag.set_title("Tagged".into());
    tag.set_artist("Example".into());
    tag.set_album("Collection".into());
    tag.insert_text(ItemKey::UnsyncLyrics, "[00:00]sample".into());
    let mut source = include_bytes!("../../../tests/fixtures/tag-cover.png").as_slice();
    let mut picture = Picture::from_reader(&mut source).unwrap();
    picture.set_pic_type(PictureType::CoverFront);
    tag.push_picture(picture);
    tag.save_to_path(&path, WriteOptions::default()).unwrap();
    let invalid = temp.path().join("bad.mp3");
    fs::write(&invalid, b"not an audio file").unwrap();
    let report = import::scan(
        &db,
        &session,
        [Some(path), Some(invalid)].into_iter(),
        false,
        0,
        |_| {},
    )
    .unwrap();
    assert_eq!((report.imported, report.failed), (1, 1));
    let song = select(&db);
    assert_eq!(song.title, "Tagged");
    assert_eq!(song.artist.as_deref(), Some("Example"));
    assert_eq!(song.album.as_deref(), Some("Collection"));
    assert_eq!(song.cover_url.as_ref(), Some(&song.id));
    assert_eq!(
        read_lyrics(&db, &session, &song.id).unwrap().as_deref(),
        Some("[00:00]sample")
    );
    assert!(
        read_media(&db, &session, &song.id, files::cover)
            .unwrap()
            .unwrap()
            .starts_with("data:image/jpeg;base64,")
    );
}
