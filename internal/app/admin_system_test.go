package app_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const (
	adminEventsPath     = "/api/v1/admin/events"
	adminSystemLogsPath = "/api/v1/admin/system/logs"
)

func init() {
	// Deliberate backstop alongside the hand-written OpenAPI path so raw chi
	// Admin streaming coverage survives even if OpenAPI documentation changes.
	registerAdminAccessRoutes(adminAccessRoute{
		method: http.MethodGet,
		path:   adminEventsPath,
	})
	registerAdminContentCheck("admin_log_tail", func(t *testing.T, f adminContentFixture) []byte {
		body := f.getAdmin(t, adminSystemLogsPath)
		parsed := decodeIsolation[httpapi.AdminSystemLogsResponseBody](t, body)
		if len(parsed.Entries) == 0 {
			t.Fatalf("expected non-empty log tail after seeding markers, got %s", body)
		}
		return body
	})
	registerAdminContentCheck("admin_event_stream", func(t *testing.T, f adminContentFixture) []byte {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()

		resp, reader := openSSEWithCookie(t, f.ti, ctx, adminEventsPath, f.adminCookie)
		defer resp.Body.Close()

		const probeMsg = "admin-content-stream-probe"
		f.ti.Instance.Logger().Info(probeMsg, "subsystem", "system")

		var collected bytes.Buffer
		for {
			ev, err := readAdminSSEEvent(reader)
			if err != nil {
				t.Fatalf("read admin event stream: %v", err)
			}
			collected.WriteString(ev.Raw)
			if ev.Event == adminstream.EventLogEntry && strings.Contains(ev.Data, probeMsg) {
				return collected.Bytes()
			}
		}
	})
}

type rawAdminSSEEvent struct {
	ID    string
	Event string
	Data  string
	Raw   string
}

func openSSEWithCookie(t *testing.T, ti *testutil.TestInstance, ctx context.Context, path string, cookie *http.Cookie) (*http.Response, *bufio.Reader) {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ti.URL+path, nil)
	if err != nil {
		t.Fatalf("new SSE request %s: %v", path, err)
	}
	req.Header.Set("Accept", "text/event-stream")
	if cookie != nil {
		req.AddCookie(cookie)
	}
	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatalf("open SSE %s: %v", path, err)
	}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		t.Fatalf("open SSE %s status = %d, want 200: %s", path, resp.StatusCode, body)
	}
	return resp, bufio.NewReader(resp.Body)
}

func readAdminSSEEvent(br *bufio.Reader) (rawAdminSSEEvent, error) {
	var ev rawAdminSSEEvent
	var raw strings.Builder
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			ev.Raw = raw.String()
			return ev, err
		}
		raw.WriteString(line)
		trimmed := strings.TrimRight(line, "\r\n")
		if trimmed == "" {
			if ev.Event != "" || ev.Data != "" || ev.ID != "" {
				ev.Raw = raw.String()
				return ev, nil
			}
			continue
		}
		switch {
		case strings.HasPrefix(trimmed, ":"):
			// keepalive comment; keep reading until an event arrives
		case strings.HasPrefix(trimmed, "id:"):
			ev.ID = strings.TrimSpace(strings.TrimPrefix(trimmed, "id:"))
		case strings.HasPrefix(trimmed, "event:"):
			ev.Event = strings.TrimSpace(strings.TrimPrefix(trimmed, "event:"))
		case strings.HasPrefix(trimmed, "data:"):
			if ev.Data != "" {
				ev.Data += "\n"
			}
			ev.Data += strings.TrimSpace(strings.TrimPrefix(trimmed, "data:"))
		}
	}
}

func waitForAdminLogEvent(t *testing.T, br *bufio.Reader, matchMsg string) logging.LogEntry {
	t.Helper()
	for {
		ev, err := readAdminSSEEvent(br)
		if err != nil {
			t.Fatalf("waiting for log.entry %q: %v", matchMsg, err)
		}
		if ev.Event != adminstream.EventLogEntry {
			continue
		}
		var entry logging.LogEntry
		if err := json.Unmarshal([]byte(ev.Data), &entry); err != nil {
			t.Fatalf("decode log.entry %q: %v", ev.Data, err)
		}
		if entry.Message == matchMsg {
			return entry
		}
	}
}

