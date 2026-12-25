-- +goose Up
CREATE INDEX calendar_events_workspace_occurrence
    ON calendar_events(workspace_id, id, calendar_id, recurring, starts_at, ends_at);

CREATE INDEX calendar_event_invitations_workspace
    ON calendar_event_invitations(workspace_id, event_id);

CREATE TABLE contact_birthdays (
    contact_id TEXT PRIMARY KEY REFERENCES contacts(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    birth_month INTEGER NOT NULL CHECK (birth_month BETWEEN 1 AND 12),
    birth_day INTEGER NOT NULL CHECK (birth_day BETWEEN 1 AND 31),
    birth_mmdd INTEGER NOT NULL CHECK (birth_mmdd BETWEEN 101 AND 1231),
    summary TEXT NOT NULL
);

CREATE INDEX contact_birthdays_workspace_mmdd_contact
    ON contact_birthdays(workspace_id, birth_mmdd, contact_id);

-- OFFSET prevents SQLite from flattening the scalar UDF call across projections.
INSERT INTO contact_birthdays (contact_id, workspace_id, birth_month, birth_day, birth_mmdd, summary)
SELECT
    contact_id,
    workspace_id,
    CAST(projected->>'month' AS INTEGER),
    CAST(projected->>'day' AS INTEGER),
    CAST(projected->>'month' AS INTEGER) * 100 + CAST(projected->>'day' AS INTEGER),
    CAST(projected->>'summary' AS TEXT)
FROM (
    SELECT
        id AS contact_id,
        workspace_id,
        outpost_contact_birthday(first_name, last_name, organization, card) AS projected
    FROM contacts
    LIMIT -1 OFFSET 0
)
WHERE projected IS NOT NULL;

-- +goose Down
DROP INDEX contact_birthdays_workspace_mmdd_contact;
DROP TABLE contact_birthdays;
DROP INDEX calendar_event_invitations_workspace;
DROP INDEX calendar_events_workspace_occurrence;
