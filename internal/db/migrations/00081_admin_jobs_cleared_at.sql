-- +goose Up
-- Marks a failed job that an Admin has cleared (acknowledged). Cleared jobs
-- leave the Admin Failed view and Failed queue count, cannot be retried, and
-- are retained until daily maintenance prunes them.
ALTER TABLE jobs ADD COLUMN cleared_at TEXT;

CREATE INDEX idx_jobs_admin_failed_uncleared_updated_id
    ON jobs(updated_at DESC, id DESC)
    WHERE status = 'failed' AND cleared_at IS NULL;
CREATE INDEX idx_jobs_admin_pool_failed_uncleared_updated_id
    ON jobs(pool, updated_at DESC, id DESC)
    WHERE status = 'failed' AND cleared_at IS NULL;
CREATE INDEX idx_jobs_cleared_at
    ON jobs(cleared_at)
    WHERE cleared_at IS NOT NULL;

-- +goose Down
DROP INDEX IF EXISTS idx_jobs_cleared_at;
DROP INDEX IF EXISTS idx_jobs_admin_pool_failed_uncleared_updated_id;
DROP INDEX IF EXISTS idx_jobs_admin_failed_uncleared_updated_id;
ALTER TABLE jobs DROP COLUMN cleared_at;
