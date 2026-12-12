package db_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestStoreWALPragmasAndPoolSeparation(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	store, err := db.Open(ctx, db.OpenOptions{
		DataDir: t.TempDir(),
		Clock:   clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)),
	})
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	defer store.Close()

	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("Migrate() error = %v", err)
	}

	var journalMode string
	if err := store.Writer().QueryRowContext(ctx, "PRAGMA journal_mode;").Scan(&journalMode); err != nil {
		t.Fatalf("query journal_mode: %v", err)
	}
	if !strings.EqualFold(journalMode, "wal") {
		t.Fatalf("journal_mode = %q, want wal", journalMode)
	}

	var fk int
	if err := store.Writer().QueryRowContext(ctx, "PRAGMA foreign_keys;").Scan(&fk); err != nil {
		t.Fatalf("query foreign_keys: %v", err)
	}
	if fk != 1 {
		t.Fatalf("foreign_keys = %d, want 1", fk)
	}

	// Reader pool must reject writes (query_only=ON).
	if _, err := store.Reader().ExecContext(ctx, "INSERT INTO instance_settings(key, value, updated_at) VALUES ('a', 'b', '2026-11-26T00:00:00Z')"); err == nil {
		t.Fatal("expected write on reader pool to fail, got nil")
	}

	// Writer pool stats enforce single max open connection.
	if got := store.Writer().Stats().MaxOpenConnections; got != 1 {
		t.Fatalf("writer MaxOpenConnections = %d, want 1", got)
	}
	if got := store.Reader().Stats().MaxOpenConnections; got < 4 {
		t.Fatalf("reader MaxOpenConnections = %d, want >= 4", got)
	}
}

func TestStoreConcurrentReaderWriterStressZeroSQLiteBusy(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	store, err := db.Open(ctx, db.OpenOptions{
		DataDir: t.TempDir(),
		Clock:   clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)),
	})
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	defer store.Close()

	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("Migrate() error = %v", err)
	}

	var busyErrors atomic.Int64
	var otherErrors atomic.Int64

	var wg sync.WaitGroup
	// 8 concurrent writer goroutines contending through the single-writer pool
	for w := 0; w < 8; w++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := 0; i < 40; i++ {
				key := fmt.Sprintf("stress.%d.%d", worker, i)
				if err := store.SetOperationalSetting(ctx, key, fmt.Sprintf("val-%d", i)); err != nil {
					if strings.Contains(strings.ToUpper(err.Error()), "BUSY") {
						busyErrors.Add(1)
					} else {
						otherErrors.Add(1)
					}
				}
			}
		}(w)
	}

	// 12 concurrent reader goroutines reading continuously via the reader pool
	for r := 0; r < 12; r++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 60; i++ {
				if _, err := store.LoadOperationalSettings(ctx); err != nil {
					if strings.Contains(strings.ToUpper(err.Error()), "BUSY") {
						busyErrors.Add(1)
					} else {
						otherErrors.Add(1)
					}
				}
			}
		}()
	}

	wg.Wait()

	if got := busyErrors.Load(); got != 0 {
		t.Fatalf("encountered %d SQLITE_BUSY errors under concurrent stress, want 0", got)
	}
	if got := otherErrors.Load(); got != 0 {
		t.Fatalf("encountered %d unexpected DB errors under concurrent stress, want 0", got)
	}

	settings, err := store.LoadOperationalSettings(ctx)
	if err != nil {
		t.Fatalf("LoadOperationalSettings() error = %v", err)
	}
	if len(settings) != 8*40 {
		t.Fatalf("stored settings count = %d, want %d", len(settings), 8*40)
	}
}

