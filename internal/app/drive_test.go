package app_test

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
	"testing/iotest"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const driveItemsPath = "/api/v1/drive/items"

func TestDriveUpgradesPhaseZeroAndDiscoversPlainFiles(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	user, legacySlug := phaseZeroDriveAccount(t, dataDir)
	root := filepath.Join(dataDir, "storage", "users", legacySlug)
	original := []byte{0x43, 0x52, 0x0d, 0x0a, 0x0, 0xff}
	oddName := "old: report [final]?.txt"
	decomposed := "cafe\u0301.md"
	for _, file := range []string{
		oddName, "Notes", filepath.Join("Files", "Projects", decomposed), ".private",
		".DS_Store", ".syncthing.test.tmp", ".outpost.stage.tmp", "~$office.txt",
		filepath.Join(".trash", "trashed.txt"), filepath.Join(".obsidian", "configuration.json"),
		filepath.Join(".git", "config"), filepath.Join(".stfolder", "marker"),
	} {
		driveFixtureFile(t, filepath.Join(root, file), original)
	}
	outside := t.TempDir()
	driveFixtureFile(t, filepath.Join(outside, "outside.txt"), original)
	if err := os.Symlink(outside, filepath.Join(root, "Videos")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("Files", filepath.Join(root, "also-ignore")); err != nil {
		t.Fatal(err)
	}
	for i := range 140 {
		driveFixtureFile(t, filepath.Join(root, "Files", fmt.Sprintf("page-%03d.txt", i)), original)
	}

	ti := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	cookie := loginAccount(t, ti, user.Email, isolationPassword)
	if got := ti.WorkspaceStoragePath(t, user.WorkspaceID); got != root {
		t.Fatalf("legacy slug changed: %q", got)
	}
	assertPhaseZeroBackup(t, ti, user.ID, legacySlug)

	rootPage := listDrive(t, ti, cookie, "")
	names := make([]string, 0, len(rootPage.Items))
	for _, item := range rootPage.Items {
		names = append(names, item.Name)
	}
	if !slices.Equal(names, []string{"Files", "Notes", oddName}) {
		t.Fatalf("unexpected visible names: %q", names)
	}
	files := driveItemNamed(t, rootPage.Items, "Files")
	if item := driveItemNamed(t, rootPage.Items, "Notes"); item.Kind != "file" {
		t.Fatalf("occupied Notes path changed: %+v", item)
	}
	query := "?parent_id=" + files.ID + "&limit=13"
	var all []drive.Item
	for page := listDrive(t, ti, cookie, query); ; page = listDrive(t, ti, cookie, query+"&cursor="+url.QueryEscape(*page.NextCursor)) {
		all = append(all, page.Items...)
		if !page.HasMore {
			if page.NextCursor != nil {
				t.Fatal("terminal page has a cursor")
			}
			break
		}
		if page.NextCursor == nil || len(all) > 141 {
			t.Fatal("pagination lost its position")
		}
	}
	if len(all) != 141 || all[0].Name != "Projects" {
		t.Fatalf("incorrect folders-first listing: %d rows", len(all))
	}
	for i, item := range all[1:] {
		if item.Name != fmt.Sprintf("page-%03d.txt", i) {
			t.Fatalf("wrong page order at %d: %q", i, item.Name)
		}
	}
	projects := all[0]
	tree := listDrive(t, ti, cookie, "?parent_id="+files.ID+"&folders_only=true")
	if len(tree.Items) != 1 || tree.Items[0].ID != projects.ID {
		t.Fatalf("folder tree contains %+v", tree.Items)
	}
	nested := listDrive(t, ti, cookie, "?parent_id="+projects.ID)
	if len(nested.Breadcrumbs) != 2 || nested.Breadcrumbs[0].ID != files.ID || nested.Breadcrumbs[1].ID != projects.ID {
		t.Fatalf("wrong breadcrumbs: %+v", nested.Breadcrumbs)
	}
	note := driveItemNamed(t, nested.Items, decomposed)
	if note.SizeBytes != int64(len(original)) || note.ParentID != projects.ID {
		t.Fatalf("incorrect original file metadata: %+v", note)
	}
	for rel, want := range map[string]string{".private": "hidden", ".obsidian/configuration.json": "external_tool",
		".git/config": "external_tool", ".stfolder/marker": "external_tool"} {
		row, err := ti.DB.Queries().GetDriveItemByPath(t.Context(), sqlcgen.GetDriveItemByPathParams{WorkspaceID: user.WorkspaceID, RelPath: rel})
		if err != nil || row.Classification != want {
			t.Fatalf("discovery of %q = %+v, error %v", rel, row, err)
		}
		res, raw := doJSONReq(t, ti, http.MethodGet, driveItemsPath+"/"+row.ID, nil, cookie, nil)
		assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	}
	if _, err := ti.DB.Writer().ExecContext(t.Context(), "UPDATE users SET storage_slug = 'elsewhere' WHERE id = ?", user.ID); err == nil {
		t.Fatal("storage slug could be changed")
	}

	// Restart on the same directory. New scans keep IDs for known paths, and
	// remove old index entries without touching any file bytes.
	if err := ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(root, "Files", "page-000.txt")); err != nil {
		t.Fatal(err)
	}
	after := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	nestedAfter := listDrive(t, after, cookie, "?parent_id="+projects.ID)
	if got := driveItemNamed(t, nestedAfter.Items, decomposed); got.ID != note.ID {
		t.Fatalf("same file has a different ID after restart: %q != %q", got.ID, note.ID)
	}
	res, raw := driveGetAfterIndex(t, after, cookie, driveItemsPath+"/"+all[1].ID)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	for _, file := range []string{oddName, "Notes", filepath.Join("Files", "Projects", decomposed), ".DS_Store", filepath.Join(".trash", "trashed.txt"),
		filepath.Join(".obsidian", "configuration.json"), filepath.Join(".git", "config"), filepath.Join(".stfolder", "marker")} {
		assertDriveBytes(t, filepath.Join(root, file), original)
	}
	assertDriveBytes(t, filepath.Join(outside, "outside.txt"), original)
}

