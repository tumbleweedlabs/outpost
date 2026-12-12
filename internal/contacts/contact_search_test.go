package contacts_test

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

type contactSearchHit struct {
	ID            string
	AddressBookID string `json:"address_book_id"`
	Organization  string
	NameHighlight drive.HighlightedText `json:"name_highlight"`
	Snippet       *drive.HighlightedText
}

type contactSearchPage struct {
	Items      []contactSearchHit
	TotalCount int     `json:"total_count"`
	NextCursor *string `json:"next_cursor"`
	HasMore    bool    `json:"has_more"`
}

func searchContactsHTTP(t *testing.T, f contactsFixture, query url.Values) contactSearchPage {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, contactSearchPath+"?"+query.Encode(), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("search cache policy: %q", got)
	}
	return apiclient.Decode[contactSearchPage](t, body)
}

func assertContactSearchIDs(t *testing.T, f contactsFixture, term, book string, want ...string) {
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
	t.Parallel()
	f := newSingleUserContactsFixture(t)
	book := groupBook(t, f, "Searchable Contacts")
	path := book + "/contacts"
	headers := apiclient.SameOriginHeaders(f.TI)
	resp, body := apiclient.DoJSON(t, f.TI, "POST", path, map[string]any{
		"first_name": "Élodie", "last_name": "Example", "organization": "Aster Labs",
		"details": []map[string]any{
			{"line": -1, "label": "", "kind": "EMAIL", "value": "elodie@aster.example"},
			{"line": -1, "label": "", "kind": "TEL", "value": "+1 (415) 555-6327"},
			{"line": -1, "label": "", "kind": "TITLE", "value": "Cartographer"},
			{"line": -1, "label": "", "kind": "NOTE", "value": "🌿 <b>Alpine route</b>"},
		},
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	card := apiclient.Decode[struct{ ID string }](t, body)
	for _, term := range []string{"elodi", "aster.example", "555-632", "4155556327", "14155556327", "aster labs", "cartog", `"alpine route" -beach`} {
		page := searchContactsHTTP(t, f, url.Values{"q": {term}})
		if page.TotalCount != 1 || len(page.Items) != 1 || page.Items[0].ID != card.ID {
			t.Fatalf("%q did not find the new Contact: %+v", term, page)
		}
	}
	if hit := searchContactsHTTP(t, f, url.Values{"q": {"elodi"}}).Items[0]; hit.Organization != "Aster Labs" {
		t.Fatalf("hit company: %+v", hit)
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
	resp, body = apiclient.DoJSON(t, f.TI, "PATCH", path, map[string]string{"first_name": "Séverine"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if page := searchContactsHTTP(t, f, url.Values{"q": {`"elodie example"`}}); page.TotalCount != 0 {
		t.Fatalf("stale name: %+v", page)
	}
	if page := searchContactsHTTP(t, f, url.Values{"q": {"sever"}}); page.TotalCount != 1 {
		t.Fatalf("new name: %+v", page)
	}
	headers["If-Match"] = resp.Header.Get("ETag")
	resp, body = apiclient.DoJSON(t, f.TI, "DELETE", path, nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 204, "")
	if page := searchContactsHTTP(t, f, url.Values{"q": {"sever"}}); page.TotalCount != 0 {
		t.Fatalf("deleted Contact: %+v", page)
	}
}

func TestContactSearchGroupsAndCursor(t *testing.T) {
	t.Parallel()
	f := newSingleUserContactsFixture(t)
	home := groupBook(t, f, "Home")
	work := groupBook(t, f, "Work")
	ada, _ := groupContact(t, f, home, "Ada Quartz")
	lin, _ := groupContact(t, f, home, "Lin Quartz")
	groupContact(t, f, work, "Grace Quartz")
	headers := apiclient.SameOriginHeaders(f.TI)
	resp, body := apiclient.DoJSON(t, f.TI, "POST", home+"/groups", map[string]string{"name": "Astrónomy"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	group := apiclient.Decode[groupDocument](t, body)
	path := contactGroupsPath + "/" + group.ID
	patch := func(edit map[string]any) {
		t.Helper()
		headers["If-Match"] = group.ETag
		resp, body := apiclient.DoJSON(t, f.TI, "PATCH", path, edit, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, body, 200, "")
		group = apiclient.Decode[groupDocument](t, body)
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
	resp, body = apiclient.DoJSON(t, f.TI, "GET", contactSearchPath+"?"+mismatch.Encode(), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 400, "invalid_cursor")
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
	resp, body = apiclient.DoJSON(t, f.TI, "DELETE", path, nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 204, "")
	if gone := searchContactsHTTP(t, f, url.Values{"q": {"orienteering"}}); gone.TotalCount != 0 {
		t.Fatalf("deleted Group still searchable: %+v", gone)
	}
	if got := searchContactsHTTP(t, f, url.Values{"q": {"quartz"}}); got.TotalCount != 3 {
		t.Fatalf("Group deletion removed Contacts: %+v", got)
	}
}

func TestContactSearchWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newContactsFixture(t)
	bob := contactsFixture{TI: f.TI, AliceCookie: f.BobCookie}
	aliceBook := groupBook(t, f, "Alice Private")
	bobBook := groupBook(t, bob, "Bob Private")
	aliceID, _ := groupContact(t, f, aliceBook, "Hydrangea Alice")
	bobID, _ := groupContact(t, bob, bobBook, "Hydrangea Bob")
	resp, raw := apiclient.DoJSON(t, f.TI, "POST", bobBook+"/groups", map[string]string{"name": "Private Group"}, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, 201, "")
	group := apiclient.Decode[groupDocument](t, raw)
	groupFilter := url.Values{"group_id": {group.ID}}

	for _, cookie := range []*http.Cookie{f.AliceCookie, f.AdminCookie} {
		resp, raw = apiclient.DoJSON(t, f.TI, "GET", contactSearchPath+"?"+groupFilter.Encode(), nil, cookie, nil)
		apiclient.AssertStatus(t, resp, raw, 404, "not_found")
	}
	resp, raw = apiclient.DoJSON(t, f.TI, "GET", contactSearchPath+"?q=hydrangea", nil, nil, nil)
	apiclient.AssertStatus(t, resp, raw, 401, "unauthenticated")

	share := createShareLinkForTest(t, f, uploadDriveFile(t, f, "Public.txt").ID, "Public")
	token := extractShareToken(t, share.URL)
	resp, raw = apiclient.DoJSON(t, f.TI, "GET", contactSearchPath+"?q=hydrangea", nil, nil, apiclient.BearerHeader(token))
	apiclient.AssertStatus(t, resp, raw, 401, "unauthenticated")

	query := url.Values{"q": {"hydrangea"}, "workspace_id": {f.Bob.WorkspaceID}}
	if got := searchContactsHTTP(t, f, query); got.TotalCount != 1 || got.Items[0].ID != aliceID {
		t.Fatalf("session search: %+v", got)
	}
	status, tokens := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.BobCookie, "workspace:read"))
	if status != 200 || tokens.Access == "" {
		t.Fatalf("exchange workspace:read token: %d", status)
	}
	unified := searchWorkspace(t, f, nil, apiclient.BearerHeader(tokens.Access), url.Values{"q": {"contacts:hydrangea"}})
	if len(unified.Contacts) != 1 || unified.Contacts[0].ID != bobID || len(unified.Drive)+len(unified.Notes) != 0 {
		t.Fatalf("Bearer selector: %+v", unified)
	}
	if admin := searchWorkspace(t, f, f.AdminCookie, nil, query); len(admin.Contacts) != 0 {
		t.Fatalf("admin crossed Workspace boundary: %+v", admin)
	}

	// Break each isolation layer independently. Alice's canonical row has
	// Bob's token; Bob's canonical row has Alice's token. Real HTTP search
	// should hide both, including counts and excerpts.
	for _, row := range []struct{ id, token string }{
		{aliceID, fts.WorkspaceToken(f.Bob.WorkspaceID)}, {bobID, fts.WorkspaceToken(f.Alice.WorkspaceID)},
	} {
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(), "UPDATE contacts_fts SET ws_token = ? WHERE contact_id = ?", row.token, row.id); err != nil {
			t.Fatal(err)
		}
	}
	for _, q := range []string{"hydrangea", `hydrangea OR {ws_token}:*`, `"hydrangea`, "-missing"} {
		if got := searchContactsHTTP(t, f, url.Values{"q": {q}}); got.TotalCount != 0 || len(got.Items) != 0 {
			t.Fatalf("isolated search %q: %+v", q, got)
		}
		if got := searchWorkspace(t, f, f.AliceCookie, nil, url.Values{"q": {"contacts:" + q}}); len(got.Contacts) != 0 {
			t.Fatalf("isolated unified search %q: %+v", q, got)
		}
	}
}

func TestContactSearchBackfillAndBatch(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	migrations := testutil.MigrationsBefore(t, "contacts_search")
	dataDir := t.TempDir()
	older, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, MigrationsFS: migrations})
	if err != nil {
		t.Fatalf("open pre-migration db: %v", err)
	}
	if err := older.Migrate(ctx); err != nil {
		_ = older.Close()
		t.Fatalf("migrate pre-migration db: %v", err)
	}
	const userID = "usr_01ab7736-a7a2-7000-8000-000000000092"
	const wsID = "wsp_01ab7736-a7a2-7000-8000-000000000092"
	const bookID = "abk_01ab7736-a7a2-7000-8000-000000000092"
	const now = "2027-03-08T00:00:00Z"
	legacyID := id.MustNew(id.PrefixContact)
	const legacy = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:legacy-search\r\nFN:María Existing\r\nN:Existing;María;;;\r\nTEL;VALUE=uri:tel:+1-212-555-0100;ext=42\r\nCATEGORIES:Coastal,Neighborhood\r\nNOTE:Sandstone\r\n ridge\\, east\r\nEND:VCARD\r\n"
	if _, err := older.Writer().ExecContext(ctx,
		`INSERT INTO users (id, email, username, display_name, status, storage_slug, created_at, updated_at) VALUES (?, 'contacts-search@example.test', 'contactssearch', 'Contacts Search', 'active', 'contactssearch', ?, ?)`,
		userID, now, now); err != nil {
		_ = older.Close()
		t.Fatal(err)
	}
	if _, err := older.Writer().ExecContext(ctx,
		`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`, wsID, userID, now); err != nil {
		_ = older.Close()
		t.Fatal(err)
	}
	if _, err := older.Writer().ExecContext(ctx,
		`INSERT INTO address_books (id, workspace_id, slug, name) VALUES (?, ?, 'existing-book', 'Existing Book')`, bookID, wsID); err != nil {
		_ = older.Close()
		t.Fatal(err)
	}
	if _, err := older.Writer().ExecContext(ctx,
		`INSERT INTO contacts (id, workspace_id, address_book_id, uid, first_name, last_name, organization, card) VALUES (?, ?, ?, 'legacy-search', '', '', '', ?)`,
		legacyID, wsID, bookID, legacy); err != nil {
		_ = older.Close()
		t.Fatal(err)
	}
	if err := older.Close(); err != nil {
		t.Fatal(err)
	}

	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir})
	if err != nil {
		t.Fatalf("open upgraded db: %v", err)
	}
	defer store.Close()
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("migrate upgraded db: %v", err)
	}

	ftsHits := func(term string) []string {
		t.Helper()
		rows, err := store.Reader().QueryContext(ctx,
			`SELECT contact_id FROM contacts_fts WHERE contacts_fts MATCH ?`,
			"{ws_token}:"+fts.WorkspaceToken(wsID)+" AND "+term)
		if err != nil {
			t.Fatalf("query contacts_fts %q: %v", term, err)
		}
		defer rows.Close()
		var ids []string
		for rows.Next() {
			var cid string
			if err := rows.Scan(&cid); err != nil {
				t.Fatal(err)
			}
			ids = append(ids, cid)
		}
		return ids
	}

	for _, query := range []string{"maria", "sandstoneridge", "coastal", "2125550100"} {
		if ids := ftsHits(query); len(ids) != 1 || ids[0] != legacyID {
			t.Fatalf("backfill %q: got %v, want [%s]", query, ids, legacyID)
		}
	}

	batchID := id.MustNew(id.PrefixContact)
	mutate := func(finish error) error {
		return store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			edited := strings.ReplaceAll(legacy, "Sandstone", "Basalt")
			if _, err := q.UpdateContact(ctx, sqlcgen.UpdateContactParams{
				ID: legacyID, WorkspaceID: wsID, Card: edited,
			}); err != nil {
				return err
			}
			if _, err := q.CreateContact(ctx, sqlcgen.CreateContactParams{
				ID: batchID, WorkspaceID: wsID, AddressBookID: bookID, Uid: "new-search",
				Card: strings.ReplaceAll(edited, "legacy-search", "new-search"),
			}); err != nil {
				return err
			}
			if err := db.IndexContacts(ctx, q, wsID, legacyID, batchID, batchID); err != nil {
				return err
			}
			return finish
		})
	}
	rollback := errors.New("rollback batch")
	if err := mutate(rollback); !errors.Is(err, rollback) {
		t.Fatalf("rollback fixture: %v", err)
	}
	if ids := ftsHits("basaltridge"); len(ids) != 0 {
		t.Fatalf("FTS wrote outside the rolled-back transaction: %v", ids)
	}
	if err := mutate(nil); err != nil {
		t.Fatal(err)
	}
	if ids := ftsHits("basaltridge"); len(ids) != 2 {
		t.Fatalf("batch did not replace old and insert new projection: %v", ids)
	}
	if ids := ftsHits("sandstone"); len(ids) != 0 {
		t.Fatalf("old batch projection: %v", ids)
	}

	// Cascading delete on address_books and workspaces must clear contacts_fts.
	if _, err := store.Writer().ExecContext(ctx, "DELETE FROM address_books WHERE id = ?", bookID); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := store.Reader().QueryRowContext(ctx, "SELECT count(*) FROM contacts_fts").Scan(&count); err != nil || count != 0 {
		t.Fatalf("cascading delete left FTS rows: %d, %v", count, err)
	}
	freshBook := id.MustNew(id.PrefixAddressBook)
	freshID := id.MustNew(id.PrefixContact)
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.CreateAddressBook(ctx, sqlcgen.CreateAddressBookParams{
			ID: freshBook, WorkspaceID: wsID, Slug: "ws-cleanup", Name: "Before Workspace deletion",
		}); err != nil {
			return err
		}
		if _, err := q.CreateContact(ctx, sqlcgen.CreateContactParams{
			ID: freshID, WorkspaceID: wsID, AddressBookID: freshBook, Uid: "persimmon-uid",
			Card: "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:persimmon-uid\r\nFN:Persimmon\r\nEND:VCARD\r\n",
		}); err != nil {
			return err
		}
		return db.IndexContacts(ctx, q, wsID, freshID)
	}); err != nil {
		t.Fatal(err)
	}
	if ids := ftsHits("persimmon"); len(ids) != 1 || ids[0] != freshID {
		t.Fatalf("Workspace cleanup fixture was not indexed: %v", ids)
	}
	if _, err := store.Writer().ExecContext(ctx, "DELETE FROM workspaces WHERE id = ?", wsID); err != nil {
		t.Fatal(err)
	}
	if err := store.Reader().QueryRowContext(ctx, "SELECT count(*) FROM contacts_fts").Scan(&count); err != nil || count != 0 {
		t.Fatalf("Workspace deletion left FTS rows: %d, %v", count, err)
	}
}

func TestContactSearchSuggestsAttendeeEmails(t *testing.T) {
	t.Parallel()
	f := newContactsFixture(t)
	bob := contactsFixture{TI: f.TI, AliceCookie: f.BobCookie}
	book := groupBook(t, f, "Attendees")
	headers := apiclient.SameOriginHeaders(f.TI)
	create := func(f contactsFixture, book, name string, emails ...string) string {
		t.Helper()
		details := []map[string]any{{"line": -1, "label": "", "kind": "TEL", "value": "+1 415 555 0100"}}
		for _, email := range emails {
			details = append(details, map[string]any{"line": -1, "label": "", "kind": "EMAIL", "value": email})
		}
		resp, body := apiclient.DoJSON(t, f.TI, "POST", book+"/contacts", map[string]any{"first_name": name, "last_name": "Marigold", "details": details}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, body, 201, "")
		return apiclient.Decode[struct{ ID string }](t, body).ID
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
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, contactSearchPath+"?"+query.Encode(), nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, 200, "")
		return apiclient.Decode[struct {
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
