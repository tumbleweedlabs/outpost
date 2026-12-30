-- +goose Up
-- Persist structured per-occurrence RSVP metadata ({notify, comment} keyed by
-- normalized RECURRENCE-ID) on queued provider pushes and sync conflicts so
-- multi-occurrence declines and conflict resolution never smuggle private tags
-- inside iCalendar payloads.

ALTER TABLE dav_pushes
    ADD COLUMN occurrence_rsvp_json TEXT NOT NULL DEFAULT '{}';

ALTER TABLE sync_conflicts
    ADD COLUMN occurrence_rsvp_json TEXT NOT NULL DEFAULT '{}';

-- +goose Down
-- Forward-only migration: per-occurrence RSVP metadata cannot be represented
-- in the earlier schema.
