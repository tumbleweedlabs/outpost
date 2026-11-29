-- +goose Up
CREATE VIRTUAL TABLE calendar_fts USING fts5(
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

-- The event token lets a write replace or remove all documents for its
-- event without scanning FTS. User queries target the four content fields.
CREATE VIEW calendar_search_updates AS SELECT id, workspace_id, ical FROM calendar_events;

-- Use the same projection for backfill and every canonical writer, including
-- bulk upserts. FTS changes commit or roll back with the event mutation.
-- +goose StatementBegin
CREATE TRIGGER refresh_calendar_search INSTEAD OF INSERT ON calendar_search_updates
BEGIN
    DELETE FROM calendar_fts WHERE calendar_fts MATCH 'event_token : evt' || lower(hex(NEW.id));
    INSERT INTO calendar_fts (ws_token, event_token, event_id, recurrence_id, starts_at, summary, location, attendees, description)
    SELECT 'ws' || lower(hex(NEW.workspace_id)), 'evt' || lower(hex(NEW.id)), NEW.id,
        value->>'Source', value->>'Start', value->>'Summary', value->>'Location', value->>'Attendees', value->>'Description'
    FROM json_each(outpost_calendar_search_documents(NEW.ical))
    WHERE type = 'object';
END;
-- +goose StatementEnd

INSERT INTO calendar_search_updates SELECT id, workspace_id, ical FROM calendar_events;

-- +goose StatementBegin
CREATE TRIGGER index_calendar_event AFTER INSERT ON calendar_events
BEGIN
    INSERT INTO calendar_search_updates VALUES (NEW.id, NEW.workspace_id, NEW.ical);
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER reindex_calendar_event AFTER UPDATE OF ical, workspace_id ON calendar_events
WHEN OLD.ical IS NOT NEW.ical OR OLD.workspace_id IS NOT NEW.workspace_id
BEGIN
    INSERT INTO calendar_search_updates VALUES (NEW.id, NEW.workspace_id, NEW.ical);
END;
-- +goose StatementEnd

-- Cascading Calendar and Workspace deletes also pass through this trigger.
-- +goose StatementBegin
CREATE TRIGGER unindex_calendar_event AFTER DELETE ON calendar_events
BEGIN
    DELETE FROM calendar_fts WHERE calendar_fts MATCH 'event_token : evt' || lower(hex(OLD.id));
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER unindex_calendar_event;
DROP TRIGGER reindex_calendar_event;
DROP TRIGGER index_calendar_event;
DROP TRIGGER refresh_calendar_search;
DROP VIEW calendar_search_updates;
DROP TABLE calendar_fts;
