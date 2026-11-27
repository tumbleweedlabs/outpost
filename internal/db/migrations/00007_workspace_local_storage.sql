-- +goose Up
ALTER TABLE workspaces ADD COLUMN local_root_override TEXT NOT NULL DEFAULT '';
ALTER TABLE drive_workspaces ADD COLUMN local_root_configured_path TEXT NOT NULL DEFAULT '';
ALTER TABLE drive_workspaces ADD COLUMN local_root_path TEXT NOT NULL DEFAULT '';
ALTER TABLE drive_workspaces ADD COLUMN local_root_inode TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE drive_workspaces DROP COLUMN local_root_inode;
ALTER TABLE drive_workspaces DROP COLUMN local_root_path;
ALTER TABLE drive_workspaces DROP COLUMN local_root_configured_path;
ALTER TABLE workspaces DROP COLUMN local_root_override;
