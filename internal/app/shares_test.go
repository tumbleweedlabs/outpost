package app_test

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func createShareLinkForTest(t *testing.T, f isolationFixture, itemID, label string) shares.ShareLink {
	t.Helper()
	res, raw := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]any{
		"item_id": itemID,
		"label":   label,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	return decodeIsolation[shares.ShareLink](t, raw)
}

func getShareLinkForTest(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, id string) shares.ShareLink {
	t.Helper()
	res, raw := doJSONReq(t, ti, http.MethodGet, sharesAPIPath+"/"+id, nil, cookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	return decodeIsolation[shares.ShareLink](t, raw)
}

func listShareLinksForTest(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, query string) pagination.Page[shares.ShareLink] {
	t.Helper()
	res, raw := doJSONReq(t, ti, http.MethodGet, sharesAPIPath+query, nil, cookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	return decodeIsolation[pagination.Page[shares.ShareLink]](t, raw)
}

func extractShareToken(t *testing.T, shareURL string) string {
	t.Helper()
	u, err := url.Parse(shareURL)
	if err != nil {
		t.Fatalf("parse share url %q: %v", shareURL, err)
	}
	token, ok := strings.CutPrefix(u.Path, "/s/")
	if !ok || token == "" || strings.Contains(token, "/") {
		t.Fatalf("unexpected share URL path %q", u.Path)
	}
	return token
}

func assertPublicSharePrivacyHeaders(t *testing.T, res *http.Response) {
	t.Helper()
	if got := res.Header.Get("Referrer-Policy"); got != "no-referrer" {
		t.Fatalf("Referrer-Policy = %q, want no-referrer", got)
	}
	if got := res.Header.Get("X-Robots-Tag"); got != "noindex, nofollow" {
		t.Fatalf("X-Robots-Tag = %q, want noindex, nofollow", got)
	}
	if got := res.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("Cache-Control = %q, want private, no-store", got)
	}
	if got := res.Header.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options = %q, want nosniff", got)
	}
}

func assertPublicUnavailable(t *testing.T, ti *testutil.TestInstance, token string) {
	t.Helper()
	res, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/public/shares/"+token, nil, nil, nil)
	assertAccountStatus(t, res, body, http.StatusNotFound, "share_unavailable")
	assertPublicSharePrivacyHeaders(t, res)
	if !bytes.Contains(body, []byte("This link is no longer available")) {
		t.Fatalf("unexpected unavailable body: %s", body)
	}

	res, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/public/shares/"+token+"/download", nil, nil, nil)
	assertAccountStatus(t, res, body, http.StatusNotFound, "share_unavailable")
	assertPublicSharePrivacyHeaders(t, res)

	res, body = doJSONReq(t, ti, http.MethodGet, "/s/"+token, nil, nil, nil)
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("GET /s/%s status = %d, want 404; body: %s", token, res.StatusCode, body)
	}
	assertPublicSharePrivacyHeaders(t, res)
	htmlBody := string(body)
	if !strings.Contains(htmlBody, "This link is no longer available") ||
		strings.Contains(htmlBody, "og:image") ||
		strings.Contains(htmlBody, "twitter:image") {
		t.Fatalf("unexpected unavailable /s HTML: %s", htmlBody)
	}
}

