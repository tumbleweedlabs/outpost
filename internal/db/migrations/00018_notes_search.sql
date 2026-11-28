-- +goose Up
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

CREATE TABLE notes_fts_entries (
    fts_rowid INTEGER PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    UNIQUE (workspace_id, item_id),
    FOREIGN KEY (workspace_id, item_id) REFERENCES note_metadata(workspace_id, item_id) ON DELETE CASCADE
);

-- The relational entry owns the virtual row through unregistration, item
-- deletion, Workspace deletion, and Storage Backend rebinding.
-- +goose StatementBegin
CREATE TRIGGER delete_notes_fts_entry AFTER DELETE ON notes_fts_entries
BEGIN
    DELETE FROM notes_fts WHERE rowid = OLD.fts_rowid;
END;
-- +goose StatementEnd

-- Moves can reuse parsed content without reopening the file. Keep the row
-- during a missing-item grace window, including temporary reconciliation paths.
-- +goose StatementBegin
CREATE TRIGGER move_notes_fts_entry AFTER UPDATE OF rel_path, name, classification, missing_since ON drive_items
WHEN NEW.kind = 'file' AND NEW.missing_since = 0 AND
     (NEW.rel_path <> OLD.rel_path OR NEW.name <> OLD.name OR
      NEW.classification <> OLD.classification OR NEW.missing_since <> OLD.missing_since) AND
     EXISTS (SELECT 1 FROM notes_fts_entries WHERE workspace_id = NEW.workspace_id AND item_id = NEW.id)
BEGIN
    DELETE FROM notes_fts_entries
    WHERE workspace_id = NEW.workspace_id AND item_id = NEW.id
      AND NOT EXISTS (
          SELECT 1 FROM eligible_notes WHERE workspace_id = NEW.workspace_id AND item_id = NEW.id
      );
    UPDATE notes_fts
    SET title = (SELECT title FROM indexed_note_metadata WHERE workspace_id = NEW.workspace_id AND item_id = NEW.id),
        name = substr(NEW.name, 1, length(NEW.name) - 3),
        rel_path = NEW.rel_path
    WHERE rowid = (
        SELECT fts_rowid FROM notes_fts_entries WHERE workspace_id = NEW.workspace_id AND item_id = NEW.id
    )
    AND (NEW.rel_path <> OLD.rel_path OR NEW.name <> OLD.name);
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER move_notes_fts_entry;
DROP TRIGGER delete_notes_fts_entry;
DROP TABLE notes_fts_entries;
DROP TABLE notes_fts;
