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

-- name: ListDAVCalendarQuerySources :many
SELECT id, dav_name, version, CAST(length(CAST(ical AS BLOB)) AS INTEGER) AS byte_length,
    CAST(CASE WHEN CAST(sqlc.arg(include_data) AS BOOLEAN) THEN ical ELSE '' END AS TEXT) AS ical
FROM calendar_events
WHERE workspace_id = sqlc.arg(workspace_id) AND calendar_id = sqlc.arg(calendar_id)
  AND id > sqlc.arg(after_id)
ORDER BY id LIMIT sqlc.arg(page_size);

-- name: ListDAVCalendarChanges :many
SELECT c.name, c.revision, c.event_id,
    CAST(coalesce(e.version, 0) AS INTEGER) AS version,
    CAST(coalesce(length(CAST(e.ical AS BLOB)), 0) AS INTEGER) AS byte_length,
    CAST(CASE WHEN CAST(sqlc.arg(include_data) AS BOOLEAN) THEN coalesce(e.ical, '') ELSE '' END AS TEXT) AS ical
FROM calendar_dav_changes c
JOIN calendars a ON a.id = c.calendar_id AND a.workspace_id = sqlc.arg(workspace_id)
LEFT JOIN calendar_events e ON e.id = c.event_id AND e.calendar_id = c.calendar_id
WHERE c.calendar_id = sqlc.arg(calendar_id) AND c.revision > sqlc.arg(after_revision)
  AND (NOT CAST(sqlc.arg(initial) AS BOOLEAN) OR c.event_id IS NOT NULL)
ORDER BY c.revision LIMIT sqlc.arg(page_size);

-- name: UpdateDAVCalendarProperties :exec
UPDATE calendars SET name = ?, color = ?, dav_color_alpha = ?, dav_symbolic_color = ?, dav_order = ?, version = version + 1
WHERE workspace_id = ? AND id = ?;