func TestShareLinksMultipleNamedEditCopyRevokeAndAnonymousDownload(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	filesFolder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")

	// Folders are rejected in #76 read-only file Share Links core.
	res, raw := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]any{
		"item_id": filesFolder.ID,
		"label":   "Folder attempt",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "unsupported_share_target")

	// Seed a scriptable HTML file to verify safe download headers and text-only unfurls.
	report, err := f.ti.Instance.Drive().CreateFile(t.Context(), f.alice.WorkspaceID, filesFolder.ID, "Quarterly & Report.html", strings.NewReader("<script>alert('xss')</script>secret-body-excerpt"))
	if err != nil {
		t.Fatal(err)
	}

	// Idempotent creation with expiration + label.
	exp1 := f.ti.Clock.Now().Add(2 * time.Hour).UTC()
	headers := sameOriginHeaders(f.ti)
	headers["Idempotency-Key"] = "2c7f7c4f-51ef-4f16-a0a8-d01f1f720f9e"
	res, raw1 := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]any{
		"item_id":    report.ID,
		"label":      "Board copy",
		"expires_at": exp1.Format(time.RFC3339),
	}, f.aliceCookie, headers)
	assertAccountStatus(t, res, raw1, http.StatusCreated, "")
	link1 := decodeIsolation[shares.ShareLink](t, raw1)

	// Replay returns the exact same Share Link.
	res, rawReplay := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]any{
		"item_id":    report.ID,
		"label":      "Board copy",
		"expires_at": exp1.Format(time.RFC3339),
	}, f.aliceCookie, headers)
	assertAccountStatus(t, res, rawReplay, http.StatusCreated, "")
	if !bytes.Equal(raw1, rawReplay) {
		t.Fatalf("idempotent replay mismatch:\nwant: %s\ngot:  %s", raw1, rawReplay)
	}

	// Second independent link on the same file with no expiration.
	link2 := createShareLinkForTest(t, f, report.ID, "Auditor copy")
	if link1.ID == link2.ID || link1.URL == link2.URL {
		t.Fatalf("expected distinct independent Share Links: %+v vs %+v", link1, link2)
	}
	token1 := extractShareToken(t, link1.URL)
	token2 := extractShareToken(t, link2.URL)
	if len(token1) != 22 || len(token2) != 22 {
		t.Fatalf("expected 22-char opaque 128-bit base64url tokens, got %q and %q", token1, token2)
	}

	// Verify SQLite stores SHA-256 token_hash and DEK-encrypted ciphertext, never plaintext token.
	var storedHash, storedCipher string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		"SELECT token_hash, token_ciphertext FROM share_links WHERE id = ?", link1.ID,
	).Scan(&storedHash, &storedCipher); err != nil {
		t.Fatal(err)
	}
	wantHash := sha256.Sum256([]byte(token1))
	if storedHash != hex.EncodeToString(wantHash[:]) {
		t.Fatalf("stored token_hash = %q, want sha256(%q)", storedHash, token1)
	}
	if strings.Contains(storedCipher, token1) || !strings.Contains(storedCipher, `"alg"`) {
		t.Fatalf("stored token_ciphertext does not look envelope-encrypted: %q", storedCipher)
	}

	// Owner can list and re-copy both links independently.
	listed := listShareLinksForTest(t, f.ti, f.aliceCookie, "?item_id="+report.ID)
	if len(listed.Items) != 2 {
		t.Fatalf("expected 2 links for file, got %+v", listed.Items)
	}
	for _, item := range listed.Items {
		if !item.CanCopy || item.URL == "" || item.Status != shares.StatusActive {
			t.Fatalf("expected active copyable link, got %+v", item)
		}
	}

	// Edit link2 label (including multibyte Unicode > 128 bytes but <= 128 chars) and expiration in place without rotating its URL.
	exp2 := f.ti.Clock.Now().Add(48 * time.Hour).UTC()
	unicodeLabel := strings.Repeat("共有", 40) // 80 chars, 240 UTF-8 bytes
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, sharesAPIPath+"/"+link2.ID, map[string]any{
		"label":      unicodeLabel,
		"expires_at": exp2.Format(time.RFC3339),
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	editedUnicode := decodeIsolation[shares.ShareLink](t, raw)
	if editedUnicode.URL != link2.URL || editedUnicode.Label != unicodeLabel {
		t.Fatalf("unicode label edit failed: %+v", editedUnicode)
	}

	res, raw = doJSONReq(t, f.ti, http.MethodPatch, sharesAPIPath+"/"+link2.ID, map[string]any{
		"label":      "External auditor",
		"expires_at": exp2.Format(time.RFC3339),
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	edited := decodeIsolation[shares.ShareLink](t, raw)
	if edited.URL != link2.URL || edited.Label != "External auditor" || edited.ExpiresAt == nil || !edited.ExpiresAt.Equal(exp2) {
		t.Fatalf("in-place edit changed URL or fields unexpectedly: %+v", edited)
	}

	// Clear expiration in place.
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, sharesAPIPath+"/"+link2.ID, map[string]any{
		"clear_expiration": true,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	cleared := decodeIsolation[shares.ShareLink](t, raw)
	if cleared.URL != link2.URL || cleared.ExpiresAt != nil {
		t.Fatalf("clear_expiration did not remove expiry cleanly: %+v", cleared)
	}

	// Anonymous recipient opens metadata, /s/<token> unfurl page, full download, and Range download.
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token1, nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertPublicSharePrivacyHeaders(t, res)
	pub := decodeIsolation[shares.PublicShare](t, raw)
	if pub.Name != report.Name || pub.Kind != "file" || pub.DownloadURL != "/api/v1/public/shares/"+token1+"/download" {
		t.Fatalf("unexpected public metadata: %+v", pub)
	}
	if bytes.Contains(raw, []byte(f.alice.Email)) || bytes.Contains(raw, []byte(f.alice.WorkspaceID)) || bytes.Contains(raw, []byte("Files/")) {
		t.Fatalf("public share metadata leaked private owner or path info: %s", raw)
	}

	// /s/<token> injects conservative text-only unfurl tags without og:image, owner, path, or body.
	res, pageBody := doJSONReq(t, f.ti, http.MethodGet, "/s/"+token1, nil, nil, nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("GET /s/%s status = %d, want 200", token1, res.StatusCode)
	}
	assertPublicSharePrivacyHeaders(t, res)
	pageHTML := string(pageBody)
	if !strings.Contains(pageHTML, "Quarterly &amp; Report.html") ||
		!strings.Contains(pageHTML, "Shared via Outpost") ||
		!strings.Contains(pageHTML, `name="referrer" content="no-referrer"`) ||
		strings.Contains(pageHTML, "og:image") ||
		strings.Contains(pageHTML, "twitter:image") ||
		strings.Contains(pageHTML, "secret-body-excerpt") ||
		strings.Contains(pageHTML, f.alice.Email) ||
		strings.Contains(pageHTML, "Files/") {
		t.Fatalf("unexpected /s/<token> HTML unfurl: %s", pageHTML)
	}

	// Download serves attachment + sandbox CSP + nosniff + Range passthrough.
	res, dlBody := doJSONReq(t, f.ti, http.MethodGet, pub.DownloadURL, nil, nil, nil)
	assertAccountStatus(t, res, dlBody, http.StatusOK, "")
	assertPublicSharePrivacyHeaders(t, res)
	if !strings.HasPrefix(res.Header.Get("Content-Disposition"), "attachment;") {
		t.Fatalf("Content-Disposition = %q, want attachment", res.Header.Get("Content-Disposition"))
	}
	if res.Header.Get("Content-Security-Policy") != "default-src 'none'; sandbox" {
		t.Fatalf("Content-Security-Policy = %q", res.Header.Get("Content-Security-Policy"))
	}
	if res.Header.Get("Content-Type") != "application/octet-stream" {
		t.Fatalf("Content-Type = %q, want application/octet-stream", res.Header.Get("Content-Type"))
	}
	if string(dlBody) != "<script>alert('xss')</script>secret-body-excerpt" {
		t.Fatalf("unexpected downloaded bytes: %q", dlBody)
	}
	etag := res.Header.Get("ETag")
	res, partial := doJSONReq(t, f.ti, http.MethodGet, pub.DownloadURL, nil, nil, map[string]string{
		"Range":    "bytes=0-7",
		"If-Range": etag,
	})
	if res.StatusCode != http.StatusPartialContent || string(partial) != "<script>" {
		t.Fatalf("range download status=%d body=%q", res.StatusCode, partial)
	}
	assertPublicSharePrivacyHeaders(t, res)

	// Advance clock past link1 expiration: link1 returns generic 404, link2 stays active.
	f.ti.Clock.Advance(3 * time.Hour)
	assertPublicUnavailable(t, f.ti, token1)
	if got := getShareLinkForTest(t, f.ti, f.aliceCookie, link1.ID); got.Status != shares.StatusExpired {
		t.Fatalf("expired link owner status = %q, want expired", got.Status)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token2, nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")

	// Fail closed if password_hash is present before #77 unlock exists: JSON/download return 404 and /s serves generic unfurl only.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), "UPDATE share_links SET password_hash = 'locked' WHERE id = ?", link2.ID); err != nil {
		t.Fatal(err)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token2, nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token2+"/download", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
	res, lockedHTML := doJSONReq(t, f.ti, http.MethodGet, "/s/"+token2, nil, nil, nil)
	if res.StatusCode != http.StatusOK || strings.Contains(string(lockedHTML), report.Name) || !strings.Contains(string(lockedHTML), "Shared via Outpost") {
		t.Fatalf("locked /s unfurl leaked filename or wrong status=%d: %s", res.StatusCode, lockedHTML)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), "UPDATE share_links SET password_hash = NULL WHERE id = ?", link2.ID); err != nil {
		t.Fatal(err)
	}

	// Revoke link2 independently; revoked link cannot be edited and returns generic 404.
	res, raw = doJSONReq(t, f.ti, http.MethodDelete, sharesAPIPath+"/"+link2.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	assertPublicUnavailable(t, f.ti, token2)
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, sharesAPIPath+"/"+link2.ID, map[string]string{"label": "Nope"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusConflict, "share_revoked")

	// Metadata-only audit logs record share lifecycle without leaking filenames, labels, or tokens.
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/security/activity", nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	activityText := string(raw)
	for _, action := range []string{"share.created", "share.updated", "share.revoked"} {
		if !strings.Contains(activityText, action) {
			t.Fatalf("expected %q in user security activity: %s", action, activityText)
		}
	}
	for _, secret := range []string{token1, token2, report.Name, "Board copy", "External auditor"} {
		if strings.Contains(activityText, secret) {
			t.Fatalf("audit activity leaked sensitive value %q: %s", secret, activityText)
		}
	}

	// Verify OAuth Bearer scope enforcement: workspace:read allows GET, blocks writes.
	status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.aliceCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("oauth token exchange failed: %d", status)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, sharesAPIPath+"?item_id="+report.ID, nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	res, raw = doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]string{"item_id": report.ID}, nil, bearer(tokens.Access))
	assertAccountStatus(t, res, raw, http.StatusForbidden, "insufficient_scope")
}

func TestShareLinksPreservedAcrossReplaceAndMovesAndRevokedOnTrashAndDelete(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	waitDriveWatch(t, f.ti, f.aliceCookie, "watch", "ready", time.Time{})
	filesFolder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	project := driveCreateFolder(t, f, filesFolder.ID, "Project", nil)

	// Upload v1 via simple upload endpoint, share it, then replace in place with If-Match.
	res, raw := doJSONReq(t, f.ti, http.MethodPost,
		driveUploadPath+"?parent_id="+project.ID+"&name=Spec.txt",
		rawRequestBody{contentType: "application/octet-stream", bytes: []byte("version one")},
		f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	etagV1 := res.Header.Get("ETag")
	spec := decodeIsolation[struct {
		ID string `json:"id"`
	}](t, raw)

	link := createShareLinkForTest(t, f, spec.ID, "Spec link")
	token := extractShareToken(t, link.URL)

	replaceHeaders := sameOriginHeaders(f.ti)
	replaceHeaders["If-Match"] = etagV1
	res, raw = doJSONReq(t, f.ti, http.MethodPost,
		driveUploadPath+"?parent_id="+project.ID+"&name=Spec.txt&collision=replace",
		rawRequestBody{contentType: "application/octet-stream", bytes: []byte("version two updated")},
		f.aliceCookie, replaceHeaders)
	assertAccountStatus(t, res, raw, http.StatusOK, "")

	res, dl := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token+"/download", nil, nil, nil)
	assertAccountStatus(t, res, dl, http.StatusOK, "")
	if string(dl) != "version two updated" {
		t.Fatalf("replaced file bytes = %q, want version two updated", dl)
	}

	// Rename inside Outpost: link survives and reflects new filename.
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, driveItemsPath+"/"+spec.ID,
		map[string]string{"name": "Spec-v2.txt"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token, nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if pub := decodeIsolation[shares.PublicShare](t, raw); pub.Name != "Spec-v2.txt" {
		t.Fatalf("renamed file public name = %q, want Spec-v2.txt", pub.Name)
	}

	// External move with temporary disappearance: immediately returns 404 while missing,
	// then resumes under the new name after reconciliation matches content hash.
	detached := filepath.Join(t.TempDir(), "moved-out.txt")
	if err := os.Rename(filepath.Join(root, "Files", "Project", "Spec-v2.txt"), detached); err != nil {
		t.Fatal(err)
	}
	// Immediate denial even before watcher scan finishes.
	assertPublicUnavailable(t, f.ti, token)
	eventuallyDrive(t, 5*time.Second, "owner sees target_missing during grace window", func() bool {
		return getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID).Status == shares.StatusTargetMissing
	})
	// Re-create with same bytes in Project folder within grace window -> reconciled by size+hash.
	driveFixtureFile(t, filepath.Join(root, "Files", "Project", "Spec-v3.txt"), []byte("version two updated"))
	eventuallyDrive(t, 5*time.Second, "matched external move restores share link", func() bool {
		return getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID).Status == shares.StatusActive
	})
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token, nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if pub := decodeIsolation[shares.PublicShare](t, raw); pub.Name != "Spec-v3.txt" {
		t.Fatalf("externally moved file public name = %q, want Spec-v3.txt", pub.Name)
	}

	// Check Trash impact on ancestor folder: counts descendant file's active link!
	res, raw = doJSONReq(t, f.ti, http.MethodPost, driveTrashPath+"/impact",
		trashSelection(project.ID), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	impact := decodeIsolation[shares.TrashImpact](t, raw)
	if impact.ActiveShareCount != 1 || impact.AffectedItemCount != 1 {
		t.Fatalf("unexpected ancestor folder Trash impact: %+v", impact)
	}

	// Trashing the ancestor folder immediately and permanently revokes descendant Share Links.
	trashDriveSelection(t, f, project.ID)
	assertPublicUnavailable(t, f.ti, token)
	if got := getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID); got.Status != shares.StatusRevoked || got.RevokedReason != "trashed" {
		t.Fatalf("descendant link after folder trash = %+v, want revoked/trashed", got)
	}

	// Restoring the folder keeps restored descendants strictly private.
	restoreDriveItem(t, f, project.ID)
	assertPublicUnavailable(t, f.ti, token)
	if got := getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID); got.Status != shares.StatusRevoked {
		t.Fatalf("restored item reactivated old link: %+v", got)
	}

	// External final deletion: grace window expires -> permanently revokes link,
	// and recreating a file at the same path gets a new item_id and never reactivates the link.
	doomed, err := f.ti.Instance.Drive().CreateFile(t.Context(), f.alice.WorkspaceID, filesFolder.ID, "Ephemeral.txt", strings.NewReader("temporary"))
	if err != nil {
		t.Fatal(err)
	}
	doomedLink := createShareLinkForTest(t, f, doomed.ID, "Ephemeral link")
	doomedToken := extractShareToken(t, doomedLink.URL)
	if err := os.Remove(filepath.Join(root, "Files", "Ephemeral.txt")); err != nil {
		t.Fatal(err)
	}
	assertPublicUnavailable(t, f.ti, doomedToken)
	eventuallyDrive(t, 6*time.Second, "final external deletion permanently revokes share link", func() bool {
		got := getShareLinkForTest(t, f.ti, f.aliceCookie, doomedLink.ID)
		return got.Status == shares.StatusRevoked && got.RevokedReason == "target_deleted"
	})
	driveFixtureFile(t, filepath.Join(root, "Files", "Ephemeral.txt"), []byte("brand new file at same path"))
	scanDriveDownloads(t, f.ti)
	assertPublicUnavailable(t, f.ti, doomedToken)
}

