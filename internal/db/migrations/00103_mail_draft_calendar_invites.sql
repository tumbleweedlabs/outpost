-- +goose Up
ALTER TABLE mail_drafts ADD COLUMN calendar_invite_json TEXT NOT NULL DEFAULT '';
ALTER TABLE mail_outbox ADD COLUMN calendar_event_state TEXT NOT NULL DEFAULT 'none' CHECK (calendar_event_state IN ('none', 'pending', 'created', 'skipped'));
ALTER TABLE mail_outbox ADD COLUMN calendar_event_ical TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE mail_outbox DROP COLUMN calendar_event_ical;
ALTER TABLE mail_outbox DROP COLUMN calendar_event_state;
ALTER TABLE mail_drafts DROP COLUMN calendar_invite_json;
