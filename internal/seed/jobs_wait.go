package seed

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sync"
	"sync/atomic"

	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/drive"
)

// waitForWorkspaceJobsIdle subscribes to the Instance SSE hub for job.updated
// events and waits until the workspace has zero queued or running jobs, with
// no polling sleep. If any workspace job fails on or after startedAt, it
// returns an error immediately.
func waitForWorkspaceJobsIdle(ctx context.Context, inst *app.Instance, workspaceID, startedAt string) error {
	return waitForWorkspaceSSE(ctx, inst, workspaceID, "seed-job-waiter", "pillars=calendar", "event: job.updated", "SSE job waiter", func() (bool, error) {
		active, err := checkWorkspaceJobs(ctx, inst.DB(), workspaceID, startedAt)
		return active == 0, err
	})
}

// waitForWorkspaceDriveReady waits event-driven on Drive's sync.status SSE
// events until the Workspace is no longer in its startup indexing sweep.
func waitForWorkspaceDriveReady(ctx context.Context, inst *app.Instance, workspaceID string) error {
	return waitForWorkspaceSSE(ctx, inst, workspaceID, "seed-drive-waiter", "pillars=drive", "event: sync.status", "SSE drive waiter", func() (bool, error) {
		// ListNoteFolders is a cheap read-only Drive query gated by Drive's
		// startup indexing check: it returns drive.ErrIndexing while the
		// initial scan is still running and nil once indexing completes.
		_, err := inst.Drive().ListNoteFolders(ctx, workspaceID)
		if errors.Is(err, drive.ErrIndexing) {
			return false, nil
		}
		return true, err
	})
}

func waitForWorkspaceSSE(
	ctx context.Context,
	inst *app.Instance,
	workspaceID, tokenID, rawQuery, matchEvent, label string,
	checkDone func() (bool, error),
) error {
	for {
		done, err := waitForWorkspaceSSEPass(ctx, inst, workspaceID, tokenID, rawQuery, matchEvent, label, checkDone)
		if err != nil {
			return err
		}
		if done {
			return nil
		}
	}
}

func waitForWorkspaceSSEPass(
	ctx context.Context,
	inst *app.Instance,
	workspaceID, tokenID, rawQuery, matchEvent, label string,
	checkDone func() (bool, error),
) (bool, error) {
	subCtx, cancel := context.WithCancel(ctx)
	notify := make(chan struct{}, 1)
	ready := make(chan struct{})
	closed := make(chan struct{})

	w := &sseNotifyWriter{
		header: make(http.Header),
		ready:  ready,
		notify: notify,
		match:  []byte(matchEvent),
	}
	req := &http.Request{
		Method: http.MethodGet,
		URL:    &url.URL{Path: "/api/v1/events", RawQuery: rawQuery},
	}
	req = req.WithContext(authctx.WithPrincipal(subCtx, &authctx.Principal{
		WorkspaceID: workspaceID,
		TokenID:     tokenID,
	}))

	go func() {
		defer close(closed)
		inst.SSE().ServeHTTP(w, req)
	}()

	stopStream := func() {
		cancel()
		<-closed
	}

	select {
	case <-ready:
	case <-closed:
	case <-ctx.Done():
		stopStream()
		return false, ctx.Err()
	}

	if status := w.status.Load(); status != 0 && status != http.StatusOK {
		stopStream()
		return false, fmt.Errorf("%s failed with HTTP %d", label, status)
	}

	for {
		ok, err := checkDone()
		if err != nil {
			stopStream()
			return false, err
		}
		if ok {
			stopStream()
			return true, nil
		}
		select {
		case <-notify:
			// Matching SSE event arrived; re-check immediately.
		case <-closed:
			// The SSE stream closed (e.g. buffer full); reconnect in the caller.
			cancel()
			if err := ctx.Err(); err != nil {
				return false, err
			}
			if status := w.status.Load(); status != 0 && status != http.StatusOK {
				return false, fmt.Errorf("%s ended with HTTP %d", label, status)
			}
			return false, nil
		case <-ctx.Done():
			stopStream()
			return false, ctx.Err()
		}
	}
}

func checkWorkspaceJobs(ctx context.Context, store *db.Store, workspaceID, startedAt string) (active int64, err error) {
	var failedKind, failedErr string
	scanErr := store.Reader().QueryRowContext(ctx, `
		SELECT kind, COALESCE(last_error, '')
		FROM jobs
		WHERE workspace_id = ? AND status = 'failed' AND updated_at >= ?
		ORDER BY updated_at DESC, id DESC
		LIMIT 1`, workspaceID, startedAt,
	).Scan(&failedKind, &failedErr)
	if scanErr == nil {
		return 0, fmt.Errorf("background job %q failed: %s", failedKind, failedErr)
	}
	if !errors.Is(scanErr, sql.ErrNoRows) {
		return 0, fmt.Errorf("query failed jobs: %w", scanErr)
	}
	if err := store.Reader().QueryRowContext(ctx, `
		SELECT COUNT(*)
		FROM jobs
		WHERE workspace_id = ? AND status IN ('queued', 'running')`, workspaceID,
	).Scan(&active); err != nil {
		return 0, fmt.Errorf("query active jobs: %w", err)
	}
	return active, nil
}

type sseNotifyWriter struct {
	header    http.Header
	status    atomic.Int32
	ready     chan struct{}
	readyOnce sync.Once
	notify    chan struct{}
	match     []byte
}

func (w *sseNotifyWriter) Header() http.Header { return w.header }

func (w *sseNotifyWriter) WriteHeader(code int) {
	w.status.CompareAndSwap(0, int32(code))
	w.readyOnce.Do(func() { close(w.ready) })
}

func (w *sseNotifyWriter) Write(p []byte) (int, error) {
	w.status.CompareAndSwap(0, http.StatusOK)
	w.readyOnce.Do(func() { close(w.ready) })
	if len(w.match) == 0 || bytes.Contains(p, w.match) {
		select {
		case w.notify <- struct{}{}:
		default:
		}
	}
	return len(p), nil
}

func (w *sseNotifyWriter) Flush() {
	w.readyOnce.Do(func() { close(w.ready) })
}
