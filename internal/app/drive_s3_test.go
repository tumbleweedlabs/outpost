package app_test

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const (
	s3TestAccessKey = "AKIAOUTPOSTTEST12345"
	s3TestSecretKey = "super-secret-s3-signing-key-987654321"
	s3TestRegion    = "us-east-1"
)

func TestDriveS3DefaultReapsLocalUploadStaging(t *testing.T) {
	t.Parallel()
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, "stage-bucket")
	env := testutil.WithEnv(map[string]string{
		"OUTPOST_STORAGE_BACKEND":              "s3",
		"OUTPOST_STORAGE_S3_ENDPOINT":          s3.URL(),
		"OUTPOST_STORAGE_S3_BUCKET":            "stage-bucket",
		"OUTPOST_STORAGE_S3_ACCESS_KEY_ID":     s3TestAccessKey,
		"OUTPOST_STORAGE_S3_SECRET_ACCESS_KEY": s3TestSecretKey,
	})
	client := testutil.WithS3HTTPClient(s3.Client())
	f := newIsolationFixture(t, env, client)
	driveUploadEventually(t, "S3 starter folders are indexed", func() bool {
		res, raw := doJSONReq(t, f.ti, http.MethodGet, driveItemsPath, nil, f.aliceCookie, nil)
		if res.StatusCode != http.StatusOK {
			return false
		}
		items := decodeIsolation[drive.Listing](t, raw).Items
		return len(items) == 1 && items[0].Name == "Notes" && items[0].Kind == "folder"
	})
	// The seed job indexes Notes before it finishes, and an active S3 storage
	// job turns a storage switch down with 409 storage_job_conflict.
	waitS3SeedSucceeded(t, f.ti, f.alice.WorkspaceID)
	local := t.TempDir()
	res, raw := putWorkspaceStorageBody(t, f.ti, f.adminCookie, adminUserPath+"/"+f.alice.ID+"/storage", map[string]any{
		"backend": "local", "local_root": local,
	})
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Notes")
	var stageID string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), "SELECT value FROM instance_settings WHERE key = 'drive.stage_id'").Scan(&stageID); err != nil {
		t.Fatal(err)
	}
	if err := uuid.Validate(stageID); err != nil {
		t.Fatalf("invalid staging namespace: %v", err)
	}
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	staging := filepath.Join(f.ti.DataDir, "uploads")
	abandoned := filepath.Join(staging, ".outpost.upload."+stageID+"."+uuid.NewString()+".tmp")
	foreign := filepath.Join(staging, ".outpost.upload."+uuid.NewString()+"."+uuid.NewString()+".tmp")
	driveFixtureFile(t, abandoned, []byte("abandoned"))
	driveFixtureFile(t, foreign, []byte("another namespace"))
	ti := testutil.NewTestInstance(t, env, client, testutil.WithDataDir(f.ti.DataDir))
	if _, err := os.Stat(abandoned); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("abandoned upload stage was not removed: %v", err)
	}
	assertDriveBytes(t, foreign, []byte("another namespace"))
	driveItemNamed(t, listDrive(t, ti, f.aliceCookie, "").Items, "Notes")
}

// waitS3SeedSucceeded waits for the Workspace's starter S3 job to finish. It
// fails at once if the job ends in any state other than succeeded.
func waitS3SeedSucceeded(t *testing.T, ti *testutil.TestInstance, workspaceID string) {
	t.Helper()
	driveUploadEventually(t, "S3 starter job did not finish", func() bool {
		var status string
		var lastError sql.NullString
		err := ti.DB.Reader().QueryRowContext(t.Context(), `
			SELECT status, last_error FROM jobs
			WHERE workspace_id = ? AND kind = 'drive.s3_seed'
			ORDER BY created_at DESC, id DESC LIMIT 1
		`, workspaceID).Scan(&status, &lastError)
		if err != nil {
			t.Fatal(err)
		}
		switch status {
		case "succeeded":
			return true
		case "failed", "cancelled":
			t.Fatalf("S3 starter job %s: %s", status, lastError.String)
		}
		return false
	})
}

func putWorkspaceStorageBody(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, path string, body any) (*http.Response, []byte) {
	t.Helper()
	return doJSONReq(t, ti, http.MethodPut, path, body, cookie, sameOriginHeaders(ti))
}

func attachWorkspaceS3(t *testing.T, ti *testutil.TestInstance, adminCookie *http.Cookie, userID string, s3 *fakeS3Server, bucket, prefix string, readOnly ...bool) drive.WorkspaceStorage {
	t.Helper()
	writable := len(readOnly) == 0
	res, raw := putWorkspaceStorageBody(t, ti, adminCookie, adminUserPath+"/"+userID+"/storage", map[string]any{
		"backend": "s3",
		"s3": map[string]any{
			"endpoint":          s3.URL(),
			"region":            s3TestRegion,
			"bucket":            bucket,
			"prefix":            prefix,
			"write":             writable,
			"delete":            writable,
			"path_style":        true,
			"access_key_id":     s3TestAccessKey,
			"secret_access_key": s3TestSecretKey,
		},
	})
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	return decodeIsolation[drive.WorkspaceStorage](t, raw)
}

