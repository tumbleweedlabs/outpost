-- name: UpdateTaskColumn :one
UPDATE task_columns
SET name = ?,
    position = ?,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ? AND id = ?
RETURNING *;

-- name: RebalanceTaskColumnPosition :one
UPDATE task_columns
SET position = ?,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ? AND id = ?
RETURNING id, version;

-- name: DeleteTaskColumn :exec
DELETE FROM task_columns
WHERE workspace_id = ? AND id = ?;

-- name: CountBoardTasksInColumn :one
SELECT COUNT(*) AS task_count
FROM tasks t
JOIN task_columns c ON c.id = t.column_id AND c.workspace_id = t.workspace_id
WHERE t.workspace_id = ?
  AND t.column_id = ?
  AND t.parent_id IS NULL
  AND t.archived_at IS NULL
  AND t.deleted_at IS NULL
  AND (t.start_date IS NULL OR t.start_date <= sqlc.arg(today))
  AND (c.role = 'done' OR t.return_date IS NULL OR t.return_date <= sqlc.arg(today));

-- name: TransferTaskToColumn :one
UPDATE tasks
SET column_id = ?,
    previous_column_id = ?,
    position = ?,
    completed_at = ?,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ? AND id = ?
RETURNING id, parent_id, version;

-- name: TransferRemainingTasksInColumn :many
UPDATE tasks
SET column_id = ?,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ?
  AND column_id = ?
RETURNING id, parent_id, version;

-- name: TransferOpenTrashedTopLevelTasksInColumn :many
UPDATE tasks
SET column_id = ?,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ?
  AND column_id = ?
  AND parent_id IS NULL
  AND deleted_at IS NOT NULL
  AND completed_at IS NULL
RETURNING id, parent_id, version;

-- name: ClearPreviousColumnID :many
UPDATE tasks
SET previous_column_id = NULL,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ?
  AND previous_column_id = ?
RETURNING id, parent_id, version;

-- name: ListAllTasksByParent :many
SELECT *
FROM tasks
WHERE workspace_id = ?
  AND parent_id = ?
ORDER BY position ASC, id ASC;

-- name: CascadeCompleteSubtasksByParent :many
UPDATE tasks
SET completed_at = ?,
    column_id = ?,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ?
  AND parent_id = ?
  AND completed_at IS NULL
  AND archived_at IS NULL
  AND deleted_at IS NULL
RETURNING id, parent_id, version;

-- name: RestoreSubtaskOpen :one
UPDATE tasks
SET completed_at = NULL,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ?
  AND id = ?
  AND parent_id = ?
  AND completed_at IS NOT NULL
  AND archived_at IS NULL
  AND deleted_at IS NULL
RETURNING id, parent_id, version;

-- name: ReparentTask :one
UPDATE tasks
SET parent_id = ?,
    column_id = ?,
    previous_column_id = ?,
    position = ?,
    completed_at = ?,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ? AND id = ?
RETURNING *;
