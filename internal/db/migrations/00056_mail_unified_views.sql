-- +goose Up
-- Unified views list mail from every Mail Account of a Workspace. Each
-- account can be left out of All Inboxes; it still shows in the other views.
ALTER TABLE mail_accounts ADD COLUMN include_in_all_inboxes BOOLEAN NOT NULL DEFAULT TRUE
    CHECK (include_in_all_inboxes IN (0, 1));

-- Flagged reads only flagged messages, newest first, so a page costs the
-- flagged rows it returns rather than a scan of every message.
CREATE INDEX idx_mail_messages_flagged ON mail_messages (workspace_id, received_at DESC, id DESC)
    WHERE is_flagged = 1;
-- Finds a flagged conversation's newest flagged message without walking its
-- unflagged ones.
CREATE INDEX idx_mail_messages_flagged_thread ON mail_messages (workspace_id, thread_id, received_at DESC, id DESC)
    WHERE is_flagged = 1;

-- +goose Down
DROP INDEX idx_mail_messages_flagged_thread;
DROP INDEX idx_mail_messages_flagged;
ALTER TABLE mail_accounts DROP COLUMN include_in_all_inboxes;
