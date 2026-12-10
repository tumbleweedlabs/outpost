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

-- name: ListEnabledMailRules :many
SELECT *
FROM mail_rules
WHERE workspace_id = sqlc.arg(workspace_id)
  AND enabled = 1
ORDER BY position ASC, id ASC;

-- name: RecordMailRuleMatches :exec
UPDATE mail_rules
SET match_count = match_count + sqlc.arg(match_delta),
    last_matched_at = CASE
        WHEN last_matched_at IS NULL OR last_matched_at < sqlc.arg(last_matched_at)
        THEN sqlc.arg(last_matched_at)
        ELSE last_matched_at
    END
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: ListMailInboxMessagesForRuleRun :many
SELECT m.*
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND f.role = 'inbox'
  AND m.is_draft = 0
  AND (sqlc.arg(mail_account_id) = '' OR m.mail_account_id = sqlc.arg(mail_account_id))
ORDER BY m.received_at DESC, m.id DESC
LIMIT sqlc.arg(scan_limit);

-- name: BackfillMailMessageListHeaders :exec
UPDATE mail_messages
SET list_id = CASE WHEN list_id = '' THEN sqlc.arg(list_id) ELSE list_id END,
    list_unsubscribe = CASE WHEN list_unsubscribe = '' THEN sqlc.arg(list_unsubscribe) ELSE list_unsubscribe END
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND (list_id = '' OR list_unsubscribe = '');

-- name: WorkspaceHasAnyMailDrafts :one
SELECT CAST(
    EXISTS (SELECT 1 FROM mail_drafts d WHERE d.workspace_id = sqlc.arg(workspace_id))
    OR EXISTS (SELECT 1 FROM mail_messages m WHERE m.workspace_id = sqlc.arg(workspace_id) AND m.is_draft = 1)
AS INTEGER) AS has_drafts;
