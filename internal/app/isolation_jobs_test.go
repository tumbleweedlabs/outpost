package app_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

// Cross-Workspace isolation cases for background jobs.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, "/api/v1/jobs/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				job, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
					WorkspaceID: f.alice.WorkspaceID,
					Kind:        "test.isolation",
					RunAt:       f.ti.Clock.Now().Add(time.Hour),
				})
				if err != nil {
					t.Fatal(err)
				}
				return isolationTarget{id: job.ID}
			},
			allowed: http.StatusOK,
		},
	})
}
