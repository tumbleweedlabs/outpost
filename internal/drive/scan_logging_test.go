package drive

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestDriveScanLogsKeepLocalPathsPrivate(t *testing.T) {
	t.Run("partial scan", func(t *testing.T) {
		service := newWatchTestService(t)
		workspace := provisionWatchTestWorkspace(t, service, "local")
		var logs bytes.Buffer
		service.logger = slog.New(slog.NewJSONHandler(&logs, nil))

		const folder, leaf = "private-local-folder", "private-local-leaf.txt"
		root := filepath.Join(service.users.Name(), workspace.StorageSlug)
		if err := os.Mkdir(filepath.Join(root, folder), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, folder, leaf), []byte("private file"), 0o600); err != nil {
			t.Fatal(err)
		}
		// Discovery already has the directory open for listing. Closing the
		// nested Root makes the per-entry inspection fail even when run as root.
		outcome, err := service.scanAndReport(t.Context(), workspace, false, func(dir *os.Root, rel string) {
			if rel == folder {
				if err := dir.Close(); err != nil {
					t.Fatal(err)
				}
			}
		})
		if err != nil || !outcome.partial {
			t.Fatalf("expected partial scan, got %+v, %v", outcome, err)
		}
		params := sqlcgen.GetDriveItemByPathParams{WorkspaceID: workspace.WorkspaceID, RelPath: folder + "/" + leaf}
		if _, err := service.store.Queries().GetDriveItemByPath(t.Context(), params); !errors.Is(err, sql.ErrNoRows) {
			t.Fatalf("skipped file lookup: %v", err)
		}
		if outcome, err := service.scanAndReport(t.Context(), workspace, false, nil); err != nil || outcome.partial {
			t.Fatalf("expected complete retry, got %+v, %v", outcome, err)
		}
		if row, err := service.store.Queries().GetDriveItemByPath(t.Context(), params); err != nil || row.ContentHash == "" {
			t.Fatalf("file was not indexed on retry: %+v, %v", row, err)
		}
		assertScanDiagnostic(t, logs.String(), workspace.WorkspaceID, "private-local-",
			`"level":"WARN"`, "Drive scan could not inspect path", `"error_kind":"closed"`)
	})

	t.Run("unavailable root", func(t *testing.T) {
		service := newWatchTestService(t)
		const slug = "private-local-root"
		workspace := provisionWatchTestWorkspace(t, service, slug)
		var logs bytes.Buffer
		service.logger = slog.New(slog.NewJSONHandler(&logs, nil))
		root := filepath.Join(service.users.Name(), slug)
		if err := os.Rename(root, root+"-away"); err != nil {
			t.Fatal(err)
		}
		_, err := service.scanAndReport(t.Context(), workspace, false, nil)
		if !errors.Is(err, fs.ErrNotExist) || !strings.Contains(err.Error(), slug) {
			t.Fatalf("expected original path-bearing filesystem error, got %v", err)
		}
		if err := service.workspaceStatus(workspace.WorkspaceID); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("expected unavailable Workspace, got %v", err)
		}
		if err := os.Rename(root+"-away", root); err != nil {
			t.Fatal(err)
		}
		if _, err := service.scanAndReport(t.Context(), workspace, false, nil); err != nil {
			t.Fatal(err)
		}
		if err := service.workspaceStatus(workspace.WorkspaceID); err != nil {
			t.Fatalf("expected recovered Workspace, got %v", err)
		}
		assertScanDiagnostic(t, logs.String(), workspace.WorkspaceID, err.Error(),
			`"level":"ERROR"`, "could not scan Workspace storage", `"error_kind":"not_found"`)
	})
}

func TestDriveScanLogsKeepS3KeysPrivate(t *testing.T) {
	service := newWatchTestService(t)
	workspace := provisionWatchTestWorkspace(t, service, "s3")
	var logs bytes.Buffer
	service.logger = slog.New(slog.NewJSONHandler(&logs, nil))
	clk := clock.NewFake(time.Time{})
	service.clock = clk

	const collision = "private-s3-collision"
	const providerCode = "private-s3-provider-key"
	var failListing atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Query().Get("list-type") != "2" {
			w.WriteHeader(http.StatusForbidden) // The Workspace is read-only.
			return
		}
		if failListing.Load() {
			w.WriteHeader(http.StatusForbidden)
			_, _ = fmt.Fprintf(w, `<Error><Code>%s</Code><Message>private-s3-provider-message</Message></Error>`, providerCode)
			return
		}
		_, _ = fmt.Fprintf(w, `<ListBucketResult>
			<Contents><Key>prefix/%s</Key><Size>1</Size></Contents>
			<Contents><Key>prefix/%s/child.txt</Key><Size>5</Size><ETag>child</ETag></Contents>
		</ListBucketResult>`, collision, collision)
	}))
	t.Cleanup(server.Close)
	service.s3HTTPClient = server.Client()
	service.workspaceS3.Store(workspace.WorkspaceID, s3WorkspaceTarget{
		cfg:    config.S3Settings{Endpoint: server.URL, Bucket: "scan-bucket", Region: "us-east-1", PathStyle: true},
		prefix: "prefix",
	})

	if outcome, err := service.scanS3Workspace(t.Context(), workspace); err != nil || outcome.partial {
		t.Fatalf("expected complete S3 scan, got %+v, %v", outcome, err)
	}
	queries := service.store.Queries()
	folder, err := queries.GetDriveItemByPath(t.Context(), sqlcgen.GetDriveItemByPathParams{
		WorkspaceID: workspace.WorkspaceID, RelPath: collision,
	})
	if err != nil || folder.Kind != "folder" {
		t.Fatalf("expected folder to win the collision, got %+v, %v", folder, err)
	}
	childPath := sqlcgen.GetDriveItemByPathParams{WorkspaceID: workspace.WorkspaceID, RelPath: collision + "/child.txt"}
	child, err := queries.GetDriveItemByPath(t.Context(), childPath)
	if err != nil || child.ParentID != folder.ID || child.SizeBytes != 5 {
		t.Fatalf("expected indexed child, got %+v, %v", child, err)
	}
	assertScanDiagnostic(t, logs.String(), workspace.WorkspaceID, collision, `"level":"WARN"`, "S3 object collides with folder prefix")
	logs.Reset()

	failListing.Store(true)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	monitor := &workspaceMonitor{publish: func(status WatchStatus) {
		if status.State == "failed" {
			clk.Advance(s3RetryPollInterval)
		}
	}}
	if !service.followS3Step(ctx, workspace, monitor) || monitor.snapshot().State != "failed" {
		t.Fatalf("expected failed S3 watch with a scheduled retry, got %+v", monitor.snapshot())
	}
	if retained, err := queries.GetDriveItemByPath(t.Context(), childPath); err != nil || retained.ID != child.ID {
		t.Fatalf("failed listing lost the indexed child: %+v, %v", retained, err)
	}
	assertScanDiagnostic(t, logs.String(), workspace.WorkspaceID, "private-s3-provider-",
		`"level":"WARN"`, "could not list Workspace S3 storage", `"http_status":403`)
}

func assertScanDiagnostic(t *testing.T, logs, workspaceID, privateMarker string, expected ...string) {
	t.Helper()
	if strings.Contains(logs, privateMarker) {
		t.Errorf("synthetic private marker %q leaked in scan diagnostics: %s", privateMarker, logs)
	}
	for _, field := range append(expected, `"workspace_id":"`+workspaceID+`"`) {
		if !strings.Contains(logs, field) {
			t.Errorf("scan diagnostic is missing %q: %s", field, logs)
		}
	}
}
