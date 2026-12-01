-- +goose Up
-- Files and inline images on a draft. An upload is stored here straight
-- away with attached = 0; the draft save that lists it (a file) or shows it
-- in the body (an inline image) sets attached = 1, and only attached rows
-- are sent. The bytes stay while the draft exists or an Outbox entry made
-- from it can still come back as the draft (Undo Send, a failed send), and
-- the triggers below remove them once neither is true.
CREATE TABLE mail_draft_attachments (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    draft_id TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    attached BOOLEAN NOT NULL DEFAULT FALSE CHECK (attached IN (0, 1)),
    inline BOOLEAN NOT NULL DEFAULT FALSE CHECK (inline IN (0, 1)),
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
    data BLOB NOT NULL,
    -- A forwarded file: the message and MIME part it was copied from.
    source_message_id TEXT NOT NULL DEFAULT '',
    source_part_id TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    UNIQUE (workspace_id, id)
);

CREATE INDEX idx_mail_draft_attachments_ws_draft
    ON mail_draft_attachments (workspace_id, draft_id, position);

-- Plain-text mode: the draft's body is body_text, sent as text/plain only.
ALTER TABLE mail_drafts ADD COLUMN plain_text BOOLEAN NOT NULL DEFAULT FALSE CHECK (plain_text IN (0, 1));

-- New messages from this account start in plain text.
ALTER TABLE mail_accounts ADD COLUMN plain_text_default BOOLEAN NOT NULL DEFAULT FALSE CHECK (plain_text_default IN (0, 1));
-- The largest message the account's SMTP server accepts (its SIZE), recorded
-- when the connection is tested and on each send. 0 when not known yet.
ALTER TABLE mail_accounts ADD COLUMN smtp_max_message_bytes INTEGER NOT NULL DEFAULT 0 CHECK (smtp_max_message_bytes >= 0);

-- +goose StatementBegin
CREATE TRIGGER delete_mail_draft_attachments_with_draft AFTER DELETE ON mail_drafts
WHEN NOT EXISTS (
    SELECT 1 FROM mail_outbox o
    WHERE o.workspace_id = OLD.workspace_id AND o.draft_id = OLD.id
      AND o.status <> 'sent' AND o.smtp_accepted_at = ''
)
BEGIN
    DELETE FROM mail_draft_attachments WHERE workspace_id = OLD.workspace_id AND draft_id = OLD.id;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER delete_mail_draft_attachments_with_outbox AFTER DELETE ON mail_outbox
WHEN NOT EXISTS (
    SELECT 1 FROM mail_drafts d WHERE d.workspace_id = OLD.workspace_id AND d.id = OLD.draft_id
) AND NOT EXISTS (
    SELECT 1 FROM mail_outbox o
    WHERE o.workspace_id = OLD.workspace_id AND o.draft_id = OLD.draft_id
      AND o.status <> 'sent' AND o.smtp_accepted_at = ''
)
BEGIN
    DELETE FROM mail_draft_attachments WHERE workspace_id = OLD.workspace_id AND draft_id = OLD.draft_id;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER delete_mail_draft_attachments_once_sent
AFTER UPDATE OF status, smtp_accepted_at ON mail_outbox
WHEN (NEW.status = 'sent' OR NEW.smtp_accepted_at <> '')
AND NOT EXISTS (
    SELECT 1 FROM mail_drafts d WHERE d.workspace_id = NEW.workspace_id AND d.id = NEW.draft_id
) AND NOT EXISTS (
    SELECT 1 FROM mail_outbox o
    WHERE o.workspace_id = NEW.workspace_id AND o.draft_id = NEW.draft_id
      AND o.status <> 'sent' AND o.smtp_accepted_at = ''
)
BEGIN
    DELETE FROM mail_draft_attachments WHERE workspace_id = NEW.workspace_id AND draft_id = NEW.draft_id;
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER delete_mail_draft_attachments_once_sent;
DROP TRIGGER delete_mail_draft_attachments_with_outbox;
DROP TRIGGER delete_mail_draft_attachments_with_draft;
ALTER TABLE mail_accounts DROP COLUMN smtp_max_message_bytes;
ALTER TABLE mail_accounts DROP COLUMN plain_text_default;
ALTER TABLE mail_drafts DROP COLUMN plain_text;
DROP INDEX idx_mail_draft_attachments_ws_draft;
DROP TABLE mail_draft_attachments;
