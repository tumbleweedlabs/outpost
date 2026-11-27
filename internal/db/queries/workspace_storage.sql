-- name: GetWorkspaceStorage :one
SELECT workspaces.id AS workspace_id, users.storage_slug, workspaces.local_root_override
FROM workspaces JOIN users ON users.id = workspaces.user_id
WHERE workspaces.id = ?;

-- name: ListWorkspaceStorageOverrides :many
SELECT workspaces.id AS workspace_id, users.storage_slug, workspaces.local_root_override
FROM workspaces JOIN users ON users.id = workspaces.user_id
WHERE workspaces.local_root_override <> '';

-- name: SetWorkspaceStorageOverride :exec
UPDATE workspaces SET local_root_override = ? WHERE id = ?;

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
