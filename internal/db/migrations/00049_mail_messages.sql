-- +goose Up
-- Mail sync scheduling state, synced IMAP/local folders, content-addressed blob
-- metadata, and cached message records keyed by (folder_id, uidvalidity, uid)
-- with stable msg_ IDs.

CREATE TABLE mail_account_sync_state (
    mail_account_id TEXT PRIMARY KEY REFERENCES mail_accounts(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    poll_interval_minutes INTEGER NOT NULL DEFAULT 15 CHECK (poll_interval_minutes >= 1),
    last_attempt_at TEXT NOT NULL DEFAULT '',
    job_id TEXT,
    updated_at TEXT NOT NULL
);

CREATE INDEX idx_mail_account_sync_state_ws ON mail_account_sync_state (workspace_id);

CREATE TABLE mail_folders (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    imap_name TEXT NOT NULL,
    display_name TEXT NOT NULL,
    delimiter TEXT NOT NULL DEFAULT '/',
    role TEXT NOT NULL DEFAULT '' CHECK (role IN ('', 'inbox', 'drafts', 'sent', 'archive', 'trash', 'spam', 'snoozed')),
    uidvalidity INTEGER NOT NULL DEFAULT 0,
    highest_modseq INTEGER NOT NULL DEFAULT 0,
    last_synced_uid INTEGER NOT NULL DEFAULT 0,
    unread_count INTEGER NOT NULL DEFAULT 0,
    total_count INTEGER NOT NULL DEFAULT 0,
    last_synced_at TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (mail_account_id, imap_name),
    UNIQUE (workspace_id, id)
);

CREATE INDEX idx_mail_folders_ws_account ON mail_folders (workspace_id, mail_account_id);

CREATE TABLE mail_blobs (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    sha256 TEXT NOT NULL,
    raw_bytes INTEGER NOT NULL CHECK (raw_bytes >= 0),
    compressed_bytes INTEGER NOT NULL CHECK (compressed_bytes >= 0),
    pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
    last_accessed_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, sha256)
);

CREATE INDEX idx_mail_blobs_lru ON mail_blobs (workspace_id, pinned, last_accessed_at);

CREATE TABLE mail_messages (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    folder_id TEXT NOT NULL REFERENCES mail_folders(id) ON DELETE CASCADE,
    uidvalidity INTEGER NOT NULL,
    uid INTEGER NOT NULL,
    thread_id TEXT NOT NULL DEFAULT '',
    message_id_header TEXT NOT NULL DEFAULT '',
    in_reply_to TEXT NOT NULL DEFAULT '',
    references_json TEXT NOT NULL DEFAULT '[]',
    subject TEXT NOT NULL DEFAULT '',
    from_name TEXT NOT NULL DEFAULT '',
    from_address TEXT NOT NULL DEFAULT '',
    from_json TEXT NOT NULL DEFAULT '[]',
    to_json TEXT NOT NULL DEFAULT '[]',
    cc_json TEXT NOT NULL DEFAULT '[]',
    bcc_json TEXT NOT NULL DEFAULT '[]',
    reply_to_json TEXT NOT NULL DEFAULT '[]',
    sent_at TEXT NOT NULL DEFAULT '',
    received_at TEXT NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    flags_json TEXT NOT NULL DEFAULT '[]',
    is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
    is_flagged INTEGER NOT NULL DEFAULT 0 CHECK (is_flagged IN (0, 1)),
    is_answered INTEGER NOT NULL DEFAULT 0 CHECK (is_answered IN (0, 1)),
    is_draft INTEGER NOT NULL DEFAULT 0 CHECK (is_draft IN (0, 1)),
    has_attachments INTEGER NOT NULL DEFAULT 0 CHECK (has_attachments IN (0, 1)),
    body_structure_json TEXT NOT NULL DEFAULT '{}',
    attachments_json TEXT NOT NULL DEFAULT '[]',
    snippet TEXT NOT NULL DEFAULT '',
    text_body TEXT NOT NULL DEFAULT '',
    has_html INTEGER NOT NULL DEFAULT 0 CHECK (has_html IN (0, 1)),
    raw_blob_sha256 TEXT NOT NULL DEFAULT '',
    body_fetched INTEGER NOT NULL DEFAULT 0 CHECK (body_fetched IN (0, 1)),
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (folder_id, uidvalidity, uid),
    UNIQUE (workspace_id, id)
);

CREATE INDEX idx_mail_messages_ws_received ON mail_messages (workspace_id, received_at DESC, id DESC);
CREATE INDEX idx_mail_messages_folder_received ON mail_messages (workspace_id, folder_id, received_at DESC, id DESC);
CREATE INDEX idx_mail_messages_account_msgid ON mail_messages (mail_account_id, message_id_header);

-- +goose Down
DROP TABLE mail_messages;
DROP TABLE mail_blobs;
DROP TABLE mail_folders;
DROP TABLE mail_account_sync_state;