func TestAdminStreamAndLogTailLiveAndRedacted(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)

	// 1. Non-Admin and unauthenticated callers cannot open the Admin stream or read logs.
	for _, tc := range []struct {
		name       string
		path       string
		cookie     *http.Cookie
		wantStatus int
		wantCode   string
	}{
		{"unauth stream", adminEventsPath, nil, http.StatusUnauthorized, "unauthenticated"},
		{"bob stream", adminEventsPath, f.bobCookie, http.StatusForbidden, "admin_required"},
		{"unauth logs", adminSystemLogsPath, nil, http.StatusUnauthorized, "unauthenticated"},
		{"bob logs", adminSystemLogsPath, f.bobCookie, http.StatusForbidden, "admin_required"},
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, tc.path, nil, tc.cookie, nil)
		assertAccountStatus(t, resp, body, tc.wantStatus, tc.wantCode)
	}

	// 2. Open the Admin stream as Admin and the per-User stream as Bob.
	adminCtx, adminCancel := context.WithCancel(t.Context())
	defer adminCancel()
	adminResp, adminReader := openSSEWithCookie(t, f.ti, adminCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	if ct := adminResp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("Admin stream Content-Type = %q, want text/event-stream", ct)
	}
	if cc := adminResp.Header.Get("Cache-Control"); cc != "no-cache" {
		t.Fatalf("Admin stream Cache-Control = %q, want no-cache", cc)
	}
	if xab := adminResp.Header.Get("X-Accel-Buffering"); xab != "no" {
		t.Fatalf("Admin stream X-Accel-Buffering = %q, want no", xab)
	}

	bobCtx, bobCancel := context.WithCancel(t.Context())
	defer bobCancel()
	bobResp, bobReader := openSSEWithCookie(t, f.ti, bobCtx, "/api/v1/events", f.bobCookie)
	defer bobResp.Body.Close()

	// 3. Emit a log line carrying secrets and verify it reads back redacted on BOTH the Admin stream and REST.
	const secretMsg = "smtp credential test failure"
	const rawPassword = "super-secret-smtp-password-991"
	const rawToken = "tok_secret_value_882"
	const rawBearer = "Bearer secret-bearer-773"
	const rawDAV = "op_dav_secret_token_664"
	const rawNested = "nested-oidc-secret-555"

	logging.WithSubsystem(f.ti.Instance.Logger(), "mail").Warn(secretMsg,
		"password", rawPassword,
		"access_token", rawToken,
		"header_value", rawBearer,
		"dav_token", rawDAV,
		"account_id", "mac_visible",
		slog.Group("oidc", "client_secret", rawNested, "issuer", "https://idp.example.test"),
	)

	streamed := waitForAdminLogEvent(t, adminReader, secretMsg)
	if streamed.Level != "warn" || streamed.Subsystem != "mail" {
		t.Fatalf("streamed entry level/subsystem = %q/%q, want warn/mail", streamed.Level, streamed.Subsystem)
	}
	for _, key := range []string{"password", "access_token", "header_value", "dav_token", "oidc.client_secret"} {
		if got := streamed.Attrs[key]; got != logging.RedactedValue {
			t.Fatalf("streamed.Attrs[%q] = %q, want %q", key, got, logging.RedactedValue)
		}
	}
	if streamed.Attrs["account_id"] != "mac_visible" {
		t.Fatalf("streamed.Attrs[account_id] = %q, want mac_visible", streamed.Attrs["account_id"])
	}

	// Verify the per-User stream never receives Admin log.entry events:
	// create a Drive folder for Bob so an observable item.changed arrives on Bob's stream,
	// and assert no log.entry preceded it.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/folders", map[string]any{
		"name": "bob-stream-fence",
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")

	for {
		ev, err := readAdminSSEEvent(bobReader)
		if err != nil {
			t.Fatalf("read bob user stream: %v", err)
		}
		if ev.Event == adminstream.EventLogEntry {
			t.Fatalf("per-User stream leaked Admin log.entry event: %+v", ev)
		}
		if ev.Event == "item.changed" {
			break
		}
	}

	// 4. Verify REST returns the same redacted entry and never exposes raw secrets.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminSystemLogsPath+"?level=warn&subsystem=mail", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("logs Cache-Control = %q, want no-store", cc)
	}
	rawBody := string(body)
	for _, leaked := range []string{rawPassword, rawToken, "secret-bearer-773", rawDAV, rawNested} {
		if strings.Contains(rawBody, leaked) {
			t.Fatalf("REST log tail leaked secret %q: %s", leaked, rawBody)
		}
	}

	logsResp := decodeIsolation[httpapi.AdminSystemLogsResponseBody](t, body)
	if logsResp.Capacity != logging.DefaultTailCapacity {
		t.Fatalf("capacity = %d, want %d", logsResp.Capacity, logging.DefaultTailCapacity)
	}
	found := false
	for _, entry := range logsResp.Entries {
		if entry.Level != "warn" || entry.Subsystem != "mail" {
			t.Fatalf("filtered entry did not match warn/mail: %+v", entry)
		}
		if entry.Message == secretMsg {
			found = true
			if entry.Seq != streamed.Seq {
				t.Fatalf("REST seq %d != streamed seq %d", entry.Seq, streamed.Seq)
			}
			if entry.Attrs["password"] != logging.RedactedValue {
				t.Fatalf("REST entry password = %q, want %q", entry.Attrs["password"], logging.RedactedValue)
			}
		}
	}
	if !found {
		t.Fatalf("did not find %q in REST log tail response: %s", secretMsg, rawBody)
	}

	// 5. Verify since_seq and limit query filters.
	logging.WithSubsystem(f.ti.Instance.Logger(), "drive").Error("drive probe error", "code", "timeout")
	errEntry := waitForAdminLogEvent(t, adminReader, "drive probe error")

	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminSystemLogsPath+"?level=error&subsystem=drive&limit=1", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	limited := decodeIsolation[httpapi.AdminSystemLogsResponseBody](t, body)
	if len(limited.Entries) != 1 || limited.Entries[0].Seq != errEntry.Seq {
		t.Fatalf("level=error&subsystem=drive&limit=1 returned %+v, want seq %d", limited.Entries, errEntry.Seq)
	}
}

