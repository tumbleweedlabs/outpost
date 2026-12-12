package app_test

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

const unifiedSearchPath = "/api/v1/search"

type unifiedSearchResponse struct {
	Calendar []calendarSearchHit   `json:"calendar"`
	Contacts []contactSearchHit    `json:"contacts"`
	Drive    []drive.SearchHit     `json:"drive"`
	Mail     []mail.MailSearchHit  `json:"mail"`
	Notes    []drive.NoteSearchHit `json:"notes"`
	Tasks    []tasks.TaskSearchHit `json:"tasks"`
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

// TestUnifiedSearchHTTP exercises unified search grouping, partial-service
// availability, pillar prefixes/limits, workspace/share isolation, and Tasks
// ref pinning on one shared TestInstance (using distinct query terms per case).
func TestUnifiedSearchHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	t.Run("tasks_pinning_kinds_and_limits", func(t *testing.T) {
		// Create 21 tasks so we can test default=5, multi-kind max=10, single-kind max=20.
		t1 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Aurora primary task"})
		t2 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Aurora notes about T-01 and T-01"})
		for i := 3; i <= 21; i++ {
			createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": fmt.Sprintf("Aurora item %d", i)})
		}
		for i := range 12 {
			createNoteHTTP(t, f, map[string]any{"name": fmt.Sprintf("AuroraNote%d.md", i), "content": "Aurora T-01 cross ref"}, nil)
		}
		successfulUpload(t, f, "", "Aurora File.txt", []byte("Aurora file body"), nil)

		// 1. Exact T- ref pins T-01 first anywhere in Unified Search (any case / leading zeros).
		for _, q := range []string{"T-01", "t-1", "T-0001"} {
			got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {q}})
			if len(got.Tasks) < 2 || got.Tasks[0].ID != t1.ID || !got.Tasks[0].Pinned || got.Tasks[1].ID != t2.ID {
				t.Fatalf("unscoped %q tasks = %+v, want pinned %s then %s", q, got.Tasks, t1.Ref, t2.Ref)
			}
		}

		// 2. Bare number "1" does NOT pin T-01 in unscoped Unified Search,
		//    but DOES pin T-01 when scoped via tasks:1 or kinds=task.
		unscopedOne := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"1"}})
		for _, hit := range unscopedOne.Tasks {
			if hit.ID == t1.ID || hit.Pinned {
				t.Fatalf("unscoped bare '1' should not match or pin T-01: %+v", unscopedOne.Tasks)
			}
		}
		prefixOne := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"tasks:1"}})
		if len(prefixOne.Tasks) == 0 || prefixOne.Tasks[0].ID != t1.ID || !prefixOne.Tasks[0].Pinned {
			t.Fatalf("tasks:1 should pin T-01, got %+v", prefixOne.Tasks)
		}
		kindTaskOne := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"1"}, "kinds": {"task"}})
		if len(kindTaskOne.Tasks) == 0 || kindTaskOne.Tasks[0].ID != t1.ID || !kindTaskOne.Tasks[0].Pinned {
			t.Fatalf("kinds=task bare '1' should pin T-01, got %+v", kindTaskOne.Tasks)
		}

		// 3. Default limit stays 5 without kinds (and limit=6 is rejected with 422).
		def := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"aurora"}})
		if len(def.Tasks) != 5 || len(def.Notes) != 5 {
			t.Fatalf("default limits = (tasks=%d, notes=%d), want (5, 5)", len(def.Tasks), len(def.Notes))
		}
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?q=aurora&limit=6", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "validation_failed")

		// 4. Multiple kinds filter narrows results and permits limit up to 10 (11 -> 422).
		multi := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"aurora"}, "kinds": {"note,task"}, "limit": {"10"}})
		if len(multi.Tasks) != 10 || len(multi.Notes) != 10 || len(multi.Drive) != 0 || len(multi.Calendar) != 0 || len(multi.Contacts) != 0 {
			t.Fatalf("kinds=note,task limit=10 = (tasks=%d notes=%d drive=%d), want (10, 10, 0)", len(multi.Tasks), len(multi.Notes), len(multi.Drive))
		}
		resp, raw = doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?q=aurora&kinds=note,task&limit=11", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "validation_failed")

		// 5. Single kind filter permits limit up to 20 (21 -> 422).
		single := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"aurora"}, "kinds": {"task"}, "limit": {"20"}})
		if len(single.Tasks) != 20 || len(single.Notes) != 0 || len(single.Drive) != 0 {
			t.Fatalf("kinds=task limit=20 = (tasks=%d notes=%d drive=%d), want (20, 0, 0)", len(single.Tasks), len(single.Notes), len(single.Drive))
		}
		resp, raw = doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?q=aurora&kinds=task&limit=21", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "")

		// 6. Unknown kind or malformed kinds list returns 422.
		for _, badKinds := range []string{"bogus", "task,", "note,tasks"} {
			resp, raw = doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?"+url.Values{"q": {"aurora"}, "kinds": {badKinds}}.Encode(), nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "validation_failed")
		}

		// 7. Disjoint prefix + kinds returns empty arrays cleanly.
		disjoint := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"tasks:aurora"}, "kinds": {"note"}})
		if len(disjoint.Tasks) != 0 || len(disjoint.Notes) != 0 {
			t.Fatalf("disjoint prefix + kinds should return empty arrays, got %+v", disjoint)
		}

		// 8. An unknown timezone on Unified Search degrades gracefully without failing other pillars.
		badTZ := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"aurora"}, "timezone": {"Mars/Olympus"}})
		if len(badTZ.Tasks) != 5 || len(badTZ.Notes) != 5 {
			t.Fatalf("unknown timezone on unified search = (tasks=%d, notes=%d), want (5, 5)", len(badTZ.Tasks), len(badTZ.Notes))
		}

		// 9. Partial T-0 prefix matches T-01..T-09 in Unified Search (unpinned, capped by limit),
		//    and T-1 pins T-01 while matching T-10..T-19 (with kinds=task allowing higher limits).
		t0 := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"T-0"}, "kinds": {"task"}, "limit": {"20"}})
		wantT0 := []string{"T-01", "T-02", "T-03", "T-04", "T-05", "T-06", "T-07", "T-08", "T-09"}
		gotT0 := make([]string, len(t0.Tasks))
		for i, hit := range t0.Tasks {
			gotT0[i] = hit.Ref
			if hit.Pinned {
				t.Fatalf("unified search T-0 should not pin %s", hit.Ref)
			}
		}
		slices.Sort(gotT0)
		if !slices.Equal(gotT0, wantT0) {
			t.Fatalf("unified search T-0 = %v, want %v", gotT0, wantT0)
		}

		t1Res := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"T-1"}, "kinds": {"task"}, "limit": {"20"}})
		if len(t1Res.Tasks) == 0 || t1Res.Tasks[0].ID != t1.ID || !t1Res.Tasks[0].Pinned {
			t.Fatalf("unified search T-1 first hit = %+v, want pinned %s", t1Res.Tasks, t1.Ref)
		}
		gotT1 := make([]string, len(t1Res.Tasks))
		for i, hit := range t1Res.Tasks {
			gotT1[i] = hit.Ref
		}
		for _, wantRef := range []string{"T-01", "T-02", "T-10", "T-11", "T-19"} {
			if !slices.Contains(gotT1, wantRef) {
				t.Fatalf("unified search T-1 missing %s in %v", wantRef, gotT1)
			}
		}
	})

	t.Run("groups_matches_and_deduplicates_notes", func(t *testing.T) {
		file := successfulUpload(t, f, "", "Café Budget.txt", []byte("Annual budget"), nil)
		note := createNoteHTTP(t, f, map[string]any{
			"name": "Café.md", "content": "🌲 Café with `<img src=x>`.",
		}, nil)
		book := groupBook(t, f, "Local Contacts")
		contactID, _ := groupContact(t, f, book, "Café Baker")
		cal := createCalendarHTTP(t, f)
		event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "start": "2027-03-14", "summary": "Café Event"}, "")
		task := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Café Errand"})
		query := url.Values{"q": {"caf"}, "limit": {"1"}}
		if got := searchDrive(t, f.ti, f.aliceCookie, nil, query); got.TotalCount != 2 || len(got.Items) != 1 || got.Items[0].ID != note.ID {
			t.Fatalf("expected the Note to rank first among two Drive matches: %+v", got)
		}
		got := searchWorkspace(t, f, f.aliceCookie, nil, query)
		if len(got.Drive) != 1 || got.Drive[0].ID != file.ID || len(got.Notes) != 1 || got.Notes[0].ID != note.ID ||
			len(got.Contacts) != 1 || got.Contacts[0].ID != contactID || len(got.Calendar) != 1 || got.Calendar[0].ID != event.ID ||
			len(got.Tasks) != 1 || got.Tasks[0].ID != task.ID {
			t.Fatalf("grouped matches = %+v, want Drive %s, Notes %s, Contacts %s, Calendar %s and Tasks %s", got, file.ID, note.ID, contactID, event.ID, task.ID)
		}
		selected := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {" CaLeNdAr:caf"}})
		if len(selected.Calendar) != 1 || selected.Calendar[0].ID != event.ID ||
			len(selected.Drive)+len(selected.Notes)+len(selected.Contacts)+len(selected.Tasks) != 0 {
			t.Fatalf("Calendar selector: %+v", selected)
		}
		selectedTasks := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {" TaSkS:caf"}})
		if len(selectedTasks.Tasks) != 1 || selectedTasks.Tasks[0].ID != task.ID ||
			len(selectedTasks.Drive)+len(selectedTasks.Notes)+len(selectedTasks.Contacts)+len(selectedTasks.Calendar) != 0 {
			t.Fatalf("Tasks selector: %+v", selectedTasks)
		}
		if name := got.Drive[0].NameHighlight; name.Text != "Café Budget.txt" || len(name.Spans) != 1 || name.Spans[0] != (drive.HighlightSpan{Start: 0, End: 4}) {
			t.Fatalf("Drive name highlight = %+v", name)
		}
		if snippet := got.Notes[0].Snippet; snippet == nil || snippet.Text != "🌲 Café with <img src=x>." || len(snippet.Spans) != 1 || snippet.Spans[0] != (drive.HighlightSpan{Start: 2, End: 6}) {
			t.Fatalf("plain-text Note excerpt and code point highlight = %+v", snippet)
		}
	})

	t.Run("only_one_service_available", func(t *testing.T) {
		book := groupBook(t, f, "Local Contacts")
		contactID, _ := groupContact(t, f, book, "Quartz Baker")
		file := successfulUpload(t, f, "", "Quartz Budget.txt", []byte("Annual budget"), nil)
		event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": createCalendarHTTP(t, f).ID, "start": "2027-03-14", "summary": "Quartz review"}, "")
		task := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Quartz checklist"})
		auth := testHeaderAuthenticator(map[string]*authctx.Principal{
			"alice": {UserID: f.alice.ID, WorkspaceID: f.alice.WorkspaceID, AuthKind: authctx.AuthKindSession},
		})

		for _, tc := range []struct {
			name        string
			deps        httpapi.Dependencies
			available   []string
			unavailable []string
		}{
			{"Contacts and Calendar only", httpapi.Dependencies{Contacts: f.ti.Instance.Contacts, Calendar: f.ti.Instance.Calendar}, []string{"contacts", "calendar"}, []string{"drive", "tasks"}},
			{"Drive only", httpapi.Dependencies{Drive: f.ti.Instance.Drive}, []string{"drive"}, []string{"contacts", "calendar", "tasks"}},
			{"Tasks only", httpapi.Dependencies{Tasks: f.ti.Instance.Tasks}, []string{"tasks"}, []string{"drive", "contacts", "calendar"}},
		} {
			t.Run(tc.name, func(t *testing.T) {
				tc.deps.Authenticator = func() authctx.Authenticator { return auth }
				router, err := httpapi.NewRouter(tc.deps)
				if err != nil {
					t.Fatal(err)
				}
				check := func(query string, wantStatus int) unifiedSearchResponse {
					t.Helper()
					req := httptest.NewRequest("GET", unifiedSearchPath+"?"+url.Values{"q": {query}}.Encode(), nil)
					req.Header.Set("X-Test-Token", "alice")
					rec := httptest.NewRecorder()
					router.Handler.ServeHTTP(rec, req)
					if rec.Code != wantStatus {
						t.Fatalf("search for %q: got %d, want %d: %s", query, rec.Code, wantStatus, rec.Body)
					}
					if wantStatus != 200 {
						return unifiedSearchResponse{}
					}
					return decodeIsolation[unifiedSearchResponse](t, rec.Body.Bytes())
				}
				got := check("quartz", 200)
				if tc.available[0] == "contacts" && (len(got.Contacts) != 1 || got.Contacts[0].ID != contactID ||
					len(got.Calendar) != 1 || got.Calendar[0].ID != event.ID || len(got.Drive)+len(got.Notes)+len(got.Tasks) != 0) {
					t.Fatalf("Contacts and Calendar results with no Drive service: %+v", got)
				}
				if tc.available[0] == "drive" && (len(got.Drive) != 1 || got.Drive[0].ID != file.ID || len(got.Contacts)+len(got.Calendar)+len(got.Tasks) != 0) {
					t.Fatalf("Drive results with no database service: %+v", got)
				}
				if tc.available[0] == "tasks" && (len(got.Tasks) != 1 || got.Tasks[0].ID != task.ID || len(got.Drive)+len(got.Notes)+len(got.Contacts)+len(got.Calendar) != 0) {
					t.Fatalf("Tasks results with only Tasks service: %+v", got)
				}
				for _, pillar := range tc.available {
					got := check(pillar+":quartz", 200)
					if found := len(got.Drive) + len(got.Contacts) + len(got.Calendar) + len(got.Tasks); found != 1 {
						t.Fatalf("%s selector returned %d results: %+v", pillar, found, got)
					}
				}
				for _, pillar := range tc.unavailable {
					check(pillar+":quartz", 503)
				}
			})
		}
	})

	t.Run("prefixes_and_limits", func(t *testing.T) {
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

		for _, query := range []string{"", " \t ", "notes:", "drive: ", "contacts:", "calendar:", "tasks:"} {
			if got := search(query); got.Notes == nil || got.Drive == nil || got.Contacts == nil || got.Calendar == nil || got.Tasks == nil || len(got.Notes)+len(got.Drive)+len(got.Contacts)+len(got.Calendar)+len(got.Tasks) != 0 {
				t.Fatalf("blank term %q should return empty arrays: %+v", query, got)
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
	})

	t.Run("workspace_and_share_boundaries", func(t *testing.T) {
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
	})
}
