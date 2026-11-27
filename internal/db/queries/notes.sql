-- name: ListRegisteredNoteFolders :many
SELECT drive_items.*
FROM note_folders
JOIN drive_items
  ON drive_items.workspace_id = note_folders.workspace_id
 AND drive_items.id = note_folders.item_id
WHERE note_folders.workspace_id = ?
  AND drive_items.kind = 'folder'
  AND drive_items.classification = 'visible'
  AND drive_items.missing_since = 0
  AND (drive_items.rel_path < '.trash/' OR drive_items.rel_path >= '.trash0')
ORDER BY drive_items.rel_path, drive_items.id;

-- name: ListNotesInRegisteredFolders :many
SELECT i.*
FROM drive_items AS i
WHERE i.workspace_id = sqlc.arg(workspace_id)
  AND i.kind = 'file'
  AND i.classification = 'visible'
  AND i.missing_since = 0
  AND (i.rel_path < '.trash/' OR i.rel_path >= '.trash0')
  AND lower(i.name) LIKE '%.md'
  AND EXISTS (
      SELECT 1
      FROM note_folders AS nf
      JOIN drive_items AS folder
        ON folder.workspace_id = nf.workspace_id
       AND folder.id = nf.item_id
      WHERE nf.workspace_id = i.workspace_id
        AND folder.kind = 'folder'
        AND folder.classification = 'visible'
        AND folder.missing_since = 0
        AND (folder.rel_path < '.trash/' OR folder.rel_path >= '.trash0')
        AND i.rel_path >= folder.rel_path || '/'
        AND i.rel_path < folder.rel_path || '0'
  )
  AND (
      CAST(sqlc.arg(filter_prefix_start) AS TEXT) = ''
      OR (i.rel_path >= CAST(sqlc.arg(filter_prefix_start) AS TEXT) AND i.rel_path < CAST(sqlc.arg(filter_prefix_end) AS TEXT))
  )
  AND (
      CAST(sqlc.arg(has_cursor) AS INTEGER) = 0
      OR i.modified_ns < CAST(sqlc.arg(after_modified_ns) AS INTEGER)
      OR (
          i.modified_ns = CAST(sqlc.arg(after_modified_ns) AS INTEGER)
          AND (lower(i.name), i.id) > (CAST(sqlc.arg(after_name) AS TEXT), CAST(sqlc.arg(after_id) AS TEXT))
      )
  )
ORDER BY i.modified_ns DESC, lower(i.name) ASC, i.id ASC
LIMIT sqlc.arg(page_size);
