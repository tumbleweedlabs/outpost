-- +goose Up
CREATE VIRTUAL TABLE drive_fts USING fts5(
    ws_token,
    item_id UNINDEXED,
    name,
    rel_path,
    extension,
    media_category,
    body_text,
    tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE drive_fts_entries (
    fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL,
    UNIQUE (workspace_id, item_id)
);

CREATE TABLE drive_search_state (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    schema_version INTEGER NOT NULL DEFAULT 0,
    rebuilt_at INTEGER NOT NULL DEFAULT 0
);

-- +goose Down
DROP TABLE drive_search_state;
DROP TABLE drive_fts_entries;
DROP TABLE drive_fts;
