-- name: InsertWorkspaceChange :one
INSERT INTO workspace_changes (
    workspace_id, pillar, resource_type, resource_id, parent_id, op, etag, changed_at
) VALUES (
    ?, ?, ?, ?, ?, ?, ?, ?
)
RETURNING seq, workspace_id, pillar, resource_type, resource_id, parent_id, op, etag, changed_at;

-- name: GetWorkspaceSyncState :one
SELECT workspace_id, pruned_before_seq
FROM workspace_sync_state
WHERE workspace_id = ?;

-- name: GetWorkspaceLatestSeq :one
SELECT CAST(COALESCE(MAX(seq), 0) AS INTEGER) AS latest_seq
FROM workspace_changes
WHERE workspace_id = ?;

-- name: ListWorkspaceChangesSince :many
SELECT seq, workspace_id, pillar, resource_type, resource_id, parent_id, op, etag, changed_at
FROM workspace_changes
WHERE workspace_id = ? AND seq > ?
ORDER BY seq ASC
LIMIT ?;

-- name: ListWorkspaceChangesSinceByPillars :many
SELECT seq, workspace_id, pillar, resource_type, resource_id, parent_id, op, etag, changed_at
FROM workspace_changes
WHERE workspace_id = ? AND seq > ? AND pillar IN (sqlc.slice('pillars'))
ORDER BY seq ASC
LIMIT ?;

-- name: ListMaxExpiredSeqByWorkspace :many
SELECT workspace_id, CAST(MAX(seq) AS INTEGER) AS max_seq
FROM workspace_changes
WHERE changed_at < ?
GROUP BY workspace_id;

-- name: AdvanceWorkspacePrunedBeforeSeq :exec
INSERT INTO workspace_sync_state (workspace_id, pruned_before_seq)
VALUES (?, ?)
ON CONFLICT(workspace_id) DO UPDATE SET
    pruned_before_seq = MAX(workspace_sync_state.pruned_before_seq, excluded.pruned_before_seq);

-- name: DeleteWorkspaceChangesBefore :execrows
DELETE FROM workspace_changes
WHERE changed_at < ?;
