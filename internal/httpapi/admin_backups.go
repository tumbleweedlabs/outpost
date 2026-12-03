package httpapi

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/backup"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const adminBackupsPath = "/api/v1/admin/backups"

// AdminBackupScheduledRun summarizes the most recent scheduled backup run.
type AdminBackupScheduledRun struct {
	ID          string    `json:"id" doc:"Type-prefixed UUIDv7 backup run identifier (bak_...)."`
	Status      string    `json:"status" enum:"succeeded,failed" doc:"Outcome of the scheduled backup run."`
	ArchiveName string    `json:"archive_name,omitempty" doc:"Archive filename written on server disk when the run succeeded."`
	SizeBytes   int64     `json:"size_bytes" minimum:"0" doc:"Archive size in bytes (0 when failed)."`
	Error       string    `json:"error,omitempty" doc:"Failure summary when status is failed."`
	PrunedCount int       `json:"pruned_count" minimum:"0" doc:"Number of older backups removed by pruning after this run."`
	StartedAt   time.Time `json:"started_at" doc:"Timestamp when the run started (UTC RFC 3339)."`
	FinishedAt  time.Time `json:"finished_at" doc:"Timestamp when the run finished (UTC RFC 3339)."`
}

// AdminBackupSchedule reports the read-only infrastructure schedule and
// retention settings together with the next and last scheduled run state.
type AdminBackupSchedule struct {
	Enabled                bool                     `json:"enabled" doc:"True when automatic scheduled backups are enabled."`
	IntervalHours          int                      `json:"interval_hours" minimum:"1" doc:"Hours between automatic scheduled backups (default 24)."`
	KeepScheduled          int                      `json:"keep_scheduled" minimum:"1" doc:"Newest scheduled backups kept by automatic pruning (default 7)."`
	KeepPreMigration       int                      `json:"keep_pre_migration" minimum:"1" doc:"Newest pre-migration copies kept by automatic pruning (default 5)."`
	BackupDir              string                   `json:"backup_dir" doc:"Server filesystem directory where backup archives are written."`
	EnabledSource          string                   `json:"enabled_source" enum:"env,toml,default" doc:"Configuration layer supplying backup.schedule_enabled."`
	IntervalHoursSource    string                   `json:"interval_hours_source" enum:"env,toml,default" doc:"Configuration layer supplying backup.schedule_interval_hours."`
	KeepScheduledSource    string                   `json:"keep_scheduled_source" enum:"env,toml,default" doc:"Configuration layer supplying backup.keep_scheduled."`
	KeepPreMigrationSource string                   `json:"keep_pre_migration_source" enum:"env,toml,default" doc:"Configuration layer supplying backup.keep_pre_migration."`
	NextRunAt              *time.Time               `json:"next_run_at,omitempty" doc:"Next scheduled backup run timestamp (UTC RFC 3339) when scheduled backups are enabled."`
	LastScheduledRun       *AdminBackupScheduledRun `json:"last_scheduled_run,omitempty" doc:"Most recently recorded scheduled backup run result, omitted if none has run yet."`
}

// AdminBackupItem describes one database backup archive on server disk or one
// recorded failed backup job run. Never includes database bytes.
type AdminBackupItem struct {
	ID             string    `json:"id" doc:"Type-prefixed UUIDv7 backup identifier (bak_...)."`
	Archive        string    `json:"archive" doc:"Archive filename on server disk, or run label for a failed run with no archive."`
	Kind           string    `json:"kind" enum:"scheduled,manual,pre-migration" doc:"Backup category."`
	Status         string    `json:"status" enum:"succeeded,failed" doc:"Whether the archive or backup run succeeded or failed."`
	SizeBytes      int64     `json:"size_bytes" minimum:"0" doc:"Archive size in bytes on disk (0 for failed runs without an archive)."`
	CreatedAt      time.Time `json:"created_at" doc:"Backup or run timestamp (UTC RFC 3339)."`
	OutpostVersion string    `json:"outpost_version,omitempty" doc:"Outpost version recorded in the archive manifest."`
	SchemaVersion  int64     `json:"schema_version,omitempty" doc:"Database schema version recorded in the archive or pre-migration snapshot."`
	DatabaseSHA256 string    `json:"database_sha256,omitempty" doc:"SHA-256 hex digest of the database snapshot inside the archive."`
	Detail         string    `json:"detail,omitempty" doc:"Failure summary or manifest error when status is failed."`
	JobID          string    `json:"job_id,omitempty" doc:"Background job ID when produced by a scheduled or Admin-triggered job."`
	OnDisk         bool      `json:"on_disk" doc:"True when the archive file is currently present in the backups directory."`
}

