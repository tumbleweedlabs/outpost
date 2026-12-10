package app_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

func storageBoolPtr(v bool) *bool       { return &v }
func storageStringPtr(v string) *string { return &v }

func waitS3SeedJobSucceeded(t *testing.T, ti *testutil.TestInstance, workspaceID string) {
	t.Helper()
	eventuallyDrive(t, "S3 seed job did not succeed", func() bool {
		var status string
		var lastError sql.NullString
		err := ti.DB.Reader().QueryRowContext(t.Context(), `
			SELECT status, last_error FROM jobs
			WHERE workspace_id = ? AND kind = 'drive.s3_seed'
			ORDER BY created_at DESC, id DESC LIMIT 1
		`, workspaceID).Scan(&status, &lastError)
		if errors.Is(err, sql.ErrNoRows) {
			return false
		}
		if err != nil {
			t.Fatalf("query drive.s3_seed job: %v", err)
		}
		switch status {
		case "succeeded":
			return true
		case "failed", "cancelled":
			t.Fatalf("drive.s3_seed job %s: %s", status, lastError.String)
		}
		return false
	})
}

func waitDriveContainsNames(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, names ...string) drive.Listing {
	t.Helper()
	var listing drive.Listing
	eventuallyDrive(t, fmt.Sprintf("Drive listing contains %v", names), func() bool {
		res, raw := doJSONReq(t, ti, http.MethodGet, driveItemsPath, nil, cookie, nil)
		if res.StatusCode != http.StatusOK {
			return false
		}
		listing = decodeIsolation[drive.Listing](t, raw)
		present := make(map[string]bool, len(listing.Items))
		for _, item := range listing.Items {
			present[item.Name] = true
		}
		for _, want := range names {
			if !present[want] {
				return false
			}
		}
		return true
	})
	return listing
}

func TestDirectUserStorageLocalOverride(t *testing.T) {
	t.Parallel()

	managedRoot := t.TempDir()
	ti := testutil.NewTestInstance(t, testutil.WithTOMLBytes(
		fmt.Appendf(nil, "[storage.workspace_local_roots]\nmanaged = %q\n", managedRoot),
	))
	admin, adminCookie := apiclient.SetupAdmin(t, ti, "admin@example.test", "admin", isolationPassword)

	// Prepare external directories for local override creation tests.
	base := t.TempDir()
	aliceDir := filepath.Join(base, "alice-ext")
	aliceNested := filepath.Join(aliceDir, "Sub")
	aliceAlias := filepath.Join(base, "alice-alias")
	apiclient.WriteFixtureFile(t, filepath.Join(aliceDir, "preexisting.txt"), []byte("hello existing"))
	apiclient.WriteFixtureFile(t, filepath.Join(aliceNested, "nested.txt"), []byte("nested bytes"))
	if err := os.Symlink(aliceDir, aliceAlias); err != nil {
		t.Fatal(err)
	}
	aliceCanonical, err := filepath.EvalSymlinks(aliceDir)
	if err != nil {
		t.Fatal(err)
	}

	notesExistingDir := filepath.Join(base, "notes-existing")
	apiclient.WriteFixtureFile(t, filepath.Join(notesExistingDir, "Notes", "existing-note.md"), []byte("# Keep me\n"))

	notesFileDir := filepath.Join(base, "notes-file")
	apiclient.WriteFixtureFile(t, filepath.Join(notesFileDir, "Notes"), []byte("regular file named Notes"))

	regularFile := filepath.Join(base, "not-a-dir.txt")
	apiclient.WriteFixtureFile(t, regularFile, []byte("file"))

	// Invalid local storage specs are rejected with 422 and create no User.
	for _, tc := range []struct {
		name    string
		storage map[string]any
	}{
		{"relative path", map[string]any{"backend": "local", "local_root": "relative/path"}},
		{"missing dir", map[string]any{"backend": "local", "local_root": filepath.Join(base, "does-not-exist")}},
		{"regular file", map[string]any{"backend": "local", "local_root": regularFile}},
		{"local without path", map[string]any{"backend": "local"}},
		{"default with path", map[string]any{"backend": "default", "local_root": aliceDir}},
		{"unknown backend", map[string]any{"backend": "ftp", "local_root": aliceDir}},
	} {
		res, raw := doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
			"email":    "bad-" + strings.ReplaceAll(tc.name, " ", "-") + "@example.test",
			"username": "badlocal",
			"password": isolationPassword,
			"storage":  tc.storage,
		}, adminCookie, sameOriginHeaders(ti))
		assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "validation_failed")
	}

	// Overlapping local paths are rejected with 409 workspace_storage_overlap.
	adminDefaultRoot := ti.WorkspaceStoragePath(t, admin.WorkspaceID)
	usersDir := filepath.Dir(adminDefaultRoot)
	for _, badPath := range []string{
		ti.DataDir,
		usersDir,
		adminDefaultRoot,
		managedRoot,
	} {
		res, raw := doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
			"email":    "overlap@example.test",
			"username": "overlap",
			"password": isolationPassword,
			"storage":  map[string]any{"backend": "local", "local_root": badPath},
		}, adminCookie, sameOriginHeaders(ti))
		assertAccountStatus(t, res, raw, http.StatusConflict, "workspace_storage_overlap")
	}

	// Step-up is required before creating a User with storage override.
	ti.Clock.Advance(16 * time.Minute)
	res, raw := doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
		"email":    "alice@example.test",
		"username": "alice",
		"password": isolationPassword,
		"storage":  map[string]any{"backend": "local", "local_root": aliceAlias},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusForbidden, "step_up_required")

	res, raw = doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/step-up", map[string]string{"password": isolationPassword}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")

	// Create alice via symlink alias -> canonicalized local_root_override, no users/alice directory.
	res, raw = doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
		"email":    "alice@example.test",
		"username": "alice",
		"password": isolationPassword,
		"storage":  map[string]any{"backend": "local", "local_root": aliceAlias},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	alice := decodeIsolation[auth.User](t, raw)

	// Verify users/alice was NOT created under Instance default users directory.
	if _, statErr := os.Stat(filepath.Join(usersDir, "alice")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected users/alice NOT to exist for local override, stat err = %v", statErr)
	}

	// Verify GET /api/v1/admin/users/{id}/storage reports the canonical local override.
	res, raw = doJSONReq(t, ti, http.MethodGet, adminUserPath+"/"+alice.ID+"/storage", nil, adminCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	storageView := decodeIsolation[drive.WorkspaceStorage](t, raw)
	if storageView.Backend != drive.StorageBackendLocal || storageView.LocalRoot != aliceCanonical || storageView.Source != config.SourceDB || storageView.Locked {
		t.Fatalf("unexpected alice storage view: %+v", storageView)
	}

	// Login as alice and verify pre-existing files + non-destructively seeded Notes/ are indexed right away.
	aliceCookie := apiclient.Login(t, ti, "alice", isolationPassword)
	listing := waitDriveContainsNames(t, ti, aliceCookie, "preexisting.txt", "Sub", "Notes")
	subFolder := driveItemNamed(t, listing.Items, "Sub")
	notesFolder := driveItemNamed(t, listing.Items, "Notes")
	if notesFolder.Kind != "folder" {
		t.Fatalf("expected Notes to be a folder, got %+v", notesFolder)
	}
	subListing := listDrive(t, ti, aliceCookie, "?parent_id="+subFolder.ID)
	driveItemNamed(t, subListing.Items, "nested.txt")
	apiclient.AssertFileBytes(t, filepath.Join(aliceDir, "preexisting.txt"), []byte("hello existing"))
	apiclient.AssertFileBytes(t, filepath.Join(aliceNested, "nested.txt"), []byte("nested bytes"))

	// Overlap against alice's active local override (exact, alias, child, parent) must return 409.
	for _, overlapPath := range []string{aliceDir, aliceAlias, aliceNested, base} {
		res, raw := doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
			"email":    "bob@example.test",
			"username": "bob",
			"password": isolationPassword,
			"storage":  map[string]any{"backend": "local", "local_root": overlapPath},
		}, adminCookie, sameOriginHeaders(ti))
		assertAccountStatus(t, res, raw, http.StatusConflict, "workspace_storage_overlap")
		if bytes.Contains(raw, []byte(aliceCanonical)) {
			t.Fatalf("overlap error leaked conflicting path: %s", raw)
		}
	}

	// Non-destructive Notes seeding: pre-existing Notes/existing-note.md is preserved and indexed.
	res, raw = doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
		"email":    "carol@example.test",
		"username": "carol",
		"password": isolationPassword,
		"storage":  map[string]any{"backend": "local", "local_root": notesExistingDir},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	if _, statErr := os.Stat(filepath.Join(usersDir, "carol")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected users/carol NOT to exist for local override, stat err = %v", statErr)
	}
	carolCookie := apiclient.Login(t, ti, "carol", isolationPassword)
	carolRoot := waitDriveContainsNames(t, ti, carolCookie, "Notes")
	carolNotes := driveItemNamed(t, carolRoot.Items, "Notes")
	carolNotesListing := listDrive(t, ti, carolCookie, "?parent_id="+carolNotes.ID)
	driveItemNamed(t, carolNotesListing.Items, "existing-note.md")
	apiclient.AssertFileBytes(t, filepath.Join(notesExistingDir, "Notes", "existing-note.md"), []byte("# Keep me\n"))

	// Non-destructive Notes seeding when a regular file named Notes already exists.
	res, raw = doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
		"email":    "dave@example.test",
		"username": "dave",
		"password": isolationPassword,
		"storage":  map[string]any{"backend": "local", "local_root": notesFileDir},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	if _, statErr := os.Stat(filepath.Join(usersDir, "dave")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected users/dave NOT to exist for local override, stat err = %v", statErr)
	}
	apiclient.AssertFileBytes(t, filepath.Join(notesFileDir, "Notes"), []byte("regular file named Notes"))

	// Explicit "default" storage creates users/<slug> normally.
	res, raw = doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
		"email":    "eve@example.test",
		"username": "eve",
		"password": isolationPassword,
		"storage":  map[string]any{"backend": "default"},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	eve := decodeIsolation[auth.User](t, raw)
	if _, statErr := os.Stat(filepath.Join(usersDir, "eve")); statErr != nil {
		t.Fatalf("expected users/eve to exist for default storage, stat err = %v", statErr)
	}
	res, raw = doJSONReq(t, ti, http.MethodGet, adminUserPath+"/"+eve.ID+"/storage", nil, adminCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	eveStorage := decodeIsolation[drive.WorkspaceStorage](t, raw)
	if eveStorage.Source != config.SourceDefault || eveStorage.LocalRoot != "" {
		t.Fatalf("unexpected eve default storage view: %+v", eveStorage)
	}

	// Verify admin.workspace_storage_updated audit entry recorded backend only (no path leak).
	var auditMeta string
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `
		SELECT metadata_json FROM audit_logs
		WHERE action = 'admin.workspace_storage_updated' AND target_type = 'workspace' AND target_id = ?
	`, alice.WorkspaceID).Scan(&auditMeta); err != nil {
		t.Fatalf("expected admin.workspace_storage_updated audit row for alice: %v", err)
	}
	if !strings.Contains(auditMeta, `"backend":"local"`) || strings.Contains(auditMeta, aliceCanonical) {
		t.Fatalf("unexpected local storage audit metadata: %s", auditMeta)
	}

	// Stage a pending Instance default local root and verify a new local override overlapping it is rejected (409).
	stagedRoot := t.TempDir()
	markerBytes, err := os.ReadFile(filepath.Join(filepath.Dir(usersDir), ".outpost-storage-id"))
	if err != nil {
		t.Fatalf("read .outpost-storage-id: %v", err)
	}
	apiclient.WriteFixtureFile(t, filepath.Join(stagedRoot, ".outpost-storage-id"), markerBytes)
	// Only default-storage Workspaces (admin, eve) belong under users/; overridden Workspaces do not.
	if err := os.MkdirAll(filepath.Join(stagedRoot, "users", "admin"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(stagedRoot, "users", "eve"), 0o750); err != nil {
		t.Fatal(err)
	}
	res, raw = doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/settings/storage", map[string]any{
		"backend":    "local",
		"local_root": stagedRoot,
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")

	stagedChild := filepath.Join(stagedRoot, "users", "frank")
	if err := os.MkdirAll(stagedChild, 0o750); err != nil {
		t.Fatal(err)
	}
	res, raw = doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
		"email":    "frank@example.test",
		"username": "frank",
		"password": isolationPassword,
		"storage":  map[string]any{"backend": "local", "local_root": stagedChild},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusConflict, "workspace_storage_overlap")

	// Restart persistence: revert staged local_root back to original so reopen uses active root,
	// then verify alice's local_root_override reloads cleanly after restart.
	res, raw = doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/settings/storage", map[string]any{
		"backend":    "local",
		"local_root": filepath.Dir(usersDir),
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")

	if err := ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	reopened := testutil.NewTestInstance(t,
		testutil.WithDataDir(ti.DataDir),
		testutil.WithTOMLBytes(fmt.Appendf(nil, "[storage.workspace_local_roots]\nmanaged = %q\n", managedRoot)),
	)
	reopenedAliceCookie := apiclient.Login(t, reopened, "alice", isolationPassword)
	waitDriveContainsNames(t, reopened, reopenedAliceCookie, "preexisting.txt", "Sub", "Notes")
	apiclient.AssertFileBytes(t, filepath.Join(aliceDir, "preexisting.txt"), []byte("hello existing"))
}

