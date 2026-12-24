package contacts_test

import (
	"context"
	"database/sql"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/virtualdav"
)

func TestProjectBirthdayDAVFormatsAndETagStability(t *testing.T) {
	t.Parallel()
	const cid = "cnt_00000000-0000-7000-8000-000000000001"

	cases := []struct {
		name      string
		card      string
		wantOK    bool
		wantStart string
		wantEnd   string
		wantSum   string
	}{
		{
			name:      "full year",
			card:      "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:u1\r\nFN:Ada Lovelace\r\nBDAY:1815-12-10\r\nEND:VCARD\r\n",
			wantOK:    true,
			wantStart: "DTSTART;VALUE=DATE:18151210",
			wantEnd:   "DTEND;VALUE=DATE:18151211",
			wantSum:   "SUMMARY:Ada Lovelace’s birthday",
		},
		{
			name:      "yearless leap day",
			card:      "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:u2\r\nFN:Leap Day\r\nBDAY:--0229\r\nEND:VCARD\r\n",
			wantOK:    true,
			wantStart: "DTSTART;VALUE=DATE:20000229",
			wantEnd:   "DTEND;VALUE=DATE:20000301",
			wantSum:   "SUMMARY:Leap Day’s birthday",
		},
		{
			name:      "yearless extended",
			card:      "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:u3\r\nFN:Grace\r\nBDAY:--03-14\r\nEND:VCARD\r\n",
			wantOK:    true,
			wantStart: "DTSTART;VALUE=DATE:20000314",
			wantEnd:   "DTEND;VALUE=DATE:20000315",
			wantSum:   "SUMMARY:Grace’s birthday",
		},
		{
			name:      "unknown year 0000",
			card:      "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:u4\r\nFN:Alan\r\nBDAY:0000-06-23\r\nEND:VCARD\r\n",
			wantOK:    true,
			wantStart: "DTSTART;VALUE=DATE:20000623",
			wantEnd:   "DTEND;VALUE=DATE:20000624",
			wantSum:   "SUMMARY:Alan’s birthday",
		},
		{
			name:      "actual leap year",
			card:      "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:u5\r\nFN:Feb\r\nBDAY:1992-02-29\r\nEND:VCARD\r\n",
			wantOK:    true,
			wantStart: "DTSTART;VALUE=DATE:19920229",
			wantEnd:   "DTEND;VALUE=DATE:19920301",
			wantSum:   "SUMMARY:Feb’s birthday",
		},
		{
			name:      "summary escaping",
			card:      "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:u6\r\nFN:Smith, Jr.; Test\r\nBDAY:1990-01-31\r\nEND:VCARD\r\n",
			wantOK:    true,
			wantStart: "DTSTART;VALUE=DATE:19900131",
			wantEnd:   "DTEND;VALUE=DATE:19900201",
			wantSum:   `SUMMARY:Smith\, Jr.\; Test’s birthday`,
		},
		{
			name:   "text bday ignored",
			card:   "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:u7\r\nFN:NoDate\r\nBDAY;VALUE=text:circa 1990\r\nEND:VCARD\r\n",
			wantOK: false,
		},
		{
			name:   "missing bday",
			card:   "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:u8\r\nFN:Plain\r\nEND:VCARD\r\n",
			wantOK: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := contacts.ProjectBirthdayDAV(cid, "", "", "", tc.card)
			if ok != tc.wantOK {
				t.Fatalf("ok = %v, want %v", ok, tc.wantOK)
			}
			if !ok {
				return
			}
			if got.Name != cid+".ics" {
				t.Errorf("Name = %q, want %q", got.Name, cid+".ics")
			}
			if got.UID != "outpost-birthday-"+cid+"@outpost.local" {
				t.Errorf("UID = %q", got.UID)
			}
			for _, line := range []string{
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"BEGIN:VEVENT",
				"UID:outpost-birthday-" + cid + "@outpost.local",
				tc.wantStart,
				tc.wantEnd,
				"RRULE:FREQ=YEARLY",
				tc.wantSum,
				"TRANSP:TRANSPARENT",
				"CLASS:PRIVATE",
				"END:VEVENT",
				"END:VCALENDAR",
			} {
				if !strings.Contains(got.ICal, line+"\r\n") {
					t.Errorf("missing line %q in:\n%s", line, got.ICal)
				}
			}
			if !strings.HasPrefix(got.ETag, `"`) || !strings.HasSuffix(got.ETag, `"`) {
				t.Errorf("ETag not quoted: %q", got.ETag)
			}
		})
	}

	// Unrelated vCard edits (email, tel, note) keep the exact same content-hash ETag.
	base := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:u1\r\nFN:Ada\r\nBDAY:1996-03-14\r\nEND:VCARD\r\n"
	edited := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:u1\r\nFN:Ada\r\nEMAIL:ada@example.test\r\nNOTE:Unrelated\r\nBDAY:1996-03-14\r\nEND:VCARD\r\n"
	m1, ok1 := contacts.ProjectBirthdayDAV(cid, "Ada", "", "", base)
	m2, ok2 := contacts.ProjectBirthdayDAV(cid, "Ada", "", "", edited)
	if !ok1 || !ok2 || m1.ETag != m2.ETag || m1.ICal != m2.ICal {
		t.Fatalf("unrelated edit changed birthday projection:\nm1=%+v\nm2=%+v", m1, m2)
	}
}

