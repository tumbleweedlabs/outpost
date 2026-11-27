-- +goose Up
CREATE TABLE share_links (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    token_ciphertext TEXT,
    label TEXT NOT NULL DEFAULT '',
    permission TEXT NOT NULL DEFAULT 'read' CHECK (permission IN ('read')),
    password_hash TEXT,
    password_version INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT,
    revoked_at TEXT,
    revoked_reason TEXT NOT NULL DEFAULT '',
    view_count INTEGER NOT NULL DEFAULT 0,
    download_count INTEGER NOT NULL DEFAULT 0,
    last_accessed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX idx_share_links_ws_item
    ON share_links(workspace_id, item_id, created_at DESC, id DESC);
CREATE INDEX idx_share_links_ws_created
    ON share_links(workspace_id, created_at DESC, id DESC);
CREATE INDEX idx_share_links_user
    ON share_links(user_id);

-- +goose Down
DROP TABLE IF EXISTS share_links;
