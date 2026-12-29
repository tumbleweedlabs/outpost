package drive

import (
	"context"
	"database/sql"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime/debug"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const (
	watchDebounce              = 400 * time.Millisecond
	maxWatchDebounce           = 2 * time.Second
	watchSafetySweep           = 15 * time.Minute
	watchPollInterval          = 5 * time.Second
	workspaceDiscoveryInterval = 2 * time.Second

	S3ActivePollInterval = 30 * time.Second
	S3IdlePollInterval   = 10 * time.Minute
	s3ActivityWindow     = 5 * time.Minute
	s3RetryPollInterval  = 30 * time.Second
)

// WatchStatus is operational state for one Workspace. It contains no host paths.
type WatchStatus struct {
	Mode        string     `json:"mode" enum:"watch,polling"`
	State       string     `json:"state" enum:"checking,ready,failed"`
	LastChecked *time.Time `json:"last_checked,omitempty"`
}

type workspaceMonitor struct {
	cancel   context.CancelFunc
	wake     chan struct{}
	activity chan struct{}
	publish  func(WatchStatus)

	mu      sync.Mutex
	status  WatchStatus
	startup bool
}

func (m *workspaceMonitor) request(startup bool) WatchStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.startup = m.startup || startup
	status := m.status
	status.State = "checking"
	m.setStatusLocked(status)
	select {
	case m.wake <- struct{}{}:
	default: // A pending full sweep satisfies both requests.
	}
	return m.status
}

func (m *workspaceMonitor) setStatusLocked(status WatchStatus) {
	old := m.status
	m.status = status
	if m.publish != nil && (old.Mode != status.Mode || old.State != status.State) {
		m.publish(status)
	}
}

func (m *workspaceMonitor) snapshot() WatchStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.status
}

func (s *Service) WatchStatus(ctx context.Context, workspaceID string) (WatchStatus, error) {
	m, err := s.watchForRequest(ctx, workspaceID)
	if err != nil {
		return WatchStatus{}, err
	}
	return m.snapshot(), nil
}

func (s *Service) Rescan(ctx context.Context, workspaceID string) (WatchStatus, error) {
	s.TouchWorkspace(workspaceID)
	m, err := s.watchForRequest(ctx, workspaceID)
	if err != nil {
		return WatchStatus{}, err
	}
	return m.request(false), nil
}

// SetHasActiveSession registers a callback reporting whether a Workspace
// currently has an active connected session (such as an open SSE stream).
func (s *Service) SetHasActiveSession(fn func(string) bool) {
	s.hasActiveSession = fn
}

// TouchWorkspace records interactive Workspace activity so adaptive S3 polling
// shifts promptly from its idle cadence to its active cadence.
func (s *Service) TouchWorkspace(workspaceID string) {
	if workspaceID == "" {
		return
	}
	s.lastActivity.Store(workspaceID, s.clock.Now().UTC())
	s.scanMu.Lock()
	m := s.monitors[workspaceID]
	s.scanMu.Unlock()
	if m != nil && m.activity != nil {
		select {
		case m.activity <- struct{}{}:
		default:
		}
	}
}

func (s *Service) workspaceIsActive(workspaceID string, now time.Time) bool {
	if s.hasActiveSession != nil && s.hasActiveSession(workspaceID) {
		return true
	}
	if v, ok := s.lastActivity.Load(workspaceID); ok {
		if ts, ok := v.(time.Time); ok && now.Sub(ts) < s3ActivityWindow {
			return true
		}
	}
	return false
}

