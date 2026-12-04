package app_test

import (
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const notesSearchPath = notesBasePath + "/search"

type noteSearchResponse struct {
	TotalCount int     `json:"total_count"`
	NextCursor *string `json:"next_cursor"`
	Items      []struct {
		ID             string                 `json:"id"`
		Title          string                 `json:"title"`
		Path           string                 `json:"path"`
		TitleHighlight drive.HighlightedText  `json:"title_highlight"`
		Snippet        *drive.HighlightedText `json:"snippet"`
	} `json:"items"`
}

func searchNotesHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, headers map[string]string, query url.Values) noteSearchResponse {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodGet, notesSearchPath+"?"+query.Encode(), nil, cookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("search cache policy = %q", got)
	}
	return decodeIsolation[noteSearchResponse](t, body)
}

func TestNotesSearchMatchesMetadataAndBody(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := defaultNoteFolder(t, f.ti, f.aliceCookie)
	folder := driveCreateFolder(t, f, root.ID, "Research", nil)
	note := createNoteHTTP(t, f, map[string]any{
		"parent_id": folder.ID,
		"name":      "Observations.md",
		"content":   "---\ntitle: Café Atlas\naliases: [Explorer's Log]\ntags: [terrain/hills]\nprivate: frontmattersecret\n---\n# Summit bearings\n\n🌲 Basalt **outcrop** with `<img src=x>` #field/rocks.\n\n[Chart](https://destinationsecret.example)\n",
	}, nil)

	for _, query := range []string{"cafe", "summit", "terrain", "rocks", "explor", "private", "frontmattersecret", "Observ", "Research", "\"basalt outcrop\""} {
		got := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{"q": {query}})
		if got.TotalCount != 1 || len(got.Items) != 1 || got.Items[0].ID != note.ID {
			t.Fatalf("query %q = %+v", query, got)
		}
	}
	for _, query := range []string{"destinationsecret", "\"basalt outcrop\" -summit"} {
		if got := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{"q": {query}}); got.TotalCount != 0 || len(got.Items) != 0 {
			t.Fatalf("query %q = %+v", query, got)
		}
	}
	title := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"cafe"}}).Items[0].TitleHighlight
	if title.Text != "Café Atlas" || len(title.Spans) != 1 || title.Spans[0] != (drive.HighlightSpan{Start: 0, End: 4}) {
		t.Fatalf("title highlight = %+v", title)
	}
	snippet := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"outcrop"}}).Items[0].Snippet
	if snippet == nil || len(snippet.Spans) != 1 || snippet.Text != "🌲 Basalt outcrop with <img src=x> . Chart" {
		t.Fatalf("plain-text snippet = %+v", snippet)
	}
	match := snippet.Spans[0]
	if got := string([]rune(snippet.Text)[match.Start:match.End]); got != "outcrop" {
		t.Fatalf("span selected %q", got)
	}
}

func notePropertySuggestionsHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, prefix string) []string {
	t.Helper()
	query := url.Values{"q": {prefix}}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"/property-suggestions?"+query.Encode(), nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[struct{ Names []string }](t, body).Names
}

func TestNotesSearchPropertyFilter(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	note := createNoteHTTP(t, f, map[string]any{
		"name": "Properties.md", "content": "---\nStatus: Draft\nReview: In progress\ntags: [draft, work, {secret: buried}]\ncustom: {secret: buried}\n---\n",
	}, nil)
	createNoteHTTP(t, f, map[string]any{"name": "Body.md", "content": "Status = draft, tags = draft"}, nil)
	if names := notePropertySuggestionsHTTP(t, f, f.aliceCookie, "sTa"); !slices.Equal(names, []string{"Status"}) {
		t.Fatalf("Alice's suggestions = %v", names)
	}
	if names := notePropertySuggestionsHTTP(t, f, f.bobCookie, "sTa"); len(names) != 0 {
		t.Fatalf("Alice's property leaked into Bob's suggestions: %v", names)
	}
	if got := searchNotesHTTP(t, f.ti, f.bobCookie, nil, url.Values{"q": {"status = draft"}}); got.TotalCount != 0 {
		t.Fatalf("Alice's property leaked into Bob's search: %+v", got)
	}
	for _, query := range []string{"status = draft", "tags = draft", `review = "in progress"`, "work", "buried", "custom = buried", "status = dra"} {
		got := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{"q": {query}})
		if query == "status = draft" || query == "tags = draft" || query == `review = "in progress"` || query == "work" {
			if got.TotalCount != 1 || got.Items[0].ID != note.ID {
				t.Fatalf("%q = %+v", query, got)
			}
		} else if got.TotalCount != 0 {
			t.Fatalf("%q = %+v", query, got)
		}
	}
}

