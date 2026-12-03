-- +goose Up
-- Marks a running job that an Admin asked to cancel so it stops at its next
-- cooperative checkpoint (or when its lease expires) instead of completing or
-- retrying.
ALTER TABLE jobs ADD COLUMN cancel_requested_at TEXT;

-- Supports keyset-paginated Admin Jobs listings newest-updated first across
-- optional status and queue (pool) filters without temporary sorts.
CREATE INDEX idx_jobs_admin_updated_id
    ON jobs(updated_at DESC, id DESC);
CREATE INDEX idx_jobs_admin_status_updated_id
    ON jobs(status, updated_at DESC, id DESC);
CREATE INDEX idx_jobs_admin_pool_updated_id
    ON jobs(pool, updated_at DESC, id DESC);
CREATE INDEX idx_jobs_admin_pool_status_updated_id
    ON jobs(pool, status, updated_at DESC, id DESC);

-- +goose Down
DROP INDEX IF EXISTS idx_jobs_admin_pool_status_updated_id;
DROP INDEX IF EXISTS idx_jobs_admin_pool_updated_id;
DROP INDEX IF EXISTS idx_jobs_admin_status_updated_id;
DROP INDEX IF EXISTS idx_jobs_admin_updated_id;
ALTER TABLE jobs DROP COLUMN cancel_requested_at;
