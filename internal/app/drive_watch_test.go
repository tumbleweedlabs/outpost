package app_test

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const (
	driveWatchPath  = "/api/v1/drive/watch"
	driveRescanPath = "/api/v1/drive/rescan"

	// driveWaitLimit bounds waits for background Drive work such as scans.
	// Each wait returns as soon as its state appears; the limit only stops a
	// hung test, so it leaves room for a heavily loaded race-enabled runner.
	driveWaitLimit = time.Minute

	// driveMissingHeld is a missing-item grace window no test step outlasts.
	// A step that moves an item away and back sets it, so the item keeps its
	// identity however slow the runner is.
	driveMissingHeld = 24 * time.Hour
)

func TestDriveFollowsExternalMovesAndReplaysAfterRestart(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	waitDriveWatch(t, f.ti, f.aliceCookie, "watch", "ready", time.Time{})
	waitDriveWatch(t, f.ti, f.bobCookie, "watch", "ready", time.Time{})
	since := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	bobSince := latestWorkspaceChange(t, f.ti, f.bob.WorkspaceID)

	streamCtx, disconnect := context.WithTimeout(t.Context(), 15*time.Second)
	defer disconnect()
	live := openWorkspaceStream(t, streamCtx, f.ti, f.aliceCookie, nil, since)
	bob := openWorkspaceStream(t, streamCtx, f.ti, f.bobCookie, nil, bobSince)
	project := filepath.Join(root, "Files", "Project")
	bytes := []byte("externally written")
	driveFixtureFile(t, filepath.Join(project, "Draft.txt"), bytes)
	folderChange, fileChange := readWorkspaceEvent(t, live), readWorkspaceEvent(t, live)
	file := getDriveItem(t, f.ti, f.aliceCookie, fileChange.ResourceID)
	if file.Name != "Draft.txt" || file.ParentID != folderChange.ResourceID || file.SizeBytes != int64(len(bytes)) {
		t.Fatalf("external nested file = %+v, folder change = %+v", file, folderChange)
	}
	res, raw := doJSONReq(t, f.ti, http.MethodGet, driveItemsPath+"/"+file.ID, nil, f.bobCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	bobFolder := driveCreateFolder(t, isolationFixture{ti: f.ti, aliceCookie: f.bobCookie}, "", "Bob's folder", nil)
	if change := readWorkspaceEvent(t, bob); change.ResourceID != bobFolder.ID {
		t.Fatalf("Bob's stream received another Workspace's item: %+v", change)
	}

	// An inode match preserves both a folder and its descendants.
	moved := filepath.Join(root, "Photos", "Moved")
	if err := os.Rename(project, moved); err != nil {
		t.Fatal(err)
	}
	folderMove, fileMove := readWorkspaceEvent(t, live), readWorkspaceEvent(t, live)
	folder := getDriveItem(t, f.ti, f.aliceCookie, folderMove.ResourceID)
	if folder.ID != folderChange.ResourceID || folder.Name != "Moved" || fileMove.ResourceID != file.ID {
		t.Fatalf("external folder move changed identity: folder %+v, file %+v", folder, fileMove)
	}

	// Hold the original inode outside Drive so the copied bytes have a
	// different inode. Force the disappearance and arrival into two sweeps.
	detached := filepath.Join(t.TempDir(), "source.txt")
	if err := os.Rename(filepath.Join(moved, "Draft.txt"), detached); err != nil {
		t.Fatal(err)
	}
	gone := readWorkspaceEvent(t, live)
	if gone.ResourceID != file.ID || gone.Op != "delete" {
		t.Fatalf("missing file event = %+v", gone)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, driveItemsPath+"/"+file.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	driveFixtureFile(t, filepath.Join(root, "Music", "Recovered.txt"), bytes)
	recovered := readWorkspaceEvent(t, live)
	if recovered.ResourceID != file.ID || recovered.Op != "upsert" {
		t.Fatalf("size and hash did not recover the prior identity: %+v", recovered)
	}

	// Resume from a real disconnection after the same data directory is
	// restarted. The startup sweep must reconcile edits made while offline.
	disconnect()
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	driveFixtureFile(t, filepath.Join(root, "Music", "Recovered.txt"), []byte("new offline bytes and length"))
	driveFixtureFile(t, filepath.Join(root, "Offline.txt"), []byte("created while Outpost was stopped"))
	restarted := testutil.NewTestInstance(t, testutil.WithDataDir(f.ti.DataDir))
	waitDriveWatch(t, restarted, f.aliceCookie, "watch", "ready", time.Time{})
	replayCtx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	replay := openWorkspaceStream(t, replayCtx, restarted, f.aliceCookie, nil, recovered.Seq)
	catchup := []httpapi.SyncChangeItem{readWorkspaceEvent(t, replay), readWorkspaceEvent(t, replay)}
	if !slices.ContainsFunc(catchup, func(c httpapi.SyncChangeItem) bool { return c.ResourceID == file.ID && c.Op == "upsert" }) {
		t.Fatalf("restart replay omitted the offline edit: %+v", catchup)
	}
	offline := driveItemNamed(t, listDrive(t, restarted, f.aliceCookie, "").Items, "Offline.txt")
	if !slices.ContainsFunc(catchup, func(c httpapi.SyncChangeItem) bool { return c.ResourceID == offline.ID && c.Seq > recovered.Seq }) {
		t.Fatalf("restart replay omitted the offline addition: %+v", catchup)
	}
	updated := getDriveItem(t, restarted, f.aliceCookie, file.ID)
	if updated.Name != "Recovered.txt" || updated.SizeBytes != int64(len("new offline bytes and length")) {
		t.Fatalf("stale Drive item after replay: %+v", updated)
	}
}

func TestDriveWatchSuppressesCommittedMutationAndCapturesLaterEdit(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	checked := waitDriveWatch(t, f.ti, f.aliceCookie, "watch", "ready", time.Time{})
	before := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	file, err := f.ti.Instance.Drive().CreateFile(t.Context(), f.alice.WorkspaceID, "", "commit.txt", strings.NewReader("committed"))
	if err != nil {
		t.Fatal(err)
	}
	checked = waitDriveWatch(t, f.ti, f.aliceCookie, "watch", "ready", *checked.LastChecked)
	assertDriveWatchChanges(t, f, before, file.ID)

	before = latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	res, raw := doJSONReq(t, f.ti, http.MethodPatch, driveItemsPath+"/"+file.ID, map[string]string{"name": "renamed.txt"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	checked = waitDriveWatch(t, f.ti, f.aliceCookie, "watch", "ready", *checked.LastChecked)
	assertDriveWatchChanges(t, f, before, file.ID)

	before = latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	name := filepath.Join(root, "renamed.txt")
	info, err := os.Stat(name)
	if err != nil {
		t.Fatal(err)
	}
	driveFixtureFile(t, name, []byte("re-edited"))
	if err := os.Chtimes(name, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	checked = waitDriveWatch(t, f.ti, f.aliceCookie, "watch", "ready", *checked.LastChecked)
	assertDriveWatchChanges(t, f, before, file.ID)

	before = latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	if err := os.Remove(name); err != nil {
		t.Fatal(err)
	}
	waitDriveWatch(t, f.ti, f.aliceCookie, "watch", "ready", *checked.LastChecked)
	res, raw = doJSONReq(t, f.ti, http.MethodGet, driveItemsPath+"/"+file.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	eventuallyDrive(t, "missing grace to expire", func() bool {
		var count int
		if err := f.ti.DB.Reader().QueryRowContext(t.Context(), "SELECT count(*) FROM drive_items WHERE id = ?", file.ID).Scan(&count); err != nil {
			t.Fatal(err)
		}
		return count == 0
	})
	changes := driveChangesSince(t, f, before)
	if len(changes) != 1 || changes[0].ResourceID != file.ID || changes[0].Op != "delete" {
		t.Fatalf("external removal should record one deletion: %+v", changes)
	}
}

func TestDriveWatchStatusRescanAndPollingRecovery(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	waitDriveWatch(t, f.ti, f.aliceCookie, "watch", "ready", time.Time{})
	bob := waitDriveWatch(t, f.ti, f.bobCookie, "watch", "ready", time.Time{})
	res, raw := doJSONReq(t, f.ti, http.MethodGet, driveWatchPath, nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusUnauthorized, "unauthenticated")
	res, raw = doJSONReq(t, f.ti, http.MethodPost, driveRescanPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusForbidden, "csrf_failed")

	detached := filepath.Join(t.TempDir(), "detached")
	if err := os.Rename(root, detached); err != nil {
		t.Fatal(err)
	}
	stopped := waitDriveWatch(t, f.ti, f.aliceCookie, "polling", "failed", time.Time{})
	if got := getDriveWatch(t, f.ti, f.bobCookie); got.LastChecked == nil || !got.LastChecked.Equal(*bob.LastChecked) {
		t.Fatalf("Alice's watch failure changed Bob's status: before %+v, after %+v", bob, got)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodPost, driveRescanPath, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusAccepted, "")
	if queued := decodeIsolation[drive.WatchStatus](t, raw); queued.State != "checking" {
		t.Fatalf("rescan response = %+v", queued)
	}
	stopped = waitDriveWatch(t, f.ti, f.aliceCookie, "polling", "failed", *stopped.LastChecked)

	// No watch remains on the missing root. Polling alone sees its return,
	// indexes the intervening write, and reinstalls the watch.
	driveFixtureFile(t, filepath.Join(detached, "while-detached.txt"), []byte("still here"))
	if err := os.Rename(detached, root); err != nil {
		t.Fatal(err)
	}
	waitDriveWatch(t, f.ti, f.aliceCookie, "watch", "ready", *stopped.LastChecked)
	driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "while-detached.txt")
}

func getDriveWatch(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie) drive.WatchStatus {
	t.Helper()
	res, raw := doJSONReq(t, ti, http.MethodGet, driveWatchPath, nil, cookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if res.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("unexpected watch status Cache-Control: %s", res.Header.Get("Cache-Control"))
	}
	return decodeIsolation[drive.WatchStatus](t, raw)
}

func waitDriveWatch(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, mode, state string, after time.Time) drive.WatchStatus {
	t.Helper()
	var status drive.WatchStatus
	eventuallyDrive(t, fmt.Sprintf("Drive %s/%s check after %v", mode, state, after), func() bool {
		status = getDriveWatch(t, ti, cookie)
		return status.Mode == mode && status.State == state && status.LastChecked != nil && status.LastChecked.After(after)
	})
	return status
}

// awaitDriveScanStartedAfter returns once a local Drive scan that began after
// at has finished. The watcher must already have a check due after at, such
// as its retry for an item that went missing. It relies on the watcher
// reporting "checking", not "ready", when a scan ends with a request still
// queued (see the watch loop in internal/drive/watch.go).
func awaitDriveScanStartedAfter(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, at time.Time) {
	t.Helper()
	// A check finishing after at shows the time has passed, though that
	// check may have begun before it. A rescan requested now begins later.
	waitDriveWatch(t, ti, cookie, "watch", "ready", at)
	requested := time.Now()
	res, raw := doJSONReq(t, ti, http.MethodPost, driveRescanPath, nil, cookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusAccepted, "")
	// The first ready check after the request began after it: a check already
	// running when the request arrives reports "checking" instead.
	waitDriveWatch(t, ti, cookie, "watch", "ready", requested)
}

func eventuallyDrive(t *testing.T, desc string, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(driveWaitLimit)
	for time.Now().Before(deadline) {
		if check() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func getDriveItem(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, id string) drive.Item {
	t.Helper()
	res, raw := doJSONReq(t, ti, http.MethodGet, driveItemsPath+"/"+id, nil, cookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	return decodeIsolation[drive.Item](t, raw)
}

func assertDriveWatchChanges(t *testing.T, f isolationFixture, since int64, id string) {
	t.Helper()
	if changes := driveChangesSince(t, f, since); len(changes) != 1 || changes[0].ResourceID != id || changes[0].Op != "upsert" {
		t.Fatalf("expected one indexed upsert for %s: %+v", id, changes)
	}
}