func TestDriveS3ConfigPrecedenceEncryptionAndOverlap(t *testing.T) {
	t.Parallel()
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, "main-bucket", "alice-bucket", "toml-bucket", "env-bucket")
	s3.Put("main-bucket", "shared/users/alice/default.txt", []byte("from instance default"), time.Date(2026, 4, 1, 10, 0, 0, 0, time.UTC))
	s3.Put("alice-bucket", "team/db-file.txt", []byte("from db override"), time.Date(2026, 4, 1, 10, 0, 0, 0, time.UTC))
	s3.Put("toml-bucket", "toml-prefix/toml-file.txt", []byte("from toml override"), time.Date(2026, 4, 1, 10, 0, 0, 0, time.UTC))
	s3.Put("env-bucket", "env-prefix/env-file.txt", []byte("from env override"), time.Date(2026, 4, 1, 10, 0, 0, 0, time.UTC))

	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	aliceStorage := adminUserPath + "/" + f.alice.ID + "/storage"
	bobStorage := adminUserPath + "/" + f.bob.ID + "/storage"

	// 1. Instance default storage settings via Admin API (step-up gated, encrypted at rest, no credential leaks).
	res, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/admin/settings/storage", nil, f.adminCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	view := decodeIsolation[settings.StorageSettingsView](t, raw)
	if view.Backend != "local" || view.AccessKeyIDSet || view.SecretAccessKeySet {
		t.Fatalf("unexpected initial storage settings: %+v", view)
	}

	// Non-admin cannot access storage settings.
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/admin/settings/storage", nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusForbidden, "admin_required")

	// Step-up required after 15m window.
	f.ti.Clock.Advance(16 * time.Minute)
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings/storage", map[string]any{"backend": "s3"}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusForbidden, "step_up_required")
	res, raw = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/step-up", map[string]string{"password": isolationPassword}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")

	// Bad credentials fail connection check (502 storage_connection_failed).
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings/storage", map[string]any{
		"backend":           "s3",
		"endpoint":          s3.URL(),
		"region":            s3TestRegion,
		"bucket":            "main-bucket",
		"prefix":            "shared",
		"path_style":        true,
		"access_key_id":     s3TestAccessKey,
		"secret_access_key": "wrong-secret",
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusBadGateway, "storage_connection_failed")

	// Valid Instance default S3 config saves cleanly and encrypts credentials in SQLite.
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings/storage", map[string]any{
		"backend":           "s3",
		"endpoint":          s3.URL(),
		"region":            s3TestRegion,
		"bucket":            "main-bucket",
		"prefix":            "shared",
		"path_style":        true,
		"access_key_id":     s3TestAccessKey,
		"secret_access_key": s3TestSecretKey,
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if bytes.Contains(raw, []byte(s3TestAccessKey)) || bytes.Contains(raw, []byte(s3TestSecretKey)) {
		t.Fatalf("storage settings response leaked S3 credentials: %s", raw)
	}
	view = decodeIsolation[settings.StorageSettingsView](t, raw)
	if view.Backend != "s3" || !view.AccessKeyIDSet || !view.SecretAccessKeySet || !view.RestartRequired {
		t.Fatalf("unexpected updated storage settings: %+v", view)
	}

	// Changing bucket without replacing credentials must be rejected.
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings/storage", map[string]any{
		"bucket": "alice-bucket",
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "validation_failed")

	res, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings/storage", map[string]any{
		"endpoint": strings.Replace(s3.URL(), "http:", "https:", 1),
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "validation_failed")

	// 2. Attach per-Workspace S3 override for Alice and verify overlap checks.
	attached := attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, "alice-bucket", "team")
	if attached.Backend != "s3" || attached.Source != config.SourceDB || attached.S3 == nil || !attached.S3.AccessKeyIDSet {
		t.Fatalf("unexpected attached S3 storage: %+v", attached)
	}

	// Overlapping S3 locations for Bob must fail with 409 workspace_storage_overlap without leaking Alice's bucket/prefix.
	for _, attempt := range []struct {
		bucket string
		prefix string
	}{
		{"alice-bucket", "team"},
		{"alice-bucket", "team/nested"},
		{"alice-bucket", ""},
		{"main-bucket", "shared/users"},
		{"main-bucket", "shared"},
	} {
		res, raw = putWorkspaceStorageBody(t, f.ti, f.adminCookie, bobStorage, map[string]any{
			"backend": "s3",
			"s3": map[string]any{
				"endpoint":          s3.URL(),
				"region":            s3TestRegion,
				"bucket":            attempt.bucket,
				"prefix":            attempt.prefix,
				"path_style":        true,
				"access_key_id":     s3TestAccessKey,
				"secret_access_key": s3TestSecretKey,
			},
		})
		assertAccountStatus(t, res, raw, http.StatusConflict, "workspace_storage_overlap")
		if bytes.Contains(raw, []byte("alice-bucket")) || bytes.Contains(raw, []byte("team")) {
			t.Fatalf("overlap response leaked conflicting bucket/prefix: %s", raw)
		}
	}

	// Sibling non-overlapping prefix ("team-2") in the same bucket succeeds!
	bobAttached := attachWorkspaceS3(t, f.ti, f.adminCookie, f.bob.ID, s3, "alice-bucket", "team-2")
	if bobAttached.Backend != "s3" || bobAttached.S3 == nil || bobAttached.S3.Prefix != "team-2" {
		t.Fatalf("expected sibling prefix team-2 to succeed: %+v", bobAttached)
	}

	// Check raw SQLite tables & logs never contain plaintext S3 credentials.
	for _, query := range []string{
		"SELECT value FROM instance_settings WHERE key IN ('storage.s3.access_key_id', 'storage.s3.secret_access_key')",
		"SELECT access_key_id_enc, secret_access_key_enc FROM workspace_s3_overrides",
	} {
		rows, err := f.ti.DB.Reader().QueryContext(t.Context(), query)
		if err != nil {
			t.Fatal(err)
		}
		cols, _ := rows.Columns()
		for rows.Next() {
			vals := make([]string, len(cols))
			ptrs := make([]any, len(cols))
			for i := range vals {
				ptrs[i] = &vals[i]
			}
			if err := rows.Scan(ptrs...); err != nil {
				t.Fatal(err)
			}
			for _, v := range vals {
				if strings.Contains(v, s3TestAccessKey) || strings.Contains(v, s3TestSecretKey) {
					t.Fatalf("plaintext S3 credential stored in SQLite (%s)", query)
				}
			}
		}
		_ = rows.Close()
	}
	if logs := f.ti.Logs.String(); strings.Contains(logs, s3TestAccessKey) || strings.Contains(logs, s3TestSecretKey) {
		t.Fatal("S3 credentials appeared in structured logs")
	}

	// 3. Restart precedence: DB -> TOML -> Env -> DB.
	dbItem := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "db-file.txt")
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	tomlCfg := fmt.Sprintf(`
[storage.workspace_s3_overrides.alice]
endpoint = %q
region = %q
bucket = "toml-bucket"
prefix = "toml-prefix"
path_style = true
access_key_id = %q
secret_access_key = %q
`, s3.URL(), s3TestRegion, s3TestAccessKey, s3TestSecretKey)
	envOverrideJSON, err := json.Marshal(map[string]any{
		"alice": map[string]any{
			"endpoint":          s3.URL(),
			"region":            s3TestRegion,
			"bucket":            "env-bucket",
			"prefix":            "env-prefix",
			"path_style":        true,
			"access_key_id":     s3TestAccessKey,
			"secret_access_key": s3TestSecretKey,
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	trials := []struct {
		wantFile string
		source   config.Source
		opts     []testutil.Option
	}{
		{wantFile: "db-file.txt", source: config.SourceDB},
		{wantFile: "toml-file.txt", source: config.SourceTOML, opts: []testutil.Option{testutil.WithTOMLBytes([]byte(tomlCfg))}},
		{wantFile: "env-file.txt", source: config.SourceEnv, opts: []testutil.Option{
			testutil.WithTOMLBytes([]byte(tomlCfg)),
			testutil.WithEnv(map[string]string{"OUTPOST_WORKSPACE_S3_OVERRIDES": string(envOverrideJSON)}),
		}},
		{wantFile: "db-file.txt", source: config.SourceDB},
	}
	for i, trial := range trials {
		opts := append([]testutil.Option{testutil.WithDataDir(f.ti.DataDir), testutil.WithS3HTTPClient(s3.Client())}, trial.opts...)
		ti := testutil.NewTestInstance(t, opts...)
		res, raw := doJSONReq(t, ti, http.MethodGet, aliceStorage, nil, f.adminCookie, nil)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		st := decodeIsolation[drive.WorkspaceStorage](t, raw)
		if st.Source != trial.source || st.Locked != (trial.source != config.SourceDB) {
			t.Fatalf("trial %d: storage = %+v", i, st)
		}
		if st.Locked {
			// Re-verify step-up on the restarted instance so the lock check (409) runs.
			res, raw = doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/step-up", map[string]string{"password": isolationPassword}, f.adminCookie, sameOriginHeaders(ti))
			assertAccountStatus(t, res, raw, http.StatusOK, "")
			// Locked override cannot be changed via API.
			res, raw = putWorkspaceStorageBody(t, ti, f.adminCookie, aliceStorage, map[string]any{"backend": "default"})
			assertAccountStatus(t, res, raw, http.StatusConflict, "managed_by_config")
		}
		item := driveItemNamed(t, listDrive(t, ti, f.aliceCookie, "").Items, trial.wantFile)
		if i == 0 && item.ID != dbItem.ID {
			t.Fatal("same persisted S3 override changed item ID on restart")
		}
		if i == 1 && item.ID == dbItem.ID {
			t.Fatal("different S3 bucket/prefix reused old item ID")
		}
		if err := ti.Instance.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

// TestDriveBackendReadConformance runs the same read, Range, conditional,
// archive, classification, view-metadata, and isolation assertions against BOTH
// a local Workspace and an S3-backed Workspace.
func TestDriveBackendReadConformance(t *testing.T) {
	t.Parallel()
	const (
		fileName = "résumé [draft].html"
		original = "<script>0123456789</script>"
		edited   = "<script>abcdefghij</script>"
	)

	type backendFixture struct {
		name        string
		isS3        bool
		s3          *fakeS3Server
		f           isolationFixture
		mutateFile  func(t *testing.T, data []byte)
		deleteFile  func(t *testing.T)
		rescanOrGet func(t *testing.T)
	}

	makeLocal := func(t *testing.T) backendFixture {
		f := newIsolationFixture(t)
		root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
		driveFixtureFile(t, filepath.Join(root, "Reports", fileName), []byte(original))
		driveFixtureFile(t, filepath.Join(root, "Reports", "Summary.txt"), []byte("summary bytes"))
		driveFixtureFile(t, filepath.Join(root, "Reports", "Nested", "Detail.txt"), []byte("nested bytes"))
		driveFixtureFile(t, filepath.Join(root, "Reports", ".hidden.txt"), []byte("hidden"))
		driveFixtureFile(t, filepath.Join(root, "Reports", ".git", "config"), []byte("git"))
		driveFixtureFile(t, filepath.Join(root, "Reports", ".DS_Store"), []byte("junk"))
		driveFixtureFile(t, filepath.Join(root, "Reports", "~$lock.docx"), []byte("junk"))
		driveFixtureFile(t, filepath.Join(root, "Reports", ".syncthing.a.tmp"), []byte("junk"))
		driveFixtureFile(t, filepath.Join(root, ".trash", "ignored.txt"), []byte("trash"))
		driveFixtureFile(t, filepath.Join(root, ".outpost", "ignored.txt"), []byte("internal"))
		if err := os.MkdirAll(filepath.Join(root, "EmptyFolder"), 0o755); err != nil {
			t.Fatal(err)
		}
		scanDriveDownloads(t, f.ti)
		target := filepath.Join(root, "Reports", fileName)
		return backendFixture{
			name: "local",
			f:    f,
			mutateFile: func(t *testing.T, data []byte) {
				info, err := os.Stat(target)
				if err != nil {
					t.Fatal(err)
				}
				driveFixtureFile(t, target, data)
				if err := os.Chtimes(target, info.ModTime(), info.ModTime()); err != nil {
					t.Fatal(err)
				}
			},
			deleteFile: func(t *testing.T) {
				if err := os.Remove(target); err != nil {
					t.Fatal(err)
				}
			},
			rescanOrGet: func(t *testing.T) { scanDriveDownloads(t, f.ti) },
		}
	}

	makeS3 := func(t *testing.T) backendFixture {
		s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, "conformance")
		s3.SetMaxPageKeys(2) // Exercise ListObjectsV2 pagination across every scan!
		mod := time.Date(2026, 4, 2, 12, 0, 0, 123400000, time.UTC)
		s3.Put("conformance", "ws/Reports/"+fileName, []byte(original), mod)
		s3.Put("conformance", "ws/Reports/Summary.txt", []byte("summary bytes"), mod)
		s3.Put("conformance", "ws/Reports/Nested/Detail.txt", []byte("nested bytes"), mod)
		s3.Put("conformance", "ws/Reports/.hidden.txt", []byte("hidden"), mod)
		s3.Put("conformance", "ws/Reports/.git/config", []byte("git"), mod)
		s3.Put("conformance", "ws/Reports/.DS_Store", []byte("junk"), mod)
		s3.Put("conformance", "ws/Reports/~$lock.docx", []byte("junk"), mod)
		s3.Put("conformance", "ws/Reports/.syncthing.a.tmp", []byte("junk"), mod)
		s3.Put("conformance", "ws/.trash/ignored.txt", []byte("trash"), mod)
		s3.Put("conformance", "ws/.outpost/ignored.txt", []byte("internal"), mod)
		s3.Put("conformance", "ws/EmptyFolder/", nil, mod) // Explicit trailing-slash empty folder placeholder

		f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()))
		attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, "conformance", "ws")
		return backendFixture{
			name: "s3",
			isS3: true,
			s3:   s3,
			f:    f,
			mutateFile: func(t *testing.T, data []byte) {
				s3.Put("conformance", "ws/Reports/"+fileName, data, mod.Add(time.Minute))
			},
			deleteFile: func(t *testing.T) {
				s3.Delete("conformance", "ws/Reports/"+fileName)
			},
			rescanOrGet: func(t *testing.T) {
				if err := f.ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
					t.Fatal(err)
				}
			},
		}
	}

	for _, ctor := range []func(*testing.T) backendFixture{makeLocal, makeS3} {
		bf := ctor(t)
		t.Run(bf.name, func(t *testing.T) {
			f := bf.f
			rootItems := listDrive(t, f.ti, f.aliceCookie, "").Items
			reports := driveItemNamed(t, rootItems, "Reports")
			emptyDir := driveItemNamed(t, rootItems, "EmptyFolder")
			if emptyDir.Kind != "folder" {
				t.Fatalf("EmptyFolder kind = %q, want folder", emptyDir.Kind)
			}
			for _, hiddenName := range []string{".trash", ".outpost"} {
				if slices.ContainsFunc(rootItems, func(i drive.Item) bool { return i.Name == hiddenName }) {
					t.Fatalf("ignored internal entry %q appeared in root listing", hiddenName)
				}
			}

			// Default listing hides dotfiles and transient junk.
			visible := listDrive(t, f.ti, f.aliceCookie, "?parent_id="+reports.ID).Items
			item := driveItemNamed(t, visible, fileName)
			summary := driveItemNamed(t, visible, "Summary.txt")
			if slices.ContainsFunc(visible, func(i drive.Item) bool { return strings.HasPrefix(i.Name, ".") || strings.HasPrefix(i.Name, "~$") }) {
				t.Fatalf("hidden/junk files leaked into default listing: %+v", visible)
			}

			// show_hidden=true shows .hidden.txt and .git, never .DS_Store, ~$lock.docx, or .syncthing.*.tmp.
			withHidden := listDrive(t, f.ti, f.aliceCookie, "?parent_id="+reports.ID+"&show_hidden=true").Items
			hiddenItem := driveItemNamed(t, withHidden, ".hidden.txt")
			gitDir := driveItemNamed(t, withHidden, ".git")
			if !hiddenItem.Hidden || !gitDir.Hidden {
				t.Fatalf("expected hidden flag on .hidden.txt and .git")
			}
			for _, junk := range []string{".DS_Store", "~$lock.docx", ".syncthing.a.tmp"} {
				if slices.ContainsFunc(withHidden, func(i drive.Item) bool { return i.Name == junk }) {
					t.Fatalf("transient junk %q appeared even with show_hidden=true", junk)
				}
			}

			// SQLite view metadata (stars + folder layout) works on both local & S3.
			res, raw := doJSONReq(t, f.ti, http.MethodPut, driveItemsPath+"/stars", map[string]any{
				"item_ids": []string{item.ID}, "starred": true,
			}, f.aliceCookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, res, raw, http.StatusNoContent, "")
			starred := listDrive(t, f.ti, f.aliceCookie, "?view=starred").Items
			driveItemNamed(t, starred, fileName)

			res, raw = doJSONReq(t, f.ti, http.MethodPut, driveItemsPath+"/"+reports.ID+"/layout", map[string]string{
				"layout": "grid",
			}, f.aliceCookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, res, raw, http.StatusNoContent, "")

			// Cross-Workspace isolation (Bob and Admin get 404).
			for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
				res, raw = doJSONReq(t, f.ti, http.MethodGet, itemDownloadPath(item.ID), nil, cookie, nil)
				assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
			}

			// Full GET + HEAD + Range + If-Range + multipart + 416 + 304.
			endpoint := itemDownloadPath(item.ID)
			get := func(method string, headers map[string]string) (*http.Response, []byte) {
				t.Helper()
				return doJSONReq(t, f.ti, method, endpoint, nil, f.aliceCookie, headers)
			}
			seqBeforeOpen := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
			res, raw = get(http.MethodGet, nil)
			assertAccountStatus(t, res, raw, http.StatusOK, "")
			assertAttachment(t, res, fileName, "application/octet-stream")
			tag := res.Header.Get("ETag")
			if string(raw) != original || res.ContentLength != int64(len(original)) || res.Header.Get("Accept-Ranges") != "bytes" {
				t.Fatalf("unexpected GET: %q %v", raw, res.Header)
			}
			if bf.isS3 && latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID) != seqBeforeOpen {
				t.Fatal("opening unchanged S3 bytes rewrote the Drive index")
			}

			res, raw = get(http.MethodHead, map[string]string{"Range": "bytes=1-6"})
			assertAccountStatus(t, res, raw, http.StatusOK, "")
			if len(raw) != 0 || res.ContentLength != int64(len(original)) || res.Header.Get("ETag") != tag {
				t.Fatalf("unexpected HEAD: %q %v", raw, res.Header)
			}

			if bf.isS3 {
				bf.s3.ResetStats()
			}
			res, raw = get(http.MethodGet, map[string]string{"Range": "bytes=1-6", "If-Range": tag})
			assertAccountStatus(t, res, raw, http.StatusPartialContent, "")
			if string(raw) != "script" || res.Header.Get("Content-Range") != fmt.Sprintf("bytes 1-6/%d", len(original)) {
				t.Fatalf("unexpected single Range: %q %v", raw, res.Header)
			}
			if bf.isS3 {
				if got := bf.s3.RangeHeaders(); len(got) != 1 || got[0] != "bytes=1-6" {
					t.Fatalf("S3 did not receive exact bounded Range passthrough: %v", got)
				}
			}

			link := createShareLinkForTest(t, f, item.ID, "Backend conformance")
			token := extractShareToken(t, link.URL)
			public := "/api/v1/public/shares/" + token
			res, raw = doJSONReq(t, f.ti, http.MethodGet, public, nil, nil, nil)
			assertAccountStatus(t, res, raw, http.StatusOK, "")
			res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/download", nil, nil, map[string]string{"Range": "bytes=1-6"})
			assertAccountStatus(t, res, raw, http.StatusPartialContent, "")
			if string(raw) != "script" || res.Header.Get("ETag") != tag {
				t.Fatalf("unexpected shared Range: %q %v", raw, res.Header)
			}

			res, raw = get(http.MethodGet, map[string]string{"Range": "bytes=-9"})
			assertAccountStatus(t, res, raw, http.StatusPartialContent, "")
			if string(raw) != "</script>" {
				t.Fatalf("unexpected suffix range: %q", raw)
			}

			res, raw = get(http.MethodGet, map[string]string{"Range": "bytes=1-6", "If-Range": `"stale"`})
			assertAccountStatus(t, res, raw, http.StatusOK, "")
			if string(raw) != original {
				t.Fatalf("stale If-Range did not return full body: %q", raw)
			}

			res, raw = get(http.MethodGet, map[string]string{"Range": "bytes=0-1,8-11"})
			assertAccountStatus(t, res, raw, http.StatusPartialContent, "")
			media, params, err := mime.ParseMediaType(res.Header.Get("Content-Type"))
			if err != nil || media != "multipart/byteranges" {
				t.Fatalf("expected multipart/byteranges, got %q (%v)", media, err)
			}
			mr := multipart.NewReader(bytes.NewReader(raw), params["boundary"])
			for _, want := range []string{original[:2], original[8:12]} {
				p, err := mr.NextPart()
				if err != nil {
					t.Fatal(err)
				}
				gotPart, _ := io.ReadAll(p)
				if string(gotPart) != want {
					t.Fatalf("part = %q, want %q", gotPart, want)
				}
			}

			res, raw = get(http.MethodGet, map[string]string{"Range": "bytes=999-"})
			assertAccountStatus(t, res, raw, http.StatusRequestedRangeNotSatisfiable, "range_not_satisfiable")
			if res.Header.Get("Content-Type") != httpapi.ProblemContentType {
				t.Fatalf("416 content-type = %q", res.Header.Get("Content-Type"))
			}

			res, raw = get(http.MethodGet, map[string]string{"If-None-Match": tag})
			assertAccountStatus(t, res, raw, http.StatusNotModified, "")

			// Check direct and preflight requests against the effective Workspace root.
			var rootIDs []string
			for _, item := range rootItems {
				rootIDs = append(rootIDs, item.ID)
			}
			fullRoot := selectionDownloadPath(rootIDs...)
			for _, endpoint := range []string{fullRoot, fullRoot + "&check=true"} {
				res, raw = doJSONReq(t, f.ti, http.MethodGet, endpoint, nil, f.aliceCookie, nil)
				assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "workspace_root_export")
				downloadProblem(t, res, raw)
			}
			for _, rootID := range []string{"root", "."} {
				res, raw = doJSONReq(t, f.ti, http.MethodGet, itemDownloadPath(rootID), nil, f.aliceCookie, nil)
				assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
			}
			res, raw = doJSONReq(t, f.ti, http.MethodGet, selectionDownloadPath(emptyDir.ID, driveItemNamed(t, rootItems, "Notes").ID), nil, f.aliceCookie, nil)
			assertAccountStatus(t, res, raw, http.StatusOK, "")
			assertArchiveEntries(t, raw, map[string]string{"EmptyFolder/": "", "Notes/": ""})

			res, raw = doJSONReq(t, f.ti, http.MethodGet, itemDownloadPath(reports.ID), nil, f.aliceCookie, nil)
			assertAccountStatus(t, res, raw, http.StatusOK, "")
			assertArchiveEntries(t, raw, map[string]string{
				fileName: original, "Summary.txt": "summary bytes", "Nested/": "", "Nested/Detail.txt": "nested bytes",
			})

			res, raw = doJSONReq(t, f.ti, http.MethodGet, selectionDownloadPath(item.ID, summary.ID), nil, f.aliceCookie, nil)
			assertAccountStatus(t, res, raw, http.StatusOK, "")
			assertArchiveEntries(t, raw, map[string]string{fileName: original, "Summary.txt": "summary bytes"})

			// Mid-read change detection (ErrContentChanged) + stale If-Match / If-Range.
			opened, err := f.ti.Instance.Drive().OpenContent(t.Context(), f.alice.WorkspaceID, item.ID)
			if err != nil {
				t.Fatal(err)
			}
			bf.mutateFile(t, []byte(edited))
			data, err := io.ReadAll(opened.Reader)
			_ = opened.Reader.Close()
			if !errors.Is(err, drive.ErrContentChanged) || len(data) != 0 {
				t.Fatalf("expected ErrContentChanged on mutated stream, got data=%q err=%v", data, err)
			}

			res, raw = get(http.MethodGet, map[string]string{"If-Match": tag})
			assertAccountStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")

			res, raw = get(http.MethodGet, map[string]string{"Range": "bytes=1-6", "If-Range": tag})
			assertAccountStatus(t, res, raw, http.StatusOK, "")
			if string(raw) != edited || res.Header.Get("ETag") == tag {
				t.Fatalf("expected fresh full body on stale If-Range: %q %v", raw, res.Header)
			}

			// External deletion returns 404.
			bf.deleteFile(t)
			res, raw = get(http.MethodGet, nil)
			assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
		})
	}
}

