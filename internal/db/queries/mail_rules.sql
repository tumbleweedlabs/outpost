-- name: ListMailRules :many
SELECT *
FROM mail_rules
WHERE workspace_id = sqlc.arg(workspace_id)
ORDER BY position ASC, id ASC;

-- name: GetMailRule :one
SELECT *
FROM mail_rules
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: NextMailRulePosition :one
SELECT CAST(coalesce(MAX(position) + 1, 0) AS INTEGER) AS next_position
FROM mail_rules
WHERE workspace_id = sqlc.arg(workspace_id);

-- name: CountMailRules :one
SELECT count(*)
FROM mail_rules
WHERE workspace_id = sqlc.arg(workspace_id);

-- name: CreateMailRule :one
INSERT INTO mail_rules (
    id, workspace_id, mail_account_id, name, enabled, position,
    match_mode, conditions_json, actions_json, stop_processing,
    match_count, last_matched_at, version, created_at, updated_at
) VALUES (
    sqlc.arg(id),
    sqlc.arg(workspace_id),
    sqlc.arg(mail_account_id),
    sqlc.arg(name),
    sqlc.arg(enabled),
    sqlc.arg(position),
    sqlc.arg(match_mode),
    sqlc.arg(conditions_json),
    sqlc.arg(actions_json),
    sqlc.arg(stop_processing),
    0,
    NULL,
    1,
    sqlc.arg(created_at),
    sqlc.arg(updated_at)
)
RETURNING *;

-- name: UpdateMailRule :one
UPDATE mail_rules
SET mail_account_id = sqlc.arg(mail_account_id),
    name = sqlc.arg(name),
    enabled = sqlc.arg(enabled),
    match_mode = sqlc.arg(match_mode),
    conditions_json = sqlc.arg(conditions_json),
    actions_json = sqlc.arg(actions_json),
    stop_processing = sqlc.arg(stop_processing),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND version = sqlc.arg(version)
RETURNING *;

-- name: UpdateMailRulePosition :one
UPDATE mail_rules
SET position = sqlc.arg(position),
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
RETURNING *;

-- name: DeleteMailRule :execrows
DELETE FROM mail_rules
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND version = sqlc.arg(version);

-- name: DeleteMailRulesForAccount :exec
DELETE FROM mail_rules
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id);
