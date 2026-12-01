-- +goose Up
-- Drafts sync to the provider's Drafts folder, durable remote cleanup, and
-- same-transaction full-text indexing of drafts in mail_fts.

ALTER TABLE mail_drafts ADD COLUMN body_text TEXT NOT NULL DEFAULT '';
ALTER TABLE mail_drafts ADD COLUMN snippet TEXT NOT NULL DEFAULT '';
ALTER TABLE mail_drafts ADD COLUMN synced_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mail_drafts ADD COLUMN remote_account_id TEXT NOT NULL DEFAULT '';
ALTER TABLE mail_drafts ADD COLUMN remote_folder_name TEXT NOT NULL DEFAULT '';
ALTER TABLE mail_drafts ADD COLUMN remote_uidvalidity INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mail_drafts ADD COLUMN remote_uid INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mail_drafts ADD COLUMN remote_message_id TEXT NOT NULL DEFAULT '';
ALTER TABLE mail_drafts ADD COLUMN pending_sync_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mail_drafts ADD COLUMN pending_sync_message_id TEXT NOT NULL DEFAULT '';

CREATE INDEX idx_mail_drafts_ws_account_updated
    ON mail_drafts (workspace_id, mail_account_id, updated_at DESC, id DESC);
CREATE INDEX idx_mail_drafts_remote_uid
    ON mail_drafts (workspace_id, remote_account_id, remote_folder_name, remote_uidvalidity, remote_uid)
    WHERE remote_uid > 0;
CREATE INDEX idx_mail_drafts_remote_msgid
    ON mail_drafts (workspace_id, remote_message_id)
    WHERE remote_message_id <> '';
CREATE INDEX idx_mail_drafts_pending_msgid
    ON mail_drafts (workspace_id, pending_sync_message_id)
    WHERE pending_sync_message_id <> '';

-- An Outbox entry holds onto the draft's remote coordinates while it waits out
-- the Undo Send delay or sits failed, so Undo keeps the remote draft intact
-- and SMTP acceptance deletes it once the message has really left.
ALTER TABLE mail_outbox ADD COLUMN remote_draft_account_id TEXT NOT NULL DEFAULT '';
ALTER TABLE mail_outbox ADD COLUMN remote_draft_folder TEXT NOT NULL DEFAULT '';
ALTER TABLE mail_outbox ADD COLUMN remote_draft_uidvalidity INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mail_outbox ADD COLUMN remote_draft_uid INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mail_outbox ADD COLUMN remote_draft_message_id TEXT NOT NULL DEFAULT '';
ALTER TABLE mail_outbox ADD COLUMN remote_draft_pending_message_id TEXT NOT NULL DEFAULT '';

CREATE INDEX idx_mail_outbox_remote_draft
    ON mail_outbox (workspace_id, remote_draft_account_id)
    WHERE status <> 'sent'
      AND (remote_draft_uid > 0 OR remote_draft_message_id <> '' OR remote_draft_pending_message_id <> '');

-- Durable queue of remote draft copies to remove from IMAP (replaced by a newer
-- version, discarded, moved to another account, or cleaned up after send).
CREATE TABLE mail_draft_remote_deletes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    folder_name TEXT NOT NULL,
    uidvalidity INTEGER NOT NULL DEFAULT 0,
    uid INTEGER NOT NULL DEFAULT 0,
    message_id_header TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE INDEX idx_mail_draft_remote_deletes_ws_acct
    ON mail_draft_remote_deletes (workspace_id, mail_account_id);

-- Draft search entries use negative rowids in mail_fts (-fts_rowid) so they
-- share the same FTS5 index and BM25 ranking as mail_messages (positive
-- rowids) without ever colliding.
CREATE TABLE mail_draft_fts_entries (
    fts_rowid INTEGER PRIMARY KEY,
    draft_id TEXT NOT NULL UNIQUE REFERENCES mail_drafts(id) ON DELETE CASCADE
);

-- +goose StatementBegin
CREATE TRIGGER delete_mail_draft_fts_entry AFTER DELETE ON mail_draft_fts_entries
BEGIN
    DELETE FROM mail_fts WHERE rowid = -OLD.fts_rowid;
END;
-- +goose StatementEnd

CREATE VIEW mail_draft_search_updates AS SELECT id FROM mail_drafts;

