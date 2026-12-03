package backup

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

const (
	// JobKindScheduled is the periodic maintenance job that writes a scheduled
	// database backup archive and prunes older scheduled and pre-migration copies.
	JobKindScheduled = "maintenance.scheduled_backup"

	// JobKindManual is the maintenance job enqueued by the Admin "Back up now"
	// action to write a verified manual archive to disk and record an audit entry.
	JobKindManual = "maintenance.manual_backup"

	// JobKindPrunePreMigration prunes old pre-migration snapshots daily when
	// scheduled backups are disabled.
	JobKindPrunePreMigration = "maintenance.prune_pre_migration_backups"

	// ScheduledJobDedupeKey uniquely identifies the active periodic scheduled
	// backup job row in the durable jobs table.
	ScheduledJobDedupeKey = "periodic:" + JobKindScheduled

	// PrunePreMigrationDedupeKey uniquely identifies the active daily
	// pre-migration pruning job when scheduled backups are disabled.
	PrunePreMigrationDedupeKey = "periodic:" + JobKindPrunePreMigration

	// AdminStreamEventBackupUpdated is published on the dedicated Admin SSE
	// stream whenever a scheduled or manual backup job finishes (succeeded or failed).
	AdminStreamEventBackupUpdated = "backup.updated"
)

// ManualJobPayload is the durable JSON payload for a JobKindManual job.
type ManualJobPayload struct {
	ActorUserID string `json:"actor_user_id"`
	ClientIP    string `json:"client_ip,omitempty"`
}

// ChangeEvent notifies connected Admin UI clients that a backup job completed.
type ChangeEvent struct {
	RunID       string    `json:"run_id,omitempty"`
	JobID       string    `json:"job_id,omitempty"`
	Kind        Kind      `json:"kind"`
	Status      RunStatus `json:"status"`
	ArchiveName string    `json:"archive_name,omitempty"`
	Error       string    `json:"error,omitempty"`
	FinishedAt  time.Time `json:"finished_at"`
}

// SchedulerOptions configures backup job registration on a jobs.Manager.
type SchedulerOptions struct {
	Store    *db.Store
	Jobs     *jobs.Manager
	Clock    clock.Clock
	Config   func() *config.Config
	Logger   *slog.Logger
	OnChange func(ChangeEvent)

	// CreateFunc optionally overrides Create (defaults to Create).
	CreateFunc func(ctx context.Context, opts CreateOptions) (CreateResult, error)
	// PruneFunc optionally overrides Prune (defaults to Prune).
	PruneFunc func(dataDir string, opts PruneOptions) (PruneResult, error)
}