func TestS3NotesMetadataBackfillAllowsConcurrentDriveRead(t *testing.T) {
	t.Parallel()
	const bucket, key = "notes-bucket", "ws/Notes/Entry.md"
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	now := time.Date(2026, 4, 5, 9, 0, 0, 0, time.UTC)
	s3.Put(bucket, key, []byte("# Old version\n\n#old-tag\n"), now)
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithStartTime(now))
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, bucket, "ws")
	waitDriveWatch(t, f.ti, f.aliceCookie, "polling", "ready", time.Time{})
	folder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Notes")
	note := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+folder.ID).Items, "Entry.md")

	started, release := s3.HoldNextObjectGet()
	defer release()
	s3.Put(bucket, key, []byte("# Intermediate version\n\n#intermediate-tag\n"), now.Add(time.Second))
	scanned := make(chan error, 1)
	go func() { scanned <- f.ti.Instance.Drive().ScanExisting(t.Context()) }()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("metadata refresh did not request the remote Note bytes")
	}

	updated := []byte("# New version\n\n#new-tag\n")
	s3.Put(bucket, key, updated, now.Add(2*time.Second))
	readCtx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(readCtx, http.MethodGet, f.ti.URL+driveItemsPath+"/"+note.ID, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(f.aliceCookie)
	resp, err := f.ti.Client.Do(req)
	if err != nil {
		t.Fatalf("Drive read blocked behind the S3 Notes GET: %v", err)
	}
	raw, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	release()
	select {
	case err := <-scanned:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("metadata refresh did not finish after the remote response was released")
	}
	metadataPath := notesBasePath + "/" + note.ID + "/metadata"
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, metadataPath, nil, f.aliceCookie, nil)
	// The read-through can wake the monitor and publish the newer version
	// before our manual scan returns. The old tags must never be current.
	if resp.StatusCode == http.StatusOK {
		got := decodeIsolation[struct{ Tags []string }](t, raw)
		if !slices.Equal(got.Tags, []string{"new-tag"}) {
			t.Fatalf("stale remote Note metadata became current: %+v", got)
		}
	} else {
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}
	if err := f.ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"?tag=new-tag", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	items := decodeIsolation[drive.NoteList](t, raw).Items
	if len(items) != 1 || items[0].ID != note.ID {
		t.Fatalf("latest remote Note did not contribute its tags: %+v", items)
	}
}

