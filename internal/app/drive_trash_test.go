package app_test

import (
	"context"
	"errors"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const driveTrashPath = "/api/v1/drive/trash"

func trashSelection(ids ...string) map[string][]string {
	return map[string][]string{"item_ids": ids}
}

func trashDriveSelection(t *testing.T, f isolationFixture, ids ...string) {
	t.Helper()
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveTrashPath, trashSelection(ids...), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
}

func listDriveTrash(t *testing.T, f isolationFixture, query string) drive.TrashListing {
	t.Helper()
	res, raw := doJSONReq(t, f.ti, http.MethodGet, driveTrashPath+query, nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	return decodeIsolation[drive.TrashListing](t, raw)
}

func restoreDriveItem(t *testing.T, f isolationFixture, itemID string) drive.RestoreResult {
	t.Helper()
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveTrashPath+"/"+itemID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	return decodeIsolation[drive.RestoreResult](t, raw)
}

func assertPathAbsent(t *testing.T, rel string) {
	t.Helper()
	if _, err := os.Lstat(rel); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("expected %s to be absent, stat returned %v", rel, err)
	}
}

func TestDriveTrashSelectionAndCollisionSafeRestore(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	files := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	parent := driveCreateFolder(t, f, files.ID, "Parent", nil)
	project := driveCreateFolder(t, f, parent.ID, "Project", nil)
	child, err := f.ti.Instance.Drive().CreateFile(t.Context(), f.alice.WorkspaceID, project.ID, "Draft.txt", strings.NewReader("project draft"))
	if err != nil {
		t.Fatal(err)
	}
	report, err := f.ti.Instance.Drive().CreateFile(t.Context(), f.alice.WorkspaceID, parent.ID, "Report.pdf", strings.NewReader("original report"))
	if err != nil {
		t.Fatal(err)
	}
	// Hidden descendants move as part of their container. An external Trash
	// entry is invisible to Outpost and survives Empty Trash.
	draftPath := filepath.Join("Files", "Parent", "Project", "Draft.txt")
	dotfile := filepath.Join("Files", "Parent", "Project", ".metadata")
	externalTrash := filepath.Join(root, ".trash", "obsidian.md")
	driveFixtureFile(t, filepath.Join(root, dotfile), []byte("hidden"))
	driveFixtureFile(t, externalTrash, []byte("external trash"))
	scanDriveDownloads(t, f.ti)
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveTrashPath,
		trashSelection(project.ID, project.ID), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_selection")
	if _, err := os.Stat(filepath.Join(root, draftPath)); err != nil {
		t.Fatal(err)
	}

	res, raw = doJSONReq(t, f.ti, http.MethodPut, driveItemsPath+"/stars",
		map[string]any{"item_ids": []string{child.ID}, "starred": true}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	before := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	stream := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, before)
	trashDriveSelection(t, f, child.ID, report.ID, project.ID)
	events := make(map[string]string)
	for range 6 {
		c := readWorkspaceEvent(t, stream)
		events[c.ResourceType+":"+c.ResourceID] = c.Op
	}
	cancel()
	if events["item:"+project.ID] != "delete" || events["item:"+child.ID] != "delete" ||
		events["item:"+report.ID] != "delete" || events["trash_item:"+project.ID] != "upsert" ||
		events["trash_item:"+report.ID] != "upsert" {
		t.Fatalf("unexpected Drive SSE changes: %v", events)
	}

	assertPathAbsent(t, filepath.Join(root, draftPath))
	assertDriveBytes(t, filepath.Join(root, ".trash", project.ID, "Draft.txt"), []byte("project draft"))
	assertDriveBytes(t, filepath.Join(root, ".trash", project.ID, ".metadata"), []byte("hidden"))
	scanDriveDownloads(t, f.ti)
	if children := listDrive(t, f.ti, f.aliceCookie, "?parent_id="+parent.ID).Items; len(children) != 0 {
		t.Fatalf("ordinary listing exposed Trash: %+v", children)
	}
	for _, endpoint := range []string{
		driveItemsPath + "/" + child.ID,
		driveItemsPath + "/" + child.ID + "?show_hidden=true",
		driveItemsPath + "?show_hidden=true&parent_id=" + project.ID,
		itemDownloadPath(child.ID),
	} {
		res, raw := doJSONReq(t, f.ti, http.MethodGet, endpoint, nil, f.aliceCookie, nil)
		assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	}

	for _, query := range []string{"?show_hidden=true", "?show_hidden=true&view=recent", "?show_hidden=true&view=starred"} {
		if items := listDrive(t, f.ti, f.aliceCookie, query).Items; slices.ContainsFunc(items, func(item drive.Item) bool {
			return item.ID == child.ID || item.ID == project.ID || item.ID == report.ID
		}) {
			t.Fatalf("ordinary listing %q exposed Trash: %+v", query, items)
		}
	}
	page := listDriveTrash(t, f, "?limit=1")
	if page.RetentionDays != 30 || !page.HasMore || len(page.Items) != 1 || page.NextCursor == nil {
		t.Fatalf("unexpected first Trash page %+v", page)
	}
	next := listDriveTrash(t, f, "?limit=1&cursor="+url.QueryEscape(*page.NextCursor))
	if next.HasMore || len(next.Items) != 1 || next.Items[0].ID == page.Items[0].ID {
		t.Fatalf("unexpected next Trash page %+v", next)
	}
	expectations := map[string]struct {
		path string
		size int64
	}{
		project.ID: {"Files/Parent/Project", int64(len("project draft") + len("hidden"))},
		report.ID:  {"Files/Parent/Report.pdf", int64(len("original report"))},
	}
	for _, item := range []drive.TrashItem{page.Items[0], next.Items[0]} {
		want := expectations[item.ID]
		if item.OriginalPath != want.path || item.SizeBytes != want.size || !item.ExpiresAt.Equal(f.ti.Clock.Now().Add(30*24*time.Hour)) {
			t.Fatalf("incorrect Trash metadata: %+v", item)
		}
	}

	// Restore under a recreated original parent. Case-equivalent names and
	// an already occupied first suffix both require a fresh candidate.
	if err := os.Remove(filepath.Join(root, "Files", "Parent")); err != nil {
		t.Fatal(err)
	}
	before = latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	restored := restoreDriveItem(t, f, project.ID)
	if restored.Path != "Files/Parent/Project" || restored.Item.ID != project.ID || restored.Item.ParentID == parent.ID {
		t.Fatalf("folder restored with wrong path or IDs: %+v", restored)
	}
	assertDriveBytes(t, filepath.Join(root, draftPath), []byte("project draft"))
	assertDriveBytes(t, filepath.Join(root, dotfile), []byte("hidden"))
	if got := getDriveItem(t, f.ti, f.aliceCookie, child.ID); got.ParentID != project.ID || !got.Starred {
		t.Fatalf("restored child lost its identity or parent: %+v", got)
	}
	changes := driveChangesSince(t, f, before)
	for _, event := range []struct{ resource, id, op string }{
		{"item", project.ID, "upsert"}, {"item", child.ID, "upsert"}, {"trash_item", project.ID, "delete"},
	} {
		if !slices.ContainsFunc(changes, func(c httpapi.SyncChangeItem) bool {
			return c.ResourceType == event.resource && c.ResourceID == event.id && c.Op == event.op
		}) {
			t.Fatalf("missing restore change %+v in %+v", event, changes)
		}
	}

	for _, name := range []string{"REPORT.pdf", "Report (restored).pdf"} {
		driveFixtureFile(t, filepath.Join(root, "Files", "Parent", name), []byte("newer"))
	}
	restored = restoreDriveItem(t, f, report.ID)
	if restored.Path != "Files/Parent/Report (restored 2).pdf" || restored.Item.ID != report.ID {
		t.Fatalf("collision restore = %+v", restored)
	}
	for _, name := range []string{"REPORT.pdf", "Report (restored).pdf"} {
		assertDriveBytes(t, filepath.Join(root, "Files", "Parent", name), []byte("newer"))
	}
	assertDriveBytes(t, filepath.Join(root, filepath.FromSlash(restored.Path)), []byte("original report"))

	trashDriveSelection(t, f, report.ID)
	res, raw = doJSONReq(t, f.ti, http.MethodDelete, driveTrashPath+"/"+report.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	assertPathAbsent(t, filepath.Join(root, ".trash", report.ID))
	res, raw = doJSONReq(t, f.ti, http.MethodPost, driveTrashPath+"/"+report.ID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	trashDriveSelection(t, f, project.ID)
	res, raw = doJSONReq(t, f.ti, http.MethodDelete, driveTrashPath, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	assertPathAbsent(t, filepath.Join(root, ".trash", project.ID))
	assertDriveBytes(t, externalTrash, []byte("external trash"))
	if items := listDriveTrash(t, f, "").Items; len(items) != 0 {
		t.Fatalf("Trash remained populated after emptying: %+v", items)
	}
}

func TestDriveTrashListsOnlyItemsFromAFolder(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	top := listDrive(t, f.ti, f.aliceCookie, "").Items
	notes := driveItemNamed(t, top, "Notes")
	files := driveItemNamed(t, top, "Files")
	work := driveCreateFolder(t, f, notes.ID, "Work", nil)
	// "Notes archive" sorts between "Notes/" and "Notes0" only by prefix, and must not match.
	archive := driveCreateFolder(t, f, files.ID, "Notes archive", nil)
	create := func(parent, name string) string {
		item, err := f.ti.Instance.Drive().CreateFile(t.Context(), f.alice.WorkspaceID, parent, name, strings.NewReader(name))
		if err != nil {
			t.Fatal(err)
		}
		return item.ID
	}
	plan := create(work.ID, "Plan.md")
	ideas := create(notes.ID, "Ideas.md")
	report := create(files.ID, "Report.md")
	old := create(archive.ID, "Old.md")
	trashDriveSelection(t, f, plan, ideas, report, old)

	ids := func(items []drive.TrashItem) []string {
		out := make([]string, 0, len(items))
		for _, item := range items {
			out = append(out, item.ID)
		}
		slices.Sort(out)
		return out
	}
	want := []string{ideas, plan}
	slices.Sort(want)
	if got := ids(listDriveTrash(t, f, "?under=Notes").Items); !slices.Equal(got, want) {
		t.Fatalf("Notes Trash = %v, want %v", got, want)
	}
	if got := ids(listDriveTrash(t, f, "?under="+url.QueryEscape("Notes/Work")).Items); !slices.Equal(got, []string{plan}) {
		t.Fatalf("Notes/Work Trash = %v, want %v", got, []string{plan})
	}
	if got := listDriveTrash(t, f, "").Items; len(got) != 4 {
		t.Fatalf("whole Trash has %d items, want 4", len(got))
	}

	// Paging keeps the filter, and a cursor from another filter is refused.
	first := listDriveTrash(t, f, "?under=Notes&limit=1")
	if !first.HasMore || first.NextCursor == nil {
		t.Fatalf("unexpected first Notes page %+v", first)
	}
	second := listDriveTrash(t, f, "?under=Notes&limit=1&cursor="+url.QueryEscape(*first.NextCursor))
	if got := ids(append(first.Items, second.Items...)); second.HasMore || !slices.Equal(got, want) {
		t.Fatalf("paged Notes Trash = %v (more %v), want %v", got, second.HasMore, want)
	}
	res, raw := doJSONReq(t, f.ti, http.MethodGet, driveTrashPath+"?limit=1&cursor="+url.QueryEscape(*first.NextCursor), nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "")

	for _, under := range []string{"/Notes", "Notes/", "../Notes", "Notes/../Files", "."} {
		res, raw := doJSONReq(t, f.ti, http.MethodGet, driveTrashPath+"?under="+url.QueryEscape(under), nil, f.aliceCookie, nil)
		assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_trash_folder")
	}
}

func TestDriveTrashWorkspaceAndBearerIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	aliceOne := seedDownloadFile(t, f, "Alice one.txt", "private")
	aliceTwo := seedDownloadFile(t, f, "Alice two.txt", "also private")
	bobFixture := isolationFixture{ti: f.ti, alice: f.bob, aliceCookie: f.bobCookie}
	bob := seedDownloadFile(t, bobFixture, "Bob.txt", "another Workspace")
	trashDriveSelection(t, f, aliceOne.ID, aliceTwo.ID)

	token := func(cookie *http.Cookie, scopes string) map[string]string {
		t.Helper()
		status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, cookie, scopes))
		if status != http.StatusOK || tokens.Access == "" {
			t.Fatalf("OAuth exchange status %d", status)
		}
		return bearer(tokens.Access)
	}
	bobWrite := token(f.bobCookie, "workspace:read workspace:write")
	aliceRead := token(f.aliceCookie, "workspace:read")
	page := listDriveTrash(t, f, "?limit=1")
	if page.NextCursor == nil {
		t.Fatal("expected a cursor for Alice's Trash")
	}

	// A valid mixed selection must be rejected before Bob's first item moves.
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveTrashPath, trashSelection(bob.ID, aliceOne.ID), nil, bobWrite)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	if got := getDriveItem(t, f.ti, f.bobCookie, bob.ID); got.ID != bob.ID {
		t.Fatalf("a rejected selection changed Bob's item: %+v", got)
	}
	// Repeat with an active foreign item in the second slot.
	active := seedDownloadFile(t, f, "Alice active.txt", "private")
	res, raw = doJSONReq(t, f.ti, http.MethodPost, driveTrashPath, trashSelection(bob.ID, active.ID), nil, bobWrite)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	getDriveItem(t, f.ti, f.bobCookie, bob.ID)

	for _, test := range []struct{ method, endpoint string }{
		{http.MethodPost, driveTrashPath + "/" + aliceOne.ID + "/restore"},
		{http.MethodDelete, driveTrashPath + "/" + aliceOne.ID},
	} {
		res, raw := doJSONReq(t, f.ti, test.method, test.endpoint, nil, nil, bobWrite)
		assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
		res, raw = doJSONReq(t, f.ti, test.method, test.endpoint, nil, nil, aliceRead)
		assertAccountStatus(t, res, raw, http.StatusForbidden, "insufficient_scope")
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, driveTrashPath+"?cursor="+url.QueryEscape(*page.NextCursor), nil, nil, bobWrite)
	assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "")
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		res, raw := doJSONReq(t, f.ti, http.MethodGet, driveTrashPath, nil, cookie, nil)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		if list := decodeIsolation[drive.TrashListing](t, raw); len(list.Items) != 0 {
			t.Fatalf("Trash exposed another Workspace's items: %+v", list)
		}
	}
	res, raw = doJSONReq(t, f.ti, http.MethodDelete, driveTrashPath, nil, nil, bobWrite)
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	res, raw = doJSONReq(t, f.ti, http.MethodGet, driveTrashPath, nil, nil, aliceRead)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if list := decodeIsolation[drive.TrashListing](t, raw); len(list.Items) != 2 {
		t.Fatalf("other Workspace affected Alice's Trash: %+v", list)
	}
}

