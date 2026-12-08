-- name: GetNoteScratchpad :one
SELECT workspace_id, content, revision, etag, updated_at
FROM note_scratchpads
WHERE workspace_id = ?;

-- name: UpsertNoteScratchpad :exec
INSERT INTO note_scratchpads (workspace_id, content, revision, etag, updated_at)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT(workspace_id) DO UPDATE SET
    content = excluded.content,
    revision = excluded.revision,
    etag = excluded.etag,
    updated_at = excluded.updated_at;

-- name: ListNoteScratchpads :many
SELECT workspace_id, content, revision, etag, updated_at
FROM note_scratchpads
ORDER BY workspace_id ASC;
