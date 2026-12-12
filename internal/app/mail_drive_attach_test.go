package app_test

import (
	"bytes"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func mailDraftAttachFromDrivePath(draftID string) string {
	return mailDraftsPath + "/" + draftID + "/attachments/from-drive"
}

func (f composeFixture) uploadDriveFile(t *testing.T, name string, data []byte) drive.UploadResult {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodPost,
		"/api/v1/drive/items/upload?name="+url.QueryEscape(name),
		rawRequestBody{contentType: "application/octet-stream", bytes: data},
		f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	return decodeIsolation[drive.UploadResult](t, raw)
}

func (f composeFixture) uploadLargeDriveFileTUS(t *testing.T, name string, data []byte) drive.Item {
	t.Helper()
	uploadID := createTUSUploadID(t, f.isolationFixture, f.aliceCookie, "", name, int64(len(data)), "", "")
	resp, body := tusPatch(t, f.ti, tusUploadsPath+"/"+uploadID, 0, data, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	items := listDrive(t, f.ti, f.aliceCookie, "").Items
	return driveItemNamed(t, items, name)
}

func (f composeFixture) attachFromDrive(t *testing.T, draftID, itemID string, wantStatus int, wantCode string) (mail.MailDraftAttachment, map[string]any) {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailDraftAttachFromDrivePath(draftID),
		map[string]any{"item_id": itemID}, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, wantStatus, wantCode)
	if wantStatus != http.StatusCreated {
		return mail.MailDraftAttachment{}, decodeIsolation[map[string]any](t, raw)
	}
	if resp.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("Cache-Control = %q", resp.Header.Get("Cache-Control"))
	}
	att := decodeIsolation[mail.MailDraftAttachment](t, raw)
	if resp.Header.Get("Location") != att.ContentURL {
		t.Fatalf("Location = %q, want %q", resp.Header.Get("Location"), att.ContentURL)
	}
	return att, nil
}

