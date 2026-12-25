-- +goose Up
-- Projected Contacts postal address (vCard ADR) index for instant Workspace
-- Smart Location autocomplete without parsing vCard blobs per keystroke.
CREATE TABLE contact_addresses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position >= 0),
    contact_name TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    formatted_address TEXT NOT NULL CHECK (formatted_address <> ''),
    normalized_address TEXT NOT NULL CHECK (normalized_address <> ''),
    search_text TEXT NOT NULL CHECK (search_text <> ''),
    UNIQUE (contact_id, position)
);

CREATE INDEX idx_contact_addresses_workspace_norm
    ON contact_addresses(workspace_id, normalized_address, contact_id, position);

CREATE INDEX idx_contact_addresses_contact
    ON contact_addresses(contact_id);

-- OFFSET prevents SQLite from flattening the scalar UDF call across projections.
INSERT INTO contact_addresses (
    workspace_id,
    contact_id,
    position,
    contact_name,
    label,
    formatted_address,
    normalized_address,
    search_text
)
SELECT
    src.workspace_id,
    src.contact_id,
    CAST(addr.value->>'position' AS INTEGER),
    CAST(addr.value->>'contact_name' AS TEXT),
    CAST(addr.value->>'label' AS TEXT),
    CAST(addr.value->>'formatted_address' AS TEXT),
    CAST(addr.value->>'normalized_address' AS TEXT),
    CAST(addr.value->>'search_text' AS TEXT)
FROM (
    SELECT
        id AS contact_id,
        workspace_id,
        outpost_contact_addresses(first_name, last_name, organization, card) AS addresses_json
    FROM contacts
    LIMIT -1 OFFSET 0
) src
JOIN json_each(src.addresses_json) addr
WHERE CAST(addr.value->>'formatted_address' AS TEXT) <> '';

-- +goose Down
DROP INDEX IF EXISTS idx_contact_addresses_contact;
DROP INDEX IF EXISTS idx_contact_addresses_workspace_norm;
DROP TABLE IF EXISTS contact_addresses;
