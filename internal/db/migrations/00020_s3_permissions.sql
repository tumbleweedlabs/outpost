-- +goose Up
ALTER TABLE workspace_s3_overrides ADD COLUMN permissions INTEGER NOT NULL DEFAULT 0 CHECK (permissions BETWEEN 0 AND 3);

-- +goose Down
ALTER TABLE workspace_s3_overrides DROP COLUMN permissions;
