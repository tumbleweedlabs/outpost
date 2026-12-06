package contacts_test

import (
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// Upgrade tests seed an older schema directly. The current routes and
// generated queries name columns that older migrations have yet to add.

func seedLegacyAddressBook(t *testing.T, ti *testutil.TestInstance, workspaceID, slug, name string) string {
	t.Helper()
	bookID := id.MustNew(id.PrefixAddressBook)
	if _, err := ti.DB.Writer().ExecContext(t.Context(),
		"INSERT INTO address_books (id, workspace_id, name, slug) VALUES (?, ?, ?, ?)", bookID, workspaceID, name, slug); err != nil {
		t.Fatal(err)
	}
	return bookID
}

// seedLegacyContact requires the uid column from the Contact Groups migration.
func seedLegacyContact(t *testing.T, ti *testutil.TestInstance, workspaceID, bookID, contactID, uid, firstName, card string) {
	t.Helper()
	if _, err := ti.DB.Writer().ExecContext(t.Context(), `INSERT INTO contacts
		(id, workspace_id, address_book_id, first_name, last_name, organization, card, uid) VALUES (?, ?, ?, ?, '', '', ?, ?)`,
		contactID, workspaceID, bookID, firstName, card, uid); err != nil {
		t.Fatal(err)
	}
}

func seedLegacyContactGroup(t *testing.T, ti *testutil.TestInstance, workspaceID, bookID, groupID, uid, name, card string, members ...string) {
	t.Helper()
	if _, err := ti.DB.Writer().ExecContext(t.Context(), `INSERT INTO contact_groups
		(id, workspace_id, address_book_id, uid, name, card) VALUES (?, ?, ?, ?, ?, ?)`,
		groupID, workspaceID, bookID, uid, name, card); err != nil {
		t.Fatal(err)
	}
	for _, member := range members {
		if _, err := ti.DB.Writer().ExecContext(t.Context(),
			"INSERT INTO contact_group_members (group_id, member_uid) VALUES (?, ?)", groupID, member); err != nil {
			t.Fatal(err)
		}
	}
}
