package db

import (
	"context"
	"database/sql"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"

	"github.com/tumbleweedlabs/outpost/internal/clock"
)

// OpenReadOnly opens an existing outpost.db for inspection, as `outpost doctor`
// does against a running Instance. Every connection is read-only, the journal
// mode is left as the file has it, and a missing file is an error wrapping
// os.ErrNotExist instead of a new empty database. The returned Store answers
// reads; any write through it fails. Migrate must not be called on it.
func OpenReadOnly(ctx context.Context, dbPath string) (*Store, error) {
	info, err := os.Stat(dbPath)
	if err != nil {
		return nil, fmt.Errorf("db: stat %s: %w", dbPath, err)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("db: %s is not a regular file", dbPath)
	}

	// mode=ro opens the file without write access, so SQLite never creates
	// it, never checkpoints a WAL a stopped Instance left behind and never
	// removes that WAL on close. query_only is a second guard on SQL writes.
	q := url.Values{}
	q.Add("mode", "ro")
	q.Add("_pragma", fmt.Sprintf("busy_timeout(%d)", defaultBusyTimeoutMS))
	q.Add("_pragma", "query_only(ON)")
	dsn := (&url.URL{Scheme: "file", Path: filepath.ToSlash(dbPath), RawQuery: q.Encode()}).String()

	conn, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("db: open %s read-only: %w", dbPath, err)
	}
	conn.SetMaxOpenConns(2)
	conn.SetMaxIdleConns(2)

	// Reading the schema catches a file that is not an SQLite database at all.
	var n int
	if err := conn.QueryRowContext(ctx, "SELECT count(*) FROM sqlite_master").Scan(&n); err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("db: read %s: %w", dbPath, err)
	}

	return &Store{
		writer:       conn,
		reader:       conn,
		dbPath:       dbPath,
		backupDir:    filepath.Join(filepath.Dir(dbPath), "backups", "pre-migration"),
		migrationsFS: MigrationsFS(),
		logger:       slog.Default(),
		clock:        clock.RealClock{},
	}, nil
}
