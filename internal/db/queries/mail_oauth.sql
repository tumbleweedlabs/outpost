-- name: CreateMailOAuthGrant :exec
INSERT INTO sync_oauth_grants (id, workspace_id, application_id, purpose, mail_provider, mail_account_id,
    state_hash, verifier_cipher, expires_at)
VALUES (sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(application_id), 'mail', sqlc.arg(mail_provider),
    sqlc.arg(mail_account_id), sqlc.arg(state_hash), sqlc.arg(verifier_cipher), sqlc.arg(expires_at));

-- name: GetMailOAuthGrant :one
SELECT * FROM sync_oauth_grants
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) AND purpose = 'mail';

-- name: CompleteMailOAuthGrant :execrows
-- Saves the token a provider sign-in returned and retires the state, so the
-- same callback cannot be completed twice.
UPDATE sync_oauth_grants SET token_cipher = sqlc.arg(token_cipher), state_hash = 'used:' || id
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) AND purpose = 'mail'
  AND state_hash = sqlc.arg(state_hash);

-- name: DeleteMailOAuthGrant :execrows
DELETE FROM sync_oauth_grants
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) AND purpose = 'mail';

-- name: SetMailAccountOAuthApplication :exec
UPDATE mail_accounts SET oauth_application_id = sqlc.arg(oauth_application_id)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: SaveRefreshedMailCredentials :execrows
-- Saves a refreshed OAuth token. It matches the credentials the refresh
-- started from, so two connections refreshing at once keep one token, and a
-- Reconnect saved meanwhile is never overwritten. The account's version and
-- change feed stay as they are: a token is not something the User edits.
UPDATE mail_accounts SET credential_cipher = sqlc.arg(credential_cipher)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id)
  AND credential_cipher = sqlc.arg(previous_cipher) AND credential_cipher <> '';
