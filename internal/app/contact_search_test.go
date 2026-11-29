package app_test

import (
	"context"
	"errors"
	"io/fs"
	"net/http"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const contactSearchPath = "/api/v1/contacts/search"

type contactSearchHit struct {
	ID            string
	AddressBookID string                `json:"address_book_id"`
	NameHighlight drive.HighlightedText `json:"name_highlight"`
	Snippet       *drive.HighlightedText
}

type contactSearchPage struct {
	Items      []contactSearchHit
	TotalCount int     `json:"total_count"`
	NextCursor *string `json:"next_cursor"`
	HasMore    bool    `json:"has_more"`
}

func searchContactsHTTP(t *testing.T, f isolationFixture, query url.Values) contactSearchPage {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, contactSearchPath+"?"+query.Encode(), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("search cache policy: %q", got)
	}
	return decodeIsolation[contactSearchPage](t, body)
}

func assertContactSearchIDs(t *testing.T, f isolationFixture, term, book string, want ...string) {
	t.Helper()
	page := searchContactsHTTP(t, f, url.Values{"q": {term}, "address_book_id": {book}})
	found := make([]string, 0, len(page.Items))
	for _, hit := range page.Items {
		found = append(found, hit.ID)
	}
	slices.Sort(found)
	slices.Sort(want)
	if page.TotalCount != len(want) || !slices.Equal(found, want) {
		t.Fatalf("search for %q in %s: got %v, want %v", term, book, found, want)
	}
}

