-- +goose Up
CREATE TABLE calendars (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    UNIQUE (workspace_id, slug),
    UNIQUE (workspace_id, id)
);

CREATE TABLE calendar_events (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    calendar_id TEXT NOT NULL,
    uid TEXT NOT NULL,
    ical TEXT NOT NULL,
    summary TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    unresolved_start_zone TEXT NOT NULL,
    editable_start BOOLEAN NOT NULL CHECK (editable_start IN (0, 1)),
    recurring BOOLEAN NOT NULL CHECK (recurring IN (0, 1)),
    version INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY (workspace_id, calendar_id) REFERENCES calendars(workspace_id, id) ON DELETE CASCADE,
    UNIQUE (calendar_id, uid)
);

CREATE INDEX calendar_agenda ON calendar_events(workspace_id, starts_at, id);

-- +goose Down
DROP TABLE calendar_events;
DROP TABLE calendars;
