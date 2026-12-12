package drive_test

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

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

func TestDriveUploadStagesPrivatelyUntilComplete(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	folder := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	staging := filepath.Join(f.TI.DataDir, "uploads")
	if info, err := os.Stat(staging); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("expected a private staging directory, got %v, %v", info, err)
	}
	path := uploadURL(folder.ID, "private.txt", "")
	before := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)

	for _, abort := range []bool{true, false} {
		reader, writer := io.Pipe()
		t.Cleanup(func() { _ = writer.Close() })
		req := newUploadRequest(t, f.TI, path, reader, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		done := make(chan uploadResponse, 1)
		go func() { done <- doUploadRequest(f.TI, req) }()
		if _, err := writer.Write([]byte("first ")); err != nil {
			t.Fatal(err)
		}
		eventuallyDrive(t, "partial upload was not staged", func() bool {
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
		if items := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+folder.ID).Items; len(items) != 0 {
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
			apiclient.AssertStatus(t, result.response, result.body, http.StatusCreated, "")
		}
		eventuallyDrive(t, "upload did not remove its private stage", func() bool {
			entries, err := os.ReadDir(staging)
			return err == nil && len(entries) == 0
		})
	}
	apiclient.AssertFileBytes(t, filepath.Join(root, "Files", "private.txt"), []byte("first second"))
	visible := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+folder.ID).Items, "private.txt")
	if changes := driveChangesSince(t, f, before); len(changes) != 1 || changes[0].ResourceID != visible.ID {
		t.Fatalf("expected one indexed create, got %+v", changes)
	}
}

func TestDriveUploadLiveCollisionAndVersion(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	folder := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	target := filepath.Join(root, "Files", "Café.txt")
	initial := successfulUpload(t, f, folder.ID, "Café.txt", []byte("before"), nil)
	path := uploadURL(folder.ID, "CAFE\u0301.txt", "")
	headers := apiclient.SameOriginHeaders(f.TI)
	resp, body := uploadBytes(t, f.TI, path, []byte("upload"), f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "already_exists")
	collision := apiclient.Decode[struct {
		ETag string `json:"etag"`
		Name string `json:"existing_name"`
	}](t, body)
	if collision.ETag != initial.ETag || collision.Name != initial.Name || resp.Header.Get("ETag") != initial.ETag {
		t.Fatalf("collision did not describe the current file: %+v", collision)
	}
	resp, body = uploadBytes(t, f.TI, uploadURL(folder.ID, initial.Name, "replace"), []byte("upload"), f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusPreconditionRequired, "if_match_required")

	info, err := os.Stat(target)
	if err != nil {
		t.Fatal(err)
	}
	headers["If-Match"] = initial.ETag
	reader, writer := io.Pipe()
	t.Cleanup(func() { _ = writer.Close() })
	req := newUploadRequest(t, f.TI, path, reader, f.AliceCookie, headers)
	done := make(chan uploadResponse, 1)
	go func() { done <- doUploadRequest(f.TI, req) }()
	if _, err := writer.Write([]byte("up")); err != nil {
		t.Fatal(err)
	}
	eventuallyDrive(t, "conditional upload did not start staging", func() bool {
		entries, err := os.ReadDir(filepath.Join(f.TI.DataDir, "uploads"))
		return err == nil && len(entries) == 1
	})
	// Same path, inode, size and mtime. Exercise the live ctime check even
	// when the replacement began first and no watch event updated the index.
	apiclient.WriteFixtureFile(t, target, []byte("edited"))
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
	apiclient.AssertStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")
	fresh := resp.Header.Get("ETag")
	if fresh == "" || fresh == initial.ETag ||
		apiclient.Decode[map[string]any](t, body)["etag"] != fresh || apiclient.Decode[map[string]any](t, body)["updated_at"] == nil {
		t.Fatalf("stale response did not carry the live version: %s", body)
	}
	apiclient.AssertFileBytes(t, target, []byte("edited"))

	// Record the external edit before measuring events from the replacement.
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	headers["If-Match"] = fresh
	before := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	replacement := successfulUpload(t, f, folder.ID, "CAFE\u0301.txt", []byte("upload"), headers)
	if replacement.ID != initial.ID || replacement.Name != initial.Name || replacement.ETag == fresh {
		t.Fatalf("replace failed to preserve identity and issue a new version: before=%+v after=%+v", initial, replacement)
	}
	apiclient.AssertFileBytes(t, target, []byte("upload"))
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	if changes := driveChangesSince(t, f, before); len(changes) != 1 || changes[0].ResourceID != initial.ID || changes[0].Op != "upsert" {
		t.Fatalf("replace should produce one upsert, including after a sweep: %+v", changes)
	}

	// A directory collision is safe to keep alongside, but has no replace token.
	resp, body = uploadBytes(t, f.TI, uploadURL("", "Files", ""), []byte("upload"), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "already_exists")
	if resp.Header.Get("ETag") != "" {
		t.Fatal("folder collision exposed a replacement token")
	}
}

