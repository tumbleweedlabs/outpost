-- +goose Up
-- An event saved to a local Calendar from an email invitation. It remembers
-- the Mail Account that received the invitation and the address it was sent
-- to, so answering the event in Calendar emails the organizer from that
-- account. message_id_header and references_json thread that answer under the
-- invitation. An event on a synced Calendar needs no row: the provider sends
-- its answers.
CREATE TABLE calendar_event_invitations (
    event_id TEXT PRIMARY KEY REFERENCES calendar_events(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    attendee_address TEXT NOT NULL,
    message_id_header TEXT NOT NULL DEFAULT '',
    references_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- A cancellation applied from email deletes the event. This remembers its
-- organizer and version, so an older invitation for the same UID can't bring
-- the event back.
CREATE TABLE calendar_invitation_cancellations (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    uid TEXT NOT NULL,
    organizer_address TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    stamp TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, uid)
);

-- Finds every saved copy of an invitation's event, across Calendars.
CREATE INDEX calendar_event_workspace_uid ON calendar_events(workspace_id, uid);

-- +goose Down
DROP INDEX calendar_event_workspace_uid;
DROP TABLE calendar_invitation_cancellations;
DROP TABLE calendar_event_invitations;
