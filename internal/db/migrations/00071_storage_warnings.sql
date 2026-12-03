-- +goose Up
-- Records active per-Workspace storage threshold warnings (85% and 100%) so
-- each threshold crossing sends at most one email notice until usage drops
-- back below that threshold.
CREATE TABLE storage_warnings (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    threshold_percent INTEGER NOT NULL CHECK (threshold_percent IN (85, 100)),
    triggered_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, threshold_percent)
) WITHOUT ROWID;

-- +goose Down
DROP TABLE IF EXISTS storage_warnings;
