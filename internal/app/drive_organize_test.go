package app_test

import (
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func TestDriveOrganizeCommitsBytesAndStableIdentities(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	ctx := t.Context()
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	folders := listDrive(t, f.ti, f.aliceCookie, "").Items
	files := driveItemNamed(t, folders, "Files")
	photos := driveItemNamed(t, folders, "Photos")
	music := driveItemNamed(t, folders, "Music")

	folder := driveCreateFolder(t, f, files.ID, "Cafe\u0301", nil)
	if folder.Name != "Café" || folder.ParentID != files.ID {
		t.Fatalf("normalized folder = %+v", folder)
	}
	service := f.ti.Instance.Drive()
	sample, err := service.CreateFile(ctx, f.alice.WorkspaceID, folder.ID, "Draft.txt", strings.NewReader("example\x00bytes"))
	if err != nil {
		t.Fatal(err)
	}
	second, err := service.CreateFile(ctx, f.alice.WorkspaceID, files.ID, "Loose.txt", strings.NewReader("second file"))
	if err != nil {
		t.Fatal(err)
	}
	rename := func(item drive.Item, name string) drive.Item {
		t.Helper()
		res, raw := doJSONReq(t, f.ti, http.MethodPatch, driveItemsPath+"/"+item.ID, map[string]string{"name": name}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		updated := decodeIsolation[drive.Item](t, raw)
		if updated.ID != item.ID || updated.Name != name || updated.ParentID != item.ParentID {
			t.Fatalf("renamed item = %+v; expected ID and parent from %+v", updated, item)
		}
		return updated
	}
	before := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	sample = rename(sample, "draft.txt")
	if err := service.ScanExisting(ctx); err != nil {
		t.Fatal(err)
	}
	if changes := driveChangesSince(t, f, before); len(changes) != 1 || changes[0].ResourceID != sample.ID {
		t.Fatalf("rename plus scan should record one change for the renamed item: %+v", changes)
	}
	folder = rename(folder, "Project")
	assertDriveBytes(t, filepath.Join(root, "Files", "Project", sample.Name), []byte("example\x00bytes"))
	if _, err := os.Stat(filepath.Join(root, "Files", "Café")); !os.IsNotExist(err) {
		t.Fatalf("old folder still exists: %v", err)
	}
	if child := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+folder.ID).Items, sample.Name); child.ID != sample.ID {
		t.Fatalf("folder rename changed descendant ID: %+v", child)
	}

	selection := []string{folder.ID, second.ID}
	before = latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	moved := driveTransfer(t, f, photos.ID, "move", selection)
	if len(moved) != len(selection) {
		t.Fatalf("moved = %+v", moved)
	}
	for i, item := range moved {
		if item.ID != selection[i] || item.ParentID != photos.ID {
			t.Fatalf("wrong moved item %+v", item)
		}
	}
	assertDriveBytes(t, filepath.Join(root, "Photos", "Project", sample.Name), []byte("example\x00bytes"))
	assertDriveBytes(t, filepath.Join(root, "Photos", second.Name), []byte("second file"))
	if items := listDrive(t, f.ti, f.aliceCookie, "?parent_id="+files.ID).Items; len(items) != 0 {
		t.Fatalf("source listing after move: %+v", items)
	}
	if err := service.ScanExisting(ctx); err != nil {
		t.Fatal(err)
	}
	changes := driveChangesSince(t, f, before)
	if len(changes) != 3 || !slices.ContainsFunc(changes, func(change httpapi.SyncChangeItem) bool {
		return change.ResourceID == sample.ID && change.ParentID != nil && *change.ParentID == folder.ID
	}) {
		t.Fatalf("expected one upsert per moved identity including the descendant: %+v", changes)
	}

	// A file edited externally after our move is a fresh change even if
	// the external tool preserves the previous file size and mtime.
	source := filepath.Join(root, "Photos", "Project", sample.Name)
	info, err := os.Stat(source)
	if err != nil {
		t.Fatal(err)
	}
	before = latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	driveFixtureFile(t, source, []byte("updated\x00bytes"))
	if err := os.Chtimes(source, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	if err := service.ScanExisting(ctx); err != nil {
		t.Fatal(err)
	}
	if changes := driveChangesSince(t, f, before); len(changes) != 1 || changes[0].ResourceID != sample.ID {
		t.Fatalf("expected the subsequent external edit to be indexed: %+v", changes)
	}

	copied := driveTransfer(t, f, music.ID, "copy", selection)
	if len(copied) != len(selection) {
		t.Fatalf("copied = %+v", copied)
	}
	for i, item := range copied {
		if item.ID == selection[i] || item.ParentID != music.ID {
			t.Fatalf("wrong copied item %+v", item)
		}
	}
	child := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+copied[0].ID).Items, sample.Name)
	if child.ID == sample.ID {
		t.Fatal("copy reused original descendant identity")
	}
	assertDriveBytes(t, filepath.Join(root, "Music", "Project", sample.Name), []byte("updated\x00bytes"))
	assertDriveBytes(t, filepath.Join(root, "Music", second.Name), []byte("second file"))
	assertDriveBytes(t, filepath.Join(root, "Photos", "Project", sample.Name), []byte("updated\x00bytes"))
	if err := service.ScanExisting(ctx); err != nil {
		t.Fatal(err)
	}
	if again := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+copied[0].ID).Items, sample.Name); again.ID != child.ID {
		t.Fatalf("scan replaced copied identity: %+v", again)
	}

	// Force index rollback after rename has changed the filesystem.
	if _, err := f.ti.DB.Writer().ExecContext(ctx, `CREATE TRIGGER fail_drive_rename
		BEFORE UPDATE OF rel_path ON drive_items WHEN NEW.name = 'Failed.txt'
		BEGIN SELECT RAISE(ABORT, 'fixture index failure'); END`); err != nil {
		t.Fatal(err)
	}
	res, raw := doJSONReq(t, f.ti, http.MethodPatch, driveItemsPath+"/"+sample.ID,
		map[string]string{"name": "Failed.txt"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusInternalServerError, "internal_error")
	assertDriveBytes(t, source, []byte("updated\x00bytes"))
	if _, err := os.Stat(filepath.Join(filepath.Dir(source), "Failed.txt")); !os.IsNotExist(err) {
		t.Fatalf("failed rename left a destination on disk: %v", err)
	}
	if item := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+folder.ID).Items, sample.Name); item.ID != sample.ID {
		t.Fatalf("failed rename changed item identity: %+v", item)
	}

}

