-- name: GetPreferences :one
SELECT document, revision, updated_at, browser_cache_enabled FROM user_preferences WHERE workspace_id = ?;

-- name: SavePreferences :exec
INSERT INTO user_preferences (workspace_id, document, revision, updated_at)
VALUES (?, ?, ?, ?)
ON CONFLICT (workspace_id) DO UPDATE SET
    document = excluded.document, revision = excluded.revision, updated_at = excluded.updated_at;

-- name: SavePreferencesWithBrowserCache :exec
INSERT INTO user_preferences (workspace_id, document, revision, updated_at, browser_cache_enabled)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT (workspace_id) DO UPDATE SET
    document = excluded.document,
    revision = excluded.revision,
    updated_at = excluded.updated_at,
    browser_cache_enabled = excluded.browser_cache_enabled;

-- name: InsertAppPassword :one
INSERT INTO app_passwords (id, user_id, prefix, secret_mac, key_id, label, access, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *;

-- name: ListAppPasswords :many
SELECT id, label, access, created_at, last_used_at FROM app_passwords
WHERE user_id = ? AND (created_at, id) < (sqlc.arg(before_time), sqlc.arg(before_id))
ORDER BY created_at DESC, id DESC LIMIT sqlc.arg(page_size);

-- name: RenameAppPassword :one
UPDATE app_passwords SET label = ? WHERE id = ? AND user_id = ? RETURNING *;

-- name: DeleteAppPassword :execrows
DELETE FROM app_passwords WHERE id = ? AND user_id = ?;

-- name: DeleteUserAppPasswords :exec
DELETE FROM app_passwords WHERE user_id = ?;

-- name: GetDAVCredential :one
SELECT a.id, a.user_id, w.id AS workspace_id, a.access, a.secret_mac, a.key_id
FROM app_passwords a JOIN users u ON u.id = a.user_id JOIN workspaces w ON w.user_id = u.id
JOIN dav_principals d ON d.user_id = u.id
WHERE a.prefix = ? AND (u.email = sqlc.arg(identifier) OR u.username = sqlc.arg(identifier) OR d.handle = sqlc.arg(identifier))
AND u.status = 'active';

-- name: TouchAppPassword :exec
UPDATE app_passwords SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < sqlc.arg(last_used_at));

-- name: DeleteExpiredIdempotencyKey :exec
DELETE FROM idempotency_keys WHERE workspace_id = ? AND method = ? AND path = ? AND key = ? AND expires_at <= ?;

-- name: DeleteWorkspaceIdempotencyKeys :exec
DELETE FROM idempotency_keys WHERE workspace_id = ?;

-- name: InsertInvite :one
INSERT INTO invites (id, email, token_hash, created_at, expires_at, storage_backend)
VALUES (?, ?, ?, ?, ?, ?) RETURNING *;

-- name: GetInviteByID :one
SELECT * FROM invites WHERE id = ?;

-- name: HasPendingInviteForEmail :one
SELECT count(*) FROM invites
WHERE email = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?;

-- name: ListInvites :many
SELECT
    i.id, i.email, i.token_hash, i.created_at, i.expires_at, i.used_at, i.revoked_at, i.storage_backend,
    COALESCE(a.backend, '') AS assignment_backend,
    COALESCE(a.local_root, '') AS assignment_local_root,
    COALESCE(a.s3_endpoint, '') AS assignment_s3_endpoint,
    COALESCE(a.s3_region, '') AS assignment_s3_region,
    COALESCE(a.s3_bucket, '') AS assignment_s3_bucket,
    COALESCE(a.s3_prefix, '') AS assignment_s3_prefix,
    COALESCE(a.s3_path_style, 0) AS assignment_s3_path_style,
    COALESCE(a.s3_permissions, 0) AS assignment_s3_permissions,
    CAST(CASE WHEN a.s3_access_key_id_enc IS NOT NULL AND length(a.s3_access_key_id_enc) > 0 THEN 1 ELSE 0 END AS INTEGER) AS assignment_s3_ak_set,
    CAST(CASE WHEN a.s3_secret_access_key_enc IS NOT NULL AND length(a.s3_secret_access_key_enc) > 0 THEN 1 ELSE 0 END AS INTEGER) AS assignment_s3_sk_set
FROM invites AS i
LEFT JOIN invite_storage_assignments AS a ON a.invite_id = i.id
WHERE (i.created_at, i.id) < (sqlc.arg(before_time), sqlc.arg(before_id))
ORDER BY i.created_at DESC, i.id DESC LIMIT sqlc.arg(page_size);

-- name: RevokeInvite :execrows
UPDATE invites SET revoked_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL;

-- name: ConsumeInvite :one
UPDATE invites SET used_at = ? WHERE token_hash = ? AND expires_at > sqlc.arg(now)
AND used_at IS NULL AND revoked_at IS NULL RETURNING *;

