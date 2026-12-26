package syncconn_test

import (
	"encoding/xml"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
)

// davProvider is an in-process CalDAV and CardDAV provider. It implements discovery,
// sync-collection with expiring tokens, CTag/PROPFIND listing and multiget,
// and records every request so tests can prove Outpost only reads.
type davProvider struct {
	mu          sync.Mutex
	username    string
	password    string
	bearer      string
	noSync      bool
	epoch       int
	revision    int
	collections map[string]*davProviderCollection
	requests    []davProviderRequest
	// oauth serves /oauth/ on the same host when set.
	oauth http.HandlerFunc
	// home and rootRedirect, when set, point discovery at another origin.
	home, rootRedirect string
	// writes records every PUT and DELETE Outpost sent.
	writes []davProviderWrite
	// failures holds statuses to answer the next writes to a member with,
	// one per write, before the write is applied.
	failures map[string][]int
	// lostReplies lists members whose next write is applied but answered
	// with 503, as if the reply was lost on the way back.
	lostReplies map[string]bool
	// beforeWrite runs, without the lock, before a write is applied. It
	// sees the member and the uploaded body.
	beforeWrite func(member, body string)
	// beforeRead runs, without the lock, before a PROPFIND or REPORT is
	// answered. It sees the method and the path.
	beforeRead func(method, path string)
	// noWriteETag leaves the ETag header off successful PUT replies.
	noWriteETag bool
	// writeRedirect, when set, answers every write with a redirect there.
	writeRedirect string
	// carddav reports an address book home once an address book is added.
	carddav bool
	// denyBooks answers 401 under the address book home, like an app
	// password that reaches only CalDAV.
	denyBooks bool
}

type davProviderRequest struct {
	Method, Path, Authorization, Host string
}

// davProviderWrite is one PUT or DELETE as the provider received it.
type davProviderWrite struct {
	Method, Member, IfMatch, IfNoneMatch, ContentType, ScheduleReply, Body string
	Status                                                                 int
}

type davProviderCollection struct {
	name, color string
	components  []string
	readOnly    bool
	card        bool // An address book under davProviderBooks.
	objects     map[string]davProviderObject
	changes     map[string]int // member name -> revision of its latest change
}

type davProviderObject struct {
	etag, data string
}

func newDAVProvider(username, password string) *davProvider {
	return &davProvider{username: username, password: password, epoch: 1, collections: make(map[string]*davProviderCollection),
		failures: make(map[string][]int), lostReplies: make(map[string]bool)}
}

// object returns a member's current provider copy.
func (p *davProvider) object(slug, member string) (davProviderObject, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	object, ok := p.collections[slug].objects[member]
	return object, ok
}

// members lists a collection's member names.
func (p *davProvider) members(slug string) []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return sortedMembers(p.collections[slug])
}

func (p *davProvider) failNext(member string, statuses ...int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.failures[member] = append(p.failures[member], statuses...)
}

func (p *davProvider) loseReply(member string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.lostReplies[member] = true
}

func (p *davProvider) onWrite(fn func(member, body string)) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.beforeWrite = fn
}

func (p *davProvider) onRead(fn func(method, path string)) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.beforeRead = fn
}

func (p *davProvider) setNoWriteETag() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.noWriteETag = true
}

func (p *davProvider) redirectWrites(location string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.writeRedirect = location
}

func (p *davProvider) setReadOnly(slug string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.collections[slug].readOnly = true
}

func (p *davProvider) written() []davProviderWrite {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]davProviderWrite(nil), p.writes...)
}

const davProviderHome = "/calendars/alice/"
const davProviderBooks = "/addressbooks/alice/"

// addBook adds a CardDAV address book. put and remove work on it by slug.
func (p *davProvider) addBook(slug, name string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.carddav = true
	p.collections[slug] = &davProviderCollection{name: name, card: true,
		objects: make(map[string]davProviderObject), changes: make(map[string]int)}
}

func (c *davProviderCollection) home() string {
	if c.card {
		return davProviderBooks
	}
	return davProviderHome
}

func (p *davProvider) addCollection(slug, name, color string, components ...string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(components) == 0 {
		components = []string{"VEVENT"}
	}
	p.collections[slug] = &davProviderCollection{name: name, color: color, components: components,
		objects: make(map[string]davProviderObject), changes: make(map[string]int)}
}

