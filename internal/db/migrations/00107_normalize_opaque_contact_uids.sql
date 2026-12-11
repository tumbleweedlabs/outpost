-- +goose Up
-- Re-normalize stored urn:uuid:-prefixed opaque UIDs in contacts.uid,
-- contact_groups.uid, contact_group_members.member_uid, and contact_trash.uid
-- to match contacts.NormalizeUID after stripping urn:uuid: on non-UUID opaque
-- UIDs (and urn:uuid:cnt_<uuid>). Collision-safe; forward only.

WITH RECURSIVE stripped(id, workspace_id, address_book_id, uid) AS (
    SELECT id, workspace_id, address_book_id, uid
    FROM contacts
    WHERE lower(substr(uid, 1, 9)) = 'urn:uuid:' AND length(uid) > 9 AND trim(substr(uid, 10)) != ''
    UNION ALL
    SELECT id, workspace_id, address_book_id, substr(uid, 10)
    FROM stripped
    WHERE lower(substr(uid, 1, 9)) = 'urn:uuid:' AND length(uid) > 9 AND trim(substr(uid, 10)) != ''
),
normalized AS (
    SELECT
        id,
        workspace_id,
        address_book_id,
        CASE
            WHEN length(uid) = 36 AND lower(uid) GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
                THEN lower(uid)
            WHEN substr(uid, 1, 4) = 'cnt_' AND length(uid) = 40 AND lower(substr(uid, 5)) GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
                THEN lower(substr(uid, 5))
            ELSE uid
        END AS target_uid
    FROM stripped
    WHERE NOT (lower(substr(uid, 1, 9)) = 'urn:uuid:' AND length(uid) > 9 AND trim(substr(uid, 10)) != '')
),
winners AS (
    SELECT
        n.id,
        n.target_uid,
        ROW_NUMBER() OVER (PARTITION BY n.workspace_id, n.address_book_id, n.target_uid ORDER BY n.id) AS rn
    FROM normalized n
    WHERE NOT EXISTS (
        SELECT 1 FROM contacts existing
        WHERE existing.workspace_id = n.workspace_id
          AND existing.address_book_id = n.address_book_id
          AND existing.uid = n.target_uid
          AND existing.id != n.id
    )
      AND NOT EXISTS (
        SELECT 1 FROM contact_groups g
        WHERE g.workspace_id = n.workspace_id
          AND g.address_book_id = n.address_book_id
          AND g.uid = n.target_uid
    )
)
UPDATE contacts
SET uid = (SELECT w.target_uid FROM winners w WHERE w.id = contacts.id AND w.rn = 1)
WHERE EXISTS (SELECT 1 FROM winners w WHERE w.id = contacts.id AND w.rn = 1);

WITH RECURSIVE stripped(id, workspace_id, address_book_id, uid) AS (
    SELECT id, workspace_id, address_book_id, uid
    FROM contact_groups
    WHERE lower(substr(uid, 1, 9)) = 'urn:uuid:' AND length(uid) > 9 AND trim(substr(uid, 10)) != ''
    UNION ALL
    SELECT id, workspace_id, address_book_id, substr(uid, 10)
    FROM stripped
    WHERE lower(substr(uid, 1, 9)) = 'urn:uuid:' AND length(uid) > 9 AND trim(substr(uid, 10)) != ''
),
normalized AS (
    SELECT
        id,
        workspace_id,
        address_book_id,
        CASE
            WHEN length(uid) = 36 AND lower(uid) GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
                THEN lower(uid)
            WHEN substr(uid, 1, 4) = 'cnt_' AND length(uid) = 40 AND lower(substr(uid, 5)) GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
                THEN lower(substr(uid, 5))
            ELSE uid
        END AS target_uid
    FROM stripped
    WHERE NOT (lower(substr(uid, 1, 9)) = 'urn:uuid:' AND length(uid) > 9 AND trim(substr(uid, 10)) != '')
),
winners AS (
    SELECT
        n.id,
        n.target_uid,
        ROW_NUMBER() OVER (PARTITION BY n.workspace_id, n.address_book_id, n.target_uid ORDER BY n.id) AS rn
    FROM normalized n
    WHERE NOT EXISTS (
        SELECT 1 FROM contact_groups existing
        WHERE existing.workspace_id = n.workspace_id
          AND existing.address_book_id = n.address_book_id
          AND existing.uid = n.target_uid
          AND existing.id != n.id
    )
      AND NOT EXISTS (
        SELECT 1 FROM contacts c
        WHERE c.workspace_id = n.workspace_id
          AND c.address_book_id = n.address_book_id
          AND c.uid = n.target_uid
    )
)
UPDATE contact_groups
SET uid = (SELECT w.target_uid FROM winners w WHERE w.id = contact_groups.id AND w.rn = 1)
WHERE EXISTS (SELECT 1 FROM winners w WHERE w.id = contact_groups.id AND w.rn = 1);

