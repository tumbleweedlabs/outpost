-- name: ListTaskTagPathsByTask :many
SELECT path, is_explicit, updated_at
FROM task_tag_paths
WHERE workspace_id = ? AND task_id = ?
ORDER BY path ASC;

-- name: ListTaskExplicitTagsByTask :many
SELECT path
FROM task_tag_paths
WHERE workspace_id = ? AND task_id = ? AND is_explicit = 1
ORDER BY path ASC;

-- name: ListTaskExplicitTagsByTaskIDs :many
SELECT task_id, path
FROM task_tag_paths
WHERE workspace_id = sqlc.arg(workspace_id)
  AND is_explicit = 1
  AND task_id IN (SELECT value FROM json_each(sqlc.arg(ids_json)))
ORDER BY task_id ASC, path ASC;

-- name: UpsertTaskTagPath :exec
INSERT INTO task_tag_paths (workspace_id, task_id, path, is_explicit, updated_at)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT(workspace_id, task_id, path) DO UPDATE SET
    is_explicit = excluded.is_explicit,
    updated_at = excluded.updated_at;

-- name: DeleteTaskTagPath :exec
DELETE FROM task_tag_paths
WHERE workspace_id = ? AND task_id = ? AND path = ?;

-- name: DeleteTaskTagPaths :exec
DELETE FROM task_tag_paths
WHERE workspace_id = ? AND task_id = ?;

-- name: ListTaskIDsByTagPaths :many
SELECT DISTINCT tp.task_id
FROM task_tag_paths tp
WHERE tp.workspace_id = sqlc.arg(workspace_id)
  AND tp.path IN (SELECT value FROM json_each(sqlc.arg(paths_json)));

-- name: ListActiveTaskTagCounts :many
SELECT tp.path,
       CAST(COUNT(*) AS INTEGER) AS task_count,
       CAST(MAX(tp.updated_at) AS TEXT) AS last_used_at
FROM task_tag_paths tp
JOIN tasks t ON t.id = tp.task_id AND t.workspace_id = tp.workspace_id
WHERE tp.workspace_id = ?
  AND t.archived_at IS NULL
  AND t.deleted_at IS NULL
GROUP BY tp.path
ORDER BY tp.path ASC;

-- name: ListActiveNoteTagCounts :many
SELECT ntp.path,
       CAST(COUNT(*) AS INTEGER) AS note_count,
       CAST(MAX(m.modified_ns) AS INTEGER) AS last_used_ns
FROM note_tag_paths ntp
JOIN indexed_note_metadata m ON m.workspace_id = ntp.workspace_id AND m.item_id = ntp.item_id
WHERE ntp.workspace_id = ?
GROUP BY ntp.path
ORDER BY ntp.path ASC;

-- name: TouchTaskRowVersion :one
UPDATE tasks
SET version = version + 1,
    updated_at = ?
WHERE workspace_id = ? AND id = ?
RETURNING *;
