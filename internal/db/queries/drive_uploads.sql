-- name: InsertDriveUploadSession :exec
INSERT INTO drive_upload_sessions (
    id, workspace_id, parent_id, name, collision, if_match,
    total_bytes, offset_bytes, stage_name, created_at, updated_at, expires_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: GetDriveUploadSession :one
SELECT * FROM drive_upload_sessions
WHERE workspace_id = ? AND id = ?;

-- name: UpdateDriveUploadOffset :execrows
UPDATE drive_upload_sessions
SET offset_bytes = ?, updated_at = ?, expires_at = ?
WHERE workspace_id = ? AND id = ? AND offset_bytes = ? AND committed_item_id = '';

-- name: MarkDriveUploadCompleted :execrows
UPDATE drive_upload_sessions
SET offset_bytes = total_bytes, committed_item_id = ?, committed_etag = ?, updated_at = ?, expires_at = ?
WHERE workspace_id = ? AND id = ? AND committed_item_id = '';

-- name: DeleteDriveUploadSession :execrows
DELETE FROM drive_upload_sessions
WHERE workspace_id = ? AND id = ?;

-- name: ListExpiredDriveUploadSessions :many
SELECT id, workspace_id, stage_name FROM drive_upload_sessions
WHERE expires_at <= ?
ORDER BY expires_at, id
LIMIT 200;

-- name: DeleteExpiredDriveUploadSession :execrows
DELETE FROM drive_upload_sessions
WHERE id = ? AND expires_at <= ?;

-- name: DriveUploadSessionExists :one
SELECT EXISTS(SELECT 1 FROM drive_upload_sessions WHERE id = ? AND committed_item_id = '');
