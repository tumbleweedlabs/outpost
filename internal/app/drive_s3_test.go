package app_test

import (
	"archive/zip"
	"bytes"
	"context"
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

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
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
	local := t.TempDir()
	res, raw := putWorkspaceStorageBody(t, f.ti, f.adminCookie, adminUserPath+"/"+f.alice.ID+"/storage", map[string]any{
		"backend": "local", "local_root": local,
	})
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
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
	driveItemNamed(t, listDrive(t, ti, f.aliceCookie, "").Items, "Files")
}

func putWorkspaceStorageBody(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, path string, body any) (*http.Response, []byte) {
	t.Helper()
	return doJSONReq(t, ti, http.MethodPut, path, body, cookie, sameOriginHeaders(ti))
}

func attachWorkspaceS3(t *testing.T, ti *testutil.TestInstance, adminCookie *http.Cookie, userID string, s3 *fakeS3Server, bucket, prefix string) drive.WorkspaceStorage {
	t.Helper()
	res, raw := putWorkspaceStorageBody(t, ti, adminCookie, adminUserPath+"/"+userID+"/storage", map[string]any{
		"backend": "s3",
		"s3": map[string]any{
			"endpoint":          s3.URL(),
			"region":            s3TestRegion,
			"bucket":            bucket,
			"prefix":            prefix,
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
	view := decodeIsolation[auth.StorageSettingsView](t, raw)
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
	view = decodeIsolation[auth.StorageSettingsView](t, raw)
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

			// Folder ZIP and Selection ZIP downloads through Outpost.
			res, raw = doJSONReq(t, f.ti, http.MethodGet, itemDownloadPath(reports.ID), nil, f.aliceCookie, nil)
			assertAccountStatus(t, res, raw, http.StatusOK, "")
			zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
			if err != nil {
				t.Fatalf("folder zip invalid: %v", err)
			}
			var zipNames []string
			for _, zf := range zr.File {
				zipNames = append(zipNames, zf.Name)
			}
			if !slices.Contains(zipNames, "Reports/"+fileName) || !slices.Contains(zipNames, "Reports/Summary.txt") {
				t.Fatalf("folder zip missing files: %v", zipNames)
			}

			res, raw = doJSONReq(t, f.ti, http.MethodGet, selectionDownloadPath(item.ID, summary.ID), nil, f.aliceCookie, nil)
			assertAccountStatus(t, res, raw, http.StatusOK, "")
			zr, err = zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
			if err != nil || len(zr.File) != 2 {
				t.Fatalf("selection zip invalid: len=%d err=%v", len(zr.File), err)
			}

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
	const bucket, key = "notes-bucket", "ws/Notebook/Entry.md"
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	now := time.Date(2026, 4, 5, 9, 0, 0, 0, time.UTC)
	s3.Put(bucket, key, []byte("# Old version\n\n#old-tag\n"), now)
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithStartTime(now))
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, bucket, "ws")
	waitDriveWatch(t, f.ti, f.aliceCookie, "polling", "ready", time.Time{})
	folder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Notebook")
	note := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+folder.ID).Items, "Entry.md")

	// The current API restricts registration on read-only S3. Seed an
	// existing registration to exercise the remote metadata backfill.
	if err := f.ti.DB.WriteQueries().AppendNoteFolderRegistration(t.Context(), sqlcgen.AppendNoteFolderRegistrationParams{
		WorkspaceID: f.alice.WorkspaceID, ItemID: folder.ID,
	}); err != nil {
		t.Fatal(err)
	}
	started, release := s3.HoldNextObjectGet()
	defer release()
	scanned := make(chan error, 1)
	go func() { scanned <- f.ti.Instance.Drive().ScanExisting(t.Context()) }()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("metadata refresh did not request the remote Note bytes")
	}

	updated := []byte("# New version\n\n#new-tag\n")
	s3.Put(bucket, key, updated, now.Add(time.Second))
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
	eventuallyDrive(t, 5*time.Second, "rescan to observe external moves", func() bool {
		items := listDrive(t, f.ti, f.aliceCookie, "").Items
		return slices.ContainsFunc(items, func(i drive.Item) bool { return i.Name == "Archive" }) &&
			slices.ContainsFunc(items, func(i drive.Item) bool { return i.Name == "RenamedProject" })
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
	streamCtx, cancelStream := context.WithTimeout(t.Context(), 10*time.Second)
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
	eventuallyDrive(t, 5*time.Second, "SSE disconnect", func() bool {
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
	eventuallyDrive(t, 5*time.Second, "idle poll to pick up IdlePoll.txt", func() bool {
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
	case <-time.After(5 * time.Second):
		t.Fatal("S3 listing did not start")
	}
	s3.Put("poll-bucket", "ws/Recovered/alpha-back.txt", []byte("newer than the listing"), baseTime.Add(16*time.Minute))
	readCtx, cancelRead := context.WithTimeout(t.Context(), 3*time.Second)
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

func TestDriveS3CapabilitiesAndReadOnlyWriteRejection(t *testing.T) {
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

	// Alice (S3) sees read-only capabilities; Bob (local) sees writable capabilities.
	res, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/capabilities", nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if res.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("capabilities Cache-Control = %q, want private, no-store", res.Header.Get("Cache-Control"))
	}
	aliceCap := decodeIsolation[capResp](t, raw)
	if aliceCap.Drive.Backend != "s3" || !aliceCap.Drive.ReadOnly || aliceCap.Features.DriveWrite || aliceCap.Features.Uploads || !aliceCap.Features.Drive {
		t.Fatalf("unexpected S3 capabilities: %+v", aliceCap)
	}

	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/capabilities", nil, f.bobCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	bobCap := decodeIsolation[capResp](t, raw)
	if bobCap.Drive.Backend != "local" || bobCap.Drive.ReadOnly || !bobCap.Features.DriveWrite || !bobCap.Features.Uploads {
		t.Fatalf("unexpected local capabilities: %+v", bobCap)
	}

	doc := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "ledger.txt")
	docSearch := url.Values{"q": {"ledger"}}
	if hits := searchDrive(t, f.ti, f.aliceCookie, nil, docSearch).Items; len(hits) != 1 || hits[0].ID != doc.ID {
		t.Fatalf("S3 file missing from Workspace search: %+v", hits)
	}
	if hits := searchDrive(t, f.ti, f.bobCookie, nil, docSearch).Items; len(hits) != 0 {
		t.Fatalf("S3 search hit leaked to another Workspace: %+v", hits)
	}
	assertReadOnly := func(name string, res *http.Response, raw []byte) {
		t.Helper()
		assertAccountStatus(t, res, raw, http.StatusForbidden, "storage_read_only")
		if res.Header.Get("Content-Type") != httpapi.ProblemContentType {
			t.Fatalf("%s: content-type = %q, want %q", name, res.Header.Get("Content-Type"), httpapi.ProblemContentType)
		}
		var prob httpapi.Problem
		if err := json.Unmarshal(raw, &prob); err != nil || prob.RequestID == "" {
			t.Fatalf("%s: invalid problem response %s", name, raw)
		}
	}

	// Reject every Storage Backend write route with RFC 9457 403 storage_read_only.
	res, raw = doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/folders", map[string]string{"name": "New"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertReadOnly("create folder", res, raw)

	res, raw = doJSONReq(t, f.ti, http.MethodPatch, driveItemsPath+"/"+doc.ID, map[string]string{"name": "renamed.txt"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertReadOnly("rename", res, raw)

	res, raw = doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"operation": "move", "item_ids": []string{doc.ID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertReadOnly("transfer move", res, raw)

	res, raw = doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"operation": "copy", "item_ids": []string{doc.ID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertReadOnly("transfer copy", res, raw)

	uploadReq, err := http.NewRequestWithContext(t.Context(), http.MethodPost, f.ti.URL+driveItemsPath+"/upload?name=blocked.txt", strings.NewReader("payload"))
	if err != nil {
		t.Fatal(err)
	}
	uploadReq.Header.Set("Content-Type", "application/octet-stream")
	uploadReq.Header.Set("Origin", f.ti.URL)
	uploadReq.AddCookie(f.aliceCookie)
	uploadRes, err := f.ti.Client.Do(uploadReq)
	if err != nil {
		t.Fatal(err)
	}
	uploadRaw, _ := io.ReadAll(uploadRes.Body)
	_ = uploadRes.Body.Close()
	assertReadOnly("upload", uploadRes, uploadRaw)

	tusReq, err := http.NewRequestWithContext(t.Context(), http.MethodPost, f.ti.URL+"/api/v1/uploads", nil)
	if err != nil {
		t.Fatal(err)
	}
	tusReq.Header.Set("Tus-Resumable", "1.0.0")
	tusReq.Header.Set("Upload-Length", "10")
	tusReq.Header.Set("Upload-Metadata", "filename YmxvY2tlZC50eHQ=")
	tusReq.Header.Set("Origin", f.ti.URL)
	tusReq.AddCookie(f.aliceCookie)
	tusRes, err := f.ti.Client.Do(tusReq)
	if err != nil {
		t.Fatal(err)
	}
	tusRaw, _ := io.ReadAll(tusRes.Body)
	_ = tusRes.Body.Close()
	assertReadOnly("tus create", tusRes, tusRaw)

	res, raw = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/trash", map[string]any{
		"item_ids": []string{doc.ID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertReadOnly("move to trash", res, raw)

	res, raw = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/trash/"+doc.ID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertReadOnly("restore trash", res, raw)

	res, raw = doJSONReq(t, f.ti, http.MethodDelete, "/api/v1/drive/trash/"+doc.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertReadOnly("purge trash item", res, raw)

	res, raw = doJSONReq(t, f.ti, http.MethodDelete, "/api/v1/drive/trash", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertReadOnly("empty trash", res, raw)

	res, raw = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/notes", map[string]string{"name": "Blocked.md"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertReadOnly("create note", res, raw)
	noteHeaders := sameOriginHeaders(f.ti)
	noteHeaders["If-Match"] = `"previous"`
	res, raw = doJSONReq(t, f.ti, http.MethodPut, "/api/v1/notes/"+doc.ID, map[string]string{"content": "blocked"}, f.aliceCookie, noteHeaders)
	assertReadOnly("save note", res, raw)
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/notes/"+doc.ID, map[string]string{"name": "Blocked.md"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertReadOnly("rename note", res, raw)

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
