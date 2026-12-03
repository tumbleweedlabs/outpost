-- name: ListAdminAuditLogs :many
SELECT a.id, a.workspace_id, a.actor_type, a.actor_id, a.action,
    a.target_type, a.target_id, a.client_ip, a.metadata_json, a.created_at,
    u.email AS actor_email, u.username AS actor_username,
    CAST(COALESCE(
        (SELECT CASE WHEN tu.display_name <> '' THEN tu.display_name ELSE tu.email END
         FROM users tu WHERE a.target_type = 'user' AND tu.id = a.target_id),
        (SELECT CASE WHEN tw.display_name <> '' THEN tw.display_name ELSE tw.email END
         FROM workspaces w JOIN users tw ON tw.id = w.user_id
         WHERE a.target_type = 'workspace' AND w.id = a.target_id),
        ''
    ) AS TEXT) AS target_name
FROM audit_logs a
LEFT JOIN users u ON a.actor_type = 'user' AND u.id = a.actor_id
WHERE (a.created_at, a.id) < (sqlc.arg(before_time), sqlc.arg(before_id))
  AND a.created_at >= sqlc.arg(from_time)
  AND a.created_at <= sqlc.arg(to_time)
  AND (
      CAST(sqlc.arg(actor) AS TEXT) = ''
      OR instr(outpost_filename_key(a.actor_id), CAST(sqlc.arg(actor) AS TEXT)) > 0
      OR instr(outpost_filename_key(a.actor_type), CAST(sqlc.arg(actor) AS TEXT)) > 0
      OR instr(outpost_filename_key(COALESCE(u.email, '')), CAST(sqlc.arg(actor) AS TEXT)) > 0
      OR instr(outpost_filename_key(COALESCE(u.username, '')), CAST(sqlc.arg(actor) AS TEXT)) > 0
      OR instr(outpost_filename_key(COALESCE(u.display_name, '')), CAST(sqlc.arg(actor) AS TEXT)) > 0
  )
ORDER BY a.created_at DESC, a.id DESC
LIMIT sqlc.arg(page_size);

-- name: ListAdminAuditLogsByAction :many
SELECT a.id, a.workspace_id, a.actor_type, a.actor_id, a.action,
    a.target_type, a.target_id, a.client_ip, a.metadata_json, a.created_at,
    u.email AS actor_email, u.username AS actor_username,
    CAST(COALESCE(
        (SELECT CASE WHEN tu.display_name <> '' THEN tu.display_name ELSE tu.email END
         FROM users tu WHERE a.target_type = 'user' AND tu.id = a.target_id),
        (SELECT CASE WHEN tw.display_name <> '' THEN tw.display_name ELSE tw.email END
         FROM workspaces w JOIN users tw ON tw.id = w.user_id
         WHERE a.target_type = 'workspace' AND w.id = a.target_id),
        ''
    ) AS TEXT) AS target_name
FROM audit_logs a
LEFT JOIN users u ON a.actor_type = 'user' AND u.id = a.actor_id
WHERE a.action = sqlc.arg(action)
  AND (a.created_at, a.id) < (sqlc.arg(before_time), sqlc.arg(before_id))
  AND a.created_at >= sqlc.arg(from_time)
  AND a.created_at <= sqlc.arg(to_time)
  AND (
      CAST(sqlc.arg(actor) AS TEXT) = ''
      OR instr(outpost_filename_key(a.actor_id), CAST(sqlc.arg(actor) AS TEXT)) > 0
      OR instr(outpost_filename_key(a.actor_type), CAST(sqlc.arg(actor) AS TEXT)) > 0
      OR instr(outpost_filename_key(COALESCE(u.email, '')), CAST(sqlc.arg(actor) AS TEXT)) > 0
      OR instr(outpost_filename_key(COALESCE(u.username, '')), CAST(sqlc.arg(actor) AS TEXT)) > 0
      OR instr(outpost_filename_key(COALESCE(u.display_name, '')), CAST(sqlc.arg(actor) AS TEXT)) > 0
  )
ORDER BY a.created_at DESC, a.id DESC
LIMIT sqlc.arg(page_size);

-- name: ListAdminAuditLogActions :many
SELECT DISTINCT action
FROM audit_logs
ORDER BY action ASC;
