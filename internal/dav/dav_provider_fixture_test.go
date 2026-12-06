package dav_test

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

// davProvider is an in-process CalDAV and CardDAV provider used by embedded
// DAV exposure HTTP tests.
type davProvider struct {
	mu          sync.Mutex
	username    string
	password    string
	epoch       int
	revision    int
	collections map[string]*davProviderCollection
	writes      []davProviderWrite
	carddav     bool
}

type davProviderWrite struct {
	Method, Member, IfMatch, IfNoneMatch, ContentType, Body string
	Status                                                  int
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

const (
	davProviderHome  = "/calendars/alice/"
	davProviderBooks = "/addressbooks/alice/"
)

func (p *davProvider) addBook(slug, name string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.carddav = true
	p.collections[slug] = &davProviderCollection{
		name:    name,
		card:    true,
		objects: make(map[string]davProviderObject),
		changes: make(map[string]int),
	}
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
	p.collections[slug] = &davProviderCollection{
		name:       name,
		color:      color,
		components: components,
		objects:    make(map[string]davProviderObject),
		changes:    make(map[string]int),
	}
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

func (p *davProvider) authorized(req *http.Request) bool {
	user, password, ok := req.BasicAuth()
	return ok && p.password != "" && user == p.username && password == p.password
}

func (p *davProvider) token() string {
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
		p.multistatus(w, "", providerResponse(path, `<D:current-user-principal><D:href>/principals/alice/</D:href></D:current-user-principal>`))
	case path == "/principals/alice/":
		props := `<C:calendar-home-set><D:href>` + html.EscapeString(davProviderHome) + `</D:href></C:calendar-home-set>`
		if p.carddav {
			props += `<CR:addressbook-home-set><D:href>` + davProviderBooks + `</D:href></CR:addressbook-home-set>`
		}
		p.multistatus(w, "", providerResponse(path, props))
	case path == davProviderHome || path == davProviderBooks:
		responses := []string{providerResponse(path, `<D:resourcetype><D:collection/></D:resourcetype>`)}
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
	record := davProviderWrite{
		Method:      req.Method,
		Member:      member,
		IfMatch:     req.Header.Get("If-Match"),
		IfNoneMatch: req.Header.Get("If-None-Match"),
		ContentType: req.Header.Get("Content-Type"),
		Body:        body,
	}
	reply := func(status int) {
		record.Status = status
		p.writes = append(p.writes, record)
		w.WriteHeader(status)
	}
	c := p.collections[slug]
	if c == nil || c.home() != home || member == "" || strings.Contains(member, "/") {
		reply(http.StatusNotFound)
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
		w.Header().Set("ETag", object.etag)
	}
	reply(status)
}

func providerResponse(href, props string) string {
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
		return providerResponse(davProviderBooks+slug+"/", `<D:resourcetype><D:collection/><CR:addressbook/></D:resourcetype>`+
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
	return providerResponse(davProviderHome+slug+"/", props)
}

func (p *davProvider) propfindCollection(w http.ResponseWriter, req *http.Request, slug string, c *davProviderCollection) {
	responses := []string{p.collectionResponse(slug)}
	if req.Header.Get("Depth") == "1" {
		for _, member := range sortedMembers(c) {
			responses = append(responses, providerResponse(c.home()+slug+"/"+member, `<D:resourcetype/><D:getetag>`+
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
				responses = append(responses, providerResponse(base+member, `<D:getetag>`+html.EscapeString(object.etag)+`</D:getetag>`))
			case since > 0:
				responses = append(responses, `<D:response><D:href>`+base+member+`</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>`)
			}
		}
		p.multistatus(w, p.token(), responses...)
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
			responses = append(responses, providerResponse(base+member, `<D:getetag>`+html.EscapeString(object.etag)+`</D:getetag>`+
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