func TestAllContactWritePrimitivesSyncBirthdaysDAV(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	h := newHarness(t)
	ws := h.principal.WorkspaceID
	origin := contacts.OriginUser(h.principal.UserID)

	readState := func() virtualdav.State {
		t.Helper()
		st, err := virtualdav.ReadStateTx(ctx, h.store.Queries(), ws, virtualdav.KindBirthdays)
		if err != nil {
			t.Fatalf("ReadStateTx: %v", err)
		}
		return st
	}
	readChange := func(contactID string) (sqlcgen.VirtualDavChange, bool) {
		t.Helper()
		row, err := h.store.Queries().GetVirtualDAVChange(ctx, sqlcgen.GetVirtualDAVChangeParams{
			WorkspaceID: ws,
			Kind:        virtualdav.KindBirthdays,
			Name:        contacts.BirthdayDAVName(contactID),
		})
		if errors.Is(err, sql.ErrNoRows) {
			return sqlcgen.VirtualDavChange{}, false
		}
		if err != nil {
			t.Fatalf("GetVirtualDAVChange(%s): %v", contactID, err)
		}
		return row, true
	}
	readProjection := func(contactID string) (int, int, string, bool) {
		t.Helper()
		var month, day int
		var summary string
		err := h.store.Reader().QueryRowContext(ctx,
			`SELECT birth_month, birth_day, summary FROM contact_birthdays WHERE workspace_id = ? AND contact_id = ?`,
			ws, contactID,
		).Scan(&month, &day, &summary)
		if errors.Is(err, sql.ErrNoRows) {
			return 0, 0, "", false
		}
		if err != nil {
			t.Fatalf("read contact_birthdays(%s): %v", contactID, err)
		}
		return month, day, summary, true
	}

	var book1, book2 sqlcgen.AddressBook
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		book1, err = h.svc.CreateAddressBookTx(ctx, q, origin, ws, "", "Primary")
		if err != nil {
			return err
		}
		book2, err = h.svc.CreateAddressBookTx(ctx, q, origin, ws, "", "Secondary")
		return err
	}); err != nil {
		t.Fatalf("create books: %v", err)
	}

	// 1. InsertContactTx: contact with BDAY bumps revision; contact without BDAY does not.
	var ada, plain sqlcgen.Contact
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		ada, err = h.svc.CreateContactTx(ctx, q, origin, ws, book1.ID, contacts.Edit{
			FirstName: new("Ada"),
			Details:   []contacts.Detail{{Kind: "BDAY", Line: -1, Value: "1996-03-14"}},
		})
		if err != nil {
			return err
		}
		plain, err = h.svc.CreateContactTx(ctx, q, origin, ws, book1.ID, contacts.Edit{
			FirstName: new("Plain"),
		})
		return err
	}); err != nil {
		t.Fatalf("InsertContactTx: %v", err)
	}
	if st := readState(); st.Revision != 1 {
		t.Fatalf("after insert: rev=%d, want 1", st.Revision)
	}
	adaChange, ok := readChange(ada.ID)
	if !ok || adaChange.Deleted || adaChange.Etag == "" {
		t.Fatalf("ada change = (%+v, %v), want live with etag", adaChange, ok)
	}
	if _, ok := readChange(plain.ID); ok {
		t.Fatalf("contact without BDAY should not have virtual_dav_changes row")
	}
	if m, d, sum, ok := readProjection(ada.ID); !ok || m != 3 || d != 14 || sum != "Ada’s birthday" {
		t.Fatalf("ada contact_birthdays = (%d, %d, %q, %v), want (3, 14, Ada’s birthday, true)", m, d, sum, ok)
	}
	if _, _, _, ok := readProjection(plain.ID); ok {
		t.Fatalf("contact without BDAY should not have contact_birthdays row")
	}

	// 2. ReplaceContactTx: unrelated edit keeps ETag & revision unchanged; BDAY edit bumps both.
	adaCardNote, err := contacts.EditCard(ada.Card, contacts.Edit{
		Details: []contacts.Detail{{Kind: "NOTE", Line: -1, Value: "Likes math"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		ada, err = h.svc.ReplaceContactTx(ctx, q, origin, ada, adaCardNote)
		return err
	}); err != nil {
		t.Fatalf("ReplaceContactTx unrelated: %v", err)
	}
	if st := readState(); st.Revision != 1 {
		t.Fatalf("unrelated edit bumped rev to %d, want 1", st.Revision)
	}
	adaCardNewDate, err := contacts.EditCard(ada.Card, contacts.Edit{FirstName: new("Augusta")})
	if err != nil {
		t.Fatal(err)
	}
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		ada, err = h.svc.ReplaceContactTx(ctx, q, origin, ada, adaCardNewDate)
		return err
	}); err != nil {
		t.Fatalf("ReplaceContactTx name: %v", err)
	}
	if st := readState(); st.Revision != 2 {
		t.Fatalf("name edit rev=%d, want 2", st.Revision)
	}
	adaChange2, _ := readChange(ada.ID)
	if adaChange2.Etag == adaChange.Etag {
		t.Fatalf("summary change did not change ETag")
	}
	if m, d, sum, ok := readProjection(ada.ID); !ok || m != 3 || d != 14 || sum != "Augusta’s birthday" {
		t.Fatalf("after name edit contact_birthdays = (%d, %d, %q, %v), want (3, 14, Augusta’s birthday, true)", m, d, sum, ok)
	}

	// 3. BulkAction copy creates a new birthday entry; bulk move preserves entry cleanly; bulk delete writes tombstone.
	if _, err := h.svc.BulkAction(ctx, h.principal, origin, book1.ID, contacts.BulkActionRequest{
		Action:            "copy",
		DestinationBookID: book2.ID,
		Contacts:          []contacts.BulkSelection{{ID: ada.ID, IfMatch: contacts.ContactETag(ada.ID, ada.Version)}},
	}); err != nil {
		t.Fatalf("BulkAction copy: %v", err)
	}
	if st := readState(); st.Revision != 3 {
		t.Fatalf("bulk copy rev=%d, want 3", st.Revision)
	}
	book2Contacts, err := h.store.Queries().ListAddressBookContacts(ctx, sqlcgen.ListAddressBookContactsParams{
		WorkspaceID: ws, AddressBookID: book2.ID,
	})
	if err != nil || len(book2Contacts) != 1 {
		t.Fatalf("book2 contacts = %d (%v), want 1", len(book2Contacts), err)
	}
	copied := book2Contacts[0]
	if ch, ok := readChange(copied.ID); !ok || ch.Deleted {
		t.Fatalf("copied contact birthday missing: (%+v, %v)", ch, ok)
	}
	if m, d, _, ok := readProjection(copied.ID); !ok || m != 3 || d != 14 {
		t.Fatalf("copied contact_birthdays = (%d, %d, %v), want (3, 14, true)", m, d, ok)
	}

	// Bulk move: moves ada from book1 -> book2; same ID & card so no spurious bump.
	if _, err := h.svc.BulkAction(ctx, h.principal, origin, book1.ID, contacts.BulkActionRequest{
		Action:            "move",
		DestinationBookID: book2.ID,
		Contacts:          []contacts.BulkSelection{{ID: ada.ID, IfMatch: contacts.ContactETag(ada.ID, ada.Version)}},
	}); err != nil {
		t.Fatalf("BulkAction move: %v", err)
	}
	if st := readState(); st.Revision != 3 {
		t.Fatalf("bulk move unexpectedly bumped rev to %d, want 3", st.Revision)
	}

	// Bulk delete: clears Card internally before deleting; must still write tombstone!
	if _, err := h.svc.BulkAction(ctx, h.principal, origin, book2.ID, contacts.BulkActionRequest{
		Action:   "delete",
		Contacts: []contacts.BulkSelection{{ID: copied.ID, IfMatch: contacts.ContactETag(copied.ID, copied.Version)}},
	}); err != nil {
		t.Fatalf("BulkAction delete: %v", err)
	}
	if ch, ok := readChange(copied.ID); !ok || !ch.Deleted {
		t.Fatalf("bulk delete did not write tombstone: (%+v, %v)", ch, ok)
	}
	if _, _, _, ok := readProjection(copied.ID); ok {
		t.Fatalf("bulk delete left contact_birthdays row behind")
	}

	// 4. MergeContacts: survivor gains BDAY, retired duplicate gets tombstone.
	var surv, dup sqlcgen.Contact
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		surv, err = h.svc.CreateContactTx(ctx, q, origin, ws, book1.ID, contacts.Edit{FirstName: new("Grace")})
		if err != nil {
			return err
		}
		dup, err = h.svc.CreateContactTx(ctx, q, origin, ws, book1.ID, contacts.Edit{
			FirstName: new("Grace"),
			LastName:  new("Hopper"),
			Details:   []contacts.Detail{{Kind: "BDAY", Line: -1, Value: "1906-12-09"}},
		})
		return err
	}); err != nil {
		t.Fatalf("create merge pair: %v", err)
	}
	if _, err := h.svc.MergeContacts(ctx, h.principal, origin, book1.ID, contacts.MergeRequest{
		SurvivorID: surv.ID,
		Confirmed:  true,
		Contacts: []contacts.MergeSelection{
			{ID: surv.ID, IfMatch: contacts.ContactETag(surv.ID, surv.Version)},
			{ID: dup.ID, IfMatch: contacts.ContactETag(dup.ID, dup.Version)},
		},
	}); err != nil {
		t.Fatalf("MergeContacts: %v", err)
	}
	if ch, ok := readChange(surv.ID); !ok || ch.Deleted {
		t.Fatalf("merge survivor missing birthday entry: (%+v, %v)", ch, ok)
	}
	if ch, ok := readChange(dup.ID); !ok || !ch.Deleted {
		t.Fatalf("merge duplicate missing tombstone: (%+v, %v)", ch, ok)
	}
	if m, d, _, ok := readProjection(surv.ID); !ok || m != 12 || d != 9 {
		t.Fatalf("merge survivor contact_birthdays = (%d, %d, %v), want (12, 9, true)", m, d, ok)
	}
	if _, _, _, ok := readProjection(dup.ID); ok {
		t.Fatalf("merge duplicate left contact_birthdays row behind")
	}

	// 5. Import job: imported vCard with BDAY creates birthday entry.
	if err := h.svc.RegisterJobs(); err != nil {
		t.Fatalf("RegisterJobs: %v", err)
	}
	const importedVCF = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:urn:uuid:11111111-1111-4111-8111-111111111111\r\nFN:Imported Person\r\nBDAY:--0704\r\nEND:VCARD\r\n"
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.StartImportTx(ctx, q, origin, ws, contacts.StartImportRequest{
			ImportSource:    contacts.ImportSource{AddressBookID: book1.ID, VCard: importedVCF},
			DuplicatePolicy: "update",
		})
		return err
	}); err != nil {
		t.Fatalf("StartImportTx: %v", err)
	}
	run := &fakeJobRun{workspaceID: ws, payload: h.jobs.enqueued[0].payload}
	if err := h.jobs.handlers[contacts.ImportJobKind](ctx, run); err != nil {
		t.Fatalf("runImport: %v", err)
	}
	var importedID string
	b1Contacts, err := h.store.Queries().ListAddressBookContacts(ctx, sqlcgen.ListAddressBookContactsParams{
		WorkspaceID: ws, AddressBookID: book1.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range b1Contacts {
		if c.Uid == "11111111-1111-4111-8111-111111111111" {
			importedID = c.ID
		}
	}
	if importedID == "" {
		t.Fatal("imported contact not found")
	}
	if ch, ok := readChange(importedID); !ok || ch.Deleted {
		t.Fatalf("imported contact birthday missing: (%+v, %v)", ch, ok)
	}
	if m, d, sum, ok := readProjection(importedID); !ok || m != 7 || d != 4 || sum != "Imported Person’s birthday" {
		t.Fatalf("imported contact_birthdays = (%d, %d, %q, %v), want (7, 4, Imported Person’s birthday, true)", m, d, sum, ok)
	}

	// 6. DeleteContactByIDTx writes tombstone.
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DeleteContactByIDTx(ctx, q, origin, ws, importedID)
	}); err != nil {
		t.Fatalf("DeleteContactByIDTx: %v", err)
	}
	if ch, ok := readChange(importedID); !ok || !ch.Deleted {
		t.Fatalf("DeleteContactByIDTx missing tombstone: (%+v, %v)", ch, ok)
	}
	if _, _, _, ok := readProjection(importedID); ok {
		t.Fatalf("DeleteContactByIDTx left contact_birthdays row behind")
	}

	// 7. DetachSyncedAddressBookTx routes through shared helper and reconciles any unsynced rows.
	if _, err := h.store.Writer().ExecContext(ctx,
		`DELETE FROM virtual_dav_changes WHERE workspace_id = ? AND kind = ? AND name = ?`,
		ws, virtualdav.KindBirthdays, contacts.BirthdayDAVName(ada.ID)); err != nil {
		t.Fatal(err)
	}
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DetachSyncedAddressBookTx(ctx, q, contacts.OriginProviderMirror(), ws, book2.ID)
	}); err != nil {
		t.Fatalf("DetachSyncedAddressBookTx: %v", err)
	}
	if ch, ok := readChange(ada.ID); !ok || ch.Deleted {
		t.Fatalf("DetachSyncedAddressBookTx did not reconcile book contact birthday: (%+v, %v)", ch, ok)
	}

	// 8. DeleteAddressBookTx writes tombstones for contacts in the deleted book.
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DeleteAddressBookTx(ctx, q, origin, ws, book2.ID)
	}); err != nil {
		t.Fatalf("DeleteAddressBookTx: %v", err)
	}
	if ch, ok := readChange(ada.ID); !ok || !ch.Deleted {
		t.Fatalf("DeleteAddressBookTx did not tombstone ada: (%+v, %v)", ch, ok)
	}
	if _, _, _, ok := readProjection(ada.ID); ok {
		t.Fatalf("DeleteAddressBookTx left contact_birthdays row behind for ada")
	}

	// 9. DeleteContactTx writes tombstone.
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.GetContact(ctx, sqlcgen.GetContactParams{WorkspaceID: ws, ID: surv.ID})
		if err != nil {
			return err
		}
		return h.svc.DeleteContactTx(ctx, q, origin, row)
	}); err != nil {
		t.Fatalf("DeleteContactTx: %v", err)
	}
	if ch, ok := readChange(surv.ID); !ok || !ch.Deleted {
		t.Fatalf("DeleteContactTx did not tombstone surv: (%+v, %v)", ch, ok)
	}
	if _, _, _, ok := readProjection(surv.ID); ok {
		t.Fatalf("DeleteContactTx left contact_birthdays row behind for surv")
	}
}

