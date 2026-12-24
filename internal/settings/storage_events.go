package settings

import (
	"context"
	"database/sql"
	"errors"
	"slices"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/config"
)

const (
	defaultStorageUsageCoalesceWindow = 150 * time.Millisecond
	storageUsageFlushTimeout          = 5 * time.Second
)

// WorkspaceStorageUsageEvent describes a coalesced per-Workspace storage usage
// and threshold update for delivery over GET /api/v1/events.
type WorkspaceStorageUsageEvent struct {
	WorkspaceID    string
	TotalBytes     int64
	ThresholdBytes int64
	Status         string
}

// QuotaWarningEvent describes a Workspace crossing its 85% or 100% soft
// storage threshold for live delivery over GET /api/v1/events.
type QuotaWarningEvent struct {
	WorkspaceID      string
	ThresholdPercent int
	TotalBytes       int64
	ThresholdBytes   int64
	Status           string
}

// AdminStorageUsageEvent describes a coalesced Instance-wide Admin storage
// usage update for delivery over GET /api/v1/admin/events. All fields are
// strictly privacy-safe aggregates plus opaque affected User IDs.
type AdminStorageUsageEvent struct {
	TotalBytes         int64
	WarningWorkspaces  int
	ExceededWorkspaces int
	UserIDs            []string
	PolicyChanged      bool
}

// NotifyAdminStorageUsageChanged schedules a coalesced Admin storage usage
// snapshot update (for example after deleting a User and their Workspace).
func (s *Service) NotifyAdminStorageUsageChanged() {
	if s == nil || s.onAdminStorageUsageChanged == nil {
		return
	}
	s.coalesceMu.Lock()
	if s.coalesceClosed {
		s.coalesceMu.Unlock()
		return
	}
	s.coalesceAdmin = true
	s.coalesceRetryPending = false
	s.ensureCoalesceTimerLocked()
	s.coalesceMu.Unlock()
}

// Close cancels any pending coalesced storage-usage flush and waits for any
// in-flight flush goroutine to finish before the underlying database closes.
func (s *Service) Close() {
	if s == nil {
		return
	}
	s.coalesceMu.Lock()
	if s.coalesceClosed {
		s.coalesceMu.Unlock()
		return
	}
	s.coalesceClosed = true
	stop := s.coalesceStop
	s.coalesceStop = nil
	s.coalesceScheduled = false
	s.coalescePending = nil
	s.coalesceAll = false
	s.coalesceAdmin = false
	s.coalescePolicyChanged = false
	s.coalesceRetryPending = false
	cancel := s.coalesceCancel
	s.coalesceMu.Unlock()

	if cancel != nil {
		cancel()
	}
	if stop != nil && stop() {
		s.coalesceWG.Done()
	}
	s.coalesceWG.Wait()
}

func (s *Service) scheduleStorageUsageChanged(workspaceID string, policyChanged bool) {
	if s == nil {
		return
	}
	if s.onStorageUsageChanged == nil && s.onAdminStorageUsageChanged == nil {
		return
	}
	s.coalesceMu.Lock()
	if s.coalesceClosed {
		s.coalesceMu.Unlock()
		return
	}
	if workspaceID == "" {
		s.coalesceAll = true
	} else {
		if s.coalescePending == nil {
			s.coalescePending = make(map[string]struct{})
		}
		s.coalescePending[workspaceID] = struct{}{}
	}
	s.coalesceAdmin = true
	if policyChanged {
		s.coalescePolicyChanged = true
	}
	s.coalesceRetryPending = false
	s.ensureCoalesceTimerLocked()
	s.coalesceMu.Unlock()
}

func (s *Service) hasPendingCoalesceWorkLocked() bool {
	return s.coalesceAll || s.coalesceAdmin || len(s.coalescePending) > 0 || s.coalescePolicyChanged
}

func (s *Service) ensureCoalesceTimerLocked() {
	if s.coalesceScheduled || s.coalesceFlushing {
		return
	}
	s.coalesceScheduled = true
	s.coalesceWG.Add(1)
	window := s.coalesceWindow
	if window <= 0 {
		window = defaultStorageUsageCoalesceWindow
	}
	schedule := s.coalesceSchedule
	if schedule == nil {
		schedule = defaultCoalesceSchedule
	}
	s.coalesceStop = schedule(window, s.runCoalescedStorageFlush)
}

func defaultCoalesceSchedule(d time.Duration, fn func()) func() bool {
	t := time.AfterFunc(d, fn)
	return t.Stop
}

