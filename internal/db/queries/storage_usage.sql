-- name: GetStorageUsage :many
SELECT CAST(COALESCE(u.folder, '') AS TEXT) AS folder,
       CAST(COALESCE(u.bytes, 0) AS INTEGER) AS bytes,
       w.storage_threshold_bytes, users.storage_slug
FROM workspaces AS w JOIN users ON users.id = w.user_id
LEFT JOIN indexed_storage_usage AS u ON u.workspace_id = w.id
WHERE w.id = ?
ORDER BY folder;

-- name: ListStorageUsage :many
SELECT w.id AS workspace_id,
       CAST(COALESCE(u.folder, '') AS TEXT) AS folder,
       CAST(COALESCE(u.bytes, 0) AS INTEGER) AS bytes,
       w.storage_threshold_bytes, users.storage_slug
FROM workspaces AS w JOIN users ON users.id = w.user_id
LEFT JOIN indexed_storage_usage AS u ON u.workspace_id = w.id
ORDER BY w.id, folder;

-- name: SetWorkspaceStorageThreshold :exec
UPDATE workspaces SET storage_threshold_bytes = ? WHERE id = ?;
