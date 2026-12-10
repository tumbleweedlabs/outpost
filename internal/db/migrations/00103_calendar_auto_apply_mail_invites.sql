-- +goose Up
-- Verified sender authentication status (trusted topmost Authentication-Results
-- header with dmarc=pass, or zero fail verdicts with aligned dkim=pass or
-- aligned spf=pass on smtp.mailfrom), plus a move-proof ledger of automatically
-- applied iMIP updates, cancellations, and replies.
ALTER TABLE mail_messages ADD COLUMN auth_sender_verified INTEGER NOT NULL DEFAULT 0 CHECK (auth_sender_verified IN (0, 1));
UPDATE mail_messages SET auth_sender_verified = 1 WHERE auth_dmarc_pass = 1;

CREATE TABLE calendar_auto_applied_invitations (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    event_uid TEXT NOT NULL,
    recurrence_id TEXT NOT NULL DEFAULT '',
    method TEXT NOT NULL CHECK (method IN ('request', 'cancel', 'reply')),
    sender_address TEXT NOT NULL,
    sequence INTEGER NOT NULL DEFAULT 0,
    stamp TEXT NOT NULL,
    message_id_header TEXT NOT NULL DEFAULT '',
    applied_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, event_uid, recurrence_id, method, sender_address, sequence, stamp)
);

CREATE INDEX idx_calendar_auto_applied_invitations_workspace_message_id
    ON calendar_auto_applied_invitations (workspace_id, message_id_header)
    WHERE message_id_header <> '';

-- +goose Down
DROP INDEX IF EXISTS idx_calendar_auto_applied_invitations_workspace_message_id;
DROP TABLE IF EXISTS calendar_auto_applied_invitations;
ALTER TABLE mail_messages DROP COLUMN auth_sender_verified;
