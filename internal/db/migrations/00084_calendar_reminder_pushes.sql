-- +goose Up
ALTER TABLE push_subscriptions ADD COLUMN timezone TEXT NOT NULL DEFAULT '';

CREATE TABLE calendar_reminder_pushes (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
    recurrence_id TEXT NOT NULL DEFAULT '',
    due_at TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, event_id, recurrence_id, due_at)
);

CREATE INDEX idx_calendar_reminder_pushes_due_at
    ON calendar_reminder_pushes(due_at);

-- +goose Down
DROP INDEX IF EXISTS idx_calendar_reminder_pushes_due_at;
DROP TABLE IF EXISTS calendar_reminder_pushes;
ALTER TABLE push_subscriptions DROP COLUMN timezone;
