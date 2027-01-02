package syncconn_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// googleAPIPath is where the fake serves the Calendar API. Outpost reaches it
// through the OAuth application's API address, never Google's. The People
// API sits beside it on the same origin.
const (
	googleAPIPath    = "/calendar/v3/"
	googlePeoplePath = "/people/v1/"
)

// googleProvider is an in-process double of the Google Calendar API v3 parts
// Outpost uses: the calendar list and events.list with paging, sync tokens
// that expire, tombstones for deleted events, and recurring series reported as
// a master plus exception events; the writes: calendars.insert and events
// insert, patch and delete with etag preconditions, events.get, the iCalUID
// filter and instances lookup; and push notification channels (events.watch,
// channels.stop), so tests can send the notifications Google would. It records
// every request with its body so tests can check what Outpost sent, can fail
// the next writes with a scripted Google error, and can hold an events request
// to test fencing. It also serves the People API parts Google Contacts uses:
// listings, one contact, and createContact, updateContact (etag-checked,
// replacing only the masked fields) and deleteContact.
type googleProvider struct {
	mu        sync.Mutex
	bearer    string
	version   int // bumped by every change
	expired   int // sync tokens older than this answer 410 Gone
	calendars []*googleFakeCalendar
	requests  []googleRequest
	oauth     http.HandlerFunc
	failures  []googleFailure
	created   int // numbers inserted events and calendars
	// hold, when set, blocks the next matching events request until it is closed
	// and signals arrived once the request is waiting.
	hold, arrived     chan struct{}
	holdMatchPage     bool
	holdPageToken     string
	eventsPageSize    int
	expireOnPageToken string
	failPageToken     string
	failPageStatus    int
	eventOrder        map[string][]string
	// now dates channel expirations; tests point it at the Instance clock.
	now      func() time.Time
	channels []*googleFakeChannel
	// refuseWatch, when set, is the error events.watch answers with.
	refuseWatch string
	// lifetime caps how long a channel stays open, as Google may.
	lifetime time.Duration
	// onWatch, when set, runs once events.watch has opened a channel and
	// before it replies, as Google sends its first notification before the
	// reply arrives. It must not call back into the fake.
	onWatch func(googleFakeChannel)
	// contactsGranted is whether the signed-in account allowed the Contacts
	// scope. Without it the People API answers 403, as Google does.
	contactsGranted bool
	people          map[string]*googleFakeContact
	groups          []map[string]any
	// peopleFailures fail the next People API writes; loseAnswers makes the
	// next People writes land and then answer 503, as a lost reply would.
	peopleFailures []googleFailure
	loseAnswers    int
	createdPeople  int
	createdGroups  int
	// lagFrom, when set, hides writes after that version from sync
	// listings, as Google can for minutes.
	lagFrom int
	// renames maps a contact to the name Google gives it on its next
	// update, as when an update links it to a profile.
	renames map[string]string
}

type googleFakeContact struct {
	body    map[string]any
	version int
	deleted bool
}

// googleFakeChannel is a notification channel the fake opened.
type googleFakeChannel struct {
	ID, ResourceID, CalendarID, Address, Token string
	Expires                                    time.Time
	Stopped                                    bool
}

type googleRequest struct {
	Method, Path, Query, Authorization, Host, IfMatch string
	Body                                              map[string]any
}

// googleFailure is a scripted Google error for the next write.
type googleFailure struct {
	status          int
	reason, message string
}

type googleFakeCalendar struct {
	entry  map[string]any
	events map[string]*googleFakeEvent
	// virtual holds occurrences of a series the instances lookup reported
	// that Google has not stored as exceptions yet.
	virtual map[string]map[string]any
}

type googleFakeEvent struct {
	body    map[string]any
	version int
	deleted bool
}

// googlePageSize is small so every listing exercises paging.
const googlePageSize = 2

func newGoogleProvider() *googleProvider {
	return &googleProvider{version: 1, now: time.Now, lifetime: 7 * 24 * time.Hour, people: make(map[string]*googleFakeContact)}
}

// grantContacts sets whether the account allowed Outpost to read contacts.
func (p *googleProvider) grantContacts(granted bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.contactsGranted = granted
}

// putPerson stores a person resource as the People API would return it.
func (p *googleProvider) putPerson(person map[string]any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.version++
	p.people[person["resourceName"].(string)] = &googleFakeContact{body: person, version: p.version}
}

// removePerson deletes a contact, leaving the tombstone incremental listings
// report.
func (p *googleProvider) removePerson(resourceName string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.version++
	if person := p.people[resourceName]; person != nil {
		person.deleted, person.version = true, p.version
	}
}

// setGroups replaces the account's contact groups.
func (p *googleProvider) setGroups(groups ...map[string]any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.groups = groups
	for _, group := range groups {
		if _, ok := group["etag"]; !ok {
			p.stampGroup(group)
		}
	}
	p.version++
}

func (p *googleProvider) calendar(id string) *googleFakeCalendar {
	for _, c := range p.calendars {
		if c.entry["id"] == id {
			return c
		}
	}
	return nil
}

