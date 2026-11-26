-- name: GetSetting :one
SELECT key, value, updated_at
FROM instance_settings
WHERE key = ?;

-- name: ListSettings :many
SELECT key, value, updated_at
FROM instance_settings
ORDER BY key ASC;

-- name: UpsertSetting :exec
INSERT INTO instance_settings (key, value, updated_at)
VALUES (?, ?, ?)
ON CONFLICT(key) DO UPDATE SET
    value = excluded.value,
    updated_at = excluded.updated_at;

-- name: DeleteSetting :exec
DELETE FROM instance_settings
WHERE key = ?;
