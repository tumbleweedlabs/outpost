package testutil

import (
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
)

// seedMigratedDB puts a copy of the migrated database in dataDir, so the
// Instance starting there finds nothing to migrate.
func seedMigratedDB(t testing.TB, dataDir string) {
	t.Helper()
	dbtest.SeedMigratedDB(t, dataDir)
}
