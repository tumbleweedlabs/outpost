-- +goose Up
-- Email search index. Flags, folder, account and dates stay relational and are
-- joined at query time, so a flag change or a role change never rewrites FTS.
CREATE VIRTUAL TABLE mail_fts USING fts5(
    ws_token,
    message_id UNINDEXED,
    subject,
    sender,
    recipients,
    attachments,
    body,
    tokenize = 'unicode61 remove_diacritics 2',
    prefix = '2 3'
);

CREATE TABLE mail_fts_entries (
    fts_rowid INTEGER PRIMARY KEY,
    message_id TEXT NOT NULL UNIQUE REFERENCES mail_messages(id) ON DELETE CASCADE
);

-- Deleting a message, or cascading a folder, Mail Account or Workspace
-- delete, removes its search document in the same transaction.
-- +goose StatementBegin
CREATE TRIGGER delete_mail_fts_entry AFTER DELETE ON mail_fts_entries
BEGIN
    DELETE FROM mail_fts WHERE rowid = OLD.fts_rowid;
END;
-- +goose StatementEnd

-- One projection for the backfill and every writer: sync batches, POP3
-- downloads and a body stored when a message is opened all index inside the
-- transaction that writes the message. Body text is capped at 256 KiB. The
-- HTML of a message is not stored here, so mail with no text part is indexed
-- by its preview, which is taken from the HTML.
-- The entry insert tests for an existing row instead of using OR IGNORE: an
-- outer UPSERT's conflict policy overrides OR IGNORE inside a trigger, so a
-- sync that rewrites a stored message would fail on the unique message_id.
CREATE VIEW mail_search_updates AS SELECT id FROM mail_messages;

-- +goose StatementBegin
CREATE TRIGGER refresh_mail_search INSTEAD OF INSERT ON mail_search_updates
BEGIN
    INSERT INTO mail_fts_entries (message_id)
    SELECT NEW.id WHERE NOT EXISTS (SELECT 1 FROM mail_fts_entries WHERE message_id = NEW.id);
    DELETE FROM mail_fts WHERE rowid = (SELECT fts_rowid FROM mail_fts_entries WHERE message_id = NEW.id);
    INSERT INTO mail_fts (rowid, ws_token, message_id, subject, sender, recipients, attachments, body)
    SELECT e.fts_rowid, 'ws' || lower(hex(m.workspace_id)), m.id, m.subject,
        trim(m.from_name || ' ' || m.from_address),
        coalesce((
            SELECT group_concat(trim(coalesce(r.value->>'name', '') || ' ' || coalesce(r.value->>'address', '')), char(10))
            FROM (
                SELECT value FROM json_each(m.to_json)
                UNION ALL SELECT value FROM json_each(m.cc_json)
                UNION ALL SELECT value FROM json_each(m.bcc_json)
            ) AS r
        ), ''),
        coalesce((
            SELECT group_concat(a.value->>'filename', char(10))
            FROM json_each(m.attachments_json) AS a
            WHERE coalesce(a.value->>'filename', '') <> ''
        ), ''),
        CASE WHEN m.text_body <> '' THEN substr(m.text_body, 1, 262144) ELSE m.snippet END
    FROM mail_messages m
    JOIN mail_fts_entries e ON e.message_id = m.id
    WHERE m.id = NEW.id;
END;
-- +goose StatementEnd

-- Backfill mail synced before this migration.
INSERT INTO mail_search_updates SELECT id FROM mail_messages;

-- +goose StatementBegin
CREATE TRIGGER index_mail_message AFTER INSERT ON mail_messages
BEGIN
    INSERT INTO mail_search_updates VALUES (NEW.id);
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER reindex_mail_message
AFTER UPDATE OF subject, from_name, from_address, to_json, cc_json, bcc_json, attachments_json, text_body, snippet ON mail_messages
WHEN OLD.subject IS NOT NEW.subject OR OLD.from_name IS NOT NEW.from_name OR OLD.from_address IS NOT NEW.from_address
    OR OLD.to_json IS NOT NEW.to_json OR OLD.cc_json IS NOT NEW.cc_json OR OLD.bcc_json IS NOT NEW.bcc_json
    OR OLD.attachments_json IS NOT NEW.attachments_json OR OLD.text_body IS NOT NEW.text_body
    OR OLD.snippet IS NOT NEW.snippet
BEGIN
    INSERT INTO mail_search_updates VALUES (NEW.id);
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER reindex_mail_message;
DROP TRIGGER index_mail_message;
DROP TRIGGER refresh_mail_search;
DROP VIEW mail_search_updates;
DROP TRIGGER delete_mail_fts_entry;
DROP TABLE mail_fts_entries;
DROP TABLE mail_fts;
