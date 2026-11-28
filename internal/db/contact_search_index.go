package db

import (
	"context"
	"encoding/json"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// IndexContacts updates changed cards as a batch. Call inside the same write
// transaction, after canonical card, book and group membership changes.
func IndexContacts(ctx context.Context, q *sqlcgen.Queries, workspace string, contactIDs ...string) error {
	if len(contactIDs) == 0 {
		return nil
	}
	ids, err := json.Marshal(contactIDs)
	if err != nil {
		return err
	}
	if _, err := q.DB().ExecContext(ctx, `
INSERT OR IGNORE INTO contacts_fts_entries (contact_id)
SELECT id FROM contacts WHERE workspace_id = ? AND id IN (SELECT value FROM json_each(?))`, workspace, string(ids)); err != nil {
		return err
	}
	_, err = q.DB().ExecContext(ctx, `
WITH projected AS MATERIALIZED (
    SELECT * FROM contact_search_source WHERE workspace_id = ? AND contact_id IN (SELECT value FROM json_each(?))
)
INSERT OR REPLACE INTO contacts_fts (rowid, ws_token, contact_id, display_name, aliases, emails, phones, org_title, groups, categories, notes)
SELECT fts_rowid, ws_token, contact_id, fields->>'Name', fields->>'Aliases',
    fields->>'Emails', fields->>'Phones', fields->>'OrgTitle', groups, fields->>'Categories', fields->>'Notes'
FROM projected`, workspace, string(ids))
	return err
}

// RefreshContactSearchGroups updates memberships without decoding the member
// cards again. Pass affected UIDs from both before and after the group change.
func RefreshContactSearchGroups(ctx context.Context, q *sqlcgen.Queries, workspace, bookID string, memberUIDs []string) error {
	if len(memberUIDs) == 0 {
		return nil
	}
	uids, err := json.Marshal(memberUIDs)
	if err != nil {
		return err
	}
	_, err = q.DB().ExecContext(ctx, `
WITH affected AS MATERIALIZED (
    SELECT e.fts_rowid, g.names
    FROM contacts c
    JOIN contacts_fts_entries e ON e.contact_id = c.id
    JOIN contact_search_group_names g ON g.contact_id = c.id
    WHERE c.workspace_id = ? AND c.address_book_id = ? AND c.uid IN (SELECT value FROM json_each(?))
)
UPDATE contacts_fts SET groups = (SELECT names FROM affected WHERE fts_rowid = contacts_fts.rowid)
WHERE rowid IN (SELECT fts_rowid FROM affected)`, workspace, bookID, string(uids))
	return err
}
