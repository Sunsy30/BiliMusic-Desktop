-- Device-only extension. Reopening an older client leaves these tables intact.
-- Do not adopt legacy local_audio rows or infer ownership from their paths.
CREATE TABLE IF NOT EXISTS local_music_tracks (
  track_id TEXT PRIMARY KEY REFERENCES local_audio(track_id) ON DELETE CASCADE,
  -- A non-null fingerprint identifies an app-owned copy, never a desktop reference.
  fingerprint TEXT UNIQUE
);
CREATE TABLE IF NOT EXISTS local_music_playlists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE
);
CREATE TABLE IF NOT EXISTS local_music_items (
  playlist_id TEXT NOT NULL REFERENCES local_music_playlists(id) ON DELETE CASCADE,
  track_id TEXT NOT NULL REFERENCES local_music_tracks(track_id) ON DELETE CASCADE,
  PRIMARY KEY (playlist_id, track_id)
);
-- SQLite secondary indexes include rowid, used for stable insertion-order paging.
CREATE INDEX IF NOT EXISTS local_music_items_order ON local_music_items(playlist_id);
CREATE INDEX IF NOT EXISTS local_music_items_track ON local_music_items(track_id);
