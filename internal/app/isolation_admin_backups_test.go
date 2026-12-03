package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/backup"
)

// Isolation cases for Admin Backups endpoints that take a backup ID.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, "/api/v1/admin/backups/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				res, err := backup.Create(t.Context(), backup.CreateOptions{
					DataDir: f.ti.DataDir,
					DBPath:  f.ti.DB.DBPath(),
					Kind:    backup.KindManual,
					Clock:   f.ti.Clock,
				})
				if err != nil {
					t.Fatalf("create backup for isolation case: %v", err)
				}
				return isolationTarget{id: backup.EntryID(res.Entry)}
			},
			adminOnly: true,
			allowed:   http.StatusOK,
		},
	})
}
