package httpapi

import (
	"compress/gzip"
	"io"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
)

var gzipWriterPool = sync.Pool{
	New: func() any {
		gw, _ := gzip.NewWriterLevel(io.Discard, gzip.DefaultCompression)
		return gw
	},
}

// gzipMiddleware compresses compressible JSON API responses and embedded SPA
// static JS/CSS/HTML/SVG assets using gzip when the client accepts gzip.
//
// It explicitly excludes DAV (mounted ahead via dav.Middleware and guarded here
// by path), SSE streams (/api/v1/events, /api/v1/admin/events, text/event-stream),
// /mcp streams, already-compressed media, HTTP Range requests, and binary
// download / attachment endpoints. Existing strong ETag headers are never
// weakened so optimistic concurrency (If-Match) remains intact.
func gzipMiddleware() func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if isGzipExcludedRequest(r) {
				next.ServeHTTP(w, r)
				return
			}
			gw := &gzipResponseWriter{
				ResponseWriter:    w,
				clientAcceptsGzip: acceptsGzip(r.Header.Values("Accept-Encoding")),
			}
			next.ServeHTTP(gw, r)
			gw.finish()
		})
	}
}

func isGzipExcludedRequest(r *http.Request) bool {
	if r == nil {
		return true
	}
	switch r.Method {
	case http.MethodHead, http.MethodOptions, http.MethodTrace, http.MethodConnect:
		return true
	}
	if r.Header.Get("Range") != "" || r.Header.Get("Upgrade") != "" {
		return true
	}
	return isGzipExcludedPath(path.Clean("/" + r.URL.Path))
}

func isGzipExcludedPath(cleanPath string) bool {
	// DAV paths (also intercepted earlier by dav.Middleware).
	if cleanPath == "/dav" || strings.HasPrefix(cleanPath, "/dav/") ||
		cleanPath == "/.well-known/caldav" || cleanPath == "/.well-known/carddav" {
		return true
	}
	// Server-Sent Events streams.
	if cleanPath == "/api/v1/events" ||
		cleanPath == "/api/v1/admin/events" ||
		cleanPath == "/api/v1/admin/monitoring/events" {
		return true
	}
	// Streamable HTTP MCP endpoint.
	if cleanPath == "/mcp" || strings.HasPrefix(cleanPath, "/mcp/") {
		return true
	}
	// Binary upload, download, and raw media streaming endpoints.
	if cleanPath == "/api/v1/drive/downloads" ||
		cleanPath == "/api/v1/drive/items/upload" ||
		cleanPath == "/api/v1/uploads" || strings.HasPrefix(cleanPath, "/api/v1/uploads/") ||
		cleanPath == "/api/v1/mail/remote-image" ||
		cleanPath == "/api/v1/me/photo" ||
		cleanPath == "/api/v1/admin/master-key/backup-notice/download" {
		return true
	}
	if strings.HasPrefix(cleanPath, "/api/v1/drive/items/") {
		if strings.HasSuffix(cleanPath, "/download") ||
			strings.HasSuffix(cleanPath, "/content") ||
			strings.HasSuffix(cleanPath, "/thumbnail") ||
			strings.HasSuffix(cleanPath, "/preview") {
			return true
		}
	}
	if strings.HasPrefix(cleanPath, "/api/v1/public/shares/") {
		if strings.HasSuffix(cleanPath, "/download") ||
			strings.HasSuffix(cleanPath, "/archive") ||
			strings.HasSuffix(cleanPath, "/content") ||
			strings.HasSuffix(cleanPath, "/thumbnail") ||
			strings.HasSuffix(cleanPath, "/preview") {
			return true
		}
	}
	if strings.HasPrefix(cleanPath, "/api/v1/mail/messages/") {
		if strings.HasSuffix(cleanPath, "/attachments.zip") ||
			strings.HasSuffix(cleanPath, "/inline") ||
			strings.HasSuffix(cleanPath, "/bimi-logo") ||
			strings.HasSuffix(cleanPath, "/source") {
			return true
		}
		// Exclude binary part downloads (/api/v1/mail/messages/{id}/parts/{part_id})
		// while keeping JSON part metadata (/parts/{part_id}/metadata) eligible.
		if idx := strings.Index(cleanPath, "/parts/"); idx >= 0 {
			rest := cleanPath[idx+len("/parts/"):]
			if rest != "" && !strings.Contains(rest, "/") {
				return true
			}
		}
	}
	if strings.HasPrefix(cleanPath, "/api/v1/mail/drafts/") && strings.Contains(cleanPath, "/attachments/") {
		return true
	}
	if strings.HasPrefix(cleanPath, "/api/v1/contacts/") && strings.HasSuffix(cleanPath, "/photo") {
		return true
	}
	return false
}

