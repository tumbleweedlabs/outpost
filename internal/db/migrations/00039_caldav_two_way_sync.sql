-- +goose Up
-- The User can stop Outpost from changing a whole provider account or one of
-- its Calendars. A mirror is writable only when the provider grants write
-- access and neither switch is on.
ALTER TABLE dav_connections ADD COLUMN read_only BOOLEAN NOT NULL DEFAULT FALSE CHECK (read_only IN (0, 1));
ALTER TABLE dav_collections ADD COLUMN read_only BOOLEAN NOT NULL DEFAULT FALSE CHECK (read_only IN (0, 1));

-- Durable intent to send one local change to the provider. It is written in
-- the same transaction as the local change. base_etag is the provider version
-- the first unsent edit was made against, empty for a new object. revision
-- grows with every local change, so a finished upload clears only the change
-- it sent. ical is the payload to upload, or the last local copy of a deleted
-- event so a conflict can still show it.
CREATE TABLE dav_pushes (
    collection_id TEXT NOT NULL REFERENCES dav_collections(id) ON DELETE CASCADE,
    href TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL REFERENCES sync_connections(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,
    op TEXT NOT NULL CHECK (op IN ('put', 'delete')),
    base_etag TEXT NOT NULL DEFAULT '',
    ical TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL,
    error TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (collection_id, href)
);
CREATE INDEX dav_pushes_connection ON dav_pushes(connection_id, next_attempt_at);
CREATE INDEX dav_pushes_event ON dav_pushes(workspace_id, event_id);

-- A local change the provider did not take. The provider copy stays live and
-- the local edit is kept here until the User resolves it.
CREATE TABLE sync_conflicts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL REFERENCES sync_connections(id) ON DELETE CASCADE,
    collection_id TEXT NOT NULL REFERENCES dav_collections(id) ON DELETE CASCADE,
    href TEXT NOT NULL,
    event_id TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL CHECK (reason IN ('changed_remotely', 'deleted_remotely', 'rejected')),
    detail TEXT NOT NULL DEFAULT '',
    local_op TEXT NOT NULL CHECK (local_op IN ('put', 'delete')),
    local_ical TEXT NOT NULL,
    remote_ical TEXT NOT NULL DEFAULT '',
    remote_etag TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);
CREATE INDEX sync_conflicts_connection ON sync_conflicts(workspace_id, connection_id, created_at, id);

-- Writable provider Calendars that #192 mirrored read-only become two-way.
UPDATE calendars SET read_only = FALSE
WHERE id IN (SELECT calendar_id FROM dav_collections WHERE calendar_id IS NOT NULL AND remote_writable);

-- +goose Down
UPDATE calendars SET read_only = TRUE
WHERE id IN (SELECT calendar_id FROM dav_collections WHERE calendar_id IS NOT NULL);
DROP TABLE sync_conflicts;
DROP TABLE dav_pushes;
ALTER TABLE dav_collections DROP COLUMN read_only;
ALTER TABLE dav_connections DROP COLUMN read_only;
