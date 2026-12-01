-- +goose Up
-- Connected external Mail Accounts scoped to a single Workspace. Passwords and
-- OAuth tokens live exclusively in credential_cipher (sealed under the User's
-- DEK with AAD binding user_id, mail_account_id, and purpose).
CREATE TABLE mail_accounts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '#3b82f6',
    provider TEXT NOT NULL DEFAULT 'generic',
    protocol TEXT NOT NULL DEFAULT 'imap' CHECK (protocol IN ('imap', 'pop3')),
    auth_kind TEXT NOT NULL DEFAULT 'password' CHECK (auth_kind IN ('password', 'oauth')),
    imap_host TEXT NOT NULL,
    imap_port INTEGER NOT NULL CHECK (imap_port BETWEEN 1 AND 65535),
    imap_security TEXT NOT NULL CHECK (imap_security IN ('tls', 'starttls', 'local_bridge')),
    imap_username TEXT NOT NULL,
    smtp_host TEXT NOT NULL DEFAULT '',
    smtp_port INTEGER NOT NULL DEFAULT 0 CHECK (smtp_port BETWEEN 0 AND 65535),
    smtp_security TEXT NOT NULL DEFAULT '' CHECK (smtp_security IN ('', 'tls', 'starttls', 'local_bridge')),
    smtp_username TEXT NOT NULL DEFAULT '',
    credential_cipher TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ready', 'error', 'reauthorization_required')),
    last_error TEXT NOT NULL DEFAULT '',
    last_synced_at TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (workspace_id, id)
);

CREATE INDEX mail_accounts_workspace ON mail_accounts(workspace_id, id);

-- +goose Down
DROP TABLE mail_accounts;