func TestMailAttachFromDriveSnapshotAndSend(t *testing.T) {
	t.Parallel()
	f := newComposeIsolationFixture(t, nil)

	originalPDF := []byte("%PDF-1.4\noriginal itinerary bytes\n")
	pdfItem := f.uploadDriveFile(t, "itinerary.pdf", originalPDF)
	originalCSV := []byte("day,miles\n1,10\n")
	csvItem := f.uploadDriveFile(t, "stops.csv", originalCSV)
	stagedOnly := f.uploadDriveFile(t, "unused.txt", []byte("staged but never attached"))

	fields := map[string]any{
		"to":        []map[string]string{{"address": "bob@example.test"}},
		"subject":   "Trip itinerary",
		"body_html": "<p>Attached from Drive.</p>",
	}
	d := f.createDraft(t, fields)
	etagBefore := d.ETag

	pdfAtt, _ := f.attachFromDrive(t, d.ID, pdfItem.ID, http.StatusCreated, "")
	if pdfAtt.Filename != "itinerary.pdf" || pdfAtt.ContentType != "application/pdf" || pdfAtt.SizeBytes != int64(len(originalPDF)) || pdfAtt.Inline {
		t.Fatalf("attached pdf = %+v", pdfAtt)
	}
	csvAtt, _ := f.attachFromDrive(t, d.ID, csvItem.ID, http.StatusCreated, "")
	if csvAtt.Filename != "stops.csv" || csvAtt.SizeBytes != int64(len(originalCSV)) {
		t.Fatalf("attached csv = %+v", csvAtt)
	}
	// Stage a third file that is never listed on the draft save: it must not be sent.
	_, _ = f.attachFromDrive(t, d.ID, stagedOnly.ID, http.StatusCreated, "")

	// Attaching from Drive stages rows without changing the draft's ETag.
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailDraftsPath+"/"+d.ID, nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if got := decodeIsolation[mail.MailDraftResource](t, raw); got.ETag != etagBefore {
		t.Fatalf("draft ETag changed on Drive attach: got %q, want %q", got.ETag, etagBefore)
	}

	// Edit stops.csv in Drive and move itinerary.pdf to Trash after attaching:
	// the draft keeps its snapshot bytes for both files.
	replaceHeaders := f.headers()
	replaceHeaders["If-Match"] = csvItem.ETag
	resp, raw = doJSONReq(t, f.ti, http.MethodPost,
		"/api/v1/drive/items/upload?name=stops.csv&collision=replace",
		rawRequestBody{contentType: "application/octet-stream", bytes: []byte("day,miles\n1,999\n")},
		f.aliceCookie, replaceHeaders)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/trash",
		map[string]any{"item_ids": []string{pdfItem.ID}}, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")

	fields["attachments"] = attachmentRefs(pdfAtt.ID, csvAtt.ID)
	d = f.saveDraft(t, d, fields)
	if len(d.Attachments) != 2 || d.Attachments[0].ID != pdfAtt.ID || d.Attachments[1].ID != csvAtt.ID {
		t.Fatalf("saved draft attachments = %+v", d.Attachments)
	}

	top, parts := sentMessage(t, f.sendAndWait(t, d.ID))
	if top != "multipart/mixed" || len(parts) != 4 {
		t.Fatalf("sent %s with %d parts, want multipart/mixed with text, html and 2 files", top, len(parts))
	}
	if parts[2].filename != "itinerary.pdf" || !bytes.Equal(parts[2].body, originalPDF) {
		t.Fatalf("sent pdf part = %+v, want original snapshot", parts[2])
	}
	if parts[3].filename != "stops.csv" || !bytes.Equal(parts[3].body, originalCSV) {
		t.Fatalf("sent csv part = %+v, want original snapshot %q", parts[3], originalCSV)
	}

	// Discarding a draft cleans up copied Drive attachment bytes.
	discardDraft := f.createDraft(t, map[string]any{"subject": "Discard me"})
	discardAtt, _ := f.attachFromDrive(t, discardDraft.ID, csvItem.ID, http.StatusCreated, "")
	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, mailDraftsPath+"/"+discardDraft.ID, nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, discardAtt.ContentURL, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
}

