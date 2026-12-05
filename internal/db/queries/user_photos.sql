-- name: GetUserPhoto :one
SELECT content_type, data, etag FROM user_photos WHERE user_id = ?;

-- name: GetUserPhotoETag :one
SELECT etag FROM user_photos WHERE user_id = ?;

-- name: UpsertUserPhoto :exec
INSERT INTO user_photos (user_id, content_type, data, etag, updated_at)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT(user_id) DO UPDATE SET
    content_type = excluded.content_type, data = excluded.data,
    etag = excluded.etag, updated_at = excluded.updated_at;

-- name: DeleteUserPhoto :exec
DELETE FROM user_photos WHERE user_id = ?;
