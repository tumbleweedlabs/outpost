-- +goose Up
-- Waiting On blockers on Tasks and Subtasks (ADR-0028, Spec #575 Stories 50-53, 76).
-- Intentionally omits cascading foreign keys onto target Task/Contact tables so
-- deleted Contact snapshots (Story 76) and trashed Task blockers (Story 53)
-- survive until restored, purged, or dismissed.
CREATE TABLE task_waiting_on (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('task', 'contact', 'tag', 'text')),
    target_id TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    last_known_label TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (task_id, kind, target_id)
);

CREATE INDEX idx_task_waiting_on_workspace_task
    ON task_waiting_on (workspace_id, task_id, position ASC, created_at ASC, kind ASC, target_id ASC);

CREATE INDEX idx_task_waiting_on_workspace_target
    ON task_waiting_on (workspace_id, kind, target_id);

-- +goose Down
DROP INDEX IF EXISTS idx_task_waiting_on_workspace_target;
DROP INDEX IF EXISTS idx_task_waiting_on_workspace_task;
DROP TABLE IF EXISTS task_waiting_on;
