-- name: EnsureTaskFTSEntry :one
INSERT INTO tasks_fts_entries (task_id)
VALUES (?)
ON CONFLICT(task_id) DO UPDATE SET task_id = excluded.task_id
RETURNING fts_rowid;

-- name: GetTaskFTSEntryRowID :one
SELECT fts_rowid
FROM tasks_fts_entries
WHERE task_id = ?;

-- name: DeleteTaskFTSEntry :exec
DELETE FROM tasks_fts_entries
WHERE task_id = ?;

-- name: ListTasksForSearchRebuild :many
SELECT *
FROM tasks
WHERE id > sqlc.arg(after_id)
ORDER BY id ASC
LIMIT sqlc.arg(page_size);

-- name: GetTaskSearchRow :one
SELECT
    t.id,
    t.task_number,
    t.parent_id,
    p.task_number AS parent_task_number,
    p.title AS parent_title,
    t.column_id,
    c.name AS column_name,
    c.role AS column_role,
    t.title,
    t.priority,
    t.due_date,
    t.due_time,
    t.start_date,
    t.recurrence_freq,
    t.return_date,
    t.completed_at,
    t.archived_at,
    t.deleted_at
FROM tasks t
JOIN task_columns c ON c.id = t.column_id AND c.workspace_id = t.workspace_id
LEFT JOIN tasks p ON p.id = t.parent_id AND p.workspace_id = t.workspace_id
WHERE t.workspace_id = ? AND t.id = ?;
