package app_test

import (
	"bytes"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"testing/fstest"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const (
	myUsagePath    = "/api/v1/me/storage/usage"
	adminUsagePath = "/api/v1/admin/storage/usage"
)

type usageResponse struct {
	TotalBytes     int64  `json:"total_bytes"`
	ThresholdBytes int64  `json:"threshold_bytes"`
	Status         string `json:"status"`
	Categories     []struct {
		Category   string `json:"category"`
		FolderName string `json:"folder_name"`
		Bytes      int64  `json:"bytes"`
	} `json:"categories"`
}

func getStorageUsage(t *testing.T, f isolationFixture, path string, cookie *http.Cookie) usageResponse {
	t.Helper()
	res, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, cookie, nil)
	assertAccountStatus(t, res, body, http.StatusOK, "")
	if res.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("storage usage is cacheable: %s", res.Header.Get("Cache-Control"))
	}
	return decodeIsolation[usageResponse](t, body)
}

func TestIndexedStorageUsageRespectsWorkspacePrivacy(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	driveFixtureFile(t, filepath.Join(root, "Files", "private-file.txt"), []byte("aaaa"))
	driveFixtureFile(t, filepath.Join(root, "Private Client", "nested", "private-note.txt"), []byte("bbbbb"))
	driveFixtureFile(t, filepath.Join(root, "private-root.txt"), []byte("ccc"))
	driveFixtureFile(t, filepath.Join(f.ti.WorkspaceStoragePath(t, f.bob.WorkspaceID), "Music", "song.txt"), []byte("dd"))

	eventuallyDrive(t, 8*time.Second, "usage from external writes", func() bool {
		return getStorageUsage(t, f, myUsagePath, f.aliceCookie).TotalBytes == 12 &&
			getStorageUsage(t, f, myUsagePath, f.bobCookie).TotalBytes == 2
	})
	alice := getStorageUsage(t, f, myUsagePath, f.aliceCookie)
	buckets := make(map[string]int64)
	for _, row := range alice.Categories {
		buckets[row.Category+"/"+row.FolderName] = row.Bytes
	}
	if buckets["files/"] != 4 || buckets["custom/Private Client"] != 5 || buckets["root/"] != 3 || alice.Status != "unlimited" {
		t.Fatalf("Alice usage = %+v", alice)
	}
	if own := getStorageUsage(t, f, myUsagePath, f.adminCookie); own.TotalBytes != 0 {
		t.Fatalf("Admin's own usage contains another Workspace: %+v", own)
	}
	for _, route := range []struct {
		path  string
		total int64
	}{
		{adminUsagePath, 14},
		{adminUserPath + "/" + f.alice.ID + "/storage/usage", 12},
	} {
		res, body := doJSONReq(t, f.ti, http.MethodGet, route.path, nil, f.aliceCookie, nil)
		assertAccountStatus(t, res, body, http.StatusForbidden, "admin_required")
		res, body = doJSONReq(t, f.ti, http.MethodGet, route.path, nil, f.adminCookie, nil)
		assertAccountStatus(t, res, body, http.StatusOK, "")
		if got := decodeIsolation[usageResponse](t, body); got.TotalBytes != route.total {
			t.Fatalf("Admin usage at %s = %+v", route.path, got)
		}
		for _, name := range []string{"Private Client", "private-file.txt", "private-note.txt", "private-root.txt", root} {
			if bytes.Contains(body, []byte(name)) {
				t.Fatalf("Admin usage exposed a private name or path: %s", body)
			}
		}
	}

	status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.aliceCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("OAuth exchange status %d", status)
	}
	res, body := doJSONReq(t, f.ti, http.MethodGet, myUsagePath+"?workspace_id="+f.bob.WorkspaceID, nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, res, body, http.StatusOK, "")
	if got := decodeIsolation[usageResponse](t, body); got.TotalBytes != alice.TotalBytes {
		t.Fatalf("Bearer usage was not scoped to Alice: %+v", got)
	}
	res, body = doJSONReq(t, f.ti, http.MethodGet, adminUsagePath, nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, res, body, http.StatusForbidden, "insufficient_scope")
}