func TestMailAttachFromDrivePermissionsAndIsolation(t *testing.T) {
	t.Parallel()
	f := newComposeIsolationFixture(t, nil)

	aliceFile := f.uploadDriveFile(t, "alice-secret.txt", []byte("alice only"))
	aliceFolder := driveCreateFolder(t, f.isolationFixture, "", "Alice folder", nil)
	trashedFile := f.uploadDriveFile(t, "trashed.txt", []byte("in trash"))
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/trash",
		map[string]any{"item_ids": []string{trashedFile.ID}}, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")

	// Place a hidden dotfile in Alice's Drive storage and reindex: visible Drive permissions exclude it.
	aliceRoot := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	if err := os.WriteFile(filepath.Join(aliceRoot, ".env"), []byte("SECRET=1\n"), 0o600); err != nil {
		t.Fatalf("write dotfile: %v", err)
	}
	if _, err := f.ti.Instance.Drive().Rescan(t.Context(), f.alice.WorkspaceID); err != nil {
		t.Fatalf("rescan workspace: %v", err)
	}
	// Rescan asks for the check and returns; read on until it has run.
	var dotfile drive.Item
	for dotfile.ID == "" {
		if err := t.Context().Err(); err != nil {
			t.Fatalf("test ended before the rescan found the dotfile: %v", err)
		}
		for _, item := range listDrive(t, f.ti, f.aliceCookie, "?show_hidden=true").Items {
			if item.Name == ".env" {
				dotfile = item
			}
		}
		runtime.Gosched()
	}

	aliceDraft := f.createDraft(t, map[string]any{"subject": "Alice draft"})

	// Folder cannot be attached directly.
	f.attachFromDrive(t, aliceDraft.ID, aliceFolder.ID, http.StatusUnprocessableEntity, "validation_failed")
	// Trashed, hidden, nonexistent, and malformed IDs are not attachable.
	f.attachFromDrive(t, aliceDraft.ID, trashedFile.ID, http.StatusNotFound, "not_found")
	f.attachFromDrive(t, aliceDraft.ID, dotfile.ID, http.StatusNotFound, "not_found")
	f.attachFromDrive(t, aliceDraft.ID, "itm_not_a_real_id", http.StatusNotFound, "not_found")
	f.attachFromDrive(t, "drf_not_a_real_id", aliceFile.ID, http.StatusNotFound, "not_found")

	// Set up Bob with his own Mail Account, draft, and Drive file.
	bobBox, err := f.fake.AddAccount("bob@example.test", "bob-pw")
	if err != nil {
		t.Fatal(err)
	}
	_ = bobBox
	bobAcct := createMailAccountHTTP(t, f.isolationFixture, f.bobCookie, map[string]any{
		"name": "Bob", "email": "bob@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "bob@example.test", "imap_password": "bob-pw",
		"smtp_host": "smtp.example.test", "smtp_port": 587, "smtp_security": "starttls",
	})
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath,
		map[string]any{"account_id": bobAcct.ID, "subject": "Bob draft"}, f.bobCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	bobDraft := decodeIsolation[mail.MailDraftResource](t, raw)

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/items/upload?name=bob.txt",
		rawRequestBody{contentType: "application/octet-stream", bytes: []byte("bob file")}, f.bobCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	bobFile := decodeIsolation[drive.Item](t, raw)

	// Bob cannot attach Alice's Drive file to Bob's draft.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftAttachFromDrivePath(bobDraft.ID),
		map[string]any{"item_id": aliceFile.ID}, f.bobCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")

	// Bob cannot attach Bob's Drive file to Alice's draft.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftAttachFromDrivePath(aliceDraft.ID),
		map[string]any{"item_id": bobFile.ID}, f.bobCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")

	// Suspending Alice ends her session, so she can no longer attach from Drive.
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+f.alice.ID,
		map[string]string{"status": "suspended"}, f.adminCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftAttachFromDrivePath(aliceDraft.ID),
		map[string]any{"item_id": aliceFile.ID}, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusUnauthorized, "unauthenticated")
}

