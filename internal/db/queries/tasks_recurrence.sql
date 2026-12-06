-- name: InsertTaskCompletionHistory :one
INSERT INTO task_completion_history (
    workspace_id,
    task_id,
    due_date,
    scheduled_due_date,
    due_time,
    scheduled_due_time,
    completed_at
)
VALUES (?, ?, ?, ?, ?, ?, ?)
RETURNING *;

-- name: GetLatestTaskCompletionHistoryByCompletedAt :one
SELECT *
FROM task_completion_history
WHERE workspace_id = ?
  AND task_id = ?
  AND completed_at = ?
ORDER BY id DESC
LIMIT 1;

-- name: DeleteTaskCompletionHistoryByID :exec
DELETE FROM task_completion_history
WHERE workspace_id = ?
  AND id = ?;

-- name: ListTaskCompletionSummariesByTaskIDs :many
SELECT
    task_id,
    CAST(COUNT(*) AS INTEGER) AS completion_count,
    CAST(COALESCE(MAX(completed_at), '') AS TEXT) AS last_completed_at
FROM task_completion_history
WHERE workspace_id = sqlc.arg(workspace_id)
  AND task_id IN (sqlc.slice(task_ids))
GROUP BY task_id;

-- name: ListTaskCompletionHistoryByTask :many
SELECT *
FROM task_completion_history
WHERE workspace_id = ?
  AND task_id = ?
ORDER BY completed_at DESC, id DESC;

-- name: ResetCompletedSubtasksByParent :many
UPDATE tasks
SET column_id = ?,
    completed_at = NULL,
    return_date = NULL,
    previous_column_id = NULL,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ?
  AND parent_id = ?
  AND archived_at IS NULL
  AND deleted_at IS NULL
  AND (completed_at IS NOT NULL OR column_id <> ?)
RETURNING id, parent_id, version;

-- name: ListReturnedRecurringTasks :many
SELECT *
FROM tasks
WHERE workspace_id = sqlc.arg(workspace_id)
  AND parent_id IS NULL
  AND archived_at IS NULL
  AND deleted_at IS NULL
  AND completed_at IS NOT NULL
  AND return_date IS NOT NULL
  AND return_date <= sqlc.arg(today)
ORDER BY position ASC, id ASC;
