use super::{
    imported_entries,
    library::{LibraryRepository, TrackRecord},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;

use crate::sync::{favorite_order, playlist_order};

pub const FAVORITES_PLAYLIST_ID: &str = "system:favorites";
// Keep newly liked tracks ahead of the explicitly ordered ones.
const FAVORITE_ORDER_CTE: &str =
    "WITH desired AS MATERIALIZED (SELECT value AS track_id,key AS position FROM json_each(?1))";
const FAVORITE_ORDER_JOIN: &str = "LEFT JOIN desired ON desired.track_id=f.track_id";
const FAVORITE_ORDER: &str =
    "ORDER BY desired.position IS NOT NULL,desired.position,f.created_at DESC,f.rowid DESC";
const PLAYLIST_LIST_SQL: &str = "WITH bilibili_items AS (
    SELECT pi.playlist_id, pi.track_id,
           ROW_NUMBER() OVER (
               PARTITION BY pi.playlist_id
               ORDER BY pi.position,
                        CASE WHEN pi.playlist_id NOT LIKE 'import:%' THEN pi.track_id END,
                        pi.created_at DESC,
                        pi.rowid DESC
           ) AS rn
    FROM playlist_items pi
    JOIN tracks t ON t.id=pi.track_id
    JOIN source_items s ON s.id=t.source_item_id AND s.provider='bilibili'
),
counts AS (
    SELECT playlist_id, COUNT(*) AS track_count
    FROM bilibili_items
    GROUP BY playlist_id
),
first_tracks AS (
    SELECT bi.playlist_id, bi.track_id, NULLIF(COALESCE(m.cover_url,t.cover_url),'') AS cover_url
    FROM bilibili_items bi
    JOIN tracks t ON t.id=bi.track_id
    LEFT JOIN metadata_overrides m ON m.track_id=t.id
    WHERE bi.rn=1
)
SELECT p.id, p.name, p.description,
       COALESCE(NULLIF(p.cover_url,''), ft.cover_url),
       COALESCE(c.track_count, 0),
       COALESCE((julianday(p.created_at)-2440587.5)*86400, 0),
       p.cover_url,
       ft.track_id
FROM playlists p
LEFT JOIN counts c ON c.playlist_id=p.id
LEFT JOIN first_tracks ft ON ft.playlist_id=p.id
ORDER BY p.created_at DESC, p.rowid DESC";

const PLAYLIST_GET_SQL: &str = "WITH bilibili_items AS (
    SELECT pi.playlist_id, pi.track_id,
           ROW_NUMBER() OVER (
               PARTITION BY pi.playlist_id
               ORDER BY pi.position,
                        CASE WHEN pi.playlist_id NOT LIKE 'import:%' THEN pi.track_id END,
                        pi.created_at DESC,
                        pi.rowid DESC
           ) AS rn
    FROM playlist_items pi
    JOIN tracks t ON t.id=pi.track_id
    JOIN source_items s ON s.id=t.source_item_id AND s.provider='bilibili'
    WHERE pi.playlist_id=?1
),
counts AS (
    SELECT playlist_id, COUNT(*) AS track_count
    FROM bilibili_items
    GROUP BY playlist_id
),
first_tracks AS (
    SELECT bi.playlist_id, bi.track_id, NULLIF(COALESCE(m.cover_url,t.cover_url),'') AS cover_url
    FROM bilibili_items bi
    JOIN tracks t ON t.id=bi.track_id
    LEFT JOIN metadata_overrides m ON m.track_id=t.id
    WHERE bi.rn=1
)
SELECT p.id, p.name, p.description,
       COALESCE(NULLIF(p.cover_url,''), ft.cover_url),
       COALESCE(c.track_count, 0),
       COALESCE((julianday(p.created_at)-2440587.5)*86400, 0),
       p.cover_url,
       ft.track_id
FROM playlists p
LEFT JOIN counts c ON c.playlist_id=p.id
LEFT JOIN first_tracks ft ON ft.playlist_id=p.id
WHERE p.id=?1";

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct PlaylistRecord {
    pub id: String,
    pub name: String,
    pub description: String,
    pub cover_url: Option<String>,
    pub track_count: i64,
    pub is_system: bool,
    pub added_at: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bili_folder_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bili_read_only: Option<bool>,
}

pub struct PlaylistRepository;

impl PlaylistRepository {
    pub fn create(
        connection: &Connection,
        id: &str,
        name: &str,
    ) -> rusqlite::Result<PlaylistRecord> {
        Self::ensure_custom(id)?;
        connection.execute(
            "INSERT INTO playlists(id,name,created_at) VALUES (?1,?2,strftime('%Y-%m-%d %H:%M:%f','now'))",
            params![id, name.trim()],
        )?;
        Self::get(connection, id)
    }

    pub fn list(connection: &Connection) -> rusqlite::Result<Vec<PlaylistRecord>> {
        let mut statement = connection.prepare(PLAYLIST_LIST_SQL)?;
        let mut playlists = vec![Self::get(connection, FAVORITES_PLAYLIST_ID)?];
        playlists.extend(
            statement
                .query_map([], |row| Self::map_with_ordered_cover(connection, row))?
                .collect::<rusqlite::Result<Vec<_>>>()?,
        );
        Ok(playlists)
    }

    pub fn get(connection: &Connection, id: &str) -> rusqlite::Result<PlaylistRecord> {
        if id == FAVORITES_PLAYLIST_ID {
            return Ok(PlaylistRecord {
                id: id.into(),
                name: "我喜欢".into(),
                description: "点击红心收藏的歌曲 · 默认歌单".into(),
                cover_url: connection.query_row(
                    &format!("{FAVORITE_ORDER_CTE} SELECT (SELECT NULLIF(COALESCE(m.cover_url,t.cover_url),'') FROM favorites f JOIN tracks t ON t.id=f.track_id JOIN source_items s ON s.id=t.source_item_id AND s.provider='bilibili' LEFT JOIN metadata_overrides m ON m.track_id=t.id {FAVORITE_ORDER_JOIN} {FAVORITE_ORDER} LIMIT 1)"),
                    [favorite_order::positions(connection)?],
                    |row| row.get(0),
                )?,
                track_count: connection
                    .query_row("SELECT COUNT(*) FROM favorites f JOIN tracks t ON t.id=f.track_id JOIN source_items s ON s.id=t.source_item_id WHERE s.provider='bilibili'", [], |row| row.get(0))?,
                is_system: true,
                added_at: 0.0,
                bili_folder_id: None,
                bili_read_only: None,
            });
        }
        connection.query_row(PLAYLIST_GET_SQL, params![id], |row| {
            Self::map_with_ordered_cover(connection, row)
        })
    }