// AdminBackupsListResponseBody is the payload of GET /api/v1/admin/backups.
type AdminBackupsListResponseBody struct {
	Schedule   AdminBackupSchedule `json:"schedule" doc:"Read-only infrastructure backup schedule, retention settings, and last scheduled run state."`
	Items      []AdminBackupItem   `json:"items" nullable:"false" doc:"Backup archives on disk and recorded failed runs, newest first."`
	NextCursor *string             `json:"next_cursor" doc:"Opaque cursor for fetching the next page, or null when no more items exist."`
	HasMore    bool                `json:"has_more" doc:"True when additional backup entries exist beyond this page."`
}

// AdminBackupTriggerResponse is the 202 Accepted payload of POST /api/v1/admin/backups.
type AdminBackupTriggerResponse struct {
	JobID     string    `json:"job_id" doc:"Type-prefixed UUIDv7 identifier of the enqueued backup job (job_...)."`
	Kind      string    `json:"kind" enum:"manual" doc:"Backup kind being created."`
	Status    string    `json:"status" enum:"queued,running,succeeded,failed,cancelled" doc:"Current status of the backup job."`
	CreatedAt time.Time `json:"created_at" doc:"Timestamp when the backup job was enqueued (UTC RFC 3339)."`
}

type listAdminBackupsInput struct {
	Cursor string `query:"cursor" required:"false" doc:"Opaque keyset pagination cursor from a previous response."`
	Limit  int    `query:"limit" default:"50" minimum:"1" maximum:"200" doc:"Maximum number of backup items to return (default 50, max 200)."`
	Kind   string `query:"kind" required:"false" enum:"scheduled,manual,pre-migration" doc:"Optional filter by backup kind."`
}

type listAdminBackupsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         AdminBackupsListResponseBody
}

type getAdminBackupOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         AdminBackupItem
}

type createAdminBackupInput struct {
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key, retained for 24 hours."`
}

type createAdminBackupOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         AdminBackupTriggerResponse
}

