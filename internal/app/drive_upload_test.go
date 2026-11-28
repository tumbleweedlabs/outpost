package app_test

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const driveUploadPath = driveItemsPath + "/upload"

func uploadURL(parent, name, policy string) string {
	return driveUploadPath + "?" + (url.Values{"name": {name}, "parent_id": {parent}, "collision": {policy}}).Encode()
}

func uploadBytes(t *testing.T, ti *testutil.TestInstance, path string, content []byte, cookie *http.Cookie, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	return doJSONReq(t, ti, http.MethodPost, path, rawRequestBody{"application/octet-stream", content}, cookie, headers)
}

func successfulUpload(t *testing.T, f isolationFixture, parent, name string, content []byte, headers map[string]string) drive.UploadResult {
	t.Helper()
	if headers == nil {
		headers = sameOriginHeaders(f.ti)
	}
	res, raw := uploadBytes(t, f.ti, uploadURL(parent, name, ""), content, f.aliceCookie, headers)
	want := http.StatusCreated
	if headers["If-Match"] != "" {
		want = http.StatusOK
	}
	assertAccountStatus(t, res, raw, want, "")
	result := decodeIsolation[drive.UploadResult](t, raw)
	if result.ID == "" || result.ETag == "" || result.ETag != res.Header.Get("ETag") || result.Kind != "file" || result.SizeBytes != int64(len(content)) {
		t.Fatalf("invalid upload result: %+v, header ETag %q", result, res.Header.Get("ETag"))
	}
	return result
}

type uploadResponse struct {
	response *http.Response
	body     []byte
	err      error
}

func doUploadRequest(ti *testutil.TestInstance, req *http.Request) uploadResponse {
	res, err := ti.Client.Do(req)
	if err != nil {
		return uploadResponse{err: err}
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	return uploadResponse{response: res, body: body, err: err}
}

func newUploadRequest(t *testing.T, ti *testutil.TestInstance, path string, body io.Reader, cookie *http.Cookie, headers map[string]string) *http.Request {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, ti.URL+path, body)
	if err != nil {
		t.Fatal(err)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	return req
}

func driveUploadEventually(t *testing.T, desc string, test func() bool) {
	t.Helper()
	deadline := time.Now().Add(6 * time.Second)
	for {
		if test() {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal(desc)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestDriveUploadStagesPrivatelyUntilComplete(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	folder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	staging := filepath.Join(f.ti.DataDir, "uploads")
	if info, err := os.Stat(staging); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("expected a private staging directory, got %v, %v", info, err)
	}
	path := uploadURL(folder.ID, "private.txt", "")
	before := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)

	for _, abort := range []bool{true, false} {
		reader, writer := io.Pipe()
		t.Cleanup(func() { _ = writer.Close() })
		req := newUploadRequest(t, f.ti, path, reader, f.aliceCookie, sameOriginHeaders(f.ti))
		done := make(chan uploadResponse, 1)
		go func() { done <- doUploadRequest(f.ti, req) }()
		if _, err := writer.Write([]byte("first ")); err != nil {
			t.Fatal(err)
		}
		driveUploadEventually(t, "partial upload was not staged", func() bool {
			entries, err := os.ReadDir(staging)
			if err != nil || len(entries) != 1 {
				return false
			}
			info, err := entries[0].Info()
			return err == nil && info.Size() == 6
		})
		if files, err := os.ReadDir(filepath.Join(root, "Files")); err != nil || len(files) != 0 {
			t.Fatalf("incomplete upload reached the Workspace: %v, %v", files, err)
		}
		if items := listDrive(t, f.ti, f.aliceCookie, "?parent_id="+folder.ID).Items; len(items) != 0 {
			t.Fatalf("incomplete upload was indexed: %+v", items)
		}
		if changes := driveChangesSince(t, f, before); len(changes) != 0 {
			t.Fatalf("incomplete upload emitted change records: %+v", changes)
		}

		if abort {
			_ = writer.CloseWithError(context.Canceled)
			if result := <-done; result.err == nil {
				t.Fatalf("interrupted stream unexpectedly returned HTTP %d", result.response.StatusCode)
			}
		} else {
			if _, err := writer.Write([]byte("second")); err != nil {
				t.Fatal(err)
			}
			_ = writer.Close()
			result := <-done
			if result.err != nil {
				t.Fatal(result.err)
			}
			assertAccountStatus(t, result.response, result.body, http.StatusCreated, "")
		}
		driveUploadEventually(t, "upload did not remove its private stage", func() bool {
			entries, err := os.ReadDir(staging)
			return err == nil && len(entries) == 0
		})
	}
	assertDriveBytes(t, filepath.Join(root, "Files", "private.txt"), []byte("first second"))
	visible := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+folder.ID).Items, "private.txt")
	if changes := driveChangesSince(t, f, before); len(changes) != 1 || changes[0].ResourceID != visible.ID {
		t.Fatalf("expected one indexed create, got %+v", changes)
	}
}

