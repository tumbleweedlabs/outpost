package drive_test

import (
	"context"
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
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestDriveFollowsExternalMovesAndReplaysAfterRestart(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	waitDriveWatch(t, f.TI, f.AliceCookie, "watch", "ready", time.Time{})
	waitDriveWatch(t, f.TI, f.BobCookie, "watch", "ready", time.Time{})
	since := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	bobSince := apiclient.LatestWorkspaceChange(t, f.TI, f.Bob.WorkspaceID)

	streamCtx, disconnect := context.WithTimeout(t.Context(), driveWaitLimit)
	defer disconnect()
	live := apiclient.OpenWorkspaceStream(t, streamCtx, f.TI, f.AliceCookie, nil, since)
	bob := apiclient.OpenWorkspaceStream(t, streamCtx, f.TI, f.BobCookie, nil, bobSince)
	project := filepath.Join(root, "Files", "Project")
	bytes := []byte("externally written")
	apiclient.WriteFixtureFile(t, filepath.Join(project, "Draft.txt"), bytes)
	folderChange, fileChange := apiclient.ReadWorkspaceEvent(t, live), apiclient.ReadWorkspaceEvent(t, live)
	file := getDriveItem(t, f.TI, f.AliceCookie, fileChange.ResourceID)
	if file.Name != "Draft.txt" || file.ParentID != folderChange.ResourceID || file.SizeBytes != int64(len(bytes)) {
		t.Fatalf("external nested file = %+v, folder change = %+v", file, folderChange)
	}
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+"/"+file.ID, nil, f.BobCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
	bobFolder := driveCreateFolder(t, driveFixture{TI: f.TI, AliceCookie: f.BobCookie}, "", "Bob's folder", nil)
	if change := apiclient.ReadWorkspaceEvent(t, bob); change.ResourceID != bobFolder.ID {
		t.Fatalf("Bob's stream received another Workspace's item: %+v", change)
	}

	// An inode match preserves both a folder and its descendants.
	moved := filepath.Join(root, "Photos", "Moved")
	if err := os.Rename(project, moved); err != nil {
		t.Fatal(err)
	}
	folderMove, fileMove := apiclient.ReadWorkspaceEvent(t, live), apiclient.ReadWorkspaceEvent(t, live)
	folder := getDriveItem(t, f.TI, f.AliceCookie, folderMove.ResourceID)
	if folder.ID != folderChange.ResourceID || folder.Name != "Moved" || fileMove.ResourceID != file.ID {
		t.Fatalf("external folder move changed identity: folder %+v, file %+v", folder, fileMove)
	}

	// Hold the original inode outside Drive so the copied bytes have a
	// different inode. Force the disappearance and arrival into two sweeps.
	detached := filepath.Join(t.TempDir(), "source.txt")
	if err := os.Rename(filepath.Join(moved, "Draft.txt"), detached); err != nil {
		t.Fatal(err)
	}
	gone := apiclient.ReadWorkspaceEvent(t, live)
	if gone.ResourceID != file.ID || gone.Op != "delete" {
		t.Fatalf("missing file event = %+v", gone)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+"/"+file.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Music", "Recovered.txt"), bytes)
	recovered := apiclient.ReadWorkspaceEvent(t, live)
	if recovered.ResourceID != file.ID || recovered.Op != "upsert" {
		t.Fatalf("size and hash did not recover the prior identity: %+v", recovered)
	}

	// Resume from a real disconnection after the same data directory is
	// restarted. The startup sweep must reconcile edits made while offline.
	disconnect()
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Music", "Recovered.txt"), []byte("new offline bytes and length"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Offline.txt"), []byte("created while Outpost was stopped"))
	restarted := testutil.NewTestInstance(t, testutil.WithDataDir(f.TI.DataDir))
	waitDriveWatch(t, restarted, f.AliceCookie, "watch", "ready", time.Time{})
	replayCtx, cancel := context.WithTimeout(t.Context(), driveWaitLimit)
	defer cancel()
	replay := apiclient.OpenWorkspaceStream(t, replayCtx, restarted, f.AliceCookie, nil, recovered.Seq)
	catchup := []httpapi.SyncChangeItem{apiclient.ReadWorkspaceEvent(t, replay), apiclient.ReadWorkspaceEvent(t, replay)}
	if !slices.ContainsFunc(catchup, func(c httpapi.SyncChangeItem) bool { return c.ResourceID == file.ID && c.Op == "upsert" }) {
		t.Fatalf("restart replay omitted the offline edit: %+v", catchup)
	}
	offline := driveItemNamed(t, listDrive(t, restarted, f.AliceCookie, "").Items, "Offline.txt")
	if !slices.ContainsFunc(catchup, func(c httpapi.SyncChangeItem) bool { return c.ResourceID == offline.ID && c.Seq > recovered.Seq }) {
		t.Fatalf("restart replay omitted the offline addition: %+v", catchup)
	}
	updated := getDriveItem(t, restarted, f.AliceCookie, file.ID)
	if updated.Name != "Recovered.txt" || updated.SizeBytes != int64(len("new offline bytes and length")) {
		t.Fatalf("stale Drive item after replay: %+v", updated)
	}
}

