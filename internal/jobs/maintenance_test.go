package jobs_test

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"slices"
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

type seedJobRow struct {
	ID             string
	WorkspaceID    string
	Pool           jobs.Pool
	Kind           string
	Status         jobs.Status
	RunAt          time.Time
	LeaseOwner     string
	LeaseExpiresAt *time.Time
	CreatedAt      time.Time
	UpdatedAt      time.Time
	ClearedAt      *time.Time
}

func insertSeedJob(t *testing.T, store *db.Store, row seedJobRow) string {
	t.Helper()
	if row.ID == "" {
		row.ID = id.MustNew(id.PrefixJob)
	}
	if row.Pool == "" {
		row.Pool = jobs.PoolIO
	}
	if row.Kind == "" {
		row.Kind = "test.prune_fixture"
	}
	if row.RunAt.IsZero() {
		row.RunAt = row.CreatedAt
	}
	var wsID sql.NullString
	if row.WorkspaceID != "" {
		wsID = sql.NullString{String: row.WorkspaceID, Valid: true}
	}
	var leaseOwner sql.NullString
	if row.LeaseOwner != "" {
		leaseOwner = sql.NullString{String: row.LeaseOwner, Valid: true}
	}
	var leaseExp sql.NullString
	if row.LeaseExpiresAt != nil {
		leaseExp = sql.NullString{String: row.LeaseExpiresAt.UTC().Format(jobs.TimestampFormat), Valid: true}
	}
	var clearedAt sql.NullString
	if row.ClearedAt != nil {
		clearedAt = sql.NullString{String: row.ClearedAt.UTC().Format(jobs.TimestampFormat), Valid: true}
	}
	_, err := store.Writer().ExecContext(t.Context(), `
		INSERT INTO jobs (
			id, workspace_id, pool, kind, dedupe_key, payload_json,
			status, attempts, max_attempts, run_at,
			lease_owner, lease_expires_at, progress_json, last_error,
			created_at, updated_at, cleared_at
		) VALUES (
			?, ?, ?, ?, NULL, '{}',
			?, 1, 3, ?,
			?, ?, NULL, NULL,
			?, ?, ?
		)`,
		row.ID, wsID, string(row.Pool), row.Kind,
		string(row.Status), row.RunAt.UTC().Format(jobs.TimestampFormat),
		leaseOwner, leaseExp,
		row.CreatedAt.UTC().Format(jobs.TimestampFormat),
		row.UpdatedAt.UTC().Format(jobs.TimestampFormat),
		clearedAt,
	)
	if err != nil {
		t.Fatalf("insertSeedJob(%s): %v", row.ID, err)
	}
	return row.ID
}

func waitPruneJobsSucceeded(t *testing.T, updates <-chan jobs.Job) jobs.Job {
	t.Helper()
	for {
		select {
		case j := <-updates:
			if j.Kind == jobs.KindPruneJobs && j.Status == jobs.StatusSucceeded {
				return j
			}
		case <-t.Context().Done():
			t.Fatalf("context cancelled waiting for %s to succeed: %v", jobs.KindPruneJobs, t.Context().Err())
		}
	}
}

func assertJobExists(t *testing.T, mgr *jobs.Manager, jobID, label string) {
	t.Helper()
	if _, err := mgr.GetJob(t.Context(), jobID); err != nil {
		t.Fatalf("expected job %s (%s) to remain, got err: %v", label, jobID, err)
	}
}

func assertJobPruned(t *testing.T, mgr *jobs.Manager, jobID, label string) {
	t.Helper()
	j, err := mgr.GetJob(t.Context(), jobID)
	if !errors.Is(err, jobs.ErrJobNotFound) {
		t.Fatalf("expected job %s (%s) to be pruned (ErrJobNotFound), got job=%+v err=%v", label, jobID, j, err)
	}
}