func TestStorageThresholdsWarnWithoutBlockingUploads(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	defaultPath := "/api/v1/admin/settings/storage/threshold"
	userPath := adminUserPath + "/" + f.alice.ID + "/storage/usage"
	patch := func(path string, cookie *http.Cookie, bytes int64, status int, code string) []byte {
		t.Helper()
		res, raw := doJSONReq(t, f.ti, http.MethodPatch, path, map[string]int64{"threshold_bytes": bytes}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, res, raw, status, code)
		return raw
	}
	patch(defaultPath, f.aliceCookie, 20, http.StatusForbidden, "admin_required")
	patch(userPath, f.bobCookie, 10, http.StatusForbidden, "admin_required")
	patch(defaultPath, f.adminCookie, 20, http.StatusOK, "")
	patch(userPath, f.adminCookie, 20, http.StatusOK, "")
	if bob := getStorageUsage(t, f, myUsagePath, f.bobCookie); bob.ThresholdBytes != 20 || bob.Status != "normal" {
		t.Fatalf("another user did not inherit the default: %+v", bob)
	}
	patch(userPath, f.adminCookie, 0, http.StatusOK, "")
	if alice := getStorageUsage(t, f, myUsagePath, f.aliceCookie); alice.ThresholdBytes != 0 || alice.Status != "unlimited" {
		t.Fatalf("explicit unlimited did not override the default: %+v", alice)
	}
	patch(userPath, f.adminCookie, -1, http.StatusOK, "")
	files := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	path := filepath.Join(f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID), "Files", "external.txt")
	driveFixtureFile(t, path, []byte("0123456789abcdef")) // 80%
	eventuallyDrive(t, 8*time.Second, "below threshold after an external write", func() bool {
		u := getStorageUsage(t, f, myUsagePath, f.aliceCookie)
		return u.TotalBytes == 16 && u.Status == "normal"
	})
	driveFixtureFile(t, path, []byte("0123456789abcdefg")) // 85% warning
	eventuallyDrive(t, 8*time.Second, "warning after an external edit", func() bool {
		u := getStorageUsage(t, f, myUsagePath, f.aliceCookie)
		return u.TotalBytes == 17 && u.Status == "warning"
	})
	type instanceWarnings struct {
		Warning  int `json:"warning_workspaces"`
		Exceeded int `json:"exceeded_workspaces"`
	}
	checkWarnings := func(expected instanceWarnings) {
		t.Helper()
		res, raw := doJSONReq(t, f.ti, http.MethodGet, adminUsagePath, nil, f.adminCookie, nil)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		if warnings := decodeIsolation[instanceWarnings](t, raw); warnings != expected {
			t.Fatalf("Admin warning counts = %+v, want %+v", warnings, expected)
		}
	}
	checkWarnings(instanceWarnings{Warning: 1})
	for _, payload := range []string{"abc", "d"} { // Reach, then upload above the threshold.
		res, raw := uploadBytes(t, f.ti, uploadURL(files.ID, payload+".txt", ""), []byte(payload), f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, res, raw, http.StatusCreated, "")
	}
	usage := getStorageUsage(t, f, myUsagePath, f.aliceCookie)
	if usage.TotalBytes != 21 || usage.Status != "exceeded" {
		t.Fatalf("at or over threshold after continued uploads: %+v", usage)
	}
	checkWarnings(instanceWarnings{Exceeded: 1})

	file := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+files.ID).Items, "external.txt")
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveTrashPath, trashSelection(file.ID), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	usage = getStorageUsage(t, f, myUsagePath, f.aliceCookie)
	checkBucket := func(u usageResponse, category string, expected int64) {
		t.Helper()
		for _, row := range u.Categories {
			if row.Category == category && row.Bytes == expected {
				return
			}
		}
		t.Fatalf("expected %d bytes in %s, got %+v", expected, category, u)
	}
	checkBucket(usage, "trash", 17)
	checkBucket(usage, "files", 4)
	if usage.TotalBytes != 21 {
		t.Fatalf("Move to Trash changed the total: %+v", usage)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodDelete, driveTrashPath+"/"+file.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	usage = getStorageUsage(t, f, myUsagePath, f.aliceCookie)
	checkBucket(usage, "trash", 0)
	if usage.TotalBytes != 4 || usage.Status != "normal" {
		t.Fatalf("purge did not clear the warning: %+v", usage)
	}
	checkWarnings(instanceWarnings{})

	if err := os.Remove(filepath.Join(filepath.Dir(path), "abc.txt")); err != nil {
		t.Fatal(err)
	}
	eventuallyDrive(t, 8*time.Second, "missing indexed files no longer count during reconciliation grace", func() bool {
		return getStorageUsage(t, f, myUsagePath, f.aliceCookie).TotalBytes == 1
	})
}

