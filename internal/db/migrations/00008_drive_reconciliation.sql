-- +goose Up
ALTER TABLE drive_items ADD COLUMN local_identity TEXT NOT NULL DEFAULT '';
ALTER TABLE drive_items ADD COLUMN local_version TEXT NOT NULL DEFAULT '';
ALTER TABLE drive_items ADD COLUMN content_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE drive_items ADD COLUMN missing_since INTEGER NOT NULL DEFAULT 0;

-- +goose Down
ALTER TABLE drive_items DROP COLUMN missing_since;
ALTER TABLE drive_items DROP COLUMN content_hash;
ALTER TABLE drive_items DROP COLUMN local_version;
ALTER TABLE drive_items DROP COLUMN local_identity;
