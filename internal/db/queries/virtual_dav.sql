-- name: GetVirtualDAVCollection :one
SELECT * FROM virtual_dav_collections
WHERE workspace_id = ? AND kind = ?;

-- name: EnsureVirtualDAVCollection :one
INSERT INTO virtual_dav_collections (workspace_id, kind, revision, token_epoch, last_date, updated_at)
VALUES (sqlc.arg(workspace_id), sqlc.arg(kind), 0, 1, '', sqlc.arg(updated_at))
ON CONFLICT (workspace_id, kind) DO UPDATE SET
    workspace_id = virtual_dav_collections.workspace_id
RETURNING *;

-- name: BumpVirtualDAVCollectionRevision :one
INSERT INTO virtual_dav_collections (workspace_id, kind, revision, token_epoch, last_date, updated_at)
VALUES (sqlc.arg(workspace_id), sqlc.arg(kind), 1, 1, '', sqlc.arg(updated_at))
ON CONFLICT (workspace_id, kind) DO UPDATE SET
    revision = virtual_dav_collections.revision + 1,
    updated_at = excluded.updated_at
RETURNING *;

-- name: RotateVirtualDAVTokenEpoch :one
INSERT INTO virtual_dav_collections (workspace_id, kind, revision, token_epoch, last_date, updated_at)
VALUES (sqlc.arg(workspace_id), sqlc.arg(kind), 1, 2, '', sqlc.arg(updated_at))
ON CONFLICT (workspace_id, kind) DO UPDATE SET
    token_epoch = virtual_dav_collections.token_epoch + 1,
    revision = virtual_dav_collections.revision + 1,
    last_date = '',
    updated_at = excluded.updated_at
RETURNING *;

-- name: DeleteVirtualDAVTombstones :exec
DELETE FROM virtual_dav_changes
WHERE workspace_id = ? AND kind = ? AND deleted = TRUE;

-- name: GetVirtualDAVChange :one
SELECT * FROM virtual_dav_changes
WHERE workspace_id = ? AND kind = ? AND name = ?;

-- name: UpsertVirtualDAVChange :exec
INSERT INTO virtual_dav_changes (workspace_id, kind, name, revision, etag, deleted)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT (workspace_id, kind, name) DO UPDATE SET
    revision = excluded.revision,
    etag = excluded.etag,
    deleted = excluded.deleted;

-- name: ListVirtualDAVChanges :many
SELECT name, revision, etag, deleted
FROM virtual_dav_changes
WHERE workspace_id = sqlc.arg(workspace_id)
  AND kind = sqlc.arg(kind)
  AND revision > sqlc.arg(after_revision)
  AND (NOT CAST(sqlc.arg(initial) AS BOOLEAN) OR NOT deleted)
ORDER BY revision
LIMIT sqlc.arg(page_size);

-- name: UpdateVirtualDAVLastDate :exec
INSERT INTO virtual_dav_collections (workspace_id, kind, revision, token_epoch, last_date, updated_at)
VALUES (sqlc.arg(workspace_id), sqlc.arg(kind), 0, 1, sqlc.arg(last_date), sqlc.arg(updated_at))
ON CONFLICT (workspace_id, kind) DO UPDATE SET
    last_date = excluded.last_date,
    updated_at = excluded.updated_at;

-- name: ListWorkspacesNeedingVirtualDAVBirthdaysBackfill :many
SELECT w.id
FROM workspaces w
WHERE NOT EXISTS (
    SELECT 1 FROM virtual_dav_collections v
    WHERE v.workspace_id = w.id AND v.kind = sqlc.arg(kind)
)
AND EXISTS (
    SELECT 1 FROM contacts c WHERE c.workspace_id = w.id
)
ORDER BY w.id;

-- name: ListActiveVirtualDAVBirthdayContacts :many
SELECT c.id, c.first_name, c.last_name, c.organization, c.card
FROM virtual_dav_changes v
JOIN contacts c ON c.workspace_id = v.workspace_id AND c.id || '.ics' = v.name
WHERE v.workspace_id = sqlc.arg(workspace_id)
  AND v.kind = sqlc.arg(kind)
  AND NOT v.deleted
  AND c.id > sqlc.arg(after_id)
ORDER BY c.id
LIMIT sqlc.arg(scan_limit);

-- name: ListAddressBookContacts :many
SELECT * FROM contacts
WHERE workspace_id = ? AND address_book_id = ?
ORDER BY id;

