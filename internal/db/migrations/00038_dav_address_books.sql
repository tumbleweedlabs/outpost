-- +goose Up
-- An Address Book mirrored from a CardDAV Sync Connection is read-only in
-- Outpost. Keeping copies on disconnect clears both columns.
ALTER TABLE address_books ADD COLUMN sync_connection_id TEXT REFERENCES sync_connections(id) ON DELETE SET NULL;
ALTER TABLE address_books ADD COLUMN read_only BOOLEAN NOT NULL DEFAULT FALSE CHECK (read_only IN (0, 1));
CREATE INDEX address_books_sync_connection ON address_books(workspace_id, sync_connection_id);

-- The account's CardDAV address book home, which can live on another host
-- of the same provider.
ALTER TABLE dav_connections ADD COLUMN addressbook_home_url TEXT NOT NULL DEFAULT '';

-- A followed contacts collection has a local mirror Address Book.
ALTER TABLE dav_collections ADD COLUMN address_book_id TEXT REFERENCES address_books(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX dav_collections_address_book ON dav_collections(address_book_id) WHERE address_book_id IS NOT NULL;

-- Remote members of a followed Address Book. A card is a Contact or a
-- Contact Group, or is ignored when it cannot be read.
CREATE TABLE dav_cards (
    collection_id TEXT NOT NULL REFERENCES dav_collections(id) ON DELETE CASCADE,
    href TEXT NOT NULL,
    etag TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('contact', 'group', 'ignored')),
    contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
    group_id TEXT REFERENCES contact_groups(id) ON DELETE SET NULL,
    PRIMARY KEY (collection_id, href)
);
CREATE INDEX dav_cards_contact ON dav_cards(contact_id);
CREATE INDEX dav_cards_group ON dav_cards(group_id);

-- +goose Down
DROP TABLE dav_cards;
DROP INDEX dav_collections_address_book;
ALTER TABLE dav_collections DROP COLUMN address_book_id;
ALTER TABLE dav_connections DROP COLUMN addressbook_home_url;
DROP INDEX address_books_sync_connection;
ALTER TABLE address_books DROP COLUMN read_only;
ALTER TABLE address_books DROP COLUMN sync_connection_id;
