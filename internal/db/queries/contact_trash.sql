-- name: InsertContactTrash :one
INSERT INTO contact_trash (
    id, workspace_id, address_book_id, uid, dav_name,
    first_name, last_name, organization, card,
    groups_json, groups_text, deleted_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
RETURNING *;

-- name: GetContactTrash :one
SELECT t.*,
    b.name AS address_book_name,
    b.read_only AS address_book_read_only,
    b.sync_connection_id AS address_book_sync_connection_id
FROM contact_trash t
JOIN address_books b ON b.workspace_id = t.workspace_id AND b.id = t.address_book_id
WHERE t.workspace_id = ? AND t.id = ?;

-- name: ListContactTrash :many
SELECT t.*,
    b.name AS address_book_name,
    b.read_only AS address_book_read_only
FROM contact_trash t
JOIN address_books b ON b.workspace_id = t.workspace_id AND b.id = t.address_book_id
WHERE t.workspace_id = sqlc.arg(workspace_id)
  AND (
      sqlc.arg(after_deleted_at) = ''
      OR t.deleted_at < sqlc.arg(after_deleted_at)
      OR (t.deleted_at = sqlc.arg(after_deleted_at) AND t.id < sqlc.arg(after_id))
  )
ORDER BY t.deleted_at DESC, t.id DESC
LIMIT sqlc.arg(page_limit);

-- name: DeleteContactTrash :execrows
DELETE FROM contact_trash WHERE workspace_id = ? AND id = ?;

-- name: ListContactTrashIDsInWorkspace :many
SELECT id FROM contact_trash WHERE workspace_id = ? ORDER BY id ASC;

-- name: EmptyContactTrash :execrows
DELETE FROM contact_trash WHERE workspace_id = ?;

-- name: ListExpiredContactTrash :many
SELECT id, workspace_id FROM contact_trash
WHERE deleted_at <= ?
ORDER BY deleted_at ASC, id ASC;

-- name: DeleteExpiredContactTrash :execrows
DELETE FROM contact_trash WHERE deleted_at <= ?;

-- name: ContactDAVNameInUse :one
SELECT EXISTS (
    SELECT 1 FROM contacts c
    WHERE c.address_book_id = sqlc.arg(address_book_id)
      AND coalesce(c.dav_name, c.id || '.vcf') = sqlc.arg(name)
) OR EXISTS (
    SELECT 1 FROM contact_groups g
    WHERE g.address_book_id = sqlc.arg(address_book_id)
      AND coalesce(g.dav_name, g.id || '.vcf') = sqlc.arg(name)
);

-- name: ListGroupDetailsForContacts :many
SELECT m.member_uid, g.id AS group_id, g.name AS group_name
FROM contact_group_members m
JOIN contact_groups g ON g.id = m.group_id
WHERE g.workspace_id = sqlc.arg(workspace_id)
  AND g.address_book_id = sqlc.arg(address_book_id)
  AND m.member_uid IN (sqlc.slice('member_uids'))
ORDER BY m.member_uid, g.id;
