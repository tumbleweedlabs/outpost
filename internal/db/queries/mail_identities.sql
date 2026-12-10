-- name: ListMailIdentities :many
-- Every identity in the Workspace, each account's primary first.
SELECT i.*
FROM mail_identities i
JOIN mail_accounts a ON a.workspace_id = i.workspace_id AND a.id = i.mail_account_id
WHERE i.workspace_id = sqlc.arg(workspace_id)
ORDER BY a.sort_position ASC, a.created_at ASC, a.id ASC, i.is_primary DESC, i.created_at, i.id;

-- name: ListMailIdentitiesWithSignatures :many
-- Every identity in the Workspace with its resolved default signatures, each account's primary first.
SELECT
    i.id,
    i.workspace_id,
    i.mail_account_id,
    i.is_primary,
    i.email,
    i.display_name,
    i.reply_to,
    i.new_signature_id,
    i.reply_signature_id,
    i.version,
    i.created_at,
    i.updated_at,
    CAST(COALESCE(ns.body_html, '') AS TEXT) AS new_signature_html,
    CAST(COALESCE(ns.body_text, '') AS TEXT) AS new_signature_text,
    CAST(COALESCE(rs.body_html, '') AS TEXT) AS reply_signature_html,
    CAST(COALESCE(rs.body_text, '') AS TEXT) AS reply_signature_text
FROM mail_identities i
JOIN mail_accounts a ON a.workspace_id = i.workspace_id AND a.id = i.mail_account_id
LEFT JOIN mail_signatures ns ON ns.workspace_id = i.workspace_id AND ns.id = i.new_signature_id
LEFT JOIN mail_signatures rs ON rs.workspace_id = i.workspace_id AND rs.id = i.reply_signature_id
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
    new_signature_id, reply_signature_id, version, created_at, updated_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id), FALSE, sqlc.arg(email),
    sqlc.arg(display_name), sqlc.arg(reply_to), sqlc.arg(new_signature_id), sqlc.arg(reply_signature_id),
    1, sqlc.arg(created_at), sqlc.arg(updated_at)
)
RETURNING *;

-- name: UpdateMailIdentity :one
UPDATE mail_identities
SET email = sqlc.arg(email),
    display_name = sqlc.arg(display_name),
    reply_to = sqlc.arg(reply_to),
    new_signature_id = sqlc.arg(new_signature_id),
    reply_signature_id = sqlc.arg(reply_signature_id),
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
