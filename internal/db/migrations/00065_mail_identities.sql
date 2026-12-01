-- +goose Up
-- Sending Identities: the From addresses a Mail Account sends as, each with
-- its own name, Reply-To and signature. Every account has one primary
-- identity, its own address, which cannot be removed; its email always
-- follows the account's. An empty display_name sends with the User's own
-- name. signature_html is cleaned like a composed body before it is stored,
-- and signature_text is the plain-text form a plain-text message uses.
CREATE TABLE mail_identities (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    is_primary BOOLEAN NOT NULL DEFAULT FALSE CHECK (is_primary IN (0, 1)),
    email TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    reply_to TEXT NOT NULL DEFAULT '',
    signature_html TEXT NOT NULL DEFAULT '',
    signature_text TEXT NOT NULL DEFAULT '',
    signature_on_replies BOOLEAN NOT NULL DEFAULT TRUE CHECK (signature_on_replies IN (0, 1)),
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (workspace_id, id)
);

CREATE UNIQUE INDEX idx_mail_identities_primary
    ON mail_identities (mail_account_id) WHERE is_primary;
CREATE UNIQUE INDEX idx_mail_identities_account_email
    ON mail_identities (mail_account_id, email COLLATE NOCASE);
CREATE INDEX idx_mail_identities_ws_account
    ON mail_identities (workspace_id, mail_account_id);

-- Each account's primary identity shares the account's ID, under the
-- identity prefix, so it exists from the moment the account does.
INSERT INTO mail_identities (id, workspace_id, mail_account_id, is_primary, email, created_at, updated_at)
SELECT 'sid_' || substr(id, 5), workspace_id, id, TRUE, email, created_at, created_at
FROM mail_accounts;

-- +goose StatementBegin
CREATE TRIGGER create_mail_primary_identity AFTER INSERT ON mail_accounts
BEGIN
    INSERT INTO mail_identities (id, workspace_id, mail_account_id, is_primary, email, created_at, updated_at)
    VALUES ('sid_' || substr(NEW.id, 5), NEW.workspace_id, NEW.id, TRUE, NEW.email, NEW.created_at, NEW.created_at);
END;
-- +goose StatementEnd

-- The identity a draft is sent as. Empty means its account's primary
-- identity. An identity that is removed later also falls back to it.
ALTER TABLE mail_drafts ADD COLUMN identity_id TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE mail_drafts DROP COLUMN identity_id;
DROP TRIGGER IF EXISTS create_mail_primary_identity;
DROP TABLE IF EXISTS mail_identities;