// RegisterJobs registers the scheduled backup, manual backup, and pre-migration
// pruning job handlers on opts.Jobs, wires failure recording, and schedules the
// periodic job according to the resolved infrastructure BackupSettings.
func RegisterJobs(ctx context.Context, opts SchedulerOptions) error {
	if opts.Store == nil {
		return errors.New("backup: db store is required")
	}
	if opts.Jobs == nil {
		return errors.New("backup: jobs manager is required")
	}
	if opts.Config == nil {
		return errors.New("backup: config provider is required")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	createFn := opts.CreateFunc
	if createFn == nil {
		createFn = Create
	}
	pruneFn := opts.PruneFunc
	if pruneFn == nil {
		pruneFn = Prune
	}
	notify := func(ev ChangeEvent) {
		if opts.OnChange != nil {
			opts.OnChange(ev)
		}
	}

	if err := opts.Jobs.Register(JobKindScheduled, jobs.PoolMaintenance, func(jctx context.Context, rc jobs.RunContext) error {
		cfg := opts.Config()
		if cfg == nil {
			return jobs.Permanent(errors.New("backup: configuration unavailable"))
		}
		if !cfg.Backup.ScheduleEnabled {
			logger.InfoContext(jctx, "scheduled backups are disabled; skipping scheduled backup job", "job_id", rc.Job.ID)
			return nil
		}

		startedAt := clk.Now().UTC()
		res, err := createFn(jctx, CreateOptions{
			DataDir: cfg.DataDir,
			DBPath:  opts.Store.DBPath(),
			Kind:    KindScheduled,
			Clock:   clk,
		})
		if err != nil {
			if jctx.Err() != nil {
				return err
			}
			// Keep pre-migration retention enforced even when creating a new scheduled archive fails.
			_, _ = pruneFn(cfg.DataDir, PruneOptions{
				KeepPreMigration: cfg.Backup.KeepPreMigration,
			})
			return jobs.Permanent(fmt.Errorf("create scheduled backup: %w", err))
		}

		pruneRes, pruneErr := pruneFn(cfg.DataDir, PruneOptions{
			KeepScheduled:    cfg.Backup.KeepScheduled,
			KeepPreMigration: cfg.Backup.KeepPreMigration,
		})
		finishedAt := clk.Now().UTC()
		if pruneErr != nil {
			// Record the audit entry for the archive that was written before
			// reporting the pruning failure so the Admin sees both facts.
			if auditParams, aerr := NewAuditLogParams(res, "system", "backup_scheduler", "", finishedAt); aerr == nil {
				_ = opts.Store.WriteTx(jctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
					return q.InsertAuditLog(txCtx, auditParams)
				})
			}
			if jctx.Err() != nil {
				return pruneErr
			}
			return jobs.Permanent(&pruneFailureError{
				res: res,
				err: fmt.Errorf("prune backups: %w", pruneErr),
			})
		}

		runID, err := id.New(id.PrefixBackup)
		if err != nil {
			return fmt.Errorf("generate backup run id: %w", err)
		}
		auditParams, err := NewAuditLogParams(res, "system", "backup_scheduler", "", finishedAt)
		if err != nil {
			return fmt.Errorf("prepare scheduled backup audit entry: %w", err)
		}
		progressBytes, _ := json.Marshal(map[string]any{
			"run_id":       runID,
			"archive_name": res.Entry.Name,
			"size_bytes":   res.Entry.SizeBytes,
			"pruned_count": len(pruneRes.Deleted),
		})

		if err := opts.Store.WriteTx(jctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
			if err := q.InsertBackupRun(txCtx, sqlcgen.InsertBackupRunParams{
				ID:             runID,
				Kind:           string(KindScheduled),
				Status:         string(RunStatusSucceeded),
				JobID:          nullText(rc.Job.ID),
				ArchiveName:    nullText(res.Entry.Name),
				SizeBytes:      res.Entry.SizeBytes,
				OutpostVersion: nullText(res.Manifest.OutpostVersion),
				SchemaVersion:  res.Manifest.SchemaVersion,
				DatabaseSha256: nullText(res.Manifest.DatabaseSHA256),
				PrunedCount:    int64(len(pruneRes.Deleted)),
				StartedAt:      db.FormatTime(startedAt),
				FinishedAt:     db.FormatTime(finishedAt),
			}); err != nil {
				return fmt.Errorf("record scheduled backup run: %w", err)
			}
			if err := q.PruneOldBackupRuns(txCtx, maxStoredBackupRuns); err != nil {
				return fmt.Errorf("prune old backup run records: %w", err)
			}
			if err := q.InsertAuditLog(txCtx, auditParams); err != nil {
				return fmt.Errorf("record scheduled backup audit entry: %w", err)
			}
			if err := rc.CompleteTx(txCtx, q, progressBytes); err != nil {
				return err
			}
			db.AfterCommit(txCtx, func() {
				notify(ChangeEvent{
					RunID:       runID,
					JobID:       rc.Job.ID,
					Kind:        KindScheduled,
					Status:      RunStatusSucceeded,
					ArchiveName: res.Entry.Name,
					FinishedAt:  finishedAt,
				})
			})
			return nil
		}); err != nil {
			return err
		}

		logger.InfoContext(jctx, "scheduled backup completed",
			"run_id", runID,
			"job_id", rc.Job.ID,
			"archive", res.Entry.Name,
			"size_bytes", res.Entry.SizeBytes,
			"pruned", len(pruneRes.Deleted),
		)
		return nil
	}); err != nil {
		return err
	}

	if err := opts.Jobs.RegisterOnFailed(JobKindScheduled, func(fctx context.Context, q *sqlcgen.Queries, job jobs.Job, cause error) error {
		return recordFailedRunTx(fctx, q, clk, logger, notify, KindScheduled, job, cause)
	}); err != nil {
		return err
	}

	if err := opts.Jobs.Register(JobKindManual, jobs.PoolMaintenance, func(jctx context.Context, rc jobs.RunContext) error {
		cfg := opts.Config()
		if cfg == nil {
			return jobs.Permanent(errors.New("backup: configuration unavailable"))
		}

		var payload ManualJobPayload
		if len(rc.Job.Payload) > 0 {
			_ = json.Unmarshal(rc.Job.Payload, &payload)
		}

		startedAt := clk.Now().UTC()
		res, err := createFn(jctx, CreateOptions{
			DataDir: cfg.DataDir,
			DBPath:  opts.Store.DBPath(),
			Kind:    KindManual,
			Clock:   clk,
		})
		if err != nil {
			if jctx.Err() != nil {
				return err
			}
			return jobs.Permanent(fmt.Errorf("create manual backup: %w", err))
		}
		finishedAt := clk.Now().UTC()

		actorType := "user"
		actorID := payload.ActorUserID
		if actorID == "" {
			actorType = "system"
			actorID = "admin"
		}
		runID, err := id.New(id.PrefixBackup)
		if err != nil {
			return fmt.Errorf("generate backup run id: %w", err)
		}
		auditParams, err := NewAuditLogParams(res, actorType, actorID, payload.ClientIP, finishedAt)
		if err != nil {
			return fmt.Errorf("prepare manual backup audit entry: %w", err)
		}
		progressBytes, _ := json.Marshal(map[string]any{
			"run_id":       runID,
			"archive_name": res.Entry.Name,
			"size_bytes":   res.Entry.SizeBytes,
		})

		if err := opts.Store.WriteTx(jctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
			if err := q.InsertBackupRun(txCtx, sqlcgen.InsertBackupRunParams{
				ID:             runID,
				Kind:           string(KindManual),
				Status:         string(RunStatusSucceeded),
				JobID:          nullText(rc.Job.ID),
				ArchiveName:    nullText(res.Entry.Name),
				SizeBytes:      res.Entry.SizeBytes,
				OutpostVersion: nullText(res.Manifest.OutpostVersion),
				SchemaVersion:  res.Manifest.SchemaVersion,
				DatabaseSha256: nullText(res.Manifest.DatabaseSHA256),
				StartedAt:      db.FormatTime(startedAt),
				FinishedAt:     db.FormatTime(finishedAt),
			}); err != nil {
				return fmt.Errorf("record manual backup run: %w", err)
			}
			if err := q.PruneOldBackupRuns(txCtx, maxStoredBackupRuns); err != nil {
				return fmt.Errorf("prune old backup run records: %w", err)
			}
			if err := q.InsertAuditLog(txCtx, auditParams); err != nil {
				return fmt.Errorf("record manual backup audit entry: %w", err)
			}
			if err := rc.CompleteTx(txCtx, q, progressBytes); err != nil {
				return err
			}
			db.AfterCommit(txCtx, func() {
				notify(ChangeEvent{
					RunID:       runID,
					JobID:       rc.Job.ID,
					Kind:        KindManual,
					Status:      RunStatusSucceeded,
					ArchiveName: res.Entry.Name,
					FinishedAt:  finishedAt,
				})
			})
			return nil
		}); err != nil {
			return err
		}

		logger.InfoContext(jctx, "manual backup completed",
			"run_id", runID,
			"job_id", rc.Job.ID,
			"archive", res.Entry.Name,
			"size_bytes", res.Entry.SizeBytes,
			"actor_id", actorID,
		)
		return nil
	}); err != nil {
		return err
	}

	if err := opts.Jobs.RegisterOnFailed(JobKindManual, func(fctx context.Context, q *sqlcgen.Queries, job jobs.Job, cause error) error {
		return recordFailedRunTx(fctx, q, clk, logger, notify, KindManual, job, cause)
	}); err != nil {
		return err
	}

	if err := opts.Jobs.Register(JobKindPrunePreMigration, jobs.PoolMaintenance, func(jctx context.Context, _ jobs.RunContext) error {
		cfg := opts.Config()
		if cfg == nil {
			return nil
		}
		res, err := pruneFn(cfg.DataDir, PruneOptions{
			KeepPreMigration: cfg.Backup.KeepPreMigration,
		})
		if err != nil {
			return fmt.Errorf("prune pre-migration backups: %w", err)
		}
		if len(res.Deleted) > 0 {
			logger.InfoContext(jctx, "pruned old pre-migration backups", "deleted", len(res.Deleted))
		}
		return nil
	}); err != nil {
		return err
	}

	cfg := opts.Config()
	if cfg != nil && cfg.Backup.ScheduleEnabled {
		interval := cfg.Backup.ScheduleInterval()
		if err := opts.Store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
			if err := opts.Jobs.CancelQueuedTx(txCtx, q, "", PrunePreMigrationDedupeKey); err != nil {
				return err
			}
			// If an operator shortened backup.schedule_interval_hours across a
			// restart, clamp any queued run_at to now + interval without pushing
			// an already-closer run backwards.
			desired := clk.Now().UTC().Add(interval)
			row, err := q.GetActiveJobByDedupeKey(txCtx, sqlcgen.GetActiveJobByDedupeKeyParams{
				Column1:   "",
				DedupeKey: sql.NullString{String: ScheduledJobDedupeKey, Valid: true},
			})
			if err == nil && jobs.Status(row.Status) == jobs.StatusQueued {
				if existingAt, perr := time.Parse(time.RFC3339Nano, row.RunAt); perr == nil && existingAt.UTC().After(desired) {
					if _, rerr := opts.Jobs.RescheduleQueuedTx(txCtx, q, "", ScheduledJobDedupeKey, desired); rerr != nil && !errors.Is(rerr, jobs.ErrJobBusy) {
						return rerr
					}
				}
			} else if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			return nil
		}); err != nil {
			return fmt.Errorf("backup: prepare scheduled backup job: %w", err)
		}
		return opts.Jobs.SchedulePeriodic(jobs.PeriodicSpec{
			Kind:        JobKindScheduled,
			Pool:        jobs.PoolMaintenance,
			Interval:    interval,
			DedupeKey:   ScheduledJobDedupeKey,
			MaxAttempts: 1,
		})
	}

	// Scheduled backups are turned off: cancel any queued scheduled backup job
	// left from a prior boot and keep daily pre-migration pruning active.
	if err := opts.Store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		return opts.Jobs.CancelQueuedTx(txCtx, q, "", ScheduledJobDedupeKey)
	}); err != nil {
		return fmt.Errorf("backup: cancel scheduled backup job: %w", err)
	}
	return opts.Jobs.SchedulePeriodic(jobs.PeriodicSpec{
		Kind:        JobKindPrunePreMigration,
		Pool:        jobs.PoolMaintenance,
		Interval:    jobs.DailyPruningInterval,
		DedupeKey:   PrunePreMigrationDedupeKey,
		MaxAttempts: 3,
	})
}

