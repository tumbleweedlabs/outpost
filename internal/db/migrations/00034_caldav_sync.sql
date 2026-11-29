-- +goose Up
ALTER TABLE calendars ADD COLUMN dav_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE calendars ADD COLUMN dav_color_alpha TEXT NOT NULL DEFAULT 'FF';
ALTER TABLE calendars ADD COLUMN dav_symbolic_color TEXT NOT NULL DEFAULT '';
ALTER TABLE calendars ADD COLUMN dav_order INTEGER NOT NULL DEFAULT 0;

CREATE INDEX calendar_event_report_order ON calendar_events(calendar_id, id);

-- Keep the latest change for each member URL, including removed members. A
-- recreation of the same member URL replaces its tombstone.
CREATE TABLE calendar_dav_changes (
    calendar_id TEXT NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    revision INTEGER NOT NULL,
    event_id TEXT,
    PRIMARY KEY (calendar_id, name),
    UNIQUE (calendar_id, revision)
);

INSERT INTO calendar_dav_changes (calendar_id, name, revision, event_id)
SELECT calendar_id, coalesce(dav_name, id || '.ics'),
    row_number() OVER (PARTITION BY calendar_id ORDER BY id), id
FROM calendar_events;

UPDATE calendars SET dav_revision = coalesce(
    (SELECT max(revision) FROM calendar_dav_changes WHERE calendar_id = calendars.id), 0);

-- +goose StatementBegin
CREATE TRIGGER record_calendar_dav_insert AFTER INSERT ON calendar_events
BEGIN
    UPDATE calendars SET dav_revision = dav_revision + 1 WHERE id = new.calendar_id;
    INSERT INTO calendar_dav_changes (calendar_id, name, revision, event_id)
    SELECT id, coalesce(new.dav_name, new.id || '.ics'), dav_revision, new.id
    FROM calendars WHERE id = new.calendar_id
    ON CONFLICT (calendar_id, name) DO UPDATE SET revision = excluded.revision, event_id = excluded.event_id;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER record_calendar_dav_update AFTER UPDATE ON calendar_events
WHEN new.version IS NOT old.version OR new.ical IS NOT old.ical OR
    new.calendar_id IS NOT old.calendar_id OR new.dav_name IS NOT old.dav_name
BEGIN
    UPDATE calendars SET dav_revision = dav_revision + 1 WHERE id = old.calendar_id
      AND (old.calendar_id != new.calendar_id OR coalesce(old.dav_name, old.id || '.ics') != coalesce(new.dav_name, new.id || '.ics'));
    INSERT INTO calendar_dav_changes (calendar_id, name, revision, event_id)
    SELECT id, coalesce(old.dav_name, old.id || '.ics'), dav_revision, NULL
    FROM calendars WHERE id = old.calendar_id
      AND (old.calendar_id != new.calendar_id OR coalesce(old.dav_name, old.id || '.ics') != coalesce(new.dav_name, new.id || '.ics'))
    ON CONFLICT (calendar_id, name) DO UPDATE SET revision = excluded.revision, event_id = NULL;

    UPDATE calendars SET dav_revision = dav_revision + 1 WHERE id = new.calendar_id;
    INSERT INTO calendar_dav_changes (calendar_id, name, revision, event_id)
    SELECT id, coalesce(new.dav_name, new.id || '.ics'), dav_revision, new.id
    FROM calendars WHERE id = new.calendar_id
    ON CONFLICT (calendar_id, name) DO UPDATE SET revision = excluded.revision, event_id = excluded.event_id;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER record_calendar_dav_delete AFTER DELETE ON calendar_events
BEGIN
    UPDATE calendars SET dav_revision = dav_revision + 1 WHERE id = old.calendar_id;
    INSERT INTO calendar_dav_changes (calendar_id, name, revision, event_id)
    SELECT id, coalesce(old.dav_name, old.id || '.ics'), dav_revision, NULL
    FROM calendars WHERE id = old.calendar_id
    ON CONFLICT (calendar_id, name) DO UPDATE SET revision = excluded.revision, event_id = NULL;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER record_calendar_dav_properties AFTER UPDATE OF name, color, dav_color_alpha, dav_symbolic_color, dav_order ON calendars
WHEN new.name IS NOT old.name OR new.color IS NOT old.color OR
    new.dav_color_alpha IS NOT old.dav_color_alpha OR new.dav_symbolic_color IS NOT old.dav_symbolic_color OR
    new.dav_order IS NOT old.dav_order
BEGIN
    UPDATE calendars SET dav_revision = dav_revision + 1 WHERE id = new.id;
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER record_calendar_dav_properties;
DROP TRIGGER record_calendar_dav_delete;
DROP TRIGGER record_calendar_dav_update;
DROP TRIGGER record_calendar_dav_insert;
DROP TABLE calendar_dav_changes;
DROP INDEX calendar_event_report_order;
ALTER TABLE calendars DROP COLUMN dav_order;
ALTER TABLE calendars DROP COLUMN dav_symbolic_color;
ALTER TABLE calendars DROP COLUMN dav_color_alpha;
ALTER TABLE calendars DROP COLUMN dav_revision;