func TestDriveS3AdaptivePollingRescanReadThroughAndMoves(t *testing.T) {
	t.Parallel()
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, "poll-bucket")
	baseTime := time.Date(2026, 4, 5, 9, 0, 0, 0, time.UTC)
	s3.Put("poll-bucket", "ws/Reports/alpha.txt", []byte("alpha content unique"), baseTime)
	s3.Put("poll-bucket", "ws/Reports/dup1.txt", []byte("duplicate payload"), baseTime)
	s3.Put("poll-bucket", "ws/Reports/dup2.txt", []byte("duplicate payload"), baseTime)
	s3.Put("poll-bucket", "ws/Project/note.txt", []byte("project note body"), baseTime)

	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithStartTime(baseTime))
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, "poll-bucket", "ws")
	waitDriveWatch(t, f.ti, f.aliceCookie, "polling", "ready", time.Time{})

	reports := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Reports")
	project := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Project")
	alpha := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+reports.ID).Items, "alpha.txt")
	dup1 := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+reports.ID).Items, "dup1.txt")
	dup2 := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+reports.ID).Items, "dup2.txt")
	projNote := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+project.ID).Items, "note.txt")

	// 1. Read-through validation on GET /items/{id} (external edit without waiting for poll).
	s3.Put("poll-bucket", "ws/Reports/alpha.txt", []byte("alpha edited externally!"), baseTime.Add(10*time.Second))
	updatedAlpha := getDriveItem(t, f.ti, f.aliceCookie, alpha.ID)
	if updatedAlpha.SizeBytes != int64(len("alpha edited externally!")) {
		t.Fatalf("read-through GET did not refresh size: %+v", updatedAlpha)
	}

	// 2. Same-poll recognizable external move (file rename & 1:1 folder move) preserves itm_ identity.
	s3.Rename("poll-bucket", "ws/Reports/alpha.txt", "ws/Archive/alpha-moved.txt")
	s3.Rename("poll-bucket", "ws/Project/note.txt", "ws/RenamedProject/note.txt")
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveRescanPath, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusAccepted, "")
	eventuallyDrive(t, "rescan to observe external moves", func() bool {
		items := listDrive(t, f.ti, f.aliceCookie, "").Items
		observed := slices.ContainsFunc(items, func(i drive.Item) bool { return i.Name == "Archive" }) &&
			slices.ContainsFunc(items, func(i drive.Item) bool { return i.Name == "RenamedProject" })
		if !observed {
			// A scan superseded by a Workspace change retries on the Instance clock.
			f.ti.Clock.Advance(100 * time.Millisecond)
		}
		return observed
	})
	movedAlpha := getDriveItem(t, f.ti, f.aliceCookie, alpha.ID)
	if movedAlpha.Name != "alpha-moved.txt" {
		t.Fatalf("same-poll external move lost file identity: %+v", movedAlpha)
	}
	movedProject := getDriveItem(t, f.ti, f.aliceCookie, project.ID)
	movedProjNote := getDriveItem(t, f.ti, f.aliceCookie, projNote.ID)
	if movedProject.Name != "RenamedProject" || movedProjNote.ParentID != project.ID {
		t.Fatalf("1:1 folder move lost identity: folder=%+v note=%+v", movedProject, movedProjNote)
	}

	// 3. Two-poll external move within grace window preserves identity; ambiguous duplicates do not steal identity.
	s3.Delete("poll-bucket", "ws/Archive/alpha-moved.txt")
	s3.Delete("poll-bucket", "ws/Reports/dup1.txt")
	s3.Delete("poll-bucket", "ws/Reports/dup2.txt")
	if err := f.ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, driveItemsPath+"/"+alpha.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")

	// Advance 30s (within 2m grace), re-add alpha at new path and one duplicate payload at new path.
	f.ti.Clock.Advance(30 * time.Second)
	s3.Put("poll-bucket", "ws/Recovered/alpha-back.txt", []byte("alpha edited externally!"), baseTime.Add(time.Minute))
	s3.Put("poll-bucket", "ws/Recovered/ambiguous.txt", []byte("duplicate payload"), baseTime.Add(time.Minute))
	if err := f.ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	recoveredAlpha := getDriveItem(t, f.ti, f.aliceCookie, alpha.ID)
	if recoveredAlpha.Name != "alpha-back.txt" {
		t.Fatalf("two-poll move within grace window lost identity: %+v", recoveredAlpha)
	}
	recoveredDir := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Recovered")
	ambiguous := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+recoveredDir.ID).Items, "ambiguous.txt")
	if ambiguous.ID == dup1.ID || ambiguous.ID == dup2.ID {
		t.Fatalf("ambiguous duplicate bytes stole an existing identity: %s", ambiguous.ID)
	}

	// 4. Adaptive polling cadence: active (30s with SSE) vs idle (10m without SSE or recent Drive activity).
	// First test active cadence with live SSE connection.
	streamCtx, cancelStream := context.WithTimeout(t.Context(), driveWaitLimit)
	defer cancelStream()
	since := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	live := openWorkspaceStream(t, streamCtx, f.ti, f.aliceCookie, nil, since)
	s3.Put("poll-bucket", "ws/ActivePoll.txt", []byte("active poll file"), baseTime.Add(2*time.Minute))
	f.ti.Clock.Advance(drive.S3ActivePollInterval + time.Second)
	ev := readWorkspaceEvent(t, live)
	activeItem := getDriveItem(t, f.ti, f.aliceCookie, ev.ResourceID)
	if activeItem.Name != "ActivePoll.txt" {
		t.Fatalf("active 30s poll did not deliver ActivePoll.txt: %+v", activeItem)
	}
	cancelStream()

	// Wait for SSE connection count to drop to 0, then advance past activity window so workspace becomes idle.
	eventuallyDrive(t, "SSE disconnect", func() bool {
		return f.ti.SSE.WorkspaceConnections(f.alice.WorkspaceID) == 0
	})
	lastActiveCheck := getDriveWatch(t, f.ti, f.aliceCookie).LastChecked
	f.ti.Clock.Advance(6 * time.Minute)
	waitDriveWatch(t, f.ti, f.aliceCookie, "polling", "ready", *lastActiveCheck)
	s3.ResetStats()
	f.ti.Clock.Advance(drive.S3ActivePollInterval + 5*time.Second)
	if checked := getDriveWatch(t, f.ti, f.aliceCookie).LastChecked; checked.Equal(f.ti.Clock.Now()) || s3.ListCount() != 0 {
		t.Fatal("idle Workspace polled on the active cadence")
	}
	s3.Put("poll-bucket", "ws/IdlePoll.txt", []byte("idle poll file"), baseTime.Add(15*time.Minute))
	f.ti.Clock.Advance(drive.S3IdlePollInterval + time.Second)
	eventuallyDrive(t, "idle poll to pick up IdlePoll.txt", func() bool {
		return slices.ContainsFunc(listDrive(t, f.ti, f.aliceCookie, "").Items, func(i drive.Item) bool {
			return i.Name == "IdlePoll.txt"
		})
	})

	// 5. An in-flight listing neither blocks a download nor overwrites newer live metadata.
	listStarted, releaseList := s3.HoldListing()
	defer releaseList()
	res, raw = doJSONReq(t, f.ti, http.MethodPost, driveRescanPath, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusAccepted, "")
	select {
	case <-listStarted:
	case <-time.After(driveWaitLimit):
		t.Fatal("S3 listing did not start")
	}
	s3.Put("poll-bucket", "ws/Recovered/alpha-back.txt", []byte("newer than the listing"), baseTime.Add(16*time.Minute))
	readCtx, cancelRead := context.WithTimeout(t.Context(), driveWaitLimit)
	defer cancelRead()
	req, err := http.NewRequestWithContext(readCtx, http.MethodGet, f.ti.URL+itemDownloadPath(alpha.ID), nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(f.aliceCookie)
	res, err = f.ti.Client.Do(req)
	if err != nil {
		t.Fatalf("download while listing was held: %v", err)
	}
	raw, err = io.ReadAll(res.Body)
	res.Body.Close()
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if err != nil || string(raw) != "newer than the listing" {
		t.Fatalf("unexpected download while listing was held: %q, %v", raw, err)
	}
	releaseList()
	waitDriveWatch(t, f.ti, f.aliceCookie, "polling", "ready", time.Time{})
	indexed := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+recoveredDir.ID).Items, "alpha-back.txt")
	if indexed.SizeBytes != int64(len(raw)) {
		t.Fatalf("stale listing overwrote newer live metadata: %+v", indexed)
	}

	// 6. A listing error reports failed watch status while live reads still work.
	s3.SetListFail(http.StatusServiceUnavailable)
	res, raw = doJSONReq(t, f.ti, http.MethodPost, driveRescanPath, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusAccepted, "")
	waitDriveWatch(t, f.ti, f.aliceCookie, "polling", "failed", time.Time{})
	driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+recoveredDir.ID).Items, "alpha-back.txt")
	res, raw = doJSONReq(t, f.ti, http.MethodGet, itemDownloadPath(alpha.ID), nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")

	s3.SetListFail(0)
	s3.Put("poll-bucket", "ws/RecoveredAfterOutage.txt", []byte("back online"), baseTime.Add(20*time.Minute))
	res, raw = doJSONReq(t, f.ti, http.MethodPost, driveRescanPath, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusAccepted, "")
	waitDriveWatch(t, f.ti, f.aliceCookie, "polling", "ready", time.Time{})
	driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "RecoveredAfterOutage.txt")
}