func TestContactSearchLiveCard(t *testing.T) {
	f := newIsolationFixture(t)
	book := groupBook(t, f, "Searchable Contacts")
	path := book + "/contacts"
	headers := sameOriginHeaders(f.ti)
	resp, body := doJSONReq(t, f.ti, "POST", path, map[string]any{
		"first_name": "Élodie", "last_name": "Example", "organization": "Aster Labs",
		"details": []map[string]any{
			{"line": -1, "label": "", "kind": "EMAIL", "value": "elodie@aster.example"},
			{"line": -1, "label": "", "kind": "TEL", "value": "+1 (415) 555-6327"},
			{"line": -1, "label": "", "kind": "TITLE", "value": "Cartographer"},
			{"line": -1, "label": "", "kind": "NOTE", "value": "🌿 <b>Alpine route</b>"},
		},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	card := decodeIsolation[struct{ ID string }](t, body)
	for _, term := range []string{"elodi", "aster.example", "555-632", "4155556327", "14155556327", "aster labs", "cartog", `"alpine route" -beach`} {
		page := searchContactsHTTP(t, f, url.Values{"q": {term}})
		if page.TotalCount != 1 || len(page.Items) != 1 || page.Items[0].ID != card.ID {
			t.Fatalf("%q did not find the new Contact: %+v", term, page)
		}
	}
	name := searchContactsHTTP(t, f, url.Values{"q": {"elodi"}}).Items[0].NameHighlight
	if name.Text != "Élodie Example" || len(name.Spans) != 1 || name.Spans[0] != (drive.HighlightSpan{Start: 0, End: 6}) {
		t.Fatalf("name highlight: %+v", name)
	}
	snippet := searchContactsHTTP(t, f, url.Values{"q": {"alpine"}}).Items[0].Snippet
	if snippet == nil || snippet.Text != "🌿 <b>Alpine route</b>" || len(snippet.Spans) != 1 || snippet.Spans[0] != (drive.HighlightSpan{Start: 5, End: 11}) {
		t.Fatalf("plain Unicode snippet: %+v", snippet)
	}
	headers["If-Match"] = resp.Header.Get("ETag")
	path = contactsPath + "/" + card.ID
	resp, body = doJSONReq(t, f.ti, "PATCH", path, map[string]string{"first_name": "Séverine"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	if page := searchContactsHTTP(t, f, url.Values{"q": {`"elodie example"`}}); page.TotalCount != 0 {
		t.Fatalf("stale name: %+v", page)
	}
	if page := searchContactsHTTP(t, f, url.Values{"q": {"sever"}}); page.TotalCount != 1 {
		t.Fatalf("new name: %+v", page)
	}
	headers["If-Match"] = resp.Header.Get("ETag")
	resp, body = doJSONReq(t, f.ti, "DELETE", path, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 204, "")
	if page := searchContactsHTTP(t, f, url.Values{"q": {"sever"}}); page.TotalCount != 0 {
		t.Fatalf("deleted Contact: %+v", page)
	}
}

func TestContactSearchGroupsAndCursor(t *testing.T) {
	f := newIsolationFixture(t)
	home := groupBook(t, f, "Home")
	work := groupBook(t, f, "Work")
	ada, _ := groupContact(t, f, home, "Ada Quartz")
	lin, _ := groupContact(t, f, home, "Lin Quartz")
	groupContact(t, f, work, "Grace Quartz")
	headers := sameOriginHeaders(f.ti)
	resp, body := doJSONReq(t, f.ti, "POST", home+"/groups", map[string]string{"name": "Astrónomy"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	group := decodeIsolation[groupDocument](t, body)
	path := contactGroupsPath + "/" + group.ID
	patch := func(edit map[string]any) {
		t.Helper()
		headers["If-Match"] = group.ETag
		resp, body := doJSONReq(t, f.ti, "PATCH", path, edit, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, 200, "")
		group = decodeIsolation[groupDocument](t, body)
	}
	patch(map[string]any{"add_contact_ids": []string{ada, lin}})
	page := searchContactsHTTP(t, f, url.Values{"q": {"astron"}, "group_id": {group.ID}, "limit": {"1"}})
	if page.TotalCount != 2 || len(page.Items) != 1 || !page.HasMore || page.NextCursor == nil {
		t.Fatalf("group page 1: %+v", page)
	}
	next := searchContactsHTTP(t, f, url.Values{"q": {"astron"}, "group_id": {group.ID}, "cursor": {*page.NextCursor}})
	if next.TotalCount != 2 || len(next.Items) != 1 || next.HasMore || next.Items[0].ID == page.Items[0].ID {
		t.Fatalf("group page 2: %+v", next)
	}
	mismatch := url.Values{"q": {"quartz"}, "cursor": {*page.NextCursor}}
	resp, body = doJSONReq(t, f.ti, "GET", contactSearchPath+"?"+mismatch.Encode(), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 400, "invalid_cursor")
	patch(map[string]any{"name": "Orienteering", "remove_contact_ids": []string{lin}})
	if old := searchContactsHTTP(t, f, url.Values{"q": {"astron"}}); old.TotalCount != 0 {
		t.Fatalf("old group name still searchable: %+v", old)
	}
	if renamed := searchContactsHTTP(t, f, url.Values{"q": {"orienteer"}}); renamed.TotalCount != 1 || renamed.Items[0].ID != ada {
		t.Fatalf("new name or removed member: %+v", renamed)
	}
	book := strings.TrimPrefix(home, addressBooksPath+"/")
	if got := searchContactsHTTP(t, f, url.Values{"q": {"quartz"}, "address_book_id": {book}}); got.TotalCount != 2 {
		t.Fatalf("Address Book filter: %+v", got)
	}
	headers["If-Match"] = group.ETag
	resp, body = doJSONReq(t, f.ti, "DELETE", path, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 204, "")
	if gone := searchContactsHTTP(t, f, url.Values{"q": {"orienteering"}}); gone.TotalCount != 0 {
		t.Fatalf("deleted Group still searchable: %+v", gone)
	}
	if got := searchContactsHTTP(t, f, url.Values{"q": {"quartz"}}); got.TotalCount != 3 {
		t.Fatalf("Group deletion removed Contacts: %+v", got)
	}
}

func TestContactSearchWorkspaceIsolation(t *testing.T) {
	f := newIsolationFixture(t)
	bob := isolationFixture{ti: f.ti, aliceCookie: f.bobCookie}
	aliceBook := groupBook(t, f, "Alice Private")
	bobBook := groupBook(t, bob, "Bob Private")
	aliceID, _ := groupContact(t, f, aliceBook, "Hydrangea Alice")
	bobID, _ := groupContact(t, bob, bobBook, "Hydrangea Bob")
	resp, raw := doJSONReq(t, f.ti, "POST", bobBook+"/groups", map[string]string{"name": "Private Group"}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, 201, "")
	group := decodeIsolation[groupDocument](t, raw)
	groupFilter := url.Values{"group_id": {group.ID}}

	for _, cookie := range []*http.Cookie{f.aliceCookie, f.adminCookie} {
		resp, raw = doJSONReq(t, f.ti, "GET", contactSearchPath+"?"+groupFilter.Encode(), nil, cookie, nil)
		assertAccountStatus(t, resp, raw, 404, "not_found")
	}
	resp, raw = doJSONReq(t, f.ti, "GET", contactSearchPath+"?q=hydrangea", nil, nil, nil)
	assertAccountStatus(t, resp, raw, 401, "unauthenticated")

	share := createShareLinkForTest(t, f, successfulUpload(t, f, "", "Public.txt", nil, nil).ID, "Public")
	token := extractShareToken(t, share.URL)
	resp, raw = doJSONReq(t, f.ti, "GET", contactSearchPath+"?q=hydrangea", nil, nil, bearer(token))
	assertAccountStatus(t, resp, raw, 401, "unauthenticated")

	query := url.Values{"q": {"hydrangea"}, "workspace_id": {f.bob.WorkspaceID}}
	if got := searchContactsHTTP(t, f, query); got.TotalCount != 1 || got.Items[0].ID != aliceID {
		t.Fatalf("session search: %+v", got)
	}
	status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.bobCookie, "workspace:read"))
	if status != 200 || tokens.Access == "" {
		t.Fatalf("exchange workspace:read token: %d", status)
	}
	unified := searchWorkspace(t, f, nil, bearer(tokens.Access), url.Values{"q": {"contacts:hydrangea"}})
	if len(unified.Contacts) != 1 || unified.Contacts[0].ID != bobID || len(unified.Drive)+len(unified.Notes) != 0 {
		t.Fatalf("Bearer selector: %+v", unified)
	}
	if admin := searchWorkspace(t, f, f.adminCookie, nil, query); len(admin.Contacts) != 0 {
		t.Fatalf("admin crossed Workspace boundary: %+v", admin)
	}

	// Break each isolation layer independently. Alice's canonical row has
	// Bob's token; Bob's canonical row has Alice's token. Real HTTP search
	// should hide both, including counts and excerpts.
	for _, row := range []struct{ id, token string }{
		{aliceID, fts.WorkspaceToken(f.bob.WorkspaceID)}, {bobID, fts.WorkspaceToken(f.alice.WorkspaceID)},
	} {
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(), "UPDATE contacts_fts SET ws_token = ? WHERE contact_id = ?", row.token, row.id); err != nil {
			t.Fatal(err)
		}
	}
	for _, q := range []string{"hydrangea", `hydrangea OR {ws_token}:*`, `"hydrangea`, "-missing"} {
		if got := searchContactsHTTP(t, f, url.Values{"q": {q}}); got.TotalCount != 0 || len(got.Items) != 0 {
			t.Fatalf("isolated search %q: %+v", q, got)
		}
		if got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"contacts:" + q}}); len(got.Contacts) != 0 {
			t.Fatalf("isolated unified search %q: %+v", q, got)
		}
	}
}