func (p *davProvider) removeCollection(slug string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.collections, slug)
}

func (p *davProvider) rename(slug, name, color string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.collections[slug].name, p.collections[slug].color = name, color
}

func (p *davProvider) put(slug, member, data string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.revision++
	c := p.collections[slug]
	c.objects[member] = davProviderObject{etag: fmt.Sprintf(`"%s-%d"`, member, p.revision), data: data}
	c.changes[member] = p.revision
}

func (p *davProvider) remove(slug, member string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.revision++
	c := p.collections[slug]
	delete(c.objects, member)
	c.changes[member] = p.revision
}

func (p *davProvider) expireTokens() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.epoch++
}

func (p *davProvider) setPassword(password string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.password = password
}

func (p *davProvider) setBearer(token string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.bearer = token
}

func (p *davProvider) setNoSync() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.noSync = true
}

func (p *davProvider) setOAuth(handler http.HandlerFunc) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.oauth = handler
}

func (p *davProvider) setForeignDiscovery(home, rootRedirect string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.home, p.rootRedirect = home, rootRedirect
}

func (p *davProvider) seen() []davProviderRequest {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]davProviderRequest(nil), p.requests...)
}

func (p *davProvider) authorized(req *http.Request) bool {
	if p.bearer != "" && req.Header.Get("Authorization") == "Bearer "+p.bearer {
		return true
	}
	user, password, ok := req.BasicAuth()
	return ok && p.password != "" && user == p.username && password == p.password
}