func (s *Service) watchForRequest(ctx context.Context, workspaceID string) (*workspaceMonitor, error) {
	s.scanMu.Lock()
	monitor := s.monitors[workspaceID]
	s.scanMu.Unlock()
	if monitor != nil {
		return monitor, nil
	}
	slug, err := s.store.Queries().GetDriveStorageSlug(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	s.scanMu.Lock()
	defer s.scanMu.Unlock()
	if s.scanCancel == nil {
		return nil, ErrUnavailable
	}
	return s.monitorLocked(sqlcgen.ListDriveWorkspacesRow{WorkspaceID: workspaceID, StorageSlug: slug}), nil
}

// SetOnWatchStatus registers a callback before StartInitialScan. Changes to mode
// or availability prompt connected clients to refresh their scoped Drive state.
func (s *Service) SetOnWatchStatus(fn func(string, WatchStatus)) {
	s.onWatchStatus = fn
}

func (s *Service) startBackgroundScan(workspaces []sqlcgen.ListDriveWorkspacesRow, startup bool) {
	s.scanMu.Lock()
	defer s.scanMu.Unlock()
	if s.scanCancel == nil {
		return
	}
	for _, workspace := range workspaces {
		s.markIndexing(workspace.WorkspaceID)
		s.monitorLocked(workspace).request(startup)
	}
}

func (s *Service) monitorLocked(workspace sqlcgen.ListDriveWorkspacesRow) *workspaceMonitor {
	if m := s.monitors[workspace.WorkspaceID]; m != nil {
		return m
	}
	ctx, cancel := context.WithCancel(s.scanCtx)
	m := &workspaceMonitor{cancel: cancel, wake: make(chan struct{}, 1), activity: make(chan struct{}, 1),
		status: WatchStatus{Mode: "polling", State: "checking"}}
	if s.onWatchStatus != nil {
		m.publish = func(status WatchStatus) { s.onWatchStatus(workspace.WorkspaceID, status) }
	}
	s.monitors[workspace.WorkspaceID] = m
	// Wait for the creating caller to finish scheduling a startup sweep
	// before the worker can consume its initial wake.
	s.scanWG.Go(func() {
		s.scanMu.Lock()
		s.scanMu.Unlock() //nolint:staticcheck // SA2001: intentional mutex barrier waiting for caller to finish scheduling startup sweep
		s.followWorkspace(ctx, workspace, m, watchSafetySweep, watchPollInterval)
	})
	return m
}

func (s *Service) discoverWorkspaces() {
	ctx := s.scanCtx
	ticker := time.NewTicker(workspaceDiscoveryInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		workspaces := make(map[string]sqlcgen.ListDriveWorkspacesRow)
		err := s.forEachWorkspace(ctx, func(w sqlcgen.ListDriveWorkspacesRow) error {
			workspaces[w.WorkspaceID] = w
			return nil
		})
		if err != nil {
			continue
		}
		s.scanMu.Lock()
		if s.scanCancel != nil {
			for _, workspace := range workspaces {
				s.monitorLocked(workspace)
			}
			for id, monitor := range s.monitors {
				if _, found := workspaces[id]; !found {
					// The account may have committed after enumeration.
					if _, err := s.store.Queries().GetDriveStorageSlug(ctx, id); errors.Is(err, sql.ErrNoRows) {
						monitor.cancel()
						delete(s.monitors, id)
						s.finishIndexing(id)
						s.unavailable.Delete(id)
					}
				}
			}
		}
		s.scanMu.Unlock()
	}
}

func (s *Service) followWorkspace(ctx context.Context, workspace sqlcgen.ListDriveWorkspacesRow, m *workspaceMonitor, sweepInterval, pollInterval time.Duration) {
	watch := directoryWatch{create: s.newWatcher}
	defer watch.close()
	timer := time.NewTimer(0)
	defer timer.Stop()
	nextCheck := time.Now()
	var eventAt, eventLimit, retryAt, unstableAt time.Time
	var unstableDelay time.Duration

	for ctx.Err() == nil {
		if s.isS3Workspace(workspace.WorkspaceID, workspace.StorageSlug) {
			watch.close()
			if !s.followS3Step(ctx, workspace, m) {
				return
			}
			if !s.isS3Workspace(workspace.WorkspaceID, workspace.StorageSlug) {
				nextCheck = time.Now()
			}
			continue
		}
		due := nextCheck
		debouncedAt := eventAt
		if !debouncedAt.IsZero() && debouncedAt.Before(unstableAt) {
			debouncedAt = unstableAt
		}
		for _, at := range []time.Time{debouncedAt, retryAt, unstableAt} {
			if !at.IsZero() && at.Before(due) {
				due = at
			}
		}
		timer.Reset(time.Until(due))
		events, watchErrors := watch.channels()
		select {
		case <-ctx.Done():
			return
		case event, ok := <-events:
			if !ok {
				watch.close()
				nextCheck = time.Now()
				continue
			}
			if kind := classify(filepath.Base(event.Name), false, visible); kind == protected || kind == transient {
				continue
			}
			now := time.Now()
			if eventLimit.IsZero() {
				eventLimit = now.Add(maxWatchDebounce)
			}
			eventAt = now.Add(watchDebounce)
			if eventLimit.Before(eventAt) {
				eventAt = eventLimit
			}
			continue
		case err, ok := <-watchErrors:
			if ok {
				s.logger.WarnContext(ctx, "Drive watcher interrupted", "workspace_id", workspace.WorkspaceID, scanErrorAttr(err))
			}
			watch.close()
			watch.retryAfter = time.Now().Add(pollInterval)
			nextCheck = time.Now()
			continue
		case <-m.wake:
			if s.isS3Workspace(workspace.WorkspaceID, workspace.StorageSlug) {
				continue
			}
		case <-timer.C:
			if s.isS3Workspace(workspace.WorkspaceID, workspace.StorageSlug) {
				continue
			}
		}

		m.mu.Lock()
		startup := m.startup
		m.startup = false
		select {
		case <-m.wake:
		default:
		}
		m.mu.Unlock()

		eventAt, eventLimit = time.Time{}, time.Time{}
		watch.begin()
		unlock := s.lockWorkspace(workspace.WorkspaceID)
		if s.isS3Workspace(workspace.WorkspaceID, workspace.StorageSlug) {
			unlock()
			continue
		}
		outcome, err := s.scanAndReport(ctx, workspace, startup, watch.observe)
		s.finishIndexing(workspace.WorkspaceID)
		unlock()
		if ctx.Err() != nil {
			return
		}
		// Search rebuilds use the canonical index and can run after a scan failure.
		s.ensureSearchIndexCurrent(ctx, workspace.WorkspaceID, startup)
		if startup {
			// The startup sweep reads the whole Drive index once. Return
			// SQLite page cache and Go scratch memory now instead of holding
			// them until the runtime's two-minute forced collection.
			s.store.ShrinkMemory(ctx)
			debug.FreeOSMemory()
		}
		watch.finish(err)
		retryAt = outcome.retryAt
		checked := time.Now()
		if outcome.unstable {
			unstableDelay = min(pollInterval, max(watchDebounce, 2*unstableDelay))
			unstableAt = checked.Add(unstableDelay)
		} else {
			unstableDelay, unstableAt = 0, time.Time{}
		}
		nextCheck = checked.Add(sweepInterval)
		status := WatchStatus{Mode: "watch", State: "ready", LastChecked: &checked}
		if watch.watcher == nil {
			status.Mode = "polling"
			nextCheck = checked.Add(pollInterval)
		}
		if err != nil || outcome.partial {
			status.State = "failed"
			nextCheck = checked.Add(pollInterval)
		}
		m.mu.Lock()
		if len(m.wake) != 0 {
			status.State = "checking"
		}
		m.setStatusLocked(status)
		m.mu.Unlock()
	}
}

func (s *Service) followS3Step(ctx context.Context, workspace sqlcgen.ListDriveWorkspacesRow, m *workspaceMonitor) bool {
	m.mu.Lock()
	startup := m.startup
	m.startup = false
	select {
	case <-m.wake:
	default:
	}
	m.mu.Unlock()

	outcome, err := s.scanS3Workspace(ctx, workspace)
	if ctx.Err() != nil {
		return false
	}
	s.ensureSearchIndexCurrent(ctx, workspace.WorkspaceID, startup)

	checked := s.clock.Now().UTC()
	status := WatchStatus{Mode: "polling", State: "ready", LastChecked: &checked}
	interval := S3IdlePollInterval
	if s.workspaceIsActive(workspace.WorkspaceID, checked) {
		interval = S3ActivePollInterval
	}
	if err != nil || outcome.partial {
		if err != nil && m.snapshot().State != "failed" {
			s.logger.WarnContext(ctx, "could not list Workspace S3 storage", "workspace_id", workspace.WorkspaceID, scanErrorAttr(err))
		}
		status.State = "failed"
		interval = s3RetryPollInterval
	}
	nextCheck := checked.Add(interval)
	if !outcome.retryAt.IsZero() && outcome.retryAt.Before(nextCheck) {
		nextCheck = outcome.retryAt
	}

	timer := s.clock.NewTimer(max(0, nextCheck.Sub(s.clock.Now().UTC())))
	defer timer.Stop()
	m.mu.Lock()
	if len(m.wake) != 0 {
		status.State = "checking"
	}
	m.setStatusLocked(status)
	m.mu.Unlock()

	// Drive readiness and the next poll reflect the canonical listing.
	// Project Note metadata afterward and publish its own change signals.
	if outcome.s3NoteTarget != nil {
		if err := s.refreshS3NoteMetadata(ctx, workspace.WorkspaceID, *outcome.s3NoteTarget); err != nil && ctx.Err() == nil {
			s.logger.WarnContext(ctx, "could not refresh S3 Note metadata", "workspace_id", workspace.WorkspaceID, scanErrorAttr(err))
		}
	}

	for {
		select {
		case <-ctx.Done():
			return false
		case <-m.wake:
			return true
		case <-timer.C():
			return true
		case <-m.activity:
			now := s.clock.Now().UTC()
			if s.workspaceIsActive(workspace.WorkspaceID, now) {
				activeDue := checked.Add(S3ActivePollInterval)
				if activeDue.Before(nextCheck) {
					nextCheck = activeDue
					rem := nextCheck.Sub(now)
					if rem <= 0 {
						return true
					}
					timer.Reset(rem)
				}
			}
		}
	}
}

type directoryWatch struct {
	create     func() (*fsnotify.Watcher, error)
	watcher    *fsnotify.Watcher
	dirs       map[string]fs.FileInfo
	seen       map[string]fs.FileInfo
	failed     bool
	retryAfter time.Time
}

func (w *directoryWatch) begin() {
	w.failed = time.Now().Before(w.retryAfter)
	w.seen = make(map[string]fs.FileInfo)
}

func (w *directoryWatch) observe(dir *os.Root, rel string) {
	if w.failed {
		return
	}
	name := filepath.Clean(dir.Name())
	info, err := dir.Stat(".")
	if err != nil {
		w.failed = true
		return
	}
	// Subscribe only to the directory the root traversal actually opened.
	named, err := os.Lstat(name)
	if err != nil || !os.SameFile(info, named) {
		w.failed = true
		return
	}
	if rel == "." && (w.dirs[name] == nil || !os.SameFile(w.dirs[name], info)) {
		w.close()
		w.watcher, err = w.create()
		if err != nil {
			w.failed = true
			return
		}
	}
	if w.watcher == nil {
		return
	}
	if before := w.dirs[name]; before != nil && !os.SameFile(before, info) {
		_ = w.watcher.Remove(name)
	}
	if w.dirs[name] == nil && !canWatchDirectory(dir) {
		w.failed = true
		return
	}
	// Add is idempotent, including when the backend automatically removed
	// a watch after the directory was moved or deleted.
	if err := w.watcher.Add(name); err != nil {
		w.failed = true
		return
	}
	w.seen[name] = info
}

func (w *directoryWatch) finish(scanErr error) {
	if w.failed || scanErr != nil {
		w.close()
		return
	}
	if w.watcher != nil {
		for name := range w.dirs {
			if _, seen := w.seen[name]; !seen {
				_ = w.watcher.Remove(name)
			}
		}
	}
	w.dirs = w.seen
}

func (w *directoryWatch) channels() (<-chan fsnotify.Event, <-chan error) {
	if w.watcher == nil {
		return nil, nil
	}
	return w.watcher.Events, w.watcher.Errors
}

func (w *directoryWatch) close() {
	if w.watcher != nil {
		_ = w.watcher.Close()
		w.watcher = nil
	}
	w.dirs = nil
}
