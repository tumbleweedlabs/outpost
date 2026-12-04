-- +goose Up
-- An Admin's single sign-on test sign-in is its own OIDC flow purpose.
ALTER TABLE oidc_flows RENAME TO previous_oidc_flows;
DROP INDEX idx_oidc_flows_expiry;
CREATE TABLE oidc_flows (
    state_hash TEXT PRIMARY KEY,
    browser_hash TEXT NOT NULL,
    config_hash TEXT NOT NULL,
    nonce TEXT NOT NULL,
    verifier TEXT NOT NULL,
    purpose TEXT NOT NULL CHECK (purpose IN ('login', 'link', 'step_up', 'master_key_download', 'admin_test')),
    session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
    next_url TEXT NOT NULL,
    expires_at TEXT NOT NULL
);
CREATE INDEX idx_oidc_flows_expiry ON oidc_flows(expires_at);
INSERT INTO oidc_flows SELECT * FROM previous_oidc_flows;
DROP TABLE previous_oidc_flows;

-- +goose Down
ALTER TABLE oidc_flows RENAME TO previous_oidc_flows;
DROP INDEX idx_oidc_flows_expiry;
CREATE TABLE oidc_flows (
    state_hash TEXT PRIMARY KEY,
    browser_hash TEXT NOT NULL,
    config_hash TEXT NOT NULL,
    nonce TEXT NOT NULL,
    verifier TEXT NOT NULL,
    purpose TEXT NOT NULL CHECK (purpose IN ('login', 'link', 'step_up', 'master_key_download')),
    session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
    next_url TEXT NOT NULL,
    expires_at TEXT NOT NULL
);
CREATE INDEX idx_oidc_flows_expiry ON oidc_flows(expires_at);
INSERT INTO oidc_flows SELECT * FROM previous_oidc_flows WHERE purpose <> 'admin_test';
DROP TABLE previous_oidc_flows;