func TestAdminStreamDoesNotHangHarnessCleanup(t *testing.T) {
	t.Parallel()

	// Run a nested subtest whose TestInstance cleanup executes while an Admin
	// SSE connection is deliberately still open. Because the harness shuts down
	// AdminStream before httptest.Server.Close(), the subtest returns immediately.
	var openResp *http.Response
	t.Run("open stream during cleanup", func(t *testing.T) {
		f := newIsolationFixture(t)

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, f.ti.URL+adminEventsPath, nil)
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("Accept", "text/event-stream")
		req.AddCookie(f.adminCookie)

		resp, err := f.ti.Client.Do(req)
		if err != nil {
			t.Fatalf("open admin stream: %v", err)
		}
		if resp.StatusCode != http.StatusOK {
			resp.Body.Close()
			t.Fatalf("status = %d, want 200", resp.StatusCode)
		}
		openResp = resp
		// Deliberately leave openResp open until after subtest cleanup finishes.
	})
	if openResp != nil {
		// Stream must have been closed by harness cleanup before server shutdown.
		_, _ = io.Copy(io.Discard, openResp.Body)
		openResp.Body.Close()
	}
}

func TestAdminStreamDisconnectsOnLogout(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	resp, reader := openSSEWithCookie(t, f.ti, ctx, adminEventsPath, f.adminCookie)
	defer resp.Body.Close()

	// Logging out revokes the Admin session and must disconnect the Admin stream.
	logoutResp, logoutBody := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/logout", nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, logoutResp, logoutBody, http.StatusNoContent, "")

	for {
		_, err := readAdminSSEEvent(reader)
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("expected clean EOF after logout, got %v", err)
		}
	}
}

func TestAdminStreamDisconnectsOnAdminRoleRevocation(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)

	// Promote Alice to Admin so she can open the Admin stream, then revoke her Admin role.
	grantResp, grantBody := doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+f.alice.ID, map[string]any{
		"is_admin": true,
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, grantResp, grantBody, http.StatusOK, "")

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	resp, reader := openSSEWithCookie(t, f.ti, ctx, adminEventsPath, f.aliceCookie)
	defer resp.Body.Close()

	// Demote Alice while her Admin stream is open; her stream must close cleanly.
	revokeResp, revokeBody := doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+f.alice.ID, map[string]any{
		"is_admin": false,
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, revokeResp, revokeBody, http.StatusOK, "")

	for {
		_, err := readAdminSSEEvent(reader)
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("expected clean EOF after Admin role revocation, got %v", err)
		}
	}

	// Reopening the Admin stream with Alice's still-active User session must now fail with 403.
	reopenResp, reopenBody := doJSONReq(t, f.ti, http.MethodGet, adminEventsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, reopenResp, reopenBody, http.StatusForbidden, "admin_required")
}
