-- name: ListMailTriageMessagesByIDs :many
-- Messages a triage action names, with the role of the folder each is in.
SELECT sqlc.embed(m), f.role AS folder_role
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.id IN (sqlc.slice(ids));

-- name: ListMailTriageMessagesByThreads :many
-- Every message in the named conversations, newest first, with the role of
-- the folder each is in.
SELECT sqlc.embed(m), f.role AS folder_role
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.thread_id IN (sqlc.slice(thread_ids))
ORDER BY m.received_at DESC, m.id DESC;

-- name: NextMailPlaceholderUID :one
-- The lowest placeholder UID in a folder. A message moved in Outpost waits
-- under a negative UID and UIDVALIDITY 0 until the server names its new UID.
SELECT CAST(COALESCE(MIN(uid), 0) AS INTEGER) AS min_uid
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND folder_id = sqlc.arg(folder_id)
  AND uidvalidity = 0;

-- name: SetMailMessageLocation :execrows
-- Moves a message row to a new folder position, only if it is still where the
-- caller last saw it. Moving into a placeholder (uidvalidity = 0) saves the
-- message's known pre-move change counter so settleMove can keep guarding
-- queued flag writes across the move or restore it if the move fails.
UPDATE mail_messages
SET folder_id = sqlc.arg(folder_id),
    uidvalidity = sqlc.arg(uidvalidity),
    uid = sqlc.arg(uid),
    pinned_at = '',
    pre_move_modseq = CASE
        WHEN sqlc.arg(uidvalidity) = 0 THEN MAX(
            modseq,
            COALESCE((
                SELECT mf.highest_modseq
                FROM mail_folders mf
                WHERE mf.workspace_id = mail_messages.workspace_id
                  AND mf.id = sqlc.arg(from_folder_id)
            ), 0)
        )
        ELSE 0
    END,
    modseq = 0,
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE mail_messages.workspace_id = sqlc.arg(workspace_id)
  AND mail_messages.id = sqlc.arg(id)
  AND mail_messages.folder_id = sqlc.arg(from_folder_id)
  AND mail_messages.uidvalidity = sqlc.arg(from_uidvalidity)
  AND mail_messages.uid = sqlc.arg(from_uid);

-- name: SettleMailMessageMove :execrows
-- Moves a placeholder message row to its settled server position (or back to
-- its source on a failed move), recording the destination mod-sequence and
-- move hop history so queued flag writes keep their CONDSTORE guard.
UPDATE mail_messages
SET folder_id = sqlc.arg(folder_id),
    uidvalidity = sqlc.arg(uidvalidity),
    uid = sqlc.arg(uid),
    pinned_at = CASE WHEN folder_id <> sqlc.arg(folder_id) THEN '' ELSE pinned_at END,
    modseq = sqlc.arg(modseq),
    pre_move_modseq = 0,
    move_modseq_json = sqlc.arg(move_modseq_json),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE mail_messages.workspace_id = sqlc.arg(workspace_id)
  AND mail_messages.id = sqlc.arg(id)
  AND mail_messages.folder_id = sqlc.arg(from_folder_id)
  AND mail_messages.uidvalidity = sqlc.arg(from_uidvalidity)
  AND mail_messages.uid = sqlc.arg(from_uid);

-- name: GetMailMessageIDAt :one
SELECT id
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND folder_id = sqlc.arg(folder_id)
  AND uidvalidity = sqlc.arg(uidvalidity)
  AND uid = sqlc.arg(uid);

-- name: UpdateMailMessageLocalFlags :one
-- Commits a flag change the User made in Outpost.
UPDATE mail_messages
SET flags_json = sqlc.arg(flags_json),
    is_read = sqlc.arg(is_read),
    is_flagged = sqlc.arg(is_flagged),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
RETURNING *;

-- name: UpdateMailMessagePinnedAt :one
-- Sets or clears a message's Workspace-local pin timestamp. Never synced to IMAP.
UPDATE mail_messages
SET pinned_at = sqlc.arg(pinned_at),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
RETURNING *;

-- name: ListPendingMailFlagWrites :many
-- Flag write-backs still waiting to reach the server; sync leaves those
-- messages' local flags alone.
SELECT CAST(COALESCE(dedupe_key, '') AS TEXT) AS dedupe_key, payload_json
FROM jobs
WHERE workspace_id = sqlc.arg(workspace_id)
  AND kind = 'mail.store_flags'
  AND status IN ('queued', 'running');

-- name: ResetMailFolderSyncState :exec
-- Clears a folder's sync checkpoint so the next sync reconciles every message
-- and flag against the server. UIDVALIDITY stays, so a later change of UID
-- generation is still seen and the old generation's rows dropped.
UPDATE mail_folders
SET highest_modseq = 0,
    last_synced_uid = 0,
    status_fingerprint = ''
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: SetMailMessageModseq :exec
-- Remembers the mod-sequence of Outpost's own flag write, while the message is
-- still at the position the write named. It never moves backwards.
UPDATE mail_messages
SET modseq = MAX(modseq, CAST(sqlc.arg(modseq) AS INTEGER))
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND folder_id = sqlc.arg(folder_id)
  AND uidvalidity = sqlc.arg(uidvalidity)
  AND uid = sqlc.arg(uid);
