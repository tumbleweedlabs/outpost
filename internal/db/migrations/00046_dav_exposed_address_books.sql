-- +goose Up
-- Address Books get the same native DAV opt-in Calendars have. Local books
-- stay visible to DAV clients; mirrors of a Sync Connection stay hidden until
-- the User turns them on.
ALTER TABLE address_books ADD COLUMN dav_exposed BOOLEAN NOT NULL DEFAULT TRUE CHECK (dav_exposed IN (0, 1));
UPDATE address_books SET dav_exposed = FALSE WHERE sync_connection_id IS NOT NULL;

-- +goose Down
ALTER TABLE address_books DROP COLUMN dav_exposed;
