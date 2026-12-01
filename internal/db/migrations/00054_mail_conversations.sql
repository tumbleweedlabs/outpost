-- +goose Up
-- Conversations: every Mail message belongs to a thread (a thr_ ID in
-- mail_messages.thread_id), grouped by the JWZ algorithm inside one Mail
-- Account. mail_message_refs holds the header IDs each message links through
-- (its own Message-ID and its References/In-Reply-To), so a newly synced
-- message finds the conversations it joins without reading the whole account.
CREATE TABLE mail_message_refs (
    message_id TEXT NOT NULL REFERENCES mail_messages(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    ref TEXT NOT NULL,
    PRIMARY KEY (message_id, ref)
) WITHOUT ROWID;
CREATE INDEX idx_mail_message_refs_account_ref ON mail_message_refs (mail_account_id, ref);

CREATE INDEX idx_mail_messages_thread ON mail_messages (workspace_id, thread_id, received_at DESC, id DESC);

-- When conversations merge, each thr_ ID that stops being used points at the
-- conversation its messages joined, so a link to the old ID still opens it.
CREATE TABLE mail_thread_aliases (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    old_thread_id TEXT NOT NULL,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, old_thread_id)
) WITHOUT ROWID;
CREATE INDEX idx_mail_thread_aliases_target ON mail_thread_aliases (workspace_id, thread_id);

-- Mail Accounts whose stored messages still need threading. Mail synced before
-- this migration gets a conversation of its own for now; a background job after
-- startup (or the account's next sync, whichever runs first) threads the whole
-- account once and removes the row.
CREATE TABLE mail_thread_backfill (
    mail_account_id TEXT PRIMARY KEY REFERENCES mail_accounts(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE
);
INSERT INTO mail_thread_backfill (mail_account_id, workspace_id)
SELECT id, workspace_id FROM mail_accounts;
UPDATE mail_messages SET thread_id = 'thr_' || substr(id, 5) WHERE thread_id = '';

-- +goose Down
DROP TABLE mail_thread_backfill;
DROP INDEX idx_mail_thread_aliases_target;
DROP TABLE mail_thread_aliases;
DROP INDEX idx_mail_messages_thread;
DROP TABLE mail_message_refs;
