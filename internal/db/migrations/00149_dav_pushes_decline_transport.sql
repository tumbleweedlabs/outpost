-- +goose Up
-- Persist notification preference, optional decline note, decline-to-Trash
-- intent, and optional occurrence recurrence_id on queued provider pushes and
-- sync conflicts so retries across 503/412, restarts, and "Keep mine" conflict
-- resolution preserve the exact user choice, and link dav_objects to declined
-- Calendar Trash rows so whole-event restores keep their upstream provider
-- identity and remote organizer updates/cancellations/resurrections track
-- trashed declines cleanly.

ALTER TABLE dav_pushes
    ADD COLUMN notify BOOLEAN NOT NULL DEFAULT TRUE CHECK (notify IN (0, 1));

ALTER TABLE dav_pushes
    ADD COLUMN comment TEXT NOT NULL DEFAULT '';

ALTER TABLE dav_pushes
    ADD COLUMN is_decline BOOLEAN NOT NULL DEFAULT FALSE CHECK (is_decline IN (0, 1));

ALTER TABLE dav_pushes
    ADD COLUMN recurrence_id TEXT NOT NULL DEFAULT '';

ALTER TABLE sync_conflicts
    ADD COLUMN notify BOOLEAN NOT NULL DEFAULT TRUE CHECK (notify IN (0, 1));

ALTER TABLE sync_conflicts
    ADD COLUMN comment TEXT NOT NULL DEFAULT '';

ALTER TABLE sync_conflicts
    ADD COLUMN is_decline BOOLEAN NOT NULL DEFAULT FALSE CHECK (is_decline IN (0, 1));

ALTER TABLE sync_conflicts
    ADD COLUMN recurrence_id TEXT NOT NULL DEFAULT '';

ALTER TABLE dav_objects
    ADD COLUMN trash_event_id TEXT REFERENCES calendar_event_trash(id) ON DELETE SET NULL;

CREATE INDEX idx_dav_objects_trash_event
    ON dav_objects (trash_event_id);

-- +goose Down
-- Forward-only migration: synced decline transport metadata cannot be
-- represented in the earlier schema.
