-- name: GetFollowCalendarEventByID :one
SELECT e.id,
       e.workspace_id,
       e.calendar_id,
       e.uid,
       e.ical,
       e.summary,
       e.starts_at,
       e.ends_at,
       e.recurring,
       e.version,
       c.read_only AS calendar_read_only,
       CAST(CASE WHEN cs.connection_id IS NOT NULL THEN 1 ELSE 0 END AS INTEGER) AS is_subscription
FROM calendar_events e
JOIN calendars c ON c.workspace_id = e.workspace_id AND c.id = e.calendar_id
LEFT JOIN calendar_subscriptions cs ON cs.connection_id = c.sync_connection_id
WHERE e.workspace_id = ? AND e.id = ?;

-- name: FindFollowCalendarEventsByUID :many
SELECT e.id,
       e.workspace_id,
       e.calendar_id,
       e.uid,
       e.ical,
       e.summary,
       e.starts_at,
       e.ends_at,
       e.recurring,
       e.version,
       c.read_only AS calendar_read_only,
       CAST(CASE WHEN cs.connection_id IS NOT NULL THEN 1 ELSE 0 END AS INTEGER) AS is_subscription
FROM calendar_events e
JOIN calendars c ON c.workspace_id = e.workspace_id AND c.id = e.calendar_id
LEFT JOIN calendar_subscriptions cs ON cs.connection_id = c.sync_connection_id
WHERE e.workspace_id = sqlc.arg(workspace_id)
  AND e.uid <> ''
  AND e.uid = sqlc.arg(uid)
ORDER BY
    CASE WHEN c.read_only = 0 AND cs.connection_id IS NULL THEN 0
         WHEN cs.connection_id IS NULL THEN 1
         ELSE 2 END ASC,
    COALESCE((
        SELECT MAX(wc.changed_at)
        FROM workspace_changes wc
        WHERE wc.workspace_id = e.workspace_id
          AND wc.pillar = 'calendar'
          AND wc.resource_type = 'event'
          AND wc.resource_id = e.id
    ), '') DESC,
    COALESCE((
        SELECT MAX(wc.seq)
        FROM workspace_changes wc
        WHERE wc.workspace_id = e.workspace_id
          AND wc.pillar = 'calendar'
          AND wc.resource_type = 'event'
          AND wc.resource_id = e.id
    ), 0) DESC,
    e.version DESC,
    e.id DESC;

-- name: ListActiveTasksFollowingEventForUpsert :many
SELECT *
FROM tasks
WHERE id IN (
    SELECT t1.id
    FROM tasks t1
    WHERE t1.workspace_id = sqlc.arg(workspace_id)
      AND t1.follow_event_id = sqlc.arg(event_id)
      AND t1.follow_kind = 'event'
      AND t1.archived_at IS NULL
      AND t1.deleted_at IS NULL
    UNION
    SELECT t2.id
    FROM tasks t2
    WHERE t2.workspace_id = sqlc.arg(workspace_id)
      AND sqlc.arg(event_uid) <> ''
      AND t2.follow_event_uid = sqlc.arg(event_uid)
      AND t2.archived_at IS NULL
      AND t2.deleted_at IS NULL
      AND (
          t2.follow_kind = 'event'
          OR (
              t2.follow_event_deleted = 1
              AND (t2.recurrence_freq IS NULL OR t2.recurrence_freq = '')
          )
      )
)
ORDER BY id ASC;

-- name: ListActiveTasksFollowingEventForDelete :many
SELECT *
FROM tasks
WHERE id IN (
    SELECT t1.id
    FROM tasks t1
    WHERE t1.workspace_id = sqlc.arg(workspace_id)
      AND t1.follow_event_id = sqlc.arg(event_id)
      AND t1.follow_kind = 'event'
      AND t1.archived_at IS NULL
      AND t1.deleted_at IS NULL
    UNION
    SELECT t2.id
    FROM tasks t2
    WHERE t2.workspace_id = sqlc.arg(workspace_id)
      AND sqlc.arg(event_uid) <> ''
      AND t2.follow_event_uid = sqlc.arg(event_uid)
      AND t2.follow_kind = 'event'
      AND t2.archived_at IS NULL
      AND t2.deleted_at IS NULL
)
ORDER BY id ASC;

