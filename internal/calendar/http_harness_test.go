package calendar_test

import (
	"bytes"
	"encoding/xml"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const (
	calendarsPath           = "/api/v1/calendars"
	calendarEventsPath      = "/api/v1/calendar/events"
	calendarOccurrencesPath = "/api/v1/calendar/occurrences"
	remindersPath           = "/api/v1/calendar/reminders"
	calendarSearchPath      = "/api/v1/calendar/search"
	calendarImportsPath     = "/api/v1/calendar/imports"
	connectionsPath         = "/api/v1/sync/connections"
	appPasswordPath         = "/api/v1/me/app-passwords"
	davSetupPath            = "/api/v1/me/dav"
	unifiedSearchPath       = "/api/v1/search"
	notesBasePath           = "/api/v1/notes"
	driveUploadPath         = "/api/v1/drive/items/upload"
	sharesAPIPath           = "/api/v1/shares"
	testPassword            = apiclient.DefaultPassword

	// calendarWaitLimit bounds waits for background Calendar work such as
	// subscription syncs and imports. Each wait returns as soon as its state
	// appears; the limit only stops a hung test, so it leaves room for a
	// heavily loaded race-enabled runner.
	calendarWaitLimit = time.Minute

	gardenEvent = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:fixture@example.test\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20270314\r\nSUMMARY:Garden day\r\nX-CUSTOM;X-PARAM=\"a:b\":folded\r\n content\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:Reminder\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

	davSyncProps = `<D:prop><D:getcontenttype/><D:getetag/></D:prop>`
	davFixtureNS = ` xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"`
)

type calendarFixture = apiclient.WorkspaceFixture

func newCalendarFixture(t testing.TB, opts ...testutil.Option) calendarFixture {
	t.Helper()
	return apiclient.NewWorkspaceFixture(t, opts...)
}

func newSingleUserCalendarFixture(t testing.TB, opts ...testutil.Option) calendarFixture {
	t.Helper()
	return apiclient.NewSingleUserFixture(t, opts...)
}

func eventuallyCalendar(t testing.TB, desc string, check func() bool) {
	t.Helper()
	apiclient.Eventually(t, calendarWaitLimit, desc, check)
}

func createCalendarHTTP(t testing.TB, f calendarFixture) httpapi.CalendarResource {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarsPath, map[string]any{"name": "Personal"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	return apiclient.Decode[httpapi.CalendarResource](t, body)
}

func createCalendarEventHTTP(t testing.TB, f calendarFixture, payload any, key string) httpapi.CalendarEventDocument {
	t.Helper()
	headers := apiclient.SameOriginHeaders(f.TI)
	if key != "" {
		headers["Idempotency-Key"] = key
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarEventsPath, payload, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	event := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	if resp.Header.Get("ETag") != event.ETag || event.ETag == "" {
		t.Fatalf("missing or mismatched ETag: %s", body)
	}
	return event
}

func createAppPassword(t testing.TB, f calendarFixture, cookie *http.Cookie, label, key string) (auth.CreatedAppPassword, []byte) {
	t.Helper()
	headers := apiclient.SameOriginHeaders(f.TI)
	if key != "" {
		headers["Idempotency-Key"] = key
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, appPasswordPath,
		map[string]string{"label": label}, cookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	result := apiclient.Decode[auth.CreatedAppPassword](t, body)
	if result.ID == "" || result.Password == "" {
		t.Fatal("creation did not issue a test App Password")
	}
	return result, body
}

type davSetup struct {
	ServerURL string `json:"server_url"`
	Username  string `json:"username"`
}

func readDAVSetup(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie) davSetup {
	t.Helper()
	resp, body := apiclient.DoJSON(t, ti, http.MethodGet, davSetupPath, nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if resp.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("setup cache policy = %q", resp.Header.Get("Cache-Control"))
	}
	return apiclient.Decode[davSetup](t, body)
}

func davRequest(t testing.TB, ti *testutil.TestInstance, method, path, body, username, password string, headers map[string]string) (*http.Response, string) {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), method, ti.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if username != "" {
		req.SetBasicAuth(username, password)
	}
	if body != "" {
		contentType := "application/xml"
		if method == http.MethodPut {
			contentType = "text/calendar; charset=utf-8"
		}
		req.Header.Set("Content-Type", contentType)
	}
	for name, value := range headers {
		if value == "" {
			req.Header.Del(name)
		} else {
			req.Header.Set(name, value)
		}
	}
	client := *ti.Client
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp, string(raw)
}

func assertDAVStatus(t testing.TB, resp *http.Response, body string, want int) {
	t.Helper()
	if resp.StatusCode != want {
		t.Fatalf("%s %s = %d, want %d: %s", resp.Request.Method, resp.Request.URL.Path, resp.StatusCode, want, body)
	}
}

type davFixtureProperties struct {
	ETag      string `xml:"DAV: getetag"`
	Content   string `xml:"DAV: getcontenttype"`
	Raw       string `xml:"urn:ietf:params:xml:ns:caldav calendar-data"`
	SyncToken string `xml:"DAV: sync-token"`
	CTag      string `xml:"http://calendarserver.org/ns/ getctag"`
	Color     string `xml:"http://apple.com/ns/ical/ calendar-color"`
	Order     string `xml:"http://apple.com/ns/ical/ calendar-order"`
	Name      string `xml:"DAV: displayname"`
}

type davFixtureResponse struct {
	Href      string `xml:"DAV: href"`
	Status    string `xml:"DAV: status"`
	PropStats []struct {
		Status string               `xml:"DAV: status"`
		Prop   davFixtureProperties `xml:"DAV: prop"`
	} `xml:"DAV: propstat"`
}

type davFixtureMultistatus struct {
	XMLName   xml.Name             `xml:"DAV: multistatus"`
	Responses []davFixtureResponse `xml:"DAV: response"`
	Token     string               `xml:"DAV: sync-token"`
}

func readDAVMultistatus(t testing.TB, body string) davFixtureMultistatus {
	t.Helper()
	var result davFixtureMultistatus
	if err := xml.Unmarshal([]byte(body), &result); err != nil {
		t.Fatalf("invalid multistatus: %v\n%s", err, body)
	}
	return result
}

func syncDAVReport(token, more string) string {
	return `<D:sync-collection` + davFixtureNS + `><D:sync-token>` + token + `</D:sync-token><D:sync-level>1</D:sync-level>` + davSyncProps + more + `</D:sync-collection>`
}

func scopedCalendarFixture(eventLines ...string) string {
	lines := []string{"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "DTSTAMP:20260101T000000Z"}
	lines = append(lines, eventLines...)
	lines = append(lines, "END:VEVENT", "END:VCALENDAR", "")
	return strings.Join(lines, "\r\n")
}

func scopedEventPath(id, scope, recurrenceID string) string {
	query := url.Values{"scope": {scope}, "recurrence_id": {recurrenceID}}
	return calendarEventsPath + "/" + id + "?" + query.Encode()
}

func readScopedEvent(t testing.TB, f calendarFixture, id string) httpapi.CalendarEventDocument {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath+"/"+id, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[httpapi.CalendarEventDocument](t, body)
}

func assertScopedStarts(t testing.TB, f calendarFixture, want []string) {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarOccurrencesPath+"?start=2027-02-25&end=2027-03-20", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	page := apiclient.Decode[httpapi.CalendarOccurrencePage](t, body)
	var got []string
	for _, occurrence := range page.Items {
		got = append(got, occurrence.RecurrenceID+"/"+occurrence.Start+"/"+occurrence.Summary)
	}
	slices.Sort(got)
	slices.Sort(want)
	if page.Incomplete || !slices.Equal(got, want) {
		t.Fatalf("occurrences = %v, want %v (incomplete %t)", got, want, page.Incomplete)
	}
}

func driveGetAfterIndex(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie, endpoint string) (*http.Response, []byte) {
	t.Helper()
	var res *http.Response
	var raw []byte
	eventuallyCalendar(t, "Drive finished indexing", func() bool {
		res, raw = apiclient.DoJSON(t, ti, http.MethodGet, endpoint, nil, cookie, nil)
		return res.StatusCode != http.StatusServiceUnavailable || !bytes.Contains(raw, []byte(`"code":"drive_indexing"`))
	})
	return res, raw
}

func createNoteHTTP(t testing.TB, f calendarFixture, payload map[string]any, extraHeaders map[string]string) drive.NoteDocument {
	t.Helper()
	headers := apiclient.SameOriginHeaders(f.TI)
	for k, v := range extraHeaders {
		headers[k] = v
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath, payload, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	doc := apiclient.Decode[drive.NoteDocument](t, body)
	if doc.ID == "" || doc.ETag == "" || resp.Header.Get("ETag") != doc.ETag {
		t.Fatalf("invalid created note response: %+v, ETag header=%q", doc, resp.Header.Get("ETag"))
	}
	return doc
}

func getNoteHTTP(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie, id string) drive.NoteDocument {
	t.Helper()
	resp, body := driveGetAfterIndex(t, ti, cookie, notesBasePath+"/"+id)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	doc := apiclient.Decode[drive.NoteDocument](t, body)
	if doc.ETag == "" || resp.Header.Get("ETag") != doc.ETag {
		t.Fatalf("missing or mismatched ETag on getNote: %+v, header=%q", doc, resp.Header.Get("ETag"))
	}
	return doc
}

func successfulUpload(t testing.TB, f calendarFixture, parent, name string, content []byte, headers map[string]string) drive.UploadResult {
	t.Helper()
	if headers == nil {
		headers = apiclient.SameOriginHeaders(f.TI)
	}
	endpoint := driveUploadPath + "?" + (url.Values{"name": {name}, "parent_id": {parent}, "collision": {""}}).Encode()
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, endpoint, apiclient.RawBody{ContentType: "application/octet-stream", Bytes: content}, f.AliceCookie, headers)
	want := http.StatusCreated
	if headers["If-Match"] != "" {
		want = http.StatusOK
	}
	apiclient.AssertStatus(t, res, raw, want, "")
	result := apiclient.Decode[drive.UploadResult](t, raw)
	if result.ID == "" || result.ETag == "" || result.ETag != res.Header.Get("ETag") || result.Kind != "file" || result.SizeBytes != int64(len(content)) {
		t.Fatalf("invalid upload result: %+v, header ETag %q", result, res.Header.Get("ETag"))
	}
	return result
}

func createShareLinkForTest(t testing.TB, f calendarFixture, itemID, label string) shares.ShareLink {
	t.Helper()
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, sharesAPIPath, map[string]any{
		"item_id": itemID,
		"label":   label,
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	return apiclient.Decode[shares.ShareLink](t, raw)
}

func extractShareToken(t testing.TB, shareURL string) string {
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
	Calendar []calendarSearchHit `json:"calendar"`
}

func searchWorkspace(t testing.TB, f calendarFixture, cookie *http.Cookie, headers map[string]string, query url.Values) unifiedSearchResponse {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, unifiedSearchPath+"?"+query.Encode(), nil, cookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("search cache policy = %q", got)
	}
	return apiclient.Decode[unifiedSearchResponse](t, body)
}
