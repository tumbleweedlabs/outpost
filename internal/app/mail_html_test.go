package app_test

import (
	"bytes"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail"
)

func TestMailMessageHTMLAndInlineImagesHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t)
	msgID := seedAliceHTMLMailMessage(t, f)

	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+msgID+"/html", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("Cache-Control = %q", got)
	}
	doc := decodeIsolation[mail.MailMessageHTMLResource](t, body)

	if doc.ID != msgID || !doc.RemoteContentBlocked || doc.BlockedRemoteCount != 1 {
		t.Fatalf("id=%s blocked=%v count=%d, want %s true 1", doc.ID, doc.RemoteContentBlocked, doc.BlockedRemoteCount, msgID)
	}
	for _, bad := range []string{"<script", "alert(", "onclick", "tracker.example", "cid:"} {
		if strings.Contains(doc.HTML, bad) {
			t.Fatalf("sanitized HTML contains %q: %s", bad, doc.HTML)
		}
	}
	for _, want := range []string{
		"Trail <b>news</b>",
		"p{color:#123456}",
		`<a href="https://example.com/trail" referrerpolicy="no-referrer" rel="noopener noreferrer" target="_blank">`,
		`http-equiv="Content-Security-Policy"`,
	} {
		if !strings.Contains(doc.HTML, want) {
			t.Fatalf("sanitized HTML lacks %q: %s", want, doc.HTML)
		}
	}
	if !strings.Contains(doc.ContentSecurityPolicy, "script-src 'none'") || !strings.Contains(doc.ContentSecurityPolicy, "img-src data:") {
		t.Fatalf("content_security_policy = %q", doc.ContentSecurityPolicy)
	}

	wantURL := mailMessagesPath + "/" + msgID + "/inline?cid=" + url.QueryEscape(htmlMailLogoCID)
	if len(doc.InlineImages) != 1 || doc.InlineImages[0].ContentID != htmlMailLogoCID || doc.InlineImages[0].URL != wantURL {
		t.Fatalf("inline_images = %+v, want one %s", doc.InlineImages, wantURL)
	}
	if !strings.Contains(doc.HTML, `src="`+wantURL+`"`) {
		t.Fatalf("cid: reference was not rewritten to %s: %s", wantURL, doc.HTML)
	}

	// The inline logo is served as the PNG it is, with headers that keep it
	// from being sniffed, framed as a document, or read cross-origin.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, wantURL, nil, f.aliceCookie, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET inline: %d %s", resp.StatusCode, body)
	}
	if !bytes.Equal(body, htmlMailLogoPNG(t)) {
		t.Fatalf("inline body is %d bytes, want the logo PNG", len(body))
	}
	for header, want := range map[string]string{
		"Content-Type":                 "image/png",
		"Cache-Control":                "private, no-store",
		"X-Content-Type-Options":       "nosniff",
		"Cross-Origin-Resource-Policy": "same-origin",
		"Content-Disposition":          "inline",
		"Content-Security-Policy":      "default-src 'none'; sandbox",
	} {
		if got := resp.Header.Get(header); got != want {
			t.Fatalf("%s = %q, want %q", header, got, want)
		}
	}

	// The image answers Range requests like other byte downloads.
	logo := htmlMailLogoPNG(t)
	etag := resp.Header.Get("ETag")
	if !strings.HasPrefix(etag, `"`) || resp.Header.Get("Accept-Ranges") != "bytes" {
		t.Fatalf("ETag = %q, Accept-Ranges = %q, want a strong ETag and bytes", etag, resp.Header.Get("Accept-Ranges"))
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, wantURL, nil, f.aliceCookie, map[string]string{"Range": "bytes=0-3", "If-Range": etag})
	if resp.StatusCode != http.StatusPartialContent || !bytes.Equal(body, logo[:4]) ||
		resp.Header.Get("Content-Range") != "bytes 0-3/"+strconv.Itoa(len(logo)) {
		t.Fatalf("Range 0-3: %d %q Content-Range %q", resp.StatusCode, body, resp.Header.Get("Content-Range"))
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, wantURL, nil, f.aliceCookie, map[string]string{"Range": "bytes=0-3", "If-Range": `"stale"`})
	if resp.StatusCode != http.StatusOK || !bytes.Equal(body, logo) {
		t.Fatalf("Range with a stale If-Range: %d, %d bytes, want 200 and the whole image", resp.StatusCode, len(body))
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, wantURL, nil, f.aliceCookie, map[string]string{"If-None-Match": etag})
	if resp.StatusCode != http.StatusNotModified {
		t.Fatalf("If-None-Match: %d %s, want 304", resp.StatusCode, body)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, wantURL, nil, f.aliceCookie, map[string]string{"Range": "bytes=100000-"})
	assertAccountStatus(t, resp, body, http.StatusRequestedRangeNotSatisfiable, "range_not_satisfiable")
	if got := resp.Header.Get("Content-Range"); got != "bytes */"+strconv.Itoa(len(logo)) {
		t.Fatalf("416 Content-Range = %q", got)
	}

	// A cid that is missing or too long is a validation error.
	for _, path := range []string{
		mailMessagesPath + "/" + msgID + "/inline",
		mailMessagesPath + "/" + msgID + "/inline?cid=" + strings.Repeat("a", 999),
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, path, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	}

	// An SVG part and an unknown Content-ID are not served.
	for _, cid := range []string{"vector@example.test", "missing@example.test"} {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+msgID+"/inline?cid="+url.QueryEscape(cid), nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}

	// Plain-text messages have no HTML body endpoint.
	plainRaw := []byte("From: Samira <samira@example.test>\r\nTo: alice@example.test\r\nSubject: Plain\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nJust text.\r\n")
	plainID := seedAliceRawMailMessage(t, f, plainRaw, "Plain", false)
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+plainID+"/html", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// Inline images and HTML bodies belong to a signed-in Workspace member:
	// a Share Link can't target a message, and a Share Link unlock cookie is not a session.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]any{
		"item_id": msgID,
		"label":   "Leak attempt",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	if resp.StatusCode < 400 || resp.StatusCode >= 500 {
		t.Fatalf("Share Link for a mail message: %d %s, want a 4xx refusal", resp.StatusCode, body)
	}

	shareCookie := &http.Cookie{Name: "outpost_share_unlock", Value: "not-a-session"}
	for _, path := range []string{
		mailMessagesPath + "/" + msgID + "/html",
		mailMessagesPath + "/" + msgID + "/inline?cid=" + url.QueryEscape(htmlMailLogoCID),
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, shareCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
	}

	for _, path := range []string{
		"/s/" + msgID,
		"/api/v1/public/shares/" + msgID,
		"/api/v1/public/shares/" + msgID + "/content",
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, nil, nil)
		if resp.StatusCode != http.StatusNotFound || bytes.Contains(body, htmlMailLogoPNG(t)) || bytes.Contains(body, []byte("Trail")) {
			t.Fatalf("GET %s: %d %s, want a generic 404", path, resp.StatusCode, body)
		}
	}

	// Additive inline_cid=true embeds the small raster logo directly as a data: URL
	// and omits it from inline_images so Web and Mobile skip follow-up /inline fetches.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+msgID+"/html?inline_cid=true", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	inlinedDoc := decodeIsolation[mail.MailMessageHTMLResource](t, body)
	if len(inlinedDoc.InlineImages) != 0 {
		t.Fatalf("inline_cid=true inline_images = %+v, want empty (logo already inlined)", inlinedDoc.InlineImages)
	}
	if !strings.Contains(inlinedDoc.HTML, `src="data:image/png;base64,`) {
		t.Fatalf("inline_cid=true did not embed small PNG as data: URL: %s", inlinedDoc.HTML)
	}
	if strings.Contains(inlinedDoc.HTML, "/inline?cid=") {
		t.Fatalf("inline_cid=true left small PNG on /inline URL: %s", inlinedDoc.HTML)
	}
}