func TestContactSearchBackfillAndBatch(t *testing.T) {
	migrations := fstest.MapFS{}
	for _, entry := range mustReadDir(t, db.MigrationsFS()) {
		if entry.Name() >= "00032_" {
			continue
		}
		data, err := fs.ReadFile(db.MigrationsFS(), entry.Name())
		if err != nil {
			t.Fatal(err)
		}
		migrations[entry.Name()] = &fstest.MapFile{Data: data}
	}
	dataDir := t.TempDir()
	older := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithMigrationsFS(migrations))
	user, cookie := setupAdminHTTP(t, older, "search-upgrade@example.test", "search-upgrade", isolationPassword)
	book := strings.TrimPrefix(groupBook(t, isolationFixture{ti: older, aliceCookie: cookie}, "Existing Book"), addressBooksPath+"/")
	legacyID := id.MustNew(id.PrefixContact)
	const legacy = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:legacy-search\r\nFN:María Existing\r\nN:Existing;María;;;\r\nTEL;VALUE=uri:tel:+1-212-555-0100;ext=42\r\nCATEGORIES:Coastal,Neighborhood\r\nNOTE:Sandstone\r\n ridge\\, east\r\nEND:VCARD\r\n"
	if _, err := older.DB.WriteQueries().CreateContact(t.Context(), sqlcgen.CreateContactParams{
		ID: legacyID, WorkspaceID: user.WorkspaceID, AddressBookID: book, Uid: "legacy-search", Card: legacy,
	}); err != nil {
		t.Fatal(err)
	}
	if err := older.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	f := isolationFixture{ti: testutil.NewTestInstance(t, testutil.WithDataDir(dataDir)), aliceCookie: cookie}
	backups, err := filepath.Glob(filepath.Join(f.ti.DB.PreMigrationBackupDir(), "outpost-pre-migration-v*.db"))
	if err != nil || len(backups) != 2 {
		t.Fatalf("expected install and upgrade backups: %v (%v)", backups, err)
	}
	for _, query := range []string{"maria", "sandstoneridge", "coastal", "2125550100"} {
		if page := searchContactsHTTP(t, f, url.Values{"q": {query}}); page.TotalCount != 1 || page.Items[0].ID != legacyID {
			t.Fatalf("backfill %q: %+v", query, page)
		}
	}

	batchID := id.MustNew(id.PrefixContact)
	mutate := func(finish error) error {
		return f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			edited := strings.ReplaceAll(legacy, "Sandstone", "Basalt")
			if _, err := q.UpdateContact(ctx, sqlcgen.UpdateContactParams{
				ID: legacyID, WorkspaceID: user.WorkspaceID, Card: edited,
			}); err != nil {
				return err
			}
			if _, err := q.CreateContact(ctx, sqlcgen.CreateContactParams{
				ID: batchID, WorkspaceID: user.WorkspaceID, AddressBookID: book, Uid: "new-search",
				Card: strings.ReplaceAll(edited, "legacy-search", "new-search"),
			}); err != nil {
				return err
			}
			if err := db.IndexContacts(ctx, q, user.WorkspaceID, legacyID, batchID, batchID); err != nil {
				return err
			}
			return finish
		})
	}
	rollback := errors.New("rollback batch")
	if err := mutate(rollback); !errors.Is(err, rollback) {
		t.Fatalf("rollback fixture: %v", err)
	}
	if page := searchContactsHTTP(t, f, url.Values{"q": {"basaltridge"}}); page.TotalCount != 0 {
		t.Fatalf("FTS wrote outside the rolled-back transaction: %+v", page)
	}
	if err := mutate(nil); err != nil {
		t.Fatal(err)
	}
	if page := searchContactsHTTP(t, f, url.Values{"q": {"basaltridge"}}); page.TotalCount != 2 {
		t.Fatalf("batch did not replace old and insert new projection: %+v", page)
	}
	if page := searchContactsHTTP(t, f, url.Values{"q": {"sandstone"}}); page.TotalCount != 0 {
		t.Fatalf("old batch projection: %+v", page)
	}

	// A cascading delete is the storage boundary used for whole-book and
	// Workspace cleanup. Verify the rows disappear from FTS itself.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), "DELETE FROM address_books WHERE id = ?", book); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), "SELECT count(*) FROM contacts_fts").Scan(&count); err != nil || count != 0 {
		t.Fatalf("cascading delete left FTS rows: %d, %v", count, err)
	}
	if page := searchContactsHTTP(t, f, url.Values{"q": {"basaltridge"}}); page.TotalCount != 0 {
		t.Fatalf("deleted Address Book remained searchable: %+v", page)
	}
	freshBook := groupBook(t, f, "Before Workspace deletion")
	freshID, _ := groupContact(t, f, freshBook, "Persimmon")
	if page := searchContactsHTTP(t, f, url.Values{"q": {"persimmon"}}); page.TotalCount != 1 || page.Items[0].ID != freshID {
		t.Fatalf("Workspace cleanup fixture was not indexed: %+v", page)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), "DELETE FROM workspaces WHERE id = ?", user.WorkspaceID); err != nil {
		t.Fatal(err)
	}
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), "SELECT count(*) FROM contacts_fts").Scan(&count); err != nil || count != 0 {
		t.Fatalf("Workspace deletion left FTS rows: %d, %v", count, err)
	}
}

