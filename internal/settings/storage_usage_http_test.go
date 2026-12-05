package settings_test

import (
	"bytes"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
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

func getStorageUsage(t *testing.T, f settingsFixture, path string, cookie *http.Cookie) usageResponse {
	t.Helper()
	res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, cookie, nil)
	apiclient.AssertStatus(t, res, body, http.StatusOK, "")
	if res.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("storage usage is cacheable: %s", res.Header.Get("Cache-Control"))
	}
	return apiclient.Decode[usageResponse](t, body)
}

func TestIndexedStorageUsageRespectsWorkspacePrivacy(t *testing.T) {
	t.Parallel()
	f := newSettingsFixture(t)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Files", "private-file.txt"), []byte("aaaa"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Private Client", "nested", "private-note.txt"), []byte("bbbbb"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "private-root.txt"), []byte("ccc"))
	apiclient.WriteFixtureFile(t, filepath.Join(f.TI.WorkspaceStoragePath(t, f.Bob.WorkspaceID), "Music", "song.txt"), []byte("dd"))

	eventuallyDrive(t, "usage from external writes", func() bool {
		return getStorageUsage(t, f, myUsagePath, f.AliceCookie).TotalBytes == 12 &&
			getStorageUsage(t, f, myUsagePath, f.BobCookie).TotalBytes == 2
	})
	alice := getStorageUsage(t, f, myUsagePath, f.AliceCookie)
	buckets := make(map[string]int64)
	for _, row := range alice.Categories {
		buckets[row.Category+"/"+row.FolderName] = row.Bytes
	}
	if buckets["files/"] != 4 || buckets["custom/Private Client"] != 5 || buckets["root/"] != 3 || alice.Status != "unlimited" {
		t.Fatalf("Alice usage = %+v", alice)
	}
	if own := getStorageUsage(t, f, myUsagePath, f.AdminCookie); own.TotalBytes != 0 {
		t.Fatalf("Admin's own usage contains another Workspace: %+v", own)
	}
	for _, route := range []struct {
		path  string
		total int64
	}{
		{adminUsagePath, 14},
		{adminUserPath + "/" + f.Alice.ID + "/storage/usage", 12},
	} {
		res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, route.path, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, body, http.StatusForbidden, "admin_required")
		res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, route.path, nil, f.AdminCookie, nil)
		apiclient.AssertStatus(t, res, body, http.StatusOK, "")
		if got := apiclient.Decode[usageResponse](t, body); got.TotalBytes != route.total {
			t.Fatalf("Admin usage at %s = %+v", route.path, got)
		}
		for _, name := range []string{"Private Client", "private-file.txt", "private-note.txt", "private-root.txt", root} {
			if bytes.Contains(body, []byte(name)) {
				t.Fatalf("Admin usage exposed a private name or path: %s", body)
			}
		}
	}

	status, tokens := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.AliceCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("OAuth exchange status %d", status)
	}
	res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, myUsagePath+"?workspace_id="+f.Bob.WorkspaceID, nil, nil, apiclient.BearerHeader(tokens.Access))
	apiclient.AssertStatus(t, res, body, http.StatusOK, "")
	if got := apiclient.Decode[usageResponse](t, body); got.TotalBytes != alice.TotalBytes {
		t.Fatalf("Bearer usage was not scoped to Alice: %+v", got)
	}
	res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, adminUsagePath, nil, nil, apiclient.BearerHeader(tokens.Access))
	apiclient.AssertStatus(t, res, body, http.StatusForbidden, "insufficient_scope")
}

