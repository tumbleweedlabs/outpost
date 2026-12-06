-- +goose Up
-- Workspace-local Mail Pin timestamp (RFC3339Micro UTC, or empty when unpinned).
-- Never synced to IMAP/POP3; cleared whenever a message is moved or deleted.
ALTER TABLE mail_messages ADD COLUMN pinned_at TEXT NOT NULL DEFAULT '';

-- Supports pinned-first keyset pagination in an Inbox folder:
-- ORDER BY pinned_at DESC, sort_at DESC, id DESC.
CREATE INDEX idx_mail_messages_folder_pin_sort
    ON mail_messages (workspace_id, folder_id, pinned_at DESC, sort_at DESC, id DESC);

-- Quickly finds all pinned messages in a Workspace or conversation (for
-- conversation pinned-first ordering and stats).
CREATE INDEX idx_mail_messages_ws_pinned
    ON mail_messages (workspace_id, pinned_at DESC, sort_at DESC, id DESC)
    WHERE pinned_at <> '';

CREATE INDEX idx_mail_messages_thread_pinned
    ON mail_messages (workspace_id, thread_id, pinned_at DESC)
    WHERE pinned_at <> '';

-- +goose Down
DROP INDEX IF EXISTS idx_mail_messages_thread_pinned;
DROP INDEX IF EXISTS idx_mail_messages_ws_pinned;
DROP INDEX IF EXISTS idx_mail_messages_folder_pin_sort;
ALTER TABLE mail_messages DROP COLUMN pinned_at;
