-- name: InsertDriveTrashItem :exec
INSERT INTO drive_trash_items (workspace_id, item_id, original_path, kind, size_bytes, expires_at, storage_identity, state)
VALUES (?, ?, ?, ?, ?, ?, ?, 'moving');

-- name: GetDriveTrashItem :one
SELECT * FROM drive_trash_items WHERE workspace_id = ? AND item_id = ?;

-- name: SetDriveTrashState :exec
UPDATE drive_trash_items SET state = ?, restore_path = ? WHERE workspace_id = ? AND item_id = ?;

-- name: DeleteDriveTrashItem :exec
DELETE FROM drive_trash_items WHERE workspace_id = ? AND item_id = ?;

-- name: ListDriveTrash :many
SELECT item_id, original_path, kind, size_bytes, expires_at FROM drive_trash_items
WHERE workspace_id = sqlc.arg(workspace) AND state = 'ready' AND expires_at > sqlc.arg(now)
AND (expires_at, item_id) > (sqlc.arg(after_expiry), CAST(sqlc.arg(after_id) AS TEXT))
AND (CAST(sqlc.arg(under_start) AS TEXT) = '' OR (original_path >= sqlc.arg(under_start) AND original_path < CAST(sqlc.arg(under_end) AS TEXT)))
ORDER BY expires_at, item_id LIMIT sqlc.arg(page_size);

-- name: ListDriveTrashMaintenance :many
SELECT * FROM drive_trash_items
WHERE workspace_id = ? AND (state <> 'ready' OR expires_at <= ?)
ORDER BY item_id;

-- name: ListDriveTrashForEmpty :many
SELECT * FROM drive_trash_items WHERE workspace_id = ? AND state = 'ready' ORDER BY item_id;

-- name: DeleteDriveTrashedSubtree :exec
DELETE FROM drive_items WHERE workspace_id = sqlc.arg(workspace)
AND (rel_path = sqlc.arg(root_path) OR (rel_path >= sqlc.arg(child_start) AND rel_path < sqlc.arg(child_end)));
