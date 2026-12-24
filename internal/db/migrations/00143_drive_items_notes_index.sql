-- +goose Up
-- Include the partial-index filter columns (kind, classification, missing_since)
-- in the key so SQLite treats drive_items_notes as a COVERING INDEX under
-- production's PRAGMA optimize(0x10012) rather than falling back to the
-- non-covering (workspace_id, rel_path) unique index on note-heavy Workspaces.
CREATE INDEX drive_items_notes
    ON drive_items(workspace_id, rel_path, parent_id, modified_ns, name, id, kind, classification, missing_since)
    WHERE kind = 'file'
      AND classification = 'visible'
      AND missing_since = 0
      AND rel_path >= 'Notes/' AND rel_path < 'Notes0'
      AND length(name) > 3 AND lower(substr(name, -3)) = '.md';

-- +goose Down
DROP INDEX drive_items_notes;
