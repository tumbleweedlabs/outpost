-- name: ListMailIdentities :many
-- Every identity in the Workspace, each account's primary first.
SELECT i.*
FROM mail_identities i
JOIN mail_accounts a ON a.workspace_id = i.workspace_id AND a.id = i.mail_account_id
WHERE i.workspace_id = sqlc.arg(workspace_id)
ORDER BY a.sort_position ASC, a.created_at ASC, a.id ASC, i.is_primary DESC, i.created_at, i.id;

-- name: GetMailIdentity :one
SELECT *
FROM mail_identities
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: GetPrimaryMailIdentity :one
SELECT *
FROM mail_identities
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND is_primary;

-- name: ListMailIdentitiesForAccount :many
SELECT *
FROM mail_identities
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
ORDER BY is_primary DESC, created_at, id;

-- name: CreateMailIdentity :one
INSERT INTO mail_identities (
    id, workspace_id, mail_account_id, is_primary, email, display_name, reply_to,
    signature_html, signature_text, signature_on_replies, version, created_at, updated_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id), FALSE, sqlc.arg(email),
    sqlc.arg(display_name), sqlc.arg(reply_to), sqlc.arg(signature_html), sqlc.arg(signature_text),
    sqlc.arg(signature_on_replies), 1, sqlc.arg(created_at), sqlc.arg(updated_at)
)
RETURNING *;

-- name: UpdateMailIdentity :one
UPDATE mail_identities
SET email = sqlc.arg(email),
    display_name = sqlc.arg(display_name),
    reply_to = sqlc.arg(reply_to),
    signature_html = sqlc.arg(signature_html),
    signature_text = sqlc.arg(signature_text),
    signature_on_replies = sqlc.arg(signature_on_replies),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND version = sqlc.arg(version)
RETURNING *;

-- name: DeleteMailIdentity :execrows
-- The primary identity is never removed.
DELETE FROM mail_identities
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND version = sqlc.arg(version)
  AND NOT is_primary;
