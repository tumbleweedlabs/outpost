-- name: GetWorkspaceStorage :one
SELECT workspaces.id AS workspace_id, workspaces.user_id, users.storage_slug, workspaces.local_root_override
FROM workspaces JOIN users ON users.id = workspaces.user_id
WHERE workspaces.id = ?;

-- name: ListWorkspaceStorageOverrides :many
SELECT workspaces.id AS workspace_id, users.storage_slug, workspaces.local_root_override
FROM workspaces JOIN users ON users.id = workspaces.user_id
WHERE workspaces.local_root_override <> '';

-- name: SetWorkspaceStorageOverride :exec
UPDATE workspaces SET local_root_override = ? WHERE id = ?;

-- name: GetWorkspaceS3Override :one
SELECT w.workspace_id, ws.user_id, u.storage_slug, w.endpoint, w.region, w.bucket, w.prefix, w.path_style, w.access_key_id_enc, w.secret_access_key_enc, w.updated_at, w.permissions
FROM workspace_s3_overrides AS w
JOIN workspaces AS ws ON ws.id = w.workspace_id
JOIN users AS u ON u.id = ws.user_id
WHERE w.workspace_id = ?;

-- name: ListWorkspaceS3Overrides :many
SELECT w.workspace_id, ws.user_id, u.storage_slug, w.endpoint, w.region, w.bucket, w.prefix, w.path_style, w.access_key_id_enc, w.secret_access_key_enc, w.updated_at, w.permissions
FROM workspace_s3_overrides AS w
JOIN workspaces AS ws ON ws.id = w.workspace_id
JOIN users AS u ON u.id = ws.user_id
ORDER BY w.workspace_id;

-- name: UpsertWorkspaceS3Override :exec
INSERT INTO workspace_s3_overrides (
    workspace_id, endpoint, region, bucket, prefix, path_style, access_key_id_enc, secret_access_key_enc, updated_at, permissions
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (workspace_id) DO UPDATE SET
    endpoint = excluded.endpoint,
    region = excluded.region,
    bucket = excluded.bucket,
    prefix = excluded.prefix,
    path_style = excluded.path_style,
    access_key_id_enc = excluded.access_key_id_enc,
    secret_access_key_enc = excluded.secret_access_key_enc,
    updated_at = excluded.updated_at,
    permissions = excluded.permissions;

-- name: DeleteWorkspaceS3Override :exec
DELETE FROM workspace_s3_overrides WHERE workspace_id = ?;

-- name: GetDriveStorageBinding :one
SELECT local_root_configured_path, local_root_path, local_root_inode
FROM drive_workspaces WHERE workspace_id = ?;

-- name: RememberDriveStorageBinding :exec
INSERT INTO drive_workspaces (workspace_id, local_root_configured_path, local_root_path, local_root_inode)
VALUES (?, ?, ?, ?)
ON CONFLICT (workspace_id) DO UPDATE SET
    local_root_configured_path = excluded.local_root_configured_path,
    local_root_path = excluded.local_root_path,
    local_root_inode = excluded.local_root_inode;

-- name: DeleteReboundDriveItems :many
DELETE FROM drive_items WHERE id IN (
    SELECT old.id FROM drive_items AS old WHERE old.workspace_id = ? LIMIT 128
)
RETURNING id, parent_id;

-- name: ListActiveInviteLocalStorageAssignments :many
SELECT a.invite_id, a.local_root
FROM invite_storage_assignments AS a
JOIN invites AS i ON i.id = a.invite_id
WHERE a.backend = 'local'
  AND a.local_root <> ''
  AND i.used_at IS NULL
  AND i.revoked_at IS NULL
  AND i.expires_at > sqlc.arg(now)
ORDER BY a.invite_id;

-- name: ListActiveInviteS3StorageAssignments :many
SELECT a.invite_id, a.s3_endpoint, a.s3_region, a.s3_bucket, a.s3_prefix, a.s3_path_style, a.s3_permissions
FROM invite_storage_assignments AS a
JOIN invites AS i ON i.id = a.invite_id
WHERE a.backend = 's3'
  AND i.used_at IS NULL
  AND i.revoked_at IS NULL
  AND i.expires_at > sqlc.arg(now)
ORDER BY a.invite_id;
