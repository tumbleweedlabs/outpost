-- +goose Up
CREATE TABLE encryption_keys (
    owner_id TEXT PRIMARY KEY,
    wrapped_dek TEXT NOT NULL,
    key_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    workspace_id TEXT,
    pool TEXT NOT NULL DEFAULT 'io',
    kind TEXT NOT NULL,
    dedupe_key TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 5,
    run_at TEXT NOT NULL,
    lease_owner TEXT,
    lease_expires_at TEXT,
    progress_json TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_jobs_active_dedupe
    ON jobs(COALESCE(workspace_id, ''), dedupe_key)
    WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running');
CREATE INDEX idx_jobs_claim
    ON jobs(pool, status, run_at);
CREATE INDEX idx_jobs_lease
    ON jobs(pool, status, lease_expires_at)
    WHERE status = 'running';
CREATE INDEX idx_jobs_workspace
    ON jobs(workspace_id)
    WHERE workspace_id IS NOT NULL;

CREATE TABLE workspace_changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT NOT NULL,
    pillar TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    parent_id TEXT,
    op TEXT NOT NULL CHECK (op IN ('upsert', 'delete')),
    etag TEXT,
    changed_at TEXT NOT NULL
);

CREATE INDEX idx_workspace_changes_ws_seq
    ON workspace_changes(workspace_id, seq);
CREATE INDEX idx_workspace_changes_changed_at
    ON workspace_changes(changed_at);

CREATE TABLE workspace_sync_state (
    workspace_id TEXT PRIMARY KEY,
    pruned_before_seq INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE idempotency_keys (
    workspace_id TEXT NOT NULL,
    method TEXT NOT NULL,
    path TEXT NOT NULL,
    key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    response_status INTEGER NOT NULL,
    response_headers_json TEXT NOT NULL DEFAULT '{}',
    response_body BLOB NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, method, path, key)
);

CREATE INDEX idx_idempotency_keys_expires_at
    ON idempotency_keys(expires_at);

CREATE TABLE audit_logs (
    id TEXT PRIMARY KEY,
    workspace_id TEXT,
    actor_type TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    action TEXT NOT NULL,
    target_type TEXT,
    target_id TEXT,
    client_ip TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
);

CREATE INDEX idx_audit_logs_created_at
    ON audit_logs(created_at);
CREATE INDEX idx_audit_logs_actor
    ON audit_logs(actor_id, created_at);
CREATE INDEX idx_audit_logs_workspace
    ON audit_logs(workspace_id, created_at)
    WHERE workspace_id IS NOT NULL;

-- +goose Down
DROP TABLE IF EXISTS audit_logs;
DROP TABLE IF EXISTS idempotency_keys;
DROP TABLE IF EXISTS workspace_sync_state;
DROP TABLE IF EXISTS workspace_changes;
DROP TABLE IF EXISTS jobs;
DROP TABLE IF EXISTS encryption_keys;
