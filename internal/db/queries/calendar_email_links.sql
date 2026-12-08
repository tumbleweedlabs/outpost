-- name: UpsertCalendarEventEmailLink :exec
INSERT INTO calendar_event_email_links (
    event_id,
    workspace_id,
    message_id,
    mail_account_id,
    message_id_header,
    subject,
    sender,
    sent_at,
    created_at,
    updated_at
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (event_id) DO UPDATE SET
    message_id = excluded.message_id,
    mail_account_id = excluded.mail_account_id,
    message_id_header = excluded.message_id_header,
    subject = excluded.subject,
    sender = excluded.sender,
    sent_at = excluded.sent_at,
    updated_at = excluded.updated_at
WHERE calendar_event_email_links.workspace_id = excluded.workspace_id;

-- name: GetCalendarEventEmailLink :one
SELECT *
FROM calendar_event_email_links
WHERE workspace_id = ? AND event_id = ?;

-- name: DeleteCalendarEventEmailLink :exec
DELETE FROM calendar_event_email_links
WHERE workspace_id = ? AND event_id = ?;

-- name: TouchCalendarEventVersion :one
UPDATE calendar_events
SET version = version + 1
WHERE workspace_id = ? AND id = ?
RETURNING *;

-- name: GetCalendarLinkMailMessageByID :one
SELECT m.id,
       m.mail_account_id,
       m.folder_id,
       m.thread_id,
       m.message_id_header,
       m.subject,
       m.from_name,
       m.from_address,
       m.sent_at,
       m.received_at,
       f.role AS folder_role
FROM mail_messages m
JOIN mail_folders f ON f.workspace_id = m.workspace_id AND f.id = m.folder_id
WHERE m.workspace_id = ? AND m.id = ?;

-- name: FindCalendarLinkMailMessagesByMessageID :many
SELECT m.id,
       m.mail_account_id,
       m.folder_id,
       m.thread_id,
       m.message_id_header,
       m.subject,
       m.from_name,
       m.from_address,
       m.sent_at,
       m.received_at,
       f.role AS folder_role
FROM mail_messages m
JOIN mail_folders f ON f.workspace_id = m.workspace_id AND f.id = m.folder_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.message_id_header <> ''
  AND m.message_id_header = sqlc.arg(message_id_header)
ORDER BY
    CASE WHEN f.role = 'trash' THEN 1 ELSE 0 END ASC,
    CASE WHEN f.role = 'spam' THEN 1 ELSE 0 END ASC,
    m.received_at DESC,
    m.id DESC;
