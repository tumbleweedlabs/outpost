-- name: ListMailSignatures :many
SELECT *
FROM mail_signatures
WHERE workspace_id = sqlc.arg(workspace_id)
ORDER BY created_at ASC, id ASC;

-- name: GetMailSignature :one
SELECT *
FROM mail_signatures
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: CreateMailSignature :one
INSERT INTO mail_signatures (
    id, workspace_id, name, body_html, body_text, version, created_at, updated_at
) VALUES (
    sqlc.arg(id),
    sqlc.arg(workspace_id),
    sqlc.arg(name),
    sqlc.arg(body_html),
    sqlc.arg(body_text),
    1,
    sqlc.arg(created_at),
    sqlc.arg(updated_at)
)
RETURNING *;

-- name: UpdateMailSignature :one
UPDATE mail_signatures
SET name = sqlc.arg(name),
    body_html = sqlc.arg(body_html),
    body_text = sqlc.arg(body_text),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND version = sqlc.arg(version)
RETURNING *;

-- name: ClearMailIdentitySignatureRefs :exec
UPDATE mail_identities
SET new_signature_id = CASE WHEN new_signature_id = sqlc.arg(signature_id) THEN '' ELSE new_signature_id END,
    reply_signature_id = CASE WHEN reply_signature_id = sqlc.arg(signature_id) THEN '' ELSE reply_signature_id END,
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND (new_signature_id = sqlc.arg(signature_id) OR reply_signature_id = sqlc.arg(signature_id));

-- name: DeleteMailSignature :execrows
DELETE FROM mail_signatures
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND version = sqlc.arg(version);