func TestDriveTrashExpiresAndPurgesAfterRestart(t *testing.T) {
	t.Parallel()
	env := testutil.WithEnv(map[string]string{"OUTPOST_DRIVE_TRASH_RETENTION_DAYS": "1"})
	f := newIsolationFixture(t, env)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	before := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	item := seedDownloadFile(t, f, "Expired.txt", "past its deadline")
	trashDriveSelection(t, f, item.ID)
	stash := filepath.Join(root, ".trash", item.ID)
	if list := listDriveTrash(t, f, ""); list.RetentionDays != 1 || len(list.Items) != 1 {
		t.Fatalf("wrong configured Trash retention: %+v", list)
	}
	assertDriveBytes(t, stash, []byte("past its deadline"))
	restartDriveTrashFixture(t, &f, f.ti.Clock.Now().Add(24*time.Hour), env)
	waitDriveWatch(t, f.ti, f.aliceCookie, "watch", "ready", time.Time{})
	assertPathAbsent(t, stash)
	if items := listDriveTrash(t, f, "").Items; len(items) != 0 {
		t.Fatalf("expired Trash entry remained recoverable: %+v", items)
	}
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveTrashPath+"/"+item.ID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	if !slices.ContainsFunc(driveChangesSince(t, f, before), func(c httpapi.SyncChangeItem) bool {
		return c.ResourceID == item.ID && c.ResourceType == "trash_item" && c.Op == "delete"
	}) {
		t.Fatal("expiry did not publish a Trash deletion")
	}
}

