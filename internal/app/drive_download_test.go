package app_test

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"io"
	"io/fs"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const driveDownloadsPath = "/api/v1/drive/downloads"

func driveDownloadIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	return isolationTarget{id: seedDownloadFile(t, f, "private.txt", "private bytes").ID}
}

func seedDownloadFile(t *testing.T, f isolationFixture, name, content string) drive.Item {
	t.Helper()
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	driveFixtureFile(t, filepath.Join(root, name), []byte(content))
	scanDriveDownloads(t, f.ti)
	return driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, name)
}

func scanDriveDownloads(t *testing.T, ti *testutil.TestInstance) {
	t.Helper()
	if err := ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
}

func itemDownloadPath(id string) string { return driveItemsPath + "/" + id + "/download" }

func selectionDownloadPath(ids ...string) string {
	return driveDownloadsPath + "?" + url.Values{"item_id": ids}.Encode()
}

func TestDriveDownloadsStreamLiveFileRanges(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	const name = "résumé\r\n.html"
	const original = "<script>x</script>"
	item := seedDownloadFile(t, f, name, original)
	endpoint := itemDownloadPath(item.ID)
	get := func(method string, headers map[string]string) (*http.Response, []byte) {
		t.Helper()
		return doJSONReq(t, f.ti, method, endpoint, nil, f.aliceCookie, headers)
	}
	res, raw := get(http.MethodGet, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertAttachment(t, res, "résumé__.html", "application/octet-stream")
	tag := res.Header.Get("ETag")
	if string(raw) != original || !strings.HasPrefix(tag, `"`) || !strings.HasSuffix(tag, `"`) ||
		res.ContentLength != int64(len(original)) || res.Header.Get("Accept-Ranges") != "bytes" {
		t.Fatalf("unexpected file download %q with headers %v", raw, res.Header)
	}
	res, raw = get(http.MethodHead, map[string]string{"Range": "bytes=3-5"})
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if len(raw) != 0 || res.ContentLength != int64(len(original)) || res.Header.Get("ETag") != tag {
		t.Fatalf("unexpected HEAD %q with headers %v", raw, res.Header)
	}

	for _, test := range []struct {
		request, ifRange, contentRange, body string
		status                               int
	}{
		{"bytes=1-6", tag, "bytes 1-6/18", "script", http.StatusPartialContent},
		{"bytes=-9", "", "bytes 9-17/18", "</script>", http.StatusPartialContent},
		{"bytes=1-6", "W/" + tag, "", original, http.StatusOK},
		{"bytes=1-6", `"old"`, "", original, http.StatusOK},
	} {
		res, raw = get(http.MethodGet, map[string]string{"Range": test.request, "If-Range": test.ifRange})
		assertAccountStatus(t, res, raw, test.status, "")
		if string(raw) != test.body || res.Header.Get("Content-Range") != test.contentRange || res.Header.Get("ETag") != tag {
			t.Fatalf("range %s got %q with headers %v", test.request, raw, res.Header)
		}
	}
	res, raw = get(http.MethodGet, map[string]string{"Range": "bytes=0-1,9-10"})
	assertAccountStatus(t, res, raw, http.StatusPartialContent, "")
	media, params, err := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if err != nil || media != "multipart/byteranges" {
		t.Fatalf("invalid multipart content type %q: %v", media, err)
	}
	parts := multipart.NewReader(bytes.NewReader(raw), params["boundary"])
	for _, want := range []string{original[:2], original[9:11]} {
		part, err := parts.NextPart()
		if err != nil {
			t.Fatal(err)
		}
		if data, err := io.ReadAll(part); err != nil || string(data) != want {
			t.Fatalf("range part %q, want %q: %v", data, want, err)
		}
	}
	if _, err := parts.NextPart(); !errors.Is(err, io.EOF) {
		t.Fatalf("expected end of multipart range, got %v", err)
	}
	for _, invalid := range []string{"bytes=1000-", "bytes=bad"} {
		res, raw = get(http.MethodGet, map[string]string{"Range": invalid})
		assertAccountStatus(t, res, raw, http.StatusRequestedRangeNotSatisfiable, "range_not_satisfiable")
		if res.Header.Get("Content-Range") != "bytes */18" || res.Header.Get("ETag") != tag ||
			res.Header.Get("Cache-Control") != "private, no-store" || res.Header.Get("Content-Disposition") != "" ||
			res.Header.Get("Content-Type") != httpapi.ProblemContentType {
			t.Fatalf("unexpected 416 headers %v", res.Header)
		}
	}
	res, raw = get(http.MethodGet, map[string]string{"If-None-Match": tag})
	assertAccountStatus(t, res, raw, http.StatusNotModified, "")

	local := filepath.Join(f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID), name)
	info, err := os.Stat(local)
	if err != nil {
		t.Fatal(err)
	}
	const edited = "<script>y</script>"
	opened, err := f.ti.Instance.Drive().OpenContent(t.Context(), f.alice.WorkspaceID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer opened.Reader.Close()
	driveFixtureFile(t, local, []byte(edited))
	if err := os.Chtimes(local, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	if data, err := io.ReadAll(opened.Reader); !errors.Is(err, drive.ErrContentChanged) || len(data) != 0 {
		t.Fatalf("opened version returned bytes from an in-place edit: %q, %v", data, err)
	}
	res, raw = get(http.MethodGet, map[string]string{"Range": "bytes=1-6", "If-Range": tag})
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if string(raw) != edited || res.Header.Get("ETag") == tag || res.Header.Get("ETag") == "" {
		t.Fatalf("stale If-Range did not return the new representation: %q, %v", raw, res.Header)
	}
	res, raw = get(http.MethodGet, map[string]string{"If-Match": tag})
	assertAccountStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")

	if err := os.Remove(local); err != nil {
		t.Fatal(err)
	}
	res, raw = get(http.MethodGet, map[string]string{"If-None-Match": res.Header.Get("ETag")})
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	outside := filepath.Join(t.TempDir(), "outside")
	driveFixtureFile(t, outside, []byte("outside Workspace"))
	if err := os.Symlink(outside, local); err != nil {
		t.Fatal(err)
	}
	res, raw = get(http.MethodGet, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	if res.Header.Get("Content-Disposition") != "" || bytes.Contains(raw, []byte(outside)) {
		t.Fatalf("unsafe response headers or body: %v %q", res.Header, raw)
	}
}

func TestDriveDownloadsStreamFoldersAndSelections(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	for name, content := range map[string]string{
		"Files/Reports/Budget.txt":       "budget",
		"Files/Reports/.private":         "hidden",
		"Files/Reports/.obsidian/config": "tool data",
		"Files/Reports/.trash/internal":  "trashed",
		"Files/summary.txt":              "summary",
	} {
		driveFixtureFile(t, filepath.Join(root, name), []byte(content))
	}
	if err := os.Mkdir(filepath.Join(root, "Files/Reports/Empty"), 0o750); err != nil {
		t.Fatal(err)
	}
	scanDriveDownloads(t, f.ti)
	files := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	children := listDrive(t, f.ti, f.aliceCookie, "?parent_id="+files.ID).Items
	folder := driveItemNamed(t, children, "Reports")
	summary := driveItemNamed(t, children, "summary.txt")
	budget := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+folder.ID).Items, "Budget.txt")
	get := func(endpoint string) (*http.Response, []byte) {
		t.Helper()
		return doJSONReq(t, f.ti, http.MethodGet, endpoint, nil, f.aliceCookie, map[string]string{"Range": "bytes=2-3"})
	}
	want := map[string]string{"Reports/": "", "Reports/Empty/": "", "Reports/Budget.txt": "budget"}
	res, raw := get(itemDownloadPath(folder.ID))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertAttachment(t, res, "Reports.zip", "application/zip")
	if res.Header.Get("Accept-Ranges") != "none" {
		t.Fatal("ZIP advertised byte ranges")
	}
	assertArchiveEntries(t, raw, map[string]string{"Empty/": "", "Budget.txt": "budget"})
	res, raw = doJSONReq(t, f.ti, http.MethodHead, itemDownloadPath(folder.ID), nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertAttachment(t, res, "Reports.zip", "application/zip")
	if len(raw) != 0 || res.Header.Get("ETag") != "" ||
		res.Header.Get("Content-Length") != "" || res.Header.Get("Accept-Ranges") != "none" {
		t.Fatalf("unexpected folder HEAD: %v %q", res.Header, raw)
	}

	res, raw = get(selectionDownloadPath(folder.ID, summary.ID))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertAttachment(t, res, "Drive selection.zip", "application/zip")
	want["summary.txt"] = "summary"
	assertArchiveEntries(t, raw, want)
	res, raw = get(selectionDownloadPath(folder.ID, summary.ID) + "&check=true")
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	if len(raw) != 0 || res.Header.Get("Content-Disposition") != "" {
		t.Fatalf("download check returned an attachment: %v %q", res.Header, raw)
	}

	for _, ids := range [][]string{nil, {summary.ID, summary.ID}, {folder.ID, budget.ID}} {
		res, raw = get(selectionDownloadPath(ids...))
		assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_selection")
	}
	foreign := driveItemNamed(t, listDrive(t, f.ti, f.bobCookie, "").Items, "Notes")
	res, raw = get(selectionDownloadPath(summary.ID, foreign.ID))
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	if res.Header.Get("Content-Disposition") != "" {
		t.Fatal("foreign selection returned a partial attachment")
	}

	// A planned ZIP rechecks its sources before sending their bytes.
	plan, err := f.ti.Instance.Drive().PrepareArchive(t.Context(), f.alice.WorkspaceID, []string{folder.ID}, f.ti.Instance.Config(), true)
	if err != nil {
		t.Fatal(err)
	}
	defer plan.Close()
	local := filepath.Join(root, "Files/Reports/Budget.txt")
	driveFixtureFile(t, local, []byte("changed after planning"))
	var partial bytes.Buffer
	if err := plan.Write(t.Context(), &partial); !errors.Is(err, drive.ErrContentChanged) {
		t.Fatalf("archive accepted a changed version: %v", err)
	}
	if _, err := zip.NewReader(bytes.NewReader(partial.Bytes()), int64(partial.Len())); err == nil {
		t.Fatal("archive finalized an incomplete ZIP")
	}
	if err := os.Remove(local); err != nil {
		t.Fatal(err)
	}
	res, raw = get(itemDownloadPath(budget.ID))
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")

	// Once the index reflects the deletion, the remaining folder is downloadable.
	scanDriveDownloads(t, f.ti)
	res, raw = get(itemDownloadPath(folder.ID))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertAttachment(t, res, "Reports.zip", "application/zip")
	assertArchiveEntries(t, raw, map[string]string{"Empty/": ""})

	const unsafe = "Files/Reports/bad\\name.txt"
	driveFixtureFile(t, filepath.Join(root, unsafe), []byte("unsafe archive name"))
	scanDriveDownloads(t, f.ti)
	res, raw = get(itemDownloadPath(folder.ID))
	assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_archive_name")
	if problem := downloadProblem(t, res, raw); !strings.Contains(problem.Detail, strconv.Quote(unsafe)) {
		t.Fatalf("invalid archive name response did not identify the item: %+v", problem)
	}
}

func TestDriveDownloadsNamedFolderCanBeOnlyRootItem(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	driveFixtureFile(t, filepath.Join(root, "Notes", "Welcome.md"), []byte("# Welcome"))
	scanDriveDownloads(t, f.ti)
	items := listDrive(t, f.ti, f.aliceCookie, "").Items
	if len(items) != 1 || items[0].Name != "Notes" {
		t.Fatalf("expected Notes to be the only root item, got %+v", items)
	}
	folder := items[0]
	res, raw := doJSONReq(t, f.ti, http.MethodGet, itemDownloadPath(folder.ID), nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertAttachment(t, res, "Notes.zip", "application/zip")
	assertArchiveEntries(t, raw, map[string]string{"Welcome.md": "# Welcome"})

	res, raw = doJSONReq(t, f.ti, http.MethodGet, selectionDownloadPath(folder.ID), nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertAttachment(t, res, "Drive selection.zip", "application/zip")
	assertArchiveEntries(t, raw, map[string]string{"Notes/": "", "Notes/Welcome.md": "# Welcome"})
}

func TestDriveDownloadsEnforceConfiguredArchiveBounds(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_DRIVE_ARCHIVE_MAX_ENTRIES": "3",
	}), testutil.WithTOMLBytes([]byte("[drive]\narchive_max_bytes = 8\n")))
	user, cookie := setupAdminHTTP(t, ti, "owner@example.test", "owner", isolationPassword)
	root := ti.WorkspaceStoragePath(t, user.WorkspaceID)
	first := filepath.Join(root, "Files", "first.txt")
	driveFixtureFile(t, first, []byte("1234"))
	driveFixtureFile(t, filepath.Join(root, "Files", "second.txt"), []byte("5678"))
	scanDriveDownloads(t, ti)
	folder := driveItemNamed(t, listDrive(t, ti, cookie, "").Items, "Files")
	endpoint := itemDownloadPath(folder.ID)
	res, raw := doJSONReq(t, ti, http.MethodGet, endpoint, nil, cookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertArchiveEntries(t, raw, map[string]string{"first.txt": "1234", "second.txt": "5678"})
	assertLimit := func() {
		t.Helper()
		for _, path := range []string{endpoint, endpoint + "?check=true"} {
			res, raw := doJSONReq(t, ti, http.MethodGet, path, nil, cookie, nil)
			assertAccountStatus(t, res, raw, http.StatusRequestEntityTooLarge, "archive_limit_exceeded")
			downloadProblem(t, res, raw)
		}
	}
	driveFixtureFile(t, first, []byte("12345"))
	assertLimit() // Uses live size despite the indexed four bytes.
	driveFixtureFile(t, first, []byte("1"))
	if err := os.Mkdir(filepath.Join(root, "Files", "Another folder"), 0o750); err != nil {
		t.Fatal(err)
	}
	scanDriveDownloads(t, ti)
	assertLimit() // Empty folders count towards the entry cap.
}

func TestDriveDownloadsAbortHTTPWhenAnArchiveEntryChanges(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	// The first file's compressed bytes exceed the loopback socket buffers.
	// With the client paused after the header, the second file cannot have
	// been streamed yet.
	data := make([]byte, 16<<20)
	if _, err := rand.Read(data); err != nil {
		t.Fatal(err)
	}
	driveFixtureFile(t, filepath.Join(root, "Files/first.bin"), data)
	last := filepath.Join(root, "Files/last.txt")
	driveFixtureFile(t, last, []byte("planned"))
	scanDriveDownloads(t, f.ti)
	folder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.ti.URL+itemDownloadPath(folder.ID), nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(f.aliceCookie)
	res, err := f.ti.Client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	assertAccountStatus(t, res, nil, http.StatusOK, "")
	assertAttachment(t, res, "Files.zip", "application/zip")
	var signature [4]byte
	if _, err := io.ReadFull(res.Body, signature[:]); err != nil || string(signature[:]) != "PK\x03\x04" {
		t.Fatalf("ZIP did not start streaming: %q, %v", signature, err)
	}
	driveFixtureFile(t, last, []byte("changed during the HTTP stream"))
	if _, err := io.Copy(io.Discard, res.Body); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("expected HTTP connection to abort, got %v", err)
	}
}

func TestDriveDownloadsHonorBearerReadScope(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	file := seedDownloadFile(t, f, "private.txt", "alice only")
	for _, test := range []struct {
		cookie *http.Cookie
		scope  string
		status int
		code   string
	}{
		{f.aliceCookie, auth.ScopeRead, http.StatusOK, ""},
		{f.aliceCookie, auth.ScopeWrite, http.StatusForbidden, "insufficient_scope"},
		{f.bobCookie, auth.ScopeRead, http.StatusNotFound, "not_found"},
	} {
		status, token := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, test.cookie, test.scope))
		if status != http.StatusOK || token.Access == "" {
			t.Fatalf("OAuth exchange returned %d", status)
		}
		for _, endpoint := range []string{itemDownloadPath(file.ID), selectionDownloadPath(file.ID)} {
			res, raw := doJSONReq(t, f.ti, http.MethodGet, endpoint, nil, nil, bearer(token.Access))
			assertAccountStatus(t, res, raw, test.status, test.code)
		}
	}
}

