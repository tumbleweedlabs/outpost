-- +goose Up
-- How far back Outpost keeps full message bodies for each Mail Account.
-- Bodies of mail received inside the window are downloaded ahead of time;
-- older mail keeps only its headers until the User opens it.
ALTER TABLE mail_accounts ADD COLUMN local_copy_window TEXT NOT NULL DEFAULT '90d'
    CHECK (local_copy_window IN ('30d', '90d', '1y', 'all'));

-- Finds the newest messages of an account that still need their body.
CREATE INDEX idx_mail_messages_account_body ON mail_messages (mail_account_id, body_fetched, received_at DESC);
-- Finds the messages that point at a cached blob, so an evicted blob is
-- re-downloaded and a blob still in use is never counted twice.
CREATE INDEX idx_mail_messages_blob ON mail_messages (workspace_id, raw_blob_sha256);

-- +goose Down
DROP INDEX idx_mail_messages_blob;
DROP INDEX idx_mail_messages_account_body;
ALTER TABLE mail_accounts DROP COLUMN local_copy_window;
