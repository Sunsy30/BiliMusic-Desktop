-- Local-only inputs needed to restart a paused transfer.
CREATE TABLE IF NOT EXISTS download_options (
    download_id TEXT PRIMARY KEY REFERENCES downloads(id) ON DELETE CASCADE,
    directory TEXT NOT NULL,
    audio_id INTEGER NOT NULL,
    export_format TEXT NOT NULL,
    skip_existing INTEGER NOT NULL
);