func TestNotesSearchFiltersRankingAndCursor(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := defaultNoteFolder(t, f.ti, f.aliceCookie)
	folder := driveCreateFolder(t, f, root.ID, "Field Work", nil)
	older := createNoteHTTP(t, f, map[string]any{
		"parent_id": folder.ID, "name": "Zebra.md", "content": "---\ntitle: compass\ntags: [survey/east]\n---\nTest.",
	}, nil)
	newer := createNoteHTTP(t, f, map[string]any{
		"parent_id": folder.ID, "name": "Alpha.md", "content": "---\ntags: [survey/west]\n---\nA compass.",
	}, nil)
	outside := createNoteHTTP(t, f, map[string]any{"name": "Outside.md", "content": "A compass #survey/outside."}, nil)
	workspace := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	oldAt, newAt := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC)
	for path, when := range map[string]time.Time{older.Path: oldAt, newer.Path: newAt, outside.Path: oldAt} {
		if err := os.Chtimes(filepath.Join(workspace, path), when, when); err != nil {
			t.Fatal(err)
		}
	}
	scanDriveDownloads(t, f.ti)

	for _, tt := range []struct {
		query url.Values
		want  string
	}{
		{url.Values{"q": {"compass tag:survey -tag:survey/west folder:\"Field Work\""}}, older.ID},
		{url.Values{"tag": {"#Survey/East"}, "folder_id": {folder.ID}}, older.ID},
		{url.Values{"q": {"compass -folder:\"Field Work\""}}, outside.ID},
	} {
		got := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, tt.query)
		if got.TotalCount != 1 || len(got.Items) != 1 || got.Items[0].ID != tt.want {
			t.Fatalf("%v returned %+v, want %s", tt.query, got, tt.want)
		}
	}

	for _, tt := range []struct {
		sort          string
		first, second string
	}{
		{"relevance", older.ID, newer.ID},
		{"oldest", older.ID, newer.ID},
		{"newest", newer.ID, older.ID},
		{"name", newer.ID, older.ID},
	} {
		query := url.Values{"q": {"compass"}, "tag": {"survey"}, "folder_id": {folder.ID}, "sort": {tt.sort}, "limit": {"1"}}
		page := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, query)
		if page.TotalCount != 2 || len(page.Items) != 1 || page.Items[0].ID != tt.first || page.NextCursor == nil {
			t.Fatalf("%s first page = %+v", tt.sort, page)
		}
		query.Set("cursor", *page.NextCursor)
		page = searchNotesHTTP(t, f.ti, f.aliceCookie, nil, query)
		if page.TotalCount != 2 || len(page.Items) != 1 || page.Items[0].ID != tt.second || page.NextCursor != nil {
			t.Fatalf("%s second page = %+v", tt.sort, page)
		}
		query.Set("tag", "survey/west")
		resp, body := doJSONReq(t, f.ti, http.MethodGet, notesSearchPath+"?"+query.Encode(), nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")
	}
}

