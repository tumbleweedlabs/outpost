-- name: GetFollowContactByID :one
SELECT id,
       workspace_id,
       first_name,
       last_name,
       organization,
       card
FROM contacts
WHERE workspace_id = ? AND id = ?;

-- name: ListFollowContactsByIDs :many
SELECT id,
       first_name,
       last_name,
       organization,
       card
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id IN (sqlc.slice(contact_ids));

-- name: ListActiveTasksFollowingContact :many
SELECT *
FROM tasks
WHERE workspace_id = sqlc.arg(workspace_id)
  AND follow_contact_id = sqlc.arg(contact_id)
  AND follow_kind = 'birthday'
  AND archived_at IS NULL
  AND deleted_at IS NULL
ORDER BY id ASC;

-- name: CountActiveTasksFollowingContact :one
SELECT COUNT(*)
FROM tasks
WHERE workspace_id = sqlc.arg(workspace_id)
  AND follow_contact_id = sqlc.arg(contact_id)
  AND follow_kind = 'birthday'
  AND archived_at IS NULL
  AND deleted_at IS NULL;

-- name: SyncBirthdayFollowingTaskSchedule :one
UPDATE tasks
SET due_date = ?,
    due_time = ?,
    scheduled_due_date = ?,
    scheduled_due_time = ?,
    start_date = ?,
    return_date = ?,
    reminder_kind = ?,
    reminder_offset_minutes = ?,
    reminder_time = ?,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ? AND id = ?
RETURNING *;

-- name: DetachBirthdayFollowingTask :one
UPDATE tasks
SET follow_kind = '',
    follow_contact_id = NULL,
    follow_show_days_before = NULL,
    follow_event_deleted = ?,
    follow_timezone = '',
    return_date = NULL,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ? AND id = ?
RETURNING *;

-- name: ListAllTasksFollowingContacts :many
SELECT *
FROM tasks
WHERE workspace_id = sqlc.arg(workspace_id)
  AND follow_kind = 'birthday'
  AND follow_contact_id IN (sqlc.slice(contact_ids))
ORDER BY id ASC;

-- name: RebindBirthdayFollowingTaskContact :one
UPDATE tasks
SET follow_contact_id = ?,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ? AND id = ?
RETURNING *;
