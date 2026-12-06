package app_test

import (
	"net/http"
	"slices"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

const taskColumnsAPIPath = tasksAPIPath + "/columns"

// Cross-Workspace isolation cases for Column management routes.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPatch, taskColumnsAPIPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				created := createTaskColumnHTTP(t, f, f.aliceCookie, map[string]any{"name": "Alice Review"})
				return isolationTarget{
					id:      created.ID,
					payload: map[string]any{"name": "Alice Renamed"},
					headers: map[string]string{"If-Match": created.ETag},
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
						idx := slices.IndexFunc(cols, func(c tasks.ColumnResource) bool { return c.ID == created.ID })
						if idx < 0 || cols[idx].Name != "Alice Review" {
							t.Fatalf("denied PATCH modified Alice's column: %+v", cols)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, taskColumnsAPIPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				created := createTaskColumnHTTP(t, f, f.aliceCookie, map[string]any{"name": "Alice Deletable"})
				return isolationTarget{
					id: created.ID,
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
						if !slices.ContainsFunc(cols, func(c tasks.ColumnResource) bool { return c.ID == created.ID }) {
							t.Fatalf("denied DELETE removed Alice's column %s", created.ID)
						}
					},
				}
			},
			allowed: http.StatusNoContent,
		},
	})
}

func createTaskColumnHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, payload map[string]any) tasks.ColumnResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, taskColumnsAPIPath, payload, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	return decodeIsolation[tasks.ColumnResource](t, body)
}

// TestTasksColumnsCrossWorkspaceIsolation verifies foreign Column and Subtask
// references in body/query fields are rejected with 404 and leave Alice's state untouched.
func TestTasksColumnsCrossWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	aliceCols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	bobCols := listTaskColumnsHTTP(t, f, f.bobCookie)
	bobCustom := createTaskColumnHTTP(t, f, f.bobCookie, map[string]any{"name": "Bob Custom"})
	bobCard := createTaskHTTP(t, f, f.bobCookie, map[string]any{"title": "Bob Card", "column_id": bobCustom.ID})

	aliceParent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice Parent"})
	aliceSub := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice Sub", "parent_id": aliceParent.ID})
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+aliceParent.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// 1. POST /columns with foreign before_id / after_id -> 404.
	for _, field := range []string{"before_id", "after_id"} {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, taskColumnsAPIPath, map[string]any{
			"name": "Sneaky",
			field:  aliceCols[0].ID,
		}, f.bobCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}

	// 2. PATCH /columns/{bobCol} with foreign before_id -> 404.
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = bobCustom.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, taskColumnsAPIPath+"/"+bobCustom.ID, map[string]any{
		"before_id": aliceCols[0].ID,
	}, f.bobCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// 3. DELETE /columns/{bobCol}?transfer_to_column_id=<aliceCol> -> 404 and Bob's column/card stay intact.
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, taskColumnsAPIPath+"/"+bobCustom.ID+"?transfer_to_column_id="+aliceCols[0].ID, nil, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	if got := getTaskHTTP(t, f, f.bobCookie, bobCard.ID); got.ColumnID != bobCustom.ID {
		t.Fatalf("failed delete moved Bob's card: %+v", got)
	}

	// 4. POST /tasks/{bobCard}/move with foreign parent_id -> 404.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+bobCard.ID+"/move", map[string]any{
		"parent_id": aliceParent.ID,
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// 5. POST /tasks/{bobCard}/uncomplete with foreign restore_subtask_ids -> 404 and Alice's subtask stays done.
	bobDoneParent := createTaskHTTP(t, f, f.bobCookie, map[string]any{"title": "Bob Done", "column_id": bobCols[0].ID})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+bobDoneParent.ID+"/complete", nil, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+bobDoneParent.ID+"/uncomplete", map[string]any{
		"restore_subtask_ids": []string{aliceSub.ID},
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	if got := getTaskHTTP(t, f, f.aliceCookie, aliceSub.ID); got.CompletedAt == nil {
		t.Fatalf("foreign restore_subtask_ids reopened Alice's subtask: %+v", got)
	}
}