// registerAdminBackups mounts Admin Backups routes: listing archives and run
// results, inspecting one backup's metadata by typed ID, and triggering an
// immediate disk-only manual backup job. No endpoint returns database bytes.
func registerAdminBackups(_ chi.Router, _, adminAPI, _ huma.API, deps Dependencies) {
	listOp := accountOperation("listAdminBackups", http.MethodGet, adminBackupsPath, "List database backups and scheduled backup status", adminTag)
	listOp.Description = "Returns read-only backup schedule and retention settings, the last scheduled run outcome, and a keyset-paginated list of scheduled, manual, and pre-migration backups on server disk plus recorded failed runs. Never returns database bytes."
	listOp.Errors = []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusUnprocessableEntity, http.StatusServiceUnavailable}
	huma.Register(adminAPI, listOp, func(ctx context.Context, input *listAdminBackupsInput) (*listAdminBackupsOutput, error) {
		store, cfg, err := availableBackupDeps(ctx, deps)
		if err != nil {
			return nil, err
		}

		limit, err := pagination.NormalizeLimit(input.Limit)
		if err != nil {
			return nil, NewProblem(http.StatusUnprocessableEntity, "invalid_limit", err.Error())
		}
		var cursor *pagination.Cursor
		if strings.TrimSpace(input.Cursor) != "" {
			decoded, err := pagination.DecodeCursor(input.Cursor)
			if err != nil {
				return nil, NewProblem(http.StatusUnprocessableEntity, "invalid_cursor", "invalid pagination cursor")
			}
			cursor = &decoded
		}

		var filterKind backup.Kind
		if k := strings.TrimSpace(input.Kind); k != "" {
			filterKind = backup.Kind(k)
		}

		items, err := collectAdminBackupItems(ctx, cfg.DataDir, store, filterKind)
		if err != nil {
			return nil, logBackupInternalError(ctx, deps.Logger, "failed to list backups", err)
		}

		if cursor != nil {
			filtered := items[:0]
			for _, item := range items {
				ts := db.FormatTime(item.CreatedAt)
				if ts < cursor.Timestamp || (ts == cursor.Timestamp && item.ID < cursor.ID) {
					filtered = append(filtered, item)
				}
			}
			items = filtered
		}

		page, err := pagination.BuildPage(items, limit, func(item AdminBackupItem) pagination.Cursor {
			return pagination.Cursor{
				Timestamp: db.FormatTime(item.CreatedAt),
				ID:        item.ID,
			}
		})
		if err != nil {
			return nil, logBackupInternalError(ctx, deps.Logger, "failed to paginate backups", err)
		}

		schedule, err := buildAdminBackupSchedule(ctx, cfg, store)
		if err != nil {
			return nil, logBackupInternalError(ctx, deps.Logger, "failed to load backup schedule", err)
		}

		return &listAdminBackupsOutput{
			CacheControl: "no-store",
			Body: AdminBackupsListResponseBody{
				Schedule:   schedule,
				Items:      page.Items,
				NextCursor: page.NextCursor,
				HasMore:    page.HasMore,
			},
		}, nil
	})

	getOp := accountOperation("getAdminBackup", http.MethodGet, adminBackupsPath+"/{id}", "Inspect one database backup's metadata", adminTag)
	getOp.Description = "Returns metadata for one backup archive or recorded run by its typed bak_... identifier without returning database bytes."
	getOp.Errors = []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusServiceUnavailable}
	huma.Register(adminAPI, getOp, func(ctx context.Context, input *resourceIDInput) (*getAdminBackupOutput, error) {
		store, cfg, err := availableBackupDeps(ctx, deps)
		if err != nil {
			return nil, err
		}
		if !id.IsValid(id.PrefixBackup, input.ID) {
			return nil, NewProblem(http.StatusNotFound, "not_found", "backup not found")
		}

		items, err := collectAdminBackupItems(ctx, cfg.DataDir, store, "")
		if err != nil {
			return nil, logBackupInternalError(ctx, deps.Logger, "failed to inspect backup", err)
		}
		for _, item := range items {
			if item.ID == input.ID {
				return &getAdminBackupOutput{
					CacheControl: "no-store",
					Body:         item,
				}, nil
			}
		}

		// Fall back to persisted backup_runs so pruned historical run records
		// remain inspectable by ID without returning database bytes.
		run, found, err := backup.GetRun(ctx, store, input.ID)
		if err != nil {
			return nil, logBackupInternalError(ctx, deps.Logger, "failed to load backup run", err)
		}
		if !found {
			return nil, NewProblem(http.StatusNotFound, "not_found", "backup not found")
		}
		return &getAdminBackupOutput{
			CacheControl: "no-store",
			Body:         adminBackupItemFromRun(run, false),
		}, nil
	})

	createOp := accountOperation("createAdminBackup", http.MethodPost, adminBackupsPath, "Trigger an immediate manual database backup", adminTag)
	createOp.Description = "Enqueues a background maintenance job that writes a verified manual database backup archive to server disk and records an audit entry. Accepts an optional UUID Idempotency-Key header for safe retries. Never returns database bytes."
	createOp.DefaultStatus = http.StatusAccepted
	createOp.Errors = []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusUnprocessableEntity, http.StatusServiceUnavailable}
	createOp.Middlewares = huma.Middlewares{transactionalCreation(deps, true, false)}
	huma.Register(adminAPI, createOp, func(ctx context.Context, _ *createAdminBackupInput) (*createAdminBackupOutput, error) {
		_, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		var mgr *jobs.Manager
		if deps.Jobs != nil {
			mgr = deps.Jobs()
		}
		if mgr == nil {
			return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "job runner unavailable")
		}
		q := creationQueries(ctx)
		if q == nil {
			return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "storage unavailable")
		}

		payloadBytes, err := json.Marshal(backup.ManualJobPayload{
			ActorUserID: p.UserID,
			ClientIP:    ClientInfoFromContext(ctx).IP,
		})
		if err != nil {
			return nil, logBackupInternalError(ctx, deps.Logger, "failed to encode manual backup payload", err)
		}

		job, err := mgr.EnqueueTx(ctx, q, jobs.EnqueueInput{
			Pool:        jobs.PoolMaintenance,
			Kind:        backup.JobKindManual,
			Payload:     payloadBytes,
			MaxAttempts: 1,
		})
		if err != nil {
			return nil, logBackupInternalError(ctx, deps.Logger, "failed to enqueue manual backup job", err)
		}

		return &createAdminBackupOutput{
			CacheControl: "no-store",
			Body: AdminBackupTriggerResponse{
				JobID:     job.ID,
				Kind:      string(backup.KindManual),
				Status:    string(job.Status),
				CreatedAt: job.CreatedAt,
			},
		}, nil
	})
}