func TestPreMigrationBackupAndFailingMigrationRollback(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	dataDir := t.TempDir()
	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))

	// Step 1: Open with initial migrations, migrate, and write seed operational data.
	store1, err := db.Open(ctx, db.OpenOptions{
		DataDir: dataDir,
		Clock:   fc,
	})
	if err != nil {
		t.Fatalf("Open(1) error = %v", err)
	}
	if err := store1.Migrate(ctx); err != nil {
		t.Fatalf("Migrate(1) error = %v", err)
	}
	if err := store1.SetOperationalSetting(ctx, "instance.name", "Before Upgrade"); err != nil {
		t.Fatalf("SetOperationalSetting error = %v", err)
	}
	var baseVersion int64
	if err := store1.Reader().QueryRowContext(ctx, "SELECT MAX(version_id) FROM goose_db_version WHERE is_applied").Scan(&baseVersion); err != nil {
		t.Fatalf("get applied migration version: %v", err)
	}
	if err := store1.Close(); err != nil {
		t.Fatalf("Close(1) error = %v", err)
	}

	// Step 2: Re-open with an injected failing future migration that creates a table
	// and then executes invalid SQL so the transaction must roll back.
	fc.Advance(time.Hour)
	failingFS := fstest.MapFS{}
	err = fs.WalkDir(db.MigrationsFS(), ".", func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil || d.IsDir() {
			return walkErr
		}
		data, readErr := fs.ReadFile(db.MigrationsFS(), path)
		if readErr != nil {
			return readErr
		}
		failingFS[path] = &fstest.MapFile{Data: data}
		return nil
	})
	if err != nil {
		t.Fatalf("copy embedded migrations: %v", err)
	}
	failingFS["99999_broken_upgrade.sql"] = &fstest.MapFile{
		Data: []byte(`-- +goose Up
CREATE TABLE should_not_exist (id TEXT PRIMARY KEY);
UPDATE instance_settings SET value = 'Corrupted Halfway' WHERE key = 'instance.name';
THIS IS INVALID SQL TO FORCE ROLLBACK;

-- +goose Down
DROP TABLE IF EXISTS should_not_exist;
`),
	}

	store2, err := db.Open(ctx, db.OpenOptions{
		DataDir:      dataDir,
		MigrationsFS: failingFS,
		Clock:        fc,
	})
	if err != nil {
		t.Fatalf("Open(2) error = %v", err)
	}
	defer store2.Close()

	if err := store2.Migrate(ctx); err == nil {
		t.Fatal("expected failing future migration to return an error, got nil")
	}

	// Verify live DB rolled back cleanly: partial table does not exist and value is intact.
	var tableCount int
	if err := store2.Reader().QueryRowContext(ctx, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='should_not_exist'").Scan(&tableCount); err != nil {
		t.Fatalf("check sqlite_master: %v", err)
	}
	if tableCount != 0 {
		t.Fatalf("expected failed migration table to be rolled back, found %d", tableCount)
	}

	settings, err := store2.LoadOperationalSettings(ctx)
	if err != nil {
		t.Fatalf("LoadOperationalSettings after failed migration: %v", err)
	}
	if got := settings["instance.name"]; got != "Before Upgrade" {
		t.Fatalf("instance.name after rollback = %q, want %q", got, "Before Upgrade")
	}

	// Verify pre-migration backup snapshot for the upgrade to 99999 exists, passes integrity_check,
	// and contains the exact pre-migration state.
	entries, err := os.ReadDir(store2.PreMigrationBackupDir())
	if err != nil {
		t.Fatalf("read pre-migration backup dir: %v", err)
	}
	expectedPrefix := fmt.Sprintf("outpost-pre-migration-v%d-", baseVersion)
	var preUpgradeBackup string
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), expectedPrefix) && strings.HasSuffix(e.Name(), ".db") {
			preUpgradeBackup = filepath.Join(store2.PreMigrationBackupDir(), e.Name())
			break
		}
	}
	if preUpgradeBackup == "" {
		t.Fatalf("expected %s* pre-migration backup in %s, found %v", expectedPrefix, store2.PreMigrationBackupDir(), entries)
	}

	bakDB, err := sql.Open("sqlite", preUpgradeBackup)
	if err != nil {
		t.Fatalf("open backup db: %v", err)
	}
	defer bakDB.Close()

	var integrity string
	if err := bakDB.QueryRowContext(ctx, "PRAGMA integrity_check;").Scan(&integrity); err != nil {
		t.Fatalf("backup integrity_check: %v", err)
	}
	if integrity != "ok" {
		t.Fatalf("backup integrity_check = %q, want ok", integrity)
	}

	var bakVal string
	if err := bakDB.QueryRowContext(ctx, "SELECT value FROM instance_settings WHERE key = 'instance.name'").Scan(&bakVal); err != nil {
		t.Fatalf("query backup setting: %v", err)
	}
	if bakVal != "Before Upgrade" {
		t.Fatalf("backup instance.name = %q, want %q", bakVal, "Before Upgrade")
	}
}

