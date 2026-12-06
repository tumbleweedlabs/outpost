package syncconn_test

import (
	"context"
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
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const (
	calendarsPath       = "/api/v1/calendars"
	calendarEventsPath  = "/api/v1/calendar/events"
	calendarSearchPath  = "/api/v1/calendar/search"
	calendarImportsPath = "/api/v1/calendar/imports"
	connectionsPath     = "/api/v1/sync/connections"
	addressBooksPath    = "/api/v1/address-books"
	contactsPath        = "/api/v1/contacts"
	contactGroupsPath   = "/api/v1/contact-groups"
	contactSearchPath   = "/api/v1/contacts/search"
	contactMergeSuffix  = "/contacts/merge"
	davSetupPath        = "/api/v1/me/dav"
	appPasswordPath     = "/api/v1/me/app-passwords"
	adminUserPath       = apiclient.AdminUserPath
	isolationPassword   = apiclient.DefaultPassword

	fixturePublicIP  = "93.184.216.34"
	fixturePrivateIP = "192.168.55.10"

	// syncWaitLimit bounds waits for background sync, import, and polling work.
	// Each wait returns as soon as its state appears; the limit only stops a
	// hung test on a heavily loaded race-enabled runner.
	syncWaitLimit = time.Minute

	davSyncProps = `<D:prop><D:getcontenttype/><D:getetag/></D:prop>`
	davFixtureNS = ` xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"`

	cardFixtureNS = ` xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav" xmlns:CS="http://calendarserver.org/ns/"`
	cardSyncProps = `<D:prop><D:getetag/><D:getcontenttype/></D:prop>`
	cardDataProps = `<D:prop><D:getetag/><C:address-data/></D:prop>`

	davPrivilegeProps = `<D:propfind xmlns:D="DAV:"><D:prop><D:current-user-privilege-set/></D:prop></D:propfind>`

	zoeUID = "6f1f4a32-0000-4000-8000-0000000000e1"
)

type syncFixture = apiclient.WorkspaceFixture

func newSyncFixture(t testing.TB, opts ...testutil.Option) syncFixture {
	t.Helper()
	return apiclient.NewWorkspaceFixture(t, opts...)
}

type calendarSearchHit struct {
	ID, Calendar, Start string
	CalendarID          string              `json:"calendar_id"`
	RecurrenceID        string              `json:"recurrence_id"`
	SummaryHighlight    fts.HighlightedText `json:"summary_highlight"`
	Snippet             *fts.HighlightedText
}

type calendarSearchPage struct {
	pagination.Page[calendarSearchHit]
	Incomplete bool
}

type importPreview struct {
	Events     int
	Components int
	Collisions []struct {
		UID  string
		ETag string
	}
	Warnings []struct {
		Entry   int
		Message string
	}
}

type importProgress struct {
	CalendarID string `json:"calendar_id"`
	Total      int
	Processed  int
	Created    int
	Updated    int
	Skipped    int
	Warnings   int
}

func createCalendarHTTP(t testing.TB, f syncFixture) httpapi.CalendarResource {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarsPath, map[string]any{"name": "Personal"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	return apiclient.Decode[httpapi.CalendarResource](t, body)
}

func createCalendarEventHTTP(t testing.TB, f syncFixture, payload any, key string) httpapi.CalendarEventDocument {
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

func searchCalendarHTTP(t testing.TB, f syncFixture, query url.Values) calendarSearchPage {
	t.Helper()
	res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarSearchPath+"?"+query.Encode(), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, body, http.StatusOK, "")
	if got := res.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("search cache policy: %q", got)
	}
	return apiclient.Decode[calendarSearchPage](t, body)
}

func calendarSearchHits(t testing.TB, f syncFixture, query string, count int) []calendarSearchHit {
	t.Helper()
	hits := searchCalendarHTTP(t, f, url.Values{"q": {query}}).Items
	if len(hits) != count {
		t.Fatalf("search %q: got %+v, want %d hits", query, hits, count)
	}
	return hits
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

func testFeed(t testing.TB, handler http.HandlerFunc) (*httptest.Server, *atomic.Int32, testutil.Option) {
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

func listConnections(t testing.TB, f syncFixture, cookie *http.Cookie) []httpapi.SyncConnectionResource {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, connectionsPath, nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[struct {
		Items []httpapi.SyncConnectionResource
	}](t, body).Items
}

func subscriptionEvents(t testing.TB, f syncFixture) map[string]httpapi.CalendarEventResource {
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

func feedDisconnect(t testing.TB, f syncFixture, connectionID string, count int, keep bool, status int) {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, connectionsPath+"/"+connectionID+"/disconnect",
		map[string]any{"expected_events": count, "keep_copies": keep}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, status, "")
}

func awaitCalendarImport(t testing.TB, f syncFixture, location string) importProgress {
	t.Helper()
	var progress importProgress
	apiclient.Eventually(t, syncWaitLimit, "Calendar import job", func() bool {
		res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, location, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
		job := apiclient.Decode[httpapi.JobResponseBody](t, raw)
		switch job.Status {
		case "failed", "cancelled":
			t.Fatalf("import job stopped: %s", raw)
		case "succeeded":
			progress = apiclient.Decode[importProgress](t, job.Progress)
			return true
		}
		return false
	})
	return progress
}

type selectedContact struct {
	ID      string `json:"id"`
	IfMatch string `json:"if_match,omitempty"`
}

type contactBatch struct {
	Action            string            `json:"action"`
	DestinationBookID string            `json:"destination_book_id,omitempty"`
	Contacts          []selectedContact `json:"contacts"`
}

type groupDocument struct {
	ID    string
	Name  string
	VCard string
	ETag  string
}

type mergeSelection struct {
	ID      string `json:"id"`
	IfMatch string `json:"if_match"`
}

type mergeRequest struct {
	SurvivorID string           `json:"survivor_id"`
	Confirmed  bool             `json:"confirmed"`
	Contacts   []mergeSelection `json:"contacts"`
}

type contactSearchHit struct {
	ID            string
	AddressBookID string `json:"address_book_id"`
	Organization  string
	NameHighlight drive.HighlightedText `json:"name_highlight"`
	Snippet       *drive.HighlightedText
}

type contactSearchPage struct {
	Items      []contactSearchHit
	TotalCount int     `json:"total_count"`
	NextCursor *string `json:"next_cursor"`
	HasMore    bool    `json:"has_more"`
}

func groupContact(t testing.TB, f syncFixture, book, name string) (string, string) {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, book+"/contacts", map[string]string{"first_name": name}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	return apiclient.Decode[struct{ ID string }](t, body).ID, resp.Header.Get("ETag")
}

func selectContact(t testing.TB, f syncFixture, book, name string) selectedContact {
	t.Helper()
	contactID, etag := groupContact(t, f, book, name)
	return selectedContact{contactID, etag}
}

func contactDelta(t testing.TB, f syncFixture, since int64) httpapi.SyncChangesResponseBody {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, fmt.Sprintf("/api/v1/sync/changes?pillars=contacts&since=%d", since), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[httpapi.SyncChangesResponseBody](t, body)
}

func searchContactsHTTP(t testing.TB, f syncFixture, query url.Values) contactSearchPage {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, contactSearchPath+"?"+query.Encode(), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("search cache policy: %q", got)
	}
	return apiclient.Decode[contactSearchPage](t, body)
}

type addressBookFixture struct {
	ID, Slug string
}

func createAddressBookFor(t testing.TB, f syncFixture, cookie *http.Cookie, name string) addressBookFixture {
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

func bookContacts(t testing.TB, f syncFixture, bookID, query string) []bookContact {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, addressBooksPath+"/"+bookID+"/contacts"+query, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[struct{ Items []bookContact }](t, body).Items
}

func bookGroups(t testing.TB, f syncFixture, bookID string) []groupDocument {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, addressBooksPath+"/"+bookID+"/groups", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[struct{ Items []groupDocument }](t, body).Items
}

func rawContactVCard(t testing.TB, f syncFixture, contactID string) (string, string) {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, contactsPath+"/"+contactID+"/vcard", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[struct{ VCard string }](t, body).VCard, resp.Header.Get("ETag")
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

type davFixtureClient struct {
	ti                       *testutil.TestInstance
	username, password, home string
}

func newDAVFixtureClient(t testing.TB, f syncFixture, access string) davFixtureClient {
	t.Helper()
	return newDAVFixtureClientFor(t, f, f.AliceCookie, access)
}

func newDAVFixtureClientFor(t testing.TB, f syncFixture, cookie *http.Cookie, access string) davFixtureClient {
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

func (c davFixtureClient) call(t testing.TB, method, path, raw string, headers map[string]string, want int) (*http.Response, string) {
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

func (r davFixtureResponse) props(t testing.TB) davFixtureProperties {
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

func (c davFixtureClient) sync(t testing.TB, collection, token, more string) davFixtureMultistatus {
	t.Helper()
	_, raw := c.call(t, "REPORT", collection, syncDAVReport(token, more), nil, 207)
	result := readDAVMultistatus(t, raw)
	if result.Token == "" {
		t.Fatalf("missing sync token: %s", raw)
	}
	return result
}

type cardDAVClient struct {
	davFixtureClient
	contacts string
}

func newCardDAVClient(t testing.TB, f syncFixture, cookie *http.Cookie, access string) cardDAVClient {
	t.Helper()
	c := newDAVFixtureClientFor(t, f, cookie, access)
	return cardDAVClient{c, strings.TrimSuffix(c.home, "calendars/") + "contacts/"}
}

func (c cardDAVClient) put(t testing.TB, path, card string, headers map[string]string, want int) *http.Response {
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

func (r cardFixtureResponse) props(t testing.TB) cardFixtureProperties {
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

func readCardMultistatus(t testing.TB, body string) cardFixtureMultistatus {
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

func (c cardDAVClient) sync(t testing.TB, book, token, more string) cardFixtureMultistatus {
	t.Helper()
	_, raw := c.call(t, "REPORT", book, cardSyncReport(token, cardSyncProps, more), nil, 207)
	result := readCardMultistatus(t, raw)
	if result.Token == "" {
		t.Fatalf("missing sync token: %s", raw)
	}
	return result
}

func davChildren(t testing.TB, c davFixtureClient, home string) []string {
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

func assertDAVHidden(t testing.TB, c davFixtureClient, home, collection, member, body string) {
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

type nativeCard struct {
	Href string
	cardFixtureProperties
}

func nativeCards(t testing.TB, c cardDAVClient, collection string) map[string]nativeCard {
	t.Helper()
	_, raw := c.call(t, "REPORT", collection, cardSyncReport("", cardDataProps, ""), nil, 207)
	cards := map[string]nativeCard{}
	for _, response := range readCardMultistatus(t, raw).Responses {
		props := response.props(t)
		uid := ""
		props.Card = strings.ReplaceAll(strings.ReplaceAll(props.Card, "\r\n", "\n"), "\n", "\r\n")
		for line := range strings.SplitSeq(props.Card, "\r\n") {
			if value, ok := strings.CutPrefix(line, "UID:"); ok {
				uid = strings.ToLower(value)
			}
		}
		cards[uid] = nativeCard{Href: response.Href, cardFixtureProperties: props}
	}
	return cards
}

func calendarEventMember(t testing.TB, f syncFixture, calendarID, summary string) string {
	t.Helper()
	event := subscriptionEvents(t, f)[summary]
	if event.ID == "" || event.CalendarID != calendarID {
		t.Fatalf("no %q event in Calendar %s: %+v", summary, calendarID, event)
	}
	return event.ID + ".ics"
}
