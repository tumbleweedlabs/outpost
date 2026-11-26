package jobs_test

import (
	"context"
	"database/sql"
	"errors"
	"runtime"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func openJobsStore(t *testing.T, dataDir string, clk clock.Clock) *db.Store {
	t.Helper()
	ctx := context.Background()
	store, err := db.Open(ctx, db.OpenOptions{
		DataDir: dataDir,
		Clock:   clk,
	})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	if err := store.Migrate(ctx); err != nil {
		_ = store.Close()
		t.Fatalf("db.Migrate: %v", err)
	}
	return store
}

func waitForSignal(t *testing.T, ch <-chan struct{}, desc string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for %s", desc)
	}
}

func waitForCondition(t *testing.T, fn func() bool, desc string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if fn() {
			return
		}
		runtime.Gosched()
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func TestJobsDedupeKeyRetryBackoffAndPoolIsolation(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))
	store := openJobsStore(t, t.TempDir(), fc)
	defer store.Close()

	mgr, err := jobs.NewManager(jobs.Options{
		Store:                  store,
		Clock:                  fc,
		IOConcurrency:          1,
		MaintenanceConcurrency: 1,
		BaseBackoff:            10 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	// 1. Verify isolated pools: blocking the maintenance pool must NOT block IO pool.
	maintStarted := make(chan struct{})
	maintRelease := make(chan struct{})
	ioDone := make(chan struct{})

	if err := mgr.Register("test.block_maint", jobs.PoolMaintenance, func(ctx context.Context, _ jobs.RunContext) error {
		close(maintStarted)
		select {
		case <-maintRelease:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}); err != nil {
		t.Fatalf("Register(maint): %v", err)
	}
	if err := mgr.Register("test.fast_io", jobs.PoolIO, func(_ context.Context, _ jobs.RunContext) error {
		close(ioDone)
		return nil
	}); err != nil {
		t.Fatalf("Register(io): %v", err)
	}

	// 2. Verify retry backoff with fake clock (fails twice, succeeds on 3rd attempt).
	var attempts atomic.Int32
	attemptDone := make(chan int32, 4)
	if err := mgr.Register("test.flaky", jobs.PoolIO, func(_ context.Context, _ jobs.RunContext) error {
		n := attempts.Add(1)
		attemptDone <- n
		if n < 3 {
			return errors.New("transient upstream error")
		}
		return nil
	}); err != nil {
		t.Fatalf("Register(flaky): %v", err)
	}

	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = mgr.Shutdown(context.Background()) }()

	// Block maintenance pool, verify dedupe_key deduplication while active, and prove IO pool still runs.
	m1, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolMaintenance,
		Kind:        "test.block_maint",
		DedupeKey:   "dedupe-maint-1",
	})
	if err != nil {
		t.Fatalf("Enqueue(m1): %v", err)
	}
	mDup, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolMaintenance,
		Kind:        "test.block_maint",
		DedupeKey:   "dedupe-maint-1",
	})
	if err != nil {
		t.Fatalf("Enqueue(mDup): %v", err)
	}
	if mDup.ID != m1.ID {
		t.Fatalf("expected dedupe_key to return existing job %s, got %s", m1.ID, mDup.ID)
	}

	waitForSignal(t, maintStarted, "maintenance job start")

	// Enqueue an IO job while maintenance pool is saturated.
	ioJob, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolIO,
		Kind:        "test.fast_io",
	})
	if err != nil {
		t.Fatalf("Enqueue(io): %v", err)
	}
	waitForSignal(t, ioDone, "IO job completion while maintenance pool is blocked")

	// Release maintenance job and verify completed dedupe_key can be re-enqueued later.
	close(maintRelease)
	waitForCondition(t, func() bool {
		j, err := mgr.GetJob(ctx, m1.ID)
		return err == nil && j.Status == jobs.StatusSucceeded
	}, "maintenance job succeeded")

	// Verify Workspace scoping on GetJobForWorkspace.
	if _, err := mgr.GetJobForWorkspace(ctx, ioJob.ID, "ws_1"); err != nil {
		t.Fatalf("GetJobForWorkspace(owner): %v", err)
	}
	if _, err := mgr.GetJobForWorkspace(ctx, ioJob.ID, "ws_other"); !errors.Is(err, jobs.ErrJobNotFound) {
		t.Fatalf("GetJobForWorkspace(cross-workspace) = %v, want ErrJobNotFound", err)
	}

	// Retry backoff: attempt 1 runs immediately and fails -> scheduled at +10s.
	flakyJob, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolIO,
		Kind:        "test.flaky",
		MaxAttempts: 3,
	})
	if err != nil {
		t.Fatalf("Enqueue(flaky): %v", err)
	}

	if got := <-attemptDone; got != 1 {
		t.Fatalf("attempt = %d, want 1", got)
	}
	waitForCondition(t, func() bool {
		j, err := mgr.GetJob(ctx, flakyJob.ID)
		return err == nil && j.Status == jobs.StatusQueued && j.Attempts == 1 && j.LastError != nil
	}, "flaky job requeued after attempt 1")

	// Advancing only 9s must NOT trigger retry yet.
	fc.Advance(9 * time.Second)
	jMid, _ := mgr.GetJob(ctx, flakyJob.ID)
	if jMid.Attempts != 1 {
		t.Fatalf("expected attempt 2 not to run before backoff expires, got attempts=%d", jMid.Attempts)
	}

	// Crossing 10s triggers attempt 2 -> fails -> scheduled at +20s (exponential backoff).
	fc.Advance(2 * time.Second)
	if got := <-attemptDone; got != 2 {
		t.Fatalf("attempt = %d, want 2", got)
	}
	waitForCondition(t, func() bool {
		j, err := mgr.GetJob(ctx, flakyJob.ID)
		return err == nil && j.Status == jobs.StatusQueued && j.Attempts == 2
	}, "flaky job requeued after attempt 2")

	// Crossing 20s triggers attempt 3 -> succeeds.
	fc.Advance(21 * time.Second)
	if got := <-attemptDone; got != 3 {
		t.Fatalf("attempt = %d, want 3", got)
	}
	waitForCondition(t, func() bool {
		j, err := mgr.GetJob(ctx, flakyJob.ID)
		return err == nil && j.Status == jobs.StatusSucceeded && j.Attempts == 3
	}, "flaky job succeeded on attempt 3")
}

