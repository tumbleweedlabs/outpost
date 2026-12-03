package app

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/backup"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

// registerRestoreReconcileJob registers the post-restore Storage Backend
// reconciliation job and, when the restore_reconcile marker is present in
// dataDir, enqueues it before the worker pools start so every Workspace is
// scanned against the restored index and the marker is cleared on success.
func (i *Instance) registerRestoreReconcileJob(
	ctx context.Context,
	jobsMgr *jobs.Manager,
	driveSvc *drive.Service,
	dataDir string,
) error {
	logger := logging.WithSubsystem(i.logger, "backup")
	if err := jobsMgr.Register(backup.KindRestoreReconcile, jobs.PoolMaintenance, func(jctx context.Context, rc jobs.RunContext) error {
		scanned, err := driveSvc.ReconcileAfterRestore(jctx)
		if err != nil {
			return fmt.Errorf("reconcile storage after restore: %w", err)
		}
		progress, err := json.Marshal(map[string]int{"workspaces_scanned": scanned})
		if err != nil {
			return fmt.Errorf("marshal restore reconcile progress: %w", err)
		}
		if err := rc.UpdateProgress(jctx, progress); err != nil {
			return fmt.Errorf("update restore reconcile progress: %w", err)
		}
		if err := backup.ClearReconcileMarker(dataDir); err != nil {
			return fmt.Errorf("clear restore reconcile marker: %w", err)
		}
		logger.InfoContext(jctx, "completed post-restore Storage Backend reconciliation", "workspaces_scanned", scanned)
		return nil
	}); err != nil {
		return err
	}

	present, err := backup.HasReconcileMarker(dataDir)
	if err != nil {
		return fmt.Errorf("check restore reconcile marker: %w", err)
	}
	if !present {
		return nil
	}
	if _, err := jobsMgr.Enqueue(ctx, jobs.EnqueueInput{
		Pool:        jobs.PoolMaintenance,
		Kind:        backup.KindRestoreReconcile,
		DedupeKey:   backup.KindRestoreReconcile,
		MaxAttempts: jobs.DefaultMaxAttempts,
	}); err != nil {
		return fmt.Errorf("enqueue restore reconcile job: %w", err)
	}
	logger.InfoContext(ctx, "enqueued post-restore Storage Backend reconciliation job")
	return nil
}
