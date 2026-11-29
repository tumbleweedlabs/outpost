-- +goose Up
ALTER TABLE address_books ADD COLUMN dav_revision INTEGER NOT NULL DEFAULT 0;

-- Browser-created and existing cards use their stable ID as the member name.
-- A DAV-created card retains the member name supplied by its client. Contacts
-- and Contact Groups share one member namespace in their Address Book: default
-- names differ by ID prefix and the DAV writer checks both tables.
ALTER TABLE contacts ADD COLUMN dav_name TEXT;
ALTER TABLE contact_groups ADD COLUMN dav_name TEXT;
CREATE UNIQUE INDEX contact_dav_name ON contacts(address_book_id, coalesce(dav_name, id || '.vcf'));
CREATE UNIQUE INDEX contact_group_dav_name ON contact_groups(address_book_id, coalesce(dav_name, id || '.vcf'));
CREATE INDEX contact_report_order ON contacts(address_book_id, id);

-- Keep the latest change for each member URL, including removed members. A
-- recreation of the same member URL replaces its tombstone. object_id names a
-- Contact or a Contact Group; their ID prefixes tell them apart.
CREATE TABLE address_book_dav_changes (
    address_book_id TEXT NOT NULL REFERENCES address_books(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    revision INTEGER NOT NULL,
    object_id TEXT,
    PRIMARY KEY (address_book_id, name),
    UNIQUE (address_book_id, revision)
);

INSERT INTO address_book_dav_changes (address_book_id, name, revision, object_id)
SELECT address_book_id, name, row_number() OVER (PARTITION BY address_book_id ORDER BY id), id
FROM (
    SELECT address_book_id, id || '.vcf' AS name, id FROM contacts
    UNION ALL
    SELECT address_book_id, id || '.vcf' AS name, id FROM contact_groups
);

UPDATE address_books SET dav_revision = coalesce(
    (SELECT max(revision) FROM address_book_dav_changes WHERE address_book_id = address_books.id), 0);

-- +goose StatementBegin
CREATE TRIGGER record_contact_dav_insert AFTER INSERT ON contacts
BEGIN
    UPDATE address_books SET dav_revision = dav_revision + 1 WHERE id = new.address_book_id;
    INSERT INTO address_book_dav_changes (address_book_id, name, revision, object_id)
    SELECT id, coalesce(new.dav_name, new.id || '.vcf'), dav_revision, new.id
    FROM address_books WHERE id = new.address_book_id
    ON CONFLICT (address_book_id, name) DO UPDATE SET revision = excluded.revision, object_id = excluded.object_id;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER record_contact_dav_update AFTER UPDATE ON contacts
WHEN new.version IS NOT old.version OR new.card IS NOT old.card OR
    new.address_book_id IS NOT old.address_book_id OR new.dav_name IS NOT old.dav_name
BEGIN
    UPDATE address_books SET dav_revision = dav_revision + 1 WHERE id = old.address_book_id
      AND (old.address_book_id != new.address_book_id OR coalesce(old.dav_name, old.id || '.vcf') != coalesce(new.dav_name, new.id || '.vcf'));
    INSERT INTO address_book_dav_changes (address_book_id, name, revision, object_id)
    SELECT id, coalesce(old.dav_name, old.id || '.vcf'), dav_revision, NULL
    FROM address_books WHERE id = old.address_book_id
      AND (old.address_book_id != new.address_book_id OR coalesce(old.dav_name, old.id || '.vcf') != coalesce(new.dav_name, new.id || '.vcf'))
    ON CONFLICT (address_book_id, name) DO UPDATE SET revision = excluded.revision, object_id = NULL;

    UPDATE address_books SET dav_revision = dav_revision + 1 WHERE id = new.address_book_id;
    INSERT INTO address_book_dav_changes (address_book_id, name, revision, object_id)
    SELECT id, coalesce(new.dav_name, new.id || '.vcf'), dav_revision, new.id
    FROM address_books WHERE id = new.address_book_id
    ON CONFLICT (address_book_id, name) DO UPDATE SET revision = excluded.revision, object_id = excluded.object_id;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER record_contact_dav_delete AFTER DELETE ON contacts
BEGIN
    UPDATE address_books SET dav_revision = dav_revision + 1 WHERE id = old.address_book_id;
    INSERT INTO address_book_dav_changes (address_book_id, name, revision, object_id)
    SELECT id, coalesce(old.dav_name, old.id || '.vcf'), dav_revision, NULL
    FROM address_books WHERE id = old.address_book_id
    ON CONFLICT (address_book_id, name) DO UPDATE SET revision = excluded.revision, object_id = NULL;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER record_contact_group_dav_insert AFTER INSERT ON contact_groups
BEGIN
    UPDATE address_books SET dav_revision = dav_revision + 1 WHERE id = new.address_book_id;
    INSERT INTO address_book_dav_changes (address_book_id, name, revision, object_id)
    SELECT id, coalesce(new.dav_name, new.id || '.vcf'), dav_revision, new.id
    FROM address_books WHERE id = new.address_book_id
    ON CONFLICT (address_book_id, name) DO UPDATE SET revision = excluded.revision, object_id = excluded.object_id;
END;
-- +goose StatementEnd

-- Contact Groups never move between Address Books.
-- +goose StatementBegin
CREATE TRIGGER record_contact_group_dav_update AFTER UPDATE ON contact_groups
WHEN new.version IS NOT old.version OR new.card IS NOT old.card
BEGIN
    UPDATE address_books SET dav_revision = dav_revision + 1 WHERE id = new.address_book_id;
    INSERT INTO address_book_dav_changes (address_book_id, name, revision, object_id)
    SELECT id, coalesce(new.dav_name, new.id || '.vcf'), dav_revision, new.id
    FROM address_books WHERE id = new.address_book_id
    ON CONFLICT (address_book_id, name) DO UPDATE SET revision = excluded.revision, object_id = excluded.object_id;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER record_contact_group_dav_delete AFTER DELETE ON contact_groups
BEGIN
    UPDATE address_books SET dav_revision = dav_revision + 1 WHERE id = old.address_book_id;
    INSERT INTO address_book_dav_changes (address_book_id, name, revision, object_id)
    SELECT id, coalesce(old.dav_name, old.id || '.vcf'), dav_revision, NULL
    FROM address_books WHERE id = old.address_book_id
    ON CONFLICT (address_book_id, name) DO UPDATE SET revision = excluded.revision, object_id = NULL;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER record_address_book_dav_properties AFTER UPDATE OF name ON address_books
WHEN new.name IS NOT old.name
BEGIN
    UPDATE address_books SET dav_revision = dav_revision + 1 WHERE id = new.id;
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER record_address_book_dav_properties;
DROP TRIGGER record_contact_group_dav_delete;
DROP TRIGGER record_contact_group_dav_update;
DROP TRIGGER record_contact_group_dav_insert;
DROP TRIGGER record_contact_dav_delete;
DROP TRIGGER record_contact_dav_update;
DROP TRIGGER record_contact_dav_insert;
DROP TABLE address_book_dav_changes;
DROP INDEX contact_report_order;
DROP INDEX contact_group_dav_name;
DROP INDEX contact_dav_name;
ALTER TABLE contact_groups DROP COLUMN dav_name;
ALTER TABLE contacts DROP COLUMN dav_name;
ALTER TABLE address_books DROP COLUMN dav_revision;