func TestStoreShrinkMemoryAndPoolStillUsable(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	store, err := db.Open(ctx, db.OpenOptions{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer store.Close()

	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	store.ShrinkMemory(ctx)

	if err := store.Ping(ctx); err != nil {
		t.Fatalf("Ping after ShrinkMemory: %v", err)
	}
}

func TestSavepointCommitRollbackAndAfterCommit(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	store, err := db.Open(ctx, db.OpenOptions{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer store.Close()
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	// Outside WriteTx and invalid savepoint names fail with ErrSavepointFailed.
	if err := db.Savepoint(ctx, "valid_sp", func(context.Context, *sqlcgen.Queries) error { return nil }); !errors.Is(err, db.ErrSavepointFailed) {
		t.Fatalf("Savepoint outside WriteTx = %v, want ErrSavepointFailed", err)
	}

	var fired []string
	injected := errors.New("optional work failed")

	err = store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		if err := db.Savepoint(txCtx, "bad-name;", func(context.Context, *sqlcgen.Queries) error { return nil }); !errors.Is(err, db.ErrSavepointFailed) {
			t.Fatalf("Savepoint invalid name = %v, want ErrSavepointFailed", err)
		}

		if err := q.UpsertSetting(txCtx, sqlcgen.UpsertSettingParams{
			Key:       "outer.before",
			Value:     "kept",
			UpdatedAt: "2026-12-11T00:00:00.000000Z",
		}); err != nil {
			return err
		}
		db.AfterCommit(txCtx, func() { fired = append(fired, "outer-before") })

		// Failing savepoint: SQL writes and AfterCommit callbacks must be discarded
		// while outer WriteTx remains healthy.
		spErr := db.Savepoint(txCtx, "sp_rollback", func(spCtx context.Context, spQ *sqlcgen.Queries) error {
			if err := spQ.UpsertSetting(spCtx, sqlcgen.UpsertSettingParams{
				Key:       "sp.rolled_back",
				Value:     "should-vanish",
				UpdatedAt: "2026-12-11T00:00:00.000000Z",
			}); err != nil {
				return err
			}
			db.AfterCommit(spCtx, func() { fired = append(fired, "sp-rolled-back") })
			return injected
		})
		if !errors.Is(spErr, injected) || errors.Is(spErr, db.ErrSavepointFailed) {
			t.Fatalf("failing Savepoint = %v, want injected without ErrSavepointFailed", spErr)
		}

		// Succeeding savepoint: SQL writes persist and AfterCommit callbacks promote.
		if err := db.Savepoint(txCtx, "sp_commit", func(spCtx context.Context, spQ *sqlcgen.Queries) error {
			if err := spQ.UpsertSetting(spCtx, sqlcgen.UpsertSettingParams{
				Key:       "sp.committed",
				Value:     "present",
				UpdatedAt: "2026-12-11T00:00:00.000000Z",
			}); err != nil {
				return err
			}
			db.AfterCommit(spCtx, func() { fired = append(fired, "sp-committed") })
			return nil
		}); err != nil {
			return err
		}

		db.AfterCommit(txCtx, func() { fired = append(fired, "outer-after") })
		return nil
	})
	if err != nil {
		t.Fatalf("WriteTx: %v", err)
	}

	settings, err := store.LoadOperationalSettings(ctx)
	if err != nil {
		t.Fatalf("LoadOperationalSettings: %v", err)
	}
	if settings["outer.before"] != "kept" {
		t.Fatalf("outer.before = %q, want kept", settings["outer.before"])
	}
	if _, ok := settings["sp.rolled_back"]; ok {
		t.Fatal("sp.rolled_back persisted despite savepoint rollback")
	}
	if settings["sp.committed"] != "present" {
		t.Fatalf("sp.committed = %q, want present", settings["sp.committed"])
	}
	wantFired := []string{"outer-before", "sp-committed", "outer-after"}
	if fmt.Sprint(fired) != fmt.Sprint(wantFired) {
		t.Fatalf("AfterCommit callbacks = %v, want %v", fired, wantFired)
	}
}
