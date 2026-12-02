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
    payload_json = CASE WHEN kind = 'contacts.import' THEN '{}' ELSE payload_json END,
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

-- name: CompleteJobAndClearPayload :execrows
UPDATE jobs
SET status = 'succeeded',
    lease_owner = NULL,
    lease_expires_at = NULL,
    last_error = NULL,
    progress_json = ?,
    payload_json = '{}',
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
    payload_json = CASE WHEN kind = 'contacts.import' THEN '{}' ELSE payload_json END,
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

-- name: CheckpointDriveS3Job :execrows
UPDATE jobs
SET payload_json = ?
WHERE id = ? AND workspace_id = ? AND kind = 'drive.s3_mutation'
  AND status = 'running' AND lease_owner = ?;

-- name: ListDriveS3Jobs :many
SELECT id, status, attempts, progress_json, last_error,
       CAST(COALESCE(json_extract(payload_json, '$.Action'), '') AS TEXT) AS operation,
       CAST(COALESCE(json_extract(payload_json, '$.Name'), '') AS TEXT) AS name
FROM jobs
WHERE workspace_id = ? AND kind = 'drive.s3_mutation'
ORDER BY status IN ('queued', 'running') DESC, created_at DESC, id DESC
LIMIT 25;

-- name: RequeueFailedDriveS3Job :execrows
UPDATE jobs
SET status = 'queued', max_attempts = jobs.attempts + sqlc.arg(extra_attempts), run_at = sqlc.arg(run_at), updated_at = sqlc.arg(updated_at), last_error = NULL
WHERE jobs.id = sqlc.arg(id) AND jobs.workspace_id = sqlc.arg(workspace_id) AND jobs.kind = 'drive.s3_mutation' AND jobs.status = 'failed'
  AND NOT EXISTS (
    SELECT 1 FROM jobs AS active
    WHERE active.workspace_id = jobs.workspace_id AND active.dedupe_key = 'drive.s3_mutation'
      AND active.status IN ('queued', 'running')
  );

-- name: ListFailedS3CopyCleanups :many
SELECT id, payload_json FROM jobs
WHERE workspace_id = ? AND kind = 'drive.s3_mutation' AND status = 'failed'
  AND json_extract(payload_json, '$.CleanupPending') = 1;

-- name: FinishFailedS3CopyCleanup :exec
UPDATE jobs SET payload_json = json_set(payload_json, '$.CleanupPending', json('false'))
WHERE id = ? AND workspace_id = ? AND kind = 'drive.s3_mutation' AND status = 'failed';

-- name: ListFailedS3RetentionItems :many
SELECT DISTINCT CAST(json_extract(payload_json, '$.Plans[0].ItemID') AS TEXT) AS item_id
FROM jobs
WHERE workspace_id = sqlc.arg(workspace_id) AND kind = 'drive.s3_mutation' AND status = 'failed'
  AND json_extract(payload_json, '$.Automatic') = 1
  AND json_extract(payload_json, '$.Binding') = sqlc.arg(binding);

-- name: RunQueuedJobNowByDedupeKey :many
UPDATE jobs
SET run_at = sqlc.arg(run_at), updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND dedupe_key = sqlc.arg(dedupe_key)
  AND status = 'queued' AND run_at > sqlc.arg(run_at)
RETURNING id, workspace_id, pool, kind, dedupe_key, payload_json,
    status, attempts, max_attempts, run_at,
    lease_owner, lease_expires_at, progress_json, last_error,
    created_at, updated_at;

-- name: CancelQueuedJobsByDedupeKey :many
UPDATE jobs
SET status = 'cancelled', updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND dedupe_key = sqlc.arg(dedupe_key) AND status = 'queued'
RETURNING id, workspace_id, pool, kind, dedupe_key, payload_json,
    status, attempts, max_attempts, run_at,
    lease_owner, lease_expires_at, progress_json, last_error,
    created_at, updated_at;

-- name: DelayQueuedJobByDedupeKey :many
UPDATE jobs
SET run_at = sqlc.arg(run_at), updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND dedupe_key = sqlc.arg(dedupe_key)
  AND status = 'queued'
  AND run_at < sqlc.arg(run_at)
RETURNING id, workspace_id, pool, kind, dedupe_key, payload_json,
    status, attempts, max_attempts, run_at,
    lease_owner, lease_expires_at, progress_json, last_error,
    created_at, updated_at;

-- name: RescheduleQueuedJobByDedupeKey :many
UPDATE jobs
SET run_at = sqlc.arg(run_at), updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND dedupe_key = sqlc.arg(dedupe_key)
  AND status = 'queued'
RETURNING id, workspace_id, pool, kind, dedupe_key, payload_json,
    status, attempts, max_attempts, run_at,
    lease_owner, lease_expires_at, progress_json, last_error,
    created_at, updated_at;
