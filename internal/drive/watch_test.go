package drive

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/fsnotify/fsnotify"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func TestDriveMonitorSweepsWithoutEvents(t *testing.T) {
	for _, mode := range []string{"watch", "polling"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			ctx := t.Context()
			service := newWatchTestService(t)
			workspace := provisionWatchTestWorkspace(t, service, "tester")

			service.newWatcher = func() (*fsnotify.Watcher, error) {
				if mode == "polling" {
					return nil, syscall.ENOSPC
				}
				watcher, err := fsnotify.NewBufferedWatcher(32)
				if err == nil {
					// Keep real directory subscriptions and deliberately drop
					// their events at the monitor boundary.
					watcher.Events = nil
				}
				return watcher, err
			}
			monitor := &workspaceMonitor{wake: make(chan struct{}, 1), startup: true}
			watchCtx, cancel := context.WithCancel(ctx)
			done := make(chan struct{})
			go func() {
				defer close(done)
				service.followWorkspace(watchCtx, workspace, monitor, 100*time.Millisecond, 50*time.Millisecond)
			}()
			t.Cleanup(func() { cancel(); <-done })
			awaitMonitorCheck(t, func() bool {
				status := monitor.snapshot()
				return status.Mode == mode && status.State == "ready" && status.LastChecked != nil
			})
			fullPath := filepath.Join(service.users.Name(), workspace.StorageSlug, "missed.txt")
			if err := os.WriteFile(fullPath, []byte("missed notification"), 0o600); err != nil {
				t.Fatal(err)
			}
			awaitMonitorCheck(t, func() bool {
				row, err := service.store.Queries().GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{
					WorkspaceID: workspace.WorkspaceID, RelPath: "missed.txt",
				})
				return err == nil && row.SizeBytes == int64(len("missed notification"))
			})
		})
	}
}

func TestDrivePollMatchesMoveWhenSourcePathIsReused(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	service := newWatchTestService(t)
	workspace := provisionWatchTestWorkspace(t, service, "tester")
	service.newWatcher = func() (*fsnotify.Watcher, error) { return nil, syscall.ENOSPC }
	root := filepath.Join(service.users.Name(), workspace.StorageSlug)
	source := filepath.Join(root, "source.txt")
	if err := os.WriteFile(source, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	requireLocalIncarnation(t, root, "source.txt")
	monitor := &workspaceMonitor{wake: make(chan struct{}, 1), startup: true}
	watchCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		service.followWorkspace(watchCtx, workspace, monitor, watchSafetySweep, watchPollInterval)
	}()
	t.Cleanup(func() { cancel(); <-done })
	awaitMonitorCheck(t, func() bool { return monitor.snapshot().State == "ready" })
	indexed := func(rel string) (sqlcgen.DriveItem, error) {
		return service.store.Queries().GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{
			WorkspaceID: workspace.WorkspaceID, RelPath: rel,
		})
	}
	before, err := indexed("source.txt")
	if err != nil {
		t.Fatal(err)
	}

	detached := filepath.Join(t.TempDir(), "original.txt")
	if err := os.Rename(source, detached); err != nil {
		t.Fatal(err)
	}
	monitor.request(false)
	awaitMonitorCheck(t, func() bool {
		row, err := indexed("source.txt")
		return err == nil && row.MissingSince != 0
	})
	// Identical contents at the reused source path must not win over an
	// inode match for the original file at its new name.
	if err := os.WriteFile(source, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(detached, filepath.Join(root, "moved.txt")); err != nil {
		t.Fatal(err)
	}
	awaitMonitorCheck(t, func() bool {
		moved, err := indexed("moved.txt")
		return err == nil && moved.ID == before.ID && moved.MissingSince == 0
	})
	replacement, err := indexed("source.txt")
	if err != nil || replacement.ID == before.ID || replacement.MissingSince != 0 {
		t.Fatalf("replacement at the reused source = %+v, error %v", replacement, err)
	}
}

func TestDriveScanDoesNotBlockAnotherWorkspaceMutation(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	service := newWatchTestService(t)
	alice := provisionWatchTestWorkspace(t, service, "alice")
	bob := provisionWatchTestWorkspace(t, service, "bob")
	scanning, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		unlock := service.lockWorkspace(alice.WorkspaceID)
		defer unlock()
		_, _ = service.scanAndReport(ctx, alice, false, func(_ *os.Root, rel string) {
			if rel == "." {
				close(scanning)
				<-release
			}
		})
	}()
	t.Cleanup(func() { close(release); <-done })
	select {
	case <-scanning:
	case <-time.After(3 * time.Second):
		t.Fatal("Alice's scan did not reach the filesystem")
	}

	created := make(chan error, 1)
	go func() {
		created <- service.WriteFolderCreation(ctx, bob.WorkspaceID, func(ctx context.Context, q *sqlcgen.Queries) error {
			_, _, err := service.CreateFolderTx(ctx, q, bob.WorkspaceID, "", "Independent", false)
			return err
		})
	}()
	select {
	case err := <-created:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Bob's Drive write waited for Alice's scan")
	}
}

func newWatchTestService(t *testing.T) *Service {
	t.Helper()
	ctx := t.Context()
	cfg := &config.Config{DataDir: t.TempDir()}
	store, err := db.Open(ctx, db.OpenOptions{DataDir: cfg.DataDir})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	clk := clock.RealClock{}
	service, err := Open(ctx, cfg, store, clk, wsync.NewService(store, clk), slog.Default())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	return service
}

func provisionWatchTestWorkspace(t *testing.T, service *Service, slug string) sqlcgen.ListDriveWorkspacesRow {
	t.Helper()
	workspace := sqlcgen.ListDriveWorkspacesRow{WorkspaceID: "workspace-" + slug, StorageSlug: slug}
	err := service.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		user, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: "user-" + slug, Email: slug + "@example.test", Username: slug, Status: "active", StorageSlug: slug,
		})
		if err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{ID: workspace.WorkspaceID, UserID: user.ID}); err != nil {
			return err
		}
		return service.ProvisionNewTx(ctx, q, workspace.WorkspaceID, slug)
	})
	if err != nil {
		t.Fatal(err)
	}
	return workspace
}

// requireLocalIncarnation skips a test that needs an inode match to prove a
// move. Without an incarnation, such as on macOS without root or a Linux
// filesystem without birth time, a bare device and inode cannot prove one,
// so identical content stays ambiguous by design (ADR-0006).
func requireLocalIncarnation(t *testing.T, dir, name string) {
	t.Helper()
	parent, err := os.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer parent.Close()
	info, err := os.Lstat(filepath.Join(dir, name))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(localIdentityAt(parent, name, info), "@") {
		t.Skip("this filesystem reports no file incarnation, so an inode match cannot prove a move")
	}
}

func awaitMonitorCheck(t *testing.T, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if check() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timed out waiting for Drive monitor")
}
