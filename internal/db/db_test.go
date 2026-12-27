package db_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestStoreWALPragmasAndPoolSeparation(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	store := dbtest.Open(t, db.OpenOptions{
		DataDir: t.TempDir(),
		Clock:   clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)),
	})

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
	store := dbtest.Open(t, db.OpenOptions{
		DataDir: t.TempDir(),
		Clock:   clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)),
	})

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
	stressCount := 0
	for k := range settings {
		if strings.HasPrefix(k, "stress.") {
			stressCount++
		}
	}
	if stressCount != 8*40 {
		t.Fatalf("stored stress settings count = %d, want %d", stressCount, 8*40)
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

func TestSavepointCommitRollbackAndAfterCommit(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir()})

	// Outside WriteTx and invalid savepoint names fail with ErrSavepointFailed.
	if err := db.Savepoint(ctx, "valid_sp", func(context.Context, *sqlcgen.Queries) error { return nil }); !errors.Is(err, db.ErrSavepointFailed) {
		t.Fatalf("Savepoint outside WriteTx = %v, want ErrSavepointFailed", err)
	}

	var fired []string
	injected := errors.New("optional work failed")

	err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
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

func TestStoreReaderPoolMaxIdleMatchesMaxOpen(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	store := dbtest.Open(t, db.OpenOptions{
		DataDir: t.TempDir(),
		Clock:   clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)),
	})

	maxOpen := store.Reader().Stats().MaxOpenConnections
	if maxOpen < 4 {
		t.Fatalf("reader MaxOpenConnections = %d, want >= 4", maxOpen)
	}

	// Hold maxOpen concurrent reader connections simultaneously, then release
	// them all at once. With SetMaxIdleConns == MaxOpenConns, every opened
	// connection stays warm in the idle pool instead of being closed down to 2.
	conns := make([]*sql.Conn, 0, maxOpen)
	for i := range maxOpen {
		conn, err := store.Reader().Conn(ctx)
		if err != nil {
			t.Fatalf("acquire reader conn %d: %v", i, err)
		}
		var one int
		if err := conn.QueryRowContext(ctx, "SELECT 1").Scan(&one); err != nil {
			_ = conn.Close()
			t.Fatalf("query reader conn %d: %v", i, err)
		}
		conns = append(conns, conn)
	}
	for _, conn := range conns {
		if err := conn.Close(); err != nil {
			t.Fatalf("release reader conn: %v", err)
		}
	}

	stats := store.Reader().Stats()
	if stats.Idle != maxOpen {
		t.Fatalf("reader Idle = %d, want %d (MaxOpenConnections=%d, MaxIdleClosed=%d)",
			stats.Idle, maxOpen, stats.MaxOpenConnections, stats.MaxIdleClosed)
	}
	if stats.MaxIdleClosed != 0 {
		t.Fatalf("reader MaxIdleClosed = %d, want 0", stats.MaxIdleClosed)
	}
}

