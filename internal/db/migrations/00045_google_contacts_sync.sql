-- +goose Up
-- Google contacts exactly as the People API reported them. Google lists group
-- memberships on each contact, while a Contact Group card lists its members,
-- so an incremental change to one contact rebuilds the group cards from the
-- stored contacts without listing the account again.
CREATE TABLE google_contacts (
    collection_id TEXT NOT NULL REFERENCES dav_collections(id) ON DELETE CASCADE,
    resource_name TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (collection_id, resource_name)
);

-- Set when the Google account did not grant the Contacts scope, so Settings
-- can say how to add it. Calendars sync either way.
ALTER TABLE dav_connections ADD COLUMN contacts_scope_missing BOOLEAN NOT NULL DEFAULT FALSE
    CHECK (contacts_scope_missing IN (0, 1));

-- Google accounts connected before now granted Calendar only.
UPDATE dav_connections SET contacts_scope_missing = TRUE WHERE provider = 'google';

-- +goose Down
ALTER TABLE dav_connections DROP COLUMN contacts_scope_missing;
DROP TABLE google_contacts;
