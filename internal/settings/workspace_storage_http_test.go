package settings_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestWorkspaceStorageAttachAndDetach(t *testing.T) {
	t.Parallel()
	f := newSettingsFixture(t)
	aliceStorage := adminUserPath + "/" + f.Alice.ID + "/storage"
	bobStorage := adminUserPath + "/" + f.Bob.ID + "/storage"
	original := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	bobRoot := f.TI.WorkspaceStoragePath(t, f.Bob.WorkspaceID)
	attachments := t.TempDir()
	attached := filepath.Join(attachments, "attached")
	nested := filepath.Join(attached, "Reports")
	alias := filepath.Join(attachments, "alias")
	defaultBytes, attachedBytes, unrelatedBytes := []byte("default file"), []byte("attached file"), []byte("unrelated file")
	apiclient.WriteFixtureFile(t, filepath.Join(original, "same.txt"), defaultBytes)
	apiclient.WriteFixtureFile(t, filepath.Join(attached, "same.txt"), attachedBytes)
	apiclient.WriteFixtureFile(t, filepath.Join(attached, "Notes"), attachedBytes)
	apiclient.WriteFixtureFile(t, filepath.Join(nested, "private-report.txt"), attachedBytes)
	apiclient.WriteFixtureFile(t, filepath.Join(bobRoot, "unrelated.txt"), unrelatedBytes)
	if err := os.Symlink(attached, alias); err != nil {
		t.Fatal(err)
	}
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	oldItem := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "same.txt")
	attachedPath, err := filepath.EvalSymlinks(attached)
	if err != nil {
		t.Fatal(err)
	}

	for _, path := range []string{"relative", filepath.Join(attachments, "missing"), filepath.Join(attached, "Notes")} {
		res, raw := apiclient.PutWorkspaceStorage(t, f.TI, f.AdminCookie, aliceStorage, path)
		apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "validation_failed")
	}
	for _, path := range []string{f.TI.DataDir, bobRoot, filepath.Dir(bobRoot)} {
		res, raw := apiclient.PutWorkspaceStorage(t, f.TI, f.AdminCookie, aliceStorage, path)
		apiclient.AssertStatus(t, res, raw, http.StatusConflict, "workspace_storage_overlap")
	}
	f.TI.Clock.Advance(16 * time.Minute)
	res, raw := apiclient.PutWorkspaceStorage(t, f.TI, f.AdminCookie, aliceStorage, alias)
	apiclient.AssertStatus(t, res, raw, http.StatusForbidden, "step_up_required")
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/auth/step-up", map[string]string{"password": testPassword}, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")

	res, raw = apiclient.PutWorkspaceStorage(t, f.TI, f.AdminCookie, aliceStorage, alias)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	storage := apiclient.Decode[drive.WorkspaceStorage](t, raw)
	if storage.LocalRoot != attachedPath || storage.Source != config.SourceDB || storage.Locked || storage.StorageSlug != "alice" {
		t.Fatalf("wrong attached storage: %+v", storage)
	}
	items := listDrive(t, f.TI, f.AliceCookie, "").Items
	reports := driveItemNamed(t, items, "Reports")
	attachedItem := driveItemNamed(t, items, "same.txt")
	if attachedItem.ID == oldItem.ID {
		t.Fatal("same-named items in different roots shared an ID")
	}
	driveItemNamed(t, items, "Notes")
	report := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+reports.ID).Items, "private-report.txt")
	if _, err := f.TI.Instance.Drive().CreateFile(t.Context(), f.Alice.WorkspaceID, reports.ID, "new.txt", strings.NewReader("new file")); err != nil {
		t.Fatal(err)
	}
	apiclient.AssertFileBytes(t, filepath.Join(nested, "new.txt"), []byte("new file"))
	for _, cookie := range []*http.Cookie{f.AdminCookie, f.BobCookie} {
		res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+"/"+report.ID, nil, cookie, nil)
		apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, aliceStorage, nil, f.AdminCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if res.Header.Get("Cache-Control") != "no-store" || bytes.Contains(raw, []byte(report.Name)) || bytes.Contains(raw, []byte(report.ID)) {
		t.Fatalf("admin setup response contains file metadata or is cacheable: %s", raw)
	}
	for _, path := range []string{attached, attached + "/Reports/..", alias, nested, attachments} {
		res, raw := apiclient.PutWorkspaceStorage(t, f.TI, f.AdminCookie, bobStorage, path)
		apiclient.AssertStatus(t, res, raw, http.StatusConflict, "workspace_storage_overlap")
		if bytes.Contains(raw, []byte(attachedPath)) {
			t.Fatal("overlap error exposed the conflicting path")
		}
	}
	res, raw = apiclient.PutWorkspaceStorage(t, f.TI, f.AdminCookie, aliceStorage, attached)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if got := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "same.txt"); got.ID != attachedItem.ID {
		t.Fatal("equivalent path changed the attached item's identity")
	}
	res, raw = apiclient.PutWorkspaceStorage(t, f.TI, f.AdminCookie, aliceStorage, "")
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if got := apiclient.Decode[drive.WorkspaceStorage](t, raw); got.LocalRoot != "" || got.Source != config.SourceDefault {
		t.Fatalf("wrong default storage: %+v", got)
	}
	driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "same.txt")
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+"/"+report.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
	apiclient.AssertFileBytes(t, filepath.Join(original, "same.txt"), defaultBytes)
	apiclient.AssertFileBytes(t, filepath.Join(attached, "same.txt"), attachedBytes)
	apiclient.AssertFileBytes(t, filepath.Join(attached, "Notes"), attachedBytes)
	apiclient.AssertFileBytes(t, filepath.Join(nested, report.Name), attachedBytes)
	apiclient.AssertFileBytes(t, filepath.Join(bobRoot, "unrelated.txt"), unrelatedBytes)
}

