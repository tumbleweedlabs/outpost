-- name: InsertOIDCFlow :exec
INSERT INTO oidc_flows (state_hash, browser_hash, config_hash, nonce, verifier, purpose, session_id, next_url, shared_device, expires_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: TakeOIDCFlow :one
DELETE FROM oidc_flows
WHERE state_hash = ? AND browser_hash = ? AND expires_at > sqlc.arg(now)
RETURNING *;

-- name: DeleteExpiredOIDCFlows :execrows
DELETE FROM oidc_flows WHERE expires_at <= ?;

-- name: HasLinkedOIDCAdmin :one
SELECT EXISTS (
    SELECT 1 FROM user_oidc_identities i JOIN users u ON u.id = i.user_id
    WHERE i.issuer = ? AND u.is_admin = 1 AND u.status = 'active'
);

-- name: FindOIDCIdentity :one
SELECT * FROM user_oidc_identities WHERE issuer = ? AND subject = ?;

-- name: FindOIDCIdentityForUser :one
SELECT * FROM user_oidc_identities WHERE user_id = ? AND issuer = ?;

-- name: ListOIDCIdentitiesForUser :many
SELECT issuer, subject FROM user_oidc_identities WHERE user_id = ? ORDER BY issuer;

-- name: InsertOIDCIdentity :exec
INSERT INTO user_oidc_identities (issuer, subject, user_id) VALUES (?, ?, ?);

-- name: DeleteOIDCIdentity :execrows
DELETE FROM user_oidc_identities WHERE user_id = ? AND issuer = ?;

-- name: FindUserIDByEmail :one
SELECT id FROM users WHERE email = ?;

-- name: UpdateOIDCAdmin :exec
UPDATE users SET is_admin = ?, updated_at = ? WHERE id = ?;

-- name: InsertOIDCSession :exec
INSERT INTO oidc_sessions (session_id, config_hash, end_session_endpoint, id_token_envelope)
VALUES (?, ?, ?, ?);

-- name: GetOIDCSession :one
SELECT * FROM oidc_sessions WHERE session_id = ?;