func TestDriveOrganizeRejectsUnsafeAndForeignDestinationsBeforeWriting(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	folders := listDrive(t, f.ti, f.aliceCookie, "").Items
	files := driveItemNamed(t, folders, "Files")
	photos := driveItemNamed(t, folders, "Photos")
	foreign := driveItemNamed(t, listDrive(t, f.ti, f.bobCookie, "").Items, "Notes")
	first := driveCreateFolder(t, f, files.ID, "First", nil)
	project := driveCreateFolder(t, f, files.ID, "Café", nil)
	child := driveCreateFolder(t, f, project.ID, "Child", nil)
	// Index the external collision before recording the rejected requests' baseline.
	collision := filepath.Join(root, "Photos", "CAFE\u0301")
	driveFixtureFile(t, collision, []byte("outside Outpost"))
	if err := f.ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+photos.ID).Items, filepath.Base(collision))
	before := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	selection := []string{first.ID, project.ID}

	for _, tc := range []struct {
		method, endpoint string
		body             any
		status           int
		code             string
	}{
		{http.MethodPost, "/folders", map[string]string{"parent_id": foreign.ID, "name": "Explained"}, 404, "not_found"},
		{http.MethodPatch, "/" + foreign.ID, map[string]string{"name": "Explained"}, 404, "not_found"},
		{http.MethodPatch, "/" + project.ID, map[string]string{"name": "LPT².txt"}, 422, "invalid_name"},
		{http.MethodPost, "/folders", map[string]string{"parent_id": files.ID, "name": "../escape"}, 422, "invalid_name"},
		{http.MethodPost, "/folders", map[string]string{"parent_id": photos.ID, "name": "Café"}, 409, "already_exists"},
		{http.MethodPatch, "/" + first.ID, map[string]string{"name": "CAFE\u0301"}, 409, "already_exists"},
		{http.MethodPost, "/transfer", transferBody(foreign.ID, "move", selection), 404, "not_found"},
		{http.MethodPost, "/transfer", transferBody(foreign.ID, "copy", selection), 404, "not_found"},
		{http.MethodPost, "/transfer", transferBody(photos.ID, "move", append([]string{foreign.ID}, selection...)), 404, "not_found"},
		{http.MethodPost, "/transfer", transferBody(photos.ID, "move", selection), 409, "already_exists"},
		{http.MethodPost, "/transfer", transferBody(photos.ID, "copy", selection), 409, "already_exists"},
		{http.MethodPost, "/transfer", transferBody(child.ID, "move", selection), 409, "invalid_destination"},
		{http.MethodPost, "/transfer", transferBody(child.ID, "copy", selection), 409, "invalid_destination"},
		{http.MethodPost, "/transfer", transferBody("", "move", []string{project.ID, child.ID}), 422, "invalid_selection"},
	} {
		res, raw := doJSONReq(t, f.ti, tc.method, driveItemsPath+tc.endpoint, tc.body, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, res, raw, tc.status, tc.code)
	}
	if after := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID); before != after {
		t.Fatalf("rejected actions changed index sequence from %d to %d", before, after)
	}
	assertDriveBytes(t, collision, []byte("outside Outpost"))
	if _, err := os.Stat(filepath.Join(root, "Photos", first.Name)); !os.IsNotExist(err) {
		t.Fatalf("batch collision left the first item at the destination: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "Files", first.Name)); err != nil {
		t.Fatal(err)
	}
}

