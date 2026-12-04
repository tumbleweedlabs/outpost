-- +goose Up
-- Note excerpts now keep list items apart and leave out struck-through text.
-- Removing entry mappings queues existing Notes for the standard projection
-- backfill, which indexes them again with the new text.
DELETE FROM note_search_properties;
DELETE FROM notes_fts_entries;
DELETE FROM notes_fts;

-- +goose Down
-- The index rebuilds itself from the Notes, so there is nothing to restore.
SELECT 1;