// NextScheduledRunAt returns the next queued run timestamp for the periodic
// scheduled backup job, or nil when scheduled backups are disabled or no active
// periodic job exists.
func NextScheduledRunAt(ctx context.Context, store *db.Store) (*time.Time, error) {
	if store == nil {
		return nil, errors.New("backup: db store is required")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	row, err := store.Queries().GetActiveJobByDedupeKey(ctx, sqlcgen.GetActiveJobByDedupeKeyParams{
		Column1:   "",
		DedupeKey: sql.NullString{String: ScheduledJobDedupeKey, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("backup: query next scheduled backup job: %w", err)
	}
	ts, err := time.Parse(time.RFC3339Nano, row.RunAt)
	if err != nil {
		return nil, fmt.Errorf("backup: parse next scheduled run_at %q: %w", row.RunAt, err)
	}
	utc := ts.UTC()
	return &utc, nil
}

type pruneFailureError struct {
	res CreateResult
	err error
}

func (e *pruneFailureError) Error() string { return e.err.Error() }
func (e *pruneFailureError) Unwrap() error { return e.err }

func recordFailedRunTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	clk clock.Clock,
	logger *slog.Logger,
	notify func(ChangeEvent),
	kind Kind,
	job jobs.Job,
	cause error,
) error {
	finishedAt := clk.Now().UTC()
	startedAt := job.UpdatedAt.UTC()
	if startedAt.IsZero() || startedAt.After(finishedAt) {
		startedAt = finishedAt
	}
	runID, err := id.New(id.PrefixBackup)
	if err != nil {
		return fmt.Errorf("generate failed backup run id: %w", err)
	}
	errSummary := SanitizeError(cause)
	params := sqlcgen.InsertBackupRunParams{
		ID:           runID,
		Kind:         string(kind),
		Status:       string(RunStatusFailed),
		JobID:        nullText(job.ID),
		ErrorMessage: nullText(errSummary),
		StartedAt:    db.FormatTime(startedAt),
		FinishedAt:   db.FormatTime(finishedAt),
	}
	var archiveName string
	var pruneFail *pruneFailureError
	if errors.As(cause, &pruneFail) {
		archiveName = pruneFail.res.Entry.Name
		params.ArchiveName = nullText(archiveName)
		params.SizeBytes = pruneFail.res.Entry.SizeBytes
		params.OutpostVersion = nullText(pruneFail.res.Manifest.OutpostVersion)
		params.SchemaVersion = pruneFail.res.Manifest.SchemaVersion
		params.DatabaseSha256 = nullText(pruneFail.res.Manifest.DatabaseSHA256)
	}
	if err := q.InsertBackupRun(ctx, params); err != nil {
		return fmt.Errorf("record failed %s backup run: %w", kind, err)
	}
	if err := q.PruneOldBackupRuns(ctx, maxStoredBackupRuns); err != nil {
		return fmt.Errorf("prune old backup run records: %w", err)
	}
	db.AfterCommit(ctx, func() {
		logger.Error(fmt.Sprintf("%s backup failed", kind),
			"run_id", runID,
			"job_id", job.ID,
			"kind", string(kind),
			"archive", archiveName,
			"error", errSummary,
		)
		notify(ChangeEvent{
			RunID:       runID,
			JobID:       job.ID,
			Kind:        kind,
			Status:      RunStatusFailed,
			ArchiveName: archiveName,
			Error:       errSummary,
			FinishedAt:  finishedAt,
		})
	})
	return nil
}
