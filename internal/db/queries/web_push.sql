-- name: GetPushSubscriptionByEndpoint :one
SELECT id, user_id, workspace_id, session_id, endpoint, keys_cipher, device_label, created_at, last_used_at
FROM push_subscriptions
WHERE workspace_id = ? AND endpoint = ?;

-- name: GetPushSubscription :one
SELECT id, user_id, workspace_id, session_id, endpoint, keys_cipher, device_label, created_at, last_used_at
FROM push_subscriptions
WHERE workspace_id = ? AND id = ?;

-- name: GetActivePushSubscription :one
SELECT ps.id, ps.user_id, ps.workspace_id, ps.session_id, ps.endpoint, ps.keys_cipher, ps.device_label, ps.created_at, ps.last_used_at
FROM push_subscriptions ps
JOIN users u ON u.id = ps.user_id
WHERE ps.workspace_id = ? AND ps.id = ? AND u.status = 'active';

-- name: InsertPushSubscription :one
INSERT INTO push_subscriptions (
    id, user_id, workspace_id, session_id, endpoint, keys_cipher, device_label, created_at, last_used_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
RETURNING id, user_id, workspace_id, session_id, endpoint, keys_cipher, device_label, created_at, last_used_at;

-- name: UpdatePushSubscription :one
UPDATE push_subscriptions
SET session_id = ?,
    keys_cipher = ?,
    device_label = ?
WHERE workspace_id = ? AND id = ?
RETURNING id, user_id, workspace_id, session_id, endpoint, keys_cipher, device_label, created_at, last_used_at;

-- name: ListPushSubscriptionsByWorkspace :many
SELECT id, user_id, workspace_id, session_id, endpoint, keys_cipher, device_label, created_at, last_used_at
FROM push_subscriptions
WHERE workspace_id = ?
ORDER BY created_at DESC, id DESC;

-- name: ListActivePushSubscriptionsByWorkspace :many
SELECT ps.id, ps.user_id, ps.workspace_id, ps.session_id, ps.endpoint, ps.keys_cipher, ps.device_label, ps.created_at, ps.last_used_at
FROM push_subscriptions ps
JOIN users u ON u.id = ps.user_id
WHERE ps.workspace_id = ? AND u.status = 'active'
ORDER BY ps.created_at DESC, ps.id DESC;

-- name: TouchPushSubscriptionLastUsed :exec
UPDATE push_subscriptions
SET last_used_at = ?
WHERE workspace_id = ? AND id = ?;

-- name: DeletePushSubscription :execrows
DELETE FROM push_subscriptions
WHERE workspace_id = ? AND user_id = ? AND id = ?;

-- name: DeletePushSubscriptionByID :execrows
DELETE FROM push_subscriptions
WHERE workspace_id = ? AND id = ?;

-- name: DeletePushSubscriptionsBySession :execrows
DELETE FROM push_subscriptions
WHERE user_id = ? AND session_id = ?;

-- name: DeleteOtherPushSubscriptionsForUser :execrows
DELETE FROM push_subscriptions
WHERE user_id = ? AND session_id <> '' AND session_id <> ?;

-- name: DeletePushSubscriptionsForUser :execrows
DELETE FROM push_subscriptions
WHERE user_id = ?;
