-- +goose Up
ALTER TABLE tasks ADD COLUMN recurrence_anchor_date TEXT;

CREATE TABLE task_completion_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    due_date TEXT NOT NULL,
    scheduled_due_date TEXT,
    due_time TEXT,
    scheduled_due_time TEXT,
    completed_at TEXT NOT NULL
);

CREATE INDEX idx_task_completion_history_workspace_task
    ON task_completion_history (workspace_id, task_id, completed_at DESC, id DESC);

-- +goose Down
DROP INDEX IF EXISTS idx_task_completion_history_workspace_task;
DROP TABLE IF EXISTS task_completion_history;
ALTER TABLE tasks DROP COLUMN recurrence_anchor_date;
