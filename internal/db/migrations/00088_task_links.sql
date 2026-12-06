-- +goose Up
CREATE TABLE task_links (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    target_kind TEXT NOT NULL CHECK (target_kind IN ('email', 'event', 'note', 'file', 'contact', 'task')),
    target_id TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    last_known_title TEXT NOT NULL DEFAULT '',
    message_id_header TEXT NOT NULL DEFAULT '',
    mail_account_id TEXT NOT NULL DEFAULT '',
    last_known_sender TEXT NOT NULL DEFAULT '',
    last_known_date TEXT NOT NULL DEFAULT '',
    calendar_event_uid TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (task_id, target_kind, target_id)
);

CREATE INDEX idx_task_links_workspace_task
    ON task_links (workspace_id, task_id, position ASC, created_at ASC, target_kind ASC, target_id ASC);

CREATE INDEX idx_task_links_workspace_target
    ON task_links (workspace_id, target_kind, target_id);

CREATE INDEX idx_task_links_workspace_message_id
    ON task_links (workspace_id, message_id_header)
    WHERE target_kind = 'email' AND message_id_header <> '';

CREATE INDEX idx_task_links_workspace_event_uid
    ON task_links (workspace_id, calendar_event_uid)
    WHERE target_kind = 'event' AND calendar_event_uid <> '';

CREATE INDEX idx_mail_messages_workspace_msgid
    ON mail_messages (workspace_id, message_id_header);

CREATE INDEX idx_workspace_changes_ws_resource
    ON workspace_changes (workspace_id, pillar, resource_type, resource_id, changed_at DESC, seq DESC);

-- +goose Down
DROP INDEX IF EXISTS idx_workspace_changes_ws_resource;
DROP INDEX IF EXISTS idx_mail_messages_workspace_msgid;
DROP INDEX IF EXISTS idx_task_links_workspace_event_uid;
DROP INDEX IF EXISTS idx_task_links_workspace_message_id;
DROP INDEX IF EXISTS idx_task_links_workspace_target;
DROP INDEX IF EXISTS idx_task_links_workspace_task;
DROP TABLE IF EXISTS task_links;
