-- +goose Up
-- Gmail and Microsoft 365 Mail Accounts sign in through the OAuth
-- applications an Admin set up for Calendar sync, and their provider sign-in
-- comes back through the same callback. A grant now says what it is for:
-- 'sync' grants become Calendar and Address Book connections, 'mail' grants
-- become a Mail Account's sign-in. A mail grant names the mail provider it
-- was started for and, for Reconnect, the account it signs in again.
ALTER TABLE sync_oauth_grants ADD COLUMN purpose TEXT NOT NULL DEFAULT 'sync' CHECK (purpose IN ('sync', 'mail'));
ALTER TABLE sync_oauth_grants ADD COLUMN mail_provider TEXT NOT NULL DEFAULT '';
ALTER TABLE sync_oauth_grants ADD COLUMN mail_account_id TEXT REFERENCES mail_accounts(id) ON DELETE CASCADE;

-- The OAuth application an OAuth Mail Account refreshes its token through.
-- Removing the application leaves the account unable to refresh, and its
-- next refusal pauses it until the User reconnects.
ALTER TABLE mail_accounts ADD COLUMN oauth_application_id TEXT REFERENCES sync_oauth_applications(id) ON DELETE SET NULL;

-- Counts the times the User replaced the account's credentials (Reconnect).
-- A running sync or IDLE connection compares it to notice a Reconnect; a
-- routine OAuth token refresh changes the sealed credentials but not this.
ALTER TABLE mail_accounts ADD COLUMN credential_generation INTEGER NOT NULL DEFAULT 0;

-- +goose Down
ALTER TABLE mail_accounts DROP COLUMN credential_generation;
ALTER TABLE mail_accounts DROP COLUMN oauth_application_id;
ALTER TABLE sync_oauth_grants DROP COLUMN mail_account_id;
ALTER TABLE sync_oauth_grants DROP COLUMN mail_provider;
ALTER TABLE sync_oauth_grants DROP COLUMN purpose;
