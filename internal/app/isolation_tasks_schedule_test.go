package app_test

import (
	"net/http"
	"testing"
)

// Cross-Workspace isolation cases for schedule action routes (snooze, show-now).
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, tasksAPIPath + "/{id}/snooze"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				created := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
					"title":    "Alice snoozable task",
					"due_date": "2026-12-06",
				})
				return isolationTarget{
					id:      created.ID,
					payload: map[string]any{"due_date": "2026-12-10"},
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						got := getTaskHTTP(t, f, f.aliceCookie, created.ID)
						if got.DueDate == nil || *got.DueDate != "2026-12-06" {
							t.Fatalf("denied snooze modified Alice's task due_date: got %v", got.DueDate)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, tasksAPIPath + "/{id}/show-now"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				created := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
					"title":      "Alice upcoming task",
					"start_date": "2026-12-20",
				})
				return isolationTarget{
					id: created.ID,
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						got := getTaskHTTP(t, f, f.aliceCookie, created.ID)
						if got.StartDate == nil || *got.StartDate != "2026-12-20" {
							t.Fatalf("denied show-now modified Alice's task start_date: got %v", got.StartDate)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
	})
}