    fn map_with_ordered_cover(
        connection: &Connection,
        row: &rusqlite::Row<'_>,
    ) -> rusqlite::Result<PlaylistRecord> {
        let mut playlist = Self::map_row(row)?;
        let cover: Option<String> = row.get(6)?;
        let default_first_track_id: Option<String> = row.get(7)?;
        if playlist.id.starts_with("import:")
            && cover.as_deref().is_none_or(str::is_empty)
            && let Some(first_track_id) = default_first_track_id.as_deref()
            && let Some(order) = playlist_order::positions(connection, &playlist.id)?
            && let Some(ordered_cover) =
                Self::ordered_import_first_cover(connection, &playlist.id, first_track_id, &order)?
        {
            playlist.cover_url = ordered_cover;
        }
        Ok(playlist)
    }

    /// Resolve the first-track cover of a custom-ordered `import:*` playlist via a single
    /// targeted `LIMIT 1` SQL query without materializing `Vec<TrackRecord>`.
    fn ordered_import_first_cover(
        connection: &Connection,
        playlist_id: &str,
        default_first_track_id: &str,
        order: &[String],
    ) -> rusqlite::Result<Option<Option<String>>> {
        if order.is_empty() {
            return Ok(None);
        }
        let entries = imported_entries::entry_ids_by_track(connection, playlist_id)
            .map_err(rusqlite::Error::InvalidParameterName)?;
        let first_key = entries
            .get(default_first_track_id)
            .map(String::as_str)
            .unwrap_or(default_first_track_id);
        // Unranked tracks remain in their default slots; if slot 0 is unranked,
        // `default_first_track_id` stays first and its cover is already resolved.
        if !order.iter().any(|key| key == first_key) {
            return Ok(None);
        }
        let entry_to_track: HashMap<&str, &str> = entries
            .iter()
            .map(|(track_id, entry_id)| (entry_id.as_str(), track_id.as_str()))
            .collect();
        let ordered_track_ids: Vec<&str> = order
            .iter()
            .filter_map(|key| {
                if let Some(&track_id) = entry_to_track.get(key.as_str()) {
                    Some(track_id)
                } else if !entries.contains_key(key.as_str()) {
                    Some(key.as_str())
                } else {
                    None
                }
            })
            .collect();
        if ordered_track_ids.is_empty() {
            return Ok(None);
        }
        let ids_json = serde_json::to_string(&ordered_track_ids)
            .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
        connection
            .query_row(
                "WITH ranked AS (SELECT value AS track_id, key AS rank FROM json_each(?2))
                 SELECT NULLIF(COALESCE(m.cover_url, t.cover_url), '')
                 FROM ranked r
                 JOIN playlist_items pi ON pi.playlist_id=?1 AND pi.track_id=r.track_id
                 JOIN tracks t ON t.id=pi.track_id
                 JOIN source_items s ON s.id=t.source_item_id AND s.provider='bilibili'
                 LEFT JOIN metadata_overrides m ON m.track_id=t.id
                 ORDER BY r.rank
                 LIMIT 1",
                params![playlist_id, ids_json],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()
    }

    pub fn tracks(connection: &Connection, id: &str) -> rusqlite::Result<Vec<TrackRecord>> {
        if id == FAVORITES_PLAYLIST_ID {
            let mut statement = connection.prepare(&format!(
                "{FAVORITE_ORDER_CTE} {} {FAVORITE_ORDER_JOIN} WHERE f.track_id IS NOT NULL {FAVORITE_ORDER}",
                LibraryRepository::select_sql()
            ))?;
            return statement
                .query_map(
                    [favorite_order::positions(connection)?],
                    LibraryRepository::map_row,
                )?
                .collect();
        }
        let order = if id.starts_with("import:") {
            playlist_order::positions(connection, id)?
        } else {
            None
        };
        Self::custom_tracks(connection, id, order.as_deref())
    }

    fn custom_tracks(
        connection: &Connection,
        id: &str,
        order: Option<&[String]>,
    ) -> rusqlite::Result<Vec<TrackRecord>> {
        let mut statement = connection.prepare(&format!("{} JOIN playlist_items pi ON pi.track_id=t.id WHERE pi.playlist_id=?1 ORDER BY pi.position,CASE WHEN pi.playlist_id NOT LIKE 'import:%' THEN pi.track_id END,pi.created_at DESC,pi.rowid DESC", LibraryRepository::select_sql()))?;
        let mut tracks = statement
            .query_map(params![id], LibraryRepository::map_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if let Some(order) = order {
            let entries = imported_entries::entry_ids_by_track(connection, id)
                .map_err(rusqlite::Error::InvalidParameterName)?;
            let ranks: HashMap<_, _> = order
                .iter()
                .enumerate()
                .map(|(rank, id)| (id, rank))
                .collect();
            let mut ranked_slots: Vec<_> = tracks
                .iter()
                .enumerate()
                .filter_map(|(index, track)| {
                    ranks
                        .get(entries.get(&track.id).unwrap_or(&track.id))
                        .map(|rank| (index, *rank))
                })
                .collect();
            // Keep songs matched or added since the last edit in their usual slots.
            let slots = ranked_slots
                .iter()
                .map(|&(index, _)| index)
                .collect::<Vec<_>>();
            ranked_slots.sort_unstable_by_key(|&(_, rank)| rank);
            let ranked = ranked_slots
                .into_iter()
                .map(|(index, _)| tracks[index].clone())
                .collect::<Vec<_>>();
            for (slot, track) in slots.into_iter().zip(ranked) {
                tracks[slot] = track;
            }
        }
        Ok(tracks)
    }

    pub fn reorder(
        connection: &mut Connection,
        root: &Path,
        playlist_id: &str,
        expected: &[String],
        ordered: &[String],
    ) -> rusqlite::Result<bool> {
        let tx = connection.transaction()?;
        let changed = Self::reorder_in_transaction(&tx, root, playlist_id, expected, ordered)?;
        if changed {
            tx.commit()?;
        }
        Ok(changed)
    }

    pub(crate) fn reorder_in_transaction(
        tx: &Connection,
        root: &Path,
        playlist_id: &str,
        expected: &[String],
        ordered: &[String],
    ) -> rusqlite::Result<bool> {
        let current = Self::tracks(tx, playlist_id)?;
        if !current.iter().map(|track| &track.id).eq(expected)
            || expected.iter().collect::<std::collections::BTreeSet<_>>()
                != ordered.iter().collect()
            || expected.len() != ordered.len()
        {
            return Ok(false);
        }
        let favorite = playlist_id == FAVORITES_PLAYLIST_ID;
        if favorite {
            favorite_order::save(tx, root, ordered)?;
        } else if expected != ordered {
            if playlist_id.starts_with("import:") && imported_entries::has_entries(tx, playlist_id)?
            {
                let entries = imported_entries::entry_ids_by_track(tx, playlist_id)
                    .map_err(rusqlite::Error::InvalidParameterName)?;
                let order = ordered
                    .iter()
                    .map(|id| entries.get(id).unwrap_or(id).clone())
                    .collect::<Vec<_>>();
                playlist_order::save(tx, root, playlist_id, &order)?;
            } else {
                let mut update = tx.prepare(
                    "UPDATE playlist_items SET position=?3 WHERE playlist_id=?1 AND track_id=?2 AND position<>?3",
                )?;
                for (index, id) in ordered.iter().enumerate() {
                    update.execute(params![playlist_id, id, index as i64])?;
                }
            }
        }
        super::list_preferences::init(tx)?;
        super::list_preferences::save_in_transaction(
            tx,
            &[super::list_preferences::Preference {
                entity: if favorite {
                    "view:favorites".into()
                } else {
                    format!("playlist:{playlist_id}")
                },
                display_rank: None,
                sort_rule: Some("source:asc".into()),
            }],
        )
        .map_err(rusqlite::Error::InvalidParameterName)?;
        Ok(true)
    }

    #[cfg(test)]
    pub fn replace_video(
        connection: &mut Connection,
        root: &Path,
        playlist_id: &str,
        previous: &str,
        track: &super::library::TrackInput,
        keep_existing: Option<bool>,
    ) -> rusqlite::Result<Option<&'static str>> {
        let tx = connection.transaction()?;
        let result = Self::replace_video_in_transaction(
            &tx,
            root,
            playlist_id,
            previous,
            track,
            keep_existing,
        )?;
        tx.commit()?;
        Ok(result)
    }

    pub(crate) fn replace_video_in_transaction(
        tx: &Connection,
        root: &Path,
        playlist_id: &str,
        previous: &str,
        track: &super::library::TrackInput,
        keep_existing: Option<bool>,
    ) -> rusqlite::Result<Option<&'static str>> {
        let favorite = playlist_id == FAVORITES_PLAYLIST_ID;
        if !favorite && super::imported_entries::owned(tx, playlist_id, previous)? {
            return Ok(Some("imported"));
        }
        let exists = |id: &str| {
            if favorite {
                tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM favorites WHERE track_id=?1)",
                    [id],
                    |row| row.get::<_, bool>(0),
                )
            } else {
                tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM playlist_items WHERE playlist_id=?1 AND track_id=?2)",
                    params![playlist_id, id],
                    |row| row.get::<_, bool>(0),
                )
            }
        };
        if !exists(previous)? {
            return Ok(Some("changed"));
        }
        if track.id == previous {
            return Ok(None);
        }
        let already_present = exists(&track.id)?;
        if already_present && keep_existing.is_none() {
            return Ok(Some("duplicate"));
        }
        if !already_present && keep_existing.is_some() {
            return Ok(Some("changed"));
        }
        let move_to_previous = keep_existing != Some(true);
        if favorite {
            let positions = Self::tracks(tx, playlist_id)?
                .into_iter()
                .filter_map(|item| {
                    if item.id == previous {
                        move_to_previous.then(|| track.id.clone())
                    } else if move_to_previous && item.id == track.id {
                        None
                    } else {
                        Some(item.id)
                    }
                })
                .collect::<Vec<_>>();
            favorite_order::save(tx, root, &positions)?;
        }
        if already_present && keep_existing == Some(false) {
            // The competing track takes the original slot, so keep its edits.
            Self::unlink_track(tx, playlist_id, &track.id)?;
        }
        if move_to_previous
            && playlist_id.starts_with("import:")
            && let Some(order) = playlist_order::positions(tx, playlist_id)?
            && order.iter().any(|key| key == previous || key == &track.id)
        {
            let order = order
                .into_iter()
                .filter_map(|key| {
                    if key == previous {
                        Some(track.id.clone())
                    } else {
                        (key != track.id).then_some(key)
                    }
                })
                .collect::<Vec<_>>();
            playlist_order::save(tx, root, playlist_id, &order)?;
        }
        if move_to_previous {
            LibraryRepository::upsert_source(tx, track)?;
            if favorite {
                tx.execute(
                    "UPDATE favorites SET track_id=?2 WHERE track_id=?1",
                    params![previous, track.id],
                )?;
            } else {
                tx.execute(
                    "UPDATE playlist_items SET track_id=?3 WHERE playlist_id=?1 AND track_id=?2",
                    params![playlist_id, previous, track.id],
                )?;
            }
        } else {
            Self::unlink_track(tx, playlist_id, previous)?;
        }
        super::track_cleanup::collect_unreferenced(tx, &[previous.to_owned()])?;
        if !favorite {
            tx.execute(
                "UPDATE playlists SET updated_at=CURRENT_TIMESTAMP WHERE id=?1",
                [playlist_id],
            )?;
        }
        Ok(None)
    }

    pub fn add_track(
        connection: &Connection,
        playlist_id: &str,
        track_id: &str,
    ) -> rusqlite::Result<()> {
        Self::add_tracks(connection, playlist_id, &[track_id.to_owned()], false)
    }

    pub fn add_tracks(
        connection: &Connection,
        playlist_id: &str,
        track_ids: &[String],
        append: bool,
    ) -> rusqlite::Result<()> {
        let tx = connection.unchecked_transaction()?;
        Self::add_tracks_in_transaction(&tx, playlist_id, track_ids, append)?;
        tx.commit()
    }

    pub(crate) fn add_tracks_in_transaction(
        tx: &Connection,
        playlist_id: &str,
        track_ids: &[String],
        append: bool,
    ) -> rusqlite::Result<()> {
        if track_ids
            .iter()
            .any(|id| id.starts_with(super::local_music::PREFIX))
        {
            return Err(rusqlite::Error::InvalidQuery);
        }
        let mut seen = std::collections::HashSet::new();
        let ids = track_ids
            .iter()
            .filter(|id| seen.insert(id.as_str()))
            .collect::<Vec<_>>();
        if playlist_id == FAVORITES_PLAYLIST_ID {
            // An explicit add brings the selected batch to the front. The key stays unique.
            for id in ids.into_iter().rev() {
                tx.execute("DELETE FROM favorites WHERE track_id=?1", [id])?;
                LibraryRepository::set_favorite(tx, id, true)?;
            }
        } else if !ids.is_empty() {
            let start: i64 = if append {
                tx.query_row(
                    "SELECT COALESCE(MAX(position)+1,0) FROM playlist_items WHERE playlist_id=?1",
                    [playlist_id],
                    |r| r.get(0),
                )?
            } else {
                tx.execute(
                    "UPDATE playlist_items SET position=position+?2 WHERE playlist_id=?1",
                    params![playlist_id, ids.len() as i64],
                )?;
                0
            };
            for (index, id) in ids.into_iter().enumerate() {
                let position = start + index as i64;
                if append {
                    tx.execute(
                        "INSERT INTO playlist_items(playlist_id,track_id,position,created_at)
                         VALUES(?1,?2,?3,strftime('%Y-%m-%d %H:%M:%f','now')) ON CONFLICT DO NOTHING",
                        params![playlist_id, id, position],
                    )?;
                } else {
                    tx.execute(
                        "INSERT INTO playlist_items(playlist_id,track_id,position,created_at)
                         VALUES(?1,?2,?3,strftime('%Y-%m-%d %H:%M:%f','now'))
                         ON CONFLICT(playlist_id,track_id) DO UPDATE SET position=excluded.position, created_at=excluded.created_at",
                        params![playlist_id, id, position],
                    )?;
                }
            }
            tx.execute(
                "UPDATE playlists SET updated_at=CURRENT_TIMESTAMP WHERE id=?1",
                [playlist_id],
            )?;
        }
        Ok(())
    }

    pub fn remove_track(
        connection: &Connection,
        playlist_id: &str,
        track_id: &str,
    ) -> rusqlite::Result<()> {
        if playlist_id == FAVORITES_PLAYLIST_ID {
            return LibraryRepository::set_favorite(connection, track_id, false);
        }
        connection.execute_batch("SAVEPOINT playlist_remove")?;
        let result = (|| {
            if Self::unlink_track(connection, playlist_id, track_id)? > 0 {
                super::track_cleanup::collect_unreferenced(connection, &[track_id.to_owned()])?;
            }
            Ok(())
        })();
        match result {
            Ok(()) => connection.execute_batch("RELEASE playlist_remove"),
            Err(e) => {
                let _ = connection
                    .execute_batch("ROLLBACK TO playlist_remove; RELEASE playlist_remove");
                Err(e)
            }
        }
    }

    pub(crate) fn unlink_track(
        connection: &Connection,
        playlist_id: &str,
        track: &str,
    ) -> rusqlite::Result<usize> {
        if playlist_id == FAVORITES_PLAYLIST_ID {
            return connection.execute("DELETE FROM favorites WHERE track_id=?1", [track]);
        }
        super::imported_entries::remove(connection, playlist_id, Some(track))
            .map_err(rusqlite::Error::InvalidParameterName)?;
        let removed = connection.execute(
            "DELETE FROM playlist_items WHERE playlist_id=?1 AND track_id=?2",
            params![playlist_id, track],
        )?;
        connection.execute(
            "UPDATE playlists SET updated_at=CURRENT_TIMESTAMP WHERE id=?1",
            [playlist_id],
        )?;
        Ok(removed)
    }

    pub fn delete(connection: &Connection, id: &str) -> rusqlite::Result<()> {
        Self::ensure_custom(id)?;
        connection.execute_batch("SAVEPOINT playlist_delete")?;
        let result = (|| {
            let candidates = Self::unlink_playlist(connection, id)?;
            super::track_cleanup::collect_unreferenced(connection, &candidates)?;
            Ok(())
        })();
        match result {
            Ok(()) => connection.execute_batch("RELEASE playlist_delete"),
            Err(e) => {
                let _ = connection
                    .execute_batch("ROLLBACK TO playlist_delete; RELEASE playlist_delete");
                Err(e)
            }
        }
    }

    pub(crate) fn unlink_playlist(
        connection: &Connection,
        id: &str,
    ) -> rusqlite::Result<Vec<String>> {
        Self::ensure_custom(id)?;
        let candidates = super::track_cleanup::playlist_candidates(connection, id)?;
        super::imported_entries::remove(connection, id, None)
            .map_err(rusqlite::Error::InvalidParameterName)?;
        connection.execute("DELETE FROM playlists WHERE id=?1", [id])?;
        Ok(candidates)
    }

    pub fn rename(connection: &Connection, id: &str, name: &str) -> rusqlite::Result<()> {
        Self::ensure_custom(id)?;
        connection.execute(
            "UPDATE playlists SET name=?2,updated_at=CURRENT_TIMESTAMP WHERE id=?1",
            params![id, name.trim()],
        )?;
        Ok(())
    }

    fn ensure_custom(id: &str) -> rusqlite::Result<()> {
        if id == FAVORITES_PLAYLIST_ID {
            return Err(rusqlite::Error::InvalidParameterName(
                "默认歌单不能删除或重命名".into(),
            ));
        }
        Ok(())
    }

    fn map_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<PlaylistRecord> {
        Ok(PlaylistRecord {
            id: row.get(0)?,
            name: row.get(1)?,
            description: row.get(2)?,
            cover_url: row.get(3)?,
            track_count: row.get(4)?,
            is_system: false,
            added_at: row.get(5)?,
            bili_folder_id: None,
            bili_read_only: None,
        })
    }
}

