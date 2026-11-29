-- +goose Up
CREATE VIRTUAL TABLE contacts_fts USING fts5(
    ws_token,
    contact_id UNINDEXED,
    display_name,
    aliases,
    emails,
    phones,
    org_title,
    "groups",
    categories,
    notes,
    tokenize = 'unicode61 remove_diacritics 2',
    prefix = '2 3'
);

CREATE TABLE contacts_fts_entries (
    fts_rowid INTEGER PRIMARY KEY,
    contact_id TEXT NOT NULL UNIQUE REFERENCES contacts(id) ON DELETE CASCADE
);

-- Delete the search document even when an Address Book or Workspace cascades
-- the Contact delete. Writers do not have to coordinate a second transaction.
-- +goose StatementBegin
CREATE TRIGGER delete_contacts_fts_entry AFTER DELETE ON contacts_fts_entries
BEGIN
    DELETE FROM contacts_fts WHERE rowid = OLD.fts_rowid;
END;
-- +goose StatementEnd

CREATE VIEW contact_search_group_names AS
SELECT c.id AS contact_id, coalesce((
    SELECT group_concat(name, char(10)) FROM (
        SELECT g.name
        FROM contact_group_members m JOIN contact_groups g ON g.id = m.group_id
        WHERE m.member_uid = c.uid AND g.workspace_id = c.workspace_id AND g.address_book_id = c.address_book_id
        ORDER BY g.id
    )
), '') AS names
FROM contacts c;

CREATE VIEW contact_search_source AS
SELECT e.fts_rowid, c.workspace_id, 'ws' || lower(hex(c.workspace_id)) AS ws_token,
    c.id AS contact_id, outpost_contact_search_fields(c.card) AS fields, g.names AS "groups"
FROM contacts c
JOIN contacts_fts_entries e ON e.contact_id = c.id
JOIN contact_search_group_names g ON g.contact_id = c.id;

INSERT INTO contacts_fts_entries (contact_id) SELECT id FROM contacts;
-- OFFSET keeps the SQL card projection from being flattened into the outer SELECT.
INSERT INTO contacts_fts (rowid, ws_token, contact_id, display_name, aliases, emails, phones, org_title, "groups", categories, notes)
SELECT fts_rowid, ws_token, contact_id, fields->>'Name', fields->>'Aliases',
    fields->>'Emails', fields->>'Phones', fields->>'OrgTitle', "groups", fields->>'Categories', fields->>'Notes'
FROM (SELECT * FROM contact_search_source LIMIT -1 OFFSET 0) AS projected;

-- +goose Down
DROP VIEW contact_search_source;
DROP VIEW contact_search_group_names;
DROP TRIGGER delete_contacts_fts_entry;
DROP TABLE contacts_fts_entries;
DROP TABLE contacts_fts;
