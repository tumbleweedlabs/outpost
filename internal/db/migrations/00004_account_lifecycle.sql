-- +goose Up
ALTER TABLE users ADD COLUMN auth_generation INTEGER NOT NULL DEFAULT 0;

-- Keep the immutable bootstrap record even when the original Admin is deleted.
CREATE TABLE instance_bootstrap_history (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    admin_user_id TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('web', 'env', 'cli')),
    completed_at TEXT NOT NULL
);
INSERT INTO instance_bootstrap_history SELECT * FROM instance_bootstrap;
DROP TABLE instance_bootstrap;
ALTER TABLE instance_bootstrap_history RENAME TO instance_bootstrap;

CREATE TABLE user_preferences (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    document TEXT NOT NULL,
    revision INTEGER NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE app_passwords (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    prefix TEXT NOT NULL UNIQUE,
    secret_mac BLOB NOT NULL,
    key_id TEXT NOT NULL,
    label TEXT NOT NULL,
    access TEXT NOT NULL CHECK (access IN ('read_only', 'read_write')),
    created_at TEXT NOT NULL,
    last_used_at TEXT
);
CREATE INDEX idx_app_passwords_user ON app_passwords(user_id, created_at, id);

CREATE TABLE invites (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL COLLATE NOCASE,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    revoked_at TEXT
);
CREATE INDEX idx_invites_page ON invites(created_at DESC, id DESC);

CREATE TABLE user_reset_links (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('password', 'totp')),
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    UNIQUE (user_id, kind)
);

CREATE INDEX idx_users_page ON users(created_at DESC, id DESC);

-- +goose Down
ALTER TABLE users DROP COLUMN auth_generation;
DROP INDEX idx_users_page;
DROP TABLE user_reset_links;
DROP TABLE invites;
DROP TABLE app_passwords;
DROP TABLE user_preferences;
CREATE TABLE instance_bootstrap_previous (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    admin_user_id TEXT NOT NULL REFERENCES users(id),
    source TEXT NOT NULL CHECK (source IN ('web', 'env', 'cli')),
    completed_at TEXT NOT NULL
);
INSERT INTO instance_bootstrap_previous
SELECT b.id, COALESCE(u.id, (
    SELECT id FROM users WHERE is_admin = 1 AND status = 'active' ORDER BY id LIMIT 1
)), b.source, b.completed_at
FROM instance_bootstrap b LEFT JOIN users u ON u.id = b.admin_user_id;
DROP TABLE instance_bootstrap;
ALTER TABLE instance_bootstrap_previous RENAME TO instance_bootstrap;
