-- +goose Up
-- Mailing-list headers extracted during sync so Mail Rules can match on
-- List-Id / List-Unsubscribe without re-reading raw blobs on every message.
ALTER TABLE mail_messages ADD COLUMN list_id TEXT NOT NULL DEFAULT '';
ALTER TABLE mail_messages ADD COLUMN list_unsubscribe TEXT NOT NULL DEFAULT '';

-- Workspace-scoped Mail Rules (mrl_...) evaluated in priority order (position ASC).
-- mail_account_id is '' for all accounts, or a specific mac_... account ID
-- (required when any action is move_to_folder).
CREATE TABLE mail_rules (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    position INTEGER NOT NULL,
    match_mode TEXT NOT NULL CHECK (match_mode IN ('all', 'any')),
    conditions_json TEXT NOT NULL,
    actions_json TEXT NOT NULL,
    stop_processing BOOLEAN NOT NULL DEFAULT FALSE,
    match_count INTEGER NOT NULL DEFAULT 0,
    last_matched_at TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX idx_mail_rules_workspace_position
    ON mail_rules (workspace_id, position);

-- +goose Down
DROP INDEX IF EXISTS idx_mail_rules_workspace_position;
DROP TABLE IF EXISTS mail_rules;
ALTER TABLE mail_messages DROP COLUMN list_unsubscribe;
ALTER TABLE mail_messages DROP COLUMN list_id;
