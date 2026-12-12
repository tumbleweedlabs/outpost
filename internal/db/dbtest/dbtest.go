// Package dbtest provides fast, pre-migrated SQLite databases for tests.
//
// Running all schema migrations from version 0 takes seconds under -race.
// dbtest migrates one empty database and caches it (in-process and in
// os.TempDir() keyed by the SHA-256 of embedded migrations) so tests that need
// a migrated Store rather than testing migrations pay milliseconds.
package dbtest

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
)

func migrationsDigest() (string, error) {
	fsys := db.MigrationsFS()
	entries, err := fs.ReadDir(fsys, ".")
	if err != nil {
		return "", err
	}
	h := sha256.New()
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		data, err := fs.ReadFile(fsys, entry.Name())
		if err != nil {
			return "", err
		}
		_, _ = fmt.Fprintf(h, "%s:%d\n", entry.Name(), len(data))
		_, _ = h.Write(data)
	}
	return hex.EncodeToString(h.Sum(nil))[:24], nil
}

var migratedDB = sync.OnceValues(func() ([]byte, error) {
	var cachePath string
	if digest, err := migrationsDigest(); err == nil {
		cachePath = filepath.Join(os.TempDir(), "outpost-test-migrated-"+digest+".db")
		if data, err := os.ReadFile(cachePath); err == nil && len(data) > 0 {
			return data, nil
		}
	}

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
	// Fold the write-ahead log into the main file so that file is the whole database.
	if _, err := store.Writer().ExecContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE)"); err != nil {
		_ = store.Close()
		return nil, fmt.Errorf("checkpoint: %w", err)
	}
	if err := store.Close(); err != nil {
		return nil, err
	}
	data, err := os.ReadFile(filepath.Join(dir, "outpost.db"))
	if err != nil {
		return nil, err
	}

	// Best-effort atomic publish to os.TempDir() so sibling test packages reuse it.
	if cachePath != "" {
		if tmp, err := os.CreateTemp(os.TempDir(), "outpost-test-migrated-*.tmp"); err == nil {
			tmpName := tmp.Name()
			if _, werr := tmp.Write(data); werr == nil {
				if cerr := tmp.Close(); cerr == nil {
					if rerr := os.Rename(tmpName, cachePath); rerr != nil {
						_ = os.Remove(tmpName)
					}
				} else {
					_ = os.Remove(tmpName)
				}
			} else {
				_ = tmp.Close()
				_ = os.Remove(tmpName)
			}
		}
	}
	return data, nil
})

// SeedMigratedDB writes a copy of the fully migrated empty database to
// <dataDir>/outpost.db, creating dataDir if needed.
func SeedMigratedDB(t testing.TB, dataDir string) {
	t.Helper()
	SeedMigratedDBAt(t, filepath.Join(dataDir, "outpost.db"))
}

// SeedMigratedDBAt writes a copy of the fully migrated empty database to dbPath.
func SeedMigratedDBAt(t testing.TB, dbPath string) {
	t.Helper()
	data, err := migratedDB()
	if err != nil {
		t.Fatalf("dbtest: build migrated database: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o750); err != nil {
		t.Fatalf("dbtest: create database dir: %v", err)
	}
	if err := os.WriteFile(dbPath, data, 0o600); err != nil {
		t.Fatalf("dbtest: seed migrated database: %v", err)
	}
}

// Open seeds a pre-migrated database (unless MigrationsFS is explicitly set)
// and opens a db.Store that closes automatically on test cleanup.
func Open(t testing.TB, opts db.OpenOptions) *db.Store {
	t.Helper()
	if opts.DataDir == "" && opts.DBPath == "" {
		opts.DataDir = t.TempDir()
	}
	if opts.Logger == nil {
		opts.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	dbPath := opts.DBPath
	if dbPath == "" {
		dbPath = filepath.Join(opts.DataDir, "outpost.db")
	}
	if opts.MigrationsFS == nil {
		if _, err := os.Stat(dbPath); os.IsNotExist(err) {
			SeedMigratedDBAt(t, dbPath)
		}
	}
	store, err := db.Open(context.Background(), opts)
	if err != nil {
		t.Fatalf("dbtest.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if opts.MigrationsFS != nil {
		if err := store.Migrate(context.Background()); err != nil {
			t.Fatalf("dbtest.Open migrate: %v", err)
		}
	}
	return store
}
