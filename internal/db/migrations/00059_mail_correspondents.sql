-- +goose Up
-- People a Mail Account has written to or heard from, for recipient
-- suggestions. One row per (Mail Account, lowercased address). The original
-- address casing is kept for delivery. Triggers keep this table and its FTS5
-- index current from synced messages and from mail the SMTP server accepted,
-- so the sync and send code do not have to. Timestamps only move forward, so a
-- message synced twice or moved between folders changes nothing.
CREATE TABLE mail_correspondents (
    id INTEGER PRIMARY KEY,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    address_key TEXT NOT NULL CHECK (address_key <> '' AND address_key = lower(address_key)),
    address TEXT NOT NULL CHECK (address <> ''),
    name TEXT NOT NULL DEFAULT '',
    last_sent_at TEXT NOT NULL DEFAULT '',
    last_received_at TEXT NOT NULL DEFAULT '',
    UNIQUE (mail_account_id, address_key)
);

CREATE INDEX idx_mail_correspondents_ws_key ON mail_correspondents (workspace_id, address_key);

CREATE VIRTUAL TABLE mail_correspondents_fts USING fts5(
    ws_token,
    address,
    name,
    tokenize = 'unicode61 remove_diacritics 2',
    prefix = '2 3'
);

-- +goose StatementBegin
CREATE TRIGGER index_mail_correspondent_insert AFTER INSERT ON mail_correspondents
BEGIN
    INSERT INTO mail_correspondents_fts (rowid, ws_token, address, name)
    VALUES (new.id, 'ws' || lower(hex(new.workspace_id)), new.address, new.name);
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER index_mail_correspondent_update AFTER UPDATE OF address, name ON mail_correspondents
WHEN old.address <> new.address OR old.name <> new.name
BEGIN
    DELETE FROM mail_correspondents_fts WHERE rowid = old.id;
    INSERT INTO mail_correspondents_fts (rowid, ws_token, address, name)
    VALUES (new.id, 'ws' || lower(hex(new.workspace_id)), new.address, new.name);
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER index_mail_correspondent_delete AFTER DELETE ON mail_correspondents
BEGIN
    DELETE FROM mail_correspondents_fts WHERE rowid = old.id;
END;
-- +goose StatementEnd

-- Mail the account sent: non-draft messages in its Sent folder. Each recipient
-- was written to. Incoming messages outside Sent are never trusted as sent mail
-- even if their From header carries the account's own address.
-- +goose StatementBegin
CREATE TRIGGER record_mail_correspondents_sent AFTER INSERT ON mail_messages
WHEN new.is_draft = 0 AND EXISTS (
    SELECT 1 FROM mail_folders f WHERE f.id = new.folder_id AND f.role = 'sent')
BEGIN
    INSERT INTO mail_correspondents (mail_account_id, workspace_id, address_key, address, name, last_sent_at)
    SELECT new.mail_account_id, new.workspace_id, lower(r.address), r.address, r.name, new.received_at
    FROM (
        SELECT trim(coalesce(json_extract(value, '$.address'), '')) AS address,
            trim(coalesce(json_extract(value, '$.name'), '')) AS name
        FROM json_each(CASE WHEN json_valid(new.to_json) THEN new.to_json ELSE '[]' END)
        WHERE type = 'object'
        UNION ALL
        SELECT trim(coalesce(json_extract(value, '$.address'), '')), trim(coalesce(json_extract(value, '$.name'), ''))
        FROM json_each(CASE WHEN json_valid(new.cc_json) THEN new.cc_json ELSE '[]' END)
        WHERE type = 'object'
        UNION ALL
        SELECT trim(coalesce(json_extract(value, '$.address'), '')), trim(coalesce(json_extract(value, '$.name'), ''))
        FROM json_each(CASE WHEN json_valid(new.bcc_json) THEN new.bcc_json ELSE '[]' END)
        WHERE type = 'object'
    ) r
    WHERE lower(r.address) LIKE '_%@_%' AND r.address NOT GLOB '*[ <>,;"()]*' AND length(r.address) <= 320
    ON CONFLICT (mail_account_id, address_key) DO UPDATE SET
        address = CASE WHEN excluded.last_sent_at >= max(mail_correspondents.last_sent_at, mail_correspondents.last_received_at)
            THEN excluded.address ELSE mail_correspondents.address END,
        name = CASE WHEN excluded.name <> '' AND (mail_correspondents.name = ''
                OR excluded.last_sent_at >= max(mail_correspondents.last_sent_at, mail_correspondents.last_received_at))
            THEN excluded.name ELSE mail_correspondents.name END,
        last_sent_at = max(mail_correspondents.last_sent_at, excluded.last_sent_at);
