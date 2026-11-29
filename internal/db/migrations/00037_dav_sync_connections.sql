-- +goose Up
-- Admin-configured OAuth applications for Sync Connection providers. Each
-- client secret is sealed under the Instance DEK. Provider kinds are validated
-- by the API so later providers need no table rebuild.
CREATE TABLE sync_oauth_applications (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    name TEXT NOT NULL,
    authorization_url TEXT NOT NULL,
    token_url TEXT NOT NULL,
    client_id TEXT NOT NULL,
    client_secret_cipher TEXT NOT NULL DEFAULT '',
    scopes TEXT NOT NULL DEFAULT '',
    server_url TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1
);

-- One browser authorization in progress or completed but not yet attached to
-- a Sync Connection. The PKCE verifier and provider tokens are sealed under
-- the User DEK and bound to this row.
CREATE TABLE sync_oauth_grants (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    application_id TEXT NOT NULL REFERENCES sync_oauth_applications(id) ON DELETE CASCADE,
    connection_id TEXT REFERENCES sync_connections(id) ON DELETE CASCADE,
    state_hash TEXT NOT NULL UNIQUE,
    verifier_cipher TEXT NOT NULL,
    token_cipher TEXT NOT NULL DEFAULT '',
    expires_at TEXT NOT NULL
);
CREATE INDEX sync_oauth_grants_workspace ON sync_oauth_grants(workspace_id, id);

-- A generic CalDAV account (iCloud, Fastmail or another DAV server). Its
-- credentials are sealed under the User DEK and only sent to its origin.
CREATE TABLE dav_connections (
    connection_id TEXT PRIMARY KEY REFERENCES sync_connections(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    account_label TEXT NOT NULL,
    server_url TEXT NOT NULL,
    origin TEXT NOT NULL,
    auth_kind TEXT NOT NULL,
    oauth_application_id TEXT REFERENCES sync_oauth_applications(id) ON DELETE SET NULL,
    credential_cipher TEXT NOT NULL,
    calendar_home_url TEXT NOT NULL DEFAULT ''
);

-- Every remote collection discovered for a connection. A followed collection
-- has a local mirror Calendar. An unavailable collection keeps its mirror
-- until the User removes it.
CREATE TABLE dav_collections (
    id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL REFERENCES sync_connections(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    pillar TEXT NOT NULL,
    href TEXT NOT NULL,
    remote_name TEXT NOT NULL,
    remote_color TEXT NOT NULL DEFAULT '',
    remote_writable BOOLEAN NOT NULL DEFAULT FALSE CHECK (remote_writable IN (0, 1)),
    available BOOLEAN NOT NULL DEFAULT TRUE CHECK (available IN (0, 1)),
    calendar_id TEXT UNIQUE REFERENCES calendars(id) ON DELETE SET NULL,
    sync_token TEXT NOT NULL DEFAULT '',
    ctag TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '',
    allow_empty BOOLEAN NOT NULL DEFAULT FALSE CHECK (allow_empty IN (0, 1)),
    name_preference BOOLEAN NOT NULL DEFAULT FALSE CHECK (name_preference IN (0, 1)),
    color_preference BOOLEAN NOT NULL DEFAULT FALSE CHECK (color_preference IN (0, 1)),
    UNIQUE (connection_id, href)
);
CREATE INDEX dav_collections_workspace ON dav_collections(workspace_id, connection_id, id);

-- Remote members of a followed collection. Ignored members (tasks, journals)
-- are remembered so they are neither fetched again nor changed.
CREATE TABLE dav_objects (
    collection_id TEXT NOT NULL REFERENCES dav_collections(id) ON DELETE CASCADE,
    href TEXT NOT NULL,
    etag TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('event', 'ignored')),
    event_id TEXT REFERENCES calendar_events(id) ON DELETE SET NULL,
    PRIMARY KEY (collection_id, href)
);
CREATE INDEX dav_objects_event ON dav_objects(event_id);

ALTER TABLE sync_provider_settings ADD COLUMN active_poll_minutes INTEGER NOT NULL DEFAULT 3
    CHECK (active_poll_minutes BETWEEN 1 AND 60);
ALTER TABLE sync_provider_settings ADD COLUMN idle_poll_minutes INTEGER NOT NULL DEFAULT 20
    CHECK (idle_poll_minutes BETWEEN 5 AND 240);

-- +goose Down
ALTER TABLE sync_provider_settings DROP COLUMN idle_poll_minutes;
ALTER TABLE sync_provider_settings DROP COLUMN active_poll_minutes;
DROP TABLE dav_objects;
DROP TABLE dav_collections;
DROP TABLE dav_connections;
DROP TABLE sync_oauth_grants;
DROP TABLE sync_oauth_applications;
