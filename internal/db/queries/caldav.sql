-- name: GetDAVPrincipal :one
SELECT p.handle
FROM dav_principals p JOIN workspaces w ON w.user_id = p.user_id
WHERE p.user_id = ? AND w.id = sqlc.arg(workspace_id);

-- name: GetActiveDAVAppPasswordAccess :one
SELECT a.access
FROM app_passwords a JOIN users u ON u.id = a.user_id JOIN workspaces w ON w.user_id = u.id
WHERE a.id = ? AND a.user_id = ? AND w.id = sqlc.arg(workspace_id) AND u.status = 'active';

-- name: ListDAVCalendars :many
SELECT * FROM calendars WHERE dav_exposed AND workspace_id = ? ORDER BY slug;

-- name: GetDAVCalendar :one
SELECT * FROM calendars WHERE dav_exposed AND workspace_id = ? AND slug = ?;

-- name: GetDAVCalendarEvent :one
SELECT * FROM calendar_events
WHERE workspace_id = sqlc.arg(workspace_id) AND calendar_id = sqlc.arg(calendar_id)
  AND coalesce(dav_name, id || '.ics') = CAST(sqlc.arg(name) AS TEXT);

-- name: GetDAVEventUIDConflict :one
SELECT id, dav_name FROM calendar_events
WHERE workspace_id = ? AND calendar_id = ? AND uid = ?;

-- name: HasDAVCalendarEventName :one
SELECT EXISTS (
    SELECT 1 FROM calendar_events
    WHERE workspace_id = sqlc.arg(workspace_id) AND calendar_id = sqlc.arg(calendar_id)
      AND coalesce(dav_name, id || '.ics') = CAST(sqlc.arg(name) AS TEXT)
) AS name_exists;

-- name: ListDAVCalendarObjects :many
SELECT id, dav_name, version, CAST(length(CAST(ical AS BLOB)) AS INTEGER) AS byte_length
FROM calendar_events
WHERE workspace_id = ? AND calendar_id = ? ORDER BY coalesce(dav_name, id || '.ics');