func availableBackupDeps(ctx context.Context, deps Dependencies) (*db.Store, *config.Config, error) {
	var store *db.Store
	if deps.Store != nil {
		store = deps.Store()
	}
	var cfg *config.Config
	if deps.Config != nil {
		cfg = deps.Config()
	}
	if store == nil || cfg == nil {
		p := NewProblem(http.StatusServiceUnavailable, "service_unavailable", "backup service unavailable")
		p.RequestID = logging.RequestIDFromContext(ctx)
		return nil, nil, p
	}
	return store, cfg, nil
}

func logBackupInternalError(ctx context.Context, logger *slog.Logger, msg string, err error) *Problem {
	if logger != nil {
		logging.FromContext(ctx, logger).ErrorContext(ctx, msg, "error", err)
	}
	p := NewProblem(http.StatusInternalServerError, "internal_error", msg)
	p.RequestID = logging.RequestIDFromContext(ctx)
	return p
}

func buildAdminBackupSchedule(ctx context.Context, cfg *config.Config, store *db.Store) (AdminBackupSchedule, error) {
	sched := AdminBackupSchedule{
		Enabled:                cfg.Backup.ScheduleEnabled,
		IntervalHours:          cfg.Backup.ScheduleIntervalHours,
		KeepScheduled:          cfg.Backup.KeepScheduled,
		KeepPreMigration:       cfg.Backup.KeepPreMigration,
		BackupDir:              backup.Dir(cfg.DataDir),
		EnabledSource:          backupSettingSource(cfg, config.BackupScheduleEnabledKey),
		IntervalHoursSource:    backupSettingSource(cfg, config.BackupScheduleIntervalHoursKey),
		KeepScheduledSource:    backupSettingSource(cfg, config.BackupKeepScheduledKey),
		KeepPreMigrationSource: backupSettingSource(cfg, config.BackupKeepPreMigrationKey),
	}

	if cfg.Backup.ScheduleEnabled {
		nextAt, err := backup.NextScheduledRunAt(ctx, store)
		if err != nil {
			return AdminBackupSchedule{}, err
		}
		sched.NextRunAt = nextAt
	}

	last, ok, err := backup.LastScheduledRun(ctx, store)
	if err != nil {
		return AdminBackupSchedule{}, err
	}
	if ok {
		sched.LastScheduledRun = &AdminBackupScheduledRun{
			ID:          last.ID,
			Status:      string(last.Status),
			ArchiveName: last.ArchiveName,
			SizeBytes:   last.SizeBytes,
			Error:       last.Error,
			PrunedCount: last.PrunedCount,
			StartedAt:   last.StartedAt,
			FinishedAt:  last.FinishedAt,
		}
	}
	return sched, nil
}

