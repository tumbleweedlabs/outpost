-- Queries for creating, renaming and deleting Mail folders on the server.

-- name: RenameMailFolder :exec
-- Gives one folder its new server name after an IMAP RENAME. The row keeps
-- its ID, UIDVALIDITY and messages.
UPDATE mail_folders
SET imap_name = sqlc.arg(imap_name),
    display_name = sqlc.arg(display_name),
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: RenameMailFolderDescendants :many
-- Moves every folder under a renamed one to the new name, as the server
-- renames inferior mailboxes with their parent (RFC 3501 6.3.5).
UPDATE mail_folders
SET imap_name = sqlc.arg(new_prefix) || substr(imap_name, length(CAST(sqlc.arg(old_prefix) AS TEXT)) + 1),
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND substr(imap_name, 1, length(CAST(sqlc.arg(old_prefix) AS TEXT))) = CAST(sqlc.arg(old_prefix) AS TEXT)
RETURNING id;

-- name: CountMailFolderPlaceholders :one
-- Messages still on their way into a folder (a move job's placeholders).
SELECT COUNT(*)
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND folder_id = sqlc.arg(folder_id)
  AND uidvalidity = 0;

-- name: ListMailMessagesInFolderForEmpty :many
-- Every message currently in a folder, ordered by UID generation and UID,
-- so emptying Trash or Spam snapshots them deterministically.
SELECT *
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND folder_id = sqlc.arg(folder_id)
ORDER BY uidvalidity ASC, uid ASC, id ASC;
