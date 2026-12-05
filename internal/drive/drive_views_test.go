package drive_test

import (
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestDriveViewsSortAndRespectDiscoveryClassifications(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	old := time.Unix(-1, 0)
	for _, file := range []struct {
		path, data string
		modified   time.Time
	}{
		{"Files/Alpha.txt", "aaa", old},
		{"Files/Echo.txt", "eee", old},
		{"Files/Zulu.md", "zzzzz", old.Add(time.Hour)},
		{"Music/Latest.txt", "music", old.Add(2 * time.Hour)},
		{"Files/.Dot/nested", "private", old.Add(3 * time.Hour)},
		{"Files/.obsidian/config", "tool config", old},
		{"Files/.DS_Store", "junk", old},
		{"Files/.syncthing.transfer.tmp", "junk", old},
		{"Files/.outpost.upload.tmp", "junk", old},
		{"Files/~$Office.txt", "junk", old},
		{".trash/removed.txt", "trash", old},
		{".outpost/staged.txt", "reserved", old},
	} {
		path := filepath.Join(root, file.path)
		apiclient.WriteFixtureFile(t, path, []byte(file.data))
		if err := os.Chtimes(path, file.modified, file.modified); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"Folder", "Other"} {
		if err := os.Mkdir(filepath.Join(root, "Files", name), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	parent := "?parent_id=" + files.ID

	checkPages := func(query string, want []string) {
		t.Helper()
		query += "&limit=1"
		var got []string
		next := query
		for {
			page := listDrive(t, f.TI, f.AliceCookie, next)
			if len(page.Items) != 1 {
				t.Fatalf("%s expected exactly one item per page, got %+v", next, page)
			}
			got = append(got, page.Items[0].Name)
			if page.NextCursor == nil {
				break
			}
			if len(got) >= len(want) {
				t.Fatalf("%s returned too many pages: %q", query, got)
			}
			next = query + "&cursor=" + url.QueryEscape(*page.NextCursor)
		}
		if !slices.Equal(got, want) {
			t.Fatalf("%s names = %q, want %q", query, got, want)
		}
	}
	checkPages(parent+"&sort=name&order=desc", []string{"Other", "Folder", "Zulu.md", "Echo.txt", "Alpha.txt"})
	checkPages(parent+"&sort=size&order=desc", []string{"Folder", "Other", "Zulu.md", "Alpha.txt", "Echo.txt"})
	checkPages(parent+"&sort=type&order=asc", []string{"Folder", "Other", "Zulu.md", "Alpha.txt", "Echo.txt"})
	checkPages(parent+"&sort=modified&order=asc", []string{"Folder", "Other", "Alpha.txt", "Echo.txt", "Zulu.md"})
	checkPages("?view=recent", []string{"Latest.txt", "Zulu.md", "Alpha.txt", "Echo.txt"})
	checkPages(parent+"&show_hidden=true", []string{".Dot", ".obsidian", "Folder", "Other", "Alpha.txt", "Echo.txt", "Zulu.md"})
	checkPages("?view=recent&show_hidden=true", []string{"nested", "Latest.txt", "Zulu.md", "Alpha.txt", "Echo.txt"})

	visible := listDrive(t, f.TI, f.AliceCookie, parent+"&show_hidden=true")
	dot := driveItemNamed(t, visible.Items, ".Dot")
	tool := driveItemNamed(t, visible.Items, ".obsidian")
	for _, hidden := range []struct {
		folder drive.Item
		child  string
	}{{dot, "nested"}, {tool, "config"}} {
		res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+"?parent_id="+hidden.folder.ID, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, body, http.StatusNotFound, "not_found")
		list := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+hidden.folder.ID+"&show_hidden=true")
		item := driveItemNamed(t, list.Items, hidden.child)
		if !item.Hidden || item.Path != hidden.folder.Path+"/"+hidden.child || !list.Breadcrumbs[1].Hidden {
			t.Fatalf("hidden item metadata: item %+v, breadcrumbs %+v", item, list.Breadcrumbs)
		}
		res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+"/"+item.ID+"?show_hidden=true", nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, body, http.StatusOK, "")
	}
	first := listDrive(t, f.TI, f.AliceCookie, parent+"&limit=1&sort=size")
	for _, other := range []string{parent + "&sort=modified", parent + "&sort=size&order=desc", parent + "&sort=size&show_hidden=true"} {
		res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+other+"&cursor="+url.QueryEscape(*first.NextCursor), nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, body, http.StatusUnprocessableEntity, "invalid_cursor")
	}
}