func TestBackfillBirthdaysDAVIdempotent(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	h := newHarness(t)
	ws := h.principal.WorkspaceID
	origin := contacts.OriginUser(h.principal.UserID)

	var book sqlcgen.AddressBook
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		book, err = h.svc.CreateAddressBookTx(ctx, q, origin, ws, "", "Legacy")
		return err
	}); err != nil {
		t.Fatal(err)
	}
	// Seed a contact directly in SQLite (as an upgraded DB from before the virtual_dav migration would have).
	cid := id.MustNew(id.PrefixContact)
	uid := strings.TrimPrefix(cid, "cnt_")
	card := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:urn:uuid:" + uid + "\r\nFN:Legacy Ada\r\nBDAY:--0314\r\nEND:VCARD\r\n"
	if _, err := h.store.Writer().ExecContext(ctx,
		`INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid) VALUES (?, ?, ?, 'Legacy', 'Ada', '', ?, ?)`,
		cid, ws, book.ID, card, uid); err != nil {
		t.Fatal(err)
	}

	if err := h.svc.BackfillBirthdaysDAV(ctx); err != nil {
		t.Fatalf("BackfillBirthdaysDAV: %v", err)
	}
	st1, err := virtualdav.ReadStateTx(ctx, h.store.Queries(), ws, virtualdav.KindBirthdays)
	if err != nil {
		t.Fatal(err)
	}
	if st1.Revision != 1 {
		t.Fatalf("backfill rev = %d, want 1", st1.Revision)
	}
	row, err := h.store.Queries().GetVirtualDAVChange(ctx, sqlcgen.GetVirtualDAVChangeParams{
		WorkspaceID: ws, Kind: virtualdav.KindBirthdays, Name: contacts.BirthdayDAVName(cid),
	})
	if err != nil || row.Deleted || row.Etag == "" {
		t.Fatalf("backfilled change = (%+v, %v)", row, err)
	}

	// Second call is a pure no-op.
	if err := h.svc.BackfillBirthdaysDAV(ctx); err != nil {
		t.Fatalf("second BackfillBirthdaysDAV: %v", err)
	}
	st2, err := virtualdav.ReadStateTx(ctx, h.store.Queries(), ws, virtualdav.KindBirthdays)
	if err != nil {
		t.Fatal(err)
	}
	if st2 != st1 {
		t.Fatalf("second backfill changed state: %+v -> %+v", st1, st2)
	}
}

