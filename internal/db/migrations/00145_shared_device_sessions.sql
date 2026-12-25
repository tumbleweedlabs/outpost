-- +goose Up
-- Server-authoritative Shared Device Session flags and 15-second last-tab
-- close-grace deadlines (ADR-0002, ADR-0040).

ALTER TABLE sessions
    ADD COLUMN shared_device INTEGER NOT NULL DEFAULT 0 CHECK (shared_device IN (0, 1));

ALTER TABLE sessions
    ADD COLUMN closing_deadline_at TEXT;

ALTER TABLE sessions
    ADD COLUMN closing_tab_id TEXT NOT NULL DEFAULT '';

CREATE INDEX idx_sessions_closing_deadline
    ON sessions(closing_deadline_at)
    WHERE closing_deadline_at IS NOT NULL;

ALTER TABLE mfa_challenges
    ADD COLUMN shared_device INTEGER NOT NULL DEFAULT 0 CHECK (shared_device IN (0, 1));

ALTER TABLE oidc_flows
    ADD COLUMN shared_device INTEGER NOT NULL DEFAULT 0 CHECK (shared_device IN (0, 1));

-- +goose Down
ALTER TABLE oidc_flows DROP COLUMN shared_device;
ALTER TABLE mfa_challenges DROP COLUMN shared_device;
DROP INDEX IF EXISTS idx_sessions_closing_deadline;
ALTER TABLE sessions DROP COLUMN closing_tab_id;
ALTER TABLE sessions DROP COLUMN closing_deadline_at;
ALTER TABLE sessions DROP COLUMN shared_device;
