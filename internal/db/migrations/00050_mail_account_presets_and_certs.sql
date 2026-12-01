-- +goose Up
-- Track whether the Mail Account's provider auto-saves sent mail (e.g. Gmail,
-- Fastmail, Microsoft 365) and store an optional per-account pinned custom TLS
-- certificate (PEM and lowercase SHA-256 fingerprint).
ALTER TABLE mail_accounts ADD COLUMN saves_sent_mail BOOLEAN NOT NULL DEFAULT FALSE CHECK (saves_sent_mail IN (0, 1));
ALTER TABLE mail_accounts ADD COLUMN tls_pinned_cert_pem TEXT NOT NULL DEFAULT '';
ALTER TABLE mail_accounts ADD COLUMN tls_pinned_cert_sha256 TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE mail_accounts DROP COLUMN tls_pinned_cert_sha256;
ALTER TABLE mail_accounts DROP COLUMN tls_pinned_cert_pem;
ALTER TABLE mail_accounts DROP COLUMN saves_sent_mail;
