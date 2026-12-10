-- Snooze: conversations waiting in a Snoozed folder until wake_at.

-- name: GetMailSnoozeByThread :one
SELECT *
FROM mail_snoozes
WHERE workspace_id = sqlc.arg(workspace_id) AND thread_id = sqlc.arg(thread_id);

-- name: GetMailSnooze :one
SELECT *
FROM mail_snoozes
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: UpsertMailSnooze :one
-- Snoozes a conversation, or changes when it wakes. A change keeps the row's
-- ID and creation time.
INSERT INTO mail_snoozes (id, workspace_id, mail_account_id, thread_id, wake_at, created_at, updated_at)
VALUES (sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id), sqlc.arg(thread_id),
        sqlc.arg(wake_at), sqlc.arg(created_at), sqlc.arg(updated_at))
ON CONFLICT (workspace_id, thread_id) DO UPDATE SET
    wake_at = excluded.wake_at,
    updated_at = excluded.updated_at
RETURNING *;

-- name: SetMailSnoozeWakeAt :exec
UPDATE mail_snoozes
SET wake_at = sqlc.arg(wake_at), updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: DeleteMailSnooze :exec
DELETE FROM mail_snoozes
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: ListMailSnoozesByThreads :many
SELECT *
FROM mail_snoozes
WHERE workspace_id = sqlc.arg(workspace_id)
  AND thread_id IN (sqlc.slice(thread_ids));

-- name: ListMailSnoozedThreads :many
-- The conversations among thread_ids with a message in a Snoozed folder, and
-- the Mail Account each belongs to.
SELECT DISTINCT m.thread_id, m.mail_account_id
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.thread_id IN (sqlc.slice(thread_ids))
  AND f.role = 'snoozed';

-- name: ListMailSnoozesWokenByMessages :many
-- Snoozed conversations that the given newly stored messages joined, where
-- the message arrived after the conversation was snoozed. Servers give
-- arrival times to the second, so a reply in the same second as the snooze
-- counts.
SELECT DISTINCT s.*
FROM mail_snoozes s
JOIN mail_messages m ON m.workspace_id = s.workspace_id AND m.thread_id = s.thread_id
WHERE s.workspace_id = sqlc.arg(workspace_id)
  AND m.id IN (sqlc.slice(message_ids))
  AND m.received_at >= substr(s.created_at, 1, 19) || '.000000Z';

-- name: RepointMailSnoozes :exec
-- A snoozed conversation that merged into another follows it. When both
-- were snoozed the one already on the target stays.
UPDATE OR IGNORE mail_snoozes
SET thread_id = sqlc.arg(new_thread_id)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND thread_id = sqlc.arg(old_thread_id);

-- name: DeleteMailSnoozeByThread :exec
DELETE FROM mail_snoozes
WHERE workspace_id = sqlc.arg(workspace_id) AND thread_id = sqlc.arg(thread_id);

-- name: CountMailSnoozedMail :one
-- What the Snoozed view lists: messages in every Snoozed folder, and the
-- conversations among them.
SELECT count(*) AS message_count,
       count(DISTINCT CASE WHEN m.thread_id = '' THEN m.id ELSE m.thread_id END) AS conversation_count
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND f.role = 'snoozed';

-- name: SetMailMessageResurfaced :one
-- Stamps a message that came back from Snooze so it sorts to the top.
UPDATE mail_messages
SET resurfaced_at = sqlc.arg(resurfaced_at),
    sort_at = max(received_at, COALESCE(sqlc.arg(resurfaced_at), ''), COALESCE(draft_bumped_at, '')),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id)
RETURNING *;

-- name: ListPendingMailMoves :many
-- Move and delete jobs that have not finished. Their messages are still at
-- the source on the server, and sync must not store them there again.
SELECT payload_json
FROM jobs
WHERE workspace_id = sqlc.arg(workspace_id)
  AND kind IN ('mail.move_messages', 'mail.delete_messages')
  AND status IN ('queued', 'running');
