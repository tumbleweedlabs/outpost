-- name: CreateCalendar :one
INSERT INTO calendars (id, workspace_id, slug, name) VALUES (?, ?, ?, ?)
ON CONFLICT (workspace_id, slug) DO NOTHING RETURNING *;

-- name: GetCalendar :one
SELECT * FROM calendars WHERE workspace_id = ? AND id = ?;

-- name: ListCalendars :many
SELECT * FROM calendars WHERE workspace_id = sqlc.arg(workspace_id) AND id > sqlc.arg(after_id) ORDER BY id LIMIT sqlc.arg(page_size);

-- name: RenameCalendar :one
UPDATE calendars SET name = ?, version = version + 1 WHERE workspace_id = ? AND id = ? RETURNING *;

-- name: CreateCalendarEvent :one
INSERT INTO calendar_events (id, workspace_id, calendar_id, uid, ical, summary, starts_at, unresolved_start_zone, editable_start, recurring)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *;

-- name: GetCalendarEvent :one
SELECT * FROM calendar_events WHERE workspace_id = ? AND id = ?;

-- name: ListCalendarEvents :many
SELECT id, calendar_id, summary, starts_at, unresolved_start_zone, editable_start, recurring, version FROM calendar_events
WHERE workspace_id = sqlc.arg(workspace_id) AND (starts_at, id) > (sqlc.arg(after_start), sqlc.arg(after_id))
ORDER BY starts_at, id LIMIT sqlc.arg(page_size);

-- name: EditCalendarEvent :one
UPDATE calendar_events SET ical = ?, summary = ?, starts_at = ?, unresolved_start_zone = ?, editable_start = ?, version = version + 1
WHERE workspace_id = ? AND id = ? RETURNING *;

-- name: DeleteCalendarEvent :exec
DELETE FROM calendar_events WHERE workspace_id = ? AND id = ?;
