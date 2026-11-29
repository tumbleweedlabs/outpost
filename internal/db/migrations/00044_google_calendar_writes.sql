-- +goose Up
-- A provider account whose sign-in only lets Outpost read, such as a Google
-- account authorized with Google's read-only Calendar scope. Outpost keeps
-- its Calendars read-only until the User signs in again with write access.
ALTER TABLE dav_connections ADD COLUMN grant_read_only BOOLEAN NOT NULL DEFAULT FALSE;
UPDATE dav_connections SET grant_read_only = TRUE
WHERE connection_id IN (SELECT id FROM sync_connections WHERE kind = 'google');

-- Google applications that asked for the old read-only default ask for full
-- Calendar access from now on, so signing in again grants writes.
UPDATE sync_oauth_applications SET scopes = 'https://www.googleapis.com/auth/calendar', revision = revision + 1
WHERE provider = 'google' AND trim(scopes) = 'https://www.googleapis.com/auth/calendar.readonly';

-- Google events are now stored exactly as Google sent them, including each
-- event's version tag that conditional writes need. List every followed
-- Google calendar again to fill them in.
UPDATE dav_collections SET sync_token = ''
WHERE connection_id IN (SELECT id FROM sync_connections WHERE kind = 'google');

-- +goose Down
UPDATE sync_oauth_applications SET scopes = 'https://www.googleapis.com/auth/calendar.readonly', revision = revision + 1
WHERE provider = 'google' AND trim(scopes) = 'https://www.googleapis.com/auth/calendar';
ALTER TABLE dav_connections DROP COLUMN grant_read_only;
