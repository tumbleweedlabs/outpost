-- +goose Up
-- People a Mail Account has written to or heard from, for recipient
-- suggestions. One row per (Mail Account, lowercased address). Triggers keep
-- it current from synced messages and from mail the SMTP server accepted, so
-- the sync and send code do not have to. Timestamps only move forward, so a
-- message synced twice or moved between folders changes nothing.
CREATE TABLE mail_correspondents (
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    address TEXT NOT NULL CHECK (address <> '' AND address = lower(address)),
    name TEXT NOT NULL DEFAULT '',
    last_sent_at TEXT NOT NULL DEFAULT '',
    last_received_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (mail_account_id, address)
) WITHOUT ROWID;

CREATE INDEX idx_mail_correspondents_ws_address ON mail_correspondents (workspace_id, address);

-- Mail the account sent: anything in its Sent folder, or from its own address
-- in any folder but Drafts and Spam. Each recipient was written to.
-- +goose StatementBegin
CREATE TRIGGER record_mail_correspondents_sent AFTER INSERT ON mail_messages
WHEN new.is_draft = 0 AND EXISTS (
    SELECT 1 FROM mail_folders f JOIN mail_accounts a ON a.id = new.mail_account_id
    WHERE f.id = new.folder_id AND f.role NOT IN ('drafts', 'spam')
      AND (f.role = 'sent' OR lower(new.from_address) = lower(a.email)))
BEGIN
    INSERT INTO mail_correspondents (mail_account_id, workspace_id, address, name, last_sent_at)
    SELECT new.mail_account_id, new.workspace_id, r.address, r.name, new.received_at
    FROM (
        SELECT lower(trim(coalesce(json_extract(value, '$.address'), ''))) AS address,
            trim(coalesce(json_extract(value, '$.name'), '')) AS name
        FROM json_each(CASE WHEN json_valid(new.to_json) THEN new.to_json ELSE '[]' END)
        WHERE type = 'object'
        UNION ALL
        SELECT lower(trim(coalesce(json_extract(value, '$.address'), ''))), trim(coalesce(json_extract(value, '$.name'), ''))
        FROM json_each(CASE WHEN json_valid(new.cc_json) THEN new.cc_json ELSE '[]' END)
        WHERE type = 'object'
        UNION ALL
        SELECT lower(trim(coalesce(json_extract(value, '$.address'), ''))), trim(coalesce(json_extract(value, '$.name'), ''))
        FROM json_each(CASE WHEN json_valid(new.bcc_json) THEN new.bcc_json ELSE '[]' END)
        WHERE type = 'object'
    ) r
    WHERE r.address LIKE '_%@_%' AND r.address NOT GLOB '*[ <>,;"()]*' AND length(r.address) <= 320
    ON CONFLICT (mail_account_id, address) DO UPDATE SET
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
    INSERT INTO mail_correspondents (mail_account_id, workspace_id, address, name, last_received_at)
    SELECT new.mail_account_id, new.workspace_id, lower(trim(new.from_address)), trim(new.from_name), new.received_at
    WHERE lower(trim(new.from_address)) LIKE '_%@_%' AND trim(new.from_address) NOT GLOB '*[ <>,;"()]*'
      AND length(trim(new.from_address)) <= 320
    ON CONFLICT (mail_account_id, address) DO UPDATE SET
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
    INSERT INTO mail_correspondents (mail_account_id, workspace_id, address, name, last_sent_at)
    SELECT new.mail_account_id, new.workspace_id, r.address, r.name, new.smtp_accepted_at
    FROM (
        SELECT lower(trim(coalesce(json_extract(value, '$.address'), ''))) AS address,
            trim(coalesce(json_extract(value, '$.name'), '')) AS name
        FROM json_each(CASE WHEN json_valid(new.draft_json) THEN new.draft_json ELSE '{}' END, '$.to')
        WHERE type = 'object'
        UNION ALL
        SELECT lower(trim(coalesce(json_extract(value, '$.address'), ''))), trim(coalesce(json_extract(value, '$.name'), ''))
        FROM json_each(CASE WHEN json_valid(new.draft_json) THEN new.draft_json ELSE '{}' END, '$.cc')
        WHERE type = 'object'
        UNION ALL
        SELECT lower(trim(coalesce(json_extract(value, '$.address'), ''))), trim(coalesce(json_extract(value, '$.name'), ''))
        FROM json_each(CASE WHEN json_valid(new.draft_json) THEN new.draft_json ELSE '{}' END, '$.bcc')
        WHERE type = 'object'
    ) r
    WHERE r.address LIKE '_%@_%' AND r.address NOT GLOB '*[ <>,;"()]*' AND length(r.address) <= 320
    ON CONFLICT (mail_account_id, address) DO UPDATE SET
        name = CASE WHEN excluded.name <> '' AND (mail_correspondents.name = ''
                OR excluded.last_sent_at >= max(mail_correspondents.last_sent_at, mail_correspondents.last_received_at))
            THEN excluded.name ELSE mail_correspondents.name END,
        last_sent_at = max(mail_correspondents.last_sent_at, excluded.last_sent_at);
