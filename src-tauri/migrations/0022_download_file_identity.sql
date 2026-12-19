-- The migration entry point adds downloads.file_identity after column inspection.
-- No foreign key: this local journal must outlive deletion of the download row.
CREATE TABLE IF NOT EXISTS download_removals (
    download_id TEXT PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,
    target_path TEXT NOT NULL,
    file_identity TEXT NOT NULL,
    committed INTEGER NOT NULL DEFAULT 0 CHECK(committed IN (0,1))
);
