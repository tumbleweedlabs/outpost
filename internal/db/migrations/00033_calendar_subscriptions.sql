-- +goose Up
CREATE TABLE sync_connections (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    detail TEXT NOT NULL DEFAULT '',
    last_attempt_at TEXT NOT NULL DEFAULT '',
    last_success_at TEXT NOT NULL DEFAULT '',
    job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL
);

CREATE INDEX sync_connections_workspace ON sync_connections(workspace_id, id);
CREATE INDEX sync_connections_poll ON sync_connections(kind, last_attempt_at, id);

CREATE TABLE calendar_subscriptions (
    connection_id TEXT PRIMARY KEY REFERENCES sync_connections(id) ON DELETE CASCADE,
    origin TEXT NOT NULL,
    source_cipher TEXT NOT NULL,
    validator_url_hash TEXT NOT NULL DEFAULT '',
    etag TEXT NOT NULL DEFAULT '',
    last_modified TEXT NOT NULL DEFAULT ''
);

ALTER TABLE calendars ADD COLUMN sync_connection_id TEXT REFERENCES sync_connections(id) ON DELETE SET NULL;
ALTER TABLE calendars ADD COLUMN read_only BOOLEAN NOT NULL DEFAULT FALSE CHECK (read_only IN (0, 1));
ALTER TABLE calendars ADD COLUMN dav_exposed BOOLEAN NOT NULL DEFAULT TRUE CHECK (dav_exposed IN (0, 1));
CREATE INDEX calendars_sync_connection ON calendars(workspace_id, sync_connection_id);

CREATE TABLE sync_provider_settings (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    feed_poll_minutes INTEGER NOT NULL CHECK (feed_poll_minutes BETWEEN 5 AND 1440),
    private_origins_json TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1
);
INSERT INTO sync_provider_settings (singleton, feed_poll_minutes, private_origins_json)
VALUES (1, 60, '[]');

-- +goose Down
DROP TABLE sync_provider_settings;
DROP INDEX calendars_sync_connection;
ALTER TABLE calendars DROP COLUMN dav_exposed;
ALTER TABLE calendars DROP COLUMN read_only;
ALTER TABLE calendars DROP COLUMN sync_connection_id;
DROP TABLE calendar_subscriptions;
DROP TABLE sync_connections;