// addCalendar adds or replaces a calendar list entry.
func (p *googleProvider) addCalendar(entry map[string]any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.version++
	if c := p.calendar(entry["id"].(string)); c != nil {
		c.entry = entry
		return
	}
	p.calendars = append(p.calendars, newGoogleFakeCalendar(entry))
}

func newGoogleFakeCalendar(entry map[string]any) *googleFakeCalendar {
	return &googleFakeCalendar{entry: entry, events: make(map[string]*googleFakeEvent), virtual: make(map[string]map[string]any)}
}

func (p *googleProvider) updateCalendar(id string, fields map[string]any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.version++
	for key, value := range fields {
		p.calendar(id).entry[key] = value
	}
}

func (p *googleProvider) removeCalendar(id string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.version++
	p.calendars = slices.DeleteFunc(p.calendars, func(c *googleFakeCalendar) bool { return c.entry["id"] == id })
}

// put stores an event resource as Google would return it.
func (p *googleProvider) put(calendarID string, event map[string]any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.version++
	event["etag"] = fmt.Sprintf(`"%d"`, p.version)
	p.calendar(calendarID).events[event["id"].(string)] = &googleFakeEvent{body: event, version: p.version}
}

// get returns a copy of an event resource as Google stores it.
func (p *googleProvider) get(calendarID, eventID string) map[string]any {
	p.mu.Lock()
	defer p.mu.Unlock()
	event := p.calendar(calendarID).events[eventID]
	if event == nil {
		return nil
	}
	return event.resource(eventID)
}

// fail makes the next writes fail with these Google errors, in order.
func (p *googleProvider) fail(failures ...googleFailure) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.failures = append(p.failures, failures...)
}

// writes returns the requests that asked Google to change something.
func (p *googleProvider) writes() []googleRequest {
	return slices.DeleteFunc(p.seen(), func(r googleRequest) bool { return r.Method == http.MethodGet })
}

// remove deletes an event, leaving the tombstone incremental listings report.
// Deleting a series deletes its exceptions too, as in Google.
func (p *googleProvider) remove(calendarID, eventID string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.version++
	for id, event := range p.calendar(calendarID).events {
		if id == eventID || event.body["recurringEventId"] == eventID {
			event.deleted, event.version = true, p.version
		}
	}
}

func (p *googleProvider) expireTokens() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.version++
	p.expired = p.version
}

func (p *googleProvider) setBearer(token string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.bearer = token
}

func (p *googleProvider) setOAuth(handler http.HandlerFunc) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.oauth = handler
}

func (p *googleProvider) setEventsPageSize(n int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.eventsPageSize = n
}

func (p *googleProvider) setEventOrder(calendarID string, ids []string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.eventOrder == nil {
		p.eventOrder = make(map[string][]string)
	}
	p.eventOrder[calendarID] = slices.Clone(ids)
}

func (p *googleProvider) expireIncrementalOnPage(pageToken string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.expireOnPageToken = pageToken
}

func (p *googleProvider) failEventsPageOnce(pageToken string, status int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.failPageToken = pageToken
	p.failPageStatus = status
}

// holdEvents makes the next events request wait. It returns a channel closed
// once a request is waiting and a release function.
func (p *googleProvider) holdEvents() (<-chan struct{}, func()) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.hold, p.arrived = make(chan struct{}), make(chan struct{})
	p.holdMatchPage, p.holdPageToken = false, ""
	hold := p.hold
	var once sync.Once
	return p.arrived, func() { once.Do(func() { close(hold) }) }
}

// holdEventsPage makes the next events.list request carrying pageToken wait.
func (p *googleProvider) holdEventsPage(pageToken string) (<-chan struct{}, func()) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.hold, p.arrived = make(chan struct{}), make(chan struct{})
	p.holdMatchPage, p.holdPageToken = true, pageToken
	hold := p.hold
	var once sync.Once
	return p.arrived, func() { once.Do(func() { close(hold) }) }
}

func (p *googleProvider) seen() []googleRequest {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.requests)
}

