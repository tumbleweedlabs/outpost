package app_test

import (
	"database/sql"
	"encoding/xml"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

// Sync Connections and Google provider HTTP test suites moved to package
// syncconn_test in internal/syncconn/. The helpers below remain here because
// other internal/app tests (isolation, invitations, release upgrade, and DAV
// interop) still reference them.

const (
	davProviderHost     = "published.example.test"
	syncCollectionsPath = "/api/v1/sync/collections"
	syncConflictsPath   = "/api/v1/sync/conflicts"
	davProviderPassword = "provider app password"
	davProviderHome     = "/calendars/alice/"
	davProviderBooks    = "/addressbooks/alice/"

	syncHelperWaitLimit = time.Minute

	adaUID     = "6f1f4a32-0000-4000-8000-00000000000a"
	bobUID     = "6f1f4a32-0000-4000-8000-00000000000b"
	carolUID   = "6f1f4a32-0000-4000-8000-00000000000c"
	daveUID    = "6f1f4a32-0000-4000-8000-00000000000d"
	hikersUID  = "6f1f4a32-0000-4000-8000-0000000000bb"
	friendsUID = "6f1f4a32-0000-4000-8000-0000000000dd"
)

// davProvider is a deliberately reduced subset of the in-process CalDAV/CardDAV
// provider fixture, keeping only the basic discovery/sync/write behavior needed
// by release upgrade and invitation tests remaining in internal/app. The full
// fixture (OAuth, failure injection, write hooks, recording, CardDAV options)
// lives in internal/syncconn/caldav_provider_fixture_test.go.
type davProvider struct {
	mu          sync.Mutex
	username    string
	password    string
	epoch       int
	revision    int
	collections map[string]*davProviderCollection
	carddav     bool
}

type davProviderCollection struct {
	name, color string
	components  []string
	readOnly    bool
	card        bool
	objects     map[string]davProviderObject
	changes     map[string]int
}

type davProviderObject struct {
	etag, data string
}

func newDAVProvider(username, password string) *davProvider {
	return &davProvider{
		username:    username,
		password:    password,
		epoch:       1,
		collections: make(map[string]*davProviderCollection),
	}
}

func (p *davProvider) object(slug, member string) (davProviderObject, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	object, ok := p.collections[slug].objects[member]
	return object, ok
}

func (c *davProviderCollection) home() string {
	if c.card {
		return davProviderBooks
	}
	return davProviderHome
}

func (p *davProvider) addBook(slug, name string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.carddav = true
	p.collections[slug] = &davProviderCollection{
		name: name, card: true,
		objects: make(map[string]davProviderObject), changes: make(map[string]int),
	}
}

func (p *davProvider) remove(slug, member string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.revision++
	c := p.collections[slug]
	delete(c.objects, member)
	c.changes[member] = p.revision
}

func (p *davProvider) addCollection(slug, name, color string, components ...string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(components) == 0 {
		components = []string{"VEVENT"}
	}
	p.collections[slug] = &davProviderCollection{
		name: name, color: color, components: components,
		objects: make(map[string]davProviderObject), changes: make(map[string]int),
	}
}

func (p *davProvider) put(slug, member, data string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.revision++
	c := p.collections[slug]
	c.objects[member] = davProviderObject{etag: fmt.Sprintf(`"%s-%d"`, member, p.revision), data: data}
	c.changes[member] = p.revision
}

func (p *davProvider) authorized(req *http.Request) bool {
	user, password, ok := req.BasicAuth()
	return ok && p.password != "" && user == p.username && password == p.password
}

func (p *davProvider) token(_ *davProviderCollection) string {
	return fmt.Sprintf("https://provider.example.test/sync/%d/%d", p.epoch, p.revision)
}

func (p *davProvider) ctag(c *davProviderCollection) string {
	latest := 0
	for _, rev := range c.changes {
		latest = max(latest, rev)
	}
	return fmt.Sprintf("ctag-%d-%s-%s", latest, c.name, c.color)
}

func (p *davProvider) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	body, _ := io.ReadAll(req.Body)
	p.mu.Lock()
	defer p.mu.Unlock()
	if req.URL.Path == "/.well-known/caldav" {
		http.Redirect(w, req, "/dav/", http.StatusMovedPermanently)
		return
	}
	if !p.authorized(req) {
		w.Header().Set("WWW-Authenticate", `Basic realm="fixture"`)
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if req.Method == http.MethodPut || req.Method == http.MethodDelete {
		p.write(w, req, string(body))
		return
	}
	if req.Method != "PROPFIND" && req.Method != "REPORT" {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	path := req.URL.Path
	switch {
	case path == "/" || path == "/dav/":
		p.multistatus(w, "", davProviderPropResponse(path, `<D:current-user-principal><D:href>/principals/alice/</D:href></D:current-user-principal>`))
	case path == "/principals/alice/":
		props := `<C:calendar-home-set><D:href>` + davProviderHome + `</D:href></C:calendar-home-set>`
		if p.carddav {
			props += `<CR:addressbook-home-set><D:href>` + davProviderBooks + `</D:href></CR:addressbook-home-set>`
		}
		p.multistatus(w, "", davProviderPropResponse(path, props))
	case path == davProviderHome || path == davProviderBooks:
		responses := []string{davProviderPropResponse(path, `<D:resourcetype><D:collection/></D:resourcetype>`)}
		if req.Header.Get("Depth") == "1" {
			slugs := make([]string, 0, len(p.collections))
			for slug, c := range p.collections {
				if c.home() == path {
					slugs = append(slugs, slug)
				}
			}
			sort.Strings(slugs)
			for _, slug := range slugs {
				responses = append(responses, p.collectionResponse(slug))
			}
		}
		p.multistatus(w, "", responses...)
	case strings.HasPrefix(path, davProviderHome) || strings.HasPrefix(path, davProviderBooks):
		home := davProviderHome
		if strings.HasPrefix(path, davProviderBooks) {
			home = davProviderBooks
		}
		slug, member, _ := strings.Cut(strings.TrimPrefix(path, home), "/")
		c := p.collections[slug]
		if c == nil || member != "" || c.home() != home {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if req.Method == "PROPFIND" {
			p.propfindCollection(w, req, slug, c)
			return
		}
		p.report(w, string(body), slug, c)
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func (p *davProvider) write(w http.ResponseWriter, req *http.Request, body string) {
	home := davProviderHome
	if strings.HasPrefix(req.URL.Path, davProviderBooks) {
		home = davProviderBooks
	}
	slug, member, _ := strings.Cut(strings.TrimPrefix(req.URL.Path, home), "/")
	c := p.collections[slug]
	if c == nil || c.home() != home || member == "" || strings.Contains(member, "/") {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	if c.readOnly {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	current, exists := c.objects[member]
	ifMatch, ifNoneMatch := req.Header.Get("If-Match"), req.Header.Get("If-None-Match")
	switch {
	case ifNoneMatch == "*" && exists:
		w.WriteHeader(http.StatusPreconditionFailed)
		return
	case ifMatch != "" && (!exists || ifMatch != current.etag):
		w.WriteHeader(http.StatusPreconditionFailed)
		return
	case req.Method == http.MethodDelete && !exists:
		w.WriteHeader(http.StatusNotFound)
		return
	}
	p.revision++
	c.changes[member] = p.revision
	status := http.StatusNoContent
	if req.Method == http.MethodDelete {
		delete(c.objects, member)
	} else {
		object := davProviderObject{etag: fmt.Sprintf(`"%s-%d"`, member, p.revision), data: body}
		c.objects[member] = object
		if !exists {
			status = http.StatusCreated
		}
		w.Header().Set("ETag", object.etag)
	}
	w.WriteHeader(status)
}

func davProviderPropResponse(href, props string) string {
	return `<D:response><D:href>` + html.EscapeString(href) + `</D:href><D:propstat><D:prop>` + props +
		`</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
}

func (p *davProvider) multistatus(w http.ResponseWriter, token string, responses ...string) {
	w.Header().Set("Content-Type", "application/xml; charset=utf-8")
	w.WriteHeader(http.StatusMultiStatus)
	_, _ = io.WriteString(w, `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" `+
		`xmlns:CR="urn:ietf:params:xml:ns:carddav" xmlns:A="http://apple.com/ns/ical/" xmlns:CS="http://calendarserver.org/ns/">`+strings.Join(responses, ""))
	if token != "" {
		_, _ = io.WriteString(w, `<D:sync-token>`+html.EscapeString(token)+`</D:sync-token>`)
	}
	_, _ = io.WriteString(w, `</D:multistatus>`)
}

func (p *davProvider) collectionResponse(slug string) string {
	c := p.collections[slug]
	if c.card {
		reports := `<D:supported-report><D:report><CR:addressbook-multiget/></D:report></D:supported-report>` +
			`<D:supported-report><D:report><D:sync-collection/></D:report></D:supported-report>`
		privileges := `<D:privilege><D:read/></D:privilege>`
		if !c.readOnly {
			privileges += `<D:privilege><D:write/></D:privilege>`
		}
		return davProviderPropResponse(davProviderBooks+slug+"/", `<D:resourcetype><D:collection/><CR:addressbook/></D:resourcetype>`+
			`<D:displayname>`+html.EscapeString(c.name)+`</D:displayname><CS:getctag>`+p.ctag(c)+`</CS:getctag>`+
			`<D:current-user-privilege-set>`+privileges+`</D:current-user-privilege-set>`+
			`<D:supported-report-set>`+reports+`</D:supported-report-set>`)
	}
	var comps strings.Builder
	for _, comp := range c.components {
		comps.WriteString(`<C:comp name="` + comp + `"/>`)
	}
	privileges := `<D:privilege><D:read/></D:privilege>`
	if !c.readOnly {
		privileges += `<D:privilege><D:write/></D:privilege>`
	}
	reports := `<D:supported-report><D:report><C:calendar-multiget/></D:report></D:supported-report>` +
		`<D:supported-report><D:report><D:sync-collection/></D:report></D:supported-report>`
	props := `<D:resourcetype><D:collection/><C:calendar/></D:resourcetype><D:displayname>` + html.EscapeString(c.name) + `</D:displayname>` +
		`<A:calendar-color>` + c.color + `FF</A:calendar-color><CS:getctag>` + p.ctag(c) + `</CS:getctag>` +
		`<C:supported-calendar-component-set>` + comps.String() + `</C:supported-calendar-component-set>` +
		`<D:current-user-privilege-set>` + privileges + `</D:current-user-privilege-set>` +
		`<D:supported-report-set>` + reports + `</D:supported-report-set>`
	return davProviderPropResponse(davProviderHome+slug+"/", props)
}

func (p *davProvider) propfindCollection(w http.ResponseWriter, req *http.Request, slug string, c *davProviderCollection) {
	responses := []string{p.collectionResponse(slug)}
	if req.Header.Get("Depth") == "1" {
		members := make([]string, 0, len(c.objects))
		for member := range c.objects {
			members = append(members, member)
		}
		sort.Strings(members)
		for _, member := range members {
			responses = append(responses, davProviderPropResponse(c.home()+slug+"/"+member, `<D:resourcetype/><D:getetag>`+
				html.EscapeString(c.objects[member].etag)+`</D:getetag>`))
		}
	}
	p.multistatus(w, "", responses...)
}

type davProviderReport struct {
	XMLName   xml.Name
	SyncToken string   `xml:"DAV: sync-token"`
	Hrefs     []string `xml:"DAV: href"`
}

func (p *davProvider) report(w http.ResponseWriter, body, slug string, c *davProviderCollection) {
	var report davProviderReport
	if err := xml.Unmarshal([]byte(body), &report); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	base := c.home() + slug + "/"
	switch report.XMLName.Local {
	case "sync-collection":
		since := 0
		if report.SyncToken != "" {
			parts := strings.Split(strings.TrimPrefix(report.SyncToken, "https://provider.example.test/sync/"), "/")
			epoch, _ := strconv.Atoi(parts[0])
			if len(parts) != 2 || epoch != p.epoch {
				w.Header().Set("Content-Type", "application/xml")
				w.WriteHeader(http.StatusForbidden)
				_, _ = io.WriteString(w, `<?xml version="1.0"?><D:error xmlns:D="DAV:"><D:valid-sync-token/></D:error>`)
				return
			}
			since, _ = strconv.Atoi(parts[1])
		}
		var responses []string
		members := make([]string, 0, len(c.changes))
		for member := range c.changes {
			members = append(members, member)
		}
		sort.Strings(members)
		for _, member := range members {
			if c.changes[member] <= since {
				continue
			}
			object, live := c.objects[member]
			switch {
			case live:
				responses = append(responses, davProviderPropResponse(base+member, `<D:getetag>`+html.EscapeString(object.etag)+`</D:getetag>`))
			case since > 0:
				responses = append(responses, `<D:response><D:href>`+base+member+`</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>`)
			}
		}
		p.multistatus(w, p.token(c), responses...)
	case "calendar-multiget", "addressbook-multiget":
		data := "C:calendar-data"
		if c.card {
			data = "CR:address-data"
		}
		var responses []string
		for _, href := range report.Hrefs {
			u, err := url.Parse(href)
			if err != nil {
				continue
			}
			member := strings.TrimPrefix(u.Path, base)
			object, ok := c.objects[member]
			if !ok {
				responses = append(responses, `<D:response><D:href>`+html.EscapeString(href)+`</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>`)
				continue
			}
			responses = append(responses, davProviderPropResponse(base+member, `<D:getetag>`+html.EscapeString(object.etag)+`</D:getetag>`+
				`<`+data+`>`+html.EscapeString(object.data)+`</`+data+`>`))
		}
		p.multistatus(w, "", responses...)
	default:
		w.WriteHeader(http.StatusBadRequest)
	}
}

func providerEvent(uid, summary, date string) string {
	return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Provider//EN\r\nBEGIN:VEVENT\r\nUID:" + uid +
		"\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:" + date + "\r\nSUMMARY:" + summary +
		"\r\nX-PROVIDER-NOTE:keep me\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
}

func providerMeeting(uid, summary, date string) string {
	return strings.Replace(providerEvent(uid, summary, date), "X-PROVIDER-NOTE:keep me\r\n",
		"X-PROVIDER-NOTE:keep me\r\nATTENDEE;PARTSTAT=ACCEPTED;CN=Carol:mailto:carol@example.test\r\n", 1)
}

func providerCard(uid, name string, extra ...string) string {
	return "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:" + uid + "\r\nFN:" + name + "\r\nN:" + name + ";;;;\r\n" +
		strings.Join(extra, "") + "END:VCARD\r\n"
}

func providerGroup(uid, name string, members ...string) string {
	var lines strings.Builder
	for _, member := range members {
		lines.WriteString("MEMBER:urn:uuid:" + member + "\r\n")
	}
	return "BEGIN:VCARD\r\nVERSION:4.0\r\nKIND:group\r\nUID:" + uid + "\r\nFN:" + name + "\r\n" + lines.String() + "END:VCARD\r\n"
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

type davConnectFixture struct {
	isolationFixture
	provider *davProvider
	server   *httptest.Server
}

func newDAVConnectFixture(t *testing.T, opts ...testutil.Option) davConnectFixture {
	t.Helper()
	provider := newDAVProvider("alice@provider.test", davProviderPassword)
	server, _, network := testFeed(t, provider.ServeHTTP)
	f := newIsolationFixture(t, append([]testutil.Option{network}, opts...)...)
	return davConnectFixture{isolationFixture: f, provider: provider, server: server}
}

func (f davConnectFixture) serverURL() string { return feedAddress(f.server, davProviderHost) + "/" }

func (f davConnectFixture) account(password string) map[string]any {
	return map[string]any{"provider": "generic", "server_url": f.serverURL(), "username": "alice@provider.test", "password": password}
}

func awaitSyncJob(t *testing.T, f isolationFixture, jobID, status string) {
	t.Helper()
	var gotStatus string
	var lastBody []byte
	apiclient.EventuallyDesc(t, syncHelperWaitLimit, func() string {
		return fmt.Sprintf("job %s to finish (last status=%q, body=%s)", jobID, gotStatus, lastBody)
	}, func() bool {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/jobs/"+jobID, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, 200, "")
		got := decodeIsolation[httpapi.JobResponseBody](t, body)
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

func jobOf(t *testing.T, resp *http.Response, body []byte) string {
	t.Helper()
	assertAccountStatus(t, resp, body, 202, "")
	job := decodeIsolation[struct {
		JobID string `json:"job_id"`
	}](t, body).JobID
	if job == "" || resp.Header.Get("Location") != "/api/v1/jobs/"+job {
		t.Fatalf("invalid job acceptance: %s %#v", body, resp.Header)
	}
	return job
}

func (f davConnectFixture) post(t *testing.T, path string, body any) (*http.Response, []byte) {
	t.Helper()
	return doJSONReq(t, f.ti, http.MethodPost, path, body, f.aliceCookie, sameOriginHeaders(f.ti))
}

func (f davConnectFixture) discover(t *testing.T, account map[string]any) []httpapi.DiscoveredCalendar {
	t.Helper()
	resp, body := f.post(t, connectionsPath+"/caldav/discover", account)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[struct{ Calendars []httpapi.DiscoveredCalendar }](t, body).Calendars
}

func (f davConnectFixture) connect(t *testing.T, account map[string]any, calendars []httpapi.DiscoveredCalendar) string {
	t.Helper()
	request := map[string]any{"calendars": calendars}
	for key, value := range account {
		request[key] = value
	}
	resp, body := f.post(t, connectionsPath+"/caldav", request)
	return jobOf(t, resp, body)
}

type davDiscovery struct {
	Calendars    []httpapi.DiscoveredCalendar
	AddressBooks []httpapi.DiscoveredAddressBook `json:"address_books"`
}

func (f davConnectFixture) discoverAll(t *testing.T, account map[string]any) davDiscovery {
	t.Helper()
	resp, body := f.post(t, connectionsPath+"/caldav/discover", account)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[davDiscovery](t, body)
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

func (f davConnectFixture) connection(t *testing.T) httpapi.SyncConnectionResource {
	t.Helper()
	for _, connection := range listConnections(t, f.isolationFixture, f.aliceCookie) {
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
	awaitSyncJob(t, f.isolationFixture, jobOf(t, resp, body), status)
}

func (f davConnectFixture) calendar(t *testing.T, calendarID string) httpapi.CalendarResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarsPath+"/"+calendarID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[httpapi.CalendarResource](t, body)
}

func (f davConnectFixture) event(t *testing.T, eventID string) httpapi.CalendarEventDocument {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"/"+eventID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[httpapi.CalendarEventDocument](t, body)
}

type twoWayFixture struct {
	davConnectFixture
	connectionID string
	cal          httpapi.CalendarResource
}

func connectTwoWay(t *testing.T, f davConnectFixture) twoWayFixture {
	t.Helper()
	f.provider.addCollection("home", "Home", "#AA3300")
	f.provider.put("home", "garden.ics", providerMeeting("garden@provider", "Garden day", "20270314"))
	f.provider.put("home", "dentist.ics", providerEvent("dentist@provider", "Dentist visit", "20270320"))
	awaitSyncJob(t, f.isolationFixture, f.connect(t, f.account(davProviderPassword), f.discover(t, f.account(davProviderPassword))), "succeeded")
	home := f.collection(t, "Home")
	cal := f.calendar(t, home.CalendarID)
	if cal.ReadOnly || !home.Writable || home.ReadOnly || !home.RemoteWritable || cal.DAVExposed {
		t.Fatalf("a writable provider Calendar should be editable and still hidden from DAV clients: %+v %+v", home, cal)
	}
	return twoWayFixture{davConnectFixture: f, connectionID: f.connection(t).ID, cal: cal}
}

func (f twoWayFixture) awaitIdle(t *testing.T) {
	t.Helper()
	var status sql.NullString
	var due int
	apiclient.EventuallyDesc(t, syncHelperWaitLimit, func() string {
		var jobError sql.NullString
		_ = f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT j.last_error FROM sync_connections c
			JOIN jobs j ON j.id = c.job_id WHERE c.id = ?`, f.connectionID).Scan(&jobError)
		var pushes []string
		func() {
			rows, err := f.ti.DB.Reader().QueryContext(t.Context(), `SELECT href, op, attempts, error, next_attempt_at FROM dav_pushes WHERE connection_id = ?`, f.connectionID)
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
		now := f.ti.Clock.Now().UTC().Format("2006-01-02T15:04:05.000000Z")
		err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT j.status,
			(SELECT count(*) FROM dav_pushes p WHERE p.connection_id = c.id AND p.next_attempt_at <= ?)
			FROM sync_connections c LEFT JOIN jobs j ON j.id = c.job_id WHERE c.id = ?`, now, f.connectionID).Scan(&status, &due)
		if err != nil {
			t.Fatal(err)
		}
		return due == 0 && (!status.Valid || status.String == "succeeded" || status.String == "failed" || status.String == "cancelled")
	})
}

func (f twoWayFixture) change(t *testing.T, method, path, etag string, body any, status int, code string) []byte {
	t.Helper()
	headers := sameOriginHeaders(f.ti)
	if etag != "" {
		headers["If-Match"] = etag
	}
	resp, raw := doJSONReq(t, f.ti, method, path, body, f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, status, code)
	return raw
}

func (f twoWayFixture) edit(t *testing.T, event httpapi.CalendarEventResource, fields any) httpapi.CalendarEventDocument {
	t.Helper()
	return decodeIsolation[httpapi.CalendarEventDocument](t, f.change(t, http.MethodPatch, calendarEventsPath+"/"+event.ID, event.ETag, fields, 200, ""))
}

func (f twoWayFixture) conflicts(t *testing.T) []httpapi.SyncConflictResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, connectionsPath+"/"+f.connectionID+"/conflicts", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[struct {
		Items []httpapi.SyncConflictResource
	}](t, body).Items
}

func (f twoWayFixture) conflict(t *testing.T, conflictID string) httpapi.SyncConflictDocument {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, syncConflictsPath+"/"+conflictID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[httpapi.SyncConflictDocument](t, body)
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

func listAddressBooks(t *testing.T, f davConnectFixture) map[string]listedAddressBook {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, addressBooksPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	books := map[string]listedAddressBook{}
	for _, book := range decodeIsolation[struct{ Items []listedAddressBook }](t, body).Items {
		books[book.ID] = book
	}
	return books
}

func contactsByName(t *testing.T, f davConnectFixture, bookID string) map[string]bookContact {
	t.Helper()
	byName := map[string]bookContact{}
	for _, contact := range bookContacts(t, f.isolationFixture, bookID, "") {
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
	resp, body := doJSONReq(t, f.ti, http.MethodGet, contactsPath+"/"+contactID+"/groups", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[contactMemberships](t, body)
}

type cardTwoWayFixture struct {
	twoWayFixture
	people, work string
}

func (f cardTwoWayFixture) contacts(t *testing.T, bookID string) map[string]bookContact {
	t.Helper()
	return contactsByName(t, f.davConnectFixture, bookID)
}

func (f cardTwoWayFixture) group(t *testing.T, bookID, name string) groupDocument {
	t.Helper()
	for _, group := range bookGroups(t, f.isolationFixture, bookID) {
		if group.Name == name {
			return group
		}
	}
	t.Fatalf("no Contact Group %q", name)
	return groupDocument{}
}

func (f cardTwoWayFixture) create(t *testing.T, bookID, name string) bookContact {
	t.Helper()
	resp, body := f.post(t, addressBooksPath+"/"+bookID+"/contacts", map[string]string{"first_name": name})
	assertAccountStatus(t, resp, body, 201, "")
	return decodeIsolation[bookContact](t, body)
}

func (f cardTwoWayFixture) editContact(t *testing.T, contact bookContact, fields any) bookContact {
	t.Helper()
	return decodeIsolation[bookContact](t, f.change(t, http.MethodPatch, contactsPath+"/"+contact.ID, contact.ETag, fields, 200, ""))
}

func (f cardTwoWayFixture) createGroup(t *testing.T, bookID, name string) groupDocument {
	t.Helper()
	resp, body := f.post(t, addressBooksPath+"/"+bookID+"/groups", map[string]string{"name": name})
	assertAccountStatus(t, resp, body, 201, "")
	return decodeIsolation[groupDocument](t, body)
}

func (f cardTwoWayFixture) cardOf(t *testing.T, contactID string) string {
	t.Helper()
	card, _ := rawContactVCard(t, f.isolationFixture, contactID)
	return card
}

func sorted(items ...string) []string {
	slices.Sort(items)
	return items
}

func assertContains(t *testing.T, raw string, want ...string) {
	t.Helper()
	for _, line := range want {
		if !strings.Contains(raw, line+"\r\n") {
			t.Fatalf("missing %q in:\n%s", line, raw)
		}
	}
}

func assertICal(t *testing.T, name, ical string, lines ...string) {
	t.Helper()
	unfolded := strings.ReplaceAll(ical, "\r\n ", "")
	for _, line := range lines {
		if !strings.Contains(unfolded, line+"\r\n") {
			t.Errorf("%s is missing %q:\n%s", name, line, unfolded)
		}
	}
}
