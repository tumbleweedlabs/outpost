-- +goose Up
-- Supports newest-first keyset pagination and date-range filtering on the
-- Instance-wide Admin Audit Log without a temporary sort.
CREATE INDEX idx_audit_logs_created_id
    ON audit_logs(created_at DESC, id DESC);

-- Supports filtering the Admin Audit Log by action (and date range) in
-- newest-first order, and serves DISTINCT action lookups from the index.
CREATE INDEX idx_audit_logs_action_created_id
    ON audit_logs(action, created_at DESC, id DESC);

-- +goose Down
DROP INDEX IF EXISTS idx_audit_logs_action_created_id;
DROP INDEX IF EXISTS idx_audit_logs_created_id;