WITH RECURSIVE stripped(group_id, member_uid) AS (
    SELECT group_id, member_uid
    FROM contact_group_members
    WHERE lower(substr(member_uid, 1, 9)) = 'urn:uuid:' AND length(member_uid) > 9 AND trim(substr(member_uid, 10)) != ''
    UNION ALL
    SELECT group_id, substr(member_uid, 10)
    FROM stripped
    WHERE lower(substr(member_uid, 1, 9)) = 'urn:uuid:' AND length(member_uid) > 9 AND trim(substr(member_uid, 10)) != ''
)
INSERT OR IGNORE INTO contact_group_members (group_id, member_uid)
SELECT
    group_id,
    CASE
        WHEN length(member_uid) = 36 AND lower(member_uid) GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
            THEN lower(member_uid)
        WHEN substr(member_uid, 1, 4) = 'cnt_' AND length(member_uid) = 40 AND lower(substr(member_uid, 5)) GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
            THEN lower(substr(member_uid, 5))
        ELSE member_uid
    END
FROM stripped
WHERE NOT (lower(substr(member_uid, 1, 9)) = 'urn:uuid:' AND length(member_uid) > 9 AND trim(substr(member_uid, 10)) != '');

DELETE FROM contact_group_members
WHERE lower(substr(member_uid, 1, 9)) = 'urn:uuid:' AND length(member_uid) > 9 AND trim(substr(member_uid, 10)) != '';

WITH RECURSIVE stripped(id, uid) AS (
    SELECT id, uid
    FROM contact_trash
    WHERE lower(substr(uid, 1, 9)) = 'urn:uuid:' AND length(uid) > 9 AND trim(substr(uid, 10)) != ''
    UNION ALL
    SELECT id, substr(uid, 10)
    FROM stripped
    WHERE lower(substr(uid, 1, 9)) = 'urn:uuid:' AND length(uid) > 9 AND trim(substr(uid, 10)) != ''
),
normalized AS (
    SELECT
        id,
        CASE
            WHEN length(uid) = 36 AND lower(uid) GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
                THEN lower(uid)
            WHEN substr(uid, 1, 4) = 'cnt_' AND length(uid) = 40 AND lower(substr(uid, 5)) GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
                THEN lower(substr(uid, 5))
            ELSE uid
        END AS target_uid
    FROM stripped
    WHERE NOT (lower(substr(uid, 1, 9)) = 'urn:uuid:' AND length(uid) > 9 AND trim(substr(uid, 10)) != '')
)
UPDATE contact_trash
SET uid = (SELECT n.target_uid FROM normalized n WHERE n.id = contact_trash.id)
WHERE EXISTS (SELECT 1 FROM normalized n WHERE n.id = contact_trash.id);

UPDATE contacts_fts
SET "groups" = (
    SELECT g.names
    FROM contacts_fts_entries e
    JOIN contact_search_group_names g ON g.contact_id = e.contact_id
    WHERE e.fts_rowid = contacts_fts.rowid
)
WHERE EXISTS (
    SELECT 1
    FROM contacts_fts_entries e
    JOIN contact_search_group_names g ON g.contact_id = e.contact_id
    WHERE e.fts_rowid = contacts_fts.rowid
      AND contacts_fts."groups" IS NOT g.names
);

-- +goose Down
-- Forward-only data normalization; original raw UID spellings remain preserved
-- inside the lossless vCard payloads.
