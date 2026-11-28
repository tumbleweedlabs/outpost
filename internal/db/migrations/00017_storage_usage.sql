-- +goose Up
ALTER TABLE workspaces ADD COLUMN storage_threshold_bytes INTEGER
    CHECK (storage_threshold_bytes BETWEEN 0 AND 9007199254740991);

CREATE TABLE indexed_storage_usage (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    folder TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, folder)
) WITHOUT ROWID;

-- An empty bucket denotes Workspace-root files. The unnamed bucket never
-- carries a root-level filename. Missing rows keep their identity only.
INSERT INTO indexed_storage_usage (workspace_id, folder, bytes)
SELECT workspace_id, substr(rel_path, 1, instr(rel_path, '/') - 1), SUM(size_bytes)
FROM drive_items
WHERE kind = 'file' AND missing_since = 0 AND size_bytes > 0
GROUP BY workspace_id, substr(rel_path, 1, instr(rel_path, '/') - 1);

-- +goose StatementBegin
CREATE TRIGGER storage_usage_insert AFTER INSERT ON drive_items
WHEN NEW.kind = 'file' AND NEW.missing_since = 0 AND NEW.size_bytes > 0
BEGIN
    INSERT INTO indexed_storage_usage (workspace_id, folder, bytes)
    VALUES (NEW.workspace_id, substr(NEW.rel_path, 1, instr(NEW.rel_path, '/') - 1), NEW.size_bytes)
    ON CONFLICT (workspace_id, folder) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER storage_usage_update AFTER UPDATE OF workspace_id, kind, rel_path, missing_since, size_bytes ON drive_items
WHEN (OLD.kind = 'file' OR NEW.kind = 'file')
 AND (OLD.workspace_id, OLD.kind, OLD.rel_path, OLD.missing_since, OLD.size_bytes)
     IS NOT (NEW.workspace_id, NEW.kind, NEW.rel_path, NEW.missing_since, NEW.size_bytes)
BEGIN
    INSERT INTO indexed_storage_usage (workspace_id, folder, bytes)
    SELECT OLD.workspace_id, substr(OLD.rel_path, 1, instr(OLD.rel_path, '/') - 1), -OLD.size_bytes
    WHERE OLD.kind = 'file' AND OLD.missing_since = 0 AND OLD.size_bytes > 0
    UNION ALL
    SELECT NEW.workspace_id, substr(NEW.rel_path, 1, instr(NEW.rel_path, '/') - 1), NEW.size_bytes
    WHERE NEW.kind = 'file' AND NEW.missing_since = 0 AND NEW.size_bytes > 0
    ON CONFLICT (workspace_id, folder) DO UPDATE SET bytes = bytes + excluded.bytes;

    DELETE FROM indexed_storage_usage
    WHERE workspace_id = OLD.workspace_id AND folder = substr(OLD.rel_path, 1, instr(OLD.rel_path, '/') - 1)
      AND bytes = 0;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER storage_usage_delete AFTER DELETE ON drive_items
WHEN OLD.kind = 'file' AND OLD.missing_since = 0 AND OLD.size_bytes > 0
BEGIN
    UPDATE indexed_storage_usage SET bytes = bytes - OLD.size_bytes
    WHERE workspace_id = OLD.workspace_id AND folder = substr(OLD.rel_path, 1, instr(OLD.rel_path, '/') - 1);
    DELETE FROM indexed_storage_usage
    WHERE workspace_id = OLD.workspace_id AND folder = substr(OLD.rel_path, 1, instr(OLD.rel_path, '/') - 1)
      AND bytes = 0;
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER storage_usage_delete;
DROP TRIGGER storage_usage_update;
DROP TRIGGER storage_usage_insert;
DROP TABLE indexed_storage_usage;
ALTER TABLE workspaces DROP COLUMN storage_threshold_bytes;
