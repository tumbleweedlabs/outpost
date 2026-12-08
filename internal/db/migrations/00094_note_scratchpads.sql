-- +goose Up
-- Private per-Workspace Scratchpad metadata and mirrored Markdown content.
-- The authoritative Markdown file lives on the local filesystem at
-- <data_dir>/scratchpads/<workspace_id>.md; this table tracks revision/ETag
-- concurrency and ensures VACUUM INTO backups include Scratchpad content.
CREATE TABLE note_scratchpads (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    content TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 0,
    etag TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- +goose Down
DROP TABLE IF EXISTS note_scratchpads;