func TestWorkspaceStorageConfigPrecedence(t *testing.T) {
	t.Parallel()
	f := newSettingsFixture(t)
	aliceStorage := adminUserPath + "/" + f.Alice.ID + "/storage"
	bobStorage := adminUserPath + "/" + f.Bob.ID + "/storage"
	dbRoot, tomlRoot, envRoot := t.TempDir(), t.TempDir(), t.TempDir()
	for name, root := range map[string]string{"sqlite.txt": dbRoot, "toml.txt": tomlRoot, "env.txt": envRoot} {
		apiclient.WriteFixtureFile(t, filepath.Join(root, name), []byte(name))
	}
	res, raw := apiclient.PutWorkspaceStorage(t, f.TI, f.AdminCookie, aliceStorage, dbRoot)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	originalID := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "sqlite.txt").ID
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	table := testutil.WithTOMLBytes(fmt.Appendf(nil, "[storage.workspace_local_roots]\nalice = %q\nbob = \"\"\n", tomlRoot))
	envJSON, err := json.Marshal(map[string]string{"alice": envRoot})
	if err != nil {
		t.Fatal(err)
	}
	env := testutil.WithEnv(map[string]string{"OUTPOST_WORKSPACE_LOCAL_ROOTS": string(envJSON)})
	for i, trial := range []struct {
		name    string
		source  config.Source
		opts    []testutil.Option
		bobLock bool
	}{
		{name: "sqlite.txt", source: config.SourceDB},
		{name: "toml.txt", source: config.SourceTOML, opts: []testutil.Option{table}, bobLock: true},
		{name: "env.txt", source: config.SourceEnv, opts: []testutil.Option{table, env}, bobLock: true},
		{name: "sqlite.txt", source: config.SourceDB},
	} {
		ti := testutil.NewTestInstance(t, append([]testutil.Option{testutil.WithDataDir(f.TI.DataDir)}, trial.opts...)...)
		res, raw := apiclient.DoJSON(t, ti, http.MethodGet, aliceStorage, nil, f.AdminCookie, nil)
		apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
		storage := apiclient.Decode[drive.WorkspaceStorage](t, raw)
		if storage.Source != trial.source || storage.Locked != (trial.source != config.SourceDB) {
			t.Fatalf("wrong effective config: %+v", storage)
		}
		item := driveItemNamed(t, listDrive(t, ti, f.AliceCookie, "").Items, trial.name)
		if i == 0 && item.ID != originalID {
			t.Fatal("the same persisted directory changed item identity on restart")
		}
		if i != 0 && item.ID == originalID {
			t.Fatal("an invalidated item ID became active again")
		}
		if storage.Locked {
			res, raw := apiclient.PutWorkspaceStorage(t, ti, f.AdminCookie, aliceStorage, "")
			apiclient.AssertStatus(t, res, raw, http.StatusConflict, "managed_by_config")
		}
		if trial.bobLock {
			res, raw := apiclient.DoJSON(t, ti, http.MethodGet, bobStorage, nil, f.AdminCookie, nil)
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			if got := apiclient.Decode[drive.WorkspaceStorage](t, raw); got.Source != config.SourceTOML || !got.Locked || got.LocalRoot != "" {
				t.Fatalf("unrelated TOML entry was lost: %+v", got)
			}
		}
		if err := ti.Instance.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestWorkspaceStorageRejectsOverlappingConfigAtStartup(t *testing.T) {
	t.Parallel()
	path := t.TempDir()
	alias := filepath.Join(t.TempDir(), "alias")
	if err := os.Symlink(path, alias); err != nil {
		t.Fatal(err)
	}
	ti := testutil.NewTestInstance(t, testutil.WithDeferStart(),
		testutil.WithTOMLBytes(fmt.Appendf(nil, "[storage.workspace_local_roots]\nalice = %q\nbob = %q\n", path, alias)))
	if err := ti.Instance.Start(t.Context()); err == nil || !errors.Is(err, drive.ErrStorageOverlap) {
		t.Fatalf("declarative overlap started the Instance: %v", err)
	}
}

func TestWorkspaceStorageKeepsIndexWhenVolumeIsAbsentAtStartup(t *testing.T) {
	t.Parallel()
	f := newSettingsFixture(t)
	createOrdinaryDriveFolders(t, f)
	endpoint := adminUserPath + "/" + f.Alice.ID + "/storage"
	mountpoint := filepath.Join(t.TempDir(), "mounted")
	parkedVolume := filepath.Join(filepath.Dir(mountpoint), "volume")
	apiclient.WriteFixtureFile(t, filepath.Join(mountpoint, "Reports", "private.txt"), []byte("existing bytes"))

	res, raw := apiclient.PutWorkspaceStorage(t, f.TI, f.AdminCookie, endpoint, mountpoint)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	reports := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Reports")
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(),
		"INSERT INTO note_folders (workspace_id, item_id) VALUES (?, ?)", f.Alice.WorkspaceID, reports.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(mountpoint, parkedVolume); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(mountpoint, 0o750); err != nil {
		t.Fatal(err)
	}

	missing := testutil.NewTestInstance(t, testutil.WithDataDir(f.TI.DataDir))
	res, raw = driveGetAfterIndex(t, missing, f.AliceCookie, driveItemsPath)
	apiclient.AssertStatus(t, res, raw, http.StatusServiceUnavailable, "storage_unavailable")
	driveItemNamed(t, listDrive(t, missing, f.BobCookie, "").Items, "Notes")
	entries, err := os.ReadDir(mountpoint)
	if err != nil || len(entries) != 0 {
		t.Fatalf("Outpost seeded the empty mountpoint: %v, %v", entries, err)
	}
	var noteFolderID string
	if err := missing.DB.Reader().QueryRowContext(t.Context(),
		"SELECT item_id FROM note_folders WHERE workspace_id = ? AND item_id = ?", f.Alice.WorkspaceID, reports.ID).
		Scan(&noteFolderID); err != nil || noteFolderID != reports.ID {
		t.Fatalf("mount failure lost a Note Folder registration: %q, %v", noteFolderID, err)
	}
	if err := missing.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(mountpoint); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(parkedVolume, mountpoint); err != nil {
		t.Fatal(err)
	}

	restored := testutil.NewTestInstance(t, testutil.WithDataDir(f.TI.DataDir))
	if got := driveItemNamed(t, listDrive(t, restored, f.AliceCookie, "").Items, "Reports"); got.ID != reports.ID {
		t.Fatalf("recovered directory changed item ID: %s != %s", got.ID, reports.ID)
	}
	apiclient.AssertFileBytes(t, filepath.Join(mountpoint, "Reports", "private.txt"), []byte("existing bytes"))
}

func TestNewAccountCannotClaimManagedWorkspaceStorage(t *testing.T) {
	t.Parallel()
	attached := t.TempDir()
	privateFile := filepath.Join(attached, "private.txt")
	apiclient.WriteFixtureFile(t, privateFile, []byte("retained file"))
	ti := testutil.NewTestInstance(t, testutil.WithTOMLBytes(
		fmt.Appendf(nil, "[storage.workspace_local_roots]\nreserved = %q\n", attached)))
	admin, cookie := apiclient.SetupAdmin(t, ti, "admin@example.test", "admin", testPassword)
	f := settingsFixture{TI: ti, Admin: admin, AdminCookie: cookie}
	user := f.CreateUser(t, "reserved")
	res, raw := apiclient.DoJSON(t, ti, http.MethodGet, adminUserPath+"/"+user.ID+"/storage", nil, cookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if got := apiclient.Decode[drive.WorkspaceStorage](t, raw); got.LocalRoot != "" || got.StorageSlug != "reserved-2" {
		t.Fatalf("new account claimed a configured directory: %+v", got)
	}
	apiclient.AssertFileBytes(t, privateFile, []byte("retained file"))
}