func TestDriveS3CapabilitiesAndConditionalWrites(t *testing.T) {
	t.Parallel()
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, "ro-bucket", "ro-bucket-2")
	mod := time.Date(2026, 4, 6, 8, 0, 0, 0, time.UTC)
	s3.Put("ro-bucket", "ws/ledger.txt", []byte("readonly doc"), mod)
	s3.Put("ro-bucket-2", "other/next.txt", []byte("next bucket doc"), mod)

	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, "ro-bucket", "ws")

	type capResp struct {
		Features struct {
			Drive      bool `json:"drive"`
			DriveWrite bool `json:"drive_write"`
			Uploads    bool `json:"uploads"`
		} `json:"features"`
		Drive struct {
			Backend  string `json:"backend"`
			ReadOnly bool   `json:"read_only"`
		} `json:"drive"`
	}

	// The background scan checks write conformance before indexing the new binding.
	doc := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "ledger.txt")
	// Both storage backends expose the same write capabilities once ready.
	res, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/capabilities", nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if res.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("capabilities Cache-Control = %q, want private, no-store", res.Header.Get("Cache-Control"))
	}
	aliceCap := decodeIsolation[capResp](t, raw)
	if aliceCap.Drive.Backend != "s3" || aliceCap.Drive.ReadOnly || !aliceCap.Features.DriveWrite || !aliceCap.Features.Uploads || !aliceCap.Features.Drive {
		t.Fatalf("unexpected S3 capabilities: %+v", aliceCap)
	}

	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/capabilities", nil, f.bobCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	bobCap := decodeIsolation[capResp](t, raw)
	if bobCap.Drive.Backend != "local" || bobCap.Drive.ReadOnly || !bobCap.Features.DriveWrite || !bobCap.Features.Uploads {
		t.Fatalf("unexpected local capabilities: %+v", bobCap)
	}

	docSearch := url.Values{"q": {"ledger"}}
	if hits := searchDrive(t, f.ti, f.aliceCookie, nil, docSearch).Items; len(hits) != 1 || hits[0].ID != doc.ID {
		t.Fatalf("S3 file missing from Workspace search: %+v", hits)
	}
	if hits := searchDrive(t, f.ti, f.bobCookie, nil, docSearch).Items; len(hits) != 0 {
		t.Fatalf("S3 search hit leaked to another Workspace: %+v", hits)
	}
	created, raw := doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/folders",
		map[string]string{"name": "Empty"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, created, raw, http.StatusCreated, "")
	if _, ok := s3.Object("ro-bucket", "ws/Empty/"); !ok {
		t.Fatal("empty folder placeholder was not stored")
	}

	upload := uploadURL("", "draft.md", "")
	response, raw := uploadBytes(t, f.ti, upload, []byte("---\nkind: draft\n---\n[[Other]]\n"), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, response, raw, http.StatusCreated, "")
	first := decodeIsolation[drive.UploadResult](t, raw)
	initial, ok := s3.Object("ro-bucket", "ws/draft.md")
	if !ok || string(initial) != "---\nkind: draft\n---\n[[Other]]\n" || first.ETag == "" {
		t.Fatalf("initial Markdown bytes or ETag missing: %q, %+v", initial, first)
	}

	s3.BeforeWrite(http.MethodPut, "ws/draft.md", func() {
		s3.Put("ro-bucket", "ws/draft.md", []byte("external edit"), mod)
	})
	response, raw = uploadBytes(t, f.ti, upload, []byte("stale rewrite"), f.aliceCookie, map[string]string{"Origin": f.ti.URL, "If-Match": first.ETag})
	assertAccountStatus(t, response, raw, http.StatusPreconditionFailed, "version_conflict")
	conflict, ok := s3.Object("ro-bucket", "ws/draft.md")
	if !ok || string(conflict) != "external edit" {
		t.Fatalf("conditional commit overwrote the external edit: %q", conflict)
	}
	get, _ := doJSONReq(t, f.ti, http.MethodGet, driveItemsPath+"/"+first.ID+"/content", nil, f.aliceCookie, nil)
	etag := get.Header.Get("ETag")
	response, raw = uploadBytes(t, f.ti, upload, []byte("updated [[Renamed]]\n"), f.aliceCookie, map[string]string{"Origin": f.ti.URL, "If-Match": etag})
	assertAccountStatus(t, response, raw, http.StatusOK, "")
	result := decodeIsolation[drive.UploadResult](t, raw)
	if result.ID != first.ID {
		t.Fatalf("conditional save changed the item ID: %q != %q", result.ID, first.ID)
	}
	if data, _ := s3.Object("ro-bucket", "ws/draft.md"); string(data) != "updated [[Renamed]]\n" {
		t.Fatalf("rewritten Markdown = %q", data)
	}

	// Rebind Alice to a different S3 bucket -> old ID invalidates, new file appears.
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, "ro-bucket-2", "other")
	driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "next.txt")
	res, raw = doJSONReq(t, f.ti, http.MethodGet, driveItemsPath+"/"+doc.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	if hits := searchDrive(t, f.ti, f.aliceCookie, nil, docSearch).Items; len(hits) != 0 {
		t.Fatalf("S3 search retained a hit from the previous binding: %+v", hits)
	}

	// Detach Alice back to local Instance default -> write capabilities restored!
	res, raw = putWorkspaceStorageBody(t, f.ti, f.adminCookie, adminUserPath+"/"+f.alice.ID+"/storage", map[string]any{
		"backend": "default", "local_root": "",
	})
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/capabilities", nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	aliceCap = decodeIsolation[capResp](t, raw)
	if aliceCap.Drive.Backend != "local" || aliceCap.Drive.ReadOnly || !aliceCap.Features.DriveWrite || !aliceCap.Features.Uploads {
		t.Fatalf("expected local writable capabilities after detach: %+v", aliceCap)
	}
}

func TestDriveS3FolderMoveRecoversAfterRestart(t *testing.T) {
	t.Parallel()
	const bucket = "jobs-bucket"
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	s3.Put(bucket, "ws/Project/Markdown.md", []byte("# Heading\n[[Asset]]\n"), time.Time{})
	s3.Put(bucket, "ws/Project/Empty/", nil, time.Time{})
	s3.Put(bucket, "ws/Archive/", nil, time.Time{})

	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithJobBaseBackoff(time.Minute))
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, bucket, "ws")
	root := listDrive(t, f.ti, f.aliceCookie, "")
	project := driveItemNamed(t, root.Items, "Project")
	archive := driveItemNamed(t, root.Items, "Archive")
	note := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+project.ID).Items, "Markdown.md")

	s3.FailWrite(http.MethodDelete, "ws/Project/Markdown.md", http.StatusServiceUnavailable)
	response, raw := doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"operation": "move", "item_ids": []string{project.ID}, "destination_id": archive.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, response, raw, http.StatusAccepted, "")
	loc := response.Header.Get("Location")
	if !strings.HasPrefix(loc, "/api/v1/jobs/job_") {
		t.Fatalf("job Location = %q", loc)
	}
	job := func(ti *testutil.TestInstance, cookie *http.Cookie, status int) httpapi.JobResponseBody {
		res, body := doJSONReq(t, ti, http.MethodGet, loc, nil, cookie, nil)
		assertAccountStatus(t, res, body, status, "")
		if status != http.StatusOK {
			return httpapi.JobResponseBody{}
		}
		return decodeIsolation[httpapi.JobResponseBody](t, body)
	}
	driveUploadEventually(t, "folder move is queued again after interrupted deletion", func() bool {
		current := job(f.ti, f.aliceCookie, http.StatusOK)
		return current.Status == "queued" && current.Attempts == 1
	})
	job(f.ti, f.bobCookie, http.StatusNotFound)
	if data, ok := s3.Object(bucket, "ws/Archive/Project/Markdown.md"); !ok || string(data) != "# Heading\n[[Asset]]\n" {
		t.Fatalf("copied Markdown missing from S3: %q", data)
	}
	if _, ok := s3.Object(bucket, "ws/Project/Markdown.md"); !ok {
		t.Fatal("failed deletion removed source bytes")
	}

	dataDir := f.ti.DataDir
	now := f.ti.Clock.Now()
	f.ti.Server.Close()
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	s3.FailWrite(http.MethodDelete, "ws/Project/Markdown.md", 0)
	f.ti = testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithStartTime(now.Add(2*time.Minute)), testutil.WithS3HTTPClient(s3.Client()))
	f.aliceCookie = loginAccount(t, f.ti, "alice", isolationPassword)
	driveUploadEventually(t, "folder move finishes after restart", func() bool {
		current := job(f.ti, f.aliceCookie, http.StatusOK)
		return current.Status == "succeeded" && current.Attempts == 2
	})
	moved := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+archive.ID).Items, "Project")
	if moved.ID != project.ID || driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+moved.ID).Items, "Markdown.md").ID != note.ID {
		t.Fatal("remote move changed item identities")
	}
	if _, ok := s3.Object(bucket, "ws/Archive/Project/Empty/"); !ok {
		t.Fatal("move lost the empty folder placeholder")
	}
	if _, ok := s3.Object(bucket, "ws/Project/Markdown.md"); ok {
		t.Fatal("move left original Markdown bytes after recovery")
	}
}

