-- name: InsertBackupRun :exec
INSERT INTO backup_runs (
    id, kind, status, job_id, archive_name, size_bytes,
    outpost_version, schema_version, database_sha256,
    error_message, pruned_count, started_at, finished_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: GetBackupRunByID :one
SELECT id, kind, status, job_id, archive_name, size_bytes,
       outpost_version, schema_version, database_sha256,
       error_message, pruned_count, started_at, finished_at
FROM backup_runs
WHERE id = ?
LIMIT 1;

-- name: GetLatestBackupRunByKind :one
SELECT id, kind, status, job_id, archive_name, size_bytes,
       outpost_version, schema_version, database_sha256,
       error_message, pruned_count, started_at, finished_at
FROM backup_runs
WHERE kind = ?
ORDER BY finished_at DESC, id DESC
LIMIT 1;

-- name: ListBackupRuns :many
SELECT id, kind, status, job_id, archive_name, size_bytes,
       outpost_version, schema_version, database_sha256,
       error_message, pruned_count, started_at, finished_at
FROM backup_runs
ORDER BY finished_at DESC, id DESC
LIMIT ?;

-- name: PruneOldBackupRuns :exec
DELETE FROM backup_runs
WHERE id NOT IN (
    SELECT id FROM backup_runs
    ORDER BY finished_at DESC, id DESC
    LIMIT ?
);
