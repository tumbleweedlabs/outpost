-- +goose Up
ALTER TABLE invites ADD COLUMN storage_backend TEXT NOT NULL DEFAULT 'default';

CREATE TABLE invite_storage_assignments (
    invite_id TEXT PRIMARY KEY REFERENCES invites(id) ON DELETE CASCADE,
    backend TEXT NOT NULL CHECK (backend IN ('local', 's3')),
    local_root TEXT NOT NULL DEFAULT '',
    s3_endpoint TEXT NOT NULL DEFAULT '',
    s3_region TEXT NOT NULL DEFAULT '',
    s3_bucket TEXT NOT NULL DEFAULT '',
    s3_prefix TEXT NOT NULL DEFAULT '',
    s3_path_style INTEGER NOT NULL DEFAULT 0,
    s3_permissions INTEGER NOT NULL DEFAULT 0,
    s3_access_key_id_enc BLOB,
    s3_secret_access_key_enc BLOB,
    updated_at INTEGER NOT NULL
);

-- +goose Down
DROP TABLE invite_storage_assignments;
ALTER TABLE invites DROP COLUMN storage_backend;