// TestEveryContactWritePrimitiveSyncsBirthdaysDAV fails if any non-test
// function anywhere under internal/ calls a raw Contact SQL mutation or
// DetachSyncedAddressBook without routing through the shared virtualdav sync
// helper.
func TestEveryContactWritePrimitiveSyncsBirthdaysDAV(t *testing.T) {
	t.Parallel()

	rawMutations := map[string]bool{
		"CreateContact":           true,
		"UpdateContact":           true,
		"DeleteContact":           true,
		"MoveContact":             true,
		"DetachSyncedAddressBook": true,
	}
	syncHelpers := map[string]bool{
		"syncBirthdayDAVTx":             true,
		"SyncBirthdayDAVTx":             true,
		"syncAddressBookBirthdaysDAVTx": true,
	}

	internalRoot := filepath.Clean("..")
	fset := token.NewFileSet()
	checked := 0
	err := filepath.WalkDir(internalRoot, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			rel, _ := filepath.Rel(internalRoot, path)
			if rel == filepath.Join("db", "sqlcgen") {
				return filepath.SkipDir
			}
			return nil
		}
		name := d.Name()
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			return nil
		}
		file, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", path, err)
		}
		rel, _ := filepath.Rel(internalRoot, path)
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Body == nil {
				continue
			}
			var mutations []string
			hasSync := false
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				sel, ok := call.Fun.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				if rawMutations[sel.Sel.Name] {
					// Only flag sqlc query calls on q (or similar Queries receiver),
					// not external client API methods (such as Google People API's
					// client.CreateContact/UpdateContact/DeleteContact).
					if ident, ok := sel.X.(*ast.Ident); ok && ident.Name == "q" {
						mutations = append(mutations, sel.Sel.Name)
					}
				}
				if syncHelpers[sel.Sel.Name] {
					hasSync = true
				}
				return true
			})
			if len(mutations) > 0 {
				checked++
				if !hasSync {
					t.Errorf("%s:%s calls %v without routing through SyncBirthdayDAVTx/syncBirthdayDAVTx/syncAddressBookBirthdaysDAVTx",
						rel, fn.Name.Name, mutations)
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk internal/: %v", err)
	}
	if checked < 6 {
		t.Fatalf("expected at least 6 contact write primitives checked across internal/, got %d", checked)
	}
}
