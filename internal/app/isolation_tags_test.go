package app_test

import (
	"net/http"
	"net/url"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

func TestSharedTagsAndTaskTagsCrossWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	// Alice has both a Note and a Task with private tags + a shared tag name.
	aliceNote := createNoteHTTP(t, f, map[string]any{
		"name":    "Alice Secret.md",
		"content": "# Alice\n\n#alicesecret/note #common\n",
	}, nil)
	aliceTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Alice private tagged task",
		"tags":  []string{"alicesecret/task", "common"},
	})

	// Bob has his own Note and Task with private tags + same "common" tag name.
	bobNote := createNoteHTTP(t, isolationFixture{ti: f.ti, aliceCookie: f.bobCookie}, map[string]any{
		"name":    "Bob Secret.md",
		"content": "# Bob\n\n#bobsecret/note #common\n",
	}, nil)
	bobTask := createTaskHTTP(t, f, f.bobCookie, map[string]any{
		"title": "Bob private tagged task",
		"tags":  []string{"bobsecret/task", "common"},
	})

	// Admin has her own Note and Task with private tags + same "common" tag name.
	adminNote := createNoteHTTP(t, isolationFixture{ti: f.ti, aliceCookie: f.adminCookie}, map[string]any{
		"name":    "Admin Secret.md",
		"content": "# Admin\n\n#adminsecret/note #common\n",
	}, nil)
	adminTask := createTaskHTTP(t, f, f.adminCookie, map[string]any{
		"title": "Admin private tagged task",
		"tags":  []string{"adminsecret/task", "common"},
	})

	status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.bobCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("OAuth token exchange status %d", status)
	}

	// Capture an Alice sort=count Note tags cursor so we can verify cross-workspace rejection.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"/tags?sort=count&limit=1", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceNoteTagsPage := decodeIsolation[drive.NoteTagList](t, body)
	if aliceNoteTagsPage.NextCursor == nil {
		t.Fatalf("expected Alice sort=count next_cursor, got %+v", aliceNoteTagsPage)
	}

	callers := []struct {
		name           string
		cookie         *http.Cookie
		headers        map[string]string
		wantTaskID     string
		wantNoteID     string
		wantOwnTag     string
		wantOwnNoteTag string
		wantCommonCnt  int64
		forbiddenTags  []string
	}{
		{"Alice session", f.aliceCookie, nil, aliceTask.ID, aliceNote.ID, "alicesecret/task", "alicesecret/note", 2, []string{"bobsecret", "bobsecret/note", "bobsecret/task", "adminsecret", "adminsecret/note", "adminsecret/task"}},
		{"Bob session", f.bobCookie, nil, bobTask.ID, bobNote.ID, "bobsecret/task", "bobsecret/note", 2, []string{"alicesecret", "alicesecret/note", "alicesecret/task", "adminsecret", "adminsecret/note", "adminsecret/task"}},
		{"Bob Bearer", nil, bearer(tokens.Access), bobTask.ID, bobNote.ID, "bobsecret/task", "bobsecret/note", 2, []string{"alicesecret", "alicesecret/note", "alicesecret/task", "adminsecret", "adminsecret/note", "adminsecret/task"}},
		{"Admin session", f.adminCookie, nil, adminTask.ID, adminNote.ID, "adminsecret/task", "adminsecret/note", 2, []string{"alicesecret", "alicesecret/note", "alicesecret/task", "bobsecret", "bobsecret/note", "bobsecret/task"}},
	}

	for _, caller := range callers {
		t.Run(caller.name, func(t *testing.T) {
			// 1. GET /api/v1/tags only exposes caller's own tags and counts, ignoring foreign workspace_id query params.
			shared := listSharedTagsHTTP(t, f, caller.cookie, caller.headers, url.Values{
				"workspace_id": {f.alice.WorkspaceID},
			})
			foundCommon := false
			for _, item := range shared.Items {
				for _, bad := range caller.forbiddenTags {
					if item.Path == bad {
						t.Fatalf("GET /api/v1/tags leaked foreign tag %q to %s", bad, caller.name)
					}
				}
				if item.Path == "common" {
					foundCommon = true
					if item.Count != caller.wantCommonCnt {
						t.Fatalf("common tag count for %s = %d, want %d", caller.name, item.Count, caller.wantCommonCnt)
					}
				}
			}
			if !foundCommon {
				t.Fatalf("expected 'common' tag for %s, got %+v", caller.name, shared.Items)
			}

			// Prefix lookup for Alice's secret tag returns 0 items for Bob/Admin.
			if caller.wantTaskID != aliceTask.ID {
				probe := listSharedTagsHTTP(t, f, caller.cookie, caller.headers, url.Values{"prefix": {"alicesecret"}})
				if len(probe.Items) != 0 {
					t.Fatalf("prefix=alicesecret leaked to %s: %+v", caller.name, probe.Items)
				}
			}

			// 2. GET /api/v1/tasks/tags only exposes caller's own Task tags.
			taskTags := listTaskTagsHTTP(t, f, caller.cookie, caller.headers)
			seenOwn := false
			for _, tt := range taskTags.Items {
				if tt.Path == caller.wantOwnTag {
					seenOwn = true
				}
				for _, bad := range caller.forbiddenTags {
					if tt.Path == bad {
						t.Fatalf("GET /api/v1/tasks/tags leaked foreign tag %q to %s", bad, caller.name)
					}
				}
			}
			if !seenOwn {
				t.Fatalf("GET /api/v1/tasks/tags missing own tag %q for %s: %+v", caller.wantOwnTag, caller.name, taskTags.Items)
			}

			// 3. GET /api/v1/tasks?tag=common and GET /api/v1/search?q=tag:common never leak foreign tasks.
			resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?tag=common", nil, caller.cookie, caller.headers)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			page := decodeIsolation[struct {
				Items []tasks.TaskResource `json:"items"`
			}](t, body)
			if len(page.Items) != 1 || page.Items[0].ID != caller.wantTaskID {
				t.Fatalf("GET /api/v1/tasks?tag=common for %s = %+v, want only %s", caller.name, page.Items, caller.wantTaskID)
			}

			unified := searchWorkspace(t, f, caller.cookie, caller.headers, url.Values{"q": {"tag:common"}})
			if len(unified.Tasks) != 1 || unified.Tasks[0].ID != caller.wantTaskID {
				t.Fatalf("unified tag:common tasks for %s = %+v, want only %s", caller.name, unified.Tasks, caller.wantTaskID)
			}

			// 3b. GET /api/v1/notes/tags?sort=count only exposes caller's own Note tags and counts.
			resp, body = doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"/tags?sort=count", nil, caller.cookie, caller.headers)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			noteTags := decodeIsolation[drive.NoteTagList](t, body)
			seenOwnNoteTag := false
			for _, nt := range noteTags.Items {
				if nt.Path == caller.wantOwnNoteTag {
					seenOwnNoteTag = true
				}
				if nt.Path == "common" && nt.Count != 1 {
					t.Fatalf("GET /api/v1/notes/tags?sort=count common count for %s = %d, want 1", caller.name, nt.Count)
				}
				for _, bad := range caller.forbiddenTags {
					if nt.Path == bad {
						t.Fatalf("GET /api/v1/notes/tags?sort=count leaked foreign tag %q to %s", bad, caller.name)
					}
				}
			}
			if !seenOwnNoteTag {
				t.Fatalf("GET /api/v1/notes/tags?sort=count missing own tag %q for %s: %+v", caller.wantOwnNoteTag, caller.name, noteTags.Items)
			}
			if caller.wantNoteID != aliceNote.ID {
				resp, body = doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"/tags?sort=count&cursor="+url.QueryEscape(*aliceNoteTagsPage.NextCursor), nil, caller.cookie, caller.headers)
				assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")
			}

			// 3c. Repeatable tag params on GET /api/v1/notes/search and GET /api/v1/notes never leak foreign Notes.
			multiTagQuery := url.Values{"tag": {"common", "alicesecret/note", "bobsecret/note", "adminsecret/note"}}.Encode()
			resp, body = doJSONReq(t, f.ti, http.MethodGet, notesSearchPath+"?"+multiTagQuery, nil, caller.cookie, caller.headers)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			noteSearch := decodeIsolation[drive.NoteSearchResults](t, body)
			if noteSearch.TotalCount != 1 || len(noteSearch.Items) != 1 || noteSearch.Items[0].ID != caller.wantNoteID {
				t.Fatalf("GET /api/v1/notes/search?%s for %s = %+v, want only %s", multiTagQuery, caller.name, noteSearch, caller.wantNoteID)
			}

			resp, body = doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"?"+multiTagQuery, nil, caller.cookie, caller.headers)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			noteList := decodeIsolation[drive.NoteList](t, body)
			if len(noteList.Items) != 1 || noteList.Items[0].ID != caller.wantNoteID {
				t.Fatalf("GET /api/v1/notes?%s for %s = %+v, want only %s", multiTagQuery, caller.name, noteList, caller.wantNoteID)
			}
		})
	}

	// 4. Bulk tag action with mixed/foreign task IDs returns 404 without mutating either task.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":   "tag",
		"task_ids": []string{bobTask.ID, aliceTask.ID},
		"add_tags": []string{"injected"},
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	if got := getTaskHTTP(t, f, f.aliceCookie, aliceTask.ID); len(got.Tags) != 2 {
		t.Fatalf("foreign bulk tag mutated Alice's task tags: %v", got.Tags)
	}
	if got := getTaskHTTP(t, f, f.bobCookie, bobTask.ID); len(got.Tags) != 2 {
		t.Fatalf("failed mixed bulk tag mutated Bob's task tags: %v", got.Tags)
	}
}