func (p *davProvider) token(c *davProviderCollection) string {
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
	p.mu.Lock()
	oauth, read := p.oauth, p.beforeRead
	p.mu.Unlock()
	if strings.HasPrefix(req.URL.Path, "/oauth/") && oauth != nil {
		oauth(w, req)
		return
	}
	if read != nil && (req.Method == "PROPFIND" || req.Method == "REPORT") {
		read(req.Method, req.URL.Path)
	}
	body, _ := io.ReadAll(req.Body)
	p.mu.Lock()
	defer p.mu.Unlock()
	p.requests = append(p.requests, davProviderRequest{Method: req.Method, Path: req.URL.Path, Authorization: req.Header.Get("Authorization"), Host: req.Host})
	if req.URL.Path == "/.well-known/caldav" {
		http.Redirect(w, req, "/dav/", http.StatusMovedPermanently)
		return
	}
	if !p.authorized(req) || (p.denyBooks && strings.HasPrefix(req.URL.Path, davProviderBooks)) {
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
	case path == "/" && p.rootRedirect != "":
		http.Redirect(w, req, p.rootRedirect, http.StatusTemporaryRedirect)
	case path == "/" || path == "/dav/":
		p.multistatus(w, "", response(path, `<D:current-user-principal><D:href>/principals/alice/</D:href></D:current-user-principal>`))
	case path == "/principals/alice/":
		home := davProviderHome
		if p.home != "" {
			home = p.home
		}
		props := `<C:calendar-home-set><D:href>` + html.EscapeString(home) + `</D:href></C:calendar-home-set>`
		if p.carddav {
			props += `<CR:addressbook-home-set><D:href>` + davProviderBooks + `</D:href></CR:addressbook-home-set>`
		}
		p.multistatus(w, "", response(path, props))
	case path == davProviderHome || path == davProviderBooks:
		responses := []string{response(path, `<D:resourcetype><D:collection/></D:resourcetype>`)}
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

// write applies a conditional PUT or DELETE to one member. It is called with
// the lock held.
func (p *davProvider) write(w http.ResponseWriter, req *http.Request, body string) {
	home := davProviderHome
	if strings.HasPrefix(req.URL.Path, davProviderBooks) {
		home = davProviderBooks
	}
	slug, member, _ := strings.Cut(strings.TrimPrefix(req.URL.Path, home), "/")
	record := davProviderWrite{Method: req.Method, Member: member, IfMatch: req.Header.Get("If-Match"),
		IfNoneMatch: req.Header.Get("If-None-Match"), ContentType: req.Header.Get("Content-Type"),
		ScheduleReply: req.Header.Get("Schedule-Reply"), Body: body}
	reply := func(status int) {
		record.Status = status
		p.writes = append(p.writes, record)
		w.WriteHeader(status)
	}
	if hook := p.beforeWrite; hook != nil {
		p.mu.Unlock()
		hook(member, body)
		p.mu.Lock()
	}
	c := p.collections[slug]
	if c == nil || c.home() != home || member == "" || strings.Contains(member, "/") {
		reply(http.StatusNotFound)
		return
	}
	if p.writeRedirect != "" {
		w.Header().Set("Location", p.writeRedirect+req.URL.Path)
		reply(http.StatusTemporaryRedirect)
		return
	}
	if queue := p.failures[member]; len(queue) > 0 {
		p.failures[member] = queue[1:]
		reply(queue[0])
		return
	}
	if c.readOnly {
		reply(http.StatusForbidden)
		return
	}
	current, exists := c.objects[member]
	switch {
	case record.IfNoneMatch == "*" && exists:
		reply(http.StatusPreconditionFailed)
		return
	case record.IfMatch != "" && (!exists || record.IfMatch != current.etag):
		reply(http.StatusPreconditionFailed)
		return
	case req.Method == http.MethodDelete && !exists:
		reply(http.StatusNotFound)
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
		if !p.noWriteETag {
			w.Header().Set("ETag", object.etag)
		}
	}
	if p.lostReplies[member] {
		delete(p.lostReplies, member)
		w.Header().Del("ETag")
		status = http.StatusServiceUnavailable
	}
	reply(status)
}

func response(href, props string) string {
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
		reports := `<D:supported-report><D:report><CR:addressbook-multiget/></D:report></D:supported-report>`
		if !p.noSync {
			reports += `<D:supported-report><D:report><D:sync-collection/></D:report></D:supported-report>`
		}
		privileges := `<D:privilege><D:read/></D:privilege>`
		if !c.readOnly {
			privileges += `<D:privilege><D:write/></D:privilege>`
		}
		return response(davProviderBooks+slug+"/", `<D:resourcetype><D:collection/><CR:addressbook/></D:resourcetype>`+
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
	reports := `<D:supported-report><D:report><C:calendar-multiget/></D:report></D:supported-report>`
	if !p.noSync {
		reports += `<D:supported-report><D:report><D:sync-collection/></D:report></D:supported-report>`
	}
	props := `<D:resourcetype><D:collection/><C:calendar/></D:resourcetype><D:displayname>` + html.EscapeString(c.name) + `</D:displayname>` +
		`<A:calendar-color>` + c.color + `FF</A:calendar-color><CS:getctag>` + p.ctag(c) + `</CS:getctag>` +
		`<C:supported-calendar-component-set>` + comps.String() + `</C:supported-calendar-component-set>` +
		`<D:current-user-privilege-set>` + privileges + `</D:current-user-privilege-set>` +
		`<D:supported-report-set>` + reports + `</D:supported-report-set>`
	return response(davProviderHome+slug+"/", props)
}

func (p *davProvider) propfindCollection(w http.ResponseWriter, req *http.Request, slug string, c *davProviderCollection) {
	responses := []string{p.collectionResponse(slug)}
	if req.Header.Get("Depth") == "1" {
		for _, member := range sortedMembers(c) {
			responses = append(responses, response(c.home()+slug+"/"+member, `<D:resourcetype/><D:getetag>`+
				html.EscapeString(c.objects[member].etag)+`</D:getetag>`))
		}
	}
	p.multistatus(w, "", responses...)
}

func sortedMembers(c *davProviderCollection) []string {
	members := make([]string, 0, len(c.objects))
	for member := range c.objects {
		members = append(members, member)
	}
	sort.Strings(members)
	return members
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
		if p.noSync {
			w.WriteHeader(http.StatusNotImplemented)
			return
		}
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
				responses = append(responses, response(base+member, `<D:getetag>`+html.EscapeString(object.etag)+`</D:getetag>`))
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
			responses = append(responses, response(base+member, `<D:getetag>`+html.EscapeString(object.etag)+`</D:getetag>`+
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

func providerTask(uid, summary string) string {
	return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Provider//EN\r\nBEGIN:VTODO\r\nUID:" + uid +
		"\r\nDTSTAMP:20260101T000000Z\r\nSUMMARY:" + summary + "\r\nEND:VTODO\r\nEND:VCALENDAR\r\n"
}
