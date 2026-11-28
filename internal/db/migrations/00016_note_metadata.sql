-- +goose Up
CREATE TABLE note_metadata (
    workspace_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    content_version TEXT NOT NULL,
    title TEXT NOT NULL,
    headings TEXT NOT NULL,
    tags TEXT NOT NULL,
    aliases TEXT NOT NULL,
    PRIMARY KEY (workspace_id, item_id),
    FOREIGN KEY (workspace_id, item_id) REFERENCES drive_items(workspace_id, id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE note_tag_paths (
    workspace_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    path TEXT NOT NULL,
    PRIMARY KEY (workspace_id, item_id, path),
    FOREIGN KEY (workspace_id, item_id) REFERENCES note_metadata(workspace_id, item_id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX note_tag_paths_by_tag ON note_tag_paths(workspace_id, path, item_id);

-- Notes identity and eligibility follow Drive and the active Note Folders.
-- Reuse parsed metadata on a move with the same content, including temporary
-- exclusion during the external missing-item grace window.
CREATE VIEW eligible_notes AS
SELECT i.workspace_id, i.id AS item_id, nf.item_id AS note_folder_id,
       CASE WHEN i.content_hash <> '' THEN i.content_hash || ':' || i.size_bytes
            ELSE i.local_version END AS content_version
FROM active_note_folders AS nf
JOIN drive_items AS i ON i.workspace_id = nf.workspace_id
 AND i.rel_path >= nf.rel_path || '/' AND i.rel_path < nf.rel_path || '0'
WHERE i.kind = 'file' AND i.classification = 'visible' AND i.missing_since = 0
  AND (i.rel_path < '.trash/' OR i.rel_path >= '.trash0')
  AND length(i.name) > 3 AND lower(i.name) LIKE '%.md';

-- Consumers always join via this view so stale bytes or a no-longer-eligible
-- note cannot contribute tags, titles, aliases or headings.
CREATE VIEW indexed_note_metadata AS
SELECT e.workspace_id, e.item_id, e.note_folder_id, e.content_version,
       i.name, i.rel_path, i.modified_ns,
       COALESCE(NULLIF(m.title, ''), substr(i.name, 1, length(i.name) - 3)) AS title,
       m.headings, m.tags, m.aliases
FROM eligible_notes AS e
JOIN note_metadata AS m ON m.workspace_id = e.workspace_id AND m.item_id = e.item_id
 AND m.content_version = e.content_version
JOIN drive_items AS i ON i.workspace_id = e.workspace_id AND i.id = e.item_id;

-- +goose Down
DROP VIEW indexed_note_metadata;
DROP VIEW eligible_notes;
DROP TABLE note_tag_paths;
DROP TABLE note_metadata;
