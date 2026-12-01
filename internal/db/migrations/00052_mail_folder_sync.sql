-- +goose Up
-- Multi-folder Mail sync: keep the role the server or a name heuristic gave a
-- folder (detected_role) apart from the effective role (role), which a User
-- override can change. selectable is false for \Noselect / \NonExistent
-- parents that only hold other folders. status_fingerprint records the last
-- STATUS / LIST-STATUS answer so an unchanged folder is skipped.
ALTER TABLE mail_folders ADD COLUMN detected_role TEXT NOT NULL DEFAULT ''
    CHECK (detected_role IN ('', 'inbox', 'drafts', 'sent', 'archive', 'trash', 'spam', 'snoozed'));
ALTER TABLE mail_folders ADD COLUMN selectable BOOLEAN NOT NULL DEFAULT TRUE CHECK (selectable IN (0, 1));
ALTER TABLE mail_folders ADD COLUMN status_fingerprint TEXT NOT NULL DEFAULT '';
UPDATE mail_folders SET detected_role = role;

-- One row per (Mail Account, role) the User chose in Settings -> Mail. A NULL
-- folder_id means the User said no folder has that role. Deleting the folder
-- drops the override, so the role goes back to automatic detection.
CREATE TABLE mail_folder_role_overrides (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('drafts', 'sent', 'archive', 'trash', 'spam', 'snoozed')),
    folder_id TEXT REFERENCES mail_folders(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (mail_account_id, role),
    UNIQUE (mail_account_id, folder_id)
);
CREATE INDEX mail_folder_role_overrides_folder ON mail_folder_role_overrides(folder_id);

-- Account sync replaced the INBOX-only sync job. A job of the old kind still
-- waiting or running becomes the new kind, so it shares the new dedupe key and
-- cannot run alongside a new sync of the same account.
UPDATE jobs
SET kind = 'mail.sync_account',
    dedupe_key = 'mail.sync_account:' || substr(dedupe_key, length('mail.sync_inbox:') + 1)
WHERE kind = 'mail.sync_inbox'
  AND status IN ('queued', 'running')
  AND dedupe_key LIKE 'mail.sync_inbox:%';

-- +goose Down
DROP INDEX mail_folder_role_overrides_folder;
DROP TABLE mail_folder_role_overrides;
ALTER TABLE mail_folders DROP COLUMN status_fingerprint;
ALTER TABLE mail_folders DROP COLUMN selectable;
ALTER TABLE mail_folders DROP COLUMN detected_role;
