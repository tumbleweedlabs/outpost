-- name: InsertShareLink :one
INSERT INTO share_links (
    id, workspace_id, user_id, item_id, token_hash, token_ciphertext,
    label, permission, password_hash, password_ciphertext, expires_at, created_at, updated_at
) VALUES (
    ?, ?, ?, ?, ?, ?,
    ?, 'read', ?, ?, ?, ?, ?
)
RETURNING *;

-- name: GetShareLinkForWorkspace :one
SELECT s.id, s.workspace_id, s.user_id, s.item_id, s.token_hash, s.token_ciphertext,
    s.label, s.permission, s.password_hash, s.password_ciphertext, s.password_version, s.expires_at,
    s.revoked_at, s.revoked_reason, s.view_count, s.download_count, s.last_accessed_at,
    s.created_at, s.updated_at,
    u.status AS owner_status,
    d.id AS drive_item_id,
    d.name AS drive_item_name,
    d.kind AS drive_item_kind,
    d.rel_path AS drive_item_path,
    d.classification AS drive_item_classification,
    d.missing_since AS drive_item_missing_since
FROM share_links s
JOIN users u ON u.id = s.user_id
LEFT JOIN drive_items d ON d.workspace_id = s.workspace_id AND d.id = s.item_id
WHERE s.workspace_id = ? AND s.id = ?;

-- name: ListShareLinksForWorkspace :many
SELECT s.id, s.workspace_id, s.user_id, s.item_id, s.token_hash, s.token_ciphertext,
    s.label, s.permission, s.password_hash, CAST(s.password_ciphertext IS NOT NULL AS INTEGER) AS has_password_copy, s.expires_at,
    s.revoked_at, s.revoked_reason, s.view_count, s.download_count, s.last_accessed_at,
    s.created_at, s.updated_at,
    u.status AS owner_status,
    d.id AS drive_item_id,
    d.name AS drive_item_name,
    d.kind AS drive_item_kind,
    d.rel_path AS drive_item_path,
    d.classification AS drive_item_classification,
    d.missing_since AS drive_item_missing_since
FROM share_links s
JOIN users u ON u.id = s.user_id
LEFT JOIN drive_items d ON d.workspace_id = s.workspace_id AND d.id = s.item_id
WHERE s.workspace_id = sqlc.arg(workspace_id)
  AND (sqlc.arg(item_id) = '' OR s.item_id = sqlc.arg(item_id))
  AND CASE CAST(sqlc.arg(lifecycle) AS TEXT)
      WHEN 'current' THEN s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > sqlc.arg(now))
      WHEN 'archived' THEN s.revoked_at IS NOT NULL OR s.expires_at <= sqlc.arg(now)
      ELSE sqlc.arg(include_revoked) = 1 OR s.revoked_at IS NULL
  END
  AND (s.created_at < sqlc.arg(before_time) OR (s.created_at = sqlc.arg(before_time) AND s.id < sqlc.arg(before_id)))
ORDER BY s.created_at DESC, s.id DESC
LIMIT sqlc.arg(page_size);

-- name: UpdateShareLinkForWorkspace :execrows
UPDATE share_links
SET label = ?, expires_at = ?, password_hash = ?, password_ciphertext = ?, password_version = ?, updated_at = ?
WHERE workspace_id = ? AND id = ? AND revoked_at IS NULL;

-- name: RevokeShareLinkForWorkspace :execrows
UPDATE share_links
SET revoked_at = ?, revoked_reason = ?, token_ciphertext = NULL, password_ciphertext = NULL, updated_at = ?
WHERE workspace_id = ? AND id = ? AND revoked_at IS NULL;

-- name: ListActiveShareLinkIDsForItem :many
SELECT id FROM share_links
WHERE workspace_id = ? AND item_id = ? AND revoked_at IS NULL;

-- name: RevokeUserShareLinks :many
UPDATE share_links
SET revoked_at = ?, revoked_reason = 'admin_revoked', token_ciphertext = NULL, password_ciphertext = NULL,
    password_version = password_version + 1, updated_at = ?
WHERE user_id = ? AND workspace_id = ? AND revoked_at IS NULL
RETURNING id, item_id;

-- name: RevokeActiveShareLinksForItem :execrows
UPDATE share_links
SET revoked_at = ?, revoked_reason = ?, token_ciphertext = NULL, password_ciphertext = NULL, updated_at = ?
WHERE workspace_id = ? AND item_id = ? AND revoked_at IS NULL;

-- name: ResolvePublicShareLinkByTokenHash :one
SELECT s.id, s.workspace_id, s.user_id, s.item_id, s.permission,
    s.password_hash, s.password_version, s.expires_at, s.revoked_at,
    u.status AS owner_status,
    d.id AS drive_item_id,
    d.name AS drive_item_name,
    d.kind AS drive_item_kind,
    d.rel_path AS drive_item_path,
    d.size_bytes AS drive_item_size_bytes,
    d.modified_ns AS drive_item_modified_ns,
    d.classification AS drive_item_classification,
    d.missing_since AS drive_item_missing_since
FROM share_links s
JOIN users u ON u.id = s.user_id
LEFT JOIN drive_items d ON d.workspace_id = s.workspace_id AND d.id = s.item_id
WHERE s.token_hash = ?;

-- name: ListActiveShareLinkIDsInSubtree :many
SELECT s.id, s.item_id
FROM share_links s
JOIN drive_items d ON d.workspace_id = s.workspace_id AND d.id = s.item_id
WHERE s.workspace_id = sqlc.arg(workspace_id)
  AND (d.rel_path = sqlc.arg(root_path) OR (d.rel_path >= sqlc.arg(child_start) AND d.rel_path < sqlc.arg(child_end)))
  AND s.revoked_at IS NULL
  AND (s.expires_at IS NULL OR s.expires_at > sqlc.arg(now));

-- name: GetDriveItemByIDForWorkspace :one
SELECT * FROM drive_items WHERE workspace_id = ? AND id = ?;

-- name: WorkspaceHasShareLinkForItem :one
SELECT EXISTS(SELECT 1 FROM share_links WHERE workspace_id = ? AND item_id = ?);

-- name: ClearUserShareLinkTokenCiphertext :execrows
UPDATE share_links
SET token_ciphertext = NULL, password_ciphertext = NULL
WHERE user_id = ? AND (token_ciphertext IS NOT NULL OR password_ciphertext IS NOT NULL);

-- name: InvalidateUserShareUnlocks :exec
UPDATE share_links SET password_version = password_version + 1
WHERE user_id = ? AND password_hash IS NOT NULL AND revoked_at IS NULL;

-- name: AddShareActivity :exec
UPDATE share_links
SET view_count = view_count + sqlc.arg(views),
    download_count = download_count + sqlc.arg(downloads),
    last_accessed_at = CASE
        WHEN last_accessed_at IS NULL OR last_accessed_at < sqlc.arg(accessed_at)
        THEN sqlc.arg(accessed_at)
        ELSE last_accessed_at
    END
WHERE id = sqlc.arg(id);
