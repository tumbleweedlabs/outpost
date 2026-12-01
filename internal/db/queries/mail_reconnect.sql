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
-- account. It matches the row Reconnect checked against (its credentials and
-- version), so two Reconnects at once cannot both win, and a change to the
-- server settings or certificate made during the check is not saved over.
UPDATE mail_accounts
SET credential_cipher = sqlc.arg(credential_cipher),
    credential_generation = credential_generation + 1,
    state = 'pending',
    last_error = '',
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND credential_cipher = sqlc.arg(previous_cipher)
  AND version = sqlc.arg(previous_version)
RETURNING *;

-- name: ListMailDraftsAwaitingUpload :many
-- Drafts on an account whose latest save has not reached the provider's
-- Drafts folder, such as saves made while the account was paused.
SELECT id
FROM mail_drafts
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND synced_version < version
ORDER BY id ASC;