func TestDriveWatchSuppressesCommittedMutationAndCapturesLaterEdit(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	checked := waitDriveWatch(t, f.TI, f.AliceCookie, "watch", "ready", time.Time{})
	before := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	file, err := f.TI.Instance.Drive().CreateFile(t.Context(), f.Alice.WorkspaceID, "", "commit.txt", strings.NewReader("committed"))
	if err != nil {
		t.Fatal(err)
	}
	checked = waitDriveWatch(t, f.TI, f.AliceCookie, "watch", "ready", *checked.LastChecked)
	assertDriveWatchChanges(t, f, before, file.ID)

	before = apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+file.ID, map[string]string{"name": "renamed.txt"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	checked = waitDriveWatch(t, f.TI, f.AliceCookie, "watch", "ready", *checked.LastChecked)
	assertDriveWatchChanges(t, f, before, file.ID)

	before = apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	name := filepath.Join(root, "renamed.txt")
	info, err := os.Stat(name)
	if err != nil {
		t.Fatal(err)
	}
	apiclient.WriteFixtureFile(t, name, []byte("re-edited"))
	if err := os.Chtimes(name, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	checked = waitDriveWatch(t, f.TI, f.AliceCookie, "watch", "ready", *checked.LastChecked)
	assertDriveWatchChanges(t, f, before, file.ID)

	before = apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	if err := os.Remove(name); err != nil {
		t.Fatal(err)
	}
	waitDriveWatch(t, f.TI, f.AliceCookie, "watch", "ready", *checked.LastChecked)
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+"/"+file.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
	eventuallyDrive(t, "missing grace to expire", func() bool {
		var count int
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(), "SELECT count(*) FROM drive_items WHERE id = ?", file.ID).Scan(&count); err != nil {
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
	f := newDriveFixture(t)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	waitDriveWatch(t, f.TI, f.AliceCookie, "watch", "ready", time.Time{})
	bob := waitDriveWatch(t, f.TI, f.BobCookie, "watch", "ready", time.Time{})
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, driveWatchPath, nil, nil, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusUnauthorized, "unauthenticated")
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveRescanPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusForbidden, "csrf_failed")

	detached := filepath.Join(t.TempDir(), "detached")
	if err := os.Rename(root, detached); err != nil {
		t.Fatal(err)
	}
	stopped := waitDriveWatch(t, f.TI, f.AliceCookie, "polling", "failed", time.Time{})
	if got := getDriveWatch(t, f.TI, f.BobCookie); got.LastChecked == nil || !got.LastChecked.Equal(*bob.LastChecked) {
		t.Fatalf("Alice's watch failure changed Bob's status: before %+v, after %+v", bob, got)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveRescanPath, nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	if queued := apiclient.Decode[drive.WatchStatus](t, raw); queued.State != "checking" {
		t.Fatalf("rescan response = %+v", queued)
	}
	stopped = waitDriveWatch(t, f.TI, f.AliceCookie, "polling", "failed", *stopped.LastChecked)

	// No watch remains on the missing root. Polling alone sees its return,
	// indexes the intervening write, and reinstalls the watch.
	apiclient.WriteFixtureFile(t, filepath.Join(detached, "while-detached.txt"), []byte("still here"))
	if err := os.Rename(detached, root); err != nil {
		t.Fatal(err)
	}
	waitDriveWatch(t, f.TI, f.AliceCookie, "watch", "ready", *stopped.LastChecked)
	driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "while-detached.txt")
}
