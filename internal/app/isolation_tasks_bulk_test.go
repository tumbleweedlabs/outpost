package app_test

import (
	"net/http"
	"testing"
)

// Cross-Workspace isolation case for POST /api/v1/tasks/bulk.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, tasksAPIPath + "/bulk"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				created := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice bulk target"})
				return isolationTarget{
					id: created.ID,
					payload: map[string]any{
						"action":   "priority",
						"task_ids": []string{created.ID},
						"priority": "high",
					},
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						got := getTaskHTTP(t, f, f.aliceCookie, created.ID)
						if got.Priority != "none" {
							t.Fatalf("denied bulk request modified Alice's task priority: got %q", got.Priority)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
	})
}

// TestTasksBulkCrossWorkspaceIsolation verifies mixed-workspace task_ids and
// foreign destination column_id return 404 without modifying the caller's tasks.
func TestTasksBulkCrossWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	aliceCols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	bobCols := listTaskColumnsHTTP(t, f, f.bobCookie)
	aliceTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice private"})
	bobTask := createTaskHTTP(t, f, f.bobCookie, map[string]any{"title": "Bob own", "column_id": bobCols[0].ID})

	// Mixing Bob's own task with Alice's task fails with 404 and leaves both unchanged.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":   "priority",
		"task_ids": []string{bobTask.ID, aliceTask.ID},
		"priority": "high",
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	if got := getTaskHTTP(t, f, f.bobCookie, bobTask.ID); got.Priority != "none" {
		t.Fatalf("mixed-workspace bulk modified Bob's task: %+v", got)
	}
	if got := getTaskHTTP(t, f, f.aliceCookie, aliceTask.ID); got.Priority != "none" {
		t.Fatalf("mixed-workspace bulk modified Alice's task: %+v", got)
	}

	// Moving Bob's own task into Alice's column fails with 404 and leaves Bob's task unchanged.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":    "move",
		"task_ids":  []string{bobTask.ID},
		"column_id": aliceCols[1].ID,
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	if got := getTaskHTTP(t, f, f.bobCookie, bobTask.ID); got.ColumnID != bobCols[0].ID {
		t.Fatalf("foreign-column bulk moved Bob's task to %q", got.ColumnID)
	}
}