func TestDirectUserStorageS3Overrides(t *testing.T) {
	t.Parallel()

	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion,
		"ro-bucket", "rw-bucket", "rwd-bucket", "managed-bucket", "pending-default-bucket")
	modTime := time.Date(2026, 4, 1, 10, 0, 0, 0, time.UTC)
	s3.Put("ro-bucket", "ro-prefix/existing-ro.txt", []byte("read only content"), modTime)
	s3.Put("rw-bucket", "rw-prefix/existing-rw.txt", []byte("read write content"), modTime)
	s3.Put("rwd-bucket", "rwd-prefix/existing-rwd.txt", []byte("read write delete content"), modTime)

	managedTOML := fmt.Sprintf(`[storage.workspace_s3_overrides.managed]
endpoint = %q
region = %q
bucket = "managed-bucket"
prefix = "managed-prefix"
path_style = true
access_key_id = %q
secret_access_key = %q
`, s3.URL(), fakes3.TestRegion, fakes3.TestAccessKey, fakes3.TestSecretKey)

	ti := testutil.NewTestInstance(t,
		testutil.WithS3HTTPClient(s3.Client()),
		testutil.WithTOMLBytes([]byte(managedTOML)),
	)
	admin, adminCookie := apiclient.SetupAdmin(t, ti, "admin@example.test", "admin", isolationPassword)
	usersDir := filepath.Dir(ti.WorkspaceStoragePath(t, admin.WorkspaceID))

	s3Payload := func(bucket, prefix string, write, del *bool, ak, sk *string) map[string]any {
		cfg := map[string]any{
			"endpoint":   s3.URL(),
			"region":     fakes3.TestRegion,
			"bucket":     bucket,
			"prefix":     prefix,
			"path_style": true,
		}
		if write != nil {
			cfg["write"] = *write
		}
		if del != nil {
			cfg["delete"] = *del
		}
		if ak != nil {
			cfg["access_key_id"] = *ak
		}
		if sk != nil {
			cfg["secret_access_key"] = *sk
		}
		return map[string]any{"backend": "s3", "s3": cfg}
	}

	// 1. ADR-0021 & credential validation rejections -> 422 validation_failed.
	for _, tc := range []struct {
		name    string
		storage map[string]any
	}{
		{"delete without write explicit false", s3Payload("ro-bucket", "invalid-1", storageBoolPtr(false), storageBoolPtr(true), storageStringPtr(fakes3.TestAccessKey), storageStringPtr(fakes3.TestSecretKey))},
		{"delete without write omitted", s3Payload("ro-bucket", "invalid-2", nil, storageBoolPtr(true), storageStringPtr(fakes3.TestAccessKey), storageStringPtr(fakes3.TestSecretKey))},
		{"missing access key", s3Payload("ro-bucket", "invalid-3", storageBoolPtr(false), storageBoolPtr(false), nil, storageStringPtr(fakes3.TestSecretKey))},
		{"missing secret key", s3Payload("ro-bucket", "invalid-4", storageBoolPtr(false), storageBoolPtr(false), storageStringPtr(fakes3.TestAccessKey), nil)},
		{"empty credentials", s3Payload("ro-bucket", "invalid-5", storageBoolPtr(false), storageBoolPtr(false), storageStringPtr(""), storageStringPtr(""))},
		{"s3 mode without s3 object", map[string]any{"backend": "s3"}},
	} {
		res, raw := doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
			"email":    strings.ReplaceAll(tc.name, " ", "-") + "@example.test",
			"username": "bads3user",
			"password": isolationPassword,
			"storage":  tc.storage,
		}, adminCookie, sameOriginHeaders(ti))
		assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "validation_failed")
	}

	// 2. Duplicate email/username fails fast with 409 already_exists BEFORE probing S3 (bad creds would return 502 if probed).
	res, raw := doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
		"email":    "admin@example.test",
		"username": "admin",
		"password": isolationPassword,
		"storage":  s3Payload("ro-bucket", "dup-prefix", storageBoolPtr(false), storageBoolPtr(false), storageStringPtr("WRONGKEY"), storageStringPtr("WRONGSECRET")),
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusConflict, "already_exists")

	// 3. Bad S3 credentials fail live verification -> 502 storage_connection_failed.
	res, raw = doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
		"email":    "badcreds@example.test",
		"username": "badcreds",
		"password": isolationPassword,
		"storage":  s3Payload("ro-bucket", "ro-bad", storageBoolPtr(false), storageBoolPtr(false), storageStringPtr("WRONGKEY"), storageStringPtr("WRONGSECRET")),
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusBadGateway, "storage_connection_failed")

	// 4. Read-only S3 override (Read required; Write=false, Delete=false).
	res, raw = doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
		"email":    "reader@example.test",
		"username": "reader",
		"password": isolationPassword,
		"storage":  s3Payload("ro-bucket", "ro-prefix", storageBoolPtr(false), storageBoolPtr(false), storageStringPtr(fakes3.TestAccessKey), storageStringPtr(fakes3.TestSecretKey)),
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	reader := decodeIsolation[auth.User](t, raw)

	var s3AuditMeta string
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `
		SELECT metadata_json FROM audit_logs
		WHERE action = 'admin.workspace_storage_updated' AND target_type = 'workspace' AND target_id = ?
	`, reader.WorkspaceID).Scan(&s3AuditMeta); err != nil {
		t.Fatalf("expected admin.workspace_storage_updated audit row for reader: %v", err)
	}
	if !strings.Contains(s3AuditMeta, `"backend":"s3"`) || strings.Contains(s3AuditMeta, fakes3.TestAccessKey) || strings.Contains(s3AuditMeta, fakes3.TestSecretKey) {
		t.Fatalf("unexpected S3 storage audit metadata: %s", s3AuditMeta)
	}

	if _, statErr := os.Stat(filepath.Join(usersDir, "reader")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected users/reader NOT to exist for S3 override, stat err = %v", statErr)
	}
	waitS3SeedJobSucceeded(t, ti, reader.WorkspaceID)
	if _, exists := s3.Object("ro-bucket", "ro-prefix/Notes/"); exists {
		t.Fatal("read-only S3 seed created Notes/ placeholder")
	}
	readerCookie := apiclient.Login(t, ti, "reader", isolationPassword)
	waitDriveContainsNames(t, ti, readerCookie, "existing-ro.txt")

	res, raw = doJSONReq(t, ti, http.MethodGet, adminUserPath+"/"+reader.ID+"/storage", nil, adminCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if bytes.Contains(raw, []byte(fakes3.TestAccessKey)) || bytes.Contains(raw, []byte(fakes3.TestSecretKey)) {
		t.Fatalf("storage response leaked S3 credentials: %s", raw)
	}
	roView := decodeIsolation[drive.WorkspaceStorage](t, raw)
	if roView.Backend != drive.StorageBackendS3 || roView.S3 == nil || roView.S3.Write || roView.S3.Delete || roView.VerifiedWrite || roView.VerifiedDelete || !roView.S3.AccessKeyIDSet || !roView.S3.SecretAccessKeySet {
		t.Fatalf("unexpected read-only S3 storage view: %+v", roView)
	}

	// Read-only workspace refuses folder creation.
	res, raw = doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/folders", map[string]any{"name": "Forbidden"}, readerCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusForbidden, "storage_read_only")

	// 5. Read+Write S3 override (Write=true, Delete=false).
	res, raw = doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
		"email":    "writer@example.test",
		"username": "writer",
		"password": isolationPassword,
		"storage":  s3Payload("rw-bucket", "rw-prefix", storageBoolPtr(true), storageBoolPtr(false), storageStringPtr(fakes3.TestAccessKey), storageStringPtr(fakes3.TestSecretKey)),
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	writer := decodeIsolation[auth.User](t, raw)

	waitS3SeedJobSucceeded(t, ti, writer.WorkspaceID)
	if _, exists := s3.Object("rw-bucket", "rw-prefix/Notes/"); !exists {
		t.Fatal("writable S3 seed did not create Notes/ placeholder")
	}
	writerCookie := apiclient.Login(t, ti, "writer", isolationPassword)
	rwListing := waitDriveContainsNames(t, ti, writerCookie, "existing-rw.txt", "Notes")

	res, raw = doJSONReq(t, ti, http.MethodGet, adminUserPath+"/"+writer.ID+"/storage", nil, adminCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	rwView := decodeIsolation[drive.WorkspaceStorage](t, raw)
	if rwView.Backend != drive.StorageBackendS3 || rwView.S3 == nil || !rwView.S3.Write || rwView.S3.Delete || !rwView.VerifiedWrite || rwView.VerifiedDelete {
		t.Fatalf("unexpected read+write S3 storage view: %+v", rwView)
	}

	// Write succeeds, Delete/Trash is refused per ADR-0021.
	res, raw = doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/folders", map[string]any{"name": "Projects"}, writerCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	existingRW := driveItemNamed(t, rwListing.Items, "existing-rw.txt")
	res, raw = doJSONReq(t, ti, http.MethodPost, driveTrashPath, map[string]any{"item_ids": []string{existingRW.ID}}, writerCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusForbidden, "storage_read_only")

	// 6. Read+Write+Delete S3 override (Write=true, Delete=true).
	res, raw = doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
		"email":    "deleter@example.test",
		"username": "deleter",
		"password": isolationPassword,
		"storage":  s3Payload("rwd-bucket", "rwd-prefix", storageBoolPtr(true), storageBoolPtr(true), storageStringPtr(fakes3.TestAccessKey), storageStringPtr(fakes3.TestSecretKey)),
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	deleter := decodeIsolation[auth.User](t, raw)

	waitS3SeedJobSucceeded(t, ti, deleter.WorkspaceID)
	if _, exists := s3.Object("rwd-bucket", "rwd-prefix/Notes/"); !exists {
		t.Fatal("read+write+delete S3 seed did not create Notes/ placeholder")
	}
	deleterCookie := apiclient.Login(t, ti, "deleter", isolationPassword)
	waitDriveContainsNames(t, ti, deleterCookie, "existing-rwd.txt", "Notes")

	res, raw = doJSONReq(t, ti, http.MethodGet, adminUserPath+"/"+deleter.ID+"/storage", nil, adminCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	rwdView := decodeIsolation[drive.WorkspaceStorage](t, raw)
	if rwdView.Backend != drive.StorageBackendS3 || rwdView.S3 == nil || !rwdView.S3.Write || !rwdView.S3.Delete || !rwdView.VerifiedWrite || !rwdView.VerifiedDelete {
		t.Fatalf("unexpected read+write+delete S3 storage view: %+v", rwdView)
	}

	// 7. Overlap rejection: existing Workspace S3 (exact, child, bucket root), managed TOML S3, and pending Instance S3 default.
	res, raw = doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/settings/storage", map[string]any{
		"backend":           "s3",
		"endpoint":          s3.URL(),
		"region":            fakes3.TestRegion,
		"bucket":            "pending-default-bucket",
		"prefix":            "inst",
		"path_style":        true,
		"access_key_id":     fakes3.TestAccessKey,
		"secret_access_key": fakes3.TestSecretKey,
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")

	for _, tc := range []struct {
		name   string
		bucket string
		prefix string
	}{
		{"exact active workspace", "rw-bucket", "rw-prefix"},
		{"child of active workspace", "rw-bucket", "rw-prefix/sub"},
		{"parent bucket root of active workspace", "rw-bucket", ""},
		{"managed toml override", "managed-bucket", "managed-prefix"},
		{"pending instance default", "pending-default-bucket", "inst/users/newuser"},
	} {
		res, raw := doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
			"email":    "s3-overlap@example.test",
			"username": "s3overlap",
			"password": isolationPassword,
			"storage":  s3Payload(tc.bucket, tc.prefix, storageBoolPtr(false), storageBoolPtr(false), storageStringPtr(fakes3.TestAccessKey), storageStringPtr(fakes3.TestSecretKey)),
		}, adminCookie, sameOriginHeaders(ti))
		assertAccountStatus(t, res, raw, http.StatusConflict, "workspace_storage_overlap")
	}

	// 8. Restart persistence: User-DEK encrypted credentials decrypt cleanly on reload.
	if err := ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	reopened := testutil.NewTestInstance(t,
		testutil.WithDataDir(ti.DataDir),
		testutil.WithS3HTTPClient(s3.Client()),
		testutil.WithTOMLBytes([]byte(managedTOML)),
	)
	reopenedCookie := apiclient.Login(t, reopened, "writer", isolationPassword)
	waitDriveContainsNames(t, reopened, reopenedCookie, "existing-rw.txt", "Notes", "Projects")
}

