-- +goose Up
-- A draft that answers a message: the message it replies to or forwards, and
-- the original quoted below what the User writes. The source is not a foreign
-- key, so a draft survives its source message being deleted; in_reply_to and
-- references_json already hold the threading headers taken from it.
ALTER TABLE mail_drafts ADD COLUMN source_message_id TEXT NOT NULL DEFAULT '';
ALTER TABLE mail_drafts ADD COLUMN source_kind TEXT NOT NULL DEFAULT ''
    CHECK (source_kind IN ('', 'reply', 'reply_all', 'forward'));
ALTER TABLE mail_drafts ADD COLUMN quote_html TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE mail_drafts DROP COLUMN quote_html;
ALTER TABLE mail_drafts DROP COLUMN source_kind;
ALTER TABLE mail_drafts DROP COLUMN source_message_id;
