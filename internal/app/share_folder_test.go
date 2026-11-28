package app_test

import (
	"context"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/testutil"

	"github.com/tumbleweedlabs/outpost/internal/shares"
)

func TestPublicFolderShareListsOnlyItsCurrentFolder(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	parent := driveCreateFolder(t, f, "", "Private parent", nil)
	root := driveCreateFolder(t, f, parent.ID, "Shared folder", nil)
	nested := driveCreateFolder(t, f, root.ID, "Nested", nil)
	outside := driveCreateFolder(t, f, parent.ID, "Shared folder sibling", nil)
	for _, entry := range []struct{ parent, name string }{
		{root.ID, "Photo.txt"}, {root.ID, "Readme.md"}, {root.ID, ".private.txt"}, {root.ID, "Café.txt"},
		{nested.ID, "Other photo.txt"}, {outside.ID, "Outside photo.txt"},
	} {
		if _, err := f.ti.Instance.Drive().CreateFile(t.Context(), f.alice.WorkspaceID, entry.parent, entry.name, strings.NewReader(entry.name)); err != nil {
			t.Fatal(err)
		}
	}

	link := createShareLinkForTest(t, f, root.ID, "Folder share")
	public := "/api/v1/public/shares/" + extractShareToken(t, link.URL)
	res, raw := doJSONReq(t, f.ti, http.MethodGet, public, nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	share := decodeIsolation[shares.PublicShare](t, raw)
	if share.Kind != "folder" || share.Name != "Shared folder" {
		t.Fatalf("unexpected folder metadata: %s", raw)
	}

	for endpoint, want := range map[string][]string{
		"/entries":              {"Nested", "Café.txt", "Photo.txt", "Readme.md"},
		"/entries?filter=pHoTo": {"Photo.txt"},
		"/entries?filter=" + url.QueryEscape("CAFE\u0301"): {"Café.txt"},
		"/entries?path=Nested":                             {"Other photo.txt"},
	} {
		res, raw = doJSONReq(t, f.ti, http.MethodGet, public+endpoint, nil, nil, nil)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		assertPublicSharePrivacyHeaders(t, res)
		type entry struct{ Name string }
		page := decodeIsolation[struct{ Items []entry }](t, raw)
		if len(page.Items) != len(want) {
			t.Fatalf("%s: got %s, want %q", endpoint, raw, want)
		}
		for i, item := range page.Items {
			if item.Name != want[i] {
				t.Fatalf("%s: got %s, want %q", endpoint, raw, want)
			}
		}
		for _, secret := range []string{f.alice.WorkspaceID, root.ID, nested.ID, parent.Name, outside.Name, ".private.txt"} {
			if strings.Contains(string(raw), secret) {
				t.Fatalf("%s exposed %q in %s", endpoint, secret, raw)
			}
		}
	}
	for range shares.DefaultMaxRequestsPerIP + 1 {
		res, raw = doJSONReq(t, f.ti, http.MethodHead, public+"/download?path=Photo.txt", nil, nil, nil)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/entries", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
}

func TestPublicFolderShareReadsOnlyLiveDescendants(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := driveCreateFolder(t, f, "", "Shared folder", nil)
	nested := driveCreateFolder(t, f, root.ID, "Nested", nil)
	outside := driveCreateFolder(t, f, "", "Shared folder sibling", nil)
	makeFile := func(folder, name, text string) string {
		t.Helper()
		item, err := f.ti.Instance.Drive().CreateFile(t.Context(), f.alice.WorkspaceID, folder, name, strings.NewReader(text))
		if err != nil {
			t.Fatal(err)
		}
		return item.ID
	}
	note := makeFile(nested.ID, "Note.md", "# Public Note")
	asset := makeFile(root.ID, "Permit.md", "# Permit")
	makeFile(nested.ID, "Other.txt", "other")
	makeFile(root.ID, ".secret.txt", "private")
	makeFile(outside.ID, "Secret.txt", "outside")
	res, raw := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath,
		map[string]string{"item_id": root.ID, "password": "folder share password"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	link := decodeIsolation[shares.ShareLink](t, raw)
	public := "/api/v1/public/shares/" + extractShareToken(t, link.URL)

	selected := "?path=" + url.QueryEscape("Nested/Note.md")
	for _, endpoint := range []string{"/entries", "/download" + selected, "/metadata" + selected, "/content" + selected, "/thumbnail" + selected, "/archive"} {
		res, raw = doJSONReq(t, f.ti, http.MethodGet, public+endpoint, nil, nil, nil)
		assertAccountStatus(t, res, raw, http.StatusUnauthorized, "share_locked")
		assertPublicSharePrivacyHeaders(t, res)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodPost, public+"/unlock", map[string]string{"password": "folder share password"}, nil, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	unlock := res.Cookies()[0]

	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/metadata"+selected, nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if meta := decodeIsolation[map[string]any](t, raw); meta["language"] != "markdown" || meta["name"] != "Note.md" || meta["path"] != nil {
		t.Fatalf("incorrect scoped preview metadata: %s", raw)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/content"+selected, nil, unlock, map[string]string{"Range": "bytes=2-7"})
	assertAccountStatus(t, res, raw, http.StatusPartialContent, "")
	if string(raw) != "Public" {
		t.Fatalf("scoped preview bytes: %q", raw)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/download"+selected, nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if string(raw) != "# Public Note" || !strings.HasPrefix(res.Header.Get("Content-Disposition"), "attachment;") {
		t.Fatalf("scoped download: %q, %v", raw, res.Header)
	}
	for _, rel := range []string{".secret.txt", "../Shared folder sibling/Secret.txt", "Shared folder sibling/Secret.txt", "Nested/../.secret.txt"} {
		for _, op := range []string{"/metadata", "/content", "/thumbnail", "/download", "/entries", "/archive"} {
			res, raw = doJSONReq(t, f.ti, http.MethodGet, public+op+"?path="+url.QueryEscape(rel), nil, unlock, nil)
			assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
			assertPublicSharePrivacyHeaders(t, res)
		}
	}

	reference := public + "/reference?note=Nested%2FNote.md&name=Permit"
	res, raw = doJSONReq(t, f.ti, http.MethodGet, reference, nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertPublicSharePrivacyHeaders(t, res)
	if found := decodeIsolation[struct{ Path string }](t, raw); found.Path != "Permit.md" {
		t.Fatalf("scoped wikilink resolved incorrectly: %s", raw)
	}
	driveTransfer(t, f, outside.ID, "move", []string{asset})
	res, raw = doJSONReq(t, f.ti, http.MethodGet, reference, nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")

	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/archive", nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertPublicSharePrivacyHeaders(t, res)
	if res.Header.Get("Content-Type") != "application/zip" {
		t.Fatalf("incorrect ZIP response: %v", res.Header)
	}
	assertArchiveEntries(t, raw, map[string]string{
		"Shared folder/": "", "Shared folder/Nested/": "",
		"Shared folder/Nested/Note.md": "# Public Note", "Shared folder/Nested/Other.txt": "other",
	})

	driveTransfer(t, f, outside.ID, "move", []string{note})
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/content"+selected, nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
	note = driveTransfer(t, f, nested.ID, "move", []string{note})[0].ID
	trashDriveSelection(t, f, note)
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/download"+selected, nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")

	localRoot := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	if err := os.Remove(filepath.Join(localRoot, "Shared folder", "Nested", "Other.txt")); err != nil {
		t.Fatal(err)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/entries?path=Nested", nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if !strings.Contains(string(raw), `"items":[]`) {
		t.Fatalf("stale descendant listed: %s", raw)
	}

	res, raw = doJSONReq(t, f.ti, http.MethodPatch, sharesAPIPath+"/"+link.ID,
		map[string]string{"password": "new folder share password"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/entries", nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusUnauthorized, "share_locked")
	trashDriveSelection(t, f, root.ID)
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/entries", nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
}

func TestPublicFolderShareOnS3UsesLiveArchiveBounds(t *testing.T) {
	t.Parallel()
	const bucket = "folder-share"
	const prefix = "ws"
	now := time.Date(2026, 5, 1, 8, 0, 0, 0, time.UTC)
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	for name, data := range map[string]string{
		"ws/Shared/Nested/one.txt":       "1234",
		"ws/Shared/two.txt":              "5678",
		"ws/Shared/.obsidian/secret.txt": "private settings",
		"ws/Shared sibling/outside.txt":  "unshared",
	} {
		s3.Put(bucket, name, []byte(data), now)
	}
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithEnv(map[string]string{
		"OUTPOST_DRIVE_ARCHIVE_MAX_ENTRIES": "4",
		"OUTPOST_DRIVE_ARCHIVE_MAX_BYTES":   "8",
	}))
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, bucket, prefix)
	waitDriveWatch(t, f.ti, f.aliceCookie, "polling", "ready", time.Time{})
	root := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Shared")
	link := createShareLinkForTest(t, f, root.ID, "Shared S3 folder")
	public := "/api/v1/public/shares/" + extractShareToken(t, link.URL)

	res, raw := doJSONReq(t, f.ti, http.MethodGet, public+"/archive", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertArchiveEntries(t, raw, map[string]string{
		"Shared/": "", "Shared/Nested/": "", "Shared/Nested/one.txt": "1234", "Shared/two.txt": "5678",
	})
	s3.Put(bucket, "ws/Shared/two.txt", []byte("longer"), now.Add(time.Second))
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/archive?check=true", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusRequestEntityTooLarge, "archive_limit_exceeded")
	assertPublicSharePrivacyHeaders(t, res)
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/archive?path=Nested", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertArchiveEntries(t, raw, map[string]string{"Nested/": "", "Nested/one.txt": "1234"})

	s3.Delete(bucket, "ws/Shared/Nested/one.txt")
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/entries?path=Nested", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/content?path=Nested%2Fone.txt", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/archive", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertArchiveEntries(t, raw, map[string]string{"Shared/": "", "Shared/two.txt": "longer"})
	s3.Delete(bucket, "ws/Shared/two.txt")
	s3.Delete(bucket, "ws/Shared/.obsidian/secret.txt")
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public, nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
}

func TestPublicFolderArchiveKeepsGrantedUnlockAndLimitsConcurrentClient(t *testing.T) {
	t.Parallel()
	const bucket = "folder-share-stream"
	now := time.Date(2026, 5, 1, 8, 0, 0, 0, time.UTC)
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	s3.Put(bucket, "ws/Shared/first.bin", []byte("first"), now)
	s3.Put(bucket, "ws/Shared/second.bin", []byte("second"), now)

	transport := &publicArchiveS3Transport{
		started: make(chan struct{}), proceed: make(chan struct{}), next: s3.Client().Transport,
	}
	release := sync.OnceFunc(func() { close(transport.proceed) })
	defer release()
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(&http.Client{Transport: transport}), testutil.WithStartTime(now))
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, bucket, "ws")
	waitDriveWatch(t, f.ti, f.aliceCookie, "polling", "ready", time.Time{})
	root := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Shared")
	res, raw := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath,
		map[string]string{"item_id": root.ID, "password": "folder share password"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	link := decodeIsolation[shares.ShareLink](t, raw)
	public := "/api/v1/public/shares/" + extractShareToken(t, link.URL)
	res, raw = doJSONReq(t, f.ti, http.MethodPost, public+"/unlock", map[string]string{"password": "folder share password"}, nil, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	unlock := res.Cookies()[0]

	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.ti.URL+public+"/archive", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(unlock)
	type archiveResponse struct {
		status int
		data   []byte
		err    error
	}
	done := make(chan archiveResponse, 1)
	go func() {
		res, err := f.ti.Client.Do(req)
		if err != nil {
			done <- archiveResponse{err: err}
			return
		}
		defer res.Body.Close()
		data, err := io.ReadAll(res.Body)
		done <- archiveResponse{status: res.StatusCode, data: data, err: err}
	}()
	select {
	case <-transport.started:
	case result := <-done:
		t.Fatalf("archive ended before reading its first file: HTTP %d, %v", result.status, result.err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}

	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/archive?check=true", nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusTooManyRequests, "rate_limited")
	f.ti.Clock.Advance(shares.UnlockLifetime + time.Second)
	release()
	result := <-done
	if result.err != nil || result.status != http.StatusOK {
		t.Fatalf("in-flight archive was interrupted by unlock expiry: HTTP %d, %v", result.status, result.err)
	}
	assertArchiveEntries(t, result.data, map[string]string{"Shared/": "", "Shared/first.bin": "first", "Shared/second.bin": "second"})
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/archive?check=true", nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusUnauthorized, "share_locked")
}

type publicArchiveS3Transport struct {
	started chan struct{}
	proceed chan struct{}
	once    sync.Once
	next    http.RoundTripper
}

func (t *publicArchiveS3Transport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/Shared/first.bin") {
		t.once.Do(func() { close(t.started) })
		select {
		case <-t.proceed:
		case <-r.Context().Done():
			return nil, r.Context().Err()
		}
	}
	return t.next.RoundTrip(r)
}
