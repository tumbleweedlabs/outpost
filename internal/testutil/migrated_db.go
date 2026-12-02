package testutil

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
)

// migratedDB builds one fully migrated, empty outpost.db per test process.
// Running every migration costs seconds under the race detector, and every
// TestInstance used to pay it.
var migratedDB = sync.OnceValues(func() ([]byte, error) {
	dir, err := os.MkdirTemp("", "outpost-migrated-db-")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(dir) }()

	ctx := context.Background()
	store, err := db.Open(ctx, db.OpenOptions{
		DataDir: dir,
		Logger:  slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		return nil, err
	}
	if err := store.Migrate(ctx); err != nil {
		_ = store.Close()
		return nil, err
	}
	// Fold the write-ahead log into the main file, so that file is the whole
	// database.
	if _, err := store.Writer().ExecContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE)"); err != nil {
		_ = store.Close()
		return nil, fmt.Errorf("checkpoint: %w", err)
	}
	if err := store.Close(); err != nil {
		return nil, err
	}
	return os.ReadFile(filepath.Join(dir, "outpost.db"))
})

// seedMigratedDB puts a copy of the migrated database in dataDir, so the
// Instance starting there finds nothing to migrate.
func seedMigratedDB(t testing.TB, dataDir string) {
	t.Helper()
	data, err := migratedDB()
	if err != nil {
		t.Fatalf("testutil: build migrated database: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "outpost.db"), data, 0o600); err != nil {
		t.Fatalf("testutil: seed migrated database: %v", err)
	}
}