func TestDriveS3TUSAndNoteBytes(t *testing.T) {
	t.Parallel()
	const bucket = "notes-bucket"
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	s3.Put(bucket, "ws/Notes/", nil, time.Time{})
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	createNoteHTTP(t, f, map[string]any{"name": "Old storage.md", "content": "---\nOldStorage: local\n---\n"}, nil)
	if names := notePropertySuggestionsHTTP(t, f, f.aliceCookie, "old"); !slices.Equal(names, []string{"OldStorage"}) {
		t.Fatalf("local storage suggestions = %v", names)
	}
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, bucket, "ws")
	vault := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Notes")

	if names := notePropertySuggestionsHTTP(t, f, f.aliceCookie, "old"); len(names) != 0 {
		t.Fatalf("storage reassignment left stale suggestions: %v", names)
	}

	markdown := "---\r\nstatus: draft\r\n---\r\n![[Attachment.bin]]\r\n[[Previous title]]\r\n\r\nparchmentrose\r\n"
	note := createNoteHTTP(t, f, map[string]any{"parent_id": vault.ID, "name": "Links.md", "content": markdown}, nil)
	if data, _ := s3.Object(bucket, "ws/Notes/Links.md"); string(data) != markdown {
		t.Fatalf("created Markdown = %q", data)
	}
	if got := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"parchmentrose"}}); got.TotalCount != 1 || got.Items[0].ID != note.ID {
		t.Fatalf("S3 creation was not immediately searchable: %+v", got)
	}
	if got := getNoteHTTP(t, f.ti, f.aliceCookie, note.ID); got.Content != markdown || got.ETag != note.ETag {
		t.Fatalf("Note read disagrees with committed version: %+v", got)
	}
	rewritten := strings.NewReplacer("[[Previous title]]", "[[New title]]", "parchmentrose", "paperbloom", "status: draft", "status: published").Replace(markdown)
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = note.ETag
	res, body := doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+note.ID, map[string]string{"content": rewritten}, f.aliceCookie, headers)
	assertAccountStatus(t, res, body, http.StatusOK, "")
	if data, _ := s3.Object(bucket, "ws/Notes/Links.md"); string(data) != rewritten {
		t.Fatalf("link rewrite changed unrelated Markdown bytes: %q", data)
	}
	if got := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"paperbloom"}}); got.TotalCount != 1 || got.Items[0].ID != note.ID {
		t.Fatalf("S3 autosave was not immediately searchable: %+v", got)
	}
	if got := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"parchmentrose"}}); got.TotalCount != 0 {
		t.Fatalf("S3 autosave left stale search results: %+v", got)
	}
	if got := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"status = published"}}); got.TotalCount != 1 || got.Items[0].ID != note.ID {
		t.Fatalf("S3 autosave did not update the property: %+v", got)
	}
	if got := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"status = draft"}}); got.TotalCount != 0 {
		t.Fatalf("S3 autosave left a stale property: %+v", got)
	}
	saved := decodeIsolation[drive.NoteSaveResult](t, body)
	s3.Rename(bucket, "ws/Notes/Links.md", "ws/Notes/links.md")
	headers["If-Match"] = saved.ETag
	res, body = doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+note.ID, map[string]string{"content": "unsaved"}, f.aliceCookie, headers)
	assertAccountStatus(t, res, body, http.StatusNotFound, "not_found")
	if data, _ := s3.Object(bucket, "ws/Notes/links.md"); string(data) != rewritten {
		t.Fatalf("saving a missing Note ID changed a case-equivalent S3 key: %q", data)
	}
	recovered := createNoteHTTP(t, f, map[string]any{
		"name": "Recovered.md", "content": rewritten, "drive_destination": true, "auto_number": true,
	}, nil)
	if recovered.InNoteFolder || recovered.ParentID != "" || recovered.Path != "Recovered.md" {
		t.Fatalf("recovery did not use the S3 Workspace root: %+v", recovered)
	}
	if data, _ := s3.Object(bucket, "ws/Recovered.md"); string(data) != rewritten {
		t.Fatalf("recovery changed Markdown bytes: %q", data)
	}

	s3.Put(bucket, "ws/Notes/External.md", []byte("---\nRemoteStatus: Remotewillow\n---\n"), time.Time{})
	res, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/rescan", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, body, http.StatusAccepted, "")
	eventuallyDrive(t, "S3 external Note search", func() bool {
		return searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"remotestatus = remotewillow"}}).TotalCount == 1
	})

	attachment := []byte{0x00, 0xff, 0x01, 0x80, 0x09, 0x04}
	uploadID := createTUSUploadID(t, f, f.aliceCookie, vault.ID, "Attachment.bin", int64(len(attachment)), "", "")
	loc := tusUploadsPath + "/" + uploadID
	res, body = tusPatch(t, f.ti, loc, 0, attachment[:3], f.aliceCookie, nil)
	assertAccountStatus(t, res, body, http.StatusNoContent, "")
	if _, ok := s3.Object(bucket, "ws/Notes/Attachment.bin"); ok {
		t.Fatal("tus stage was visible before completion")
	}
	res, body = doJSONReq(t, f.ti, http.MethodHead, loc, nil, f.bobCookie, map[string]string{"Tus-Resumable": "1.0.0"})
	assertAccountStatus(t, res, body, http.StatusNotFound, "")
	res, body = doJSONReq(t, f.ti, http.MethodHead, loc, nil, f.aliceCookie, map[string]string{"Tus-Resumable": "1.0.0"})
	assertAccountStatus(t, res, body, http.StatusOK, "")
	if res.Header.Get("Upload-Offset") != "3" {
		t.Fatalf("resumable offset = %s", res.Header.Get("Upload-Offset"))
	}
	res, body = tusPatch(t, f.ti, loc, 3, attachment[3:], f.aliceCookie, nil)
	assertAccountStatus(t, res, body, http.StatusNoContent, "")
	if data, _ := s3.Object(bucket, "ws/Notes/Attachment.bin"); !bytes.Equal(data, attachment) {
		t.Fatalf("committed attachment = %x", data)
	}

	etag := res.Header.Get("ETag")
	replacement := createTUSUploadID(t, f, f.aliceCookie, vault.ID, "Attachment.bin", 4, "", etag)
	s3.BeforeWrite(http.MethodPut, "ws/Notes/Attachment.bin", func() {
		s3.Put(bucket, "ws/Notes/Attachment.bin", []byte("external"), time.Time{})
	})
	res, body = tusPatch(t, f.ti, tusUploadsPath+"/"+replacement, 0, []byte("ours"), f.aliceCookie, nil)
	assertAccountStatus(t, res, body, http.StatusPreconditionFailed, "version_conflict")
	if data, _ := s3.Object(bucket, "ws/Notes/Attachment.bin"); string(data) != "external" {
		t.Fatalf("stale resumable upload replaced %q", data)
	}
}

func TestDriveS3CopyTrashRestorePurgeAndRetention(t *testing.T) {
	t.Parallel()
	const bucket = "trash-bucket"
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	s3.Put(bucket, "ws/Project/Keep.md", []byte("[[Reference]]\n"), time.Time{})
	s3.Put(bucket, "ws/Project/.obsidian/config", []byte("vault settings"), time.Time{})
	s3.Put(bucket, "ws/Destination/", nil, time.Time{})
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, bucket, "ws")
	root := listDrive(t, f.ti, f.aliceCookie, "")
	project := driveItemNamed(t, root.Items, "Project")
	dest := driveItemNamed(t, root.Items, "Destination")
	run := func(method, route string, input any) {
		t.Helper()
		res, body := doJSONReq(t, f.ti, method, route, input, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, res, body, http.StatusAccepted, "")
		loc := res.Header.Get("Location")
		driveUploadEventually(t, "durable S3 mutation completes", func() bool {
			res, body := doJSONReq(t, f.ti, http.MethodGet, loc, nil, f.aliceCookie, nil)
			assertAccountStatus(t, res, body, http.StatusOK, "")
			job := decodeIsolation[httpapi.JobResponseBody](t, body)
			if job.LastError != nil {
				t.Fatalf("S3 job interrupted: %s", *job.LastError)
			}
			return job.Status == "succeeded"
		})
	}
	run(http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"operation": "copy", "item_ids": []string{project.ID}, "destination_id": dest.ID,
	})
	copy := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+dest.ID).Items, "Project")
	if project.ID == copy.ID {
		t.Fatal("copy reused the source identity")
	}
	if data, _ := s3.Object(bucket, "ws/Destination/Project/Keep.md"); string(data) != "[[Reference]]\n" {
		t.Fatalf("copied Markdown = %q", data)
	}
	if _, ok := s3.Object(bucket, "ws/Destination/Project/.obsidian/config"); ok {
		t.Fatal("copy included an ignored tool directory")
	}

	const trash = "/api/v1/drive/trash"
	run(http.MethodPost, trash, map[string]any{"item_ids": []string{project.ID}})
	stash := "ws/.trash/" + project.ID
	if data, _ := s3.Object(bucket, stash+"/.obsidian/config"); string(data) != "vault settings" {
		t.Fatalf("Trash lost tool data: %q", data)
	}
	if _, ok := s3.Object(bucket, "ws/Project/Keep.md"); ok {
		t.Fatal("trashed bytes remain at their original key")
	}
	s3.Put(bucket, "ws/Project/new.md", []byte("external"), time.Time{})
	run(http.MethodPost, trash+"/"+project.ID+"/restore", nil)
	restored := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Project (restored)")
	if restored.ID != project.ID {
		t.Fatalf("restore changed ID: %s != %s", restored.ID, project.ID)
	}
	if data, _ := s3.Object(bucket, "ws/Project (restored)/Keep.md"); string(data) != "[[Reference]]\n" {
		t.Fatalf("restored Markdown = %q", data)
	}
	if data, _ := s3.Object(bucket, "ws/Project/new.md"); string(data) != "external" {
		t.Fatalf("restore touched external bytes: %q", data)
	}
	run(http.MethodPost, trash, map[string]any{"item_ids": []string{copy.ID}})
	run(http.MethodDelete, trash+"/"+copy.ID, nil)
	if _, ok := s3.Object(bucket, "ws/.trash/"+copy.ID+"/Keep.md"); ok {
		t.Fatal("permanent deletion left copied bytes in Trash")
	}
	run(http.MethodPost, trash, map[string]any{"item_ids": []string{restored.ID}})
	f.ti.Clock.Advance(100 * 24 * time.Hour)
	f.aliceCookie = loginAccount(t, f.ti, "alice", isolationPassword)
	res, body := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/rescan", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, body, http.StatusAccepted, "")
	driveUploadEventually(t, "expired S3 Trash bytes are removed", func() bool {
		_, exists := s3.Object(bucket, stash+"/Keep.md")
		if exists {
			// A scan superseded by a Workspace change retries on the Instance clock.
			f.ti.Clock.Advance(100 * time.Millisecond)
		}
		return !exists
	})
}