func TestDirectUserStorageLocalOverrideOnS3DefaultInstance(t *testing.T) {
	t.Parallel()

	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "s3-default-bucket")
	ti := testutil.NewTestInstance(t,
		testutil.WithS3HTTPClient(s3.Client()),
		testutil.WithEnv(map[string]string{
			"OUTPOST_STORAGE_BACKEND":              "s3",
			"OUTPOST_STORAGE_S3_ENDPOINT":          s3.URL(),
			"OUTPOST_STORAGE_S3_BUCKET":            "s3-default-bucket",
			"OUTPOST_STORAGE_S3_REGION":            fakes3.TestRegion,
			"OUTPOST_STORAGE_S3_ACCESS_KEY_ID":     fakes3.TestAccessKey,
			"OUTPOST_STORAGE_S3_SECRET_ACCESS_KEY": fakes3.TestSecretKey,
		}),
	)
	_, adminCookie := apiclient.SetupAdmin(t, ti, "admin@example.test", "admin", isolationPassword)

	localDir := t.TempDir()
	apiclient.WriteFixtureFile(t, filepath.Join(localDir, "from-local-disk.txt"), []byte("local override on s3 instance"))
	localCanonical, err := filepath.EvalSymlinks(localDir)
	if err != nil {
		t.Fatal(err)
	}

	res, raw := doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
		"email":    "localuser@example.test",
		"username": "localuser",
		"password": isolationPassword,
		"storage":  map[string]any{"backend": "local", "local_root": localDir},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	localUser := decodeIsolation[auth.User](t, raw)

	res, raw = doJSONReq(t, ti, http.MethodGet, adminUserPath+"/"+localUser.ID+"/storage", nil, adminCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	view := decodeIsolation[drive.WorkspaceStorage](t, raw)
	if view.Backend != drive.StorageBackendLocal || view.DefaultBackend != drive.StorageBackendS3 || view.LocalRoot != localCanonical || view.Source != config.SourceDB {
		t.Fatalf("unexpected local-on-S3 storage view: %+v", view)
	}

	userCookie := apiclient.Login(t, ti, "localuser", isolationPassword)
	waitDriveContainsNames(t, ti, userCookie, "from-local-disk.txt", "Notes")
	if _, exists := s3.Object("s3-default-bucket", "users/localuser/Notes/"); exists {
		t.Fatal("local-override user on S3-default Instance unexpectedly seeded S3 bucket")
	}
}

