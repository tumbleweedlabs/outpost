-- +goose Up
ALTER TABLE calendars ADD COLUMN color TEXT NOT NULL DEFAULT '#3b82f6';
ALTER TABLE calendars ADD COLUMN hidden BOOLEAN NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1));
-- Empty ends_at identifies events written before the end projection existed.
ALTER TABLE calendar_events ADD COLUMN ends_at TEXT NOT NULL DEFAULT '';
ALTER TABLE calendar_events ADD COLUMN unresolved_end_zone TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE calendar_events DROP COLUMN unresolved_end_zone;
ALTER TABLE calendar_events DROP COLUMN ends_at;
ALTER TABLE calendars DROP COLUMN hidden;
ALTER TABLE calendars DROP COLUMN color;