func TestStoreOptimizeAndCloseRunPragmaOptimize(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	dataDir := t.TempDir()
	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))
	dbtest.SeedMigratedDB(t, dataDir)

	// Open an unclosed Store directly so we can verify both Optimize() and Close().
	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, Clock: fc})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}

	// Populate enough rows in an indexed table so ANALYZE / PRAGMA optimize writes sqlite_stat1.
	for i := range 50 {
		if err := store.SetOperationalSetting(ctx, fmt.Sprintf("opt.key.%03d", i), "v"); err != nil {
			_ = store.Close()
			t.Fatalf("SetOperationalSetting(%d): %v", i, err)
		}
	}

	// Scheduled maintenance calls Store.Optimize(ctx) even when queries ran on
	// the read-only reader pool rather than the writer connection.
	if _, err := store.LoadOperationalSettings(ctx); err != nil {
		_ = store.Close()
		t.Fatalf("LoadOperationalSettings: %v", err)
	}
	if err := store.Optimize(ctx); err != nil {
		_ = store.Close()
		t.Fatalf("store.Optimize: %v", err)
	}

	var statCount int
	if err := store.Reader().QueryRowContext(ctx,
		"SELECT COUNT(*) FROM sqlite_stat1 WHERE tbl = 'instance_settings'",
	).Scan(&statCount); err != nil {
		_ = store.Close()
		t.Fatalf("query sqlite_stat1 after Optimize: %v", err)
	}
	if statCount == 0 {
		_ = store.Close()
		t.Fatal("expected sqlite_stat1 entry for instance_settings after Optimize()")
	}
	if err := store.Close(); err != nil {
		t.Fatalf("store.Close(1): %v", err)
	}

	// Open a fresh Store where sqlite_stat1 has no entry for jobs, seed rows
	// and execute an indexed non-unique lookup on the writer connection so
	// SQLite's plain PRAGMA optimize on Close() analyzes the jobs table.
	closeDir := t.TempDir()
	dbtest.SeedMigratedDB(t, closeDir)
	closeStore, err := db.Open(ctx, db.OpenOptions{DataDir: closeDir, Clock: fc})
	if err != nil {
		t.Fatalf("db.Open(closeStore): %v", err)
	}
	nowStr := db.FormatTime(fc.Now())
	for i := range 50 {
		if _, err := closeStore.Writer().ExecContext(ctx, `
			INSERT INTO jobs (id, pool, kind, payload_json, status, attempts, max_attempts, run_at, created_at, updated_at)
			VALUES (?, 'maintenance', 'test.opt', '{}', 'queued', 0, 3, ?, ?, ?)`,
			fmt.Sprintf("job_opt_%03d", i), nowStr, nowStr, nowStr,
		); err != nil {
			_ = closeStore.Close()
			t.Fatalf("insert job %d: %v", i, err)
		}
	}
	var queued int
	if err := closeStore.Writer().QueryRowContext(ctx,
		"SELECT COUNT(*) FROM jobs WHERE pool = 'maintenance' AND status = 'queued'",
	).Scan(&queued); err != nil {
		_ = closeStore.Close()
		t.Fatalf("writer query jobs: %v", err)
	}
	if queued != 50 {
		_ = closeStore.Close()
		t.Fatalf("queued = %d, want 50", queued)
	}
	if err := closeStore.Close(); err != nil {
		t.Fatalf("closeStore.Close: %v", err)
	}
	// Closing a second time must remain safe and idempotent.
	if err := closeStore.Close(); err != nil {
		t.Fatalf("second closeStore.Close: %v", err)
	}

	// Reopen and verify clean Close() populated sqlite_stat1 via PRAGMA optimize.
	reopened, err := db.Open(ctx, db.OpenOptions{DataDir: closeDir, Clock: fc})
	if err != nil {
		t.Fatalf("reopen db: %v", err)
	}
	defer reopened.Close()

	var afterClose int
	if err := reopened.Reader().QueryRowContext(ctx,
		"SELECT COUNT(*) FROM sqlite_stat1 WHERE tbl = 'jobs'",
	).Scan(&afterClose); err != nil {
		t.Fatalf("query sqlite_stat1 after Close: %v", err)
	}
	if afterClose == 0 {
		t.Fatal("expected sqlite_stat1 entry for jobs after clean Close()")
	}
}