func listFilesRecursive(t *testing.T, root string) []string {
	t.Helper()
	var files []string
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		files = append(files, filepath.ToSlash(rel))
		return nil
	})
	if err != nil {
		t.Fatalf("WalkDir(%s): %v", root, err)
	}
	slices.Sort(files)
	return files
}

func TestDailyJobPruningRetentionAndStatusRules(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	t0 := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(t0)
	dataDir := filepath.Join(t.TempDir(), "data")
	store := openJobsStore(t, dataDir, fc)
	t.Cleanup(func() { _ = store.Close() })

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

	updates := make(chan jobs.Job, 256)
	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		updates <- j
	})

	if err := jobs.RegisterMaintenanceJobs(mgr, store, syncSvc, fc, func() *config.Config { return cfg }, nil); err != nil {
		t.Fatalf("RegisterMaintenanceJobs: %v", err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Shutdown(context.Background()) })

	// First daily run fires at run1 = t0 + 24h.
	run1 := t0.Add(jobs.DailyPruningInterval)
	justUnder30d := run1.Add(-(29*24*time.Hour + 23*time.Hour + 59*time.Minute))
	exact30d := run1.Add(-30 * 24 * time.Hour)
	over30d := run1.Add(-(30*24*time.Hour + time.Second))
	veryOld := run1.Add(-90 * 24 * time.Hour)
	farFuture := run1.Add(72 * time.Hour)

	succeededOld := insertSeedJob(t, store, seedJobRow{
		Status:    jobs.StatusSucceeded,
		CreatedAt: veryOld,
		UpdatedAt: over30d,
	})
	succeededExact30d := insertSeedJob(t, store, seedJobRow{
		Status:    jobs.StatusSucceeded,
		CreatedAt: veryOld,
		UpdatedAt: exact30d,
	})
	succeededJustUnder := insertSeedJob(t, store, seedJobRow{
		Status:    jobs.StatusSucceeded,
		CreatedAt: veryOld,
		UpdatedAt: justUnder30d,
	})

	clearedOld := insertSeedJob(t, store, seedJobRow{
		Status:    jobs.StatusFailed,
		CreatedAt: veryOld,
		UpdatedAt: veryOld,
		ClearedAt: &over30d,
	})
	// Originally created and failed 90 days ago, but cleared only 29d23h59m before run1.
	clearedRecentOfOldFailure := insertSeedJob(t, store, seedJobRow{
		Status:    jobs.StatusFailed,
		CreatedAt: veryOld,
		UpdatedAt: veryOld,
		ClearedAt: &justUnder30d,
	})

	failedUnclearedOld := insertSeedJob(t, store, seedJobRow{
		Status:    jobs.StatusFailed,
		CreatedAt: veryOld,
		UpdatedAt: veryOld,
	})
	cancelledOld := insertSeedJob(t, store, seedJobRow{
		Status:    jobs.StatusCancelled,
		CreatedAt: veryOld,
		UpdatedAt: veryOld,
	})
	queuedOld := insertSeedJob(t, store, seedJobRow{
		Status:    jobs.StatusQueued,
		RunAt:     farFuture,
		CreatedAt: veryOld,
		UpdatedAt: veryOld,
	})
	runningOld := insertSeedJob(t, store, seedJobRow{
		Status:         jobs.StatusRunning,
		RunAt:          veryOld,
		LeaseOwner:     "worker-test",
		LeaseExpiresAt: &farFuture,
		CreatedAt:      veryOld,
		UpdatedAt:      veryOld,
	})

	filesBefore := listFilesRecursive(t, dataDir)

	// Advance clock 24h so the first daily prune runs.
	fc.Advance(jobs.DailyPruningInterval)
	waitPruneJobsSucceeded(t, updates)

	// Run 1 expectations:
	assertJobPruned(t, mgr, succeededOld, "succeeded >30d")
	assertJobExists(t, mgr, succeededExact30d, "succeeded at exactly 30d")
	assertJobExists(t, mgr, succeededJustUnder, "succeeded at 29d23h59m")

	assertJobPruned(t, mgr, clearedOld, "cleared >30d after cleared_at")
	assertJobExists(t, mgr, clearedRecentOfOldFailure, "cleared at 29d23h59m after cleared_at despite old failure")

	assertJobExists(t, mgr, failedUnclearedOld, "uncleared failed >30d")
	assertJobExists(t, mgr, cancelledOld, "cancelled >30d")
	assertJobExists(t, mgr, queuedOld, "queued >30d")
	assertJobExists(t, mgr, runningOld, "running >30d")

	// Pruning must write no backup file anywhere under dataDir.
	if filesAfterRun1 := listFilesRecursive(t, dataDir); !slices.Equal(filesBefore, filesAfterRun1) {
		t.Fatalf("dataDir files changed after run 1: before=%v after=%v", filesBefore, filesAfterRun1)
	}

	// Advance another 24h so jobs that were <=30d at run1 are now >30d old.
	fc.Advance(jobs.DailyPruningInterval)
	waitPruneJobsSucceeded(t, updates)

	assertJobPruned(t, mgr, succeededExact30d, "succeeded now 31d old")
	assertJobPruned(t, mgr, succeededJustUnder, "succeeded now 30d23h59m old")
	assertJobPruned(t, mgr, clearedRecentOfOldFailure, "cleared now 30d23h59m after cleared_at")

	// Uncleared failed, cancelled, queued, and running jobs are still never pruned.
	assertJobExists(t, mgr, failedUnclearedOld, "uncleared failed still kept after run 2")
	assertJobExists(t, mgr, cancelledOld, "cancelled still kept after run 2")
	assertJobExists(t, mgr, queuedOld, "queued still kept after run 2")
	assertJobExists(t, mgr, runningOld, "running still kept after run 2")

	if filesAfterRun2 := listFilesRecursive(t, dataDir); !slices.Equal(filesBefore, filesAfterRun2) {
		t.Fatalf("dataDir files changed after run 2: before=%v after=%v", filesBefore, filesAfterRun2)
	}
}

