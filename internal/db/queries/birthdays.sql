-- name: ListBirthdaySourceCards :many
SELECT id, first_name, last_name, organization, card FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id) AND id > sqlc.arg(after_id)
ORDER BY id LIMIT sqlc.arg(scan_limit);