func TestStorageThresholdsWarnWithoutBlockingUploads(t *testing.T) {
	t.Parallel()
	f := newSettingsFixture(t)
	createOrdinaryDriveFolders(t, f)
	defaultPath := "/api/v1/admin/settings/storage/threshold"
	userPath := adminUserPath + "/" + f.Alice.ID + "/storage/usage"
	patch := func(path string, cookie *http.Cookie, bytes int64, status int, code string) []byte {
		t.Helper()
		res, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, path, map[string]int64{"threshold_bytes": bytes}, cookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, res, raw, status, code)
		return raw
	}
	patch(defaultPath, f.AliceCookie, 20, http.StatusForbidden, "admin_required")
	patch(userPath, f.BobCookie, 10, http.StatusForbidden, "admin_required")
	patch(defaultPath, f.AdminCookie, 20, http.StatusOK, "")
	patch(userPath, f.AdminCookie, 20, http.StatusOK, "")
	if bob := getStorageUsage(t, f, myUsagePath, f.BobCookie); bob.ThresholdBytes != 20 || bob.Status != "normal" {
		t.Fatalf("another user did not inherit the default: %+v", bob)
	}
	patch(userPath, f.AdminCookie, 0, http.StatusOK, "")
	if alice := getStorageUsage(t, f, myUsagePath, f.AliceCookie); alice.ThresholdBytes != 0 || alice.Status != "unlimited" {
		t.Fatalf("explicit unlimited did not override the default: %+v", alice)
	}
	patch(userPath, f.AdminCookie, -1, http.StatusOK, "")
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	path := filepath.Join(f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID), "Files", "external.txt")
	apiclient.WriteFixtureFile(t, path, []byte("0123456789abcdef")) // 80%
	eventuallyDrive(t, "below threshold after an external write", func() bool {
		u := getStorageUsage(t, f, myUsagePath, f.AliceCookie)
		return u.TotalBytes == 16 && u.Status == "normal"
	})
	apiclient.WriteFixtureFile(t, path, []byte("0123456789abcdefg")) // 85% warning
	eventuallyDrive(t, "warning after an external edit", func() bool {
		u := getStorageUsage(t, f, myUsagePath, f.AliceCookie)
		return u.TotalBytes == 17 && u.Status == "warning"
	})
	type instanceWarnings struct {
		Warning  int `json:"warning_workspaces"`
		Exceeded int `json:"exceeded_workspaces"`
	}
	checkWarnings := func(expected instanceWarnings) {
		t.Helper()
		res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, adminUsagePath, nil, f.AdminCookie, nil)
		apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
		if warnings := apiclient.Decode[instanceWarnings](t, raw); warnings != expected {
			t.Fatalf("Admin warning counts = %+v, want %+v", warnings, expected)
		}
	}
	checkWarnings(instanceWarnings{Warning: 1})
	for _, payload := range []string{"abc", "d"} { // Reach, then upload above the threshold.
		res, raw := uploadBytes(t, f.TI, uploadURL(files.ID, payload+".txt", ""), []byte(payload), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	}
	usage := getStorageUsage(t, f, myUsagePath, f.AliceCookie)
	if usage.TotalBytes != 21 || usage.Status != "exceeded" {
		t.Fatalf("at or over threshold after continued uploads: %+v", usage)
	}
	checkWarnings(instanceWarnings{Exceeded: 1})

	file := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+files.ID).Items, "external.txt")
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, trashSelection(file.ID), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusNoContent, "")
	usage = getStorageUsage(t, f, myUsagePath, f.AliceCookie)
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
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodDelete, driveTrashPath+"/"+file.ID, nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusNoContent, "")
	usage = getStorageUsage(t, f, myUsagePath, f.AliceCookie)
	checkBucket(usage, "trash", 0)
	if usage.TotalBytes != 4 || usage.Status != "normal" {
		t.Fatalf("purge did not clear the warning: %+v", usage)
	}
	checkWarnings(instanceWarnings{})

	if err := os.Remove(filepath.Join(filepath.Dir(path), "abc.txt")); err != nil {
		t.Fatal(err)
	}
	eventuallyDrive(t, "missing indexed files no longer count during reconciliation grace", func() bool {
		return getStorageUsage(t, f, myUsagePath, f.AliceCookie).TotalBytes == 1
	})
}

