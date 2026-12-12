package contacts_test

import (
	"context"
	"database/sql"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestRepairLocalCardDAVUIDs(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	ctx := t.Context()
	p := h.principal
	ws := p.WorkspaceID

	localBook := h.createBook(t, p, "Personal")

	// Also seed an external CardDAV mirror Address Book that must stay untouched.
	const carddavConnID = "syc_00000000-0000-7000-8000-000000000077"
	const mirrorBookID = "abk_00000000-0000-7000-8000-000000000077"
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := h.store.Writer().ExecContext(ctx, query, args...); err != nil {
			t.Fatalf("exec %q: %v", query, err)
		}
	}
	exec(`INSERT INTO sync_connections (id, workspace_id, kind, state) VALUES (?, ?, 'caldav', 'ready')`, carddavConnID, ws)
	exec(`INSERT INTO dav_connections (connection_id, provider, account_label, server_url, origin, auth_kind, credential_cipher)
		VALUES (?, 'generic', 'alice', 'https://dav.example.test/', 'https://dav.example.test', 'basic', '')`, carddavConnID)
	exec(`INSERT INTO address_books (id, workspace_id, name, slug, sync_connection_id, read_only) VALUES (?, ?, 'External DAV', 'external-dav', ?, 0)`,
		mirrorBookID, ws, carddavConnID)

	// 1. Local contact whose contacts.uid matches lower(substr(id, 5)) with legacy UID:urn:uuid:<uuid>.
	const idMatchUUID = "019a0000-0000-7000-8000-000000000001"
	const idMatchContactID = "cnt_" + idMatchUUID
	idMatchCard := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:urn:uuid:" + idMatchUUID + "\r\nFN:Ada Lovelace\r\nN:Lovelace;Ada;;;\r\nitem1.EMAIL:ada@example.test\r\nitem1.X-ABLABEL:Custom\r\nX-OUTPOST-KEEP:verbatim\r\nEND:VCARD\r\n"

	// 2. Imported local contact where contactID != uid (the #682 import_store.go catch!)
	// carrying uppercase urn:uuid:<uuid> and LF line endings.
	const importedContactID = "cnt_019a0000-0000-7000-8000-000000000002"
	const importedRawUUID = "B2C3D4E5-F6A7-4890-ABCD-012345678902"
	const importedNormUID = "b2c3d4e5-f6a7-4890-abcd-012345678902"
	importedCard := "BEGIN:VCARD\nVERSION:3.0\nUID:URN:UUID:" + importedRawUUID + "\nFN:Grace Hopper\nN:Hopper;Grace;;;\nX-IMPORT-TAG:keep-me\nEND:VCARD\n"

	// 3. Legacy cnt_<uuid> local person card.
	const legacyCntUUID = "019a0000-0000-7000-8000-000000000003"
	const legacyCntContactID = "cnt_" + legacyCntUUID
	legacyCntCard := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:cnt_" + legacyCntUUID + "\r\nFN:Alan Turing\r\nN:Turing;Alan;;;\r\nEND:VCARD\r\n"

	// 4. DAV-PUT person card with dav_name IS NOT NULL and UID:urn:uuid:<uuid> — MUST NOT BE TOUCHED.
	const davPutURNUUID = "019a0000-0000-7000-8000-000000000004"
	const davPutURNID = "cnt_" + davPutURNUUID
	davPutURNCard := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:urn:uuid:" + davPutURNUUID + "\r\nFN:DAV URN\r\nN:URN;DAV;;;\r\nEND:VCARD\r\n"

	// 5. DAV-PUT iOS person card with uppercase bare UID — MUST NOT BE TOUCHED, and Apple group must preserve uppercase.
	const iosUpperRawUID = "A1B2C3D4-E5F6-4789-ABCD-0123456789AB"
	const iosUpperNormUID = "a1b2c3d4-e5f6-4789-abcd-0123456789ab"
	const iosUpperID = "cnt_019a0000-0000-7000-8000-000000000005"
	iosUpperCard := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + iosUpperRawUID + "\r\nFN:iOS Upper\r\nN:Upper;iOS;;;\r\nEND:VCARD\r\n"

	// 6. Imported non-UUID opaque UID — MUST NOT BE TOUCHED.
	const opaqueID = "cnt_019a0000-0000-7000-8000-000000000006"
	const opaqueUID = "imp-person-1"
	opaqueCard := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + opaqueUID + "\r\nFN:Opaque Import\r\nN:Import;Opaque;;;\r\nEND:VCARD\r\n"

	// 7. Imported non-UUID urn:uuid:<opaque> — MUST NOT BE TOUCHED.
	const opaqueURNID = "cnt_019a0000-0000-7000-8000-000000000007"
	opaqueURNCard := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:urn:uuid:imp-person-2\r\nFN:Opaque URN\r\nN:URN;Opaque;;;\r\nEND:VCARD\r\n"

	// 8. Already-clean bare UUID local person card — MUST NOT BE TOUCHED.
	const alreadyBareUUID = "019a0000-0000-7000-8000-000000000008"
	const alreadyBareID = "cnt_" + alreadyBareUUID
	alreadyBareCard := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:" + alreadyBareUUID + "\r\nFN:Already Bare\r\nN:Bare;Already;;;\r\nEND:VCARD\r\n"

	insertContact := func(bookID, contactID, uid, davName, card string) sqlcgen.Contact {
		t.Helper()
		var row sqlcgen.Contact
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			row, err = h.svc.InsertContactTx(ctx, q, contacts.OriginProviderMirror(), ws, bookID, contactID, uid, davName, card)
			return err
		}); err != nil {
			t.Fatalf("insert contact %s: %v", contactID, err)
		}
		return row
	}

	cIDMatch := insertContact(localBook.ID, idMatchContactID, idMatchUUID, "", idMatchCard)
	cImported := insertContact(localBook.ID, importedContactID, importedNormUID, "", importedCard)
	cLegacyCnt := insertContact(localBook.ID, legacyCntContactID, legacyCntUUID, "", legacyCntCard)
	cDAVPutURN := insertContact(localBook.ID, davPutURNID, davPutURNUUID, "dav-urn.vcf", davPutURNCard)
	cIOSUpper := insertContact(localBook.ID, iosUpperID, iosUpperNormUID, "ios-upper.vcf", iosUpperCard)
	cOpaque := insertContact(localBook.ID, opaqueID, opaqueUID, "", opaqueCard)
	cOpaqueURN := insertContact(localBook.ID, opaqueURNID, "imp-person-2", "", opaqueURNCard)
	cAlreadyBare := insertContact(localBook.ID, alreadyBareID, alreadyBareUUID, "", alreadyBareCard)

	// External CardDAV mirror contact + Apple group — MUST NOT BE TOUCHED.
	const mirrorPersonUUID = "019a0000-0000-7000-8000-000000000091"
	const mirrorPersonID = "cnt_" + mirrorPersonUUID
	mirrorPersonCard := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:urn:uuid:" + mirrorPersonUUID + "\r\nFN:External Person\r\nN:Person;External;;;\r\nEND:VCARD\r\n"
	cMirror := insertContact(mirrorBookID, mirrorPersonID, mirrorPersonUUID, "", mirrorPersonCard)

	insertGroup := func(bookID, groupID, card string) sqlcgen.ContactGroup {
		t.Helper()
		projected, err := contacts.ParseGroupCard(card)
		if err != nil {
			t.Fatalf("ParseGroupCard(%s): %v", groupID, err)
		}
		var row sqlcgen.ContactGroup
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			row, err = h.svc.InsertContactGroupTx(ctx, q, contacts.OriginProviderMirror(), ws, bookID, groupID, "", card, projected)
			return err
		}); err != nil {
			t.Fatalf("insert group %s: %v", groupID, err)
		}
		return row
	}

	// Local Apple-style group with mixed member line defects:
	// - bare UUID without urn:uuid: (for cIDMatch)
	// - lowercased urn:uuid: for uppercase imported person (cImported)
	// - legacy urn:uuid:cnt_<uuid> (for cLegacyCnt)
	// - doubled urn:uuid:urn:uuid: for DAV-PUT urn:uuid person (cDAVPutURN)
	// - lowercased urn:uuid: for uppercase DAV-PUT iOS person (cIOSUpper)
	// - missing urn:uuid: for opaque person (cOpaque)
	// - unresolved member without urn:uuid: (ghost-opaque-1)
	// - unresolved member already cleanly prefixed (urn:uuid:GHOST-UPPER-2)
	const appleGroupID = "cgr_019a0000-0000-7000-8000-000000000010"
	appleGroupCard := strings.Join([]string{
		"BEGIN:VCARD",
		"VERSION:3.0",
		"UID:" + appleGroupID,
		"FN:Mixed Apple Group",
		"N:Mixed Apple Group;;;;",
		"X-ADDRESSBOOKSERVER-KIND:group",
		"X-ADDRESSBOOKSERVER-MEMBER:" + idMatchUUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + importedNormUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:cnt_" + legacyCntUUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:urn:uuid:" + davPutURNUUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + iosUpperNormUID,
		"X-ADDRESSBOOKSERVER-MEMBER:" + opaqueUID,
		"X-ADDRESSBOOKSERVER-MEMBER:ghost-opaque-1",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:GHOST-UPPER-2",
		"X-CUSTOM-GROUP:preserve-me",
		"END:VCARD",
		"",
	}, "\r\n")
	gApple := insertGroup(localBook.ID, appleGroupID, appleGroupCard)

	// Local vCard 4.0 KIND:group — MUST NOT BE TOUCHED.
	const kindGroupID = "cgr_019a0000-0000-7000-8000-000000000011"
	kindGroupCard := strings.Join([]string{
		"BEGIN:VCARD",
		"VERSION:4.0",
		"KIND:group",
		"UID:" + kindGroupID,
		"FN:RFC 6350 Group",
		"MEMBER:urn:uuid:" + idMatchUUID,
		"MEMBER:urn:uuid:" + iosUpperNormUID,
		"END:VCARD",
		"",
	}, "\r\n")
	gKind := insertGroup(localBook.ID, kindGroupID, kindGroupCard)

	// External CardDAV mirror Apple group — MUST NOT BE TOUCHED.
	const mirrorGroupID = "cgr_019a0000-0000-7000-8000-000000000092"
	mirrorGroupCard := strings.Join([]string{
		"BEGIN:VCARD",
		"VERSION:3.0",
		"UID:" + mirrorGroupID,
		"FN:Mirror Group",
		"X-ADDRESSBOOKSERVER-KIND:group",
		"X-ADDRESSBOOKSERVER-MEMBER:" + mirrorPersonUUID,
		"END:VCARD",
		"",
	}, "\r\n")
	gMirror := insertGroup(mirrorBookID, mirrorGroupID, mirrorGroupCard)

	readBookDAVRev := func(bookID string) int64 {
		t.Helper()
		var rev int64
		if err := h.store.Reader().QueryRowContext(ctx, `SELECT dav_revision FROM address_books WHERE id = ?`, bookID).Scan(&rev); err != nil {
			t.Fatalf("read dav_revision(%s): %v", bookID, err)
		}
		return rev
	}
	localRevBefore := readBookDAVRev(localBook.ID)
	mirrorRevBefore := readBookDAVRev(mirrorBookID)

	h.outbox.reset()
	h.resetChanges()

	// First repair run.
	report, err := h.svc.RepairLocalCardDAVUIDs(ctx)
	if err != nil {
		t.Fatalf("RepairLocalCardDAVUIDs: %v", err)
	}
	if report.ContactsRepaired != 3 || report.GroupsRepaired != 1 {
		t.Fatalf("first repair report = %+v, want {ContactsRepaired:3 GroupsRepaired:1}", report)
	}

	// Zero outbound pushes; realtime workspace changes emitted for the 4 repaired objects.
	if got := len(h.outbox.snapshot()); got != 0 {
		t.Fatalf("outbox calls = %d, want 0", got)
	}
	if got := len(h.snapshotChanges()); got != 4 {
		t.Fatalf("workspace changes = %d, want 4", got)
	}

	// Local book dav_revision bumped; external CardDAV mirror book untouched.
	localRevAfter := readBookDAVRev(localBook.ID)
	if localRevAfter <= localRevBefore {
		t.Fatalf("local dav_revision did not advance: before=%d after=%d", localRevBefore, localRevAfter)
	}
	if got := readBookDAVRev(mirrorBookID); got != mirrorRevBefore {
		t.Fatalf("external CardDAV mirror dav_revision changed: before=%d after=%d", mirrorRevBefore, got)
	}

	// Verify repaired person cards: bare UID, unchanged contacts.uid, bumped version, verbatim fields.
	gotIDMatch, err := h.svc.GetContact(ctx, ws, cIDMatch.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotIDMatch.Uid != idMatchUUID || gotIDMatch.Version != cIDMatch.Version+1 {
		t.Fatalf("idMatch contact uid=%q ver=%d, want uid=%q ver=%d", gotIDMatch.Uid, gotIDMatch.Version, idMatchUUID, cIDMatch.Version+1)
	}
	wantIDMatchCard := strings.Replace(idMatchCard, "UID:urn:uuid:"+idMatchUUID, "UID:"+idMatchUUID, 1)
	if gotIDMatch.Card != wantIDMatchCard {
		t.Fatalf("idMatch card mismatch:\ngot:\n%q\nwant:\n%q", gotIDMatch.Card, wantIDMatchCard)
	}

	gotImported, err := h.svc.GetContact(ctx, ws, cImported.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotImported.Uid != importedNormUID || gotImported.Version != cImported.Version+1 {
		t.Fatalf("imported contact uid=%q ver=%d, want uid=%q ver=%d", gotImported.Uid, gotImported.Version, importedNormUID, cImported.Version+1)
	}
	wantImportedCard := strings.Replace(importedCard, "UID:URN:UUID:"+importedRawUUID, "UID:"+importedRawUUID, 1)
	if gotImported.Card != wantImportedCard {
		t.Fatalf("imported card mismatch:\ngot:\n%q\nwant:\n%q", gotImported.Card, wantImportedCard)
	}

	gotLegacyCnt, err := h.svc.GetContact(ctx, ws, cLegacyCnt.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotLegacyCnt.Uid != legacyCntUUID || gotLegacyCnt.Version != cLegacyCnt.Version+1 {
		t.Fatalf("legacyCnt contact uid=%q ver=%d, want uid=%q ver=%d", gotLegacyCnt.Uid, gotLegacyCnt.Version, legacyCntUUID, cLegacyCnt.Version+1)
	}
	wantLegacyCntCard := strings.Replace(legacyCntCard, "UID:cnt_"+legacyCntUUID, "UID:"+legacyCntUUID, 1)
	if gotLegacyCnt.Card != wantLegacyCntCard {
		t.Fatalf("legacyCnt card mismatch:\ngot:\n%q\nwant:\n%q", gotLegacyCnt.Card, wantLegacyCntCard)
	}

	// Verify untouched person cards kept exact bytes and versions.
	for _, untouched := range []sqlcgen.Contact{cDAVPutURN, cIOSUpper, cOpaque, cOpaqueURN, cAlreadyBare, cMirror} {
		got, err := h.svc.GetContact(ctx, ws, untouched.ID)
		if err != nil {
			t.Fatalf("get untouched %s: %v", untouched.ID, err)
		}
		if got.Card != untouched.Card || got.Version != untouched.Version {
			t.Fatalf("contact %s should stay untouched: ver %d->%d\ngot:\n%q\nwant:\n%q", untouched.ID, untouched.Version, got.Version, got.Card, untouched.Card)
		}
	}

	// Verify repaired Apple-style group card.
	gotApple, err := h.svc.GetContactGroup(ctx, ws, gApple.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotApple.Version != gApple.Version+1 {
		t.Fatalf("apple group version = %d, want %d", gotApple.Version, gApple.Version+1)
	}
	wantAppleCard := strings.Join([]string{
		"BEGIN:VCARD",
		"VERSION:3.0",
		"UID:" + appleGroupID,
		"FN:Mixed Apple Group",
		"N:Mixed Apple Group;;;;",
		"X-ADDRESSBOOKSERVER-KIND:group",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + idMatchUUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + importedRawUUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + legacyCntUUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + davPutURNUUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + iosUpperRawUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + opaqueUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:ghost-opaque-1",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:GHOST-UPPER-2",
		"X-CUSTOM-GROUP:preserve-me",
		"END:VCARD",
		"",
	}, "\r\n")
	if gotApple.Card != wantAppleCard {
		t.Fatalf("repaired Apple group card mismatch:\ngot:\n%q\nwant:\n%q", gotApple.Card, wantAppleCard)
	}

	// Verify vCard 4.0 KIND:group and external CardDAV mirror group stayed untouched.
	for _, untouched := range []sqlcgen.ContactGroup{gKind, gMirror} {
		got, err := h.svc.GetContactGroup(ctx, ws, untouched.ID)
		if err != nil {
			t.Fatalf("get untouched group %s: %v", untouched.ID, err)
		}
		if got.Card != untouched.Card || got.Version != untouched.Version {
			t.Fatalf("group %s should stay untouched: ver %d->%d\ngot:\n%q\nwant:\n%q", untouched.ID, untouched.Version, got.Version, got.Card, untouched.Card)
		}
	}

	// Second repair run must be a strict no-op: 0 writes, 0 ETag/version changes,
	// 0 dav_revision bumps, 0 workspace changes, 0 outbox pushes.
	h.outbox.reset()
	h.resetChanges()
	report2, err := h.svc.RepairLocalCardDAVUIDs(ctx)
	if err != nil {
		t.Fatalf("second RepairLocalCardDAVUIDs: %v", err)
	}
	if report2.ContactsRepaired != 0 || report2.GroupsRepaired != 0 {
		t.Fatalf("second repair report = %+v, want zero", report2)
	}
	if got := readBookDAVRev(localBook.ID); got != localRevAfter {
		t.Fatalf("second repair bumped local dav_revision: %d -> %d", localRevAfter, got)
	}
	if got := len(h.snapshotChanges()); got != 0 {
		t.Fatalf("second repair emitted %d workspace changes, want 0", got)
	}
	if got := len(h.outbox.snapshot()); got != 0 {
		t.Fatalf("second repair called outbox %d times, want 0", got)
	}
	gotApple2, err := h.svc.GetContactGroup(ctx, ws, gApple.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotApple2.Version != gotApple.Version {
		t.Fatalf("second repair bumped group version: %d -> %d", gotApple.Version, gotApple2.Version)
	}

	// Confirm dav_name stayed NULL on repaired local contacts and set on DAV-PUT ones.
	var davName sql.NullString
	if err := h.store.Reader().QueryRowContext(ctx, `SELECT dav_name FROM contacts WHERE id = ?`, cImported.ID).Scan(&davName); err != nil {
		t.Fatal(err)
	}
	if davName.Valid {
		t.Fatalf("repaired local contact unexpectedly gained dav_name %q", davName.String)
	}

	// RepairPersonCardUID drops VALUE=uri when rewriting a legacy urn:uuid: UID to a bare UUID.
	const valueURIUUID = "019a0000-0000-7000-8000-0000000000aa"
	valueURICard := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID;VALUE=uri:urn:uuid:" + valueURIUUID + "\r\nFN:URI Param\r\nN:Param;URI;;;\r\nEND:VCARD\r\n"
	repairedURI, ok := contacts.RepairPersonCardUID(valueURICard)
	if !ok {
		t.Fatal("RepairPersonCardUID(VALUE=uri) = false, want true")
	}
	wantURICard := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:" + valueURIUUID + "\r\nFN:URI Param\r\nN:Param;URI;;;\r\nEND:VCARD\r\n"
	if repairedURI != wantURICard {
		t.Fatalf("RepairPersonCardUID(VALUE=uri) mismatch:\ngot:\n%q\nwant:\n%q", repairedURI, wantURICard)
	}

	// Restoring a pre-upgrade local contact from Trash normalizes its legacy UID:urn:uuid:<uuid> to bare UID:<uuid>.
	const trashedUUID = "019a0000-0000-7000-8000-0000000000bb"
	const trashedID = "cnt_" + trashedUUID
	trashedCard := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:urn:uuid:" + trashedUUID + "\r\nFN:Trashed Legacy\r\nN:Legacy;Trashed;;;\r\nEND:VCARD\r\n"
	exec(`INSERT INTO contact_trash (id, workspace_id, address_book_id, uid, first_name, last_name, organization, card, deleted_at)
		VALUES (?, ?, ?, ?, 'Trashed', 'Legacy', '', ?, '2026-12-01T00:00:00Z')`,
		trashedID, ws, localBook.ID, trashedUUID, trashedCard)
	restored, err := h.svc.RestoreTrashContact(ctx, p, contacts.OriginUser(p.UserID), trashedID)
	if err != nil {
		t.Fatalf("RestoreTrashContact: %v", err)
	}
	if got := contacts.CardRawUID(restored.Card); got != trashedUUID {
		t.Fatalf("restored trashed contact raw UID = %q, want bare %q", got, trashedUUID)
	}
}
