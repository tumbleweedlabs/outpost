-- name: ContactByBookUID :one
SELECT * FROM contacts WHERE workspace_id = ? AND address_book_id = ? AND uid = ?;

-- name: ContactGroupByBookUID :one
SELECT * FROM contact_groups WHERE workspace_id = ? AND address_book_id = ? AND uid = ?;

-- name: IsGroupNameInUse :one
SELECT EXISTS (
    SELECT 1 FROM contact_groups
    WHERE workspace_id = sqlc.arg(workspace_id) AND address_book_id = sqlc.arg(address_book_id)
      AND name = sqlc.arg(name) AND id <> sqlc.arg(id)
);

-- name: ActiveContactImportWorkspace :one
SELECT EXISTS (
    SELECT 1 FROM workspaces w JOIN users u ON u.id = w.user_id
    WHERE w.id = ? AND u.status = 'active'
);

-- name: AddressObjectKindByUID :one
SELECT CAST(COALESCE(
    (SELECT 'contact' FROM contacts c
     WHERE c.workspace_id = sqlc.arg(workspace_id) AND c.address_book_id = sqlc.arg(address_book_id) AND c.uid = sqlc.arg(uid)),
    (SELECT 'group' FROM contact_groups g
     WHERE g.workspace_id = sqlc.arg(workspace_id) AND g.address_book_id = sqlc.arg(address_book_id) AND g.uid = sqlc.arg(uid)),
    ''
) AS TEXT);
