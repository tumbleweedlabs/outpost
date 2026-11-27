-- +goose Up
CREATE TABLE drive_upload_sessions (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    parent_id TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL,
    collision TEXT NOT NULL DEFAULT '' CHECK (collision IN ('', 'keep_both', 'replace')),
    if_match TEXT NOT NULL DEFAULT '',
    total_bytes INTEGER NOT NULL CHECK (total_bytes >= 0),
    offset_bytes INTEGER NOT NULL DEFAULT 0 CHECK (offset_bytes >= 0 AND offset_bytes <= total_bytes),
    stage_name TEXT NOT NULL UNIQUE,
    committed_item_id TEXT NOT NULL DEFAULT '',
    committed_etag TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
);

CREATE INDEX drive_upload_sessions_workspace ON drive_upload_sessions(workspace_id, id);
CREATE INDEX drive_upload_sessions_expires ON drive_upload_sessions(expires_at, id);

-- +goose Down
DROP TABLE drive_upload_sessions;
