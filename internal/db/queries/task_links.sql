-- name: InsertTaskLink :exec
INSERT INTO task_links (
    workspace_id,
    task_id,
    target_kind,
    target_id,
    position,
    last_known_title,
    message_id_header,
    mail_account_id,
    last_known_sender,
    last_known_date,
    calendar_event_uid,
    created_at,
    updated_at
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: DeleteTaskLinksByTask :exec
DELETE FROM task_links
WHERE workspace_id = ? AND task_id = ?;

-- name: DeleteTaskLink :exec
DELETE FROM task_links
WHERE workspace_id = ? AND task_id = ? AND target_kind = ? AND target_id = ?;

-- name: GetTaskLink :one
SELECT *
FROM task_links
WHERE workspace_id = ? AND task_id = ? AND target_kind = ? AND target_id = ?;

-- name: ListTaskLinksByTask :many
SELECT *
FROM task_links
WHERE workspace_id = ? AND task_id = ?
ORDER BY position ASC, created_at ASC, target_kind ASC, target_id ASC;

-- name: ListTaskLinksByTaskIDs :many
SELECT *
FROM task_links
WHERE workspace_id = sqlc.arg(workspace_id)
  AND task_id IN (sqlc.slice(task_ids))
ORDER BY task_id ASC, position ASC, created_at ASC, target_kind ASC, target_id ASC;

-- name: UpdateTaskLinkResolved :exec
UPDATE task_links
SET target_id = sqlc.arg(new_target_id),
    last_known_title = sqlc.arg(last_known_title),
    message_id_header = sqlc.arg(message_id_header),
    mail_account_id = sqlc.arg(mail_account_id),
    last_known_sender = sqlc.arg(last_known_sender),
    last_known_date = sqlc.arg(last_known_date),
    calendar_event_uid = sqlc.arg(calendar_event_uid),
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND task_id = sqlc.arg(task_id)
  AND target_kind = sqlc.arg(target_kind)
  AND target_id = sqlc.arg(old_target_id);

-- name: TouchTaskVersion :one
UPDATE tasks
SET version = version + 1,
    updated_at = ?
WHERE workspace_id = ? AND id = ?
RETURNING id, parent_id, version;

-- name: GetTaskLinkMailMessageByID :one
SELECT m.id,
       m.mail_account_id,
       m.folder_id,
       m.thread_id,
       m.message_id_header,
       m.subject,
       m.from_name,
       m.from_address,
       m.sent_at,
       m.received_at,
       f.role AS folder_role
FROM mail_messages m
JOIN mail_folders f ON f.workspace_id = m.workspace_id AND f.id = m.folder_id
WHERE m.workspace_id = ? AND m.id = ?;

-- name: FindTaskLinkMailMessagesByMessageID :many
SELECT m.id,
       m.mail_account_id,
       m.folder_id,
       m.thread_id,
       m.message_id_header,
       m.subject,
       m.from_name,
       m.from_address,
       m.sent_at,
       m.received_at,
       f.role AS folder_role
FROM mail_messages m
JOIN mail_folders f ON f.workspace_id = m.workspace_id AND f.id = m.folder_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.message_id_header <> ''
  AND m.message_id_header = sqlc.arg(message_id_header)
ORDER BY
    CASE WHEN f.role = 'trash' THEN 1 ELSE 0 END ASC,
    CASE WHEN f.role = 'spam' THEN 1 ELSE 0 END ASC,
    m.received_at DESC,
    m.id DESC;

-- name: GetTaskLinkCalendarEventByID :one
SELECT e.id,
       e.calendar_id,
       e.uid,
       e.summary,
       e.starts_at,
       e.recurring,
       e.version,
       c.read_only AS calendar_read_only,
       CAST(CASE WHEN cs.connection_id IS NOT NULL THEN 1 ELSE 0 END AS INTEGER) AS is_subscription
FROM calendar_events e
JOIN calendars c ON c.workspace_id = e.workspace_id AND c.id = e.calendar_id
LEFT JOIN calendar_subscriptions cs ON cs.connection_id = c.sync_connection_id
WHERE e.workspace_id = ? AND e.id = ?;

-- name: FindTaskLinkCalendarEventsByUID :many
SELECT e.id,
       e.calendar_id,
       e.uid,
       e.summary,
       e.starts_at,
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

-- name: GetTaskLinkDriveItemByID :one
SELECT i.id,
       i.parent_id,
       i.name,
       i.rel_path,
       i.kind,
       i.classification,
       i.missing_since,
       COALESCE(m.title, '') AS note_title,
       COALESCE(dt.original_path, '') AS trash_original_path,
       CAST(CASE WHEN dt.item_id IS NOT NULL THEN 1 ELSE 0 END AS INTEGER) AS in_drive_trash,
       CAST(CASE WHEN en.item_id IS NOT NULL THEN 1 ELSE 0 END AS INTEGER) AS is_eligible_note
FROM drive_items i
LEFT JOIN note_metadata m ON m.workspace_id = i.workspace_id AND m.item_id = i.id
LEFT JOIN drive_trash_items dt ON dt.workspace_id = i.workspace_id AND dt.item_id = i.id
LEFT JOIN eligible_notes en ON en.workspace_id = i.workspace_id AND en.item_id = i.id
WHERE i.workspace_id = ? AND i.id = ?;

-- name: GetItemLinkMailDraftByID :one
SELECT id, mail_account_id, subject
FROM mail_drafts
WHERE workspace_id = ? AND id = ?;

-- name: GetTaskLinkContactByID :one
SELECT id, first_name, last_name, organization, card
FROM contacts
WHERE workspace_id = ? AND id = ?;

-- name: ListTasksLinkedToTarget :many
SELECT DISTINCT t.*
FROM tasks t
JOIN task_links tl ON tl.workspace_id = t.workspace_id AND tl.task_id = t.id
WHERE tl.workspace_id = sqlc.arg(workspace_id)
  AND tl.target_kind = sqlc.arg(target_kind)
  AND tl.target_id = sqlc.arg(target_id)
  AND t.archived_at IS NULL
  AND t.deleted_at IS NULL
ORDER BY
    CASE WHEN t.completed_at IS NULL THEN 0 ELSE 1 END ASC,
    t.position ASC,
    t.id ASC;

-- name: ListTasksLinkedToDriveItem :many
SELECT DISTINCT t.*
FROM tasks t
JOIN task_links tl ON tl.workspace_id = t.workspace_id AND tl.task_id = t.id
WHERE tl.workspace_id = sqlc.arg(workspace_id)
  AND tl.target_kind IN ('note', 'file')
  AND tl.target_id = sqlc.arg(target_id)
  AND t.archived_at IS NULL
  AND t.deleted_at IS NULL
ORDER BY
    CASE WHEN t.completed_at IS NULL THEN 0 ELSE 1 END ASC,
    t.position ASC,
    t.id ASC;

-- name: ListTasksLinkedToEmail :many
SELECT t.*
FROM tasks t
WHERE t.workspace_id = sqlc.arg(workspace_id)
  AND t.archived_at IS NULL
  AND t.deleted_at IS NULL
  AND t.id IN (
      SELECT tl.task_id
      FROM task_links tl
      WHERE tl.workspace_id = sqlc.arg(workspace_id)
        AND tl.target_kind = 'email'
        AND tl.target_id = sqlc.arg(target_id)
      UNION
      SELECT tl.task_id
      FROM task_links tl
      WHERE tl.workspace_id = sqlc.arg(workspace_id)
        AND tl.target_kind = 'email'
        AND tl.message_id_header <> ''
        AND tl.message_id_header = sqlc.arg(message_id_header)
  )
ORDER BY
    CASE WHEN t.completed_at IS NULL THEN 0 ELSE 1 END ASC,
    t.position ASC,
    t.id ASC;

-- name: ListTasksLinkedToEvent :many
SELECT t.*
FROM tasks t
WHERE t.workspace_id = sqlc.arg(workspace_id)
  AND t.archived_at IS NULL
  AND t.deleted_at IS NULL
  AND t.id IN (
      SELECT tl.task_id
      FROM task_links tl
      WHERE tl.workspace_id = sqlc.arg(workspace_id)
        AND tl.target_kind = 'event'
        AND tl.target_id = sqlc.arg(target_id)
      UNION
      SELECT tl.task_id
      FROM task_links tl
      WHERE tl.workspace_id = sqlc.arg(workspace_id)
        AND tl.target_kind = 'event'
        AND tl.calendar_event_uid <> ''
        AND tl.calendar_event_uid = sqlc.arg(calendar_event_uid)
  )
ORDER BY
    CASE WHEN t.completed_at IS NULL THEN 0 ELSE 1 END ASC,
    t.position ASC,
    t.id ASC;