END;
-- +goose StatementEnd

-- Mail the account received, outside Sent, Drafts, Spam and Trash, from
-- anyone but itself. The sender was heard from.
-- +goose StatementBegin
CREATE TRIGGER record_mail_correspondents_received AFTER INSERT ON mail_messages
WHEN new.is_draft = 0 AND new.from_address <> '' AND EXISTS (
    SELECT 1 FROM mail_folders f JOIN mail_accounts a ON a.id = new.mail_account_id
    WHERE f.id = new.folder_id AND f.role NOT IN ('sent', 'drafts', 'spam', 'trash')
      AND lower(new.from_address) <> lower(a.email))
BEGIN
    INSERT INTO mail_correspondents (mail_account_id, workspace_id, address_key, address, name, last_received_at)
    SELECT new.mail_account_id, new.workspace_id, lower(trim(new.from_address)), trim(new.from_address), trim(new.from_name), new.received_at
    WHERE lower(trim(new.from_address)) LIKE '_%@_%' AND trim(new.from_address) NOT GLOB '*[ <>,;"()]*'
      AND length(trim(new.from_address)) <= 320
    ON CONFLICT (mail_account_id, address_key) DO UPDATE SET
        address = CASE WHEN excluded.last_received_at >= max(mail_correspondents.last_sent_at, mail_correspondents.last_received_at)
            THEN excluded.address ELSE mail_correspondents.address END,
        name = CASE WHEN excluded.name <> '' AND (mail_correspondents.name = ''
                OR excluded.last_received_at >= max(mail_correspondents.last_sent_at, mail_correspondents.last_received_at))
            THEN excluded.name ELSE mail_correspondents.name END,
        last_received_at = max(mail_correspondents.last_received_at, excluded.last_received_at);
END;
-- +goose StatementEnd

-- Mail sent from Outpost counts as soon as the SMTP server accepts it, before
-- the provider's Sent copy syncs back.
-- +goose StatementBegin
CREATE TRIGGER record_mail_correspondents_outbox AFTER UPDATE OF smtp_accepted_at ON mail_outbox
WHEN old.smtp_accepted_at = '' AND new.smtp_accepted_at <> ''
BEGIN
    INSERT INTO mail_correspondents (mail_account_id, workspace_id, address_key, address, name, last_sent_at)
    SELECT new.mail_account_id, new.workspace_id, lower(r.address), r.address, r.name, new.smtp_accepted_at
    FROM (
        SELECT trim(coalesce(json_extract(value, '$.address'), '')) AS address,
            trim(coalesce(json_extract(value, '$.name'), '')) AS name
        FROM json_each(CASE WHEN json_valid(new.draft_json) THEN new.draft_json ELSE '{}' END, '$.to')
        WHERE type = 'object'
        UNION ALL
        SELECT trim(coalesce(json_extract(value, '$.address'), '')), trim(coalesce(json_extract(value, '$.name'), ''))
        FROM json_each(CASE WHEN json_valid(new.draft_json) THEN new.draft_json ELSE '{}' END, '$.cc')
        WHERE type = 'object'
        UNION ALL
        SELECT trim(coalesce(json_extract(value, '$.address'), '')), trim(coalesce(json_extract(value, '$.name'), ''))
        FROM json_each(CASE WHEN json_valid(new.draft_json) THEN new.draft_json ELSE '{}' END, '$.bcc')
        WHERE type = 'object'
    ) r
    WHERE lower(r.address) LIKE '_%@_%' AND r.address NOT GLOB '*[ <>,;"()]*' AND length(r.address) <= 320
    ON CONFLICT (mail_account_id, address_key) DO UPDATE SET
        address = CASE WHEN excluded.last_sent_at >= max(mail_correspondents.last_sent_at, mail_correspondents.last_received_at)
            THEN excluded.address ELSE mail_correspondents.address END,
        name = CASE WHEN excluded.name <> '' AND (mail_correspondents.name = ''
                OR excluded.last_sent_at >= max(mail_correspondents.last_sent_at, mail_correspondents.last_received_at))
            THEN excluded.name ELSE mail_correspondents.name END,
        last_sent_at = max(mail_correspondents.last_sent_at, excluded.last_sent_at);
END;
-- +goose StatementEnd

-- Backfill from mail already synced, by replaying each message through the
-- same rules as the triggers above.
INSERT INTO mail_correspondents (mail_account_id, workspace_id, address_key, address, name, last_sent_at)
SELECT m.mail_account_id, m.workspace_id,
    lower(trim(coalesce(json_extract(r.value, '$.address'), ''))) AS address_key,
    trim(coalesce(json_extract(r.value, '$.address'), '')) AS address,
    trim(coalesce(json_extract(r.value, '$.name'), '')), max(m.received_at)
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id
JOIN json_each(CASE WHEN json_valid(m.to_json) AND json_valid(m.cc_json) AND json_valid(m.bcc_json)
    THEN json_array(json(m.to_json), json(m.cc_json), json(m.bcc_json)) ELSE '[]' END) AS lists
