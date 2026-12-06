-- +goose Up
ALTER TABLE note_metadata ADD COLUMN preview_markdown TEXT;

-- +goose Down
ALTER TABLE note_metadata DROP COLUMN preview_markdown;