func TestDriveTrashReplaysInterruptedRenames(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	file := seedDownloadFile(t, f, "Interrupted.txt", "recover after a crash")
	start := f.ti.Clock.Now()
	stash := filepath.Join(root, ".trash", file.ID)
	var observed string
	// Leave the durable intent and the committed rename, with no index
	// commit. Use the old identity encoding for both rows.
	writeInterruptedTrash(t, f, func(store *db.Store) {
		if err := store.Reader().QueryRowContext(t.Context(), "SELECT local_identity FROM drive_items WHERE id = ?", file.ID).Scan(&observed); err != nil {
			t.Fatal(err)
		}
		legacy, _, _ := strings.Cut(observed, "@")
		if _, err := store.Writer().ExecContext(t.Context(), "UPDATE drive_items SET local_identity = ? WHERE id = ?", legacy, file.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := store.Writer().ExecContext(t.Context(), `INSERT INTO drive_trash_items
			(workspace_id,item_id,original_path,kind,size_bytes,expires_at,storage_identity,state)
			SELECT workspace_id,id,rel_path,kind,size_bytes,?,local_identity,'moving' FROM drive_items WHERE id = ?`,
			start.Add(30*24*time.Hour).Unix(), file.ID); err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(filepath.Dir(stash), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(filepath.Join(root, file.Name), stash); err != nil {
			t.Fatal(err)
		}
	})
	restartDriveTrashFixture(t, &f, start)
	waitDriveWatch(t, f.ti, f.aliceCookie, "watch", "ready", time.Time{})
	if items := listDriveTrash(t, f, "").Items; len(items) != 1 || items[0].ID != file.ID || items[0].OriginalPath != file.Name {
		t.Fatalf("startup did not recover the interrupted trash: %+v", items)
	}
	var recovered string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), "SELECT local_identity FROM drive_items WHERE id = ?", file.ID).Scan(&recovered); err != nil {
		t.Fatal(err)
	}
	if recovered != observed {
		t.Fatalf("recovered Trash identity = %q, want observed identity %q", recovered, observed)
	}

	target := filepath.Join(root, "Recreated", file.Name)
	writeInterruptedTrash(t, f, func(store *db.Store) {
		if _, err := store.Writer().ExecContext(t.Context(), "UPDATE drive_trash_items SET state = 'restoring', restore_path = ? WHERE item_id = ?",
			"Recreated/"+file.Name, file.ID); err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(filepath.Dir(target), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(stash, target); err != nil {
			t.Fatal(err)
		}
		if _, err := store.Writer().ExecContext(t.Context(), `CREATE TRIGGER fail_trash_recovery
			BEFORE UPDATE OF rel_path ON drive_items WHEN NEW.name = 'Interrupted.txt' AND OLD.rel_path LIKE '.trash/%'
			BEGIN SELECT RAISE(ABORT, 'fixture restore index failure'); END`); err != nil {
			t.Fatal(err)
		}
		driveFixtureFile(t, filepath.Join(root, "Fresh.txt"), []byte("arrived while offline"))
	})
	restartDriveTrashFixture(t, &f, start)
	waitDriveWatch(t, f.ti, f.aliceCookie, "watch", "failed", time.Time{})
	driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Fresh.txt")
	parent := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Recreated")
	if got := listDrive(t, f.ti, f.aliceCookie, "?parent_id="+parent.ID).Items; len(got) != 0 {
		t.Fatalf("normal discovery published a restore with an unresolved journal: %+v", got)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), "DROP TRIGGER fail_trash_recovery"); err != nil {
		t.Fatal(err)
	}
	scanDriveDownloads(t, f.ti)
	assertDriveBytes(t, target, []byte("recover after a crash"))
	if got := getDriveItem(t, f.ti, f.aliceCookie, file.ID); got.ParentID != parent.ID {
		t.Fatalf("interrupted restore lost its identity: %+v", got)
	}
	if items := listDriveTrash(t, f, "").Items; len(items) != 0 {
		t.Fatalf("interrupted restore left a Trash entry: %+v", items)
	}
}

