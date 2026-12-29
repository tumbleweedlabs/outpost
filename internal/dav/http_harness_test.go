package dav_test

import (
	"context"
	"database/sql"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const (
	davSetupPath        = "/api/v1/me/dav"
	appPasswordPath     = "/api/v1/me/app-passwords"
	calendarsPath       = "/api/v1/calendars"
	calendarEventsPath  = "/api/v1/calendar/events"
	addressBooksPath    = "/api/v1/address-books"
	contactsPath        = "/api/v1/contacts"
	contactGroupsPath   = "/api/v1/contact-groups"
	connectionsPath     = "/api/v1/sync/connections"
	syncCollectionsPath = "/api/v1/sync/collections"
	adminUserPath       = apiclient.AdminUserPath
	testPassword        = apiclient.DefaultPassword

	davProviderHost     = "published.example.test"
	davProviderPassword = "provider app password"
	fixturePublicIP     = "93.184.216.34"
	fixturePrivateIP    = "192.168.55.10"

	davWaitLimit = time.Minute

	davReportProps = `<D:prop><D:getetag/><D:getcontenttype/><C:calendar-data/></D:prop>`
	davSyncProps   = `<D:prop><D:getcontenttype/><D:getetag/></D:prop>`
	davFixtureNS   = ` xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"`

	cardFixtureNS = ` xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav" xmlns:CS="http://calendarserver.org/ns/"`
	cardSyncProps = `<D:prop><D:getetag/><D:getcontenttype/></D:prop>`
	cardDataProps = `<D:prop><D:getetag/><C:address-data/></D:prop>`

	gardenEvent = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:fixture@example.test\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20270314\r\nSUMMARY:Garden day\r\nX-CUSTOM;X-PARAM=\"a:b\":folded\r\n content\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:Reminder\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

	adaUID     = "6f1f4a32-0000-4000-8000-00000000000a"
	bobUID     = "6f1f4a32-0000-4000-8000-00000000000b"
	carolUID   = "6f1f4a32-0000-4000-8000-00000000000c"
	daveUID    = "6f1f4a32-0000-4000-8000-00000000000d"
	hikersUID  = "6f1f4a32-0000-4000-8000-0000000000bb"
	friendsUID = "6f1f4a32-0000-4000-8000-0000000000dd"
)

type davFixture = apiclient.WorkspaceFixture

func newDAVFixture(t testing.TB, opts ...testutil.Option) davFixture {
	t.Helper()
	return apiclient.NewWorkspaceFixture(t, opts...)
}

func newSingleUserDAVFixture(t testing.TB, opts ...testutil.Option) davFixture {
	t.Helper()
	return apiclient.NewSingleUserFixture(t, opts...)
}

func createAppPassword(t testing.TB, f davFixture, cookie *http.Cookie, label, key string) (auth.CreatedAppPassword, []byte) {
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

func readDAVSetup(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie) davSetup {
	t.Helper()
	resp, body := apiclient.DoJSON(t, ti, http.MethodGet, davSetupPath, nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if resp.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("setup cache policy = %q", resp.Header.Get("Cache-Control"))
	}
	return apiclient.Decode[davSetup](t, body)
}

func davRequest(t *testing.T, ti *testutil.TestInstance, method, path, body, username, password string, headers map[string]string) (*http.Response, string) {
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

func assertDAVStatus(t *testing.T, resp *http.Response, body string, want int) {
	t.Helper()
	if resp.StatusCode != want {
		t.Fatalf("%s %s = %d, want %d: %s", resp.Request.Method, resp.Request.URL.Path, resp.StatusCode, want, body)
	}
}

type davFixtureClient struct {
	ti                       *testutil.TestInstance
	username, password, home string
}

func newDAVFixtureClient(t *testing.T, f davFixture, access string) davFixtureClient {
	t.Helper()
	return newDAVFixtureClientFor(t, f, f.AliceCookie, access)
}

func newDAVFixtureClientFor(t *testing.T, f davFixture, cookie *http.Cookie, access string) davFixtureClient {
	t.Helper()
	setup := readDAVSetup(t, f.TI, cookie)
	principal, err := url.Parse(setup.ServerURL)
	if err != nil {
		t.Fatal(err)
	}
	fields := map[string]string{"label": "Fixture client"}
	if access != "" {
		fields["access"] = access
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, appPasswordPath, fields, cookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	credential := apiclient.Decode[auth.CreatedAppPassword](t, body)
	return davFixtureClient{f.TI, setup.Username, credential.Password, principal.Path + "calendars/"}
}

func (c davFixtureClient) call(t *testing.T, method, path, raw string, headers map[string]string, want int) (*http.Response, string) {
	t.Helper()
	resp, body := davRequest(t, c.ti, method, path, raw, c.username, c.password, headers)
	assertDAVStatus(t, resp, body, want)
	return resp, body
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

func (r davFixtureResponse) props(t *testing.T) davFixtureProperties {
	t.Helper()
	for _, stat := range r.PropStats {
		if stat.Status == "HTTP/1.1 200 OK" {
			return stat.Prop
		}
	}
	t.Fatalf("no successful props on %+v", r)
	return davFixtureProperties{}
}

type davFixtureMultistatus struct {
	XMLName   xml.Name             `xml:"DAV: multistatus"`
	Responses []davFixtureResponse `xml:"DAV: response"`
	Token     string               `xml:"DAV: sync-token"`
}

func readDAVMultistatus(t *testing.T, body string) davFixtureMultistatus {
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

func (c davFixtureClient) sync(t *testing.T, collection, token, more string) davFixtureMultistatus {
	t.Helper()
	_, raw := c.call(t, "REPORT", collection, syncDAVReport(token, more), nil, 207)
	result := readDAVMultistatus(t, raw)
	if result.Token == "" {
		t.Fatalf("missing sync token: %s", raw)
	}
	return result
}

func (c davFixtureClient) collection(t *testing.T, href string) davFixtureProperties {
	t.Helper()
	_, raw := c.call(t, "PROPFIND", href,
		`<D:propfind`+davFixtureNS+` xmlns:CS="http://calendarserver.org/ns/" xmlns:A="http://apple.com/ns/ical/"><D:prop><D:sync-token/><CS:getctag/><A:calendar-color/><A:calendar-order/><D:displayname/><D:getetag/></D:prop></D:propfind>`,
		map[string]string{"Depth": "0"}, 207)
	out := readDAVMultistatus(t, raw)
	if len(out.Responses) != 1 || out.Responses[0].Href != href {
		t.Fatalf("expected properties for %s: %s", href, raw)
	}
	return out.Responses[0].props(t)
}

func assertOneDAVChange(t *testing.T, got davFixtureMultistatus, href, status, etag string) {
	t.Helper()
	if len(got.Responses) != 1 || got.Responses[0].Href != href || got.Responses[0].Status != status {
		t.Fatalf("expected only %s %s: %+v", status, href, got)
	}
	if status == "" {
		if props := got.Responses[0].props(t); props.ETag != etag || props.Content != "text/calendar; charset=utf-8" {
			t.Fatalf("unexpected object properties: %+v", props)
		}
	} else if len(got.Responses[0].PropStats) != 0 {
		t.Fatalf("removed resource carried property statuses: %+v", got)
	}
}

type cardDAVClient struct {
	davFixtureClient
	contacts string
}

func newCardDAVClient(t *testing.T, f davFixture, cookie *http.Cookie, access string) cardDAVClient {
	t.Helper()
	c := newDAVFixtureClientFor(t, f, cookie, access)
	return cardDAVClient{c, strings.TrimSuffix(c.home, "calendars/") + "contacts/"}
}

func (c cardDAVClient) put(t *testing.T, path, card string, headers map[string]string, want int) *http.Response {
	t.Helper()
	all := map[string]string{"Content-Type": "text/vcard; charset=utf-8"}
	for name, value := range headers {
		all[name] = value
	}
	resp, _ := c.call(t, http.MethodPut, path, card, all, want)
	return resp
}

type cardFixtureProperties struct {
	ETag      string `xml:"DAV: getetag"`
	Content   string `xml:"DAV: getcontenttype"`
	Card      string `xml:"urn:ietf:params:xml:ns:carddav address-data"`
	SyncToken string `xml:"DAV: sync-token"`
	CTag      string `xml:"http://calendarserver.org/ns/ getctag"`
	Name      string `xml:"DAV: displayname"`
}

type cardFixtureResponse struct {
	Href      string `xml:"DAV: href"`
	Status    string `xml:"DAV: status"`
	PropStats []struct {
		Status string                `xml:"DAV: status"`
		Prop   cardFixtureProperties `xml:"DAV: prop"`
	} `xml:"DAV: propstat"`
}

func (r cardFixtureResponse) props(t *testing.T) cardFixtureProperties {
	t.Helper()
	for _, stat := range r.PropStats {
		if stat.Status == "HTTP/1.1 200 OK" {
			return stat.Prop
		}
	}
	t.Fatalf("no successful props on %+v", r)
	return cardFixtureProperties{}
}

type cardFixtureMultistatus struct {
	XMLName   xml.Name              `xml:"DAV: multistatus"`
	Responses []cardFixtureResponse `xml:"DAV: response"`
	Token     string                `xml:"DAV: sync-token"`
}

func readCardMultistatus(t *testing.T, body string) cardFixtureMultistatus {
	t.Helper()
	var result cardFixtureMultistatus
	if err := xml.Unmarshal([]byte(body), &result); err != nil {
		t.Fatalf("invalid multistatus: %v\n%s", err, body)
	}
	return result
}

func cardSyncReport(token, props, more string) string {
	return `<D:sync-collection` + cardFixtureNS + `><D:sync-token>` + token + `</D:sync-token><D:sync-level>1</D:sync-level>` + props + more + `</D:sync-collection>`
}

func (c cardDAVClient) sync(t *testing.T, book, token, more string) cardFixtureMultistatus {
	t.Helper()
	_, raw := c.call(t, "REPORT", book, cardSyncReport(token, cardSyncProps, more), nil, 207)
	result := readCardMultistatus(t, raw)
	if result.Token == "" {
		t.Fatalf("missing sync token: %s", raw)
	}
	return result
}

// Thunderbird reads collection validators with a Depth 0 PROPFIND.
func (c cardDAVClient) collection(t *testing.T, href string) cardFixtureProperties {
	t.Helper()
	_, raw := c.call(t, "PROPFIND", href, `<D:propfind`+cardFixtureNS+`><D:prop><D:resourcetype/><D:getetag/><CS:getctag/><D:sync-token/><D:displayname/></D:prop></D:propfind>`,
		map[string]string{"Depth": "0"}, 207)
	out := readCardMultistatus(t, raw)
	if len(out.Responses) != 1 || out.Responses[0].Href != href {
		t.Fatalf("expected properties for %s: %s", href, raw)
	}
	return out.Responses[0].props(t)
}

func (c cardDAVClient) query(t *testing.T, path, filter, more string, want int) (cardFixtureMultistatus, string) {
	t.Helper()
	_, raw := c.call(t, "REPORT", path, `<C:addressbook-query`+cardFixtureNS+`>`+cardDataProps+filter+more+`</C:addressbook-query>`,
		map[string]string{"Depth": "1"}, want)
	if want != 207 {
		return cardFixtureMultistatus{}, raw
	}
	return readCardMultistatus(t, raw), raw
}

func assertCardChange(t *testing.T, got cardFixtureMultistatus, href, status, etag string) {
	t.Helper()
	if len(got.Responses) != 1 || got.Responses[0].Href != href || got.Responses[0].Status != status {
		t.Fatalf("expected only %q %s: %+v", status, href, got)
	}
	if status == "" {
		if props := got.Responses[0].props(t); props.ETag != etag || props.Content != "text/vcard; charset=utf-8" {
			t.Fatalf("unexpected card properties: %+v", props)
		}
	} else if len(got.Responses[0].PropStats) != 0 {
		t.Fatalf("removed card carried property statuses: %+v", got)
	}
}

func responseHrefs(got cardFixtureMultistatus) []string {
	var hrefs []string
	for _, response := range got.Responses {
		hrefs = append(hrefs, response.Href)
	}
	return hrefs
}

func createCalendarHTTP(t *testing.T, f davFixture) httpapi.CalendarResource {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarsPath, map[string]any{"name": "Personal"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	return apiclient.Decode[httpapi.CalendarResource](t, body)
}

func createCalendarEventHTTP(t *testing.T, f davFixture, payload any, key string) httpapi.CalendarEventDocument {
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

func seedLegacyAddressBook(t *testing.T, ti *testutil.TestInstance, workspaceID, slug, name string) string {
	t.Helper()
	bookID := id.MustNew(id.PrefixAddressBook)
	if _, err := ti.DB.Writer().ExecContext(t.Context(),
		"INSERT INTO address_books (id, workspace_id, name, slug) VALUES (?, ?, ?, ?)", bookID, workspaceID, name, slug); err != nil {
		t.Fatal(err)
	}
	return bookID
}

func seedLegacyContact(t *testing.T, ti *testutil.TestInstance, workspaceID, bookID, contactID, uid, firstName, card string) {
	t.Helper()
	if _, err := ti.DB.Writer().ExecContext(t.Context(), `INSERT INTO contacts
		(id, workspace_id, address_book_id, first_name, last_name, organization, card, uid) VALUES (?, ?, ?, ?, '', '', ?, ?)`,
		contactID, workspaceID, bookID, firstName, card, uid); err != nil {
		t.Fatal(err)
	}
}

func seedLegacyContactGroup(t *testing.T, ti *testutil.TestInstance, workspaceID, bookID, groupID, uid, name, card string, members ...string) {
	t.Helper()
	if _, err := ti.DB.Writer().ExecContext(t.Context(), `INSERT INTO contact_groups
		(id, workspace_id, address_book_id, uid, name, card) VALUES (?, ?, ?, ?, ?, ?)`,
		groupID, workspaceID, bookID, uid, name, card); err != nil {
		t.Fatal(err)
	}
	for _, member := range members {
		if _, err := ti.DB.Writer().ExecContext(t.Context(),
			"INSERT INTO contact_group_members (group_id, member_uid) VALUES (?, ?)", groupID, member); err != nil {
			t.Fatal(err)
		}
	}
}

type addressBookFixture struct {
	ID, Slug string
}

func createAddressBookFor(t *testing.T, f davFixture, cookie *http.Cookie, name string) addressBookFixture {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath, map[string]string{"name": name}, cookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	return apiclient.Decode[addressBookFixture](t, body)
}

type bookContact struct {
	ID          string `json:"id"`
	ETag        string `json:"etag"`
	DisplayName string `json:"display_name"`
}

func bookContacts(t *testing.T, f davFixture, bookID, query string) []bookContact {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, addressBooksPath+"/"+bookID+"/contacts"+query, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[struct{ Items []bookContact }](t, body).Items
}

func onlyContact(t *testing.T, f davFixture, bookID, query, name string) bookContact {
	t.Helper()
	items := bookContacts(t, f, bookID, query)
	if len(items) != 1 || items[0].DisplayName != name {
		t.Fatalf("expected only %s: %+v", name, items)
	}
	return items[0]
}

type groupDocument struct {
	ID    string
	Name  string
	VCard string
	ETag  string
}

func bookGroups(t *testing.T, f davFixture, bookID string) []groupDocument {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, addressBooksPath+"/"+bookID+"/groups", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[struct{ Items []groupDocument }](t, body).Items
}

func groupContact(t *testing.T, f davFixture, book, name string) (string, string) {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, book+"/contacts", map[string]string{"first_name": name}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	return apiclient.Decode[struct{ ID string }](t, body).ID, resp.Header.Get("ETag")
}

func rawContactVCard(t *testing.T, f davFixture, contactID string) (string, string) {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, contactsPath+"/"+contactID+"/vcard", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[struct{ VCard string }](t, body).VCard, resp.Header.Get("ETag")
}

func contactDelta(t *testing.T, f davFixture, since int64) httpapi.SyncChangesResponseBody {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, fmt.Sprintf("/api/v1/sync/changes?pillars=contacts&since=%d", since), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[httpapi.SyncChangesResponseBody](t, body)
}

func testFeed(t *testing.T, handler http.HandlerFunc) (*httptest.Server, *atomic.Int32, testutil.Option) {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	dials := new(atomic.Int32)
	return server, dials, testutil.WithProviderNetwork(outbound.Network{
		LookupIP: func(_ context.Context, _, hostname string) ([]netip.Addr, error) {
			addresses := map[string][]string{
				"published.example.test.": {fixturePublicIP},
				"alternate.example.test.": {fixturePublicIP},
				"lan.example.test.":       {fixturePrivateIP},
				"loop.example.test.":      {"127.0.0.1"},
				"link.example.test.":      {"169.254.169.254"},
				"mixed.example.test.":     {fixturePublicIP, "127.0.0.1"},
				"ula-cloud.example.test.": {"fd20:ce::254"},
			}
			var ips []netip.Addr
			for _, ip := range addresses[hostname] {
				ips = append(ips, netip.MustParseAddr(ip))
			}
			return ips, nil
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			host, port, _ := net.SplitHostPort(address)
			_, fixturePort, _ := net.SplitHostPort(server.Listener.Addr().String())
			if (host != fixturePublicIP && host != fixturePrivateIP) || port != fixturePort {
				return nil, errors.New("unexpected provider dial")
			}
			dials.Add(1)
			return (&net.Dialer{}).DialContext(ctx, network, server.Listener.Addr().String())
		},
	})
}

func feedAddress(server *httptest.Server, host string) string {
	return strings.Replace(server.URL, "127.0.0.1", host, 1)
}

type davConnectFixture struct {
	davFixture
	provider *davProvider
	server   *httptest.Server
}

func newDAVConnectFixture(t *testing.T, opts ...testutil.Option) davConnectFixture {
	t.Helper()
	provider := newDAVProvider("alice@provider.test", davProviderPassword)
	server, _, network := testFeed(t, provider.ServeHTTP)
	f := newDAVFixture(t, append([]testutil.Option{network}, opts...)...)
	return davConnectFixture{davFixture: f, provider: provider, server: server}
}

func (f davConnectFixture) serverURL() string { return feedAddress(f.server, davProviderHost) + "/" }

func (f davConnectFixture) account(password string) map[string]any {
	return map[string]any{"provider": "generic", "server_url": f.serverURL(), "username": "alice@provider.test", "password": password}
}

func (f davConnectFixture) post(t *testing.T, path string, body any) (*http.Response, []byte) {
	t.Helper()
	return apiclient.DoJSON(t, f.TI, http.MethodPost, path, body, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
}

func jobOf(t *testing.T, resp *http.Response, body []byte) string {
	t.Helper()
	apiclient.AssertStatus(t, resp, body, http.StatusAccepted, "")
	job := apiclient.Decode[struct {
		JobID string `json:"job_id"`
	}](t, body).JobID
	if job == "" || resp.Header.Get("Location") != "/api/v1/jobs/"+job {
		t.Fatalf("invalid job acceptance: %s %#v", body, resp.Header)
	}
	return job
}

func awaitSyncJob(t *testing.T, f davFixture, jobID, status string) {
	t.Helper()
	var gotStatus string
	var lastBody []byte
	apiclient.EventuallyDesc(t, davWaitLimit, func() string {
		return fmt.Sprintf("job %s to finish (last status=%q, body=%s)", jobID, gotStatus, lastBody)
	}, func() bool {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/jobs/"+jobID, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
		got := apiclient.Decode[httpapi.JobResponseBody](t, body)
		gotStatus = got.Status
		lastBody = body
		switch got.Status {
		case "succeeded", "failed", "cancelled":
			if got.Status != status {
				t.Fatalf("job status %s, want %s: %s", got.Status, status, body)
			}
			return true
		}
		return false
	})
}

type davDiscovery struct {
	Calendars    []httpapi.DiscoveredCalendar
	AddressBooks []httpapi.DiscoveredAddressBook `json:"address_books"`
}

func (f davConnectFixture) discoverAll(t *testing.T, account map[string]any) davDiscovery {
	t.Helper()
	resp, body := f.post(t, connectionsPath+"/caldav/discover", account)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[davDiscovery](t, body)
}

func (f davConnectFixture) connectAll(t *testing.T, account map[string]any, found davDiscovery) string {
	t.Helper()
	request := map[string]any{"calendars": found.Calendars, "address_books": found.AddressBooks}
	for key, value := range account {
		request[key] = value
	}
	resp, body := f.post(t, connectionsPath+"/caldav", request)
	return jobOf(t, resp, body)
}

func listConnections(t *testing.T, f davFixture, cookie *http.Cookie) []httpapi.SyncConnectionResource {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, connectionsPath, nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[struct {
		Items []httpapi.SyncConnectionResource
	}](t, body).Items
}

func (f davConnectFixture) connection(t *testing.T) httpapi.SyncConnectionResource {
	t.Helper()
	for _, connection := range listConnections(t, f.davFixture, f.AliceCookie) {
		if connection.Kind == "caldav" {
			return connection
		}
	}
	t.Fatal("no CalDAV connection listed")
	return httpapi.SyncConnectionResource{}
}

func (f davConnectFixture) collection(t *testing.T, name string) httpapi.SyncCollectionResource {
	t.Helper()
	for _, collection := range f.connection(t).Collections {
		if collection.Name == name {
			return collection
		}
	}
	t.Fatalf("collection %q not listed: %+v", name, f.connection(t).Collections)
	return httpapi.SyncCollectionResource{}
}

func (f davConnectFixture) syncNow(t *testing.T, status string) {
	t.Helper()
	resp, body := f.post(t, connectionsPath+"/"+f.connection(t).ID+"/refresh", nil)
	awaitSyncJob(t, f.davFixture, jobOf(t, resp, body), status)
}

func (f davConnectFixture) calendar(t *testing.T, calID string) httpapi.CalendarResource {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarsPath+"/"+calID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[httpapi.CalendarResource](t, body)
}

type listedAddressBook struct {
	ID               string
	Name             string
	Slug             string
	Writable         bool
	SyncConnectionID string `json:"sync_connection_id"`
	DAVExposed       bool   `json:"dav_exposed"`
	PhotosWritable   bool   `json:"photos_writable"`
}

func (b listedAddressBook) ReadOnlyMirror() bool { return !b.Writable && b.SyncConnectionID != "" }

func listAddressBooks(t *testing.T, f davConnectFixture) map[string]listedAddressBook {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, addressBooksPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	books := map[string]listedAddressBook{}
	for _, book := range apiclient.Decode[struct{ Items []listedAddressBook }](t, body).Items {
		books[book.ID] = book
	}
	return books
}

func contactsByName(t *testing.T, f davConnectFixture, bookID string) map[string]bookContact {
	t.Helper()
	byName := map[string]bookContact{}
	for _, contact := range bookContacts(t, f.davFixture, bookID, "") {
		byName[contact.DisplayName] = contact
	}
	return byName
}

type contactMemberships struct {
	Items            []struct{ ID, Name string }
	InlineCategories []string `json:"inline_categories"`
}

func memberships(t *testing.T, f davConnectFixture, contactID string) contactMemberships {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, contactsPath+"/"+contactID+"/groups", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[contactMemberships](t, body)
}

func subscriptionEvents(t *testing.T, f davFixture) map[string]httpapi.CalendarEventResource {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	items := apiclient.Decode[struct {
		Items []httpapi.CalendarEventResource
	}](t, body).Items
	events := make(map[string]httpapi.CalendarEventResource, len(items))
	for _, item := range items {
		events[item.Summary] = item
	}
	return events
}

type twoWayFixture struct {
	davConnectFixture
	connectionID string
}

func (f twoWayFixture) awaitIdle(t *testing.T) {
	t.Helper()
	var status sql.NullString
	var due int
	apiclient.EventuallyDesc(t, davWaitLimit, func() string {
		var jobError sql.NullString
		_ = f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT j.last_error FROM sync_connections c
			JOIN jobs j ON j.id = c.job_id WHERE c.id = ?`, f.connectionID).Scan(&jobError)
		var pushes []string
		func() {
			rows, err := f.TI.DB.Reader().QueryContext(t.Context(), `SELECT href, op, attempts, error, next_attempt_at FROM dav_pushes WHERE connection_id = ?`, f.connectionID)
			if err != nil {
				return
			}
			defer rows.Close()
			for rows.Next() {
				var href, op, pushErr, next string
				var attempts int
				if rows.Scan(&href, &op, &attempts, &pushErr, &next) == nil {
					pushes = append(pushes, fmt.Sprintf("%s %s attempts=%d next=%s error=%q", op, href, attempts, next, pushErr))
				}
			}
		}()
		return fmt.Sprintf("the connection never settled: job %v (%s), %d changes due: %v", status, jobError.String, due, pushes)
	}, func() bool {
		now := f.TI.Clock.Now().UTC().Format("2006-01-02T15:04:05.000000Z")
		err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT j.status,
			(SELECT count(*) FROM dav_pushes p WHERE p.connection_id = c.id AND p.next_attempt_at <= ?)
			FROM sync_connections c LEFT JOIN jobs j ON j.id = c.job_id WHERE c.id = ?`, now, f.connectionID).Scan(&status, &due)
		if err != nil {
			t.Fatal(err)
		}
		return due == 0 && (!status.Valid || status.String == "succeeded" || status.String == "failed" || status.String == "cancelled")
	})
}

func (f twoWayFixture) count(t *testing.T, query string, args ...any) int {
	t.Helper()
	var n int
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), query, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func (f twoWayFixture) writesTo(member string) []davProviderWrite {
	var writes []davProviderWrite
	for _, write := range f.provider.written() {
		if write.Member == member {
			writes = append(writes, write)
		}
	}
	return writes
}

func (f twoWayFixture) lastWrite(t *testing.T, member string) davProviderWrite {
	t.Helper()
	writes := f.writesTo(member)
	if len(writes) == 0 {
		t.Fatalf("the provider received nothing for %s", member)
	}
	return writes[len(writes)-1]
}

type cardTwoWayFixture struct {
	twoWayFixture
	people, work string
}

func appleCard(uid, name string, extra ...string) string {
	return "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + uid + "\r\nFN:" + name + "\r\nN:" + name + ";;;;\r\n" +
		strings.Join(extra, "") + "END:VCARD\r\n"
}

func appleGroup(uid, name string, members ...string) string {
	var lines strings.Builder
	for _, member := range members {
		lines.WriteString("X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + member + "\r\n")
	}
	return "BEGIN:VCARD\r\nVERSION:3.0\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nUID:" + uid + "\r\nFN:" + name +
		"\r\nN:" + name + ";;;;\r\n" + lines.String() + "END:VCARD\r\n"
}

func connectCardTwoWay(t *testing.T, f davConnectFixture) cardTwoWayFixture {
	t.Helper()
	f.provider.addCollection("home", "Home", "#AA3300")
	f.provider.addBook("people", "People")
	f.provider.addBook("work", "Work")
	f.provider.put("people", "ada.vcf", appleCard(adaUID, "Ada", "X-PROVIDER-NOTE:keep me\r\n"))
	f.provider.put("people", "bob.vcf", appleCard(bobUID, "Bob"))
	f.provider.put("people", "carol.vcf", appleCard(carolUID, "Carol", "EMAIL:carol@example.test\r\n"))
	f.provider.put("people", "friends.vcf", appleGroup(friendsUID, "Friends", adaUID))
	f.provider.put("work", "dave.vcf", providerCard(daveUID, "Dave"))
	f.provider.put("work", "team.vcf", providerGroup(hikersUID, "Team", daveUID))
	awaitSyncJob(t, f.davFixture, f.connectAll(t, f.account(davProviderPassword), f.discoverAll(t, f.account(davProviderPassword))), "succeeded")
	books := listAddressBooks(t, f)
	for _, name := range []string{"People", "Work"} {
		collection := f.collection(t, name)
		if !collection.Writable || !collection.RemoteWritable || collection.ReadOnly || !books[collection.AddressBookID].Writable {
			t.Fatalf("a writable provider Address Book should be editable: %+v %+v", collection, books[collection.AddressBookID])
		}
	}
	return cardTwoWayFixture{
		twoWayFixture: twoWayFixture{davConnectFixture: f, connectionID: f.connection(t).ID},
		people:        f.collection(t, "People").AddressBookID,
		work:          f.collection(t, "Work").AddressBookID,
	}
}

func (f cardTwoWayFixture) bookETag(t *testing.T, slug, member string) string {
	t.Helper()
	object, ok := f.provider.object(slug, member)
	if !ok {
		t.Fatalf("the provider has no %s/%s", slug, member)
	}
	return object.etag
}

func (f cardTwoWayFixture) contacts(t *testing.T, bookID string) map[string]bookContact {
	t.Helper()
	return contactsByName(t, f.davConnectFixture, bookID)
}

func assertCardWrite(t *testing.T, got davProviderWrite, method, ifMatch, ifNoneMatch string, status int) {
	t.Helper()
	if got.Method != method || got.IfMatch != ifMatch || got.IfNoneMatch != ifNoneMatch || got.Status != status {
		t.Fatalf("provider received %s %s If-Match=%q If-None-Match=%q (%d), want %s If-Match=%q If-None-Match=%q (%d)",
			got.Method, got.Member, got.IfMatch, got.IfNoneMatch, got.Status, method, ifMatch, ifNoneMatch, status)
	}
	if method == http.MethodPut && !strings.HasPrefix(got.ContentType, "text/vcard") {
		t.Fatalf("card upload sent as %q", got.ContentType)
	}
}

func assertContains(t *testing.T, raw string, want ...string) {
	t.Helper()
	for _, line := range want {
		if !strings.Contains(raw, line+"\r\n") {
			t.Fatalf("missing %q in:\n%s", line, raw)
		}
	}
}

func davChildren(t *testing.T, c davFixtureClient, home string) []string {
	t.Helper()
	_, raw := c.call(t, "PROPFIND", home, `<D:propfind xmlns:D="DAV:"><D:prop><D:displayname/></D:prop></D:propfind>`,
		map[string]string{"Depth": "1"}, 207)
	var hrefs []string
	for _, response := range readDAVMultistatus(t, raw).Responses {
		if response.Href != home {
			hrefs = append(hrefs, response.Href)
		}
	}
	return hrefs
}

func assertDAVHidden(t *testing.T, c davFixtureClient, home, collection, member, body string) {
	t.Helper()
	if slices.Contains(davChildren(t, c, home), collection) {
		t.Fatalf("%s is still listed in %s", collection, home)
	}
	c.call(t, "PROPFIND", collection, "", map[string]string{"Depth": "0"}, 404)
	c.call(t, http.MethodOptions, collection, "", nil, 404)
	c.call(t, "REPORT", collection, `<D:sync-collection xmlns:D="DAV:"><D:sync-token/><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`, nil, 404)
	c.call(t, http.MethodGet, collection+member, "", nil, 404)
	contentType := "text/vcard"
	if strings.HasPrefix(body, "BEGIN:VCALENDAR") {
		contentType = "text/calendar"
	}
	c.call(t, http.MethodPut, collection+"probe-"+member, body, map[string]string{"Content-Type": contentType, "If-None-Match": "*"}, 404)
	c.call(t, http.MethodDelete, collection+member, "", map[string]string{"If-Match": "*"}, 404)
}