func TestDriveUploadConcurrentRetriesAndReplace(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	folder := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	initial := successfulUpload(t, f, folder.ID, "Report.txt", []byte("original"), nil)
	keepBoth := uploadURL(folder.ID, "Report.txt", "keep_both")
	key := uuid.NewString()
	before := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)

	concurrent := func(paths []string, payloads []string, extra []map[string]string) []uploadResponse {
		t.Helper()
		responses := make(chan uploadResponse, len(paths))
		start := make(chan struct{})
		for i, path := range paths {
			headers := apiclient.SameOriginHeaders(f.TI)
			for key, value := range extra[i] {
				headers[key] = value
			}
			req := newUploadRequest(t, f.TI, path, strings.NewReader(payloads[i]), f.AliceCookie, headers)
			go func() {
				<-start
				responses <- doUploadRequest(f.TI, req)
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
		apiclient.AssertStatus(t, actual.response, actual.body, http.StatusCreated, "")
		result := apiclient.Decode[drive.UploadResult](t, actual.body)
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
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["Idempotency-Key"] = key
	for _, check := range []struct{ path, content string }{
		{keepBoth, "changed body"}, {uploadURL(folder.ID, "A different name.txt", "keep_both"), "second"},
	} {
		resp, body := uploadBytes(t, f.TI, check.path, []byte(check.content), f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "idempotency_key_reused")
	}
	bob := successfulUploadInOtherWorkspace(t, f, key)
	if bob.ID == apiclient.Decode[drive.UploadResult](t, []byte(byName["second"])).ID {
		t.Fatal("retry record crossed the Workspace boundary")
	}
	restartedDir := f.TI.DataDir
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.TI = testutil.NewTestInstance(t, testutil.WithDataDir(restartedDir))
	listDrive(t, f.TI, f.AliceCookie, "?parent_id="+folder.ID)
	headers = apiclient.SameOriginHeaders(f.TI)
	headers["Idempotency-Key"] = key
	resp, body := uploadBytes(t, f.TI, keepBoth, []byte("second"), f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	if !bytes.Equal(body, []byte(byName["second"])) {
		t.Fatalf("idempotency result did not survive restart: %s", body)
	}

	replace := uploadURL(folder.ID, initial.Name, "replace")
	results = concurrent([]string{replace, replace}, []string{"first writer", "second writer"},
		[]map[string]string{{"If-Match": initial.ETag}, {"If-Match": initial.ETag}})
	if results[0].response.StatusCode == http.StatusPreconditionFailed {
		results[0], results[1] = results[1], results[0]
	}
	apiclient.AssertStatus(t, results[0].response, results[0].body, http.StatusOK, "")
	apiclient.AssertStatus(t, results[1].response, results[1].body, http.StatusPreconditionFailed, "version_conflict")
	winner := apiclient.Decode[drive.UploadResult](t, results[0].body)
	if winner.ID != initial.ID || results[1].response.Header.Get("ETag") != winner.ETag {
		t.Fatalf("concurrent Replace lost the live identity/version: %+v", winner)
	}
	got, err := os.ReadFile(filepath.Join(root, "Files", initial.Name))
	if err != nil || int64(len(got)) != winner.SizeBytes ||
		string(got) != "first writer" && string(got) != "second writer" {
		t.Fatalf("unexpected winning bytes: %q, %v", got, err)
	}
}

func TestDriveUploadScopesAndLimits(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	capabilityResponse, capabilityBody := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/me/capabilities", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, capabilityResponse, capabilityBody, http.StatusOK, "")
	capability := apiclient.Decode[struct {
		Features struct{ Uploads bool }
		Limits   struct {
			MaxSimpleUploadBytes int64 `json:"max_simple_upload_bytes"`
		}
	}](t, capabilityBody)
	if !capability.Features.Uploads || capability.Limits.MaxSimpleUploadBytes != drive.MaxSimpleUploadBytes {
		t.Fatalf("invalid upload capability: %s", capabilityBody)
	}
	path := uploadURL("", "limit.txt", "")
	headers := apiclient.SameOriginHeaders(f.TI)
	for _, length := range []int64{drive.MaxSimpleUploadBytes + 1, drive.MaxSimpleUploadBytes} {
		// Unknown Content-Length exercises the limit inside the streamed reader.
		req := newUploadRequest(t, f.TI, path, io.LimitReader(zeroUploadReader{}, length), f.AliceCookie, headers)
		result := doUploadRequest(f.TI, req)
		if result.err != nil {
			t.Fatal(result.err)
		}
		if length > drive.MaxSimpleUploadBytes {
			apiclient.AssertStatus(t, result.response, result.body, http.StatusRequestEntityTooLarge, "body_too_large")
		} else {
			apiclient.AssertStatus(t, result.response, result.body, http.StatusCreated, "")
			if got := apiclient.Decode[drive.UploadResult](t, result.body).SizeBytes; got != length {
				t.Fatalf("threshold upload reported %d bytes, want %d", got, length)
			}
		}
	}

	bobReadStatus, bobRead := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.BobCookie, "workspace:read"))
	bobWriteStatus, bobWrite := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.BobCookie, "workspace:read workspace:write"))
	if bobReadStatus != http.StatusOK || bobWriteStatus != http.StatusOK || bobRead.Access == "" || bobWrite.Access == "" {
		t.Fatal("could not issue scoped OAuth credentials")
	}
	aliceFiles := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	bobFiles := driveItemNamed(t, listDrive(t, f.TI, f.BobCookie, "").Items, "Notes")
	for _, check := range []struct {
		parent, token string
		status        int
		code          string
	}{
		{bobFiles.ID, bobRead.Access, http.StatusForbidden, "insufficient_scope"},
		{aliceFiles.ID, bobWrite.Access, http.StatusNotFound, "not_found"},
		{bobFiles.ID, bobWrite.Access, http.StatusCreated, ""},
	} {
		res, raw := uploadBytes(t, f.TI, uploadURL(check.parent, "OAuth.txt", ""), []byte("data"), nil, apiclient.BearerHeader(check.token))
		apiclient.AssertStatus(t, res, raw, check.status, check.code)
	}
}

