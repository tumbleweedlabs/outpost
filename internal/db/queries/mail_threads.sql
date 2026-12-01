-- Conversations (threads) of Mail messages. See internal/mail/threading.

-- name: InsertMailMessageRef :exec
INSERT INTO mail_message_refs (message_id, workspace_id, mail_account_id, ref)
VALUES (sqlc.arg(message_id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id), sqlc.arg(ref))
ON CONFLICT DO NOTHING;

-- name: ListMailMessageIDsByRefs :many
SELECT DISTINCT message_id
FROM mail_message_refs
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND ref IN (sqlc.slice(refs));

-- name: ListMailThreadingRowsByIDs :many
SELECT id, thread_id, message_id_header, in_reply_to, references_json, received_at
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND id IN (sqlc.slice(ids));

-- name: ListMailThreadingRowsByThreads :many
SELECT id, thread_id, message_id_header, in_reply_to, references_json, received_at
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND thread_id IN (sqlc.slice(thread_ids));

-- name: ListMailThreadingRowsForAccount :many
SELECT id, thread_id, message_id_header, in_reply_to, references_json, received_at
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id);

-- name: CountMailThreadMessages :one
SELECT count(*)
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND thread_id IN (sqlc.slice(thread_ids));

-- name: SetMailMessageThreadID :exec
UPDATE mail_messages
SET thread_id = sqlc.arg(thread_id),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND thread_id <> sqlc.arg(thread_id);

-- name: MailThreadBackfillPending :one
SELECT EXISTS (
    SELECT 1 FROM mail_thread_backfill
    WHERE workspace_id = sqlc.arg(workspace_id) AND mail_account_id = sqlc.arg(mail_account_id)
) AS pending;

-- name: DeleteMailThreadBackfill :exec
DELETE FROM mail_thread_backfill
WHERE workspace_id = sqlc.arg(workspace_id) AND mail_account_id = sqlc.arg(mail_account_id);

-- name: ListMailConversationHeads :many
-- One row per conversation in a folder or view: the conversation's newest
-- message there. Keyset pagination runs over (received_at, id) of that message.
SELECT m.*
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND (sqlc.arg(account_id) = '' OR m.mail_account_id = sqlc.arg(account_id))
  AND (sqlc.arg(folder_id) = '' OR m.folder_id = sqlc.arg(folder_id))
  AND (
      sqlc.arg(view_filter) = ''
      OR (sqlc.arg(view_filter) = 'all_inboxes' AND f.role = 'inbox')
      OR (sqlc.arg(view_filter) = 'flagged' AND m.is_flagged = 1)
      OR (sqlc.arg(view_filter) = 'all_mail' AND f.role NOT IN ('trash', 'spam'))
  )
  AND (
      sqlc.arg(cursor_received_at) = ''
      OR m.received_at < sqlc.arg(cursor_received_at)
      OR (m.received_at = sqlc.arg(cursor_received_at) AND m.id < sqlc.arg(cursor_id))
  )
  AND NOT EXISTS (
      SELECT 1
      FROM mail_messages n
      JOIN mail_folders nf ON nf.id = n.folder_id AND nf.workspace_id = n.workspace_id
      WHERE n.workspace_id = m.workspace_id
        AND m.thread_id <> ''
        AND n.thread_id = m.thread_id
        AND (n.received_at > m.received_at OR (n.received_at = m.received_at AND n.id > m.id))
        AND (sqlc.arg(account_id) = '' OR n.mail_account_id = sqlc.arg(account_id))
        AND (sqlc.arg(folder_id) = '' OR n.folder_id = sqlc.arg(folder_id))
        AND (
            sqlc.arg(view_filter) = ''
            OR (sqlc.arg(view_filter) = 'all_inboxes' AND nf.role = 'inbox')
            OR (sqlc.arg(view_filter) = 'flagged' AND n.is_flagged = 1)
            OR (sqlc.arg(view_filter) = 'all_mail' AND nf.role NOT IN ('trash', 'spam'))
        )
  )
ORDER BY m.received_at DESC, m.id DESC
LIMIT sqlc.arg(page_size);

-- name: ListMailConversationMessages :many
-- Every stored copy of every message in the given conversations, newest first.
-- Copies in Trash or Spam are left out unless include_hidden is set (when the
-- User is looking at Trash or Spam itself).
SELECT sqlc.embed(m), f.role AS folder_role
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.thread_id IN (sqlc.slice(thread_ids))
  AND (sqlc.arg(include_hidden) = 1 OR f.role NOT IN ('trash', 'spam'))
ORDER BY m.received_at DESC, m.id DESC;

-- name: ListMailConversationStats :many
-- The few columns a conversation row needs from each message, oldest first,
-- with the same Trash and Spam rule as ListMailConversationMessages.
SELECT m.id, m.thread_id, m.message_id_header, m.subject, m.from_name, m.from_address,
       m.is_read, m.is_flagged, m.has_attachments, m.received_at
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.thread_id IN (sqlc.slice(thread_ids))
  AND (sqlc.arg(include_hidden) = 1 OR f.role NOT IN ('trash', 'spam'))
ORDER BY m.received_at ASC, m.id ASC;
