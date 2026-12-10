-- +goose Up
-- Link reply and forward drafts to their conversation thread_id so open
-- conversations can render saved drafts in-thread without scanning headers.
ALTER TABLE mail_drafts ADD COLUMN thread_id TEXT NOT NULL DEFAULT '';

CREATE INDEX idx_mail_drafts_thread
    ON mail_drafts (workspace_id, mail_account_id, thread_id);

CREATE INDEX idx_mail_drafts_ws_thread
    ON mail_drafts (workspace_id, thread_id)
    WHERE thread_id <> '';

-- Backfill thread_id for existing reply and forward drafts.
-- 1. Direct match via source_message_id (covers replies and forwards whose
--    source message is still present).
UPDATE mail_drafts
SET thread_id = COALESCE(
    (
        SELECT COALESCE(a.thread_id, m.thread_id)
        FROM mail_messages m
        LEFT JOIN mail_thread_aliases a
            ON a.workspace_id = m.workspace_id
           AND a.old_thread_id = m.thread_id
        WHERE m.workspace_id = mail_drafts.workspace_id
          AND m.id = mail_drafts.source_message_id
          AND m.thread_id <> ''
        LIMIT 1
    ),
    ''
)
WHERE source_message_id <> ''
  AND thread_id = '';

-- 2a. Match via in_reply_to directly against mail_messages.message_id_header
--     using idx_mail_messages_account_msgid.
UPDATE mail_drafts
SET thread_id = COALESCE(
    (
        SELECT COALESCE(a.thread_id, m.thread_id)
        FROM mail_messages m
        JOIN mail_folders f
            ON f.id = m.folder_id
           AND f.workspace_id = m.workspace_id
        LEFT JOIN mail_thread_aliases a
            ON a.workspace_id = m.workspace_id
           AND a.old_thread_id = m.thread_id
        WHERE m.workspace_id = mail_drafts.workspace_id
          AND m.mail_account_id = mail_drafts.mail_account_id
          AND m.message_id_header IN (
              trim(trim(trim(mail_drafts.in_reply_to), '<>')),
              '<' || trim(trim(trim(mail_drafts.in_reply_to), '<>')) || '>'
          )
          AND m.thread_id <> ''
          AND m.is_draft = 0
          AND f.role <> 'drafts'
        ORDER BY CASE WHEN f.role IN ('trash', 'spam') THEN 1 ELSE 0 END ASC,
                 m.received_at DESC, m.id DESC
        LIMIT 1
    ),
    ''
)
WHERE trim(trim(trim(in_reply_to), '<>')) <> ''
  AND thread_id = '';

-- 2b. Fallback match via in_reply_to against mail_message_refs using
--     idx_mail_message_refs_account_ref (when the direct parent was deleted).
UPDATE mail_drafts
SET thread_id = COALESCE(
    (
        SELECT COALESCE(a.thread_id, m.thread_id)
        FROM mail_message_refs r
        JOIN mail_messages m
            ON m.id = r.message_id
           AND m.workspace_id = r.workspace_id
        JOIN mail_folders f
            ON f.id = m.folder_id
           AND f.workspace_id = m.workspace_id
        LEFT JOIN mail_thread_aliases a
            ON a.workspace_id = m.workspace_id
           AND a.old_thread_id = m.thread_id
        WHERE r.workspace_id = mail_drafts.workspace_id
          AND r.mail_account_id = mail_drafts.mail_account_id
          AND r.ref = trim(trim(trim(mail_drafts.in_reply_to), '<>'))
          AND m.thread_id <> ''
          AND m.is_draft = 0
          AND f.role <> 'drafts'
        ORDER BY CASE WHEN f.role IN ('trash', 'spam') THEN 1 ELSE 0 END ASC,
                 m.received_at DESC, m.id DESC
        LIMIT 1
    ),
    ''
)
WHERE trim(trim(trim(in_reply_to), '<>')) <> ''
  AND thread_id = '';

-- 3a. Match via references_json (nearest ancestor first) against
--     mail_messages.message_id_header using idx_mail_messages_account_msgid.
UPDATE mail_drafts
SET thread_id = COALESCE(
    (
        SELECT COALESCE(a.thread_id, m.thread_id)
        FROM json_each(mail_drafts.references_json) AS ref_item
        JOIN mail_messages m
            ON m.workspace_id = mail_drafts.workspace_id
           AND m.mail_account_id = mail_drafts.mail_account_id
           AND m.message_id_header IN (
               trim(trim(trim(CAST(ref_item.value AS TEXT)), '<>')),
               '<' || trim(trim(trim(CAST(ref_item.value AS TEXT)), '<>')) || '>'
           )
           AND m.thread_id <> ''
           AND m.is_draft = 0
        JOIN mail_folders f
            ON f.id = m.folder_id
           AND f.workspace_id = m.workspace_id
           AND f.role <> 'drafts'
        LEFT JOIN mail_thread_aliases a
            ON a.workspace_id = m.workspace_id
           AND a.old_thread_id = m.thread_id
        WHERE typeof(ref_item.value) = 'text'
          AND trim(trim(trim(CAST(ref_item.value AS TEXT)), '<>')) <> ''
        ORDER BY ref_item.key DESC,
                 CASE WHEN f.role IN ('trash', 'spam') THEN 1 ELSE 0 END ASC,
                 m.received_at DESC, m.id DESC
        LIMIT 1
    ),
    ''
)
WHERE json_valid(references_json)
  AND json_type(references_json) = 'array'
  AND references_json <> '[]'
  AND thread_id = '';

-- 3b. Fallback match via references_json (nearest ancestor first) against
--     mail_message_refs using idx_mail_message_refs_account_ref.
UPDATE mail_drafts
SET thread_id = COALESCE(
    (
        SELECT COALESCE(a.thread_id, m.thread_id)
        FROM json_each(mail_drafts.references_json) AS ref_item
        JOIN mail_message_refs r
            ON r.workspace_id = mail_drafts.workspace_id
           AND r.mail_account_id = mail_drafts.mail_account_id
           AND r.ref = trim(trim(trim(CAST(ref_item.value AS TEXT)), '<>'))
        JOIN mail_messages m
            ON m.id = r.message_id
           AND m.workspace_id = r.workspace_id
           AND m.thread_id <> ''
           AND m.is_draft = 0
        JOIN mail_folders f
            ON f.id = m.folder_id
           AND f.workspace_id = m.workspace_id
           AND f.role <> 'drafts'
        LEFT JOIN mail_thread_aliases a
            ON a.workspace_id = m.workspace_id
           AND a.old_thread_id = m.thread_id
        WHERE typeof(ref_item.value) = 'text'
          AND trim(trim(trim(CAST(ref_item.value AS TEXT)), '<>')) <> ''
        ORDER BY ref_item.key DESC,
                 CASE WHEN f.role IN ('trash', 'spam') THEN 1 ELSE 0 END ASC,
                 m.received_at DESC, m.id DESC
        LIMIT 1
    ),
    ''
)
WHERE json_valid(references_json)
  AND json_type(references_json) = 'array'
  AND references_json <> '[]'
  AND thread_id = '';

-- +goose Down
DROP INDEX idx_mail_drafts_ws_thread;
DROP INDEX idx_mail_drafts_thread;
ALTER TABLE mail_drafts DROP COLUMN thread_id;
