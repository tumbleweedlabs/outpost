-- +goose Up
-- How a connection settles a version collision. review keeps the provider copy
-- live and saves the local edit as a Sync Conflict. remote_wins keeps the
-- provider copy without saving the local edit. local_wins sends the local edit
-- again against the provider's new version. A change the provider refuses
-- outright is always kept for review.
ALTER TABLE sync_connections ADD COLUMN conflict_policy TEXT NOT NULL DEFAULT 'review'
    CHECK (conflict_policy IN ('review', 'remote_wins', 'local_wins'));

-- version grows whenever a later sync changes the provider side of a
-- conflict, so a resolution made against an older comparison is refused.
ALTER TABLE sync_conflicts ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
CREATE INDEX sync_conflicts_member ON sync_conflicts(collection_id, href);

-- overrides counts how often local_wins resent a change after a collision,
-- so a provider that keeps changing the event falls back to review.
ALTER TABLE dav_pushes ADD COLUMN overrides INTEGER NOT NULL DEFAULT 0;

-- +goose Down
ALTER TABLE dav_pushes DROP COLUMN overrides;
DROP INDEX sync_conflicts_member;
ALTER TABLE sync_conflicts DROP COLUMN version;
ALTER TABLE sync_connections DROP COLUMN conflict_policy;