/// Group hits in storage order. A video placeholder consumes all downloaded parts.
/// Only the identity (never an unrelated library row) crosses the bridge.
pub type DirectoryHit = (String, String, bool);
pub type DirectoryMembership = (Vec<DirectoryHit>, Vec<String>);
pub fn download_hits(
    c: &Connection,
    track_ids: &[String],
    video_ids: &[String],
    search: &str,
) -> rusqlite::Result<DirectoryMembership> {
    let search = search.to_lowercase();
    let ids = serde_json::to_string(track_ids)
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    let videos = serde_json::to_string(video_ids)
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    let mut hits = vec![];
    let mut matches = std::collections::BTreeSet::new();
    let sql=format!("{FAVORITE_ORDER_CTE}, members AS (
    SELECT playlist_id AS list, track_id, position,created_at,rowid AS seq FROM playlist_items
    UNION ALL SELECT 'system:favorites',f.track_id,desired.position,f.created_at,f.rowid FROM favorites f {FAVORITE_ORDER_JOIN})
    SELECT list, t.id,s.bvid,s.cid, COALESCE(NULLIF(m.title,''),t.title),m.artist,s.source_title,s.uploader_name,t.artist
    FROM members i JOIN tracks t ON t.id=i.track_id JOIN source_items s ON s.id=t.source_item_id LEFT JOIN metadata_overrides m ON m.track_id=t.id
    WHERE s.provider='bilibili' AND (?4 OR t.id IN (SELECT value FROM json_each(?2)) OR (s.cid<=0 AND s.bvid IN (SELECT value FROM json_each(?3))))
    ORDER BY list,i.position,CASE WHEN list NOT LIKE 'import:%' AND list!='system:favorites' THEN t.id END,i.created_at DESC,seq DESC");
    let mut stmt = c.prepare(&sql)?;
    let mut rows = stmt.query(params![
        favorite_order::positions(c)?,
        ids,
        videos,
        !search.is_empty()
    ])?;
    let exact: std::collections::HashSet<&String> = track_ids.iter().collect();
    let parts: std::collections::HashSet<&String> = video_ids.iter().collect();
    while let Some(row) = rows.next()? {
        let list: String = row.get(0)?;
        let id: String = row.get(1)?;
        let bv: String = row.get(2)?;
        let placeholder = row.get::<_, i64>(3)? <= 0;
        if !search.is_empty() && !matches.contains(&list) {
            for i in [2, 4, 5, 6, 7, 8] {
                if row
                    .get::<_, Option<String>>(i)?
                    .is_some_and(|v| v.to_lowercase().contains(search.as_str()))
                {
                    matches.insert(list.clone());
                    break;
                }
            }
        }
        if placeholder && parts.contains(&bv) {
            hits.push((list, bv, true))
        } else if !placeholder && exact.contains(&id) {
            hits.push((list, id, false))
        }
    }
    let mut index = 0;
    while index < hits.len() {
        let start = index;
        let list = hits[start].0.clone();
        while index < hits.len() && hits[index].0 == list {
            index += 1;
        }
        if list.starts_with("import:")
            && let Some(order) = playlist_order::positions(c, &list)?
        {
            let ordered = PlaylistRepository::custom_tracks(c, &list, Some(&order))?;
            let reordered: Vec<DirectoryHit> = ordered
                .into_iter()
                .filter_map(|track| {
                    let placeholder = track.cid <= 0;
                    if placeholder && parts.contains(&track.bvid) {
                        Some((list.clone(), track.bvid, true))
                    } else if !placeholder && exact.contains(&track.id) {
                        Some((list.clone(), track.id, false))
                    } else {
                        None
                    }
                })
                .collect();
            if reordered.len() == index - start {
                hits[start..index].clone_from_slice(&reordered);
            }
        }
    }
    let mut stmt=c.prepare("SELECT folder_id,json_extract(j.value,'$.bvid'),json_extract(j.value,'$.title') FROM linked_bili_folders,json_each(videos_json) j WHERE ?1 OR json_extract(j.value,'$.bvid') IN (SELECT value FROM json_each(?2)) ORDER BY folder_id,j.key")?;
    let mut rows = stmt.query(params![!search.is_empty(), videos])?;
    while let Some(r) = rows.next()? {
        let list = format!("bili-folder:{}", r.get::<_, i64>(0)?);
        let bv = r.get::<_, Option<String>>(1)?.unwrap_or_default();
        if !search.is_empty()
            && (bv.to_lowercase().contains(search.as_str())
                || r.get::<_, Option<String>>(2)?
                    .is_some_and(|s| s.to_lowercase().contains(search.as_str())))
        {
            matches.insert(list.clone());
        }
        if parts.contains(&bv) {
            hits.push((list, bv, true))
        }
    }
    Ok((hits, matches.into_iter().collect()))
}

