-- +goose Up
-- Materialized resolved Mail VIP email addresses, pre-derived Mail Rule view
-- scope columns, and sort-ordered Mail View membership & unread indexes so hot
-- Mail View and Mail VIP queries avoid full-table scans, per-row json_each,
-- temp B-trees, and per-request vCard parsing (ADR-0040).

CREATE TABLE mail_vip_emails (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    vip_id TEXT NOT NULL REFERENCES mail_vips(id) ON DELETE CASCADE,
    email_address TEXT NOT NULL CHECK (email_address <> '' AND email_address = lower(trim(email_address))),
    PRIMARY KEY (workspace_id, email_address, vip_id)
);

CREATE INDEX idx_mail_vip_emails_vip
    ON mail_vip_emails (vip_id);

-- Backfill raw-email VIP entries.
INSERT OR IGNORE INTO mail_vip_emails (workspace_id, vip_id, email_address)
SELECT v.workspace_id, v.id, lower(trim(v.email_address))
FROM mail_vips v
WHERE v.email_address IS NOT NULL
  AND trim(v.email_address) <> '';

-- Backfill active (non-trashed) Contact VIP entries.
INSERT OR IGNORE INTO mail_vip_emails (workspace_id, vip_id, email_address)
SELECT src.workspace_id, src.vip_id, CAST(e.value AS TEXT)
FROM (
    SELECT v.workspace_id, v.id AS vip_id, outpost_contact_emails(c.card) AS emails_json
    FROM mail_vips v
    JOIN contacts c
      ON c.workspace_id = v.workspace_id
     AND c.id = v.contact_id
    WHERE v.contact_id IS NOT NULL
      AND v.contact_id <> ''
    LIMIT -1 OFFSET 0
) src
JOIN json_each(src.emails_json) e
WHERE CAST(e.value AS TEXT) <> '';

-- Pre-derived Mail Rule view scope columns eliminating per-row json_each(sr.actions_json).
ALTER TABLE mail_rules
    ADD COLUMN view_scope_folder_id TEXT NOT NULL DEFAULT '';

ALTER TABLE mail_rules
    ADD COLUMN view_scope_archive INTEGER NOT NULL DEFAULT 0 CHECK (view_scope_archive IN (0, 1));

UPDATE mail_rules
SET view_scope_folder_id = COALESCE((
        SELECT CAST(json_extract(sa.value, '$.folder_id') AS TEXT)
        FROM json_each(mail_rules.actions_json) sa
        WHERE json_extract(sa.value, '$.type') = 'move_to_folder'
          AND COALESCE(json_extract(sa.value, '$.folder_id'), '') <> ''
        LIMIT 1
    ), ''),
    view_scope_archive = CASE
        WHEN EXISTS (
            SELECT 1
            FROM json_each(mail_rules.actions_json) sa
            WHERE json_extract(sa.value, '$.type') = 'archive'
        ) THEN 1
        ELSE 0
    END
WHERE actions_json <> '' AND actions_json <> '[]' AND json_valid(actions_json);

-- Mirror mail_messages.sort_at onto mail_view_memberships so Mail View list
-- queries drive from a partial covering index in (sort_at DESC, message_id DESC)
-- order with zero workspace scans and zero temp B-trees.
ALTER TABLE mail_view_memberships
    ADD COLUMN sort_at TEXT NOT NULL DEFAULT '';

UPDATE mail_view_memberships
SET sort_at = COALESCE(
    (SELECT m.sort_at
     FROM mail_messages m
     WHERE m.workspace_id = mail_view_memberships.workspace_id
       AND m.id = mail_view_memberships.message_id),
    ''
);

CREATE INDEX idx_mail_view_memberships_active_sort
    ON mail_view_memberships (workspace_id, view_id, sort_at DESC, message_id DESC, source)
    WHERE source <> 'manual_remove';

CREATE INDEX idx_mail_view_memberships_message_active
    ON mail_view_memberships (workspace_id, message_id, view_id, source)
    WHERE source <> 'manual_remove';

-- Partial covering indexes for unread Mail View and Mail VIP counts.
CREATE INDEX idx_mail_messages_workspace_unread
    ON mail_messages (workspace_id, folder_id, id, thread_id)
    WHERE is_read = 0 AND is_draft = 0;

CREATE INDEX idx_mail_messages_workspace_from_unread
    ON mail_messages (workspace_id, lower(trim(from_address)), folder_id, id, thread_id)
    WHERE is_read = 0 AND is_draft = 0 AND from_address <> '';

-- +goose StatementBegin
CREATE TRIGGER trg_mail_view_memberships_sync_sort_at_insert
AFTER INSERT ON mail_view_memberships
WHEN NEW.sort_at = ''
BEGIN
    UPDATE mail_view_memberships
    SET sort_at = COALESCE(
        (SELECT m.sort_at
         FROM mail_messages m
         WHERE m.workspace_id = NEW.workspace_id
           AND m.id = NEW.message_id),
        ''
    )
    WHERE workspace_id = NEW.workspace_id
      AND view_id = NEW.view_id
      AND message_id = NEW.message_id;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER trg_mail_messages_sync_view_sort_at
AFTER UPDATE OF sort_at ON mail_messages
WHEN NEW.sort_at <> OLD.sort_at
BEGIN
    UPDATE mail_view_memberships
    SET sort_at = NEW.sort_at
    WHERE workspace_id = NEW.workspace_id
      AND message_id = NEW.id;
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER IF EXISTS trg_mail_messages_sync_view_sort_at;
DROP TRIGGER IF EXISTS trg_mail_view_memberships_sync_sort_at_insert;
DROP INDEX IF EXISTS idx_mail_messages_workspace_from_unread;
DROP INDEX IF EXISTS idx_mail_messages_workspace_unread;
DROP INDEX IF EXISTS idx_mail_view_memberships_message_active;
DROP INDEX IF EXISTS idx_mail_view_memberships_active_sort;
ALTER TABLE mail_view_memberships DROP COLUMN sort_at;
ALTER TABLE mail_rules DROP COLUMN view_scope_archive;
ALTER TABLE mail_rules DROP COLUMN view_scope_folder_id;
DROP INDEX IF EXISTS idx_mail_vip_emails_vip;
DROP TABLE IF EXISTS mail_vip_emails;
