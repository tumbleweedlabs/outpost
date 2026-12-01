-- +goose Up
-- A message being written. Only the composer writes it; version is its ETag
-- so a stale tab cannot overwrite a newer save. Addresses are JSON arrays of
-- {name, address}. Syncing drafts to the provider's Drafts folder comes later.
CREATE TABLE mail_drafts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    to_json TEXT NOT NULL DEFAULT '[]',
    cc_json TEXT NOT NULL DEFAULT '[]',
    bcc_json TEXT NOT NULL DEFAULT '[]',
    subject TEXT NOT NULL DEFAULT '',
    body_html TEXT NOT NULL DEFAULT '',
    in_reply_to TEXT NOT NULL DEFAULT '',
    references_json TEXT NOT NULL DEFAULT '[]',
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (workspace_id, id)
);

CREATE INDEX idx_mail_drafts_ws_updated ON mail_drafts (workspace_id, updated_at);

-- A message the User sent, from the moment they press Send until SMTP has it
-- and the copy is in Sent. raw_message holds the exact bytes handed to SMTP and
-- appended to Sent; it is cleared once both are done. draft_json keeps what
-- the composer had, so a message that never left can be opened again.
-- idempotency_key makes a retried send request return this row instead of
-- sending twice.
CREATE TABLE mail_outbox (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    draft_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL DEFAULT '',
    message_id_header TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    envelope_from TEXT NOT NULL,
    recipients_json TEXT NOT NULL DEFAULT '[]',
    raw_message BLOB NOT NULL,
    draft_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT NOT NULL DEFAULT '',
    deliver_at TEXT NOT NULL,
    smtp_accepted_at TEXT NOT NULL DEFAULT '',
    sent_copy_state TEXT NOT NULL DEFAULT 'pending' CHECK (sent_copy_state IN ('pending', 'appended', 'skipped', 'failed')),
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (workspace_id, id)
);

CREATE UNIQUE INDEX idx_mail_outbox_idempotency
    ON mail_outbox (workspace_id, idempotency_key) WHERE idempotency_key != '';
CREATE INDEX idx_mail_outbox_ws_draft ON mail_outbox (workspace_id, draft_id);
CREATE INDEX idx_mail_outbox_account_status ON mail_outbox (mail_account_id, status);
CREATE INDEX idx_mail_outbox_ws_created ON mail_outbox (workspace_id, created_at);

-- +goose Down
DROP INDEX idx_mail_outbox_ws_created;
DROP INDEX idx_mail_outbox_account_status;
DROP INDEX idx_mail_outbox_ws_draft;
DROP INDEX idx_mail_outbox_idempotency;
DROP TABLE mail_outbox;
DROP INDEX idx_mail_drafts_ws_updated;
DROP TABLE mail_drafts;
