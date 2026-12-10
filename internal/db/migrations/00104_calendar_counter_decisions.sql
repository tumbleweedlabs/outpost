-- +goose Up
-- Records an organizer's accept or decline decision on an incoming iMIP
-- METHOD:COUNTER proposal. Keyed by the proposal's identity (workspace, event
-- UID, recurrence ID, normalized attendee address, and DTSTAMP) with an index
-- on (workspace_id, message_id_header) so the decision survives Mail folder
-- moves and re-delivery.
CREATE TABLE IF NOT EXISTS calendar_counter_decisions (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    event_uid TEXT NOT NULL,
    recurrence_id TEXT NOT NULL DEFAULT '',
    attendee_address TEXT NOT NULL,
    stamp TEXT NOT NULL,
    message_id_header TEXT NOT NULL DEFAULT '',
    decision TEXT NOT NULL CHECK (decision IN ('accepted', 'declined')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, event_uid, recurrence_id, attendee_address, stamp)
);

CREATE INDEX IF NOT EXISTS idx_calendar_counter_decisions_workspace_message_id
    ON calendar_counter_decisions (workspace_id, message_id_header)
    WHERE message_id_header <> '';

-- +goose Down
DROP INDEX IF EXISTS idx_calendar_counter_decisions_workspace_message_id;
DROP TABLE IF EXISTS calendar_counter_decisions;
