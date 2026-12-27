//! Local-only media. Nothing in the TrackRecord exposed to the renderer holds a
//! filesystem path. Only imports in local_music_tracks (never legacy rows) qualify.
use super::library::{LibraryRepository, TrackRecord};
use rusqlite::{Connection, OptionalExtension, Result, params};
use serde::Serialize;

pub const PREFIX: &str = "local:music:";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
pub struct LocalMusicSummary {
    pub total: u32,
    pub playlists: Vec<LocalMusicPlaylist>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
pub struct LocalMusicPlaylist {
    pub id: String,
    pub name: String,
    pub count: u32,
}

pub fn summary(c: &Connection) -> Result<LocalMusicSummary> {
    let total = c.query_row("SELECT COUNT(*) FROM local_music_tracks", [], |r| r.get(0))?;
    let mut q = c.prepare(
        "SELECT p.id,p.name,(SELECT count(*) FROM local_music_items WHERE playlist_id=p.id)
         FROM local_music_playlists p ORDER BY p.rowid DESC",
    )?;
    let playlists = q
        .query_map([], |row| {
            Ok(LocalMusicPlaylist {
                id: row.get(0)?,
                name: row.get(1)?,
                count: row.get(2)?,
            })
        })?
        .collect::<Result<_>>()?;
    Ok(LocalMusicSummary { total, playlists })
}

// Page ids before joining so even a deep page doesn't hydrate previous rows.
const SELECT: &str =
    "SELECT t.id,s.bvid,NULL,s.cid,s.page,
     COALESCE(NULLIF(m.title,''),t.title),COALESCE(m.artist,t.artist),COALESCE(m.album,t.album),
     COALESCE(NULLIF(m.cover_url,''),t.cover_url),t.duration_seconds,NULL,NULL,0,t.title,s.source_title,
     NULLIF(m.title,'') IS NOT NULL,NULL,NULL,NULL,NULL
     FROM page JOIN tracks t ON t.id=page.track_id
     JOIN source_items s ON s.id=t.source_item_id AND s.provider='local'
     LEFT JOIN metadata_overrides m ON m.track_id=t.id";

pub fn page(
    c: &Connection,
    playlist_id: Option<&str>,
    offset: u32,
    limit: u32,
) -> Result<Vec<TrackRecord>> {
    let source = if playlist_id.is_some() {
        "local_music_items WHERE playlist_id=?1"
    } else {
        "local_music_tracks WHERE ?1 IS NULL"
    };
    let sql = format!("WITH page AS (SELECT track_id,rowid AS seq FROM {source} ORDER BY rowid LIMIT ?2 OFFSET ?3)
        {SELECT} ORDER BY page.seq");
    c.prepare_cached(&sql)?
        .query_map(
            params![playlist_id, limit, offset],
            LibraryRepository::map_row,
        )?
        .collect()
}

pub fn get(c: &Connection, id: &str) -> Result<Option<TrackRecord>> {
    c.prepare_cached(&format!(
        "WITH page AS (SELECT track_id FROM local_music_tracks WHERE track_id=?1) {SELECT}"
    ))?
    .query_row([id], LibraryRepository::map_row)
    .optional()
}

pub struct AudioFile {
    pub path: String,
    pub fingerprint: Option<String>,
}

pub fn file(c: &Connection, id: &str) -> Result<Option<AudioFile>> {
    c.prepare_cached(
        "SELECT a.path,l.fingerprint FROM local_audio a
         JOIN local_music_tracks l ON l.track_id=a.track_id WHERE a.track_id=?1",
    )?
    .query_row([id], |r| {
        Ok(AudioFile {
            path: r.get(0)?,
            fingerprint: r.get(1)?,
        })
    })
    .optional()
}

pub struct ImportTrack {
    pub id: String,
    pub file: AudioFile,
    pub title: String,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub duration: i64,
    pub has_cover: bool,
}

/// Called inside the account-scoped write transaction. Deduplication keys differ:
/// a path selected by the desktop user, or a digest for an imported private copy.
pub fn insert(c: &Connection, item: &ImportTrack) -> Result<bool> {
    let id = &item.id;
    let duplicate: bool = c
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM local_audio WHERE path=?1)
         OR EXISTS(SELECT 1 FROM local_music_tracks WHERE fingerprint=?2)",
        )?
        .query_row(params![item.file.path, item.file.fingerprint], |r| r.get(0))?;
    if duplicate {
        return Ok(false);
    }
    c.prepare_cached(
        "INSERT INTO source_items(id,provider,bvid,cid,page,source_title)
                      VALUES(?1,'local',?1,1,1,?2)",
    )?
    .execute(params![id, item.title])?;
    c.prepare_cached(
        "INSERT INTO tracks(id,source_item_id,title,artist,album,duration_seconds,cover_url)
                      VALUES(?1,?1,?2,?3,?4,?5,?6)",
    )?
    .execute(params![
        id,
        item.title,
        item.artist,
        item.album,
        item.duration,
        item.has_cover.then_some(id)
    ])?;
    c.prepare_cached("INSERT INTO local_audio(track_id,path) VALUES(?1,?2)")?
        .execute(params![id, item.file.path])?;
    c.prepare_cached("INSERT INTO local_music_tracks(track_id,fingerprint) VALUES(?1,?2)")?
        .execute(params![id, item.file.fingerprint])?;
    Ok(true)
}

pub fn remove(c: &Connection, id: &str) -> Result<Option<AudioFile>> {
    let Some(file) = file(c, id)? else {
        return Ok(None);
    };
    if c.prepare_cached("DELETE FROM source_items WHERE provider='local' AND id=?1")?
        .execute([id])?
        != 1
    {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    c.prepare_cached("DELETE FROM playback_positions WHERE track_id=?1")?
        .execute([id])?;
    Ok(Some(file))
}

pub fn fill_cover(c: &Connection, id: &str, url: &str) -> Result<Option<TrackRecord>> {
    let changed = c.execute(
        "UPDATE tracks SET cover_url=?2 WHERE id=?1 AND COALESCE(cover_url,'')=''
         AND EXISTS (SELECT 1 FROM local_music_tracks WHERE track_id=?1)
         AND NOT EXISTS (SELECT 1 FROM metadata_overrides WHERE track_id=?1 AND
                         (source='manual' OR COALESCE(cover_url,'')<>''))",
        params![id, url],
    )?;
    if changed == 0 {
        return Ok(None);
    }
    get(c, id)
}
