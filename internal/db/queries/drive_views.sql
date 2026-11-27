-- name: ListVisibleDriveViewChildren :many
SELECT sqlc.embed(drive_items),
    EXISTS (SELECT 1 FROM drive_stars WHERE workspace_id = drive_items.workspace_id AND item_id = drive_items.id) AS starred
FROM drive_items
WHERE drive_items.workspace_id = ? AND parent_id = ? AND classification = 'visible' AND missing_since = 0
AND (sqlc.arg(folders_only) = 0 OR sort_key < '1')
AND (sort_key, id) > (sqlc.arg(after_sort_key), sqlc.arg(after_item_id))
ORDER BY sort_key, id LIMIT sqlc.arg(page_size);

-- name: GetBrowsableDriveItem :one
SELECT * FROM drive_items WHERE workspace_id = ? AND id = ? AND missing_since = 0
AND (rel_path < '.trash/' OR rel_path >= '.trash0')
AND (classification = 'visible' OR (CAST(sqlc.arg(show_hidden) AS INTEGER) = 1 AND classification IN ('hidden', 'external_tool')));

-- name: IsDriveItemStarred :one
SELECT EXISTS (SELECT 1 FROM drive_stars WHERE workspace_id = ? AND item_id = ?);

-- name: InsertDriveStar :execrows
INSERT INTO drive_stars (workspace_id, item_id) VALUES (?, ?) ON CONFLICT DO NOTHING;

-- name: DeleteDriveStar :execrows
DELETE FROM drive_stars WHERE workspace_id = ? AND item_id = ?;

-- name: GetDriveFolderLayout :one
SELECT layout FROM drive_folder_layouts WHERE workspace_id = ? AND item_id = ?;

-- name: SetDriveFolderLayout :exec
INSERT INTO drive_folder_layouts (workspace_id, item_id, layout) VALUES (?, ?, ?)
ON CONFLICT (workspace_id, item_id) DO UPDATE SET layout = excluded.layout;

-- name: DeleteDriveFolderLayout :exec
DELETE FROM drive_folder_layouts WHERE workspace_id = ? AND item_id = ?;

-- name: ListDriveViewItems :many
WITH candidates AS (
    SELECT id FROM drive_items
    WHERE drive_items.workspace_id = sqlc.arg(workspace) AND drive_items.parent_id = sqlc.arg(parent) AND CAST(sqlc.arg(view_name) AS TEXT) = 'folder'
    UNION ALL
    SELECT id FROM drive_items
    WHERE drive_items.workspace_id = sqlc.arg(workspace) AND drive_items.kind = 'file'
    AND drive_items.classification IN ('visible', 'hidden') AND CAST(sqlc.arg(view_name) AS TEXT) = 'recent'
    UNION ALL
    SELECT item_id FROM drive_stars
    WHERE drive_stars.workspace_id = sqlc.arg(workspace) AND CAST(sqlc.arg(view_name) AS TEXT) = 'starred'
), ranked AS (
    SELECT i.id, CAST(sqlc.arg(descending) AS INTEGER) AS sort_desc,
        CASE i.kind WHEN 'folder' THEN 0 ELSE 1 END AS folder_rank,
        CAST(substr(i.sort_key, 2) AS TEXT) AS sort_name,
        CAST(CASE CAST(sqlc.arg(sort_by) AS TEXT)
            -- A sign digit followed by the lower 63 bits preserves signed integer ordering as text.
            WHEN 'modified' THEN printf('%d%019d', i.modified_ns >= 0, i.modified_ns & 9223372036854775807)
            WHEN 'size' THEN printf('%019d', i.size_bytes)
            -- Trim the non-dot characters from the right to locate the final extension.
            WHEN 'type' THEN CASE
                WHEN i.kind = 'file' AND length(rtrim(i.name, replace(i.name, '.', ''))) > 1
                THEN lower(substr(i.name, length(rtrim(i.name, replace(i.name, '.', ''))) + 1))
                ELSE '' END
            ELSE substr(i.sort_key, 2)
        END AS TEXT) AS sort_value
    FROM drive_items AS i JOIN candidates ON candidates.id = i.id
    WHERE i.missing_since = 0 AND (i.rel_path < '.trash/' OR i.rel_path >= '.trash0')
    AND (i.classification = 'visible' OR
        (CAST(sqlc.arg(show_hidden) AS INTEGER) = 1 AND i.classification IN ('hidden', 'external_tool')))
    AND (CAST(sqlc.arg(folders_only) AS INTEGER) = 0 OR i.kind = 'folder')
)
SELECT sqlc.embed(drive_items), ranked.folder_rank, ranked.sort_value, ranked.sort_name,
    EXISTS (SELECT 1 FROM drive_stars WHERE workspace_id = drive_items.workspace_id AND item_id = drive_items.id) AS starred
FROM ranked JOIN drive_items ON drive_items.id = ranked.id
WHERE ranked.folder_rank > CAST(sqlc.arg(after_rank) AS INTEGER)
OR (ranked.folder_rank = CAST(sqlc.arg(after_rank) AS INTEGER) AND (
    (ranked.sort_desc = 0 AND ranked.sort_value > CAST(sqlc.arg(after_value) AS TEXT))
    OR (ranked.sort_desc = 1 AND ranked.sort_value < CAST(sqlc.arg(after_value) AS TEXT))
    OR (ranked.sort_value = CAST(sqlc.arg(after_value) AS TEXT)
        AND (ranked.sort_name, ranked.id) > (CAST(sqlc.arg(after_name) AS TEXT), CAST(sqlc.arg(after_id) AS TEXT)))
))
ORDER BY ranked.folder_rank,
    CASE WHEN ranked.sort_desc = 0 THEN ranked.sort_value END,
    CASE WHEN ranked.sort_desc = 1 THEN ranked.sort_value END DESC,
    ranked.sort_name, ranked.id
LIMIT sqlc.arg(page_size);
