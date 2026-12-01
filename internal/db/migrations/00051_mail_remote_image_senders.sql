-- +goose Up
-- Senders whose remote images a User always loads ("always load images from
-- this sender"). One row per Workspace and lowercased sender address.
CREATE TABLE mail_remote_image_senders (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    address TEXT NOT NULL CHECK (address <> '' AND address = lower(address)),
    created_at TEXT NOT NULL,
    UNIQUE (workspace_id, address)
);

-- +goose Down
DROP TABLE mail_remote_image_senders;