func TestStorageDefaultThresholdConfigPrecedence(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	const endpoint = "/api/v1/admin/settings/storage/threshold"
	patch := func(t *testing.T, ti *testutil.TestInstance, value int64, status int, code string) []byte {
		t.Helper()
		res, raw := doJSONReq(t, ti, http.MethodPatch, endpoint, map[string]int64{"threshold_bytes": value}, f.adminCookie, sameOriginHeaders(ti))
		assertAccountStatus(t, res, raw, status, code)
		return raw
	}
	f.ti.Clock.Advance(16 * time.Minute)
	patch(t, f.ti, 30, http.StatusForbidden, "step_up_required")
	res, raw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/step-up", map[string]string{"password": isolationPassword}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	raw = patch(t, f.ti, 30, http.StatusOK, "")
	if got := decodeIsolation[auth.DefaultStorageThreshold](t, raw); got.ThresholdBytes != 30 || got.Locked || got.Source != config.SourceDB {
		t.Fatalf("default threshold after saving = %+v", got)
	}

	alicePath := adminUserPath + "/" + f.alice.ID + "/storage/usage"
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, alicePath, map[string]int64{"threshold_bytes": 40}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	toml := testutil.WithTOMLBytes([]byte("[storage]\ndefault_threshold_bytes=50\n[storage.workspace_threshold_bytes]\nalice=51\nbob=52\n"))
	env := testutil.WithEnv(map[string]string{
		"OUTPOST_STORAGE_DEFAULT_THRESHOLD_BYTES":   "60",
		"OUTPOST_STORAGE_WORKSPACE_THRESHOLD_BYTES": `{"alice":61}`,
	})
	for _, trial := range []struct {
		source                      config.Source
		bytes, aliceBytes, bobBytes int64
		opts                        []testutil.Option
	}{
		{config.SourceEnv, 60, 61, 52, []testutil.Option{toml, env}},
		{config.SourceTOML, 50, 51, 52, []testutil.Option{toml}},
		{config.SourceDB, 30, 40, 30, nil},
	} {
		t.Run(string(trial.source), func(t *testing.T) {
			opts := append([]testutil.Option{testutil.WithDataDir(f.ti.DataDir)}, trial.opts...)
			ti := testutil.NewTestInstance(t, opts...)
			res, raw := doJSONReq(t, ti, http.MethodGet, endpoint, nil, f.adminCookie, nil)
			assertAccountStatus(t, res, raw, http.StatusOK, "")
			locked := trial.source != config.SourceDB
			if got := decodeIsolation[auth.DefaultStorageThreshold](t, raw); got.ThresholdBytes != trial.bytes || got.Locked != locked || got.Source != trial.source {
				t.Fatalf("default threshold = %+v, target source %s", got, trial.source)
			}
			res, raw = doJSONReq(t, ti, http.MethodGet, alicePath, nil, f.adminCookie, nil)
			assertAccountStatus(t, res, raw, http.StatusOK, "")
			alice := decodeIsolation[auth.AdminStorageUsage](t, raw)
			if alice.ThresholdBytes != trial.aliceBytes || alice.OverrideLocked != locked || alice.OverrideSource != trial.source {
				t.Fatalf("Alice threshold = %+v, target source %s", alice, trial.source)
			}
			res, raw = doJSONReq(t, ti, http.MethodGet, myUsagePath, nil, f.bobCookie, nil)
			assertAccountStatus(t, res, raw, http.StatusOK, "")
			if bob := decodeIsolation[usageResponse](t, raw); bob.ThresholdBytes != trial.bobBytes {
				t.Fatalf("Bob threshold = %+v, want %d", bob, trial.bobBytes)
			}
			if locked {
				res, raw = doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/step-up", map[string]string{"password": isolationPassword}, f.adminCookie, sameOriginHeaders(ti))
				assertAccountStatus(t, res, raw, http.StatusOK, "")
				patch(t, ti, 99, http.StatusConflict, "managed_by_config")
				res, raw = doJSONReq(t, ti, http.MethodPatch, alicePath, map[string]int64{"threshold_bytes": -1}, f.adminCookie, sameOriginHeaders(ti))
				assertAccountStatus(t, res, raw, http.StatusConflict, "managed_by_config")
			}
		})
	}
}

