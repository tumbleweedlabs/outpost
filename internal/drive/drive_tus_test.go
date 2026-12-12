package drive_test

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestDriveTUSOptionsVersionAndChunkedCommit(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	folder := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	staging := filepath.Join(f.TI.DataDir, "uploads")

	// OPTIONS advertises tus v1.0.0 capabilities.
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodOptions, tusUploadsPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	if resp.Header.Get("Tus-Resumable") != "1.0.0" || resp.Header.Get("Tus-Version") != "1.0.0" {
		t.Fatalf("unexpected tus OPTIONS headers: %+v", resp.Header)
	}
	for _, ext := range []string{"creation", "termination", "expiration"} {
		if !strings.Contains(resp.Header.Get("Tus-Extension"), ext) {
			t.Fatalf("Tus-Extension %q missing %q", resp.Header.Get("Tus-Extension"), ext)
		}
	}

	// Missing/unsupported Tus-Resumable returns 412 with Tus-Version: 1.0.0.
	badHeaders := apiclient.SameOriginHeaders(f.TI)
	badHeaders["Upload-Length"] = "10"
	badHeaders["Upload-Metadata"] = tusMetadata(map[string]string{"filename": "bad.bin"})
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, tusUploadsPath, nil, f.AliceCookie, badHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusPreconditionFailed, "tus_version_unsupported")
	if resp.Header.Get("Tus-Version") != "1.0.0" {
		t.Fatalf("expected Tus-Version: 1.0.0, got %q", resp.Header.Get("Tus-Version"))
	}

	// Multi-chunk create -> PATCH -> HEAD -> PATCH commit.
	payload := []byte("first chunk + second chunk + final chunk")
	before := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, tusUploadsPath, nil, f.AliceCookie,
		tusCreateHeaders(f.TI, folder.ID, "Chunked.bin", int64(len(payload)), "", "", ""))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	loc := resp.Header.Get("Location")
	if resp.Header.Get("Upload-Expires") == "" || resp.Header.Get("Tus-Resumable") != "1.0.0" {
		t.Fatalf("missing tus create headers: %+v", resp.Header)
	}

	// Chunk 1: stays staged privately, invisible in Workspace and Drive listings.
	resp, body = tusPatch(t, f.TI, loc, 0, payload[:14], f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	if resp.Header.Get("Upload-Offset") != "14" || resp.Header.Get("Upload-Expires") == "" {
		t.Fatalf("unexpected chunk 1 headers: %+v", resp.Header)
	}
	if entries, err := os.ReadDir(staging); err != nil || len(entries) != 1 {
		t.Fatalf("expected 1 private stage file, got %v, %v", entries, err)
	}
	if files, err := os.ReadDir(filepath.Join(root, "Files")); err != nil || len(files) != 0 {
		t.Fatalf("partial tus upload leaked into Workspace: %v, %v", files, err)
	}
	if items := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+folder.ID).Items; len(items) != 0 {
		t.Fatalf("partial tus upload was indexed early: %+v", items)
	}
	if changes := driveChangesSince(t, f, before); len(changes) != 0 {
		t.Fatalf("partial tus upload emitted changes early: %+v", changes)
	}

	// HEAD recovers offset and total length with Cache-Control: no-store.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodHead, loc, nil, f.AliceCookie, map[string]string{"Tus-Resumable": "1.0.0"})
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if len(body) != 0 || resp.Header.Get("Upload-Offset") != "14" || resp.Header.Get("Upload-Length") != strconv.Itoa(len(payload)) || resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("unexpected HEAD headers: %+v body=%q", resp.Header, body)
	}

	// Final chunk commits atomically.
	resp, body = tusPatch(t, f.TI, loc, 14, payload[14:], f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	itemID := resp.Header.Get("X-Outpost-Item-Id")
	etag := resp.Header.Get("ETag")
	if resp.Header.Get("Upload-Offset") != strconv.Itoa(len(payload)) || !id.IsValid(id.PrefixItem, itemID) || etag == "" {
		t.Fatalf("unexpected commit headers: %+v", resp.Header)
	}
	if entries, err := os.ReadDir(staging); err != nil || len(entries) != 0 {
		t.Fatalf("committed tus upload left stage files behind: %v, %v", entries, err)
	}
	apiclient.AssertFileBytes(t, filepath.Join(root, "Files", "Chunked.bin"), payload)
	visible := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+folder.ID).Items, "Chunked.bin")
	if visible.ID != itemID || visible.SizeBytes != int64(len(payload)) {
		t.Fatalf("indexed item mismatch: %+v vs itemID=%q", visible, itemID)
	}
	if changes := driveChangesSince(t, f, before); len(changes) != 1 || changes[0].ResourceID != itemID || changes[0].Op != "upsert" {
		t.Fatalf("expected one upsert change, got %+v", changes)
	}

	// If the final 204 response was lost in transit, HEAD still reports completion
	// (Upload-Offset == Upload-Length + item ID + ETag) so retries never duplicate the file.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodHead, loc, nil, f.AliceCookie, map[string]string{"Tus-Resumable": "1.0.0"})
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if resp.Header.Get("Upload-Offset") != strconv.Itoa(len(payload)) ||
		resp.Header.Get("Upload-Length") != strconv.Itoa(len(payload)) ||
		resp.Header.Get("X-Outpost-Item-Id") != itemID ||
		resp.Header.Get("ETag") != etag {
		t.Fatalf("completed HEAD did not return committed metadata: %+v", resp.Header)
	}
	// Retrying the final chunk after completion returns 409 upload_offset_mismatch with Upload-Offset == Upload-Length.
	resp, body = tusPatch(t, f.TI, loc, 14, payload[14:], f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "upload_offset_mismatch")
	if resp.Header.Get("Upload-Offset") != strconv.Itoa(len(payload)) {
		t.Fatalf("post-commit PATCH retry Upload-Offset = %q, want %d", resp.Header.Get("Upload-Offset"), len(payload))
	}

	// Zero-byte tus upload completes on an empty PATCH.
	zeroID := createTUSUploadID(t, f, f.AliceCookie, folder.ID, "Empty.bin", 0, "", "")
	resp, body = tusPatch(t, f.TI, tusUploadsPath+"/"+zeroID, 0, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	apiclient.AssertFileBytes(t, filepath.Join(root, "Files", "Empty.bin"), nil)
}

