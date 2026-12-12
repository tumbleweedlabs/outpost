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
	for {
		subCtx, cancel := context.WithCancel(ctx)
		notify := make(chan struct{}, 1)
		ready := make(chan struct{})
		done := make(chan struct{})

		w := &sseNotifyWriter{
			header: make(http.Header),
			ready:  ready,
			notify: notify,
			match:  []byte("event: job.updated"),
		}
		req := &http.Request{
			Method: http.MethodGet,
			// Filter item.changed to an unused pillar so only operational
			// events (such as job.updated) occupy the stream buffer.
			URL: &url.URL{Path: "/api/v1/events", RawQuery: "pillars=calendar"},
		}
		req = req.WithContext(authctx.WithPrincipal(subCtx, &authctx.Principal{
			WorkspaceID: workspaceID,
			TokenID:     "seed-job-waiter",
		}))

		go func() {
			defer close(done)
			inst.SSE().ServeHTTP(w, req)
		}()

		select {
		case <-ready:
		case <-done:
		case <-ctx.Done():
			cancel()
			<-done
			return ctx.Err()
		}

		if status := w.status.Load(); status != 0 && status != http.StatusOK {
			cancel()
			<-done
			return fmt.Errorf("SSE job waiter failed with HTTP %d", status)
		}

		for {
			active, err := checkWorkspaceJobs(ctx, inst.DB(), workspaceID, startedAt)
			if err != nil {
				cancel()
				<-done
				return err
			}
			if active == 0 {
				cancel()
				<-done
				return nil
			}
			select {
			case <-notify:
				// A job changed state; re-check the database immediately.
			case <-done:
				// The SSE stream closed (e.g. buffer full); check once more and reconnect.
				cancel()
				if err := ctx.Err(); err != nil {
					return err
				}
				if status := w.status.Load(); status != 0 && status != http.StatusOK {
					return fmt.Errorf("SSE job waiter ended with HTTP %d", status)
				}
				goto reconnect
			case <-ctx.Done():
				cancel()
				<-done
				return ctx.Err()
			}
		}
	reconnect:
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

// waitForWorkspaceDriveReady waits event-driven on Drive's sync.status SSE
// events until the Workspace is no longer in its startup indexing sweep.
func waitForWorkspaceDriveReady(ctx context.Context, inst *app.Instance, workspaceID string) error {
	for {
		subCtx, cancel := context.WithCancel(ctx)
		notify := make(chan struct{}, 1)
		ready := make(chan struct{})
		done := make(chan struct{})

		w := &sseNotifyWriter{
			header: make(http.Header),
			ready:  ready,
			notify: notify,
			match:  []byte("event: sync.status"),
		}
		req := &http.Request{
			Method: http.MethodGet,
			URL:    &url.URL{Path: "/api/v1/events", RawQuery: "pillars=drive"},
		}
		req = req.WithContext(authctx.WithPrincipal(subCtx, &authctx.Principal{
			WorkspaceID: workspaceID,
			TokenID:     "seed-drive-waiter",
		}))

		go func() {
			defer close(done)
			inst.SSE().ServeHTTP(w, req)
		}()

		select {
		case <-ready:
		case <-done:
		case <-ctx.Done():
			cancel()
			<-done
			return ctx.Err()
		}

		if status := w.status.Load(); status != 0 && status != http.StatusOK {
			cancel()
			<-done
			return fmt.Errorf("SSE drive waiter failed with HTTP %d", status)
		}

		for {
			_, err := inst.Drive().ListNoteFolders(ctx, workspaceID)
			if !errors.Is(err, drive.ErrIndexing) {
				cancel()
				<-done
				return err
			}
			select {
			case <-notify:
			case <-done:
				cancel()
				if err := ctx.Err(); err != nil {
					return err
				}
				if status := w.status.Load(); status != 0 && status != http.StatusOK {
					return fmt.Errorf("SSE drive waiter ended with HTTP %d", status)
				}
				goto reconnect
			case <-ctx.Done():
				cancel()
				<-done
				return ctx.Err()
			}
		}
	reconnect:
	}
}