func TestContactSearchSuggestsAttendeeEmails(t *testing.T) {
	f := newIsolationFixture(t)
	bob := isolationFixture{ti: f.ti, aliceCookie: f.bobCookie}
	book := groupBook(t, f, "Attendees")
	headers := sameOriginHeaders(f.ti)
	create := func(f isolationFixture, book, name string, emails ...string) string {
		t.Helper()
		details := []map[string]any{{"line": -1, "label": "", "kind": "TEL", "value": "+1 415 555 0100"}}
		for _, email := range emails {
			details = append(details, map[string]any{"line": -1, "label": "", "kind": "EMAIL", "value": email})
		}
		resp, body := doJSONReq(t, f.ti, "POST", book+"/contacts", map[string]any{"first_name": name, "last_name": "Marigold", "details": details}, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, 201, "")
		return decodeIsolation[struct{ ID string }](t, body).ID
	}
	ada := create(f, book, "Ada", "ada@work.example", "not an address", "ada@WORK.example", "ada@home.example")
	create(f, book, "Phoneonly")
	create(bob, groupBook(t, bob, "Bob Private"), "Bea", "bea@work.example")

	type hit struct {
		ID     string
		Emails []string
	}
	page := func(query url.Values) (out struct {
		Items      []hit
		TotalCount int `json:"total_count"`
	}) {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodGet, contactSearchPath+"?"+query.Encode(), nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, 200, "")
		return decodeIsolation[struct {
			Items      []hit
			TotalCount int `json:"total_count"`
		}](t, body)
	}
	if all := page(url.Values{"q": {"marigold"}}); all.TotalCount != 2 {
		t.Fatalf("plain search should keep Contacts without email: %+v", all)
	}
	for _, term := range []string{"marigold", "ada", "work.example", "home.exa"} {
		got := page(url.Values{"q": {term}, "has_email": {"true"}})
		if got.TotalCount != 1 || len(got.Items) != 1 || got.Items[0].ID != ada ||
			!slices.Equal(got.Items[0].Emails, []string{"ada@work.example", "ada@home.example"}) {
			t.Fatalf("attendee suggestions for %q: %+v", term, got)
		}
	}
	if other := page(url.Values{"q": {"bea"}, "has_email": {"true"}}); other.TotalCount != 0 || len(other.Items) != 0 {
		t.Fatalf("another Workspace's Contact leaked into suggestions: %+v", other)
	}
}
