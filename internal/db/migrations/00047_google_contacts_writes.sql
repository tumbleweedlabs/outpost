-- +goose Up
-- Google applications that asked for read-only contacts ask for full Contacts
-- access from now on, so signing in again lets Outpost change contacts.
-- Accounts that signed in with the read-only scope keep Google Contacts
-- read-only until then.
UPDATE sync_oauth_applications
SET scopes = trim(replace(' ' || scopes || ' ', ' https://www.googleapis.com/auth/contacts.readonly ', ' https://www.googleapis.com/auth/contacts ')),
    revision = revision + 1
WHERE provider = 'google' AND ' ' || scopes || ' ' LIKE '% https://www.googleapis.com/auth/contacts.readonly %';

-- Google contacts are now stored exactly as Google sent them, including the
-- version tag that updates need. List every followed Google Address Book
-- again to fill them in.
UPDATE dav_collections SET sync_token = ''
WHERE pillar = 'contacts' AND connection_id IN (SELECT id FROM sync_connections WHERE kind = 'google');

-- Set before Outpost sends a create to a provider that cannot repeat one
-- safely, such as Google Contacts. A later attempt first looks for the item
-- the lost answer would have named, instead of creating a second copy.
ALTER TABLE dav_pushes ADD COLUMN create_sent BOOLEAN NOT NULL DEFAULT FALSE CHECK (create_sent IN (0, 1));

-- +goose Down
ALTER TABLE dav_pushes DROP COLUMN create_sent;
-- This narrows every Google app that asks for contacts, including one that
-- asked for it before Up ran. Rolling back accepts that loss: the operator
-- widens the scope again by hand if they need it.
UPDATE sync_oauth_applications
SET scopes = trim(replace(' ' || scopes || ' ', ' https://www.googleapis.com/auth/contacts ', ' https://www.googleapis.com/auth/contacts.readonly ')),
    revision = revision + 1
WHERE provider = 'google' AND ' ' || scopes || ' ' LIKE '% https://www.googleapis.com/auth/contacts %';
