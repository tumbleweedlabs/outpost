package app_test

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func TestPublicSharePreviewUsesLiveScopedContent(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	data := []byte("%PDF-1.7\n%fixture PDF preview\n")
	item := seedPreviewBytes(t, f, "report.bin", data)
	link := createShareLinkForTest(t, f, item.ID, "PDF")
	public := "/api/v1/public/shares/" + extractShareToken(t, link.URL)
	other := seedDownloadFile(t, f, "unshared.txt", "private sibling")

	res, raw := doJSONReq(t, f.ti, http.MethodGet, public+"/metadata", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertPublicSharePrivacyHeaders(t, res)
	meta := decodeIsolation[map[string]any](t, raw)
	tag, _ := meta["etag"].(string)
	if meta["handler"] != "pdf" || tag == "" || res.Header.Get("ETag") != "" {
		t.Fatalf("expected content-inspected PDF metadata: %s", raw)
	}
	for _, field := range []string{"path", "item_id", "workspace_id"} {
		if _, present := meta[field]; present {
			t.Fatalf("unexpected private field %s in %s", field, raw)
		}
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/content?version="+url.QueryEscape(tag)+"&id="+other.ID, nil, nil,
		map[string]string{"Range": "bytes=0-4", "If-Range": tag})
	assertAccountStatus(t, res, raw, http.StatusPartialContent, "")
	assertPublicSharePrivacyHeaders(t, res)
	if !bytes.Equal(raw, data[:5]) || res.Header.Get("Content-Type") != "application/pdf" ||
		res.Header.Get("Content-Range") != fmt.Sprintf("bytes 0-4/%d", len(data)) ||
		res.Header.Get("Content-Security-Policy") != "default-src 'none'; sandbox" {
		t.Fatalf("unexpected PDF range: %q, %v", raw, res.Header)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodHead, public+"/content", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if res.ContentLength != int64(len(data)) || len(raw) != 0 || res.Header.Get("ETag") != tag {
		t.Fatalf("incorrect HEAD response: %s, %v", raw, res.Header)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/content", nil, nil,
		map[string]string{"Range": "bytes=0-4", "If-Range": `"older"`})
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if !bytes.Equal(raw, data) {
		t.Fatalf("stale If-Range yielded %q", raw)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/content", nil, nil, map[string]string{"Range": "bytes=5000-"})
	assertAccountStatus(t, res, raw, http.StatusRequestedRangeNotSatisfiable, "range_not_satisfiable")
	assertPublicSharePrivacyHeaders(t, res)
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/content?version=older", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")
	assertPublicSharePrivacyHeaders(t, res)
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/items/"+other.ID+"/content", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "")

	res, raw = doJSONReq(t, f.ti, http.MethodDelete, sharesAPIPath+"/"+link.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	for _, suffix := range []string{"/metadata", "/content", "/thumbnail"} {
		res, raw = doJSONReq(t, f.ti, http.MethodGet, public+suffix, nil, nil, map[string]string{"If-None-Match": tag})
		assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
		assertPublicSharePrivacyHeaders(t, res)
	}
}

func TestPublicShareDisplayPreviewRespectsUnlockAndRevocation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	photo := seedPreviewBytes(t, f, "large.png", append(makeTestPNG(t, 1921, 40), make([]byte, 10_000_001)...))
	res, raw := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]string{
		"item_id": photo.ID, "password": "large photo password",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	link := decodeIsolation[shares.ShareLink](t, raw)
	public := "/api/v1/public/shares/" + extractShareToken(t, link.URL)
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/preview", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusUnauthorized, "share_locked")
	assertPublicSharePrivacyHeaders(t, res)

	res, raw = doJSONReq(t, f.ti, http.MethodPost, public+"/unlock", map[string]string{"password": "large photo password"}, nil, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	unlock := res.Cookies()[0]
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/metadata", nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	meta := decodeIsolation[map[string]any](t, raw)
	if meta["display_preview_supported"] != true || meta["etag"] == nil {
		t.Fatalf("expected a selectable shared preview: %s", raw)
	}
	version := "?version=" + url.QueryEscape(meta["etag"].(string))
	headers := map[string]string{"Range": "bytes=0-11"}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/preview"+version, nil, unlock, headers)
	assertAccountStatus(t, res, raw, http.StatusPartialContent, "")
	assertPublicSharePrivacyHeaders(t, res)
	if string(raw[:4]) != "RIFF" || string(raw[8:]) != "WEBP" || res.Header.Get("Content-Type") != "image/webp" {
		t.Fatalf("expected a ranged WebP display preview: %q, %v", raw, res.Header)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/preview?version=stale", nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")
	res, raw = doJSONReq(t, f.ti, http.MethodDelete, sharesAPIPath+"/"+link.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/preview"+version, nil, unlock, headers)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
	assertPublicSharePrivacyHeaders(t, res)
}

func TestPublicFolderShareDisplayPreviewRespectsLiveScopeAndVersion(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	folder := driveCreateFolder(t, f, "", "Shared photos", nil)
	outside := driveCreateFolder(t, f, "", "Private photos", nil)
	photo := successfulUpload(t, f, folder.ID, "Large & bright.png",
		append(makeTestPNG(t, 1921, 40), make([]byte, 10_000_001)...), nil)
	link := createShareLinkForTest(t, f, folder.ID, "Shared photos")
	public := "/api/v1/public/shares/" + extractShareToken(t, link.URL)
	pathQuery := "?path=" + url.QueryEscape(photo.Name)

	res, raw := doJSONReq(t, f.ti, http.MethodGet, public+"/metadata"+pathQuery, nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	meta := decodeIsolation[map[string]any](t, raw)
	if meta["display_preview_supported"] != true || meta["etag"] == nil {
		t.Fatalf("expected a selectable scoped preview: %s", raw)
	}

	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/preview"+pathQuery+"&version=stale", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")

	preview := public + "/preview" + pathQuery + "&version=" + url.QueryEscape(meta["etag"].(string))
	res, raw = doJSONReq(t, f.ti, http.MethodGet, preview, nil, nil, map[string]string{"Range": "bytes=0-11"})
	assertAccountStatus(t, res, raw, http.StatusPartialContent, "")
	assertPublicSharePrivacyHeaders(t, res)
	if res.Header.Get("Content-Type") != "image/webp" || len(raw) != 12 || string(raw[8:]) != "WEBP" {
		t.Fatalf("expected a ranged WebP display preview: %q, %v", raw, res.Header)
	}

	driveTransfer(t, f, outside.ID, "move", []string{photo.ID})
	res, raw = doJSONReq(t, f.ti, http.MethodGet, preview, nil, nil, map[string]string{"If-None-Match": res.Header.Get("ETag")})
	assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
}

func TestPublicShareMarkdownPreviewUsesPlainText(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	note := "# Shared Note\n\n![Private photo](private.png)\n"
	item := seedDownloadFile(t, f, "Shared Note.md", note)
	res, raw := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]string{
		"item_id": item.ID, "password": "note share password",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	link := decodeIsolation[shares.ShareLink](t, raw)
	public := "/api/v1/public/shares/" + extractShareToken(t, link.URL)
	for _, suffix := range []string{"/metadata", "/content", "/thumbnail"} {
		res, raw = doJSONReq(t, f.ti, http.MethodGet, public+suffix, nil, nil, nil)
		assertAccountStatus(t, res, raw, http.StatusUnauthorized, "share_locked")
		assertPublicSharePrivacyHeaders(t, res)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodPost, public+"/unlock", map[string]string{"password": "note share password"}, nil,
		sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	unlock := res.Cookies()[0]
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/metadata", nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	meta := decodeIsolation[map[string]any](t, raw)
	if meta["language"] != "markdown" || meta["handler"] != "text" {
		t.Fatalf("expected Markdown source metadata: %s", raw)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/content", nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if string(raw) != note || !strings.HasPrefix(res.Header.Get("Content-Type"), "text/plain") {
		t.Fatalf("expected original Markdown as plain text: %q, %v", raw, res.Header)
	}
	assertPublicSharePrivacyHeaders(t, res)
}

func TestPublicShareThumbnailRetriesAndChecksLiveAccessOnS3(t *testing.T) {
	t.Parallel()
	const bucket = "share-preview"
	const key = "ws/Remote.png"
	now := time.Date(2026, 5, 1, 8, 0, 0, 0, time.UTC)
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	s3.Put(bucket, key, makeTestPNG(t, 601, 395), now)

	gate := make(chan struct{})
	release := sync.OnceFunc(func() { close(gate) })
	defer release()
	client := &http.Client{Transport: thumbnailS3Transport{gate: gate, next: s3.Client().Transport}}
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(client), testutil.WithStartTime(now))
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, bucket, "ws")
	waitDriveWatch(t, f.ti, f.aliceCookie, "polling", "ready", time.Time{})
	photo := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Remote.png")

	password := "thumbnail recipient password"
	res, raw := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]string{
		"item_id": photo.ID, "password": password, "expires_at": now.Add(5 * time.Minute).Format(time.RFC3339),
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	link := decodeIsolation[shares.ShareLink](t, raw)
	public := "/api/v1/public/shares/" + extractShareToken(t, link.URL)
	thumbnail := public + "/thumbnail"

	res, raw = doJSONReq(t, f.ti, http.MethodGet, thumbnail, nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusUnauthorized, "share_locked")
	assertPublicSharePrivacyHeaders(t, res)
	res, raw = doJSONReq(t, f.ti, http.MethodPost, public+"/unlock", map[string]string{"password": password}, nil, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	unlock := res.Cookies()[0]

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	stream := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, 0)
	res, raw = doJSONReq(t, f.ti, http.MethodGet, thumbnail, nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusAccepted, "")
	assertPublicSharePrivacyHeaders(t, res)
	if res.Header.Get("Retry-After") != "1" || len(raw) != 0 {
		t.Fatalf("pending thumbnail should send a retry interval and no bytes: %v, %q", res.Header, raw)
	}
	release()
	if ready := nextThumbnailReady(t, stream); ready.ItemID != photo.ID || ready.Variant != "thumb" {
		t.Fatalf("unexpected Workspace thumbnail notification: %+v", ready)
	}

	authenticated, cached := getThumbnail(t, f, photo.ID)
	s3.ResetStats()
	res, raw = doJSONReq(t, f.ti, http.MethodGet, thumbnail, nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertPublicSharePrivacyHeaders(t, res)
	tag := authenticated.Header.Get("ETag")
	if res.Header.Get("ETag") != tag || !bytes.Equal(raw, cached) || s3.HeadCount() == 0 || s3.GetCount() != 0 {
		t.Fatal("the Share Link should validate live S3 storage and serve the same cached thumbnail as Drive")
	}
	conditional := map[string]string{"If-None-Match": tag}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, thumbnail, nil, unlock, conditional)
	assertAccountStatus(t, res, raw, http.StatusNotModified, "")
	assertPublicSharePrivacyHeaders(t, res)
	res, raw = doJSONReq(t, f.ti, http.MethodGet, thumbnail, nil, nil, conditional)
	assertAccountStatus(t, res, raw, http.StatusUnauthorized, "share_locked")

	unprotected := createShareLinkForTest(t, f, photo.ID, "Still active")
	live := "/api/v1/public/shares/" + extractShareToken(t, unprotected.URL)
	f.ti.Clock.Advance(5 * time.Minute)
	for _, suffix := range []string{"/metadata", "/content", "/thumbnail"} {
		res, raw = doJSONReq(t, f.ti, http.MethodGet, public+suffix, nil, unlock, conditional)
		assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
		assertPublicSharePrivacyHeaders(t, res)
	}

	s3.Delete(bucket, key)
	for _, suffix := range []string{"/metadata", "/content", "/thumbnail"} {
		res, raw = doJSONReq(t, f.ti, http.MethodGet, live+suffix, nil, nil, conditional)
		assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
		assertPublicSharePrivacyHeaders(t, res)
	}
}

func TestPublicSharePreviewTrafficPreservesRequestAndLookupLimits(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	item := seedPreviewBytes(t, f, "ranges.pdf", []byte("%PDF-1.7\n%fixture PDF preview\n"))
	link := createShareLinkForTest(t, f, item.ID, "Range requests")
	public := "/api/v1/public/shares/" + extractShareToken(t, link.URL)
	headers := map[string]string{"Range": "bytes=0-4"}

	// PDF.js can issue many small ranges in a single rate-limit window.
	for range shares.DefaultMaxRequestsPerIP + 10 {
		res, raw := doJSONReq(t, f.ti, http.MethodGet, public+"/content", nil, nil, headers)
		assertAccountStatus(t, res, raw, http.StatusPartialContent, "")
	}
	res, raw := doJSONReq(t, f.ti, http.MethodGet, public+"/download", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")

	invalid := "/api/v1/public/shares/" + strings.Repeat("A", 22) + "/content"
	for range shares.DefaultMaxLookupFailuresPerIP {
		res, raw := doJSONReq(t, f.ti, http.MethodGet, invalid, nil, nil, headers)
		assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, invalid, nil, nil, headers)
	assertAccountStatus(t, res, raw, http.StatusTooManyRequests, "rate_limited")
	assertPublicSharePrivacyHeaders(t, res)
	if res.Header.Get("Retry-After") == "" {
		t.Fatal("rate limit response omitted Retry-After")
	}
}