func backupSettingSource(cfg *config.Config, key string) string {
	if s, ok := cfg.Setting(key); ok {
		switch s.Source {
		case config.SourceEnv, config.SourceTOML, config.SourceDefault:
			return string(s.Source)
		}
	}
	return string(config.SourceDefault)
}

type archiveKey struct {
	kind backup.Kind
	name string
}

func collectAdminBackupItems(ctx context.Context, dataDir string, store *db.Store, filterKind backup.Kind) ([]AdminBackupItem, error) {
	var kinds []backup.Kind
	if filterKind != "" {
		kinds = []backup.Kind{filterKind}
	}
	entries, err := backup.List(dataDir, kinds...)
	if err != nil {
		return nil, err
	}
	runs, err := backup.ListRuns(ctx, store, 0)
	if err != nil {
		return nil, err
	}

	runsByArchive := make(map[archiveKey]backup.RunRecord, len(runs))
	var failedRunsWithoutArchive []backup.RunRecord
	for _, run := range runs {
		if filterKind != "" && run.Kind != filterKind {
			continue
		}
		if run.ArchiveName != "" {
			key := archiveKey{kind: run.Kind, name: run.ArchiveName}
			if _, exists := runsByArchive[key]; !exists {
				runsByArchive[key] = run
			}
			continue
		}
		if run.Status == backup.RunStatusFailed {
			failedRunsWithoutArchive = append(failedRunsWithoutArchive, run)
		}
	}

	items := make([]AdminBackupItem, 0, len(entries)+len(failedRunsWithoutArchive))
	seenOnDisk := make(map[archiveKey]bool, len(entries))
	for _, entry := range entries {
		key := archiveKey{kind: entry.Kind, name: entry.Name}
		seenOnDisk[key] = true
		item := AdminBackupItem{
			ID:             backup.EntryID(entry),
			Archive:        entry.Name,
			Kind:           string(entry.Kind),
			Status:         string(backup.RunStatusSucceeded),
			SizeBytes:      entry.SizeBytes,
			CreatedAt:      entry.CreatedAt.UTC(),
			OutpostVersion: entry.OutpostVersion,
			SchemaVersion:  entry.SchemaVersion,
			DatabaseSHA256: entry.DatabaseSHA256,
			OnDisk:         true,
		}
		if run, ok := runsByArchive[key]; ok {
			item.ID = run.ID
			item.JobID = run.JobID
			if run.Status == backup.RunStatusFailed {
				item.Status = string(backup.RunStatusFailed)
				item.Detail = run.Error
			}
		}
		if entry.ManifestError != "" {
			item.Status = string(backup.RunStatusFailed)
			item.Detail = entry.ManifestError
		}
		items = append(items, item)
	}

	for _, run := range failedRunsWithoutArchive {
		items = append(items, adminBackupItemFromRun(run, false))
	}
	for key, run := range runsByArchive {
		if run.Status == backup.RunStatusFailed && !seenOnDisk[key] {
			items = append(items, adminBackupItemFromRun(run, false))
		}
	}

	slices.SortFunc(items, func(a, b AdminBackupItem) int {
		if c := cmp.Compare(db.FormatTime(b.CreatedAt), db.FormatTime(a.CreatedAt)); c != 0 {
			return c
		}
		return cmp.Compare(b.ID, a.ID)
	})
	return items, nil
}

func adminBackupItemFromRun(run backup.RunRecord, onDisk bool) AdminBackupItem {
	archive := run.ArchiveName
	if archive == "" {
		archive = fmt.Sprintf("%s-run-%s", run.Kind, run.FinishedAt.UTC().Format("20060102T150405Z"))
	}
	return AdminBackupItem{
		ID:             run.ID,
		Archive:        archive,
		Kind:           string(run.Kind),
		Status:         string(run.Status),
		SizeBytes:      run.SizeBytes,
		CreatedAt:      run.FinishedAt.UTC(),
		OutpostVersion: run.OutpostVersion,
		SchemaVersion:  run.SchemaVersion,
		DatabaseSHA256: run.DatabaseSHA256,
		Detail:         run.Error,
		JobID:          run.JobID,
		OnDisk:         onDisk,
	}
}
