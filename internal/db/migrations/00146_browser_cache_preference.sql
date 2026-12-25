-- +goose Up
-- Per-User synced browser cache opt-out preference (ADR-0040).
-- 1 = enabled (default, takes effect when Instance-level caching is allowed by Admin);
-- 0 = disabled by User.
ALTER TABLE user_preferences
    ADD COLUMN browser_cache_enabled INTEGER NOT NULL DEFAULT 1 CHECK (browser_cache_enabled IN (0, 1));

-- +goose Down
ALTER TABLE user_preferences DROP COLUMN browser_cache_enabled;