func (p *googleProvider) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	p.mu.Lock()
	oauth := p.oauth
	p.mu.Unlock()
	if strings.HasPrefix(req.URL.Path, "/oauth/") && oauth != nil {
		oauth(w, req)
		return
	}
	var body map[string]any
	if req.Body != nil {
		data, _ := io.ReadAll(req.Body)
		if len(data) > 0 && json.Unmarshal(data, &body) != nil {
			googleError(w, http.StatusBadRequest, "Invalid JSON")
			return
		}
		req.Body = io.NopCloser(bytes.NewReader(data))
	}
	p.mu.Lock()
	p.requests = append(p.requests, googleRequest{
		Method: req.Method, Path: req.URL.EscapedPath(), Query: req.URL.RawQuery, Authorization: req.Header.Get("Authorization"), Host: req.Host,
		IfMatch: req.Header.Get("If-Match"), Body: body,
	})
	if p.bearer == "" || req.Header.Get("Authorization") != "Bearer "+p.bearer {
		p.mu.Unlock()
		googleError(w, http.StatusUnauthorized, "Invalid Credentials")
		return
	}
	if rest, ok := strings.CutPrefix(req.URL.EscapedPath(), googlePeoplePath); ok {
		defer p.mu.Unlock()
		if req.Method != http.MethodGet {
			p.peopleWrite(w, req, rest, body)
			return
		}
		p.peopleAPI(w, req, rest)
		return
	}
	rest, ok := strings.CutPrefix(req.URL.EscapedPath(), googleAPIPath)
	if !ok {
		p.mu.Unlock()
		googleError(w, http.StatusNotFound, "Not Found")
		return
	}
	if req.Method == http.MethodPost && (rest == "channels/stop" || strings.HasSuffix(rest, "/events/watch")) {
		defer p.mu.Unlock()
		p.push(w, req, rest)
		return
	}
	if req.Method != http.MethodGet && len(p.failures) > 0 {
		failure := p.failures[0]
		p.failures = p.failures[1:]
		p.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(failure.status)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{
			"code": failure.status, "message": failure.message, "errors": []map[string]any{{"reason": failure.reason}},
		}})
		return
	}
	switch {
	case rest == "users/me/calendarList" && req.Method == http.MethodGet:
		defer p.mu.Unlock()
		p.calendarList(w, req)
		return
	case rest == "calendars" && req.Method == http.MethodPost:
		defer p.mu.Unlock()
		p.insertCalendar(w, body)
		return
	}
	escaped, ok := strings.CutPrefix(rest, "calendars/")
	parts := strings.Split(escaped, "/")
	var id string
	var err error
	if ok {
		id, err = url.PathUnescape(parts[0])
	}
	if !ok || err != nil || len(parts) < 2 || len(parts) > 4 || parts[1] != "events" {
		p.mu.Unlock()
		googleError(w, http.StatusNotFound, "Not Found")
		return
	}
	if len(parts) == 2 && req.Method == http.MethodGet {
		if hold := p.hold; hold != nil && (!p.holdMatchPage || req.URL.Query().Get("pageToken") == p.holdPageToken) {
			p.hold = nil
			p.holdMatchPage = false
			close(p.arrived)
			p.mu.Unlock()
			select {
			case <-hold:
			case <-req.Context().Done():
				return
			}
			p.mu.Lock()
		}
	}
	defer p.mu.Unlock()
	c := p.calendar(id)
	if c == nil {
		googleError(w, http.StatusNotFound, "Not Found")
		return
	}
	if len(parts) == 2 {
		switch req.Method {
		case http.MethodGet:
			p.events(w, req, c)
		case http.MethodPost:
			p.insertEvent(w, req, c, body)
		default:
			googleError(w, http.StatusMethodNotAllowed, "Method not allowed")
		}
		return
	}
	eventID, err := url.PathUnescape(parts[2])
	if err != nil {
		googleError(w, http.StatusNotFound, "Not Found")
		return
	}
	if len(parts) == 4 {
		if parts[3] != "instances" || req.Method != http.MethodGet {
			googleError(w, http.StatusNotFound, "Not Found")
			return
		}
		p.instances(w, req, c, eventID)
		return
	}
	switch req.Method {
	case http.MethodGet:
		event := p.lookup(c, eventID)
		if event == nil {
			googleError(w, http.StatusNotFound, "Not Found")
			return
		}
		writeGoogleJSON(w, event.resource(eventID))
	case http.MethodPatch:
		p.patchEvent(w, req, c, eventID, body)
	case http.MethodDelete:
		p.deleteEvent(w, req, c, eventID)
	default:
		googleError(w, http.StatusMethodNotAllowed, "Method not allowed")
	}
}

// googleProblem answers like a Google API error with a status and reason.
func googleProblem(w http.ResponseWriter, code int, status, reason, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{
		"code": code, "message": message, "status": status,
		"details": []map[string]any{{"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": reason, "domain": "googleapis.com"}},
	}})
}

