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
	doc, err := sanitizeMessageHTML(raw, "msg_1", remoteImages{})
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