END;
-- +goose StatementEnd

-- Backfill from mail already synced, by replaying each message through the
-- same rules as the triggers above.
INSERT INTO mail_correspondents (mail_account_id, workspace_id, address, name, last_sent_at)
SELECT m.mail_account_id, m.workspace_id, lower(trim(coalesce(json_extract(r.value, '$.address'), ''))) AS address,
    trim(coalesce(json_extract(r.value, '$.name'), '')), max(m.received_at)
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id
JOIN mail_accounts a ON a.id = m.mail_account_id
JOIN json_each(CASE WHEN json_valid(m.to_json) AND json_valid(m.cc_json) AND json_valid(m.bcc_json)
    THEN json_array(json(m.to_json), json(m.cc_json), json(m.bcc_json)) ELSE '[]' END) AS lists
JOIN json_each(CASE WHEN lists.type = 'array' THEN lists.value ELSE '[]' END) AS r
WHERE m.is_draft = 0 AND f.role NOT IN ('drafts', 'spam')
  AND (f.role = 'sent' OR lower(m.from_address) = lower(a.email))
  AND r.type = 'object'
  AND address LIKE '_%@_%' AND address NOT GLOB '*[ <>,;"()]*' AND length(address) <= 320
GROUP BY m.mail_account_id, address
ON CONFLICT (mail_account_id, address) DO NOTHING;

-- Mail the SMTP server already accepted, so Bcc recipients, who are missing
-- from the Sent copy, count too.
INSERT INTO mail_correspondents (mail_account_id, workspace_id, address, name, last_sent_at)
SELECT o.mail_account_id, o.workspace_id, lower(trim(coalesce(json_extract(r.value, '$.address'), ''))) AS address,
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
  AND address LIKE '_%@_%' AND address NOT GLOB '*[ <>,;"()]*' AND length(address) <= 320
GROUP BY o.mail_account_id, address
ON CONFLICT (mail_account_id, address) DO UPDATE SET
    name = CASE WHEN excluded.name <> '' AND (mail_correspondents.name = ''
            OR excluded.last_sent_at >= mail_correspondents.last_sent_at)
        THEN excluded.name ELSE mail_correspondents.name END,
    last_sent_at = max(mail_correspondents.last_sent_at, excluded.last_sent_at);

INSERT INTO mail_correspondents (mail_account_id, workspace_id, address, name, last_received_at)
SELECT m.mail_account_id, m.workspace_id, lower(trim(m.from_address)) AS address, trim(m.from_name), max(m.received_at)
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id
JOIN mail_accounts a ON a.id = m.mail_account_id
WHERE m.is_draft = 0 AND m.from_address <> '' AND f.role NOT IN ('sent', 'drafts', 'spam', 'trash')
  AND lower(m.from_address) <> lower(a.email)
  AND address LIKE '_%@_%' AND trim(m.from_address) NOT GLOB '*[ <>,;"()]*' AND length(trim(m.from_address)) <= 320
GROUP BY m.mail_account_id, address
ON CONFLICT (mail_account_id, address) DO UPDATE SET
    name = CASE WHEN mail_correspondents.name = '' THEN excluded.name ELSE mail_correspondents.name END,
    last_received_at = excluded.last_received_at;

-- +goose Down
DROP TRIGGER record_mail_correspondents_outbox;
DROP TRIGGER record_mail_correspondents_received;
DROP TRIGGER record_mail_correspondents_sent;
DROP INDEX idx_mail_correspondents_ws_address;
DROP TABLE mail_correspondents;