func TestDriveViewPreferencesAndStarsPersistByWorkspaceAndIdentity(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	const prefsPath = "/api/v1/me/preferences"
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	bobFiles := driveItemNamed(t, listDrive(t, f.TI, f.BobCookie, "").Items, "Notes")
	album := driveCreateFolder(t, f, files.ID, "Album", nil)
	file := filepath.Join(root, "Files", "Album", "song.mp3")
	original := []byte("sample\x00media")
	apiclient.WriteFixtureFile(t, file, original)
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	music := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+album.ID).Items, "song.mp3")

	starsPath := driveItemsPath + "/stars"
	starPayload := func(starred bool, ids ...string) map[string]any {
		return map[string]any{"starred": starred, "item_ids": ids}
	}
	headers := apiclient.SameOriginHeaders(f.TI)
	// A mixed selection rolls back completely if any ID is outside the Workspace.
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, starsPath, starPayload(true, album.ID, bobFiles.ID), f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "not_found")
	if items := listDrive(t, f.TI, f.AliceCookie, "?view=starred").Items; len(items) != 0 {
		t.Fatalf("partially applied rejected selection: %+v", items)
	}
	for _, cookie := range []*http.Cookie{f.BobCookie, f.AdminCookie} {
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, starsPath, starPayload(true, album.ID), cookie, headers)
		apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}
	for _, scope := range []string{auth.ScopeRead, auth.ScopeWrite} {
		status, token := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.BobCookie, scope))
		if status != http.StatusOK || token.Access == "" {
			t.Fatalf("Bob OAuth exchange returned %d", status)
		}
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, starsPath, starPayload(true, album.ID), nil, apiclient.BearerHeader(token.Access))
		if scope == auth.ScopeRead {
			apiclient.AssertStatus(t, resp, raw, http.StatusForbidden, "insufficient_scope")
		} else {
			apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "not_found")
		}
	}

	before := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	for range 2 {
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, starsPath, starPayload(true, music.ID, album.ID), f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	}
	if changes := driveChangesSince(t, f, before); len(changes) != 2 {
		t.Fatalf("star retry should leave one change per item: %+v", changes)
	}
	apiclient.AssertFileBytes(t, file, original)
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPut, driveItemsPath+"/"+music.ID+"/layout",
		map[string]string{"layout": "grid"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "not_found")
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPut, driveItemsPath+"/"+album.ID+"/layout",
		map[string]string{"layout": "grid"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, prefsPath,
		map[string]any{"drive_layout": "grid", "drive_root_layout": "list", "show_hidden_files": true}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+album.ID,
		map[string]string{"name": "Renamed album"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if result := apiclient.Decode[drive.Item](t, raw); !result.Starred || result.ID != album.ID {
		t.Fatalf("star did not follow renamed item: %+v", result)
	}

	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	after := testutil.NewTestInstance(t, testutil.WithDataDir(f.TI.DataDir))
	resp, raw = apiclient.DoJSON(t, after, http.MethodGet, prefsPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	prefs := apiclient.Decode[settings.Preferences](t, raw)
	if prefs.DriveLayout != "grid" || prefs.DriveRootLayout != "list" || !prefs.ShowHiddenFiles {
		t.Fatalf("preferences did not survive restart: %+v", prefs)
	}
	resp, raw = apiclient.DoJSON(t, after, http.MethodGet, prefsPath, nil, f.BobCookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	prefs = apiclient.Decode[settings.Preferences](t, raw)
	if prefs.DriveLayout != "list" || prefs.DriveRootLayout != "default" || prefs.ShowHiddenFiles {
		t.Fatalf("another User's preferences leaked: %+v", prefs)
	}
	if got := listDrive(t, after, f.AliceCookie, "?parent_id="+album.ID).FolderLayout; got != "grid" {
		t.Fatalf("folder layout after rename and restart = %q", got)
	}
	starred := listDrive(t, after, f.AliceCookie, "?view=starred&sort=size&order=desc").Items
	if len(starred) != 2 || starred[0].ID != album.ID || !starred[0].Starred ||
		starred[1].ID != music.ID || starred[1].Path != "Files/Renamed album/song.mp3" {
		t.Fatalf("starred listing after rename and restart: %+v", starred)
	}
	if list := listDrive(t, after, f.BobCookie, "?view=starred"); len(list.Items) != 0 {
		t.Fatalf("another User's stars leaked: %+v", list.Items)
	}
	resp, raw = apiclient.DoJSON(t, after, http.MethodPut, starsPath, starPayload(false, album.ID, music.ID), f.AliceCookie, apiclient.SameOriginHeaders(after))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	resp, raw = apiclient.DoJSON(t, after, http.MethodPut, driveItemsPath+"/"+album.ID+"/layout",
		map[string]string{"layout": "default"}, f.AliceCookie, apiclient.SameOriginHeaders(after))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	if got := listDrive(t, after, f.AliceCookie, "?parent_id="+album.ID).FolderLayout; got != "" {
		t.Fatalf("reset folder layout = %q", got)
	}
	if items := listDrive(t, after, f.AliceCookie, "?view=starred").Items; len(items) != 0 {
		t.Fatalf("unstarred items still listed: %+v", items)
	}
	apiclient.AssertFileBytes(t, filepath.Join(root, "Files", "Renamed album", "song.mp3"), original)
}

func TestDriveViewsUpgradeFromReconciliation(t *testing.T) {
	t.Parallel()
	migrations := testutil.MigrationsBefore(t, "drive_views")

	dataDir := t.TempDir()
	older := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithMigrationsFS(migrations))
	user, cookie := apiclient.SetupAdmin(t, older, "existing@example.test", "existing", testPassword)
	const name = "existing.txt"
	original := []byte("file indexed before the views migration")
	path := filepath.Join(older.WorkspaceStoragePath(t, user.WorkspaceID), name)
	apiclient.WriteFixtureFile(t, path, original)
	// Seed the pre-upgrade index directly: this fixture deliberately omits
	// tables used by the current binary's startup reconciliation.
	existingID, err := id.New(id.PrefixItem)
	if err != nil {
		t.Fatal(err)
	}
	if err := older.DB.WriteQueries().UpsertDriveItem(t.Context(), sqlcgen.UpsertDriveItemParams{
		ID: existingID, WorkspaceID: user.WorkspaceID, RelPath: name, Name: name,
		Kind: "file", SizeBytes: int64(len(original)), Classification: "visible",
	}); err != nil {
		t.Fatal(err)
	}
	if err := older.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	ti := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	// The file is moved away and back below; it must still count as missing,
	// not deleted, when it returns.
	ti.Instance.Drive().SetLocalMissingGrace(driveMissingHeld)
	item := driveItemNamed(t, listDrive(t, ti, cookie, "").Items, name)
	if item.ID != existingID {
		t.Fatalf("views migration changed item ID: %q, want %q", item.ID, existingID)
	}
	resp, raw := apiclient.DoJSON(t, ti, http.MethodPut, driveItemsPath+"/stars",
		map[string]any{"starred": true, "item_ids": []string{item.ID}}, cookie, apiclient.SameOriginHeaders(ti))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")

	moveAndScan := func(from, to string) {
		t.Helper()
		if err := os.Rename(from, to); err != nil {
			t.Fatal(err)
		}
		if err := ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	outside := filepath.Join(t.TempDir(), name)
	moveAndScan(path, outside)
	for _, query := range []string{"", "?sort=size&show_hidden=true", "?view=recent", "?view=starred"} {
		if slices.ContainsFunc(listDrive(t, ti, cookie, query).Items, func(row drive.Item) bool { return row.ID == item.ID }) {
			t.Fatalf("listing %q included the missing item during reconciliation", query)
		}
	}
	resp, raw = apiclient.DoJSON(t, ti, http.MethodGet, driveItemsPath+"/"+item.ID+"?show_hidden=true", nil, cookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "not_found")

	moveAndScan(outside, path)
	restored := driveItemNamed(t, listDrive(t, ti, cookie, "?view=starred").Items, name)
	if !restored.Starred || restored.ID != item.ID {
		t.Fatalf("reconciled item lost its star or identity: %+v", restored)
	}
	apiclient.AssertFileBytes(t, path, original)
}

func TestDriveListingFolderItemCountsAndTimes(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	for _, file := range []string{
		"Files/Reports/a.txt", "Files/Reports/b.txt", "Files/Reports/.hidden.txt", "Files/Reports/Sub/c.txt", "Files/Notes.txt",
		"Files/Archive/old.txt", "Files/Old/1960.txt",
	} {
		apiclient.WriteFixtureFile(t, filepath.Join(root, file), []byte("x"))
	}
	for _, dir := range []string{"Files/Empty", "Files/Old/Nothing"} {
		if err := os.Mkdir(filepath.Join(root, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// A folder's time is the newest time anywhere inside it, so the file in
	// Reports/Sub sets Reports's time. The hidden file is newer still, and
	// counts only when hidden files are shown.
	// Archive's one file falls between Reports's newest direct child and its
	// newest file below, so sorting by direct children alone would misorder
	// them. Old's file predates 1970, and its empty subfolder must not hide it.
	reportsTime := time.Date(2026, 11, 2, 9, 30, 0, 0, time.UTC)
	oldTime := time.Date(1960, 5, 1, 12, 0, 0, 0, time.UTC)
	for name, modified := range map[string]time.Time{
		"Reports/a.txt": reportsTime.Add(-2 * time.Hour), "Reports/b.txt": reportsTime.Add(-time.Hour), "Reports/Sub/c.txt": reportsTime,
		"Reports/.hidden.txt": reportsTime.Add(time.Hour), "Archive/old.txt": reportsTime.Add(-30 * time.Minute), "Old/1960.txt": oldTime,
	} {
		if err := os.Chtimes(filepath.Join(root, "Files", name), modified, modified); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}

	count := func(item drive.Item) int64 {
		t.Helper()
		if item.ItemCount == nil {
			t.Fatalf("folder %q has no item_count", item.Name)
		}
		return *item.ItemCount
	}
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	if got := count(files); got != 5 {
		t.Fatalf("Files item_count = %d, want 5 (Reports, Empty, Archive, Old, Notes.txt)", got)
	}
	if files.ModifiedAt == nil || files.ModifiedAt.Before(reportsTime) {
		t.Fatalf("Files modified_at = %v, want the newest file below it", files.ModifiedAt)
	}
	parent := "?parent_id=" + files.ID
	for _, query := range []string{parent, parent + "&sort=size&order=desc"} {
		items := listDrive(t, f.TI, f.AliceCookie, query).Items
		reports := driveItemNamed(t, items, "Reports")
		if got := count(reports); got != 3 {
			t.Fatalf("%s: Reports item_count = %d, want 3 without the hidden file", query, got)
		}
		if reports.ModifiedAt == nil || !reports.ModifiedAt.Equal(reportsTime) {
			t.Fatalf("%s: Reports modified_at = %v, want %v", query, reports.ModifiedAt, reportsTime)
		}
		if empty := driveItemNamed(t, items, "Empty"); count(empty) != 0 || empty.ModifiedAt != nil {
			t.Fatalf("%s: Empty item_count = %d, modified_at = %v; want 0 and none", query, count(empty), empty.ModifiedAt)
		}
		if old := driveItemNamed(t, items, "Old"); old.ModifiedAt == nil || !old.ModifiedAt.Equal(oldTime) {
			t.Fatalf("%s: Old modified_at = %v, want %v", query, old.ModifiedAt, oldTime)
		}
		if notes := driveItemNamed(t, items, "Notes.txt"); notes.ItemCount != nil {
			t.Fatalf("%s: file has item_count %d", query, *notes.ItemCount)
		}
	}
	// Folders sort by the count and time they show, one item per page so the
	// cursor carries the same values.
	for query, want := range map[string][]string{
		parent + "&sort=size&order=desc":     {"Reports", "Old", "Archive", "Empty"},
		parent + "&sort=modified&order=desc": {"Reports", "Archive", "Empty", "Old"},
	} {
		var folders []string
		cursor := ""
		for page := 0; ; page++ {
			if page > 10 {
				t.Fatalf("%s: too many pages", query)
			}
			listing := listDrive(t, f.TI, f.AliceCookie, query+"&limit=1"+cursor)
			for _, item := range listing.Items {
				if item.Kind == "folder" {
					folders = append(folders, item.Name)
				}
			}
			if listing.NextCursor == nil {
				break
			}
			cursor = "&cursor=" + url.QueryEscape(*listing.NextCursor)
		}
		if !slices.Equal(folders, want) {
			t.Fatalf("%s: folder order = %v, want %v", query, folders, want)
		}
	}
	hidden := listDrive(t, f.TI, f.AliceCookie, parent+"&show_hidden=true").Items
	if reports := driveItemNamed(t, hidden, "Reports"); count(reports) != 4 || reports.ModifiedAt == nil || !reports.ModifiedAt.Equal(reportsTime.Add(time.Hour)) {
		t.Fatalf("show_hidden Reports item_count = %d, modified_at = %v; want 4 and the hidden file's time", count(reports), reports.ModifiedAt)
	}
}
