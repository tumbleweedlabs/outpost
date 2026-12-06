package app_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

// Isolation cases for Admin Jobs endpoints that accept a job ID.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, "/api/v1/admin/jobs/{id}/retry"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				job, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
					WorkspaceID: f.alice.WorkspaceID,
					Pool:        jobs.PoolIO,
					Kind:        "test.admin_isolation_retry",
					RunAt:       f.ti.Clock.Now().Add(time.Hour),
				})
				if err != nil {
					t.Fatalf("Enqueue retry isolation job: %v", err)
				}
				if _, err := f.ti.DB.Writer().ExecContext(
					t.Context(),
					`UPDATE jobs SET status = 'failed', attempts = 1, max_attempts = 1, last_error = 'simulated failure' WHERE id = ?`,
					job.ID,
				); err != nil {
					t.Fatalf("mark retry isolation job failed: %v", err)
				}
				return isolationTarget{id: job.ID}
			},
			adminOnly: true,
			allowed:   http.StatusOK,
		},
		{http.MethodPost, "/api/v1/admin/jobs/{id}/cancel"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				job, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
					WorkspaceID: f.alice.WorkspaceID,
					Pool:        jobs.PoolMaintenance,
					Kind:        "test.admin_isolation_cancel",
					RunAt:       f.ti.Clock.Now().Add(time.Hour),
				})
				if err != nil {
					t.Fatalf("Enqueue cancel isolation job: %v", err)
				}
				return isolationTarget{id: job.ID}
			},
			adminOnly: true,
			allowed:   http.StatusOK,
		},
		{http.MethodPost, "/api/v1/admin/jobs/{id}/clear"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				job, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
					WorkspaceID: f.alice.WorkspaceID,
					Pool:        jobs.PoolIO,
					Kind:        "test.admin_isolation_clear",
					RunAt:       f.ti.Clock.Now().Add(time.Hour),
				})
				if err != nil {
					t.Fatalf("Enqueue clear isolation job: %v", err)
				}
				if _, err := f.ti.DB.Writer().ExecContext(
					t.Context(),
					`UPDATE jobs SET status = 'failed', attempts = 1, max_attempts = 1, last_error = 'simulated failure' WHERE id = ?`,
					job.ID,
				); err != nil {
					t.Fatalf("mark clear isolation job failed: %v", err)
				}
				return isolationTarget{id: job.ID}
			},
			adminOnly: true,
			allowed:   http.StatusOK,
		},
	})
}
