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

-- name: GetGoogleChannel :one
SELECT * FROM google_calendar_channels WHERE id = ?;

-- name: ListGoogleChannels :many
SELECT * FROM google_calendar_channels WHERE workspace_id = ? AND connection_id = ? ORDER BY calendar_href, id;

-- name: InsertGoogleChannel :exec
INSERT INTO google_calendar_channels (id, workspace_id, connection_id, calendar_href, state, token_hash, resource_id,
    address, expires_at, retry_at, detail)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- Google's answer to an opening channel.
-- name: SetGoogleChannelResult :exec
UPDATE google_calendar_channels SET state = ?, resource_id = ?, expires_at = ?, retry_at = ?, detail = ?
WHERE connection_id = ? AND id = ? AND state = 'opening';

-- name: DeleteGoogleChannel :exec
DELETE FROM google_calendar_channels WHERE connection_id = ? AND id = ?;

-- A verified notification marks the account due for an incremental pull.
-- name: BumpGoogleWebhook :exec
UPDATE dav_connections SET webhook_seq = webhook_seq + 1
WHERE connection_id = sqlc.arg(connection_id)
  AND connection_id IN (SELECT id FROM sync_connections WHERE workspace_id = sqlc.arg(workspace_id) AND kind = 'google');

-- name: GetGoogleWebhookSeq :one
SELECT webhook_seq FROM dav_connections WHERE connection_id = ?;

-- name: SetGoogleWebhookSynced :exec
UPDATE dav_connections SET webhook_synced_seq = ? WHERE connection_id = ?;

-- Google accounts a change to the webhook setting resyncs, so their channels
-- open or close without waiting for the next poll.
-- name: ListSyncableGoogleConnections :many
SELECT sc.id, sc.workspace_id
FROM sync_connections sc
JOIN dav_connections d ON d.connection_id = sc.id
JOIN workspaces w ON w.id = sc.workspace_id
JOIN users u ON u.id = w.user_id
WHERE sc.kind = 'google' AND u.status = 'active' AND d.credential_cipher <> ''
    AND sc.state <> 'reauthorization_required'
ORDER BY sc.id;

-- name: ListGoogleContacts :many
SELECT * FROM google_contacts WHERE collection_id = ? ORDER BY resource_name;

-- name: GetGoogleContact :one
SELECT * FROM google_contacts WHERE collection_id = ? AND resource_name = ?;

-- name: UpsertGoogleContact :exec
INSERT INTO google_contacts (collection_id, resource_name, data) VALUES (?, ?, ?)
ON CONFLICT (collection_id, resource_name) DO UPDATE SET data = excluded.data;

-- name: DeleteGoogleContact :exec
DELETE FROM google_contacts WHERE collection_id = ? AND resource_name = ?;

-- name: DeleteGoogleContacts :exec
DELETE FROM google_contacts WHERE collection_id = ?;

-- name: SetDAVContactsScopeMissing :exec
UPDATE dav_connections SET contacts_scope_missing = ? WHERE connection_id = ?;

-- name: ListGoogleContactCollections :many
SELECT dc.*
FROM dav_collections dc
JOIN sync_connections sc ON sc.id = dc.connection_id
JOIN dav_connections d ON d.connection_id = sc.id
JOIN address_books ab ON ab.id = dc.address_book_id AND ab.workspace_id = dc.workspace_id
WHERE sc.kind = 'google'
  AND d.provider = 'google'
  AND dc.pillar = 'contacts'
  AND dc.address_book_id IS NOT NULL
ORDER BY dc.id;
