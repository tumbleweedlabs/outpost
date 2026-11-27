-- name: GetDriveSearchState :one
SELECT schema_version, rebuilt_at FROM drive_search_state WHERE workspace_id = ?;

-- name: UpsertDriveSearchState :exec
INSERT INTO drive_search_state (workspace_id, schema_version, rebuilt_at)
VALUES (?, ?, ?)
ON CONFLICT (workspace_id) DO UPDATE SET
    schema_version = excluded.schema_version,
    rebuilt_at = excluded.rebuilt_at;

-- name: GetDriveFTSEntryRowID :one
SELECT fts_rowid FROM drive_fts_entries WHERE workspace_id = ? AND item_id = ?;

-- name: InsertDriveFTSEntry :one
INSERT INTO drive_fts_entries (workspace_id, item_id) VALUES (?, ?) RETURNING fts_rowid;

-- name: DeleteDriveFTSEntry :exec
DELETE FROM drive_fts_entries WHERE workspace_id = ? AND item_id = ?;

-- name: DeleteWorkspaceDriveFTSEntries :exec
DELETE FROM drive_fts_entries WHERE workspace_id = ?;

-- name: ListDriveItemsForSearchRebuild :many
SELECT * FROM drive_items
WHERE workspace_id = sqlc.arg(workspace_id)
AND (rel_path < '.trash/' OR rel_path >= '.trash0')
AND classification <> 'external_tool'
AND id > sqlc.arg(after_id)
ORDER BY id
LIMIT sqlc.arg(page_size);

-- name: ListDriveTrashForSearchRebuild :many
SELECT * FROM drive_trash_items
WHERE workspace_id = sqlc.arg(workspace_id)
AND state = 'ready'
AND item_id > sqlc.arg(after_id)
ORDER BY item_id
LIMIT sqlc.arg(page_size);

-- name: GetDriveItemForSearch :one
SELECT * FROM drive_items WHERE workspace_id = ? AND id = ?;

-- name: ListDriveTrashedSubtreeIDs :many
SELECT id FROM drive_items
WHERE workspace_id = sqlc.arg(workspace)
AND (rel_path = sqlc.arg(root_path) OR (rel_path >= sqlc.arg(child_start) AND rel_path < sqlc.arg(child_end)));

-- name: ListOrphanedDriveFTSEntries :many
SELECT e.fts_rowid, e.item_id
FROM drive_fts_entries AS e
LEFT JOIN drive_items AS di
    ON di.workspace_id = e.workspace_id
    AND di.id = e.item_id
    AND (di.rel_path < '.trash/' OR di.rel_path >= '.trash0')
    AND di.classification <> 'external_tool'
LEFT JOIN drive_trash_items AS dt
    ON dt.workspace_id = e.workspace_id
    AND dt.item_id = e.item_id
    AND dt.state = 'ready'
WHERE e.workspace_id = sqlc.arg(workspace_id)
AND di.id IS NULL
AND dt.item_id IS NULL;
