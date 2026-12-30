-- Persistent profile-local external playlist import job state.
CREATE TABLE IF NOT EXISTS playlist_import_jobs (
    id TEXT PRIMARY KEY,
    playlist_id TEXT NOT NULL,
    name TEXT NOT NULL,
    source TEXT NOT NULL,
    state TEXT NOT NULL,
    message TEXT NOT NULL DEFAULT '',
    retries INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER,
    error_json TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS playlist_import_jobs_playlist ON playlist_import_jobs(playlist_id);

CREATE TABLE IF NOT EXISTS playlist_import_job_rows (
    job_id TEXT NOT NULL REFERENCES playlist_import_jobs(id) ON DELETE CASCADE,
    row_order INTEGER NOT NULL,
    entry_id TEXT,
    song_json TEXT NOT NULL,
    status TEXT NOT NULL,
    track_id TEXT,
    message TEXT,
    error_json TEXT,
    PRIMARY KEY (job_id, row_order)
);
CREATE INDEX IF NOT EXISTS playlist_import_job_rows_status ON playlist_import_job_rows(job_id, status, row_order);
