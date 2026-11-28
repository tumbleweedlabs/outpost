-- +goose Up
DROP VIEW active_note_folders;
CREATE VIEW active_note_folders AS
SELECT workspace_id, id AS item_id, 0 AS position, rel_path
FROM drive_items
WHERE kind = 'folder' AND classification = 'visible' AND missing_since = 0
  AND rel_path = 'Notes';

-- +goose Down
DROP VIEW active_note_folders;
CREATE VIEW active_note_folders AS
SELECT nf.workspace_id, nf.item_id, nf.position, nf.rel_path
FROM visible_note_folders AS nf
WHERE NOT EXISTS (
    SELECT 1 FROM visible_note_folders AS ancestor
    WHERE ancestor.workspace_id = nf.workspace_id
      AND nf.rel_path >= ancestor.rel_path || '/' AND nf.rel_path < ancestor.rel_path || '0'
);
