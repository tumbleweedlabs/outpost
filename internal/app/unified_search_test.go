package app_test

import (
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/drive"
)

const unifiedSearchPath = "/api/v1/search"

type unifiedSearchResponse struct {
	Drive []drive.SearchHit     `json:"drive"`
	Notes []drive.NoteSearchHit `json:"notes"`
}

func searchWorkspace(t *testing.T, f isolationFixture, cookie *http.Cookie, headers map[string]string, query url.Values) unifiedSearchResponse {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?"+query.Encode(), nil, cookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("search cache policy = %q", got)
	}
	return decodeIsolation[unifiedSearchResponse](t, body)
}

func TestUnifiedSearchGroupsMatchesAndDeduplicatesNotes(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	file := successfulUpload(t, f, "", "Café Budget.txt", []byte("Annual budget"), nil)
	note := createNoteHTTP(t, f, map[string]any{
		"name": "Café.md", "content": "🌲 Café with `<img src=x>`.",
	}, nil)
	query := url.Values{"q": {"caf"}, "limit": {"1"}}
	if got := searchDrive(t, f.ti, f.aliceCookie, nil, query); got.TotalCount != 2 || len(got.Items) != 1 || got.Items[0].ID != note.ID {
		t.Fatalf("expected the Note to rank first among two Drive matches: %+v", got)
	}
	got := searchWorkspace(t, f, f.aliceCookie, nil, query)
	if len(got.Drive) != 1 || got.Drive[0].ID != file.ID || len(got.Notes) != 1 || got.Notes[0].ID != note.ID {
		t.Fatalf("grouped matches = %+v, want Drive %s and Notes %s", got, file.ID, note.ID)
	}
	if name := got.Drive[0].NameHighlight; name.Text != "Café Budget.txt" || len(name.Spans) != 1 || name.Spans[0] != (drive.HighlightSpan{Start: 0, End: 4}) {
		t.Fatalf("Drive name highlight = %+v", name)
	}
	if snippet := got.Notes[0].Snippet; snippet == nil || snippet.Text != "🌲 Café with <img src=x>." || len(snippet.Spans) != 1 || snippet.Spans[0] != (drive.HighlightSpan{Start: 2, End: 6}) {
		t.Fatalf("plain-text Note excerpt and code point highlight = %+v", snippet)
	}
}

func TestUnifiedSearchPrefixesAndLimits(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	file := successfulUpload(t, f, "", "Café Atlas.txt", []byte("🌲 <em>cedar</em> grove"), nil)
	note := createNoteHTTP(t, f, map[string]any{"name": "Café Atlas.md", "content": "A cedar grove #field."}, nil)
	waitForDriveBodyHit(t, f, "cedar", file.ID)

	search := func(query string) unifiedSearchResponse {
		t.Helper()
		return searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {query}})
	}
	got := search(`  DrIvE:"cafe atlas" ext:md`)
	if len(got.Drive) != 1 || got.Drive[0].ID != note.ID || got.Notes == nil || len(got.Notes) != 0 {
		t.Fatalf("Drive prefix did not select the Note's Drive metadata exclusively: %+v", got)
	}
	got = search(`notes: "cedar grove" tag:field -draft`)
	if len(got.Notes) != 1 || got.Notes[0].ID != note.ID || got.Drive == nil || len(got.Drive) != 0 {
		t.Fatalf("Notes prefix did not preserve the Notes query grammar: %+v", got)
	}
	got = search("drive: ced")
	if len(got.Drive) != 1 || got.Drive[0].ID != file.ID {
		t.Fatalf("Drive text search returned %+v", got)
	}
	if snippet := got.Drive[0].BodySnippet; snippet == nil || snippet.Text != "🌲 <em>cedar</em> grove" || len(snippet.Spans) != 1 || snippet.Spans[0] != (drive.HighlightSpan{Start: 6, End: 11}) {
		t.Fatalf("plain-text Drive excerpt and code point highlight = %+v", snippet)
	}

	for _, query := range []string{"", " \t ", "notes:", "drive: "} {
		if got := search(query); got.Notes == nil || got.Drive == nil || len(got.Notes) != 0 || len(got.Drive) != 0 {
			t.Fatalf("blank term %q should return two empty arrays: %+v", query, got)
		}
	}
	for i := range 6 {
		driveCreateFolder(t, f, "", fmt.Sprintf("Hazel grove observations folder %d", i), nil)
		createNoteHTTP(t, f, map[string]any{"name": fmt.Sprintf("Hazel%d.md", i)}, nil)
	}
	got = search("hazel")
	if len(got.Drive) != 5 || len(got.Notes) != 5 {
		t.Fatalf("default result cap per pillar = (%d, %d), want (5, 5)", len(got.Drive), len(got.Notes))
	}
	isReturnedNote := func(hit drive.SearchHit) bool {
		return slices.ContainsFunc(got.Notes, func(note drive.NoteSearchHit) bool { return note.ID == hit.ID })
	}
	driveOnly := search("drive: hazel")
	overlap := 0
	for _, hit := range driveOnly.Drive {
		if isReturnedNote(hit) {
			overlap++
		}
	}
	if overlap < 2 || slices.ContainsFunc(got.Drive, isReturnedNote) {
		t.Fatalf("expected the unified Drive group to replace at least two overlapping hits, got %d overlaps before deduplication", overlap)
	}
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?q=hazel&limit=6", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "")
}