-- +goose StatementBegin
CREATE TRIGGER refresh_mail_draft_search INSTEAD OF INSERT ON mail_draft_search_updates
BEGIN
    INSERT INTO mail_draft_fts_entries (draft_id)
    SELECT NEW.id WHERE NOT EXISTS (SELECT 1 FROM mail_draft_fts_entries WHERE draft_id = NEW.id);
    DELETE FROM mail_fts WHERE rowid = -(SELECT fts_rowid FROM mail_draft_fts_entries WHERE draft_id = NEW.id);
    INSERT INTO mail_fts (rowid, ws_token, message_id, subject, sender, recipients, attachments, body)
    SELECT -e.fts_rowid, 'ws' || lower(hex(d.workspace_id)), d.id, d.subject,
        trim(coalesce(u.display_name, '') || ' ' || coalesce(a.email, '')),
        coalesce((
            SELECT group_concat(trim(coalesce(r.value->>'name', '') || ' ' || coalesce(r.value->>'address', '')), char(10))
            FROM (
                SELECT value FROM json_each(d.to_json)
                UNION ALL SELECT value FROM json_each(d.cc_json)
                UNION ALL SELECT value FROM json_each(d.bcc_json)
            ) AS r
        ), ''),
        '',
        CASE WHEN d.body_text <> '' THEN substr(d.body_text, 1, 262144) ELSE d.snippet END
    FROM mail_drafts d
    JOIN mail_draft_fts_entries e ON e.draft_id = d.id
    JOIN mail_accounts a ON a.id = d.mail_account_id AND a.workspace_id = d.workspace_id
    JOIN workspaces w ON w.id = d.workspace_id
    LEFT JOIN users u ON u.id = w.user_id
    WHERE d.id = NEW.id;
END;
-- +goose StatementEnd

-- Backfill drafts saved before this migration.
INSERT INTO mail_draft_search_updates SELECT id FROM mail_drafts;

-- +goose StatementBegin
CREATE TRIGGER index_mail_draft AFTER INSERT ON mail_drafts
BEGIN
    INSERT INTO mail_draft_search_updates VALUES (NEW.id);
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER reindex_mail_draft
AFTER UPDATE OF mail_account_id, to_json, cc_json, bcc_json, subject, body_text, snippet ON mail_drafts
WHEN OLD.mail_account_id IS NOT NEW.mail_account_id
    OR OLD.to_json IS NOT NEW.to_json
    OR OLD.cc_json IS NOT NEW.cc_json
    OR OLD.bcc_json IS NOT NEW.bcc_json
    OR OLD.subject IS NOT NEW.subject
    OR OLD.body_text IS NOT NEW.body_text
    OR OLD.snippet IS NOT NEW.snippet
BEGIN
    INSERT INTO mail_draft_search_updates VALUES (NEW.id);
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER reindex_mail_draft;
DROP TRIGGER index_mail_draft;
DROP TRIGGER refresh_mail_draft_search;
DROP VIEW mail_draft_search_updates;
DROP TRIGGER delete_mail_draft_fts_entry;
DELETE FROM mail_fts WHERE rowid < 0;
DROP TABLE mail_draft_fts_entries;
DROP INDEX idx_mail_draft_remote_deletes_ws_acct;
DROP TABLE mail_draft_remote_deletes;
DROP INDEX idx_mail_outbox_remote_draft;
ALTER TABLE mail_outbox DROP COLUMN remote_draft_pending_message_id;
ALTER TABLE mail_outbox DROP COLUMN remote_draft_message_id;
ALTER TABLE mail_outbox DROP COLUMN remote_draft_uid;
ALTER TABLE mail_outbox DROP COLUMN remote_draft_uidvalidity;
ALTER TABLE mail_outbox DROP COLUMN remote_draft_folder;
ALTER TABLE mail_outbox DROP COLUMN remote_draft_account_id;
DROP INDEX idx_mail_drafts_pending_msgid;
DROP INDEX idx_mail_drafts_remote_msgid;
DROP INDEX idx_mail_drafts_remote_uid;
DROP INDEX idx_mail_drafts_ws_account_updated;
ALTER TABLE mail_drafts DROP COLUMN pending_sync_message_id;
ALTER TABLE mail_drafts DROP COLUMN pending_sync_version;
ALTER TABLE mail_drafts DROP COLUMN remote_message_id;
ALTER TABLE mail_drafts DROP COLUMN remote_uid;
ALTER TABLE mail_drafts DROP COLUMN remote_uidvalidity;
ALTER TABLE mail_drafts DROP COLUMN remote_folder_name;
ALTER TABLE mail_drafts DROP COLUMN remote_account_id;
ALTER TABLE mail_drafts DROP COLUMN synced_version;
ALTER TABLE mail_drafts DROP COLUMN snippet;
ALTER TABLE mail_drafts DROP COLUMN body_text;
