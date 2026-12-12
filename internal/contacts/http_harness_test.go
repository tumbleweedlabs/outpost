package contacts_test

import (
	"bytes"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const (
	addressBooksPath   = "/api/v1/address-books"
	contactsPath       = "/api/v1/contacts"
	contactGroupsPath  = "/api/v1/contact-groups"
	contactSearchPath  = "/api/v1/contacts/search"
	contactMergeSuffix = "/contacts/merge"
	driveUploadPath    = "/api/v1/drive/items/upload"
	sharesAPIPath      = "/api/v1/shares"
	unifiedSearchPath  = "/api/v1/search"
	notesBasePath      = "/api/v1/notes"
	appPasswordPath    = "/api/v1/me/app-passwords"
	calendarEventsPath = "/api/v1/calendar/events"
	testPassword       = apiclient.DefaultPassword

	// contactsWaitLimit bounds waits for background Contacts work such as import
	// jobs and SSE connection registration. Each wait returns as soon as its
	// state appears; the limit only stops a hung test under heavy load.
	contactsWaitLimit = time.Minute
)

const gardenEvent = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:fixture@example.test\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20270314\r\nSUMMARY:Garden day\r\nX-CUSTOM;X-PARAM=\"a:b\":folded\r\n content\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:Reminder\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

type contactsFixture = apiclient.WorkspaceFixture

func newContactsFixture(t testing.TB, opts ...testutil.Option) contactsFixture {
	t.Helper()
	return apiclient.NewWorkspaceFixture(t, opts...)
}

func newSingleUserContactsFixture(t testing.TB, opts ...testutil.Option) contactsFixture {
	t.Helper()
	return apiclient.NewSingleUserFixture(t, opts...)
}

func eventuallyContacts(t testing.TB, desc string, check func() bool) {
	t.Helper()
	apiclient.Eventually(t, contactsWaitLimit, desc, check)
}

type addressBookFixture struct {
	ID, Slug string
}

func createAddressBookFor(t *testing.T, f contactsFixture, cookie *http.Cookie, name string) addressBookFixture {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath, map[string]string{"name": name}, cookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	return apiclient.Decode[addressBookFixture](t, body)
}

func uploadDriveFile(t *testing.T, f contactsFixture, name string) drive.UploadResult {
	t.Helper()
	endpoint := driveUploadPath + "?" + (url.Values{"name": {name}, "parent_id": {""}, "collision": {""}}).Encode()
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, endpoint,
		apiclient.RawBody{ContentType: "application/octet-stream", Bytes: nil},
		f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	result := apiclient.Decode[drive.UploadResult](t, raw)
	if result.ID == "" || result.ETag == "" || result.ETag != res.Header.Get("ETag") || result.Kind != "file" || result.SizeBytes != 0 {
		t.Fatalf("invalid upload result: %+v, header ETag %q", result, res.Header.Get("ETag"))
	}
	return result
}

func createShareLinkForTest(t *testing.T, f contactsFixture, itemID, label string) shares.ShareLink {
	t.Helper()
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, sharesAPIPath, map[string]any{
		"item_id": itemID,
		"label":   label,
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	return apiclient.Decode[shares.ShareLink](t, raw)
}

func extractShareToken(t *testing.T, shareURL string) string {
	t.Helper()
	u, err := url.Parse(shareURL)
	if err != nil {
		t.Fatalf("parse share url %q: %v", shareURL, err)
	}
	token, ok := strings.CutPrefix(u.Path, "/s/")
	if !ok || token == "" || strings.Contains(token, "/") {
		t.Fatalf("unexpected share URL path %q", u.Path)
	}
	return token
}

type unifiedSearchResponse struct {
	Drive    []drive.SearchHit     `json:"drive"`
	Notes    []drive.NoteSearchHit `json:"notes"`
	Contacts []contactSearchHit    `json:"contacts"`
}

func searchWorkspace(t *testing.T, f contactsFixture, cookie *http.Cookie, headers map[string]string, query url.Values) unifiedSearchResponse {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, unifiedSearchPath+"?"+query.Encode(), nil, cookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("search cache policy = %q", got)
	}
	return apiclient.Decode[unifiedSearchResponse](t, body)
}

func createNoteHTTP(t *testing.T, f contactsFixture, payload map[string]any) drive.NoteDocument {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath, payload, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	doc := apiclient.Decode[drive.NoteDocument](t, body)
	if doc.ID == "" || doc.ETag == "" || resp.Header.Get("ETag") != doc.ETag {
		t.Fatalf("invalid created note response: %+v, ETag header=%q", doc, resp.Header.Get("ETag"))
	}
	return doc
}

func getNoteHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, id string) drive.NoteDocument {
	t.Helper()
	var resp *http.Response
	var body []byte
	eventuallyContacts(t, "Drive finished indexing", func() bool {
		resp, body = apiclient.DoJSON(t, ti, http.MethodGet, notesBasePath+"/"+id, nil, cookie, nil)
		return resp.StatusCode != http.StatusServiceUnavailable || !bytes.Contains(body, []byte(`"code":"drive_indexing"`))
	})
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	doc := apiclient.Decode[drive.NoteDocument](t, body)
	if doc.ETag == "" || resp.Header.Get("ETag") != doc.ETag {
		t.Fatalf("missing or mismatched ETag on getNote: %+v, header=%q", doc, resp.Header.Get("ETag"))
	}
	return doc
}

func createAppPasswordHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, label string) auth.CreatedAppPassword {
	t.Helper()
	resp, body := apiclient.DoJSON(t, ti, http.MethodPost, appPasswordPath,
		map[string]string{"label": label}, cookie, apiclient.SameOriginHeaders(ti))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	result := apiclient.Decode[auth.CreatedAppPassword](t, body)
	if result.ID == "" || result.Password == "" {
		t.Fatal("creation did not issue a test App Password")
	}
	return result
}

// seedLegacyCalendarEvent seeds the historical Calendar schema while testing
// migrated records through HTTP.
func seedLegacyCalendarEvent(t *testing.T, ti *testutil.TestInstance, workspaceID, raw string) (string, string) {
	t.Helper()
	const calendarID = "cal_00000000-0000-7000-8000-000000000001"
	const eventID = "evt_00000000-0000-7000-8000-000000000001"
	_, err := ti.DB.Writer().ExecContext(t.Context(),
		"INSERT INTO calendars (id, workspace_id, slug, name) VALUES (?, ?, 'personal', 'Personal')", calendarID, workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = ti.DB.Writer().ExecContext(t.Context(), `INSERT INTO calendar_events
		(id, workspace_id, calendar_id, uid, ical, summary, starts_at, unresolved_start_zone, editable_start, recurring)
		VALUES (?, ?, ?, 'fixture@example.test', ?, 'Garden day', '2027-03-14', '', 0, 0)`, eventID, workspaceID, calendarID, raw)
	if err != nil {
		t.Fatal(err)
	}
	return calendarID, eventID
}
