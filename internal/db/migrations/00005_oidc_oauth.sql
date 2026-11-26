-- +goose Up
CREATE TABLE user_oidc_identities (
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (issuer, subject),
    UNIQUE (user_id, issuer)
);

CREATE TABLE oidc_flows (
    state_hash TEXT PRIMARY KEY,
    browser_hash TEXT NOT NULL,
    config_hash TEXT NOT NULL,
    nonce TEXT NOT NULL,
    verifier TEXT NOT NULL,
    purpose TEXT NOT NULL CHECK (purpose IN ('login', 'link', 'step_up')),
    session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
    next_url TEXT NOT NULL,
    expires_at TEXT NOT NULL
);
CREATE INDEX idx_oidc_flows_expiry ON oidc_flows(expires_at);

CREATE TABLE oidc_sessions (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    config_hash TEXT NOT NULL,
    end_session_endpoint TEXT NOT NULL,
    id_token_envelope TEXT NOT NULL
);

CREATE TABLE oauth_clients (
    id TEXT PRIMARY KEY,
    redirect_uri TEXT NOT NULL,
    loopback INTEGER NOT NULL CHECK (loopback IN (0, 1))
);

INSERT INTO oauth_clients (id, redirect_uri, loopback) VALUES
    ('outpost-desktop', 'http://127.0.0.1/oauth/callback', 1),
    ('outpost-mobile', 'com.tumbleweedlabs.outpost:/oauth/callback', 0);

CREATE TABLE oauth_approvals (
    approval_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id),
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    challenge TEXT NOT NULL,
    scopes TEXT NOT NULL,
    state TEXT NOT NULL,
    expires_at TEXT NOT NULL
);
CREATE INDEX idx_oauth_approvals_expiry ON oauth_approvals(expires_at);

CREATE TABLE oauth_auth_codes (
    code_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id),
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    challenge TEXT NOT NULL,
    scopes TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    family_id TEXT
);
CREATE INDEX idx_oauth_codes_expiry ON oauth_auth_codes(expires_at);

CREATE TABLE oauth_families (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id),
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    idle_expires_at TEXT NOT NULL,
    absolute_expires_at TEXT NOT NULL
);
CREATE INDEX idx_oauth_families_user ON oauth_families(user_id);
CREATE INDEX idx_oauth_families_session ON oauth_families(session_id);
CREATE INDEX idx_oauth_families_expiry ON oauth_families(idle_expires_at);

CREATE TABLE oauth_tokens (
    token_hash TEXT PRIMARY KEY,
    family_id TEXT NOT NULL REFERENCES oauth_families(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    scopes TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    rotated_at TEXT,
    retry_envelope TEXT
);
CREATE INDEX idx_oauth_tokens_family ON oauth_tokens(family_id);
CREATE INDEX idx_oauth_tokens_expiry ON oauth_tokens(kind, expires_at);
CREATE INDEX idx_oauth_tokens_rotation ON oauth_tokens(rotated_at) WHERE retry_envelope IS NOT NULL;

-- +goose Down
DROP TABLE oauth_tokens;
DROP TABLE oauth_families;
DROP TABLE oauth_auth_codes;
DROP TABLE oauth_approvals;
DROP TABLE oauth_clients;
DROP TABLE oidc_sessions;
DROP TABLE oidc_flows;
DROP TABLE user_oidc_identities;