func assertAttachment(t *testing.T, res *http.Response, name, contentType string) {
	t.Helper()
	kind, params, err := mime.ParseMediaType(res.Header.Get("Content-Disposition"))
	if err != nil || kind != "attachment" || params["filename"] != name ||
		res.Header.Get("Content-Type") != contentType || res.Header.Get("X-Content-Type-Options") != "nosniff" ||
		res.Header.Get("Cache-Control") != "private, no-store" || res.Header.Get("Cross-Origin-Resource-Policy") != "same-origin" {
		t.Fatalf("invalid attachment headers %v: %v", res.Header, err)
	}
}

func downloadProblem(t *testing.T, res *http.Response, raw []byte) httpapi.Problem {
	t.Helper()
	problem := decodeIsolation[httpapi.Problem](t, raw)
	if res.Header.Get("Content-Disposition") != "" || res.Header.Get("Content-Type") != httpapi.ProblemContentType ||
		problem.RequestID == "" || problem.RequestID != res.Header.Get("X-Request-Id") {
		t.Fatalf("unexpected download problem: %v %q", res.Header, raw)
	}
	return problem
}

func assertArchiveEntries(t *testing.T, data []byte, want map[string]string) {
	t.Helper()
	archive, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	if len(archive.File) != len(want) {
		t.Fatalf("got %d ZIP entries, want %d", len(archive.File), len(want))
	}
	seen := make(map[string]bool)
	for _, file := range archive.File {
		content, ok := want[file.Name]
		if !ok || seen[file.Name] {
			t.Fatalf("unexpected ZIP entry %s", file.Name)
		}
		seen[file.Name] = true
		if strings.HasSuffix(file.Name, "/") {
			if !file.FileInfo().IsDir() {
				t.Fatalf("ZIP entry %s is not a directory", file.Name)
			}
			continue
		}
		raw, err := fs.ReadFile(archive, file.Name)
		if err != nil || string(raw) != content {
			t.Fatalf("ZIP entry %s got %q, want %q: %v", file.Name, raw, content, err)
		}
	}
}
