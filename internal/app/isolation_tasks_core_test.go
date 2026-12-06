package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

const tasksAPIPath = "/api/v1/tasks"

// Cross-Workspace isolation cases for core Tasks routes.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, tasksAPIPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				parent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice parent"})
				return isolationTarget{id: parent.ID}
			},
			queryID: "parent_id",
			allowed: http.StatusOK,
		},
		{http.MethodPost, tasksAPIPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
				return isolationTarget{
					id:      cols[0].ID,
					payload: map[string]any{"title": "Alice column task", "column_id": cols[0].ID},
				}
			},
			allowed: http.StatusCreated,
		},
		{http.MethodGet, tasksAPIPath + "/{id}"}: {
			target:  taskIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodPatch, tasksAPIPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				created := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice original"})
				return isolationTarget{
					id:      created.ID,
					payload: map[string]any{"title": "Alice renamed"},
					headers: map[string]string{"If-Match": created.ETag},
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						got := getTaskHTTP(t, f, f.aliceCookie, created.ID)
						if got.Title != "Alice original" {
							t.Fatalf("denied PATCH modified Alice's task: got %q", got.Title)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, tasksAPIPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				created := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice deletable"})
				return isolationTarget{
					id: created.ID,
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						got := getTaskHTTP(t, f, f.aliceCookie, created.ID)
						if got.DeletedAt != nil {
							t.Fatalf("denied DELETE trashed Alice's task")
						}
					},
				}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodPost, tasksAPIPath + "/{id}/complete"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				created := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice open task"})
				return isolationTarget{
					id: created.ID,
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						got := getTaskHTTP(t, f, f.aliceCookie, created.ID)
						if got.CompletedAt != nil {
							t.Fatalf("denied complete modified Alice's task")
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, tasksAPIPath + "/{id}/uncomplete"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				created := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice done task"})
				resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+created.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, resp, body, http.StatusOK, "")
				return isolationTarget{
					id: created.ID,
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						got := getTaskHTTP(t, f, f.aliceCookie, created.ID)
						if got.CompletedAt == nil {
							t.Fatalf("denied uncomplete modified Alice's task")
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, tasksAPIPath + "/{id}/move"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
				created := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice movable", "column_id": cols[0].ID})
				return isolationTarget{
					id:      created.ID,
					payload: map[string]any{"column_id": cols[1].ID},
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						got := getTaskHTTP(t, f, f.aliceCookie, created.ID)
						if got.ColumnID != cols[0].ID {
							t.Fatalf("denied move modified Alice's task column")
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
	})
}

func taskIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	created := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice private task"})
	return isolationTarget{id: created.ID}
}

func listTaskColumnsHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie) []tasks.ColumnResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/columns", nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[struct {
		Items []tasks.ColumnResource `json:"items"`
	}](t, body).Items
}

func createTaskHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, payload map[string]any) tasks.TaskResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath, payload, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	return decodeIsolation[tasks.TaskResource](t, body)
}

func getTaskHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, idOrRef string) tasks.TaskResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/"+idOrRef, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[tasks.TaskResource](t, body)
}

// TestTasksCoreCrossWorkspaceIsolation checks additional ID query/body/ref seams
// beyond the one-case-per-operation OpenAPI matrix (column_id query, foreign
// target column on move, foreign parent_id on create, and T- ref scoping).
func TestTasksCoreCrossWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	aliceCols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	aliceTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice secret"})
	bobTask := createTaskHTTP(t, f, f.bobCookie, map[string]any{"title": "Bob own task"})

	// Querying GET /api/v1/tasks?column_id=<aliceCol> as Bob or Admin returns 404.
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?column_id="+aliceCols[0].ID, nil, cookie, nil)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}

	// Creating a subtask under Alice's task as Bob returns 404.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath, map[string]any{
		"title":     "Sneaky subtask",
		"parent_id": aliceTask.ID,
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// Moving Bob's own task into Alice's column returns 404.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+bobTask.ID+"/move", map[string]any{
		"column_id": aliceCols[1].ID,
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// Moving Bob's task relative to Alice's task returns 404.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+bobTask.ID+"/move", map[string]any{
		"before_id": aliceTask.ID,
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// T-01 resolves strictly within each Workspace.
	gotAlice := getTaskHTTP(t, f, f.aliceCookie, "T-01")
	gotBob := getTaskHTTP(t, f, f.bobCookie, "T-01")
	if gotAlice.ID != aliceTask.ID || gotBob.ID != bobTask.ID || gotAlice.ID == gotBob.ID {
		t.Fatalf("T-01 crossed Workspace boundary: alice=%+v bob=%+v", gotAlice, gotBob)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/T-01", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
}
