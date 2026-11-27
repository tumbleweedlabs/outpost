-- +goose Up
-- +goose StatementBegin
CREATE TRIGGER users_storage_slug_immutable
BEFORE UPDATE OF storage_slug ON users
WHEN NEW.storage_slug <> OLD.storage_slug
BEGIN
    SELECT RAISE(ABORT, 'storage_slug is immutable');
END;
-- +goose StatementEnd

CREATE TABLE drive_workspaces (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    scan_generation INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE drive_items (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    rel_path TEXT NOT NULL,
    parent_id TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('folder', 'file')),
    size_bytes INTEGER NOT NULL,
    modified_ns INTEGER NOT NULL,
    classification TEXT NOT NULL CHECK (classification IN ('visible', 'hidden', 'external_tool')),
    scan_generation INTEGER NOT NULL DEFAULT 0,
    self_write TEXT NOT NULL DEFAULT '',
    sort_key TEXT GENERATED ALWAYS AS ((CASE kind WHEN 'folder' THEN '0' ELSE '1' END) || lower(name)) STORED,
    UNIQUE (workspace_id, rel_path),
    UNIQUE (workspace_id, id)
);

CREATE INDEX drive_items_listing ON drive_items(workspace_id, parent_id, sort_key, id)
    WHERE classification = 'visible';

CREATE INDEX drive_items_scan ON drive_items(workspace_id, scan_generation);

CREATE TABLE note_folders (
    workspace_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, item_id),
    FOREIGN KEY (workspace_id, item_id) REFERENCES drive_items(workspace_id, id) ON DELETE CASCADE
);

-- +goose Down
DROP TABLE note_folders;
DROP TABLE drive_items;
DROP TABLE drive_workspaces;
DROP TRIGGER users_storage_slug_immutable;
