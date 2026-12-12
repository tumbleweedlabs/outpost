-- name: CreateContactGroup :one
INSERT INTO contact_groups (id, workspace_id, address_book_id, uid, name, card, dav_name)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT DO NOTHING RETURNING *;

-- member_count counts members that are Contacts in the same book.
-- name: ListContactGroups :many
SELECT g.id, g.address_book_id, g.name, g.version, (
    SELECT count(*) FROM contact_group_members m
    JOIN contacts c ON c.workspace_id = g.workspace_id AND c.address_book_id = g.address_book_id AND c.uid = m.member_uid
    WHERE m.group_id = g.id
) AS member_count FROM contact_groups g
WHERE g.workspace_id = ? AND g.address_book_id = ? AND g.id > ?
ORDER BY g.id LIMIT ?;

-- name: GetContactGroup :one
SELECT * FROM contact_groups WHERE workspace_id = ? AND id = ?;

-- name: CheckContactGroupInBook :one
SELECT id FROM contact_groups WHERE workspace_id = ? AND address_book_id = ? AND id = ?;

-- name: UpdateContactGroup :one
UPDATE OR IGNORE contact_groups SET name = ?, card = ?, version = version + 1
WHERE workspace_id = ? AND id = ? RETURNING *;

-- name: DeleteContactGroup :exec
DELETE FROM contact_groups WHERE workspace_id = ? AND id = ?;

-- name: InsertContactGroupMember :exec
INSERT INTO contact_group_members (group_id, member_uid) VALUES (?, ?)
ON CONFLICT DO NOTHING;

-- name: DeleteContactGroupMember :exec
DELETE FROM contact_group_members WHERE group_id = ? AND member_uid = ?;

-- name: ListGroupsForContact :many
SELECT g.id, g.address_book_id, g.name, g.version FROM contact_group_members m
JOIN contact_groups g ON g.id = m.group_id
WHERE g.workspace_id = sqlc.arg(workspace_id) AND g.address_book_id = sqlc.arg(address_book_id)
AND m.member_uid = sqlc.arg(member_uid) AND g.id > sqlc.arg(id_cursor) ORDER BY g.id LIMIT sqlc.arg(page_limit);

-- name: GroupMembershipsForContacts :many
SELECT m.group_id, m.member_uid FROM contact_group_members m
JOIN contact_groups g ON g.id = m.group_id
WHERE g.workspace_id = sqlc.arg(workspace_id) AND g.address_book_id = sqlc.arg(address_book_id)
AND m.member_uid IN (sqlc.slice('member_uids')) ORDER BY m.group_id, m.member_uid;

-- name: GetContactUIDInBook :one
SELECT uid FROM contacts
WHERE workspace_id = ? AND address_book_id = ? AND id = ?;

-- name: GetContactUIDAndCardInBook :one
SELECT uid, card FROM contacts
WHERE workspace_id = ? AND address_book_id = ? AND id = ?;

-- name: AddressObjectUIDInUse :one
SELECT EXISTS (
    SELECT 1 FROM contacts c
    WHERE c.workspace_id = sqlc.arg(workspace_id) AND c.address_book_id = sqlc.arg(address_book_id) AND c.uid = sqlc.arg(uid)
) OR EXISTS (
    SELECT 1 FROM contact_groups g
    WHERE g.workspace_id = sqlc.arg(workspace_id) AND g.address_book_id = sqlc.arg(address_book_id) AND g.uid = sqlc.arg(uid)
);

-- name: ListAddressBookContactGroupsPage :many
SELECT * FROM contact_groups
WHERE workspace_id = sqlc.arg(workspace_id)
  AND address_book_id = sqlc.arg(address_book_id)
  AND id > sqlc.arg(after_id)
ORDER BY id
LIMIT sqlc.arg(page_limit);
