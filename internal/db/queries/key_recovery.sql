-- name: ListUsersMissingDEK :many
SELECT u.id
FROM users u
LEFT JOIN encryption_keys k ON k.owner_id = u.id
WHERE k.owner_id IS NULL
ORDER BY u.id;

-- name: ResetTOTPForLostDEK :execrows
UPDATE users
SET totp_enabled = 0,
    totp_secret_encrypted = NULL,
    totp_pending_secret_encrypted = NULL,
    totp_last_used_step = NULL,
    auth_generation = auth_generation + 1,
    updated_at = ?
WHERE id = ?
  AND (totp_enabled = 1 OR totp_secret_encrypted IS NOT NULL OR totp_pending_secret_encrypted IS NOT NULL);

-- name: InvalidateIdempotencyResponsesForUser :exec
UPDATE idempotency_keys
SET response_body = x''
WHERE workspace_id IN (SELECT id FROM workspaces WHERE user_id = ?);

-- name: ClearStoredOIDCClientSecret :execrows
DELETE FROM instance_settings
WHERE key = 'auth.oidc.client_secret' AND value <> '';

-- name: DeleteOIDCLogoutHints :exec
DELETE FROM oidc_sessions;

-- name: ClearAllOAuthRetryEnvelopes :exec
UPDATE oauth_tokens
SET retry_envelope = NULL
WHERE retry_envelope IS NOT NULL;

-- name: ListAppPasswordKeyIDs :many
SELECT DISTINCT key_id FROM app_passwords;

-- name: DeleteAppPasswordsForMasterKey :execrows
DELETE FROM app_passwords WHERE key_id = ?;
