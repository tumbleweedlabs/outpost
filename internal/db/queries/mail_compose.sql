-- name: CreateMailDraft :one
INSERT INTO mail_drafts (
    id, workspace_id, mail_account_id, to_json, cc_json, bcc_json, subject, body_html,
    in_reply_to, references_json, source_message_id, source_kind, quote_html,
    version, created_at, updated_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id),
    sqlc.arg(to_json), sqlc.arg(cc_json), sqlc.arg(bcc_json), sqlc.arg(subject), sqlc.arg(body_html),
    sqlc.arg(in_reply_to), sqlc.arg(references_json), sqlc.arg(source_message_id), sqlc.arg(source_kind),
    sqlc.arg(quote_html), 1, sqlc.arg(created_at), sqlc.arg(updated_at)
)
RETURNING *;

-- name: RestoreMailDraft :one
-- Brings back a draft taken out of the Outbox under its old ID, one version
-- past the one that was sent, so a tab or request still holding that
-- version's ETag can't overwrite, discard or resend it.
INSERT INTO mail_drafts (
    id, workspace_id, mail_account_id, to_json, cc_json, bcc_json, subject, body_html,
    in_reply_to, references_json, source_message_id, source_kind, quote_html,
    version, created_at, updated_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id),
    sqlc.arg(to_json), sqlc.arg(cc_json), sqlc.arg(bcc_json), sqlc.arg(subject), sqlc.arg(body_html),
    sqlc.arg(in_reply_to), sqlc.arg(references_json), sqlc.arg(source_message_id), sqlc.arg(source_kind),
    sqlc.arg(quote_html), sqlc.arg(version), sqlc.arg(created_at), sqlc.arg(updated_at)
)
RETURNING *;

-- name: GetMailDraft :one
SELECT *
FROM mail_drafts
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: ListMailDrafts :many
SELECT *
FROM mail_drafts
WHERE workspace_id = sqlc.arg(workspace_id)
ORDER BY updated_at DESC, id DESC
LIMIT sqlc.arg(page_size);

-- name: UpdateMailDraft :one
UPDATE mail_drafts
SET mail_account_id = sqlc.arg(mail_account_id),
    to_json = sqlc.arg(to_json),
    cc_json = sqlc.arg(cc_json),
    bcc_json = sqlc.arg(bcc_json),
    subject = sqlc.arg(subject),
    body_html = sqlc.arg(body_html),
    quote_html = sqlc.arg(quote_html),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND version = sqlc.arg(version)
RETURNING *;

-- name: DeleteMailDraft :execrows
DELETE FROM mail_drafts
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: CreateMailOutbox :one
INSERT INTO mail_outbox (
    id, workspace_id, mail_account_id, draft_id, idempotency_key, message_id_header,
    subject, envelope_from, recipients_json, raw_message, draft_json,
    status, attempts, last_error, deliver_at, smtp_accepted_at, sent_copy_state,
    version, created_at, updated_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id), sqlc.arg(draft_id),
    sqlc.arg(idempotency_key), sqlc.arg(message_id_header),
    sqlc.arg(subject), sqlc.arg(envelope_from), sqlc.arg(recipients_json),
    sqlc.arg(raw_message), sqlc.arg(draft_json),
    'queued', 0, '', sqlc.arg(deliver_at), '', 'pending',
    1, sqlc.arg(created_at), sqlc.arg(updated_at)
)
RETURNING *;

-- name: GetMailOutbox :one
SELECT *
FROM mail_outbox
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: GetMailOutboxByIdempotencyKey :one
SELECT *
FROM mail_outbox
WHERE workspace_id = sqlc.arg(workspace_id)
  AND idempotency_key <> ''
  AND idempotency_key = sqlc.arg(idempotency_key);

-- name: GetLatestMailOutboxForDraft :one
SELECT *
FROM mail_outbox
WHERE workspace_id = sqlc.arg(workspace_id) AND draft_id = sqlc.arg(draft_id)
ORDER BY created_at DESC, id DESC
LIMIT 1;

-- name: ListMailOutbox :many
SELECT *
FROM mail_outbox
WHERE workspace_id = sqlc.arg(workspace_id) AND status <> 'sent'
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg(page_size);

-- name: MarkMailOutboxSending :one
UPDATE mail_outbox
SET status = 'sending',
    attempts = attempts + 1,
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND status IN ('queued', 'sending')
RETURNING *;

-- name: MarkMailOutboxAccepted :exec
UPDATE mail_outbox
SET smtp_accepted_at = sqlc.arg(smtp_accepted_at),
    last_error = '',
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) AND smtp_accepted_at = '';

-- name: MarkMailOutboxSent :exec
UPDATE mail_outbox
SET status = 'sent',
    sent_copy_state = sqlc.arg(sent_copy_state),
    last_error = sqlc.arg(last_error),
    raw_message = CAST(X'' AS BLOB),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: MarkMailOutboxRetry :exec
UPDATE mail_outbox
SET status = 'queued',
    last_error = sqlc.arg(last_error),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) AND status = 'sending';

-- name: MarkMailOutboxFailed :exec
UPDATE mail_outbox
SET status = 'failed',
    last_error = sqlc.arg(last_error),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) AND status IN ('queued', 'sending');

-- name: SentFolderHasMessageID :one
-- Whether a Sent folder already holds a message with this Message-ID at
-- another UID: the provider's own copy and the one Outpost appended.
SELECT EXISTS (
    SELECT 1
    FROM mail_messages m
    JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
    WHERE m.workspace_id = sqlc.arg(workspace_id)
      AND m.folder_id = sqlc.arg(folder_id)
      AND f.role = 'sent'
      AND m.message_id_header = sqlc.arg(message_id_header)
      AND NOT (m.uidvalidity = sqlc.arg(uidvalidity) AND m.uid = sqlc.arg(uid))
) AS found;

-- name: SendMailOutboxNow :one
UPDATE mail_outbox
SET deliver_at = sqlc.arg(now),
    version = version + 1,
    updated_at = sqlc.arg(now)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) AND status = 'queued' AND deliver_at > sqlc.arg(now)
RETURNING *;

-- name: RequeueFailedMailOutbox :one
UPDATE mail_outbox
SET status = 'queued',
    last_error = '',
    deliver_at = sqlc.arg(now),
    version = version + 1,
    updated_at = sqlc.arg(now)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) AND status = 'failed' AND smtp_accepted_at = ''
RETURNING *;

-- name: DeleteUnsentMailOutbox :one
DELETE FROM mail_outbox
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id)
  AND status IN ('queued', 'failed') AND smtp_accepted_at = ''
RETURNING *;