// peopleAPI serves people.connections.list, people.get, people.batchGet,
// contactGroups.list and contactGroups.get.
func (p *googleProvider) peopleAPI(w http.ResponseWriter, req *http.Request, rest string) {
	if !p.contactsGranted {
		googleProblem(w, http.StatusForbidden, "PERMISSION_DENIED", "ACCESS_TOKEN_SCOPE_INSUFFICIENT", "Request had insufficient authentication scopes.")
		return
	}
	if p.groupRead(w, req, rest) {
		return
	}
	query := req.URL.Query()
	switch rest {
	case "contactGroups":
		items, next := page(p.groups, query.Get("pageToken"))
		body := map[string]any{"contactGroups": items, "totalItems": len(p.groups)}
		if next != "" {
			body["nextPageToken"] = next
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(body)
		return
	case "people/me/connections":
		// Handled below.
	default:
		person := p.people[rest]
		if !strings.HasPrefix(rest, "people/c") || person == nil || person.deleted {
			googleProblem(w, http.StatusNotFound, "NOT_FOUND", "NOT_FOUND", "Requested entity was not found.")
			return
		}
		writeGoogleJSON(w, person.body)
		return
	}
	switch rest {
	case "people/me/connections":
		syncing := query.Get("requestSyncToken") == "true"
		if syncing && !strings.Contains(query.Get("personFields"), "memberships") {
			googleProblem(w, http.StatusBadRequest, "INVALID_ARGUMENT", "BAD_REQUEST", "Outpost must ask for a sync token and memberships")
			return
		}
		since := -1
		if token := query.Get("syncToken"); token != "" {
			version, err := strconv.Atoi(strings.TrimPrefix(token, "p"))
			if err != nil || version < p.expired {
				googleProblem(w, http.StatusBadRequest, "FAILED_PRECONDITION", "EXPIRED_SYNC_TOKEN", "Sync token is expired. Clear local cache and retry call without the sync token.")
				return
			}
			since = version
		}
		names := make([]string, 0, len(p.people))
		for name := range p.people {
			names = append(names, name)
		}
		slices.Sort(names)
		var listed []map[string]any
		for _, name := range names {
			person := p.people[name]
			switch {
			case since >= 0 && person.version <= since:
			case since >= 0 && p.lagFrom > 0 && person.version > p.lagFrom:
				// A sync listing does not show recent writes yet.
			case person.deleted && since < 0:
			case person.deleted:
				listed = append(listed, map[string]any{"resourceName": name, "metadata": map[string]any{"deleted": true}})
			default:
				listed = append(listed, person.body)
			}
		}
		items, next := pageWithSize(listed, query.Get("pageToken"), p.eventsPageSize)
		body := map[string]any{"connections": items, "totalItems": len(listed)}
		if next != "" {
			body["nextPageToken"] = next
		} else if syncing {
			version := p.version
			if p.lagFrom > 0 {
				version = p.lagFrom
			}
			body["nextSyncToken"] = fmt.Sprintf("p%d", version)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(body)
	default:
		googleError(w, http.StatusNotFound, "Not Found")
	}
}

func googleError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": status, "message": message}})
}

// pageWithSize returns one page of items of size pageSize and the next token.
func pageWithSize[T any](items []T, token string, pageSize int) ([]T, string) {
	if pageSize <= 0 {
		pageSize = googlePageSize
	}
	start, _ := strconv.Atoi(token)
	start = min(start, len(items))
	end := min(start+pageSize, len(items))
	next := ""
	if end < len(items) {
		next = strconv.Itoa(end)
	}
	return items[start:end], next
}

// page returns one page of items and the token of the next, if any.
func page[T any](items []T, token string) ([]T, string) {
	return pageWithSize(items, token, googlePageSize)
}

func (p *googleProvider) calendarList(w http.ResponseWriter, req *http.Request) {
	entries := make([]map[string]any, 0, len(p.calendars))
	for _, c := range p.calendars {
		entries = append(entries, c.entry)
	}
	items, next := page(entries, req.URL.Query().Get("pageToken"))
	body := map[string]any{"kind": "calendar#calendarList", "items": items}
	if next != "" {
		body["nextPageToken"] = next
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(body)
}

func (p *googleProvider) events(w http.ResponseWriter, req *http.Request, c *googleFakeCalendar) {
	query := req.URL.Query()
	if query.Get("singleEvents") != "false" {
		googleError(w, http.StatusBadRequest, "Outpost must read series, not expanded instances")
		return
	}
	since := -1
	if p.failPageToken != "" && query.Get("pageToken") == p.failPageToken {
		status := p.failPageStatus
		p.failPageToken = ""
		p.failPageStatus = 0
		googleError(w, status, "Temporary backend error.")
		return
	}
	if token := query.Get("syncToken"); token != "" {
		if p.expireOnPageToken != "" && query.Get("pageToken") == p.expireOnPageToken {
			p.expireOnPageToken = ""
			googleError(w, http.StatusGone, "Sync token expired mid-pagination.")
			return
		}
		version, err := strconv.Atoi(strings.TrimPrefix(token, "v"))
		if err != nil || version < p.expired {
			googleError(w, http.StatusGone, "Sync token is no longer valid, a full sync is required.")
			return
		}
		since = version
	}
	calID, _ := c.entry["id"].(string)
	ids := make([]string, 0, len(c.events))
	if order := p.eventOrder[calID]; len(order) > 0 {
		seen := make(map[string]bool, len(order))
		for _, id := range order {
			if _, ok := c.events[id]; ok {
				ids = append(ids, id)
				seen[id] = true
			}
		}
		var rest []string
		for id := range c.events {
			if !seen[id] {
				rest = append(rest, id)
			}
		}
		slices.Sort(rest)
		ids = append(ids, rest...)
	} else {
		for id := range c.events {
			ids = append(ids, id)
		}
		slices.Sort(ids)
	}
	var listed []map[string]any
	if uid := query.Get("iCalUID"); uid != "" {
		// The iCalUID filter lists a series with its exceptions, deleted
		// ones too when asked.
		for _, id := range ids {
			event := c.events[id]
			owner := event.body["iCalUID"]
			if series := c.events[fmt.Sprint(event.body["recurringEventId"])]; owner == nil && series != nil {
				owner = series.body["iCalUID"]
			}
			if owner == uid && (!event.deleted || query.Get("showDeleted") == "true") {
				listed = append(listed, event.resource(id))
			}
		}
		items, next := pageWithSize(listed, query.Get("pageToken"), p.eventsPageSize)
		body := map[string]any{"kind": "calendar#events", "items": items}
		if next != "" {
			body["nextPageToken"] = next
		}
		writeGoogleJSON(w, body)
		return
	}
	for _, id := range ids {
		event := c.events[id]
		switch {
		case since >= 0 && event.version <= since:
			continue
		case event.deleted && since < 0:
			continue
		case event.deleted:
			// Google reports a deleted event by id and status alone.
			listed = append(listed, map[string]any{"kind": "calendar#event", "id": id, "status": "cancelled"})
		default:
			listed = append(listed, event.body)
		}
	}
	items, next := pageWithSize(listed, query.Get("pageToken"), p.eventsPageSize)
	body := map[string]any{"kind": "calendar#events", "items": items}
	if next != "" {
		body["nextPageToken"] = next
	} else {
		body["nextSyncToken"] = fmt.Sprintf("v%d", p.version)
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(body)
}

func writeGoogleJSON(w http.ResponseWriter, body any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(body)
}

// resource is the event as events.get returns it; a deleted event keeps its
// identity and reads as cancelled.
func (e *googleFakeEvent) resource(id string) map[string]any {
	body := maps.Clone(e.body)
	if e.deleted {
		body["status"] = "cancelled"
	}
	body["id"] = id
	return body
}

func (p *googleProvider) lookup(c *googleFakeCalendar, id string) *googleFakeEvent {
	if event := c.events[id]; event != nil {
		return event
	}
	if body := c.virtual[id]; body != nil {
		return &googleFakeEvent{body: body}
	}
	return nil
}

// store saves a changed event under a new version and etag.
func (p *googleProvider) store(c *googleFakeCalendar, id string, body map[string]any, deleted bool) *googleFakeEvent {
	p.version++
	body["id"], body["etag"], body["kind"] = id, fmt.Sprintf(`"%d"`, p.version), "calendar#event"
	event := &googleFakeEvent{body: body, version: p.version, deleted: deleted}
	c.events[id] = event
	delete(c.virtual, id)
	return event
}

// precondition answers 412 when If-Match names another version.
func precondition(w http.ResponseWriter, req *http.Request, event *googleFakeEvent) bool {
	if match := req.Header.Get("If-Match"); match != "" && match != event.body["etag"] {
		googleError(w, http.StatusPreconditionFailed, "Precondition Failed")
		return false
	}
	return true
}

// account is the address of the primary calendar's owner.
func (p *googleProvider) account() string {
	for _, c := range p.calendars {
		if c.entry["primary"] == true {
			return c.entry["id"].(string)
		}
	}
	return ""
}

// attendees marks the account's own entry and fills in the response status
// Google gives a new attendee.
func (p *googleProvider) attendees(body map[string]any) {
	list, _ := body["attendees"].([]any)
	for _, item := range list {
		attendee, _ := item.(map[string]any)
		if attendee == nil {
			continue
		}
		if _, ok := attendee["responseStatus"]; !ok {
			attendee["responseStatus"] = "needsAction"
		}
		if attendee["email"] == p.account() {
			attendee["self"] = true
		}
	}
}

func (p *googleProvider) insertEvent(w http.ResponseWriter, req *http.Request, c *googleFakeCalendar, body map[string]any) {
	uid, _ := body["iCalUID"].(string)
	for _, event := range c.events {
		// Like Google, a deleted event keeps its iCalUID.
		if uid != "" && event.body["iCalUID"] == uid {
			googleError(w, http.StatusConflict, "The requested identifier already exists.")
			return
		}
	}
	p.created++
	id := fmt.Sprintf("created%d", p.created)
	if uid == "" {
		body["iCalUID"] = id + "@google.com"
	}
	body["status"] = "confirmed"
	body["organizer"] = map[string]any{"email": p.account(), "self": true}
	p.attendees(body)
	writeGoogleJSON(w, p.store(c, id, body, false).resource(id))
}

func (p *googleProvider) patchEvent(w http.ResponseWriter, req *http.Request, c *googleFakeCalendar, id string, patch map[string]any) {
	event := p.lookup(c, id)
	// Google restores a deleted event patched back to confirmed.
	if event == nil || (event.deleted && patch["status"] != "confirmed") {
		googleError(w, http.StatusNotFound, "Not Found")
		return
	}
	if !precondition(w, req, event) {
		return
	}
	body := maps.Clone(event.body)
	for key, value := range patch {
		if value == nil {
			delete(body, key)
			continue
		}
		body[key] = value
	}
	p.attendees(body)
	writeGoogleJSON(w, p.store(c, id, body, false).resource(id))
}

func (p *googleProvider) deleteEvent(w http.ResponseWriter, req *http.Request, c *googleFakeCalendar, id string) {
	event := p.lookup(c, id)
	if event == nil || event.deleted || event.body["status"] == "cancelled" {
		googleError(w, http.StatusGone, "Resource has been deleted")
		return
	}
	if !precondition(w, req, event) {
		return
	}
	if series, _ := event.body["recurringEventId"].(string); series != "" {
		// Cancelling one occurrence leaves it as a cancelled exception.
		p.store(c, id, map[string]any{
			"status": "cancelled", "recurringEventId": series, "originalStartTime": event.body["originalStartTime"], "iCalUID": event.body["iCalUID"],
		}, false)
		w.WriteHeader(http.StatusNoContent)
		return
	}
	p.version++
	for other, e := range c.events {
		if other == id || e.body["recurringEventId"] == id {
			e.deleted, e.version = true, p.version
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

// instances finds the occurrence of a series that originally started at
// originalStart: a stored exception, or one Google would make from the series.
func (p *googleProvider) instances(w http.ResponseWriter, req *http.Request, c *googleFakeCalendar, seriesID string) {
	series := c.events[seriesID]
	if series == nil || series.deleted {
		googleError(w, http.StatusNotFound, "Not Found")
		return
	}
	original := req.URL.Query().Get("originalStart")
	items := []map[string]any{}
	for id, event := range c.events {
		start, _ := event.body["originalStartTime"].(map[string]any)
		if event.body["recurringEventId"] == seriesID && start != nil && (start["dateTime"] == original || start["date"] == original) {
			items = append(items, event.resource(id))
		}
	}
	if len(items) == 0 {
		if instance := virtualInstance(seriesID, series.body, original); instance != nil {
			c.virtual[instance["id"].(string)] = instance
			items = append(items, maps.Clone(instance))
		}
	}
	writeGoogleJSON(w, map[string]any{"kind": "calendar#events", "items": items})
}

// virtualInstance builds the occurrence of a timed or all-day series that
// starts at original, as Google reports an unchanged occurrence.
func virtualInstance(seriesID string, series map[string]any, original string) map[string]any {
	start, _ := series["start"].(map[string]any)
	end, _ := series["end"].(map[string]any)
	if start == nil || end == nil {
		return nil
	}
	instance := maps.Clone(series)
	delete(instance, "recurrence")
	instance["recurringEventId"] = seriesID
	if date, ok := start["date"].(string); ok {
		first, err1 := time.Parse(time.DateOnly, date)
		last, err2 := time.Parse(time.DateOnly, end["date"].(string))
		at, err3 := time.Parse(time.DateOnly, original)
		if err1 != nil || err2 != nil || err3 != nil {
			return nil
		}
		instance["id"] = seriesID + "_" + at.Format("20060102")
		instance["originalStartTime"] = map[string]any{"date": original}
		instance["start"] = map[string]any{"date": original}
		instance["end"] = map[string]any{"date": at.Add(last.Sub(first)).Format(time.DateOnly)}
		return instance
	}
	first, err1 := time.Parse(time.RFC3339, start["dateTime"].(string))
	last, err2 := time.Parse(time.RFC3339, end["dateTime"].(string))
	at, err3 := time.Parse(time.RFC3339, original)
	if err1 != nil || err2 != nil || err3 != nil {
		return nil
	}
	zone := start["timeZone"]
	instance["id"] = seriesID + "_" + at.UTC().Format("20060102T150405Z")
	instance["originalStartTime"] = map[string]any{"dateTime": original, "timeZone": zone}
	instance["start"] = map[string]any{"dateTime": original, "timeZone": zone}
	instance["end"] = map[string]any{"dateTime": at.Add(last.Sub(first)).Format(time.RFC3339), "timeZone": zone}
	return instance
}

func (p *googleProvider) insertCalendar(w http.ResponseWriter, body map[string]any) {
	p.created++
	p.version++
	entry := map[string]any{
		"kind": "calendar#calendarListEntry", "id": fmt.Sprintf("created%d@group.calendar.google.com", p.created),
		"summary": body["summary"], "accessRole": "owner", "backgroundColor": "#9a9cff",
	}
	p.calendars = append(p.calendars, newGoogleFakeCalendar(entry))
	writeGoogleJSON(w, map[string]any{"kind": "calendar#calendar", "id": entry["id"], "summary": entry["summary"]})
}

// googleEvent builds a one-hour event resource. start is an RFC 3339 time
// with its offset; the event keeps the America/New_York zone.
func googleEvent(id, summary, start string, fields ...map[string]any) map[string]any {
	at, err := time.Parse(time.RFC3339, start)
	if err != nil {
		panic(err)
	}
	event := map[string]any{
		"kind": "calendar#event", "id": id, "status": "confirmed", "iCalUID": id + "@google.com", "summary": summary,
		"created": "2027-01-02T10:00:00.000Z", "updated": "2027-01-03T10:00:00.000Z",
		"start":     map[string]any{"dateTime": start, "timeZone": "America/New_York"},
		"end":       map[string]any{"dateTime": at.Add(time.Hour).Format(time.RFC3339), "timeZone": "America/New_York"},
		"reminders": map[string]any{"useDefault": true},
	}
	for _, extra := range fields {
		for key, value := range extra {
			event[key] = value
		}
	}
	return event
}

// googleResourceID is the stable id Google gives one calendar's events.
func googleResourceID(calendarID string) string { return "res-" + url.PathEscape(calendarID) }

// push answers events.watch and channels.stop, the only writes Outpost sends.
func (p *googleProvider) push(w http.ResponseWriter, req *http.Request, rest string) {
	var body struct {
		ID, Type, Address, Token, ResourceID string
		Params                               map[string]string
	}
	if json.NewDecoder(req.Body).Decode(&body) != nil || body.ID == "" {
		googleError(w, http.StatusBadRequest, "Invalid channel")
		return
	}
	if rest == "channels/stop" {
		for _, channel := range p.channels {
			if channel.ID == body.ID && channel.ResourceID == body.ResourceID && !channel.Stopped {
				channel.Stopped = true
				w.WriteHeader(http.StatusNoContent)
				return
			}
		}
		googleError(w, http.StatusNotFound, "Channel not found")
		return
	}
	escaped, ok := strings.CutPrefix(rest, "calendars/")
	escaped, ok2 := strings.CutSuffix(escaped, "/events/watch")
	id, err := url.PathUnescape(escaped)
	if !ok || !ok2 || err != nil || p.calendar(id) == nil {
		googleError(w, http.StatusNotFound, "Not Found")
		return
	}
	if p.refuseWatch != "" {
		googleError(w, http.StatusBadRequest, p.refuseWatch)
		return
	}
	if body.Type != "web_hook" || !strings.HasPrefix(body.Address, "https://") || body.Token == "" {
		googleError(w, http.StatusBadRequest, "WebHook callback must be HTTPS: "+body.Address)
		return
	}
	for _, channel := range p.channels {
		if channel.ID == body.ID {
			googleError(w, http.StatusBadRequest, "Channel id not unique")
			return
		}
	}
	ttl := p.lifetime
	if seconds, err := strconv.Atoi(body.Params["ttl"]); err == nil && time.Duration(seconds)*time.Second < ttl {
		ttl = time.Duration(seconds) * time.Second
	}
	channel := &googleFakeChannel{
		ID: body.ID, ResourceID: googleResourceID(id), CalendarID: id, Address: body.Address, Token: body.Token,
		Expires: p.now().Add(ttl),
	}
	p.channels = append(p.channels, channel)
	if p.onWatch != nil {
		p.onWatch(*channel)
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"kind": "api#channel", "id": channel.ID, "resourceId": channel.ResourceID,
		"resourceUri": "https://www.googleapis.com/calendar/v3/calendars/" + escaped + "/events", "token": channel.Token,
		"expiration": strconv.FormatInt(channel.Expires.UnixMilli(), 10),
	})
}

// openChannels returns copies of the channels not stopped or expired.
func (p *googleProvider) openChannels(calendarID string) []googleFakeChannel {
	p.mu.Lock()
	defer p.mu.Unlock()
	var open []googleFakeChannel
	for _, channel := range p.channels {
		if !channel.Stopped && channel.Expires.After(p.now()) && (calendarID == "" || channel.CalendarID == calendarID) {
			open = append(open, *channel)
		}
	}
	return open
}

func (p *googleProvider) allChannels() []googleFakeChannel {
	p.mu.Lock()
	defer p.mu.Unlock()
	all := make([]googleFakeChannel, 0, len(p.channels))
	for _, channel := range p.channels {
		all = append(all, *channel)
	}
	return all
}

func (p *googleProvider) setRefuseWatch(message string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.refuseWatch = message
}

func (p *googleProvider) setNow(now func() time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.now = now
}

func (p *googleProvider) setOnWatch(fn func(googleFakeChannel)) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.onWatch = fn
}

func (p *googleProvider) setLifetime(d time.Duration) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.lifetime = d
}

// googleNotification is the request Google sends for a channel. Its headers
// are the whole message; the body is empty.
func googleNotification(channel googleFakeChannel, state string, number int) http.Header {
	header := http.Header{}
	header.Set("X-Goog-Channel-ID", channel.ID)
	header.Set("X-Goog-Channel-Token", channel.Token)
	header.Set("X-Goog-Resource-ID", channel.ResourceID)
	header.Set("X-Goog-Resource-URI", "https://www.googleapis.com/calendar/v3/calendars/"+url.PathEscape(channel.CalendarID)+"/events")
	header.Set("X-Goog-Resource-State", state)
	header.Set("X-Goog-Message-Number", strconv.Itoa(number))
	header.Set("X-Goog-Channel-Expiration", channel.Expires.UTC().Format(http.TimeFormat))
	return header
}

// failPeople fails the next People API writes with Google's error shape;
// reason doubles as the error status, such as FAILED_PRECONDITION.
func (p *googleProvider) failPeople(failures ...googleFailure) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.peopleFailures = append(p.peopleFailures, failures...)
}

// loseNextAnswers makes the next n People writes land on the fake and then
// answer 503, as Google does when its reply is lost.
// renameOnUpdate makes Google rename a contact when it is next updated.
func (p *googleProvider) renameOnUpdate(from, to string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.renames == nil {
		p.renames = map[string]string{}
	}
	p.renames[from] = to
}

// lagSync makes sync listings stop showing new writes until it is turned off.
func (p *googleProvider) lagSync(on bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.lagFrom = 0
	if on {
		p.lagFrom = max(p.version, 1)
	}
}

func (p *googleProvider) loseNextAnswers(n int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.loseAnswers = n
}

// person returns a copy of the stored person resource, or nil.
func (p *googleProvider) person(resourceName string) map[string]any {
	p.mu.Lock()
	defer p.mu.Unlock()
	person := p.people[resourceName]
	if person == nil || person.deleted {
		return nil
	}
	data, _ := json.Marshal(person.body)
	var copied map[string]any
	_ = json.Unmarshal(data, &copied)
	return copied
}

// livePeople lists the resource names of the contacts the account has.
func (p *googleProvider) livePeople() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	var names []string
	for name, person := range p.people {
		if !person.deleted {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	return names
}

// editPerson changes a contact on Google, as another client would. A nil
// value removes the field.
func (p *googleProvider) editPerson(resourceName string, fields map[string]any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	person := p.people[resourceName]
	for key, value := range fields {
		if value == nil {
			delete(person.body, key)
		} else {
			person.body[key] = value
		}
	}
	p.version++
	person.version = p.version
	p.stampPerson(resourceName, person)
}

// stampPerson gives a changed person a new etag, in the resource and in its
// contact source, as Google does.
func (p *googleProvider) stampPerson(resourceName string, person *googleFakeContact) {
	id := strings.TrimPrefix(resourceName, "people/")
	etag := fmt.Sprintf("%%%s-v%d", id, person.version)
	person.body["etag"] = etag
	person.body["metadata"] = map[string]any{"sources": []map[string]any{{
		"type": "CONTACT", "id": id, "etag": etag, "updateTime": "2027-02-02T08:30:00Z",
	}}}
}

// googlePersonWritable lists the fields createContact and updateContact take.
var googlePersonWritable = []string{"addresses", "biographies", "birthdays", "clientData", "emailAddresses", "events", "imClients",
	"memberships", "names", "nicknames", "organizations", "phoneNumbers", "relations", "urls"}

// peopleWrite serves createContact, updateContact and deleteContact, and
// the contact group writes. Called with p.mu held.
func (p *googleProvider) peopleWrite(w http.ResponseWriter, req *http.Request, rest string, body map[string]any) {
	if !p.contactsGranted {
		googleProblem(w, http.StatusForbidden, "PERMISSION_DENIED", "ACCESS_TOKEN_SCOPE_INSUFFICIENT", "Request had insufficient authentication scopes.")
		return
	}
	if len(p.peopleFailures) > 0 {
		failure := p.peopleFailures[0]
		p.peopleFailures = p.peopleFailures[1:]
		googleProblem(w, failure.status, failure.reason, failure.reason, failure.message)
		return
	}
	lose := p.loseAnswers > 0
	if lose {
		p.loseAnswers--
	}
	answer := func(person map[string]any) {
		if lose {
			googleProblem(w, http.StatusServiceUnavailable, "UNAVAILABLE", "UNAVAILABLE", "The service is currently unavailable.")
			return
		}
		writeGoogleJSON(w, person)
	}
	notFound := func() {
		googleProblem(w, http.StatusNotFound, "NOT_FOUND", "NOT_FOUND", "Requested entity was not found.")
	}
	switch {
	case rest == "people:createContact" && req.Method == http.MethodPost:
		p.createdPeople++
		name := fmt.Sprintf("people/c9%03d", p.createdPeople)
		person := &googleFakeContact{body: map[string]any{"resourceName": name}}
		for _, field := range googlePersonWritable {
			if value, ok := body[field]; ok {
				person.body[field] = value
			}
		}
		if _, ok := person.body["memberships"]; !ok {
			person.body["memberships"] = []map[string]any{{"contactGroupMembership": map[string]any{"contactGroupResourceName": "contactGroups/myContacts"}}}
		}
		p.version++
		person.version = p.version
		p.stampPerson(name, person)
		p.people[name] = person
		answer(person.body)
	case strings.HasSuffix(rest, ":updateContact") && req.Method == http.MethodPatch:
		name := strings.TrimSuffix(rest, ":updateContact")
		person := p.people[name]
		if person == nil || person.deleted {
			notFound()
			return
		}
		if _, ok := body["metadata"]; !ok {
			googleProblem(w, http.StatusBadRequest, "INVALID_ARGUMENT", "INVALID_ARGUMENT", "Request person.metadata.sources must be specified.")
			return
		}
		if body["etag"] != person.body["etag"] {
			googleProblem(w, http.StatusBadRequest, "FAILED_PRECONDITION", "failedPrecondition",
				"Request person.etag is different than the current person.etag. Clear local cache and get the latest person.")
			return
		}
		for _, field := range strings.Split(req.URL.Query().Get("updatePersonFields"), ",") {
			if !slices.Contains(googlePersonWritable, field) {
				googleProblem(w, http.StatusBadRequest, "INVALID_ARGUMENT", "INVALID_ARGUMENT", "Invalid updatePersonFields: "+field)
				return
			}
			if value, ok := body[field]; ok {
				person.body[field] = value
			} else {
				delete(person.body, field)
			}
		}
		p.version++
		person.version = p.version
		if renamed := p.renames[name]; renamed != "" {
			delete(p.renames, name)
			p.people[name] = &googleFakeContact{body: map[string]any{"resourceName": name}, version: p.version, deleted: true}
			p.people[renamed], person.body["resourceName"], name = person, renamed, renamed
		}
		p.stampPerson(name, person)
		answer(person.body)
	case strings.HasSuffix(rest, ":deleteContact") && req.Method == http.MethodDelete:
		name := strings.TrimSuffix(rest, ":deleteContact")
		person := p.people[name]
		if person == nil || person.deleted {
			notFound()
			return
		}
		p.version++
		person.deleted, person.version = true, p.version
		answer(map[string]any{})
	default:
		if !p.groupWrite(w, req, rest, body, answer) {
			googleError(w, http.StatusNotFound, "Not Found")
		}
	}
}
