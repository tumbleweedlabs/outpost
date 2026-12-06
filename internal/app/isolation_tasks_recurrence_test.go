package app_test

import (
	"net/http"
	"testing"
)

// Cross-Workspace isolation cases for recurrence action routes (stop-repeating).
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, tasksAPIPath + "/{id}/stop-repeating"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				created := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
					"title":    "Alice weekly chores",
					"due_date": "2026-12-06",
					"recurrence": map[string]any{
						"frequency": "weekly",
						"interval":  1,
					},
				})
				return isolationTarget{
					id: created.ID,
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						got := getTaskHTTP(t, f, f.aliceCookie, created.ID)
						if !got.HasRecurrence || got.Recurrence == nil || got.Recurrence.Frequency != "weekly" {
							t.Fatalf("denied stop-repeating modified Alice's task recurrence: got %+v", got)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
	})
}
