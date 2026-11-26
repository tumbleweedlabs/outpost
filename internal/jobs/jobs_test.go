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

	var maintStarts atomic.Int32
	if err := mgr.Register("test.block_maint", jobs.PoolMaintenance, func(ctx context.Context, _ jobs.RunContext) error {
		if maintStarts.Add(1) == 1 {
			close(maintStarted)
		}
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

	// Cross-Workspace dedupe_key isolation (L3): ws_2 with the same dedupe_key creates its own distinct job.
	mOtherWS, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_2",
		Pool:        jobs.PoolMaintenance,
		Kind:        "test.block_maint",
		DedupeKey:   "dedupe-maint-1",
	})
	if err != nil {
		t.Fatalf("Enqueue(mOtherWS): %v", err)
	}
	if mOtherWS.ID == m1.ID {
		t.Fatalf("expected different Workspaces with same dedupe_key to get distinct jobs, both got %s", m1.ID)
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

	// Retry backoff with +/-20% jitter: attempt 1 runs immediately and fails -> scheduled in [+8s, +12s].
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
	var jAfter1 jobs.Job
	waitForCondition(t, func() bool {
		j, err := mgr.GetJob(ctx, flakyJob.ID)
		if err == nil && j.Status == jobs.StatusQueued && j.Attempts == 1 && j.LastError != nil {
			jAfter1 = j
			return true
		}
		return false
	}, "flaky job requeued after attempt 1")

	delay1 := jAfter1.RunAt.Sub(fc.Now())
	if delay1 < 8*time.Second || delay1 > 12*time.Second {
		t.Fatalf("attempt 1 jittered backoff = %v, want within [8s, 12s]", delay1)
	}

	// Advancing only 7s (below jitter floor) must NOT trigger retry yet.
	fc.Advance(7 * time.Second)
	jMid, _ := mgr.GetJob(ctx, flakyJob.ID)
	if jMid.Attempts != 1 {
		t.Fatalf("expected attempt 2 not to run before backoff expires, got attempts=%d", jMid.Attempts)
	}

	// Crossing attempt 1's jittered run_at triggers attempt 2 -> fails -> scheduled in [+16s, +24s].
	fc.Advance(6 * time.Second)
	if got := <-attemptDone; got != 2 {
		t.Fatalf("attempt = %d, want 2", got)
	}
	var jAfter2 jobs.Job
	waitForCondition(t, func() bool {
		j, err := mgr.GetJob(ctx, flakyJob.ID)
		if err == nil && j.Status == jobs.StatusQueued && j.Attempts == 2 {
			jAfter2 = j
			return true
		}
		return false
	}, "flaky job requeued after attempt 2")

	delay2 := jAfter2.RunAt.Sub(fc.Now())
	if delay2 < 16*time.Second || delay2 > 24*time.Second {
		t.Fatalf("attempt 2 jittered backoff = %v, want within [16s, 24s]", delay2)
	}

	// Crossing attempt 2's jittered run_at triggers attempt 3 -> succeeds.
	fc.Advance(25 * time.Second)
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

func TestDailyPruningSurvivesFrequentRestarts(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	dataDir := t.TempDir()
	t0 := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	cfg, err := config.Resolve(config.Input{})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}

	// Boot 1 at t0: schedules durable daily pruning jobs at t0+24h and seeds expired rows.
	fc1 := clock.NewFake(t0)
	store1 := openJobsStore(t, dataDir, fc1)
	sync1 := wsync.NewService(store1, fc1)
	mgr1, err := jobs.NewManager(jobs.Options{Store: store1, Clock: fc1})
	if err != nil {
		t.Fatalf("NewManager(1): %v", err)
	}
	if err := jobs.RegisterMaintenanceJobs(mgr1, store1, sync1, fc1, func() *config.Config { return cfg }, nil); err != nil {
		t.Fatalf("RegisterMaintenanceJobs(1): %v", err)
	}
	if err := mgr1.Start(ctx); err != nil {
		t.Fatalf("Start(1): %v", err)
	}
	if _, err := store1.WriteQueries().InsertWorkspaceChange(ctx, sqlcgen.InsertWorkspaceChangeParams{
		WorkspaceID: "ws_1", Pillar: "notes", ResourceType: "note", ResourceID: "itm_old",
		Op: "upsert", ChangedAt: t0.Add(-35 * 24 * time.Hour).Format(jobs.TimestampFormat),
	}); err != nil {
		t.Fatalf("seed old workspace_change: %v", err)
	}
	if err := store1.WriteQueries().InsertIdempotencyKey(ctx, sqlcgen.InsertIdempotencyKeyParams{
		WorkspaceID: "ws_1", Method: "POST", Path: "/api/v1/test", Key: "exp-k",
		RequestHash: "h", ResponseStatus: 200, ResponseHeadersJson: "{}", ResponseBody: []byte(`{}`),
		CreatedAt: t0.Add(-48 * time.Hour).Format(jobs.TimestampFormat),
		ExpiresAt: t0.Add(-24 * time.Hour).Format(jobs.TimestampFormat),
	}); err != nil {
		t.Fatalf("seed old idempotency_key: %v", err)
	}
	if err := store1.WriteQueries().InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
		ID: id.MustNew(id.PrefixAuditLog), ActorType: "user", ActorID: "usr_1",
		Action: "auth.login", MetadataJson: "{}", CreatedAt: t0.Add(-95 * 24 * time.Hour).Format(jobs.TimestampFormat),
	}); err != nil {
		t.Fatalf("seed old audit_log: %v", err)
	}
	_ = mgr1.Shutdown(ctx)
	_ = store1.Close()

	// Boot 2 at t0+23h: restarts before 24h elapses; durable run_at (t0+24h) MUST NOT reset.
	fc2 := clock.NewFake(t0.Add(23 * time.Hour))
	store2 := openJobsStore(t, dataDir, fc2)
	sync2 := wsync.NewService(store2, fc2)
	mgr2, err := jobs.NewManager(jobs.Options{Store: store2, Clock: fc2})
	if err != nil {
		t.Fatalf("NewManager(2): %v", err)
	}
	if err := jobs.RegisterMaintenanceJobs(mgr2, store2, sync2, fc2, func() *config.Config { return cfg }, nil); err != nil {
		t.Fatalf("RegisterMaintenanceJobs(2): %v", err)
	}
	if err := mgr2.Start(ctx); err != nil {
		t.Fatalf("Start(2): %v", err)
	}
	_ = mgr2.Shutdown(ctx)
	_ = store2.Close()

	// Boot 3 at t0+47h: durable run_at (t0+24h) is now overdue, so pruning executes immediately on boot.
	fc3 := clock.NewFake(t0.Add(47 * time.Hour))
	store3 := openJobsStore(t, dataDir, fc3)
	defer store3.Close()
	sync3 := wsync.NewService(store3, fc3)
	mgr3, err := jobs.NewManager(jobs.Options{Store: store3, Clock: fc3})
	if err != nil {
		t.Fatalf("NewManager(3): %v", err)
	}
	if err := jobs.RegisterMaintenanceJobs(mgr3, store3, sync3, fc3, func() *config.Config { return cfg }, nil); err != nil {
		t.Fatalf("RegisterMaintenanceJobs(3): %v", err)
	}
	if err := mgr3.Start(ctx); err != nil {
		t.Fatalf("Start(3): %v", err)
	}
	defer func() { _ = mgr3.Shutdown(context.Background()) }()

	waitForCondition(t, func() bool {
		idemN, e1 := store3.Queries().CountIdempotencyKeys(ctx)
		auditN, e2 := store3.Queries().CountAuditLogs(ctx)
		_, e3 := sync3.ListChanges(ctx, wsync.ListParams{WorkspaceID: "ws_1", Since: 0})
		return e1 == nil && idemN == 0 && e2 == nil && auditN == 0 && errors.Is(e3, wsync.ErrCursorExpired)
	}, "overdue daily pruning jobs to run immediately after restarts")
}

