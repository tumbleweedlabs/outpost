-- name: CreateAddressBook :one
INSERT INTO address_books (id, workspace_id, name, slug) VALUES (?, ?, ?, ?)
ON CONFLICT (workspace_id, slug) DO NOTHING RETURNING *;

-- name: GetAddressBook :one
SELECT * FROM address_books WHERE workspace_id = ? AND id = ?;

-- name: ListAddressBooks :many
SELECT * FROM address_books WHERE workspace_id = ? AND id > ? ORDER BY id LIMIT ?;

-- name: CreateContact :one
INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid, dav_name)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *;

-- name: GetContact :one
SELECT * FROM contacts WHERE workspace_id = ? AND id = ?;

-- List the leading bytes containing FN and the version of an embedded photo.
-- name: ListContactsFirstName :many
SELECT id, version, first_name, last_name, organization,
CAST(substr(CAST(card AS BLOB), 1, 20480) AS TEXT) AS card_header,
CASE WHEN card NOT GLOB '*[Pp][Hh][Oo][Tt][Oo]*' THEN 0
     WHEN outpost_contact_has_embedded_photo(card) THEN version ELSE 0 END AS photo_version
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id) AND address_book_id = sqlc.arg(address_book_id)
AND (sqlc.arg(group_id) = '' OR EXISTS (
    SELECT 1 FROM contact_group_members m WHERE m.group_id = sqlc.arg(group_id) AND m.member_uid = contacts.uid
))
AND (coalesce(nullif(first_name, ''), nullif(last_name, ''), organization) COLLATE NOCASE, coalesce(nullif(last_name, ''), nullif(first_name, ''), organization) COLLATE NOCASE, id) > (sqlc.arg(first_cursor), sqlc.arg(last_cursor), sqlc.arg(id_cursor))
ORDER BY coalesce(nullif(first_name, ''), nullif(last_name, ''), organization) COLLATE NOCASE, coalesce(nullif(last_name, ''), nullif(first_name, ''), organization) COLLATE NOCASE, id LIMIT sqlc.arg(page_limit);

-- name: ListContactsLastName :many
SELECT id, version, first_name, last_name, organization,
CAST(substr(CAST(card AS BLOB), 1, 20480) AS TEXT) AS card_header,
CASE WHEN card NOT GLOB '*[Pp][Hh][Oo][Tt][Oo]*' THEN 0
     WHEN outpost_contact_has_embedded_photo(card) THEN version ELSE 0 END AS photo_version
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id) AND address_book_id = sqlc.arg(address_book_id)
AND (sqlc.arg(group_id) = '' OR EXISTS (
    SELECT 1 FROM contact_group_members m WHERE m.group_id = sqlc.arg(group_id) AND m.member_uid = contacts.uid
))
AND (coalesce(nullif(last_name, ''), nullif(first_name, ''), organization) COLLATE NOCASE, coalesce(nullif(first_name, ''), nullif(last_name, ''), organization) COLLATE NOCASE, id) > (sqlc.arg(last_cursor), sqlc.arg(first_cursor), sqlc.arg(id_cursor))
ORDER BY coalesce(nullif(last_name, ''), nullif(first_name, ''), organization) COLLATE NOCASE, coalesce(nullif(first_name, ''), nullif(last_name, ''), organization) COLLATE NOCASE, id LIMIT sqlc.arg(page_limit);

-- name: UpdateContact :one
UPDATE contacts SET first_name = ?, last_name = ?, organization = ?, card = ?, version = version + 1
WHERE workspace_id = ? AND id = ? RETURNING *;

-- name: DeleteContact :exec
DELETE FROM contacts WHERE workspace_id = ? AND id = ?;

-- name: MoveContact :one
UPDATE contacts SET address_book_id = ?, version = version + 1
WHERE workspace_id = ? AND id = ? RETURNING *;
