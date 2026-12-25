package mail

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	"image/png"
	"strconv"
	"strings"
	"testing"
)

func tinyPNG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	img.Set(0, 0, color.RGBA{R: 200, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// relatedHTMLMessage builds a multipart/related message: an alternative
// text/HTML body plus an inline PNG, an inline SVG and a PNG attachment
// whose bytes are really HTML.
func relatedHTMLMessage(t *testing.T, html string) []byte {
	t.Helper()
	pngB64 := base64.StdEncoding.EncodeToString(tinyPNG(t))
	lines := []string{
		"From: Samira <samira@example.test>",
		"To: alice@example.test",
		"Subject: Trail newsletter",
		"MIME-Version: 1.0",
		`Content-Type: multipart/related; boundary="rel"`,
		"",
		"--rel",
		`Content-Type: multipart/alternative; boundary="alt"`,
		"",
		"--alt",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Plain trail newsletter.",
		"--alt",
		"Content-Type: text/html; charset=iso-8859-1",
		"Content-Transfer-Encoding: quoted-printable",
		"",
		html,
		"--alt--",
		"--rel",
		"Content-Type: image/png",
		"Content-ID: <logo@example.test>",
		`Content-Disposition: inline; filename="logo.png"`,
		"Content-Transfer-Encoding: base64",
		"",
		pngB64,
		"--rel",
		"Content-Type: image/svg+xml",
		"Content-ID: <vector@example.test>",
		"Content-Disposition: inline",
		"",
		`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`,
		"--rel",
		"Content-Type: image/png",
		"Content-ID: <fake@example.test>",
		"Content-Disposition: inline",
		"",
		"<html><script>alert(1)</script></html>",
		"--rel--",
		"",
	}
	return []byte(strings.Join(lines, "\r\n"))
}

func TestFindHTMLBodyDecodesCharsetAndTransferEncoding(t *testing.T) {
	raw := relatedHTMLMessage(t, "<p>Caf=E9 <img src=3D\"cid:logo@example.test\"></p>")
	body, ok := findHTMLBody(raw)
	if !ok {
		t.Fatal("findHTMLBody found no HTML part")
	}
	if want := `<p>Café <img src="cid:logo@example.test"></p>`; strings.TrimSpace(body) != want {
		t.Fatalf("body = %q, want %q", body, want)
	}
}

func TestFindHTMLBodySkipsPlainTextAndAttachedHTML(t *testing.T) {
	plain := []byte("Subject: hi\r\nContent-Type: text/plain\r\n\r\nhello\r\n")
	if _, ok := findHTMLBody(plain); ok {
		t.Fatal("plain-text message reported an HTML body")
	}
	attached := []byte(strings.Join([]string{
		"Subject: hi",
		`Content-Type: multipart/mixed; boundary="b"`,
		"",
		"--b",
		"Content-Type: text/plain",
		"",
		"see attached",
		"--b",
		"Content-Type: text/html",
		`Content-Disposition: attachment; filename="page.html"`,
		"",
		"<p>attached page</p>",
		"--b--",
		"",
	}, "\r\n"))
	if body, ok := findHTMLBody(attached); ok {
		t.Fatalf("HTML attachment treated as the body: %q", body)
	}
}

func TestFindInlinePartServesOnlyRasterImages(t *testing.T) {
	raw := relatedHTMLMessage(t, "<p>hi</p>")

	part, ok := findInlinePart(raw, "logo@example.test")
	if !ok {
		t.Fatal("inline PNG not found")
	}
	if part.ContentType != "image/png" || !bytes.Equal(part.Data, tinyPNG(t)) {
		t.Fatalf("part = %s, %d bytes", part.ContentType, len(part.Data))
	}
	if _, ok := findInlinePart(raw, "LOGO@example.test"); !ok {
		t.Fatal("Content-ID match should not depend on case")
	}
	for _, cid := range []string{"vector@example.test", "fake@example.test", "missing@example.test", ""} {
		if part, ok := findInlinePart(raw, cid); ok {
			t.Fatalf("cid %q served as %s", cid, part.ContentType)
		}
	}
}

func TestInlineImageURLEscapesContentID(t *testing.T) {
	got := inlineImageURL("msg_1", `a b&c"<x>@example.test`)
	want := "/api/v1/mail/messages/msg_1/inline?cid=a+b%26c%22%3Cx%3E%40example.test"
	if got != want {
		t.Fatalf("inlineImageURL = %q, want %q", got, want)
	}
}

func TestSanitizeMessageHTMLKeepsOnlyRealRasterInlineImages(t *testing.T) {
	raw := relatedHTMLMessage(t, `<img src=3D"cid:logo@example.test"><img src=3D"cid:LOGO@Example.test">`+
		`<img src=3D"cid:vector@example.test"><img src=3D"cid:fake@example.test"><img src=3D"cid:missing@example.test">`)
	doc, err := sanitizeMessageHTML(raw, "msg_1", remoteImages{}, false)
	if err != nil {
		t.Fatal(err)
	}
	logo := inlineImageURL("msg_1", "logo@example.test")
	if len(doc.InlineImages) != 1 || doc.InlineImages[0].URL != logo {
		t.Fatalf("inline_images = %+v, want only %s", doc.InlineImages, logo)
	}
	if n := strings.Count(doc.HTML, `src="`+logo+`"`); n != 2 {
		t.Fatalf("logo referenced %d times, want both case variants rewritten to one URL: %s", n, doc.HTML)
	}
	for _, cid := range []string{"vector", "fake", "missing"} {
		if strings.Contains(doc.HTML, cid) {
			t.Fatalf("reference to %s survived: %s", cid, doc.HTML)
		}
	}
}

func TestInlineImageCIDsStopsAtTheImageLimit(t *testing.T) {
	pngB64 := base64.StdEncoding.EncodeToString(tinyPNG(t))
	lines := []string{"Subject: many", `Content-Type: multipart/related; boundary="rel"`, "", "--rel", "Content-Type: text/html", "", "<p>hi</p>"}
	for i := range maxInlineImages + 8 {
		lines = append(lines, "--rel", "Content-Type: image/png", "Content-ID: <img"+strconv.Itoa(i)+"@example.test>",
			"Content-Transfer-Encoding: base64", "", pngB64)
	}
	lines = append(lines, "--rel--", "")
	got := inlineImageCIDs([]byte(strings.Join(lines, "\r\n")))
	if len(got) != maxInlineImages {
		t.Fatalf("inlineImageCIDs kept %d images, want %d", len(got), maxInlineImages)
	}
	if got["img0@example.test"] == "" || got["img"+strconv.Itoa(maxInlineImages)+"@example.test"] != "" {
		t.Fatalf("inlineImageCIDs should keep the first %d images in order: %v", maxInlineImages, got)
	}
}

func paddedPNG(t *testing.T, exactSize int) []byte {
	t.Helper()
	base := tinyPNG(t)
	if exactSize < len(base) {
		t.Fatalf("exactSize %d < base PNG size %d", exactSize, len(base))
	}
	out := make([]byte, exactSize)
	copy(out, base)
	return out
}

func TestSanitizeMessageHTMLInlineCIDSizeCapsAndMIMESafety(t *testing.T) {
	t.Parallel()

	// 1. Small raster (exact 128 KiB boundary) is inlined as data: and omitted from inline_images;
	// 128 KiB + 1 byte stays on /inline?cid=... and remains listed in inline_images.
	exactLimit := paddedPNG(t, maxInlineCIDBytes)
	overLimit := paddedPNG(t, maxInlineCIDBytes+1)
	polyglotPNG := tinyPNG(t)

	raw := []byte(strings.Join([]string{
		"From: Samira <samira@example.test>",
		"To: alice@example.test",
		"Subject: CID inlining",
		"MIME-Version: 1.0",
		`Content-Type: multipart/related; boundary="rel"`,
		"",
		"--rel",
		"Content-Type: text/html; charset=utf-8",
		"",
		`<p><img src="cid:small@example.test"><img src="cid:large@example.test"><img src="cid:octet@example.test"><img src="cid:svgpoly@example.test"><img src="cid:htmlpoly@example.test"><img src="cid:fakesvg@example.test"></p>`,
		"--rel",
		"Content-Type: image/png",
		"Content-ID: <small@example.test>",
		"Content-Transfer-Encoding: base64",
		"",
		base64.StdEncoding.EncodeToString(exactLimit),
		"--rel",
		"Content-Type: image/png",
		"Content-ID: <large@example.test>",
		"Content-Transfer-Encoding: base64",
		"",
		base64.StdEncoding.EncodeToString(overLimit),
		"--rel",
		"Content-Type: application/octet-stream",
		"Content-ID: <octet@example.test>",
		"Content-Transfer-Encoding: base64",
		"",
		base64.StdEncoding.EncodeToString(polyglotPNG),
		"--rel",
		"Content-Type: image/svg+xml",
		"Content-ID: <svgpoly@example.test>",
		"Content-Transfer-Encoding: base64",
		"",
		base64.StdEncoding.EncodeToString(polyglotPNG),
		"--rel",
		"Content-Type: text/html",
		"Content-ID: <htmlpoly@example.test>",
		"Content-Transfer-Encoding: base64",
		"",
		base64.StdEncoding.EncodeToString(polyglotPNG),
		"--rel",
		"Content-Type: image/png",
		"Content-ID: <fakesvg@example.test>",
		"",
		`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`,
		"--rel--",
		"",
	}, "\r\n"))

	// Default (inlineCID=false): all valid raster parts stay on /inline URLs, unsafe MIME/magic parts dropped.
	defaultDoc, err := sanitizeMessageHTML(raw, "msg_cid", remoteImages{}, false)
	if err != nil {
		t.Fatalf("sanitizeMessageHTML(inlineCID=false): %v", err)
	}
	if strings.Contains(defaultDoc.HTML, "data:image/") {
		t.Fatalf("inlineCID=false unexpectedly embedded data: URL: %s", defaultDoc.HTML)
	}
	if len(defaultDoc.InlineImages) != 3 {
		t.Fatalf("inlineCID=false inline_images len = %d (%+v), want 3 (small, large, octet)", len(defaultDoc.InlineImages), defaultDoc.InlineImages)
	}

	// inlineCID=true: small (==128 KiB) + octet (sniffed PNG) inlined as data: URLs;
	// large (128 KiB + 1) stays on /inline; svgpoly, htmlpoly, and fakesvg are rejected completely.
	inlinedDoc, err := sanitizeMessageHTML(raw, "msg_cid", remoteImages{}, true)
	if err != nil {
		t.Fatalf("sanitizeMessageHTML(inlineCID=true): %v", err)
	}
	wantSmallData := "data:image/png;base64," + base64.StdEncoding.EncodeToString(exactLimit)
	wantOctetData := "data:image/png;base64," + base64.StdEncoding.EncodeToString(polyglotPNG)
	wantLargeURL := inlineImageURL("msg_cid", "large@example.test")
	if !strings.Contains(inlinedDoc.HTML, `src="`+wantSmallData+`"`) {
		t.Fatal("exact 128 KiB PNG was not inlined as data: URL")
	}
	if !strings.Contains(inlinedDoc.HTML, `src="`+wantOctetData+`"`) {
		t.Fatal("application/octet-stream valid PNG was not inlined with sniffed image/png MIME")
	}
	if !strings.Contains(inlinedDoc.HTML, `src="`+wantLargeURL+`"`) {
		t.Fatalf("128 KiB + 1 PNG was not left on %s", wantLargeURL)
	}
	if len(inlinedDoc.InlineImages) != 1 || inlinedDoc.InlineImages[0].ContentID != "large@example.test" || inlinedDoc.InlineImages[0].URL != wantLargeURL {
		t.Fatalf("inline_images = %+v, want only large@example.test", inlinedDoc.InlineImages)
	}
	for _, forbidden := range []string{"svgpoly", "htmlpoly", "fakesvg", "image/svg+xml", "onload="} {
		if strings.Contains(inlinedDoc.HTML, forbidden) {
			t.Fatalf("unsafe part %q leaked into HTML", forbidden)
		}
	}

	// 2. Cumulative 512 KiB per-message cap across five 120 KiB images:
	// first four (480 KiB) are inlined; fifth (would reach 600 KiB > 512 KiB) stays on /inline.
	chunk120K := paddedPNG(t, 120<<10)
	chunkB64 := base64.StdEncoding.EncodeToString(chunk120K)
	var htmlParts []string
	lines := []string{
		"Subject: Cumulative cap",
		"MIME-Version: 1.0",
		`Content-Type: multipart/related; boundary="cap"`,
		"",
		"--cap",
		"Content-Type: text/html; charset=utf-8",
		"",
	}
	for i := range 5 {
		htmlParts = append(htmlParts, `<img src="cid:c`+strconv.Itoa(i)+`@example.test">`)
	}
	lines = append(lines, strings.Join(htmlParts, ""))
	for i := range 5 {
		lines = append(lines,
			"--cap",
			"Content-Type: image/png",
			"Content-ID: <c"+strconv.Itoa(i)+"@example.test>",
			"Content-Transfer-Encoding: base64",
			"",
			chunkB64,
		)
	}
	lines = append(lines, "--cap--", "")

	capDoc, err := sanitizeMessageHTML([]byte(strings.Join(lines, "\r\n")), "msg_cap", remoteImages{}, true)
	if err != nil {
		t.Fatalf("sanitizeMessageHTML(cap): %v", err)
	}
	if got := strings.Count(capDoc.HTML, `src="data:image/png;base64,`); got != 4 {
		t.Fatalf("inlined data: image count = %d, want 4 (480 KiB <= 512 KiB)", got)
	}
	wantFifthURL := inlineImageURL("msg_cap", "c4@example.test")
	if len(capDoc.InlineImages) != 1 || capDoc.InlineImages[0].ContentID != "c4@example.test" || capDoc.InlineImages[0].URL != wantFifthURL {
		t.Fatalf("cumulative cap inline_images = %+v, want only c4@example.test", capDoc.InlineImages)
	}
	if !strings.Contains(capDoc.HTML, `src="`+wantFifthURL+`"`) {
		t.Fatalf("5th image did not fall back to %s", wantFifthURL)
	}

	// 3. Repeated-CID amplification guard: one 120 KiB image referenced 6 times
	// embeds at most 4 times (480 KiB <= 512 KiB), with remaining references falling back to /inline.
	repeatRaw := []byte(strings.Join([]string{
		"Subject: Repeat cap",
		"MIME-Version: 1.0",
		`Content-Type: multipart/related; boundary="rep"`,
		"",
		"--rep",
		"Content-Type: text/html; charset=utf-8",
		"",
		strings.Repeat(`<img src="cid:dup@example.test">`, 6),
		"--rep",
		"Content-Type: image/png",
		"Content-ID: <dup@example.test>",
		"Content-Transfer-Encoding: base64",
		"",
		chunkB64,
		"--rep--",
		"",
	}, "\r\n"))
	repeatDoc, err := sanitizeMessageHTML(repeatRaw, "msg_rep", remoteImages{}, true)
	if err != nil {
		t.Fatalf("sanitizeMessageHTML(repeat): %v", err)
	}
	if got := strings.Count(repeatDoc.HTML, `src="data:image/png;base64,`); got != 4 {
		t.Fatalf("repeated CID inlined count = %d, want 4", got)
	}
	wantDupURL := inlineImageURL("msg_rep", "dup@example.test")
	if got := strings.Count(repeatDoc.HTML, `src="`+wantDupURL+`"`); got != 2 {
		t.Fatalf("repeated CID fallback /inline count = %d, want 2", got)
	}
	if len(repeatDoc.InlineImages) != 1 || repeatDoc.InlineImages[0].ContentID != "dup@example.test" {
		t.Fatalf("repeated CID inline_images = %+v, want single dup@example.test", repeatDoc.InlineImages)
	}

	// 4. Sloppy / legacy Content-Type headers with valid raster bytes survive on
	// both default /inline and inline_cid=true paths, and duplicate Content-IDs
	// skip a leading disallowed part to serve a subsequent valid raster part.
	sloppyRaw := []byte(strings.Join([]string{
		"Subject: Sloppy headers and duplicate CID",
		"MIME-Version: 1.0",
		`Content-Type: multipart/related; boundary="slop"`,
		"",
		"--slop",
		"Content-Type: text/html; charset=utf-8",
		"",
		`<p><img src="cid:missing-ct@example.test"><img src="cid:unquoted-space@example.test"><img src="cid:x-png@example.test"><img src="cid:pjpeg@example.test"><img src="cid:dup-svg-png@example.test"></p>`,
		"--slop",
		"Content-ID: <missing-ct@example.test>",
		"Content-Transfer-Encoding: base64",
		"",
		base64.StdEncoding.EncodeToString(polyglotPNG),
		"--slop",
		"Content-Type: image/png; name=my logo.png",
		"Content-ID: <unquoted-space@example.test>",
		"Content-Transfer-Encoding: base64",
		"",
		base64.StdEncoding.EncodeToString(polyglotPNG),
		"--slop",
		"Content-Type: image/x-png",
		"Content-ID: <x-png@example.test>",
		"Content-Transfer-Encoding: base64",
		"",
		base64.StdEncoding.EncodeToString(polyglotPNG),
		"--slop",
		"Content-Type: image/pjpeg",
		"Content-ID: <pjpeg@example.test>",
		"Content-Transfer-Encoding: base64",
		"",
		base64.StdEncoding.EncodeToString(polyglotPNG),
		"--slop",
		"Content-Type: image/svg+xml",
		"Content-ID: <dup-svg-png@example.test>",
		"",
		`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`,
		"--slop",
		"Content-Type: image/png",
		"Content-ID: <dup-svg-png@example.test>",
		"Content-Transfer-Encoding: base64",
		"",
		base64.StdEncoding.EncodeToString(polyglotPNG),
		"--slop--",
		"",
	}, "\r\n"))

	sloppyDefault, err := sanitizeMessageHTML(sloppyRaw, "msg_slop", remoteImages{}, false)
	if err != nil {
		t.Fatalf("sanitizeMessageHTML(sloppy default): %v", err)
	}
	if len(sloppyDefault.InlineImages) != 5 {
		t.Fatalf("sloppy default inline_images = %+v, want all 5 valid raster parts", sloppyDefault.InlineImages)
	}
	for _, cid := range []string{"missing-ct@example.test", "unquoted-space@example.test", "x-png@example.test", "pjpeg@example.test", "dup-svg-png@example.test"} {
		part, ok := findInlinePart(sloppyRaw, cid)
		if !ok || part.ContentType != "image/png" || !bytes.Equal(part.Data, polyglotPNG) {
			t.Fatalf("findInlinePart(%q) = (%s, %d bytes, ok=%v), want image/png", cid, part.ContentType, len(part.Data), ok)
		}
	}

	sloppyInlined, err := sanitizeMessageHTML(sloppyRaw, "msg_slop", remoteImages{}, true)
	if err != nil {
		t.Fatalf("sanitizeMessageHTML(sloppy inline_cid): %v", err)
	}
	if len(sloppyInlined.InlineImages) != 0 {
		t.Fatalf("sloppy inline_cid inline_images = %+v, want empty", sloppyInlined.InlineImages)
	}
	if got := strings.Count(sloppyInlined.HTML, `src="data:image/png;base64,`); got != 5 {
		t.Fatalf("sloppy inline_cid data URL count = %d, want 5", got)
	}
}