// A provider that carries out a write whatever its condition says is not
// refused: Outpost compares the object itself before each write (#458).
func TestDriveS3IgnoredWriteConditionsUseTheLockedCompare(t *testing.T) {
	t.Parallel()
	const bucket = "ignore-conditions"
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	s3.Put(bucket, "ws/Existing.md", []byte("keep"), time.Time{})
	s3.IgnoreWriteConditions()
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, bucket, "ws", true)
	// A pre-permission assignment receives zero during the schema migration.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		"UPDATE workspace_s3_overrides SET permissions = 0 WHERE workspace_id = ?", f.alice.WorkspaceID); err != nil {
		t.Fatal(err)
	}
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.ti = testutil.NewTestInstance(t, testutil.WithDataDir(f.ti.DataDir), testutil.WithS3HTTPClient(s3.Client()))
	waitDriveWatch(t, f.ti, f.aliceCookie, "polling", "ready", time.Time{})

	driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Existing.md")

	res, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/capabilities", nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	var capabilities struct {
		Features struct {
			DriveWrite bool `json:"drive_write"`
			Uploads    bool `json:"uploads"`
		} `json:"features"`
		Drive struct {
			ReadOnly bool `json:"read_only"`
		} `json:"drive"`
	}
	if err := json.Unmarshal(raw, &capabilities); err != nil {
		t.Fatal(err)
	}
	if capabilities.Drive.ReadOnly || !capabilities.Features.DriveWrite || !capabilities.Features.Uploads {
		t.Fatalf("endpoint that ignores conditions was not made writable through the locked compare: %s", raw)
	}
	if logs := f.ti.Logs.String(); !strings.Contains(logs, "S3 provider gets conditional writes wrong") ||
		!strings.Contains(logs, `"condition_step":"refuse_create_over_existing"`) || !strings.Contains(logs, `"condition_problem":"ignored"`) ||
		!strings.Contains(logs, `"condition_status":200`) {
		t.Fatalf("server log does not record the step that put writes on the locked compare:\n%s", logs)
	}
	if data, _ := s3.Object(bucket, "ws/Existing.md"); string(data) != "keep" {
		t.Fatalf("probe touched original bytes: %q", data)
	}

	headers := sameOriginHeaders(f.ti)
	upload := uploadURL("", "draft.md", "")
	res, raw = uploadBytes(t, f.ti, upload, []byte("first"), f.aliceCookie, headers)
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	first := decodeIsolation[drive.UploadResult](t, raw)
	// The provider would carry these out. Outpost refuses them before sending.
	res, raw = uploadBytes(t, f.ti, upload, []byte("again"), f.aliceCookie, headers)
	assertAccountStatus(t, res, raw, http.StatusConflict, "")
	s3.Put(bucket, "ws/draft.md", []byte("external edit"), time.Time{})
	res, raw = uploadBytes(t, f.ti, upload, []byte("stale"), f.aliceCookie, map[string]string{"Origin": f.ti.URL, "If-Match": first.ETag})
	assertAccountStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")
	if data, _ := s3.Object(bucket, "ws/draft.md"); string(data) != "external edit" {
		t.Fatalf("a stale upload replaced the object: %q", data)
	}
}

func TestDriveS3JobManualRetrySignalsAcrossWorkspaceBoundary(t *testing.T) {
	t.Parallel()
	const bucket = "retry"
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	s3.Put(bucket, "ws/Project/A.md", []byte("copied first"), time.Time{})
	s3.Put(bucket, "ws/Project/Note.md", []byte("[[Page]]"), time.Time{})
	s3.Put(bucket, "ws/Destination/", nil, time.Time{})
	s3.FailWrite(http.MethodPut, "ws/Destination/Project/Note.md", http.StatusServiceUnavailable)
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithJobBaseBackoff(time.Second))
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, bucket, "ws")
	root := listDrive(t, f.ti, f.aliceCookie, "")
	project := driveItemNamed(t, root.Items, "Project")
	dest := driveItemNamed(t, root.Items, "Destination")
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"operation": "copy", "item_ids": []string{project.ID}, "destination_id": dest.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusAccepted, "")
	loc := res.Header.Get("Location")
	jobID := strings.TrimPrefix(loc, "/api/v1/jobs/")
	driveUploadEventually(t, "job exhausts automatic retries", func() bool {
		res, raw := doJSONReq(t, f.ti, http.MethodGet, loc, nil, f.aliceCookie, nil)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		job := decodeIsolation[httpapi.JobResponseBody](t, raw)
		if job.Status == "queued" && job.LastError != nil {
			f.ti.Clock.Advance(time.Minute)
		}
		return job.Status == "failed"
	})

	driveUploadEventually(t, "terminal failure removed the unpublished partial copy", func() bool {
		_, exists := s3.Object(bucket, "ws/Destination/Project/A.md")
		return !exists
	})

	const list = "/api/v1/drive/jobs"
	status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.bobCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("Bob OAuth exchange returned %d", status)
	}
	for _, v := range []struct {
		cookie *http.Cookie
		auth   map[string]string
	}{
		{cookie: f.bobCookie},
		{cookie: f.adminCookie},
		{auth: bearer(tokens.Access)},
	} {
		res, raw := doJSONReq(t, f.ti, http.MethodGet, list, nil, v.cookie, v.auth)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		if got := decodeIsolation[struct{ Jobs []drive.S3JobActivity }](t, raw); len(got.Jobs) != 0 {
			t.Fatalf("job list leaked another Workspace: %+v", got.Jobs)
		}
		res, raw = doJSONReq(t, f.ti, http.MethodGet, loc, nil, v.cookie, v.auth)
		assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	}

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	aliceEvents := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID))
	bobEvents := openWorkspaceStream(t, ctx, f.ti, nil, bearer(tokens.Access), latestWorkspaceChange(t, f.ti, f.bob.WorkspaceID))
	s3.FailWrite(http.MethodPut, "ws/Destination/Project/Note.md", 0)
	retryPath := list + "/" + jobID + "/retry"
	res, raw = doJSONReq(t, f.ti, http.MethodPost, retryPath, nil, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	res, raw = doJSONReq(t, f.ti, http.MethodPost, retryPath, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusAccepted, "")
	if res.Header.Get("Location") != loc {
		t.Fatal("manual retry changed the job identity")
	}
	if event := untilS3JobSignal(t, aliceEvents, jobID, ""); event.Status != "succeeded" {
		t.Fatalf("owner did not receive job completion: %+v", event)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]string{"mode": "dark"}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	untilS3JobSignal(t, bobEvents, jobID, f.bob.ID)
	if data, _ := s3.Object(bucket, "ws/Destination/Project/Note.md"); string(data) != "[[Page]]" {
		t.Fatalf("manual retry copied %q", data)
	}
}

func untilS3JobSignal(t *testing.T, stream *bufio.Scanner, jobID, sentinel string) sse.JobUpdatedEvent {
	t.Helper()
	var event string
	for stream.Scan() {
		if name, ok := strings.CutPrefix(stream.Text(), "event: "); ok {
			event = name
			continue
		}
		data, ok := strings.CutPrefix(stream.Text(), "data: ")
		if !ok {
			continue
		}
		switch event {
		case "job.updated":
			update := decodeIsolation[sse.JobUpdatedEvent](t, []byte(data))
			if update.JobID == jobID {
				if sentinel != "" {
					t.Fatal("job event leaked to another Workspace")
				}
				if update.Status == "succeeded" {
					return update
				}
			}
		case "item.changed":
			change := decodeIsolation[httpapi.SyncChangeItem](t, []byte(data))
			if sentinel != "" && change.ResourceID == sentinel {
				return sse.JobUpdatedEvent{}
			}
		}
	}
	t.Fatalf("expected Workspace event: %v", stream.Err())
	return sse.JobUpdatedEvent{}
}

func TestDriveS3FailedTrashKeepsDeletedBytesRecoverable(t *testing.T) {
	t.Parallel()
	const bucket = "recover-trash"
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	s3.Put(bucket, "ws/Project/A.md", []byte("delete first"), time.Time{})
	s3.Put(bucket, "ws/Project/Z.md", []byte("snapshot"), time.Time{})
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, bucket, "ws")
	project := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Project")
	s3.BeforeWrite(http.MethodDelete, "ws/Project/Z.md", func() {
		s3.Put(bucket, "ws/Project/Z.md", []byte("external edit"), time.Time{})
	})
	const trash = "/api/v1/drive/trash"
	res, raw := doJSONReq(t, f.ti, http.MethodPost, trash, map[string]any{"item_ids": []string{project.ID}}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusAccepted, "")
	failed := awaitS3Job(t, f, res.Header.Get("Location"), "failed")
	if failed.Attempts != 1 {
		t.Fatalf("permanent source conflict was automatically retried: %+v", failed)
	}
	if _, exists := s3.Object(bucket, "ws/Project/A.md"); exists {
		t.Fatal("fixture did not interrupt Trash after the first deletion")
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, trash, nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if entries := decodeIsolation[drive.TrashListing](t, raw).Items; len(entries) != 1 || entries[0].ID != project.ID {
		t.Fatalf("Trash cannot recover the deleted bytes: %+v", entries)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodPost, trash+"/"+project.ID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusAccepted, "")
	awaitS3Job(t, f, res.Header.Get("Location"), "succeeded")
	restored := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Project (restored)")
	if restored.ID != project.ID {
		t.Fatalf("restore lost identity: %s != %s", restored.ID, project.ID)
	}
	for key, want := range map[string]string{
		"ws/Project (restored)/A.md": "delete first",
		"ws/Project (restored)/Z.md": "snapshot",
		"ws/Project/Z.md":            "external edit",
	} {
		if data, _ := s3.Object(bucket, key); string(data) != want {
			t.Errorf("%s = %q, want %q", key, data, want)
		}
	}
}

