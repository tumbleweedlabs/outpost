-- +goose Up
-- Revision, epoch, and member change log for built-in read-only virtual DAV
-- collections (such as Birthdays and Tasks) so normal PROPFIND/REPORT polls
-- run strictly on ReadTx.
CREATE TABLE virtual_dav_collections (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    token_epoch INTEGER NOT NULL DEFAULT 1,
    last_date TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (workspace_id, kind)
);

CREATE TABLE virtual_dav_changes (
    workspace_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    revision INTEGER NOT NULL,
    etag TEXT NOT NULL DEFAULT '',
    deleted BOOLEAN NOT NULL DEFAULT FALSE CHECK (deleted IN (0, 1)),
    PRIMARY KEY (workspace_id, kind, name),
    UNIQUE (workspace_id, kind, revision),
    FOREIGN KEY (workspace_id, kind) REFERENCES virtual_dav_collections(workspace_id, kind) ON DELETE CASCADE
);

-- +goose Down
DROP TABLE virtual_dav_changes;
DROP TABLE virtual_dav_collections;