func TestDirectUserStorageS3SeedColdCacheFallback(t *testing.T) {
	t.Parallel()

	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "cold-rw-bucket", "cold-ro-bucket")
	ti := testutil.NewTestInstance(t, testutil.WithS3HTTPClient(s3.Client()))
	_, adminCookie := apiclient.SetupAdmin(t, ti, "admin@example.test", "admin", isolationPassword)

	provisionColdS3Workspace := func(username, bucket, prefix string, write, del bool) (userID, wsID string) {
		t.Helper()
		prepared, err := ti.Instance.Drive().PrepareNewWorkspaceStorage(t.Context(), drive.WorkspaceStorageUpdate{
			Backend: drive.StorageBackendS3,
			S3: &drive.WorkspaceS3Patch{
				Write:           storageBoolPtr(write),
				Delete:          storageBoolPtr(del),
				Endpoint:        s3.URL(),
				Region:          fakes3.TestRegion,
				Bucket:          bucket,
				Prefix:          prefix,
				PathStyle:       storageBoolPtr(true),
				AccessKeyID:     storageStringPtr(fakes3.TestAccessKey),
				SecretAccessKey: storageStringPtr(fakes3.TestSecretKey),
			},
		}, "", nil)
		if err != nil {
			t.Fatalf("PrepareNewWorkspaceStorage(%s): %v", username, err)
		}
		userID, err = id.New(id.PrefixUser)
		if err != nil {
			t.Fatal(err)
		}
		wsID = "wsp_" + strings.TrimPrefix(userID, "usr_")
		now := db.FormatTime(ti.Clock.Now())
		// Deliberately commit WITHOUT calling the returned postCommit hook so
		// Drive's in-memory workspaceS3 sync.Map stays cold when drive.s3_seed runs.
		if err := ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			slug, err := ti.Instance.Drive().AllocateSlug(ctx, q, username)
			if err != nil {
				return err
			}
			if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
				ID:          userID,
				Email:       username + "@example.test",
				Username:    username,
				DisplayName: username,
				Status:      "active",
				StorageSlug: slug,
				CreatedAt:   now,
				UpdatedAt:   now,
			}); err != nil {
				return err
			}
			if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
				ID:        wsID,
				UserID:    userID,
				CreatedAt: now,
			}); err != nil {
				return err
			}
			if err := ti.Instance.Crypto().EnsureUserDEKTx(ctx, q, userID); err != nil {
				return err
			}
			_, err = ti.Instance.Drive().ProvisionNewWithStorageTx(ctx, q, userID, wsID, slug, prepared, "", nil)
			return err
		}); err != nil {
			t.Fatalf("WriteTx(%s): %v", username, err)
		}
		return userID, wsID
	}

	// Writable S3 override: seed job loads override from SQLite fallback and creates Notes/.
	rwUserID, rwWSID := provisionColdS3Workspace("coldrw", "cold-rw-bucket", "team-a", true, true)
	waitS3SeedJobSucceeded(t, ti, rwWSID)

	if _, exists := s3.Object("cold-rw-bucket", "team-a/Notes/"); !exists {
		t.Fatal("cold-cache drive.s3_seed did not create team-a/Notes/ in S3")
	}
	var notesPath string
	if err := ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT rel_path FROM drive_items WHERE workspace_id = ? AND rel_path = 'Notes'`, rwWSID,
	).Scan(&notesPath); err != nil || notesPath != "Notes" {
		t.Fatalf("expected Notes row in drive_items after cold-cache seed, got %q err=%v", notesPath, err)
	}
	res, raw := doJSONReq(t, ti, http.MethodGet, adminUserPath+"/"+rwUserID+"/storage", nil, adminCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	var rwView drive.WorkspaceStorage
	if err := json.Unmarshal(raw, &rwView); err != nil {
		t.Fatalf("decode storage view: %v", err)
	}
	if rwView.Backend != drive.StorageBackendS3 || rwView.S3 == nil || rwView.S3.Bucket != "cold-rw-bucket" || !rwView.S3.Write || !rwView.S3.Delete {
		t.Fatalf("unexpected cold-cache rw storage view: %+v", rwView)
	}

	// Read-only S3 override: seed job loads override from SQLite fallback and skips Notes/.
	roUserID, roWSID := provisionColdS3Workspace("coldro", "cold-ro-bucket", "team-b", false, false)
	waitS3SeedJobSucceeded(t, ti, roWSID)

	if _, exists := s3.Object("cold-ro-bucket", "team-b/Notes/"); exists {
		t.Fatal("cold-cache read-only drive.s3_seed unexpectedly created team-b/Notes/")
	}
	res, raw = doJSONReq(t, ti, http.MethodGet, adminUserPath+"/"+roUserID+"/storage", nil, adminCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	var roView drive.WorkspaceStorage
	if err := json.Unmarshal(raw, &roView); err != nil {
		t.Fatalf("decode storage view: %v", err)
	}
	if roView.Backend != drive.StorageBackendS3 || roView.S3 == nil || roView.S3.Bucket != "cold-ro-bucket" || roView.S3.Write || roView.S3.Delete {
		t.Fatalf("unexpected cold-cache ro storage view: %+v", roView)
	}
}

func countInviteStorageRows(t *testing.T, ti *testutil.TestInstance, inviteID string) int {
	t.Helper()
	var n int
	if err := ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM invite_storage_assignments WHERE invite_id = ?`, inviteID,
	).Scan(&n); err != nil {
		t.Fatalf("count invite_storage_assignments for %s: %v", inviteID, err)
	}
	return n
}

func inviteBaseURL(ti *testutil.TestInstance) string {
	return ti.Instance.Config().ParsedPublicURL().JoinPath("invite").String()
}

func issueAdminOAuthBearer(t *testing.T, ti *testutil.TestInstance, adminCookie *http.Cookie) string {
	t.Helper()
	stepUpAccount(t, ti, adminCookie, isolationPassword)
	status, tokens := oauthPost(t, ti, "token", oauthCode(t, ti, adminCookie, "admin"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("issue admin OAuth token failed: status=%d error=%q", status, tokens.Error)
	}
	return tokens.Access
}

func TestInviteStorageCreateListStepUpAndReplay(t *testing.T) {
	t.Parallel()

	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "invite-s3-bucket")
	ti := testutil.NewTestInstance(t, testutil.WithS3HTTPClient(s3.Client()))
	_, adminCookie := apiclient.SetupAdmin(t, ti, "admin@example.test", "admin", isolationPassword)
	adminBearer := issueAdminOAuthBearer(t, ti, adminCookie)

	const invitesPath = "/api/v1/admin/invites"
	localDir := t.TempDir()
	localCanonical, err := filepath.EvalSymlinks(localDir)
	if err != nil {
		t.Fatal(err)
	}

	s3StoragePayload := map[string]any{
		"backend": "s3",
		"s3": map[string]any{
			"write":             true,
			"delete":            false,
			"endpoint":          s3.URL(),
			"region":            fakes3.TestRegion,
			"bucket":            "invite-s3-bucket",
			"prefix":            "team/s3invite",
			"path_style":        true,
			"access_key_id":     fakes3.TestAccessKey,
			"secret_access_key": fakes3.TestSecretKey,
		},
	}

	// Default invite works with Admin OAuth Bearer token (no session/step-up required),
	// whereas Local invite via Admin OAuth Bearer token is rejected with 403 step_up_required.
	res, rawBearerDefault := doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email":   "default-oauth@example.test",
		"storage": map[string]any{"backend": "default"},
	}, nil, bearer(adminBearer))
	assertAccountStatus(t, res, rawBearerDefault, http.StatusCreated, "")

	res, raw := doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email":   "local-oauth@example.test",
		"storage": map[string]any{"backend": "local", "local_root": localDir},
	}, nil, bearer(adminBearer))
	assertAccountStatus(t, res, raw, http.StatusForbidden, "step_up_required")

	// Expire step-up (>15m). Plain default-storage invites must still succeed without step-up.
	ti.Clock.Advance(16 * time.Minute)
	defaultHeaders := sameOriginHeaders(ti)
	defaultHeaders["Idempotency-Key"] = "11111111-1111-4111-8111-111111111101"
	res, rawDefault1 := doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email": "default-session@example.test",
	}, adminCookie, defaultHeaders)
	assertAccountStatus(t, res, rawDefault1, http.StatusCreated, "")
	defaultInv := decodeIsolation[auth.CreatedInvite](t, rawDefault1)
	if defaultInv.Storage.Backend != "default" || defaultInv.Storage.LocalRoot != "" || defaultInv.Storage.S3 != nil {
		t.Fatalf("unexpected default invite storage: %+v", defaultInv.Storage)
	}
	// Replay of default invite works without step-up.
	res, rawDefault2 := doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email": "default-session@example.test",
	}, adminCookie, defaultHeaders)
	if res.StatusCode != http.StatusCreated || !bytes.Equal(rawDefault1, rawDefault2) {
		t.Fatalf("default invite replay mismatch: status=%d", res.StatusCode)
	}

	// Local and S3 invites MUST fail with 403 step_up_required when step-up expired.
	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email":   "local-nostep@example.test",
		"storage": map[string]any{"backend": "local", "local_root": localDir},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusForbidden, "step_up_required")

	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email":   "s3-nostep@example.test",
		"storage": s3StoragePayload,
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusForbidden, "step_up_required")

	// Step up and create Local + S3 invites with Idempotency-Keys.
	stepUpAccount(t, ti, adminCookie, isolationPassword)
	localIdemKey := "11111111-1111-4111-8111-111111111102"
	localHeaders := sameOriginHeaders(ti)
	localHeaders["Idempotency-Key"] = localIdemKey
	localBody := map[string]any{
		"email":   "local-invite@example.test",
		"storage": map[string]any{"backend": "local", "local_root": localDir},
	}
	res, rawLocal1 := doJSONReq(t, ti, http.MethodPost, invitesPath, localBody, adminCookie, localHeaders)
	assertAccountStatus(t, res, rawLocal1, http.StatusCreated, "")
	localInv := decodeIsolation[auth.CreatedInvite](t, rawLocal1)
	if localInv.Storage.Backend != "local" || localInv.Storage.LocalRoot != localCanonical || localInv.Storage.S3 != nil {
		t.Fatalf("unexpected local invite storage view: %+v", localInv.Storage)
	}

	s3IdemKey := "11111111-1111-4111-8111-111111111103"
	s3Headers := sameOriginHeaders(ti)
	s3Headers["Idempotency-Key"] = s3IdemKey
	s3Body := map[string]any{
		"email":   "s3-invite@example.test",
		"storage": s3StoragePayload,
	}
	res, rawS31 := doJSONReq(t, ti, http.MethodPost, invitesPath, s3Body, adminCookie, s3Headers)
	assertAccountStatus(t, res, rawS31, http.StatusCreated, "")
	if bytes.Contains(rawS31, []byte(fakes3.TestAccessKey)) || bytes.Contains(rawS31, []byte(fakes3.TestSecretKey)) {
		t.Fatalf("POST /admin/invites leaked S3 credentials: %s", rawS31)
	}
	s3Inv := decodeIsolation[auth.CreatedInvite](t, rawS31)
	if s3Inv.Storage.Backend != "s3" || s3Inv.Storage.S3 == nil ||
		s3Inv.Storage.S3.Bucket != "invite-s3-bucket" || s3Inv.Storage.S3.Prefix != "team/s3invite" ||
		!s3Inv.Storage.S3.Write || s3Inv.Storage.S3.Delete ||
		!s3Inv.Storage.S3.AccessKeyIDSet || !s3Inv.Storage.S3.SecretAccessKeySet {
		t.Fatalf("unexpected s3 invite storage view: %+v", s3Inv.Storage)
	}

	// Verify GET /api/v1/admin/invites returns non-secret storage views and NEVER leaks credentials.
	res, rawList := doJSONReq(t, ti, http.MethodGet, invitesPath, nil, adminCookie, nil)
	assertAccountStatus(t, res, rawList, http.StatusOK, "")
	if bytes.Contains(rawList, []byte(fakes3.TestAccessKey)) || bytes.Contains(rawList, []byte(fakes3.TestSecretKey)) {
		t.Fatalf("GET /admin/invites leaked S3 credentials: %s", rawList)
	}
	var listPage struct {
		Items []auth.Invite `json:"items"`
	}
	if err := json.Unmarshal(rawList, &listPage); err != nil {
		t.Fatalf("decode invite list: %v", err)
	}
	byID := make(map[string]auth.Invite, len(listPage.Items))
	for _, item := range listPage.Items {
		byID[item.ID] = item
	}
	if got := byID[localInv.ID]; got.Storage.Backend != "local" || got.Storage.LocalRoot != localCanonical {
		t.Fatalf("list local invite storage = %+v", got.Storage)
	}
	if got := byID[s3Inv.ID]; got.Storage.Backend != "s3" || got.Storage.S3 == nil || got.Storage.S3.Bucket != "invite-s3-bucket" || !got.Storage.S3.AccessKeyIDSet || !got.Storage.S3.SecretAccessKeySet {
		t.Fatalf("list s3 invite storage = %+v", got.Storage)
	}
	if got := byID[defaultInv.ID]; got.Storage.Backend != "default" {
		t.Fatalf("list default invite storage = %+v", got.Storage)
	}

	// Idempotency-Key replay with active step-up returns byte-identical 201 (no self-overlap, no S3 re-probe).
	res, rawS3Replay := doJSONReq(t, ti, http.MethodPost, invitesPath, s3Body, adminCookie, s3Headers)
	if res.StatusCode != http.StatusCreated || !bytes.Equal(rawS31, rawS3Replay) {
		t.Fatalf("s3 invite replay failed: status=%d body=%s", res.StatusCode, rawS3Replay)
	}

	// Idempotency-Key replay MUST be step-up-gated when using OAuth Bearer or when step-up expires.
	adminBearer2 := issueAdminOAuthBearer(t, ti, adminCookie)
	bearerReplayHeaders := bearer(adminBearer2)
	bearerReplayHeaders["Idempotency-Key"] = localIdemKey
	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath, localBody, nil, bearerReplayHeaders)
	assertAccountStatus(t, res, raw, http.StatusForbidden, "step_up_required")

	ti.Clock.Advance(16 * time.Minute)
	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath, s3Body, adminCookie, s3Headers)
	assertAccountStatus(t, res, raw, http.StatusForbidden, "step_up_required")

	// Re-stepping up restores replay access.
	stepUpAccount(t, ti, adminCookie, isolationPassword)
	res, rawLocalReplay := doJSONReq(t, ti, http.MethodPost, invitesPath, localBody, adminCookie, localHeaders)
	if res.StatusCode != http.StatusCreated || !bytes.Equal(rawLocal1, rawLocalReplay) {
		t.Fatalf("local invite replay after re-step-up failed: status=%d body=%s", res.StatusCode, rawLocalReplay)
	}
}

