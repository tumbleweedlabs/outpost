package db

import (
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// TestOpenReadOnlyLeavesStoppedWALAlone opens a database whose WAL was left
// behind by a process that stopped without checkpointing. Reads must see the
// WAL's rows, and closing must neither checkpoint nor remove the WAL.
func TestOpenReadOnlyLeavesStoppedWALAlone(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	srcDir, dstDir := t.TempDir(), t.TempDir()

	src, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(srcDir, "outpost.db"))+
		"?_pragma=journal_mode(WAL)&_pragma=wal_autocheckpoint(0)")
	if err != nil {
		t.Fatal(err)
	}
	src.SetMaxOpenConns(1)
	defer func() { _ = src.Close() }()
	for _, stmt := range []string{
		"CREATE TABLE t (v INTEGER)",
		"INSERT INTO t VALUES (1), (2), (3)",
	} {
		if _, err := src.ExecContext(ctx, stmt); err != nil {
			t.Fatal(err)
		}
	}
	// Copy the files while src still holds them open: the copy is a stopped
	// Instance whose rows live only in the WAL.
	for _, name := range []string{"outpost.db", "outpost.db-wal", "outpost.db-shm"} {
		raw, err := os.ReadFile(filepath.Join(srcDir, name))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dstDir, name), raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	dbPath := filepath.Join(dstDir, "outpost.db")
	walBefore, err := os.ReadFile(dbPath + "-wal")
	if err != nil {
		t.Fatal(err)
	}
	mainBefore, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatal(err)
	}

	store, err := OpenReadOnly(ctx, dbPath)
	if err != nil {
		t.Fatal(err)
	}
	var n int
	if err := store.Reader().QueryRowContext(ctx, "SELECT count(*) FROM t").Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 3 {
		t.Fatalf("rows = %d, want 3 from the WAL", n)
	}
	if _, err := store.Reader().ExecContext(ctx, "INSERT INTO t VALUES (4)"); err == nil {
		t.Fatal("insert through a read-only Store succeeded")
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	walAfter, err := os.ReadFile(dbPath + "-wal")
	if err != nil {
		t.Fatalf("WAL after close: %v", err)
	}
	if string(walAfter) != string(walBefore) {
		t.Fatal("closing the read-only Store changed the WAL")
	}
	mainAfter, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(mainAfter) != string(mainBefore) {
		t.Fatal("closing the read-only Store checkpointed into the database file")
	}
}

func TestOpenReadOnlyMissingFileIsNotCreated(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "outpost.db")
	if _, err := OpenReadOnly(t.Context(), dbPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("OpenReadOnly(missing) err = %v, want os.ErrNotExist", err)
	}
	if _, err := os.Stat(dbPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("OpenReadOnly created %s: stat err = %v", dbPath, err)
	}
}
