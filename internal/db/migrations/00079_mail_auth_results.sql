-- +goose Up
-- Trusted receiving-provider Authentication-Results parsed at IMAP/POP3
-- ingestion time (matched against the Mail Account's provider authserv-id, so
-- sender-injected Authentication-Results headers are never trusted).
ALTER TABLE mail_messages ADD COLUMN auth_dmarc_pass INTEGER NOT NULL DEFAULT 0 CHECK (auth_dmarc_pass IN (0, 1));
ALTER TABLE mail_messages ADD COLUMN auth_bimi_selector TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE mail_messages DROP COLUMN auth_bimi_selector;
ALTER TABLE mail_messages DROP COLUMN auth_dmarc_pass;
