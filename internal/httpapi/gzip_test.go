package httpapi

import (
	"bytes"
	"compress/gzip"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func gunzipBytes(t *testing.T, raw []byte) []byte {
	t.Helper()
	gr, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("gzip.NewReader: %v", err)
	}
	defer gr.Close()
	out, err := io.ReadAll(gr)
	if err != nil {
		t.Fatalf("gzip read: %v", err)
	}
	return out
}

func varyHasToken(h http.Header, token string) bool {
	for _, raw := range h.Values("Vary") {
		for _, part := range strings.Split(raw, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}

func TestGzipMiddlewareCompressesJSONAndStaticAssets(t *testing.T) {
	t.Parallel()

	bigJSON := `{"items":[` + strings.Repeat(`{"id":"itm_1","name":"Quarterly Report 2026","tags":["work","finance"]},`, 20) + `{"id":"itm_last"}]}`
	bigJS := strings.Repeat("export function renderWorkspaceView(state) { return state.items.length; }\n", 20)
	bigCSS := strings.Repeat(".workspace-shell { display: grid; gap: 12px; color: var(--fg-primary); }\n", 20)

	staticFS := fstest.MapFS{
		"index.html":          {Data: []byte("<!doctype html><html><head><title>Outpost</title></head><body><div id=\"root\"></div></body></html>")},
		"assets/app-1234.js":  {Data: []byte(bigJS)},
		"assets/app-1234.css": {Data: []byte(bigCSS)},
		"assets/logo.png":     {Data: append([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}, bytes.Repeat([]byte{0x42}, 512)...)},
	}

	router, err := NewRouter(Dependencies{StaticFS: staticFS})
	if err != nil {
		t.Fatalf("NewRouter: %v", err)
	}

	// Verify embedded SPA JS/CSS assets compress and decompress cleanly,
	// stripping uncompressed Content-Length/Accept-Ranges and adding Vary.
	for _, tc := range []struct {
		name     string
		path     string
		wantBody string
	}{
		{"static JS", "/assets/app-1234.js", bigJS},
		{"static CSS", "/assets/app-1234.css", bigCSS},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, tc.path, nil)
			req.Header.Set("Accept-Encoding", "br, gzip;q=0.8")
			rec := httptest.NewRecorder()
			router.Handler.ServeHTTP(rec, req)

			if rec.Code != http.StatusOK {
				t.Fatalf("GET %s status = %d, want 200", tc.path, rec.Code)
			}
			if got := rec.Header().Get("Content-Encoding"); got != "gzip" {
				t.Fatalf("GET %s Content-Encoding = %q, want gzip", tc.path, got)
			}
			if !varyHasToken(rec.Header(), "Accept-Encoding") {
				t.Fatalf("GET %s Vary = %q, want Accept-Encoding", tc.path, rec.Header().Values("Vary"))
			}
			if rec.Header().Get("Accept-Ranges") != "" {
				t.Fatalf("GET %s Accept-Ranges = %q, want empty on gzipped response", tc.path, rec.Header().Get("Accept-Ranges"))
			}
			if rec.Body.Len() >= len(tc.wantBody) {
				t.Fatalf("GET %s gzipped len %d >= raw len %d", tc.path, rec.Body.Len(), len(tc.wantBody))
			}
			if got := string(gunzipBytes(t, rec.Body.Bytes())); got != tc.wantBody {
				t.Fatalf("GET %s decompressed body mismatch", tc.path)
			}
		})
	}

	// Already-compressed static image must NOT be gzipped.
	t.Run("static PNG skipped", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/assets/logo.png", nil)
		req.Header.Set("Accept-Encoding", "gzip")
		rec := httptest.NewRecorder()
		router.Handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		if got := rec.Header().Get("Content-Encoding"); got != "" {
			t.Fatalf("PNG Content-Encoding = %q, want empty", got)
		}
		if !bytes.Equal(rec.Body.Bytes(), staticFS["assets/logo.png"].Data) {
			t.Fatal("PNG body was altered")
		}
	})

	// JSON API response compresses, shrinks payload, and preserves strong ETag.
	t.Run("JSON API response compresses and keeps strong ETag", func(t *testing.T) {
		mux := http.NewServeMux()
		mux.HandleFunc("/api/v1/notes/itm_1", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "private, no-store")
			w.Header().Set("ETag", `"itm_1-7"`)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(bigJSON))
		})
		handler := gzipMiddleware()(mux)

		req := httptest.NewRequest(http.MethodGet, "/api/v1/notes/itm_1", nil)
		req.Header.Set("Accept-Encoding", "gzip")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		if got := rec.Header().Get("Content-Encoding"); got != "gzip" {
			t.Fatalf("Content-Encoding = %q, want gzip", got)
		}
		if got := rec.Header().Get("ETag"); got != `"itm_1-7"` {
			t.Fatalf("ETag = %q, want strong %q preserved", got, `"itm_1-7"`)
		}
		if got := rec.Header().Get("Cache-Control"); got != "private, no-store" {
			t.Fatalf("Cache-Control = %q, want private, no-store", got)
		}
		if rec.Body.Len() >= len(bigJSON) {
			t.Fatalf("gzipped JSON len %d >= raw len %d", rec.Body.Len(), len(bigJSON))
		}
		if got := string(gunzipBytes(t, rec.Body.Bytes())); got != bigJSON {
			t.Fatal("decompressed JSON body mismatch")
		}
	})

	// Verify Flush() before the first Write() commits Content-Encoding: gzip
	// rather than flushing uncompressed headers before compressing the body.
	t.Run("Flush before first Write commits gzip headers cleanly", func(t *testing.T) {
		mux := http.NewServeMux()
		mux.HandleFunc("/api/v1/flush-first", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = http.NewResponseController(w).Flush()
			_, _ = w.Write([]byte(bigJSON))
		})
		handler := gzipMiddleware()(mux)

		req := httptest.NewRequest(http.MethodGet, "/api/v1/flush-first", nil)
		req.Header.Set("Accept-Encoding", "gzip")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		if got := rec.Header().Get("Content-Encoding"); got != "gzip" {
			t.Fatalf("Content-Encoding = %q, want gzip", got)
		}
		if got := string(gunzipBytes(t, rec.Body.Bytes())); got != bigJSON {
			t.Fatal("decompressed body mismatch after early Flush")
		}
	})

	// Problem Details JSON compresses on API error routes as well.
	t.Run("API problem+json compresses", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/nonexistent-endpoint-for-gzip-check", nil)
		req.Header.Set("Accept-Encoding", "gzip")
		rec := httptest.NewRecorder()
		router.Handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404", rec.Code)
		}
		if got := rec.Header().Get("Content-Encoding"); got != "gzip" {
			t.Fatalf("Content-Encoding = %q, want gzip", got)
		}
		decoded := string(gunzipBytes(t, rec.Body.Bytes()))
		if !strings.Contains(decoded, `"not_found"`) {
			t.Fatalf("decompressed 404 body = %q, want not_found problem", decoded)
		}
	})
}

