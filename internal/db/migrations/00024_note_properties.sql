-- +goose Up
-- Rebuild the derived FTS index with a dedicated property column. Removing
-- entry mappings queues existing Notes for the standard projection backfill.
DELETE FROM notes_fts_entries;
DROP TABLE notes_fts;
CREATE VIRTUAL TABLE notes_fts USING fts5(
    ws_token,
    item_id UNINDEXED,
    title,
    name,
    headings,
    tags,
    aliases,
    rel_path,
    body_text,
    properties,
    tokenize = 'unicode61 remove_diacritics 2',
    prefix = '2 3'
);

CREATE TABLE note_search_properties (
    fts_rowid INTEGER NOT NULL REFERENCES notes_fts_entries(fts_rowid) ON DELETE CASCADE,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    values_json TEXT NOT NULL,
    PRIMARY KEY (fts_rowid, name_key, name)
);

-- +goose Down
DROP TABLE note_search_properties;
DELETE FROM notes_fts_entries;
DROP TABLE notes_fts;
CREATE VIRTUAL TABLE notes_fts USING fts5(
    ws_token,
    item_id UNINDEXED,
    title,
    name,
    headings,
    tags,
    aliases,
    rel_path,
    body_text,
    tokenize = 'unicode61 remove_diacritics 2',
    prefix = '2 3'
);
