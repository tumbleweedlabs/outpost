-- name: ListGoogleItems :many
SELECT * FROM google_calendar_items WHERE collection_id = ? ORDER BY google_id;

-- name: UpsertGoogleItem :exec
INSERT INTO google_calendar_items (collection_id, google_id, ical_uid, data) VALUES (?, ?, ?, ?)
ON CONFLICT (collection_id, google_id) DO UPDATE SET ical_uid = excluded.ical_uid, data = excluded.data;

-- name: DeleteGoogleItem :exec
DELETE FROM google_calendar_items WHERE collection_id = ? AND google_id = ?;

-- name: DeleteGoogleItems :exec
DELETE FROM google_calendar_items WHERE collection_id = ?;

-- The stored pieces of one iCalendar object: a series master with its
-- instances, which share the master's iCalUID.
-- name: ListGoogleItemsForUID :many
SELECT * FROM google_calendar_items WHERE collection_id = ? AND ical_uid = ? ORDER BY google_id;

-- name: GetGoogleItem :one
SELECT * FROM google_calendar_items WHERE collection_id = ? AND google_id = ?;
