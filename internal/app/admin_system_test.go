package app_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/system"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

const (
	adminEventsPath         = "/api/v1/admin/events"
	adminSystemLogsPath     = "/api/v1/admin/system/logs"
	adminSystemOverviewPath = "/api/v1/admin/system/overview"
)

func init() {
	// Deliberate backstop alongside the hand-written OpenAPI path so raw chi
	// Admin streaming coverage survives even if OpenAPI documentation changes.
	registerAdminAccessRoutes(adminAccessRoute{
		method: http.MethodGet,
		path:   adminEventsPath,
	})
	registerAdminContentCheck("admin_system_overview", func(t *testing.T, f adminContentFixture) []byte {
		body := f.getAdmin(t, adminSystemOverviewPath)
		parsed := decodeIsolation[system.Overview](t, body)
		if len(parsed.MediaTools) != 3 {
			t.Fatalf("expected 3 media tools in overview, got %+v", parsed.MediaTools)
		}
		if len(parsed.StorageBackends) == 0 {
			t.Fatalf("expected at least 1 Storage Backend in overview, got %s", body)
		}
		var sawAliceBytes bool
		for _, row := range parsed.UserStorage {
			if row.UserID == f.alice.ID {
				if row.TotalBytes == 0 || row.OtherBytes == 0 {
					t.Fatalf("expected Alice's planted file in custom folder to be counted under OtherBytes, got %+v", row)
				}
				sawAliceBytes = true
			}
		}
		if !sawAliceBytes {
			t.Fatalf("expected Alice (%s) in user_storage: %s", f.alice.ID, body)
		}
		return body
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

func TestAdminSystemOverviewHealthStorageToolsAndUsers(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)

	// 1. Signed-out and non-Admin callers are rejected.
	for _, tc := range []struct {
		name       string
		cookie     *http.Cookie
		wantStatus int
		wantCode   string
	}{
		{"unauth", nil, http.StatusUnauthorized, "unauthenticated"},
		{"non-admin", f.bobCookie, http.StatusForbidden, "admin_required"},
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, adminSystemOverviewPath, nil, tc.cookie, nil)
		assertAccountStatus(t, resp, body, tc.wantStatus, tc.wantCode)
	}

	// 2. Seed files across categories (Files, Photos, Notes, custom folder, Trash)
	// for Alice and ensure private names never leak into the overview response.
	filesFolder := driveCreateFolder(t, f, "", "Files", nil)
	photosFolder := driveCreateFolder(t, f, "", "Photos", nil)
	customFolder := driveCreateFolder(t, f, "", "PrivateClientVault", nil)

	filesPayload := bytes.Repeat([]byte("a"), 1200)
	photosPayload := bytes.Repeat([]byte("b"), 2400)
	customPayload := bytes.Repeat([]byte("c"), 800)
	trashPayload := bytes.Repeat([]byte("d"), 600)
	noteBody := "# Private Note Heading\nBody text for note sizing."

	successfulUpload(t, f, filesFolder.ID, "secret-contract.pdf", filesPayload, nil)
	successfulUpload(t, f, photosFolder.ID, "private-scan.png", photosPayload, nil)
	successfulUpload(t, f, customFolder.ID, "confidential-ledger.csv", customPayload, nil)
	trashed := successfulUpload(t, f, filesFolder.ID, "discarded-draft.txt", trashPayload, nil)
	trashResp, trashBody := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/trash", map[string]any{
		"item_ids": []string{trashed.ID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, trashResp, trashBody, http.StatusNoContent, "")

	noteResp, noteRespBody := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/notes", map[string]any{
		"name":    "SecretDiaryTitle.md",
		"content": noteBody,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, noteResp, noteRespBody, http.StatusCreated, "")

	// 3. Configure deterministic media tools (two found, one missing) and advance uptime.
	f.ti.Instance.System().SetGOOS("linux")
	f.ti.Instance.System().SetLookPath(func(name string) (string, error) {
		switch name {
		case "prlimit", "ffmpeg", "ffprobe", "vips", "vipsheader":
			return "/usr/bin/" + name, nil
		default:
			return "", errors.New("not found")
		}
	})
	f.ti.Clock.Advance(2*time.Hour + 15*time.Minute + 7*time.Second)

	// 4. Write a file in the backups folder and verify backups_bytes reflects it.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, adminSystemOverviewPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("overview Cache-Control = %q, want no-store", cc)
	}
	baseOverview := decodeIsolation[system.Overview](t, body)

	backupFile := filepath.Join(f.ti.DataDir, "backups", "manual", "snapshot.tar.gz")
	if err := os.MkdirAll(filepath.Dir(backupFile), 0o750); err != nil {
		t.Fatalf("mkdir backups/manual: %v", err)
	}
	const extraBackupBytes = 4096
	if err := os.WriteFile(backupFile, make([]byte, extraBackupBytes), 0o600); err != nil {
		t.Fatalf("write backup file: %v", err)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminSystemOverviewPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	overview := decodeIsolation[system.Overview](t, body)

	if overview.Status != "healthy" || !overview.DatabaseOK {
		t.Fatalf("health = %q / db_ok=%v, want healthy / true", overview.Status, overview.DatabaseOK)
	}
	if overview.Version != version.ServerVersion {
		t.Fatalf("version = %q, want %q", overview.Version, version.ServerVersion)
	}
	wantUptime := int64((2*time.Hour + 15*time.Minute + 7*time.Second) / time.Second)
	if overview.UptimeSeconds != wantUptime {
		t.Fatalf("uptime_seconds = %d, want %d", overview.UptimeSeconds, wantUptime)
	}
	if overview.Goroutines <= 0 || overview.HeapAllocBytes <= 0 {
		t.Fatalf("expected positive goroutines and heap, got %d / %d", overview.Goroutines, overview.HeapAllocBytes)
	}
	if overview.DatabaseBytes <= 0 {
		t.Fatalf("database_bytes = %d, want > 0", overview.DatabaseBytes)
	}
	if overview.BackupsBytes != baseOverview.BackupsBytes+extraBackupBytes {
		t.Fatalf("backups_bytes = %d, want %d", overview.BackupsBytes, baseOverview.BackupsBytes+extraBackupBytes)
	}
	if !overview.LocalStorage.Available || overview.LocalStorage.FreeBytes <= 0 || overview.LocalStorage.TotalBytes < overview.LocalStorage.FreeBytes {
		t.Fatalf("unexpected local_storage = %+v", overview.LocalStorage)
	}

	// Verify media tools report found vs missing accurately.
	toolByName := make(map[string]system.MediaToolStatus, len(overview.MediaTools))
	for _, tool := range overview.MediaTools {
		toolByName[tool.Name] = tool
	}
	if !toolByName["ffmpeg"].Found || !toolByName["ffmpeg"].Active {
		t.Fatalf("ffmpeg = %+v, want found+active", toolByName["ffmpeg"])
	}
	if !toolByName["libvips"].Found || !toolByName["libvips"].Active {
		t.Fatalf("libvips = %+v, want found+active", toolByName["libvips"])
	}
	if toolByName["poppler"].Found || toolByName["poppler"].Active {
		t.Fatalf("poppler = %+v, want missing", toolByName["poppler"])
	}

	// Verify default local Storage Backend is reachable and writable.
	if len(overview.StorageBackends) != 1 {
		t.Fatalf("storage_backends = %+v, want 1 default backend", overview.StorageBackends)
	}
	def := overview.StorageBackends[0]
	if def.ID != "default" || def.Kind != "local" || !def.Reachable || !def.Writable {
		t.Fatalf("default backend = %+v, want reachable writable local default", def)
	}

	// Verify per-User category totals and ordering (heaviest User first), with zero private names leaked.
	if len(overview.UserStorage) < 3 {
		t.Fatalf("expected at least 3 users in user_storage, got %+v", overview.UserStorage)
	}
	if overview.UserStorage[0].UserID != f.alice.ID {
		t.Fatalf("expected Alice first by total_bytes, got %+v", overview.UserStorage)
	}
	aliceRow := overview.UserStorage[0]
	if aliceRow.FilesBytes != int64(len(filesPayload)) {
		t.Fatalf("alice files_bytes = %d, want %d", aliceRow.FilesBytes, len(filesPayload))
	}
	if aliceRow.PhotosBytes != int64(len(photosPayload)) {
		t.Fatalf("alice photos_bytes = %d, want %d", aliceRow.PhotosBytes, len(photosPayload))
	}
	if aliceRow.OtherBytes != int64(len(customPayload)) {
		t.Fatalf("alice other_bytes = %d, want %d", aliceRow.OtherBytes, len(customPayload))
	}
	if aliceRow.TrashBytes != int64(len(trashPayload)) {
		t.Fatalf("alice trash_bytes = %d, want %d", aliceRow.TrashBytes, len(trashPayload))
	}
	if aliceRow.NotesBytes <= 0 {
		t.Fatalf("alice notes_bytes = %d, want > 0", aliceRow.NotesBytes)
	}
	wantTotal := aliceRow.FilesBytes + aliceRow.PhotosBytes + aliceRow.MusicBytes + aliceRow.VideosBytes + aliceRow.NotesBytes + aliceRow.OtherBytes + aliceRow.TrashBytes
	if aliceRow.TotalBytes != wantTotal {
		t.Fatalf("alice total_bytes = %d, want sum %d", aliceRow.TotalBytes, wantTotal)
	}

	raw := string(body)
	for _, secret := range []string{
		"PrivateClientVault",
		"secret-contract.pdf",
		"private-scan.png",
		"confidential-ledger.csv",
		"discarded-draft.txt",
		"SecretDiaryTitle",
	} {
		if strings.Contains(raw, secret) {
			t.Fatalf("overview leaked private Workspace string %q: %s", secret, raw)
		}
	}

	// 5. Missing backups folder reports backups_bytes == 0.
	if err := os.RemoveAll(filepath.Join(f.ti.DataDir, "backups")); err != nil {
		t.Fatalf("remove backups dir: %v", err)
	}
	// Also exercise injected statfs failure without breaking the endpoint.
	f.ti.Instance.System().SetStatFS(func(string) (int64, int64, error) {
		return 0, 0, errors.New("statfs unavailable")
	})

	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminSystemOverviewPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterMissing := decodeIsolation[system.Overview](t, body)
	if afterMissing.BackupsBytes != 0 {
		t.Fatalf("missing backups folder reported %d, want 0", afterMissing.BackupsBytes)
	}
	if afterMissing.LocalStorage.Available || afterMissing.LocalStorage.FreeBytes != 0 {
		t.Fatalf("expected unavailable local_storage after statfs error, got %+v", afterMissing.LocalStorage)
	}
}

