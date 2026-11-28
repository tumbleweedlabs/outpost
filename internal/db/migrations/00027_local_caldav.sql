-- +goose Up
CREATE TABLE dav_principals (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    handle TEXT NOT NULL UNIQUE
);

INSERT INTO dav_principals (user_id, handle)
SELECT id, username || '-' || substr(replace(id, '-', ''), -12) FROM users;

-- Use a short suffix from the immutable ID and fall back to the full ID on collision.
-- +goose StatementBegin
CREATE TRIGGER provision_dav_principal AFTER INSERT ON users
BEGIN
    INSERT INTO dav_principals (user_id, handle)
    VALUES (new.id, new.username || '-' || substr(replace(new.id, '-', ''), -12))
    ON CONFLICT(handle) DO NOTHING;

    INSERT INTO dav_principals (user_id, handle)
    SELECT new.id, new.username || '-' || replace(substr(new.id, 5), '-', '')
    WHERE NOT EXISTS (SELECT 1 FROM dav_principals WHERE user_id = new.id);
END;
-- +goose StatementEnd

-- Browser-created and existing objects use their stable Event ID as the member name.
-- A DAV-created event retains the member name supplied by its client.
ALTER TABLE calendar_events ADD COLUMN dav_name TEXT;
CREATE UNIQUE INDEX calendar_event_dav_name ON calendar_events(calendar_id, coalesce(dav_name, id || '.ics'));

-- +goose Down
DROP INDEX calendar_event_dav_name;
ALTER TABLE calendar_events DROP COLUMN dav_name;
DROP TRIGGER provision_dav_principal;
DROP TABLE dav_principals;
