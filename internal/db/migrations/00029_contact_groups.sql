-- +goose Up
-- Normalize the earlier local cnt_<uuid> UID into the membership index.
-- Keep the original card bytes and versions.
ALTER TABLE contacts ADD COLUMN uid TEXT NOT NULL DEFAULT '';
UPDATE contacts SET uid = lower(substr(id, 5));
CREATE UNIQUE INDEX contacts_by_uid ON contacts(workspace_id, address_book_id, uid);

CREATE TABLE contact_groups (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    address_book_id TEXT NOT NULL,
    uid TEXT NOT NULL,
    name TEXT NOT NULL COLLATE NOCASE,
    card TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY (workspace_id, address_book_id) REFERENCES address_books(workspace_id, id) ON DELETE CASCADE,
    UNIQUE (workspace_id, address_book_id, name),
    UNIQUE (workspace_id, address_book_id, uid)
);
CREATE INDEX contact_groups_by_book ON contact_groups(workspace_id, address_book_id, id);

-- Group membership is expressed in vCard UIDs. A member can be received
-- before its Contact, so only the group side is a foreign key.
CREATE TABLE contact_group_members (
    group_id TEXT NOT NULL REFERENCES contact_groups(id) ON DELETE CASCADE,
    member_uid TEXT NOT NULL,
    PRIMARY KEY (group_id, member_uid)
);
CREATE INDEX contact_group_members_by_uid ON contact_group_members(member_uid, group_id);

-- +goose Down
DROP TABLE contact_group_members;
DROP TABLE contact_groups;
DROP INDEX contacts_by_uid;
ALTER TABLE contacts DROP COLUMN uid;