func TestStoreShrinkMemoryConcurrentNoDeadlock(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	store := dbtest.Open(t, db.OpenOptions{
		DataDir: t.TempDir(),
		Clock:   clock.NewFake(time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)),
	})

	// Constrain the reader pool to 4 connections (matching production 4-CPU/CI
	// runners) so concurrent ShrinkMemory callers would contend on every slot.
	const poolSize = 4
	store.Reader().SetMaxOpenConns(poolSize)
	store.Reader().SetMaxIdleConns(poolSize)

	// Warm all poolSize reader connections into the idle pool.
	warmConns := make([]*sql.Conn, 0, poolSize)
	for i := range poolSize {
		conn, err := store.Reader().Conn(ctx)
		if err != nil {
			t.Fatalf("warm reader conn %d: %v", i, err)
		}
		var one int
		if err := conn.QueryRowContext(ctx, "SELECT 1").Scan(&one); err != nil {
			_ = conn.Close()
			t.Fatalf("warm reader query %d: %v", i, err)
		}
		warmConns = append(warmConns, conn)
	}
	for _, conn := range warmConns {
		if err := conn.Close(); err != nil {
			t.Fatalf("release warm reader conn: %v", err)
		}
	}
	if got := store.Reader().Stats().Idle; got != poolSize {
		t.Fatalf("warmed reader Idle = %d, want %d", got, poolSize)
	}

	// Synchronize multiple ShrinkMemory callers and active readers across
	// repeated rounds; before the fix, two ShrinkMemory callers grabbed 2
	// connections each from the 4-connection pool and deadlocked forever.
	const (
		rounds        = 12
		shrinkWorkers = 8
		readerWorkers = 8
	)
	var readErrors atomic.Int64
	for range rounds {
		start := make(chan struct{})
		var wg sync.WaitGroup

		for range shrinkWorkers {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				store.ShrinkMemory(ctx)
			}()
		}

		for range readerWorkers {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				for range 5 {
					if err := store.ReadTxSQL(ctx, func(txCtx context.Context, tx *sql.Tx) error {
						var one int
						return tx.QueryRowContext(txCtx, "SELECT 1").Scan(&one)
					}); err != nil {
						readErrors.Add(1)
					}
				}
			}()
		}

		close(start)
		wg.Wait()
	}

	if got := readErrors.Load(); got != 0 {
		t.Fatalf("encountered %d reader errors during concurrent ShrinkMemory, want 0", got)
	}
	if got := store.Reader().Stats().InUse; got != 0 {
		t.Fatalf("reader InUse after concurrent ShrinkMemory = %d, want 0", got)
	}

	// Holding all reader connections must not cause ShrinkMemory to block
	// indefinitely or leak connections.
	held := make([]*sql.Conn, 0, poolSize)
	for i := range poolSize {
		conn, err := store.Reader().Conn(ctx)
		if err != nil {
			t.Fatalf("hold reader conn %d: %v", i, err)
		}
		held = append(held, conn)
	}
	store.ShrinkMemory(ctx)
	if got := store.Reader().Stats().InUse; got != poolSize {
		t.Fatalf("reader InUse with all connections held = %d, want %d", got, poolSize)
	}

	// Releasing one connection leaves 1 idle and 3 held; ShrinkMemory must
	// shrink the idle connection and return it cleanly.
	if err := held[poolSize-1].Close(); err != nil {
		t.Fatalf("release one held reader conn: %v", err)
	}
	held = held[:poolSize-1]
	store.ShrinkMemory(ctx)
	stats := store.Reader().Stats()
	if stats.InUse != poolSize-1 || stats.Idle != 1 {
		t.Fatalf("reader stats after shrinking 1 idle conn = (InUse=%d, Idle=%d), want (InUse=%d, Idle=1)",
			stats.InUse, stats.Idle, poolSize-1)
	}

	for _, conn := range held {
		if err := conn.Close(); err != nil {
			t.Fatalf("release held reader conn: %v", err)
		}
	}
	if got := store.Reader().Stats().InUse; got != 0 {
		t.Fatalf("reader InUse after releasing all connections = %d, want 0", got)
	}
	if err := store.Ping(ctx); err != nil {
		t.Fatalf("store.Ping after ShrinkMemory: %v", err)
	}
}