type zeroUploadReader struct{}

func (zeroUploadReader) Read(p []byte) (int, error) {
	clear(p)
	return len(p), nil
}

func TestDriveUploadStartupReapsAbandonedStages(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	marker, err := os.ReadFile(filepath.Join(f.TI.DataDir, "storage", ".outpost-storage-id"))
	if err != nil {
		t.Fatal(err)
	}
	stage := ".outpost.upload." + strings.TrimSpace(string(marker)) + "." + uuid.NewString() + ".tmp"
	var owned, unrelated []string
	for _, dir := range []string{filepath.Join(f.TI.DataDir, "uploads"), filepath.Join(root, "Files")} {
		owned = append(owned, filepath.Join(dir, stage))
		unrelated = append(unrelated, filepath.Join(dir, ".outpost.upload."+uuid.NewString()+"."+uuid.NewString()+".tmp"))
	}
	for _, name := range append(owned, unrelated...) {
		apiclient.WriteFixtureFile(t, name, []byte("stage"))
	}
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	restarted := testutil.NewTestInstance(t, testutil.WithDataDir(f.TI.DataDir))
	driveItemNamed(t, listDrive(t, restarted, f.AliceCookie, "").Items, "Files")
	for _, name := range owned {
		if _, err := os.Lstat(name); !os.IsNotExist(err) {
			t.Fatalf("abandoned stage remains at %s: %v", name, err)
		}
	}
	for _, name := range unrelated {
		apiclient.AssertFileBytes(t, name, []byte("stage"))
	}
}

func TestDriveUploadEmitsOneChangeWithLiveWatch(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	status := func() (string, time.Time) {
		t.Helper()
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/drive/watch", nil, f.AliceCookie, nil)
		if resp.StatusCode == http.StatusNotFound {
			t.Skip("Drive watcher is not available on this branch")
		}
		apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
		result := apiclient.Decode[struct {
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
	eventuallyDrive(t, "watcher did not become ready", func() bool {
		_, checked = status()
		return !checked.IsZero()
	})

	folder := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	name := "Watched upload.txt"
	var upload drive.UploadResult
	for _, replace := range []bool{false, true} {
		before := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
		headers := apiclient.SameOriginHeaders(f.TI)
		if replace {
			headers["If-Match"] = upload.ETag
		}
		upload = successfulUpload(t, f, folder.ID, name, []byte(fmt.Sprintf("replace=%t", replace)), headers)
		eventuallyDrive(t, "watcher did not observe upload", func() bool {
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

	before := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Files", name), []byte("external edit"))
	eventuallyDrive(t, "watcher suppressed a later external edit", func() bool {
		changes := driveChangesSince(t, f, before)
		return len(changes) == 1 && changes[0].ResourceID == upload.ID
	})
}