func TestDriveUploadLiveCollisionAndVersion(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	folder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	target := filepath.Join(root, "Files", "Café.txt")
	initial := successfulUpload(t, f, folder.ID, "Café.txt", []byte("before"), nil)
	path := uploadURL(folder.ID, "CAFE\u0301.txt", "")
	headers := sameOriginHeaders(f.ti)
	resp, body := uploadBytes(t, f.ti, path, []byte("upload"), f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusConflict, "already_exists")
	collision := decodeIsolation[struct {
		ETag string `json:"etag"`
		Name string `json:"existing_name"`
	}](t, body)
	if collision.ETag != initial.ETag || collision.Name != initial.Name || resp.Header.Get("ETag") != initial.ETag {
		t.Fatalf("collision did not describe the current file: %+v", collision)
	}
	resp, body = uploadBytes(t, f.ti, uploadURL(folder.ID, initial.Name, "replace"), []byte("upload"), f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusPreconditionRequired, "if_match_required")

	info, err := os.Stat(target)
	if err != nil {
		t.Fatal(err)
	}
	headers["If-Match"] = initial.ETag
	reader, writer := io.Pipe()
	t.Cleanup(func() { _ = writer.Close() })
	req := newUploadRequest(t, f.ti, path, reader, f.aliceCookie, headers)
	done := make(chan uploadResponse, 1)
	go func() { done <- doUploadRequest(f.ti, req) }()
	if _, err := writer.Write([]byte("up")); err != nil {
		t.Fatal(err)
	}
	driveUploadEventually(t, "conditional upload did not start staging", func() bool {
		entries, err := os.ReadDir(filepath.Join(f.ti.DataDir, "uploads"))
		return err == nil && len(entries) == 1
	})
	// Same path, inode, size and mtime. Exercise the live ctime check even
	// when the replacement began first and no watch event updated the index.
	driveFixtureFile(t, target, []byte("edited"))
	if err := os.Chtimes(target, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Write([]byte("load")); err != nil {
		t.Fatal(err)
	}
	_ = writer.Close()
	result := <-done
	if result.err != nil {
		t.Fatal(result.err)
	}
	resp, body = result.response, result.body
	assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")
	fresh := resp.Header.Get("ETag")
	if fresh == "" || fresh == initial.ETag ||
		decodeIsolation[map[string]any](t, body)["etag"] != fresh || decodeIsolation[map[string]any](t, body)["updated_at"] == nil {
		t.Fatalf("stale response did not carry the live version: %s", body)
	}
	assertDriveBytes(t, target, []byte("edited"))

	// Record the external edit before measuring events from the replacement.
	if err := f.ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	headers["If-Match"] = fresh
	before := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	replacement := successfulUpload(t, f, folder.ID, "CAFE\u0301.txt", []byte("upload"), headers)
	if replacement.ID != initial.ID || replacement.Name != initial.Name || replacement.ETag == fresh {
		t.Fatalf("replace failed to preserve identity and issue a new version: before=%+v after=%+v", initial, replacement)
	}
	assertDriveBytes(t, target, []byte("upload"))
	if err := f.ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	if changes := driveChangesSince(t, f, before); len(changes) != 1 || changes[0].ResourceID != initial.ID || changes[0].Op != "upsert" {
		t.Fatalf("replace should produce one upsert, including after a sweep: %+v", changes)
	}

	// A directory collision is safe to keep alongside, but has no replace token.
	resp, body = uploadBytes(t, f.ti, uploadURL("", "Files", ""), []byte("upload"), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusConflict, "already_exists")
	if resp.Header.Get("ETag") != "" {
		t.Fatal("folder collision exposed a replacement token")
	}
}

func TestDriveUploadConcurrentRetriesAndReplace(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	folder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	initial := successfulUpload(t, f, folder.ID, "Report.txt", []byte("original"), nil)
	keepBoth := uploadURL(folder.ID, "Report.txt", "keep_both")
	key := uuid.NewString()
	before := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)

	concurrent := func(paths []string, payloads []string, extra []map[string]string) []uploadResponse {
		t.Helper()
		responses := make(chan uploadResponse, len(paths))
		start := make(chan struct{})
		for i, path := range paths {
			headers := sameOriginHeaders(f.ti)
			for key, value := range extra[i] {
				headers[key] = value
			}
			req := newUploadRequest(t, f.ti, path, strings.NewReader(payloads[i]), f.aliceCookie, headers)
			go func() {
				<-start
				responses <- doUploadRequest(f.ti, req)
			}()
		}
		close(start)
		var collected []uploadResponse
		for range paths {
			result := <-responses
			if result.err != nil {
				t.Fatal(result.err)
			}
			collected = append(collected, result)
		}
		return collected
	}

	results := concurrent([]string{keepBoth, keepBoth, keepBoth}, []string{"second", "second", "third"},
		[]map[string]string{{"Idempotency-Key": key}, {"Idempotency-Key": key}, {"Idempotency-Key": uuid.NewString()}})
	byName := map[string]string{}
	for _, actual := range results {
		assertAccountStatus(t, actual.response, actual.body, http.StatusCreated, "")
		result := decodeIsolation[drive.UploadResult](t, actual.body)
		contents, err := os.ReadFile(filepath.Join(root, "Files", result.Name))
		if err != nil {
			t.Fatal(err)
		}
		payload := string(contents)
		if first, ok := byName[payload]; ok && first != string(actual.body) {
			t.Fatalf("same key did not replay the first response: %s and %s", first, actual.body)
		}
		byName[payload] = string(actual.body)
		if result.Name != "Report (1).txt" && result.Name != "Report (2).txt" {
			t.Fatalf("unexpected candidate: %+v", result)
		}
	}
	if len(byName) != 2 || len(driveChangesSince(t, f, before)) != 2 {
		t.Fatalf("retry created extra entries: %+v", byName)
	}
	headers := sameOriginHeaders(f.ti)
	headers["Idempotency-Key"] = key
	for _, check := range []struct{ path, content string }{
		{keepBoth, "changed body"}, {uploadURL(folder.ID, "A different name.txt", "keep_both"), "second"},
	} {
		resp, body := uploadBytes(t, f.ti, check.path, []byte(check.content), f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "idempotency_key_reused")
	}
	bob := successfulUploadInOtherWorkspace(t, f, key)
	if bob.ID == decodeIsolation[drive.UploadResult](t, []byte(byName["second"])).ID {
		t.Fatal("retry record crossed the Workspace boundary")
	}
	restartedDir := f.ti.DataDir
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.ti = testutil.NewTestInstance(t, testutil.WithDataDir(restartedDir))
	listDrive(t, f.ti, f.aliceCookie, "?parent_id="+folder.ID)
	headers = sameOriginHeaders(f.ti)
	headers["Idempotency-Key"] = key
	resp, body := uploadBytes(t, f.ti, keepBoth, []byte("second"), f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	if !bytes.Equal(body, []byte(byName["second"])) {
		t.Fatalf("idempotency result did not survive restart: %s", body)
	}

	replace := uploadURL(folder.ID, initial.Name, "replace")
	results = concurrent([]string{replace, replace}, []string{"first writer", "second writer"},
		[]map[string]string{{"If-Match": initial.ETag}, {"If-Match": initial.ETag}})
	if results[0].response.StatusCode == http.StatusPreconditionFailed {
		results[0], results[1] = results[1], results[0]
	}
	assertAccountStatus(t, results[0].response, results[0].body, http.StatusOK, "")
	assertAccountStatus(t, results[1].response, results[1].body, http.StatusPreconditionFailed, "version_conflict")
	winner := decodeIsolation[drive.UploadResult](t, results[0].body)
	if winner.ID != initial.ID || results[1].response.Header.Get("ETag") != winner.ETag {
		t.Fatalf("concurrent Replace lost the live identity/version: %+v", winner)
	}
	got, err := os.ReadFile(filepath.Join(root, "Files", initial.Name))
	if err != nil || int64(len(got)) != winner.SizeBytes ||
		string(got) != "first writer" && string(got) != "second writer" {
		t.Fatalf("unexpected winning bytes: %q, %v", got, err)
	}
}

func successfulUploadInOtherWorkspace(t *testing.T, f isolationFixture, key string) drive.UploadResult {
	t.Helper()
	folder := driveItemNamed(t, listDrive(t, f.ti, f.bobCookie, "").Items, "Notes")
	headers := sameOriginHeaders(f.ti)
	headers["Idempotency-Key"] = key
	resp, body := uploadBytes(t, f.ti, uploadURL(folder.ID, "Report.txt", "keep_both"), []byte("second"), f.bobCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	return decodeIsolation[drive.UploadResult](t, body)
}

func TestDriveUploadScopesAndLimits(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	capabilityResponse, capabilityBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/capabilities", nil, f.aliceCookie, nil)
	assertAccountStatus(t, capabilityResponse, capabilityBody, http.StatusOK, "")
	capability := decodeIsolation[struct {
		Features struct{ Uploads bool }
		Limits   struct {
			MaxSimpleUploadBytes int64 `json:"max_simple_upload_bytes"`
		}
	}](t, capabilityBody)
	if !capability.Features.Uploads || capability.Limits.MaxSimpleUploadBytes != drive.MaxSimpleUploadBytes {
		t.Fatalf("invalid upload capability: %s", capabilityBody)
	}
	path := uploadURL("", "limit.txt", "")
	headers := sameOriginHeaders(f.ti)
	for _, length := range []int64{drive.MaxSimpleUploadBytes + 1, drive.MaxSimpleUploadBytes} {
		// Unknown Content-Length exercises the limit inside the streamed reader.
		req := newUploadRequest(t, f.ti, path, io.LimitReader(zeroUploadReader{}, length), f.aliceCookie, headers)
		result := doUploadRequest(f.ti, req)
		if result.err != nil {
			t.Fatal(result.err)
		}
		if length > drive.MaxSimpleUploadBytes {
			assertAccountStatus(t, result.response, result.body, http.StatusRequestEntityTooLarge, "body_too_large")
		} else {
			assertAccountStatus(t, result.response, result.body, http.StatusCreated, "")
			if got := decodeIsolation[drive.UploadResult](t, result.body).SizeBytes; got != length {
				t.Fatalf("threshold upload reported %d bytes, want %d", got, length)
			}
		}
	}

	bobReadStatus, bobRead := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.bobCookie, "workspace:read"))
	bobWriteStatus, bobWrite := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.bobCookie, "workspace:read workspace:write"))
	if bobReadStatus != http.StatusOK || bobWriteStatus != http.StatusOK || bobRead.Access == "" || bobWrite.Access == "" {
		t.Fatal("could not issue scoped OAuth credentials")
	}
	aliceFiles := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	bobFiles := driveItemNamed(t, listDrive(t, f.ti, f.bobCookie, "").Items, "Notes")
	for _, check := range []struct {
		parent, token string
		status        int
		code          string
	}{
		{bobFiles.ID, bobRead.Access, http.StatusForbidden, "insufficient_scope"},
		{aliceFiles.ID, bobWrite.Access, http.StatusNotFound, "not_found"},
		{bobFiles.ID, bobWrite.Access, http.StatusCreated, ""},
	} {
		res, raw := uploadBytes(t, f.ti, uploadURL(check.parent, "OAuth.txt", ""), []byte("data"), nil, bearer(check.token))
		assertAccountStatus(t, res, raw, check.status, check.code)
	}
}

