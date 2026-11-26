-- name: InsertJob :one
INSERT INTO jobs (
    id, workspace_id, pool, kind, dedupe_key, payload_json,
    status, attempts, max_attempts, run_at,
    lease_owner, lease_expires_at, progress_json, last_error,
    created_at, updated_at
) VALUES (
    ?, ?, ?, ?, ?, ?,
    ?, ?, ?, ?,
    ?, ?, ?, ?,
    ?, ?
)
RETURNING id, workspace_id, pool, kind, dedupe_key, payload_json,
    status, attempts, max_attempts, run_at,
    lease_owner, lease_expires_at, progress_json, last_error,
    created_at, updated_at;

-- name: GetJobByID :one
SELECT id, workspace_id, pool, kind, dedupe_key, payload_json,
    status, attempts, max_attempts, run_at,
    lease_owner, lease_expires_at, progress_json, last_error,
    created_at, updated_at
FROM jobs
WHERE id = ?;

-- name: GetJobByIDAndWorkspace :one
SELECT id, workspace_id, pool, kind, dedupe_key, payload_json,
    status, attempts, max_attempts, run_at,
    lease_owner, lease_expires_at, progress_json, last_error,
    created_at, updated_at
FROM jobs
WHERE id = ? AND workspace_id = ?;

-- name: GetActiveJobByDedupeKey :one
SELECT id, workspace_id, pool, kind, dedupe_key, payload_json,
    status, attempts, max_attempts, run_at,
    lease_owner, lease_expires_at, progress_json, last_error,
    created_at, updated_at
FROM jobs
WHERE COALESCE(workspace_id, '') = CAST(? AS TEXT) AND dedupe_key = ? AND status IN ('queued', 'running')
LIMIT 1;

-- name: FailExpiredLeasedJobsAtMaxAttempts :many
UPDATE jobs
SET status = 'failed',
    lease_owner = NULL,
    lease_expires_at = NULL,
    last_error = COALESCE(last_error, 'job lease expired after max attempts'),
    updated_at = ?
WHERE pool = ?
  AND status = 'running'
  AND lease_expires_at <= ?
  AND attempts >= max_attempts
RETURNING id, workspace_id, pool, kind, dedupe_key, payload_json,
    status, attempts, max_attempts, run_at,
    lease_owner, lease_expires_at, progress_json, last_error,
    created_at, updated_at;

-- name: RequeueExpiredLeasedJobs :many
UPDATE jobs
SET status = 'queued',
    lease_owner = NULL,
    lease_expires_at = NULL,
    run_at = ?,
    updated_at = ?
WHERE pool = ?
  AND status = 'running'
  AND lease_expires_at <= ?
  AND attempts < max_attempts
RETURNING id, workspace_id, pool, kind, dedupe_key, payload_json,
    status, attempts, max_attempts, run_at,
    lease_owner, lease_expires_at, progress_json, last_error,
    created_at, updated_at;

-- name: FindNextClaimableJob :one
SELECT id, workspace_id, pool, kind, dedupe_key, payload_json,
    status, attempts, max_attempts, run_at,
    lease_owner, lease_expires_at, progress_json, last_error,
    created_at, updated_at
FROM jobs
WHERE pool = ? AND status = 'queued' AND run_at <= ?
ORDER BY run_at ASC, created_at ASC, id ASC
LIMIT 1;

-- name: ClaimJob :one
UPDATE jobs
SET status = 'running',
    attempts = attempts + 1,
    lease_owner = ?,
    lease_expires_at = ?,
    updated_at = ?
WHERE id = ? AND status = 'queued'
RETURNING id, workspace_id, pool, kind, dedupe_key, payload_json,
    status, attempts, max_attempts, run_at,
    lease_owner, lease_expires_at, progress_json, last_error,
    created_at, updated_at;

-- name: RenewJobLease :execrows
UPDATE jobs
SET lease_expires_at = ?,
    updated_at = ?
WHERE id = ? AND status = 'running' AND lease_owner = ?;

-- name: CompleteJob :execrows
UPDATE jobs
SET status = 'succeeded',
    lease_owner = NULL,
    lease_expires_at = NULL,
    last_error = NULL,
    updated_at = ?
WHERE id = ? AND status = 'running' AND lease_owner = ?;

-- name: RetryJob :execrows
UPDATE jobs
SET status = 'queued',
    run_at = ?,
    lease_owner = NULL,
    lease_expires_at = NULL,
    last_error = ?,
    updated_at = ?
WHERE id = ? AND status = 'running' AND lease_owner = ?;

-- name: FailJob :execrows
UPDATE jobs
SET status = 'failed',
    lease_owner = NULL,
    lease_expires_at = NULL,
    last_error = ?,
    updated_at = ?
WHERE id = ? AND status = 'running' AND lease_owner = ?;

-- name: UpdateJobProgress :execrows
UPDATE jobs
SET progress_json = ?,
    updated_at = ?
WHERE id = ? AND status = 'running' AND lease_owner = ?;

-- name: GetNextQueuedRunAt :one
SELECT CAST(COALESCE(MIN(run_at), '') AS TEXT) AS next_at
FROM jobs
WHERE pool = ? AND status = 'queued';

-- name: GetNextLeaseExpiryAt :one
SELECT CAST(COALESCE(MIN(lease_expires_at), '') AS TEXT) AS next_at
FROM jobs
WHERE pool = ? AND status = 'running' AND lease_expires_at IS NOT NULL;