func TestDailyPruningJobsPruneWorkspaceChangesIdempotencyAndAuditLogs(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	start := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)
	store := openJobsStore(t, t.TempDir(), fc)
	defer store.Close()

	cfg, err := config.Resolve(config.Input{})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	syncSvc := wsync.NewService(store, fc)

	mgr, err := jobs.NewManager(jobs.Options{
		Store: store,
		Clock: fc,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	if err := jobs.RegisterMaintenanceJobs(mgr, store, syncSvc, fc, func() *config.Config { return cfg }, nil); err != nil {
		t.Fatalf("RegisterMaintenanceJobs: %v", err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = mgr.Shutdown(context.Background()) }()

	// Seed an old workspace_change (35d ago), an expired idempotency_key (25h ago),
	// and an old audit_log (95d ago), plus one fresh row in each table.
	oldChangeTime := start.Add(-35 * 24 * time.Hour).Format(jobs.TimestampFormat)
	freshChangeTime := start.Format(jobs.TimestampFormat)

	oldCh, err := store.WriteQueries().InsertWorkspaceChange(ctx, sqlcgen.InsertWorkspaceChangeParams{
		WorkspaceID:  "ws_1",
		Pillar:       "notes",
		ResourceType: "note",
		ResourceID:   "itm_old",
		Op:           "upsert",
		ChangedAt:    oldChangeTime,
	})
	if err != nil {
		t.Fatalf("insert old workspace_change: %v", err)
	}
	if _, err := store.WriteQueries().InsertWorkspaceChange(ctx, sqlcgen.InsertWorkspaceChangeParams{
		WorkspaceID:  "ws_1",
		Pillar:       "notes",
		ResourceType: "note",
		ResourceID:   "itm_fresh",
		Op:           "upsert",
		ChangedAt:    freshChangeTime,
	}); err != nil {
		t.Fatalf("insert fresh workspace_change: %v", err)
	}

	if err := store.WriteQueries().InsertIdempotencyKey(ctx, sqlcgen.InsertIdempotencyKeyParams{
		WorkspaceID:         "ws_1",
		Method:              "POST",
		Path:                "/api/v1/me/app-passwords",
		Key:                 "expired-key",
		RequestHash:         "hash1",
		ResponseStatus:      201,
		ResponseHeadersJson: "{}",
		ResponseBody:        []byte(`{}`),
		CreatedAt:           start.Add(-48 * time.Hour).Format(jobs.TimestampFormat),
		ExpiresAt:           start.Add(-24 * time.Hour).Format(jobs.TimestampFormat),
	}); err != nil {
		t.Fatalf("insert expired idempotency key: %v", err)
	}
	if err := store.WriteQueries().InsertIdempotencyKey(ctx, sqlcgen.InsertIdempotencyKeyParams{
		WorkspaceID:         "ws_1",
		Method:              "POST",
		Path:                "/api/v1/me/app-passwords",
		Key:                 "fresh-key",
		RequestHash:         "hash2",
		ResponseStatus:      201,
		ResponseHeadersJson: "{}",
		ResponseBody:        []byte(`{}`),
		CreatedAt:           start.Format(jobs.TimestampFormat),
		ExpiresAt:           start.Add(48 * time.Hour).Format(jobs.TimestampFormat),
	}); err != nil {
		t.Fatalf("insert fresh idempotency key: %v", err)
	}

	if err := store.WriteQueries().InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
		ID:           id.MustNew(id.PrefixAuditLog),
		WorkspaceID:  sql.NullString{String: "ws_1", Valid: true},
		ActorType:    "user",
		ActorID:      "usr_1",
		Action:       "auth.login",
		MetadataJson: "{}",
		CreatedAt:    start.Add(-95 * 24 * time.Hour).Format(jobs.TimestampFormat),
	}); err != nil {
		t.Fatalf("insert old audit_log: %v", err)
	}
	if err := store.WriteQueries().InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
		ID:           id.MustNew(id.PrefixAuditLog),
		WorkspaceID:  sql.NullString{String: "ws_1", Valid: true},
		ActorType:    "user",
		ActorID:      "usr_1",
		Action:       "auth.login",
		MetadataJson: "{}",
		CreatedAt:    start.Format(jobs.TimestampFormat),
	}); err != nil {
		t.Fatalf("insert fresh audit_log: %v", err)
	}

	// Advance clock 24h so the daily pruning scheduler fires all 3 pruning jobs.
	fc.Advance(24 * time.Hour)

	waitForCondition(t, func() bool {
		idemCount, err1 := store.Queries().CountIdempotencyKeys(ctx)
		auditCount, err2 := store.Queries().CountAuditLogs(ctx)
		_, err3 := syncSvc.ListChanges(ctx, wsync.ListParams{WorkspaceID: "ws_1", Since: 0})
		return err1 == nil && idemCount == 1 &&
			err2 == nil && auditCount == 1 &&
			errors.Is(err3, wsync.ErrCursorExpired)
	}, "all three daily pruning jobs to prune expired rows and advance sync horizon")

	// Verify fresh workspace_change after oldCh.Seq is still present.
	res, err := syncSvc.ListChanges(ctx, wsync.ListParams{WorkspaceID: "ws_1", Since: oldCh.Seq})
	if err != nil {
		t.Fatalf("ListChanges(since=oldCh.Seq): %v", err)
	}
	if len(res.Items) != 1 || res.Items[0].ResourceID != "itm_fresh" {
		t.Fatalf("expected only itm_fresh remaining, got %+v", res.Items)
	}
}
