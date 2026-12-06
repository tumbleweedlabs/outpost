-- +goose Up
CREATE TABLE push_subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL DEFAULT '',
    endpoint TEXT NOT NULL,
    keys_cipher TEXT NOT NULL,
    device_label TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    UNIQUE(workspace_id, endpoint)
);

CREATE INDEX idx_push_subscriptions_workspace_created
    ON push_subscriptions(workspace_id, created_at DESC, id DESC);

CREATE INDEX idx_push_subscriptions_user_session
    ON push_subscriptions(user_id, session_id)
    WHERE session_id <> '';

-- +goose Down
DROP INDEX IF EXISTS idx_push_subscriptions_user_session;
DROP INDEX IF EXISTS idx_push_subscriptions_workspace_created;
DROP TABLE IF EXISTS push_subscriptions;
