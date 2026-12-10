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
