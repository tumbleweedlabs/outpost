package jobs

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// KindPruneWorkspaceChanges prunes workspace_changes past the configured
	// retention window (default 30d) while advancing pruned_before_seq atomically.
	KindPruneWorkspaceChanges = "maintenance.prune_workspace_changes"
	// KindPruneIdempotencyKeys prunes expired 24h idempotency_keys records.
	KindPruneIdempotencyKeys = "maintenance.prune_idempotency_keys"
	// KindPruneAuditLogs prunes audit_logs past the configured retention window (default 90d).
	KindPruneAuditLogs = "maintenance.prune_audit_logs"

	DailyPruningInterval = 24 * time.Hour
)

// RegisterMaintenanceJobs registers and schedules the real daily pruning jobs
// for workspace_changes, idempotency_keys, and audit_logs on PoolMaintenance.
func RegisterMaintenanceJobs(
	mgr *Manager,
	store *db.Store,
	syncSvc *wsync.Service,
	clk clock.Clock,
	cfgFn func() *config.Config,
	logger *slog.Logger,
) error {
	if logger == nil {
		logger = slog.Default()
	}

	if err := mgr.Register(KindPruneWorkspaceChanges, PoolMaintenance, func(ctx context.Context, _ RunContext) error {
		retentionDays := 30
		if cfgFn != nil {
			if cfg := cfgFn(); cfg != nil && cfg.SyncChangeLogRetentionDays > 0 {
				retentionDays = cfg.SyncChangeLogRetentionDays
			}
		}
		cutoff := clk.Now().UTC().Add(-time.Duration(retentionDays) * 24 * time.Hour)
		pruned, err := syncSvc.PruneBefore(ctx, cutoff)
		if err != nil {
			return fmt.Errorf("prune workspace_changes: %w", err)
		}
		if pruned > 0 {
			logger.InfoContext(ctx, "pruned expired workspace_changes", "deleted", pruned, "retention_days", retentionDays)
		}
		return nil
	}); err != nil {
		return err
	}

	if err := mgr.Register(KindPruneIdempotencyKeys, PoolMaintenance, func(ctx context.Context, _ RunContext) error {
		nowStr := clk.Now().UTC().Format(TimestampFormat)
		pruned, err := store.WriteQueries().DeleteExpiredIdempotencyKeys(ctx, nowStr)
		if err != nil {
			return fmt.Errorf("prune idempotency_keys: %w", err)
		}
		if pruned > 0 {
			logger.InfoContext(ctx, "pruned expired idempotency_keys", "deleted", pruned)
		}
		return nil
	}); err != nil {
		return err
	}

	if err := mgr.Register(KindPruneAuditLogs, PoolMaintenance, func(ctx context.Context, _ RunContext) error {
		retentionDays := 90
		if cfgFn != nil {
			if cfg := cfgFn(); cfg != nil && cfg.AuditRetentionDays > 0 {
				retentionDays = cfg.AuditRetentionDays
			}
		}
		cutoffStr := clk.Now().UTC().Add(-time.Duration(retentionDays) * 24 * time.Hour).Format(TimestampFormat)
		pruned, err := store.WriteQueries().DeleteAuditLogsBefore(ctx, cutoffStr)
		if err != nil {
			return fmt.Errorf("prune audit_logs: %w", err)
		}
		if pruned > 0 {
			logger.InfoContext(ctx, "pruned expired audit_logs", "deleted", pruned, "retention_days", retentionDays)
		}
		return nil
	}); err != nil {
		return err
	}

	for _, kind := range []string{
		KindPruneWorkspaceChanges,
		KindPruneIdempotencyKeys,
		KindPruneAuditLogs,
	} {
		if err := mgr.SchedulePeriodic(PeriodicSpec{
			Kind:        kind,
			Pool:        PoolMaintenance,
			Interval:    DailyPruningInterval,
			DedupeKey:   "daily:" + kind,
			MaxAttempts: 3,
		}); err != nil {
			return err
		}
	}

	return nil
}
