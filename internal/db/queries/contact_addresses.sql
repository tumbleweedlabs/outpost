-- name: DeleteContactAddressesByContact :exec
DELETE FROM contact_addresses
WHERE workspace_id = ? AND contact_id = ?;

-- name: InsertContactAddress :exec
INSERT INTO contact_addresses (
    workspace_id,
    contact_id,
    position,
    contact_name,
    label,
    formatted_address,
    normalized_address,
    search_text
) VALUES (?, ?, ?, ?, ?, ?, ?, ?);

-- name: ListWorkspaceContactAddresses :many
SELECT
    contact_id,
    position,
    contact_name,
    label,
    formatted_address,
    normalized_address,
    search_text
FROM contact_addresses
WHERE workspace_id = ?
ORDER BY contact_name COLLATE NOCASE ASC, contact_id ASC, position ASC;
