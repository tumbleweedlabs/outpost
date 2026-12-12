package syncconn_test

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func googleTestETag(data string) string {
	sum := sha256.Sum256([]byte(data))
	return `"` + hex.EncodeToString(sum[:16]) + `"`
}

// TestRepairGoogleCardDAVUIDs verifies that Google-mirrored person and group
// cards are repaired cleanly with OriginRepair() (even when read-only), keeping
// exact uppercase member UIDs and unmapped properties, updating dav_cards ETags
// so subsequent edits push without false Sync Conflicts, leaving generic
// CardDAV mirrors untouched, and remaining strictly idempotent.
func TestRepairGoogleCardDAVUIDs(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newGoogleContactsWriteFixture(t)
	w := f.twoWay
	ws := f.Alice.WorkspaceID

	// Add a second Google contact with an uppercase bare clientData UID and a
	// third with a legacy "urn:uuid:cnt_<uuid>" clientData UID in the same Book
	// club group (contactGroups/5a1b) and sync them in.
	const upperRawUID = "A1B2C3D4-E5F6-4789-ABCD-0123456789AB"
	const upperNormUID = "a1b2c3d4-e5f6-4789-abcd-0123456789ab"
	upperPerson := googlePerson("c2002", "Upper", "Case", "upper@example.test", "myContacts", "5a1b")
	upperPerson["clientData"] = []map[string]any{{"key": providersync.GoogleUIDKey, "value": upperRawUID}}
	f.google.putPerson(upperPerson)

	const legacyURNCntUUID = "019a0000-0000-7000-8000-000000000203"
	const legacyURNCntRaw = "urn:uuid:cnt_" + legacyURNCntUUID
	urnCntPerson := googlePerson("c2003", "Legacy", "Cnt", "cnt@example.test", "myContacts", "5a1b")
	urnCntPerson["clientData"] = []map[string]any{{"key": providersync.GoogleUIDKey, "value": legacyURNCntRaw}}
	f.google.putPerson(urnCntPerson)

	f.syncNow(t, "succeeded")
	w.awaitIdle(t)

	listed := f.contacts(t)
	ada := listed["Ada Lovelace"]
	upper := listed["Upper Case"]
	urnCnt := listed["Legacy Cnt"]
	if ada.ID == "" || upper.ID == "" || urnCnt.ID == "" {
		t.Fatalf("expected Ada, Upper Case, and Legacy Cnt in Google book: %+v", listed)
	}
	groups := bookGroups(t, f.syncFixture, f.bookID)
	var bookClub groupDocument
	for _, g := range groups {
		if g.Name == "Book club" {
			bookClub = g
		}
	}
	if bookClub.ID == "" {
		t.Fatalf("Book club group missing from Google book: %+v", groups)
	}

	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := f.TI.DB.Writer().ExecContext(ctx, query, args...); err != nil {
			t.Fatalf("exec %q: %v", query, err)
		}
	}

	// Seed a generic CardDAV mirror Address Book that must stay completely untouched.
	const genericConnID = "syc_00000000-0000-7000-8000-000000000088"
	const genericBookID = "abk_00000000-0000-7000-8000-000000000088"
	const genericColID = "dco_00000000-0000-7000-8000-000000000088"
	const genericContactUUID = "019a0000-0000-7000-8000-000000000088"
	const genericContactID = "cnt_" + genericContactUUID
	const genericGroupID = "cgr_019a0000-0000-7000-8000-000000000089"
	genericContactCard := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:urn:uuid:" + genericContactUUID + "\r\nFN:Generic Person\r\nN:Person;Generic;;;\r\nEND:VCARD\r\n"
	genericGroupCard := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + genericGroupID + "\r\nFN:Generic Group\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nX-ADDRESSBOOKSERVER-MEMBER:" + genericContactUUID + "\r\nEND:VCARD\r\n"
	exec(`INSERT INTO sync_connections (id, workspace_id, kind, state) VALUES (?, ?, 'caldav', 'ready')`, genericConnID, ws)
	exec(`INSERT INTO dav_connections (connection_id, provider, account_label, server_url, origin, auth_kind, credential_cipher)
		VALUES (?, 'generic', 'alice', 'https://dav.example.test/', 'https://dav.example.test', 'basic', '')`, genericConnID)
	exec(`INSERT INTO address_books (id, workspace_id, name, slug, sync_connection_id, read_only) VALUES (?, ?, 'Generic Mirror', 'generic-mirror', ?, 0)`,
		genericBookID, ws, genericConnID)
	exec(`INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, remote_writable, read_only, address_book_id)
		VALUES (?, ?, ?, 'contacts', 'https://dav.example.test/generic/', 'Generic Mirror', 1, 0, ?)`, genericColID, genericConnID, ws, genericBookID)
	exec(`INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid)
		VALUES (?, ?, ?, 'Generic', 'Person', '', ?, ?)`, genericContactID, ws, genericBookID, genericContactCard, genericContactUUID)
	exec(`INSERT INTO contact_groups (id, workspace_id, address_book_id, uid, name, card)
		VALUES (?, ?, ?, ?, 'Generic Group', ?)`, genericGroupID, ws, genericBookID, genericGroupID, genericGroupCard)

	// Rewind Ada, Legacy Cnt, and Book club in SQLite to faithful pre-#685
	// legacy format (raw LegacyGoogleContactUID on members, LegacyGoogleContactETag
	// and LegacyGoogleGroupETag in dav_cards) and mark the Google book read-only
	// to prove OriginRepair() allows read-only books.
	googleColID := f.collection(t, googleContactsBook).ID
	loadStoredGoogleContact := func(resourceName string) providersync.GoogleContact {
		t.Helper()
		var raw string
		if err := f.TI.DB.Reader().QueryRowContext(ctx,
			`SELECT data FROM google_contacts WHERE collection_id = ? AND resource_name = ?`, googleColID, resourceName,
		).Scan(&raw); err != nil {
			t.Fatalf("read stored google contact %s: %v", resourceName, err)
		}
		var person providersync.GoogleContact
		if err := json.Unmarshal([]byte(raw), &person); err != nil {
			t.Fatalf("unmarshal stored google contact %s: %v", resourceName, err)
		}
		person.ResourceName = resourceName
		return person
	}
	storedAda := loadStoredGoogleContact("people/c1001")
	storedUpper := loadStoredGoogleContact("people/c2002")
	storedURNCnt := loadStoredGoogleContact("people/c2003")

	adaBareUID := providersync.GoogleUID("people/c1001")
	friendsBareUID := providersync.GoogleUID("contactGroups/5a1b")

	adaCurrentCard, _ := rawContactVCard(t, f.syncFixture, ada.ID)
	legacyAdaCard := strings.Replace(adaCurrentCard, "UID:"+adaBareUID, "UID:urn:uuid:"+adaBareUID, 1)
	legacyAdaCard = strings.Replace(legacyAdaCard, "END:VCARD", "X-LOCAL-UNMAPPED:keep-me\r\nEND:VCARD", 1)
	legacyAdaETag := providersync.LegacyGoogleContactETag(storedAda)

	urnCntCurrentCard, _ := rawContactVCard(t, f.syncFixture, urnCnt.ID)
	legacyURNCntCard := strings.Replace(urnCntCurrentCard, "UID:"+legacyURNCntUUID, "UID:"+legacyURNCntRaw, 1)
	legacyURNCntETag := providersync.LegacyGoogleContactETag(storedURNCnt)

	// Faithful pre-#685 Google group card: raw LegacyGoogleContactUID values
	// (no urn:uuid: wrapper on upperRawUID, raw urn:uuid:cnt_<uuid> on urnCnt)
	// and LegacyGoogleGroupETag in dav_cards.
	legacyBookClubCard := strings.Join([]string{
		"BEGIN:VCARD",
		"VERSION:3.0",
		"UID:urn:uuid:" + friendsBareUID,
		"FN:Book club",
		"N:Book club;;;;",
		"X-ADDRESSBOOKSERVER-KIND:group",
		"X-ADDRESSBOOKSERVER-MEMBER:" + providersync.LegacyGoogleContactUID(storedUpper),
		"X-ADDRESSBOOKSERVER-MEMBER:" + providersync.LegacyGoogleContactUID(storedAda),
		"X-ADDRESSBOOKSERVER-MEMBER:" + providersync.LegacyGoogleContactUID(storedURNCnt),
		"X-GOOGLE-RESOURCE:contactGroups/5a1b",
		"END:VCARD",
		"",
	}, "\r\n")
	legacyBookClubETag := providersync.LegacyGoogleGroupETag(
		providersync.GoogleContactGroup{ResourceName: "contactGroups/5a1b", Name: "Book club"},
		[]string{
			providersync.LegacyGoogleContactUID(storedAda),
			providersync.LegacyGoogleContactUID(storedUpper),
			providersync.LegacyGoogleContactUID(storedURNCnt),
		},
	)

	// Also seed a second Google group with an Outpost-style cgr_ UID and an
	// unresolved member (plus a dav_cards row) to verify the card is rebuilt
	// without dropping the unresolved member AND dav_cards.etag is kept intact
	// rather than overwritten with an unmatched hash.
	const extraGroupID = "cgr_019a0000-0000-7000-8000-000000000095"
	const extraGroupOriginalETag = `"legacy-extra-etag-kept"`
	legacyExtraGroupCard := strings.Join([]string{
		"BEGIN:VCARD",
		"VERSION:3.0",
		"UID:" + extraGroupID,
		"FN:Archive List",
		"N:Archive List;;;;",
		"X-ADDRESSBOOKSERVER-KIND:group",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + upperNormUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:ghost-google-member",
		"X-GOOGLE-RESOURCE:contactGroups/extra1",
		"END:VCARD",
		"",
	}, "\r\n")
	exec(`INSERT INTO contact_groups (id, workspace_id, address_book_id, uid, name, card) VALUES (?, ?, ?, ?, 'Archive List', ?)`,
		extraGroupID, ws, f.bookID, extraGroupID, legacyExtraGroupCard)
	exec(`INSERT INTO dav_cards (collection_id, href, etag, kind, group_id) VALUES (?, 'https://google.example.test/people/v1/contactGroups/extra1', ?, 'group', ?)`,
		googleColID, extraGroupOriginalETag, extraGroupID)

	exec(`UPDATE contacts SET card = ? WHERE id = ?`, legacyAdaCard, ada.ID)
	exec(`UPDATE dav_cards SET etag = ? WHERE collection_id = ? AND contact_id = ?`, legacyAdaETag, googleColID, ada.ID)
	exec(`UPDATE contacts SET card = ? WHERE id = ?`, legacyURNCntCard, urnCnt.ID)
	exec(`UPDATE dav_cards SET etag = ? WHERE collection_id = ? AND contact_id = ?`, legacyURNCntETag, googleColID, urnCnt.ID)
	exec(`UPDATE contact_groups SET card = ? WHERE id = ?`, legacyBookClubCard, bookClub.ID)
	exec(`UPDATE dav_cards SET etag = ? WHERE collection_id = ? AND group_id = ?`, legacyBookClubETag, googleColID, bookClub.ID)
	exec(`UPDATE address_books SET read_only = 1 WHERE id = ?`, f.bookID)

	readInt64 := func(query string, args ...any) int64 {
		t.Helper()
		var v int64
		if err := f.TI.DB.Reader().QueryRowContext(ctx, query, args...).Scan(&v); err != nil {
			t.Fatalf("query %q: %v", query, err)
		}
		return v
	}
	readString := func(query string, args ...any) string {
		t.Helper()
		var v string
		if err := f.TI.DB.Reader().QueryRowContext(ctx, query, args...).Scan(&v); err != nil {
			t.Fatalf("query %q: %v", query, err)
		}
		return v
	}

	adaVerBefore := readInt64(`SELECT version FROM contacts WHERE id = ?`, ada.ID)
	upperVerBefore := readInt64(`SELECT version FROM contacts WHERE id = ?`, upper.ID)
	bookClubVerBefore := readInt64(`SELECT version FROM contact_groups WHERE id = ?`, bookClub.ID)
	googleRevBefore := readInt64(`SELECT dav_revision FROM address_books WHERE id = ?`, f.bookID)
	genericRevBefore := readInt64(`SELECT dav_revision FROM address_books WHERE id = ?`, genericBookID)
	genericContactVerBefore := readInt64(`SELECT version FROM contacts WHERE id = ?`, genericContactID)
	genericGroupVerBefore := readInt64(`SELECT version FROM contact_groups WHERE id = ?`, genericGroupID)

	// Run Google CardDAV UID repair.
	report, err := f.TI.Instance.SyncConn().RepairGoogleCardDAVUIDs(ctx)
	if err != nil {
		t.Fatalf("RepairGoogleCardDAVUIDs: %v", err)
	}
	if report.ContactsRepaired != 2 || report.GroupsRepaired != 2 {
		t.Fatalf("first Google repair report = %+v, want {ContactsRepaired:2 GroupsRepaired:2}", report)
	}

	// Zero outbound pushes queued by repair.
	if n := readInt64(`SELECT count(*) FROM dav_pushes`); n != 0 {
		t.Fatalf("dav_pushes after Google repair = %d, want 0", n)
	}

	// Ada and Legacy Cnt (urn:uuid:cnt_<uuid>) repaired to bare UID, unmapped
	// property kept, version/dav_revision bumped, dav_cards.etag updated to match
	// GoogleContactCard.
	gotAdaCard := readString(`SELECT card FROM contacts WHERE id = ?`, ada.ID)
	if got := contacts.CardRawUID(gotAdaCard); got != adaBareUID {
		t.Fatalf("repaired Ada raw UID = %q, want %q", got, adaBareUID)
	}
	if !strings.Contains(gotAdaCard, "X-LOCAL-UNMAPPED:keep-me") {
		t.Fatalf("repaired Ada lost unmapped property:\n%s", gotAdaCard)
	}
	if got := readInt64(`SELECT version FROM contacts WHERE id = ?`, ada.ID); got != adaVerBefore+1 {
		t.Fatalf("Ada version = %d, want %d", got, adaVerBefore+1)
	}
	wantAdaETag := providersync.GoogleContactCard("", storedAda).ETag
	if got := readString(`SELECT etag FROM dav_cards WHERE collection_id = ? AND contact_id = ?`, googleColID, ada.ID); got != wantAdaETag {
		t.Fatalf("repaired Ada dav_cards.etag = %q, want %q", got, wantAdaETag)
	}
	gotURNCntCard := readString(`SELECT card FROM contacts WHERE id = ?`, urnCnt.ID)
	if got := contacts.CardRawUID(gotURNCntCard); got != legacyURNCntUUID {
		t.Fatalf("repaired urn:uuid:cnt_ person raw UID = %q, want %q", got, legacyURNCntUUID)
	}
	if got := storedURNCnt.UID(); got != legacyURNCntUUID {
		t.Fatalf("storedURNCnt.UID() = %q, want %q", got, legacyURNCntUUID)
	}
	wantURNCntETag := providersync.GoogleContactCard("", storedURNCnt).ETag
	if got := readString(`SELECT etag FROM dav_cards WHERE collection_id = ? AND contact_id = ?`, googleColID, urnCnt.ID); got != wantURNCntETag {
		t.Fatalf("repaired urn:uuid:cnt_ dav_cards.etag = %q, want %q", got, wantURNCntETag)
	}

	// Upper Case was already bare uppercase UUID — untouched.
	if got := readInt64(`SELECT version FROM contacts WHERE id = ?`, upper.ID); got != upperVerBefore {
		t.Fatalf("Upper Case version changed: %d -> %d", upperVerBefore, got)
	}

	// Book club group rebuilt via GoogleGroupCard: bare group UID, exact uppercase
	// and urn:uuid:cnt_-repaired member UIDs, version/dav_revision bumped,
	// dav_cards.etag updated from LegacyGoogleGroupETag to GoogleGroupCard.ETag.
	gotBookClubCard := readString(`SELECT card FROM contact_groups WHERE id = ?`, bookClub.ID)
	if got := contacts.CardRawUID(gotBookClubCard); got != friendsBareUID {
		t.Fatalf("repaired Book club raw UID = %q, want %q", got, friendsBareUID)
	}
	assertCardLines(t, "Book club", gotBookClubCard,
		"UID:"+friendsBareUID,
		"X-ADDRESSBOOKSERVER-KIND:group",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+adaBareUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+upperRawUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+legacyURNCntUUID,
		"X-GOOGLE-RESOURCE:contactGroups/5a1b",
	)
	if got := readInt64(`SELECT version FROM contact_groups WHERE id = ?`, bookClub.ID); got != bookClubVerBefore+1 {
		t.Fatalf("Book club version = %d, want %d", got, bookClubVerBefore+1)
	}
	if got := readString(`SELECT etag FROM dav_cards WHERE collection_id = ? AND group_id = ?`, googleColID, bookClub.ID); got != googleTestETag(gotBookClubCard) {
		t.Fatalf("repaired Book club dav_cards.etag = %q, want %q", got, googleTestETag(gotBookClubCard))
	}

	// Extra Google group preserved its Outpost cgr_ UID, uppercase member, and
	// unresolved member, and kept its dav_cards.etag untouched (not overwritten
	// with a hash that includes the unresolved member).
	gotExtraCard := readString(`SELECT card FROM contact_groups WHERE id = ?`, extraGroupID)
	assertCardLines(t, "Archive List", gotExtraCard,
		"UID:"+extraGroupID,
		"X-ADDRESSBOOKSERVER-KIND:group",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+upperRawUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:ghost-google-member",
		"X-GOOGLE-RESOURCE:contactGroups/extra1",
	)
	if got := readString(`SELECT etag FROM dav_cards WHERE collection_id = ? AND group_id = ?`, googleColID, extraGroupID); got != extraGroupOriginalETag {
		t.Fatalf("unresolved-member group dav_cards.etag = %q, want preserved %q", got, extraGroupOriginalETag)
	}
	googleRevAfter := readInt64(`SELECT dav_revision FROM address_books WHERE id = ?`, f.bookID)
	if googleRevAfter <= googleRevBefore {
		t.Fatalf("Google book dav_revision did not advance: %d -> %d", googleRevBefore, googleRevAfter)
	}

	// Generic CardDAV mirror stayed completely untouched.
	if got := readInt64(`SELECT dav_revision FROM address_books WHERE id = ?`, genericBookID); got != genericRevBefore {
		t.Fatalf("generic mirror dav_revision changed: %d -> %d", genericRevBefore, got)
	}
	if got := readInt64(`SELECT version FROM contacts WHERE id = ?`, genericContactID); got != genericContactVerBefore {
		t.Fatalf("generic mirror contact version changed: %d -> %d", genericContactVerBefore, got)
	}
	if got := readInt64(`SELECT version FROM contact_groups WHERE id = ?`, genericGroupID); got != genericGroupVerBefore {
		t.Fatalf("generic mirror group version changed: %d -> %d", genericGroupVerBefore, got)
	}
	if got := readString(`SELECT card FROM contacts WHERE id = ?`, genericContactID); got != genericContactCard {
		t.Fatalf("generic mirror contact card changed")
	}
	if got := readString(`SELECT card FROM contact_groups WHERE id = ?`, genericGroupID); got != genericGroupCard {
		t.Fatalf("generic mirror group card changed")
	}

	// Second run must be a strict no-op.
	report2, err := f.TI.Instance.SyncConn().RepairGoogleCardDAVUIDs(ctx)
	if err != nil {
		t.Fatalf("second RepairGoogleCardDAVUIDs: %v", err)
	}
	if report2.ContactsRepaired != 0 || report2.GroupsRepaired != 0 {
		t.Fatalf("second Google repair report = %+v, want zero", report2)
	}
	if got := readInt64(`SELECT dav_revision FROM address_books WHERE id = ?`, f.bookID); got != googleRevAfter {
		t.Fatalf("second Google repair bumped dav_revision: %d -> %d", googleRevAfter, got)
	}
	if n := readInt64(`SELECT count(*) FROM dav_pushes`); n != 0 {
		t.Fatalf("dav_pushes after second Google repair = %d, want 0", n)
	}

	// Make the Google book writable again and verify subsequent browser edits to
	// the repaired Ada contact and Book club group push cleanly without any false
	// Sync Conflicts (using the exact card and dav_cards.etag written by repair).
	exec(`UPDATE address_books SET read_only = 0 WHERE id = ?`, f.bookID)

	// Re-fetch fresh ETags from HTTP API and edit Ada + rename Book club.
	adaFresh := f.contacts(t)["Ada Lovelace"]
	f.edit(t, adaFresh, map[string]string{"first_name": "Augusta", "last_name": "King"})

	var bookClubFresh groupDocument
	for _, g := range bookGroups(t, f.syncFixture, f.bookID) {
		if g.ID == bookClub.ID {
			bookClubFresh = g
		}
	}
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = bookClubFresh.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, "/api/v1/contact-groups/"+bookClubFresh.ID,
		map[string]string{"name": "Reading Club"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")

	w.awaitIdle(t)

	// Both writes reached Google cleanly with zero Sync Conflicts.
	assertMask(t, f.lastPeopleWrite(t, "people/c1001:updateContact"), "%c1001", "names")
	if writes := f.peopleWrites("contactGroups/5a1b"); len(writes) == 0 {
		t.Fatalf("expected Book club rename push to Google, got none")
	}
	if n := readInt64(`SELECT count(*) FROM sync_conflicts`); n != 0 {
		t.Fatalf("sync_conflicts after post-repair edits = %d, want 0", n)
	}
}
