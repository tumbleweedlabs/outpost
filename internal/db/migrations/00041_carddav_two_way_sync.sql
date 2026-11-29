-- +goose Up
-- The outbound queue and Sync Conflicts from 00039 also carry Contacts and
-- Contact Groups. item_kind says what event_id points at: an event, a
-- Contact or a Contact Group. ical holds the raw payload, which is a vCard for
-- the card kinds. The column names stay, so existing queries keep working.
ALTER TABLE dav_pushes ADD COLUMN item_kind TEXT NOT NULL DEFAULT 'event' CHECK (item_kind IN ('event', 'contact', 'group'));
ALTER TABLE sync_conflicts ADD COLUMN item_kind TEXT NOT NULL DEFAULT 'event' CHECK (item_kind IN ('event', 'contact', 'group'));

-- Writable provider Address Books that #193 mirrored read-only become two-way,
-- unless the User turned writing off for the account or the Address Book.
UPDATE address_books SET read_only = FALSE
WHERE id IN (
    SELECT c.address_book_id FROM dav_collections c
    JOIN dav_connections d ON d.connection_id = c.connection_id
    WHERE c.address_book_id IS NOT NULL AND c.remote_writable AND NOT c.read_only AND NOT d.read_only
);

-- +goose Down
UPDATE address_books SET read_only = TRUE
WHERE id IN (SELECT address_book_id FROM dav_collections WHERE address_book_id IS NOT NULL);
DELETE FROM sync_conflicts WHERE item_kind <> 'event';
DELETE FROM dav_pushes WHERE item_kind <> 'event';
ALTER TABLE sync_conflicts DROP COLUMN item_kind;
ALTER TABLE dav_pushes DROP COLUMN item_kind;