func TestStoreWriterImmediateTxLockWaitsForExternalWriter(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	store := dbtest.Open(t, db.OpenOptions{
		DataDir: t.TempDir(),
		Clock:   clock.NewFake(time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)),
	})

	externalDSN := func(busyTimeoutMS int, txLock string) string {
		q := url.Values{}
		q.Add("_pragma", "journal_mode(WAL)")
		q.Add("_pragma", fmt.Sprintf("busy_timeout(%d)", busyTimeoutMS))
		if txLock != "" {
			q.Add("_txlock", txLock)
		}
		return (&url.URL{
			Scheme:   "file",
			Path:     filepath.ToSlash(store.DBPath()),
			RawQuery: q.Encode(),
		}).String()
	}

	// 1. Writer pool must acquire the WAL write lock immediately at BeginTx
	//    (_txlock=immediate), while the query_only reader pool must NOT.
	extProbe, err := sql.Open("sqlite", externalDSN(0, ""))
	if err != nil {
		t.Fatalf("open external probe db: %v", err)
	}
	defer extProbe.Close()
	extProbe.SetMaxOpenConns(1)

	wtx, err := store.Writer().BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("writer BeginTx: %v", err)
	}
	if _, err := extProbe.ExecContext(ctx, "BEGIN IMMEDIATE"); err == nil {
		_, _ = extProbe.ExecContext(ctx, "ROLLBACK")
		_ = wtx.Rollback()
		t.Fatal("external BEGIN IMMEDIATE succeeded while writer tx was open; writer pool is not using _txlock=immediate")
	} else if !strings.Contains(strings.ToUpper(err.Error()), "BUSY") {
		_ = wtx.Rollback()
		t.Fatalf("external BEGIN IMMEDIATE error = %v, want SQLITE_BUSY", err)
	}
	if err := wtx.Rollback(); err != nil {
		t.Fatalf("writer Rollback: %v", err)
	}

	// Reader pool must remain deferred/query-only: neither ReadOnly nor nil
	// TxOptions may take a write lock or fail on query_only(ON).
	for _, tc := range []struct {
		name string
		opts *sql.TxOptions
	}{
		{name: "read_only", opts: &sql.TxOptions{ReadOnly: true}},
		{name: "default_opts", opts: nil},
	} {
		rtx, err := store.Reader().BeginTx(ctx, tc.opts)
		if err != nil {
			t.Fatalf("reader BeginTx(%s): %v", tc.name, err)
		}
		if _, err := extProbe.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
			_ = rtx.Rollback()
			t.Fatalf("external BEGIN IMMEDIATE failed while reader tx (%s) was open: %v", tc.name, err)
		}
		if _, err := extProbe.ExecContext(ctx, "ROLLBACK"); err != nil {
			_ = rtx.Rollback()
			t.Fatalf("external ROLLBACK (%s): %v", tc.name, err)
		}
		if err := rtx.Rollback(); err != nil {
			t.Fatalf("reader Rollback(%s): %v", tc.name, err)
		}
	}

	// 2. Concurrent read-then-write WriteTx calls racing an external writer
	//    connection against the same WAL file must wait cleanly on busy_timeout
	//    instead of failing immediately with SQLITE_BUSY_SNAPSHOT (517).
	extWriter, err := sql.Open("sqlite", externalDSN(5000, "immediate"))
	if err != nil {
		t.Fatalf("open external writer db: %v", err)
	}
	defer extWriter.Close()
	extWriter.SetMaxOpenConns(1)

	// Deterministic overlap: hold the WAL write lock on extWriter, start a
	// read-then-write store.WriteTx until it acquires the writer pool slot,
	// commit extWriter, and verify store.WriteTx succeeds cleanly and observes
	// the committed external write.
	extTx, err := extWriter.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("extWriter BeginTx: %v", err)
	}
	const nowStr = "2026-12-26T12:00:00.000000Z"
	if _, err := extTx.ExecContext(ctx,
		"INSERT INTO instance_settings(key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
		"immediate.handoff", "from-ext", nowStr,
	); err != nil {
		_ = extTx.Rollback()
		t.Fatalf("extTx insert: %v", err)
	}

	writeDone := make(chan error, 1)
	var observed string
	go func() {
		writeDone <- store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
			row, err := q.GetSetting(txCtx, "immediate.handoff")
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			observed = row.Value
			return q.UpsertSetting(txCtx, sqlcgen.UpsertSettingParams{
				Key:       "immediate.after_handoff",
				Value:     observed,
				UpdatedAt: nowStr,
			})
		})
	}()

	for store.Writer().Stats().InUse == 0 {
		select {
		case err := <-writeDone:
			_ = extTx.Rollback()
			t.Fatalf("store.WriteTx returned before external writer committed: %v", err)
		default:
			runtime.Gosched()
		}
	}
	if err := extTx.Commit(); err != nil {
		t.Fatalf("extTx Commit: %v", err)
	}
	if err := <-writeDone; err != nil {
		t.Fatalf("store.WriteTx while external writer held WAL lock: %v", err)
	}
	if observed != "from-ext" {
		t.Fatalf("store.WriteTx observed immediate.handoff = %q, want %q", observed, "from-ext")
	}

	// Sustained read-then-write contention between store.WriteTx workers and an
	// external WAL writer connection: without _txlock=immediate this triggers
	// SQLITE_BUSY_SNAPSHOT (517) whenever a deferred WriteTx reads a snapshot
	// before an external commit and then attempts to upgrade to a write lock.
	const iterations = 60
	start := make(chan struct{})
	errCh := make(chan error, 4)
	var wg sync.WaitGroup

	for worker := range 2 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			<-start
			for i := range iterations {
				key := fmt.Sprintf("immediate.store.%d.%d", id, i)
				if err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
					if _, err := q.ListSettings(txCtx); err != nil {
						return err
					}
					return q.UpsertSetting(txCtx, sqlcgen.UpsertSettingParams{
						Key:       key,
						Value:     "ok",
						UpdatedAt: nowStr,
					})
				}); err != nil {
					errCh <- fmt.Errorf("store worker %d iter %d: %w", id, i, err)
					return
				}
			}
		}(worker)
	}

	wg.Add(1)
	go func() {
		defer wg.Done()
		<-start
		for i := range iterations {
			key := fmt.Sprintf("immediate.ext.%d", i)
			tx, err := extWriter.BeginTx(ctx, nil)
			if err != nil {
				errCh <- fmt.Errorf("ext iter %d begin: %w", i, err)
				return
			}
			var count int
			if err := tx.QueryRowContext(ctx, "SELECT COUNT(*) FROM instance_settings").Scan(&count); err != nil {
				_ = tx.Rollback()
				errCh <- fmt.Errorf("ext iter %d select: %w", i, err)
				return
			}
			if _, err := tx.ExecContext(ctx,
				"INSERT INTO instance_settings(key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
				key, fmt.Sprintf("%d", count), nowStr,
			); err != nil {
				_ = tx.Rollback()
				errCh <- fmt.Errorf("ext iter %d insert: %w", i, err)
				return
			}
			if err := tx.Commit(); err != nil {
				errCh <- fmt.Errorf("ext iter %d commit: %w", i, err)
				return
			}
		}
	}()

	close(start)
	wg.Wait()
	close(errCh)

	for err := range errCh {
		t.Fatalf("concurrent write contention failed: %v", err)
	}

	settings, err := store.LoadOperationalSettings(ctx)
	if err != nil {
		t.Fatalf("LoadOperationalSettings: %v", err)
	}
	if got := settings["immediate.after_handoff"]; got != "from-ext" {
		t.Fatalf("immediate.after_handoff = %q, want %q", got, "from-ext")
	}
	for worker := range 2 {
		for i := range iterations {
			key := fmt.Sprintf("immediate.store.%d.%d", worker, i)
			if settings[key] != "ok" {
				t.Fatalf("missing store key %q", key)
			}
		}
	}
	for i := range iterations {
		key := fmt.Sprintf("immediate.ext.%d", i)
		if _, ok := settings[key]; !ok {
			t.Fatalf("missing external key %q", key)
		}
	}
}
