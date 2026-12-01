-- name: UpsertMailFolderFromList :one
-- Records one folder from an IMAP LIST. An existing row keeps its effective
-- role and sync state; recomputeAccountFolderRoles sets role afterwards.
INSERT INTO mail_folders (
    id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role,
    detected_role, selectable, created_at, updated_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id), sqlc.arg(imap_name),
    sqlc.arg(display_name), sqlc.arg(delimiter), sqlc.arg(detected_role),
    sqlc.arg(detected_role), sqlc.arg(selectable), sqlc.arg(created_at), sqlc.arg(updated_at)
)
ON CONFLICT(mail_account_id, imap_name) DO UPDATE SET
    display_name = excluded.display_name,
    delimiter = excluded.delimiter,
    detected_role = excluded.detected_role,
    selectable = excluded.selectable,
    updated_at = CASE
        WHEN mail_folders.display_name = excluded.display_name
         AND mail_folders.delimiter = excluded.delimiter
         AND mail_folders.detected_role = excluded.detected_role
         AND mail_folders.selectable = excluded.selectable
        THEN mail_folders.updated_at
        ELSE excluded.updated_at
    END
RETURNING *;

-- name: ListMailFoldersForAccount :many
SELECT *
FROM mail_folders
WHERE workspace_id = sqlc.arg(workspace_id) AND mail_account_id = sqlc.arg(mail_account_id)
ORDER BY imap_name ASC;

-- name: DeleteMailFolder :exec
DELETE FROM mail_folders
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: SetMailFolderRole :exec
UPDATE mail_folders
SET role = sqlc.arg(role),
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) AND role <> sqlc.arg(role);

-- name: SetMailFolderStatusFingerprint :exec
UPDATE mail_folders
SET status_fingerprint = sqlc.arg(status_fingerprint)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: ListMailFolderRoleOverrides :many
SELECT o.role, o.folder_id
FROM mail_folder_role_overrides o
WHERE o.workspace_id = sqlc.arg(workspace_id) AND o.mail_account_id = sqlc.arg(mail_account_id)
ORDER BY o.role ASC;

-- name: DeleteMailFolderRoleOverrides :exec
DELETE FROM mail_folder_role_overrides
WHERE workspace_id = sqlc.arg(workspace_id) AND mail_account_id = sqlc.arg(mail_account_id);

-- name: InsertMailFolderRoleOverride :exec
INSERT INTO mail_folder_role_overrides (
    workspace_id, mail_account_id, role, folder_id, created_at, updated_at
) VALUES (
    sqlc.arg(workspace_id), sqlc.arg(mail_account_id), sqlc.arg(role), sqlc.narg(folder_id),
    sqlc.arg(created_at), sqlc.arg(updated_at)
);

-- name: ListMailMessageFlagStates :many
-- Local flag state for one folder generation, compared against the server's
-- FLAGS during an incremental sync.
SELECT id, uid, version, flags_json
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND folder_id = sqlc.arg(folder_id)
  AND uidvalidity = sqlc.arg(uidvalidity);

-- name: UpdateMailMessageServerFlags :execrows
-- Applies flags changed on another device. The version guard skips a row the
-- User changed in Outpost after the sync read it.
UPDATE mail_messages
SET flags_json = sqlc.arg(flags_json),
    is_read = sqlc.arg(is_read),
    is_flagged = sqlc.arg(is_flagged),
    is_answered = sqlc.arg(is_answered),
    is_draft = sqlc.arg(is_draft),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND version = sqlc.arg(version);

-- name: DeleteMailMessageByUID :execrows
DELETE FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND folder_id = sqlc.arg(folder_id)
  AND uidvalidity = sqlc.arg(uidvalidity)
  AND uid = sqlc.arg(uid);

-- name: ListPendingMailFlagWriteKeys :many
-- Dedupe keys of flag write-backs still waiting to reach the server; sync
-- leaves those messages' local flags alone.
SELECT CAST(dedupe_key AS TEXT) AS dedupe_key
FROM jobs
WHERE workspace_id = sqlc.arg(workspace_id)
  AND kind = 'mail.store_flags'
  AND status IN ('queued', 'running')
  AND dedupe_key IS NOT NULL;