func TestUnifiedSearchKeepsWorkspaceAndShareBoundaries(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	seed := func(cookie *http.Cookie, owner string) (drive.UploadResult, drive.NoteDocument) {
		t.Helper()
		ownerFixture := isolationFixture{ti: f.ti, aliceCookie: cookie}
		file := successfulUpload(t, ownerFixture, "", "Compass "+owner+".txt", nil, nil)
		note := createNoteHTTP(t, ownerFixture, map[string]any{
			"name": "Journal.md", "content": "Compass coordinates for " + owner,
		}, nil)
		return file, note
	}
	aliceFile, aliceNote := seed(f.aliceCookie, "alicesurvey")
	bobFile, bobNote := seed(f.bobCookie, "bobsurvey")
	adminFile, adminNote := seed(f.adminCookie, "adminsurvey")
	status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.bobCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("OAuth token exchange status %d", status)
	}
	for _, caller := range []struct {
		name    string
		cookie  *http.Cookie
		headers map[string]string
		fileID  string
		noteID  string
	}{
		{"Alice session", f.aliceCookie, nil, aliceFile.ID, aliceNote.ID},
		{"Bob session", f.bobCookie, nil, bobFile.ID, bobNote.ID},
		{"Bob Bearer", nil, bearer(tokens.Access), bobFile.ID, bobNote.ID},
		{"Admin session", f.adminCookie, nil, adminFile.ID, adminNote.ID},
	} {
		t.Run(caller.name, func(t *testing.T) {
			query := url.Values{"q": {"compass"}, "workspace_id": {f.alice.WorkspaceID}}
			got := searchWorkspace(t, f, caller.cookie, caller.headers, query)
			if len(got.Drive) != 1 || got.Drive[0].ID != caller.fileID || len(got.Notes) != 1 || got.Notes[0].ID != caller.noteID {
				t.Fatalf("Workspace scope mismatch: %+v", got)
			}
			if caller.cookie != f.aliceCookie {
				query.Set("q", "alicesurvey")
				if got := searchWorkspace(t, f, caller.cookie, caller.headers, query); len(got.Drive) != 0 || len(got.Notes) != 0 {
					t.Fatalf("foreign term returned private matches: %+v", got)
				}
			}
		})
	}

	link := createShareLinkForTest(t, f, aliceFile.ID, "Compass share")
	shareToken := extractShareToken(t, link.URL)
	public := "/api/v1/public/shares/" + shareToken
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, public, nil, nil, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/search?q=compass", nil, nil, nil)
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?q=compass", nil, nil, bearer(shareToken))
	assertAccountStatus(t, resp, raw, http.StatusUnauthorized, "unauthenticated")
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/admin/search?q=compass", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
}
