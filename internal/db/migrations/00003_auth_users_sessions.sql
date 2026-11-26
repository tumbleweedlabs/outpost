-- +goose Up
CREATE TABLE users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL DEFAULT '',
    password_hash TEXT,
    is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    storage_slug TEXT NOT NULL UNIQUE,
    totp_enabled INTEGER NOT NULL DEFAULT 0 CHECK (totp_enabled IN (0, 1)),
    totp_secret_encrypted TEXT,
    totp_pending_secret_encrypted TEXT,
    totp_last_used_step INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
);

CREATE TABLE instance_bootstrap (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    admin_user_id TEXT NOT NULL REFERENCES users(id),
    source TEXT NOT NULL CHECK (source IN ('web', 'env', 'cli')),
    completed_at TEXT NOT NULL
);

CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    user_agent TEXT NOT NULL DEFAULT '',
    client_ip TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    idle_expires_at TEXT NOT NULL,
    absolute_expires_at TEXT NOT NULL,
    step_up_at TEXT,
    revoked_at TEXT
);

CREATE INDEX idx_sessions_user_active
    ON sessions(user_id, created_at DESC, id DESC)
    WHERE revoked_at IS NULL;
CREATE INDEX idx_sessions_expiry
    ON sessions(idle_expires_at, absolute_expires_at);

CREATE TABLE user_recovery_codes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX idx_user_recovery_codes_user
    ON user_recovery_codes(user_id, code_hash)
    WHERE used_at IS NULL;

CREATE TABLE mfa_challenges (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    next_url TEXT NOT NULL DEFAULT '/',
    client_ip TEXT NOT NULL DEFAULT '',
    user_agent TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    consumed_at TEXT
);

CREATE INDEX idx_mfa_challenges_expires_at
    ON mfa_challenges(expires_at);

CREATE INDEX idx_audit_logs_ws_created_id
    ON audit_logs(workspace_id, created_at DESC, id DESC)
    WHERE workspace_id IS NOT NULL;

-- +goose Down
DROP INDEX IF EXISTS idx_audit_logs_ws_created_id;
DROP TABLE IF EXISTS mfa_challenges;
DROP TABLE IF EXISTS user_recovery_codes;
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS instance_bootstrap;
DROP TABLE IF EXISTS workspaces;
DROP TABLE IF EXISTS users;
