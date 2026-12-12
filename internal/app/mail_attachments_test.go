package app_test

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// attachmentFixture is one attachment of attachmentsRaw: the name and type
// the sender declared, its bytes, and what the preview pipeline makes of it.
type attachmentFixture struct {
	name, declared string
	data           []byte
	handler        string // PreviewDetails.handler
	inlineType     string // Content-Type for disposition=inline
	inline         bool   // whether disposition=inline is honored
	zipName        string // entry name in the .zip
}

var attachmentPDF = []byte("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n")

func attachmentFixtures(t *testing.T) []attachmentFixture {
	t.Helper()
	wav := append([]byte("RIFF\x24\x00\x00\x00WAVEfmt "), make([]byte, 32)...)
	mp4 := append([]byte("\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2"), make([]byte, 32)...)
	return []attachmentFixture{
		{name: "trail map.png", declared: "image/png", data: htmlMailLogoPNG(t), handler: "image", inlineType: "image/png", inline: true, zipName: "trail map.png"},
		{name: "route.pdf", declared: "application/pdf", data: attachmentPDF, handler: "pdf", inlineType: "application/pdf", inline: true, zipName: "route.pdf"},
		{name: "splits.csv", declared: "text/csv", data: []byte("km,time\n1,5:01\n2,4:58\n"), handler: "table", inlineType: "text/plain; charset=utf-8", inline: true, zipName: "splits.csv"},
		{name: "notes.txt", declared: "text/plain", data: []byte("Bring water.\n"), handler: "text", inlineType: "text/plain; charset=utf-8", inline: true, zipName: "notes.txt"},
		{name: "notes.txt", declared: "text/plain", data: []byte("Second notes.\n"), handler: "text", inlineType: "text/plain; charset=utf-8", inline: true, zipName: "notes (2).txt"},
		{name: "chime.wav", declared: "audio/wav", data: wav, handler: "audio", inlineType: "audio/wav", inline: true, zipName: "chime.wav"},
		{name: "clip.mp4", declared: "video/mp4", data: mp4, handler: "video", inlineType: "video/mp4", inline: true, zipName: "clip.mp4"},
		// Script in HTML or SVG must never run in Outpost's origin: HTML
		// previews as source text, and SVG is only ever an image.
		{name: "page.html", declared: "text/html", data: []byte("<html><body><script>alert(1)</script></body></html>"),
			handler: "text", inlineType: "text/plain; charset=utf-8", inline: true, zipName: "page.html"},
		{name: "logo.svg", declared: "image/svg+xml", data: []byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`),
			handler: "svg", inlineType: "image/svg+xml", inline: false, zipName: "logo.svg"},
		// A sender's declared type is not trusted: these bytes are HTML.
		{name: "sneaky.png", declared: "image/png", data: []byte("<!DOCTYPE html><html><script>alert(1)</script></html>"),
			handler: "text", inlineType: "text/plain; charset=utf-8", inline: true, zipName: "sneaky.png"},
		{name: "../../etc/passwd", declared: "application/octet-stream", data: []byte{0, 1, 2, 3, 0xff},
			handler: "fallback", inlineType: "application/octet-stream", inline: false, zipName: "passwd"},
		{name: `..\evil:name?.bin`, declared: "application/octet-stream", data: []byte{9, 8, 7, 0},
			handler: "fallback", inlineType: "application/octet-stream", inline: false, zipName: "evil_name_.bin"},
	}
}

// attachmentsRaw is a message with a text body, an inline image the HTML
// would reference by Content-ID, and every fixture as an attachment.
func attachmentsRaw(t *testing.T, subject string, date time.Time, fixtures []attachmentFixture) []byte {
	t.Helper()
	lines := []string{
		"From: Samira <samira@studio.example>",
		"To: alice@example.test",
		"Subject: " + subject,
		"Date: " + date.Format(time.RFC1123Z),
		"Message-ID: <" + strings.ReplaceAll(strings.ToLower(subject), " ", "-") + "@studio.example>",
		"MIME-Version: 1.0",
		`Content-Type: multipart/mixed; boundary="mix"`,
		"",
		"--mix",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Body of " + subject,
	}
	for _, f := range fixtures {
		lines = append(lines,
			"--mix",
			"Content-Type: "+f.declared,
			`Content-Disposition: attachment; filename="`+strings.ReplaceAll(f.name, `\`, `\\`)+`"`,
			"Content-Transfer-Encoding: base64",
			"",
			base64.StdEncoding.EncodeToString(f.data),
		)
	}
	lines = append(lines, "--mix--", "")
	return []byte(strings.Join(lines, "\r\n"))
}

func readZip(t *testing.T, body []byte) map[string][]byte {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatalf("read zip: %v", err)
	}
	out := map[string][]byte{}
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("open %s: %v", f.Name, err)
		}
		data, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatalf("read %s: %v", f.Name, err)
		}
		if _, dup := out[f.Name]; dup {
			t.Fatalf("zip has %q twice", f.Name)
		}
		out[f.Name] = data
	}
	return out
}

// Attachments preview through the Drive pipeline and download one at a
// time or as a .zip, also for mail whose body is not stored yet.
func TestMailAttachmentsPreviewAndDownloadHTTP(t *testing.T) {
	t.Parallel()
	fixtures := attachmentFixtures(t)
	fake, fakeAcct := seedFolderAccount(t, fakemail.Options{})
	uidRecent := deliverRaw(t, fakeAcct, "INBOX", attachmentsRaw(t, "Race kit", localCopyRecent, fixtures), localCopyRecent)
	uidOld := deliverRaw(t, fakeAcct, "INBOX", attachmentsRaw(t, "Old race kit", localCopyOld, fixtures[:2]), localCopyOld)
	uidOldClip := deliverRaw(t, fakeAcct, "INBOX", attachmentsRaw(t, "Old clip", localCopyOld, fixtures[6:7]), localCopyOld)
	deliverRaw(t, fakeAcct, "INBOX", localCopyRawLarge(t, "No attachments", localCopyRecent, 200), localCopyRecent)

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createLocalCopyAccount(t, f)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	inbox := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)
	recent, old, oldClip, plain := inbox["Race kit"], inbox["Old race kit"], inbox["Old clip"], inbox["No attachments"]
	if recent.ID == "" || old.ID == "" || oldClip.ID == "" || plain.ID == "" {
		t.Fatalf("inbox = %v, want all three messages", inbox)
	}

	detail := getMailMessageDetailHTTP(t, f, recent.ID)
	if len(detail.Attachments) != len(fixtures) {
		t.Fatalf("attachments = %+v, want %d", detail.Attachments, len(fixtures))
	}
	partPath := func(msgID, partID string) string { return mailMessagesPath + "/" + msgID + "/parts/" + partID }

	for i, fx := range fixtures {
		att := detail.Attachments[i]
		path := partPath(recent.ID, att.PartID)

		// Preview metadata comes from the bytes, not the declared type.
		resp, body := doJSONReq(t, f.ti, http.MethodGet, path+"/metadata", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		var meta drive.PreviewDetails
		if err := json.Unmarshal(body, &meta); err != nil {
			t.Fatal(err)
		}
		if meta.Handler != fx.handler || meta.SizeBytes != int64(len(fx.data)) || meta.Name != fx.name || meta.ETag == "" {
			t.Fatalf("%s metadata = %+v, want handler %s and %d bytes", fx.name, meta, fx.handler, len(fx.data))
		}
		if resp.Header.Get("Cache-Control") != "private, no-store" {
			t.Fatalf("%s metadata Cache-Control = %q", fx.name, resp.Header.Get("Cache-Control"))
		}

		// The preview bytes are served only as a safe inline type.
		resp, body = doJSONReq(t, f.ti, http.MethodGet, path+"?disposition=inline", nil, f.aliceCookie, nil)
		if resp.StatusCode != http.StatusOK || !bytes.Equal(body, fx.data) {
			t.Fatalf("%s inline: %d, %d bytes", fx.name, resp.StatusCode, len(body))
		}
		h := resp.Header
		if h.Get("Content-Type") != fx.inlineType || h.Get("X-Content-Type-Options") != "nosniff" ||
			h.Get("Content-Security-Policy") != "default-src 'none'; sandbox" || h.Get("ETag") != meta.ETag {
			t.Fatalf("%s inline headers = %v, want Content-Type %q", fx.name, h, fx.inlineType)
		}
		if gotInline := h.Get("Content-Disposition") == "inline"; gotInline != fx.inline {
			t.Fatalf("%s inline Content-Disposition = %q, want inline=%v", fx.name, h.Get("Content-Disposition"), fx.inline)
		}

		// A download asks first, then streams the original bytes.
		resp, body = doJSONReq(t, f.ti, http.MethodGet, path+"?check=true", nil, f.aliceCookie, nil)
		if resp.StatusCode != http.StatusNoContent || len(body) != 0 {
			t.Fatalf("%s download check: %d %q, want 204", fx.name, resp.StatusCode, body)
		}
		resp, body = doJSONReq(t, f.ti, http.MethodGet, path, nil, f.aliceCookie, nil)
		if resp.StatusCode != http.StatusOK || !bytes.Equal(body, fx.data) || !strings.HasPrefix(resp.Header.Get("Content-Disposition"), "attachment") {
			t.Fatalf("%s download: %d %v", fx.name, resp.StatusCode, resp.Header)
		}
	}

	// SVG shows only where the browser loads it as an image, which runs no script.
	svgPath := partPath(recent.ID, detail.Attachments[8].PartID) + "?disposition=inline"
	resp, body := doJSONReq(t, f.ti, http.MethodGet, svgPath, nil, f.aliceCookie, map[string]string{"Sec-Fetch-Dest": "image"})
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Disposition") != "inline" || resp.Header.Get("Content-Type") != "image/svg+xml" {
		t.Fatalf("SVG as image: %d %v", resp.StatusCode, resp.Header)
	}

	// The PDF viewer reads ranges pinned to the inspected version.
	pdfPath := partPath(recent.ID, detail.Attachments[1].PartID) + "?disposition=inline"
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pdfPath, nil, f.aliceCookie, nil)
	etag := resp.Header.Get("ETag")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pdfPath, nil, f.aliceCookie, map[string]string{"Range": "bytes=0-3", "If-Match": etag})
	if resp.StatusCode != http.StatusPartialContent || string(body) != "%PDF" {
		t.Fatalf("PDF range: %d %q", resp.StatusCode, body)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pdfPath, nil, f.aliceCookie, map[string]string{"Range": "bytes=0-3", "If-Match": `"stale"`})
	assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")

	// Download all is a .zip of every attachment, with names that stay
	// inside the archive and never collide.
	zipPath := mailMessagesPath + "/" + recent.ID + "/attachments.zip"
	resp, body = doJSONReq(t, f.ti, http.MethodGet, zipPath+"?check=true", nil, f.aliceCookie, nil)
	if resp.StatusCode != http.StatusNoContent || len(body) != 0 {
		t.Fatalf("zip check: %d %q, want 204", resp.StatusCode, body)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, zipPath, nil, f.aliceCookie, nil)
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "application/zip" ||
		resp.Header.Get("Cache-Control") != "private, no-store" || resp.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("zip: %d %v", resp.StatusCode, resp.Header)
	}
	if cd := resp.Header.Get("Content-Disposition"); cd != `attachment; filename="Race kit.zip"` {
		t.Fatalf("zip Content-Disposition = %q", cd)
	}
	entries := readZip(t, body)
	if len(entries) != len(fixtures) {
		t.Fatalf("zip entries = %v, want %d", keysOf(entries), len(fixtures))
	}
	for _, fx := range fixtures {
		if got, ok := entries[fx.zipName]; !ok || !bytes.Equal(got, fx.data) {
			t.Fatalf("zip entry %q: present=%v, entries %v", fx.zipName, ok, keysOf(entries))
		}
	}

	// Old mail is downloaded first, still without marking it read.
	if row := localCopyMessageRow(t, f, old.ID); row.bodyFetched {
		t.Fatalf("old message = %+v, want headers only", row)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+old.ID+"/attachments.zip", nil, f.aliceCookie, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("old zip: %d %s", resp.StatusCode, body)
	}
	if entries := readZip(t, body); len(entries) != 2 || !bytes.Equal(entries["route.pdf"], attachmentPDF) {
		t.Fatalf("old zip entries = %v", keysOf(entries))
	}
	if row := localCopyMessageRow(t, f, old.ID); !row.bodyFetched {
		t.Fatalf("old message after zip = %+v, want its body stored", row)
	}
	assertNotSeen(t, fakeAcct, "INBOX", uidOld)

	// Previewing one attachment of old mail downloads the body the same way.
	if row := localCopyMessageRow(t, f, oldClip.ID); row.bodyFetched {
		t.Fatalf("old clip = %+v, want headers only", row)
	}
	clip := getMailMessageDetailHTTP(t, f, oldClip.ID).Attachments
	if len(clip) != 1 {
		t.Fatalf("old clip attachments = %+v", clip)
	}
	clipPath := partPath(oldClip.ID, clip[0].PartID)
	resp, body = doJSONReq(t, f.ti, http.MethodGet, clipPath+"/metadata", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if !bytes.Contains(body, []byte(`"handler":"video"`)) {
		t.Fatalf("old clip metadata = %s", body)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, clipPath+"?disposition=inline", nil, f.aliceCookie, map[string]string{"Range": "bytes=4-11"})
	if resp.StatusCode != http.StatusPartialContent || string(body) != "ftypisom" || resp.Header.Get("Content-Type") != "video/mp4" {
		t.Fatalf("old clip range: %d %q %v", resp.StatusCode, body, resp.Header)
	}
	if row := localCopyMessageRow(t, f, oldClip.ID); !row.bodyFetched {
		t.Fatalf("old clip after preview = %+v, want its body stored", row)
	}
	assertNotSeen(t, fakeAcct, "INBOX", uidOldClip)
	assertNotSeen(t, fakeAcct, "INBOX", uidRecent)

	// Mistakes get a Problem, not an empty archive.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+plain.ID+"/attachments.zip", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, partPath(recent.ID, "99")+"/metadata", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// A Share Link unlock cookie is not a session.
	shareCookie := &http.Cookie{Name: "outpost_share_unlock", Value: "not-a-session"}
	for _, p := range []string{zipPath, partPath(recent.ID, detail.Attachments[0].PartID) + "/metadata"} {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, p, nil, shareCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
	}
}

func keysOf[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}