func TestDriveNewAccountsDoNotClaimExistingDirectories(t *testing.T) {
	t.Parallel()
	localRoot := t.TempDir()
	orphan := filepath.Join(localRoot, "users", "dev-team", "old.dat")
	driveFixtureFile(t, orphan, []byte("old account"))
	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{"OUTPOST_STORAGE_LOCAL_ROOT": localRoot}))
	admin, cookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
	f := isolationFixture{ti: ti, admin: admin, adminCookie: cookie}
	for _, test := range []struct{ username, slug string }{{"dev.team", "dev-team-2"}, {"dev_team", "dev-team-3"}} {
		user := f.createUser(t, test.username)
		if got := ti.WorkspaceStoragePath(t, user.WorkspaceID); got != filepath.Join(localRoot, "users", test.slug) {
			t.Fatalf("Workspace root = %q, want slug %q", got, test.slug)
		}
		session := loginAccount(t, ti, test.username, isolationPassword)
		items := listDrive(t, ti, session, "").Items
		if len(items) != 1 {
			t.Fatalf("new Workspace has %d items", len(items))
		}
		for _, seed := range []string{"Notes"} {
			item := driveItemNamed(t, items, seed)
			if item.Kind != "folder" {
				t.Fatalf("seed %q is not a folder", seed)
			}
		}
	}
	assertDriveBytes(t, orphan, []byte("old account"))
}

func TestDriveListingIsScopedForSessionsAndBearer(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	first := listDrive(t, f.ti, f.aliceCookie, "?limit=1")
	if first.NextCursor == nil {
		t.Fatal("expected a cursor for Alice")
	}
	privateFolder := driveItemNamed(t, first.Items, "Files")
	status, bobToken := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.bobCookie, auth.ScopeRead))
	if status != http.StatusOK || bobToken.Access == "" {
		t.Fatalf("Bob OAuth exchange returned %d", status)
	}
	status, aliceToken := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.aliceCookie, auth.ScopeWrite))
	if status != http.StatusOK || aliceToken.Access == "" {
		t.Fatalf("Alice OAuth exchange returned %d", status)
	}
	for _, principal := range []struct {
		cookie  *http.Cookie
		headers map[string]string
	}{{f.bobCookie, nil}, {f.adminCookie, nil}, {nil, bearer(bobToken.Access)}} {
		for _, endpoint := range []string{driveItemsPath + "?parent_id=" + privateFolder.ID, driveItemsPath + "/" + privateFolder.ID} {
			res, raw := doJSONReq(t, f.ti, http.MethodGet, endpoint, nil, principal.cookie, principal.headers)
			assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
		}
		res, raw := doJSONReq(t, f.ti, http.MethodGet, driveItemsPath+"?cursor="+url.QueryEscape(*first.NextCursor), nil, principal.cookie, principal.headers)
		assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_cursor")
		problem := decodeIsolation[httpapi.Problem](t, raw)
		if problem.RequestID == "" || len(problem.Errors) != 1 || problem.Errors[0].Location != "query.cursor" {
			t.Fatalf("invalid cursor did not return its request and field information: %+v", problem)
		}
	}
	res, raw := doJSONReq(t, f.ti, http.MethodGet, driveItemsPath+"?parent_id="+privateFolder.ID, nil, nil, bearer(aliceToken.Access))
	assertAccountStatus(t, res, raw, http.StatusForbidden, "insufficient_scope")
	res, raw = doJSONReq(t, f.ti, http.MethodGet, driveItemsPath+"?workspace_id="+f.alice.WorkspaceID, nil, nil, bearer(bobToken.Access))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	for _, item := range decodeIsolation[drive.Listing](t, raw).Items {
		if item.ID == privateFolder.ID {
			t.Fatal("client-selected Workspace leaked Alice's item")
		}
	}
}

