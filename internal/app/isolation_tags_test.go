package app_test

import (
	"net/http"
	"net/url"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

func TestSharedTagsAndTaskTagsCrossWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	// Alice has both a Note and a Task with private tags + a shared tag name.
	createNoteHTTP(t, f, map[string]any{
		"name":    "Alice Secret.md",
		"content": "# Alice\n\n#alicesecret/note #common\n",
	}, nil)
	aliceTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Alice private tagged task",
		"tags":  []string{"alicesecret/task", "common"},
	})

	// Bob has his own private tag + same "common" tag name.
	bobTask := createTaskHTTP(t, f, f.bobCookie, map[string]any{
		"title": "Bob private tagged task",
		"tags":  []string{"bobsecret/task", "common"},
	})

	// Admin has her own private tag + same "common" tag name.
	adminTask := createTaskHTTP(t, f, f.adminCookie, map[string]any{
		"title": "Admin private tagged task",
		"tags":  []string{"adminsecret/task", "common"},
	})

	status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.bobCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("OAuth token exchange status %d", status)
	}

	callers := []struct {
		name           string
		cookie         *http.Cookie
		headers        map[string]string
		wantTaskID     string
		wantOwnTag     string
		wantCommonCnt  int64
		forbiddenTags  []string
	}{
		{"Alice session", f.aliceCookie, nil, aliceTask.ID, "alicesecret/task", 2, []string{"bobsecret", "bobsecret/task", "adminsecret", "adminsecret/task"}},
		{"Bob session", f.bobCookie, nil, bobTask.ID, "bobsecret/task", 1, []string{"alicesecret", "alicesecret/note", "alicesecret/task", "adminsecret", "adminsecret/task"}},
		{"Bob Bearer", nil, bearer(tokens.Access), bobTask.ID, "bobsecret/task", 1, []string{"alicesecret", "alicesecret/note", "alicesecret/task", "adminsecret", "adminsecret/task"}},
		{"Admin session", f.adminCookie, nil, adminTask.ID, "adminsecret/task", 1, []string{"alicesecret", "alicesecret/note", "alicesecret/task", "bobsecret", "bobsecret/task"}},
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
		})
	}

	// 4. Bulk tag action with mixed/foreign task IDs returns 404 without mutating either task.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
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