// acceptsGzip parses RFC 9110 Accept-Encoding headers, honoring q=0 rejections
// and explicit gzip precedence over wildcard *.
func acceptsGzip(values []string) bool {
	var (
		gzipSet bool
		gzipQ   float64
		starSet bool
		starQ   float64
	)
	for _, raw := range values {
		for _, part := range strings.Split(raw, ",") {
			part = strings.TrimSpace(part)
			if part == "" {
				continue
			}
			segs := strings.Split(part, ";")
			coding := strings.ToLower(strings.TrimSpace(segs[0]))
			if coding != "gzip" && coding != "*" {
				continue
			}
			q := 1.0
			valid := true
			for _, param := range segs[1:] {
				k, v, ok := strings.Cut(param, "=")
				if !ok {
					continue
				}
				if !strings.EqualFold(strings.TrimSpace(k), "q") {
					continue
				}
				parsed, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
				if err != nil || parsed < 0 || parsed > 1 {
					valid = false
					break
				}
				q = parsed
			}
			if !valid {
				continue
			}
			if coding == "gzip" {
				if !gzipSet || q > gzipQ {
					gzipQ = q
				}
				gzipSet = true
			} else {
				if !starSet || q > starQ {
					starQ = q
				}
				starSet = true
			}
		}
	}
	if gzipSet {
		return gzipQ > 0
	}
	if starSet {
		return starQ > 0
	}
	return false
}

func isCompressibleContentType(ct string) bool {
	ct = strings.TrimSpace(ct)
	if ct == "" {
		return false
	}
	mediaType, _, err := mime.ParseMediaType(ct)
	if err != nil {
		mediaType = strings.ToLower(strings.TrimSpace(strings.Split(ct, ";")[0]))
	} else {
		mediaType = strings.ToLower(mediaType)
	}
	switch mediaType {
	case "application/json",
		"application/problem+json",
		"text/javascript",
		"application/javascript",
		"application/x-javascript",
		"text/css",
		"text/html",
		"image/svg+xml":
		return true
	}
	return strings.HasSuffix(mediaType, "+json")
}

func isAttachmentDisposition(cd string) bool {
	cd = strings.TrimSpace(cd)
	if cd == "" {
		return false
	}
	disp, _, err := mime.ParseMediaType(cd)
	if err != nil {
		disp = strings.TrimSpace(strings.Split(cd, ";")[0])
	}
	return strings.EqualFold(disp, "attachment")
}

func addVaryToken(h http.Header, token string) {
	for _, raw := range h.Values("Vary") {
		for _, item := range strings.Split(raw, ",") {
			if strings.EqualFold(strings.TrimSpace(item), token) {
				return
			}
		}
	}
	h.Add("Vary", token)
}

type gzipResponseWriter struct {
	http.ResponseWriter
	clientAcceptsGzip bool
	wroteHeader       bool
	gw                *gzip.Writer
}

func (w *gzipResponseWriter) WriteHeader(code int) {
	// Pass 1xx interim responses straight through without committing compression.
	if code >= 100 && code < 200 && code != http.StatusSwitchingProtocols {
		w.ResponseWriter.WriteHeader(code)
		return
	}
	if w.wroteHeader {
		return
	}
	w.wroteHeader = true

	if w.shouldCompress(code) {
		h := w.Header()
		h.Set("Content-Encoding", "gzip")
		h.Del("Content-Length")
		h.Del("Accept-Ranges")
		gw := gzipWriterPool.Get().(*gzip.Writer)
		gw.Reset(w.ResponseWriter)
		w.gw = gw
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *gzipResponseWriter) shouldCompress(code int) bool {
	if code == http.StatusNoContent ||
		code == http.StatusNotModified ||
		code == http.StatusPartialContent ||
		code == http.StatusSwitchingProtocols {
		return false
	}
	h := w.Header()
	if h.Get("Content-Encoding") != "" || h.Get("Content-Range") != "" {
		return false
	}
	if isAttachmentDisposition(h.Get("Content-Disposition")) {
		return false
	}
	if !isCompressibleContentType(h.Get("Content-Type")) {
		return false
	}
	addVaryToken(h, "Accept-Encoding")
	return w.clientAcceptsGzip
}

func (w *gzipResponseWriter) Write(p []byte) (int, error) {
	if !w.wroteHeader {
		if w.Header().Get("Content-Type") == "" && len(p) > 0 {
			w.Header().Set("Content-Type", http.DetectContentType(p))
		}
		w.WriteHeader(http.StatusOK)
	}
	if w.gw != nil {
		return w.gw.Write(p)
	}
	return w.ResponseWriter.Write(p)
}

func (w *gzipResponseWriter) Flush() {
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}
	if w.gw != nil {
		_ = w.gw.Flush()
	}
	_ = http.NewResponseController(w.ResponseWriter).Flush()
}

func (w *gzipResponseWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func (w *gzipResponseWriter) finish() {
	if w.gw == nil {
		return
	}
	_ = w.gw.Close()
	w.gw.Reset(io.Discard)
	gzipWriterPool.Put(w.gw)
	w.gw = nil
}
