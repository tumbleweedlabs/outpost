package app_test

import (
	"archive/zip"
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/drive"
)

func itemMetadataPath(id string) string { return driveItemsPath + "/" + id + "/metadata" }
func itemContentPath(id string) string  { return driveItemsPath + "/" + id + "/content" }

func makeTestPNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	img.Set(0, 0, color.RGBA{R: 20, G: 120, B: 220, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func makeTestJPEG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, nil); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func makeTestGIF(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewPaletted(image.Rect(0, 0, w, h), color.Palette{color.Black, color.White})
	var buf bytes.Buffer
	if err := gif.Encode(&buf, img, nil); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func makeTestWebPVP8X(w, h int) []byte {
	buf := make([]byte, 30)
	copy(buf[0:4], "RIFF")
	binary.LittleEndian.PutUint32(buf[4:8], 22)
	copy(buf[8:12], "WEBP")
	copy(buf[12:16], "VP8X")
	binary.LittleEndian.PutUint32(buf[16:20], 10)
	wm1 := uint32(w - 1)
	hm1 := uint32(h - 1)
	buf[24] = byte(wm1)
	buf[25] = byte(wm1 >> 8)
	buf[26] = byte(wm1 >> 16)
	buf[27] = byte(hm1)
	buf[28] = byte(hm1 >> 8)
	buf[29] = byte(hm1 >> 16)
	return buf
}

func makeTestBMP(w, h int) []byte {
	buf := make([]byte, 26)
	buf[0], buf[1] = 'B', 'M'
	binary.LittleEndian.PutUint32(buf[14:18], 40)
	binary.LittleEndian.PutUint32(buf[18:22], uint32(w))
	binary.LittleEndian.PutUint32(buf[22:26], uint32(h))
	return buf
}

func makeTestZip(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func makeTestGzip(t *testing.T, body string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	if _, err := gw.Write([]byte(body)); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func seedPreviewBytes(t *testing.T, f isolationFixture, relPath string, data []byte) drive.Item {
	t.Helper()
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	driveFixtureFile(t, filepath.Join(root, relPath), data)
	scanDriveDownloads(t, f.ti)
	name := filepath.Base(relPath)
	return driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?show_hidden=true").Items, name)
}

func TestDrivePreviewContentInspectionAndSecurityHeaders(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	pngBytes := makeTestPNG(t, 13, 7)
	jpgBytes := makeTestJPEG(t, 16, 9)
	gifBytes := makeTestGIF(t, 5, 4)
	webpBytes := makeTestWebPVP8X(321, 145)
	bmpBytes := makeTestBMP(20, 10)
	svgBytes := []byte(`<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><script>alert(1)</script><rect width="24" height="24"/></svg>`)
	htmlBytes := []byte(`<!DOCTYPE html><html><body><script>window.__xss = true;</script><h1>Hello</h1></body></html>`)
	csvBytes := []byte("Name,Role\nAlice,Engineer\nBob,Designer\n")
	tsvBytes := []byte("Key\tValue\nmode\tdark\n")
	docxBytes := makeTestZip(t, map[string]string{"word/document.xml": "<w:document/>"})
	xlsxBytes := makeTestZip(t, map[string]string{"xl/workbook.xml": "<workbook/>"})
	zipBytes := makeTestZip(t, map[string]string{"readme.txt": "inside zip"})
	gzipBytes := makeTestGzip(t, "compressed payload")
	oleBytes := append([]byte{0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1}, bytes.Repeat([]byte{0}, 32)...)
	binBytes := []byte{0x7f, 'E', 'L', 'F', 0x02, 0x01, 0x01, 0x00}

	cases := []struct {
		name           string
		data           []byte
		wantHandler    string
		wantCategory   string
		wantMediaType  string
		wantLanguage   string
		wantDelimiter  string
		wantFallback   string
		wantW, wantH   int
		wantServedType string
		wantAttach     bool
	}{
		{"photo.png", pngBytes, "image", "image", "image/png", "", "", "", 13, 7, "image/png", false},
		{"pretend.txt", pngBytes, "image", "image", "image/png", "", "", "", 13, 7, "image/png", false},
		{"photo.jpg", jpgBytes, "image", "image", "image/jpeg", "", "", "", 16, 9, "image/jpeg", false},
		{"anim.gif", gifBytes, "image", "image", "image/gif", "", "", "", 5, 4, "image/gif", false},
		{"modern.webp", webpBytes, "image", "image", "image/webp", "", "", "", 321, 145, "image/webp", false},
		{"bitmap.bmp", bmpBytes, "image", "image", "image/bmp", "", "", "", 20, 10, "image/bmp", false},
		{"icon.svg", svgBytes, "svg", "image", "image/svg+xml", "", "", "", 0, 0, "image/svg+xml", true},
		{"disguised-svg.txt", svgBytes, "svg", "image", "image/svg+xml", "", "", "", 0, 0, "image/svg+xml", true},
		{"page.html", htmlBytes, "text", "code", "text/html", "html", "", "", 0, 0, "text/plain; charset=utf-8", false},
		{"spoofed-html.png", htmlBytes, "text", "code", "text/html", "html", "", "", 0, 0, "text/plain; charset=utf-8", false},
		{"metrics.csv", csvBytes, "table", "table", "text/csv", "", "comma", "", 0, 0, "text/plain; charset=utf-8", false},
		{"metrics.tsv", tsvBytes, "table", "table", "text/tab-separated-values", "", "tab", "", 0, 0, "text/plain; charset=utf-8", false},
		{"script.go", []byte("package main\nfunc main() {}\n"), "text", "code", "text/x-go", "go", "", "", 0, 0, "text/plain; charset=utf-8", false},
		{"notes-pdf.txt", []byte("See spec header %PDF-1.7 for details.\n"), "text", "text", "text/plain", "", "", "", 0, 0, "text/plain; charset=utf-8", false},
		{"notes-id3.txt", []byte("ID3 metadata format notes\n"), "text", "text", "text/plain", "", "", "", 0, 0, "text/plain; charset=utf-8", false},
		{"notes-gif.txt", []byte("GIF89a header overview\n"), "text", "text", "text/plain", "", "", "", 0, 0, "text/plain; charset=utf-8", false},
		{"report.bin", docxBytes, "fallback", "office", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "", "", "office", 0, 0, "application/octet-stream", true},
		{"sheet.xlsx", xlsxBytes, "fallback", "office", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "", "", "office", 0, 0, "application/octet-stream", true},
		{"legacy.doc", oleBytes, "fallback", "office", "application/msword", "", "", "office", 0, 0, "application/octet-stream", true},
		{"spoofed.csv", zipBytes, "fallback", "archive", "application/zip", "", "", "archive", 0, 0, "application/octet-stream", true},
		{"bundle.gz", gzipBytes, "fallback", "archive", "application/gzip", "", "", "archive", 0, 0, "application/octet-stream", true},
		{"program.bin", binBytes, "fallback", "binary", "application/octet-stream", "", "", "unsupported", 0, 0, "application/octet-stream", true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			item := seedPreviewBytes(t, f, tc.name, tc.data)
			res, body := doJSONReq(t, f.ti, http.MethodGet, itemMetadataPath(item.ID), nil, f.aliceCookie, nil)
			assertAccountStatus(t, res, body, http.StatusOK, "")
			meta := decodeIsolation[drive.PreviewMetadata](t, body)
			if meta.Handler != tc.wantHandler || meta.Category != tc.wantCategory || meta.MediaType != tc.wantMediaType ||
				meta.Language != tc.wantLanguage || meta.Delimiter != tc.wantDelimiter || meta.FallbackReason != tc.wantFallback {
				t.Fatalf("metadata mismatch: got %+v", meta)
			}
			if tc.wantW > 0 {
				if meta.Width == nil || meta.Height == nil || *meta.Width != tc.wantW || *meta.Height != tc.wantH {
					t.Fatalf("dimensions got (%v, %v), want (%d, %d)", meta.Width, meta.Height, tc.wantW, tc.wantH)
				}
			}
			if res.Header.Get("ETag") != meta.ETag || meta.ETag == "" {
				t.Fatalf("missing or mismatched ETag: header=%q body=%q", res.Header.Get("ETag"), meta.ETag)
			}

			// Direct GET /content (without Sec-Fetch-Dest: image)
			res, raw := doJSONReq(t, f.ti, http.MethodGet, itemContentPath(item.ID), nil, f.aliceCookie, nil)
			assertAccountStatus(t, res, raw, http.StatusOK, "")
			if !bytes.Equal(raw, tc.data) {
				t.Fatalf("content bytes mismatch for %s", tc.name)
			}
			if res.Header.Get("Content-Type") != tc.wantServedType {
				t.Fatalf("Content-Type = %q, want %q", res.Header.Get("Content-Type"), tc.wantServedType)
			}
			if res.Header.Get("X-Content-Type-Options") != "nosniff" ||
				res.Header.Get("Content-Security-Policy") != "default-src 'none'; sandbox" ||
				res.Header.Get("Cross-Origin-Resource-Policy") != "same-origin" ||
				res.Header.Get("Cache-Control") != "private, no-store" {
				t.Fatalf("missing required security headers: %v", res.Header)
			}
			disp, _, err := mime.ParseMediaType(res.Header.Get("Content-Disposition"))
			wantDisp := "inline"
			if tc.wantAttach {
				wantDisp = "attachment"
			}
			if err != nil || disp != wantDisp {
				t.Fatalf("Content-Disposition = %q, want %s", res.Header.Get("Content-Disposition"), wantDisp)
			}

			// SVG specifically allows inline rendering ONLY for image subresource loads.
			if tc.wantHandler == "svg" {
				if !strings.Contains(res.Header.Get("Vary"), "Sec-Fetch-Dest") {
					t.Fatalf("SVG response missing Vary: Sec-Fetch-Dest: %v", res.Header)
				}
				imgRes, imgRaw := doJSONReq(t, f.ti, http.MethodGet, itemContentPath(item.ID), nil, f.aliceCookie, map[string]string{
					"Sec-Fetch-Dest": "image",
				})
				assertAccountStatus(t, imgRes, imgRaw, http.StatusOK, "")
				imgDisp, _, err := mime.ParseMediaType(imgRes.Header.Get("Content-Disposition"))
				if err != nil || imgDisp != "inline" || imgRes.Header.Get("Content-Type") != "image/svg+xml" ||
					imgRes.Header.Get("Content-Security-Policy") != "default-src 'none'; sandbox" {
					t.Fatalf("SVG image subresource headers invalid: %v", imgRes.Header)
				}
			}
		})
	}
}

func TestDrivePreviewTruncationRangesHiddenAndScope(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	// File exceeding the 2 MiB text preview cap
	large := bytes.Repeat([]byte("abcdefghij\n"), 200_000) // ~2.2 MB
	largeItem := seedPreviewBytes(t, f, "large.log", large)

	res, body := doJSONReq(t, f.ti, http.MethodGet, itemMetadataPath(largeItem.ID), nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, body, http.StatusOK, "")
	meta := decodeIsolation[drive.PreviewMetadata](t, body)
	if !meta.Truncated || meta.MaxPreviewBytes == nil || *meta.MaxPreviewBytes != drive.MaxTextPreviewBytes || meta.SizeBytes != int64(len(large)) {
		t.Fatalf("expected truncated metadata for large log: %+v", meta)
	}

	// Bounded Range fetch for first 2 MiB
	res, partial := doJSONReq(t, f.ti, http.MethodGet, itemContentPath(largeItem.ID), nil, f.aliceCookie, map[string]string{
		"Range":    "bytes=0-2097151",
		"If-Match": meta.ETag,
	})
	assertAccountStatus(t, res, partial, http.StatusPartialContent, "")
	if int64(len(partial)) != drive.MaxTextPreviewBytes || !bytes.Equal(partial, large[:drive.MaxTextPreviewBytes]) {
		t.Fatalf("bounded range returned %d bytes, want %d", len(partial), drive.MaxTextPreviewBytes)
	}

	// Stale If-Match returns 412, matching If-None-Match returns 304, out-of-bounds range returns 416
	res, body = doJSONReq(t, f.ti, http.MethodGet, itemContentPath(largeItem.ID), nil, f.aliceCookie, map[string]string{
		"If-Match": `"stale"`,
	})
	assertAccountStatus(t, res, body, http.StatusPreconditionFailed, "version_conflict")
	res, body = doJSONReq(t, f.ti, http.MethodGet, itemContentPath(largeItem.ID), nil, f.aliceCookie, map[string]string{
		"If-None-Match": meta.ETag,
	})
	assertAccountStatus(t, res, body, http.StatusNotModified, "")
	res, body = doJSONReq(t, f.ti, http.MethodGet, itemContentPath(largeItem.ID), nil, f.aliceCookie, map[string]string{
		"Range": "bytes=99999999-",
	})
	assertAccountStatus(t, res, body, http.StatusRequestedRangeNotSatisfiable, "range_not_satisfiable")

	// Folder returns 404 on metadata and content
	filesFolder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	for _, endpoint := range []string{itemMetadataPath(filesFolder.ID), itemContentPath(filesFolder.ID)} {
		res, body = doJSONReq(t, f.ti, http.MethodGet, endpoint, nil, f.aliceCookie, nil)
		assertAccountStatus(t, res, body, http.StatusNotFound, "not_found")
	}

	// Hidden file stays 404 unless show_hidden=true is explicitly passed
	hiddenItem := seedPreviewBytes(t, f, ".secret.env", []byte("KEY=value\n"))
	for _, endpoint := range []string{itemMetadataPath(hiddenItem.ID), itemContentPath(hiddenItem.ID), itemDownloadPath(hiddenItem.ID)} {
		res, body = doJSONReq(t, f.ti, http.MethodGet, endpoint, nil, f.aliceCookie, nil)
		assertAccountStatus(t, res, body, http.StatusNotFound, "not_found")
		res, body = doJSONReq(t, f.ti, http.MethodGet, endpoint+"?show_hidden=true", nil, f.aliceCookie, nil)
		assertAccountStatus(t, res, body, http.StatusOK, "")
	}

	// Symlink escape is rejected with 404
	outside := filepath.Join(t.TempDir(), "escape.txt")
	driveFixtureFile(t, outside, []byte("outside"))
	targetPath := filepath.Join(f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID), "large.log")
	if err := os.Remove(targetPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, targetPath); err != nil {
		t.Fatal(err)
	}
	for _, endpoint := range []string{itemMetadataPath(largeItem.ID), itemContentPath(largeItem.ID)} {
		res, body = doJSONReq(t, f.ti, http.MethodGet, endpoint, nil, f.aliceCookie, nil)
		assertAccountStatus(t, res, body, http.StatusNotFound, "not_found")
	}

	// OAuth Bearer scope enforcement
	normal := seedPreviewBytes(t, f, "scoped.txt", []byte("hello"))
	for _, tc := range []struct {
		cookie *http.Cookie
		scope  string
		status int
		code   string
	}{
		{f.aliceCookie, auth.ScopeRead, http.StatusOK, ""},
		{f.aliceCookie, auth.ScopeWrite, http.StatusForbidden, "insufficient_scope"},
		{f.bobCookie, auth.ScopeRead, http.StatusNotFound, "not_found"},
	} {
		status, token := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, tc.cookie, tc.scope))
		if status != http.StatusOK || token.Access == "" {
			t.Fatalf("OAuth exchange returned %d", status)
		}
		for _, endpoint := range []string{itemMetadataPath(normal.ID), itemContentPath(normal.ID)} {
			res, body = doJSONReq(t, f.ti, http.MethodGet, endpoint, nil, nil, bearer(token.Access))
			assertAccountStatus(t, res, body, tc.status, tc.code)
		}
	}
}
