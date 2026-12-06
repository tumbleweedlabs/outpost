-- Unified views: lists that read mail from every Mail Account of a Workspace.
-- Each list is newest first and keyset-paginated on (sort_at, id), which
-- is unique across accounts, so a page never skips or repeats a row when
-- accounts interleave. Every query takes a "before" bound; the first page
-- passes a bound above every row.

-- name: ListMailUnifiedFolders :many
-- The folders a role-based view (All Inboxes, Drafts, Sent) reads: the folder
-- holding that role in each Mail Account. With all_inboxes_only set, accounts
-- left out of All Inboxes are skipped.
SELECT f.id
FROM mail_folders f
JOIN mail_accounts a ON a.id = f.mail_account_id AND a.workspace_id = f.workspace_id
WHERE f.workspace_id = sqlc.arg(workspace_id)
  AND f.role = sqlc.arg(role)
  AND (sqlc.arg(account_id) = '' OR f.mail_account_id = sqlc.arg(account_id))
  AND (sqlc.arg(all_inboxes_only) = 0 OR a.include_in_all_inboxes = 1)
ORDER BY f.id;

-- name: ListMailFolderMessagesBefore :many
-- One folder's messages older than the bound, on idx_mail_messages_folder_sort.
SELECT m.*
FROM mail_messages m
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.folder_id = sqlc.arg(folder_id)
  AND (m.sort_at, m.id) < (sqlc.arg(before_sort_at), sqlc.arg(before_id))
ORDER BY m.sort_at DESC, m.id DESC
LIMIT sqlc.arg(page_size);

-- name: ListMailFolderMessagesPinnedBefore :many
-- One folder's messages, pinned first (newest pin first), then newest by
-- (sort_at, id), older than the bound, on idx_mail_messages_folder_pin_sort.
SELECT m.*
FROM mail_messages m
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.folder_id = sqlc.arg(folder_id)
  AND (m.pinned_at, m.sort_at, m.id) < (sqlc.arg(before_pinned_at), sqlc.arg(before_sort_at), sqlc.arg(before_id))
ORDER BY m.pinned_at DESC, m.sort_at DESC, m.id DESC
LIMIT sqlc.arg(page_size);

-- name: ListMailFolderConversationHeadsBefore :many
-- One row per conversation in one folder, at the conversation's newest message
-- there, older than the bound. A conversation never spans Mail Accounts, so
-- merging these per-folder lists gives a role-based view's conversations.
SELECT m.*
FROM mail_messages m
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.folder_id = sqlc.arg(folder_id)
  AND (m.sort_at, m.id) < (sqlc.arg(before_sort_at), sqlc.arg(before_id))
  AND NOT EXISTS (
      SELECT 1
      FROM mail_messages n
      WHERE n.workspace_id = m.workspace_id
        AND m.thread_id <> ''
        AND n.thread_id = m.thread_id
        AND n.folder_id = m.folder_id
        AND (n.sort_at, n.id) > (m.sort_at, m.id)
  )
ORDER BY m.sort_at DESC, m.id DESC
LIMIT sqlc.arg(page_size);

-- name: ListMailFolderPinnedConversationHeadsBefore :many
-- Pinned conversations with a message in folder_id, ordered newest pin first
-- by (conv_pinned_at DESC, head.sort_at DESC, head.id DESC). A conversation
-- counts as pinned when any non-Trash/Spam message in it is pinned.
WITH pinned_threads AS (
    SELECT p.thread_id, MAX(p.pinned_at) AS conv_pinned_at
    FROM mail_messages p
    JOIN mail_folders pf ON pf.id = p.folder_id AND pf.workspace_id = p.workspace_id
    WHERE p.workspace_id = sqlc.arg(workspace_id)
      AND p.pinned_at <> ''
      AND p.thread_id <> ''
      AND pf.role NOT IN ('trash', 'spam')
    GROUP BY p.thread_id
),
candidates AS (
    SELECT m.id AS head_id, pinned_threads.conv_pinned_at
    FROM pinned_threads
    JOIN mail_messages AS m
      ON m.workspace_id = sqlc.arg(workspace_id)
     AND m.folder_id = sqlc.arg(folder_id)
     AND m.thread_id = pinned_threads.thread_id
    WHERE NOT EXISTS (
        SELECT 1
        FROM mail_messages n
        WHERE n.workspace_id = m.workspace_id
          AND n.folder_id = m.folder_id
          AND n.thread_id = m.thread_id
          AND (n.sort_at, n.id) > (m.sort_at, m.id)
    )
    UNION ALL
    SELECT m.id AS head_id, m.pinned_at AS conv_pinned_at
    FROM mail_messages AS m
    WHERE m.workspace_id = sqlc.arg(workspace_id)
      AND m.folder_id = sqlc.arg(folder_id)
      AND m.thread_id = ''
      AND m.pinned_at <> ''
)
SELECT sqlc.embed(m), CAST(candidates.conv_pinned_at AS TEXT) AS conv_pinned_at
FROM candidates
JOIN mail_messages AS m
  ON m.workspace_id = sqlc.arg(workspace_id)
 AND m.id = candidates.head_id