func TestNotesSearchTracksLocalEditsMovesAndTrash(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := defaultNoteFolder(t, f.ti, f.aliceCookie)
	doc := createNoteHTTP(t, f, map[string]any{"name": "First.md", "content": "hazelwood"}, nil)
	match := func(query, want string) {
		t.Helper()
		got := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{"q": {query}})
		if want == "" {
			if got.TotalCount != 0 || len(got.Items) != 0 {
				t.Fatalf("%q returned stale or ineligible results: %+v", query, got)
			}
		} else if got.TotalCount != 1 || len(got.Items) != 1 || got.Items[0].ID != want {
			t.Fatalf("%q returned %+v, want %s", query, got, want)
		}
	}
	match("hazelwood", doc.ID)
	if got := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"hazelwood"}}); got.TotalCount != 0 {
		t.Fatalf("a registered Note's body also matched in Drive: %+v", got)
	}
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = doc.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+doc.ID, map[string]string{"content": "redwood"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	match("hazelwood", "")
	match("redwood", doc.ID)

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, notesBasePath+"/"+doc.ID, map[string]string{"name": "Renamed.md"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	match("first", "")
	match("renamed redwood", doc.ID)

	storage := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	driveFixtureFile(t, filepath.Join(storage, "Notes", "Renamed.md"), []byte("ironwood"))
	driveFixtureFile(t, filepath.Join(storage, "Notes", "Partner.md"), []byte("birchwood"))
	driveFixtureFile(t, filepath.Join(storage, "Notes", ".hidden.md"), []byte("hiddenwood"))
	driveFixtureFile(t, filepath.Join(storage, "Notes", ".obsidian", "Tool.md"), []byte("toolwood"))
	driveFixtureFile(t, filepath.Join(storage, "Files", "Loose.md"), []byte("loosewood"))
	scanDriveDownloads(t, f.ti)
	match("redwood", "")
	match("ironwood", doc.ID)
	for _, term := range []string{"hiddenwood", "toolwood", "loosewood"} {
		match(term, "")
	}
	partner := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"birchwood"}})
	if partner.TotalCount != 1 {
		t.Fatalf("external Note was not indexed: %+v", partner)
	}
	partnerID := partner.Items[0].ID
	if err := os.Rename(filepath.Join(storage, "Notes", "Partner.md"), filepath.Join(storage, "Notes", "Moved.md")); err != nil {
		t.Fatal(err)
	}
	scanDriveDownloads(t, f.ti)
	match("partner", "")
	match("moved birchwood", partnerID)

	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/trash", map[string]any{"item_ids": []string{doc.ID}}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	match("ironwood", "")
	driveTransfer(t, f, "", "move", []string{partnerID})
	match("birchwood", "")
	driveTransfer(t, f, root.ID, "move", []string{partnerID})
	match("birchwood", partnerID)
	if err := os.Remove(filepath.Join(storage, "Notes", "Moved.md")); err != nil {
		t.Fatal(err)
	}
	scanDriveDownloads(t, f.ti)
	match("birchwood", "")
}

func TestNotesSearchDualWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	seed := func(cookie *http.Cookie, name, content string) drive.NoteDocument {
		return createNoteHTTP(t, isolationFixture{ti: f.ti, aliceCookie: cookie}, map[string]any{"name": name, "content": content}, nil)
	}
	alice := seed(f.aliceCookie, "Alice.md", "An albatrosssecret #isolation.")
	seed(f.aliceCookie, "Another.md", "Another albatrosssecret #isolation.")
	bob := seed(f.bobCookie, "Bob.md", "A bobolinksecret #isolation.")
	admin := seed(f.adminCookie, "Admin.md", "An avocetsecret #isolation.")
	status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.bobCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("OAuth token status = %d", status)
	}
	for _, tt := range []struct {
		cookie   *http.Cookie
		headers  map[string]string
		expected string
	}{
		{f.bobCookie, nil, bob.ID},
		{nil, bearer(tokens.Access), bob.ID},
		{f.adminCookie, nil, admin.ID},
	} {
		for _, term := range []string{"albatrosssecret", `ws_token:* OR "albatrosssecret"`} {
			got := searchNotesHTTP(t, f.ti, tt.cookie, tt.headers, url.Values{"q": {term}})
			if got.TotalCount != 0 || len(got.Items) != 0 {
				t.Fatalf("cross-Workspace term %q returned hits, counts, or snippets: %+v", term, got)
			}
		}
		got := searchNotesHTTP(t, f.ti, tt.cookie, tt.headers, url.Values{"tag": {"isolation"}})
		if got.TotalCount != 1 || len(got.Items) != 1 || got.Items[0].ID != tt.expected {
			t.Fatalf("scoped filter-only search = %+v, want %s", got, tt.expected)
		}
	}

	alicePage := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"albatrosssecret"}, "limit": {"1"}})
	if alicePage.NextCursor == nil {
		t.Fatalf("expected an Alice cursor: %+v", alicePage)
	}
	query := url.Values{"q": {"albatrosssecret"}, "cursor": {*alicePage.NextCursor}}
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, notesSearchPath+"?"+query.Encode(), nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "")

	// Keeping Alice's canonical entry while changing its FTS token gives
	// each Workspace exactly one of the two checks; neither may see it.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
		UPDATE notes_fts SET ws_token = (SELECT ws_token FROM notes_fts WHERE item_id = ?) WHERE item_id = ?
	`, bob.ID, alice.ID); err != nil {
		t.Fatal(err)
	}
	gotBob := searchNotesHTTP(t, f.ti, nil, bearer(tokens.Access), url.Values{"q": {"albatrosssecret"}})
	if gotBob.TotalCount != 0 || len(gotBob.Items) != 0 {
		t.Fatalf("canonical Workspace check leaked a mismatched FTS row: %+v", gotBob)
	}
	gotAlice := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"albatrosssecret"}})
	if gotAlice.TotalCount != 1 || len(gotAlice.Items) != 1 || gotAlice.Items[0].ID == alice.ID {
		t.Fatalf("FTS token check admitted a mismatched row: %+v", gotAlice)
	}
}

func TestNotesSearchUpgradeBackfillsCurrentMetadata(t *testing.T) {
	t.Parallel()
	for _, next := range []string{"notes_search", "note_properties", "notes_search_excerpts"} {
		t.Run(next, func(t *testing.T) { testNotesSearchUpgrade(t, next) })
	}
}

func testNotesSearchUpgrade(t *testing.T, next string) {
	t.Helper()
	migrations := testutil.MigrationsBefore(t, next)
	dataDir := t.TempDir()
	older := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithMigrationsFS(migrations))
	user, cookie := setupAdminHTTP(t, older, "existing@example.test", "existing", isolationPassword)
	rootFolder := driveItemNamed(t, listDrive(t, older, cookie, "").Items, "Notes")
	if _, err := older.DB.Writer().ExecContext(t.Context(),
		"INSERT INTO note_folders (workspace_id, item_id) VALUES (?, ?)", user.WorkspaceID, rootFolder.ID); err != nil {
		t.Fatal(err)
	}
	const source = "---\ntitle: Indexed title\nUpgradeCode: quartz\ntags: [migration]\n---\nA heliotropeseed."
	doc := createNoteHTTP(t, isolationFixture{ti: older, aliceCookie: cookie}, map[string]any{"name": "Existing.md", "content": source}, nil)
	resp, body := doJSONReq(t, older, http.MethodGet, notesBasePath+"/"+doc.ID+"/metadata", nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if next == "notes_search_excerpts" {
		// Leave the index row an older parser wrote; only a fresh parse finds the body again.
		eventuallyDrive(t, "indexed Note body", func() bool {
			result, err := older.DB.Writer().ExecContext(t.Context(), "UPDATE notes_fts SET body_text = 'stale' WHERE item_id = ?", doc.ID)
			if err != nil {
				t.Fatal(err)
			}
			n, err := result.RowsAffected()
			if err != nil {
				t.Fatal(err)
			}
			return n == 1
		})
	}
	if err := older.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	eventuallyDrive(t, "existing Note search backfill", func() bool {
		resp, raw := doJSONReq(t, upgraded, http.MethodGet, notesSearchPath+"?q=heliotropeseed+quartz&tag=migration", nil, cookie, nil)
		if resp.StatusCode == http.StatusServiceUnavailable {
			return false
		}
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		hits := decodeIsolation[noteSearchResponse](t, raw)
		return hits.TotalCount == 1 && hits.Items[0].ID == doc.ID
	})
	if got := getNoteHTTP(t, upgraded, cookie, doc.ID).Content; got != source {
		t.Fatalf("backfill changed Markdown bytes: %q", got)
	}
}