func TestDriveTrashCanRetryAfterIndexRollback(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	item := seedDownloadFile(t, f, "Retry.txt", "retry these bytes")
	original, stash := filepath.Join(root, item.Name), filepath.Join(root, ".trash", item.ID)
	trigger := func(sql string) {
		t.Helper()
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(), sql); err != nil {
			t.Fatal(err)
		}
	}

	trigger(`CREATE TRIGGER fail_trash_index
		BEFORE UPDATE OF rel_path ON drive_items WHEN OLD.name = 'Retry.txt' AND NEW.rel_path LIKE '.trash/%'
		BEGIN SELECT RAISE(ABORT, 'fixture trash index failure'); END`)
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveTrashPath, trashSelection(item.ID), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusInternalServerError, "internal_error")
	assertDriveBytes(t, original, []byte("retry these bytes"))
	assertPathAbsent(t, stash)
	trigger("DROP TRIGGER fail_trash_index")
	trashDriveSelection(t, f, item.ID)

	trigger(`CREATE TRIGGER fail_restore_index
		BEFORE UPDATE OF rel_path ON drive_items WHEN NEW.name = 'Retry.txt' AND OLD.rel_path LIKE '.trash/%'
		BEGIN SELECT RAISE(ABORT, 'fixture restore index failure'); END`)
	endpoint := driveTrashPath + "/" + item.ID + "/restore"
	res, raw = doJSONReq(t, f.ti, http.MethodPost, endpoint, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusInternalServerError, "internal_error")
	assertPathAbsent(t, original)
	assertDriveBytes(t, stash, []byte("retry these bytes"))
	if items := listDriveTrash(t, f, "").Items; len(items) != 1 || items[0].ID != item.ID {
		t.Fatalf("rollback did not restore the recoverable Trash entry: %+v", items)
	}
	trigger("DROP TRIGGER fail_restore_index")
	if restored := restoreDriveItem(t, f, item.ID); restored.Item.ID != item.ID {
		t.Fatalf("retry lost the item identity: %+v", restored)
	}
	assertDriveBytes(t, original, []byte("retry these bytes"))
}