WHERE (
    CAST(candidates.conv_pinned_at AS TEXT) < CAST(sqlc.arg(before_pinned_at) AS TEXT)
    OR (
        CAST(candidates.conv_pinned_at AS TEXT) = CAST(sqlc.arg(before_pinned_at) AS TEXT)
        AND (m.sort_at, m.id) < (sqlc.arg(before_sort_at), sqlc.arg(before_id))
    )
)
ORDER BY candidates.conv_pinned_at DESC, m.sort_at DESC, m.id DESC
LIMIT sqlc.arg(page_size);

-- name: ListMailFolderUnpinnedConversationHeadsBefore :many
-- Unpinned conversations in one folder, at the conversation's newest message
-- there, older than the bound. Excludes any conversation that has a pinned
-- message outside Trash and Spam.
SELECT m.*
FROM mail_messages m
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.folder_id = sqlc.arg(folder_id)
  AND (m.sort_at, m.id) < (sqlc.arg(before_sort_at), sqlc.arg(before_id))
  AND (
      (m.thread_id = '' AND m.pinned_at = '')
      OR (
          m.thread_id <> ''
          AND NOT EXISTS (
              SELECT 1
              FROM mail_messages p
              JOIN mail_folders pf ON pf.id = p.folder_id AND pf.workspace_id = p.workspace_id
              WHERE p.workspace_id = m.workspace_id
                AND p.thread_id = m.thread_id
                AND p.pinned_at <> ''
                AND pf.role NOT IN ('trash', 'spam')
          )
      )
  )
  AND NOT EXISTS (
      SELECT 1
      FROM mail_messages n
      WHERE n.workspace_id = m.workspace_id
        AND m.thread_id <> ''
        AND n.thread_id = m.thread_id
        AND n.folder_id = m.folder_id
        AND (n.sort_at, n.id) > (m.sort_at, m.id)
  )
ORDER BY m.sort_at DESC, m.id DESC
LIMIT sqlc.arg(page_size);

-- name: ListMailAllMailMessagesBefore :many
-- Every message outside Trash and Spam, on idx_mail_messages_ws_sort.
SELECT m.*
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND (sqlc.arg(account_id) = '' OR m.mail_account_id = sqlc.arg(account_id))
  AND f.role NOT IN ('trash', 'spam')
  AND (m.sort_at, m.id) < (sqlc.arg(before_sort_at), sqlc.arg(before_id))
ORDER BY m.sort_at DESC, m.id DESC
LIMIT sqlc.arg(page_size);

-- name: ListMailAllMailConversationHeadsBefore :many
-- One row per conversation with a message outside Trash and Spam, at its
-- newest such message.
SELECT m.*
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND (sqlc.arg(account_id) = '' OR m.mail_account_id = sqlc.arg(account_id))
  AND f.role NOT IN ('trash', 'spam')
  AND (m.sort_at, m.id) < (sqlc.arg(before_sort_at), sqlc.arg(before_id))
  AND NOT EXISTS (
      SELECT 1
      FROM mail_messages n
      JOIN mail_folders nf ON nf.id = n.folder_id AND nf.workspace_id = n.workspace_id
      WHERE n.workspace_id = m.workspace_id
        AND m.thread_id <> ''
        AND n.thread_id = m.thread_id
        AND (n.sort_at, n.id) > (m.sort_at, m.id)
        AND nf.role NOT IN ('trash', 'spam')
  )
ORDER BY m.sort_at DESC, m.id DESC
LIMIT sqlc.arg(page_size);

-- name: ListMailFlaggedMessagesBefore :many
-- Flagged messages outside Trash and Spam, on idx_mail_messages_flagged.
SELECT m.*
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.is_flagged = 1
  AND (sqlc.arg(account_id) = '' OR m.mail_account_id = sqlc.arg(account_id))
  AND f.role NOT IN ('trash', 'spam')
  AND (m.sort_at, m.id) < (sqlc.arg(before_sort_at), sqlc.arg(before_id))
ORDER BY m.sort_at DESC, m.id DESC
LIMIT sqlc.arg(page_size);

-- name: ListMailFlaggedConversationHeadsBefore :many
-- One row per conversation with a flagged message outside Trash and Spam, at
-- its newest such message.
SELECT m.*
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.is_flagged = 1
  AND (sqlc.arg(account_id) = '' OR m.mail_account_id = sqlc.arg(account_id))
  AND f.role NOT IN ('trash', 'spam')
  AND (m.sort_at, m.id) < (sqlc.arg(before_sort_at), sqlc.arg(before_id))
  AND NOT EXISTS (
      SELECT 1
      FROM mail_messages n
      JOIN mail_folders nf ON nf.id = n.folder_id AND nf.workspace_id = n.workspace_id
      WHERE n.workspace_id = m.workspace_id
        AND m.thread_id <> ''
        AND n.thread_id = m.thread_id
        AND n.is_flagged = 1
        AND (n.sort_at, n.id) > (m.sort_at, m.id)
        AND nf.role NOT IN ('trash', 'spam')
  )
ORDER BY m.sort_at DESC, m.id DESC
LIMIT sqlc.arg(page_size);