func TestDriveS3FailedRetentionDoesNotBlockOtherWrites(t *testing.T) {
	t.Parallel()
	const bucket = "failed-retention"
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	s3.Put(bucket, "ws/Original.txt", []byte("before trash"), time.Time{})
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, bucket, "ws")
	doc := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Original.txt")
	res, raw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/trash", map[string]any{"item_ids": []string{doc.ID}}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusAccepted, "")
	awaitS3Job(t, f, res.Header.Get("Location"), "succeeded")
	key := "ws/.trash/" + doc.ID
	s3.Put(bucket, key, []byte("external replacement"), time.Time{})
	f.ti.Clock.Advance(100 * 24 * time.Hour)
	f.aliceCookie = loginAccount(t, f.ti, "alice", isolationPassword)
	res, raw = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/rescan", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusAccepted, "")
	list := func() []drive.S3JobActivity {
		res, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/drive/jobs", nil, f.aliceCookie, nil)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		return decodeIsolation[struct{ Jobs []drive.S3JobActivity }](t, raw).Jobs
	}
	driveUploadEventually(t, "retention records a terminal conflict", func() bool {
		for _, job := range list() {
			if job.Operation == drive.S3Purge && job.Status == "failed" && job.Attempts == 1 {
				return true
			}
		}
		// A scan superseded by a Workspace change retries on the Instance clock.
		f.ti.Clock.Advance(100 * time.Millisecond)
		return false
	})
	res, raw = uploadBytes(t, f.ti, uploadURL("", "Unrelated.txt", ""), []byte("new file"), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	if data, _ := s3.Object(bucket, key); string(data) != "external replacement" {
		t.Fatalf("retention removed the outside replacement: %q", data)
	}
	jobs := list()
	if len(jobs) != 2 {
		t.Fatalf("retention requeued the same failed cleanup: %+v", jobs)
	}
}

func awaitS3Job(t *testing.T, f isolationFixture, location, status string) httpapi.JobResponseBody {
	t.Helper()
	var job httpapi.JobResponseBody
	driveUploadEventually(t, "S3 job reaches "+status, func() bool {
		res, raw := doJSONReq(t, f.ti, http.MethodGet, location, nil, f.aliceCookie, nil)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		job = decodeIsolation[httpapi.JobResponseBody](t, raw)
		if job.Status == "failed" && status != "failed" {
			t.Fatalf("S3 job failed: %+v", string(raw))
		}
		return job.Status == status
	})
	return job
}

func TestDriveS3ManualMoveRetryKeepsPublishedIdentity(t *testing.T) {
	t.Parallel()
	const bucket = "retry-move"
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	s3.Put(bucket, "ws/Project/A.md", []byte("first"), time.Time{})
	s3.Put(bucket, "ws/Project/Z.md", []byte("second"), time.Time{})
	s3.Put(bucket, "ws/Archive/", nil, time.Time{})
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithJobBaseBackoff(time.Second))
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, bucket, "ws")
	root := listDrive(t, f.ti, f.aliceCookie, "")
	project := driveItemNamed(t, root.Items, "Project")
	archive := driveItemNamed(t, root.Items, "Archive")
	note := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+project.ID).Items, "A.md")
	s3.FailWrite(http.MethodDelete, "ws/Project/Z.md", http.StatusServiceUnavailable)
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"operation": "move", "item_ids": []string{project.ID}, "destination_id": archive.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusAccepted, "")
	location := res.Header.Get("Location")
	driveUploadEventually(t, "move is terminally interrupted after publishing", func() bool {
		res, raw := doJSONReq(t, f.ti, http.MethodGet, location, nil, f.aliceCookie, nil)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		job := decodeIsolation[httpapi.JobResponseBody](t, raw)
		if job.Status == "queued" && job.LastError != nil {
			f.ti.Clock.Advance(time.Minute)
		}
		return job.Status == "failed"
	})
	if _, exists := s3.Object(bucket, "ws/Project/A.md"); exists {
		t.Fatal("fixture did not interrupt the move after a deletion")
	}
	moved := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+archive.ID).Items, "Project")
	if moved.ID != project.ID || driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+moved.ID).Items, "A.md").ID != note.ID {
		t.Fatal("terminal failure changed the published folder or file identity")
	}
	s3.FailWrite(http.MethodDelete, "ws/Project/Z.md", 0)
	jobID := strings.TrimPrefix(location, "/api/v1/jobs/")
	res, raw = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/jobs/"+jobID+"/retry", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusAccepted, "")
	awaitS3Job(t, f, location, "succeeded")
	if _, exists := s3.Object(bucket, "ws/Project/Z.md"); exists {
		t.Fatal("manual retry left the original object")
	}
}

func TestDriveS3ProvisioningFailureLeavesAccountUsable(t *testing.T) {
	t.Parallel()
	const bucket = "seed-failure"
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	s3.FailWrite(http.MethodPut, "users/alice/Notes/", http.StatusServiceUnavailable)
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithEnv(map[string]string{
		"OUTPOST_STORAGE_BACKEND":              "s3",
		"OUTPOST_STORAGE_S3_ENDPOINT":          s3.URL(),
		"OUTPOST_STORAGE_S3_BUCKET":            bucket,
		"OUTPOST_STORAGE_S3_ACCESS_KEY_ID":     s3TestAccessKey,
		"OUTPOST_STORAGE_S3_SECRET_ACCESS_KEY": s3TestSecretKey,
	}))
	res, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if _, exists := s3.Object(bucket, "users/alice/Notes/"); exists {
		t.Fatal("fixture did not fail the starter-folder PUT")
	}
}

func TestDriveS3AssignmentPermissions(t *testing.T) {
	t.Parallel()
	const bucket = "workspace-permissions"
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	s3.FailWrite(http.MethodDelete, "*", http.StatusForbidden)
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	storagePath := adminUserPath + "/" + f.alice.ID + "/storage"
	settings := map[string]any{
		"endpoint": s3.URL(), "region": s3TestRegion, "bucket": bucket,
		"prefix": "", "access_key_id": s3TestAccessKey, "secret_access_key": s3TestSecretKey,
		"write": false, "delete": true,
	}
	save := func() (*http.Response, []byte) {
		return putWorkspaceStorageBody(t, f.ti, f.adminCookie, storagePath, map[string]any{"backend": "s3", "s3": settings})
	}
	res, raw := save()
	assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "validation_failed")
	settings["delete"] = false
	res, raw = save()
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	root := decodeIsolation[drive.WorkspaceStorage](t, raw)
	if root.S3.Prefix != "" || root.S3.Write || root.S3.Delete {
		t.Fatalf("unexpected Read assignment: %+v", root.S3)
	}
	headers := sameOriginHeaders(f.ti)
	upload := uploadURL("", "Permissions.txt", "")
	listDrive(t, f.ti, f.aliceCookie, "")
	res, raw = uploadBytes(t, f.ti, upload, []byte("one"), f.aliceCookie, headers)
	assertAccountStatus(t, res, raw, http.StatusForbidden, "storage_read_only")

	settings["write"] = true
	res, raw = save()
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	listDrive(t, f.ti, f.aliceCookie, "")
	res, raw = uploadBytes(t, f.ti, upload, []byte("one"), f.aliceCookie, headers)
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	item := decodeIsolation[drive.UploadResult](t, raw)
	if stored, _ := s3.Object(bucket, "Permissions.txt"); string(stored) != "one" {
		t.Fatalf("upload did not reach bucket root: %q", stored)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/trash", map[string]any{
		"item_ids": []string{item.ID},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, res, raw, http.StatusForbidden, "storage_read_only")

	res, raw = doJSONReq(t, f.ti, http.MethodPatch, driveItemsPath+"/"+item.ID,
		map[string]any{"name": "Renamed.txt"}, f.aliceCookie, headers)
	assertAccountStatus(t, res, raw, http.StatusForbidden, "storage_read_only")

	s3.SetListFail(http.StatusForbidden)
	res, raw = save()
	assertAccountStatus(t, res, raw, http.StatusBadGateway, "storage_connection_failed")
	if !bytes.Contains(raw, []byte("Read check failed")) || bytes.Contains(raw, []byte(s3TestSecretKey)) {
		t.Fatalf("unexpected Read diagnostic: %s", raw)
	}
	s3.SetListFail(0)

	s3.Put(bucket, "External.txt", []byte("external"), time.Now().UTC())
	if err := f.ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "External.txt")

	settings["delete"] = true
	res, raw = save()
	assertAccountStatus(t, res, raw, http.StatusBadGateway, "storage_connection_failed")
	if !bytes.Contains(raw, []byte("Delete check failed")) || bytes.Contains(raw, []byte(s3TestSecretKey)) ||
		bytes.Contains(raw, []byte(s3TestAccessKey)) || bytes.Contains(raw, []byte("Permissions.txt")) {
		t.Fatalf("unexpected capability diagnostic: %s", raw)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, storagePath, nil, f.adminCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	active := decodeIsolation[drive.WorkspaceStorage](t, raw)
	if !active.S3.Write || active.S3.Delete || active.S3.Prefix != "" {
		t.Fatalf("failed validation changed the assignment: %+v", active.S3)
	}
}
