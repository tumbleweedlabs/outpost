-- +goose Up
-- Track Calendar Trash rows created via Received Invitation decline
-- (trash_reason = 'decline') and organizer cancellations applied while trashed
-- (cancelled_at), add a (workspace_id, uid) lookup index for Mail Invite Card
-- and restore reconciliation, and keep calendar_trash_fts synchronized when a
-- trashed row's iCalendar payload is updated in place.

ALTER TABLE calendar_event_trash
    ADD COLUMN trash_reason TEXT NOT NULL DEFAULT 'delete'
        CHECK (trash_reason IN ('delete', 'decline'));

ALTER TABLE calendar_event_trash
    ADD COLUMN cancelled_at TEXT NOT NULL DEFAULT '';

CREATE INDEX idx_calendar_event_trash_workspace_uid
    ON calendar_event_trash (workspace_id, uid);

-- +goose StatementBegin
CREATE TRIGGER reindex_calendar_event_trash AFTER UPDATE OF ical ON calendar_event_trash
BEGIN
    DELETE FROM calendar_trash_fts WHERE calendar_trash_fts MATCH 'event_token : evt' || lower(hex(NEW.id));
    INSERT INTO calendar_trash_fts (ws_token, event_token, event_id, recurrence_id, starts_at, summary, location, attendees, description)
    SELECT 'ws' || lower(hex(NEW.workspace_id)), 'evt' || lower(hex(NEW.id)), NEW.id,
        value->>'Source', value->>'Start', value->>'Summary', value->>'Location', value->>'Attendees', value->>'Description'
    FROM json_each(outpost_calendar_search_documents(NEW.ical))
    WHERE type = 'object';
END;
-- +goose StatementEnd

-- +goose Down
-- Forward-only migration: declined Calendar Trash metadata cannot be
-- represented in the earlier schema.
