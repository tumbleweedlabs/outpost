-- +goose Up
ALTER TABLE note_folders ADD COLUMN position INTEGER NOT NULL DEFAULT 0;

WITH initial_order AS (
    SELECT nf.workspace_id, nf.item_id,
           row_number() OVER (PARTITION BY nf.workspace_id ORDER BY d.rel_path, nf.item_id) - 1 AS position
    FROM note_folders AS nf
    JOIN drive_items AS d ON d.workspace_id = nf.workspace_id AND d.id = nf.item_id
)
UPDATE note_folders
SET position = (
    SELECT initial_order.position FROM initial_order
    WHERE initial_order.workspace_id = note_folders.workspace_id AND initial_order.item_id = note_folders.item_id
);

CREATE VIEW visible_note_folders AS
SELECT nf.workspace_id, nf.item_id, nf.position, d.rel_path
FROM note_folders AS nf
JOIN drive_items AS d ON d.workspace_id = nf.workspace_id AND d.id = nf.item_id
WHERE d.kind = 'folder' AND d.classification = 'visible' AND d.missing_since = 0
  AND (d.rel_path < '.trash/' OR d.rel_path >= '.trash0');

-- A Drive or external move can bring two registered roots together. Use the
-- outer root while they overlap and retain the inner registration by item ID.
CREATE VIEW active_note_folders AS
SELECT nf.workspace_id, nf.item_id, nf.position, nf.rel_path
FROM visible_note_folders AS nf
WHERE NOT EXISTS (
    SELECT 1 FROM visible_note_folders AS ancestor
    WHERE ancestor.workspace_id = nf.workspace_id
      AND nf.rel_path >= ancestor.rel_path || '/' AND nf.rel_path < ancestor.rel_path || '0'
);

CREATE TABLE note_pins (
    workspace_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, item_id),
    FOREIGN KEY (workspace_id, item_id) REFERENCES drive_items(workspace_id, id) ON DELETE CASCADE
);

-- +goose Down
DROP TABLE note_pins;
DROP VIEW active_note_folders;
DROP VIEW visible_note_folders;
ALTER TABLE note_folders DROP COLUMN position;
