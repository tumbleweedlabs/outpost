-- name: ListMailRemoteImageSenders :many
SELECT *
FROM mail_remote_image_senders
WHERE workspace_id = sqlc.arg(workspace_id)
  AND (sqlc.arg(after_id) = '' OR id > sqlc.arg(after_id))
ORDER BY id ASC
LIMIT sqlc.arg(page_size);

-- name: GetMailRemoteImageSenderByAddress :one
SELECT *
FROM mail_remote_image_senders
WHERE workspace_id = sqlc.arg(workspace_id) AND address = sqlc.arg(address);

-- name: InsertMailRemoteImageSender :exec
INSERT INTO mail_remote_image_senders (id, workspace_id, address, created_at)
VALUES (sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(address), sqlc.arg(created_at))
ON CONFLICT (workspace_id, address) DO NOTHING;

-- name: DeleteMailRemoteImageSender :execrows
DELETE FROM mail_remote_image_senders
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);