func TestGzipMiddlewareExclusions(t *testing.T) {
	t.Parallel()

	payload := strings.Repeat(`{"hello":"world","payload":"compressible"}`, 10)
	flushed := false
	mux := http.NewServeMux()
	mux.HandleFunc("/dav/alice/calendars/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(payload))
	})
	mux.HandleFunc("/.well-known/caldav", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(payload))
	})
	mux.HandleFunc("/api/v1/events", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(": connected\n\n"))
		if err := http.NewResponseController(w).Flush(); err == nil {
			flushed = true
		}
	})
	mux.HandleFunc("/api/v1/admin/events", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(": connected\n\n"))
	})
	mux.HandleFunc("/mcp", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(payload))
	})
	mux.HandleFunc("/api/v1/drive/items/itm_1/download", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(payload))
	})
	mux.HandleFunc("/api/v1/drive/items/itm_1/content", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(payload))
	})
	mux.HandleFunc("/api/v1/drive/downloads", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/zip")
		_, _ = w.Write([]byte(payload))
	})
	mux.HandleFunc("/api/v1/mail/messages/msg_1/parts/1", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(payload))
	})
	mux.HandleFunc("/api/v1/admin/jobs/export", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Disposition", `attachment; filename="outpost-failed-jobs.json"`)
		_, _ = w.Write([]byte(payload))
	})
	mux.HandleFunc("/media/video", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write([]byte(payload))
	})
	mux.HandleFunc("/media/pdf", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/pdf")
		_, _ = w.Write([]byte(payload))
	})
	mux.HandleFunc("/api/v1/drive/items", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(payload))
	})
	mux.HandleFunc("/api/v1/no-content", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("/api/v1/not-modified", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotModified)
	})
	mux.HandleFunc("/api/v1/pre-encoded", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Encoding", "br")
		_, _ = w.Write([]byte(payload))
	})
	mux.HandleFunc("/api/v1/abort", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("partial"))
		panic(http.ErrAbortHandler)
	})

	handler := gzipMiddleware()(mux)

	excludedCases := []struct {
		name           string
		method         string
		path           string
		acceptEncoding string
		rangeHeader    string
		wantEncoding   string
		wantCode       int
	}{
		{"DAV path", http.MethodGet, "/dav/alice/calendars/", "gzip", "", "", http.StatusOK},
		{"well-known caldav", http.MethodGet, "/.well-known/caldav", "gzip", "", "", http.StatusOK},
		{"User SSE", http.MethodGet, "/api/v1/events", "gzip", "", "", http.StatusOK},
		{"Admin SSE", http.MethodGet, "/api/v1/admin/events", "gzip", "", "", http.StatusOK},
		{"MCP stream", http.MethodPost, "/mcp", "gzip", "", "", http.StatusOK},
		{"Drive download", http.MethodGet, "/api/v1/drive/items/itm_1/download", "gzip", "", "", http.StatusOK},
		{"Drive content", http.MethodGet, "/api/v1/drive/items/itm_1/content", "gzip", "", "", http.StatusOK},
		{"Drive archive", http.MethodGet, "/api/v1/drive/downloads", "gzip", "", "", http.StatusOK},
		{"Mail part download", http.MethodGet, "/api/v1/mail/messages/msg_1/parts/1", "gzip", "", "", http.StatusOK},
		{"Attachment disposition", http.MethodGet, "/api/v1/admin/jobs/export", "gzip", "", "", http.StatusOK},
		{"Video media", http.MethodGet, "/media/video", "gzip", "", "", http.StatusOK},
		{"PDF media", http.MethodGet, "/media/pdf", "gzip", "", "", http.StatusOK},
		{"Range request", http.MethodGet, "/api/v1/drive/items", "gzip", "bytes=0-15", "", http.StatusOK},
		{"No Accept-Encoding", http.MethodGet, "/api/v1/drive/items", "", "", "", http.StatusOK},
		{"gzip q=0 rejected", http.MethodGet, "/api/v1/drive/items", "gzip;q=0", "", "", http.StatusOK},
		{"wildcard q=0 rejected", http.MethodGet, "/api/v1/drive/items", "*;q=0", "", "", http.StatusOK},
		{"HEAD request", http.MethodHead, "/api/v1/drive/items", "gzip", "", "", http.StatusOK},
		{"204 No Content", http.MethodGet, "/api/v1/no-content", "gzip", "", "", http.StatusNoContent},
		{"304 Not Modified", http.MethodGet, "/api/v1/not-modified", "gzip", "", "", http.StatusNotModified},
		{"Already Content-Encoded", http.MethodGet, "/api/v1/pre-encoded", "gzip", "", "br", http.StatusOK},
	}

	for _, tc := range excludedCases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.path, nil)
			if tc.acceptEncoding != "" {
				req.Header.Set("Accept-Encoding", tc.acceptEncoding)
			}
			if tc.rangeHeader != "" {
				req.Header.Set("Range", tc.rangeHeader)
			}
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			if rec.Code != tc.wantCode {
				t.Fatalf("status = %d, want %d", rec.Code, tc.wantCode)
			}
			if got := rec.Header().Get("Content-Encoding"); got != tc.wantEncoding {
				t.Fatalf("Content-Encoding = %q, want %q", got, tc.wantEncoding)
			}
		})
	}

	if !flushed {
		t.Fatal("expected SSE handler Flush() to succeed through gzipMiddleware")
	}

	// Verify Range requests on static SPA assets bypass gzip and return 206 Partial Content.
	t.Run("static asset Range request returns uncompressed 206", func(t *testing.T) {
		js := strings.Repeat("const a = 1;\n", 40)
		router, err := NewRouter(Dependencies{StaticFS: fstest.MapFS{
			"assets/range-1234.js": {Data: []byte(js)},
		}})
		if err != nil {
			t.Fatalf("NewRouter: %v", err)
		}
		req := httptest.NewRequest(http.MethodGet, "/assets/range-1234.js", nil)
		req.Header.Set("Accept-Encoding", "gzip")
		req.Header.Set("Range", "bytes=0-11")
		rec := httptest.NewRecorder()
		router.Handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusPartialContent {
			t.Fatalf("status = %d, want 206", rec.Code)
		}
		if got := rec.Header().Get("Content-Encoding"); got != "" {
			t.Fatalf("Content-Encoding = %q, want empty on Range 206", got)
		}
		if got := rec.Body.String(); got != "const a = 1;" {
			t.Fatalf("Range body = %q, want %q", got, "const a = 1;")
		}
	})

	// Verify http.ErrAbortHandler panics propagate without being swallowed.
	t.Run("ErrAbortHandler propagates", func(t *testing.T) {
		defer func() {
			rec := recover()
			if recErr, ok := rec.(error); !ok || !errors.Is(recErr, http.ErrAbortHandler) {
				t.Fatalf("recovered = %v, want http.ErrAbortHandler", rec)
			}
		}()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/abort", nil)
		req.Header.Set("Accept-Encoding", "gzip")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
	})
}