func TestStorageDefaultThresholdConfigPrecedence(t *testing.T) {
	t.Parallel()
	f := newSettingsFixture(t)
	const endpoint = "/api/v1/admin/settings/storage/threshold"
	patch := func(t *testing.T, ti *testutil.TestInstance, value int64, status int, code string) []byte {
		t.Helper()
		res, raw := apiclient.DoJSON(t, ti, http.MethodPatch, endpoint, map[string]int64{"threshold_bytes": value}, f.AdminCookie, apiclient.SameOriginHeaders(ti))
		apiclient.AssertStatus(t, res, raw, status, code)
		return raw
	}
	f.TI.Clock.Advance(16 * time.Minute)
	patch(t, f.TI, 30, http.StatusForbidden, "step_up_required")
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/auth/step-up", map[string]string{"password": testPassword}, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	raw = patch(t, f.TI, 30, http.StatusOK, "")
	if got := apiclient.Decode[settings.DefaultStorageThreshold](t, raw); got.ThresholdBytes != 30 || got.Locked || got.Source != config.SourceDB {
		t.Fatalf("default threshold after saving = %+v", got)
	}

	alicePath := adminUserPath + "/" + f.Alice.ID + "/storage/usage"
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, alicePath, map[string]int64{"threshold_bytes": 40}, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if err := f.TI.Instance.Close(); err != nil {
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
			opts := append([]testutil.Option{testutil.WithDataDir(f.TI.DataDir)}, trial.opts...)
			ti := testutil.NewTestInstance(t, opts...)
			res, raw := apiclient.DoJSON(t, ti, http.MethodGet, endpoint, nil, f.AdminCookie, nil)
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			locked := trial.source != config.SourceDB
			if got := apiclient.Decode[settings.DefaultStorageThreshold](t, raw); got.ThresholdBytes != trial.bytes || got.Locked != locked || got.Source != trial.source {
				t.Fatalf("default threshold = %+v, target source %s", got, trial.source)
			}
			res, raw = apiclient.DoJSON(t, ti, http.MethodGet, alicePath, nil, f.AdminCookie, nil)
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			alice := apiclient.Decode[settings.AdminStorageUsage](t, raw)
			if alice.ThresholdBytes != trial.aliceBytes || alice.OverrideLocked != locked || alice.OverrideSource != trial.source {
				t.Fatalf("Alice threshold = %+v, target source %s", alice, trial.source)
			}
			res, raw = apiclient.DoJSON(t, ti, http.MethodGet, myUsagePath, nil, f.BobCookie, nil)
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			if bob := apiclient.Decode[usageResponse](t, raw); bob.ThresholdBytes != trial.bobBytes {
				t.Fatalf("Bob threshold = %+v, want %d", bob, trial.bobBytes)
			}
			if locked {
				res, raw = apiclient.DoJSON(t, ti, http.MethodPost, "/api/v1/auth/step-up", map[string]string{"password": testPassword}, f.AdminCookie, apiclient.SameOriginHeaders(ti))
				apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
				patch(t, ti, 99, http.StatusConflict, "managed_by_config")
				res, raw = apiclient.DoJSON(t, ti, http.MethodPatch, alicePath, map[string]int64{"threshold_bytes": -1}, f.AdminCookie, apiclient.SameOriginHeaders(ti))
				apiclient.AssertStatus(t, res, raw, http.StatusConflict, "managed_by_config")
			}
		})
	}
}

func TestStorageUsageTracksS3Reconciliation(t *testing.T) {
	t.Parallel()
	const bucket = "usage-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	f := newSettingsFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithEnv(map[string]string{
		"OUTPOST_STORAGE_DEFAULT_THRESHOLD_BYTES": "10",
	}))
	const key = "alice/Notes/indexed.md"
	s3.Put(bucket, key, []byte("12345678"), f.TI.Clock.Now())
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "alice")
	eventuallyDrive(t, "indexed S3 object usage", func() bool {
		u := getStorageUsage(t, f, myUsagePath, f.AliceCookie)
		return u.TotalBytes == 8 && u.Status == "normal"
	})
	s3.Put(bucket, key, []byte("1234567890"), f.TI.Clock.Now())
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveRescanPath, nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	eventuallyDrive(t, "reconciled S3 object usage", func() bool {
		u := getStorageUsage(t, f, myUsagePath, f.AliceCookie)
		return u.TotalBytes == 10 && u.Status == "exceeded"
	})
}

func TestStorageUsageBackfillsExistingIndexOnUpgrade(t *testing.T) {
	t.Parallel()
	previous := testutil.MigrationsBefore(t, "storage_usage")
	f := newSettingsFixture(t, testutil.WithMigrationsFS(previous))
	active := seedDownloadFile(t, f, "retained.txt", "retain me")
	trashed := seedDownloadFile(t, f, "trash.txt", "keep in trash")
	trashDriveSelection(t, f, trashed.ID)
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.TI = testutil.NewTestInstance(t, testutil.WithDataDir(f.TI.DataDir))
	usage := getStorageUsage(t, f, myUsagePath, f.AliceCookie)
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