func TestMailAttachFromDriveOverLimitOffersShareLink(t *testing.T) {
	t.Parallel()
	f := newComposeIsolationFixtureWith(t, fakemail.Options{SMTPMaxMessageBytes: 8000}, nil,
		testutil.WithEnv(map[string]string{"OUTPOST_DRIVE_MAX_SIMPLE_UPLOAD_BYTES": "4096"}))

	// Record the account's SMTP SIZE limit via the connection test.
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/mail/accounts/"+f.account.ID+"/test", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	bigBytes := bytes.Repeat([]byte{'Z'}, 5000)
	bigItem := f.uploadLargeDriveFileTUS(t, "big-deck.bin", bigBytes)
	medA := f.uploadDriveFile(t, "part-a.bin", bytes.Repeat([]byte{'A'}, 1500))
	medB := f.uploadDriveFile(t, "part-b.bin", bytes.Repeat([]byte{'B'}, 1500))
	// 4,000 bytes take 5,538 encoded: under 8,000 alone, but not with the
	// headers and text a sent message adds around it.
	nearItem := f.uploadDriveFile(t, "near-limit.bin", bytes.Repeat([]byte{'N'}, 4000))

	d := f.createDraft(t, map[string]any{
		"to":        []map[string]string{{"address": "bob@example.test"}},
		"subject":   "Big presentation",
		"body_html": "<p>Here is the deck.</p>",
	})

	// 1. Single Drive file over the per-file limit -> 413 payload_too_large with Share Link offer.
	_, problem := f.attachFromDrive(t, d.ID, bigItem.ID, http.StatusRequestEntityTooLarge, "payload_too_large")
	if problem["share_link_available"] != true {
		t.Fatalf("share_link_available = %v, want true (problem=%+v)", problem["share_link_available"], problem)
	}
	if int64(problem["file_size_bytes"].(float64)) != 5000 || int64(problem["limit_bytes"].(float64)) != 4096 {
		t.Fatalf("unexpected limit extensions: %+v", problem)
	}

	// 2. Second Drive file pushing total encoded size past smtp_max_message_bytes -> 422 message_too_large with Share Link offer.
	_, _ = f.attachFromDrive(t, d.ID, medA.ID, http.StatusCreated, "")
	_, msgProblem := f.attachFromDrive(t, d.ID, medB.ID, http.StatusUnprocessableEntity, "message_too_large")
	if msgProblem["share_link_available"] != true {
		t.Fatalf("share_link_available = %v, want true (problem=%+v)", msgProblem["share_link_available"], msgProblem)
	}
	if int64(msgProblem["file_size_bytes"].(float64)) != 1500 || int64(msgProblem["limit_bytes"].(float64)) != 8000 {
		t.Fatalf("unexpected message limit extensions: %+v", msgProblem)
	}

	// A file that fits only without the message around it is offered as a Share Link too.
	nearDraft := f.createDraft(t, map[string]any{"subject": "Near the limit"})
	_, nearProblem := f.attachFromDrive(t, nearDraft.ID, nearItem.ID, http.StatusUnprocessableEntity, "message_too_large")
	if nearProblem["share_link_available"] != true {
		t.Fatalf("near-limit share_link_available = %v, want true", nearProblem["share_link_available"])
	}

	// 3. When an Admin pauses Share Links, the over-limit error reports share_link_available=false and creating a Share Link is blocked.
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings",
		map[string]any{"shares_enabled": false}, f.adminCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	_, pausedProblem := f.attachFromDrive(t, d.ID, bigItem.ID, http.StatusRequestEntityTooLarge, "payload_too_large")
	if pausedProblem["share_link_available"] != false {
		t.Fatalf("share_link_available while paused = %v, want false", pausedProblem["share_link_available"])
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath,
		map[string]any{"item_id": bigItem.ID}, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusForbidden, "sharing_paused")

	// 4. Admin resumes Share Links: Alice sends the oversized file as a password-protected, expiring Share Link instead.
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings",
		map[string]any{"shares_enabled": true}, f.adminCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	expiresAt := f.ti.Clock.Now().UTC().Add(24 * time.Hour)
	shareHeaders := f.headers()
	shareHeaders["Idempotency-Key"] = uuid.NewString()
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]any{
		"item_id":    bigItem.ID,
		"label":      "Big deck for Bob",
		"password":   "open-sesame-99",
		"expires_at": expiresAt.Format(time.RFC3339),
	}, f.aliceCookie, shareHeaders)
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	link := decodeIsolation[shares.ShareLink](t, raw)
	if link.Permission != "read" || !link.PasswordProtected || link.URL == "" || link.ExpiresAt == nil {
		t.Fatalf("created share link = %+v", link)
	}

	d = f.saveDraft(t, d, map[string]any{
		"account_id":  f.account.ID,
		"to":          []map[string]string{{"address": "bob@example.test"}},
		"subject":     "Big presentation",
		"body_html":   `<p>Too large to attach, download here: <a href="` + link.URL + `">Big deck for Bob</a></p>`,
		"attachments": []map[string]string{},
	})

	_, parts := sentMessage(t, f.sendAndWait(t, d.ID))
	var sawTextURL, sawHTMLURL bool
	for _, p := range parts {
		if p.contentType == "text/plain" && strings.Contains(string(p.body), link.URL) {
			sawTextURL = true
		}
		if p.contentType == "text/html" && strings.Contains(string(p.body), link.URL) {
			sawHTMLURL = true
		}
	}
	if !sawTextURL || !sawHTMLURL {
		t.Fatalf("sent parts missing Share Link URL %q: text=%v html=%v", link.URL, sawTextURL, sawHTMLURL)
	}

	// Recipient can open the Share Link, must unlock with the password, and downloads the exact 5000 bytes.
	parsedURL, err := url.Parse(link.URL)
	if err != nil {
		t.Fatalf("parse share url %q: %v", link.URL, err)
	}
	token := strings.TrimPrefix(parsedURL.Path, "/s/")
	if token == "" || token == parsedURL.Path {
		t.Fatalf("unexpected share URL path %q", parsedURL.Path)
	}
	pubHeaders := map[string]string{"X-Forwarded-For": "203.0.113.42"}
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token+"/download", nil, nil, pubHeaders)
	assertAccountStatus(t, resp, raw, http.StatusUnauthorized, "share_locked")

	unlockHeaders := sameOriginHeaders(f.ti)
	unlockHeaders["X-Forwarded-For"] = "203.0.113.42"
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/public/shares/"+token+"/unlock",
		map[string]string{"password": "open-sesame-99"}, nil, unlockHeaders)
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")
	var unlockCookie *http.Cookie
	for _, c := range resp.Cookies() {
		if strings.HasPrefix(c.Name, "outpost_share_") {
			unlockCookie = c
			break
		}
	}
	if unlockCookie == nil {
		t.Fatalf("expected share unlock cookie, got %+v", resp.Cookies())
	}
	resp, dl := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token+"/download", nil, unlockCookie, pubHeaders)
	assertAccountStatus(t, resp, dl, http.StatusOK, "")
	if !bytes.Equal(dl, bigBytes) {
		t.Fatalf("downloaded %d bytes, want %d matching bigBytes", len(dl), len(bigBytes))
	}
}

