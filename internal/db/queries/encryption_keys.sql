-- name: GetEncryptionKey :one
SELECT owner_id, wrapped_dek, key_id, created_at, updated_at
FROM encryption_keys
WHERE owner_id = ?;

-- name: ListEncryptionKeys :many
SELECT owner_id, wrapped_dek, key_id, created_at, updated_at
FROM encryption_keys
ORDER BY owner_id ASC;

-- name: InsertEncryptionKeyIfNotExists :exec
INSERT OR IGNORE INTO encryption_keys (owner_id, wrapped_dek, key_id, created_at, updated_at)
VALUES (?, ?, ?, ?, ?);

-- name: UpdateEncryptionKey :exec
UPDATE encryption_keys
SET wrapped_dek = ?,
    key_id = ?,
    updated_at = ?
WHERE owner_id = ?;

-- name: CountEncryptionKeys :one
SELECT COUNT(*) FROM encryption_keys;

-- name: DeleteEncryptionKey :exec
DELETE FROM encryption_keys
WHERE owner_id = ?;
