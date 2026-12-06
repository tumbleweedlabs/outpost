-- +goose Up
CREATE TABLE task_tag_paths (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    is_explicit INTEGER NOT NULL DEFAULT 0 CHECK (is_explicit IN (0, 1)),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, task_id, path)
) WITHOUT ROWID;

CREATE INDEX task_tag_paths_by_tag
    ON task_tag_paths(workspace_id, path, task_id);

CREATE INDEX task_tag_paths_by_task
    ON task_tag_paths(workspace_id, task_id);

-- +goose Down
DROP INDEX IF EXISTS task_tag_paths_by_task;
DROP INDEX IF EXISTS task_tag_paths_by_tag;
DROP TABLE IF EXISTS task_tag_paths;