func TestMailInsertShareLinkRulesAndPlainTextSend(t *testing.T) {
	t.Parallel()
	f := newComposeIsolationFixture(t, nil)

	// Admin sets a 24-hour maximum Share Link lifetime.
	resp, raw := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings",
		map[string]any{"shares_max_lifetime_hours": 24}, f.adminCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	folder := driveCreateFolder(t, f.isolationFixture, "", "Shared kit", nil)
	file := f.uploadDriveFile(t, "guide.txt", []byte("trail guide"))

	// Bob cannot create a Share Link for Alice's Drive item.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath,
		map[string]any{"item_id": file.ID}, f.bobCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")

	// Requesting a 72h expiry on a folder Share Link is capped to the Instance 24h maximum.
	now := f.ti.Clock.Now().UTC()
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]any{
		"item_id":    folder.ID,
		"expires_at": now.Add(72 * time.Hour).Format(time.RFC3339),
	}, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	folderLink := decodeIsolation[shares.ShareLink](t, raw)
	if folderLink.Permission != "read" || folderLink.ItemKind != "folder" || folderLink.ExpiresAt == nil {
		t.Fatalf("folder share link = %+v", folderLink)
	}
	if folderLink.ExpiresAt.After(now.Add(24*time.Hour + time.Second)) {
		t.Fatalf("folder share link expiry %v exceeded 24h Instance cap from %v", folderLink.ExpiresAt, now)
	}

	// Normal Share Links listing includes the link created for the composer.
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, sharesAPIPath+"?item_id="+folder.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if !strings.Contains(string(raw), folderLink.ID) {
		t.Fatalf("share links listing missing %s: %s", folderLink.ID, raw)
	}

	// Insert into a plain-text draft and send as text/plain only.
	plain := true
	d := f.createDraft(t, map[string]any{
		"to":         []map[string]string{{"address": "bob@example.test"}},
		"subject":    "Folder link in plain text",
		"plain_text": plain,
		"body_text":  "Shared kit <" + folderLink.URL + ">",
	})
	top, parts := sentMessage(t, f.sendAndWait(t, d.ID))
	if top != "text/plain" || len(parts) != 1 || !strings.Contains(string(parts[0].body), folderLink.URL) {
		t.Fatalf("plain-text send = %s, %+v, want text/plain containing %q", top, parts, folderLink.URL)
	}
}
