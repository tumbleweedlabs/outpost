-- +goose Up
-- Persist lightweight suppression markers for permanently purged (deleted,
-- emptied, or 30-day expired) declined synced Received Invitations so later
-- incremental syncs and full resyncs do not resurrect them while remote
-- self-PARTSTAT stays declined (or resets to needs_action on organizer
-- reschedule), while still bringing them back live if accepted or marked
-- tentative on another device. For single recurring occurrences
-- (recurrence_id <> ''), override_ical retains the declined RECURRENCE-ID
-- override VCALENDAR so outbound sync re-composes the provider payload without
-- ever pushing a local hide EXDATE upstream.

CREATE TABLE calendar_decline_suppressions (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    calendar_id TEXT NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
    uid TEXT NOT NULL,
    recurrence_id TEXT NOT NULL DEFAULT '',
    override_ical TEXT NOT NULL DEFAULT '',
    dav_href TEXT NOT NULL DEFAULT '',
    suppressed_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, calendar_id, uid, recurrence_id)
);

CREATE INDEX idx_calendar_decline_suppressions_calendar
    ON calendar_decline_suppressions (workspace_id, calendar_id);

CREATE INDEX idx_calendar_decline_suppressions_href
    ON calendar_decline_suppressions (workspace_id, calendar_id, dav_href)
    WHERE dav_href <> '';

-- +goose Down
DROP TABLE IF EXISTS calendar_decline_suppressions;