func TestDriveTrashRetiresAnExternallyReplacedEntry(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	item := seedDownloadFile(t, f, "External.txt", "original bytes")
	trashDriveSelection(t, f, item.ID)
	stash := filepath.Join(root, ".trash", item.ID)
	outside := filepath.Join(t.TempDir(), "moved.txt")
	if err := os.Rename(stash, outside); err != nil {
		t.Fatal(err)
	}
	driveFixtureFile(t, stash, []byte("external replacement"))

	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveTrashPath+"/"+item.ID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNotFound, "trash_item_missing")
	if items := listDriveTrash(t, f, "").Items; len(items) != 0 {
		t.Fatalf("Trash still offered an item whose stored identity is gone: %+v", items)
	}
	assertPathAbsent(t, filepath.Join(root, item.Name))
	assertDriveBytes(t, stash, []byte("external replacement"))
	assertDriveBytes(t, outside, []byte("original bytes"))
}

func writeInterruptedTrash(t *testing.T, f isolationFixture, write func(*db.Store)) {
	t.Helper()
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	store, err := db.Open(t.Context(), db.OpenOptions{DataDir: f.ti.DataDir})
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	write(store)
}

func restartDriveTrashFixture(t *testing.T, f *isolationFixture, start time.Time, opts ...testutil.Option) {
	t.Helper()
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.ti = testutil.NewTestInstance(t, append(opts, testutil.WithDataDir(f.ti.DataDir), testutil.WithStartTime(start))...)
	f.aliceCookie = loginAccount(t, f.ti, "alice", isolationPassword)
}