-- name: CountActiveTasksFollowingEvent :one
SELECT COUNT(*)
FROM tasks
WHERE id IN (
    SELECT t1.id
    FROM tasks t1
    WHERE t1.workspace_id = sqlc.arg(workspace_id)
      AND t1.follow_event_id = sqlc.arg(event_id)
      AND t1.follow_kind = 'event'
      AND t1.archived_at IS NULL
      AND t1.deleted_at IS NULL
    UNION
    SELECT t2.id
    FROM tasks t2
    WHERE t2.workspace_id = sqlc.arg(workspace_id)
      AND sqlc.arg(event_uid) <> ''
      AND t2.follow_event_uid = sqlc.arg(event_uid)
      AND t2.follow_kind = 'event'
      AND t2.archived_at IS NULL
      AND t2.deleted_at IS NULL
      AND (
          t2.follow_event_id IS NULL
          OR t2.follow_event_id = ''
          OR NOT EXISTS (
              SELECT 1
              FROM calendar_events ce
              WHERE ce.workspace_id = t2.workspace_id
                AND ce.id = t2.follow_event_id
          )
      )
);

-- name: UpdateTaskFollowFields :one
UPDATE tasks
SET follow_kind = ?,
    follow_event_id = ?,
    follow_event_uid = ?,
    follow_contact_id = ?,
    follow_show_days_before = ?,
    follow_event_deleted = ?,
    follow_timezone = ?
WHERE workspace_id = ? AND id = ?
RETURNING *;

-- name: SyncFollowingTaskSchedule :one
UPDATE tasks
SET follow_kind = ?,
    follow_event_id = ?,
    follow_event_uid = ?,
    follow_show_days_before = ?,
    follow_event_deleted = ?,
    due_date = ?,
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

-- name: DetachFollowingTask :one
UPDATE tasks
SET follow_kind = '',
    follow_event_id = NULL,
    follow_event_uid = ?,
    follow_show_days_before = ?,
    follow_event_deleted = ?,
    follow_timezone = ?,
    return_date = ?,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ? AND id = ?
RETURNING *;

-- name: KeepTaskAfterEventDeleted :one
UPDATE tasks
SET follow_kind = '',
    follow_event_id = NULL,
    follow_event_uid = NULL,
    follow_contact_id = NULL,
    follow_show_days_before = NULL,
    follow_event_deleted = 0,
    follow_timezone = '',
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ? AND id = ?
RETURNING *;

-- name: GetLatestTaskCompletionHistoryForTask :one
SELECT *
FROM task_completion_history
WHERE workspace_id = ? AND task_id = ?
ORDER BY completed_at DESC, id DESC
LIMIT 1;

-- name: ListFollowCalendarEventsByIDs :many
SELECT e.id,
       e.calendar_id,
       e.uid,
       e.summary,
       e.recurring
FROM calendar_events e
WHERE e.workspace_id = sqlc.arg(workspace_id)
  AND e.id IN (sqlc.slice(event_ids));

-- name: ListFollowCalendarEventsByUIDs :many
SELECT e.id,
       e.calendar_id,
       e.uid,
       e.summary,
       e.recurring
FROM calendar_events e
JOIN calendars c ON c.workspace_id = e.workspace_id AND c.id = e.calendar_id
LEFT JOIN calendar_subscriptions cs ON cs.connection_id = c.sync_connection_id
WHERE e.workspace_id = sqlc.arg(workspace_id)
  AND e.uid <> ''
  AND e.uid IN (sqlc.slice(uids))
ORDER BY
    CASE WHEN c.read_only = 0 AND cs.connection_id IS NULL THEN 0
         WHEN cs.connection_id IS NULL THEN 1
         ELSE 2 END ASC,
    e.version DESC,
    e.id DESC;