func TestLocalStorageSettingUsesExistingPrecedence(t *testing.T) {
	t.Parallel()
	dataDir, dbRoot, tomlRoot, envRoot := t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	before := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	admin, cookie := setupAdminHTTP(t, before, "settings@example.test", "settings", isolationPassword)
	const settingsPath = "/api/v1/admin/settings"
	change := func(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, root string, status int, code string) {
		t.Helper()
		res, raw := doJSONReq(t, ti, http.MethodPatch, settingsPath, map[string]string{"storage_local_root": root}, cookie, sameOriginHeaders(ti))
		assertAccountStatus(t, res, raw, status, code)
	}
	change(t, before, cookie, "relative/path", http.StatusUnprocessableEntity, "validation_failed")
	change(t, before, cookie, dbRoot, http.StatusUnprocessableEntity, "validation_failed")
	storage := before.Instance.Config().LocalStorageRoot()
	driveFixtureFile(t, filepath.Join(before.WorkspaceStoragePath(t, admin.WorkspaceID), "original.txt"), []byte("original"))
	for _, root := range []string{dbRoot, tomlRoot, envRoot} {
		if err := os.CopyFS(root, os.DirFS(storage)); err != nil {
			t.Fatal(err)
		}
		driveFixtureFile(t, filepath.Join(root, "users", "settings", filepath.Base(root)+"-drive.txt"), []byte(root))
	}
	change(t, before, cookie, dbRoot, http.StatusOK, "")
	if before.Instance.Config().LocalStorageRoot() != dbRoot {
		t.Fatal("validated root setting was not persisted")
	}
	if _, err := before.Instance.Drive().CreateFile(t.Context(), admin.WorkspaceID, "", "still-on-old-root.txt", strings.NewReader("pinned")); err != nil {
		t.Fatal(err)
	}
	assertDriveBytes(t, filepath.Join(storage, "users", "settings", "still-on-old-root.txt"), []byte("pinned"))
	if err := before.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	toml := testutil.WithTOMLBytes(fmt.Appendf(nil, "[storage]\nlocal_root = %q\n", tomlRoot))
	for _, trial := range []struct {
		root   string
		source config.Source
		opts   []testutil.Option
	}{
		{dbRoot, config.SourceDB, nil},
		{tomlRoot, config.SourceTOML, []testutil.Option{toml}},
		{envRoot, config.SourceEnv, []testutil.Option{toml, testutil.WithEnv(map[string]string{"OUTPOST_STORAGE_LOCAL_ROOT": envRoot})}},
	} {
		ti := testutil.NewTestInstance(t, append([]testutil.Option{testutil.WithDataDir(dataDir)}, trial.opts...)...)
		res, raw := doJSONReq(t, ti, http.MethodGet, settingsPath, nil, cookie, nil)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		settings := decodeIsolation[struct {
			Settings []auth.GeneralSetting `json:"settings"`
		}](t, raw).Settings
		for _, setting := range settings {
			if setting.Key == "storage.local_root" {
				if setting.Source != trial.source || setting.Value != trial.root || setting.Locked != (trial.source != config.SourceDB) || !setting.RestartRequired {
					t.Fatalf("wrong storage setting: %+v", setting)
				}
				break
			}
		}
		driveItemNamed(t, listDrive(t, ti, cookie, "").Items, filepath.Base(trial.root)+"-drive.txt")
		if trial.source != config.SourceDB {
			change(t, ti, cookie, dbRoot, http.StatusConflict, "managed_by_config")
		}
		if err := ti.Instance.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestDriveRefusesMissingAndDifferentStorageRoots(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	root := filepath.Join(t.TempDir(), "mount")
	if err := os.Mkdir(root, 0o750); err != nil {
		t.Fatal(err)
	}
	opts := []testutil.Option{testutil.WithDataDir(dataDir), testutil.WithEnv(map[string]string{"OUTPOST_STORAGE_LOCAL_ROOT": root})}
	before := testutil.NewTestInstance(t, opts...)
	admin, cookie := setupAdminHTTP(t, before, "mount@example.test", "mount", isolationPassword)
	original := filepath.Join(before.WorkspaceStoragePath(t, admin.WorkspaceID), "original.txt")
	driveFixtureFile(t, original, []byte("preserve me"))
	if err := before.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(root, root+"-offline"); err != nil {
		t.Fatal(err)
	}
	refuse := func() {
		t.Helper()
		ti := testutil.NewTestInstance(t, append(opts, testutil.WithDeferStart())...)
		if err := ti.Instance.Start(t.Context()); err == nil || !strings.Contains(err.Error(), "local Drive storage") {
			t.Fatalf("expected a storage-root error, got %v", err)
		}
	}
	refuse()
	if _, err := os.Lstat(root); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("startup recreated missing mount path: %v", err)
	}
	if err := os.Mkdir(root, 0o750); err != nil {
		t.Fatal(err)
	}
	refuse()
	if _, err := os.Lstat(filepath.Join(root, "users")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("startup provisioned on the underlying disk: %v", err)
	}
	foreign := filepath.Join(root, ".outpost-storage-id")
	driveFixtureFile(t, foreign, []byte("11111111-2222-4333-8444-555555555555"))
	refuse()
	if _, err := os.Lstat(filepath.Join(root, "users")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("startup provisioned into another Instance's root: %v", err)
	}
	if err := os.Remove(foreign); err != nil {
		t.Fatal(err)
	}
	// Replace the empty mount point with the same marked tree.
	if err := os.Remove(root); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(root+"-offline", root); err != nil {
		t.Fatal(err)
	}
	restored := testutil.NewTestInstance(t, opts...)
	driveItemNamed(t, listDrive(t, restored, cookie, "").Items, "original.txt")
	assertDriveBytes(t, original, []byte("preserve me"))
}

func TestDriveAdoptsExistingProvisionedRoot(t *testing.T) {
	t.Parallel()
	before := testutil.NewTestInstance(t)
	admin, cookie := setupAdminHTTP(t, before, "legacy-drive@example.test", "legacy-drive", isolationPassword)
	storage := before.Instance.Config().LocalStorageRoot()
	file := filepath.Join(before.WorkspaceStoragePath(t, admin.WorkspaceID), "original.txt")
	driveFixtureFile(t, file, []byte("original data"))

	// Recreate the on-disk and database state of an Instance from #49.
	if err := os.Remove(filepath.Join(storage, ".outpost-storage-id")); err != nil {
		t.Fatal(err)
	}
	if err := before.DB.WriteQueries().DeleteSetting(t.Context(), "drive.local_root_id"); err != nil {
		t.Fatal(err)
	}
	if err := before.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(before.DataDir))
	driveItemNamed(t, listDrive(t, upgraded, cookie, "").Items, "original.txt")
	assertDriveBytes(t, file, []byte("original data"))
	if _, err := os.Stat(filepath.Join(storage, ".outpost-storage-id")); err != nil {
		t.Fatal(err)
	}
}

