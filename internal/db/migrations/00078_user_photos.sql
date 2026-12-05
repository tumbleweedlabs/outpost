-- +goose Up
-- A User's profile photo is kept in the database, not in the Storage Backend:
-- Drive can be turned off, read-only or on S3. Deleting the User deletes it.
CREATE TABLE user_photos (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    content_type TEXT NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png')),
    data BLOB NOT NULL CHECK (length(data) BETWEEN 1 AND 1048576),
    etag TEXT NOT NULL CHECK (etag <> ''),
    updated_at TEXT NOT NULL
);

-- +goose Down
DROP TABLE IF EXISTS user_photos;
