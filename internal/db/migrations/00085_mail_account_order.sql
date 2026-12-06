-- +goose Up
-- Per-Workspace display order for Mail Accounts (0-based, ascending).
ALTER TABLE mail_accounts ADD COLUMN sort_position INTEGER NOT NULL DEFAULT 0;

-- Preserve the existing default listing order (id ASC) per Workspace on upgrade.
UPDATE mail_accounts
SET sort_position = (
    SELECT COUNT(*)
    FROM mail_accounts AS older
    WHERE older.workspace_id = mail_accounts.workspace_id
      AND older.id < mail_accounts.id
);

CREATE INDEX idx_mail_accounts_workspace_sort
    ON mail_accounts (workspace_id, sort_position ASC, id ASC);

-- +goose Down
DROP INDEX IF EXISTS idx_mail_accounts_workspace_sort;
ALTER TABLE mail_accounts DROP COLUMN sort_position;