func TestDriveMutationStagesBytesAndRecordsOneChange(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	ctx := t.Context()
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	service := f.ti.Instance.Drive()
	files := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	otherFolder := driveItemNamed(t, listDrive(t, f.ti, f.bobCookie, "").Items, "Notes")
	initial := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	for _, name := range []string{"../escape", "a\\b", "a:b", "COM1.txt", "LPT².TXT", ".trash", ".git", "tail ", "tail.", "~$temp", "a\x00b"} {
		if _, err := service.CreateFile(ctx, f.alice.WorkspaceID, files.ID, name, strings.NewReader("bytes")); !errors.Is(err, drive.ErrInvalidName) {
			t.Errorf("invalid name %q: %v", name, err)
		}
	}
	if _, err := service.CreateFile(ctx, f.alice.WorkspaceID, otherFolder.ID, "escape.txt", strings.NewReader("private")); !errors.Is(err, drive.ErrNotFound) {
		t.Fatalf("cross-Workspace mutation: %v", err)
	}
	disconnected := errors.New("fixture stream interrupted")
	if _, err := service.CreateFile(ctx, f.alice.WorkspaceID, files.ID, "interrupted.txt",
		io.MultiReader(strings.NewReader("partial"), iotest.ErrReader(disconnected))); !errors.Is(err, disconnected) {
		t.Fatalf("interrupted commit: %v", err)
	}
	dir := filepath.Join(root, "Files")
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatalf("interrupted commit left entries %v, error %v", entries, err)
	}

	body := []byte("complete binary bytes\x00\xff")
	item, err := service.CreateFile(ctx, f.alice.WorkspaceID, files.ID, "Cafe\u0301.txt", bytes.NewReader(body))
	if err != nil || item.Name != "Café.txt" {
		t.Fatalf("file commit = %+v, error %v", item, err)
	}
	assertDriveBytes(t, filepath.Join(dir, "Café.txt"), body)
	if _, err := service.CreateFile(ctx, f.alice.WorkspaceID, files.ID, "CAFE\u0301.TXT", strings.NewReader("replace")); !errors.Is(err, drive.ErrNameTaken) {
		t.Fatalf("normalization/case collision: %v", err)
	}
	assertDriveBytes(t, filepath.Join(dir, "Café.txt"), body)
	row, err := f.ti.DB.Queries().GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{WorkspaceID: f.alice.WorkspaceID, RelPath: "Files/Café.txt"})
	if err != nil || row.ID != item.ID || row.SelfWrite == "" {
		t.Fatalf("missing watcher registration: %+v, error %v", row, err)
	}
	if err := service.ScanExisting(ctx); err != nil {
		t.Fatal(err)
	}
	res, raw := doJSONReq(t, f.ti, http.MethodGet, fmt.Sprintf("/api/v1/sync/changes?since=%d&pillars=drive", initial), nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	delta := decodeIsolation[httpapi.SyncChangesResponseBody](t, raw)
	if len(delta.Items) != 1 || delta.Items[0].ResourceID != item.ID || delta.Items[0].ParentID == nil || *delta.Items[0].ParentID != files.ID {
		t.Fatalf("expected exactly one committed change, got %+v", delta)
	}
	driveFixtureFile(t, filepath.Join(dir, "Café.txt"), []byte("external follow-up"))
	if err := service.ScanExisting(ctx); err != nil {
		t.Fatal(err)
	}
	row, err = f.ti.DB.Queries().GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{WorkspaceID: f.alice.WorkspaceID, RelPath: "Files/Café.txt"})
	if err != nil || row.ID != item.ID || row.SelfWrite != "" || row.SizeBytes != int64(len("external follow-up")) {
		t.Fatalf("external edit was suppressed: %+v, error %v", row, err)
	}

	otherRoot := f.ti.WorkspaceStoragePath(t, f.bob.WorkspaceID)
	if err := os.Rename(dir, dir+"-renamed"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(otherRoot, "Files"), dir); err != nil {
		t.Fatal(err)
	}
	if _, err := service.CreateFile(ctx, f.alice.WorkspaceID, files.ID, "escape.txt", strings.NewReader("private")); !errors.Is(err, drive.ErrUnsafePath) {
		t.Fatalf("symlink path mutation: %v", err)
	}
	if _, err := os.Stat(filepath.Join(otherRoot, "Files", "escape.txt")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("mutation touched the other Workspace: %v", err)
	}
}