func TestDriveTUSInterruptHeadRecoveryAndRestart(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	folder := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	staging := filepath.Join(f.TI.DataDir, "uploads")

	payload := []byte("0123456789abcdef-middle-chunk-and-the-tail-bytes")
	uploadID := createTUSUploadID(t, f, f.AliceCookie, folder.ID, "Interrupted.bin", int64(len(payload)), "", "")
	loc := tusUploadsPath + "/" + uploadID

	// Stream partial chunk bytes then drop the connection mid-PATCH.
	reader, writer := io.Pipe()
	t.Cleanup(func() { _ = writer.Close() })
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPatch, f.TI.URL+loc, reader)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(f.AliceCookie)
	for k, v := range apiclient.SameOriginHeaders(f.TI) {
		req.Header.Set(k, v)
	}
	req.Header.Set("Tus-Resumable", "1.0.0")
	req.Header.Set("Content-Type", "application/offset+octet-stream")
	req.Header.Set("Upload-Offset", "0")
	done := make(chan uploadResponse, 1)
	go func() { done <- doUploadRequest(f.TI, req) }()

	if _, err := writer.Write(payload[:16]); err != nil {
		t.Fatal(err)
	}
	eventuallyDrive(t, "partial tus chunk was not flushed to stage", func() bool {
		entries, err := os.ReadDir(staging)
		if err != nil || len(entries) != 1 {
			return false
		}
		info, err := entries[0].Info()
		return err == nil && info.Size() == 16
	})
	_ = writer.CloseWithError(context.Canceled)
	if result := <-done; result.err == nil {
		t.Fatalf("interrupted PATCH unexpectedly returned HTTP %d", result.response.StatusCode)
	}

	// HEAD recovers the exact bytes persisted before interruption.
	resp, _ := apiclient.DoJSON(t, f.TI, http.MethodHead, loc, nil, f.AliceCookie, map[string]string{"Tus-Resumable": "1.0.0"})
	apiclient.AssertStatus(t, resp, nil, http.StatusOK, "")
	if resp.Header.Get("Upload-Offset") != "16" {
		t.Fatalf("HEAD Upload-Offset = %q, want 16", resp.Header.Get("Upload-Offset"))
	}

	// Restart the Instance on the same data directory: active tus stage survives boot.
	restartedDir := f.TI.DataDir
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.TI = testutil.NewTestInstance(t, testutil.WithDataDir(restartedDir))
	listDrive(t, f.TI, f.AliceCookie, "?parent_id="+folder.ID)

	resp, _ = apiclient.DoJSON(t, f.TI, http.MethodHead, loc, nil, f.AliceCookie, map[string]string{"Tus-Resumable": "1.0.0"})
	apiclient.AssertStatus(t, resp, nil, http.StatusOK, "")
	if resp.Header.Get("Upload-Offset") != "16" {
		t.Fatalf("post-restart HEAD Upload-Offset = %q, want 16", resp.Header.Get("Upload-Offset"))
	}

	// Continue from saved offset 16 -> 32 -> end.
	resp, body := tusPatch(t, f.TI, loc, 16, payload[16:32], f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	if resp.Header.Get("Upload-Offset") != "32" {
		t.Fatalf("chunk 2 Upload-Offset = %q, want 32", resp.Header.Get("Upload-Offset"))
	}
	resp, body = tusPatch(t, f.TI, loc, 32, payload[32:], f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	apiclient.AssertFileBytes(t, filepath.Join(root, "Files", "Interrupted.bin"), payload)
	if entries, err := os.ReadDir(staging); err != nil || len(entries) != 0 {
		t.Fatalf("expected staging directory to be empty after commit, got %v", entries)
	}
}

func TestDriveTUSOffsetChecksAndConcurrentPatch(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	folder := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)

	uploadID := createTUSUploadID(t, f, f.AliceCookie, folder.ID, "Offsets.bin", 20, "", "")
	loc := tusUploadsPath + "/" + uploadID

	// Wrong Content-Type -> 415.
	h := apiclient.SameOriginHeaders(f.TI)
	h["Tus-Resumable"] = "1.0.0"
	h["Upload-Offset"] = "0"
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, loc, apiclient.RawBody{ContentType: "application/octet-stream", Bytes: []byte("abcd")}, f.AliceCookie, h)
	apiclient.AssertStatus(t, resp, body, http.StatusUnsupportedMediaType, "unsupported_media_type")

	// Negative/malformed Upload-Offset -> 400.
	h["Upload-Offset"] = "-1"
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, loc, apiclient.RawBody{ContentType: "application/offset+octet-stream", Bytes: []byte("abcd")}, f.AliceCookie, h)
	apiclient.AssertStatus(t, resp, body, http.StatusBadRequest, "invalid_upload_offset")

	// Wrong offset -> 409 upload_offset_mismatch carrying live Upload-Offset header.
	resp, body = tusPatch(t, f.TI, loc, 5, []byte("abcd"), f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "upload_offset_mismatch")
	if resp.Header.Get("Upload-Offset") != "0" {
		t.Fatalf("mismatch response Upload-Offset = %q, want 0", resp.Header.Get("Upload-Offset"))
	}

	// Chunk exceeding declared Upload-Length (known Content-Length) -> 413.
	resp, body = tusPatch(t, f.TI, loc, 0, bytes.Repeat([]byte("x"), 21), f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusRequestEntityTooLarge, "upload_length_exceeded")

	// Chunk exceeding declared Upload-Length (unknown Content-Length stream) -> 413 without corrupting offset.
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPatch, f.TI.URL+loc, io.LimitReader(zeroUploadReader{}, 25))
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(f.AliceCookie)
	for k, v := range apiclient.SameOriginHeaders(f.TI) {
		req.Header.Set(k, v)
	}
	req.Header.Set("Tus-Resumable", "1.0.0")
	req.Header.Set("Content-Type", "application/offset+octet-stream")
	req.Header.Set("Upload-Offset", "0")
	res := doUploadRequest(f.TI, req)
	if res.err != nil {
		t.Fatal(res.err)
	}
	apiclient.AssertStatus(t, res.response, res.body, http.StatusRequestEntityTooLarge, "upload_length_exceeded")

	// Two concurrent PATCHes at offset 0: exactly one wins, the other gets 409.
	results := make(chan uploadResponse, 2)
	start := make(chan struct{})
	for _, chunk := range []string{"0123456789", "abcdefghij"} {
		patchReq, err := http.NewRequestWithContext(t.Context(), http.MethodPatch, f.TI.URL+loc, strings.NewReader(chunk))
		if err != nil {
			t.Fatal(err)
		}
		patchReq.AddCookie(f.AliceCookie)
		for k, v := range apiclient.SameOriginHeaders(f.TI) {
			patchReq.Header.Set(k, v)
		}
		patchReq.Header.Set("Tus-Resumable", "1.0.0")
		patchReq.Header.Set("Content-Type", "application/offset+octet-stream")
		patchReq.Header.Set("Upload-Offset", "0")
		go func(r *http.Request) {
			<-start
			results <- doUploadRequest(f.TI, r)
		}(patchReq)
	}
	close(start)
	r1, r2 := <-results, <-results
	if r1.err != nil || r2.err != nil {
		t.Fatalf("concurrent PATCH error: %v, %v", r1.err, r2.err)
	}
	if r1.response.StatusCode == http.StatusConflict {
		r1, r2 = r2, r1
	}
	apiclient.AssertStatus(t, r1.response, r1.body, http.StatusNoContent, "")
	apiclient.AssertStatus(t, r2.response, r2.body, http.StatusConflict, "upload_offset_mismatch")
	if r2.response.Header.Get("Upload-Offset") != "10" {
		t.Fatalf("losing PATCH Upload-Offset = %q, want 10", r2.response.Header.Get("Upload-Offset"))
	}

	// Finish remaining 10 bytes and verify intact file.
	resp, body = tusPatch(t, f.TI, loc, 10, []byte("ZZZZZZZZZZ"), f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	got, err := os.ReadFile(filepath.Join(root, "Files", "Offsets.bin"))
	if err != nil || (string(got) != "0123456789ZZZZZZZZZZ" && string(got) != "abcdefghijZZZZZZZZZZ") {
		t.Fatalf("unexpected committed content %q (%v)", got, err)
	}
}