type zeroUploadReader struct{}

func (zeroUploadReader) Read(p []byte) (int, error) {
	clear(p)
	return len(p), nil
}

func TestDriveUploadStartupReapsAbandonedStages(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	marker, err := os.ReadFile(filepath.Join(f.ti.DataDir, "storage", ".outpost-storage-id"))
	if err != nil {
		t.Fatal(err)
	}
	stage := ".outpost.upload." + strings.TrimSpace(string(marker)) + "." + uuid.NewString() + ".tmp"
	var owned, unrelated []string
	for _, dir := range []string{filepath.Join(f.ti.DataDir, "uploads"), filepath.Join(root, "Files")} {
		owned = append(owned, filepath.Join(dir, stage))
		unrelated = append(unrelated, filepath.Join(dir, ".outpost.upload."+uuid.NewString()+"."+uuid.NewString()+".tmp"))
	}
	for _, name := range append(owned, unrelated...) {
		driveFixtureFile(t, name, []byte("stage"))
	}
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	restarted := testutil.NewTestInstance(t, testutil.WithDataDir(f.ti.DataDir))
	driveItemNamed(t, listDrive(t, restarted, f.aliceCookie, "").Items, "Files")
	for _, name := range owned {
		if _, err := os.Lstat(name); !os.IsNotExist(err) {
			t.Fatalf("abandoned stage remains at %s: %v", name, err)
		}
	}
	for _, name := range unrelated {
		assertDriveBytes(t, name, []byte("stage"))
	}
}