func TestAdminSystemOverviewUnreachableBackends(t *testing.T) {
	t.Parallel()

	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, "overview-bucket")
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)

	// Attach a local override for Alice and an S3 override for Bob.
	aliceLocalDir := t.TempDir()
	putResp, putBody := doJSONReq(t, f.ti, http.MethodPut, adminUserPath+"/"+f.alice.ID+"/storage", map[string]any{
		"backend":    "local",
		"local_root": aliceLocalDir,
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, putResp, putBody, http.StatusOK, "")

	attachWorkspaceS3(t, f.ti, f.adminCookie, f.bob.ID, s3, "overview-bucket", "bob-data")

	// All three backends (default local, Alice local override, Bob S3 override) are reachable.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, adminSystemOverviewPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), s3TestAccessKey) || strings.Contains(string(body), s3TestSecretKey) {
		t.Fatalf("overview leaked S3 credentials: %s", body)
	}
	healthy := decodeIsolation[system.Overview](t, body)
	if healthy.Status != "healthy" {
		t.Fatalf("status = %q, want healthy (%+v)", healthy.Status, healthy.StorageBackends)
	}
	if len(healthy.StorageBackends) != 3 {
		t.Fatalf("expected 3 backends, got %+v", healthy.StorageBackends)
	}
	for _, b := range healthy.StorageBackends {
		if !b.Reachable {
			t.Fatalf("expected backend %s reachable, got %+v", b.ID, b)
		}
	}

	// Remove Alice's local directory and fail Bob's S3 bucket with 403.
	if err := os.RemoveAll(aliceLocalDir); err != nil {
		t.Fatalf("remove alice local dir: %v", err)
	}
	s3.SetListFail(http.StatusForbidden)

	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminSystemOverviewPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), s3TestAccessKey) || strings.Contains(string(body), s3TestSecretKey) {
		t.Fatalf("degraded overview leaked S3 credentials: %s", body)
	}
	degraded := decodeIsolation[system.Overview](t, body)
	if degraded.Status != "degraded" || !degraded.DatabaseOK {
		t.Fatalf("status = %q / db_ok=%v, want degraded / true", degraded.Status, degraded.DatabaseOK)
	}

	byID := make(map[string]system.StorageBackendStatus, len(degraded.StorageBackends))
	for _, b := range degraded.StorageBackends {
		byID[b.ID] = b
	}
	if !byID["default"].Reachable {
		t.Fatalf("expected default backend still reachable, got %+v", byID["default"])
	}
	localOverride := byID["local:alice"]
	if localOverride.Reachable || localOverride.Detail == "" {
		t.Fatalf("expected local:alice unreachable with detail, got %+v", localOverride)
	}
	s3Override := byID["s3:bob"]
	if s3Override.Reachable || !strings.Contains(s3Override.Detail, "403") {
		t.Fatalf("expected s3:bob unreachable with 403 detail, got %+v", s3Override)
	}
}
