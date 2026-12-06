package app_test

import (
	"context"
	"fmt"
	"maps"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// adminContentMarkers holds private marker strings planted inside a non-Admin
// Workspace (alice) before running every registered Admin content check.
type adminContentMarkers struct {
	FolderName      string
	FileName        string
	MailAccountName string
	MailHost        string
	MailSubject     string
	Address         string
	AddressDomain   string
	SearchQuery     string
	CalendarName    string
	DAVHandle       string
	DAVResource     string
	TaskTitle       string
	TaskColumnName  string
}

func (m adminContentMarkers) all() []string {
	return []string{
		m.FolderName,
		m.FileName,
		m.MailAccountName,
		m.MailHost,
		m.MailSubject,
		m.Address,
		m.AddressDomain,
		m.SearchQuery,
		m.CalendarName,
		m.DAVHandle,
		m.DAVResource,
		m.TaskTitle,
		m.TaskColumnName,
	}
}

// adminContentFixture supplies a running TestInstance with private marker
// strings already planted in Alice's Workspace, plus authenticated Admin and
// non-Admin sessions.
type adminContentFixture struct {
	isolationFixture
	markers adminContentMarkers
}

// getAdmin performs an authenticated Admin GET request, asserts HTTP 200 OK,
// and returns the raw response body for marker scanning.
func (f adminContentFixture) getAdmin(t *testing.T, path string) []byte {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return body
}

// adminContentCheck reads one Admin surface (an HTTP response body, event
// stream output, or Prometheus metrics output) and returns the exposed bytes so
// TestAdminContentPrivacy can verify no planted Workspace marker leaked.
type adminContentCheck func(t *testing.T, f adminContentFixture) []byte

type adminContentRegistry map[string]adminContentCheck

var adminContentChecks = adminContentRegistry{}

// registerAdminContentCheck registers a privacy check run by
// TestAdminContentPrivacy. Each Admin feature calls this from init() in its own
// *_test.go file and returns the bytes its Admin surface exposes (HTTP response
// body, metrics output, or collected stream frames), for example:
//
//	func init() {
//		registerAdminContentCheck("audit_log", func(t *testing.T, f adminContentFixture) []byte {
//			return f.getAdmin(t, "/api/v1/admin/audit-log")
//		})
//	}
//
// For streaming surfaces such as the Admin event stream, subscribe, trigger an
// observable event, read until that event arrives, and return the collected
// frames; never wait on time.Sleep or a fixed wall-clock deadline.
// Duplicate, empty, or nil registrations panic.
func registerAdminContentCheck(name string, check adminContentCheck) {
	adminContentChecks.register(name, check)
}

func (r adminContentRegistry) register(name string, check adminContentCheck) {
	name = strings.TrimSpace(name)
	if name == "" {
		panic("admin content check name must not be empty")
	}
	if check == nil {
		panic(fmt.Sprintf("admin content check %q must not be nil", name))
	}
	if _, exists := r[name]; exists {
		panic(fmt.Sprintf("duplicate admin content check %q", name))
	}
	r[name] = check
}

// Prove the init() registration pattern against the existing Admin storage
// usage endpoints, which aggregate Alice's indexed Workspace storage without
// exposing any private file name, mail subject, address, or search query.
func init() {
	registerAdminContentCheck("admin_storage_usage", func(t *testing.T, f adminContentFixture) []byte {
		instanceBody := f.getAdmin(t, adminUsagePath)
		userBody := f.getAdmin(t, adminUserPath+"/"+f.alice.ID+"/storage/usage")
		if usage := decodeIsolation[usageResponse](t, userBody); usage.TotalBytes == 0 {
			t.Fatalf("expected Alice's planted file to be reflected in Admin storage usage: %s", userBody)
		}
		out := make([]byte, 0, len(instanceBody)+1+len(userBody))
		out = append(out, instanceBody...)
		out = append(out, '\n')
		out = append(out, userBody...)
		return out
	})
}

func findAdminContentLeaks(output []byte, markers []string) []string {
	lower := strings.ToLower(string(output))
	var leaked []string
	for _, marker := range markers {
		variants := []string{
			strings.ToLower(marker),
			strings.ToLower(url.QueryEscape(marker)),
			strings.ToLower(url.PathEscape(marker)),
		}
		for _, variant := range variants {
			if variant != "" && strings.Contains(lower, variant) {
				leaked = append(leaked, marker)
				break
			}
		}
	}
	return leaked
}

func seedAdminContentMarkers(t *testing.T, f adminContentFixture) {
	t.Helper()

	// 1. Plant a Drive folder name and file name marker in Alice's Workspace.
	folder := driveCreateFolder(t, f.isolationFixture, "", f.markers.FolderName, nil)
	successfulUpload(t, f.isolationFixture, folder.ID, f.markers.FileName, []byte("private workspace marker payload"), nil)

	// 2. Plant a Mail account, subject, host, and private address marker in Alice's Workspace.
	acct := createMailAccountHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"name":          f.markers.MailAccountName,
		"email":         f.markers.Address,
		"color":         "#3b82f6",
		"imap_host":     f.markers.MailHost,
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": f.markers.Address,
		"imap_password": "alice-content-marker-password",
	})
	wsID, _ := lookupWorkspaceForMailAccount(t, f.isolationFixture, acct.ID)
	raw := []byte(fmt.Sprintf(
		"From: Correspondent <%s>\r\nTo: alice@example.test\r\nSubject: %s\r\nDate: Mon, 30 Nov 2026 12:00:00 +0000\r\nMessage-ID: <privacy-marker@example.test>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nPrivate mail body.\r\n",
		f.markers.Address,
		f.markers.MailSubject,
	))
	bs, err := f.ti.Instance.Mail().BlobStore()
	if err != nil {
		t.Fatalf("BlobStore: %v", err)
	}
	blobMeta, err := bs.Put(wsID, raw)
	if err != nil {
		t.Fatalf("BlobStore.Put: %v", err)
	}
	folderID := id.MustNew(id.PrefixMailFolder)
	messageID := id.MustNew(id.PrefixMessage)
	nowStr := db.FormatTime(time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC))
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID:            folderID,
			WorkspaceID:   wsID,
			MailAccountID: acct.ID,
			ImapName:      "INBOX",
			DisplayName:   "Inbox",
			Delimiter:     "/",
			Role:          "inbox",
			Uidvalidity:   1,
			LastSyncedUid: 1,
			UnreadCount:   1,
			TotalCount:    1,
			LastSyncedAt:  nowStr,
			CreatedAt:     nowStr,
			UpdatedAt:     nowStr,
		}); err != nil {
			return err
		}
		if err := q.UpsertMailBlob(ctx, sqlcgen.UpsertMailBlobParams{
			WorkspaceID:     wsID,
			Sha256:          blobMeta.SHA256,
			RawBytes:        blobMeta.RawBytes,
			CompressedBytes: blobMeta.CompressedBytes,
			Pinned:          0,
			LastAccessedAt:  nowStr,
			CreatedAt:       nowStr,
		}); err != nil {
			return err
		}
		_, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
			ID:                messageID,
			WorkspaceID:       wsID,
			MailAccountID:     acct.ID,
			FolderID:          folderID,
			Uidvalidity:       1,
			Uid:               1,
			MessageIDHeader:   "privacy-marker@example.test",
			ReferencesJson:    "[]",
			Subject:           f.markers.MailSubject,
			FromName:          "Correspondent",
			FromAddress:       f.markers.Address,
			FromJson:          fmt.Sprintf(`[{"name":"Correspondent","address":%q}]`, f.markers.Address),
			ToJson:            `[{"address":"alice@example.test"}]`,
			CcJson:            "[]",
			BccJson:           "[]",
			ReplyToJson:       "[]",
			SentAt:            "2026-11-30T12:00:00Z",
			ReceivedAt:        nowStr,
			SizeBytes:         int64(len(raw)),
			FlagsJson:         "[]",
			IsRead:            0,
			BodyStructureJson: "{}",
			AttachmentsJson:   "[]",
			Snippet:           "Private mail body.",
			TextBody:          "Private mail body.",
			RawBlobSha256:     blobMeta.SHA256,
			BodyFetched:       1,
			CreatedAt:         nowStr,
			UpdatedAt:         nowStr,
		})
		return err
	}); err != nil {
		t.Fatalf("seed Alice mail markers: %v", err)
	}

	// 3. Also plant the address marker in Alice's Contacts.
	bookPath := groupBook(t, f.isolationFixture, "Private Contacts")
	resp, body := doJSONReq(t, f.ti, http.MethodPost, bookPath+"/contacts", map[string]any{
		"first_name": "Private",
		"last_name":  "Correspondent",
		"details":    []map[string]any{{"line": -1, "kind": "EMAIL", "label": "Work", "value": f.markers.Address}},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")

	// 4. Plant a Calendar whose name (and so its DAV slug) is a marker.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/calendars", map[string]any{"name": f.markers.CalendarName}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")

	// 5. Plant a Workspace search query marker through Alice's search API.
	searchWorkspace(t, f.isolationFixture, f.aliceCookie, nil, url.Values{"q": {f.markers.SearchQuery}})

	// 6. Plant a private Task title and a custom Column name in Alice's Workspace.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE task_columns SET name = ? WHERE workspace_id = ? AND role = '' AND name = 'To Do'`,
		f.markers.TaskColumnName, f.alice.WorkspaceID,
	); err != nil {
		t.Fatalf("seed Alice task column marker: %v", err)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/tasks", map[string]any{
		"title":       f.markers.TaskTitle,
		"description": "Private task body with " + f.markers.TaskTitle,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
}

func TestAdminContentPrivacy(t *testing.T) {
	t.Parallel()
	if len(adminContentChecks) == 0 {
		t.Fatal("expected at least one registered Admin content check")
	}
	base := newIsolationFixture(t, testutil.WithProviderNetwork(outbound.Network{
		LookupIP: func(context.Context, string, string) ([]netip.Addr, error) { return nil, nil },
	}))
	stepUpAccount(t, base.ti, base.adminCookie, isolationPassword)

	f := adminContentFixture{
		isolationFixture: base,
		markers: adminContentMarkers{
			FolderName:      "admin-privacy-folder-3a9c1e",
			FileName:        "admin-privacy-file-7c2f9e.txt",
			MailAccountName: "admin-privacy-mailbox-8d4e2f",
			MailHost:        "imap.private-mailbox-9f3a6c.invalid",
			MailSubject:     "admin-privacy-subject-4b8d1a",
			Address:         "admin-privacy-addr-9f3a6c@private-mailbox-9f3a6c.invalid",
			AddressDomain:   "private-mailbox-9f3a6c.invalid",
			SearchQuery:     "admin-privacy-query-5e1c8b",
			CalendarName:    "admin-privacy-calendar-6d2b7f",
			DAVHandle:       "admin-privacy-handle-1e5a9c",
			DAVResource:     "admin-privacy-event-2c7d4b.ics",
			TaskTitle:       "admin-privacy-task-8a3f5c",
			TaskColumnName:  "admin-privacy-column-4e9b2d",
		},
	}
	seedAdminContentMarkers(t, f)

	names := slices.Sorted(maps.Keys(adminContentChecks))
	t.Logf("admin content privacy suite: %d registered checks", len(names))
	for _, name := range names {
		check := adminContentChecks[name]
		t.Run(name, func(t *testing.T) {
			output := check(t, f)
			if len(output) == 0 {
				t.Fatalf("admin content check %q returned empty output", name)
			}
			if leaked := findAdminContentLeaks(output, f.markers.all()); len(leaked) != 0 {
				t.Fatalf("admin surface %q leaked private Workspace marker(s) %q", name, leaked)
			}
		})
	}
}

func TestAdminContentRegistryRejectsDuplicateAndInvalid(t *testing.T) {
	t.Parallel()
	reg := adminContentRegistry{}
	noop := func(*testing.T, adminContentFixture) []byte { return []byte("ok") }
	reg.register("sample", noop)

	assertPanics := func(name string, fn func()) {
		t.Helper()
		defer func() {
			if recover() == nil {
				t.Fatalf("%s: expected panic", name)
			}
		}()
		fn()
	}
	assertPanics("duplicate check", func() { reg.register("sample", noop) })
	assertPanics("empty name", func() { reg.register("   ", noop) })
	assertPanics("nil check", func() { reg.register("other", nil) })
}

func TestAdminContentMarkerDetection(t *testing.T) {
	t.Parallel()
	markers := []string{
		"admin-privacy-file-7c2f9e.txt",
		"admin-privacy-addr-9f3a6c@private-mailbox.invalid",
	}
	if leaked := findAdminContentLeaks([]byte(`{"total_bytes":42,"status":"ok"}`), markers); len(leaked) != 0 {
		t.Fatalf("clean output reported leaks: %q", leaked)
	}
	if leaked := findAdminContentLeaks([]byte(`{"err":"ADMIN-PRIVACY-FILE-7C2F9E.TXT"}`), markers); !slices.Equal(leaked, markers[:1]) {
		t.Fatalf("case-folded leak = %q, want %q", leaked, markers[:1])
	}
	if leaked := findAdminContentLeaks([]byte(`q=admin-privacy-addr-9f3a6c%40private-mailbox.invalid`), markers); !slices.Equal(leaked, markers[1:]) {
		t.Fatalf("url-escaped leak = %q, want %q", leaked, markers[1:])
	}
}
