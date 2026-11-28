-- +goose Up
-- A group UID is its identity. Distinct imported cards can share a display name.
-- The normal named create and rename operations still check for name conflicts.
-- Forward only. Downgrading could discard distinct groups with the same name.
CREATE TABLE contact_groups_import (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    address_book_id TEXT NOT NULL,
    uid TEXT NOT NULL,
    name TEXT NOT NULL COLLATE NOCASE,
    card TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY (workspace_id, address_book_id) REFERENCES address_books(workspace_id, id) ON DELETE CASCADE,
    UNIQUE (workspace_id, address_book_id, uid)
);

INSERT INTO contact_groups_import SELECT * FROM contact_groups;

CREATE TABLE contact_group_members_import (
    group_id TEXT NOT NULL REFERENCES contact_groups_import(id) ON DELETE CASCADE,
    member_uid TEXT NOT NULL,
    PRIMARY KEY (group_id, member_uid)
);
INSERT INTO contact_group_members_import SELECT * FROM contact_group_members;

DROP TABLE contact_group_members;
DROP TABLE contact_groups;
ALTER TABLE contact_groups_import RENAME TO contact_groups;
ALTER TABLE contact_group_members_import RENAME TO contact_group_members;
CREATE INDEX contact_groups_by_book ON contact_groups(workspace_id, address_book_id, id);
CREATE INDEX contact_groups_by_name ON contact_groups(workspace_id, address_book_id, name);
CREATE INDEX contact_group_members_by_uid ON contact_group_members(member_uid, group_id);
