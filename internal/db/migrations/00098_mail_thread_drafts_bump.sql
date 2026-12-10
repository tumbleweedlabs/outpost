-- +goose Up
-- Track the latest edit time of any saved draft linked to a conversation on the
-- newest non-draft message per non-draft/non-hidden folder, and fold it into
-- the stored sort_at column so threads with saved drafts bump in Inbox, All
-- Inboxes, and flat lists while preserving keyset cursors and indexes.
ALTER TABLE mail_messages ADD COLUMN draft_bumped_at TEXT NOT NULL DEFAULT '';

-- Backfill draft_bumped_at and sort_at from existing thread-linked drafts
-- (both Outpost mail_drafts rows with thread_id <> '' and unowned remote
-- mail_messages rows in RoleDrafts folders). Ownership predicate matches
-- unownedRemoteDraftWhere in internal/mail/draft_sync.go and
-- GetMailThreadLatestDraftAt in internal/db/queries/mail_threads.sql.
WITH thread_max_draft AS (
    SELECT workspace_id, canonical_thread_id AS thread_id, MAX(draft_at) AS max_draft_at
    FROM (
        SELECT d.workspace_id,
               COALESCE(a.thread_id, d.thread_id) AS canonical_thread_id,
               d.updated_at AS draft_at
        FROM mail_drafts d
        LEFT JOIN mail_thread_aliases a
            ON a.workspace_id = d.workspace_id
           AND a.old_thread_id = d.thread_id
        WHERE d.thread_id <> ''
        UNION ALL
        SELECT m.workspace_id,
               COALESCE(a.thread_id, m.thread_id) AS canonical_thread_id,
               m.received_at AS draft_at
        FROM mail_messages m
        JOIN mail_folders f
            ON f.id = m.folder_id
           AND f.workspace_id = m.workspace_id
        LEFT JOIN mail_thread_aliases a
            ON a.workspace_id = m.workspace_id
           AND a.old_thread_id = m.thread_id
        WHERE f.role = 'drafts'
          AND m.thread_id <> ''
          AND NOT EXISTS (
              SELECT 1 FROM mail_drafts d
              WHERE d.workspace_id = m.workspace_id
                AND (
                    (d.remote_account_id = m.mail_account_id AND d.remote_folder_name = f.imap_name AND d.remote_uid > 0 AND d.remote_uidvalidity = m.uidvalidity AND d.remote_uid = m.uid)
                    OR (m.message_id_header <> '' AND d.remote_account_id = m.mail_account_id AND d.remote_message_id = m.message_id_header AND (d.remote_uid = 0 OR d.remote_uidvalidity <> m.uidvalidity))
                    OR (m.message_id_header <> '' AND d.mail_account_id = m.mail_account_id AND d.pending_sync_message_id = m.message_id_header)
                )
          )
          AND NOT EXISTS (
              SELECT 1 FROM mail_outbox o
              WHERE o.workspace_id = m.workspace_id
                AND o.status <> 'sent'
                AND (
                    (o.remote_draft_account_id = m.mail_account_id AND o.remote_draft_folder = f.imap_name AND o.remote_draft_uid > 0 AND o.remote_draft_uidvalidity = m.uidvalidity AND o.remote_draft_uid = m.uid)
                    OR (m.message_id_header <> '' AND o.remote_draft_account_id = m.mail_account_id AND o.remote_draft_message_id = m.message_id_header AND (o.remote_draft_uid = 0 OR o.remote_draft_uidvalidity <> m.uidvalidity))
                    OR (m.message_id_header <> '' AND o.mail_account_id = m.mail_account_id AND o.remote_draft_pending_message_id = m.message_id_header)
                )
          )
          AND NOT EXISTS (
              SELECT 1 FROM mail_draft_remote_deletes rd
              WHERE rd.workspace_id = m.workspace_id
                AND rd.mail_account_id = m.mail_account_id
                AND rd.folder_name = f.imap_name
                AND (
                    (rd.uid > 0 AND rd.uidvalidity = m.uidvalidity AND rd.uid = m.uid)
                    OR (m.message_id_header <> '' AND rd.message_id_header = m.message_id_header)
                )
          )
    )
    GROUP BY workspace_id, canonical_thread_id
)
UPDATE mail_messages
SET draft_bumped_at = (
        SELECT t.max_draft_at
        FROM thread_max_draft t
        WHERE t.workspace_id = mail_messages.workspace_id
          AND t.thread_id = mail_messages.thread_id
    ),
    sort_at = max(
        received_at,
        COALESCE(resurfaced_at, ''),
        (
            SELECT t.max_draft_at
            FROM thread_max_draft t
            WHERE t.workspace_id = mail_messages.workspace_id
              AND t.thread_id = mail_messages.thread_id
        )
    )
WHERE mail_messages.thread_id <> ''
  AND mail_messages.is_draft = 0
  AND EXISTS (
      SELECT 1 FROM thread_max_draft t
      WHERE t.workspace_id = mail_messages.workspace_id
        AND t.thread_id = mail_messages.thread_id
  )
  AND EXISTS (
      SELECT 1 FROM mail_folders f
      WHERE f.id = mail_messages.folder_id
        AND f.workspace_id = mail_messages.workspace_id
        AND f.role NOT IN ('drafts', 'trash', 'spam', 'sent')
  )
  AND NOT EXISTS (
      SELECT 1 FROM mail_messages n
      WHERE n.workspace_id = mail_messages.workspace_id
        AND n.folder_id = mail_messages.folder_id
        AND n.thread_id = mail_messages.thread_id
        AND n.is_draft = 0
        AND (
            max(n.received_at, COALESCE(n.resurfaced_at, '')) > max(mail_messages.received_at, COALESCE(mail_messages.resurfaced_at, ''))
            OR (
                max(n.received_at, COALESCE(n.resurfaced_at, '')) = max(mail_messages.received_at, COALESCE(mail_messages.resurfaced_at, ''))
                AND n.id > mail_messages.id
            )
        )
  );

-- +goose Down
UPDATE mail_messages
SET sort_at = max(received_at, COALESCE(resurfaced_at, ''))
WHERE draft_bumped_at <> '';

ALTER TABLE mail_messages DROP COLUMN draft_bumped_at;
