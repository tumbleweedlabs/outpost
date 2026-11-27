-- name: StorageSlugExists :one
SELECT EXISTS(SELECT 1 FROM users WHERE storage_slug = ?);

-- name: ListDriveWorkspaces :many
SELECT workspaces.id AS workspace_id, users.storage_slug
FROM workspaces JOIN users ON users.id = workspaces.user_id
WHERE workspaces.id > sqlc.arg(after_id)
ORDER BY workspaces.id LIMIT 100;

-- name: GetDriveStorageSlug :one
SELECT users.storage_slug FROM workspaces JOIN users ON users.id = workspaces.user_id
WHERE workspaces.id = ?;

-- name: IsDriveProvisioned :one
SELECT EXISTS(SELECT 1 FROM drive_workspaces WHERE workspace_id = ?);

-- name: RegisterNoteFolder :exec
INSERT INTO note_folders (workspace_id, item_id) VALUES (?, ?) ON CONFLICT DO NOTHING;

-- name: GetDriveItemByPath :one
SELECT * FROM drive_items WHERE workspace_id = ? AND rel_path = ?;

-- name: GetVisibleDriveItem :one
SELECT * FROM drive_items WHERE workspace_id = ? AND id = ? AND classification = 'visible';

-- name: ListDriveChildren :many
SELECT sqlc.embed(drive_items),
    EXISTS (SELECT 1 FROM drive_stars WHERE workspace_id = drive_items.workspace_id AND item_id = drive_items.id) AS starred
FROM drive_items
WHERE drive_items.workspace_id = ? AND parent_id = ? AND classification = 'visible'
AND (sqlc.arg(folders_only) = 0 OR sort_key < '1')
AND (sort_key, id) > (sqlc.arg(after_sort_key), sqlc.arg(after_item_id))
ORDER BY sort_key, id LIMIT sqlc.arg(page_size);

-- name: UpsertDriveItem :exec
INSERT INTO drive_items (id, workspace_id, rel_path, parent_id, name, kind,
    size_bytes, modified_ns, classification, scan_generation, self_write)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (workspace_id, rel_path) DO UPDATE SET
    parent_id = excluded.parent_id, kind = excluded.kind, size_bytes = excluded.size_bytes,
    modified_ns = excluded.modified_ns, classification = excluded.classification,
    scan_generation = excluded.scan_generation, self_write = excluded.self_write;

-- name: DeleteUnseenDriveItems :many
DELETE FROM drive_items WHERE id IN (
    SELECT unseen.id FROM drive_items AS unseen WHERE unseen.workspace_id = sqlc.arg(workspace)
    AND unseen.scan_generation < sqlc.arg(scan_generation) LIMIT 128
)
RETURNING id, parent_id;

-- name: DeleteDriveItem :exec
DELETE FROM drive_items WHERE workspace_id = ? AND id = ?;

-- name: AdvanceDriveScan :one
UPDATE drive_workspaces SET scan_generation = scan_generation + 1 WHERE workspace_id = ?
RETURNING scan_generation;

-- name: RetainDriveSubtree :execrows
UPDATE drive_items SET scan_generation = sqlc.arg(scan_generation)
WHERE id IN (
    SELECT skipped.id FROM drive_items AS skipped
    WHERE skipped.workspace_id = sqlc.arg(workspace)
    AND skipped.rel_path >= sqlc.arg(subtree)
    AND skipped.rel_path < sqlc.arg(subtree_end)
    AND (skipped.rel_path = sqlc.arg(subtree) OR skipped.rel_path >= sqlc.arg(child_start))
    AND skipped.scan_generation < sqlc.arg(scan_generation)
    LIMIT 128
);

-- name: ListDriveSubtree :many
SELECT * FROM drive_items
WHERE workspace_id = sqlc.arg(workspace)
AND (rel_path = sqlc.arg(root_path) OR (rel_path >= sqlc.arg(child_start) AND rel_path < sqlc.arg(child_end)))
ORDER BY rel_path;

-- name: RelocateDriveItem :exec
UPDATE drive_items
SET rel_path = ?, parent_id = ?, name = ?, size_bytes = ?, modified_ns = ?, classification = ?, self_write = ?
WHERE workspace_id = ? AND id = ?;