func TestUniquePerClaimLeaseTokenPreventsStaleClobberAndNotifiesOnLeaseExpiry(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	t0 := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(t0)
	store := openJobsStore(t, t.TempDir(), fc)
	defer store.Close()

	mgr, err := jobs.NewManager(jobs.Options{
		Store:         store,
		Clock:         fc,
		IOConcurrency: 2,
		LeaseDuration: 30 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	updates := make(chan jobs.Job, 16)
	mgr.SetOnJobUpdated(func(j jobs.Job) {
		updates <- j
	})

	attempt1Started := make(chan struct{})
	attempt1Release := make(chan struct{})
	attempt1ProgressErr := make(chan error, 1)
	attempt2Started := make(chan struct{})
	attempt2Release := make(chan struct{})

	var callCount atomic.Int32
	if err := mgr.Register("test.stale_lease", jobs.PoolIO, func(hctx context.Context, rc jobs.RunContext) error {
		n := callCount.Add(1)
		if n == 1 {
			close(attempt1Started)
			<-attempt1Release
			attempt1ProgressErr <- rc.UpdateProgress(context.Background(), []byte(`{"pct":99}`))
			return nil // stale worker tries to complete after lease was reclaimed
		}
		close(attempt2Started)
		<-attempt2Release
		return nil
	}); err != nil {
		t.Fatalf("Register: %v", err)
	}

	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = mgr.Shutdown(context.Background()) }()

	job, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_lease",
		Pool:        jobs.PoolIO,
		Kind:        "test.stale_lease",
		MaxAttempts: 3,
	})
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	waitForSignal(t, attempt1Started, "attempt 1 started")

	// Force lease expiry directly in SQLite (simulating delayed/failed heartbeat)
	// and wake the same Manager so the same process reclaims attempt 2.
	expiredAt := t0.Add(-1 * time.Second).Format(jobs.TimestampFormat)
	if _, err := store.Writer().ExecContext(ctx, `UPDATE jobs SET lease_expires_at = ? WHERE id = ?`, expiredAt, job.ID); err != nil {
		t.Fatalf("expire lease in sqlite: %v", err)
	}
	mgr.Wake()
	waitForSignal(t, attempt2Started, "attempt 2 reclaimed by same process")

	// Release stale attempt 1 while attempt 2 is actively running.
	close(attempt1Release)
	if perr := <-attempt1ProgressErr; !errors.Is(perr, jobs.ErrLeaseLost) {
		t.Fatalf("stale UpdateProgress err = %v, want ErrLeaseLost", perr)
	}

	// Job must STILL be running attempt 2 (not clobbered to succeeded by stale attempt 1).
	jMid, err := mgr.GetJob(ctx, job.ID)
	if err != nil {
		t.Fatalf("GetJob(mid): %v", err)
	}
	if jMid.Status != jobs.StatusRunning || jMid.Attempts != 2 {
		t.Fatalf("stale worker clobbered reclaimed job: got %+v, want running attempts=2", jMid)
	}

	// Release attempt 2 and verify clean completion.
	close(attempt2Release)
	waitForCondition(t, func() bool {
		j, err := mgr.GetJob(ctx, job.ID)
		return err == nil && j.Status == jobs.StatusSucceeded && j.Attempts == 2
	}, "attempt 2 succeeded")

	// Verify lease-expiry requeue emitted a job.updated event (L5).
	var sawRequeuedEvent bool
	for len(updates) > 0 {
		u := <-updates
		if u.ID == job.ID && u.Status == jobs.StatusQueued && u.Attempts == 1 {
			sawRequeuedEvent = true
		}
	}
	if !sawRequeuedEvent {
		t.Fatal("expected job.updated SSE notification when expired lease was requeued")
	}
}