-- name: ListWorkspacesNeedingVirtualDAVTasksBackfill :many
SELECT w.id
FROM workspaces w
WHERE NOT EXISTS (
    SELECT 1 FROM virtual_dav_collections v
    WHERE v.workspace_id = w.id AND v.kind = sqlc.arg(kind)
)
AND EXISTS (
    SELECT 1 FROM tasks t WHERE t.workspace_id = w.id
)
ORDER BY w.id;

-- name: ListActiveVirtualDAVTasks :many
SELECT
    t.id,
    t.workspace_id,
    t.task_number,
    t.parent_id,
    t.title,
    t.description,
    t.due_date,
    t.due_time,
    t.return_date,
    t.completed_at,
    t.archived_at,
    t.deleted_at,
    p.completed_at AS parent_completed_at,
    p.return_date AS parent_return_date
FROM virtual_dav_changes v
JOIN tasks t
  ON t.id = substr(v.name, 1, length(v.name) - 4)
 AND t.workspace_id = v.workspace_id
 AND t.id || '.ics' = v.name
LEFT JOIN tasks p ON p.workspace_id = t.workspace_id AND p.id = t.parent_id
WHERE v.workspace_id = sqlc.arg(workspace_id)
  AND v.kind = sqlc.arg(kind)
  AND NOT v.deleted
  AND t.id > sqlc.arg(after_id)
ORDER BY t.id
LIMIT sqlc.arg(scan_limit);

-- name: ListVirtualDAVTasksNeedingRolloverCheck :many
SELECT
    v.name,
    t.id AS task_id,
    t.task_number,
    t.parent_id,
    t.title,
    t.description,
    t.due_date,
    t.due_time,
    t.return_date,
    t.completed_at,
    t.archived_at,
    t.deleted_at,
    p.completed_at AS parent_completed_at,
    p.return_date AS parent_return_date
FROM virtual_dav_changes v
LEFT JOIN tasks t
  ON t.id = substr(v.name, 1, length(v.name) - 4)
 AND t.workspace_id = v.workspace_id
 AND t.id || '.ics' = v.name
LEFT JOIN tasks p ON p.workspace_id = t.workspace_id AND p.id = t.parent_id
WHERE v.workspace_id = sqlc.arg(workspace_id)
  AND v.kind = sqlc.arg(kind)
  AND NOT v.deleted
  AND (
      t.id IS NULL
      OR t.archived_at IS NOT NULL
      OR t.deleted_at IS NOT NULL
      OR t.due_date IS NULL
      OR t.completed_at IS NOT NULL
  )
ORDER BY v.name;

-- name: ListReturnedVirtualDAVTaskCandidates :many
SELECT
    t.id,
    t.workspace_id,
    t.task_number,
    t.parent_id,
    t.title,
    t.description,
    t.due_date,
    t.due_time,
    t.return_date,
    t.completed_at,
    t.archived_at,
    t.deleted_at,
    p.completed_at AS parent_completed_at,
    p.return_date AS parent_return_date
FROM tasks t
LEFT JOIN tasks p ON p.workspace_id = t.workspace_id AND p.id = t.parent_id
WHERE t.workspace_id = sqlc.arg(workspace_id)
  AND t.archived_at IS NULL
  AND t.deleted_at IS NULL
  AND t.due_date IS NOT NULL
  AND (
      (t.completed_at IS NOT NULL AND t.return_date IS NOT NULL AND t.return_date <= sqlc.arg(today))
      OR
      (p.id IS NOT NULL AND p.completed_at IS NOT NULL AND p.return_date IS NOT NULL AND p.return_date <= sqlc.arg(today))
  )
ORDER BY t.id;

-- name: ListDatedActiveTasksForDAV :many
SELECT
    t.id,
    t.workspace_id,
    t.task_number,
    t.parent_id,
    t.title,
    t.description,
    t.due_date,
    t.due_time,
    t.return_date,
    t.completed_at,
    t.archived_at,
    t.deleted_at,
    p.completed_at AS parent_completed_at,
    p.return_date AS parent_return_date
FROM tasks t
LEFT JOIN tasks p ON p.workspace_id = t.workspace_id AND p.id = t.parent_id
WHERE t.workspace_id = sqlc.arg(workspace_id)
  AND t.archived_at IS NULL
  AND t.deleted_at IS NULL
  AND t.due_date IS NOT NULL
  AND t.id > sqlc.arg(after_id)
ORDER BY t.id
LIMIT sqlc.arg(scan_limit);

-- name: ListActiveVirtualDAVChangeNames :many
SELECT name
FROM virtual_dav_changes
WHERE workspace_id = ?
  AND kind = ?
  AND NOT deleted
ORDER BY name;
