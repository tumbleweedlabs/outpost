-- +goose Up
CREATE TABLE task_reminder_pushes (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    due_at TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, task_id, due_at)
);

CREATE INDEX idx_task_reminder_pushes_due_at
    ON task_reminder_pushes(due_at);

-- +goose Down
DROP INDEX IF EXISTS idx_task_reminder_pushes_due_at;
DROP TABLE IF EXISTS task_reminder_pushes;