func TestDriveTUSCreateRetriesIdempotency(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	folder := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	bobFolder := driveItemNamed(t, listDrive(t, f.TI, f.BobCookie, "").Items, "Notes")
	staging := filepath.Join(f.TI.DataDir, "uploads")
	key := uuid.NewString()

	// Concurrent create retries with identical Idempotency-Key create only one session.
	results := make(chan uploadResponse, 3)
	start := make(chan struct{})
	for range 3 {
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, f.TI.URL+tusUploadsPath, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.AddCookie(f.AliceCookie)
		for k, v := range tusCreateHeaders(f.TI, folder.ID, "Retry.bin", 32, "", "", key) {
			req.Header.Set(k, v)
		}
		go func(r *http.Request) {
			<-start
			results <- doUploadRequest(f.TI, r)
		}(req)
	}
	close(start)

	var firstLoc string
	for range 3 {
		r := <-results
		if r.err != nil {
			t.Fatal(r.err)
		}
		apiclient.AssertStatus(t, r.response, r.body, http.StatusCreated, "")
		loc := r.response.Header.Get("Location")
		uploadID, ok := strings.CutPrefix(loc, tusUploadsPath+"/")
		if !ok || !id.IsValid(id.PrefixUpload, uploadID) {
			t.Fatalf("unexpected Location header %q", loc)
		}
		if firstLoc == "" {
			firstLoc = loc
		} else if loc != firstLoc {
			t.Fatalf("concurrent create retry produced distinct sessions: %q vs %q", firstLoc, loc)
		}
	}
	if entries, err := os.ReadDir(staging); err != nil || len(entries) != 1 {
		t.Fatalf("expected 1 stage file after concurrent retries, got %v, %v", entries, err)
	}
	resp, _ := apiclient.DoJSON(t, f.TI, http.MethodHead, firstLoc, nil, f.AliceCookie, map[string]string{"Tus-Resumable": "1.0.0"})
	apiclient.AssertStatus(t, resp, nil, http.StatusOK, "")

	// Reusing Idempotency-Key with different payload -> 422 idempotency_key_reused.
	for _, mismatch := range []struct {
		name   string
		length int64
	}{
		{"Other.bin", 32},
		{"Retry.bin", 64},
	} {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, tusUploadsPath, nil, f.AliceCookie,
			tusCreateHeaders(f.TI, folder.ID, mismatch.name, mismatch.length, "", "", key))
		apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "idempotency_key_reused")
	}

	// Same Idempotency-Key in another Workspace is strictly isolated.
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, tusUploadsPath, nil, f.BobCookie,
		tusCreateHeaders(f.TI, bobFolder.ID, "Retry.bin", 32, "", "", key))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	if resp.Header.Get("Location") == firstLoc {
		t.Fatal("Idempotency-Key replay crossed Workspace boundary")
	}

	// Replay survives restart.
	restartedDir := f.TI.DataDir
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.TI = testutil.NewTestInstance(t, testutil.WithDataDir(restartedDir))
	listDrive(t, f.TI, f.AliceCookie, "?parent_id="+folder.ID)
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, tusUploadsPath, nil, f.AliceCookie,
		tusCreateHeaders(f.TI, folder.ID, "Retry.bin", 32, "", "", key))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	if resp.Header.Get("Location") != firstLoc {
		t.Fatalf("post-restart retry returned %q, want %q", resp.Header.Get("Location"), firstLoc)
	}
}

