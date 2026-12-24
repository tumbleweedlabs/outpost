package app_test

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func newRawWireClient(t *testing.T, ti *testutil.TestInstance) *http.Client {
	t.Helper()
	tr := ti.Client.Transport.(*http.Transport).Clone()
	tr.DisableCompression = true
	t.Cleanup(tr.CloseIdleConnections)
	return &http.Client{Transport: tr}
}

func doRawWireRequest(t *testing.T, client *http.Client, method, fullURL string, cookie *http.Cookie, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), method, fullURL, nil)
	if err != nil {
		t.Fatalf("NewRequest(%s %s): %v", method, fullURL, err)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("Do(%s %s): %v", method, fullURL, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("ReadAll(%s %s): %v", method, fullURL, err)
	}
	return resp, body
}

func gunzipBody(t *testing.T, raw []byte) []byte {
	t.Helper()
	gr, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("gzip.NewReader: %v", err)
	}
	defer gr.Close()
	out, err := io.ReadAll(gr)
	if err != nil {
		t.Fatalf("gunzip read: %v", err)
	}
	return out
}

func TestHTTPGzipCompressionAndExclusionsEndToEnd(t *testing.T) {
	t.Parallel()

	jsBundle := strings.Repeat("export function mountApp(id) { return { id, ready: true }; }\n", 30)
	cssBundle := strings.Repeat(".outpost-card { border-radius: 12px; padding: 16px; }\n", 30)
	pngBytes := append([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}, bytes.Repeat([]byte{0x7f}, 256)...)
	spaFS := fstest.MapFS{
		"index.html":          {Data: []byte("<!doctype html><html><head></head><body><div id=\"root\"></div></body></html>")},
		"assets/main-abc.js":  {Data: []byte(jsBundle)},
		"assets/main-abc.css": {Data: []byte(cssBundle)},
		"assets/icon-abc.png": {Data: pngBytes},
	}

	f := newSingleUserFixture(t, testutil.WithStaticFS(spaFS))
	client := newRawWireClient(t, f.ti)

	// 1. Embedded SPA JS/CSS assets compress; static PNG does not.
	for _, tc := range []struct {
		path string
		want string
	}{
		{"/assets/main-abc.js", jsBundle},
		{"/assets/main-abc.css", cssBundle},
	} {
		resp, raw := doRawWireRequest(t, client, http.MethodGet, f.ti.URL+tc.path, nil, map[string]string{
			"Accept-Encoding": "gzip",
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status = %d, want 200", tc.path, resp.StatusCode)
		}
		if got := resp.Header.Get("Content-Encoding"); got != "gzip" {
			t.Fatalf("GET %s Content-Encoding = %q, want gzip", tc.path, got)
		}
		if len(raw) >= len(tc.want) {
			t.Fatalf("GET %s compressed size %d >= raw %d", tc.path, len(raw), len(tc.want))
		}
		if got := string(gunzipBody(t, raw)); got != tc.want {
			t.Fatalf("GET %s decompressed asset mismatch", tc.path)
		}
	}

	pngResp, pngRaw := doRawWireRequest(t, client, http.MethodGet, f.ti.URL+"/assets/icon-abc.png", nil, map[string]string{
		"Accept-Encoding": "gzip",
	})
	if pngResp.StatusCode != http.StatusOK || pngResp.Header.Get("Content-Encoding") != "" {
		t.Fatalf("PNG status=%d encoding=%q, want 200 uncompressed", pngResp.StatusCode, pngResp.Header.Get("Content-Encoding"))
	}
	if !bytes.Equal(pngRaw, pngBytes) {
		t.Fatal("PNG bytes altered")
	}

	// 2. Workspace JSON API responses compress and preserve Cache-Control: private, no-store.
	jsonEndpoints := []string{
		"/api/v1/me",
		"/api/v1/me/preferences",
		"/api/v1/drive/items",
		"/api/v1/notes",
		"/api/v1/calendars",
		"/api/v1/address-books",
		"/api/v1/contacts",
		"/api/v1/mail/views",
		"/api/v1/tasks/tags",
		"/api/v1/sync/changes",
	}
	for _, ep := range jsonEndpoints {
		resp, raw := doRawWireRequest(t, client, http.MethodGet, f.ti.URL+ep, f.aliceCookie, map[string]string{
			"Accept-Encoding": "gzip",
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status = %d, want 200", ep, resp.StatusCode)
		}
		if got := resp.Header.Get("Content-Encoding"); got != "gzip" {
			t.Fatalf("GET %s Content-Encoding = %q, want gzip", ep, got)
		}
		if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
			t.Fatalf("GET %s Cache-Control = %q, want private, no-store", ep, got)
		}
		decoded := gunzipBody(t, raw)
		if !json.Valid(decoded) {
			t.Fatalf("GET %s decompressed body is not valid JSON: %q", ep, string(decoded))
		}
	}

	// 3. DAV is excluded from gzip compression (tested with authenticated PROPFIND
	// returning an XML 207 Multi-Status body, not OPTIONS which is skipped by method).
	davSetupInfo := readDAVSetup(t, f.ti, f.aliceCookie)
	appPW, _ := f.createAppPassword(t, f.aliceCookie, "gzip-dav-test", "")
	davReq, err := http.NewRequestWithContext(t.Context(), "PROPFIND", f.ti.URL+"/dav/", strings.NewReader(`<D:propfind xmlns:D="DAV:"><D:prop><D:current-user-principal/></D:prop></D:propfind>`))
	if err != nil {
		t.Fatalf("NewRequest(PROPFIND /dav/): %v", err)
	}
	davReq.SetBasicAuth(davSetupInfo.Username, appPW.Password)
	davReq.Header.Set("Content-Type", "application/xml")
	davReq.Header.Set("Depth", "0")
	davReq.Header.Set("Accept-Encoding", "gzip")
	davResp, err := client.Do(davReq)
	if err != nil {
		t.Fatalf("Do(PROPFIND /dav/): %v", err)
	}
	davBody, _ := io.ReadAll(davResp.Body)
	_ = davResp.Body.Close()
	if davResp.StatusCode != http.StatusMultiStatus {
		t.Fatalf("PROPFIND /dav/ status = %d, want 207 (body=%q)", davResp.StatusCode, string(davBody))
	}
	if got := davResp.Header.Get("Content-Encoding"); got != "" {
		t.Fatalf("DAV PROPFIND Content-Encoding = %q, want empty", got)
	}
	if !strings.Contains(string(davBody), "multistatus") {
		t.Fatalf("DAV PROPFIND body = %q, want uncompressed multistatus XML", string(davBody))
	}

	// 4. User SSE (/api/v1/events) and Admin SSE (/api/v1/admin/events) are excluded
	// from gzip and stream uncompressed SSE frames immediately.
	for _, tc := range []struct {
		path        string
		advancePing bool
	}{
		{path: "/api/v1/events", advancePing: false},
		{path: "/api/v1/admin/events", advancePing: true},
	} {
		sseCtx, sseCancel := context.WithTimeout(t.Context(), 5*time.Second)
		req, err := http.NewRequestWithContext(sseCtx, http.MethodGet, f.ti.URL+tc.path, nil)
		if err != nil {
			sseCancel()
			t.Fatalf("NewRequest(%s): %v", tc.path, err)
		}
		req.AddCookie(f.aliceCookie)
		req.Header.Set("Accept-Encoding", "gzip")
		resp, err := client.Do(req)
		if err != nil {
			sseCancel()
			t.Fatalf("Do(%s): %v", tc.path, err)
		}
		if resp.StatusCode != http.StatusOK {
			_ = resp.Body.Close()
			sseCancel()
			t.Fatalf("GET %s status = %d, want 200", tc.path, resp.StatusCode)
		}
		if got := resp.Header.Get("Content-Encoding"); got != "" {
			_ = resp.Body.Close()
			sseCancel()
			t.Fatalf("GET %s Content-Encoding = %q, want empty", tc.path, got)
		}
		if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
			_ = resp.Body.Close()
			sseCancel()
			t.Fatalf("GET %s Content-Type = %q, want text/event-stream", tc.path, ct)
		}
		if tc.advancePing {
			f.ti.Clock.Advance(sse.DefaultPingInterval)
		}
		line, err := bufio.NewReader(resp.Body).ReadString('\n')
		sseCancel()
		_ = resp.Body.Close()
		if err != nil || (!strings.HasPrefix(line, ":") && !strings.HasPrefix(line, "event:")) {
			t.Fatalf("GET %s initial SSE line = %q (err=%v), want immediate uncompressed SSE frame", tc.path, line, err)
		}
	}

	// 5. Authenticated /mcp JSON-RPC initialize stream is excluded from gzip compression.
	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	mcpCeiling := settings.MCPPermissions{Notes: settings.MCPAppPermissions{Read: true}}
	resp, raw := doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"enabled": true,
		"ceiling": mcpCeiling,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{
		"enabled": true,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, userMCPPath+"/tokens", map[string]any{
		"label":       "gzip-mcp-test",
		"expiry":      "90d",
		"permissions": mcpCeiling,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	mcpTok := decodeIsolation[auth.CreatedMCPAccessToken](t, raw)

	mcpReqBody := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"gzip-test","version":"1.0"}}}`
	mcpReq, err := http.NewRequestWithContext(t.Context(), http.MethodPost, f.ti.URL+"/mcp", strings.NewReader(mcpReqBody))
	if err != nil {
		t.Fatalf("NewRequest(POST /mcp): %v", err)
	}
	mcpReq.Header.Set("Authorization", "Bearer "+mcpTok.Token)
	mcpReq.Header.Set("Content-Type", "application/json")
	mcpReq.Header.Set("Accept", "application/json, text/event-stream")
	mcpReq.Header.Set("Accept-Encoding", "gzip")
	mcpResp, err := client.Do(mcpReq)
	if err != nil {
		t.Fatalf("Do(POST /mcp): %v", err)
	}
	mcpRespBody, _ := io.ReadAll(mcpResp.Body)
	_ = mcpResp.Body.Close()
	if mcpResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /mcp status = %d, want 200 (body=%q)", mcpResp.StatusCode, string(mcpRespBody))
	}
	if got := mcpResp.Header.Get("Content-Encoding"); got != "" {
		t.Fatalf("/mcp Content-Encoding = %q, want empty", got)
	}
	if !strings.Contains(string(mcpRespBody), "protocolVersion") {
		t.Fatalf("/mcp body = %q, want uncompressed initialize response", string(mcpRespBody))
	}

	// 6. Drive binary downloads and HTTP Range requests are excluded from gzip.
	createOrdinaryDriveFolders(t, f)
	filesFolder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	fileBody := strings.Repeat("0123456789abcdef", 32)
	uploaded, err := f.ti.Instance.Drive().CreateFile(t.Context(), f.alice.WorkspaceID, filesFolder.ID, "sample.txt", strings.NewReader(fileBody))
	if err != nil {
		t.Fatalf("CreateFile: %v", err)
	}

	dlResp, dlRaw := doRawWireRequest(t, client, http.MethodGet, f.ti.URL+"/api/v1/drive/items/"+uploaded.ID+"/download", f.aliceCookie, map[string]string{
		"Accept-Encoding": "gzip",
	})
	if dlResp.StatusCode != http.StatusOK || dlResp.Header.Get("Content-Encoding") != "" {
		t.Fatalf("drive download status=%d encoding=%q, want 200 uncompressed", dlResp.StatusCode, dlResp.Header.Get("Content-Encoding"))
	}
	if string(dlRaw) != fileBody {
		t.Fatal("drive download body mismatch")
	}

	rangeResp, rangeRaw := doRawWireRequest(t, client, http.MethodGet, f.ti.URL+"/api/v1/drive/items/"+uploaded.ID+"/download", f.aliceCookie, map[string]string{
		"Accept-Encoding": "gzip",
		"Range":           "bytes=0-15",
	})
	if rangeResp.StatusCode != http.StatusPartialContent || rangeResp.Header.Get("Content-Encoding") != "" {
		t.Fatalf("drive Range status=%d encoding=%q, want 206 uncompressed", rangeResp.StatusCode, rangeResp.Header.Get("Content-Encoding"))
	}
	if string(rangeRaw) != "0123456789abcdef" {
		t.Fatalf("drive Range body = %q, want 0123456789abcdef", string(rangeRaw))
	}
}

func TestConditionalGETWeakETag304AndInvalidationEndToEnd(t *testing.T) {
	t.Parallel()

	f := newSingleUserFixture(t)
	client := newRawWireClient(t, f.ti)

	// 1. Allowlisted workspace_changes-pure endpoints emit weak ETag + private, no-store
	// and short-circuit with 304 Not Modified on matching If-None-Match.
	allowlisted := []string{
		"/api/v1/drive/items",
		"/api/v1/notes",
		"/api/v1/notes/folders",
		"/api/v1/calendars",
		"/api/v1/calendar/occurrences?start=2026-11-01&end=2026-12-01&timezone=UTC",
		"/api/v1/calendar/birthdays?from=2026-11-01&to=2026-12-01",
		"/api/v1/address-books",
		"/api/v1/contacts",
		"/api/v1/contacts/index",
		"/api/v1/mail/views",
		"/api/v1/mail/conversations",
		"/api/v1/tasks/tags",
		"/api/v1/tags",
	}
	etags := make(map[string]string, len(allowlisted))
	for _, ep := range allowlisted {
		resp, _ := doRawWireRequest(t, client, http.MethodGet, f.ti.URL+ep, f.aliceCookie, map[string]string{
			"Accept-Encoding": "gzip",
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status = %d, want 200", ep, resp.StatusCode)
		}
		if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
			t.Fatalf("GET %s Cache-Control = %q, want private, no-store", ep, got)
		}
		etag := resp.Header.Get("ETag")
		if !strings.HasPrefix(etag, `W/"`) || !strings.HasSuffix(etag, `"`) {
			t.Fatalf("GET %s ETag = %q, want weak ETag W/\"...\"", ep, etag)
		}
		etags[ep] = etag

		// Repeat with matching If-None-Match -> 304 Not Modified, empty body, private, no-store.
		r304, b304 := doRawWireRequest(t, client, http.MethodGet, f.ti.URL+ep, f.aliceCookie, map[string]string{
			"Accept-Encoding": "gzip",
			"If-None-Match":   etag,
		})
		if r304.StatusCode != http.StatusNotModified {
			t.Fatalf("conditional GET %s status = %d, want 304", ep, r304.StatusCode)
		}
		if len(b304) != 0 {
			t.Fatalf("conditional GET %s body len = %d, want 0", ep, len(b304))
		}
		if got := r304.Header.Get("Cache-Control"); got != "private, no-store" {
			t.Fatalf("conditional GET %s Cache-Control = %q, want private, no-store", ep, got)
		}
		if got := r304.Header.Get("ETag"); got != etag {
			t.Fatalf("conditional GET %s ETag = %q, want %q", ep, got, etag)
		}
	}

	// 2. Real Workspace mutation advances workspace_changes latest_seq and invalidates weak ETag.
	createNoteHTTP(t, f, map[string]any{
		"name":    "Conditional Cache Test.md",
		"content": "# Conditional Cache Test\n\nBody text.\n",
	}, nil)

	afterResp, afterRaw := doRawWireRequest(t, client, http.MethodGet, f.ti.URL+"/api/v1/notes", f.aliceCookie, map[string]string{
		"Accept-Encoding": "gzip",
		"If-None-Match":   etags["/api/v1/notes"],
	})
	if afterResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/notes after mutation status = %d, want 200", afterResp.StatusCode)
	}
	newETag := afterResp.Header.Get("ETag")
	if newETag == "" || newETag == etags["/api/v1/notes"] {
		t.Fatalf("GET /api/v1/notes after mutation ETag = %q, want new ETag != %q", newETag, etags["/api/v1/notes"])
	}
	if !strings.Contains(string(gunzipBody(t, afterRaw)), "Conditional Cache Test") {
		t.Fatal("GET /api/v1/notes after mutation missing newly created note")
	}

	// Re-checking with the fresh weak ETag returns 304 again.
	r304Again, _ := doRawWireRequest(t, client, http.MethodGet, f.ti.URL+"/api/v1/notes", f.aliceCookie, map[string]string{
		"If-None-Match": newETag,
	})
	if r304Again.StatusCode != http.StatusNotModified {
		t.Fatalf("GET /api/v1/notes with fresh ETag status = %d, want 304", r304Again.StatusCode)
	}

	// 3. Time-dependent and non-workspace_changes-pure endpoints must NOT emit a middleware weak ETag.
	excluded := []string{
		"/api/v1/calendar/reminders?from=2026-11-26T00:00:00Z&through=2026-11-26T01:00:00Z&timezone=UTC",
		"/api/v1/tasks/reminders?from=2026-11-26T00:00:00Z&through=2026-11-26T01:00:00Z&timezone=UTC",
		"/api/v1/tasks",
		"/api/v1/tasks/counts",
		"/api/v1/tasks/columns",
		"/api/v1/mail/follow-ups",
		"/api/v1/mail/folders",
	}
	for _, ep := range excluded {
		resp, _ := doRawWireRequest(t, client, http.MethodGet, f.ti.URL+ep, f.aliceCookie, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status = %d, want 200", ep, resp.StatusCode)
		}
		if got := resp.Header.Get("ETag"); got != "" {
			t.Fatalf("excluded GET %s ETag = %q, want empty", ep, got)
		}
		if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
			t.Fatalf("excluded GET %s Cache-Control = %q, want private, no-store", ep, got)
		}
	}

	// 4. Single-item strong ETag endpoints (e.g. /api/v1/me/preferences) keep strong ETag untouched.
	prefsResp, _ := doRawWireRequest(t, client, http.MethodGet, f.ti.URL+"/api/v1/me/preferences", f.aliceCookie, map[string]string{
		"Accept-Encoding": "gzip",
	})
	if prefsResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/me/preferences status = %d, want 200", prefsResp.StatusCode)
	}
	prefsETag := prefsResp.Header.Get("ETag")
	if prefsETag == "" || strings.HasPrefix(prefsETag, "W/") {
		t.Fatalf("GET /api/v1/me/preferences ETag = %q, want strong ETag", prefsETag)
	}
	if got := prefsResp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("GET /api/v1/me/preferences Cache-Control = %q, want private, no-store", got)
	}
}