-- name: UpsertInviteStorageAssignment :exec
INSERT INTO invite_storage_assignments (
    invite_id, backend, local_root, s3_endpoint, s3_region, s3_bucket, s3_prefix,
    s3_path_style, s3_permissions, s3_access_key_id_enc, s3_secret_access_key_enc, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (invite_id) DO UPDATE SET
    backend = excluded.backend,
    local_root = excluded.local_root,
    s3_endpoint = excluded.s3_endpoint,
    s3_region = excluded.s3_region,
    s3_bucket = excluded.s3_bucket,
    s3_prefix = excluded.s3_prefix,
    s3_path_style = excluded.s3_path_style,
    s3_permissions = excluded.s3_permissions,
    s3_access_key_id_enc = excluded.s3_access_key_id_enc,
    s3_secret_access_key_enc = excluded.s3_secret_access_key_enc,
    updated_at = excluded.updated_at;

-- name: GetInviteStorageAssignment :one
SELECT * FROM invite_storage_assignments WHERE invite_id = ?;

-- name: DeleteInviteStorageAssignment :exec
DELETE FROM invite_storage_assignments WHERE invite_id = ?;

-- name: DeleteUserInviteStorageAssignments :exec
DELETE FROM invite_storage_assignments
WHERE invite_id IN (SELECT id FROM invites WHERE email = ?);

-- name: DeleteExpiredInviteStorageAssignments :execrows
DELETE FROM invite_storage_assignments
WHERE invite_id IN (
    SELECT id FROM invites
    WHERE used_at IS NOT NULL
       OR revoked_at IS NOT NULL
       OR expires_at <= sqlc.arg(expired_before)
);

-- name: ListAdminUsers :many
SELECT u.id, u.email, u.username, u.display_name, u.is_admin, u.status, u.totp_enabled,
    u.created_at, u.updated_at, w.id AS workspace_id
FROM users u JOIN workspaces w ON w.user_id = u.id
WHERE (u.created_at, u.id) < (sqlc.arg(before_time), sqlc.arg(before_id))
AND (instr(lower(u.email), sqlc.arg(search)) > 0 OR instr(lower(u.username), sqlc.arg(search)) > 0
    OR instr(lower(u.display_name), sqlc.arg(search)) > 0)
ORDER BY u.created_at DESC, u.id DESC LIMIT sqlc.arg(page_size);

-- name: CountActiveAdmins :one
SELECT count(*) FROM users WHERE is_admin = 1 AND status = 'active';

-- name: UpdateAdminUser :exec
UPDATE users SET is_admin = sqlc.arg(is_admin), status = sqlc.arg(status), updated_at = sqlc.arg(updated_at),
    auth_generation = auth_generation + CASE WHEN status = 'active' AND sqlc.arg(status) = 'suspended' THEN 1 ELSE 0 END
WHERE id = sqlc.arg(id);

-- name: DeleteAccount :exec
DELETE FROM users WHERE id = ?;

-- name: DeleteWorkspaceChanges :exec
DELETE FROM workspace_changes WHERE workspace_id = ?;

-- name: DeleteWorkspaceSyncState :exec
DELETE FROM workspace_sync_state WHERE workspace_id = ?;

-- name: DeleteWorkspaceJobs :exec
DELETE FROM jobs WHERE workspace_id = ?;

-- name: DeleteUserInvites :exec
DELETE FROM invites WHERE email = ?;

-- name: DeleteUserMFAChallenges :exec
DELETE FROM mfa_challenges WHERE user_id = ?;

-- name: GetUserWithWorkspaceByEmail :one
SELECT u.id, u.email, u.username, u.display_name, u.password_hash,
    u.is_admin, u.status, u.storage_slug, u.totp_enabled,
    u.totp_secret_encrypted, u.totp_pending_secret_encrypted, u.totp_last_used_step,
    u.created_at, u.updated_at, u.auth_generation, w.id AS workspace_id
FROM users u
JOIN workspaces w ON w.user_id = u.id
WHERE u.email = ?;

-- name: InsertResetLink :exec
INSERT INTO user_reset_links (id, user_id, kind, source, token_hash, expires_at)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT(user_id, kind, source) DO UPDATE SET
    id = excluded.id, token_hash = excluded.token_hash, expires_at = excluded.expires_at;

-- name: GetResetLinkByID :one
SELECT * FROM user_reset_links WHERE id = ?;

-- name: ConsumeResetLink :one
DELETE FROM user_reset_links WHERE token_hash = ? AND kind = ? AND expires_at > ?
RETURNING *;

-- name: DeleteUserResetLinks :exec
DELETE FROM user_reset_links WHERE user_id = ?;

-- name: DeleteExpiredResetLinks :execrows
DELETE FROM user_reset_links WHERE expires_at <= ?;

-- name: RevokeUserSessions :exec
UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL;

-- name: GetUsableSession :one
SELECT id, step_up_at, shared_device, last_seen_at, idle_expires_at, absolute_expires_at, closing_deadline_at FROM sessions
WHERE id = ? AND user_id = ? AND workspace_id = ? AND revoked_at IS NULL
  AND idle_expires_at > sqlc.arg(now)
  AND absolute_expires_at > sqlc.arg(now)
  AND (closing_deadline_at IS NULL OR closing_deadline_at > sqlc.arg(now));

-- name: GetUnrevokedSessionForLiveness :one
SELECT id, step_up_at, shared_device, last_seen_at, idle_expires_at, absolute_expires_at, closing_deadline_at FROM sessions
WHERE id = ? AND user_id = ? AND workspace_id = ? AND revoked_at IS NULL
  AND idle_expires_at > sqlc.arg(now)
  AND absolute_expires_at > sqlc.arg(now);

-- name: HasBootstrapRecord :one
SELECT count(*) FROM instance_bootstrap WHERE id = 1;

-- name: GetUsableInviteByTokenHash :one
SELECT * FROM invites WHERE token_hash = ? AND expires_at > ?
AND used_at IS NULL AND revoked_at IS NULL;

-- name: HasUsableInvite :one
SELECT count(*) FROM invites WHERE token_hash = ? AND expires_at > ?
AND used_at IS NULL AND revoked_at IS NULL;

-- name: HasUsableResetLink :one
SELECT count(*) FROM user_reset_links WHERE token_hash = ? AND kind = ? AND expires_at > ?;

-- name: UpdateUserDisplayName :exec
UPDATE users SET display_name = sqlc.arg(display_name), updated_at = sqlc.arg(updated_at)
WHERE id = sqlc.arg(id);
