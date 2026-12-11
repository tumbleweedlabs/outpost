package db_test

import (
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// TestNormalizeOpaqueContactUIDsMigrationUpgrade verifies that migrating from
// before normalize_opaque_contact_uids re-normalizes stored urn:uuid:<opaque>
// (and urn:uuid:cnt_<uuid>) rows in contacts, contact_groups,
// contact_group_members, and contact_trash without failing on UID collisions,
// deduplicates group memberships, and refreshes contacts_fts group names.
func TestNormalizeOpaqueContactUIDsMigrationUpgrade(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	dir := t.TempDir()
	previous := testutil.MigrationsBefore(t, "normalize_opaque_contact_uids")

	older, err := db.Open(ctx, db.OpenOptions{DataDir: dir, MigrationsFS: previous})
	if err != nil {
		t.Fatalf("open pre-migration db: %v", err)
	}
	if err := older.Migrate(ctx); err != nil {
		t.Fatalf("migrate pre-migration db: %v", err)
	}

	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_00000000-0000-7000-8000-000000000001"
	bookID := id.MustNew(id.PrefixAddressBook)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := older.Writer().ExecContext(ctx, query, args...); err != nil {
			t.Fatalf("exec %q: %v", query, err)
		}
	}

	exec(`INSERT INTO users (id, email, username, display_name, password_hash, is_admin, status, storage_slug, created_at, updated_at)
		VALUES (?, 'mig@example.test', 'miguser', 'Migration User', 'hash', 0, 'active', 'miguser', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`, userID)
	exec(`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, '2026-01-01T00:00:00Z')`, wsID, userID)
	exec(`INSERT INTO address_books (id, workspace_id, name, slug) VALUES (?, ?, 'Personal', 'personal')`, bookID, wsID)

	const legacyUUID = "019a0000-0000-7000-8000-000000000042"
	cOpaque := "cnt_00000000-0000-7000-8000-000000000001"
	cBareExisting := "cnt_00000000-0000-7000-8000-000000000002"
	cCollidingURN := "cnt_00000000-0000-7000-8000-000000000003"
	cCaseWin := "cnt_00000000-0000-7000-8000-000000000004"
	cCaseLose := "cnt_00000000-0000-7000-8000-000000000005"
	cCrossTable := "cnt_00000000-0000-7000-8000-000000000006"
	cLegacyCnt := "cnt_00000000-0000-7000-8000-000000000007"
	cFTSLinked := "cnt_00000000-0000-7000-8000-000000000008"
	cBlankURN := "cnt_00000000-0000-7000-8000-000000000009"

	card := func(uid, fn string) string {
		return "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + uid + "\r\nFN:" + fn + "\r\nN:;" + fn + ";;;\r\nEND:VCARD\r\n"
	}
	for _, row := range []struct{ id, uid, fn string }{
		{cOpaque, "urn:uuid:imp-person-1", "Opaque One"},
		{cBareExisting, "imp-person-2", "Bare Two"},
		{cCollidingURN, "urn:uuid:imp-person-2", "Colliding Two"},
		{cCaseWin, "urn:uuid:imp-person-3", "Case Winner"},
		{cCaseLose, "URN:UUID:imp-person-3", "Case Loser"},
		{cCrossTable, "urn:uuid:shared-obj", "Cross Table"},
		{cLegacyCnt, "urn:uuid:cnt_" + legacyUUID, "Legacy Cnt"},
		{cFTSLinked, "imp-fts-person", "Cara FTS"},
		{cBlankURN, "urn:uuid: ", "Blank URN"},
	} {
		exec(`INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid) VALUES (?, ?, ?, ?, '', '', ?, ?)`,
			row.id, wsID, bookID, row.fn, card(row.uid, row.fn), row.uid)
	}

	gOpaque := "cgr_00000000-0000-7000-8000-000000000001"
	gBareExisting := "cgr_00000000-0000-7000-8000-000000000002"
	gCollidingURN := "cgr_00000000-0000-7000-8000-000000000003"
	gCaseWin := "cgr_00000000-0000-7000-8000-000000000004"
	gCaseLose := "cgr_00000000-0000-7000-8000-000000000005"
	gSharedObj := "cgr_00000000-0000-7000-8000-000000000006"

	groupCard := func(uid, fn string) string {
		return "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + uid + "\r\nFN:" + fn + "\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nEND:VCARD\r\n"
	}
	for _, row := range []struct{ id, uid, name string }{
		{gOpaque, "urn:uuid:imp-group-1", "Observatory"},
		{gBareExisting, "imp-group-2", "Bare Group"},
		{gCollidingURN, "urn:uuid:imp-group-2", "Colliding Group"},
		{gCaseWin, "urn:uuid:imp-group-3", "Case Group Win"},
		{gCaseLose, "URN:UUID:imp-group-3", "Case Group Lose"},
		{gSharedObj, "shared-obj", "Shared Group"},
	} {
		exec(`INSERT INTO contact_groups (id, workspace_id, address_book_id, uid, name, card) VALUES (?, ?, ?, ?, ?, ?)`,
			row.id, wsID, bookID, row.uid, row.name, groupCard(row.uid, row.name))
	}

	// Seed group memberships: normal opaque URN, existing+URN duplicate pair,
	// case-colliding URN pair, urn:uuid:cnt_<uuid>, and an unlinked FTS member.
	for _, memberUID := range []string{
		"urn:uuid:imp-person-1",
		"imp-person-2",
		"urn:uuid:imp-person-2",
		"urn:uuid:imp-person-4",
		"URN:UUID:imp-person-4",
		"urn:uuid:cnt_" + legacyUUID,
		"urn:uuid:imp-fts-person",
	} {
		exec(`INSERT INTO contact_group_members (group_id, member_uid) VALUES (?, ?)`, gOpaque, memberUID)
	}

	// Index cFTSLinked in contacts_fts before migration (currently has empty groups because member_uid has urn:uuid:).
	exec(`INSERT INTO contacts_fts_entries (contact_id) VALUES (?)`, cFTSLinked)
	exec(`INSERT INTO contacts_fts (rowid, ws_token, contact_id, display_name, aliases, emails, phones, org_title, "groups", categories, notes)
		SELECT fts_rowid, ws_token, contact_id, fields->>'Name', fields->>'Aliases', fields->>'Emails', fields->>'Phones', fields->>'OrgTitle', "groups", fields->>'Categories', fields->>'Notes'
		FROM (SELECT * FROM contact_search_source WHERE contact_id = ? LIMIT -1 OFFSET 0)`, cFTSLinked)

	// Seed contact_trash with urn:uuid:<opaque>.
	cTrash := "cnt_00000000-0000-7000-8000-000000000099"
	exec(`INSERT INTO contact_trash (id, workspace_id, address_book_id, uid, first_name, last_name, organization, card, deleted_at) VALUES (?, ?, ?, ?, 'Trash', '', '', ?, '2026-01-02T00:00:00Z')`,
		cTrash, wsID, bookID, "urn:uuid:trashed-opaque-1", card("urn:uuid:trashed-opaque-1", "Trash"))

	if err := older.Close(); err != nil {
		t.Fatalf("close pre-migration db: %v", err)
	}

	upgraded, err := db.Open(ctx, db.OpenOptions{DataDir: dir})
	if err != nil {
		t.Fatalf("open upgraded db: %v", err)
	}
	defer upgraded.Close()
	if err := upgraded.Migrate(ctx); err != nil {
		t.Fatalf("migrate upgraded db: %v", err)
	}

	queryString := func(query string, args ...any) string {
		t.Helper()
		var out string
		if err := upgraded.Reader().QueryRowContext(ctx, query, args...).Scan(&out); err != nil {
			t.Fatalf("query %q: %v", query, err)
		}
		return out
	}

	// Verify contacts.uid normalization and collision safety.
	wantContacts := map[string]string{
		cOpaque:       "imp-person-1",
		cBareExisting: "imp-person-2",
		cCollidingURN: "urn:uuid:imp-person-2", // preserved due to collision with cBareExisting
		cCaseWin:      "imp-person-3",          // lower ID wins
		cCaseLose:     "URN:UUID:imp-person-3", // preserved due to collision with cCaseWin
		cCrossTable:   "urn:uuid:shared-obj",   // preserved due to collision with gSharedObj
		cLegacyCnt:    legacyUUID,
		cFTSLinked:    "imp-fts-person",
		cBlankURN:     "urn:uuid: ",
	}
	for id, want := range wantContacts {
		if got := queryString(`SELECT uid FROM contacts WHERE id = ?`, id); got != want {
			t.Errorf("contacts[%s].uid = %q, want %q", id, got, want)
		}
	}

	// Verify contact_groups.uid normalization and collision safety.
	wantGroups := map[string]string{
		gOpaque:       "imp-group-1",
		gBareExisting: "imp-group-2",
		gCollidingURN: "urn:uuid:imp-group-2",
		gCaseWin:      "imp-group-3",
		gCaseLose:     "URN:UUID:imp-group-3",
		gSharedObj:    "shared-obj",
	}
	for id, want := range wantGroups {
		if got := queryString(`SELECT uid FROM contact_groups WHERE id = ?`, id); got != want {
			t.Errorf("contact_groups[%s].uid = %q, want %q", id, got, want)
		}
	}

	// Verify contact_group_members deduplication and normalization.
	rows, err := upgraded.Reader().QueryContext(ctx, `SELECT member_uid FROM contact_group_members WHERE group_id = ? ORDER BY member_uid`, gOpaque)
	if err != nil {
		t.Fatalf("query contact_group_members: %v", err)
	}
	defer rows.Close()
	var gotMembers []string
	for rows.Next() {
		var u string
		if err := rows.Scan(&u); err != nil {
			t.Fatal(err)
		}
		gotMembers = append(gotMembers, u)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	wantMembers := []string{legacyUUID, "imp-fts-person", "imp-person-1", "imp-person-2", "imp-person-4"}
	if len(gotMembers) != len(wantMembers) {
		t.Fatalf("contact_group_members = %v, want %v", gotMembers, wantMembers)
	}
	for i := range wantMembers {
		if gotMembers[i] != wantMembers[i] {
			t.Fatalf("contact_group_members[%d] = %q, want %q (all: %v)", i, gotMembers[i], wantMembers[i], gotMembers)
		}
	}

	// Verify contact_trash.uid was re-normalized.
	if got := queryString(`SELECT uid FROM contact_trash WHERE id = ?`, cTrash); got != "trashed-opaque-1" {
		t.Errorf("contact_trash.uid = %q, want trashed-opaque-1", got)
	}

	// Verify contacts_fts.groups was refreshed for cFTSLinked so searching by group name finds it.
	if got := queryString(`SELECT "groups" FROM contacts_fts WHERE contact_id = ?`, cFTSLinked); got != "Observatory" {
		t.Errorf("contacts_fts.groups for %s = %q, want Observatory", cFTSLinked, got)
	}
}