func TestInviteStorageFourPathOverlapAndRelease(t *testing.T) {
	t.Parallel()

	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "overlap-s3-bucket")
	ti := testutil.NewTestInstance(t, testutil.WithS3HTTPClient(s3.Client()))
	admin, adminCookie := apiclient.SetupAdmin(t, ti, "admin@example.test", "admin", isolationPassword)

	// Create a regular user whose storage we will attempt to point at reserved locations.
	res, raw := doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
		"email":    "existing@example.test",
		"username": "existing",
		"password": isolationPassword,
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	existingUser := decodeIsolation[auth.User](t, raw)

	const invitesPath = "/api/v1/admin/invites"

	// Prepare a valid staged Instance local storage root containing a reserved child under users/reserved.
	stagedRoot := t.TempDir()
	adminDefaultRoot := ti.WorkspaceStoragePath(t, admin.WorkspaceID)
	usersDir := filepath.Dir(adminDefaultRoot)
	markerBytes, err := os.ReadFile(filepath.Join(filepath.Dir(usersDir), ".outpost-storage-id"))
	if err != nil {
		t.Fatalf("read .outpost-storage-id: %v", err)
	}
	apiclient.WriteFixtureFile(t, filepath.Join(stagedRoot, ".outpost-storage-id"), markerBytes)
	if err := os.MkdirAll(filepath.Join(stagedRoot, "users", "admin"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(stagedRoot, "users", "existing"), 0o750); err != nil {
		t.Fatal(err)
	}
	localReserved := filepath.Join(stagedRoot, "users", "reserved")
	localNested := filepath.Join(localReserved, "child")
	if err := os.MkdirAll(localNested, 0o750); err != nil {
		t.Fatal(err)
	}
	localAlias := filepath.Join(t.TempDir(), "reserved-alias")
	if err := os.Symlink(localReserved, localAlias); err != nil {
		t.Fatal(err)
	}
	localCanonical, err := filepath.EvalSymlinks(localReserved)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Create a pending Local invite reserving localReserved.
	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email":   "local-holder@example.test",
		"storage": map[string]any{"backend": "local", "local_root": localReserved},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	localHolder := decodeIsolation[auth.CreatedInvite](t, raw)

	// Path 1: POST /api/v1/admin/invites (exact, alias, child, parent) -> 409 without path leak.
	for _, p := range []string{localReserved, localAlias, localNested, filepath.Join(stagedRoot, "users")} {
		res, raw := doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
			"email":   "other-inv@example.test",
			"storage": map[string]any{"backend": "local", "local_root": p},
		}, adminCookie, sameOriginHeaders(ti))
		assertAccountStatus(t, res, raw, http.StatusConflict, "workspace_storage_overlap")
		if bytes.Contains(raw, []byte(localCanonical)) {
			t.Fatalf("overlap error leaked reserved path: %s", raw)
		}
	}
	// Path 2: POST /api/v1/admin/users -> 409.
	res, raw = doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
		"email":    "direct-conflict@example.test",
		"username": "directconflict",
		"password": isolationPassword,
		"storage":  map[string]any{"backend": "local", "local_root": localNested},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusConflict, "workspace_storage_overlap")

	// Path 3: PUT /api/v1/admin/users/{id}/storage -> 409.
	res, raw = doJSONReq(t, ti, http.MethodPut, adminUserPath+"/"+existingUser.ID+"/storage", map[string]any{
		"backend":    "local",
		"local_root": localAlias,
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusConflict, "workspace_storage_overlap")

	// Path 4: PATCH /api/v1/admin/settings/storage (ValidateRoot) -> 409.
	res, raw = doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/settings/storage", map[string]any{
		"backend":    "local",
		"local_root": stagedRoot,
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusConflict, "workspace_storage_overlap")

	// Revoking the Local invite immediately frees its reservation across paths and deletes its row.
	res, raw = doJSONReq(t, ti, http.MethodDelete, invitesPath+"/"+localHolder.ID, nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	if n := countInviteStorageRows(t, ti, localHolder.ID); n != 0 {
		t.Fatalf("expected revoked invite storage row deleted, got %d", n)
	}
	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email":   "local-next@example.test",
		"storage": map[string]any{"backend": "local", "local_root": localReserved},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	localNext := decodeIsolation[auth.CreatedInvite](t, raw)

	// 2. Create a pending S3 invite reserving overlap-s3-bucket / inst/users/reserved.
	s3Payload := func(prefix string) map[string]any {
		return map[string]any{
			"backend": "s3",
			"s3": map[string]any{
				"write":             true,
				"delete":            false,
				"endpoint":          s3.URL(),
				"region":            fakes3.TestRegion,
				"bucket":            "overlap-s3-bucket",
				"prefix":            prefix,
				"path_style":        true,
				"access_key_id":     fakes3.TestAccessKey,
				"secret_access_key": fakes3.TestSecretKey,
			},
		}
	}
	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email":   "s3-holder@example.test",
		"storage": s3Payload("inst/users/reserved"),
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	s3Holder := decodeIsolation[auth.CreatedInvite](t, raw)

	// Path 1: POST /api/v1/admin/invites (exact, child, bucket root) -> 409.
	for _, prefix := range []string{"inst/users/reserved", "inst/users/reserved/sub", ""} {
		res, raw := doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
			"email":   "s3-other@example.test",
			"storage": s3Payload(prefix),
		}, adminCookie, sameOriginHeaders(ti))
		assertAccountStatus(t, res, raw, http.StatusConflict, "workspace_storage_overlap")
		if bytes.Contains(raw, []byte("overlap-s3-bucket")) {
			t.Fatalf("S3 overlap error leaked bucket name: %s", raw)
		}
	}
	// Path 2: POST /api/v1/admin/users -> 409.
	res, raw = doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
		"email":    "s3-direct-conflict@example.test",
		"username": "s3directconflict",
		"password": isolationPassword,
		"storage":  s3Payload("inst/users/reserved/sub"),
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusConflict, "workspace_storage_overlap")

	// Path 3: PUT /api/v1/admin/users/{id}/storage -> 409.
	res, raw = doJSONReq(t, ti, http.MethodPut, adminUserPath+"/"+existingUser.ID+"/storage", s3Payload("inst/users/reserved"), adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusConflict, "workspace_storage_overlap")

	// Path 4: PATCH /api/v1/admin/settings/storage (ValidateS3Default) -> 409.
	res, raw = doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/settings/storage", map[string]any{
		"backend":           "s3",
		"endpoint":          s3.URL(),
		"region":            fakes3.TestRegion,
		"bucket":            "overlap-s3-bucket",
		"prefix":            "inst",
		"path_style":        true,
		"access_key_id":     fakes3.TestAccessKey,
		"secret_access_key": fakes3.TestSecretKey,
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusConflict, "workspace_storage_overlap")

	// Expiring both invites immediately frees both local and S3 reservations (even before pruning!).
	ti.Clock.Advance(72 * time.Hour)
	stepUpAccount(t, ti, adminCookie, isolationPassword)
	if countInviteStorageRows(t, ti, localNext.ID) != 1 || countInviteStorageRows(t, ti, s3Holder.ID) != 1 {
		t.Fatal("expected unpruned expired invite rows to still exist in DB while reservations are freed")
	}
	// Now PATH 4 (local) and PATH 2 (S3) both succeed!
	res, raw = doJSONReq(t, ti, http.MethodPut, adminUserPath+"/"+existingUser.ID+"/storage", s3Payload("inst/users/reserved"), adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	res, raw = doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/settings/storage", map[string]any{
		"backend":    "local",
		"local_root": stagedRoot,
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
}

