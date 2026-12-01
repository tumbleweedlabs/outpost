-- +goose Up
-- The mod-sequence the server gave a message when Outpost last wrote its
-- flags. A later flag write is conditional on the message being unchanged
-- since then (CONDSTORE UNCHANGEDSINCE), so Outpost's own earlier write never
-- reads as another device's change. Zero means "use the folder's sync point".
ALTER TABLE mail_messages ADD COLUMN modseq INTEGER NOT NULL DEFAULT 0;

-- +goose Down
ALTER TABLE mail_messages DROP COLUMN modseq;