func TestDriveFolderCreateCanReuseAnExistingBatchDestination(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	files := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	project := driveCreateFolder(t, f, files.ID, "Café", nil)
	file := successfulUpload(t, f, files.ID, "Blocked", []byte("existing file"), nil)
	foreign := driveItemNamed(t, listDrive(t, f.ti, f.bobCookie, "").Items, "Notes")
	if err := os.Symlink("Café", filepath.Join(f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID), "Files", "Alias")); err != nil {
		t.Fatal(err)
	}
	before := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)

	ensure := func(parent, name string) (*http.Response, []byte) {
		return doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/folders",
			map[string]any{"parent_id": parent, "name": name, "reuse_existing": true},
			f.aliceCookie, sameOriginHeaders(f.ti))
	}
	res, raw := ensure(files.ID, "CAFE\u0301")
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if got := decodeIsolation[drive.Item](t, raw); got.ID != project.ID || got.Name != "Café" {
		t.Fatalf("wanted existing folder %+v, got %+v", project, got)
	}
	res, raw = ensure(files.ID, "Blocked")
	assertAccountStatus(t, res, raw, http.StatusConflict, "already_exists")
	res, raw = ensure(files.ID, "Alias")
	assertAccountStatus(t, res, raw, http.StatusConflict, "already_exists")
	res, raw = ensure(foreign.ID, "Child")
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	res, raw = ensure(project.ID, "../escape")
	assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_name")
	res, raw = ensure(project.ID, "Child")
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	child := decodeIsolation[drive.Item](t, raw)
	if changes := driveChangesSince(t, f, before); len(changes) != 1 || changes[0].ResourceID != child.ID {
		t.Fatalf("only the new child should emit a change, got %+v", changes)
	}
	if got := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+files.ID).Items, "Blocked"); got.ID != file.ID {
		t.Fatalf("folder reuse replaced an existing file: %+v", got)
	}
}

