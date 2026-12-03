-- +goose Up
-- Pre-move mod-sequence and move hop history so a flag write-back queued
-- before or during a move keeps its CONDSTORE guard across folders.
ALTER TABLE mail_messages ADD COLUMN pre_move_modseq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mail_messages ADD COLUMN move_modseq_json TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE mail_messages DROP COLUMN move_modseq_json;
ALTER TABLE mail_messages DROP COLUMN pre_move_modseq;