// runCoalescedStorageFlush executes strictly one flush at a time (single-flight)
// so read-then-publish ordering stays monotonic even under slow disk or load.
// Work arriving while a flush runs is coalesced into the next window after this
// flush finishes, and transient non-shutdown snapshot errors retry once.
func (s *Service) runCoalescedStorageFlush() {
	defer s.coalesceWG.Done()

	s.coalesceMu.Lock()
	if s.coalesceClosed {
		s.coalesceMu.Unlock()
		return
	}
	s.coalesceScheduled = false
	s.coalesceStop = nil
	s.coalesceFlushing = true
	pending := s.coalescePending
	s.coalescePending = nil
	allWorkspaces := s.coalesceAll
	s.coalesceAll = false
	adminDirty := s.coalesceAdmin
	s.coalesceAdmin = false
	policyChanged := s.coalescePolicyChanged
	s.coalescePolicyChanged = false
	isRetry := s.coalesceRetryPending
	s.coalesceRetryPending = false
	baseCtx := s.coalesceCtx
	s.coalesceMu.Unlock()

	var failed bool
	if allWorkspaces || adminDirty || len(pending) > 0 || policyChanged {
		if baseCtx == nil {
			baseCtx = context.Background()
		}
		ctx, cancel := context.WithTimeout(baseCtx, storageUsageFlushTimeout)
		failed = s.flushStorageUsageEvents(ctx, pending, allWorkspaces, adminDirty, policyChanged)
		cancel()
	}

	s.coalesceMu.Lock()
	s.coalesceFlushing = false
	if !s.coalesceClosed {
		if failed && !isRetry {
			hadFreshWork := s.hasPendingCoalesceWorkLocked()
			if allWorkspaces {
				s.coalesceAll = true
			}
			if adminDirty {
				s.coalesceAdmin = true
			}
			if policyChanged {
				s.coalescePolicyChanged = true
			}
			if len(pending) > 0 {
				if s.coalescePending == nil {
					s.coalescePending = make(map[string]struct{}, len(pending))
				}
				for wsID := range pending {
					s.coalescePending[wsID] = struct{}{}
				}
			}
			if !hadFreshWork {
				s.coalesceRetryPending = true
			}
		}
		if s.hasPendingCoalesceWorkLocked() {
			s.ensureCoalesceTimerLocked()
		}
	}
	s.coalesceMu.Unlock()
}

func (s *Service) flushStorageUsageEvents(ctx context.Context, pending map[string]struct{}, allWorkspaces, adminDirty, policyChanged bool) bool {
	wantAdmin := adminDirty && s.onAdminStorageUsageChanged != nil && (s.hasAdminStorageListeners == nil || s.hasAdminStorageListeners())
	wantWorkspace := s.onStorageUsageChanged != nil && (allWorkspaces || len(pending) > 0)

	var activePending []string
	if wantWorkspace && !allWorkspaces {
		for wsID := range pending {
			if s.hasWorkspaceStorageListeners == nil || s.hasWorkspaceStorageListeners(wsID) {
				activePending = append(activePending, wsID)
			}
		}
		slices.Sort(activePending)
	}
	if !wantAdmin && (!wantWorkspace || (!allWorkspaces && len(activePending) == 0)) {
		return false
	}

	cfg := s.cfgFn()
	q := s.store.Queries()

	if allWorkspaces || wantAdmin {
		rows, err := q.ListAllWorkspaceStorageWarningSnapshots(ctx)
		if err != nil {
			if isStorageWarningShutdownErr(err) {
				return false
			}
			s.logger.WarnContext(ctx, "storage usage event snapshot failed", "error", err)
			return true
		}
		var instanceTotal int64
		var warningCount, exceededCount int
		for _, row := range rows {
			threshold, _ := cfg.EffectiveStorageThreshold(row.StorageSlug, row.StorageThresholdBytes.Int64, row.StorageThresholdBytes.Valid)
			status := config.StorageStatus(row.TotalBytes, threshold)
			instanceTotal += row.TotalBytes
			switch status {
			case config.StorageWarning:
				warningCount++
			case config.StorageExceeded:
				exceededCount++
			}
			if wantWorkspace {
				_, isPending := pending[row.WorkspaceID]
				if (allWorkspaces || isPending) && (s.hasWorkspaceStorageListeners == nil || s.hasWorkspaceStorageListeners(row.WorkspaceID)) {
					s.onStorageUsageChanged(WorkspaceStorageUsageEvent{
						WorkspaceID:    row.WorkspaceID,
						TotalBytes:     row.TotalBytes,
						ThresholdBytes: threshold,
						Status:         status,
					})
				}
			}
		}
		if wantAdmin {
			var userIDs []string
			if len(pending) > 0 {
				wsIDs := make([]string, 0, len(pending))
				for wsID := range pending {
					wsIDs = append(wsIDs, wsID)
				}
				slices.Sort(wsIDs)
				for _, wsID := range wsIDs {
					owner, err := q.GetWorkspaceOwnerForWarning(ctx, wsID)
					if err != nil {
						if !errors.Is(err, sql.ErrNoRows) && !isStorageWarningShutdownErr(err) {
							s.logger.WarnContext(ctx, "resolve workspace owner for admin storage event failed",
								"workspace_id", wsID, "error", err)
						}
						continue
					}
					if owner.ID != "" {
						userIDs = append(userIDs, owner.ID)
					}
				}
			}
			s.onAdminStorageUsageChanged(AdminStorageUsageEvent{
				TotalBytes:         instanceTotal,
				WarningWorkspaces:  warningCount,
				ExceededWorkspaces: exceededCount,
				UserIDs:            userIDs,
				PolicyChanged:      policyChanged,
			})
		}
		return false
	}

	var failed bool
	for _, wsID := range activePending {
		snap, err := q.GetWorkspaceStorageWarningSnapshot(ctx, wsID)
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			if isStorageWarningShutdownErr(err) {
				return false
			}
			s.logger.WarnContext(ctx, "workspace storage usage event snapshot failed",
				"workspace_id", wsID, "error", err)
			failed = true
			continue
		}
		threshold, _ := cfg.EffectiveStorageThreshold(snap.StorageSlug, snap.StorageThresholdBytes.Int64, snap.StorageThresholdBytes.Valid)
		status := config.StorageStatus(snap.TotalBytes, threshold)
		s.onStorageUsageChanged(WorkspaceStorageUsageEvent{
			WorkspaceID:    wsID,
			TotalBytes:     snap.TotalBytes,
			ThresholdBytes: threshold,
			Status:         status,
		})
	}
	return failed
}