func TestDriveUploadEmitsOneChangeWithLiveWatch(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	status := func() (string, time.Time) {
		t.Helper()
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/drive/watch", nil, f.aliceCookie, nil)
		if resp.StatusCode == http.StatusNotFound {
			t.Skip("Drive watcher is not available on this branch")
		}
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		result := decodeIsolation[struct {
			Mode        string
			State       string
			LastChecked time.Time `json:"last_checked"`
		}](t, raw)
		if result.State == "ready" && result.Mode == "polling" {
			t.Skip("filesystem watching is unavailable in this test environment")
		}
		if result.State != "ready" {
			return result.Mode, time.Time{}
		}
		return result.Mode, result.LastChecked
	}
	var checked time.Time
	driveUploadEventually(t, "watcher did not become ready", func() bool {
		_, checked = status()
		return !checked.IsZero()
	})

	folder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	name := "Watched upload.txt"
	var upload drive.UploadResult
	for _, replace := range []bool{false, true} {
		before := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
		headers := sameOriginHeaders(f.ti)
		if replace {
			headers["If-Match"] = upload.ETag
		}
		upload = successfulUpload(t, f, folder.ID, name, []byte(fmt.Sprintf("replace=%t", replace)), headers)
		driveUploadEventually(t, "watcher did not observe upload", func() bool {
			_, after := status()
			if after.After(checked) {
				checked = after
				return true
			}
			return false
		})
		if changes := driveChangesSince(t, f, before); len(changes) != 1 || changes[0].ResourceID != upload.ID || changes[0].Op != "upsert" {
			t.Fatalf("watcher echoed upload replace=%t: %+v", replace, changes)
		}
	}

	before := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	driveFixtureFile(t, filepath.Join(root, "Files", name), []byte("external edit"))
	driveUploadEventually(t, "watcher suppressed a later external edit", func() bool {
		changes := driveChangesSince(t, f, before)
		return len(changes) == 1 && changes[0].ResourceID == upload.ID
	})
}
