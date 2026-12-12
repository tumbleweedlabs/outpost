-- +goose Up
-- Mark existing databases for a one-time startup repair that aligns pre-bare-UID
-- local and Google-mirrored person cards and Apple-style group member references
-- with Apple Contacts CardDAV matching rules. Fresh databases with no existing
-- Contacts or Contact Groups start as done.
INSERT INTO instance_settings (key, value, updated_at)
VALUES (
    'internal.contacts.carddav_uid_repair',
    CASE
        WHEN EXISTS (SELECT 1 FROM contacts) OR EXISTS (SELECT 1 FROM contact_groups) THEN 'pending'
        ELSE 'done'
    END,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
)
ON CONFLICT(key) DO NOTHING;

-- +goose Down
DELETE FROM instance_settings WHERE key = 'internal.contacts.carddav_uid_repair';
