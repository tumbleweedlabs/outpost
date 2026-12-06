-- name: ListTaskReminderCandidates :many
SELECT t.*
FROM tasks t
WHERE t.workspace_id = sqlc.arg(workspace_id)
  AND t.archived_at IS NULL
  AND t.deleted_at IS NULL
  AND t.due_date IS NOT NULL
  AND t.reminder_kind <> 'none'
  AND t.due_date >= sqlc.arg(earliest_due_date)
  AND t.due_date <= sqlc.arg(latest_due_date)
  AND (
    t.completed_at IS NULL
    OR (t.return_date IS NOT NULL AND t.return_date <= sqlc.arg(today))
    OR (
      t.parent_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM tasks p
        WHERE p.id = t.parent_id
          AND p.workspace_id = t.workspace_id
          AND p.archived_at IS NULL
          AND p.deleted_at IS NULL
          AND p.completed_at IS NOT NULL
          AND p.return_date IS NOT NULL
          AND p.return_date <= sqlc.arg(today)
      )
    )
  )
ORDER BY t.due_date ASC, COALESCE(t.due_time, '') ASC, t.id ASC;

-- name: UpdateTaskReminder :one
UPDATE tasks
SET reminder_kind = ?,
    reminder_offset_minutes = ?,
    reminder_time = ?
WHERE workspace_id = ? AND id = ?
RETURNING *;

-- name: ListTaskReminderPushesInWindow :many
SELECT task_id, due_at
FROM task_reminder_pushes
WHERE workspace_id = sqlc.arg(workspace_id)
  AND due_at >= sqlc.arg(from_due_at)
  AND due_at <= sqlc.arg(through_due_at);

-- name: RecordTaskReminderPush :execrows
INSERT OR IGNORE INTO task_reminder_pushes (
    workspace_id, task_id, due_at, sent_at
)
SELECT sqlc.arg(workspace_id), sqlc.arg(task_id), sqlc.arg(due_at), sqlc.arg(sent_at)
WHERE EXISTS (
    SELECT 1 FROM tasks t
    WHERE t.workspace_id = sqlc.arg(workspace_id)
      AND t.id = sqlc.arg(task_id)
      AND t.version = sqlc.arg(task_version)
      AND t.deleted_at IS NULL
      AND t.archived_at IS NULL
      AND t.due_date IS NOT NULL
      AND t.reminder_kind <> 'none'
);

-- name: DeleteTaskReminderPushesByTask :execrows
DELETE FROM task_reminder_pushes
WHERE workspace_id = ? AND task_id = ?;

-- name: HasExpiredTaskReminderPushes :one
SELECT EXISTS (
    SELECT 1 FROM task_reminder_pushes
    WHERE due_at < ?
) AS has_expired;

-- name: PruneExpiredTaskReminderPushes :execrows
DELETE FROM task_reminder_pushes
WHERE due_at < ?;
