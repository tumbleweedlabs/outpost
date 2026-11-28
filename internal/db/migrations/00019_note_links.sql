-- +goose Up
CREATE TABLE note_link_sources (
    workspace_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    content_version TEXT NOT NULL,
    PRIMARY KEY (workspace_id, item_id),
    FOREIGN KEY (workspace_id, item_id) REFERENCES note_metadata(workspace_id, item_id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE note_links (
    workspace_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    lookup_key TEXT NOT NULL,
    syntax TEXT NOT NULL CHECK (syntax IN ('wiki', 'relative')),
    embed INTEGER NOT NULL CHECK (embed IN (0, 1)),
    target TEXT NOT NULL,
    fragment TEXT NOT NULL,
    label TEXT NOT NULL,
    line INTEGER NOT NULL,
    excerpt TEXT NOT NULL,
    target_start INTEGER NOT NULL,
    target_end INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, item_id, ordinal),
    FOREIGN KEY (workspace_id, item_id) REFERENCES note_link_sources(workspace_id, item_id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE INDEX note_links_by_destination ON note_links(workspace_id, lookup_key, item_id, ordinal);
CREATE INDEX visible_drive_items_by_folded_name ON drive_items(workspace_id, outpost_filename_key(name))
    WHERE kind = 'file' AND classification = 'visible' AND missing_since = 0;

-- Consumers join these occurrences with current Drive identities and Note Folder
-- eligibility. A stale source version cannot contribute backlinks or excerpts.
CREATE VIEW indexed_note_link_sources AS
SELECT m.workspace_id, m.item_id, m.note_folder_id, m.content_version, m.name, m.rel_path
FROM indexed_note_metadata AS m
JOIN note_link_sources AS s ON s.workspace_id = m.workspace_id AND s.item_id = m.item_id
 AND s.content_version = m.content_version;

-- +goose Down
DROP VIEW indexed_note_link_sources;
DROP INDEX visible_drive_items_by_folded_name;
DROP TABLE note_links;
DROP TABLE note_link_sources;
