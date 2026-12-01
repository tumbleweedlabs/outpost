-- name: PauseMailAccountForSignIn :execrows
-- Pauses an account whose provider refused its sign-in. It only matches the
-- credentials the refused sign-in used, so a Reconnect that saved new ones
-- meanwhile is never paused by an older attempt.
UPDATE mail_accounts
SET state = 'reauthorization_required',
    last_error = sqlc.arg(last_error),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND credential_cipher = sqlc.arg(credential_cipher)
  AND credential_cipher <> ''
  AND state <> 'reauthorization_required';

-- name: SaveReconnectedMailCredentials :one
-- Saves credentials Reconnect checked against the server and resumes the
-- account. It matches the credentials Reconnect started from, so two
-- Reconnects at once cannot both win.
UPDATE mail_accounts
SET credential_cipher = sqlc.arg(credential_cipher),
    state = 'pending',
    last_error = '',
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND credential_cipher = sqlc.arg(previous_cipher)
RETURNING *;
