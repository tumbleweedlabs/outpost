-- name: CountTasksUpcoming :one
SELECT CAST(COUNT(*) AS INTEGER) AS upcoming_count
FROM tasks
WHERE workspace_id = sqlc.arg(workspace_id)
  AND archived_at IS NULL
  AND deleted_at IS NULL
  AND (
    (completed_at IS NULL AND start_date IS NOT NULL AND start_date > sqlc.arg(today))
    OR
    (completed_at IS NOT NULL AND return_date IS NOT NULL AND return_date > sqlc.arg(today))
  );

-- name: ListWorkspaceTasksByDueRange :many
SELECT *
FROM tasks
WHERE workspace_id = sqlc.arg(workspace_id)
  AND archived_at IS NULL
  AND deleted_at IS NULL
  AND due_date IS NOT NULL
  AND (CAST(sqlc.arg(due_from) AS TEXT) = '' OR due_date >= CAST(sqlc.arg(due_from) AS TEXT))
  AND (CAST(sqlc.arg(due_to) AS TEXT) = '' OR due_date <= CAST(sqlc.arg(due_to) AS TEXT))
ORDER BY due_date ASC, COALESCE(due_time, '') ASC, position ASC, id ASC;

-- name: SnoozeTask :one
UPDATE tasks
SET due_date = ?,
    due_time = ?,
    scheduled_due_date = ?,
    scheduled_due_time = ?,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ? AND id = ?
RETURNING *;

-- name: ShowTaskNow :one
UPDATE tasks
SET column_id = ?,
    previous_column_id = ?,
    position = ?,
    start_date = NULL,
    return_date = NULL,
    completed_at = ?,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ? AND id = ?
RETURNING *;