func TestDriveFolderCreateReplaysWithoutAnotherWrite(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	before := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	headers := sameOriginHeaders(f.ti)
	headers["Idempotency-Key"] = "2d4428b4-f7a3-475a-a5e5-cf2afe335c00"
	first := driveCreateFolder(t, f, "", "Working", headers)
	retried := driveCreateFolder(t, f, "", "Working", headers)
	if retried.ID != first.ID {
		t.Fatalf("retry gave ID %q instead of %q", retried.ID, first.ID)
	}
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/folders", map[string]string{"name": "Different"}, f.aliceCookie, headers)
	assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "idempotency_key_reused")
	if changes := driveChangesSince(t, f, before); len(changes) != 1 || changes[0].ResourceID != first.ID {
		t.Fatalf("creation and retries should record one change for the new folder: %+v", changes)
	}
}

func TestDriveCopyReportsSkippedEntriesAndRecoversIndexWithoutRestart(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	ctx := t.Context()
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	folders := listDrive(t, f.ti, f.aliceCookie, "").Items
	files := driveItemNamed(t, folders, "Files")
	photos := driveItemNamed(t, folders, "Photos")
	music := driveItemNamed(t, folders, "Music")
	source := driveCreateFolder(t, f, files.ID, "Project", nil)
	sourcePath := filepath.Join(root, "Files", "Project")
	driveFixtureFile(t, filepath.Join(sourcePath, ".obsidian", "settings.json"), []byte("{}"))
	driveFixtureFile(t, filepath.Join(sourcePath, "Notes.txt"), []byte("keep these bytes"))
	if err := os.Symlink("Notes.txt", filepath.Join(sourcePath, "Link.txt")); err != nil {
		t.Fatal(err)
	}
	badName := "external:name.txt"
	driveFixtureFile(t, filepath.Join(sourcePath, badName), []byte("external bytes"))
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/transfer",
		transferBody(photos.ID, "copy", []string{source.ID}), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_source_name")
	if problem := decodeIsolation[httpapi.Problem](t, raw); !strings.Contains(problem.Detail, "Files/Project/"+badName) {
		t.Fatalf("problem should identify the original filename: %+v", problem)
	}
	if err := os.Remove(filepath.Join(sourcePath, badName)); err != nil {
		t.Fatal(err)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/transfer",
		transferBody(photos.ID, "copy", []string{source.ID}), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if result := decodeIsolation[drive.TransferResult](t, raw); len(result.Items) != 1 || result.SkippedEntries != 2 {
		t.Fatalf("copy must report ignored entries: %+v", result)
	}
	assertDriveBytes(t, filepath.Join(sourcePath, ".obsidian", "settings.json"), []byte("{}"))
	assertDriveBytes(t, filepath.Join(root, "Photos", "Project", "Notes.txt"), []byte("keep these bytes"))

	if _, err := f.ti.DB.Writer().ExecContext(ctx, `CREATE TRIGGER fail_drive_copy
		BEFORE INSERT ON drive_items WHEN NEW.rel_path = 'Music/Project/Notes.txt' AND NEW.self_write <> ''
		BEGIN SELECT RAISE(ABORT, 'fixture mutation index failure'); END`); err != nil {
		t.Fatal(err)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/transfer",
		transferBody(music.ID, "copy", []string{source.ID}), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusInternalServerError, "drive_partial_mutation")
	recovered := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+music.ID).Items, "Project")
	driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+recovered.ID).Items, "Notes.txt")
	assertDriveBytes(t, filepath.Join(root, "Music", "Project", "Notes.txt"), []byte("keep these bytes"))
}

