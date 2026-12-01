-- +goose Up
-- Marks an Outbox entry that is scheduled to send at a chosen future time
-- (deliver_at) rather than waiting out the short Undo Send delay. It stays
-- TRUE while the message waits in the Scheduled view, and clears once the
-- message starts sending, is sent now, retries or fails.
ALTER TABLE mail_outbox ADD COLUMN scheduled BOOLEAN NOT NULL DEFAULT FALSE CHECK (scheduled IN (0, 1));

-- Lists a Workspace's scheduled messages in delivery order (soonest first)
-- and counts them quickly without scanning sent or failed Outbox rows.
CREATE INDEX idx_mail_outbox_ws_scheduled
    ON mail_outbox (workspace_id, deliver_at, id)
    WHERE scheduled = 1 AND status = 'queued';

-- +goose Down
DROP INDEX idx_mail_outbox_ws_scheduled;
ALTER TABLE mail_outbox DROP COLUMN scheduled;