func TestStorageUsageTracksS3Reconciliation(t *testing.T) {
	t.Parallel()
	const bucket = "usage-bucket"
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithEnv(map[string]string{
		"OUTPOST_STORAGE_DEFAULT_THRESHOLD_BYTES": "10",
	}))
	const key = "alice/Notes/indexed.md"
	s3.Put(bucket, key, []byte("12345678"), f.ti.Clock.Now())
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, bucket, "alice")
	eventuallyDrive(t, 8*time.Second, "indexed S3 object usage", func() bool {
		u := getStorageUsage(t, f, myUsagePath, f.aliceCookie)
		return u.TotalBytes == 8 && u.Status == "normal"
	})
	s3.Put(bucket, key, []byte("1234567890"), f.ti.Clock.Now())
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveRescanPath, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusAccepted, "")
	eventuallyDrive(t, 8*time.Second, "reconciled S3 object usage", func() bool {
		u := getStorageUsage(t, f, myUsagePath, f.aliceCookie)
		return u.TotalBytes == 10 && u.Status == "exceeded"
	})
}

func TestStorageUsageBackfillsExistingIndexOnUpgrade(t *testing.T) {
	t.Parallel()
	previous := fstest.MapFS{}
	for _, entry := range mustReadDir(t, db.MigrationsFS()) {
		if entry.Name() >= "00017_" {
			continue
		}
		data, err := fs.ReadFile(db.MigrationsFS(), entry.Name())
		if err != nil {
			t.Fatal(err)
		}
		previous[entry.Name()] = &fstest.MapFile{Data: data}
	}
	f := newIsolationFixture(t, testutil.WithMigrationsFS(previous))
	active := seedDownloadFile(t, f, "retained.txt", "retain me")
	trashed := seedDownloadFile(t, f, "trash.txt", "keep in trash")
	trashDriveSelection(t, f, trashed.ID)
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.ti = testutil.NewTestInstance(t, testutil.WithDataDir(f.ti.DataDir))
	usage := getStorageUsage(t, f, myUsagePath, f.aliceCookie)
	var trash int64
	for _, row := range usage.Categories {
		if row.Category == "trash" {
			trash = row.Bytes
		}
	}
	if usage.TotalBytes != active.SizeBytes+trashed.SizeBytes || trash != trashed.SizeBytes || usage.Status != "unlimited" {
		t.Fatalf("upgraded storage usage = %+v", usage)
	}
}
