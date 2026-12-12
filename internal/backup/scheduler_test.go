package backup_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/backup"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

func openSchedulerFixture(t *testing.T, env map[string]string) (*db.Store, *jobs.Manager, *clock.FakeClock, *config.Config, *bytes.Buffer, *sync.Mutex) {
	t.Helper()
	dataDir := t.TempDir()
	fullEnv := map[string]string{"OUTPOST_DATA_DIR": dataDir}
	for k, v := range env {
		fullEnv[k] = v
	}
	cfg, err := config.Resolve(config.Input{Env: fullEnv})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	fc := clock.NewFake(time.Date(2026, 12, 1, 3, 0, 0, 0, time.UTC))
	dbtest.SeedMigratedDB(t, dataDir)
	store, err := db.Open(t.Context(), db.OpenOptions{DataDir: dataDir, Clock: fc})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}

	var logMu sync.Mutex
	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&syncWriter{mu: &logMu, buf: &logBuf}, &slog.HandlerOptions{Level: slog.LevelDebug}))

	mgr, err := jobs.NewManager(jobs.Options{
		Store:         store,
		Clock:         fc,
		Logger:        logger,
		LeaseDuration: 100 * 365 * 24 * time.Hour,
	})
	if err != nil {
		_ = store.Close()
		t.Fatalf("jobs.NewManager: %v", err)
	}
	t.Cleanup(func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = mgr.Shutdown(shutdownCtx)
		cancel()
		_ = store.Close()
	})
	return store, mgr, fc, cfg, &logBuf, &logMu
}

type syncWriter struct {
	mu  *sync.Mutex
	buf *bytes.Buffer
}

func (w *syncWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf.Write(p)
}

func waitChangeEvent(t *testing.T, ch <-chan backup.ChangeEvent) backup.ChangeEvent {
	t.Helper()
	select {
	case ev := <-ch:
		return ev
	case <-t.Context().Done():
		t.Fatalf("context ended waiting for backup ChangeEvent: %v", t.Context().Err())
		return backup.ChangeEvent{}
	}
}

