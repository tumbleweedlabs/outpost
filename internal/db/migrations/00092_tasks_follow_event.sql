-- +goose Up
ALTER TABLE tasks ADD COLUMN follow_timezone TEXT NOT NULL DEFAULT '';

CREATE INDEX idx_tasks_workspace_follow_event_id
    ON tasks (workspace_id, follow_event_id)
    WHERE follow_event_id IS NOT NULL;

-- +goose Down
DROP INDEX IF EXISTS idx_tasks_workspace_follow_event_id;
ALTER TABLE tasks DROP COLUMN follow_timezone;
