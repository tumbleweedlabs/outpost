-- +goose Up
CREATE TABLE workspace_s3_overrides (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL,
    region TEXT NOT NULL,
    bucket TEXT NOT NULL,
    prefix TEXT NOT NULL DEFAULT '',
    path_style INTEGER NOT NULL DEFAULT 1 CHECK (path_style IN (0, 1)),
    access_key_id_enc TEXT NOT NULL,
    secret_access_key_enc TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- +goose Down
DROP TABLE workspace_s3_overrides;
