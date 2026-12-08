-- +goose Up
-- Optional private Outpost-only link from a Calendar event back to a source
-- Mail message (for example, created via Mail's "Add to calendar"). Strictly
-- local to Outpost's DB: never serialized into iCalendar VEVENTs, CalDAV,
-- Google sync, exports, or outgoing attendee invitations.
CREATE TABLE calendar_event_email_links (
    event_id TEXT PRIMARY KEY REFERENCES calendar_events(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    mail_account_id TEXT NOT NULL DEFAULT '',
    message_id_header TEXT NOT NULL DEFAULT '',
    subject TEXT NOT NULL DEFAULT '',
    sender TEXT NOT NULL DEFAULT '',
    sent_at TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX idx_calendar_event_email_links_workspace_event
    ON calendar_event_email_links (workspace_id, event_id);

CREATE INDEX idx_calendar_event_email_links_workspace_message_id
    ON calendar_event_email_links (workspace_id, message_id_header)
    WHERE message_id_header <> '';

-- +goose Down
DROP INDEX IF EXISTS idx_calendar_event_email_links_workspace_message_id;
DROP INDEX IF EXISTS idx_calendar_event_email_links_workspace_event;
DROP TABLE IF EXISTS calendar_event_email_links;
