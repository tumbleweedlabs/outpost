-- +goose Up
-- Records the outcome of scheduled and manual backup job runs so the Backups
-- and System screens can display recent run results and failures even when no
-- archive file was written.
CREATE TABLE backup_runs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('scheduled', 'manual')),
    status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed')),
    job_id TEXT,
    archive_name TEXT,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    outpost_version TEXT,
    schema_version INTEGER NOT NULL DEFAULT 0,
    database_sha256 TEXT,
    error_message TEXT,
    pruned_count INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL
);

CREATE INDEX idx_backup_runs_kind_finished
    ON backup_runs(kind, finished_at DESC, id DESC);

CREATE INDEX idx_backup_runs_finished
    ON backup_runs(finished_at DESC, id DESC);

-- +goose Down
DROP TABLE IF EXISTS backup_runs;