func TestDriveCommitRechecksNamesAfterStaging(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	service := f.ti.Instance.Drive()
	files := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	dir := filepath.Join(root, "Files")

	reader, writer := io.Pipe()
	defer writer.Close()
	defer reader.Close()
	result := make(chan error, 1)
	go func() {
		_, err := service.CreateFile(t.Context(), f.alice.WorkspaceID, files.ID, "report.txt", reader)
		result <- err
	}()
	if _, err := io.WriteString(writer, "complete import"); err != nil {
		t.Fatal(err)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatalf("staging touched the Workspace while streaming: %v, %v", entries, err)
	}
	path := filepath.Join(dir, "REPORT.TXT")
	driveFixtureFile(t, path, []byte("externally created during the import"))
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := <-result; !errors.Is(err, drive.ErrNameTaken) {
		t.Fatalf("expected a commit-time name collision, got %v", err)
	}
	assertDriveBytes(t, path, []byte("externally created during the import"))
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 1 {
		t.Fatalf("colliding commit left entries %v, error %v", entries, err)
	}
}

func TestDriveCancellationAndRecreation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	ctx := t.Context()
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	service := f.ti.Instance.Drive()

	request, cancel := context.WithCancel(ctx)
	defer cancel()
	reader, writer := io.Pipe()
	defer writer.Close()
	defer reader.Close()
	result := make(chan error, 1)
	go func() {
		_, err := service.CreateFile(request, f.alice.WorkspaceID, "", "cancelled.txt", reader)
		result <- err
	}()
	if _, err := io.WriteString(writer, "complete but cancelled"); err != nil {
		t.Fatal(err)
	}
	cancel()
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := <-result; !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled commit returned %v", err)
	}
	if _, err := os.Lstat(filepath.Join(root, "cancelled.txt")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("cancelled stream published bytes: %v", err)
	}

	first, err := service.CreateFile(ctx, f.alice.WorkspaceID, "", "recreated.txt", strings.NewReader("first"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(root, first.Name)); err != nil {
		t.Fatal(err)
	}
	second, err := service.CreateFile(ctx, f.alice.WorkspaceID, "", first.Name, strings.NewReader("second"))
	if err != nil {
		t.Fatal(err)
	}
	if first.ID == second.ID {
		t.Fatalf("recreated path inherited old ID %q", first.ID)
	}
	res, raw := doJSONReq(t, f.ti, http.MethodGet, driveItemsPath+"/"+first.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	assertDriveBytes(t, filepath.Join(root, first.Name), []byte("second"))
}

func TestDriveScanFailureStaysInItsWorkspace(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	aliceRoot := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	bobRoot := f.ti.WorkspaceStoragePath(t, f.bob.WorkspaceID)
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(aliceRoot, aliceRoot+"-offline"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(bobRoot, aliceRoot); err != nil {
		t.Fatal(err)
	}
	restarted := testutil.NewTestInstance(t, testutil.WithDataDir(f.ti.DataDir))
	res, raw := driveGetAfterIndex(t, restarted, f.aliceCookie, driveItemsPath)
	assertAccountStatus(t, res, raw, http.StatusServiceUnavailable, "storage_unavailable")
	if bytes.Contains(raw, []byte(bobRoot)) {
		t.Fatal("storage error exposed a host path")
	}
	driveItemNamed(t, listDrive(t, restarted, f.bobCookie, "").Items, "Notes")
}

func TestDriveRecoversPublishedBytesAfterIndexFailure(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	ctx := t.Context()
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	_, err := f.ti.DB.Writer().ExecContext(ctx, `CREATE TRIGGER test_abort_drive_index
		BEFORE INSERT ON drive_items WHEN NEW.name = 'committed.txt'
		BEGIN SELECT RAISE(ABORT, 'test index failure'); END`)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.ti.Instance.Drive().CreateFile(ctx, f.alice.WorkspaceID, "", "committed.txt", strings.NewReader("complete bytes"))
	if err == nil {
		t.Fatal("expected index failure")
	}
	assertDriveBytes(t, filepath.Join(root, "committed.txt"), []byte("complete bytes"))
	res, raw := doJSONReq(t, f.ti, http.MethodGet, driveItemsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusServiceUnavailable, "storage_unavailable")
	driveItemNamed(t, listDrive(t, f.ti, f.bobCookie, "").Items, "Notes")
	if _, err := f.ti.DB.Writer().ExecContext(ctx, "DROP TRIGGER test_abort_drive_index"); err != nil {
		t.Fatal(err)
	}
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	restarted := testutil.NewTestInstance(t, testutil.WithDataDir(f.ti.DataDir))
	driveItemNamed(t, listDrive(t, restarted, f.aliceCookie, "").Items, "committed.txt")
	assertDriveBytes(t, filepath.Join(root, "committed.txt"), []byte("complete bytes"))
}

func TestDriveServesHTTPWhileIndexing(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	user, cookie := setupAdminHTTP(t, ti, "scan@example.test", "scan", isolationPassword)
	driveFixtureFile(t, filepath.Join(ti.WorkspaceStoragePath(t, user.WorkspaceID), "from-disk.txt"), []byte("scanned later"))

	// Hold SQLite's single writer connection. The scan can be scheduled
	// and its state reported, but it cannot yet advance its generation.
	conn, err := ti.DB.Writer().Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	startup, cancel := context.WithCancel(t.Context())
	defer cancel()
	if err := ti.Instance.Drive().StartInitialScan(startup); err != nil {
		t.Fatal(err)
	}
	cancel()
	res, raw := doJSONReq(t, ti, http.MethodGet, "/healthz", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	res, raw = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, cookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	res, raw = doJSONReq(t, ti, http.MethodGet, driveItemsPath, nil, cookie, nil)
	assertAccountStatus(t, res, raw, http.StatusServiceUnavailable, "drive_indexing")
	if retry := res.Header.Get("Retry-After"); retry != "1" {
		t.Fatalf("Retry-After = %q, want 1", retry)
	}
	if err := conn.Close(); err != nil {
		t.Fatal(err)
	}
	driveItemNamed(t, listDrive(t, ti, cookie, "").Items, "from-disk.txt")
}

func TestDriveRetainsIndexForUnreadableSubtree(t *testing.T) {
	t.Parallel()
	if os.Geteuid() == 0 {
		t.Skip("root can read the directory despite its permissions")
	}
	ti := testutil.NewTestInstance(t)
	user, cookie := setupAdminHTTP(t, ti, "partial@example.test", "partial", isolationPassword)
	root := ti.WorkspaceStoragePath(t, user.WorkspaceID)
	blocked := filepath.Join(root, "Unreadable%_")
	neighbor := filepath.Join(root, "Unreadable%_ sibling.txt")
	driveFixtureFile(t, filepath.Join(blocked, "keep.txt"), []byte("original"))
	driveFixtureFile(t, neighbor, []byte("delete me"))
	if err := ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	items := listDrive(t, ti, cookie, "").Items
	folder := driveItemNamed(t, items, filepath.Base(blocked))
	deleted := driveItemNamed(t, items, filepath.Base(neighbor))
	query := "?parent_id=" + folder.ID
	keep := driveItemNamed(t, listDrive(t, ti, cookie, query).Items, "keep.txt")
	if err := ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(neighbor); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(blocked, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(blocked, 0o750) })
	driveFixtureFile(t, filepath.Join(root, "healthy.txt"), []byte("can still scan"))
	restarted := testutil.NewTestInstance(t, testutil.WithDataDir(ti.DataDir))
	after := listDrive(t, restarted, cookie, "").Items
	driveItemNamed(t, after, "healthy.txt")
	if actual := driveItemNamed(t, after, folder.Name); actual.ID != folder.ID {
		t.Fatalf("unreadable folder changed ID from %s to %s", folder.ID, actual.ID)
	}
	if actual := driveItemNamed(t, listDrive(t, restarted, cookie, query).Items, keep.Name); actual.ID != keep.ID {
		t.Fatalf("unreadable descendant changed ID from %s to %s", keep.ID, actual.ID)
	}
	res, raw := doJSONReq(t, restarted, http.MethodGet, driveItemsPath+"/"+deleted.ID, nil, cookie, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	if err := os.Chmod(blocked, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(blocked, "keep.txt")); err != nil {
		t.Fatal(err)
	}
	if err := restarted.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	res, raw = doJSONReq(t, restarted, http.MethodGet, driveItemsPath+"/"+keep.ID, nil, cookie, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
}

func phaseZeroDriveAccount(t *testing.T, dir string) (auth.User, string) {
	t.Helper()
	migrations := fstest.MapFS{}
	for _, entry := range mustReadDir(t, db.MigrationsFS()) {
		if entry.Name() >= "00006_" {
			continue
		}
		data, err := fs.ReadFile(db.MigrationsFS(), entry.Name())
		if err != nil {
			t.Fatal(err)
		}
		migrations[entry.Name()] = &fstest.MapFile{Data: data}
	}
	ctx := t.Context()
	store, err := db.Open(ctx, db.OpenOptions{DataDir: dir, MigrationsFS: migrations})
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if err := store.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	ring, err := crypto.LoadKeyRingWithAutoGenerate("", "", dir, true)
	if err != nil {
		t.Fatal(err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer cryptoSvc.Close()
	if err := cryptoSvc.EnsureInstanceDEK(ctx); err != nil {
		t.Fatal(err)
	}
	svc, err := auth.NewService(auth.Options{Store: store, Crypto: cryptoSvc, Argon2Params: auth.Argon2Params{
		Memory: 8 * 1024, Iterations: 1, Parallelism: 1, SaltLength: 16, KeyLength: 32,
	}})
	if err != nil {
		t.Fatal(err)
	}
	user, _, err := svc.BootstrapHeadless(ctx, auth.SetupInput{
		Email: "legacy@example.test", Username: "legacy", Password: isolationPassword, Source: "cli",
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	slug, err := store.Queries().GetDriveStorageSlug(ctx, user.WorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	return *user, slug
}

func mustReadDir(t *testing.T, fsys fs.FS) []fs.DirEntry {
	t.Helper()
	entries, err := fs.ReadDir(fsys, ".")
	if err != nil {
		t.Fatal(err)
	}
	return entries
}

func assertPhaseZeroBackup(t *testing.T, ti *testutil.TestInstance, userID, slug string) {
	t.Helper()
	backups, err := filepath.Glob(filepath.Join(ti.DB.PreMigrationBackupDir(), "outpost-pre-migration-v5-*.db"))
	if err != nil || len(backups) != 1 {
		t.Fatalf("expected one pre-upgrade backup: %v, %v", backups, err)
	}
	dsn := url.URL{Scheme: "file", Path: backups[0], RawQuery: "mode=ro"}
	backup, err := sql.Open("sqlite", dsn.String())
	if err != nil {
		t.Fatal(err)
	}
	defer backup.Close()
	var version int
	var backupSlug string
	ctx := t.Context()
	if err := backup.QueryRowContext(ctx, "SELECT MAX(version_id) FROM goose_db_version").Scan(&version); err != nil || version != 5 {
		t.Fatalf("backup schema version = %d, error %v", version, err)
	}
	if err := backup.QueryRowContext(ctx, "SELECT storage_slug FROM users WHERE id = ?", userID).Scan(&backupSlug); err != nil || backupSlug != slug {
		t.Fatalf("backup lost the legacy account mapping: %q, error %v", backupSlug, err)
	}
}

func driveGetAfterIndex(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, endpoint string) (*http.Response, []byte) {
	t.Helper()
	var res *http.Response
	var raw []byte
	eventuallyDrive(t, 15*time.Second, "Drive finished indexing", func() bool {
		res, raw = doJSONReq(t, ti, http.MethodGet, endpoint, nil, cookie, nil)
		return res.StatusCode != http.StatusServiceUnavailable || !bytes.Contains(raw, []byte(`"code":"drive_indexing"`))
	})
	return res, raw
}

func listDrive(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, query string) drive.Listing {
	t.Helper()
	res, raw := driveGetAfterIndex(t, ti, cookie, driveItemsPath+query)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	decoded := decodeIsolation[drive.Listing](t, raw)
	if res.Header.Get("Cache-Control") != "private, no-store" || decoded.Items == nil || decoded.Breadcrumbs == nil {
		t.Fatalf("unexpected Drive listing headers/body: %v %s", res.Header, raw)
	}
	return decoded
}

func driveItemNamed(t *testing.T, items []drive.Item, name string) drive.Item {
	t.Helper()
	for _, item := range items {
		if item.Name == name {
			return item
		}
	}
	t.Fatalf("expected %q in %+v", name, items)
	return drive.Item{}
}

func driveFixtureFile(t *testing.T, name string, bytes []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(name), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(name, bytes, 0o640); err != nil {
		t.Fatal(err)
	}
}

func assertDriveBytes(t *testing.T, name string, want []byte) {
	t.Helper()
	got, err := os.ReadFile(name)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("unexpected bytes in fixture %q: %q, error %v", name, got, err)
	}
}

func latestWorkspaceChange(t *testing.T, ti *testutil.TestInstance, workspaceID string) int64 {
	t.Helper()
	latest, err := ti.Sync.LatestSeq(t.Context(), workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	return latest
}

func createOrdinaryDriveFolders(t *testing.T, f isolationFixture) {
	t.Helper()
	for _, name := range []string{"Files", "Photos", "Music", "Videos"} {
		driveCreateFolder(t, f, "", name, nil)
	}
}