func TestDriveOrganizeUsesAttachedWorkspaceStorage(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	original := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	attached := t.TempDir()
	body := []byte("original attachment bytes")
	driveFixtureFile(t, filepath.Join(attached, "Draft.txt"), body)
	res, raw := putWorkspaceStorage(t, f.ti, f.adminCookie, adminUserPath+"/"+f.alice.ID+"/storage", attached)
	assertAccountStatus(t, res, raw, http.StatusOK, "")

	listing := listDrive(t, f.ti, f.aliceCookie, "").Items
	source := driveItemNamed(t, listing, "Draft.txt")
	folder := driveCreateFolder(t, f, "", "Project", nil)
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, driveItemsPath+"/"+source.ID,
		map[string]string{"name": "Report.txt"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if renamed := decodeIsolation[drive.Item](t, raw); renamed.ID != source.ID {
		t.Fatalf("rename changed the attached item's ID: %+v", renamed)
	}

	copies := driveTransfer(t, f, folder.ID, "copy", []string{source.ID})
	if len(copies) != 1 || copies[0].ID == source.ID {
		t.Fatalf("copy did not create a new ID: %+v", copies)
	}
	moved := driveTransfer(t, f, driveCreateFolder(t, f, "", "Files", nil).ID, "move", []string{source.ID})
	if len(moved) != 1 || moved[0].ID != source.ID {
		t.Fatalf("move did not preserve the attached item's ID: %+v", moved)
	}
	assertDriveBytes(t, filepath.Join(attached, "Project", "Report.txt"), body)
	assertDriveBytes(t, filepath.Join(attached, "Files", "Report.txt"), body)
	for _, name := range []string{"Project", "Report.txt", filepath.Join("Files", "Report.txt")} {
		if _, err := os.Stat(filepath.Join(original, name)); !os.IsNotExist(err) {
			t.Fatalf("organizing attached storage changed the default root at %q: %v", name, err)
		}
	}
}

func TestDriveStartupReapsOnlyOwnedCopyStages(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	marker, err := os.ReadFile(filepath.Join(f.ti.DataDir, "storage", ".outpost-storage-id"))
	if err != nil {
		t.Fatal(err)
	}
	tail := uuid.NewString() + ".tmp"
	owned := filepath.Join(root, "Files", ".outpost.copy."+strings.TrimSpace(string(marker))+"."+tail)
	unrelated := filepath.Join(root, "Files", ".outpost.copy."+uuid.NewString()+"."+tail)
	for _, folder := range []string{owned, unrelated} {
		if err := os.Mkdir(folder, 0o700); err != nil {
			t.Fatal(err)
		}
		driveFixtureFile(t, filepath.Join(folder, "Staged.txt"), []byte("incomplete copy"))
	}
	if err := f.ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	assertDriveBytes(t, filepath.Join(owned, "Staged.txt"), []byte("incomplete copy"))
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	restarted := testutil.NewTestInstance(t, testutil.WithDataDir(f.ti.DataDir))
	driveItemNamed(t, listDrive(t, restarted, f.aliceCookie, "").Items, "Files")
	if _, err := os.Stat(owned); !os.IsNotExist(err) {
		t.Fatalf("startup did not remove abandoned stage: %v", err)
	}
	assertDriveBytes(t, filepath.Join(unrelated, "Staged.txt"), []byte("incomplete copy"))
}

func driveCreateFolder(t *testing.T, f isolationFixture, parent, name string, headers map[string]string) drive.Item {
	t.Helper()
	if headers == nil {
		headers = sameOriginHeaders(f.ti)
	}
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/folders", map[string]string{"parent_id": parent, "name": name}, f.aliceCookie, headers)
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	return decodeIsolation[drive.Item](t, raw)
}

func transferBody(dest, action string, ids []string) map[string]any {
	return map[string]any{"destination_id": dest, "operation": action, "item_ids": ids}
}

func driveTransfer(t *testing.T, f isolationFixture, dest, action string, ids []string) []drive.Item {
	t.Helper()
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/transfer", transferBody(dest, action, ids), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	return decodeIsolation[struct {
		Items []drive.Item `json:"items"`
	}](t, raw).Items
}

func driveChangesSince(t *testing.T, f isolationFixture, before int64) []httpapi.SyncChangeItem {
	t.Helper()
	res, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/sync/changes?pillars=drive&since="+strconv.FormatInt(before, 10), nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	return decodeIsolation[httpapi.SyncChangesResponseBody](t, raw).Items
}