pub fn download_page(c: &Connection, id: &str, offset: u32) -> rusqlite::Result<Vec<TrackRecord>> {
    if id == FAVORITES_PLAYLIST_ID {
        return c.prepare(&format!("{FAVORITE_ORDER_CTE} {} {FAVORITE_ORDER_JOIN} WHERE f.track_id IS NOT NULL {FAVORITE_ORDER} LIMIT 256 OFFSET ?2",LibraryRepository::select_sql()))?
            .query_map(params![favorite_order::positions(c)?,offset],LibraryRepository::map_row)?.collect();
    }
    if id.starts_with("import:") {
        return Ok(PlaylistRepository::tracks(c, id)?
            .into_iter()
            .skip(offset as usize)
            .take(256)
            .collect());
    }
    c.prepare(&format!("{} JOIN playlist_items pi ON pi.track_id=t.id WHERE pi.playlist_id=?1 ORDER BY pi.position,pi.track_id LIMIT 256 OFFSET ?2",LibraryRepository::select_sql()))?
    .query_map(params![id,offset],LibraryRepository::map_row)?.collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::repositories::library::{LibraryRepository, TrackInput};

    #[test]
    fn replace_video_keeps_position_and_checks_existing_membership_in_one_transaction() {
        let mut c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        let track = |n| TrackInput {
            id: format!("bilibili:BV123:{n}"),
            bvid: "BV123".into(),
            aid: None,
            cid: n,
            page: n as i32,
            source_title: format!("Part {n}"),
            source_title_context: None,
            title: format!("Part {n}"),
            artist: None,
            album: None,
            cover_url: None,
            duration_seconds: 180,
            uploader_id: None,
            uploader_name: None,
        };
        for id in ["one", "two"] {
            PlaylistRepository::create(&c, id, id).unwrap();
        }
        for n in 1..=3 {
            LibraryRepository::upsert(&mut c, &track(n)).unwrap();
        }
        let ids = |list| {
            PlaylistRepository::tracks(&c, list)
                .unwrap()
                .into_iter()
                .map(|t| t.id)
                .collect::<Vec<_>>()
        };
        PlaylistRepository::add_tracks(&c, "one", &[track(1).id, track(2).id, track(3).id], true)
            .unwrap();
        PlaylistRepository::add_track(&c, "two", &track(1).id).unwrap();
        assert_eq!(ids("one"), vec![track(1).id, track(2).id, track(3).id]);
        assert_eq!(
            PlaylistRepository::replace_video(
                &mut c,
                Path::new("."),
                "one",
                &track(1).id,
                &track(3),
                None
            )
            .unwrap(),
            Some("duplicate")
        );
        assert_eq!(
            PlaylistRepository::replace_video(
                &mut c,
                Path::new("."),
                "one",
                &track(1).id,
                &track(3),
                Some(false)
            )
            .unwrap(),
            None
        );
        assert_eq!(
            PlaylistRepository::replace_video(
                &mut c,
                Path::new("."),
                "one",
                &track(2).id,
                &track(4),
                None
            )
            .unwrap(),
            None
        );
        let ids = |list| {
            PlaylistRepository::tracks(&c, list)
                .unwrap()
                .into_iter()
                .map(|t| t.id)
                .collect::<Vec<_>>()
        };
        assert_eq!(ids("one"), vec![track(3).id, track(4).id]);
        assert_eq!(ids("two"), vec![track(1).id]);
    }

    #[test]
    fn covers_follow_the_first_track_and_its_metadata_without_copying_urls() {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        for (index, id) in ["a", "b"].iter().enumerate() {
            c.execute(
                "INSERT INTO source_items(id,provider,bvid,cid) VALUES(?1,'bilibili','BVtest',?2)",
                params![id, index + 1],
            )
            .unwrap();
            c.execute(
                "INSERT INTO tracks(id,source_item_id,title,cover_url) VALUES(?1,?1,?1,?2)",
                params![id, format!("https://cover/{id}")],
            )
            .unwrap();
        }
        PlaylistRepository::create(&c, "list", "test").unwrap();
        PlaylistRepository::add_track(&c, "list", "a").unwrap();
        PlaylistRepository::add_track(&c, "list", "b").unwrap();
        assert_eq!(
            PlaylistRepository::get(&c, "list")
                .unwrap()
                .cover_url
                .as_deref(),
            Some("https://cover/b")
        );
        c.execute("INSERT INTO metadata_overrides(track_id,title,cover_url) VALUES('b','b','https://cover/edited')",[]).unwrap();
        assert_eq!(
            PlaylistRepository::list(&c).unwrap()[1]
                .cover_url
                .as_deref(),
            Some("https://cover/edited")
        );
        LibraryRepository::set_favorite(&c, "a", true).unwrap();
        LibraryRepository::set_favorite(&c, "b", true).unwrap();
        assert_eq!(
            PlaylistRepository::get(&c, FAVORITES_PLAYLIST_ID)
                .unwrap()
                .cover_url
                .as_deref(),
            Some("https://cover/edited")
        );
        PlaylistRepository::remove_track(&c, "list", "b").unwrap();
        assert_eq!(
            PlaylistRepository::get(&c, "list")
                .unwrap()
                .cover_url
                .as_deref(),
            Some("https://cover/a")
        );
        c.execute(
            "UPDATE playlists SET cover_url='https://custom' WHERE id='list'",
            [],
        )
        .unwrap();
        assert_eq!(
            PlaylistRepository::get(&c, "list")
                .unwrap()
                .cover_url
                .as_deref(),
            Some("https://custom")
        );
        LibraryRepository::set_favorite(&c, "b", false).unwrap();
        assert_eq!(
            PlaylistRepository::get(&c, FAVORITES_PLAYLIST_ID)
                .unwrap()
                .cover_url
                .as_deref(),
            Some("https://cover/a")
        );
        LibraryRepository::set_favorite(&c, "a", false).unwrap();
        assert!(
            PlaylistRepository::get(&c, FAVORITES_PLAYLIST_ID)
                .unwrap()
                .cover_url
                .is_none()
        );
    }

    #[test]
    fn default_favorites_playlist_shares_hearts_and_cannot_be_deleted_or_renamed() {
        let connection = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES('song','bilibili','BVTEST00001',1); INSERT INTO tracks(id,source_item_id,title) VALUES('song','song','Song')").unwrap();
        let playlists = PlaylistRepository::list(&connection).unwrap();
        assert_eq!(playlists[0].id, FAVORITES_PLAYLIST_ID);
        assert!(playlists[0].is_system);
        assert_eq!(playlists[0].track_count, 0);
        PlaylistRepository::add_track(&connection, FAVORITES_PLAYLIST_ID, "song").unwrap();
        PlaylistRepository::add_track(&connection, FAVORITES_PLAYLIST_ID, "song").unwrap();
        assert!(
            LibraryRepository::get(&connection, "song")
                .unwrap()
                .unwrap()
                .liked
        );
        assert_eq!(
            PlaylistRepository::get(&connection, FAVORITES_PLAYLIST_ID)
                .unwrap()
                .track_count,
            1
        );
        assert_eq!(
            PlaylistRepository::tracks(&connection, FAVORITES_PLAYLIST_ID)
                .unwrap()
                .len(),
            1
        );
        assert!(PlaylistRepository::delete(&connection, FAVORITES_PLAYLIST_ID).is_err());
        assert!(PlaylistRepository::rename(&connection, FAVORITES_PLAYLIST_ID, "Changed").is_err());
        LibraryRepository::toggle_favorite(&connection, "song").unwrap();
        assert!(
            PlaylistRepository::tracks(&connection, FAVORITES_PLAYLIST_ID)
                .unwrap()
                .is_empty()
        );
        LibraryRepository::toggle_favorite(&connection, "song").unwrap();
        PlaylistRepository::remove_track(&connection, FAVORITES_PLAYLIST_ID, "song").unwrap();
        PlaylistRepository::remove_track(&connection, FAVORITES_PLAYLIST_ID, "song").unwrap();
        assert!(
            !LibraryRepository::get(&connection, "song")
                .unwrap()
                .unwrap()
                .liked
        );
        assert_eq!(
            PlaylistRepository::list(&connection).unwrap()[0].name,
            "我喜欢"
        );
    }

    #[test]
    fn explicit_additions_prepend_in_selection_order_without_duplicates() {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        for (i, id) in ["a", "b", "c", "d", "e", "f"].iter().enumerate() {
            c.execute("INSERT INTO source_items(id,provider,bvid,cid) VALUES(?1,'bilibili','BVFIXTURE',?2)", params![id,i as i64+1]).unwrap();
            c.execute(
                "INSERT INTO tracks(id,source_item_id,title) VALUES(?1,?1,?1)",
                [id],
            )
            .unwrap();
        }
        PlaylistRepository::create(&c, "list", "歌单").unwrap();
        let add = |ids: &[&str], append| {
            PlaylistRepository::add_tracks(
                &c,
                "list",
                &ids.iter().map(|id| id.to_string()).collect::<Vec<_>>(),
                append,
            )
            .unwrap()
        };
        let ids = || {
            PlaylistRepository::tracks(&c, "list")
                .unwrap()
                .into_iter()
                .map(|t| t.id)
                .collect::<Vec<_>>()
        };
        add(&["a", "b"], false);
        PlaylistRepository::add_track(&c, "list", "c").unwrap();
        add(&["d", "e", "c", "d"], false);
        assert_eq!(ids(), vec!["d", "e", "c", "a", "b"]);
        add(&["f"], true);
        assert_eq!(ids(), vec!["d", "e", "c", "a", "b", "f"]);
        assert!(PlaylistRepository::add_tracks(&c, "list", &["missing".into()], false).is_err());
        assert_eq!(ids(), vec!["d", "e", "c", "a", "b", "f"]);
        add(&["a", "d", "a"], false);
        add(&["e"], true);
        assert_eq!(ids(), vec!["a", "d", "e", "c", "b", "f"]);
        PlaylistRepository::add_tracks(&c, FAVORITES_PLAYLIST_ID, &["b".into(), "a".into()], false)
            .unwrap();
        PlaylistRepository::add_track(&c, FAVORITES_PLAYLIST_ID, "c").unwrap();
        assert_eq!(
            PlaylistRepository::tracks(&c, FAVORITES_PLAYLIST_ID)
                .unwrap()
                .into_iter()
                .map(|t| t.id)
                .collect::<Vec<_>>(),
            vec!["c", "b", "a"]
        );
        PlaylistRepository::create(&c, "new", "新歌单").unwrap();
        c.execute("UPDATE playlists SET created_at='2020-01-01 00:00:00',updated_at='2099-01-01 00:00:00' WHERE id='list'",[]).unwrap();
        assert_eq!(PlaylistRepository::list(&c).unwrap()[1].id, "new");
    }

    #[test]
    fn playlist_add_is_idempotent_and_remove_is_scoped() {
        let mut connection = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        let track = TrackInput {
            id: "bilibili:BVTEST00001:1".into(),
            bvid: "BVTEST00001".into(),
            aid: Some(1),
            cid: 1,
            page: 1,
            source_title: "source".into(),
            source_title_context: None,
            title: "track".into(),
            artist: None,
            album: None,
            cover_url: None,
            duration_seconds: 100,
            uploader_id: None,
            uploader_name: None,
        };
        LibraryRepository::upsert(&mut connection, &track).unwrap();
        PlaylistRepository::create(&connection, "list-a", "清晨").unwrap();
        PlaylistRepository::add_track(&connection, "list-a", &track.id).unwrap();
        PlaylistRepository::add_track(&connection, "list-a", &track.id).unwrap();
        assert_eq!(
            PlaylistRepository::tracks(&connection, "list-a")
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            PlaylistRepository::get(&connection, "list-a")
                .unwrap()
                .track_count,
            1
        );
        let (hits, names) =
            download_hits(&connection, std::slice::from_ref(&track.id), &[], "track").unwrap();
        assert_eq!(hits, vec![("list-a".to_owned(), track.id.clone(), false)]);
        assert_eq!(names, vec!["list-a"]);
        assert!(
            download_hits(&connection, &[], &[], "")
                .unwrap()
                .0
                .is_empty()
        );
        assert_eq!(
            download_page(&connection, "list-a", 0).unwrap()[0].id,
            track.id
        );
        assert!(download_page(&connection, "list-a", 1).unwrap().is_empty());
        PlaylistRepository::remove_track(&connection, "list-a", &track.id).unwrap();
        assert!(
            PlaylistRepository::tracks(&connection, "list-a")
                .unwrap()
                .is_empty()
        );
    }
    #[test]
    fn cold_download_membership_does_not_materialize_unrelated_tracks() {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        let n = if std::env::var_os("BILIMUSIC_M22_COLD").is_some() {
            50_000
        } else {
            1000
        };
        c.execute_batch(&format!(r#"
            WITH RECURSIVE nums(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM nums WHERE i+1<{n})
            INSERT INTO source_items(id,provider,bvid,cid) SELECT i,'bilibili','BV'||(1000000000+i),40000000000+i FROM nums;
            INSERT INTO tracks(id,source_item_id,title) SELECT 'bilibili:'||bvid||':'||cid,id,'song-'||id||'!' FROM source_items;
            INSERT INTO playlists(id,name) SELECT DISTINCT 'p'||(CAST(source_item_id AS INTEGER)/1000),'test' FROM tracks;
            INSERT INTO playlist_items(playlist_id,track_id,position)
                SELECT 'p'||(CAST(source_item_id AS INTEGER)/1000),id,source_item_id%1000 FROM tracks;
        "#)).unwrap();
        let ids = ["bilibili:BV1000000000:40000000000".to_string()];
        let bv = ["BV1000000000".to_string()];
        let start = std::time::Instant::now();
        let hits = download_hits(&c, &ids, &bv, "").unwrap();
        let bytes = serde_json::to_vec(&hits).unwrap().len();
        eprintln!(
            "cold library={n} one hit bytes={bytes} elapsed_us={}",
            start.elapsed().as_micros()
        );
        assert_eq!(hits, (vec![("p0".into(), ids[0].clone(), false)], vec![]));
        assert_eq!(download_page(&c, "p0", 0).unwrap().len(), 256);
        assert_eq!(download_page(&c, "p0", 768).unwrap().len(), 232);
        assert_eq!(download_page(&c, "p0", 1000).unwrap().len(), 0);
        c.execute("INSERT INTO linked_bili_folders(folder_id,owner_uid,name,videos_json,refreshed_at) VALUES(5,1,'folder',?1,1)",[r#"[{"bvid":"BV1000000000","title":"video"}]"#]).unwrap();
        let (hits, names) = download_hits(&c, &ids, &bv, "song-999!").unwrap();
        assert_eq!(names, vec!["p0"]);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[1], ("bili-folder:5".into(), bv[0].clone(), true));
    }

    #[test]
    fn download_hits_and_page_lowercase_search_and_respect_import_playlist_order() {
        let mut c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        let root =
            std::env::temp_dir().join(format!("bilimusic-playlists-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let playlist_id = "import:spotify:order-test";
        PlaylistRepository::create(&c, playlist_id, "Imported").unwrap();
        let make = |n: i64, title: &str| TrackInput {
            id: format!("bilibili:BV1order{n}:{n}"),
            bvid: format!("BV1order{n}"),
            aid: None,
            cid: n,
            page: 1,
            source_title: title.into(),
            source_title_context: None,
            title: title.into(),
            artist: Some("Artist".into()),
            album: None,
            cover_url: None,
            duration_seconds: 120,
            uploader_id: None,
            uploader_name: None,
        };
        let t1 = make(1, "Alpha Song");
        let t2 = make(2, "Beta Song");
        let t3 = make(3, "Gamma Song");
        for t in [&t1, &t2, &t3] {
            LibraryRepository::upsert(&mut c, t).unwrap();
        }
        PlaylistRepository::add_tracks(
            &c,
            playlist_id,
            &[t1.id.clone(), t2.id.clone(), t3.id.clone()],
            false,
        )
        .unwrap();
        // Save a custom playlist_order reversing the tracks without changing playlist_items.position.
        let desired = vec![t3.id.clone(), t1.id.clone(), t2.id.clone()];
        playlist_order::save(&c, &root, playlist_id, &desired).unwrap();

        let (hits, names) = download_hits(
            &c,
            &[t1.id.clone(), t2.id.clone(), t3.id.clone()],
            &[],
            "BETA",
        )
        .unwrap();
        assert_eq!(names, vec![playlist_id]);
        assert_eq!(
            hits.iter().map(|(_, id, _)| id.clone()).collect::<Vec<_>>(),
            desired
        );

        // Uppercase BVID match in linked_bili_folders also matches case-insensitively.
        c.execute(
            "INSERT INTO linked_bili_folders(folder_id,owner_uid,name,videos_json,refreshed_at) VALUES(7,1,'Linked',?1,1)",
            [r#"[{"bvid":"BV1order1","title":"MixedCase Title"}]"#],
        )
        .unwrap();
        let (_, linked_matches) =
            download_hits(&c, &[], &["BV1order1".into()], "MIXEDCASE").unwrap();
        assert!(linked_matches.contains(&"bili-folder:7".to_owned()));

        let page_ids: Vec<_> = download_page(&c, playlist_id, 0)
            .unwrap()
            .into_iter()
            .map(|t| t.id)
            .collect();
        assert_eq!(page_ids, desired);
        let offset_ids: Vec<_> = download_page(&c, playlist_id, 1)
            .unwrap()
            .into_iter()
            .map(|t| t.id)
            .collect();
        assert_eq!(offset_ids, vec![t1.id.clone(), t2.id.clone()]);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn list_and_get_resolve_first_track_covers_without_materializing_on_wal_read_pool() {
        let dir = std::env::temp_dir().join(format!("playlist-cover-wal-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = crate::infrastructure::database::Database::open_at(dir.clone()).unwrap();

        let make = |n: i64, cover: Option<&str>| TrackInput {
            id: format!("bilibili:BV1cov000001:{n}"),
            bvid: "BV1cov000001".into(),
            aid: None,
            cid: n,
            page: n as i32,
            source_title: format!("Part {n}"),
            source_title_context: None,
            title: format!("Song {n}"),
            artist: None,
            album: None,
            cover_url: cover.map(str::to_owned),
            duration_seconds: 120,
            uploader_id: None,
            uploader_name: None,
        };
        let t1 = make(1, Some("https://img.example.com/1.jpg"));
        let t2 = make(2, Some("https://img.example.com/2.jpg"));
        let t3 = make(3, None);
        let t4 = make(4, Some("https://img.example.com/4.jpg"));

        let default_list = "11111111-1111-4111-8111-111111111111";
        let empty_list = "22222222-2222-4222-8222-222222222222";
        let explicit_list = "33333333-3333-4333-8333-333333333333";
        let import_track_order = "import:44444444-4444-4444-8444-444444444444";
        let import_entry_order = "import:55555555-5555-4555-8555-555555555555";
        let import_unranked_first = "import:66666666-6666-4666-8666-666666666666";
        let import_empty_winner_cover = "import:77777777-7777-4777-8777-777777777777";

        db.write_high(|c| {
            for t in [&t1, &t2, &t3, &t4] {
                LibraryRepository::upsert(c, t).unwrap();
            }
            for id in [
                default_list,
                empty_list,
                explicit_list,
                import_track_order,
                import_unranked_first,
                import_empty_winner_cover,
            ] {
                PlaylistRepository::create(c, id, id).unwrap();
            }
            // Explicit cover takes precedence over first track.
            c.execute(
                "UPDATE playlists SET cover_url='https://img.example.com/explicit.jpg' WHERE id=?1",
                [explicit_list],
            )
            .unwrap();
            PlaylistRepository::add_tracks(c, explicit_list, std::slice::from_ref(&t1.id), true)
                .unwrap();

            // Default ordered list: t2 is position 0, t1 is position 1 -> t2 cover (with override).
            PlaylistRepository::add_tracks(c, default_list, &[t2.id.clone(), t1.id.clone()], true)
                .unwrap();
            c.execute(
                "INSERT INTO metadata_overrides(track_id,cover_url,source) VALUES(?1,'https://img.example.com/2-override.jpg','manual')",
                [&t2.id],
            )
            .unwrap();

            // Import list reordered by raw track IDs: default [t1, t2], custom order [t4, t2, t1] -> t2 wins (t4 not in list).
            PlaylistRepository::add_tracks(c, import_track_order, &[t1.id.clone(), t2.id.clone()], true)
                .unwrap();
            playlist_order::save(
                c,
                &dir,
                import_track_order,
                &[t4.id.clone(), t2.id.clone(), t1.id.clone()],
            )
            .unwrap();

            // Import list with imported_entries reordered by entry:* keys.
            imported_entries::seed(
                c,
                import_entry_order,
                "Imported Entries",
                "text",
                &[
                    imported_entries::SeedRow {
                        order: 0,
                        song: imported_entries::Song {
                            source_id: "s0".into(),
                            title: "First".into(),
                            artists: vec![],
                            aliases: vec![],
                            duration_seconds: None,
                            album: None,
                            cover_url: None,
                        },
                    },
                    imported_entries::SeedRow {
                        order: 1,
                        song: imported_entries::Song {
                            source_id: "s1".into(),
                            title: "Second".into(),
                            artists: vec![],
                            aliases: vec![],
                            duration_seconds: None,
                            album: None,
                            cover_url: None,
                        },
                    },
                ],
            )
            .unwrap();
            let seeded = imported_entries::list(c, import_entry_order).unwrap();
            imported_entries::bind(
                c,
                import_entry_order,
                &[
                    imported_entries::Change {
                        entry_id: seeded[0].entry_id.clone(),
                        expected_revision: seeded[0].revision.clone(),
                        track: t1.clone(),
                        mode: "manual".into(),
                    },
                    imported_entries::Change {
                        entry_id: seeded[1].entry_id.clone(),
                        expected_revision: seeded[1].revision.clone(),
                        track: t4.clone(),
                        mode: "manual".into(),
                    },
                ],
            )
            .unwrap();
            playlist_order::save(
                c,
                &dir,
                import_entry_order,
                &[seeded[1].entry_id.clone(), seeded[0].entry_id.clone()],
            )
            .unwrap();

            // Import list where slot 0 (t1) is NOT in custom order -> t1 stays first!
            PlaylistRepository::add_tracks(
                c,
                import_unranked_first,
                &[t1.id.clone(), t2.id.clone(), t4.id.clone()],
                true,
            )
            .unwrap();
            playlist_order::save(
                c,
                &dir,
                import_unranked_first,
                &[t4.id.clone(), t2.id.clone()],
            )
            .unwrap();

            // Import list where winning first track (t3) has NO cover -> must return None!
            PlaylistRepository::add_tracks(
                c,
                import_empty_winner_cover,
                &[t1.id.clone(), t3.id.clone()],
                true,
            )
            .unwrap();
            playlist_order::save(
                c,
                &dir,
                import_empty_winner_cover,
                &[t3.id.clone(), t1.id.clone()],
            )
            .unwrap();
        })
        .unwrap();

        // Execute on a genuine PRAGMA query_only = ON pooled WAL reader!
        let (listed, gets) = db
            .read(|c| {
                let query_only: i64 = c.query_row("PRAGMA query_only", [], |r| r.get(0)).unwrap();
                assert_eq!(query_only, 1);
                let listed = PlaylistRepository::list(c).unwrap();
                let gets: HashMap<String, PlaylistRecord> = [
                    default_list,
                    empty_list,
                    explicit_list,
                    import_track_order,
                    import_entry_order,
                    import_unranked_first,
                    import_empty_winner_cover,
                ]
                .into_iter()
                .map(|id| (id.to_owned(), PlaylistRepository::get(c, id).unwrap()))
                .collect();
                (listed, gets)
            })
            .unwrap();

        let by_id: HashMap<String, PlaylistRecord> =
            listed.into_iter().map(|p| (p.id.clone(), p)).collect();

        let expected: [(&str, Option<&str>, i64); 7] = [
            (
                default_list,
                Some("https://img.example.com/2-override.jpg"),
                2,
            ),
            (empty_list, None, 0),
            (
                explicit_list,
                Some("https://img.example.com/explicit.jpg"),
                1,
            ),
            (
                import_track_order,
                Some("https://img.example.com/2-override.jpg"),
                2,
            ),
            (import_entry_order, Some("https://img.example.com/4.jpg"), 2),
            (
                import_unranked_first,
                Some("https://img.example.com/1.jpg"),
                3,
            ),
            (import_empty_winner_cover, None, 2),
        ];

        for (id, expected_cover, expected_count) in expected {
            let from_list = &by_id[id];
            let from_get = &gets[id];
            assert_eq!(
                from_list.cover_url.as_deref(),
                expected_cover,
                "list cover for {id}"
            );
            assert_eq!(
                from_get.cover_url.as_deref(),
                expected_cover,
                "get cover for {id}"
            );
            assert_eq!(from_list.track_count, expected_count, "list count for {id}");
            assert_eq!(from_get.track_count, expected_count, "get count for {id}");
            // Verify 100% parity with full `PlaylistRepository::tracks` ordering.
            if id != explicit_list {
                let tracks = db
                    .read(|c| PlaylistRepository::tracks(c, id).unwrap())
                    .unwrap();
                let tracks_first_cover = tracks
                    .into_iter()
                    .next()
                    .and_then(|t| t.cover_url.filter(|u| !u.is_empty()));
                assert_eq!(
                    from_list.cover_url, tracks_first_cover,
                    "parity with tracks() for {id}"
                );
            }
        }

        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
