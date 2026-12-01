-- Local copies of IMAP mail: the per-account window of prefetched bodies,
-- on-demand body downloads, and the per-Workspace blob cache limit.

-- name: GetMailBlob :one
SELECT *
FROM mail_blobs
WHERE workspace_id = sqlc.arg(workspace_id) AND sha256 = sqlc.arg(sha256);

-- name: SumUnpinnedMailBlobBytes :one
SELECT CAST(coalesce(sum(compressed_bytes), 0) AS INTEGER) AS total
FROM mail_blobs
WHERE workspace_id = sqlc.arg(workspace_id) AND pinned = 0;

-- name: ListEvictableMailBlobs :many
SELECT sha256, compressed_bytes
FROM mail_blobs
WHERE workspace_id = sqlc.arg(workspace_id) AND pinned = 0
ORDER BY last_accessed_at ASC, created_at ASC, sha256 ASC
LIMIT sqlc.arg(page_size);

-- name: DeleteUnpinnedMailBlob :execrows
DELETE FROM mail_blobs
WHERE workspace_id = sqlc.arg(workspace_id) AND sha256 = sqlc.arg(sha256) AND pinned = 0;

-- name: SetMailBlobPinned :execrows
UPDATE mail_blobs
SET pinned = sqlc.arg(pinned)
WHERE workspace_id = sqlc.arg(workspace_id) AND sha256 = sqlc.arg(sha256);

-- name: ListMailMessagesNeedingBody :many
-- The newest messages of an account, inside its local-copy window, whose
-- body has not been downloaded yet. Only messages of the folder's current
-- UIDVALIDITY can be fetched by UID. Messages over the blob size cap are
-- never stored, so they are left out rather than downloaded every run.
-- Evicted bodies keep body_fetched = 1 and download again only when opened.
SELECT m.id, m.folder_id, f.imap_name AS folder_imap_name, m.uidvalidity, m.uid, m.received_at
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.mail_account_id = sqlc.arg(mail_account_id)
  AND m.body_fetched = 0
  AND m.received_at >= sqlc.arg(received_since)
  AND m.size_bytes <= sqlc.arg(max_size_bytes)
  AND m.uidvalidity = f.uidvalidity
  AND f.selectable = 1
ORDER BY m.received_at DESC, m.id DESC
LIMIT sqlc.arg(page_size);

-- name: SetMailMessageBody :execrows
-- Stores a downloaded body on a message, unless the message was replaced
-- (a new UIDVALIDITY) while the body was downloading.
UPDATE mail_messages
SET snippet = sqlc.arg(snippet),
    text_body = sqlc.arg(text_body),
    has_html = sqlc.arg(has_html),
    has_attachments = sqlc.arg(has_attachments),
    attachments_json = sqlc.arg(attachments_json),
    raw_blob_sha256 = sqlc.arg(raw_blob_sha256),
    body_fetched = 1,
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND uidvalidity = sqlc.arg(uidvalidity)
  AND uid = sqlc.arg(uid);

-- name: FindMailMessageIDByHeaderMatch :one
-- Hands a message's ID on across a UIDVALIDITY change when only its headers
-- were downloaded, matching on Message-ID and size instead of the body.
SELECT id
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND folder_id = sqlc.arg(folder_id)
  AND message_id_header <> ''
  AND message_id_header = sqlc.arg(message_id_header)
  AND size_bytes = sqlc.arg(size_bytes)
  AND uidvalidity <> sqlc.arg(uidvalidity)
LIMIT 1;