func TestShareLinksOwnerSuspensionDeletionAndMasterKeyRecovery(t *testing.T) {
	t.Parallel()
	key1Bytes := make([]byte, 32)
	key2Bytes := make([]byte, 32)
	_, _ = rand.Read(key1Bytes)
	_, _ = rand.Read(key2Bytes)
	key1 := "k1:" + base64.StdEncoding.EncodeToString(key1Bytes)
	key2 := "k2:" + base64.StdEncoding.EncodeToString(key2Bytes)

	f := newIsolationFixture(t, testutil.WithEnv(map[string]string{"OUTPOST_MASTER_KEY": key1}))
	file := seedDownloadFile(t, f, "Manual.txt", "owner lifecycle content")
	link := createShareLinkForTest(t, f, file.ID, "Pre-reset link")
	token := extractShareToken(t, link.URL)

	// Suspending owner pauses links immediately; unsuspending resumes active links.
	res, raw := doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+f.alice.ID,
		map[string]string{"status": "suspended"}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertPublicUnavailable(t, f.ti, token)

	res, raw = doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+f.alice.ID,
		map[string]string{"status": "active"}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	res, dl := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token+"/download", nil, nil, nil)
	assertAccountStatus(t, res, dl, http.StatusOK, "")
	if string(dl) != "owner lifecycle content" {
		t.Fatalf("download after unsuspension = %q", dl)
	}

	// Master Key loss & offline recovery: existing link remains resolvable and revocable
	// via token_hash, losing only encrypted URL copy; newly created links copy normally.
	dataDir := f.ti.DataDir
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	store, err := db.Open(t.Context(), db.OpenOptions{DataDir: dataDir})
	if err != nil {
		t.Fatal(err)
	}
	ring2, err := crypto.ParseKeyRing(key2)
	if err != nil {
		t.Fatal(err)
	}
	result, err := crypto.ResetUnreadableOffline(t.Context(), store, ring2)
	ring2.Zeroize()
	_ = store.Close()
	if err != nil || result.ShareLinkCopies != 1 {
		t.Fatalf("ResetUnreadableOffline = %+v, err = %v", result, err)
	}

	f.ti = testutil.NewTestInstance(t,
		testutil.WithDataDir(dataDir),
		testutil.WithEnv(map[string]string{"OUTPOST_MASTER_KEY": key2}),
	)
	f.adminCookie = loginAccount(t, f.ti, "admin", isolationPassword)
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	f.aliceCookie = loginAccount(t, f.ti, "alice", isolationPassword)

	// Pre-reset link still serves anonymously via token_hash!
	res, dl = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token+"/download", nil, nil, nil)
	assertAccountStatus(t, res, dl, http.StatusOK, "")
	if string(dl) != "owner lifecycle content" {
		t.Fatalf("pre-reset link download after Master Key recovery = %q", dl)
	}
	// Owner sees active link with can_copy=false and empty URL, and can still revoke it.
	recoveredView := getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID)
	if recoveredView.Status != shares.StatusActive || recoveredView.CanCopy || recoveredView.URL != "" {
		t.Fatalf("pre-reset link view after Master Key recovery = %+v", recoveredView)
	}
	// New link created after recovery uses the fresh DEK and is copyable.
	postReset := createShareLinkForTest(t, f, file.ID, "Post-reset link")
	if !postReset.CanCopy || postReset.URL == "" {
		t.Fatalf("post-reset link should be copyable: %+v", postReset)
	}
	postToken := extractShareToken(t, postReset.URL)
	// Revoke pre-reset link by ID.
	res, raw = doJSONReq(t, f.ti, http.MethodDelete, sharesAPIPath+"/"+link.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	assertPublicUnavailable(t, f.ti, token)

	// Deleting owner permanently purges all Share Links.
	res, raw = doJSONReq(t, f.ti, http.MethodDelete, adminUserPath+"/"+f.alice.ID, nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	assertPublicUnavailable(t, f.ti, postToken)
	var remaining int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), "SELECT COUNT(*) FROM share_links WHERE user_id = ?", f.alice.ID).Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	if remaining != 0 {
		t.Fatalf("expected 0 share_links after owner deletion, got %d", remaining)
	}
}

