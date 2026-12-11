-- +goose Up
-- Restorable Trash for Calendar events and Contacts. Trashed items move out of
-- the live calendar_events and contacts tables so CalDAV, CardDAV, live FTS5,
-- reminders, Birthdays, and external sync never see or collide with them, while
-- preserving full payloads, private links, and former Contact Group memberships
-- for 30 days. Deleting a parent Calendar, Address Book, or Workspace cascades
-- to purge its trashed items.

CREATE TABLE calendar_event_trash (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    calendar_id TEXT NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
    uid TEXT NOT NULL,
    dav_name TEXT,
    ical TEXT NOT NULL,
    summary TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    unresolved_start_zone TEXT NOT NULL DEFAULT '',
    ends_at TEXT NOT NULL DEFAULT '',
    unresolved_end_zone TEXT NOT NULL DEFAULT '',
    editable_start INTEGER NOT NULL DEFAULT 0,
    recurring INTEGER NOT NULL DEFAULT 0,
    email_link_json TEXT NOT NULL DEFAULT '',
    invitation_json TEXT NOT NULL DEFAULT '',
    deleted_at TEXT NOT NULL
);

CREATE INDEX idx_calendar_event_trash_workspace_deleted
    ON calendar_event_trash (workspace_id, deleted_at DESC, id DESC);
CREATE INDEX idx_calendar_event_trash_deleted
    ON calendar_event_trash (deleted_at);
CREATE INDEX idx_calendar_event_trash_calendar
    ON calendar_event_trash (calendar_id);

CREATE VIRTUAL TABLE calendar_trash_fts USING fts5(
    ws_token,
    event_token,
    event_id UNINDEXED,
    recurrence_id UNINDEXED,
    starts_at UNINDEXED,
    summary,
    location,
    attendees,
    description,
    tokenize = 'unicode61 remove_diacritics 2',
    prefix = '2 3'
);

-- +goose StatementBegin
CREATE TRIGGER index_calendar_event_trash AFTER INSERT ON calendar_event_trash
BEGIN
    DELETE FROM calendar_trash_fts WHERE calendar_trash_fts MATCH 'event_token : evt' || lower(hex(NEW.id));
    INSERT INTO calendar_trash_fts (ws_token, event_token, event_id, recurrence_id, starts_at, summary, location, attendees, description)
    SELECT 'ws' || lower(hex(NEW.workspace_id)), 'evt' || lower(hex(NEW.id)), NEW.id,
        value->>'Source', value->>'Start', value->>'Summary', value->>'Location', value->>'Attendees', value->>'Description'
    FROM json_each(outpost_calendar_search_documents(NEW.ical))
    WHERE type = 'object';
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER unindex_calendar_event_trash AFTER DELETE ON calendar_event_trash
BEGIN
    DELETE FROM calendar_trash_fts WHERE calendar_trash_fts MATCH 'event_token : evt' || lower(hex(OLD.id));
END;
-- +goose StatementEnd

CREATE TABLE contact_trash (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    address_book_id TEXT NOT NULL REFERENCES address_books(id) ON DELETE CASCADE,
    uid TEXT NOT NULL,
    dav_name TEXT,
    first_name TEXT NOT NULL DEFAULT '',
    last_name TEXT NOT NULL DEFAULT '',
    organization TEXT NOT NULL DEFAULT '',
    card TEXT NOT NULL,
    groups_json TEXT NOT NULL DEFAULT '[]',
    groups_text TEXT NOT NULL DEFAULT '',
    deleted_at TEXT NOT NULL
);

CREATE INDEX idx_contact_trash_workspace_deleted
    ON contact_trash (workspace_id, deleted_at DESC, id DESC);
CREATE INDEX idx_contact_trash_deleted
    ON contact_trash (deleted_at);
CREATE INDEX idx_contact_trash_address_book
    ON contact_trash (address_book_id);

CREATE VIRTUAL TABLE contact_trash_fts USING fts5(
    ws_token,
    contact_token,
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

-- +goose StatementBegin
CREATE TRIGGER index_contact_trash AFTER INSERT ON contact_trash
BEGIN
    DELETE FROM contact_trash_fts WHERE contact_trash_fts MATCH 'contact_token : cnt' || lower(hex(NEW.id));
    INSERT INTO contact_trash_fts (ws_token, contact_token, contact_id, display_name, aliases, emails, phones, org_title, "groups", categories, notes)
    SELECT 'ws' || lower(hex(NEW.workspace_id)), 'cnt' || lower(hex(NEW.id)), NEW.id,
        fields->>'Name', fields->>'Aliases', fields->>'Emails', fields->>'Phones',
        fields->>'OrgTitle', NEW.groups_text, fields->>'Categories', fields->>'Notes'
    FROM (SELECT outpost_contact_search_fields(NEW.card) AS fields);
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER unindex_contact_trash AFTER DELETE ON contact_trash
BEGIN
    DELETE FROM contact_trash_fts WHERE contact_trash_fts MATCH 'contact_token : cnt' || lower(hex(OLD.id));
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER unindex_contact_trash;
DROP TRIGGER index_contact_trash;
DROP TABLE contact_trash_fts;
DROP TABLE contact_trash;
DROP TRIGGER unindex_calendar_event_trash;
DROP TRIGGER index_calendar_event_trash;
DROP TABLE calendar_trash_fts;
DROP TABLE calendar_event_trash;
