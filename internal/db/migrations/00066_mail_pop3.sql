-- +goose Up
-- POP3 Mail Accounts. Their mail lives in local folders; the server is only
-- a drop box Outpost downloads from.

-- When Outpost deletes downloaded mail from the POP3 server: never (the
-- default), a number of days after downloading it, or as soon as it is
-- saved locally. Separately, emptying it from Trash can delete it too.
ALTER TABLE mail_accounts ADD COLUMN pop3_retention TEXT NOT NULL DEFAULT 'keep'
    CHECK (pop3_retention IN ('keep', 'days', 'immediate'));
ALTER TABLE mail_accounts ADD COLUMN pop3_retention_days INTEGER NOT NULL DEFAULT 14
    CHECK (pop3_retention_days BETWEEN 1 AND 3650);
ALTER TABLE mail_accounts ADD COLUMN pop3_delete_on_empty_trash BOOLEAN NOT NULL DEFAULT FALSE
    CHECK (pop3_delete_on_empty_trash IN (0, 1));

-- One row per message Outpost has downloaded from a POP3 server. It is
-- written in the same transaction as the message, before any DELE, and is
-- kept after the User deletes the message, so the message never downloads
-- again. uidl is the server's unique ID ('' when the server has no UIDL);
-- fingerprint hashes the header block and size, and is the fallback key.
CREATE TABLE mail_pop3_seen (
    id INTEGER PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    uidl TEXT NOT NULL DEFAULT '',
    fingerprint TEXT NOT NULL,
    -- The local message, or '' when none was kept (deleted, or too large).
    mail_message_id TEXT NOT NULL DEFAULT '',
    downloaded_at TEXT NOT NULL,
    -- Set when the User empties the message from Trash and the account
    -- deletes on the server on empty Trash: the next session sends DELE.
    delete_requested BOOLEAN NOT NULL DEFAULT FALSE CHECK (delete_requested IN (0, 1)),
    -- When a session that sent DELE for it ended with a clean QUIT.
    server_deleted_at TEXT NOT NULL DEFAULT ''
);

CREATE UNIQUE INDEX idx_mail_pop3_seen_uidl ON mail_pop3_seen (mail_account_id, uidl) WHERE uidl <> '';
CREATE INDEX idx_mail_pop3_seen_fingerprint ON mail_pop3_seen (mail_account_id, fingerprint);
CREATE INDEX idx_mail_pop3_seen_message ON mail_pop3_seen (workspace_id, mail_message_id) WHERE mail_message_id <> '';

-- +goose Down
DROP INDEX idx_mail_pop3_seen_message;
DROP INDEX idx_mail_pop3_seen_fingerprint;
DROP INDEX idx_mail_pop3_seen_uidl;
DROP TABLE mail_pop3_seen;
ALTER TABLE mail_accounts DROP COLUMN pop3_delete_on_empty_trash;
ALTER TABLE mail_accounts DROP COLUMN pop3_retention_days;
ALTER TABLE mail_accounts DROP COLUMN pop3_retention;
