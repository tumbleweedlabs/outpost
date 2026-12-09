-- name: InsertCalendarEventTrash :one
INSERT INTO calendar_event_trash (
    id, workspace_id, calendar_id, uid, dav_name, ical, summary,
    starts_at, unresolved_start_zone, ends_at, unresolved_end_zone,
    editable_start, recurring, email_link_json, invitation_json, deleted_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
RETURNING *;

-- name: GetCalendarEventTrash :one
SELECT t.*,
    c.name AS calendar_name,
    c.color AS calendar_color,
    c.read_only AS calendar_read_only,
    c.sync_connection_id AS calendar_sync_connection_id
FROM calendar_event_trash t
JOIN calendars c ON c.workspace_id = t.workspace_id AND c.id = t.calendar_id
WHERE t.workspace_id = ? AND t.id = ?;

-- name: ListCalendarEventTrash :many
SELECT t.*,
    c.name AS calendar_name,
    c.color AS calendar_color,
    c.read_only AS calendar_read_only
FROM calendar_event_trash t
JOIN calendars c ON c.workspace_id = t.workspace_id AND c.id = t.calendar_id
WHERE t.workspace_id = sqlc.arg(workspace_id)
  AND (
      sqlc.arg(after_deleted_at) = ''
      OR t.deleted_at < sqlc.arg(after_deleted_at)
      OR (t.deleted_at = sqlc.arg(after_deleted_at) AND t.id < sqlc.arg(after_id))
  )
ORDER BY t.deleted_at DESC, t.id DESC
LIMIT sqlc.arg(page_limit);

-- name: DeleteCalendarEventTrash :execrows
DELETE FROM calendar_event_trash WHERE workspace_id = ? AND id = ?;

-- name: ListCalendarEventTrashIDsInWorkspace :many
SELECT id FROM calendar_event_trash WHERE workspace_id = ? ORDER BY id ASC;

-- name: EmptyCalendarEventTrash :execrows
DELETE FROM calendar_event_trash WHERE workspace_id = ?;

-- name: ListExpiredCalendarEventTrash :many
SELECT id, workspace_id FROM calendar_event_trash
WHERE deleted_at <= ?
ORDER BY deleted_at ASC, id ASC;

-- name: DeleteExpiredCalendarEventTrash :execrows
DELETE FROM calendar_event_trash WHERE deleted_at <= ?;

-- name: CalendarEventDAVNameInUse :one
SELECT EXISTS (
    SELECT 1 FROM calendar_events
    WHERE calendar_id = sqlc.arg(calendar_id)
      AND coalesce(dav_name, id || '.ics') = sqlc.arg(name)
);

-- name: GetCalendarEventInvitationRaw :one
SELECT * FROM calendar_event_invitations
WHERE workspace_id = ? AND event_id = ?;

