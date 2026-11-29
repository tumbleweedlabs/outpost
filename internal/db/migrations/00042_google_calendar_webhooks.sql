-- +goose Up
-- Google Calendar webhooks are off until an Admin turns them on.
ALTER TABLE sync_provider_settings ADD COLUMN google_webhooks BOOLEAN NOT NULL DEFAULT FALSE
    CHECK (google_webhooks IN (0, 1));

-- A notification channel Google holds open for one followed Calendar, or the
-- last attempt to open one that failed. A channel is stored as opening before
-- Outpost asks Google for it, because Google's first notification can arrive
-- before its reply; the reply then makes it active or failed. Only a hash of the channel token is
-- stored: the token itself goes to Google, which sends it back with every
-- notification. A channel outlives an unfollowed Calendar until the next sync
-- stops it, so it is keyed by href rather than by collection.
CREATE TABLE google_calendar_channels (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL REFERENCES sync_connections(id) ON DELETE CASCADE,
    calendar_href TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('opening', 'active', 'failed')),
    token_hash TEXT NOT NULL DEFAULT '',
    resource_id TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    expires_at TEXT NOT NULL DEFAULT '',
    retry_at TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX google_calendar_channels_connection ON google_calendar_channels(connection_id, calendar_href);

-- Notifications count up webhook_seq. A sync records the count it started
-- from in webhook_synced_seq, so a notification that arrives while a sync
-- runs still leaves the account due.
ALTER TABLE dav_connections ADD COLUMN webhook_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dav_connections ADD COLUMN webhook_synced_seq INTEGER NOT NULL DEFAULT 0;

-- +goose Down
ALTER TABLE dav_connections DROP COLUMN webhook_synced_seq;
ALTER TABLE dav_connections DROP COLUMN webhook_seq;
DROP TABLE google_calendar_channels;
ALTER TABLE sync_provider_settings DROP COLUMN google_webhooks;
