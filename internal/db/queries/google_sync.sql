-- name: ListGoogleItems :many
SELECT * FROM google_calendar_items WHERE collection_id = ? ORDER BY google_id;

-- name: UpsertGoogleItem :exec
INSERT INTO google_calendar_items (collection_id, google_id, ical_uid, data) VALUES (?, ?, ?, ?)
ON CONFLICT (collection_id, google_id) DO UPDATE SET ical_uid = excluded.ical_uid, data = excluded.data;

-- name: DeleteGoogleItem :exec
DELETE FROM google_calendar_items WHERE collection_id = ? AND google_id = ?;

-- name: DeleteGoogleItems :exec
DELETE FROM google_calendar_items WHERE collection_id = ?;

-- name: ListGoogleContacts :many
SELECT * FROM google_contacts WHERE collection_id = ? ORDER BY resource_name;

-- name: UpsertGoogleContact :exec
INSERT INTO google_contacts (collection_id, resource_name, data) VALUES (?, ?, ?)
ON CONFLICT (collection_id, resource_name) DO UPDATE SET data = excluded.data;

-- name: DeleteGoogleContact :exec
DELETE FROM google_contacts WHERE collection_id = ? AND resource_name = ?;

-- name: DeleteGoogleContacts :exec
DELETE FROM google_contacts WHERE collection_id = ?;

-- name: SetDAVContactsScopeMissing :exec
UPDATE dav_connections SET contacts_scope_missing = ? WHERE connection_id = ?;