func TestInviteStorageRenewPendingExpiredAndPurged(t *testing.T) {
	t.Parallel()

	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "renew-s3-bucket", "renew-exp-bucket")
	modTime := time.Date(2026, 4, 5, 10, 0, 0, 0, time.UTC)
	s3.Put("renew-s3-bucket", "team/pending/hello.txt", []byte("pending renew s3"), modTime)
	s3.Put("renew-exp-bucket", "team/expired/hello.txt", []byte("expired renew s3"), modTime)

	ti := testutil.NewTestInstance(t, testutil.WithS3HTTPClient(s3.Client()))
	_, adminCookie := apiclient.SetupAdmin(t, ti, "admin@example.test", "admin", isolationPassword)
	const invitesPath = "/api/v1/admin/invites"
	const registerPath = "/api/v1/auth/register"

	localPendingDir := t.TempDir()
	apiclient.WriteFixtureFile(t, filepath.Join(localPendingDir, "pending-local.txt"), []byte("kept across renew"))
	localExpiredDir := t.TempDir()
	localPurgedDir := t.TempDir()

	makeS3Payload := func(bucket, prefix string) map[string]any {
		return map[string]any{
			"backend": "s3",
			"s3": map[string]any{
				"write":             true,
				"delete":            true,
				"endpoint":          s3.URL(),
				"region":            fakes3.TestRegion,
				"bucket":            bucket,
				"prefix":            prefix,
				"path_style":        true,
				"access_key_id":     fakes3.TestAccessKey,
				"secret_access_key": fakes3.TestSecretKey,
			},
		}
	}

	// Create pending Local and pending S3 invites.
	res, raw := doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email":   "renew-local@example.test",
		"storage": map[string]any{"backend": "local", "local_root": localPendingDir},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	origLocal := decodeIsolation[auth.CreatedInvite](t, raw)

	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email":   "renew-s3@example.test",
		"storage": makeS3Payload("renew-s3-bucket", "team/pending"),
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	origS3 := decodeIsolation[auth.CreatedInvite](t, raw)

	// Renewing custom-storage invite requires step-up.
	ti.Clock.Advance(16 * time.Minute)
	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath+"/"+origS3.ID+"/renew", nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusForbidden, "step_up_required")

	// Step up and renew pending Local + pending S3 invites without self-overlap.
	stepUpAccount(t, ti, adminCookie, isolationPassword)
	renewHeaders := sameOriginHeaders(ti)
	renewHeaders["Idempotency-Key"] = "22222222-2222-4222-8222-222222222201"
	res, rawRenewS3 := doJSONReq(t, ti, http.MethodPost, invitesPath+"/"+origS3.ID+"/renew", nil, adminCookie, renewHeaders)
	assertAccountStatus(t, res, rawRenewS3, http.StatusCreated, "")
	if bytes.Contains(rawRenewS3, []byte(fakes3.TestAccessKey)) || bytes.Contains(rawRenewS3, []byte(fakes3.TestSecretKey)) {
		t.Fatalf("renew leaked S3 credentials: %s", rawRenewS3)
	}
	renewedS3 := decodeIsolation[auth.CreatedInvite](t, rawRenewS3)
	if renewedS3.ID == origS3.ID || renewedS3.Storage.Backend != "s3" || renewedS3.Storage.S3 == nil ||
		renewedS3.Storage.S3.Bucket != "renew-s3-bucket" || renewedS3.Storage.S3.Prefix != "team/pending" ||
		!renewedS3.Storage.S3.Write || !renewedS3.Storage.S3.Delete {
		t.Fatalf("unexpected renewed S3 invite: %+v", renewedS3)
	}
	if countInviteStorageRows(t, ti, origS3.ID) != 0 || countInviteStorageRows(t, ti, renewedS3.ID) != 1 {
		t.Fatalf("old S3 invite row not moved cleanly: old=%d new=%d", countInviteStorageRows(t, ti, origS3.ID), countInviteStorageRows(t, ti, renewedS3.ID))
	}
	// Replay of /renew works with step-up, and is rejected once step-up expires.
	res, rawRenewReplay := doJSONReq(t, ti, http.MethodPost, invitesPath+"/"+origS3.ID+"/renew", nil, adminCookie, renewHeaders)
	if res.StatusCode != http.StatusCreated || !bytes.Equal(rawRenewS3, rawRenewReplay) {
		t.Fatalf("renew replay mismatch: status=%d", res.StatusCode)
	}
	ti.Clock.Advance(16 * time.Minute)
	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath+"/"+origS3.ID+"/renew", nil, adminCookie, renewHeaders)
	assertAccountStatus(t, res, raw, http.StatusForbidden, "step_up_required")

	stepUpAccount(t, ti, adminCookie, isolationPassword)
	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath+"/"+origLocal.ID+"/renew", nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	renewedLocal := decodeIsolation[auth.CreatedInvite](t, raw)
	if countInviteStorageRows(t, ti, origLocal.ID) != 0 || countInviteStorageRows(t, ti, renewedLocal.ID) != 1 {
		t.Fatalf("old local invite row not moved cleanly: old=%d new=%d", countInviteStorageRows(t, ti, origLocal.ID), countInviteStorageRows(t, ti, renewedLocal.ID))
	}

	// Redeem the renewed S3 invite to prove re-encrypted credentials decrypt cleanly under the new invite ID.
	renewedS3Token := linkToken(t, rawRenewS3, inviteBaseURL(ti))
	res, raw = doJSONReq(t, ti, http.MethodPost, registerPath, map[string]string{
		"invite_token": renewedS3Token,
		"username":     "reneweds3",
		"password":     isolationPassword,
	}, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	renewedS3User := decodeIsolation[auth.User](t, raw)
	waitS3SeedJobSucceeded(t, ti, renewedS3User.WorkspaceID)
	renewedS3Cookie := apiclient.Login(t, ti, "reneweds3", isolationPassword)
	waitDriveContainsNames(t, ti, renewedS3Cookie, "hello.txt", "Notes")

	// Create invites that we will let expire (one local, one S3, one to be pruned >7d).
	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email":   "exp-local@example.test",
		"storage": map[string]any{"backend": "local", "local_root": localExpiredDir},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	expLocal := decodeIsolation[auth.CreatedInvite](t, raw)

	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email":   "exp-s3@example.test",
		"storage": makeS3Payload("renew-exp-bucket", "team/expired"),
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	expS3 := decodeIsolation[auth.CreatedInvite](t, raw)

	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email":   "exp-purged@example.test",
		"storage": map[string]any{"backend": "local", "local_root": localPurgedDir},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	expPurged := decodeIsolation[auth.CreatedInvite](t, raw)

	// Advance 73 hours so all three expire (within the 7-day grace window).
	ti.Clock.Advance(73 * time.Hour)
	stepUpAccount(t, ti, adminCookie, isolationPassword)

	// If another invite takes expLocal's directory while expired, renewing expLocal fails with 409 workspace_storage_overlap.
	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email":   "squatter@example.test",
		"storage": map[string]any{"backend": "local", "local_root": localExpiredDir},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	squatter := decodeIsolation[auth.CreatedInvite](t, raw)

	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath+"/"+expLocal.ID+"/renew", nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusConflict, "workspace_storage_overlap")

	// Revoke squatter; now renewing expLocal re-verifies and succeeds.
	res, raw = doJSONReq(t, ti, http.MethodDelete, invitesPath+"/"+squatter.ID, nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath+"/"+expLocal.ID+"/renew", nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	renewedExpLocal := decodeIsolation[auth.CreatedInvite](t, raw)
	if countInviteStorageRows(t, ti, expLocal.ID) != 0 || countInviteStorageRows(t, ti, renewedExpLocal.ID) != 1 {
		t.Fatalf("expired local renew row cleanup failed: old=%d new=%d", countInviteStorageRows(t, ti, expLocal.ID), countInviteStorageRows(t, ti, renewedExpLocal.ID))
	}

	// Expired S3 invite: if S3 permissions break, /renew fails cleanly with 502; once restored, /renew succeeds.
	s3.SetListFail(http.StatusForbidden)
	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath+"/"+expS3.ID+"/renew", nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusBadGateway, "storage_connection_failed")

	s3.SetListFail(0)
	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath+"/"+expS3.ID+"/renew", nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	renewedExpS3 := decodeIsolation[auth.CreatedInvite](t, raw)
	if countInviteStorageRows(t, ti, expS3.ID) != 0 || countInviteStorageRows(t, ti, renewedExpS3.ID) != 1 {
		t.Fatalf("expired S3 renew row cleanup failed: old=%d new=%d", countInviteStorageRows(t, ti, expS3.ID), countInviteStorageRows(t, ti, renewedExpS3.ID))
	}

	// Advance >7 days past expPurged's expiry and run PruneExpiredAuthState -> renewing expPurged returns 409 invite_storage_purged.
	ti.Clock.Advance(7 * 24 * time.Hour)
	if _, err := ti.Instance.Auth().PruneExpiredAuthState(t.Context()); err != nil {
		t.Fatalf("PruneExpiredAuthState: %v", err)
	}
	if n := countInviteStorageRows(t, ti, expPurged.ID); n != 0 {
		t.Fatalf("expected expPurged storage row pruned after 7d, got %d", n)
	}
	// Re-login after 7+ day clock advance (session idle timeout).
	adminCookie = apiclient.Login(t, ti, "admin", isolationPassword)
	stepUpAccount(t, ti, adminCookie, isolationPassword)
	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath+"/"+expPurged.ID+"/renew", nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusConflict, "invite_storage_purged")
}

