-- +goose Up
CREATE TABLE drive_trash_items (
    workspace_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    original_path TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('folder', 'file')),
    size_bytes INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    storage_identity TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('moving', 'ready', 'restoring', 'purging')),
    restore_path TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (workspace_id, item_id),
    FOREIGN KEY (workspace_id, item_id) REFERENCES drive_items(workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX drive_trash_expiry ON drive_trash_items(workspace_id, state, expires_at, item_id);

-- +goose Down
DROP TABLE drive_trash_items;
