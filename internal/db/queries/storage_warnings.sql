-- name: GetWorkspaceStorageWarningSnapshot :one
SELECT w.id AS workspace_id,
       w.storage_threshold_bytes,
       u.storage_slug,
       CAST(COALESCE((SELECT SUM(isu.bytes) FROM indexed_storage_usage AS isu WHERE isu.workspace_id = w.id), 0) AS INTEGER) AS total_bytes,
       CAST(EXISTS(SELECT 1 FROM storage_warnings AS sw WHERE sw.workspace_id = w.id AND sw.threshold_percent = 85) AS INTEGER) AS warned_85,
       CAST(EXISTS(SELECT 1 FROM storage_warnings AS sw WHERE sw.workspace_id = w.id AND sw.threshold_percent = 100) AS INTEGER) AS warned_100
FROM workspaces AS w
JOIN users AS u ON u.id = w.user_id
WHERE w.id = ?;

-- name: ListAllWorkspaceStorageWarningSnapshots :many
SELECT w.id AS workspace_id,
       w.storage_threshold_bytes,
       u.storage_slug,
       CAST(COALESCE((SELECT SUM(isu.bytes) FROM indexed_storage_usage AS isu WHERE isu.workspace_id = w.id), 0) AS INTEGER) AS total_bytes,
       CAST(EXISTS(SELECT 1 FROM storage_warnings AS sw WHERE sw.workspace_id = w.id AND sw.threshold_percent = 85) AS INTEGER) AS warned_85,
       CAST(EXISTS(SELECT 1 FROM storage_warnings AS sw WHERE sw.workspace_id = w.id AND sw.threshold_percent = 100) AS INTEGER) AS warned_100
FROM workspaces AS w
JOIN users AS u ON u.id = w.user_id
ORDER BY w.id;

-- name: RecordStorageWarning :execrows
INSERT OR IGNORE INTO storage_warnings (workspace_id, threshold_percent, triggered_at)
VALUES (?, ?, ?);

-- name: DeleteStorageWarning :exec
DELETE FROM storage_warnings
WHERE workspace_id = ? AND threshold_percent = ?;

-- name: GetWorkspaceOwnerForWarning :one
SELECT u.id, u.email, u.username, u.display_name, u.status
FROM workspaces AS w
JOIN users AS u ON u.id = w.user_id
WHERE w.id = ?;

-- name: ListActiveAdminEmails :many
SELECT email
FROM users
WHERE is_admin = 1 AND status = 'active'
ORDER BY email;
