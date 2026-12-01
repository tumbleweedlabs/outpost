-- +goose Up
-- Snooze: a conversation moved to its Mail Account's Snoozed folder until
-- wake_at, when a job on the Instance clock moves it back to the Inbox. One
-- row per snoozed conversation; a snooze that changes keeps its row.
CREATE TABLE mail_snoozes (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL,
    wake_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (workspace_id, thread_id)
);
CREATE INDEX idx_mail_snoozes_account ON mail_snoozes (workspace_id, mail_account_id);

-- Lists sort on sort_at: when the message arrived, or when it came back from
-- Snooze (resurfaced_at) if that is later, so woken mail sits at the top.
ALTER TABLE mail_messages ADD COLUMN resurfaced_at TEXT NOT NULL DEFAULT '';
ALTER TABLE mail_messages ADD COLUMN sort_at TEXT NOT NULL DEFAULT '';
UPDATE mail_messages SET sort_at = received_at;

DROP INDEX idx_mail_messages_ws_received;
DROP INDEX idx_mail_messages_folder_received;
DROP INDEX idx_mail_messages_thread;
DROP INDEX idx_mail_messages_flagged;
DROP INDEX idx_mail_messages_flagged_thread;
CREATE INDEX idx_mail_messages_ws_sort ON mail_messages (workspace_id, sort_at DESC, id DESC);
CREATE INDEX idx_mail_messages_folder_sort ON mail_messages (workspace_id, folder_id, sort_at DESC, id DESC);
CREATE INDEX idx_mail_messages_thread ON mail_messages (workspace_id, thread_id, sort_at DESC, id DESC);
CREATE INDEX idx_mail_messages_flagged ON mail_messages (workspace_id, sort_at DESC, id DESC)
    WHERE is_flagged = 1;
CREATE INDEX idx_mail_messages_flagged_thread ON mail_messages (workspace_id, thread_id, sort_at DESC, id DESC)
    WHERE is_flagged = 1;

-- +goose Down
DROP INDEX idx_mail_messages_flagged_thread;
DROP INDEX idx_mail_messages_flagged;
DROP INDEX idx_mail_messages_thread;
DROP INDEX idx_mail_messages_folder_sort;
DROP INDEX idx_mail_messages_ws_sort;
CREATE INDEX idx_mail_messages_ws_received ON mail_messages (workspace_id, received_at DESC, id DESC);
CREATE INDEX idx_mail_messages_folder_received ON mail_messages (workspace_id, folder_id, received_at DESC, id DESC);
CREATE INDEX idx_mail_messages_thread ON mail_messages (workspace_id, thread_id, received_at DESC, id DESC);
CREATE INDEX idx_mail_messages_flagged ON mail_messages (workspace_id, received_at DESC, id DESC)
    WHERE is_flagged = 1;
CREATE INDEX idx_mail_messages_flagged_thread ON mail_messages (workspace_id, thread_id, received_at DESC, id DESC)
    WHERE is_flagged = 1;
ALTER TABLE mail_messages DROP COLUMN sort_at;
ALTER TABLE mail_messages DROP COLUMN resurfaced_at;
DROP INDEX idx_mail_snoozes_account;
DROP TABLE mail_snoozes;