func TestDriveTUSCollisionAndVersionCheckedReplace(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	folder := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	target := filepath.Join(root, "Files", "Café.txt")

	initial := successfulUpload(t, f, folder.ID, "Café.txt", []byte("before"), nil)

	// Create-only collision returns 409 already_exists with live ETag.
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, tusUploadsPath, nil, f.AliceCookie,
		tusCreateHeaders(f.TI, folder.ID, "CAFE\u0301.txt", 12, "", "", ""))
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "already_exists")
	collision := apiclient.Decode[struct {
		ETag string `json:"etag"`
		Name string `json:"existing_name"`
	}](t, body)
	if collision.ETag != initial.ETag || collision.Name != initial.Name || resp.Header.Get("ETag") != initial.ETag {
		t.Fatalf("unexpected tus collision payload: %+v", collision)
	}

	// Folder collision omits ETag.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, tusUploadsPath, nil, f.AliceCookie,
		tusCreateHeaders(f.TI, "", "Files", 12, "", "", ""))
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "already_exists")
	if resp.Header.Get("ETag") != "" {
		t.Fatal("folder collision exposed replacement ETag")
	}

	// Replace without If-Match -> 428 if_match_required.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, tusUploadsPath, nil, f.AliceCookie,
		tusCreateHeaders(f.TI, folder.ID, initial.Name, 12, "replace", "", ""))
	apiclient.AssertStatus(t, resp, body, http.StatusPreconditionRequired, "if_match_required")

	// Start a version-checked replacement, send chunk 1, then edit the file externally before final chunk.
	replaceID := createTUSUploadID(t, f, f.AliceCookie, folder.ID, "CAFE\u0301.txt", 12, "replace", initial.ETag)
	replaceLoc := tusUploadsPath + "/" + replaceID
	resp, body = tusPatch(t, f.TI, replaceLoc, 0, []byte("chunk1"), f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")

	// External edit preserving path, inode, size, and mtime exercises the live ctime check.
	info, err := os.Stat(target)
	if err != nil {
		t.Fatal(err)
	}
	apiclient.WriteFixtureFile(t, target, []byte("edited"))
	if err := os.Chtimes(target, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}

	resp, body = tusPatch(t, f.TI, replaceLoc, 6, []byte("chunk2"), f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")
	freshETag := resp.Header.Get("ETag")
	if freshETag == "" || freshETag == initial.ETag {
		t.Fatalf("stale tus replace did not return fresh ETag: %q", freshETag)
	}
	apiclient.AssertFileBytes(t, target, []byte("edited"))

	// Clean up stale session and replace with the fresh ETag -> preserves item ID.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, replaceLoc, nil, f.AliceCookie, map[string]string{
		"Origin":        f.TI.URL,
		"Tus-Resumable": "1.0.0",
	})
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")

	// Record the external edit before measuring events from the replacement.
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	before := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	freshID := createTUSUploadID(t, f, f.AliceCookie, folder.ID, "CAFE\u0301.txt", 12, "replace", freshETag)
	freshLoc := tusUploadsPath + "/" + freshID
	resp, body = tusPatch(t, f.TI, freshLoc, 0, []byte("chunk1"), f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	resp, body = tusPatch(t, f.TI, freshLoc, 6, []byte("chunk2"), f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	if resp.Header.Get("X-Outpost-Item-Id") != initial.ID || resp.Header.Get("ETag") == freshETag {
		t.Fatalf("tus replace did not preserve identity: got id=%q want %q", resp.Header.Get("X-Outpost-Item-Id"), initial.ID)
	}
	apiclient.AssertFileBytes(t, target, []byte("chunk1chunk2"))
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	if changes := driveChangesSince(t, f, before); len(changes) != 1 || changes[0].ResourceID != initial.ID || changes[0].Op != "upsert" {
		t.Fatalf("tus replace should emit one upsert, got %+v", changes)
	}

	// keep_both allocates a numbered name cleanly.
	kbID := createTUSUploadID(t, f, f.AliceCookie, folder.ID, "Café.txt", 8, "keep_both", "")
	resp, body = tusPatch(t, f.TI, tusUploadsPath+"/"+kbID, 0, []byte("keepboth"), f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	apiclient.AssertFileBytes(t, filepath.Join(root, "Files", "Café (1).txt"), []byte("keepboth"))
}

func TestDriveTUSCancelAnd24HourAbandonmentCleanup(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	folder := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	staging := filepath.Join(f.TI.DataDir, "uploads")

	// Cancel via DELETE removes session and stage file immediately.
	canceledID := createTUSUploadID(t, f, f.AliceCookie, folder.ID, "CancelMe.bin", 30, "", "")
	canceledLoc := tusUploadsPath + "/" + canceledID
	resp, body := tusPatch(t, f.TI, canceledLoc, 0, []byte("0123456789"), f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	deleteHeaders := apiclient.SameOriginHeaders(f.TI)
	deleteHeaders["Tus-Resumable"] = "1.0.0"
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, canceledLoc, nil, f.AliceCookie, deleteHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	resp, _ = apiclient.DoJSON(t, f.TI, http.MethodHead, canceledLoc, nil, f.AliceCookie, map[string]string{"Tus-Resumable": "1.0.0"})
	apiclient.AssertStatus(t, resp, nil, http.StatusNotFound, "")
	if entries, err := os.ReadDir(staging); err != nil || len(entries) != 0 {
		t.Fatalf("canceled tus upload left stage file: %v, %v", entries, err)
	}

	// 24-hour abandonment cleanup with FakeClock.
	abandonedID := createTUSUploadID(t, f, f.AliceCookie, folder.ID, "Abandoned.bin", 20, "", "")
	refreshedID := createTUSUploadID(t, f, f.AliceCookie, folder.ID, "Refreshed.bin", 20, "", "")
	resp, body = tusPatch(t, f.TI, tusUploadsPath+"/"+abandonedID, 0, []byte("01234"), f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	resp, body = tusPatch(t, f.TI, tusUploadsPath+"/"+refreshedID, 0, []byte("abcde"), f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")

	// Advance 20 hours: both still alive; patching refreshedID extends its 24h window.
	f.TI.Clock.Advance(20 * time.Hour)
	resp, _ = apiclient.DoJSON(t, f.TI, http.MethodHead, tusUploadsPath+"/"+abandonedID, nil, f.AliceCookie, map[string]string{"Tus-Resumable": "1.0.0"})
	apiclient.AssertStatus(t, resp, nil, http.StatusOK, "")
	resp, body = tusPatch(t, f.TI, tusUploadsPath+"/"+refreshedID, 5, []byte("fghij"), f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")

	// Let the cleanup due at 20h finish and schedule its next run before advancing again.
	eventuallyDrive(t, "next upload cleanup was not scheduled", func() bool {
		var scheduled bool
		err := f.TI.DB.Reader().QueryRowContext(t.Context(), `
			SELECT EXISTS (
				SELECT 1 FROM jobs
				WHERE kind = 'maintenance.prune_abandoned_uploads' AND status = 'queued' AND run_at > ?
			)
		`, f.TI.Clock.Now().UnixNano()).Scan(&scheduled)
		if err != nil {
			t.Fatal(err)
		}
		return scheduled
	})

	// Advance 5 more hours (25h total): periodic maintenance job purges abandonedID only.
	f.TI.Clock.Advance(5 * time.Hour)
	eventuallyDrive(t, "24-hour abandonment cleanup did not purge expired tus stage", func() bool {
		entries, err := os.ReadDir(staging)
		return err == nil && len(entries) == 1 && strings.Contains(entries[0].Name(), refreshedID)
	})

	resp, _ = apiclient.DoJSON(t, f.TI, http.MethodHead, tusUploadsPath+"/"+abandonedID, nil, f.AliceCookie, map[string]string{"Tus-Resumable": "1.0.0"})
	apiclient.AssertStatus(t, resp, nil, http.StatusNotFound, "")

	// Refreshed upload completes normally.
	resp, body = tusPatch(t, f.TI, tusUploadsPath+"/"+refreshedID, 10, []byte("0123456789"), f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	apiclient.AssertFileBytes(t, filepath.Join(root, "Files", "Refreshed.bin"), []byte("abcdefghij0123456789"))

	// Startup orphan cleanup removes orphaned owned tus .part files without touching unrelated files.
	marker, err := os.ReadFile(filepath.Join(f.TI.DataDir, "storage", ".outpost-storage-id"))
	if err != nil {
		t.Fatal(err)
	}
	orphan := filepath.Join(staging, ".outpost.tus."+strings.TrimSpace(string(marker))+"."+id.MustNew(id.PrefixUpload)+".part")
	unrelated := filepath.Join(staging, ".outpost.tus."+uuid.NewString()+"."+id.MustNew(id.PrefixUpload)+".part")
	apiclient.WriteFixtureFile(t, orphan, []byte("orphan"))
	apiclient.WriteFixtureFile(t, unrelated, []byte("other"))
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	restarted := testutil.NewTestInstance(t, testutil.WithDataDir(f.TI.DataDir))
	driveItemNamed(t, listDrive(t, restarted, f.AliceCookie, "").Items, "Files")
	if _, err := os.Lstat(orphan); !os.IsNotExist(err) {
		t.Fatalf("orphaned tus stage remains: %v", err)
	}
	apiclient.AssertFileBytes(t, unrelated, []byte("other"))
}

func TestDriveTUSScopesCrossWorkspaceParentAndConfigLimits(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t, testutil.WithEnv(map[string]string{
		"OUTPOST_DRIVE_MAX_SIMPLE_UPLOAD_BYTES": "1024",
		"OUTPOST_DRIVE_TUS_CHUNK_BYTES":         "512",
	}))

	// Configured thresholds are advertised in /api/v1/me/capabilities and enforced by simple upload.
	capResp, capBody := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/me/capabilities", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, capResp, capBody, http.StatusOK, "")
	caps := apiclient.Decode[struct {
		Limits struct {
			MaxSimpleUploadBytes int64 `json:"max_simple_upload_bytes"`
			TUSChunkBytes        int64 `json:"tus_chunk_bytes"`
		}
	}](t, capBody)
	if caps.Limits.MaxSimpleUploadBytes != 1024 || caps.Limits.TUSChunkBytes != 512 {
		t.Fatalf("unexpected advertised upload limits: %+v", caps.Limits)
	}
	resp, body := uploadBytes(t, f.TI, uploadURL("", "over-custom-limit.bin", ""), bytes.Repeat([]byte("a"), 1025), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusRequestEntityTooLarge, "body_too_large")

	// OAuth Bearer scope & cross-Workspace parent_id isolation.
	bobReadStatus, bobRead := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.BobCookie, "workspace:read"))
	bobWriteStatus, bobWrite := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.BobCookie, "workspace:read workspace:write"))
	if bobReadStatus != http.StatusOK || bobWriteStatus != http.StatusOK {
		t.Fatal("could not issue OAuth tokens")
	}
	aliceFiles := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Notes")
	bobFiles := driveItemNamed(t, listDrive(t, f.TI, f.BobCookie, "").Items, "Notes")

	// workspace:read gets 403 on POST.
	readHeaders := apiclient.BearerHeader(bobRead.Access)
	readHeaders["Tus-Resumable"] = "1.0.0"
	readHeaders["Upload-Length"] = "10"
	readHeaders["Upload-Metadata"] = tusMetadata(map[string]string{"filename": "ro.bin", "parent_id": bobFiles.ID})
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, tusUploadsPath, nil, nil, readHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusForbidden, "insufficient_scope")

	// workspace:write cannot target another Workspace's parent_id.
	writeHeaders := apiclient.BearerHeader(bobWrite.Access)
	writeHeaders["Tus-Resumable"] = "1.0.0"
	writeHeaders["Upload-Length"] = "10"
	writeHeaders["Upload-Metadata"] = tusMetadata(map[string]string{"filename": "cross.bin", "parent_id": aliceFiles.ID})
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, tusUploadsPath, nil, nil, writeHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusNotFound, "not_found")

	// workspace:write creates in Bob's folder; workspace:read can HEAD it, cannot PATCH or DELETE it.
	writeHeaders["Upload-Metadata"] = tusMetadata(map[string]string{"filename": "bob.bin", "parent_id": bobFiles.ID})
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, tusUploadsPath, nil, nil, writeHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	bobLoc := resp.Header.Get("Location")

	headHeaders := apiclient.BearerHeader(bobRead.Access)
	headHeaders["Tus-Resumable"] = "1.0.0"
	resp, _ = apiclient.DoJSON(t, f.TI, http.MethodHead, bobLoc, nil, nil, headHeaders)
	apiclient.AssertStatus(t, resp, nil, http.StatusOK, "")

	readPatch := apiclient.BearerHeader(bobRead.Access)
	readPatch["Tus-Resumable"] = "1.0.0"
	readPatch["Upload-Offset"] = "0"
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, bobLoc, apiclient.RawBody{ContentType: "application/offset+octet-stream", Bytes: []byte("0123456789")}, nil, readPatch)
	apiclient.AssertStatus(t, resp, body, http.StatusForbidden, "insufficient_scope")

	writePatch := apiclient.BearerHeader(bobWrite.Access)
	writePatch["Tus-Resumable"] = "1.0.0"
	writePatch["Upload-Offset"] = "0"
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, bobLoc, apiclient.RawBody{ContentType: "application/offset+octet-stream", Bytes: []byte("0123456789")}, nil, writePatch)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	if resp.Header.Get("X-Outpost-Item-Id") == "" {
		t.Fatal("Bearer tus upload did not commit item")
	}
}
