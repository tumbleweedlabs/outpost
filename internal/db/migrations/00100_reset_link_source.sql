-- +goose Up
-- Track whether each reset link was issued by an Admin or requested by the User,
-- so self-service password reset requests can never overwrite an active Admin link.
ALTER TABLE user_reset_links RENAME TO previous_user_reset_links;
CREATE TABLE user_reset_links (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('password', 'totp')),
    source TEXT NOT NULL DEFAULT 'admin' CHECK (source IN ('admin', 'self')),
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    UNIQUE (user_id, kind, source)
);
INSERT INTO user_reset_links (id, user_id, kind, source, token_hash, expires_at)
SELECT id, user_id, kind, 'admin', token_hash, expires_at FROM previous_user_reset_links;
DROP TABLE previous_user_reset_links;

-- +goose Down
ALTER TABLE user_reset_links RENAME TO previous_user_reset_links;
CREATE TABLE user_reset_links (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('password', 'totp')),
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    UNIQUE (user_id, kind)
);
INSERT OR IGNORE INTO user_reset_links (id, user_id, kind, token_hash, expires_at)
SELECT id, user_id, kind, token_hash, expires_at
FROM previous_user_reset_links
ORDER BY CASE source WHEN 'admin' THEN 0 ELSE 1 END, expires_at DESC;
DROP TABLE previous_user_reset_links;