func TestShareLinksInstancePauseAndRateLimits(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t,
		testutil.WithEnv(map[string]string{"OUTPOST_TRUSTED_PROXIES": "127.0.0.1/32"}),
		testutil.WithShareRateLimit(shares.RateLimitConfig{
			MaxLookupFailuresPerIP: 3,
			MaxRequestsPerIP:       50,
			Window:                 time.Minute,
		}),
	)
	file := seedDownloadFile(t, f, "Policy.txt", "governed content")
	link := createShareLinkForTest(t, f, file.ID, "Governed link")
	token := extractShareToken(t, link.URL)

	// Capabilities initially advertise share_links=true.
	res, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/capabilities", nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if !strings.Contains(string(raw), `"share_links":true`) {
		t.Fatalf("expected share_links:true in capabilities: %s", raw)
	}

	// Admin pauses sharing Instance-wide (audited).
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings",
		map[string]any{"shares_enabled": false}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")

	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/capabilities", nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if !strings.Contains(string(raw), `"share_links":false`) {
		t.Fatalf("expected share_links:false while paused: %s", raw)
	}

	// New links are blocked while paused.
	res, raw = doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath,
		map[string]string{"item_id": file.ID, "label": "Blocked"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusForbidden, "sharing_paused")

	// Existing link returns generic 404 on public endpoints, and owner sees status "paused".
	assertPublicUnavailable(t, f.ti, token)
	if got := getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID); got.Status != shares.StatusPaused {
		t.Fatalf("owner link status while paused = %q, want paused", got.Status)
	}

	// Admin resumes sharing: link works again and both pause/resume were audited.
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings",
		map[string]any{"shares_enabled": true}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	res, dl := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token+"/download", nil, nil, map[string]string{"X-Forwarded-For": "203.0.113.5"})
	assertAccountStatus(t, res, dl, http.StatusOK, "")
	if string(dl) != "governed content" {
		t.Fatalf("download after resume = %q", dl)
	}

	for _, action := range []string{"admin.sharing_paused", "admin.sharing_resumed"} {
		var count int
		if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
			"SELECT COUNT(*) FROM audit_logs WHERE action = ?", action,
		).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count != 1 {
			t.Fatalf("expected 1 audit_logs row for %s, got %d", action, count)
		}
	}

	// Per-IP token probing rate limit triggers 429 + Retry-After, isolated by trusted client IP.
	attacker := map[string]string{"X-Forwarded-For": "203.0.113.10"}
	otherIP := map[string]string{"X-Forwarded-For": "203.0.113.20"}
	for range 3 {
		res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/AAAAAAAAAAAAAAAAAAAAAA", nil, nil, attacker)
		assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token, nil, nil, attacker)
	assertAccountStatus(t, res, raw, http.StatusTooManyRequests, "rate_limited")
	if res.Header.Get("Retry-After") == "" {
		t.Fatal("expected Retry-After header on 429")
	}
	// Another IP is unaffected.
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token, nil, nil, otherIP)
	assertAccountStatus(t, res, raw, http.StatusOK, "")

	// Advancing clock past window lifts the rate limit.
	f.ti.Clock.Advance(61 * time.Second)
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token, nil, nil, attacker)
	assertAccountStatus(t, res, raw, http.StatusOK, "")

	// Verify env override locks shares.enabled against UI/API edits.
	locked := newIsolationFixture(t, testutil.WithEnv(map[string]string{"OUTPOST_SHARES_ENABLED": "false"}))
	res, raw = doJSONReq(t, locked.ti, http.MethodPatch, "/api/v1/admin/settings",
		map[string]any{"shares_enabled": true}, locked.adminCookie, sameOriginHeaders(locked.ti))
	assertAccountStatus(t, res, raw, http.StatusConflict, "managed_by_config")
}