func TestInviteStorageRedemptionSuccessAndBrokenStorage(t *testing.T) {
	t.Parallel()

	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "redeem-s3-bucket", "broken-s3-bucket")
	modTime := time.Date(2026, 4, 6, 10, 0, 0, 0, time.UTC)
	s3.Put("redeem-s3-bucket", "users-custom/s3user/pre-s3.txt", []byte("s3 pre-existing"), modTime)
	s3.Put("broken-s3-bucket", "broken-prefix/secret-file.txt", []byte("broken s3"), modTime)

	ti := testutil.NewTestInstance(t, testutil.WithS3HTTPClient(s3.Client()))
	admin, adminCookie := apiclient.SetupAdmin(t, ti, "admin@example.test", "admin", isolationPassword)
	const invitesPath = "/api/v1/admin/invites"
	const registerPath = "/api/v1/auth/register"

	usersDir := filepath.Dir(ti.WorkspaceStoragePath(t, admin.WorkspaceID))

	// 1. Local invite redemption: pre-existing files indexed, no users/<slug> dir, assignment deleted.
	localDir := t.TempDir()
	apiclient.WriteFixtureFile(t, filepath.Join(localDir, "invite-preexisting.txt"), []byte("local invite bytes"))
	localCanonical, err := filepath.EvalSymlinks(localDir)
	if err != nil {
		t.Fatal(err)
	}
	res, rawLocalInv := doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email":   "localredeem@example.test",
		"storage": map[string]any{"backend": "local", "local_root": localDir},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, rawLocalInv, http.StatusCreated, "")
	localInv := decodeIsolation[auth.CreatedInvite](t, rawLocalInv)
	localToken := linkToken(t, rawLocalInv, inviteBaseURL(ti))

	res, raw := doJSONReq(t, ti, http.MethodPost, registerPath, map[string]string{
		"invite_token": localToken,
		"username":     "localredeem",
		"password":     isolationPassword,
	}, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	localUser := decodeIsolation[auth.User](t, raw)

	if countInviteStorageRows(t, ti, localInv.ID) != 0 {
		t.Fatal("expected invite_storage_assignments row deleted upon local redemption")
	}
	if _, statErr := os.Stat(filepath.Join(usersDir, "localredeem")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected users/localredeem NOT to exist, stat err = %v", statErr)
	}
	res, raw = doJSONReq(t, ti, http.MethodGet, adminUserPath+"/"+localUser.ID+"/storage", nil, adminCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	localStorageView := decodeIsolation[drive.WorkspaceStorage](t, raw)
	if localStorageView.Backend != drive.StorageBackendLocal || localStorageView.LocalRoot != localCanonical {
		t.Fatalf("unexpected redeemed local storage view: %+v", localStorageView)
	}
	localCookie := apiclient.Login(t, ti, "localredeem", isolationPassword)
	waitDriveContainsNames(t, ti, localCookie, "invite-preexisting.txt", "Notes")

	// 2. S3 invite redemption (Read+Write+Delete): pre-existing object + Notes/ seeded, re-encrypted under User DEK.
	res, rawS3Inv := doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email": "s3redeem@example.test",
		"storage": map[string]any{
			"backend": "s3",
			"s3": map[string]any{
				"write":             true,
				"delete":            true,
				"endpoint":          s3.URL(),
				"region":            fakes3.TestRegion,
				"bucket":            "redeem-s3-bucket",
				"prefix":            "users-custom/s3user",
				"path_style":        true,
				"access_key_id":     fakes3.TestAccessKey,
				"secret_access_key": fakes3.TestSecretKey,
			},
		},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, rawS3Inv, http.StatusCreated, "")
	s3Inv := decodeIsolation[auth.CreatedInvite](t, rawS3Inv)
	s3Token := linkToken(t, rawS3Inv, inviteBaseURL(ti))

	res, raw = doJSONReq(t, ti, http.MethodPost, registerPath, map[string]string{
		"invite_token": s3Token,
		"username":     "s3redeem",
		"password":     isolationPassword,
	}, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	s3User := decodeIsolation[auth.User](t, raw)

	if countInviteStorageRows(t, ti, s3Inv.ID) != 0 {
		t.Fatal("expected invite_storage_assignments row deleted upon S3 redemption")
	}
	waitS3SeedJobSucceeded(t, ti, s3User.WorkspaceID)
	s3Cookie := apiclient.Login(t, ti, "s3redeem", isolationPassword)
	waitDriveContainsNames(t, ti, s3Cookie, "pre-s3.txt", "Notes")

	// 3. Broken Local storage at redemption: 503 storage_unavailable, zero path leak, invite NOT consumed!
	brokenLocalBase := t.TempDir()
	brokenLocalDir := filepath.Join(brokenLocalBase, "secret-server-local-path")
	if err := os.MkdirAll(brokenLocalDir, 0o750); err != nil {
		t.Fatal(err)
	}
	res, rawBrokenLocal := doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email":   "brokenlocal@example.test",
		"storage": map[string]any{"backend": "local", "local_root": brokenLocalDir},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, rawBrokenLocal, http.StatusCreated, "")
	brokenLocalInv := decodeIsolation[auth.CreatedInvite](t, rawBrokenLocal)
	brokenLocalToken := linkToken(t, rawBrokenLocal, inviteBaseURL(ti))

	if err := os.RemoveAll(brokenLocalDir); err != nil {
		t.Fatal(err)
	}
	const wantSafeMsg = "Your workspace storage could not be prepared. Ask your administrator for help."
	res, raw = doJSONReq(t, ti, http.MethodPost, registerPath, map[string]string{
		"invite_token": brokenLocalToken,
		"username":     "brokenlocal",
		"password":     isolationPassword,
	}, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusServiceUnavailable, "storage_unavailable")
	if !bytes.Contains(raw, []byte(wantSafeMsg)) {
		t.Fatalf("expected safe message %q, got %s", wantSafeMsg, raw)
	}
	if bytes.Contains(raw, []byte("secret-server-local-path")) || bytes.Contains(raw, []byte(brokenLocalBase)) {
		t.Fatalf("503 response leaked server path: %s", raw)
	}
	// Invite MUST NOT be consumed; restoring the directory allows redemption with the same token!
	invRow, err := ti.DB.Queries().GetInviteByID(t.Context(), brokenLocalInv.ID)
	if err != nil || invRow.UsedAt.Valid {
		t.Fatalf("broken local redemption consumed invite: %+v err=%v", invRow, err)
	}
	if err := os.MkdirAll(brokenLocalDir, 0o750); err != nil {
		t.Fatal(err)
	}
	res, raw = doJSONReq(t, ti, http.MethodPost, registerPath, map[string]string{
		"invite_token": brokenLocalToken,
		"username":     "brokenlocal",
		"password":     isolationPassword,
	}, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusCreated, "")

	// 4. Broken S3 storage at redemption (bucket access denied + corrupted ciphertext):
	//    503 storage_unavailable, zero bucket/endpoint/credential leak, invite NOT consumed!
	res, rawBrokenS3 := doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
		"email": "brokens3@example.test",
		"storage": map[string]any{
			"backend": "s3",
			"s3": map[string]any{
				"write":             true,
				"delete":            false,
				"endpoint":          s3.URL(),
				"region":            fakes3.TestRegion,
				"bucket":            "broken-s3-bucket",
				"prefix":            "broken-prefix",
				"path_style":        true,
				"access_key_id":     fakes3.TestAccessKey,
				"secret_access_key": fakes3.TestSecretKey,
			},
		},
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, rawBrokenS3, http.StatusCreated, "")
	brokenS3Inv := decodeIsolation[auth.CreatedInvite](t, rawBrokenS3)
	brokenS3Token := linkToken(t, rawBrokenS3, inviteBaseURL(ti))

	s3.FailWrite("PUT", "broken-prefix/.outpost/conditional-write", http.StatusForbidden)
	res, raw = doJSONReq(t, ti, http.MethodPost, registerPath, map[string]string{
		"invite_token": brokenS3Token,
		"username":     "brokens3",
		"password":     isolationPassword,
	}, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusServiceUnavailable, "storage_unavailable")
	if !bytes.Contains(raw, []byte(wantSafeMsg)) {
		t.Fatalf("expected safe message %q, got %s", wantSafeMsg, raw)
	}
	for _, secret := range []string{"broken-s3-bucket", "broken-prefix", s3.URL(), fakes3.TestAccessKey, fakes3.TestSecretKey} {
		if bytes.Contains(raw, []byte(secret)) {
			t.Fatalf("503 response leaked %q: %s", secret, raw)
		}
	}
	invRow, err = ti.DB.Queries().GetInviteByID(t.Context(), brokenS3Inv.ID)
	if err != nil || invRow.UsedAt.Valid {
		t.Fatalf("broken S3 redemption consumed invite: %+v err=%v", invRow, err)
	}
	s3.FailWrite("PUT", "broken-prefix/.outpost/conditional-write", 0)

	// Corrupt stored S3 ciphertext and verify redemption fails with safe 503 without consuming invite.
	if _, err := ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE invite_storage_assignments SET s3_secret_access_key_enc = ? WHERE invite_id = ?`,
		[]byte("corrupted-ciphertext"), brokenS3Inv.ID,
	); err != nil {
		t.Fatal(err)
	}
	res, raw = doJSONReq(t, ti, http.MethodPost, registerPath, map[string]string{
		"invite_token": brokenS3Token,
		"username":     "brokens3",
		"password":     isolationPassword,
	}, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusServiceUnavailable, "storage_unavailable")
	invRow, err = ti.DB.Queries().GetInviteByID(t.Context(), brokenS3Inv.ID)
	if err != nil || invRow.UsedAt.Valid {
		t.Fatalf("corrupt ciphertext redemption consumed invite: %+v err=%v", invRow, err)
	}

	// 5. Restart persistence for redeemed local & S3 workspaces.
	if err := ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	reopened := testutil.NewTestInstance(t,
		testutil.WithDataDir(ti.DataDir),
		testutil.WithS3HTTPClient(s3.Client()),
	)
	reopenedS3Cookie := apiclient.Login(t, reopened, "s3redeem", isolationPassword)
	waitDriveContainsNames(t, reopened, reopenedS3Cookie, "pre-s3.txt", "Notes")
	reopenedLocalCookie := apiclient.Login(t, reopened, "localredeem", isolationPassword)
	waitDriveContainsNames(t, reopened, reopenedLocalCookie, "invite-preexisting.txt", "Notes")
}

func TestInviteStorageCiphertextCleanupPaths(t *testing.T) {
	t.Parallel()

	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "cleanup-bucket")
	ti := testutil.NewTestInstance(t, testutil.WithS3HTTPClient(s3.Client()))
	_, adminCookie := apiclient.SetupAdmin(t, ti, "admin@example.test", "admin", isolationPassword)
	const invitesPath = "/api/v1/admin/invites"
	const registerPath = "/api/v1/auth/register"

	createS3Invite := func(email, prefix string) (auth.CreatedInvite, []byte) {
		t.Helper()
		res, raw := doJSONReq(t, ti, http.MethodPost, invitesPath, map[string]any{
			"email": email,
			"storage": map[string]any{
				"backend": "s3",
				"s3": map[string]any{
					"write":             true,
					"delete":            false,
					"endpoint":          s3.URL(),
					"region":            fakes3.TestRegion,
					"bucket":            "cleanup-bucket",
					"prefix":            prefix,
					"path_style":        true,
					"access_key_id":     fakes3.TestAccessKey,
					"secret_access_key": fakes3.TestSecretKey,
				},
			},
		}, adminCookie, sameOriginHeaders(ti))
		assertAccountStatus(t, res, raw, http.StatusCreated, "")
		inv := decodeIsolation[auth.CreatedInvite](t, raw)
		if countInviteStorageRows(t, ti, inv.ID) != 1 {
			t.Fatalf("expected 1 invite_storage_assignments row for %s", inv.ID)
		}
		return inv, raw
	}

	// Path 1: RevokeInvite deletes invite_storage_assignments explicitly.
	revokedInv, _ := createS3Invite("cleanup-revoke@example.test", "p-revoke")
	res, raw := doJSONReq(t, ti, http.MethodDelete, invitesPath+"/"+revokedInv.ID, nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	if n := countInviteStorageRows(t, ti, revokedInv.ID); n != 0 {
		t.Fatalf("RevokeInvite left %d invite_storage_assignments rows", n)
	}

	// Path 2: /renew deletes old invite's invite_storage_assignments row.
	renewOld, _ := createS3Invite("cleanup-renew@example.test", "p-renew")
	res, raw = doJSONReq(t, ti, http.MethodPost, invitesPath+"/"+renewOld.ID+"/renew", nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	renewNew := decodeIsolation[auth.CreatedInvite](t, raw)
	if countInviteStorageRows(t, ti, renewOld.ID) != 0 || countInviteStorageRows(t, ti, renewNew.ID) != 1 {
		t.Fatalf("/renew cleanup mismatch: old=%d new=%d", countInviteStorageRows(t, ti, renewOld.ID), countInviteStorageRows(t, ti, renewNew.ID))
	}

	// Path 3: RegisterUser (redeem) deletes invite_storage_assignments in the same tx.
	redeemInv, rawRedeem := createS3Invite("cleanup-redeem@example.test", "p-redeem")
	redeemToken := linkToken(t, rawRedeem, inviteBaseURL(ti))
	res, raw = doJSONReq(t, ti, http.MethodPost, registerPath, map[string]string{
		"invite_token": redeemToken,
		"username":     "cleanupredeem",
		"password":     isolationPassword,
	}, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	if n := countInviteStorageRows(t, ti, redeemInv.ID); n != 0 {
		t.Fatalf("RegisterUser left %d invite_storage_assignments rows", n)
	}

	// Path 4: DeleteAccount deletes any invite_storage_assignments rows for that User's invites.
	delInv, _ := createS3Invite("cleanup-delete@example.test", "p-delete")
	// Create the user directly with the same email (different storage) so an expired/stale invite row exists for that email.
	ti.Clock.Advance(73 * time.Hour)
	adminCookie = apiclient.Login(t, ti, "admin", isolationPassword)
	stepUpAccount(t, ti, adminCookie, isolationPassword)
	res, raw = doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
		"email":    "cleanup-delete@example.test",
		"username": "cleanupdelete",
		"password": isolationPassword,
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	delUser := decodeIsolation[auth.User](t, raw)
	if countInviteStorageRows(t, ti, delInv.ID) != 1 {
		t.Fatalf("expected expired invite storage row still present before DeleteAccount")
	}
	res, raw = doJSONReq(t, ti, http.MethodDelete, adminUserPath+"/"+delUser.ID, nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	if n := countInviteStorageRows(t, ti, delInv.ID); n != 0 {
		t.Fatalf("DeleteAccount left %d invite_storage_assignments rows", n)
	}

	// Path 5: PruneExpiredAuthState keeps expired invite rows within 7d and deletes them past 7d.
	pruneInv, _ := createS3Invite("cleanup-prune@example.test", "p-prune")
	// Expire (72h) + 6 days -> still within 7-day grace window; must be KEPT.
	ti.Clock.Advance(72*time.Hour + 6*24*time.Hour)
	if _, err := ti.Instance.Auth().PruneExpiredAuthState(t.Context()); err != nil {
		t.Fatalf("PruneExpiredAuthState(6d): %v", err)
	}
	if n := countInviteStorageRows(t, ti, pruneInv.ID); n != 1 {
		t.Fatalf("PruneExpiredAuthState prematurely deleted row at 6d past expiry (got %d)", n)
	}
	// Advance 1 day + 1 minute (>7d past expiry) -> must be DELETED.
	ti.Clock.Advance(24*time.Hour + time.Minute)
	if _, err := ti.Instance.Auth().PruneExpiredAuthState(t.Context()); err != nil {
		t.Fatalf("PruneExpiredAuthState(>7d): %v", err)
	}
	if n := countInviteStorageRows(t, ti, pruneInv.ID); n != 0 {
		t.Fatalf("PruneExpiredAuthState failed to delete row >7d past expiry (got %d)", n)
	}

	// Verify GET /admin/invites still preserves the historical storage backend ("s3")
	// without exposing assignment details once revoked/redeemed/pruned.
	adminCookie = apiclient.Login(t, ti, "admin", isolationPassword)
	res, rawList := doJSONReq(t, ti, http.MethodGet, invitesPath, nil, adminCookie, nil)
	assertAccountStatus(t, res, rawList, http.StatusOK, "")
	var listPage struct {
		Items []auth.Invite `json:"items"`
	}
	if err := json.Unmarshal(rawList, &listPage); err != nil {
		t.Fatalf("decode invite list: %v", err)
	}
	byID := make(map[string]auth.Invite, len(listPage.Items))
	for _, it := range listPage.Items {
		byID[it.ID] = it
	}
	for _, id := range []string{revokedInv.ID, renewOld.ID, redeemInv.ID, pruneInv.ID} {
		got, ok := byID[id]
		if !ok {
			t.Fatalf("missing invite %s in list", id)
		}
		if got.Storage.Backend != "s3" || got.Storage.S3 != nil || got.Storage.LocalRoot != "" {
			t.Fatalf("cleaned-up S3 invite %s storage = %+v, want backend=s3 with omitted details", id, got.Storage)
		}
	}
}