func TestDailyJobPruningSkipsReferencedJobs(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	t0 := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(t0)
	store := openJobsStore(t, filepath.Join(t.TempDir(), "data"), fc)
	t.Cleanup(func() { _ = store.Close() })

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

	updates := make(chan jobs.Job, 256)
	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		updates <- j
	})

	if err := jobs.RegisterMaintenanceJobs(mgr, store, syncSvc, fc, func() *config.Config { return cfg }, nil); err != nil {
		t.Fatalf("RegisterMaintenanceJobs: %v", err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Shutdown(context.Background()) })

	nowStr := t0.Format(jobs.TimestampFormat)
	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_prune_refs"
	if _, err := store.Writer().ExecContext(ctx, `
		INSERT INTO users (id, email, username, display_name, is_admin, status, storage_slug, created_at, updated_at)
		VALUES (?, 'admin@example.test', 'admin', 'Admin', 1, 'active', 'admin', ?, ?)`,
		userID, nowStr, nowStr,
	); err != nil {
		t.Fatalf("insert user: %v", err)
	}
	if _, err := store.Writer().ExecContext(ctx, `
		INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`,
		wsID, userID, nowStr,
	); err != nil {
		t.Fatalf("insert workspace: %v", err)
	}

	oldTime := t0.Add(-45 * 24 * time.Hour)
	seedOldSucceeded := func() string {
		return insertSeedJob(t, store, seedJobRow{
			WorkspaceID: wsID,
			Status:      jobs.StatusSucceeded,
			CreatedAt:   oldTime,
			UpdatedAt:   oldTime,
		})
	}
	seedOldCleared := func() string {
		return insertSeedJob(t, store, seedJobRow{
			WorkspaceID: wsID,
			Status:      jobs.StatusFailed,
			CreatedAt:   oldTime,
			UpdatedAt:   oldTime,
			ClearedAt:   &oldTime,
		})
	}

	// 1. Sync connections (CalDAV/CardDAV/Google) — FK REFERENCES jobs(id) ON DELETE SET NULL.
	syncConnSuccJob := seedOldSucceeded()
	syncConnClearedJob := seedOldCleared()
	for _, tc := range []struct {
		id    string
		jobID sql.NullString
	}{
		{"scon_dav_succ", sql.NullString{String: syncConnSuccJob, Valid: true}},
		{"scon_dav_cleared", sql.NullString{String: syncConnClearedJob, Valid: true}},
		// NULL job_id row ensures NULLs never block pruning unreferenced jobs.
		{"scon_dav_null", sql.NullString{}},
	} {
		if _, err := store.Writer().ExecContext(ctx, `
			INSERT INTO sync_connections (id, workspace_id, kind, state, job_id)
			VALUES (?, ?, 'caldav', 'ready', ?)`,
			tc.id, wsID, tc.jobID,
		); err != nil {
			t.Fatalf("insert sync_connection %s: %v", tc.id, err)
		}
	}

	// 2. Calendar subscriptions (backed by sync_connections.job_id).
	calSubSuccJob := seedOldSucceeded()
	calSubClearedJob := seedOldCleared()
	for _, tc := range []struct {
		id    string
		jobID string
	}{
		{"scon_ics_succ", calSubSuccJob},
		{"scon_ics_cleared", calSubClearedJob},
	} {
		if _, err := store.Writer().ExecContext(ctx, `
			INSERT INTO sync_connections (id, workspace_id, kind, state, job_id)
			VALUES (?, ?, 'ics_feed', 'ready', ?)`,
			tc.id, wsID, tc.jobID,
		); err != nil {
			t.Fatalf("insert calendar subscription sync_connection %s: %v", tc.id, err)
		}
		if _, err := store.Writer().ExecContext(ctx, `
			INSERT INTO calendar_subscriptions (connection_id, origin, source_cipher)
			VALUES (?, 'https://calendar.example.test', 'cipher')`,
			tc.id,
		); err != nil {
			t.Fatalf("insert calendar_subscription %s: %v", tc.id, err)
		}
	}

	// 3. Mail account sync state (stored job_id without FK).
	mailSyncSuccJob := seedOldSucceeded()
	mailSyncClearedJob := seedOldCleared()
	for _, tc := range []struct {
		acctID string
		jobID  sql.NullString
	}{
		{"macct_succ", sql.NullString{String: mailSyncSuccJob, Valid: true}},
		{"macct_cleared", sql.NullString{String: mailSyncClearedJob, Valid: true}},
		{"macct_null", sql.NullString{}},
	} {
		if _, err := store.Writer().ExecContext(ctx, `
			INSERT INTO mail_accounts (
				id, workspace_id, name, email, imap_host, imap_port, imap_security, imap_username,
				created_at, updated_at
			) VALUES (?, ?, 'Mail', ? || '@example.test', 'imap.example.test', 993, 'tls', 'user', ?, ?)`,
			tc.acctID, wsID, tc.acctID, nowStr, nowStr,
		); err != nil {
			t.Fatalf("insert mail_account %s: %v", tc.acctID, err)
		}
		if _, err := store.Writer().ExecContext(ctx, `
			INSERT INTO mail_account_sync_state (mail_account_id, workspace_id, job_id, updated_at)
			VALUES (?, ?, ?, ?)`,
			tc.acctID, wsID, tc.jobID, nowStr,
		); err != nil {
			t.Fatalf("insert mail_account_sync_state %s: %v", tc.acctID, err)
		}
	}

	// 4. Backup runs (stored job_id without FK).
	backupSuccJob := insertSeedJob(t, store, seedJobRow{
		Pool:      jobs.PoolMaintenance,
		Status:    jobs.StatusSucceeded,
		CreatedAt: oldTime,
		UpdatedAt: oldTime,
	})
	backupClearedJob := insertSeedJob(t, store, seedJobRow{
		Pool:      jobs.PoolMaintenance,
		Status:    jobs.StatusFailed,
		CreatedAt: oldTime,
		UpdatedAt: oldTime,
		ClearedAt: &oldTime,
	})
	for _, tc := range []struct {
		runID  string
		status string
		jobID  sql.NullString
	}{
		{"brun_succ", "succeeded", sql.NullString{String: backupSuccJob, Valid: true}},
		{"brun_cleared", "failed", sql.NullString{String: backupClearedJob, Valid: true}},
		{"brun_null", "succeeded", sql.NullString{}},
	} {
		if err := store.WriteQueries().InsertBackupRun(ctx, sqlcgen.InsertBackupRunParams{
			ID:         tc.runID,
			Kind:       "scheduled",
			Status:     tc.status,
			JobID:      tc.jobID,
			StartedAt:  oldTime.Format(jobs.TimestampFormat),
			FinishedAt: oldTime.Format(jobs.TimestampFormat),
		}); err != nil {
			t.Fatalf("InsertBackupRun %s: %v", tc.runID, err)
		}
	}

	// 5. Unreferenced old jobs in the same run must be pruned cleanly.
	unreferencedSucc := seedOldSucceeded()
	unreferencedCleared := seedOldCleared()

	// Run 1: advance 24h so maintenance.prune_jobs executes.
	fc.Advance(jobs.DailyPruningInterval)
	waitPruneJobsSucceeded(t, updates)

	// Unreferenced old jobs were pruned.
	assertJobPruned(t, mgr, unreferencedSucc, "unreferenced old succeeded")
	assertJobPruned(t, mgr, unreferencedCleared, "unreferenced old cleared")

	// All referenced old jobs remain intact.
	referenced := []struct {
		id    string
		label string
	}{
		{syncConnSuccJob, "sync_connections succeeded"},
		{syncConnClearedJob, "sync_connections cleared"},
		{calSubSuccJob, "calendar_subscriptions succeeded"},
		{calSubClearedJob, "calendar_subscriptions cleared"},
		{mailSyncSuccJob, "mail_account_sync_state succeeded"},
		{mailSyncClearedJob, "mail_account_sync_state cleared"},
		{backupSuccJob, "backup_runs succeeded"},
		{backupClearedJob, "backup_runs cleared"},
	}
	for _, ref := range referenced {
		assertJobExists(t, mgr, ref.id, ref.label)
	}

	// Verify sync_connections.job_id pointers were not nulled out by FK ON DELETE SET NULL.
	for _, tc := range []struct {
		connID string
		want   string
	}{
		{"scon_dav_succ", syncConnSuccJob},
		{"scon_dav_cleared", syncConnClearedJob},
		{"scon_ics_succ", calSubSuccJob},
		{"scon_ics_cleared", calSubClearedJob},
	} {
		var got sql.NullString
		if err := store.Reader().QueryRowContext(ctx, `SELECT job_id FROM sync_connections WHERE id = ?`, tc.connID).Scan(&got); err != nil {
			t.Fatalf("select sync_connections(%s): %v", tc.connID, err)
		}
		if !got.Valid || got.String != tc.want {
			t.Fatalf("sync_connections(%s).job_id = %+v, want %q", tc.connID, got, tc.want)
		}
	}

	// Clear all pointers and verify the next daily prune removes every formerly-referenced old job.
	for _, stmt := range []string{
		`UPDATE sync_connections SET job_id = NULL`,
		`UPDATE mail_account_sync_state SET job_id = NULL`,
		`UPDATE backup_runs SET job_id = NULL`,
	} {
		if _, err := store.Writer().ExecContext(ctx, stmt); err != nil {
			t.Fatalf("exec %q: %v", stmt, err)
		}
	}

	fc.Advance(jobs.DailyPruningInterval)
	waitPruneJobsSucceeded(t, updates)

	for _, ref := range referenced {
		assertJobPruned(t, mgr, ref.id, ref.label+" after reference removed")
	}
}