JOIN json_each(CASE WHEN lists.type = 'array' THEN lists.value ELSE '[]' END) AS r
WHERE m.is_draft = 0 AND f.role = 'sent'
  AND r.type = 'object'
  AND address_key LIKE '_%@_%' AND address NOT GLOB '*[ <>,;"()]*' AND length(address) <= 320
GROUP BY m.mail_account_id, address_key
ON CONFLICT (mail_account_id, address_key) DO NOTHING;

-- Mail the SMTP server already accepted, so Bcc recipients, who are missing
-- from the Sent copy, count too.
INSERT INTO mail_correspondents (mail_account_id, workspace_id, address_key, address, name, last_sent_at)
SELECT o.mail_account_id, o.workspace_id,
    lower(trim(coalesce(json_extract(r.value, '$.address'), ''))) AS address_key,
    trim(coalesce(json_extract(r.value, '$.address'), '')) AS address,
    trim(coalesce(json_extract(r.value, '$.name'), '')), max(o.smtp_accepted_at)
FROM mail_outbox o
JOIN json_each(CASE WHEN json_valid(o.draft_json)
    THEN json_array(
        CASE WHEN json_type(o.draft_json, '$.to') = 'array' THEN json(json_extract(o.draft_json, '$.to')) ELSE json('[]') END,
        CASE WHEN json_type(o.draft_json, '$.cc') = 'array' THEN json(json_extract(o.draft_json, '$.cc')) ELSE json('[]') END,
        CASE WHEN json_type(o.draft_json, '$.bcc') = 'array' THEN json(json_extract(o.draft_json, '$.bcc')) ELSE json('[]') END)
    ELSE '[]' END) AS lists
JOIN json_each(CASE WHEN lists.type = 'array' THEN lists.value ELSE '[]' END) AS r
WHERE o.smtp_accepted_at <> '' AND r.type = 'object'
  AND address_key LIKE '_%@_%' AND address NOT GLOB '*[ <>,;"()]*' AND length(address) <= 320
GROUP BY o.mail_account_id, address_key
ON CONFLICT (mail_account_id, address_key) DO UPDATE SET
    address = CASE WHEN excluded.last_sent_at >= mail_correspondents.last_sent_at
        THEN excluded.address ELSE mail_correspondents.address END,
    name = CASE WHEN excluded.name <> '' AND (mail_correspondents.name = ''
            OR excluded.last_sent_at >= mail_correspondents.last_sent_at)
        THEN excluded.name ELSE mail_correspondents.name END,
    last_sent_at = max(mail_correspondents.last_sent_at, excluded.last_sent_at);

INSERT INTO mail_correspondents (mail_account_id, workspace_id, address_key, address, name, last_received_at)
SELECT m.mail_account_id, m.workspace_id,
    lower(trim(m.from_address)) AS address_key,
    trim(m.from_address) AS address,
    trim(m.from_name), max(m.received_at)
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id
JOIN mail_accounts a ON a.id = m.mail_account_id
WHERE m.is_draft = 0 AND m.from_address <> '' AND f.role NOT IN ('sent', 'drafts', 'spam', 'trash')
  AND lower(m.from_address) <> lower(a.email)
  AND address_key LIKE '_%@_%' AND address NOT GLOB '*[ <>,;"()]*' AND length(address) <= 320
GROUP BY m.mail_account_id, address_key
ON CONFLICT (mail_account_id, address_key) DO UPDATE SET
    address = CASE WHEN excluded.last_received_at >= mail_correspondents.last_sent_at
        THEN excluded.address ELSE mail_correspondents.address END,
    name = CASE WHEN excluded.name <> '' AND (mail_correspondents.name = ''
            OR excluded.last_received_at >= mail_correspondents.last_sent_at)
        THEN excluded.name ELSE mail_correspondents.name END,
    last_received_at = excluded.last_received_at;

-- +goose Down
DROP TRIGGER record_mail_correspondents_outbox;
DROP TRIGGER record_mail_correspondents_received;
DROP TRIGGER record_mail_correspondents_sent;
DROP TRIGGER index_mail_correspondent_delete;
DROP TRIGGER index_mail_correspondent_update;
DROP TRIGGER index_mail_correspondent_insert;
DROP TABLE mail_correspondents_fts;
DROP INDEX idx_mail_correspondents_ws_key;
DROP TABLE mail_correspondents;