func TestScheduledBackupRunsOnClockAndPrunesToRetention(t *testing.T) {
	t.Parallel()
	store, mgr, fc, cfg, _, _ := openSchedulerFixture(t, map[string]string{
		"OUTPOST_BACKUP_KEEP_SCHEDULED":     "3",
		"OUTPOST_BACKUP_KEEP_PRE_MIGRATION": "2",
	})

	// Seed 5 pre-migration copies so pruning must trim them down to 2.
	preDir, err := backup.KindDir(cfg.DataDir, backup.KindPreMigration)
	if err != nil {
		t.Fatalf("KindDir: %v", err)
	}
	if err := os.MkdirAll(preDir, 0o750); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	for i := 1; i <= 4; i++ {
		name := fmt.Sprintf("outpost-pre-migration-v%d-2026112%dT010000Z.db", 60+i, i)
		if err := os.WriteFile(filepath.Join(preDir, name), []byte("placeholder-db"), 0o600); err != nil {
			t.Fatalf("write pre-migration %d: %v", i, err)
		}
	}
	if err := os.WriteFile(filepath.Join(preDir, "outpost-pre-migration-v65-20261201T030000Z.db"), []byte("placeholder-db"), 0o600); err != nil {
		t.Fatalf("write newest pre-migration: %v", err)
	}

	events := make(chan backup.ChangeEvent, 16)
	if err := backup.RegisterJobs(t.Context(), backup.SchedulerOptions{
		Store:    store,
		Jobs:     mgr,
		Clock:    fc,
		Config:   func() *config.Config { return cfg },
		OnChange: func(ev backup.ChangeEvent) { events <- ev },
	}); err != nil {
		t.Fatalf("RegisterJobs: %v", err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}

	// No scheduled run recorded before the first 24h tick.
	if _, ok, err := backup.LastScheduledRun(t.Context(), store); err != nil || ok {
		t.Fatalf("initial LastScheduledRun = (ok=%v, err=%v), want (false, nil)", ok, err)
	}

	nextAt, err := backup.NextScheduledRunAt(t.Context(), store)
	if err != nil || nextAt == nil {
		t.Fatalf("NextScheduledRunAt = (%v, %v), want non-nil", nextAt, err)
	}

	// Run 5 daily scheduled backups on the test clock (retention keeps 3).
	for day := 1; day <= 5; day++ {
		fc.Advance(24 * time.Hour)
		ev := waitChangeEvent(t, events)
		if ev.Kind != backup.KindScheduled || ev.Status != backup.RunStatusSucceeded || ev.ArchiveName == "" {
			t.Fatalf("day %d ChangeEvent = %+v, want succeeded scheduled backup", day, ev)
		}
		// Verify the created archive is valid.
		archivePath := filepath.Join(cfg.DataDir, "backups", "scheduled", ev.ArchiveName)
		if _, err := backup.Verify(t.Context(), archivePath); err != nil {
			t.Fatalf("day %d Verify(%s): %v", day, archivePath, err)
		}
	}

	schedEntries, err := backup.List(cfg.DataDir, backup.KindScheduled)
	if err != nil {
		t.Fatalf("List(scheduled): %v", err)
	}
	if len(schedEntries) != 3 {
		t.Fatalf("scheduled backup count = %d, want 3", len(schedEntries))
	}

	preEntries, err := backup.List(cfg.DataDir, backup.KindPreMigration)
	if err != nil {
		t.Fatalf("List(pre-migration): %v", err)
	}
	if len(preEntries) != 2 {
		t.Fatalf("pre-migration backup count = %d, want 2", len(preEntries))
	}
	// store.Migrate created a Dec 1 pre-migration copy, so the 2 newest are that copy and v64.
	if !strings.Contains(preEntries[0].Name, "20261201T030000") || !strings.Contains(preEntries[1].Name, "v64") {
		t.Fatalf("kept pre-migration copies = %v, want newest two (20261201, v64)", []string{preEntries[0].Name, preEntries[1].Name})
	}

	last, ok, err := backup.LastScheduledRun(t.Context(), store)
	if err != nil || !ok {
		t.Fatalf("LastScheduledRun = (%+v, %v, %v)", last, ok, err)
	}
	if last.Status != backup.RunStatusSucceeded || last.ArchiveName != schedEntries[0].Name {
		t.Fatalf("LastScheduledRun = %+v, want succeeded archive %q", last, schedEntries[0].Name)
	}
	if last.PrunedCount != 1 {
		t.Fatalf("last scheduled run PrunedCount = %d, want 1", last.PrunedCount)
	}
}

func TestScheduledBackupFailureIsRecordedLoggedAndRescheduled(t *testing.T) {
	t.Parallel()
	store, mgr, fc, cfg, logBuf, logMu := openSchedulerFixture(t, nil)

	var mu sync.Mutex
	shouldFail := true
	events := make(chan backup.ChangeEvent, 8)
	logger := slog.New(slog.NewJSONHandler(&syncWriter{mu: logMu, buf: logBuf}, &slog.HandlerOptions{Level: slog.LevelDebug}))

	if err := backup.RegisterJobs(t.Context(), backup.SchedulerOptions{
		Store:    store,
		Jobs:     mgr,
		Clock:    fc,
		Config:   func() *config.Config { return cfg },
		Logger:   logger,
		OnChange: func(ev backup.ChangeEvent) { events <- ev },
		CreateFunc: func(ctx context.Context, opts backup.CreateOptions) (backup.CreateResult, error) {
			mu.Lock()
			fail := shouldFail
			mu.Unlock()
			if fail {
				return backup.CreateResult{}, errors.New("simulated disk full\non backup volume")
			}
			return backup.Create(ctx, opts)
		},
	}); err != nil {
		t.Fatalf("RegisterJobs: %v", err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}

	// Day 1 fails -> recorded as failed, logged at ERROR, next run still scheduled.
	fc.Advance(24 * time.Hour)
	ev := waitChangeEvent(t, events)
	if ev.Kind != backup.KindScheduled || ev.Status != backup.RunStatusFailed {
		t.Fatalf("day 1 event = %+v, want failed scheduled run", ev)
	}
	if !strings.Contains(ev.Error, "simulated disk full on backup volume") {
		t.Fatalf("sanitized error = %q, want single-line failure reason", ev.Error)
	}

	last, ok, err := backup.LastScheduledRun(t.Context(), store)
	if err != nil || !ok {
		t.Fatalf("LastScheduledRun = (%+v, %v, %v)", last, ok, err)
	}
	if last.Status != backup.RunStatusFailed || !strings.Contains(last.Error, "simulated disk full") {
		t.Fatalf("LastScheduledRun = %+v, want failed with simulated disk full", last)
	}
	if !id.IsValid(id.PrefixBackup, last.ID) {
		t.Fatalf("run ID = %q, want valid bak_ UUIDv7", last.ID)
	}

	logMu.Lock()
	logsText := logBuf.String()
	logMu.Unlock()
	if !strings.Contains(logsText, "scheduled backup failed") || !strings.Contains(logsText, "ERROR") {
		t.Fatalf("expected ERROR log for scheduled backup failure, got:\n%s", logsText)
	}

	// Wait until jobs.Manager has persisted the rescheduled periodic row after
	// finishFailed before advancing the fake clock to Day 2.
	for {
		nextAt, nerr := backup.NextScheduledRunAt(t.Context(), store)
		if nerr != nil {
			t.Fatalf("NextScheduledRunAt after failure: %v", nerr)
		}
		if nextAt != nil && nextAt.After(ev.FinishedAt) {
			break
		}
		if err := t.Context().Err(); err != nil {
			t.Fatalf("context ended waiting for scheduled backup reschedule: %v", err)
		}
		runtime.Gosched()
	}

	// Day 2 succeeds after disk issue resolves.
	mu.Lock()
	shouldFail = false
	mu.Unlock()

	fc.Advance(24 * time.Hour)
	ev2 := waitChangeEvent(t, events)
	if ev2.Kind != backup.KindScheduled || ev2.Status != backup.RunStatusSucceeded {
		t.Fatalf("day 2 event = %+v, want succeeded scheduled run", ev2)
	}
	last2, ok, err := backup.LastScheduledRun(t.Context(), store)
	if err != nil || !ok || last2.Status != backup.RunStatusSucceeded {
		t.Fatalf("day 2 LastScheduledRun = (%+v, %v, %v), want succeeded", last2, ok, err)
	}
}

func TestScheduledBackupsCanBeDisabledWhilePreMigrationStillPrunes(t *testing.T) {
	t.Parallel()
	store, mgr, fc, cfg, _, _ := openSchedulerFixture(t, map[string]string{
		"OUTPOST_BACKUP_SCHEDULE_ENABLED":   "false",
		"OUTPOST_BACKUP_KEEP_PRE_MIGRATION": "1",
	})

	preDir, err := backup.KindDir(cfg.DataDir, backup.KindPreMigration)
	if err != nil {
		t.Fatalf("KindDir: %v", err)
	}
	if err := os.MkdirAll(preDir, 0o750); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	for i := 1; i <= 3; i++ {
		name := fmt.Sprintf("outpost-pre-migration-v%d-2026112%dT010000Z.db", 70+i, i)
		if err := os.WriteFile(filepath.Join(preDir, name), []byte("db"), 0o600); err != nil {
			t.Fatalf("write pre-migration: %v", err)
		}
	}

	pruneDone := make(chan struct{}, 1)
	if err := backup.RegisterJobs(t.Context(), backup.SchedulerOptions{
		Store:  store,
		Jobs:   mgr,
		Clock:  fc,
		Config: func() *config.Config { return cfg },
		PruneFunc: func(dataDir string, opts backup.PruneOptions) (backup.PruneResult, error) {
			res, err := backup.Prune(dataDir, opts)
			select {
			case pruneDone <- struct{}{}:
			default:
			}
			return res, err
		},
	}); err != nil {
		t.Fatalf("RegisterJobs: %v", err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}

	nextAt, err := backup.NextScheduledRunAt(t.Context(), store)
	if err != nil || nextAt != nil {
		t.Fatalf("NextScheduledRunAt when disabled = (%v, %v), want (nil, nil)", nextAt, err)
	}

	fc.Advance(24 * time.Hour)
	select {
	case <-pruneDone:
	case <-t.Context().Done():
		t.Fatalf("context ended waiting for pre-migration prune job: %v", t.Context().Err())
	}

	if sched, err := backup.List(cfg.DataDir, backup.KindScheduled); err != nil || len(sched) != 0 {
		t.Fatalf("scheduled backups when disabled = (%v, %v), want empty", sched, err)
	}
	preEntries, err := backup.List(cfg.DataDir, backup.KindPreMigration)
	if err != nil || len(preEntries) != 1 {
		t.Fatalf("pre-migration backups after prune = (%d, %v), want 1 (newest always kept)", len(preEntries), err)
	}
}

func TestEntryIDIsValidDeterministicUUIDv7(t *testing.T) {
	t.Parallel()
	e := backup.Entry{
		Kind:      backup.KindPreMigration,
		Name:      "outpost-pre-migration-v71-20261201T030000Z.db",
		CreatedAt: time.Date(2026, 12, 1, 3, 0, 0, 0, time.UTC),
	}
	id1 := backup.EntryID(e)
	id2 := backup.EntryID(e)
	if id1 != id2 {
		t.Fatalf("EntryID not deterministic: %q != %q", id1, id2)
	}
	if !id.IsValid(id.PrefixBackup, id1) {
		t.Fatalf("EntryID(%+v) = %q is not a valid bak_ UUIDv7", e, id1)
	}
}
